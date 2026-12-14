"""EXEC-36：通过真实分支 HTTP 操作验证终态清理、主入口回退和保护条件。"""

import pytest
from sqlalchemy import select
from test_api_worker import client as client
from test_api_worker import services as services
from test_research_commits import _save_snapshot, _start_snapshot_task

from knowledgeops_agent.persistence import models as db
from knowledgeops_agent.research import branch_conversations


@pytest.fixture
def writer(client):
    _, task, base, main = _start_snapshot_task(client)
    fixed = _save_snapshot(client, main, "main-base")
    fork = client.post(base + "/branches", json={
        "operation_id": "branch-clean", "source_commit_id": fixed["id"],
        "name": "临时写入分支", "conversation_mode": "clean",
    })
    assert fork.status_code == 201, fork.text
    branch = fork.json()
    assert client.get(base).json()["write_branch_id"] == branch["id"]
    return task, base, branch


def _entry(task):
    return task.write_branch_id, task.home_conversation_id, task.control_version, task.write_version


def _entry_events(session, task_id):
    return [
        (row.conversation_id, row.data)
        for row in session.scalars(select(db.ConversationEvent).where(
            db.ConversationEvent.kind == "research_state_changed",
            db.ConversationEvent.data["task_id"].as_string() == task_id,
        ).order_by(db.ConversationEvent.conversation_id, db.ConversationEvent.sequence))
    ]


@pytest.mark.parametrize("status", ["completed", "closed"])
@pytest.mark.parametrize("action", ["archive", "delete"])
def test_c8_terminal_writer_returns_to_main_once(client, services, writer, status, action):
    original, base, branch = writer
    task_id, main_id = original["id"], original["main_branch_id"]
    old_home, new_home = branch["conversation"]["id"], original["home_conversation_id"]
    with services.sessions.begin() as session:
        task = session.get(db.ResearchTask, task_id)
        task.status = status
        _, _, control, write = _entry(task)
        main_head = session.get(db.ResearchBranch, main_id).head_revision_id
        events = _entry_events(session, task_id)
    url = f"{base}/branches/{branch['id']}/{action}"
    body = {"operation_id": action, "expected_revision_id": branch["head"]["id"]}
    response = client.post(url, json=body)
    assert response.status_code == 200, response.text
    assert client.post(url, json=body).json() == response.json()
    with services.sessions() as session:
        task = session.get(db.ResearchTask, task_id)
        assert _entry(task) == (None, new_home, control + 1, write + 1)
        assert task.writing_branch_id == main_id and task.status == status
        target = session.get(db.ResearchBranch, branch["id"])
        if action == "archive":
            assert target.archived_at is not None
            assert branch_conversations.active_for(session, target.id).conversation_id == old_home
        else:
            assert target is None
            assert branch_conversations.active_for(session, branch["id"]) is None
        assert session.get(db.Conversation, old_home).deletion_state == "active"
        current = _entry_events(session, task_id)
        assert len(current) == len(events) + 2
        expected = {"task_id": task_id, "branch_id": main_id, "revision_id": main_head}
        for cid in (old_home, new_home):
            assert [data for identity, data in current if identity == cid] == [
                data for identity, data in events if identity == cid
            ] + [expected]


@pytest.mark.parametrize("main_home", ["archived", "deleting", "unbound"])
def test_c8_invalid_main_chat_keeps_task_detached(client, services, writer, main_home):
    original, base, branch = writer
    with services.sessions.begin() as session:
        task = session.get(db.ResearchTask, original["id"])
        task.status = "completed"
        home = session.get(db.Conversation, original["home_conversation_id"])
        if main_home == "unbound":
            branch_conversations.remove(session, home.id)
        elif main_home == "archived":
            home.archived_at = db.utcnow()
        else:
            home.deletion_state = "deleting"
        previous = _entry_events(session, task.id)
    response = client.post(f"{base}/branches/{branch['id']}/delete", json={
        "operation_id": "delete-detached", "expected_revision_id": branch["head"]["id"],
    })
    assert response.status_code == 200, response.text
    with services.sessions() as session:
        task = session.get(db.ResearchTask, original["id"])
        assert task.home_conversation_id is None and task.write_branch_id is None
        current = _entry_events(session, task.id)
        assert len(current) == len(previous) + 1
        assert [cid for cid, payload in current if (cid, payload) not in previous] == [
            branch["conversation"]["id"]
        ]


@pytest.mark.parametrize("action", ["archive", "delete"])
@pytest.mark.parametrize("status", ["open", "paused", "awaiting_acceptance", "completed"])
def test_c9_refuse_current_writer_until_terminal_with_live_main(
    client, services, writer, action, status,
):
    original, base, branch = writer
    with services.sessions.begin() as session:
        task = session.get(db.ResearchTask, original["id"])
        task.status = status
        if status == "completed":
            session.get(db.ResearchBranch, task.main_branch_id).archived_at = db.utcnow()
        elif status == "awaiting_acceptance":
            session.add(db.ResearchDelivery(
                id=db.new_id(), branch_id=branch["id"], source_revision_id=branch["head"]["id"],
                submit_run_id="test", content={"title": "待验收成果"}, status="submitted",
            ))
        before, events = _entry(task), _entry_events(session, task.id)
    response = client.post(f"{base}/branches/{branch['id']}/{action}", json={
        "operation_id": "protected", "expected_revision_id": branch["head"]["id"],
    })
    assert response.status_code == 409 and response.json()["code"] == "branch_in_use", response.text
    if status == "completed":
        assert "main" in response.text and "归档" in response.text
    with services.sessions() as session:
        assert _entry(session.get(db.ResearchTask, original["id"])) == before
        assert _entry_events(session, original["id"]) == events
        assert session.get(db.ResearchBranch, branch["id"]).archived_at is None


def test_c9_terminal_cleanup_still_checks_main_head_busy_and_accepted(client, services, writer):
    original, base, branch = writer
    with services.sessions.begin() as session:
        task = session.get(db.ResearchTask, original["id"])
        task.status = "completed"
        before, events = _entry(task), _entry_events(session, task.id)

    def blocked(identity, action, revision, code):
        response = client.post(f"{base}/branches/{identity}/{action}", json={
            "operation_id": db.new_id(), "expected_revision_id": revision,
        })
        assert response.status_code == 409 and response.json()["code"] == code, response.text
        with services.sessions() as session:
            assert _entry(session.get(db.ResearchTask, original["id"])) == before
            assert _entry_events(session, original["id"]) == events
            assert session.get(db.ResearchBranch, branch["id"]).archived_at is None

    bid, head = branch["id"], branch["head"]["id"]
    blocked(original["main_branch_id"], "delete", original["head"]["id"], "main_branch_delete_forbidden")
    for action in ("archive", "delete"):
        blocked(bid, action, db.new_id(), "branch_conflict")
    delivery_id = db.new_id()
    with services.sessions.begin() as session:
        session.add(db.ResearchDelivery(
            id=delivery_id, branch_id=bid, source_revision_id=head,
            submit_run_id="test", content={"title": "研发成果"}, status="submitted",
        ))
    blocked(bid, "delete", head, "branch_busy")
    with services.sessions.begin() as session:
        session.get(db.ResearchDelivery, delivery_id).status = "accepted"
    blocked(bid, "delete", head, "branch_has_accepted_delivery")
