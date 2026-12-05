"""流式停止走真实 Worker、控制事务、业务库和账本，仅供应商离线。"""

import asyncio
import json
from concurrent.futures import ThreadPoolExecutor
from threading import Event
from time import monotonic, sleep

from langchain_core.messages import AIMessageChunk
from langgraph.checkpoint.memory import InMemorySaver
from sqlalchemy import select
from test_api_worker import client as _client
from test_api_worker import services as _services
from test_redis_runtime import redis_case as _redis_case
from test_runtime import DraftProvider

from knowledgeops_agent.app.runs.events import RedisEventBridge
from knowledgeops_agent.app.runs.worker import execute_run
from knowledgeops_agent.persistence.models import ConversationEvent, ModelStep

services = _services
client = _client
redis_case = _redis_case


class SilentProvider:
    invoke = DraftProvider.invoke

    def __init__(self):
        self.stalled = Event()
        self.closed = Event()
        self.followup_input = []
        self.fragment = "这一句尚未输出完"

    def bind_tools(self, tools):
        return self

    def stream(self, messages, **kwargs):
        # 为旧同步入口保留同样的行为，保证红证据来自该入口无法打断阻塞读取。
        try:
            yield AIMessageChunk(content=self.fragment)
            self.stalled.set()
            sleep(3)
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
            await asyncio.sleep(3)
            yield AIMessageChunk(content="，这是本应被打断的后半句。")
        finally:
            self.closed.set()


def test_stop_closes_silent_stream_and_excludes_partial_response_from_next_prompt(services, redis_case):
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
    assert all(row["role"] != "assistant" for row in services.jobs.messages(conversation["id"]))
    saved = saver.get({"configurable": {"thread_id": run["checkpoint_id"]}})
    assert all(provider.fragment not in row.text for row in saved["channel_values"]["messages"])
    followup = services.jobs.enqueue(conversation["id"], "换个问题", request_key="after-stop")
    assert execute_run(
        followup["id"], followup["generation"], services=services, checkpointer=saver,
    )["status"] == "completed"
    assert provider.followup_input
    assert all(provider.fragment not in row.text for row in provider.followup_input)


def test_short_fragment_flushes_during_upstream_silence(services):
    conversation = services.jobs.create_conversation()
    run = services.jobs.enqueue(conversation["id"], "分析原因", request_key="sparse-chunks")
    provider = SilentProvider()
    services.gateway.enabled, services.gateway.client = True, provider

    with ThreadPoolExecutor(max_workers=1) as workers:
        future = workers.submit(
            execute_run, run["id"], run["generation"], services=services, checkpointer=InMemorySaver(),
        )
        assert provider.stalled.wait(8)
        deadline = monotonic() + 0.8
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
    generation = resumed.json()["generation"]
    assert generation == run["generation"] + 1
    result = execute_run(run["id"], generation, services=services, checkpointer=saver)
    assert result["status"] == "completed", result
    assert result["outcome"]["answer"] == "新的任务已完成。"
    attempts = [record for record in services.gateway.ledger.records(root_id=run["id"])
                if record["request"]["stream"]]
    assert [record["status"] for record in attempts] == ["cancelled", "succeeded"]
    with services.sessions() as session:
        steps = list(session.scalars(select(ModelStep).where(ModelStep.run_id == run["id"])))
    assert len({step.call_id for step in steps}) == 2
    assert any(step.step_key.endswith(f":retry:{generation}") for step in steps)
