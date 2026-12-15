"""在隔离业务库验证分级预算及真正的研发 Run。"""

import os
import time
from uuid import uuid4

import pytest
from celery.contrib.testing.worker import start_worker
from redis import Redis
from test_research_execution import BriefReader, create_task, submit
from test_research_execution import client as research_client
from test_research_execution import services as research_services

from knowledgeops_agent.app.runs.queue import TASK_NAME, OutboxPublisher, create_queue
from knowledgeops_agent.app.runs.worker import execute_run, open_checkpointer
from knowledgeops_agent.harness.models.gateway import ModelBudgetExceeded
from knowledgeops_agent.harness.models.validation import OUTPUT_LIMIT_FAILURE, PROTOCOL_FAILURE

client = research_client
services = research_services


def test_pending_human_message_is_claimed_before_autonomous_root(client, services):
    from test_research_experiments import draft, lock, setup_branch

    _, chat, base, node = setup_branch(
        client, services, services.settings.source_storage_root.parent
    )
    sid = draft(services, chat, node)["id"]
    lock(client, base, sid)
    automatic = client.post(
        base + f"/experiment-series/{sid}/auto-loop", json={"operation_id": "go", "action": "start"}
    ).json()["auto_loop_config"]["pending_run_id"]
    human = submit(client, chat, "human-priority")
    assert services.jobs.claim("automatic-too-early", run_id=automatic, generation=1) is None
    selected = services.jobs.claim(
        "human-first", run_id=human["id"], generation=human["generation"]
    )
    assert selected["id"] == human["id"]


def test_research_queue_checkpoint_and_limit(client, services):
    chat, task = create_task(client)
    provider = BriefReader()
    services.gateway.enabled, services.gateway.client = True, provider
    first_id = submit(client, chat)["id"]
    broker = os.environ["TEST_REDIS_URL"]
    assert broker.endswith("/15") and services.engine.url.database == "knowledgeops_test"

    def consume(run_id, generation):
        return execute_run(run_id, generation, services=services)

    queue_name = "research-" + uuid4().hex
    queue = create_queue(broker, handler=consume, queue_name=queue_name)
    assert TASK_NAME in queue.tasks
    publisher = OutboxPublisher(services.sessions, queue)

    def wait_for(run_id, status):
        deadline = time.monotonic() + 25
        while time.monotonic() < deadline:
            run = services.jobs.get_run(run_id)
            if run["status"] == status:
                return run
            assert run["status"] in {"queued", "running"}, run
            time.sleep(0.05)
        raise AssertionError(f"Expected {status} after Redis delivery: {run}")

    try:
        with start_worker(
            queue, pool="solo", concurrency=1, perform_ping_check=False, shutdown_timeout=10
        ):
            assert publisher.publish_due() == 1
            first = wait_for(first_id, "completed")
            second_id = services.jobs.enqueue(
                chat, "继续", request_key="second", budgets={"model_requests": 1}
            )["id"]
            assert second_id != first_id
            ledger = services.gateway.ledger
            reserved = ledger.reserve(second_id, second_id, "agent", [], root_limit=1)
            ledger.finish(reserved, error="offline", duration_ms=1)
            assert publisher.publish_due() == 1
            stopped = wait_for(second_id, "budget_exhausted")
            assert "HANDOFF.md" in stopped["stop_reason"]
            with open_checkpointer(services) as saver:
                assert (
                    saver.get_tuple({"configurable": {"thread_id": first["checkpoint_id"]}})
                    is not None
                )
    finally:
        queue.close()
        # Celery 删除 worker 不会删除该临时队列的 Kombu 路由键；只回收本用例的 UUID 键。
        with Redis.from_url(broker) as redis:
            redis.delete(queue_name, "_kombu.binding." + queue_name)
    assert ledger.summary(second_id)["root_used"] == 1
    assert len(provider.requests) == 1
    assert (
        sum(
            row["role"] == "user"
            for row in client.get(f"/api/conversations/{chat}/messages").json()
        )
        == 3  # 立题消息和两次人工提交各一条
    )


def test_child_and_retried_model_receipt_share_research_budget(client, services):
    chat, _ = create_task(client)
    jobs = services.jobs
    root_id = jobs.enqueue(chat, "核对", request_key="root", budgets={"model_requests": 2})["id"]
    assert jobs.claim("research-parent", run_id=root_id, generation=1)
    ledger = services.gateway.ledger
    parent = ledger.reserve(root_id, root_id, "agent", [], root_limit=2)
    ledger.finish(parent, error="offline", duration_ms=1)
    child = jobs.start_child(root_id, "独立核对原文", operation_key="source-check")
    assert jobs.claim("research-child", run_id=child["id"], generation=child["generation"])

    def reserve():
        return ledger.reserve_call(
            root_id, child["id"], "agent", [], root_limit=2, call_id="same", input_hash="a" * 64
        )[0]

    first = reserve()
    ledger.finish(first, error="offline", duration_ms=1)
    reserve()
    with pytest.raises(ModelBudgetExceeded):
        ledger.reserve(root_id, child["id"], "agent", [], root_limit=3)
    assert ledger.summary(root_id) == {"root_used": 2, "root_limit": 2}


def test_recovery_requires_explicit_resume_and_preserves_budget(client, services):
    from knowledgeops_agent.persistence.models import Run

    chat, task = create_task(client)
    jobs = services.jobs
    rid = submit(client, chat)["id"]
    assert jobs.claim("before", run_id=rid, generation=1)
    jobs.reserve_tool(rid, "read_source")
    with services.sessions.begin() as session:
        row = session.get(Run, rid)
        row.input_data = {
            **row.input_data,
            "research": {**row.input_data["research"], "permit_id": "legacy"},
        }
    assert jobs.recover_on_startup() == 1
    assert jobs.claim("early", run_id=rid, generation=1) is None
    assert jobs.get_run(rid)["status"] == "interrupted"
    jobs.resume(rid)
    assert jobs.claim("after", run_id=rid, generation=2)["status"] == "running"
    with services.sessions() as session:
        assert session.get(Run, rid).tool_calls == 1
    jobs.cancel(rid)


@pytest.mark.parametrize(
    "reason",
    [
        pytest.param(PROTOCOL_FAILURE, id="protocol"),
        pytest.param(OUTPUT_LIMIT_FAILURE, id="output-limit"),
        pytest.param(
            "模型达到输出上限，回复未完整生成；当前响应不作完成依据，也不继续执行其中的工具指令。"
            "已完成结果保留，可缩小输出要求后发送新任务继续。",
            id="legacy-output-limit",
        ),
    ],
)
def test_manual_retry_after_invalid_output_schedules_clean_run(client, services, reason):
    """协议失败和当前/历史截断停因均保留失败现场并以新消息继续。"""

    chat, task = create_task(client)
    failed_id = submit(client, chat)["id"]
    assert services.jobs.claim("dsml-fail-worker", run_id=failed_id, generation=1)
    services.jobs.finish(
        failed_id,
        "dsml-fail-worker",
        status="failed",
        outcome={"kind": "partial", "answer": ""},
        reason=reason,
    )
    retry = submit(client, chat, "clean")
    assert retry["id"] != failed_id and retry["status"] == "queued"
    assert services.jobs.get_run(failed_id)["status"] == "failed"
