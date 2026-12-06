"""复现已经提交中断终态之后，旧执行者才到达提交边界的顺序。"""

import json
from types import SimpleNamespace

import pytest
from sqlalchemy import select
from test_api_worker import client as _client
from test_api_worker import services as _services
from test_redis_runtime import redis_case as _redis_case

from knowledgeops_agent.app.runs.children import ChildRuns
from knowledgeops_agent.app.runs.events import RedisEventBridge
from knowledgeops_agent.app.runs.questions import QuestionAnswer, RunQuestions
from knowledgeops_agent.app.runs.watchdog import STALL_REASON, ProgressWatchdog
from knowledgeops_agent.persistence.models import (
    AssetReference,
    ChatMessage,
    ConversationEvent,
    RunDispatch,
)

client, services, redis_case = _client, _services, _redis_case


def claim_run(jobs):
    cid = jobs.create_conversation()["id"]
    run = jobs.enqueue(cid, "核对任务", request_key="round2")
    assert jobs.claim("worker", run_id=run["id"], generation=1)
    return run


@pytest.mark.parametrize("settlement", ["pause", "question", "children"])
def test_late_worker_settlement_preserves_interruption_and_does_not_dispatch(services, settlement):
    jobs = services.jobs
    rid = claim_run(jobs)["id"]
    context = SimpleNamespace(jobs=jobs, run_id=rid, root_id=rid, worker_id="worker")
    questions = RunQuestions(jobs)
    if settlement == "pause":
        jobs.pause(rid)
    elif settlement == "question":
        question = questions.ensure(context, "clarify-one", {"question": "比较哪两份材料？"})
        questions.answer(rid, question["id"], QuestionAnswer(expected_revision=1, kind="text", value="A 与 B"))
    else:
        child = jobs.start_child(rid, "核对材料 A")
        assert jobs.claim("child", run_id=child["id"], generation=1)
        jobs.finish(child["id"], "child", outcome={"answer": "材料已核对。"})
    jobs.finish(rid, "worker", status="interrupted", reason=STALL_REASON)
    events = jobs.events(rid)

    if settlement == "pause":
        result = jobs.settle_pause(rid, "worker", outcome={"answer": "过期回调"})
    elif settlement == "question":
        result = questions.settle_wait(context, {"answer": "过期回调"})
    else:
        result = ChildRuns(jobs).wait(rid, "worker", [child["id"]])
    assert (result["status"], result["generation"], result["stop_reason"]) == ("interrupted", 1, STALL_REASON)
    assert jobs.events(rid) == events
    with services.sessions() as session:
        assert list(session.scalars(select(RunDispatch.generation).where(RunDispatch.run_id == rid))) == [1]


def test_watchdog_with_old_generation_cannot_interrupt_reused_worker_id(services):
    jobs = services.jobs
    rid = claim_run(jobs)["id"]
    jobs.finish(rid, "worker", status="interrupted")
    assert jobs.resume(rid)["generation"] == 2
    assert jobs.claim("worker", run_id=rid, generation=2)
    watchdog = ProgressWatchdog(0)

    assert jobs.interrupt_stalled(rid, "worker", 1, watchdog) is False
    assert jobs.get_run(rid)["status"] == "running" and not watchdog.interrupted.is_set()
    assert jobs.interrupt_stalled(rid, "worker", 2, watchdog) is True
    assert jobs.get_run(rid)["status"] == "interrupted"


def test_late_abort_redacts_diagnostics_and_keeps_terminal_conversation_cursor(services, redis_case):
    url, redis, prefix = redis_case
    jobs = services.jobs
    bridge = RedisEventBridge(redis, url, prefix)
    jobs.event_bridge = bridge
    rid = claim_run(jobs)["id"]
    jobs.append_event(rid, "model_delta", {"call_id": "blocked-step", "text": "已刷盘片段"})
    delta_sequence = jobs.events(rid)[-1]["sequence"]
    jobs.finish(rid, "worker", status="interrupted", reason=STALL_REASON)
    terminal_sequence = jobs.events(rid)[-1]["sequence"]

    assert jobs.abort_model_stream(
        rid, "blocked-step", worker_id="worker", pending_kind="model_delta", pending_text="延迟的正文",
    ) == ""
    diagnostics = jobs.events(rid)
    assert diagnostics[-1]["sequence"] == terminal_sequence
    assert diagnostics[delta_sequence - 1]["data"] == {"call_id": "blocked-step", "aborted": True}
    cached = [json.loads(fields[b"event"]) for _, fields in redis.xrange(bridge.key(rid))]
    assert all(row["sequence"] != delta_sequence for row in cached)
    with services.sessions() as session:
        final = session.scalar(select(ConversationEvent).where(
            ConversationEvent.run_id == rid,
        ).order_by(ConversationEvent.sequence.desc()).limit(1))
        assert final.kind == "turn_interrupted"


@pytest.mark.parametrize("kind", ["waiting_approval", "execution_unknown", "research_finalizing"])
def test_interrupted_snapshot_does_not_offer_resume_for_reconciliation_states(client, services, kind):
    jobs = services.jobs
    run = claim_run(jobs)
    jobs.finish(run["id"], "worker", status="interrupted", reason=STALL_REASON, outcome={"kind": kind})
    response = client.get(f"/api/conversations/{run['conversation_id']}/snapshot")
    assert response.status_code == 200
    assert response.json()["turns"][0]["resumable"] is False


def test_finish_removes_legacy_stopped_answer_and_its_asset_references(services):
    jobs = services.jobs
    run = claim_run(jobs)
    source = services.sources.import_text("固定来源", "可核对的来源原文。")
    with jobs.sessions.begin() as session:
        # 模拟旧版本已领取新代次，但仍保留上个代次的停止正文。
        prior = ChatMessage(
            conversation_id=run["conversation_id"], run_id=run["id"], role="assistant",
            content=f"未完成 [固定来源](/api/sources/{source['id']})",
            protocol_payload={"stopped_by_user": True},
        )
        session.add(prior)
        session.flush()
        prior_id = prior.id
        reference = select(AssetReference).where(
            AssetReference.owner_kind == "message", AssetReference.owner_id == prior_id,
        )
        assert session.scalar(reference)
    jobs.finish(run["id"], "worker", outcome={"answer": "最终答复"})
    messages = jobs.messages(run["conversation_id"])
    assert [row["content"] for row in messages if row["role"] == "assistant"] == ["最终答复"]
    with jobs.sessions() as session:
        assert session.scalar(reference) is None
