"""计划答复、实时事件和历史投影使用同一隔离 PostgreSQL 校验。"""

from types import SimpleNamespace

import pytest
from sqlalchemy import select
from test_api_worker import client as client
from test_api_worker import services as services
from test_exec58_plan_and_autopilot import PLAN, ok, start
from test_exec58_plan_and_autopilot import offline_plan_mode as offline_plan_mode
from test_research_experiments import draft, setup_branch

from knowledgeops_agent.app.runs.questions import RunQuestions
from knowledgeops_agent.app.runs.thread_items import project
from knowledgeops_agent.persistence import models as db


def answer(client, services, run_id, choice, *, revision=False):
    jobs = services.jobs
    assert jobs.claim("w", run_id=run_id, generation=jobs.get_run(run_id)["generation"])
    ctx = SimpleNamespace(run_id=run_id, root_id=run_id, worker_id="w", jobs=jobs)
    questions = RunQuestions(jobs)
    request = {**PLAN, "is_revision": True, "revision_reason": "扩大范围"} if revision else PLAN
    q = questions.ensure(ctx, f"plan-{revision}", request, kind="research_plan")
    questions.settle_wait(ctx, {})
    body = dict(expected_revision=q["revision"], choice=choice)
    if choice == "approve_autopilot":
        body["checkpoint_profile"] = "extended"
    url = f"/api/runs/{run_id}/questions/{q['id']}/answer"
    result = ok(client.post(url, json=body))
    assert ok(client.post(url, json=body)) == result
    assert set(result) == {
        "id",
        "run_id",
        "root_id",
        "revision",
        "kind",
        "status",
        "request",
        "answer",
    }
    return result


@pytest.mark.parametrize(
    "choice,revision,extra",
    [
        ("approve_step", False, {"plan_version": 1}),
        ("approve_autopilot", True, {"plan_version": 2}),
        ("skip_plan", False, {"kept_previous": False}),
        ("skip_plan", True, {"kept_previous": True}),
        ("revise", False, {}),
    ],
)
def test_answer_allowlist(client, services, choice, revision, extra):
    _, task = start(client, auto=True)
    rid = task["initial_run_id"]
    if revision:
        answer(client, services, rid, "approve_step")
    q = answer(client, services, rid, choice, revision=revision)
    with services.sessions() as s:
        assert (
            s.get(db.RunQuestion, q["id"]).answer
            == q["answer"]
            == {
                "choice": choice,
                "feedback": "",
                **extra,
            }
        )


def test_live_proposal_precedes_resolution_and_snapshot_deduplicates(client, services):
    _, task = start(client, auto=True)
    rid = task["initial_run_id"]
    q = answer(client, services, rid, "approve_step")
    with services.sessions() as s:
        row = s.get(db.RunQuestion, q["id"])
        events = list(
            s.scalars(
                select(db.ConversationEvent)
                .where(
                    db.ConversationEvent.run_id == rid,
                )
                .order_by(db.ConversationEvent.sequence)
            )
        )
        index = next(i for i, e in enumerate(events) if e.kind == "question_resolved")
        item = dict(
            id=f"plan:{row.id}",
            kind="plan_proposal",
            status="completed",
            question_id=row.id,
            request=row.request,
            answer=row.answer,
            resolved_at=row.updated_at.isoformat(),
        )
        assert events[index - 1].kind == "item_completed"
        assert events[index - 1].data["item"] == item
    snapshot = ok(client.get(f"/api/conversations/{task['home_conversation_id']}/snapshot"))
    assert snapshot["active_question"] is None
    assert [i for i in snapshot["turns"][0]["items"] if i["kind"] == "plan_proposal"] == [item]


@pytest.mark.parametrize("with_text", [False, True])
def test_legacy_questions_without_events(client, services, with_text):
    _, task = start(client, auto=True)
    rid, cid = task["initial_run_id"], task["home_conversation_id"]
    old = {"choice": "approve_step", "feedback": ""}
    with services.sessions.begin() as s:
        run = s.get(db.Run, rid)
        for i, status in enumerate(["answered", "stale", "cancelled", "pending", "answered"]):
            row = db.RunQuestion(
                id=f"q{i}",
                root_id=rid,
                run_id=rid,
                authority_epoch=run.authority_epoch,
                tool_call_id=f"call{i}",
                kind="research_plan",
                request=PLAN,
                status=status,
                answer=old if status == "answered" else None,
            )
            s.add(row)
            s.flush()
            if status != "answered":
                event = SimpleNamespace(kind="question_answered", data={"question_id": row.id})
                assert [k for k, _ in project(s, run, event, {})] == ["question_resolved"]
        if with_text:
            s.add(
                db.ChatMessage(
                    conversation_id=cid,
                    run_id=rid,
                    role="assistant",
                    content="结论",
                    user_sequence=run.conversation_sequence or 0,
                )
            )
    items = ok(client.get(f"/api/conversations/{cid}/snapshot"))["turns"][0]["items"]
    assert [i["id"] for i in items if i["kind"] == "plan_proposal"] == ["plan:q0", "plan:q4"]
    if with_text:
        assert items.pop()["content"] == "结论"
    assert items[-1]["id"] == "plan:q4"
    assert items[-1]["answer"] == old and items[-1]["request"] == PLAN


def test_only_active_experiment_series_count(client, services, tmp_path):
    _, chat, _, node = setup_branch(client, services, tmp_path)
    sid = draft(services, chat, node)["id"]
    with services.sessions.begin() as s:
        s.get(db.ResearchExperimentSeries, sid).status = "archived"
    draft(services, chat, node, call="active")
    counts = ok(client.get(f"/api/conversations/{chat}/research-task"))["workbench"]["counts"]
    assert counts["experiments_total"] == counts["experiments_pending"] == 0
    assert counts["experiment_series_total"] == 1
