"""HTTP删除预览、接受、状态、重试与已回收作业的完成查询。"""

import json
from datetime import timedelta

import pytest
from sqlalchemy import select
from test_api_worker import client as _client
from test_api_worker import services as _services

from knowledgeops_agent.app.lifecycle.catalog import CATALOG_STATE
from knowledgeops_agent.persistence import models as db
from knowledgeops_agent.persistence.files import FileStore

services, client = _services, _client


def test_http_delete_requires_current_preview_and_remains_queryable(client, services, tmp_path):
    services.sessions.configure(info={"file_store": FileStore(tmp_path)})
    chat = client.post("/api/conversations", json={"title": "删除预览"}).json()
    base = "/api/conversations/" + chat["id"]
    preview = client.get(base + "/deletion-preview").json()
    assert preview["eligible"] and "长期记忆正文" in preview["preserved"]
    assert preview["counts"]["unpublished_drafts"] == preview["counts"]["exclusive_temp_sources"] == 0
    rejected = client.request("DELETE", base, json={"expected_version": "0" * 64})
    assert rejected.status_code == 409
    accepted = client.request("DELETE", base, json={"expected_version": preview["version"]})
    assert accepted.status_code == 202
    assert not {"claim_token", "claim_until", "cursor"} & accepted.json().keys()
    assert client.get(base + "/messages").status_code == 404
    assert client.get("/api/conversations").json() == []
    assert client.post(base + "/deletion/retry").status_code == 202
    # 路线 A2 下会话删除解耦引用目录回填，直接分阶段推进且每步必有持久进展。
    seen = set()
    for _ in range(100):
        state = client.get(base + "/deletion").json()
        if state["status"] == "completed":
            break
        assert state["status"] != "failed", state
        with services.sessions() as session:
            job = session.get(db.CleanupJob, accepted.json()["id"])
            catalog = session.get(db.MaintenanceState, CATALOG_STATE)
            progress = json.dumps([job.phase, job.cursor, catalog.cursor if catalog else None], sort_keys=True)
        assert progress not in seen, ("cleanup made no durable progress", state, progress)
        seen.add(progress)
        services.lifecycle.advance(accepted.json()["id"])
    assert client.get(base + "/deletion").json()["status"] == "completed"
    with services.sessions.begin() as session:
        job = session.get(db.CleanupJob, accepted.json()["id"])
        job.finished_at = db.utcnow() - timedelta(days=31)
    assert services.lifecycle.jobs.prune_completed() == 1
    state = client.get(base + "/deletion").json()
    assert state["status"] == "completed" and state["id"] is None
    assert client.post(base + "/deletion/retry").json()["status"] == "completed"
    replay = client.request("DELETE", base, json={"expected_version": preview["version"]})
    assert replay.status_code == 202 and replay.json()["status"] == "completed"
    with services.sessions() as session:
        assert session.get(db.CleanupJob, accepted.json()["id"]) is None


def test_http_delete_withdraws_queued_run(client, services):
    chat = client.post("/api/conversations", json={}).json()
    base = "/api/conversations/" + chat["id"]
    run = client.post(base + "/messages", json={"content": "待执行", "request_key": db.new_id()}).json()
    preview = client.get(base + "/deletion-preview").json()
    assert preview["eligible"] and preview["active_run_ids"] == []
    response = client.request("DELETE", base, json={"expected_version": preview["version"]})
    assert response.status_code == 202
    with services.sessions() as session:
        assert session.get(db.Run, run["id"]).status == "cancelled"


@pytest.mark.parametrize("status", ["paused", "waiting_input", "running"])
def test_delete_preview_distinguishes_suspended_from_running(client, services, status):
    chat = client.post("/api/conversations", json={}).json()
    base = "/api/conversations/" + chat["id"]
    run = client.post(base + "/messages", json={"content": "删除边界", "request_key": db.new_id()}).json()
    question_id = None
    with services.sessions.begin() as session:
        session.get(db.Run, run["id"]).status = status
        if status == "waiting_input":
            question_id = db.new_id()
            session.add(db.RunQuestion(id=question_id, run_id=run["id"], root_id=run["id"],
                tool_call_id="pause-question", kind="clarification", request={"question": "补问"},
                authority_epoch=0))
    preview = client.get(base + "/deletion-preview").json()
    assert preview["has_hard_blockers"] is False
    assert preview["active_run_ids"] == ([run["id"]] if status == "running" else [])
    response = client.request("DELETE", base, json={"expected_version": preview["version"]})
    assert response.status_code == (409 if status == "running" else 202)
    with services.sessions() as session:
        assert session.get(db.Run, run["id"]).status == ("running" if status == "running" else "cancelled")
        if question_id:
            assert session.get(db.RunQuestion, question_id).status == "cancelled"


def test_delete_preview_counts_only_exclusive_temporary_assets(client, services, tmp_path):
    services.sessions.configure(info={"file_store": FileStore(tmp_path)})
    chat = client.post("/api/conversations", json={}).json()
    path = "/api/conversations/" + chat["id"]
    run = client.post(path + "/messages", json={"content": "计数", "request_key": db.new_id()}).json()
    clean = client.get(path + "/deletion-preview").json()["counts"]
    assert (clean["unpublished_drafts"], clean["exclusive_temp_sources"]) == (0, 0)
    for title in ("仅当前会话", "材料库也保留"):
        response = client.post("/api/sources/text", json={"title": title, "content": title, "conversation_id": chat["id"]})
        assert response.is_success, response.text
    shared = response.json()
    with services.sessions.begin() as session:
        session.add(db.SourceUse(source_id=shared["id"], owner_kind="library", owner_id="default"))
    draft = services.knowledge.create_draft(run["id"], [{"action": "create", "title": "临时草稿", "body": "待确认的内容"}])
    with services.sessions.begin() as session:
        session.get(db.ChangeSet, draft["id"]).retention_intent = "temporary"
    preview = client.get(path + "/deletion-preview").json()
    assert preview["counts"]["unpublished_drafts"] == 1
    assert preview["counts"]["exclusive_temp_sources"] == 1


@pytest.mark.parametrize("child_status", ["paused", "interrupted"])
def test_delete_preview_blocks_suspended_children(client, services, child_status):
    chat = services.jobs.create_conversation()
    base = f"/api/conversations/{chat['id']}"
    root = services.jobs.enqueue(chat["id"], "根运行", request_key="parent", delegation=True)
    assert services.jobs.claim("parent-worker", run_id=root["id"], generation=1)
    child = services.jobs.start_child(root["id"], "子研究")
    with services.sessions.begin() as session:
        session.get(db.Run, root["id"]).status = "paused"
        session.get(db.Run, child["id"]).status = child_status
    preview = client.get(base + "/deletion-preview").json()
    assert preview["eligible"] is False and preview["has_hard_blockers"] is True
    assert preview["blockers"] == [f"run:{child['id']}:{child_status}"]
    assert client.request("DELETE", base, json={"expected_version": preview["version"]}).status_code == 409


@pytest.mark.parametrize("cross_conversation", [False, True])
def test_delete_preview_distinguishes_guidance_target_ownership(client, services, cross_conversation):
    jobs = services.jobs
    chat = jobs.create_conversation()
    base = f"/api/conversations/{chat['id']}"
    root = jobs.enqueue(chat["id"], "先核对日志", request_key="root")
    assert jobs.claim("runner", run_id=root["id"], generation=1)
    source = jobs.enqueue(chat["id"], "补看部署记录", request_key="guide")
    delivery = jobs.guide(source["id"], target_id=root["id"], target_generation=1)
    jobs.pause(root["id"])
    assert jobs.settle_pause(root["id"], "runner", outcome={})["status"] == "paused"
    if cross_conversation:
        other = jobs.create_conversation()
        target = jobs.enqueue(other["id"], "独立任务", request_key="independent")
        with services.sessions.begin() as session:
            session.get(db.MessageDelivery, delivery["id"]).target_root_id = target["id"]
    preview = client.get(base + "/deletion-preview").json()
    assert preview["eligible"] is not cross_conversation
    assert preview["has_hard_blockers"] is cross_conversation
    response = client.request("DELETE", base, json={"expected_version": preview["version"]})
    assert response.status_code == (409 if cross_conversation else 202)
    with services.sessions() as session:
        assert session.get(db.MessageDelivery, delivery["id"]).status == ("pending" if cross_conversation else "stale")


def test_delete_preview_can_cancel_queued_delegated_advance(client, services):
    chat = client.post("/api/conversations", json={}).json()
    task = client.post("/api/learning-tasks", json={
        "conversation_id": chat["id"], "request_key": "delegated", "title": "事务",
        "mode": "delegated", "goal": "理解事务", "units": [{"key": "one", "title": "隔离", "goal": "理解快照"}],
    }).json()
    confirmed = client.post(f"/api/learning-tasks/{task['id']}/confirm", json={"expected_revision": task["revision"]})
    assert confirmed.is_success, confirmed.text
    with services.sessions() as session:
        advance = session.scalar(select(db.LearningAdvance).where(db.LearningAdvance.task_id == task["id"]))
        assert advance.status == "queued"
        advance_id, run_id = advance.id, advance.run_id
    path = f"/api/conversations/{chat['id']}"
    preview = client.get(path + "/deletion-preview").json()
    assert preview["eligible"] and not preview["has_hard_blockers"]
    assert client.request("DELETE", path, json={"expected_version": preview["version"]}).status_code == 202
    with services.sessions() as session:
        assert session.get(db.LearningAdvance, advance_id).status == "cancelled"
        assert session.get(db.Run, run_id).status == "cancelled"
