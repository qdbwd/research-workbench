"""EXEC-37：从真实研发绑定、文件、审批与运行外盒到隔离执行器协议的正逆向验证。"""

import hashlib
import json
from threading import Event, Thread

import pytest
from fixtures.research_experiment_provider import DESIGN
from sqlalchemy import select
from test_research_execution import client as research_client
from test_research_execution import create_task, submit
from test_research_execution import services as research_services
from test_research_map import update_node

from knowledgeops_agent.persistence.files import FileStore
from knowledgeops_agent.persistence.models import (
    ConversationEvent,
    KnowledgeDocument,
    KnowledgeVersion,
    ResearchExperiment,
    ResearchExperimentSeries,
    Run,
    RunDispatch,
    Source,
    SourceUse,
    new_id,
    utcnow,
)
from knowledgeops_agent.research import deliveries, experiments
from knowledgeops_agent.research.runners import FakeExperimentRunner, RunnerResult
from knowledgeops_agent.research.service import ResearchConflict

client = research_client
services = research_services


def enable_sandbox(services, tmp_path):
    """保留真实 PG、ORM、FileStore、操作回执及真实运行控制，只替换最外层派发。"""
    sent = []
    services.sessions.configure(info={
        **services.sessions.kw["info"], "sandbox_enabled": True, "file_store": FileStore(tmp_path / "workspace"),
    })
    services.jobs.sandbox_enabled = True
    services.jobs.dispatch_experiment = sent.append
    return sent


def setup_branch(client, services, tmp_path):
    sent = enable_sandbox(services, tmp_path)
    chat, task = create_task(client)
    mapped = update_node(client, task, "topic", {"question": "比较吞吐量", "criteria": "固定样本对照"})
    assert mapped.is_success, mapped.text
    return sent, chat, f"/api/research-tasks/{task['id']}", mapped.json()["map"]["nodes"][0]["id"]


def _with_run(services, chat, call, operation, *args, **kwargs):
    run = services.jobs.enqueue(chat, "比较算法", request_key=call)
    assert services.jobs.claim("proposer", run_id=run["id"], generation=run["generation"])
    try:
        return operation(services.jobs, run["id"], "proposer", call, *args, **kwargs)
    finally:
        services.jobs.finish(run["id"], "proposer", status="completed")


def draft(services, chat, node_id, *, call="create", inputs=None, direction="maximize"):
    return _with_run(
        services, chat, call, experiments.create_series, node_id, "对照组", "比较执行结果",
        "import json\nfrom pathlib import Path\nvalue = json.load(open('work/value.json'))\n"
        "Path('out/metrics.json').write_text(json.dumps(dict(score=value, latency=1)))\n",
        {"primary_metric": "score", "direction": direction, "seed": 42,
         "constraints": [{"metric": "latency", "op": "<=", "value": 100}]},
        inputs=inputs, design_plan=DESIGN,
    )


def lock(client, base, series_id):
    body = {"operation_id": "lock", "expected_control_version": client.get(base).json()["control_version"]}
    response = client.post(base + f"/experiment-series/{series_id}/lock", json=body)
    assert response.is_success, response.text
    return response.json()


def propose(services, chat, series_id, *, call="propose", parent=None, script="value = 1\n"):
    return _with_run(services, chat, call, experiments.propose_run, series_id, "更新候选值", script, parent)


def action(client, base, attempt_id, action, **kwargs):
    response = client.post(base + f"/experiments/{attempt_id}", json={
        "operation_id": action, "action": action, **kwargs,
    })
    assert response.is_success, response.text
    return response.json()


def runner_result(score=1, latency=100):
    return RunnerResult(
        artifacts={"metrics.json": json.dumps({"score": score, "latency": latency}).encode()},
        stdout=b"OK\n", duration_ms=32,
    )


def finish(client, services, base, attempt_id, result):
    experiments.execute(services.jobs, attempt_id, FakeExperimentRunner(callback=lambda _: result))
    response = client.get(base + f"/experiments/{attempt_id}")
    assert response.is_success, response.text
    return response.json()


def test_e02_series_lock_explicit_approval_and_immutable_payload(client, services, tmp_path):
    sent, chat, base, node = setup_branch(client, services, tmp_path)
    assert client.get(base + "/experiments").json() == {"enabled": True, "items": []}
    with pytest.raises((ResearchConflict, ValueError)):
        draft(services, chat, "missing", call="missing")
    series = draft(services, chat, node)
    sid = series["id"]
    path = base + f"/experiment-series/{sid}"
    assert series["status"] == "draft"
    with pytest.raises(ResearchConflict):
        propose(services, chat, sid, call="early")
    assert client.post(path + "/lock", json={"operation_id": "bad", "expected_control_version": 999}).status_code == 409
    before = client.get(path).json()
    assert hashlib.sha256(before["verifier_script"].encode()).hexdigest() == before["verifier_sha256"]
    locked = lock(client, base, sid)
    assert locked["status"] == "locked" and locked["locked_at"]
    assert lock(client, base, sid) == locked
    assert client.post(path + "/lock", json={"operation_id": "repeat", "expected_control_version": 1}).status_code == 409
    for field in ("verifier_script", "inputs", "metric_spec"):
        assert not client.post(path + "/lock", json={
            "operation_id": field, "expected_control_version": 1, field: "change",
        }).is_success
    row = propose(services, chat, sid)
    eid = row["id"]
    target = base + f"/experiments/{eid}"
    assert row["status"] == "awaiting_approval" and not sent
    experiments.execute(services.jobs, eid, FakeExperimentRunner(callback=lambda _: pytest.fail("未经授权")))
    assert not sent and client.get(target).json()["status"] == "awaiting_approval"
    assert client.post(target, json={
        "operation_id": "stale", "action": "approve", "expected_revision_id": "wrong",
    }).status_code == 409
    approved = action(client, base, eid, "approve")
    assert approved == action(client, base, eid, "approve")
    assert sent == [eid]
    assert client.post(target, json={"operation_id": "approve", "action": "reject"}).status_code == 409
    final = finish(client, services, base, eid, runner_result())
    assert final["status"] == "completed" and final["evidence_id"]
    evidence = client.get(base + f"/evidence/{final['evidence_id']}").json()
    assert evidence["kind"] == "experiment" and "score" in evidence["text"]
    after = client.get(path).json()
    for field in ("verifier_script", "verifier_sha256", "metric_spec", "input_manifest"):
        assert after[field] == before[field]
    assert "script" not in after["leaderboard"][0]
    assert after["baseline_experiment_id"] == eid
    denied = propose(services, chat, sid, call="denied")
    assert action(client, base, denied["id"], "reject")["status"] == "cancelled"
    assert sent == [eid]


@pytest.mark.parametrize("asset", ["verifier", "script", "input"])
def test_e02_modified_immutable_file_never_reaches_runner(client, services, tmp_path, asset):
    _, chat, base, node = setup_branch(client, services, tmp_path)
    sid = draft(services, chat, node, inputs=[{"name": "a.txt", "kind": "inline_text", "content": "abc"}])["id"]
    lock(client, base, sid)
    eid = propose(services, chat, sid)["id"]
    action(client, base, eid, "approve")
    with services.sessions() as session:
        row = session.get(ResearchExperiment, eid)
        series = session.get(ResearchExperimentSeries, sid)
        key = {"verifier": series.verifier_key, "script": row.script_key, "input": series.input_manifest[0]["storage_key"]}[asset]
        session.info["file_store"].path(key).write_bytes(b"changed")
    experiments.execute(services.jobs, eid, FakeExperimentRunner(callback=lambda _: pytest.fail("篡改材料被执行")))
    row = client.get(base + "/experiments").json()["items"][0]
    assert row["status"] == "failed" and row["verdict"] == "crash" and not row["evidence_id"]


def test_e03_read_only_multisource_freeze_rejects_cross_scope_deleted_and_oversize(client, services, tmp_path):
    _, chat, base, node = setup_branch(client, services, tmp_path)
    original = b"x,y\n1,2\n"
    source = services.sources.import_text("a.csv", "统计表正文", kind="file", raw_bytes=original)
    with services.sessions.begin() as session:
        doc = KnowledgeDocument(id=new_id())
        session.add(doc)
        session.flush()
        version = KnowledgeVersion(id=new_id(), document_id=doc.id, title="说明", number=1,
                                   body="知识正文", action="create", root_id=new_id())
        session.add(version)
        session.flush()
        did, vid = doc.id, version.id
        doc.current_version_id = vid
    inputs = [
        {"name": "a.csv", "kind": "source_original", "version_id": source["version_id"]},
        {"name": "表.txt", "kind": "source_body", "version_id": source["version_id"]},
        {"name": "doc.md", "kind": "knowledge_body", "version_id": vid},
        {"name": "inline.txt", "kind": "inline_text", "content": "数据"},
        {"name": "inline.json", "visibility": "verifier_only", "kind": "inline_json", "content": {"x": 12}},
    ]
    sid = draft(services, chat, node, inputs=inputs)["id"]
    locked = lock(client, base, sid)
    assert len(locked["input_manifest"]) == 5
    assert [x["visibility"] for x in locked["input_manifest"]] == ["shared"] * 4 + ["verifier_only"]
    eid = propose(services, chat, sid)["id"]
    action(client, base, eid, "approve")
    with services.sessions.begin() as session:
        session.delete(session.get(SourceUse, (source["id"], "library", "default")))
    with pytest.raises((ValueError, KeyError, PermissionError)):
        draft(services, chat, node, call="scope", inputs=inputs)
    with services.sessions.begin() as session:
        session.get(Source, source["id"]).deleted_at = utcnow()
        session.get(KnowledgeDocument, did).deleted_at = utcnow()
    invalid = [
        inputs[:1], inputs[2:3], [{**inputs[0], "version_id": new_id()}], [inputs[3]] * 2,
        [inputs[3], {**inputs[3], "visibility":"verifier_only"}],
        *[[{**inputs[3], "name": name}] for name in ("../a", "a\\b", "manifest.json", "/etc/a", "a\n")],
        [{**inputs[3], "name": f"{i}.txt"} for i in range(21)],
        [{**inputs[3], "content": "a" * (8 * 1024**2 + 1)}],
    ]
    for i, invalid_inputs in enumerate(invalid):
        with pytest.raises((ValueError, KeyError, PermissionError)):
            draft(services, chat, node, call=f"bad-{i}", inputs=invalid_inputs)
    assert len(client.get(base + "/experiment-series").json()) == 1

    def frozen(request):
        assert request.visibility["inline.json"] == "verifier_only"
        assert request.seed == 42 and request.attempt_id == eid
        assert request.inputs == {"a.csv": original, "表.txt": "统计表正文".encode(),
                                  "doc.md": "知识正文".encode(), "inline.txt": "数据".encode(),
                                  "inline.json": b'{"x":12}'}
        return runner_result()

    experiments.execute(services.jobs, eid, FakeExperimentRunner(callback=frozen))
    assert client.get(base + f"/experiments/{eid}").json()["verdict"] == "keep"


@pytest.mark.parametrize(("direction", "better"), [("maximize", 12), ("minimize", 8)])
def test_e04_metric_guard_baseline_and_crashes(client, services, tmp_path, direction, better):
    _, chat, base, node = setup_branch(client, services, tmp_path)
    sid = draft(services, chat, node, direction=direction)["id"]
    lock(client, base, sid)
    previous = None
    cases = [
        (runner_result(10), "keep"), (runner_result(better, 101), "discard"), (runner_result(10), "discard"),
        (runner_result(better), "keep"), (RunnerResult(exit_code=1), "crash"),
        (RunnerResult(artifacts={"metrics.json": b"{bad"}), "crash"),
        (RunnerResult(artifacts={"metrics.json": b'{"score":NaN}'}), "crash"),
        (RunnerResult(artifacts={"metrics.json": b'{"latency":1}'}), "crash"),
        (RunnerResult(timed_out=True, exit_code=-9), "crash"),
    ]
    for index, (result, verdict) in enumerate(cases):
        eid = propose(services, chat, sid, call=f"round-{index}")["id"]
        action(client, base, eid, "approve")
        row = finish(client, services, base, eid, result)
        assert row["iteration_no"] == index + 1 and row["verdict"] == verdict
        if index == 1:
            assert row["metrics"]["constraints_passed"] is False and row["metrics"]["failed_constraints"]
        if index == 3:
            assert row["metrics"]["delta_vs_baseline"] == better - 10
        if result.timed_out:
            assert row["status"] == "timed_out" and not row["evidence_id"]
        if verdict == "keep":
            previous = eid
        assert client.get(base + f"/experiment-series/{sid}").json()["baseline_experiment_id"] == previous


def test_e05_unified_diff_and_reproduce_by_reference(client, services, tmp_path):
    _, chat, base, node = setup_branch(client, services, tmp_path)
    sid = draft(services, chat, node)["id"]
    lock(client, base, sid)
    first = propose(services, chat, sid)
    action(client, base, first["id"], "approve")
    finish(client, services, base, first["id"], runner_result())
    second = propose(services, chat, sid, call="second", script="value = 2\n", parent=first["id"])
    path = base + f"/experiments/{second['id']}"
    detail = client.get(path).json()
    assert detail["diff_against_id"] == first["id"]
    assert "-value = 1\n+value = 2" in detail["unified_diff"]
    assert client.get(path, params={"diff_against": new_id()}).status_code == 404
    assert client.get(path, params={"diff_against": first["id"]}).json()["unified_diff"] == detail["unified_diff"]
    action(client, base, second["id"], "cancel")
    copy = action(client, base, second["id"], "reproduce")
    assert copy["status"] == "awaiting_approval" and copy["id"] != second["id"]
    assert copy["reproduced_from"] == second["id"]
    assert copy["script_sha256"] == second["script_sha256"]
    with services.sessions() as session:
        assert session.get(ResearchExperiment, copy["id"]).script_key == session.get(ResearchExperiment, second["id"]).script_key


@pytest.mark.parametrize(("params", "values", "valid", "reason"), [
    ({"max_total_executions": 2}, [None, 8], 1, "总执行"),
    ({"max_crash_retries_per_step": 1}, [None, None], 0, "修错"),
    ({"early_stop_no_improve": 2, "max_valid_runs": 5}, [8, 7, 6], 3, "无提升"),
    ({"max_valid_runs": 2}, [8, None, 9], 2, "有效"),
])
def test_e10_bounded_authority_retry_early_stop_and_hard_limit(client, services, tmp_path, params, values, valid, reason):
    sent, chat, base, node = setup_branch(client, services, tmp_path)
    sid = draft(services, chat, node)["id"]
    lock(client, base, sid)
    url = base + f"/experiment-series/{sid}"
    for key, value in (("max_valid_runs", 6), ("max_total_executions", 9),
                       ("early_stop_no_improve", 0), ("max_crash_retries_per_step", 3)):
        assert client.post(url + "/auto-loop", json={"operation_id": key, "action": "start", key: value}).status_code == 400
    started = client.post(url + "/auto-loop", json={"operation_id": "start", "action": "start", **params})
    assert started.is_success, started.text
    for index, score in enumerate(values):
        cfg = client.get(url).json()["auto_loop_config"]
        assert cfg["enabled"] and cfg["status"] == "running"
        rid = cfg["pending_run_id"]
        with services.sessions() as session:
            assert session.scalar(select(RunDispatch).where(RunDispatch.run_id == rid)) is not None
            run = session.get(Run, rid)
            assert run.origin == "automatic" and run.conversation_id == chat
            creator = session.get(ResearchExperimentSeries, sid).created_by_run_id
            assert cfg["budget_root_id"] == "exp-loop:" + cfg["grant_id"] != creator
            assert run.budgets["model_requests"] == cfg["grant_budgets"]["model_requests"] == cfg["max_total_executions"] * 6
            assert run.input_data["research"]["experiment_series_id"] == sid
        assert services.jobs.claim("auto", run_id=rid, generation=1)
        row = experiments.propose_run(services.jobs, rid, "auto", "next", sid, "调整", "value=1")
        assert row["status"] == "approved" and sent[-1] == row["id"]
        with pytest.raises(ResearchConflict):
            experiments.propose_run(services.jobs, rid, "auto", "extra", sid, "越过限额", "value=2")
        services.jobs.finish(rid, "auto", status="completed")
        result = runner_result(score) if score else RunnerResult(exit_code=1, stderr=b"calculation error")
        finish(client, services, base, row["id"], result)
        cfg = client.get(url).json()["auto_loop_config"]
        assert cfg["used_total_executions"] == index + 1
        if not score and cfg["enabled"]:
            from knowledgeops_agent.research.execution import background

            next_run = services.jobs.get_run(cfg["pending_run_id"])
            assert "calculation error" not in next_run["task"]
            assert next_run["task"] == services.jobs.get_run(rid)["task"]
            with services.sessions() as session:
                dynamic = background(session, next_run["input"]["research"])["experiments"]["auto_loop"]
                assert dynamic["last_result"]["traceback"] == "calculation error"
    assert cfg["used_valid_runs"] == valid and cfg["status"] in ("stopped", "completed")
    assert not cfg["enabled"] and reason in cfg["stop_reason"]
    assert len(sent) == len(values)


@pytest.mark.parametrize("mode", ["stop", "expired", "budget", "brief"])
def test_e10_manual_stop_untrusted_binding_budget_and_brief_drift(client, services, tmp_path, mode):
    from fixtures.research_revisions import append_legacy_brief
    from langgraph.checkpoint.memory import InMemorySaver
    from test_research_execution import BriefReader

    from knowledgeops_agent.app.runs.service import RunStopped
    from knowledgeops_agent.app.runs.worker import execute_run

    sent, chat, base, node = setup_branch(client, services, tmp_path)
    sid = draft(services, chat, node)["id"]
    lock(client, base, sid)
    url = base + f"/experiment-series/{sid}"
    response = client.post(url + "/auto-loop", json={"operation_id": "go", "action": "start"})
    assert response.is_success, response.text
    cfg = response.json()["auto_loop_config"]
    rid = cfg["pending_run_id"]
    if mode == "stop":
        stop = client.post(url + "/auto-loop", json={"operation_id": "stop", "action": "stop"})
        assert stop.is_success, stop.text
        assert services.jobs.get_run(rid)["status"] == "cancelled"
    elif mode == "expired":
        assert services.jobs.claim("agent", run_id=rid, generation=1)
        with services.sessions.begin() as session:
            run = session.get(Run, rid)
            run.input_data = {**run.input_data, "research": {
                **run.input_data["research"], "experiment_budget_root_id": new_id(),
            }}
        with pytest.raises(RunStopped):
            services.jobs.guard(rid, worker_id="agent")
        services.jobs.finish(rid, "agent", status="cancelled")
    elif mode == "budget":
        # 用实际隔离账本耗尽原根，仅换离线模型供应商，不伪造 ModelBudgetExceeded。
        gateway = services.gateway
        gateway.enabled, gateway.client = True, BriefReader()
        origin = cfg["budget_root_id"]
        reservation = gateway.ledger.reserve(origin, origin, "agent", [], root_limit=1)
        gateway.ledger.finish(reservation, error="offline reservation", duration_ms=1)
        result = execute_run(rid, 1, services=services, checkpointer=InMemorySaver())
        # 领取时已经发现原账本耗尽，不创建执行上下文，也不能恢复旧授权。
        assert result is None
        rejected = services.jobs.get_run(rid)
        assert rejected["status"] == "interrupted" and "预算" in rejected["stop_reason"]
        with pytest.raises(ValueError):
            services.jobs.resume(rid)
        assert not gateway.client.requests
        assert gateway.ledger.summary(origin)["root_used"] == 1
        assert not gateway.ledger.summary(rid)["root_used"]
    else:
        assert services.jobs.claim("agent", run_id=rid, generation=1)
        attempt = experiments.propose_run(services.jobs, rid, "agent", "run", sid, "改动", "value=1")
        services.jobs.finish(rid, "agent", status="completed")

        def revise(_):
            append_legacy_brief(services, client.get(base).json(), {"goal": "目标已改变"})
            return runner_result()

        experiments.execute(services.jobs, attempt["id"], FakeExperimentRunner(callback=revise))
        assert client.get(base + f"/experiments/{attempt['id']}").json()["verdict"] == "needs_review"
    cfg = client.get(url).json()["auto_loop_config"]
    assert cfg["status"] == "stopped" and cfg["stop_reason"]
    assert len(sent) == int(mode == "brief")


@pytest.mark.parametrize("late", [False, True])
def test_e11_running_cancel_poll_and_late_success_is_not_evidence(client, services, tmp_path, late):
    _, chat, base, node = setup_branch(client, services, tmp_path)
    sid = draft(services, chat, node)["id"]
    lock(client, base, sid)
    eid = propose(services, chat, sid)["id"]
    action(client, base, eid, "approve")
    entered, cancelled = Event(), Event()

    class Gate:
        def execute(self, request):
            entered.set()
            assert cancelled.wait(6)
            return runner_result() if late else RunnerResult(cancelled=True, exit_code=-9)

        def cancel(self, attempt_id):
            assert attempt_id == eid
            cancelled.set()
            return True

    worker = Thread(target=experiments.execute, args=(services.jobs, eid, Gate()))
    worker.start()
    assert entered.wait(5)
    assert action(client, base, eid, "cancel")["status"] == "cancel_requested"
    worker.join(8)
    assert cancelled.is_set() and not worker.is_alive()
    item = client.get(base + f"/experiments/{eid}").json()
    assert item["status"] == ("stale" if late else "cancelled")
    assert not item["evidence_id"] and item["verdict"] is None
    if late:
        assert item["metrics"]["primary_value"] == 1
    assert not client.get(base + f"/experiment-series/{sid}").json()["baseline_experiment_id"]


@pytest.mark.parametrize("initial", ["dispatched", "running", "cancel_requested"])
def test_e11_recovery_unknown_no_automatic_replay(client, services, tmp_path, initial):
    sent, chat, base, node = setup_branch(client, services, tmp_path)
    sid = draft(services, chat, node)["id"]
    lock(client, base, sid)
    eid = propose(services, chat, sid)["id"]
    action(client, base, eid, "approve")
    with services.sessions.begin() as session:
        session.get(ResearchExperiment, eid).status = initial
    experiments.recover(services.jobs)
    experiments.recover(services.jobs)
    experiments.execute(services.jobs, eid, FakeExperimentRunner(callback=lambda _: pytest.fail("重跑未知实验")))
    assert sent == [eid]
    assert client.get(base + f"/experiments/{eid}").json()["status"] == "unknown"


@pytest.mark.parametrize("pause_at", ["never", "blocked", "running"])
def test_unknown_experiment_prevents_delivery_until_stop_is_confirmed(client, services, tmp_path, pause_at):
    _, chat, base, node = setup_branch(client, services, tmp_path)
    sid = draft(services, chat, node)["id"]
    lock(client, base, sid)
    proposed = propose(services, chat, sid)
    path = base + f"/experiments/{proposed['id']}"
    action(client, base, proposed["id"], "approve")
    with services.sessions.begin() as session:
        session.get(ResearchExperiment, proposed["id"]).status = "running"

    result = submit(client, chat, "deliver-after-loss")
    services.jobs.claim("deliverer", run_id=result["id"], generation=result["generation"])
    handoff = deliveries.submit(services.jobs, result["id"], "deliverer", "delivery", {
        "title": "已有诊断", "diagnosis": "两类错因需要分别调查。", "recommendations": "先排查证据的读取链。",
        "limitations": "还没有经过核验的实验结果。", "source_version_ids": [], "evidence_ids": [],
    })

    def control(action):
        task = client.get(base).json()
        response = client.post(base + "/control", json={
            "operation_id": action, "action": action, "expected_control_version": task["control_version"],
        })
        assert response.status_code == 200, response.text
        return response.json()

    if pause_at == "running":
        control("pause")
        # 已观察到暂停的 Worker 也必须允许取消优先，不能让旧图落到可恢复暂停。
        assert services.jobs.settle_pause(result["id"], "deliverer", outcome={})["status"] == "cancelled"
        control("resume")
    else:
        services.jobs.finish(result["id"], "deliverer", status="completed")
    assert client.get(base).json()["status"] == "open"
    experiments.recover(services.jobs)
    experiments.execute(services.jobs, proposed["id"], FakeExperimentRunner(callback=lambda _: pytest.fail("不应重跑未知实验")))
    [delivery] = client.get(base + "/deliveries").json()["items"]
    assert delivery["id"] == handoff["delivery_id"]
    assert delivery["status"] == ("superseded" if pause_at == "running" else "blocked")
    assert delivery["blockers"] == [{"id": proposed["id"], "kind": "experiment", "status": "unknown"}]
    current = client.get(base).json()
    if pause_at == "blocked":
        control("pause")
        current = control("resume")
        [withdrawn] = client.get(base + "/deliveries").json()["items"]
        assert withdrawn["status"] == "superseded" and withdrawn["drain_state"] == "blocked"
    stop = client.post(path, json={
        "operation_id": "confirmed-stop", "action": "acknowledge_stop",
        "expected_revision_id": current["head"]["id"], "expected_control_version": current["control_version"],
        "reason": "管理员已检查实例和容器均停止。原结果未知。",
    })
    assert stop.status_code == 200, stop.text
    assert stop.json()["evidence_id"] is None
    pause_before_stop = pause_at != "never"
    assert client.get(base).json()["status"] == ("open" if pause_before_stop else "awaiting_acceptance")
    [saved] = client.get(base + "/deliveries").json()["items"]
    assert saved["status"] == ("superseded" if pause_before_stop else "submitted")
    assert saved["drain_state"] == "settled"
    messages = client.get(f"/api/conversations/{chat}/messages").json()
    assert any(message["id"] == handoff["delivery_id"] for message in messages) is not pause_before_stop
    if pause_before_stop:
        assert submit(client, chat, "continue-after-drain")["status"] == "queued"

def test_e12_sse_follows_active_branch_from_proposal_to_result(client, services, tmp_path):
    _, chat, base, node = setup_branch(client, services, tmp_path)
    sid = draft(services, chat, node)["id"]
    lock(client, base, sid)
    eid = propose(services, chat, sid)["id"]
    action(client, base, eid, "approve")
    finish(client, services, base, eid, runner_result())
    with services.sessions() as session:
        events = list(session.scalars(select(ConversationEvent).where(
            ConversationEvent.conversation_id == chat,
            ConversationEvent.kind == "research_experiment_updated",
        ).order_by(ConversationEvent.sequence)))
        assert [e.data["status"] for e in events if e.data["attempt_id"] == eid] == [
            "awaiting_approval", "approved", "running", "completed",
        ]
        assert events[-1].data["series_id"] == sid and events[-1].data["verdict"] == "keep"


def test_e02_real_tool_requires_reapproval_after_material_brief_change(client, services, tmp_path):
    from fixtures.research_revisions import append_legacy_brief
    from langchain_core.messages import AIMessageChunk
    from langgraph.checkpoint.memory import InMemorySaver
    from test_research_execution import BriefReader

    from knowledgeops_agent.app.runs.worker import execute_run
    from knowledgeops_agent.harness.tools.policy import ToolPolicyService

    sent, chat, base, node = setup_branch(client, services, tmp_path)
    sid = draft(services, chat, node)["id"]
    lock(client, base, sid)
    policy = ToolPolicyService(services.sessions)
    policy.update(expected_revision=policy.get()["revision"], enabled={"builtin:propose_experiment_run": True})

    class Proposer(BriefReader):
        def stream(self, messages, **kwargs):
            self.requests.append(messages)
            if len(self.requests) > 1:
                yield AIMessageChunk("等待人工确认固定输入后执行。")
                return
            yield AIMessageChunk("", tool_call_chunks=[{
                "name": "propose_experiment_run", "id": "request", "index": 0,
                "args": json.dumps({"series_id": sid, "hypothesis_delta": "调整阈值", "experiment_script": "value=2"}),
            }])

    services.gateway.client, services.gateway.enabled = Proposer(), True
    run = submit(client, chat)
    assert execute_run(run["id"], run["generation"], services=services,
                       checkpointer=InMemorySaver())["status"] == "completed"
    [attempt] = client.get(base + "/experiments").json()["items"]
    assert attempt["status"] == "awaiting_approval" and not sent
    current = append_legacy_brief(services, client.get(base).json(), {"goal": "调整衡量目标"})
    path = base + f"/experiments/{attempt['id']}"
    assert client.get(path).json()["status"] == "cancelled"
    assert client.get(base + "/experiments").json()["items"][0]["status"] == "cancelled"
    assert client.post(path, json={"operation_id": "old", "action": "approve"}).status_code == 409
    retried = action(client, base, attempt["id"], "reproduce")
    assert retried["status"] == "awaiting_approval" and retried["source_revision_id"] == current["head"]["id"]
    assert retried["input_sha256"] == attempt["input_sha256"] and not sent


def test_experiment_tool_docstrings_guide_human_lock_before_propose():
    """research Pack 实验工具说明须明确要求起草后先等人类在独立实验页锁定评测裁判。"""
    from knowledgeops_agent.research.tools import (
        create_experiment_series,
        propose_experiment_run,
    )

    guidance = (
        "调用 `create_experiment_series` 起草系列后，须先结束本轮并引导用户在「独立实验」页点击"
        "「锁定评测裁判」，严禁在同轮未锁定时直接调用 `propose_experiment_run`"
    )
    assert guidance in (create_experiment_series.description or "")
    assert guidance in (propose_experiment_run.description or "")
