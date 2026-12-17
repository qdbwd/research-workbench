"""Sprint 2 五类离线零付费故障注入可靠性演练（F1–F5）。

严格使用既有隔离基础设施：
- 业务库：`knowledgeops_test` 每例独立临时 schema（`business_sessions` 夹具用后 CASCADE 销毁）；
- 模型账本：`knowledgeops_test` 独立临时账本 schema（与业务 schema 分离，用后 CASCADE 销毁）；
- Redis：既有容器 15 号逻辑库（`redis://redis:6379/15`，每例独立前缀并用后清理）；
- 工作区：pytest `tmp_path` 隔离目录；
- 模型与浏览器：强制关闭外部收费模型与真实浏览器，仅使用确定性离线协议替身。

当环境变量 `FAULT_INJECTION_REPORT_DIR` 设置时，在会话结束时汇总写出真实机器数据
`results.json`（含 `before` / `fault` / `after` 观测快照、耗时 ms 与逐项断言）。
"""

from __future__ import annotations

import asyncio
import json
import os
import selectors
import signal
import socket
import subprocess
import sys
import textwrap
import time
from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
from datetime import UTC, datetime
from pathlib import Path
from threading import Barrier, Event
from uuid import uuid4

import httpx
import pytest
import uvicorn
from fastapi.testclient import TestClient
from langchain_core.messages import AIMessage, AIMessageChunk, HumanMessage, ToolMessage
from langgraph.checkpoint.memory import InMemorySaver
from redis import Redis
from sqlalchemy import create_engine, func, select, text

from knowledgeops_agent.app.application import create_app
from knowledgeops_agent.app.runs.events import RedisEventBridge
from knowledgeops_agent.app.runs.service import RunService
from knowledgeops_agent.app.runs.watchdog import STALL_REASON, ProgressWatchdog
from knowledgeops_agent.app.runs.worker import execute_run
from knowledgeops_agent.app.services import Services
from knowledgeops_agent.core.config import Settings
from knowledgeops_agent.harness.models.gateway import (
    ModelBudgetExceeded,
    ModelGateway,
    ModelLedger,
    prepare_accounting,
)
from knowledgeops_agent.harness.permissions.receipts import CommandJournal
from knowledgeops_agent.harness.tools.policy import ToolPolicyService
from knowledgeops_agent.knowledge.service import KnowledgeService
from knowledgeops_agent.persistence import models as db
from knowledgeops_agent.persistence.files import FileStore
from knowledgeops_agent.sources.service import SourceService

_SCENARIO_REPORTS: dict[str, dict] = {}
_SUITE_STARTED = time.perf_counter()


def _git_commit() -> str:
    try:
        result = subprocess.run(
            ["git", "rev-parse", "HEAD"],
            capture_output=True,
            text=True,
            check=True,
            timeout=5,
        )
        return result.stdout.strip()
    except Exception:
        return "unknown"


def _record_scenario(
    scenario_id: str,
    *,
    title: str,
    started: float,
    before: dict,
    fault: dict,
    after: dict,
    metrics: dict,
    assertions: list[dict],
) -> None:
    _SCENARIO_REPORTS[scenario_id] = {
        "id": scenario_id,
        "title": title,
        "passed": all(item["passed"] for item in assertions),
        "duration_ms": round((time.perf_counter() - started) * 1000, 2),
        "before": before,
        "fault": fault,
        "after": after,
        "metrics": metrics,
        "assertions": assertions,
    }


def _check(assertions: list[dict], name: str, condition: bool, *, expected, actual) -> None:
    assertions.append(
        {
            "name": name,
            "expected": expected,
            "actual": actual,
            "passed": bool(condition),
        }
    )
    assert condition, f"[{name}] expected={expected!r}, actual={actual!r}"


@pytest.fixture(scope="session", autouse=True)
def _fault_injection_report_writer():
    yield
    report_dir = os.environ.get("FAULT_INJECTION_REPORT_DIR")
    if not report_dir or not _SCENARIO_REPORTS:
        return
    ordered = [_SCENARIO_REPORTS[key] for key in sorted(_SCENARIO_REPORTS)]
    payload = {
        "generated_at": datetime.now(UTC).isoformat(),
        "git_commit": _git_commit(),
        "environment": {
            "database": "knowledgeops_test",
            "redis": os.environ.get("TEST_REDIS_URL", ""),
            "model_calls_enabled": os.environ.get("MODEL_CALLS_ENABLED", ""),
            "browser_enabled": os.environ.get("BROWSER_ENABLED", ""),
            "browser_local_attach_enabled": os.environ.get("BROWSER_LOCAL_ATTACH_ENABLED", ""),
            "python_version": sys.version.split()[0],
            "default_worker_concurrency": Settings(_env_file=None).worker_concurrency,
        },
        "summary": {
            "total": len(ordered),
            "passed": sum(1 for item in ordered if item["passed"]),
            "failed": sum(1 for item in ordered if not item["passed"]),
            "total_duration_ms": round((time.perf_counter() - _SUITE_STARTED) * 1000, 2),
        },
        "scenarios": ordered,
    }
    target_dir = Path(report_dir)
    target_dir.mkdir(parents=True, exist_ok=True)
    (target_dir / "results.json").write_text(
        json.dumps(payload, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )


@pytest.fixture
def isolated_env(_test_database_admin, business_sessions, tmp_path):
    """每例构造完全隔离的业务 schema + 独立账本 schema + Redis DB 15 + 临时工作区。"""
    assert os.environ.get("MODEL_CALLS_ENABLED", "").lower() == "false"
    assert os.environ.get("BROWSER_ENABLED", "false").lower() == "false"
    assert os.environ.get("BROWSER_LOCAL_ATTACH_ENABLED", "false").lower() == "false"

    url, admin = _test_database_admin
    biz_engine = business_sessions.kw["bind"]
    with biz_engine.connect() as conn:
        biz_schema = conn.scalar(text("SELECT current_schema()"))
    assert biz_engine.url.database == "knowledgeops_test"
    assert biz_schema and biz_schema.startswith("test_")

    acct_schema = "acct_" + uuid4().hex
    with admin.begin() as conn:
        conn.execute(text(f'CREATE SCHEMA "{acct_schema}"'))

    acct_engine = None
    redis_client = None
    redis_prefix = None
    try:
        acct_engine = create_engine(
            url,
            pool_size=8,
            connect_args={"options": f"-csearch_path={acct_schema}"},
        )
        prepare_accounting(acct_engine)
        ledger_scope = "sprint2-fi-" + uuid4().hex
        ledger = ModelLedger(acct_engine, scope=ledger_scope)

        redis_url = os.environ["TEST_REDIS_URL"]
        redis_client = Redis.from_url(redis_url)
        assert redis_client.connection_pool.connection_kwargs["db"] == 15
        redis_prefix = "sprint2-fi-" + uuid4().hex
        bridge = RedisEventBridge(redis_client, redis_url, redis_prefix)

        workspace_root = tmp_path / "workspace"
        (workspace_root / "work").mkdir(parents=True)
        source_root = tmp_path / "sources"
        source_root.mkdir(parents=True)

        settings = Settings(
            _env_file=None,
            model_calls_enabled=False,
            browser_enabled=False,
            browser_local_attach_enabled=False,
            workspace_root=workspace_root,
            source_storage_root=source_root,
        )
        jobs = RunService(business_sessions, event_bridge=bridge)
        services = Services(
            settings=settings,
            engine=biz_engine,
            sessions=business_sessions,
            jobs=jobs,
            knowledge=KnowledgeService(business_sessions),
            sources=SourceService(business_sessions, source_root),
            gateway=ModelGateway(ledger, enabled=False, client=None),
            runtime_redis=redis_client,
            event_bridge=bridge,
        )
        services.sessions.configure(
            info={**services.sessions.kw.get("info", {}), "file_store": FileStore(workspace_root)}
        )

        yield {
            "services": services,
            "biz_schema": biz_schema,
            "acct_schema": acct_schema,
            "acct_engine": acct_engine,
            "acct_url": acct_engine.url.update_query_dict(
                {"options": f"-csearch_path={acct_schema}"}
            ).render_as_string(hide_password=False),
            "biz_url": biz_engine.url.update_query_dict(
                {"options": f"-csearch_path={biz_schema}"}
            ).render_as_string(hide_password=False),
            "ledger_scope": ledger_scope,
            "redis": redis_client,
            "redis_url": redis_url,
            "redis_prefix": redis_prefix,
            "bridge": bridge,
            "workspace_root": workspace_root,
            "source_root": source_root,
        }
    finally:
        try:
            if redis_client is not None:
                try:
                    if redis_prefix is not None:
                        for key in redis_client.scan_iter(f"{redis_prefix}:*"):
                            redis_client.delete(key)
                finally:
                    redis_client.close()
        finally:
            try:
                if acct_engine is not None:
                    acct_engine.dispose()
            finally:
                with admin.begin() as conn:
                    conn.execute(text(f'DROP SCHEMA "{acct_schema}" CASCADE'))


# ---------------------------------------------------------------------------
# F1: 进程强杀（SIGKILL）+ 6 线程 ProgressWatchdog 卡死释放
# ---------------------------------------------------------------------------

_F1A_CHILD_SCRIPT = textwrap.dedent(
    """
    import json
    import os
    import sys
    import time
    from pathlib import Path
    from langchain_core.messages import AIMessageChunk
    from sqlalchemy import create_engine
    from sqlalchemy.orm import sessionmaker

    from knowledgeops_agent.app.runs.service import RunService
    from knowledgeops_agent.app.runs.worker import execute_run
    from knowledgeops_agent.app.services import Services
    from knowledgeops_agent.core.config import Settings
    from knowledgeops_agent.harness.models.gateway import ModelGateway, ModelLedger
    from knowledgeops_agent.knowledge.service import KnowledgeService
    from knowledgeops_agent.sources.service import SourceService

    biz_engine = create_engine(os.environ["FI_BIZ_URL"])
    acct_engine = create_engine(os.environ["FI_ACCT_URL"])
    sessions = sessionmaker(biz_engine, expire_on_commit=False)
    segment_id = os.environ["FI_SEGMENT_ID"]
    run_id = os.environ["FI_RUN_ID"]
    worker_id = os.environ["FI_WORKER_ID"]
    source_root = Path(os.environ["FI_SOURCE_ROOT"])
    workspace_root = Path(os.environ["FI_WORKSPACE_ROOT"])

    class StepOneToolProvider:
        def bind_tools(self, tools):
            return self

        def stream(self, messages, **kwargs):
            yield AIMessageChunk(
                content="",
                tool_call_chunks=[
                    {
                        "name": "read_source",
                        "args": json.dumps({"segment_id": segment_id}),
                        "id": "f1a-read-1",
                        "index": 0,
                    }
                ],
                usage_metadata={"input_tokens": 18, "output_tokens": 8, "total_tokens": 26},
            )

    sources = SourceService(sessions, source_root)
    original_read = sources.read_segment

    def blocking_read(seg_id, **kwargs):
        # 此时模型步骤 1 已成功落盘且 LangGraph 已将检查点持久化到 PG，
        # 在只读工具边界对外通知父进程已持锁运行，等待真实 SIGKILL。
        print(
            json.dumps({"event": "tool_blocked", "pid": os.getpid(), "worker_id": worker_id}),
            flush=True,
        )
        time.sleep(60)
        return original_read(seg_id, **kwargs)

    sources.read_segment = blocking_read
    ledger = ModelLedger(acct_engine, scope=os.environ["FI_LEDGER_SCOPE"])
    services = Services(
        settings=Settings(
            _env_file=None,
            model_calls_enabled=False,
            browser_enabled=False,
            browser_local_attach_enabled=False,
            workspace_root=workspace_root,
            source_storage_root=source_root,
        ),
        engine=biz_engine,
        sessions=sessions,
        jobs=RunService(sessions),
        knowledge=KnowledgeService(sessions),
        sources=sources,
        gateway=ModelGateway(ledger, enabled=True, client=StepOneToolProvider()),
    )
    execute_run(run_id, 1, services=services, checkpointer=None, worker_id=worker_id)
    """
).strip()


def test_f1_sigkill_and_watchdog_slot_release(isolated_env):
    started = time.perf_counter()
    assertions: list[dict] = []
    services: Services = isolated_env["services"]
    jobs = services.jobs

    # --- F1a: 真实独立子进程 SIGKILL + 启动恢复 + 人工恢复检查点接续 ---
    cid_a = jobs.create_conversation("F1a 强杀恢复")["id"]
    source = services.sources.import_text(
        "F1a 检查点材料",
        "核对锚点：SIGKILL 进程强杀后从 PostgreSQL 检查点接续的测试正文。",
        conversation_id=cid_a,
    )
    segment_id = source["segments"][0]["id"]
    run_a = jobs.enqueue(
        cid_a,
        "阅读材料并总结要点",
        request_key="f1a-sigkill",
        source_ids=[source["id"]],
    )
    run_a_id = run_a["id"]
    child_worker_id = "f1a-child-" + uuid4().hex[:8]

    with services.sessions() as session:
        before_dispatches = list(
            session.scalars(
                select(db.RunDispatch.generation)
                .where(db.RunDispatch.run_id == run_a_id)
                .order_by(db.RunDispatch.generation)
            )
        )

    child_env = {
        **os.environ,
        "MODEL_CALLS_ENABLED": "false",
        "BROWSER_ENABLED": "false",
        "BROWSER_LOCAL_ATTACH_ENABLED": "false",
        "FI_BIZ_URL": isolated_env["biz_url"],
        "FI_ACCT_URL": isolated_env["acct_url"],
        "FI_LEDGER_SCOPE": isolated_env["ledger_scope"],
        "FI_RUN_ID": run_a_id,
        "FI_SEGMENT_ID": segment_id,
        "FI_WORKER_ID": child_worker_id,
        "FI_SOURCE_ROOT": str(isolated_env["source_root"]),
        "FI_WORKSPACE_ROOT": str(isolated_env["workspace_root"]),
    }

    proc = subprocess.Popen(
        [sys.executable, "-c", _F1A_CHILD_SCRIPT],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        env=child_env,
    )
    try:
        assert proc.stdout is not None
        with selectors.DefaultSelector() as selector:
            selector.register(proc.stdout, selectors.EVENT_READ)
            ready = selector.select(timeout=45)
            if not ready:
                if proc.poll() is None:
                    proc.kill()
                    proc.wait(timeout=5)
                stderr_preview = proc.stderr.read() if proc.stderr else ""
                pytest.fail(f"F1a child did not reach tool_blocked: {stderr_preview}")
            signal_line = proc.stdout.readline().strip()
        ready_msg = json.loads(signal_line)
        _check(
            assertions,
            "f1a_child_entered_running",
            ready_msg.get("event") == "tool_blocked" and ready_msg.get("pid") == proc.pid,
            expected={"event": "tool_blocked", "pid": proc.pid},
            actual=ready_msg,
        )

        pg_running = jobs.get_run(run_a_id)
        with services.sessions() as session:
            pg_running_worker_id = session.get(db.Run, run_a_id).worker_id
        with services.engine.connect() as conn:
            checkpoint_rows_before_kill = conn.scalar(
                text("SELECT count(*) FROM checkpoints WHERE thread_id = :tid"),
                {"tid": run_a["checkpoint_id"]},
            )
        _check(
            assertions,
            "f1a_pg_running_with_worker_and_checkpoint",
            pg_running["status"] == "running"
            and pg_running_worker_id == child_worker_id
            and checkpoint_rows_before_kill >= 1,
            expected={"status": "running", "worker_id": child_worker_id, "checkpoints>=1": True},
            actual={
                "status": pg_running["status"],
                "worker_id": pg_running_worker_id,
                "checkpoints": checkpoint_rows_before_kill,
            },
        )

        # 向真实子进程发送 SIGKILL
        os.kill(proc.pid, signal.SIGKILL)
        exit_code = proc.wait(timeout=10)
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.wait(timeout=5)
        if proc.stdout:
            proc.stdout.close()
        if proc.stderr:
            proc.stderr.close()

    _check(
        assertions,
        "f1a_sigkill_exit_code",
        exit_code == -signal.SIGKILL,
        expected=-signal.SIGKILL,
        actual=exit_code,
    )
    pg_immediately_after_kill = jobs.get_run(run_a_id)
    with services.sessions() as session:
        pg_worker_after_kill = session.get(db.Run, run_a_id).worker_id

    # 调用真实启动恢复入口
    recovered_count = jobs.recover_on_startup()
    pg_after_recovery = jobs.get_run(run_a_id)
    with services.sessions() as session:
        pg_worker_after_recovery = session.get(db.Run, run_a_id).worker_id
        dispatches_after_recovery = list(
            session.scalars(
                select(db.RunDispatch.generation)
                .where(db.RunDispatch.run_id == run_a_id)
                .order_by(db.RunDispatch.generation)
            )
        )
    auto_claim_after_recovery = jobs.claim("f1a-no-auto", run_id=run_a_id, generation=1)
    _check(
        assertions,
        "f1a_startup_recovery_interrupted_no_auto_enqueue",
        recovered_count == 1
        and pg_after_recovery["status"] == "interrupted"
        and pg_worker_after_recovery is None
        and dispatches_after_recovery == [1]
        and auto_claim_after_recovery is None,
        expected={
            "recovered_count": 1,
            "status": "interrupted",
            "worker_id": None,
            "dispatches": [1],
            "auto_claim": None,
        },
        actual={
            "recovered_count": recovered_count,
            "status": pg_after_recovery["status"],
            "worker_id": pg_worker_after_recovery,
            "dispatches": dispatches_after_recovery,
            "auto_claim": auto_claim_after_recovery,
        },
    )

    # 人工显式调用 HTTP resume 并从 PG 检查点续跑至 completed
    class ResumeStepTwoProvider:
        def __init__(self):
            self.calls = 0

        def bind_tools(self, tools):
            return self

        def stream(self, messages, **kwargs):
            self.calls += 1
            assert any(isinstance(msg, ToolMessage) for msg in messages), (
                "恢复后应携带已接续的工具结果，不应重跑步骤 1 模型请求"
            )
            yield AIMessageChunk(
                content="SIGKILL 强杀后已从 PostgreSQL 检查点无损接续并完成。",
                usage_metadata={"input_tokens": 30, "output_tokens": 16, "total_tokens": 46},
            )

    resume_provider = ResumeStepTwoProvider()
    services.gateway.enabled = True
    services.gateway.client = resume_provider

    with TestClient(create_app(services=services, publish_jobs=False)) as client:
        resumed_resp = client.post(f"/api/runs/{run_a_id}/resume", json={})
        _check(
            assertions,
            "f1a_manual_resume_http_202_gen2",
            resumed_resp.status_code == 202 and resumed_resp.json()["generation"] == 2,
            expected={"status_code": 202, "generation": 2},
            actual={
                "status_code": resumed_resp.status_code,
                "generation": resumed_resp.json().get("generation"),
            },
        )
        completed_a = execute_run(run_a_id, 2, services=services, checkpointer=None)

        run_events_a = jobs.events(run_a_id)
        run_seqs_a = [e["sequence"] for e in run_events_a]
        with services.sessions() as session:
            conv_seqs_a = list(
                session.scalars(
                    select(db.ConversationEvent.sequence)
                    .where(db.ConversationEvent.conversation_id == cid_a)
                    .order_by(db.ConversationEvent.sequence)
                )
            )
            dispatches_after_resume = list(
                session.scalars(
                    select(db.RunDispatch.generation)
                    .where(db.RunDispatch.run_id == run_a_id)
                    .order_by(db.RunDispatch.generation)
                )
            )

        ledger_a = services.gateway.ledger.records(root_id=run_a_id)
        _check(
            assertions,
            "f1a_resumed_completed_checkpoint_and_contiguous_events",
            completed_a["status"] == "completed"
            and completed_a["generation"] == 2
            and resume_provider.calls == 1
            and completed_a["tool_calls"] == 1
            and len(ledger_a) == 2
            and run_seqs_a == list(range(1, len(run_seqs_a) + 1))
            and conv_seqs_a == list(range(1, len(conv_seqs_a) + 1)),
            expected={
                "status": "completed",
                "generation": 2,
                "resume_model_calls": 1,
                "tool_calls": 1,
                "total_ledger_calls": 2,
                "run_events_contiguous": True,
                "conv_events_contiguous": True,
            },
            actual={
                "status": completed_a["status"],
                "generation": completed_a["generation"],
                "resume_model_calls": resume_provider.calls,
                "tool_calls": completed_a["tool_calls"],
                "total_ledger_calls": len(ledger_a),
                "run_events_count": len(run_seqs_a),
                "conv_events_count": len(conv_seqs_a),
            },
        )

        # --- F1b: 6 线程并发池 + ProgressWatchdog 卡死释放与不饿死其余会话 ---
        # 使用真实默认 worker_concurrency=6 与 MAX_ACTIVE_ROOTS=3
        services.settings = services.settings.model_copy(
            update={"run_stall_timeout_seconds": 2.5}
        )
        worker_threads = services.settings.worker_concurrency
        _check(
            assertions,
            "f1b_default_concurrency_and_slots",
            worker_threads == 6 and jobs.max_active_roots == 3,
            expected={"worker_concurrency": 6, "max_active_roots": 3},
            actual={"worker_concurrency": worker_threads, "max_active_roots": jobs.max_active_roots},
        )

        cid_stall = jobs.create_conversation("F1b 卡死会话 A")["id"]
        cid_busy_c = jobs.create_conversation("F1b 活跃会话 C")["id"]
        cid_busy_d = jobs.create_conversation("F1b 活跃会话 D")["id"]
        cid_queued_b = jobs.create_conversation("F1b 等待会话 B")["id"]

        run_stall = jobs.enqueue(cid_stall, "TASK_STALL_A", request_key="f1b-a")
        run_busy_c = jobs.enqueue(cid_busy_c, "TASK_BUSY_C", request_key="f1b-c")
        run_busy_d = jobs.enqueue(cid_busy_d, "TASK_BUSY_D", request_key="f1b-d")
        run_queued_b = jobs.enqueue(cid_queued_b, "TASK_QUEUED_B", request_key="f1b-b")

        a_stalled = Event()
        a_closed = Event()
        a_gen2_running = Event()
        release_a_gen2 = Event()
        c_running = Event()
        d_running = Event()
        release_cd = Event()
        b_completed_at: list[float] = []

        class PoolWatchdogProvider:
            def __init__(self):
                self.a_attempts = 0

            def bind_tools(self, tools):
                return self

            async def astream(self, messages, **kwargs):
                text_body = "\n".join(str(m.content) for m in messages if isinstance(m, HumanMessage))
                if "TASK_STALL_A" in text_body:
                    self.a_attempts += 1
                    if self.a_attempts == 1:
                        try:
                            yield AIMessageChunk(content="A 开始流式后停滞")
                            a_stalled.set()
                            await asyncio.sleep(15)
                        finally:
                            a_closed.set()
                    else:
                        yield AIMessageChunk(content="任务 A 代次 2 运行中")
                        a_gen2_running.set()
                        while not release_a_gen2.is_set():
                            await asyncio.sleep(0.15)
                            yield AIMessageChunk(content=".")
                        yield AIMessageChunk(content="并在人工恢复后正常完成。")
                    return
                if "TASK_BUSY_C" in text_body:
                    yield AIMessageChunk(content="C 正常运行")
                    c_running.set()
                    while not release_cd.is_set():
                        await asyncio.sleep(0.25)
                        yield AIMessageChunk(content=".")
                    return
                if "TASK_BUSY_D" in text_body:
                    yield AIMessageChunk(content="D 正常运行")
                    d_running.set()
                    while not release_cd.is_set():
                        await asyncio.sleep(0.25)
                        yield AIMessageChunk(content=".")
                    return
                yield AIMessageChunk(content="任务 B 在释放槽位后立即完成。")

        pool_provider = PoolWatchdogProvider()
        services.gateway.client = pool_provider

        savers = {
            rid: InMemorySaver()
            for rid in (run_stall["id"], run_busy_c["id"], run_busy_d["id"], run_queued_b["id"])
        }

        def poll_and_execute_b():
            deadline = time.monotonic() + 20
            while time.monotonic() < deadline:
                result = execute_run(
                    run_queued_b["id"],
                    1,
                    services=services,
                    checkpointer=savers[run_queued_b["id"]],
                )
                if result is not None:
                    b_completed_at.append(time.perf_counter())
                    return result
                time.sleep(0.05)
            raise AssertionError("任务 B 未能在槽位释放后领取完成")

        gen1_worker_id = "f1b-worker-gen1"
        gen2_worker_id = "f1b-worker-gen2"

        with ThreadPoolExecutor(max_workers=worker_threads) as pool:
            fut_c = pool.submit(
                execute_run, run_busy_c["id"], 1, services=services, checkpointer=savers[run_busy_c["id"]]
            )
            fut_d = pool.submit(
                execute_run, run_busy_d["id"], 1, services=services, checkpointer=savers[run_busy_d["id"]]
            )
            try:
                # 先确认 C/D 占用 2 个槽位并稳定流式保活，再提交停滞任务 A，避免 2-vCPU CI 三线程冷启动竞态
                assert c_running.wait(15) and d_running.wait(15)
                fut_a = pool.submit(
                    execute_run,
                    run_stall["id"],
                    1,
                    services=services,
                    checkpointer=savers[run_stall["id"]],
                    worker_id=gen1_worker_id,
                )
                assert a_stalled.wait(15)
                with services.sessions() as session:
                    stale_worker_id = session.get(db.Run, run_stall["id"]).worker_id
                assert stale_worker_id == gen1_worker_id

                # 3 个全局槽位均已占满，任务 B 此时必然无法被领取
                probe_b_blocked = jobs.claim("probe-b-full", run_id=run_queued_b["id"], generation=1)
                _check(
                    assertions,
                    "f1b_slot_full_blocks_b_initially",
                    probe_b_blocked is None,
                    expected=None,
                    actual=probe_b_blocked,
                )

                stall_wait_start = time.perf_counter()
                fut_b = pool.submit(poll_and_execute_b)

                # 看门狗应在超时后主动关闭 A 流、标记 interrupted 并释放槽位
                assert a_closed.wait(10), "ProgressWatchdog 未在超时后关闭停滞流"
                watchdog_release_ms = round((time.perf_counter() - stall_wait_start) * 1000, 2)
                res_a_stalled = fut_a.result(timeout=10)
                # 在 C/D 依然占用其余 2 个槽位期间，B 必须抢到 A 释放的槽位并直接完成
                res_b = fut_b.result(timeout=15)
                c_still_running_when_b_done = jobs.get_run(run_busy_c["id"])["status"] == "running"
                d_still_running_when_b_done = jobs.get_run(run_busy_d["id"])["status"] == "running"
            finally:
                release_cd.set()
            res_c = fut_c.result(timeout=15)
            res_d = fut_d.result(timeout=15)

        with services.sessions() as session:
            stall_dispatches_before_resume = list(
                session.scalars(
                    select(db.RunDispatch.generation)
                    .where(db.RunDispatch.run_id == run_stall["id"])
                    .order_by(db.RunDispatch.generation)
                )
            )
        _check(
            assertions,
            "f1b_watchdog_interrupts_a_and_unblocks_b_while_cd_active",
            res_a_stalled["status"] == "interrupted"
            and STALL_REASON in (res_a_stalled["stop_reason"] or "")
            and stall_dispatches_before_resume == [1]
            and res_b["status"] == "completed"
            and c_still_running_when_b_done
            and d_still_running_when_b_done
            and res_c["status"] == "completed"
            and res_d["status"] == "completed",
            expected={
                "a_status": "interrupted",
                "a_dispatches": [1],
                "b_status": "completed",
                "c_d_still_running_when_b_finished": True,
            },
            actual={
                "a_status": res_a_stalled["status"],
                "a_stop_reason": res_a_stalled["stop_reason"],
                "a_dispatches": stall_dispatches_before_resume,
                "b_status": res_b["status"],
                "c_still_running": c_still_running_when_b_done,
                "d_still_running": d_still_running_when_b_done,
            },
        )

        # 人工恢复任务 A，在 generation=2 真实 running 态下验证旧代次与旧 worker_id Watchdog 均无法误杀
        resume_a_resp = client.post(f"/api/runs/{run_stall['id']}/resume", json={})
        _check(
            assertions,
            "f1b_manual_resume_a_gen2",
            resume_a_resp.status_code == 202 and resume_a_resp.json()["generation"] == 2,
            expected={"status_code": 202, "generation": 2},
            actual={
                "status_code": resume_a_resp.status_code,
                "generation": resume_a_resp.json().get("generation"),
            },
        )

        stale_watchdog = ProgressWatchdog(0)
        with ThreadPoolExecutor(max_workers=1) as gen2_pool:
            fut_a_gen2 = gen2_pool.submit(
                execute_run,
                run_stall["id"],
                2,
                services=services,
                checkpointer=savers[run_stall["id"]],
                worker_id=gen2_worker_id,
            )
            try:
                assert a_gen2_running.wait(15), "任务 A 代次 2 未进入 running 状态"
                with services.sessions() as session:
                    live_row = session.get(db.Run, run_stall["id"])
                    live_status_before_probes = live_row.status
                    live_gen_before_probes = live_row.generation
                    active_worker_id = live_row.worker_id

                # a) 使用真实活跃 active_worker_id + 过期代次 generation=1 -> 精准覆盖 run.generation != generation
                stale_gen_rejected = jobs.interrupt_stalled(
                    run_stall["id"], active_worker_id, 1, stale_watchdog
                )
                status_after_stale_gen = jobs.get_run(run_stall["id"])["status"]

                # b) 使用旧持有者 stale_worker_id + 活跃代次 generation=2 -> 精准覆盖 run.worker_id != worker_id
                stale_worker_rejected = jobs.interrupt_stalled(
                    run_stall["id"], stale_worker_id, 2, stale_watchdog
                )
                status_after_stale_worker = jobs.get_run(run_stall["id"])["status"]
            finally:
                release_a_gen2.set()
            res_a_final = fut_a_gen2.result(timeout=15)

        _check(
            assertions,
            "f1b_live_gen2_rejects_stale_generation_and_stale_worker_watchdog",
            live_status_before_probes == "running"
            and live_gen_before_probes == 2
            and active_worker_id == gen2_worker_id
            and active_worker_id != stale_worker_id
            and stale_gen_rejected is False
            and status_after_stale_gen == "running"
            and stale_worker_rejected is False
            and status_after_stale_worker == "running"
            and not stale_watchdog.interrupted.is_set()
            and res_a_final["status"] == "completed"
            and res_a_final["generation"] == 2,
            expected={
                "live_status": "running",
                "live_generation": 2,
                "active_worker_differs_from_stale": True,
                "stale_gen_interrupt": False,
                "status_after_stale_gen": "running",
                "stale_worker_interrupt": False,
                "status_after_stale_worker": "running",
                "final_status": "completed",
                "final_generation": 2,
            },
            actual={
                "live_status": live_status_before_probes,
                "live_generation": live_gen_before_probes,
                "stale_worker_id": stale_worker_id,
                "active_worker_id": active_worker_id,
                "stale_gen_interrupt": stale_gen_rejected,
                "status_after_stale_gen": status_after_stale_gen,
                "stale_worker_interrupt": stale_worker_rejected,
                "status_after_stale_worker": status_after_stale_worker,
                "final_status": res_a_final["status"],
                "final_generation": res_a_final["generation"],
            },
        )

    _record_scenario(
        "F1",
        title="进程强杀（SIGKILL）与 6 线程 ProgressWatchdog 卡死槽位释放",
        started=started,
        before={
            "f1a": {
                "run_id": run_a_id,
                "status": run_a["status"],
                "generation": run_a["generation"],
                "dispatches": before_dispatches,
            },
            "f1b": {
                "worker_concurrency": worker_threads,
                "max_active_roots": jobs.max_active_roots,
                "stall_timeout_seconds": 2.5,
                "queued_b_blocked_when_full": True,
            },
        },
        fault={
            "f1a": {
                "sigkill_exit_code": exit_code,
                "checkpoints_before_kill": checkpoint_rows_before_kill,
                "pg_status_immediately_after_kill": pg_immediately_after_kill["status"],
                "pg_worker_id_immediately_after_kill": pg_worker_after_kill,
                "startup_recovered_count": recovered_count,
                "status_after_startup_recovery": pg_after_recovery["status"],
                "dispatches_after_recovery": dispatches_after_recovery,
            },
            "f1b": {
                "a_status_after_watchdog": res_a_stalled["status"],
                "a_stop_reason": res_a_stalled["stop_reason"],
                "a_dispatches_before_resume": stall_dispatches_before_resume,
                "watchdog_release_ms": watchdog_release_ms,
                "b_completed_while_cd_still_running": (
                    c_still_running_when_b_done and d_still_running_when_b_done
                ),
            },
        },
        after={
            "f1a": {
                "status": completed_a["status"],
                "generation": completed_a["generation"],
                "dispatches": dispatches_after_resume,
                "tool_calls": completed_a["tool_calls"],
                "ledger_calls": len(ledger_a),
                "run_events_count": len(run_seqs_a),
                "conversation_events_count": len(conv_seqs_a),
            },
            "f1b": {
                "a_stale_worker_id": stale_worker_id,
                "a_active_gen2_worker_id": active_worker_id,
                "live_gen2_status_before_probes": live_status_before_probes,
                "stale_gen1_with_active_worker_rejected": stale_gen_rejected,
                "status_after_stale_gen1_probe": status_after_stale_gen,
                "stale_worker_with_gen2_rejected": stale_worker_rejected,
                "status_after_stale_worker_probe": status_after_stale_worker,
                "a_final_status": res_a_final["status"],
                "a_final_generation": res_a_final["generation"],
                "b_final_status": res_b["status"],
                "c_final_status": res_c["status"],
                "d_final_status": res_d["status"],
            },
        },
        metrics={
            "sigkill_exit_code": exit_code,
            "checkpoints_persisted_before_kill": checkpoint_rows_before_kill,
            "watchdog_release_ms": watchdog_release_ms,
            "worker_concurrency": worker_threads,
            "max_active_roots": jobs.max_active_roots,
        },
        assertions=assertions,
    )


# ---------------------------------------------------------------------------
# F2: 重复投递、过时代次与 3 个核心 HTTP 写入口重放幂等
# ---------------------------------------------------------------------------


def test_f2_duplicate_dispatch_stale_generation_and_http_idempotency(isolated_env):
    started = time.perf_counter()
    assertions: list[dict] = []
    services: Services = isolated_env["services"]
    jobs = services.jobs

    class CountingProvider:
        def __init__(self):
            self.calls = 0

        def bind_tools(self, tools):
            return self

        def stream(self, messages, **kwargs):
            self.calls += 1
            yield AIMessageChunk(
                content=f"仅此一次有效答复（call={self.calls}）。",
                usage_metadata={"input_tokens": 12, "output_tokens": 10, "total_tokens": 22},
            )

    provider = CountingProvider()
    services.gateway.enabled = True
    services.gateway.client = provider

    # --- F2a: 外盒重复投递与过时代次 ---
    cid_a = jobs.create_conversation("F2a 外盒幂等")["id"]
    run_a = jobs.enqueue(cid_a, "验证过时代次丢弃与并发重复投递", request_key="f2a-run")
    run_a_id = run_a["id"]
    # 模拟代次 1 中断，随后人工恢复推进到代次 2
    assert jobs.claim("f2a-w1", run_id=run_a_id, generation=1)
    jobs.finish(run_a_id, "f2a-w1", status="interrupted", reason="模拟代次 1 中断")

    with TestClient(create_app(services=services, publish_jobs=False)) as client:
        resumed = client.post(f"/api/runs/{run_a_id}/resume", json={})
        assert resumed.status_code == 202 and resumed.json()["generation"] == 2

        with services.sessions() as session:
            dispatches_before = list(
                session.scalars(
                    select(db.RunDispatch.generation)
                    .where(db.RunDispatch.run_id == run_a_id)
                    .order_by(db.RunDispatch.generation)
                )
            )

        # 注入过时代次 generation=1（此时 Run 已推进至 generation=2）
        stale_before = execute_run(run_a_id, 1, services=services, checkpointer=InMemorySaver())
        _check(
            assertions,
            "f2a_stale_generation_1_discarded",
            stale_before is None
            and provider.calls == 0
            and jobs.get_run(run_a_id)["status"] == "queued"
            and jobs.get_run(run_a_id)["generation"] == 2,
            expected={"result": None, "provider_calls": 0, "status": "queued", "generation": 2},
            actual={
                "result": stale_before,
                "provider_calls": provider.calls,
                "status": jobs.get_run(run_a_id)["status"],
                "generation": jobs.get_run(run_a_id)["generation"],
            },
        )

        # 并发重复投递有效代次 generation=2
        barrier = Barrier(2)
        saver = InMemorySaver()

        def duplicate_worker(idx: int):
            barrier.wait(timeout=5)
            return execute_run(
                run_a_id,
                2,
                services=services,
                checkpointer=saver,
                worker_id=f"f2a-dup-{idx}",
            )

        with ThreadPoolExecutor(max_workers=2) as pool:
            f1, f2 = pool.submit(duplicate_worker, 1), pool.submit(duplicate_worker, 2)
            r1, r2 = f1.result(timeout=15), f2.result(timeout=15)

        winners = [row for row in (r1, r2) if row is not None]
        losers = [row for row in (r1, r2) if row is None]
        # 完成后再次迟到投递 generation=1 与 generation=2
        late_stale = execute_run(run_a_id, 1, services=services, checkpointer=saver)
        late_dup = execute_run(run_a_id, 2, services=services, checkpointer=saver)

        with services.sessions() as session:
            model_steps_count = session.scalar(
                select(func.count()).select_from(db.ModelStep).where(db.ModelStep.run_id == run_a_id)
            )
            assistant_msgs_count = session.scalar(
                select(func.count())
                .select_from(db.ChatMessage)
                .where(db.ChatMessage.conversation_id == cid_a, db.ChatMessage.role == "assistant")
            )
            user_msgs_count = session.scalar(
                select(func.count())
                .select_from(db.ChatMessage)
                .where(db.ChatMessage.conversation_id == cid_a, db.ChatMessage.role == "user")
            )

        _check(
            assertions,
            "f2a_concurrent_duplicate_dispatch_executes_exactly_once",
            len(winners) == 1
            and len(losers) == 1
            and winners[0]["status"] == "completed"
            and late_stale is None
            and late_dup is None
            and provider.calls == 1
            and model_steps_count == 1
            and assistant_msgs_count == 1
            and user_msgs_count == 1,
            expected={
                "winners": 1,
                "losers": 1,
                "provider_calls": 1,
                "model_steps": 1,
                "assistant_messages": 1,
                "user_messages": 1,
            },
            actual={
                "winners": len(winners),
                "losers": len(losers),
                "provider_calls": provider.calls,
                "model_steps": model_steps_count,
                "assistant_messages": assistant_msgs_count,
                "user_messages": user_msgs_count,
            },
        )

        # --- F2b: 3 个核心 HTTP 写入口重放幂等 ---
        # 1) POST /api/conversations/{id}/messages
        cid_msg = client.post("/api/conversations", json={"title": "F2b 普通消息幂等"}).json()["id"]
        msg_body = {"content": "请整理架构摘要", "request_key": "f2b-msg-key-1"}
        msg_r1 = client.post(f"/api/conversations/{cid_msg}/messages", json=msg_body)
        msg_r2 = client.post(f"/api/conversations/{cid_msg}/messages", json=msg_body)
        msg_conflict = client.post(
            f"/api/conversations/{cid_msg}/messages",
            json={**msg_body, "content": "同键篡改正文应被 409 拒绝"},
        )
        with services.sessions() as session:
            msg_runs = session.scalar(
                select(func.count()).select_from(db.Run).where(db.Run.conversation_id == cid_msg)
            )
            msg_users = session.scalar(
                select(func.count())
                .select_from(db.ChatMessage)
                .where(db.ChatMessage.conversation_id == cid_msg, db.ChatMessage.role == "user")
            )
        _check(
            assertions,
            "f2b_messages_replay_idempotent",
            msg_r1.status_code == 202
            and msg_r2.status_code == 202
            and msg_r1.json()["id"] == msg_r2.json()["id"]
            and msg_conflict.status_code == 409
            and msg_runs == 1
            and msg_users == 1,
            expected={"statuses": [202, 202, 409], "same_run_id": True, "runs": 1, "user_msgs": 1},
            actual={
                "statuses": [msg_r1.status_code, msg_r2.status_code, msg_conflict.status_code],
                "same_run_id": msg_r1.json().get("id") == msg_r2.json().get("id"),
                "runs": msg_runs,
                "user_msgs": msg_users,
            },
        )

        # 2) POST /api/conversations/{id}/steer
        cid_steer = client.post("/api/conversations", json={"title": "F2b 直发引导幂等"}).json()["id"]
        steer_root = jobs.enqueue(cid_steer, "正在执行的根任务", request_key="f2b-steer-root")
        assert jobs.claim("f2b-steer-worker", run_id=steer_root["id"], generation=1)
        steer_body = {
            "run_id": steer_root["id"],
            "request_key": "f2b-steer-key-1",
            "expected_generation": 1,
            "content": "优先核对超时重试策略",
        }
        steer_r1 = client.post(f"/api/conversations/{cid_steer}/steer", json=steer_body)
        steer_r2 = client.post(f"/api/conversations/{cid_steer}/steer", json=steer_body)
        steer_conflict = client.post(
            f"/api/conversations/{cid_steer}/steer",
            json={**steer_body, "content": "同键不同引导应 409"},
        )
        with services.sessions() as session:
            steer_deliveries = session.scalar(
                select(func.count())
                .select_from(db.MessageDelivery)
                .where(db.MessageDelivery.target_root_id == steer_root["id"])
            )
            steer_runs = session.scalar(
                select(func.count()).select_from(db.Run).where(db.Run.conversation_id == cid_steer)
            )
            steer_user_msgs = session.scalar(
                select(func.count())
                .select_from(db.ChatMessage)
                .where(db.ChatMessage.conversation_id == cid_steer, db.ChatMessage.role == "user")
            )
        _check(
            assertions,
            "f2b_steer_replay_idempotent",
            steer_r1.status_code == 202
            and steer_r2.status_code == 202
            and steer_r1.json() == steer_r2.json()
            and steer_conflict.status_code == 409
            and steer_deliveries == 1
            and steer_runs == 1
            and steer_user_msgs == 2,
            expected={
                "statuses": [202, 202, 409],
                "same_payload": True,
                "deliveries": 1,
                "runs": 1,
                "user_msgs": 2,
            },
            actual={
                "statuses": [steer_r1.status_code, steer_r2.status_code, steer_conflict.status_code],
                "same_payload": steer_r1.json() == steer_r2.json(),
                "deliveries": steer_deliveries,
                "runs": steer_runs,
                "user_msgs": steer_user_msgs,
            },
        )

        # 3) POST /api/conversations/{id}/research-task
        cid_res = client.post("/api/conversations", json={"title": "F2b 研发建任务幂等"}).json()["id"]
        res_body = {
            "operation_id": "f2b-research-op-1",
            "goal": "调研支付网关高可用与容灾设计",
            "auto_run": True,
        }
        res_r1 = client.post(f"/api/conversations/{cid_res}/research-task", json=res_body)
        res_task_id = res_r1.json()["id"]
        with services.sessions() as session:
            rev_count_before_replay = session.scalar(
                select(func.count())
                .select_from(db.ResearchRevision)
                .join(db.ResearchBranch, db.ResearchBranch.id == db.ResearchRevision.branch_id)
                .where(db.ResearchBranch.task_id == res_task_id)
            )
        res_r2 = client.post(f"/api/conversations/{cid_res}/research-task", json=res_body)
        res_conflict = client.post(
            f"/api/conversations/{cid_res}/research-task",
            json={**res_body, "goal": "同 operation_id 改目标应 409"},
        )
        with services.sessions() as session:
            task_count = session.scalar(
                select(func.count())
                .select_from(db.ResearchTask)
                .where(db.ResearchTask.id == res_task_id)
            )
            branch_count = session.scalar(
                select(func.count())
                .select_from(db.ResearchBranch)
                .where(db.ResearchBranch.task_id == res_task_id)
            )
            rev_count = session.scalar(
                select(func.count())
                .select_from(db.ResearchRevision)
                .join(db.ResearchBranch, db.ResearchBranch.id == db.ResearchRevision.branch_id)
                .where(db.ResearchBranch.task_id == res_task_id)
            )
            res_runs = session.scalar(
                select(func.count()).select_from(db.Run).where(db.Run.conversation_id == cid_res)
            )
            res_user_msgs = session.scalar(
                select(func.count())
                .select_from(db.ChatMessage)
                .where(db.ChatMessage.conversation_id == cid_res, db.ChatMessage.role == "user")
            )
        _check(
            assertions,
            "f2b_research_task_replay_idempotent",
            res_r1.status_code == 201
            and res_r2.status_code == 201
            and res_r1.json() == res_r2.json()
            and res_conflict.status_code == 409
            and task_count == 1
            and branch_count == 1
            and rev_count == rev_count_before_replay
            and res_runs == 1
            and res_user_msgs == 1,
            expected={
                "statuses": [201, 201, 409],
                "same_payload": True,
                "tasks": 1,
                "branches": 1,
                "revisions_unchanged": rev_count_before_replay,
                "runs": 1,
                "user_msgs": 1,
            },
            actual={
                "statuses": [res_r1.status_code, res_r2.status_code, res_conflict.status_code],
                "same_payload": res_r1.json() == res_r2.json(),
                "tasks": task_count,
                "branches": branch_count,
                "revisions": rev_count,
                "runs": res_runs,
                "user_msgs": res_user_msgs,
            },
        )

    _record_scenario(
        "F2",
        title="外盒重复投递、过时代次丢弃与 3 个核心 HTTP 写入口重放幂等",
        started=started,
        before={
            "f2a": {"run_id": run_a_id, "dispatches": dispatches_before, "active_generation": 2},
            "f2b": {"conversations": [cid_msg, cid_steer, cid_res]},
        },
        fault={
            "f2a": {
                "stale_gen1_result": stale_before,
                "concurrent_gen2_winners": len(winners),
                "concurrent_gen2_losers": len(losers),
                "late_stale_gen1_result": late_stale,
                "late_dup_gen2_result": late_dup,
            },
            "f2b": {
                "messages_conflict_status": msg_conflict.status_code,
                "steer_conflict_status": steer_conflict.status_code,
                "research_task_conflict_status": res_conflict.status_code,
            },
        },
        after={
            "f2a": {
                "provider_calls": provider.calls,
                "model_steps": model_steps_count,
                "assistant_messages": assistant_msgs_count,
            },
            "f2b": {
                "messages": {"run_id": msg_r1.json()["id"], "runs": msg_runs, "user_msgs": msg_users},
                "steer": {
                    "delivery_id": steer_r1.json()["delivery"]["id"],
                    "deliveries": steer_deliveries,
                    "runs": steer_runs,
                },
                "research_task": {
                    "task_id": res_task_id,
                    "initial_run_id": res_r1.json()["initial_run_id"],
                    "tasks": task_count,
                    "branches": branch_count,
                    "revisions": rev_count,
                    "runs": res_runs,
                },
            },
        },
        metrics={
            "f2a_provider_calls": provider.calls,
            "f2a_model_steps": model_steps_count,
            "f2b_conflict_rejections_409": 3,
        },
        assertions=assertions,
    )


# ---------------------------------------------------------------------------
# F3: 0067 会话级 SSE 断线 + 真实 Redis Stream 清空 PG 自愈
# ---------------------------------------------------------------------------


async def _read_sse_events(response: httpx.Response, target_count: int) -> list[dict]:
    """从真实 FastAPI SSE 响应流解析指定条数的 `event: conversation` 帧。"""
    collected: list[dict] = []
    current_id: int | None = None
    current_event: str | None = None
    async for line in response.aiter_lines():
        if line.startswith("id: "):
            current_id = int(line[4:].strip())
        elif line.startswith("event: "):
            current_event = line[7:].strip()
        elif line.startswith("data: "):
            if current_event == "conversation":
                data = json.loads(line[6:])
                assert current_id == data["sequence"]
                collected.append(data)
                if len(collected) >= target_count:
                    return collected
            current_id = None
            current_event = None
    return collected


async def test_f3_sse_disconnect_and_redis_stream_wipe_pg_healing(isolated_env):
    started = time.perf_counter()
    assertions: list[dict] = []
    services: Services = isolated_env["services"]
    jobs = services.jobs
    redis: Redis = isolated_env["redis"]
    bridge: RedisEventBridge = isolated_env["bridge"]

    cid = jobs.create_conversation("F3 SSE 断线清流 PG 自愈")["id"]
    run = jobs.enqueue(cid, "流式验证任务", request_key="f3-sse")
    rid = run["id"]
    assert jobs.claim("f3-worker", run_id=rid, generation=1)
    jobs.append_event(rid, "model_started", {"call_id": "f3-call-1"})
    jobs.append_event(rid, "model_delta", {"call_id": "f3-call-1", "text": "初始片段-1"})

    with services.sessions() as session:
        initial_pg_count = session.scalar(
            select(func.count())
            .select_from(db.ConversationEvent)
            .where(db.ConversationEvent.conversation_id == cid)
        )
    stream_key = bridge.conversation_key(cid)
    redis_exists_before = int(redis.exists(stream_key))
    redis_len_before = int(redis.xlen(stream_key))
    _check(
        assertions,
        "f3_initial_redis_stream_populated",
        redis_exists_before == 1 and redis_len_before == initial_pg_count and initial_pg_count >= 3,
        expected={"exists": 1, "xlen_matches_pg": True, "count>=3": True},
        actual={
            "exists": redis_exists_before,
            "xlen": redis_len_before,
            "pg_count": initial_pg_count,
        },
    )

    app = create_app(services=services, publish_jobs=False)
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    sock.bind(("127.0.0.1", 0))
    port = sock.getsockname()[1]
    sock.listen(16)
    config = uvicorn.Config(app, host="127.0.0.1", port=port, log_level="error", lifespan="on")
    server = uvicorn.Server(config)
    server.install_signal_handlers = lambda: None
    server_task = asyncio.create_task(server.serve(sockets=[sock]))
    try:
        deadline = time.monotonic() + 10
        while not server.started:
            assert time.monotonic() < deadline, "本地 SSE 测试服务启动超时"
            await asyncio.sleep(0.05)

        base_url = f"http://127.0.0.1:{port}"
        async with httpx.AsyncClient(base_url=base_url, trust_env=False, timeout=15.0) as aclient:
            # 1) 初始 SSE 订阅，读完全部初始事件后断开 TCP 连接
            async with aclient.stream("GET", f"/api/conversations/{cid}/events") as resp1:
                assert resp1.status_code == 200
                initial_events = await asyncio.wait_for(
                    _read_sse_events(resp1, initial_pg_count), timeout=10
                )
            last_event_id = initial_events[-1]["sequence"]
            _check(
                assertions,
                "f3_phase1_initial_events_contiguous",
                [e["sequence"] for e in initial_events] == list(range(1, last_event_id + 1)),
                expected=list(range(1, last_event_id + 1)),
                actual=[e["sequence"] for e in initial_events],
            )

            # 2) 客户端断线期间持续产生 K 条事件，并直接 DEL 真实 Redis DB 15 Stream key
            for idx in range(1, 5):
                jobs.append_event(rid, "model_delta", {"call_id": "f3-call-1", "text": f"断线期间-{idx}"})
            jobs.append_event(rid, "model_finished", {"call_id": "f3-call-1"})

            with services.sessions() as session:
                mid_pg_count = session.scalar(
                    select(func.count())
                    .select_from(db.ConversationEvent)
                    .where(db.ConversationEvent.conversation_id == cid)
                )
            gap_count = mid_pg_count - last_event_id
            deleted_keys = int(redis.delete(stream_key))
            redis_exists_after_del = int(redis.exists(stream_key))
            _check(
                assertions,
                "f3_redis_stream_wiped",
                deleted_keys == 1 and redis_exists_after_del == 0 and gap_count >= 5,
                expected={"deleted": 1, "exists": 0, "gap_count>=5": True},
                actual={
                    "deleted": deleted_keys,
                    "exists": redis_exists_after_del,
                    "gap_count": gap_count,
                },
            )

            # 3) 携带 Last-Event-ID 重连真实 SSE 路由，并在重连后继续产生实时新事件
            async def emit_live_after_reconnect():
                await asyncio.sleep(0.35)
                jobs.finish(
                    rid,
                    "f3-worker",
                    outcome={"answer": "初始片段-1断线期间-1断线期间-2断线期间-3断线期间-4"},
                )

            live_task = asyncio.create_task(emit_live_after_reconnect())
            try:
                async with aclient.stream(
                    "GET",
                    f"/api/conversations/{cid}/events",
                    headers={"Last-Event-ID": str(last_event_id)},
                ) as resp2:
                    assert resp2.status_code == 200
                    healed_and_live: list[dict] = []
                    current_id = None
                    current_event = None
                    read_deadline = time.monotonic() + 10
                    async for line in resp2.aiter_lines():
                        if time.monotonic() > read_deadline:
                            raise TimeoutError("等待重连 SSE 事件超时")
                        if line.startswith("id: "):
                            current_id = int(line[4:].strip())
                        elif line.startswith("event: "):
                            current_event = line[7:].strip()
                        elif line.startswith("data: "):
                            if current_event == "conversation":
                                row = json.loads(line[6:])
                                assert current_id == row["sequence"]
                                healed_and_live.append(row)
                                if row["kind"] == "turn_finished":
                                    break
                            current_id = None
                            current_event = None
            finally:
                await live_task
    finally:
        try:
            server.should_exit = True
            await asyncio.wait_for(server_task, timeout=10)
        finally:
            sock.close()

    with services.sessions() as session:
        final_pg_rows = [
            (r.sequence, r.kind)
            for r in session.scalars(
                select(db.ConversationEvent)
                .where(db.ConversationEvent.conversation_id == cid)
                .order_by(db.ConversationEvent.sequence)
            )
        ]

    combined = initial_events + healed_and_live
    combined_seqs = [row["sequence"] for row in combined]
    expected_seqs = list(range(1, len(final_pg_rows) + 1))
    healed_only_seqs = [row["sequence"] for row in healed_and_live if row["sequence"] <= mid_pg_count]
    live_only_seqs = [row["sequence"] for row in healed_and_live if row["sequence"] > mid_pg_count]

    _check(
        assertions,
        "f3_zero_loss_zero_reorder_zero_duplicate",
        combined_seqs == expected_seqs
        and len(combined_seqs) == len(set(combined_seqs))
        and [(row["sequence"], row["kind"]) for row in combined] == final_pg_rows
        and len(healed_only_seqs) == gap_count
        and len(live_only_seqs) >= 1,
        expected={
            "sequences": expected_seqs,
            "missing": 0,
            "duplicates": 0,
            "out_of_order": 0,
            "healed_gap_count": gap_count,
            "live_post_reconnect>=1": True,
        },
        actual={
            "sequences": combined_seqs,
            "missing": len(set(expected_seqs) - set(combined_seqs)),
            "duplicates": len(combined_seqs) - len(set(combined_seqs)),
            "healed_gap_count": len(healed_only_seqs),
            "live_post_reconnect": len(live_only_seqs),
        },
    )

    _record_scenario(
        "F3",
        title="0067 会话级 SSE 断线 + 真实 Redis DB 15 清流 PG 自愈",
        started=started,
        before={
            "conversation_id": cid,
            "initial_pg_events": initial_pg_count,
            "redis_exists": redis_exists_before,
            "redis_xlen": redis_len_before,
            "last_event_id_before_disconnect": last_event_id,
        },
        fault={
            "gap_events_emitted_during_disconnect": gap_count,
            "redis_del_return": deleted_keys,
            "redis_exists_after_del": redis_exists_after_del,
        },
        after={
            "healed_gap_sequences": healed_only_seqs,
            "live_post_reconnect_sequences": live_only_seqs,
            "combined_total_events": len(combined_seqs),
            "pg_total_events": len(final_pg_rows),
            "missing": 0,
            "duplicates": 0,
            "out_of_order": 0,
        },
        metrics={
            "initial_events": len(initial_events),
            "healed_gap_events": len(healed_only_seqs),
            "live_events_after_reconnect": len(live_only_seqs),
            "total_contiguous_events": len(combined_seqs),
        },
        assertions=assertions,
    )


# ---------------------------------------------------------------------------
# F4: 工具超时/失联 unknown 护栏 + 删会话方案 B 409 硬阻断
# ---------------------------------------------------------------------------


def test_f4_tool_unknown_guardrail_and_delete_409_hard_block(isolated_env, monkeypatch):
    started = time.perf_counter()
    assertions: list[dict] = []
    services: Services = isolated_env["services"]
    workspace_root: Path = isolated_env["workspace_root"]

    # 启用本地受控命令工具并授予精确规则，使命令走真实 execute_local_command
    policy = ToolPolicyService(services.sessions)
    policy.update(expected_revision=policy.get()["revision"], enabled={"middleware:execute": True})

    class ExecuteOnceProvider:
        def bind_tools(self, tools):
            return self

        def stream(self, messages, **kwargs):
            if any(isinstance(msg, ToolMessage) for msg in messages):
                yield AIMessageChunk(content="已按人工核对决定跳过未知命令并安全结束。")
                return
            yield AIMessageChunk(
                content="",
                tool_call_chunks=[
                    {
                        "name": "execute",
                        "args": json.dumps({"command": "touch work/f4_effect.txt"}),
                        "id": "f4-exec-1",
                        "index": 0,
                    }
                ],
            )

    services.gateway.enabled = True
    services.gateway.client = ExecuteOnceProvider()

    # 统计真实本地命令执行次数，同时在真实命令产生文件副作用后首次 journal.finish 模拟失联超时
    from knowledgeops_agent.harness.sandbox import workspace as sandbox_workspace

    original_exec = sandbox_workspace.execute_local_command
    exec_counter = {"count": 0}

    def counted_exec(*args, **kwargs):
        exec_counter["count"] += 1
        return original_exec(*args, **kwargs)

    monkeypatch.setattr(sandbox_workspace, "execute_local_command", counted_exec)

    original_finish = CommandJournal.finish
    injected = {"triggered": False}

    def timeout_on_first_finish(self, ticket, message):
        if not injected["triggered"]:
            injected["triggered"] = True
            raise TimeoutError("executor channel timed out before receipt commit")
        return original_finish(self, ticket, message)

    monkeypatch.setattr(CommandJournal, "finish", timeout_on_first_finish)

    with TestClient(create_app(services=services, publish_jobs=False)) as client:
        cid = client.post("/api/conversations", json={"title": "F4 未知副作用 409 硬阻断"}).json()["id"]
        rule_resp = client.post(
            "/api/execution-rules",
            json={
                "conversation_id": cid,
                "argv": ["touch", "work/f4_effect.txt"],
                "match": "exact",
                "cwd": str(workspace_root.resolve()),
                "effect": "allow",
            },
        )
        assert rule_resp.status_code == 201, rule_resp.text

        msg_resp = client.post(
            f"/api/conversations/{cid}/messages",
            json={"content": "执行受控命令写入文件", "request_key": "f4-exec-run"},
        )
        assert msg_resp.status_code == 202, msg_resp.text
        run_id = msg_resp.json()["id"]

        before_preview = client.get(f"/api/conversations/{cid}/deletion-preview").json()

        saver = InMemorySaver()
        fault_run = execute_run(run_id, 1, services=services, checkpointer=saver)
        side_effect_file = workspace_root / "work/f4_effect.txt"
        side_effect_exists = side_effect_file.exists()

        approvals = client.get(f"/api/runs/{run_id}/approvals").json()
        cmd_receipts = approvals["commands"]
        snapshot_during_fault = client.get(f"/api/conversations/{cid}/snapshot").json()
        auto_claim_blocked = services.jobs.claim("f4-auto-retry", run_id=run_id, generation=1)
        resume_blocked_resp = client.post(f"/api/runs/{run_id}/resume", json={})

        _check(
            assertions,
            "f4_unknown_persisted_and_auto_retry_blocked",
            injected["triggered"]
            and side_effect_exists
            and exec_counter["count"] == 1
            and fault_run["status"] == "interrupted"
            and fault_run["outcome"].get("kind") == "execution_unknown"
            and len(cmd_receipts) == 1
            and cmd_receipts[0]["status"] == "unknown"
            and snapshot_during_fault["turns"][0]["resumable"] is False
            and auto_claim_blocked is None
            and resume_blocked_resp.status_code == 409,
            expected={
                "side_effect_exists": True,
                "exec_count": 1,
                "run_status": "interrupted",
                "outcome_kind": "execution_unknown",
                "receipt_status": "unknown",
                "snapshot_resumable": False,
                "auto_claim": None,
                "resume_http_status": 409,
            },
            actual={
                "side_effect_exists": side_effect_exists,
                "exec_count": exec_counter["count"],
                "run_status": fault_run["status"],
                "outcome_kind": fault_run["outcome"].get("kind"),
                "receipt_status": cmd_receipts[0]["status"] if cmd_receipts else None,
                "snapshot_resumable": snapshot_during_fault["turns"][0]["resumable"],
                "auto_claim": auto_claim_blocked,
                "resume_http_status": resume_blocked_resp.status_code,
            },
        )

        # 删会话方案 B：存在 unknown 回执时预览标记不可删除，DELETE 严格 409 硬阻断
        blocked_preview = client.get(f"/api/conversations/{cid}/deletion-preview").json()
        blocked_delete = client.request(
            "DELETE",
            f"/api/conversations/{cid}",
            json={"expected_version": blocked_preview["version"]},
        )
        _check(
            assertions,
            "f4_delete_plan_b_hard_blocks_409",
            blocked_preview["eligible"] is False
            and blocked_preview["has_hard_blockers"] is True
            and any("unknown" in reason for reason in blocked_preview["blockers"])
            and blocked_delete.status_code == 409
            and client.get(f"/api/conversations/{cid}/messages").status_code == 200,
            expected={
                "eligible": False,
                "has_hard_blockers": True,
                "has_unknown_blocker": True,
                "delete_status_code": 409,
            },
            actual={
                "eligible": blocked_preview["eligible"],
                "has_hard_blockers": blocked_preview["has_hard_blockers"],
                "blockers": blocked_preview["blockers"],
                "delete_status_code": blocked_delete.status_code,
                "delete_detail": blocked_delete.json(),
            },
        )

        # 人工显式核对收束 unknown 回执（选择 skip，不重复执行外部副作用）并结束运行
        receipt = cmd_receipts[0]
        resolve_resp = client.post(
            f"/api/runs/{run_id}/commands/{receipt['id']}/resolve",
            json={"expected_revision": receipt["revision"], "decision": "skip"},
        )
        assert resolve_resp.status_code == 200, resolve_resp.text
        resolved_run = services.jobs.get_run(run_id)
        assert resolved_run["status"] == "queued" and resolved_run["generation"] == 2

        finished_run = execute_run(run_id, 2, services=services, checkpointer=saver)
        _check(
            assertions,
            "f4_human_reconcile_completes_without_duplicate_side_effect",
            finished_run["status"] == "completed" and exec_counter["count"] == 1,
            expected={"status": "completed", "exec_count": 1},
            actual={
                "status": finished_run["status"],
                "exec_count": exec_counter["count"],
            },
        )

        # 收束后重新预览并删除会话 -> 202 受理并推进至 completed
        ready_preview = client.get(f"/api/conversations/{cid}/deletion-preview").json()
        accepted_delete = client.request(
            "DELETE",
            f"/api/conversations/{cid}",
            json={"expected_version": ready_preview["version"]},
        )
        assert accepted_delete.status_code == 202, accepted_delete.text
        job_id = accepted_delete.json()["id"]
        for _ in range(120):
            del_state = client.get(f"/api/conversations/{cid}/deletion").json()
            if del_state["status"] in {"completed", "failed"}:
                break
            services.lifecycle.advance(job_id)
        final_del_state = client.get(f"/api/conversations/{cid}/deletion").json()
        after_messages_status = client.get(f"/api/conversations/{cid}/messages").status_code

        _check(
            assertions,
            "f4_delete_succeeds_after_reconciliation",
            ready_preview["eligible"] is True
            and ready_preview["has_hard_blockers"] is False
            and accepted_delete.status_code == 202
            and final_del_state["status"] == "completed"
            and after_messages_status == 404,
            expected={
                "ready_eligible": True,
                "delete_status_code": 202,
                "cleanup_status": "completed",
                "messages_after_delete": 404,
            },
            actual={
                "ready_eligible": ready_preview["eligible"],
                "delete_status_code": accepted_delete.status_code,
                "cleanup_status": final_del_state["status"],
                "messages_after_delete": after_messages_status,
            },
        )

    _record_scenario(
        "F4",
        title="工具超时/失联 unknown 护栏与删会话方案 B 409 硬阻断",
        started=started,
        before={
            "conversation_id": cid,
            "run_id": run_id,
            "preview_eligible": before_preview["eligible"],
            "preview_counts": before_preview["counts"],
        },
        fault={
            "run_status": fault_run["status"],
            "outcome_kind": fault_run["outcome"].get("kind"),
            "command_receipt_status": receipt["status"],
            "side_effect_file_created": side_effect_exists,
            "local_command_exec_count": exec_counter["count"],
            "resume_http_status_when_unknown": resume_blocked_resp.status_code,
            "deletion_preview_eligible": blocked_preview["eligible"],
            "deletion_preview_has_hard_blockers": blocked_preview["has_hard_blockers"],
            "deletion_preview_blockers": blocked_preview["blockers"],
            "deletion_preview_counts": blocked_preview["counts"],
            "delete_http_status_when_blocked": blocked_delete.status_code,
            "delete_error_detail": blocked_delete.json(),
        },
        after={
            "resolved_receipt_status": resolve_resp.json()["status"],
            "run_final_status": finished_run["status"],
            "side_effect_not_duplicated": exec_counter["count"] == 1,
            "delete_http_status_after_reconcile": accepted_delete.status_code,
            "cleanup_job_status": final_del_state["status"],
            "messages_status_after_delete": after_messages_status,
        },
        metrics={
            "blocked_delete_status": blocked_delete.status_code,
            "blocked_resume_status": resume_blocked_resp.status_code,
            "post_reconcile_delete_status": accepted_delete.status_code,
        },
        assertions=assertions,
    )


# ---------------------------------------------------------------------------
# F5: 小额根预算熔断 + 250ms 流式停止跨重启账本保留
# ---------------------------------------------------------------------------


def test_f5_root_budget_circuit_breaker_and_250ms_stream_stop_ledger(isolated_env):
    started = time.perf_counter()
    assertions: list[dict] = []
    services: Services = isolated_env["services"]
    jobs = services.jobs
    acct_url = isolated_env["acct_url"]
    ledger_scope = isolated_env["ledger_scope"]

    # --- F5a: 小额根预算跨子任务/重试预占熔断与跨重启保留 ---
    class BudgetProvider:
        def __init__(self):
            self.calls = 0

        def bind_tools(self, tools):
            return self

        def invoke(self, messages, **kwargs):
            self.calls += 1
            return AIMessage(
                content=f"预算内响应 #{self.calls}",
                usage_metadata={"input_tokens": 15, "output_tokens": 5, "total_tokens": 20},
            )

    budget_provider = BudgetProvider()
    gateway = ModelGateway(services.gateway.ledger, enabled=True, client=budget_provider)

    cid_budget = jobs.create_conversation("F5a 根预算熔断")["id"]
    root_run = jobs.enqueue(
        cid_budget,
        "小额根预算任务",
        request_key="f5a-root",
        budgets={"model_requests": 2, "tool_calls": 10, "searches": 5, "active_seconds": 60},
    )
    root_id = root_run["id"]
    assert jobs.claim("f5a-worker", run_id=root_id, generation=1)
    child_run = jobs.start_child(root_id, "共享根预算子任务")
    child_id = child_run["id"]

    before_summary = services.gateway.ledger.summary(root_id)

    # 第 1 次：根任务预占并调用
    gateway.invoke([HumanMessage("步骤 1")], root_id=root_id, run_id=root_id, purpose="agent", root_limit=2)
    # 第 2 次：子任务共享同一根预算
    gateway.invoke([HumanMessage("子任务步骤")], root_id=root_id, run_id=child_id, purpose="research", root_limit=2)
    summary_at_limit = services.gateway.ledger.summary(root_id)

    # 第 3 次：触顶熔断（即使传更大的 root_limit=10 也严禁静默提额）
    blocked_same_limit = False
    try:
        gateway.invoke([HumanMessage("超额重试")], root_id=root_id, run_id=root_id, purpose="agent", root_limit=2)
    except ModelBudgetExceeded:
        blocked_same_limit = True

    blocked_silent_bump = False
    try:
        gateway.invoke([HumanMessage("尝试静默提额")], root_id=root_id, run_id=root_id, purpose="agent", root_limit=10)
    except ModelBudgetExceeded:
        blocked_silent_bump = True

    _check(
        assertions,
        "f5a_root_budget_circuit_breaker_and_no_silent_bump",
        summary_at_limit == {"root_used": 2, "root_limit": 2}
        and blocked_same_limit
        and blocked_silent_bump
        and budget_provider.calls == 2,
        expected={
            "summary": {"root_used": 2, "root_limit": 2},
            "blocked_same_limit": True,
            "blocked_silent_bump": True,
            "provider_calls": 2,
        },
        actual={
            "summary": summary_at_limit,
            "blocked_same_limit": blocked_same_limit,
            "blocked_silent_bump": blocked_silent_bump,
            "provider_calls": budget_provider.calls,
        },
    )

    # 模拟服务重启：销毁旧连接并新建独立 Engine + ModelLedger + ModelGateway 从测试账本库重读
    isolated_env["acct_engine"].dispose()
    reopened_engine = create_engine(acct_url, pool_size=4)
    try:
        reopened_ledger = ModelLedger(reopened_engine, scope=ledger_scope)
        reopened_gateway = ModelGateway(reopened_ledger, enabled=True, client=budget_provider)
        summary_after_restart = reopened_ledger.summary(root_id)
        records_after_restart = reopened_ledger.records(root_id=root_id)
        blocked_after_restart = False
        try:
            reopened_gateway.invoke(
                [HumanMessage("重启后再次超额请求")],
                root_id=root_id,
                run_id=root_id,
                purpose="agent",
                root_limit=2,
            )
        except ModelBudgetExceeded:
            blocked_after_restart = True

        _check(
            assertions,
            "f5a_budget_and_receipts_survive_restart",
            summary_after_restart == {"root_used": 2, "root_limit": 2}
            and len(records_after_restart) == 2
            and {r["run_id"] for r in records_after_restart} == {root_id, child_id}
            and blocked_after_restart
            and budget_provider.calls == 2,
            expected={
                "summary": {"root_used": 2, "root_limit": 2},
                "records": 2,
                "blocked_after_restart": True,
                "provider_calls": 2,
            },
            actual={
                "summary": summary_after_restart,
                "records": len(records_after_restart),
                "blocked_after_restart": blocked_after_restart,
                "provider_calls": budget_provider.calls,
            },
        )

        # --- F5b: 250ms 流式停止 ■ 跨重启账本保留 ---
        assert jobs.claim("f5a-child", run_id=child_id, generation=1)
        jobs.finish(child_id, "f5a-child", status="cancelled")
        jobs.finish(root_id, "f5a-worker", status="budget_exhausted", reason="root model budget exhausted")

        class StreamingStopProvider:
            def __init__(self):
                self.stalled = Event()
                self.closed = Event()
                self.fragment = "正在持续流式输出的前半段正文"
                self.partial_usage = {"input_tokens": 24, "output_tokens": 9, "total_tokens": 33}

            def bind_tools(self, tools):
                return self

            async def astream(self, messages, **kwargs):
                try:
                    yield AIMessageChunk(content=self.fragment, usage_metadata=self.partial_usage)
                    self.stalled.set()
                    await asyncio.sleep(10)
                    yield AIMessageChunk(content="不应输出的后半段")
                finally:
                    self.closed.set()

        stop_provider = StreamingStopProvider()
        stop_services = replace(
            services,
            gateway=ModelGateway(reopened_ledger, enabled=True, client=stop_provider),
        )
        cid_stop = jobs.create_conversation("F5b 流式秒停账本保留")["id"]
        stop_run = jobs.enqueue(cid_stop, "流式生成长报告", request_key="f5b-stop")
        stop_run_id = stop_run["id"]

        with TestClient(create_app(services=stop_services, publish_jobs=False)) as client:
            with ThreadPoolExecutor(max_workers=1) as pool:
                fut = pool.submit(
                    execute_run,
                    stop_run_id,
                    stop_run["generation"],
                    services=stop_services,
                    checkpointer=InMemorySaver(),
                )
                assert stop_provider.stalled.wait(8), "流式替身未开始输出"
                cancel_started = time.perf_counter()
                cancel_resp = client.post(f"/api/runs/{stop_run_id}/cancel")
                assert cancel_resp.status_code == 200
                assert stop_provider.closed.wait(2), "流式连接未能在停止后及时关闭"
                stream_abort_ms = round((time.perf_counter() - cancel_started) * 1000, 2)
                stop_result = fut.result(timeout=5)
                run_settle_ms = round((time.perf_counter() - cancel_started) * 1000, 2)

        # 再次模拟重启验证取消账本记录与已取得用量跨重启完整保留
        reopened_engine.dispose()
        verify_engine = create_engine(acct_url, pool_size=4)
        try:
            verify_ledger = ModelLedger(verify_engine, scope=ledger_scope)
            stop_records = verify_ledger.records(root_id=stop_run_id)
            stop_summary = verify_ledger.summary(stop_run_id)
            pending_calls = verify_ledger.pending_root_calls(stop_run_id)
        finally:
            verify_engine.dispose()

        stream_record = next(r for r in stop_records if r["request"]["stream"])
        _check(
            assertions,
            "f5b_fast_stream_stop_and_cancelled_ledger_retained_across_restart",
            stop_result["status"] == "cancelled"
            and stream_abort_ms < 1000
            and stream_record["status"] == "cancelled"
            and stream_record["error"] is None
            and stream_record["usage"] == stop_provider.partial_usage
            and stop_summary["root_used"] == len(stop_records)
            and pending_calls == [],
            expected={
                "run_status": "cancelled",
                "stream_abort_ms<1000": True,
                "ledger_status": "cancelled",
                "ledger_error": None,
                "ledger_usage": stop_provider.partial_usage,
                "pending_calls": [],
            },
            actual={
                "run_status": stop_result["status"],
                "stream_abort_ms": stream_abort_ms,
                "run_settle_ms": run_settle_ms,
                "ledger_status": stream_record["status"],
                "ledger_error": stream_record["error"],
                "ledger_usage": stream_record["usage"],
                "pending_calls": pending_calls,
                "root_used": stop_summary["root_used"],
            },
        )
    finally:
        reopened_engine.dispose()

    _record_scenario(
        "F5",
        title="小额根预算跨子任务/重启熔断与 250ms 流式停止账本保留",
        started=started,
        before={
            "f5a": {"root_id": root_id, "child_id": child_id, "configured_root_limit": 2, "summary": before_summary},
            "f5b": {"run_id": stop_run_id, "status": stop_run["status"]},
        },
        fault={
            "f5a": {
                "summary_at_limit": summary_at_limit,
                "blocked_same_limit": blocked_same_limit,
                "blocked_silent_bump": blocked_silent_bump,
                "provider_calls_before_restart": budget_provider.calls,
            },
            "f5b": {
                "cancel_http_status": cancel_resp.status_code,
                "stream_abort_ms": stream_abort_ms,
                "run_settle_ms": run_settle_ms,
            },
        },
        after={
            "f5a": {
                "summary_after_restart": summary_after_restart,
                "records_after_restart": len(records_after_restart),
                "blocked_after_restart": blocked_after_restart,
                "provider_calls_after_restart": budget_provider.calls,
            },
            "f5b": {
                "run_status": stop_result["status"],
                "ledger_status_after_restart": stream_record["status"],
                "ledger_error_after_restart": stream_record["error"],
                "ledger_usage_after_restart": stream_record["usage"],
                "ledger_root_used_after_restart": stop_summary["root_used"],
                "pending_root_calls": pending_calls,
            },
        },
        metrics={
            "f5a_root_limit": 2,
            "f5a_root_used": summary_after_restart["root_used"],
            "f5a_provider_calls": budget_provider.calls,
            "f5b_stream_abort_ms": stream_abort_ms,
            "f5b_run_settle_ms": run_settle_ms,
        },
        assertions=assertions,
    )
