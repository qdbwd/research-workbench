"""EXEC-37 R1：真实控制事务、账本、会话事件与历史修订下的自动迭代收敛。"""

import pytest
from fixtures.prompt_layout import runtime_background
from fixtures.research_revisions import append_legacy_brief
from langgraph.checkpoint.memory import InMemorySaver
from sqlalchemy import select
from sqlalchemy.exc import SQLAlchemyError
from test_migration_0074_research_experiment_engine import _EXECUTION, _OLD, _restore_0073
from test_research_execution import BriefReader
from test_research_execution import client as research_client
from test_research_execution import services as research_services
from test_research_experiments import (
    action,
    draft,
    finish,
    lock,
    propose,
    runner_result,
    setup_branch,
)
from test_research_map import update_node

from knowledgeops_agent.app.runs.service import RunStopped
from knowledgeops_agent.app.runs.worker import _retry_experiment_dispatches, execute_run
from knowledgeops_agent.persistence.models import (
    ConversationEvent,
    ResearchExperiment,
    ResearchExperimentSeries,
    Run,
    new_id,
)
from knowledgeops_agent.research import execution, experiments
from knowledgeops_agent.research.runners import FakeExperimentRunner, RunnerResult

client = research_client
services = research_services


@pytest.fixture
def locked(client, services, tmp_path):
    _, chat, base, node = setup_branch(client, services, tmp_path)
    sid = draft(services, chat, node)["id"]
    lock(client, base, sid)
    return chat, base, node, sid


def _start(client, base, sid, operation="start"):
    response = client.post(base + f"/experiment-series/{sid}/auto-loop", json={
        "action": "start", "operation_id": operation,
    })
    assert response.is_success, response.text
    return response.json()["auto_loop_config"]


def _stopped(services, chat, sid):
    with services.sessions() as session:
        cfg = session.get(ResearchExperimentSeries, sid).auto_loop_config
        assert not cfg["enabled"] and cfg["status"] == "stopped" and cfg["stop_reason"]
        assert all(cfg[key] is None for key in ("pending_run_id", "agent_run_id", "active_attempt_id"))
        events = session.scalars(select(ConversationEvent).where(
            ConversationEvent.conversation_id == chat,
            ConversationEvent.kind == "research_experiment_updated",
        ).order_by(ConversationEvent.sequence))
        states = [e.data["auto_loop_status"] for e in events if e.data["series_id"] == sid]
        assert states[-1] == "stopped"
        return cfg


def _automatic_attempt(client, services, base, sid):
    rid = _start(client, base, sid)["pending_run_id"]
    assert services.jobs.claim("worker", run_id=rid, generation=1)
    attempt = experiments.propose_run(services.jobs, rid, "worker", "test", sid, "复核指标", "value=4")
    assert attempt["status"] == "approved"
    services.jobs.finish(rid, "worker")
    return rid, attempt["id"]


@pytest.mark.parametrize("reason", ["cancel", "brief", "premise", "removed", "deferred"])
def test_a_p0_1_cancel_or_claim_drift_stops_with_event(client, services, locked, reason):
    chat, base, node, sid = locked
    jobs = services.jobs
    rid = _start(client, base, sid)["pending_run_id"]
    if reason == "cancel":
        # 事务显式回滚时既不能泄露停止事件，也不能让系列先于 Run 停止。
        with services.sessions() as session:
            jobs.cancel(rid, session=session)
            assert not session.get(ResearchExperimentSeries, sid).auto_loop_config["enabled"]
            session.rollback()
        assert jobs.get_run(rid)["status"] == "queued"
        assert jobs.cancel(rid)["status"] == "cancelled"
    else:
        task = client.get(base).json()
        if reason == "brief":
            append_legacy_brief(services, task, {"constraints": "只采集另一批样本"})
        elif reason in ("removed", "premise"):
            # R03 已在入口锁定前提。直接重建旧版已写入的漂移修订，继续验证领取侧兜底和 SSE。
            from knowledgeops_agent.app.runs.control import lock_control
            from knowledgeops_agent.persistence import models as db
            from knowledgeops_agent.research import maps

            with services.sessions.begin() as session:
                lock_control(session)
                branch = session.get(db.ResearchBranch, task["main_branch_id"])
                head = session.get(db.ResearchRevision, branch.head_revision_id)
                nodes = dict(maps.load(session, head))
                if reason == "removed":
                    del nodes[node]
                else:
                    nodes[node] = {**nodes[node], "criteria": "新标准"}
                maps._write(session, session.get(db.ResearchTask, task["id"]), branch, head, nodes,
                            "旧版漂移", actor="user", origin="map_edit")
        else:
            change = {"status": "deferred", "required": False, "reason": "等样本"}
            edited = update_node(client, task, reason, {
                "id": node, "question": "比较吞吐量", "criteria": "固定样本对照", **change,
            })
            assert edited.is_success, edited.text
        assert jobs.claim("w", run_id=rid, generation=1) is None
        assert jobs.get_run(rid)["status"] == "interrupted"
    _stopped(services, chat, sid)
    with pytest.raises(ValueError):
        jobs.resume(rid)
    if reason != "removed" and reason != "deferred":
        new_rid = _start(client, base, sid, "again")["pending_run_id"]
        assert rid != new_rid
        with pytest.raises(ValueError):
            jobs.resume(rid)
        assert jobs.claim("new", run_id=new_rid, generation=1)


@pytest.mark.parametrize("entry", ["experiments", "run_service"])
def test_a_p0_1_restart_all_loops_even_without_attempt(client, services, locked, entry):
    chat, base, _, sid = locked
    rid = _start(client, base, sid)["pending_run_id"]
    jobs = services.jobs
    if entry == "run_service":
        assert jobs.recover_on_startup() == 1
        with pytest.raises(ValueError):
            jobs.resume(rid)
    else:
        experiments.recover(jobs)
        assert jobs.claim("late", run_id=rid, generation=1) is None
    _stopped(services, chat, sid)
    assert _start(client, base, sid, "restart")["pending_run_id"] != rid


@pytest.mark.parametrize("in_flight", [False, True])
def test_a_p0_1_restart_an_automatic_attempt_never_republishes(client, services, locked, in_flight):
    chat, base, _, sid = locked
    _, eid = _automatic_attempt(client, services, base, sid)
    if in_flight:
        assert experiments._claim(services.jobs, eid) == sid
    services.jobs.recover_on_startup()
    experiments.recover(services.jobs)
    _stopped(services, chat, sid)
    status = client.get(base + f"/experiments/{eid}").json()["status"]
    assert status == ("unknown" if in_flight else "cancelled")
    experiments.execute(services.jobs, eid, FakeExperimentRunner(callback=lambda _: pytest.fail("发生重跑")))


def test_a_p0_1_only_auto_agent_rebases_unchanged_premises(client, services, locked):
    chat, base, _, sid = locked
    jobs = services.jobs
    human = jobs.enqueue(chat, "人工任务", request_key="human")
    rid = _start(client, base, sid)["pending_run_id"]
    sibling = update_node(client, client.get(base).json(), "new-node", {"question": "另一个问题"})
    assert sibling.is_success, sibling.text
    with services.sessions() as session, pytest.raises(RunStopped):
        execution.active_binding(session, human["input"]["research"])
    jobs.cancel(human["id"])
    expected = client.get(base).json()["head"]["id"]
    assert expected != jobs.get_run(rid)["input"]["research"]["research_revision_id"]
    assert jobs.claim("agent", run_id=rid, generation=1)
    assert jobs.get_run(rid)["input"]["research"]["research_revision_id"] == expected
    task = client.get(base).json()
    handoff = client.post(base + "/docs", json={
        "operation_id": "handoff", "expected_revision_id": expected,
        "expected_control_version": task["control_version"], "handoff_md": "另一项任务已有进展。",
    })
    assert handoff.is_success, handoff.text
    row = experiments.propose_run(jobs, rid, "agent", "try", sid, "测试", "value=2")
    assert row["status"] == "approved"
    assert row["source_revision_id"] == client.get(base).json()["head"]["id"]
    assert jobs.get_run(rid)["input"]["research"]["research_revision_id"] == row["source_revision_id"]


def test_a_p1_2_only_dynamic_background_contains_traceback(client, services, locked):
    chat, base, _, sid = locked
    rid, eid = _automatic_attempt(client, services, base, sid)
    message = "calculation-error-2199"
    finish(client, services, base, eid, RunnerResult(exit_code=1, stderr=message.encode()))
    cfg = client.get(base + f"/experiment-series/{sid}").json()["auto_loop_config"]
    next_id = cfg["pending_run_id"]
    provider = BriefReader()
    services.gateway.enabled, services.gateway.client = True, provider
    result = execute_run(next_id, 1, services=services, checkpointer=InMemorySaver())
    assert result["status"] == "completed", result
    [request] = provider.requests
    loop = runtime_background(request)["research"]["experiments"]["auto_loop"]
    assert loop["last_result"]["traceback"] == message and loop["leaderboard"][0]["id"] == eid
    assert loop["remaining_total"] == cfg["max_total_executions"] - 1
    assert services.jobs.get_run(rid)["task"] == services.jobs.get_run(next_id)["task"]
    assert all(message not in m.text and "remaining_total" not in m.text for m in request if m.type == "system")
    assert message not in client.get(f"/api/conversations/{chat}/messages").text


@pytest.mark.parametrize("limit", ["tool_calls", "active_seconds", "partial"])
def test_a_p1_3_claim_uses_actual_unspent_root_budget(client, services, locked, limit):
    chat, base, _, sid = locked
    cfg = _start(client, base, sid)
    rid = cfg["pending_run_id"]
    with services.sessions.begin() as session:
        from copy import deepcopy
        queued = session.get(Run, rid)
        prior = new_id()
        owner = Run(id=prior, root_id=prior, checkpoint_id=prior, origin="automatic", status="completed",
                    conversation_id=chat, request_key="previous", task="previous",
                    input_data=deepcopy(queued.input_data), budgets=queued.budgets)
        session.add(owner)
        owner.tool_calls = owner.budgets["tool_calls"] - (0 if limit == "tool_calls" else 3)
        owner.active_ms = owner.budgets["active_seconds"] * 1000 - (0 if limit == "active_seconds" else 7300)
    claimed = services.jobs.claim("agent", run_id=rid, generation=1)
    if limit == "partial":
        assert claimed["budgets"]["tool_calls"] == 3 and claimed["budgets"]["active_seconds"] == 7
        assert claimed["budgets"]["searches"] == 0
    else:
        assert claimed is None
        assert services.jobs.get_run(rid)["status"] == "interrupted"
        assert "预算" in _stopped(services, chat, sid)["stop_reason"]


def test_a_p1_3_task_pause_cancels_agent_and_resume_verifies_authority(client, services, locked):
    chat, base, _, sid = locked
    rid = _start(client, base, sid)["pending_run_id"]

    def control(name):
        response = client.post(base + "/control", json={
            "action": name, "operation_id": name, "expected_control_version": client.get(base).json()["control_version"],
        })
        assert response.is_success, response.text

    control("pause")
    assert services.jobs.get_run(rid)["status"] == "cancelled"
    _stopped(services, chat, sid)
    control("resume")
    assert services.jobs.get_run(rid)["status"] == "cancelled"
    assert not services.jobs.claim("w", run_id=rid, generation=1)


def test_a_p1_3_resume_checks_disabled_series_even_at_same_head(client, services, locked):
    _, base, _, sid = locked
    rid = _start(client, base, sid)["pending_run_id"]
    response = client.post(base + f"/experiment-series/{sid}/auto-loop", json={
        "operation_id": "stop", "action": "stop",
    })
    assert response.is_success, response.text
    with services.sessions() as session, pytest.raises(RunStopped):
        execution.check_resume_binding(session, services.jobs, session.get(Run, rid))


def test_a_p2_1_accounting_loss_keeps_current_result_and_stops(client, services, locked, monkeypatch):
    chat, base, _, sid = locked
    _, eid = _automatic_attempt(client, services, base, sid)

    def offline(_root):
        raise SQLAlchemyError("isolated unavailable")

    monkeypatch.setattr(services.jobs.experiment_ledger, "summary", offline)
    result = finish(client, services, base, eid, runner_result(9))
    assert result["status"] == "completed" and result["verdict"] == "keep"
    assert result["evidence_id"] and result["metrics"]["primary_value"] == 9
    assert _stopped(services, chat, sid)["used_total_executions"] == 1


def test_a_p2_2_publish_failure_allows_worker_retry(client, services, locked, monkeypatch):
    chat, base, _, sid = locked
    eid = propose(services, chat, sid)["id"]
    warnings = []

    def offline(_eid):
        raise ConnectionError("private broker details")

    monkeypatch.setattr(services.jobs, "dispatch_experiment", offline)
    # 直接记录模块级 warning 调用，不依赖整套测试中可重配的根日志 handler。
    monkeypatch.setattr(experiments.logger, "warning", lambda msg, *args: warnings.append(msg % args))
    result = action(client, base, eid, "approve")
    assert result["status"] == "approved"
    assert len(warnings) == 1 and "Worker" in warnings[0] and "ConnectionError" in warnings[0]
    assert all("private broker details" not in entry for entry in warnings)
    sent = []
    monkeypatch.setattr(type(services), "dispatch_research_experiment", lambda self, attempt: sent.append(attempt))
    _retry_experiment_dispatches(services)
    assert sent == [eid]
    assert finish(client, services, base, eid, runner_result())["verdict"] == "keep"
    _retry_experiment_dispatches(services)
    assert sent == [eid]


def test_a_p2_3_old_permit_reference_not_an_experiment_grant(client, services, locked):
    _, base, _, sid = locked
    with services.sessions.begin() as session:
        owner = session.get(Run, session.get(ResearchExperimentSeries, sid).created_by_run_id)
        owner.input_data = {**owner.input_data, "research": {**owner.input_data["research"], "permit_id": new_id()}}
    rid, eid = _automatic_attempt(client, services, base, sid)
    assert "permit_id" not in services.jobs.get_run(rid)["input"]["research"]
    assert finish(client, services, base, eid, runner_result())["verdict"] == "keep"


def test_b04_exhausted_creator_independent_grant(client, services, locked):
    _, base, _, sid = locked
    with services.sessions.begin() as session:
        owner = session.get(Run, session.get(ResearchExperimentSeries, sid).created_by_run_id)
        owner.tool_calls = owner.budgets["tool_calls"]
    url = base + f"/experiment-series/{sid}"
    response = client.post(url + "/auto-loop", json={"operation_id": "empty", "action": "start"})
    assert response.is_success, response.text
    cfg = response.json()["auto_loop_config"]
    assert cfg["budget_root_id"] == "exp-loop:" + cfg["grant_id"]
    assert cfg["grant_budgets"] == dict(model_requests=48, tool_calls=96, searches=0, active_seconds=2400)
    assert services.jobs.claim("independent", run_id=cfg["pending_run_id"], generation=1)


def test_a_p2_4_missing_premise_preserves_receipt_for_review(client, services, locked):
    chat, base, _, sid = locked
    _, eid = _automatic_attempt(client, services, base, sid)

    def missing_target(_request):
        with services.sessions.begin() as session:
            session.get(ResearchExperiment, eid).target_node_id = new_id()
        return runner_result(12)

    experiments.execute(services.jobs, eid, FakeExperimentRunner(callback=missing_target))
    item = client.get(base + f"/experiments/{eid}").json()
    assert item["status"] == "completed" and item["verdict"] == "needs_review"
    assert item["metrics"]["primary_value"] == 12 and item["artifacts"] and not item["evidence_id"]
    assert client.get(base + f"/experiment-series/{sid}").json()["baseline_experiment_id"] is None
    _stopped(services, chat, sid)


def test_a_p2_5_stop_accepts_missing_active_attempt(client, services, locked):
    chat, base, _, sid = locked
    _start(client, base, sid)
    with services.sessions.begin() as session:
        series = session.get(ResearchExperimentSeries, sid)
        series.auto_loop_config = {**series.auto_loop_config, "active_attempt_id": new_id()}
    response = client.post(base + f"/experiment-series/{sid}/auto-loop", json={
        "operation_id": "stop-inconsistent", "action": "stop",
    })
    assert response.is_success, response.text
    _stopped(services, chat, sid)


def test_a_p2_7_only_manual_acknowledgement_for_legacy_unknown(client, services):
    with services.sessions.begin() as session:
        _restore_0073(session.connection(), upgraded=True)
        session.get(ResearchExperiment, _EXECUTION["id"]).status = "unknown"
    base = "/api/research-tasks/" + _OLD["research_tasks"]["id"]
    url = base + "/experiments/" + _EXECUTION["id"]
    for command in ("approve", "reproduce", "cancel", "acknowledge_stop"):
        assert client.post(url, json={"operation_id": "denied-" + command, "action": command}).status_code == 409
    body = {"operation_id": "legacy", "action": "acknowledge_stop", "reason": "已确认原服务停止"}
    response = client.post(url, json=body)
    assert response.is_success, response.text
    assert response.json()["legacy"] and response.json()["status"] == "cancelled"
    assert client.post(url, json=body).json() == response.json()
    assert client.post(url, json={**body, "operation_id": "again"}).status_code == 409



@pytest.mark.parametrize("field", ["root", "grant", "missing", "tool_calls", "active_seconds", "searches", "model_requests", "series", "old"])
def test_b05_reject_forged_grant(client, services, locked, field):
    from knowledgeops_agent.app.runs.service import RunStopped
    from knowledgeops_agent.research.experiment_loop import validate_agent

    chat, base, node, sid = locked
    cfg = _start(client, base, sid)
    with services.sessions.begin() as session:
        run = session.get(Run, cfg["pending_run_id"])
        series = session.get(ResearchExperimentSeries, sid)
        binding = run.input_data["research"]
        assert validate_agent(session, run) == cfg["budget_root_id"]
        if field == "missing":
            series.auto_loop_config = {k:v for k,v in cfg.items() if k != "grant_budgets"}
        elif field == "root":
            run.input_data = {**run.input_data, "research": {**binding, "experiment_budget_root_id": new_id()}}
        elif field == "grant":
            series.auto_loop_config = {**cfg,"grant_id":new_id()}
        elif field == "old":
            series.auto_loop_config = {k:v for k,v in cfg.items() if k not in ("grant_budgets","budget_root_id")}
            series.auto_loop_config["budget_root_id"] = series.created_by_run_id
        elif field == "series":
            other = ResearchExperimentSeries(id=new_id(),branch_id=series.branch_id,target_node_id=node,
                status="locked",title="other",goal="other",verifier_key=series.verifier_key,
                verifier_sha256=series.verifier_sha256,metric_spec=series.metric_spec,auto_loop_config=cfg)
            session.add(other)
            session.flush()
            run.input_data={**run.input_data,"research":{**binding,"experiment_series_id":other.id}}
        else:
            run.budgets = {**run.budgets,field:cfg["grant_budgets"][field]+1}
        with pytest.raises(RunStopped):
            validate_agent(session,run)
    if field=="old":
        experiments.recover(services.jobs)
        _stopped(services,chat,sid)
        assert services.jobs.get_run(cfg["pending_run_id"])["status"] == "cancelled"


def test_b04_ledger_reopen_and_b09_feedback(client, services, locked):
    from fixtures.research_experiment_provider import DESIGN
    from test_research_experiment_api import _tool_call

    from knowledgeops_agent.harness.models.gateway import ModelBudgetExceeded, ModelLedger
    from knowledgeops_agent.research.experiment_loop import background

    chat, base, node, sid = locked
    response = update_node(client,client.get(base).json(),"lesson",{
        "id":node,"question":"比较吞吐量","criteria":"固定样本对照","ruled_out":"弃用偏斜样本",
    })
    assert response.is_success
    read = _tool_call(services,chat,"read_experiment_series","board",series_id=sid)
    cfg = _start(client,base,sid)
    rid = cfg["pending_run_id"]
    with services.sessions() as session:
        context=background(session,session.get(Run,rid).input_data["research"])["auto_loop"]
        for payload in (read,context):
            assert payload["design_plan"]==DESIGN and payload["ruled_out"]=="弃用偏斜样本"
    ledger = services.gateway.ledger
    key = cfg["budget_root_id"]
    reservation = ledger.reserve(key,rid,"agent",[],root_limit=1)
    ledger.finish(reservation,error="offline",duration_ms=1)
    reopened = ModelLedger(services.engine,scope=ledger.scope)
    assert reopened.summary(key)=={"root_used":1,"root_limit":1}
    with pytest.raises(ModelBudgetExceeded):
        reopened.reserve(key,rid,"agent",[],root_limit=48)
    services.jobs.experiment_ledger = reopened
    assert services.jobs.claim("new",run_id=rid,generation=1) is None
    _stopped(services,chat,sid)
