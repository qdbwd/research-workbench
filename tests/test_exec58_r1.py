"""EXEC-58 Round 1：使用隔离数据库、真实控制入口及确定性的离线模型。"""

import json
from types import SimpleNamespace

import pytest
from langgraph.checkpoint.memory import InMemorySaver
from sqlalchemy import select
from test_api_worker import client as client
from test_api_worker import services as services
from test_exec53 import connect, pair, post
from test_exec53 import isolate as isolate
from test_exec58_engine import active, claim
from test_exec58_plan_and_autopilot import PLAN, Script, ctl, execute, ok, start
from test_exec58_plan_and_autopilot import offline_plan_mode as offline_plan_mode
from test_research_execution import focus_runtime
from test_research_experiments import action, draft, lock, setup_branch

from knowledgeops_agent.app.runs.children import ChildRuns
from knowledgeops_agent.app.runs.control import lock_control
from knowledgeops_agent.app.runs.questions import RunQuestions
from knowledgeops_agent.coding_bridge import state
from knowledgeops_agent.coding_bridge.service import propose_coding_delegation
from knowledgeops_agent.harness.subagents.lifecycle import ChildLifecycleMiddleware
from knowledgeops_agent.harness.tools.policy import ToolPolicyService
from knowledgeops_agent.persistence import models as db
from knowledgeops_agent.research import autopilot as auto
from knowledgeops_agent.research import deliveries, evaluator, experiments, maps, tools

CONTENT = dict(
    title="检查", diagnosis="复核记录", recommendations="继续抽样", limitations="仅离线样本"
)


def verdict(passed):
    return json.dumps(
        dict(
            passed=passed,
            summary="核对完毕",
            criteria_checks=[dict(criterion="抽样", passed=passed, evidence="离线样本第 2 项")],
            missing_items=[] if passed else ["须补证"],
            recommended_fixes=[],
        )
    )


def submit_review(services, root, consume=False):
    return deliveries.submit(services.jobs, root, "w", "proposal", CONTENT, consume=consume)


@pytest.mark.parametrize("claimed", [False, True])
def test_p0_1_user_steer_invalidates_only_current_evaluation(client, services, claimed):
    b, _ = start(client, "skip")
    r = claim(client, b, services)
    child = submit_review(services, r)["wait_child_id"]
    ChildRuns(services.jobs).wait(r, "w", [child])
    if claimed:
        assert services.jobs.claim("review", run_id=child, generation=1)
    body = dict(request_key="steer", content="请先补做对照，不要交付", expected_generation=1)
    path = f"/api/runs/{r}/steer"
    receipt = ok(client.post(path, json=body))
    assert ok(client.post(path, json=body))["delivery"]["id"] == receipt["delivery"]["id"]
    assert active(client, b)["status"] == "running"
    evaluation = ok(client.get(b + "/evaluations"))[0]
    assert evaluation["status"] == "interrupted" and evaluation["completed_at"]
    if claimed and services.jobs.get_run(child)["status"] == "running":
        assert services.jobs.get_run(child)["cancel_requested"]
        services.jobs.finish(child, "review", outcome=dict(answer=verdict(True)))
    assert services.jobs.get_run(child)["status"] == "cancelled"
    with services.sessions() as s:
        notice = s.scalar(select(db.ChildNotification).where(db.ChildNotification.run_id == child))
        assert notice is not None and notice.consumed_at is not None
        assert s.get(db.Run, r).status == "queued"
        assert (
            s.scalar(
                select(db.MessageDelivery).where(db.MessageDelivery.target_root_id == r)
            ).status
            == "pending"
        )
    assert not evaluation["delivery_id"]


@pytest.mark.parametrize(
    "hold,stage",
    [("checkpoint_paused", "approved"), ("blocked_user", "running"), ("interrupted", "running")],
)
def test_p0_2_restart_reconciles_held_sessions(client, services, tmp_path, hold, stage):
    _, chat, b, n = setup_branch(client, services, tmp_path)
    sid = draft(services, chat, n)["id"]
    lock(client, b, sid)
    r = claim(client, b, services)
    eid = experiments.propose_run(services.jobs, r, "w", "one", sid, "对照", "v=1")["id"]
    services.jobs.finish(r, "w")
    if stage == "running":
        assert experiments._claim(services.jobs, eid) == sid
    with services.sessions.begin() as s:
        s.scalar(select(auto.Session)).status = hold
    services.jobs.recover_on_startup()
    a = active(client, b)
    assert a["status"] == hold and a["segment_index"] == 1
    assert a["waiting_async_refs"] == []
    with services.sessions() as s:
        assert s.get(db.ResearchExperiment, eid).status == (
            "cancelled" if stage == "approved" else "unknown"
        )
    if stage == "running":
        assert any(x["node_id"] == n and x["ref_id"] == eid for x in a["pending_decisions"])
        action(client, b, eid, "acknowledge_stop", reason="已核对本地执行器")
        assert not active(client, b)["pending_decisions"]
    assert not experiments._claim(services.jobs, eid)


def test_p0_2_acknowledge_clears_legacy_async_reference(client, services, tmp_path):
    _, chat, b, n = setup_branch(client, services, tmp_path)
    sid = draft(services, chat, n)["id"]
    lock(client, b, sid)
    r = claim(client, b, services)
    eid = experiments.propose_run(services.jobs, r, "w", "one", sid, "对照", "v=1")["id"]
    services.jobs.finish(r, "w")
    with services.sessions.begin() as s:
        ap = s.scalar(select(auto.Session))
        ap.status = "checkpoint_paused"
        s.get(db.ResearchExperiment, eid).status = "unknown"
        auto.decision(ap, "experiment_unknown", "需确认停止", node_id=n, ref_id=eid)
    action(client, b, eid, "acknowledge_stop", reason="执行器已停止")
    a = active(client, b)
    assert (
        not a["waiting_async_refs"]
        and not a["pending_decisions"]
        and a["status"] == "checkpoint_paused"
    )


@pytest.mark.parametrize("passed", [True, False])
def test_p1_1_review_consumes_its_child_notice(client, services, passed):
    b, _ = start(client, "skip")
    r = claim(client, b, services)
    if not passed:
        with services.sessions.begin() as s:
            s.scalar(select(auto.Session)).eval_rejection_count = 1
    child = submit_review(services, r)["wait_child_id"]
    assert services.jobs.claim("review", run_id=child, generation=1)
    services.jobs.finish(child, "review", outcome=dict(answer=verdict(passed)))
    submit_review(services, r, consume=True)
    with services.sessions() as s:
        notice = s.scalar(select(db.ChildNotification).where(db.ChildNotification.run_id == child))
        assert notice.consumed_at is not None
    ctx = SimpleNamespace(jobs=services.jobs, root_id=r)
    assert ChildLifecycleMiddleware()._notices(ctx, []) == []
    assert ok(client.get(b + "/evaluations"))[0]["status"] == ("passed" if passed else "rejected")


@pytest.mark.parametrize("choice", ["approve_step", "approve_autopilot"])
def test_p1_2_revision_approval_after_restart_reuses_or_ends_session(client, services, choice):
    b, t = start(client, "plan", auto=True)
    r = t["initial_run_id"]
    revision = {
        **PLAN,
        "is_revision": True,
        "revision_reason": "扩大范围",
        "plan_md": PLAN["plan_md"] + "\n新样本",
    }
    services.gateway.enabled, services.gateway.client = (
        True,
        Script(("submit_research_plan", PLAN), ("submit_research_plan", revision)),
    )
    saver = InMemorySaver()

    def answer(body):
        q = next(q for q in RunQuestions(services.jobs).list(r) if q["status"] == "pending")
        return ok(
            client.post(
                f"/api/runs/{r}/questions/{q['id']}/answer",
                json=dict(expected_revision=q["revision"], **body),
            )
        )

    assert execute(services, r, saver)["status"] == "waiting_input"
    answer(dict(choice="approve_autopilot"))
    old = active(client, b)
    assert execute(services, r, saver)["status"] == "waiting_input"
    services.jobs.recover_on_startup()
    assert active(client, b)["status"] == "interrupted"
    answer(
        dict(
            choice=choice,
            checkpoint_profile="extended",
            auto_external_coding=True,
            external_agent="antigravity",
        )
    )
    a = active(client, b)
    with services.sessions() as s:
        if choice == "approve_step":
            assert a is None and s.get(auto.Session, old["id"]).status == "stopped"
            assert "autopilot_session_id" not in s.get(db.Run, r).input_data
        else:
            assert (a["id"], a["status"], a["current_run_id"]) == (old["id"], "running", r)
            assert (a["checkpoint_profile"], a["auto_external_coding"], a["external_agent"]) == (
                "extended",
                True,
                "antigravity",
            )
            assert len(s.scalars(select(auto.Session)).all()) == 1


@pytest.mark.parametrize(
    "hold,role", [("awaiting_permission", "candidate"), ("awaiting_user_clarification", "verifier")]
)
def test_p1_3_coding_attention_preserves_ownership_until_terminal(
    client, services, tmp_path, hold, role
):
    _, chat, b, n = setup_branch(client, services, tmp_path)
    sid = draft(services, chat, n)["id"]
    if role == "candidate":
        lock(client, b, sid)
    with connect(client, pair(client)):
        r = claim(client, b, services, auto_external_coding=True)
        did = propose_coding_delegation(services.jobs, r, "w", "code", sid, role, "核对")["id"]
        services.jobs.finish(r, "w")
        with services.sessions.begin() as s:
            lock_control(s)
            row = s.get(db.CodingDelegation, did)
            row.status = hold
            state.notify(s, row)
        a = active(client, b)
        assert a["status"] == "blocked_user"
        assert [x["id"] for x in a["waiting_async_refs"]] == [did]
        assert [(x["category"], x["ref_id"]) for x in a["pending_decisions"]] == [
            ("coding_attention", did)
        ]
        with services.sessions.begin() as s:
            lock_control(s)
            row = s.get(db.CodingDelegation, did)
            row.status = "running"
            state.notify(s, row)
            state.notify(s, row)
        a = active(client, b)
        assert not a["pending_decisions"] and [x["id"] for x in a["waiting_async_refs"]] == [did]
        with services.sessions.begin() as s:
            lock_control(s)
            row = s.get(db.CodingDelegation, did)
            row.preflight_status = "passed"
            state.finish(s, row, "completed", "已收卷")
        a = active(client, b)
        assert not a["waiting_async_refs"]
        if role == "verifier":
            assert a["status"] == "blocked_user" and [
                x["category"] for x in a["pending_decisions"]
            ] == ["lock_verifier"]
        else:
            assert a["status"] == "running" and a["segment_index"] == 2


@pytest.mark.parametrize("kind", ["waiting_approval", "execution_unknown"])
def test_p1_4_approval_wait_keeps_grant_and_cannot_be_overtaken(client, services, kind):
    b, _ = start(client, "skip")
    r = claim(client, b, services)
    initial = active(client, b)
    services.jobs.finish(r, "w", status="interrupted", outcome={"kind": kind})
    a = active(client, b)
    assert (a["id"], a["status"], a["current_run_id"]) == (initial["id"], "running", r)
    with services.sessions.begin() as s:
        s.get(auto.Session, a["id"]).status = "interrupted"
    response = ctl(client, b, "resume")
    assert response.status_code == 409 and response.json()["code"] == "task_busy"
    assert active(client, b)["segment_index"] == 1


def test_p1_5_takeover_keeps_inflight_coding(client, services, tmp_path):
    _, chat, b, n = setup_branch(client, services, tmp_path)
    sid = draft(services, chat, n)["id"]
    lock(client, b, sid)
    path = b + f"/experiment-series/{sid}"
    with connect(client, pair(client)):
        cfg = ok(post(client, path + "/auto-loop", action="start", allow_external_coding=True))[
            "auto_loop_config"
        ]
        r = cfg["pending_run_id"]
        assert services.jobs.claim("auto", run_id=r, generation=1)
        d = propose_coding_delegation(services.jobs, r, "auto", "code", sid, "candidate", "核对")
        assert d["origin"] == "auto_loop"
        services.jobs.finish(r, "auto")
        a = ok(ctl(client, b, "takeover_auto_loop"))["active_session"]
        assert a["status"] == "waiting_async" and [x["id"] for x in a["waiting_async_refs"]] == [
            d["id"]
        ]
        assert not ok(client.get(path))["auto_loop_config"].get("coding_delegation_id")
        with services.sessions.begin() as s:
            row = s.get(db.CodingDelegation, d["id"])
            assert row.origin == "autopilot"
            lock_control(s)
            row.preflight_status = "passed"
            state.finish(s, row, "completed", "完成")
        assert active(client, b)["status"] == "running"


@pytest.mark.parametrize(
    "field,limit", [("tool_calls", 240), ("searches", 60), ("active_ms", 3600000)]
)
def test_p1_6_segment_boundary_without_new_grant(client, services, field, limit):
    from knowledgeops_agent.harness.runtime.control import ResearchAutopilotMiddleware

    b, _ = start(client, "skip")
    r = claim(client, b, services)
    with services.sessions.begin() as s:
        ap = s.scalar(select(auto.Session))
        ap.total_model_steps = 925
        grant = ap.grant_id
        row = s.get(db.Run, r)
        setattr(row, field, limit)
    rt = SimpleNamespace(context=SimpleNamespace(jobs=services.jobs, root_id=r, run_id=r))
    result = ResearchAutopilotMiddleware().before_model({"messages": []}, rt)
    assert result and result["jump_to"] == "end"
    services.jobs.finish(r, "w", status="budget_exhausted", reason="segment budget")
    a = active(client, b)
    assert a["status"] == "running" and a["segment_index"] == 2
    with services.sessions() as s:
        ap = s.get(auto.Session, a["id"])
        assert ap.grant_id == grant and not ap.stuck_state.get("budget_exhausted")


def test_p1_6_resume_near_session_cap_does_not_mint_grant(client, services):
    b, _ = start(client, "skip")
    r = claim(client, b, services)
    with services.sessions.begin() as s:
        ap = s.scalar(select(auto.Session))
        grant = ap.grant_id
        ap.total_model_steps = 950
        auto.halt(ap, "人工核实")
    services.jobs.finish(r, "w")
    a = ok(ctl(client, b, "resume"))["active_session"]
    with services.sessions() as s:
        assert s.get(auto.Session, a["id"]).grant_id == grant


def test_p1_7_real_tool_boundary_has_no_invented_assistant_history(client, services, monkeypatch):
    monkeypatch.setattr(auto, "SEGMENT_MODEL_STEPS", 1)
    policy = ToolPolicyService(services.sessions)
    policy.update(
        expected_revision=policy.get()["revision"], enabled={"builtin:read_research_map": True}
    )
    b, _ = start(client, "skip")
    r = ok(ctl(client, b, "start"))["active_session"]["current_run_id"]
    provider = Script(("read_research_map", {}))
    services.gateway.enabled, services.gateway.client = True, provider
    assert (
        execute(services, r, InMemorySaver())["status"] == "completed"
        and len(provider.requests) == 1
    )
    with services.sessions() as s:
        snapshot = s.scalar(select(db.ContinuationSnapshot))
        assert snapshot and any(m["type"] == "tool" for m in snapshot.content["messages"])
        assistant = list(
            s.scalars(
                select(db.ChatMessage.content).where(
                    db.ChatMessage.run_id == r, db.ChatMessage.role == "assistant"
                )
            )
        )
        assert "已保存本阶段进展。" not in assistant
        assert "已保存本阶段进展。" not in json.dumps(snapshot.content, ensure_ascii=False)
    assert active(client, b)["segment_index"] == 2


def resolve(c, b, a, item, how):
    return c.post(
        b + "/autopilot/decisions/" + item["id"] + "/resolve",
        json=dict(
            operation_id=how + item["id"],
            expected_revision=a["revision"],
            resolution=how,
            note="下一阶段再核实",
        ),
    )


def test_p1_8_defer_required_node_updates_map_and_hard_check(client, services):
    b, t = start(client, "plan", auto=True)
    r = t["initial_run_id"]
    plan = PLAN
    services.gateway.enabled, services.gateway.client = True, Script(("submit_research_plan", plan))
    assert execute(services, r, InMemorySaver())["status"] == "waiting_input"
    q = RunQuestions(services.jobs).list(r)[0]
    ok(
        client.post(
            f"/api/runs/{r}/questions/{q['id']}/answer",
            json=dict(expected_revision=q["revision"], choice="approve_autopilot"),
        )
    )
    assert services.jobs.claim("w", run_id=r, generation=services.jobs.get_run(r)["generation"])
    head = ok(client.get(b))["head"]
    ids = head["state"]["plan_meta"]["required_node_ids"]
    for n in ids:
        tools.record_autopilot_blocker.func(
            category="missing_private_data",
            title="缺样本",
            detail="用户尚未提供样本",
            node_id=n,
            runtime=focus_runtime(services, {"id": r}, n, worker="w"),
        )
    for i, n in enumerate(ids):
        a = active(client, b)
        item = next(x for x in a["pending_decisions"] if x["node_id"] == n)
        view = ok(resolve(client, b, a, item, "defer_optional"))
        assert view["required_progress"] == dict(
            total=len(ids) - i - 1, done=0, blocked=len(ids) - i - 1
        )
    with services.sessions() as s:
        ap = s.get(auto.Session, a["id"])
        head = s.get(db.ResearchRevision, s.get(db.ResearchBranch, ap.branch_id).head_revision_id)
        for n in ids:
            node = maps.load(s, head)[n]
            assert not node["required"] and node["status"] == "deferred" and node["reason"]
            assert n not in head.state["plan_meta"]["required_node_ids"]
        assert head.actor == "user"
        assert not auto.remaining(ap, maps.load(s, head)) and not auto.can_bypass(s, ap)
        evaluator.hard_check(s, ap, head, CONTENT)


def test_p1_9_precheck_retries_fenced_result_with_new_operation_bounded_by_sha(
    client, services, tmp_path
):
    _, chat, b, n = setup_branch(client, services, tmp_path)
    sid = draft(services, chat, n)["id"]
    path = b + f"/experiment-series/{sid}/precheck-verifier"
    risk = json.dumps(dict(risk_level="low", summary="已核对", findings=[]), ensure_ascii=False)
    provider = Script("不完整", "```json\n" + risk + "\n```", risk, risk)
    services.gateway.enabled, services.gateway.client = True, provider

    def check(op, force=False):
        return ok(client.post(path, json=dict(operation_id=op, force=force)))

    failed = check("first")
    assert failed["status"] == "failed" and check("first") == failed
    good = check("second")
    assert good["status"] == "completed" and good["summary"] == "已核对"
    assert check("cached") == good and len(provider.requests) == 2
    third = check("third", True)
    assert third["status"] == "completed" and third["model_step_id"] != good["model_step_id"]
    assert check("fourth", True)["status"] == "failed" and len(provider.requests) == 3
    assert check("cached-again") == third


def test_p1_9_precheck_detaches_turn_only_gateway_guards(client, services, tmp_path):
    _, chat, b, n = setup_branch(client, services, tmp_path)
    sid = draft(services, chat, n)["id"]
    provider = Script(json.dumps(dict(risk_level="low", summary="已核对", findings=[])))
    gw = services.gateway

    def stale_guard(*_):
        raise RuntimeError("旧运行的守卫不能用于单独的预审")

    gw.enabled, gw.client = True, provider
    gw.attempt_guard, gw.budget_root_id, gw.run_limit = stale_guard, "old-run", 0
    res = ok(
        client.post(
            b + f"/experiment-series/{sid}/precheck-verifier", json={"operation_id": "standalone"}
        )
    )
    assert res["status"] == "completed" and len(provider.requests) == 1
    assert (gw.attempt_guard, gw.budget_root_id, gw.run_limit) == (stale_guard, "old-run", 0)
    assert gw.ledger.records(run_ids=[res["model_step_id"]])[0]["root_id"] != "old-run"


@pytest.mark.parametrize("claimed", [False, True])
def test_1a_explicit_pause_is_resumable_without_losing_decisions(client, services, claimed):
    b, t = start(client, "skip")
    a = ok(ctl(client, b, "start"))["active_session"]
    r = a["current_run_id"]
    if claimed:
        assert services.jobs.claim("w", run_id=r, generation=1)
    with services.sessions.begin() as s:
        ap = s.get(auto.Session, a["id"])
        for category in ("evaluation_dispute", "stuck", "missing_private_data"):
            auto.decision(ap, category, "保留原始现场")
    body = dict(operation_id="pause-once")
    paused = ok(ctl(client, b, "pause", **body))["active_session"]
    assert paused and paused["status"] == "checkpoint_paused" and paused["id"] == a["id"]
    assert ok(ctl(client, b, "pause", **body))["active_session"] == paused
    if claimed and services.jobs.get_run(r)["status"] == "running":
        assert services.jobs.get_run(r)["cancel_requested"]
        services.jobs.finish(r, "w")
    assert services.jobs.get_run(r)["status"] == "cancelled"
    with services.sessions() as s:
        snapshot = s.scalar(
            select(db.ContinuationSnapshot).where(db.ContinuationSnapshot.run_id == r)
        )
        assert snapshot is not None
    assert active(client, b)["status"] == "checkpoint_paused"
    assert {d["category"] for d in paused["pending_decisions"]} == {
        "evaluation_dispute",
        "stuck",
        "missing_private_data",
    }
    before = ok(client.get(b))["head"]
    assert before["state"]["handoff_md"]
    new = ok(ctl(client, b, "resume"))["active_session"]
    assert new["id"] == a["id"] and new["segment_index"] == 2
    assert [d["category"] for d in new["pending_decisions"]] == ["missing_private_data"]
    ok(ctl(client, b, "pause"))
    assert ok(client.get(b))["head"]["id"] == before["id"]
    ok(ctl(client, b, "stop"))
    assert active(client, b) is None


def test_p2_verdict_accepts_fence_without_weakening_evidence_rules():
    assert evaluator.parse("```json\n" + verdict(True) + "\n```")["passed"]
    assert not evaluator.parse("```json\n" + verdict(False) + "\n```")["passed"]
    assert not evaluator.parse("prefix " + verdict(True))["passed"]


def test_p2_reserved_role_cannot_be_created(services):
    from knowledgeops_agent.harness.subagents.registry import EVALUATOR_BUILTIN_ID, SubagentRegistry

    with pytest.raises(ValueError):
        SubagentRegistry(services.sessions).create(
            name=EVALUATOR_BUILTIN_ID,
            display_name="私有",
            description="普通角色",
            system_prompt="检查",
            enabled=False,
        )


def test_p2_unknown_experiment_must_use_acknowledge_stop(client, services):
    b, _ = start(client, "skip")
    claim(client, b, services)
    with services.sessions.begin() as s:
        ap = s.scalar(select(auto.Session))
        auto.decision(ap, "experiment_unknown", "须确认执行器已停止", ref_id="exp")
    a = active(client, b)
    response = resolve(client, b, a, a["pending_decisions"][0], "dismiss")
    assert response.status_code == 409 and response.json()["code"] == "external_decision"
    assert active(client, b)["pending_decisions"] == a["pending_decisions"]


def test_p2_record_blocker_never_reopens_resolved_node(client, services, tmp_path):
    from knowledgeops_agent.research.service import _append

    _, _, b, n = setup_branch(client, services, tmp_path)
    with services.sessions.begin() as s:
        lock_control(s)
        branch = s.scalar(select(db.ResearchBranch))
        head = s.get(db.ResearchRevision, branch.head_revision_id)
        from copy import deepcopy

        nodes = deepcopy(maps.load(s, head))
        nodes[n].update(status="resolved", reason="原始证据", conclusion="对照成立")
        _append(
            s,
            branch,
            {**head.state, "map_ref": maps._freeze_map(s, nodes)},
            parent=head,
            reason="核实依据",
            origin="user",
        )
    r = claim(client, b, services)
    try:
        tools.record_autopilot_blocker.func(
            category="external_dependency",
            title="外部等待",
            detail="等待新依据",
            node_id=n,
            runtime=focus_runtime(services, {"id": r}, "block", worker="w"),
        )
    except ValueError:
        pass
    with services.sessions() as s:
        head = s.get(db.ResearchRevision, s.scalar(select(db.ResearchBranch.head_revision_id)))
        assert maps.load(s, head)[n]["status"] == "resolved"


def test_p0_1_real_graph_steer_resumes_evidence_without_granting_delivery(
    client, services, monkeypatch
):
    monkeypatch.setattr(auto, "SEGMENT_MODEL_STEPS", 2)
    policy = ToolPolicyService(services.sessions)
    policy.update(
        expected_revision=policy.get()["revision"],
        enabled={"builtin:submit_research_delivery": True, "builtin:read_research_map": True},
    )
    b, _ = start(client, "skip")
    r = ok(ctl(client, b, "start"))["active_session"]["current_run_id"]
    provider = Script(("submit_research_delivery", CONTENT), ("read_research_map", {}))
    services.gateway.enabled, services.gateway.client = True, provider
    saver = InMemorySaver()
    assert execute(services, r, saver)["status"] == "waiting_children"
    generation = services.jobs.get_run(r)["generation"]
    new = "请先核对研究地图中的对照样本"
    ok(
        client.post(
            f"/api/runs/{r}/steer",
            json={"content": new, "expected_generation": generation, "request_key": "new-evidence"},
        )
    )
    assert execute(services, r, saver)["status"] == "completed"
    assert len(provider.requests) == 2 and new in str(provider.requests[-1])
    with services.sessions() as s:
        outcome = s.scalar(select(db.MessageDelivery).where(db.MessageDelivery.target_root_id == r))
        assert outcome.status == "applied" and outcome.result["mode"] == "ask"
        assert not s.scalar(select(db.ResearchDelivery))
        e = s.scalar(select(auto.Evaluation))
        assert e.status == "interrupted" and not e.delivery_id
    assert active(client, b)["segment_index"] == 2


def test_p1_6_only_exhausted_independent_ledger_can_renew(client, services):
    b, _ = start(client, "skip")
    r = claim(client, b, services)
    with services.sessions() as s:
        grant = s.scalar(select(auto.Session.grant_id))
    budget = "autopilot:" + grant
    services.gateway.ledger.reserve(budget, r, "test", [], root_limit=1)
    assert services.gateway.ledger.summary(budget)["root_used"] == 1
    services.jobs.finish(r, "w", status="budget_exhausted", reason="独立账本已满")
    a = active(client, b)
    assert a["status"] == "blocked_user"
    with services.sessions() as s:
        assert s.get(auto.Session, a["id"]).stuck_state["budget_exhausted"] is True
    ok(ctl(client, b, "resume"))
    with services.sessions() as s:
        assert s.get(auto.Session, a["id"]).grant_id != grant
    assert services.gateway.ledger.summary(budget)["root_used"] == 1


def test_p1_9_only_successful_historical_precheck_is_reusable(client, services, tmp_path):
    _, chat, b, n = setup_branch(client, services, tmp_path)
    sid = draft(services, chat, n)["id"]
    path = b + f"/experiment-series/{sid}/precheck-verifier"
    failed = ok(client.post(path, json={"operation_id": "offline"}))
    with services.sessions.begin() as s:
        s.get(db.ResearchExperimentSeries, sid).verifier_precheck = {**failed, "status": "failed"}
    provider = Script(json.dumps(dict(risk_level="low", summary="可核对", findings=[])))
    services.gateway.enabled, services.gateway.client = True, provider
    assert ok(client.post(path, json={"operation_id": "retry"}))["status"] == "completed"
    assert len(provider.requests) == 1


def test_p0_2_restart_replaces_stale_coding_attention_and_keeps_held_status(
    client, services, tmp_path
):
    _, chat, b, n = setup_branch(client, services, tmp_path)
    sid = draft(services, chat, n)["id"]
    with connect(client, pair(client)):
        r = claim(client, b, services, auto_external_coding=True)
        did = propose_coding_delegation(services.jobs, r, "w", "code", sid, "verifier", "核对")[
            "id"
        ]
        services.jobs.finish(r, "w")
        with services.sessions.begin() as s:
            lock_control(s)
            d = s.get(db.CodingDelegation, did)
            d.status = "awaiting_permission"
            state.notify(s, d)
        assert active(client, b)["status"] == "blocked_user"
        services.jobs.recover_on_startup()
        a = active(client, b)
        assert a["status"] == "blocked_user" and a["waiting_async_refs"] == []
        assert [(x["category"], x.get("node_id"), x["ref_id"]) for x in a["pending_decisions"]] == [
            ("async_interrupted", n, did)
        ]


@pytest.mark.parametrize("choice", ["revise", "skip_plan", "steer"])
@pytest.mark.parametrize("enabled", [True, False], ids=["enabled", "disabled"])
def test_r2_restart_plan_action_resumes_same_grant_or_unbinds(client, services, choice, enabled):
    b, task = start(client, "plan", auto=True)
    rid = task["initial_run_id"]
    path = f"/api/runs/{rid}"
    proposed = {
        **PLAN,
        "is_revision": True,
        "revision_reason": "补样",
        "plan_md": PLAN["plan_md"] + "补样",
    }
    services.gateway.enabled, services.gateway.client = (
        True,
        Script(("submit_research_plan", PLAN), ("submit_research_plan", proposed)),
    )
    saver = InMemorySaver()

    def pending():
        return next(q for q in ok(client.get(path + "/questions")) if q["status"] == "pending")

    assert execute(services, rid, saver)["status"] == "waiting_input"
    q = pending()
    ok(
        client.post(
            path + f"/questions/{q['id']}/answer",
            json={
                "choice": "approve_autopilot",
                "expected_revision": q["revision"],
            },
        )
    )
    original = active(client, b)
    with services.sessions() as s:
        grant = s.get(auto.Session, original["id"]).grant_id
    assert execute(services, rid, saver)["status"] == "waiting_input"
    services.jobs.recover_on_startup()
    interrupted = active(client, b)
    assert interrupted["id"] == original["id"] and interrupted["status"] == "interrupted"
    assert ok(client.get(b))["head"]["state"]["plan_status"] == "revision_pending"
    services.settings.research_autopilot_enabled = enabled
    q = pending()
    if choice == "steer":
        ok(
            client.post(
                path + "/steer",
                json={
                    "content": "再查样本",
                    "request_key": "r2-steer",
                    "expected_generation": services.jobs.get_run(rid)["generation"],
                },
            )
        )
    else:
        ok(
            client.post(
                path + f"/questions/{q['id']}/answer",
                json={
                    "choice": choice,
                    "feedback": "再查样本",
                    "expected_revision": q["revision"],
                },
            )
        )
    with services.sessions() as s:
        root = s.get(db.Run, rid)
        ap = s.scalars(select(auto.Session)).one()
        assert (ap.status, root.input_data.get("autopilot_session_id")) == (
            ("running", original["id"]) if enabled else ("stopped", None)
        )
        assert (ap.id, ap.current_run_id, ap.grant_id) == (original["id"], rid, grant)
        assert ap.revision > interrupted["revision"] and root.status == "queued"
        if enabled:
            assert ap.stop_reason is None and auto.budget(s, root) == "autopilot:" + grant
        else:
            assert ap.ended_at and "autopilot_session_id" not in root.input_data
    head = ok(client.get(b))["head"]["state"]
    assert head["plan_status"] == ("approved" if choice == "skip_plan" else "revision_pending")
    assert head["plan_md"] == PLAN["plan_md"] and head["plan_version"] == 1
    assert services.jobs.claim(
        "after-plan", run_id=rid, generation=services.jobs.get_run(rid)["generation"]
    )


@pytest.mark.parametrize("action", ["stop", "switch_step", "cancel", "cancel_child"])
def test_r2_queued_evaluator_cancel_consumes_notice_and_allows_deletion(client, services, action):
    b, task = start(client, "skip")
    root = claim(client, b, services)
    child = submit_review(services, root)["wait_child_id"]
    assert services.jobs.get_run(child)["status"] == "queued"
    if action == "cancel":
        # 正在执行的主回合还未自行收尾；子评审须在取消请求的同一事务内收敛。
        ok(client.post(f"/api/runs/{root}/cancel"))
    elif action == "cancel_child":
        ok(client.post(f"/api/runs/{root}/children/{child}/cancel"))
    else:
        ChildRuns(services.jobs).wait(root, "w", [child])
        ok(ctl(client, b, action))
    with services.sessions() as s:
        notice = s.scalars(
            select(db.ChildNotification).where(
                db.ChildNotification.root_id == root, db.ChildNotification.run_id == child
            )
        ).one()
        evaluation = s.scalars(
            select(auto.Evaluation).where(
                auto.Evaluation.evaluator_run_id == child, auto.Evaluation.parent_run_id == root
            )
        ).one()
        assert s.get(db.Run, child).status == "cancelled"
        assert notice.consumed_at is not None and evaluation.status == "interrupted"
        assert evaluation.completed_at is not None and evaluation.delivery_id is None
    if action == "cancel_child":
        ok(client.post(f"/api/runs/{root}/cancel"))
    if action in {"cancel", "cancel_child"}:
        services.jobs.finish(root, "w")
    assert services.jobs.get_run(root)["status"] == "cancelled" and active(client, b) is None
    path = "/api/conversations/" + task["home_conversation_id"]
    preview = ok(client.get(path + "/deletion-preview"))
    response = client.request("DELETE", path, json={"expected_version": preview["version"]})
    assert response.status_code == 202, response.text
    for _ in range(100):
        deletion = ok(client.get(path + "/deletion"))
        if deletion["status"] == "completed":
            break
        assert deletion["status"] != "failed", deletion
        services.lifecycle.advance(response.json()["id"])
    assert ok(client.get(path + "/deletion"))["status"] == "completed"


@pytest.mark.parametrize("kind", ["waiting_approval", "execution_unknown"])
def test_r2_stop_cancels_only_waiting_approval_not_unknown(client, services, kind):
    b, _ = start(client, "skip")
    root = claim(client, b, services)
    services.jobs.finish(root, "w", status="interrupted", outcome={"kind": kind})
    assert active(client, b)["current_run_id"] == root
    ok(ctl(client, b, "stop"))
    assert active(client, b) is None
    run = services.jobs.get_run(root)
    if kind == "waiting_approval":
        assert (run["status"], run["cancel_requested"], run["outcome"]["kind"]) == (
            "cancelled",
            True,
            "partial",
        )
    else:
        assert (run["status"], run["cancel_requested"], run["outcome"]["kind"]) == (
            "interrupted",
            False,
            "execution_unknown",
        )

@pytest.mark.parametrize(
    "plan_status,sustained,hide",
    [
        ("legacy", False, False),
        ("skipped", False, False),
        ("approved", False, False),
        ("planning", False, True),
        ("revision_pending", False, True),
        ("approved", True, True),
    ],
)
def test_ci_3084189_research_model_controls_follow_current_plan_and_authority(
    client, services, plan_status, sustained, hide
):
    """逐轮/跳过计划恢复终轮保护；计划模式与本轮获持续推进授权时不暴露倒计时。"""
    from fixtures.prompt_layout import runtime_background

    b, task = start(client, "skip")
    with services.sessions.begin() as s:
        branch = s.get(db.ResearchBranch, task["main_branch_id"])
        head = s.get(db.ResearchRevision, branch.head_revision_id)
        head.state = {
            **head.state,
            "plan_status": plan_status,
            "plan_md": PLAN["plan_md"] if plan_status in ("approved", "revision_pending") else "",
            "plan_version": int(plan_status in ("approved", "revision_pending")),
        }
    if sustained:
        rid = ok(ctl(client, b, "start"))["active_session"]["current_run_id"]
    else:
        rid = ok(
            client.post(
                f"/api/conversations/{task['home_conversation_id']}/messages",
                json=dict(content="核对证据", request_key="ci-budget"),
            )
        )["id"]
    with services.sessions.begin() as s:
        row = s.get(db.Run, rid)
        assert bool(row.input_data.get("autopilot_session_id")) is sustained
        row.budgets = {**row.budgets, "model_requests": 2}
    provider = Script("已经核对离线样本。")
    services.gateway.enabled, services.gateway.client = True, provider
    execute(services, rid, InMemorySaver())
    assert provider.requests, "未实际进入模型控制环"
    controls = runtime_background(provider.requests[0])["controls"]
    if hide:
        assert not {"models_remaining", "tools_remaining", "finalize_now"} & controls.keys()
    else:
        assert controls["models_remaining"] == 2
        assert controls["tools_remaining"] > 0
        assert controls["finalize_now"] is True
