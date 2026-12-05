"""插话与队列的 HTTP、事务和模型历史合同。"""

from concurrent.futures import ThreadPoolExecutor
from threading import Barrier

import pytest
from langchain_core.messages import AIMessageChunk, HumanMessage
from langgraph.checkpoint.memory import InMemorySaver
from sqlalchemy import func, select
from test_api_worker import client as _client
from test_api_worker import services as _services
from test_guidance import SteeringProvider
from test_research_autonomy import authorize
from test_research_execution import create_task
from test_runtime import runtime_services as _runtime_services
from test_runtime import setup_run

from knowledgeops_agent.app.runs.guidance import steer
from knowledgeops_agent.persistence.models import (
    AssetReference,
    ChatMessage,
    ConversationEvent,
    ConversationIndexState,
    MCPCall,
    MCPConnection,
    MessageDelivery,
    ResearchPermit,
    Run,
    RunDispatch,
    TaskGrant,
)

client = _client
services = _services
runtime_services = _runtime_services


@pytest.mark.parametrize("operation", ["withdraw", "promote"])
def test_leaving_queue_restores_latest_research_run(client, services, operation):
    cid, task = create_task(client)
    granted = authorize(client, task)
    assert granted.status_code == 200, granted.text
    permit = granted.json()["permit"]
    active_id = permit["run_id"]
    assert services.jobs.claim("research-parent", run_id=active_id, generation=1)
    source = services.sources.import_text("固定来源", "用于验收的测试材料", conversation_id=cid)
    queued = services.jobs.enqueue(cid, f"补充核对[资料](/sources/{source['id']})", request_key="queued-review")
    with services.sessions() as session:
        assert session.get(ResearchPermit, permit["id"]).latest_run_id == queued["id"]
        assert session.scalar(select(AssetReference).where(
            AssetReference.owner_kind == "run_input", AssetReference.owner_id == queued["id"],
        )) is not None

    url = f"/api/runs/{queued['id']}"
    response = (client.delete(url + "/queued-message") if operation == "withdraw" else
                client.post(url + "/guide", json={"target_root_id": active_id, "target_generation": 1}))
    assert response.status_code == 200, response.text
    with services.sessions() as session:
        if operation == "withdraw":
            assert session.scalar(select(AssetReference).where(
                AssetReference.owner_kind == "run_input", AssetReference.owner_id == queued["id"],
            )) is None
        assert session.get(ResearchPermit, permit["id"]).latest_run_id == active_id


def test_queue_edits_and_withdrawal_advance_directory_revision(client, services):
    cid = services.jobs.create_conversation()["id"]
    queued = services.jobs.enqueue(cid, "原排队任务", request_key="queue-directory")
    url = f"/api/runs/{queued['id']}/queued-message"

    def revision():
        with services.sessions() as session:
            return session.get(ConversationIndexState, 1).revision

    before_edit = revision()
    assert client.patch(url, json={"content": "新排队任务"}).status_code == 200
    after_edit = revision()
    assert client.delete(url).status_code == 200
    assert (after_edit, revision()) == (before_edit + 1, before_edit + 2)


def test_child_mcp_approval_projects_to_parent_snapshot_and_stream(client, services):
    jobs = services.jobs
    cid = jobs.create_conversation()["id"]
    root_id = jobs.enqueue(cid, "本轮协作查询", request_key="child-approval-parent")["id"]
    assert jobs.claim("parent", run_id=root_id, generation=1)
    child_id = jobs.start_child(root_id, "核对来源")["id"]
    assert jobs.claim("child", run_id=child_id, generation=1)
    with services.sessions.begin() as session:
        root = jobs._locked(session, root_id)
        connection = MCPConnection(name="模拟历史调用", config={})
        session.add(connection)
        session.flush()
        call = MCPCall(run_id=child_id, connection_id=connection.id, connection_revision=1,
                       tool_call_id="child-call", tool_name="read_record", input_hash="a" * 64,
                       request={"arguments": {"name": "报告"}}, status="pending", authority_epoch=0)
        session.add(call)
        session.flush()
        receipt_id = call.id
        jobs._event(session, root, "mcp_prepared", {"receipt_id": receipt_id, "status": "pending"})
    jobs.finish(child_id, "child", status="interrupted", outcome={"kind": "waiting_approval"})

    snapshot = client.get(f"/api/conversations/{cid}/snapshot")
    assert snapshot.status_code == 200, snapshot.text
    expected = {"id": receipt_id, "run_id": child_id, "root_id": root_id, "protocol": "mcp",
                "tool_name": "read_record", "fingerprint": "a" * 64, "arguments": {"name": "报告"},
                "description": None, "status": "pending"}
    assert snapshot.json()["active_approval"] == expected
    with services.sessions() as session:
        opened = session.scalar(select(ConversationEvent).where(
            ConversationEvent.conversation_id == cid, ConversationEvent.kind == "approval_opened",
        ))
        assert opened.data["approval"] == expected


def test_direct_steer_replays_without_run_and_excludes_pending_from_model_history(client, services):
    jobs = services.jobs
    cid = jobs.create_conversation()["id"]
    root = jobs.enqueue(cid, "原指令", request_key="root", publication_mode="direct")
    jobs.claim("w", run_id=root["id"], generation=1)
    url = f"/api/runs/{root['id']}/steer"
    body = {"request_key": "steer", "expected_generation": 1, "content": "先核对凭据"}
    assert client.get(url + "-receipt", params={"request_key": "steer"}).json() == {"state": "not_accepted"}
    assert client.post(url, json={**body, "expected_generation": 2}).status_code == 409

    barrier = Barrier(2)

    def submit():
        barrier.wait(timeout=5)
        return client.post(url, json=body)

    with ThreadPoolExecutor(max_workers=2) as pool:
        first, second = pool.submit(submit), pool.submit(submit)
        accepted, replay = first.result(timeout=10), second.result(timeout=10)

    assert accepted.status_code == 202, accepted.text
    assert replay.json() == accepted.json()
    receipt = client.get(url + "-receipt", params={"request_key": "steer"}).json()
    delivery = accepted.json()["delivery"]
    assert receipt == {"state": "accepted", "run_id": root["id"], "delivery": delivery}
    assert client.post(url, json={**body, "content": "别的内容"}).status_code == 409
    with services.sessions() as session:
        assert session.scalar(select(func.count()).select_from(Run).where(Run.conversation_id == cid)) == 1
        row = session.get(MessageDelivery, delivery["id"])
        assert row.source_run_id is None and row.request_key == "steer"
        message = session.get(ChatMessage, row.message_id)
        assert message.run_id == root["id"] and message.content == "先核对凭据"
        assert session.get(TaskGrant, root["id"]) is None
    assert jobs.publication_context(root["id"])["message"]["content"] == "原指令"
    assert [row["content"] for row in jobs.messages_for_run(root["id"])] == ["原指令"]


def test_queue_edit_preserves_position_and_withdraw_removes_execution_input(client, services):
    jobs = services.jobs
    cid = jobs.create_conversation()["id"]
    root = jobs.enqueue(cid, "先执行", request_key="first")
    jobs.claim("w", run_id=root["id"], generation=1)
    send_url = f"/api/conversations/{cid}/messages"
    original = {"content": "旧排队内容", "request_key": "second", "publication_mode": "direct"}
    submitted = client.post(send_url, json=original)
    assert submitted.status_code == 202, submitted.text
    queued = submitted.json()
    later = jobs.enqueue(cid, "后排队", request_key="third")
    url = f"/api/runs/{queued['id']}/queued-message"
    edited = client.patch(url, json={"content": "改后的排队内容"})
    assert edited.status_code == 200, edited.text
    assert edited.json()["conversation_sequence"] == queued["conversation_sequence"] < later["conversation_sequence"]
    assert jobs.publication_context(queued["id"])["message"]["content"] == "改后的排队内容"
    assert jobs.get_run(queued["id"])["task"] == "改后的排队内容"
    replay = client.post(send_url, json=original)
    assert replay.status_code == 202 and replay.json()["id"] == queued["id"]
    assert client.post(send_url, json={**original, "content": "不同请求"}).status_code == 409

    assert client.delete(url).status_code == 200
    assert client.delete(url).status_code == 200
    assert jobs.get_run(queued["id"])["outcome"]["kind"] == "withdrawn"
    with services.sessions() as session:
        assert session.get(TaskGrant, queued["id"]) is None
        assert session.scalar(select(ChatMessage.id).where(ChatMessage.run_id == queued["id"])) is None
        assert session.scalar(select(RunDispatch.id).where(RunDispatch.run_id == queued["id"])) is None

    jobs.finish(root["id"], "w")
    claimed_url = f"/api/runs/{later['id']}/queued-message"
    barrier = Barrier(2)

    def race_claim():
        barrier.wait(timeout=5)
        return jobs.claim("w", run_id=later["id"], generation=1)

    with ThreadPoolExecutor(max_workers=1) as pool:
        claim = pool.submit(race_claim)
        barrier.wait(timeout=5)
        patch = client.patch(claimed_url, json={"content": "领取竞态修改"})
        claimed = claim.result(timeout=10)
    assert claimed and claimed["status"] == "running"
    assert patch.status_code in (200, 409)
    assert claimed["task"] == ("领取竞态修改" if patch.status_code == 200 else "后排队")
    assert client.patch(claimed_url, json={"content": "已被领取"}).status_code == 409
    assert client.delete(claimed_url).status_code == 409


def test_fork_before_first_user_message_keeps_original_and_starts_empty(client, services):
    jobs = services.jobs
    cid = jobs.create_conversation()["id"]
    root = jobs.enqueue(cid, "原问题", request_key="original")
    jobs.claim("w", run_id=root["id"], generation=1)
    jobs.finish(root["id"], "w", outcome={"answer": "原回复"})
    url = f"/api/conversations/{cid}"
    original = client.get(url + "/messages").json()
    body = {"before_message_id": original[0]["id"], "request_key": "edit-resend"}
    response = client.post(url + "/fork", json=body)
    assert response.status_code == 201, response.text
    branch = response.json()
    assert branch["message_count"] == 0
    assert client.get(f"/api/conversations/{branch['id']}/messages").json() == []
    assert client.get(url + "/messages").json() == original
    assert client.post(url + "/fork", json=body).json() == branch


def test_new_turn_replaces_exact_paused_generation_in_submission_transaction(client, services):
    jobs = services.jobs
    cid = jobs.create_conversation()["id"]
    root = jobs.enqueue(cid, "暂停前的要求", request_key="initial")
    jobs.claim("w", run_id=root["id"], generation=1)
    jobs.pause(root["id"])
    jobs.settle_pause(root["id"], "w", outcome={})
    url = f"/api/conversations/{cid}/messages"
    body = {"content": "另一个方向", "request_key": "new-direction",
            "replace_paused_run_id": root["id"], "replace_paused_generation": 1}
    assert client.post(url, json={**body, "replace_paused_generation": 2}).status_code == 409
    assert jobs.get_run(root["id"])["status"] == "paused"
    response = client.post(url, json=body)
    assert response.status_code == 202, response.text
    created = response.json()
    assert jobs.get_run(root["id"])["status"] == "cancelled"
    assert client.post(url, json=body).json() == created
    assert jobs.claim("w", run_id=created["id"], generation=1)["task"] == "另一个方向"


def test_mid_tool_steer_skips_remaining_tool_and_precedes_new_thought(runtime_services, monkeypatch):
    module, context, run = setup_run(runtime_services)
    jobs = context.jobs
    segment = context.gateway.client.segment_id
    read = context.sources.read_segment
    actual_reads = []

    def read_then_steer(*args, **kwargs):
        result = read(*args, **kwargs)
        actual_reads.append(result)
        if len(actual_reads) == 1:
            steer(jobs, context.gateway.ledger, run["id"], request_key="mid-tool",
                  expected_generation=1, content="到此为止，解释刚查到的内容")
        return result

    class ToolBatchProvider(SteeringProvider):
        def stream(self, messages, **_kwargs):
            self.turn += 1
            if self.turn == 1:
                yield AIMessageChunk(content="", tool_call_chunks=[
                    {"name": "read_source", "args": f'{{"segment_id":"{segment}"}}',
                     "id": f"read-{index}", "index": index}
                    for index in range(2)
                ])
                return
            yield AIMessageChunk(content="已根据材料核对。")

    monkeypatch.setattr(context.sources, "read_segment", read_then_steer)
    context.gateway.client = ToolBatchProvider(context, run)
    graph = module.build_agent(context, checkpointer=InMemorySaver())
    state = graph.invoke({"messages": [HumanMessage(run["task"])]},
                         {"configurable": {"thread_id": run["id"]}}, context=context)
    assert state["messages"][-1].content == "已根据材料核对。"
    assert len(actual_reads) == 1
    events = jobs.events(run["id"])
    started, = [e for e in events if e["kind"] == "tool_started"]
    finished, = [e for e in events if e["kind"] == "tool_finished"]
    skipped, = [e for e in events if e["kind"] == "tool_skipped"]
    applied, = [e for e in events if e["kind"] == "guidance_applied"]
    assert started["data"]["tool_call_id"] == finished["data"]["tool_call_id"]
    assert {started["data"]["tool_call_id"], skipped["data"]["tool_call_id"]} == {"read-0", "read-1"}
    assert finished["sequence"] < skipped["sequence"] < applied["sequence"]
