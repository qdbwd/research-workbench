"""EXEC-58 跨段、实验、预算、异步唤醒及独立评审。"""

import json
from concurrent.futures import ThreadPoolExecutor

import pytest
from langgraph.checkpoint.memory import InMemorySaver
from sqlalchemy import select
from test_api_worker import client as client
from test_api_worker import services as services
from test_exec53 import isolate as isolate
from test_exec58_plan_and_autopilot import HIDDEN, Script, ctl, execute, ok, start
from test_exec58_plan_and_autopilot import offline_plan_mode as offline_plan_mode
from test_research_execution import focus_runtime
from test_research_experiments import draft, finish, lock, runner_result, setup_branch
from test_research_map import update_node

from knowledgeops_agent.persistence import models as db
from knowledgeops_agent.research import experiments as exp
from knowledgeops_agent.research import tools


def active(c, b):
    return ok(c.get(b + "/autopilot"))["active_session"]


def claim(c, b, s, **kw):
    a = ok(ctl(c, b, "start", **kw))["active_session"]
    r = a["current_run_id"]
    assert s.jobs.claim("w", run_id=r, generation=1)
    return r


@pytest.mark.parametrize(
    "profile,limit,status",
    [
        ("standard", 200, "checkpoint_paused"),
        ("extended", 500, "checkpoint_paused"),
        ("off", 1000, "blocked_user"),
    ],
)
def test_g06_g07_g09_segment_checkpoints(client, services, profile, limit, status):
    from knowledgeops_agent.research import autopilot

    b, t = start(client, "skip")
    r = claim(client, b, services, checkpoint_profile=profile)
    with services.sessions.begin() as s:
        ap = s.scalar(select(db.ResearchAutopilotSession))
        assert s.get(db.RunControl, r).wait_spec["deep_search"]["state"] == "approved"
        ap.steps_since_checkpoint = ap.total_model_steps = limit - 1
        autopilot.observe_model(s, s.get(db.Run, r), "unique")
    services.jobs.finish(r, "w")
    a = active(client, b)
    assert a["status"] == status and a["stop_reason"]
    assert ok(client.get(b))["head"]["origin"] == "autopilot_suspend"
    a = ok(ctl(client, b, "resume"))["active_session"]
    assert a["steps_since_checkpoint"] == 0 and a["segment_index"] == 2
    with services.sessions() as s:
        assert s.get(db.Run, a["current_run_id"]).request_key == f"autopilot:{a['id']}:seg:2"


def test_g06_real_after_agent_snapshot(client, services, monkeypatch):
    from knowledgeops_agent.research import autopilot

    monkeypatch.setattr(autopilot, "SEGMENT_MODEL_STEPS", 2)
    b, t = start(client, "skip")
    r = ok(ctl(client, b, "start"))["active_session"]["current_run_id"]
    p = Script()
    services.gateway.enabled, services.gateway.client = True, p
    assert execute(services, r, InMemorySaver())["status"] == "completed"
    assert len(p.requests) == 2 and not any(x in str(p.requests) for x in HIDDEN)
    records = services.gateway.ledger.records(run_ids=[r])
    assert len(records) == 2 and all(rec["root_id"].startswith("autopilot:") for rec in records)
    assert active(client, b)["segment_index"] == 2
    with services.sessions() as s:
        assert s.scalar(select(db.ContinuationSnapshot))
        assert s.scalar(
            select(db.RunDispatch).where(
                db.RunDispatch.run_id == active(client, b)["current_run_id"]
            )
        )


@pytest.mark.parametrize(
    "kind,num",
    [
        ("repeat", 4),
        ("error", 3),
        ("monologue", 3),
        ("alternating", 6),
        ("compression", 2),
        ("idle", 25),
        ("errors", 5),
    ],
)
def test_g08_detector(kind, num):
    from knowledgeops_agent.research.stuck import ResearchStuckDetector

    state = {}
    for i in range(num):
        d = ResearchStuckDetector(state)
        if kind == "compression":
            reason = d.compression(False)
        elif kind in ("monologue", "idle"):
            reason = d.model(monologue=kind == "monologue")
        else:
            reason = d.tool(
                "read",
                {"i": i % 2 if kind == "alternating" else i if kind == "errors" else 0},
                "value",
                kind.startswith("error"),
            )
        state = d.state
        assert bool(reason) == (i == num - 1)
    d = ResearchStuckDetector({})
    for i in range(50):
        assert not d.tool("read", {"i": i}, str(i), False)
        assert not d.model(progress=i % 5 == 0)


def test_g10_g11_blockers_and_draft(client, services, tmp_path):
    _, chat, b, node = setup_branch(client, services, tmp_path)
    other = ok(update_node(client, ok(client.get(b)), "other", {"question": "检查分词配置"}))
    second = next(x["id"] for x in other["map"]["nodes"] if x["id"] != node)
    r = claim(client, b, services)

    def rt(call):
        return focus_runtime(services, {"id": r}, call, worker="w")

    args = dict(
        title="知识草稿",
        content_markdown="# 样本\n分词与召回指标",
        summary="记录实测",
        runtime=rt("draft"),
    )
    result = tools.propose_research_knowledge_draft.func(**args)
    assert tools.propose_research_knowledge_draft.func(**args) == result
    with services.sessions() as s:
        change = s.scalar(select(db.ChangeSet))
        assert (
            change.status == "draft"
            and change.retention_intent == "saved"
            and change.publication_root_id is None
        )
        cid = change.id
    for i, n in enumerate([node, second]):
        tools.record_autopilot_blocker.func(
            node_id=n,
            title="无法获取数据",
            detail="缺少样本",
            category="missing_private_data",
            runtime=rt(n),
        )
        assert active(client, b)["status"] == "running"
        assert ok(client.get(b + "/autopilot"))["required_progress"]["blocked"] == i + 1
    services.jobs.finish(r, "w")
    a = active(client, b)
    assert a["status"] == "blocked_user" and a["async_ledger"][0]["ref_id"] == cid
    ok(
        client.post(
            b + "/autopilot/decisions/" + a["pending_decisions"][0]["id"] + "/resolve",
            json=dict(operation_id="solve", expected_revision=a["revision"], resolution="resolved"),
        )
    )
    assert ok(ctl(client, b, "resume"))["active_session"]["status"] == "running"
    ok(ctl(client, b, "stop"))
    with services.sessions() as s:
        assert s.get(db.ChangeSet, cid).status == "draft"


def test_g13_g14_async_wakeup_and_exclusion(client, services, tmp_path):
    sent, chat, b, n = setup_branch(client, services, tmp_path)
    sid = draft(services, chat, n)["id"]
    lock(client, b, sid)
    r = claim(client, b, services)
    path = b + f"/experiment-series/{sid}/auto-loop"
    assert (
        client.post(path, json=dict(operation_id="loop", action="start")).json()["code"]
        == "autopilot_active_single_commander"
    )
    row = exp.propose_run(services.jobs, r, "w", "experiment", sid, "单变量调参", "value=4", None)
    assert sent == [row["id"]]
    services.jobs.finish(r, "w")
    assert active(client, b)["status"] == "waiting_async"
    finish(client, services, b, row["id"], runner_result())
    a = active(client, b)
    assert a["status"] == "running" and a["segment_index"] == 2 and not a["waiting_async_refs"]
    ok(ctl(client, b, "stop"))
    ok(client.post(path, json=dict(operation_id="loop2", action="start")))
    assert ctl(client, b, "start").json()["code"] == "auto_loop_active"
    ok(ctl(client, b, "takeover_auto_loop"))
    assert not ok(client.get(b + f"/experiment-series/{sid}"))["auto_loop_config"]["enabled"]


def test_g12_g15_coding_offline(client, services, tmp_path):
    from knowledgeops_agent.coding_bridge.service import propose_coding_delegation

    _, chat, b, n = setup_branch(client, services, tmp_path)
    sid = draft(services, chat, n)["id"]
    r = claim(client, b, services, auto_external_coding=True)
    result = propose_coding_delegation(services.jobs, r, "w", "coding", sid, "verifier", "核验指标")
    assert result["status"] == "bridge_offline" and active(client, b)["pending_decisions"]


def test_g16_precheck(client, services, tmp_path, monkeypatch):
    _, chat, b, n = setup_branch(client, services, tmp_path)
    sid = draft(services, chat, n)["id"]
    path = b + f"/experiment-series/{sid}"

    def check(i):
        return client.post(path + "/precheck-verifier", json={"operation_id": str(i)})

    assert ok(check(1))["status"] == "skipped_offline"
    p = Script(json.dumps(dict(risk_level="low", summary="独立裁判", findings=[])))
    services.gateway.enabled, services.gateway.client = True, p
    result = ok(check(2))
    assert result == ok(check(3)) and len(p.requests) == 1
    assert result["status"] == "completed" and ok(client.get(path))["verifier_precheck"] == result
    assert set(result) == set(
        "status verifier_sha256 checked_at risk_level findings summary model_step_id".split()
    )
    assert (
        services.gateway.ledger.records(run_ids=[result["model_step_id"]])[0]["purpose"]
        == "verifier_precheck"
    )
    ok(
        client.patch(
            path,
            json=dict(
                operation_id="edit",
                expected_control_version=ok(client.get(b))["control_version"],
                verifier_script="print(42)",
            ),
        )
    )
    assert ok(client.get(path))["verifier_precheck"] is None
    p.calls.append(json.dumps(dict(risk_level="high", summary="无指标", findings=["指标缺失"])))
    assert ok(check(5))["risk_level"] == "high" and len(p.requests) == 2
    lock(client, b, sid)
    assert check(4).status_code == 409


def test_g17_g18_guard(client, services, tmp_path):
    from knowledgeops_agent.research import deliveries, evaluator

    _, chat, b, n = setup_branch(client, services, tmp_path)
    r = claim(client, b, services)
    with pytest.raises(ValueError, match="必答"):
        deliveries.submit(
            services.jobs,
            r,
            "w",
            "early",
            dict(title="总结", diagnosis="说明", recommendations="建议", limitations="未验证"),
        )
    assert not ok(client.get(b + "/evaluations"))
    for bad in ["pass", "{}", '{"passed":true}', "[]"]:
        assert not evaluator.parse(bad)["passed"]


def test_g19_g20_g21_start_recovery_race(client, services):
    b, t = start(client, "skip")
    with ThreadPoolExecutor(2) as pool:
        responses = list(pool.map(lambda _: ctl(client, b, "start"), range(2)))
    assert sorted(r.status_code for r in responses) == [200, 409]
    with services.sessions() as s:
        assert len(s.scalars(select(db.RunDispatch)).all()) == 1
    services.jobs.recover_on_startup()
    assert active(client, b)["status"] == "interrupted"
    with ThreadPoolExecutor(2) as pool:
        responses = list(pool.map(lambda _: ctl(client, b, "resume"), range(2)))
    assert sorted(r.status_code for r in responses) == [200, 409]
    assert active(client, b)["segment_index"] == 2


@pytest.mark.parametrize("passed", [True, False, None])
def test_g18_real_evaluator_cycle(client, services, passed):
    from knowledgeops_agent.harness.tools.policy import ToolPolicyService

    policy = ToolPolicyService(services.sessions)
    policy.update(
        expected_revision=policy.get()["revision"],
        enabled={"builtin:submit_research_delivery": True, "builtin:read_research_map": True},
    )
    b, t = start(client, "skip")
    r = ok(ctl(client, b, "start"))["active_session"]["current_run_id"]
    delivery = (
        "submit_research_delivery",
        dict(
            title="检索报告",
            diagnosis="固定样本验证召回",
            recommendations="扩大数据",
            limitations="尚缺多语种数据",
        ),
    )
    verdict = json.dumps(
        dict(
            passed=passed,
            summary="已核对地图",
            criteria_checks=[
                dict(criterion="范围", passed=passed, evidence="已检查研究地图，明确列出数据限制")
            ],
            missing_items=[] if passed else ["缺对照组"],
            recommended_fixes=[] if passed else ["补对照组"],
        )
    )
    p = Script(
        delivery, ("read_research_map", {}), verdict, delivery, ("read_research_map", {}), verdict
    )
    services.gateway.enabled, services.gateway.client = True, p
    saver = InMemorySaver()
    for i in range(1 if passed else 2):
        if not i:
            res = execute(services, r, saver)
            assert res["status"] == "waiting_children", [
                str(x)[:300] for req in p.requests for x in req if getattr(x, "type", "") == "tool"
            ]
        ev = ok(client.get(b + "/evaluations"))[0]
        assert ev["status"] == "running"
        assert set(ev) == set(
            "id round_no status plan_version evaluator_run_id delivery_id verdict_json created_at completed_at".split()
        )
        if passed is None:
            services.jobs.recover_on_startup()
            assert active(client, b)["status"] == "interrupted"
            assert ok(client.get(b + "/evaluations"))[0]["status"] == "interrupted"
            assert services.jobs.get_run(ev["evaluator_run_id"])["status"] == "interrupted"
            return
        child = ev["evaluator_run_id"]
        run = services.jobs.get_run(child)
        assert run["input"]["system_role"] == "builtin-research-evaluator"
        assert run["input"]["subagent"]["tool_groups"] == []
        from types import SimpleNamespace

        from knowledgeops_agent.research.plan_mode import guard

        for name in (
            "execute",
            "update_research_map",
            "request_external_download",
            "read_web",
            "search_web",
            "publish_changes",
            "task",
        ):
            with pytest.raises(PermissionError):
                guard(SimpleNamespace(jobs=services.jobs, root_id=r, run_id=child), dict(name=name))
        assert run["budgets"] == dict(
            model_requests=12, tool_calls=25, searches=0, active_seconds=300
        )
        assert execute(services, child, saver)["status"] == "completed"
        with services.sessions() as s:
            packet = s.scalar(
                select(db.ModelStep).where(db.ModelStep.run_id == child)
            ).request_snapshot
            allowed = {x["function"]["name"] for x in packet["tools"]}
            assert {
                "read_experiment_series",
                "read_research_experiment",
                "list_compute_assets",
                "inspect_compute_asset",
                "read_research_map",
            } <= allowed
            assert allowed <= set(
                "read_experiment_series read_research_experiment list_compute_assets inspect_compute_asset read_research_map read_source read_knowledge read_tool_result inspect_image".split()
            )
        result = execute(services, r, saver)
        if not passed and i == 0:
            assert result["status"] == "waiting_children"
    rows = ok(client.get(b + "/evaluations"))
    if passed:
        assert rows[0]["status"] == "passed" and rows[0]["delivery_id"]
        assert ok(client.get(b))["status"] == "awaiting_acceptance"
    else:
        assert [e["status"] for e in rows] == ["rejected", "rejected"]
        assert active(client, b)["status"] == "blocked_user"
        assert active(client, b)["pending_decisions"][0]["category"] == "evaluation_dispute"


def test_g14_running_takeover(client, services, tmp_path):
    sent, chat, b, n = setup_branch(client, services, tmp_path)
    sid = draft(services, chat, n)["id"]
    lock(client, b, sid)
    path = b + f"/experiment-series/{sid}"
    ok(client.post(path + "/auto-loop", json=dict(operation_id="auto", action="start")))
    r = ok(client.get(path))["auto_loop_config"]["pending_run_id"]
    assert services.jobs.claim("auto", run_id=r, generation=1)
    row = exp.propose_run(services.jobs, r, "auto", "next", sid, "调整", "value=1")
    services.jobs.finish(r, "auto")
    a = ok(ctl(client, b, "takeover_auto_loop"))["active_session"]
    assert a["status"] == "waiting_async" and a["waiting_async_refs"][0]["id"] == row["id"]
    assert sent == [row["id"]]
    finish(client, services, b, row["id"], runner_result())
    assert active(client, b)["status"] == "running"
    assert not ok(client.get(path))["auto_loop_config"]["enabled"]


def test_g13_g17_exp_limits(client, services, tmp_path):
    from knowledgeops_agent.research import evaluator

    sent, chat, b, n = setup_branch(client, services, tmp_path)
    sid = draft(services, chat, n)["id"]
    lock(client, b, sid)
    r = claim(client, b, services)

    def propose(i):
        return exp.propose_run(services.jobs, r, "w", str(i), sid, "调整", f"value={i}")

    for i in range(3):
        row = propose(i)
        with services.sessions.begin() as s:
            ap = s.scalar(select(db.ResearchAutopilotSession))
            head = s.get(
                db.ResearchRevision, s.get(db.ResearchBranch, ap.branch_id).head_revision_id
            )
            for status in ("approved", "awaiting_approval", "unknown"):
                s.get(db.ResearchExperiment, row["id"]).status = status
                s.flush()
                with pytest.raises(ValueError, match=row["id"]) as error:
                    evaluator.hard_check(s, ap, head, {})
                assert "title" in str(error.value)
            s.rollback()
        finish(client, services, b, row["id"], runner_result(1))
    with pytest.raises(ValueError, match="本段"):
        propose(4)
    assert len(sent) == 3
    services.jobs.finish(r, "w")
    r = active(client, b)["current_run_id"]
    assert services.jobs.claim("w", run_id=r, generation=1)
    fourth = propose(4)
    finish(client, services, b, fourth["id"], runner_result(1))
    with pytest.raises(ValueError, match="未提升"):
        propose(5)
    assert len(sent) == 4


def test_g20_task_and_queued_cancel(client, services):
    for action in ("pause", "cancel", "direct"):
        b, t = start(client, "skip")
        a = ok(ctl(client, b, "start"))["active_session"]
        if action == "direct":
            services.jobs.cancel(a["current_run_id"])
        else:
            ok(
                client.post(
                    b + "/control",
                    json=dict(action=action, operation_id=action, expected_control_version=1),
                )
            )
        assert active(client, b) is None


def test_g08_real_compression_failure(client, services):
    from types import SimpleNamespace

    from knowledgeops_agent.research import autopilot

    b, t = start(client, "skip")
    r = claim(client, b, services)
    c = SimpleNamespace(run_id=r, root_id=r, jobs=services.jobs)
    for _ in range(2):
        autopilot.observe_compression(c, False)
    services.jobs.finish(r, "w")
    a = active(client, b)
    assert a["status"] == "blocked_user" and "压缩" in a["stop_reason"]


def test_g20_conversation_cleanup(client, services):
    b, t = start(client, "skip")
    a = ok(ctl(client, b, "start"))["active_session"]
    path = "/api/conversations/" + t["home_conversation_id"]
    preview = ok(client.get(path + "/deletion-preview"))
    assert (
        client.request("DELETE", path, json=dict(expected_version=preview["version"])).status_code
        == 202
    )
    with services.sessions() as s:
        ap = s.get(db.ResearchAutopilotSession, a["id"])
        assert ap.status == "stopped" and ap.conversation_id is None
        assert s.get(db.ResearchTask, t["id"])


def test_g21_concurrent_callback(client, services, tmp_path):
    from knowledgeops_agent.research import autopilot

    sent, chat, b, n = setup_branch(client, services, tmp_path)
    sid = draft(services, chat, n)["id"]
    lock(client, b, sid)
    r = claim(client, b, services)
    row = exp.propose_run(services.jobs, r, "w", "exp", sid, "单变量", "value=1")
    services.jobs.finish(r, "w")
    a = active(client, b)
    with services.sessions.begin() as s:
        item = s.get(db.ResearchExperiment, row["id"])
        item.status = "completed"
        bid = item.branch_id

    def settle(_):
        with services.sessions.begin() as s:
            autopilot.on_async_settled(
                s, services.jobs, kind="experiment", branch_id=bid, ref_id=row["id"]
            )

    with ThreadPoolExecutor(2) as pool:
        list(pool.map(settle, range(2)))
    assert active(client, b)["segment_index"] == 2
    with services.sessions() as s:
        key = f"autopilot:{a['id']}:seg:2"
        assert len(s.scalars(select(db.Run).where(db.Run.request_key == key)).all()) == 1


def test_g09_step_keeps_search_confirmation(client, services):
    from knowledgeops_agent.app.runs.questions import RunQuestions

    b, t = start(client, "skip", auto=True)
    r = t["initial_run_id"]
    services.gateway.enabled, services.gateway.client = (
        True,
        Script(("submit_search_plan", dict(dimensions=["外部文档"]))),
    )
    assert execute(services, r, InMemorySaver())["status"] == "waiting_input"
    assert RunQuestions(services.jobs).list(r)[0]["kind"] == "search_plan"


def test_g05_g06_multiple_compactions(client, services, monkeypatch):
    from types import SimpleNamespace

    from langchain_core.messages import HumanMessage

    from knowledgeops_agent.harness.context.management import ContextMiddleware
    from knowledgeops_agent.research.execution import background

    b, t = start(client, "skip")
    doc = "保留完整证据和所有限制" * 900
    ok(
        client.post(
            b + "/docs",
            json=dict(
                operation_id="plan",
                expected_revision_id=t["head"]["id"],
                expected_control_version=t["control_version"],
                plan_md=doc,
            ),
        )
    )
    r = claim(client, b, services)
    context = SimpleNamespace(run_id=r, root_id=r, jobs=services.jobs, gateway=services.gateway)
    with services.sessions.begin() as s:
        ap = s.scalar(select(db.ResearchAutopilotSession))
        context.gateway.budget_root_id = "autopilot:" + ap.grant_id
        s.get(db.Conversation, ap.conversation_id).user_sequence = 8
    monkeypatch.setattr(
        "knowledgeops_agent.harness.context.management.summarize", lambda *a: "旧轮次摘要"
    )
    history = []
    state = {"messages": history}

    def measure(messages):
        return dict(total_tokens=len(messages) * 5000, input_tokens=len(messages) * 5000)

    for i in range(2):
        history.extend(HumanMessage("历史讨论" * 100, id=f"m{i}-{j}") for j in range(12))
        update, event = ContextMiddleware()._compact(
            context, state, history, measure, strict=True, force=True
        )
        assert update and update["working_summary"]
        state.update(update)
        with services.sessions() as s:
            data = background(s, s.get(db.Run, r).input_data["research"])
            assert data["plan_md"] == doc and not any(k in str(data) for k in HIDDEN)


def test_g08_all_trips_stop_and_preserve_handoff(client, services):
    from types import SimpleNamespace

    from langchain_core.messages import ToolMessage

    from knowledgeops_agent.research import autopilot

    b, t = start(client, "skip")
    manual = "原始研究手记，勿覆盖"
    ok(
        client.post(
            b + "/docs",
            json=dict(
                operation_id="note",
                expected_revision_id=t["head"]["id"],
                expected_control_version=t["control_version"],
                handoff_md=manual + "\n" + t["head"]["state"]["handoff_md"],
            ),
        )
    )
    for kind, num, reason in [
        ("repeat", 4, "相同"),
        ("error", 3, "报错"),
        ("monologue", 3, "独白"),
        ("alternating", 6, "振荡"),
        ("idle", 25, "实质进展"),
    ]:
        r = claim(client, b, services)
        context = SimpleNamespace(run_id=r, root_id=r, jobs=services.jobs)
        for i in range(num):
            if kind in ("monologue", "idle"):
                with services.sessions.begin() as s:
                    autopilot.observe_model(
                        s, services.jobs._locked(s, r), str(i), kind == "monologue"
                    )
            else:
                call = dict(
                    name="list_knowledge",
                    args=dict(k=i % 2 if kind == "alternating" else 0),
                    id=str(i),
                )
                autopilot.observe_tool(
                    context,
                    call,
                    ToolMessage(
                        "固定结果",
                        tool_call_id=str(i),
                        status="error" if kind == "error" else "success",
                    ),
                )
        services.jobs.finish(r, "w")
        a = active(client, b)
        assert a["status"] == "blocked_user" and reason in a["stop_reason"]
        head = ok(client.get(b))["head"]
        assert head["origin"] == "autopilot_suspend" and manual in head["state"]["handoff_md"]
        ok(ctl(client, b, "stop"))


def test_g20_branch_lifecycle(client, services):
    b, t = start(client, "skip")
    main = b + "/branches/" + t["main_branch_id"]
    h = ok(client.get(main + "/commit-preview"))["preview_hash"]
    fixed = ok(
        client.post(
            main + "/commits", json=dict(operation_id="commit", message="分支测试", preview_hash=h)
        )
    )
    fork = ok(
        client.post(
            b + "/branches",
            json=dict(operation_id="fork", source_commit_id=fixed["id"], name="副本"),
        )
    )

    def switch(bid):
        ok(
            client.post(
                b + "/write-branch",
                json=dict(
                    operation_id="switch" + bid,
                    branch_id=bid,
                    expected_write_version=ok(client.get(b))["write_version"],
                    conversation_mode="new_clean",
                ),
            )
        )

    switch(fork["id"])
    path = b + "/branches/" + fork["id"]
    r = claim(client, b, services)
    body = dict(operation_id="archive", expected_revision_id=ok(client.get(b))["head"]["id"])
    assert client.post(path + "/archive", json=body).json()["code"] == "autopilot_active"
    assert client.post(path + "/delete", json=body).json()["code"] == "autopilot_active"
    with services.sessions.begin() as s:
        from knowledgeops_agent.research import autopilot

        autopilot.halt(s.scalar(select(db.ResearchAutopilotSession)), "等待用户")
    services.jobs.finish(r, "w")
    aid = active(client, b)["id"]
    body.update(expected_revision_id=ok(client.get(b))["head"]["id"])
    switch(t["main_branch_id"])
    ok(client.post(path + "/archive", json=body))
    with services.sessions() as s:
        assert s.get(db.ResearchAutopilotSession, aid).status == "stopped"
    ok(client.post(path + "/delete", json=body))
    with services.sessions() as s:
        assert s.get(db.ResearchAutopilotSession, aid) is None


@pytest.mark.parametrize("stage", ["approved", "running", "withdraw"])
def test_g19_experiment_recovery(client, services, tmp_path, stage):
    from test_research_experiments import action

    sent, chat, b, n = setup_branch(client, services, tmp_path)
    sid = draft(services, chat, n)["id"]
    lock(client, b, sid)
    r = claim(client, b, services)
    row = exp.propose_run(services.jobs, r, "w", "recover", sid, "未完成实验", "value=1")
    eid = row["id"]
    services.jobs.finish(r, "w")
    assert active(client, b)["status"] == "waiting_async"
    if stage == "withdraw":
        action(client, b, eid, "cancel")
        assert not active(client, b)["waiting_async_refs"]
        return
    if stage == "running":
        assert exp._claim(services.jobs, eid) == sid
    services.jobs.recover_on_startup()
    a = active(client, b)
    assert a["status"] == "interrupted" and a["segment_index"] == 1
    assert a["pending_decisions"][0]["ref_id"] == eid
    assert services.jobs.get_run(r)["status"] == "completed"
    with services.sessions() as s:
        assert s.get(db.ResearchExperiment, eid).status == (
            "unknown" if stage == "running" else "cancelled"
        )
        assert not s.scalar(
            select(db.Run).where(db.Run.request_key == f"autopilot:{a['id']}:seg:2")
        )
    assert not exp._claim(services.jobs, eid)
    if stage == "running":
        action(client, b, eid, "acknowledge_stop", reason="人工核对执行器已停止")
        assert not active(client, b)["pending_decisions"]


def test_g21_approved_step_revision_and_contract(client, services):
    from test_exec58_plan_and_autopilot import PLAN

    from knowledgeops_agent.app.runs.questions import QuestionView, RunQuestions
    from knowledgeops_agent.research import contracts as api

    b, t = start(client, "plan", auto=True)
    revision = {
        **PLAN,
        "plan_md": PLAN["plan_md"] + "\n补充重排",
        "is_revision": True,
        "revision_reason": "范围变化",
    }
    p = Script(("submit_research_plan", PLAN), ("submit_research_plan", revision), None)
    services.gateway.enabled, services.gateway.client = True, p
    saver = InMemorySaver()
    r = t["initial_run_id"]
    for i, proposal in enumerate([PLAN, revision], 1):
        assert execute(services, r, saver)["status"] == "waiting_input"
        q = next(x for x in RunQuestions(services.jobs).list(r) if x["status"] == "pending")
        if i == 2:
            assert ok(client.get(b + "/autopilot"))["plan_status"] == "revision_pending"
        path = f"/api/runs/{r}/questions/{q['id']}/answer"
        answer = ok(
            client.post(
                path,
                json=dict(
                    expected_revision=q["revision"],
                    choice="approve_step",
                    operation_id=f"approve-{i}",
                ),
            )
        )
        assert set(answer) == set(QuestionView.model_fields)
        view = ok(client.get(b + "/autopilot"))
        assert (
            set(view) == set(api.ResearchAutopilotView.model_fields) and view["plan_version"] == i
        )
        assert not view["active_session"]
        assert ok(client.get(b))["head"]["state"]["plan_md"] == proposal["plan_md"]
    assert execute(services, r, saver)["status"] == "completed"
    with services.sessions() as s:
        assert any(
            x.state.get("plan_md") == PLAN["plan_md"]
            for x in s.scalars(select(db.ResearchRevision))
        )
    fresh = ok(client.get(b))
    result = ok(
        client.post(
            b + "/docs",
            json=dict(
                operation_id="human",
                expected_control_version=fresh["control_version"],
                expected_revision_id=fresh["head"]["id"],
                plan_md="新计划",
            ),
        )
    )
    assert set(result) == set(api.ResearchCommandView.model_fields)
    state = ok(ctl(client, b, "start"))
    assert set(state["active_session"]) == set(api.AutopilotSessionView.model_fields)
    assert set(t) == set(api.StartResearchView.model_fields)
