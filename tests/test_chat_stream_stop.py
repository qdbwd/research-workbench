"""流式停止走真实 Worker、控制事务、业务库和账本，仅供应商离线。"""

import asyncio
import json
from concurrent.futures import ThreadPoolExecutor
from threading import Event
from time import monotonic, sleep

import pytest
from langchain_core.messages import AIMessageChunk
from langgraph.checkpoint.memory import InMemorySaver
from sqlalchemy import select
from test_api_worker import client as _client
from test_api_worker import services as _services
from test_redis_runtime import redis_case as _redis_case
from test_runtime import DraftProvider

from knowledgeops_agent.app.runs.events import RedisEventBridge
from knowledgeops_agent.app.runs.worker import execute_run
from knowledgeops_agent.persistence.models import (
    ChatMessage,
    ContinuationSnapshot,
    ConversationEvent,
    ModelStep,
)

services = _services
client = _client
redis_case = _redis_case


class SilentProvider:
    invoke = DraftProvider.invoke

    def __init__(self, delay=3):
        self.stalled = Event()
        self.closed = Event()
        self.followup_input = []
        self.fragment = "这一句尚未输出完"
        self.delay = delay

    def bind_tools(self, tools):
        return self

    def stream(self, messages, **kwargs):
        # 为旧同步入口保留同样的行为，保证红证据来自该入口无法打断阻塞读取。
        try:
            yield AIMessageChunk(content=self.fragment)
            self.stalled.set()
            sleep(self.delay)
            yield AIMessageChunk(content="，这是本应被打断的后半句。")
        finally:
            self.closed.set()

    async def astream(self, messages, **kwargs):
        if self.stalled.is_set():
            self.followup_input = messages
            yield AIMessageChunk(content="新的任务已完成。")
            return
        try:
            yield AIMessageChunk(content=self.fragment)
            self.stalled.set()
            await asyncio.sleep(self.delay)
            yield AIMessageChunk(content="，这是本应被打断的后半句。")
        finally:
            self.closed.set()


def test_stop_closes_silent_stream_and_carries_visible_response_into_next_prompt(client, services, redis_case):
    url, redis, prefix = redis_case
    bridge = RedisEventBridge(redis, url, prefix)
    services.jobs.event_bridge = bridge
    conversation = services.jobs.create_conversation()
    run = services.jobs.enqueue(conversation["id"], "分析原因", request_key="slow-answer")
    provider = SilentProvider()
    services.gateway.enabled, services.gateway.client = True, provider
    saver = InMemorySaver()
    previous_delta = {"call_id": "previous-step", "text": "已完成的上一段"}
    services.jobs.append_event(run["id"], "model_delta", previous_delta)
    services.jobs.append_event(run["id"], "model_finished", {"call_id": "previous-step"})

    with ThreadPoolExecutor(max_workers=1) as workers:
        active = workers.submit(
            execute_run, run["id"], run["generation"], services=services, checkpointer=saver,
        )
        assert provider.stalled.wait(8), "离线供应商未开始流式响应"
        services.jobs.cancel(run["id"])
        assert provider.closed.wait(1), "停止未能及时关闭等待下一块的供应商流"
        result = active.result(timeout=3)

    assert result["status"] == "cancelled"
    records = services.gateway.ledger.records(root_id=run["id"])
    attempt = next(record for record in records if record["request"]["stream"])
    assert attempt["status"] == "cancelled"
    assert attempt["error"] is None and attempt["usage"] is None and attempt["response"] is None
    assert services.gateway.ledger.summary(run["id"])["root_used"] == len(records)
    assert services.gateway.ledger.pending_root_calls(run["id"]) == []

    with services.sessions() as session:
        projected = session.execute(select(ConversationEvent.kind, ConversationEvent.data).where(
            ConversationEvent.run_id == run["id"],
        ).order_by(ConversationEvent.sequence)).all()
    delta = next(data for kind, data in projected if kind == "item_delta" and data.get("delta") == provider.fragment)
    assert any(
        kind == "item_completed" and data["item"]["id"] == delta["item"]["id"] and data["item"]["aborted"]
        for kind, data in projected
    )
    diagnostics = services.jobs.events(run["id"])
    assert [row["sequence"] for row in diagnostics] == list(range(1, diagnostics[-1]["sequence"] + 1))
    diagnostic_deltas = [row for row in diagnostics if row["kind"] == "model_delta"]
    assert diagnostic_deltas[0]["data"] == previous_delta
    cancelled_delta = diagnostic_deltas[1]
    assert cancelled_delta["data"]["aborted"] is True and "text" not in cancelled_delta["data"]
    cached_rows = [json.loads(fields[b"event"]) for _, fields in redis.xrange(bridge.key(run["id"]))]
    assert any(row["data"] == previous_delta for row in cached_rows if row["kind"] == "model_delta")
    assert all("text" not in row["data"] for row in cached_rows if row["sequence"] == cancelled_delta["sequence"])
    answers = [row for row in services.jobs.messages(conversation["id"]) if row["role"] == "assistant"]
    assert [row["content"] for row in answers] == [provider.fragment]
    assert any(
        kind == "item_completed" and data["item"].get("message_id") == answers[0]["id"]
        for kind, data in projected
    )
    with services.sessions() as session:
        assert session.get(ChatMessage, answers[0]["id"]).protocol_payload["stopped_by_user"] is True
    branch = client.post(f"/api/conversations/{conversation['id']}/fork", json={
        "request_key": "fork-stopped", "up_to_message_id": answers[0]["id"],
    })
    assert branch.status_code == 201, branch.text
    with services.sessions() as session:
        snapshot = session.scalar(select(ContinuationSnapshot).where(
            ContinuationSnapshot.conversation_id == branch.json()["id"],
        ))
        assert snapshot.content["messages"][-1]["data"]["content"] == (
            provider.fragment + "\n\n[以上回复生成至此处被用户手动停止]"
        )
    saved = saver.get({"configurable": {"thread_id": run["checkpoint_id"]}})
    assert all(provider.fragment not in row.text for row in saved["channel_values"]["messages"])
    followup = services.jobs.enqueue(conversation["id"], "继续", request_key="after-stop")
    assert execute_run(
        followup["id"], followup["generation"], services=services, checkpointer=saver,
    )["status"] == "completed"
    assert provider.followup_input
    user_and_ai = [row for row in provider.followup_input if row.type in {"human", "ai"}]
    assert [row.type for row in user_and_ai[-3:]] == ["human", "ai", "human"]
    assert provider.fragment in user_and_ai[-2].text
    assert "[以上回复生成至此处被用户手动停止]" in user_and_ai[-2].text


def test_short_fragment_flushes_during_upstream_silence(services):
    class SparseProvider(SilentProvider):
        async def astream(self, messages, **kwargs):
            try:
                yield AIMessageChunk(content=self.fragment)
                self.stalled.set()
                # 保持上游静默直到取消，第二个分块或流结束不会代替定时刷盘。
                await asyncio.Event().wait()
            finally:
                self.closed.set()

    conversation = services.jobs.create_conversation()
    run = services.jobs.enqueue(conversation["id"], "分析原因", request_key="sparse-chunks")
    provider = SparseProvider()
    services.gateway.enabled, services.gateway.client = True, provider

    with ThreadPoolExecutor(max_workers=1) as workers:
        future = workers.submit(
            execute_run, run["id"], run["generation"], services=services, checkpointer=InMemorySaver(),
        )
        assert provider.stalled.wait(8)
        deadline = monotonic() + 5
        try:
            while monotonic() < deadline:
                if any(
                    row["kind"] == "model_delta" and row["data"]["text"] == provider.fragment
                    for row in services.jobs.events(run["id"])
                ):
                    break
                sleep(0.025)
            else:
                raise AssertionError("等待下一块期间，短正文没有按时间阈值落盘")
        finally:
            services.jobs.cancel(run["id"])
        assert future.result(timeout=3)["status"] == "cancelled"


@pytest.mark.parametrize("kind", ["reasoning", "tool"])
def test_stop_without_visible_text_keeps_no_empty_message_or_tool_proposal(services, kind):
    class Provider(SilentProvider):
        async def astream(self, messages, **kwargs):
            try:
                if kind == "reasoning":
                    yield AIMessageChunk(content="", additional_kwargs={"reasoning_content": "未完成的思考"})
                else:
                    yield AIMessageChunk(content="", tool_call_chunks=[
                        {"name": "read_source", "id": "unfinished", "args": "{", "index": 0},
                    ])
                self.stalled.set()
                await asyncio.sleep(self.delay)
            finally:
                self.closed.set()

    jobs = services.jobs
    cid = jobs.create_conversation()["id"]
    run = jobs.enqueue(cid, "查看资料", request_key="stop-without-body")
    provider = Provider()
    services.gateway.enabled, services.gateway.client = True, provider
    with ThreadPoolExecutor(max_workers=1) as workers:
        future = workers.submit(execute_run, run["id"], 1, services=services, checkpointer=InMemorySaver())
        assert provider.stalled.wait(8)
        jobs.cancel(run["id"])
        assert future.result(timeout=3)["status"] == "cancelled"
    assert all(row["role"] != "assistant" for row in jobs.messages(cid))
    with services.sessions() as session:
        snapshot = session.scalar(select(ContinuationSnapshot).where(ContinuationSnapshot.run_id == run["id"]))
        assert [message["type"] for message in snapshot.content["messages"]] == ["human"]


def test_stalled_stream_is_interrupted_and_requires_manual_resume(client, services, monkeypatch):
    monkeypatch.setattr(services, "settings", services.settings.model_copy(update={"run_stall_timeout_seconds": 1.2}))
    jobs = services.jobs
    conversation = jobs.create_conversation()
    run = jobs.enqueue(conversation["id"], "分析原因", request_key="stall")
    provider = SilentProvider(delay=8)
    services.gateway.enabled, services.gateway.client = True, provider
    with ThreadPoolExecutor(max_workers=1) as workers:
        future = workers.submit(execute_run, run["id"], 1, services=services, checkpointer=InMemorySaver())
        assert provider.stalled.wait(8)
        assert provider.closed.wait(4), "看门狗应先于离线供应商关闭阻塞流"
        result = future.result(timeout=3)
    assert result["status"] == "interrupted"
    assert "长时间无进展" in result["stop_reason"]
    snapshot = client.get(f"/api/conversations/{conversation['id']}/snapshot").json()
    assert snapshot["turns"][0]["resumable"] is True
    with services.sessions() as session:
        final = session.scalar(select(ConversationEvent).where(
            ConversationEvent.run_id == run["id"],
        ).order_by(ConversationEvent.sequence.desc()).limit(1))
        assert final.kind == "turn_interrupted"
        assert final.data["turn"]["resumable"] is True
    assert jobs.claim("duplicate", run_id=run["id"], generation=1) is None
    assert all(row["role"] != "assistant" for row in jobs.messages(conversation["id"]))
    next_run = jobs.enqueue(conversation["id"], "下一条", request_key="after-stall")
    assert jobs.claim("freed", run_id=next_run["id"], generation=1)["status"] == "running"


def test_cancelled_model_stream_can_resume_by_explicit_request(client, services):
    jobs = services.jobs
    conversation = jobs.create_conversation()
    run = jobs.enqueue(conversation["id"], "继续同一项调查", request_key="resume-after-stop")
    provider = SilentProvider()
    services.gateway.enabled, services.gateway.client = True, provider
    saver = InMemorySaver()
    with ThreadPoolExecutor(max_workers=1) as workers:
        active = workers.submit(execute_run, run["id"], run["generation"], services=services, checkpointer=saver)
        assert provider.stalled.wait(8)
        assert client.post(f"/api/runs/{run['id']}/cancel").status_code == 200
        assert provider.closed.wait(1)
        assert active.result(timeout=3)["status"] == "cancelled"

    resumed = client.post(f"/api/runs/{run['id']}/resume", json={})
    assert resumed.status_code == 202, resumed.text
    assert [row["role"] for row in jobs.messages(conversation["id"])] == ["user"]
    generation = resumed.json()["generation"]
    assert generation == run["generation"] + 1
    result = execute_run(run["id"], generation, services=services, checkpointer=saver)
    assert result["status"] == "completed", result
    assert result["outcome"]["answer"] == "新的任务已完成。"
    messages = jobs.messages(conversation["id"])
    assert [(row["role"], row["content"]) for row in messages] == [
        ("user", run["task"]), ("assistant", "新的任务已完成。"),
    ]
    branch = client.post(f"/api/conversations/{conversation['id']}/fork", json={
        "request_key": "fork-after-explicit-resume", "up_to_message_id": messages[-1]["id"],
    })
    assert branch.status_code == 201, branch.text
    with services.sessions() as session:
        forked = session.scalar(select(ContinuationSnapshot).where(
            ContinuationSnapshot.conversation_id == branch.json()["id"],
        ))
        assert [message["type"] for message in forked.content["messages"]] == ["human", "ai"]
    attempts = [record for record in services.gateway.ledger.records(root_id=run["id"])
                if record["request"]["stream"]]
    assert [record["status"] for record in attempts] == ["cancelled", "succeeded"]
    with services.sessions() as session:
        steps = list(session.scalars(select(ModelStep).where(ModelStep.run_id == run["id"])))
    assert len({step.call_id for step in steps}) == 2
    assert any(step.step_key.endswith(f":retry:{generation}") for step in steps)


def test_manual_stop_during_answer_repair_replaces_rejected_text(services):
    class RepairProvider(SilentProvider):
        first = True

        async def astream(self, messages, **kwargs):
            if self.first:
                self.first = False
                yield AIMessageChunk(content="规则[伪造](/api/evidence/not-a-real-id)")
                return
            async for chunk in super().astream(messages, **kwargs):
                yield chunk

    jobs = services.jobs
    cid = jobs.create_conversation()["id"]
    run = jobs.enqueue(cid, "核对规则", request_key="stop-during-repair")
    provider = RepairProvider()
    services.gateway.enabled, services.gateway.client = True, provider
    with ThreadPoolExecutor(max_workers=1) as workers:
        future = workers.submit(execute_run, run["id"], 1, services=services, checkpointer=InMemorySaver())
        assert provider.stalled.wait(8)
        assert any(row["kind"] == "answer_validation" for row in jobs.events(run["id"]))
        jobs.cancel(run["id"])
        assert future.result(timeout=3)["status"] == "cancelled"
    with services.sessions() as session:
        snapshot = session.scalar(select(ContinuationSnapshot).where(ContinuationSnapshot.run_id == run["id"]))
        messages = snapshot.content["messages"]
        assert [message["type"] for message in messages] == ["human", "ai"]
        assert messages[-1]["data"]["content"] == provider.fragment + "\n\n[以上回复生成至此处被用户手动停止]"
