"""EXEC-58，真实控制事务、问题、工具循环与历史数据。"""

import io
import json
import zipfile
from pathlib import Path
from uuid import uuid4

import pytest
from alembic import command
from alembic.config import Config
from langchain_core.messages import AIMessageChunk, ToolMessage
from langgraph.checkpoint.memory import InMemorySaver
from sqlalchemy import select, text
from sqlalchemy.orm import sessionmaker
from test_api_worker import client as client
from test_api_worker import services as services
from test_research_execution import BriefReader

from knowledgeops_agent.app.runs.worker import execute_run
from knowledgeops_agent.persistence import models as db
from knowledgeops_agent.research import commits

PLAN = dict(
    plan_md="# 实验范围\n" + "按来源分层核对召回与重排，保留异常与对照组。" * 12,
    goal="核对问答质量",
    scope="中文语料",
    constraints="离线",
    acceptance_criteria="给出对照指标",
    required_nodes=[
        dict(question="如何确定召回率", criteria="样本分层"),
        dict(question="如何确定重排质量", criteria="比较结果"),
    ],
    optional_nodes=[dict(question="可选的基准", criteria="扩展比较")],
    human_redlines=["不发布"],
    expected_capabilities=["technical_research"],
)
SETTINGS = "/api/research-execution/settings"
HIDDEN = (
    "steps_since_checkpoint",
    "total_model_steps",
    "checkpoint_limit",
    "remaining_steps",
    "hard_step_cap",
    "budget_remaining",
)


@pytest.fixture(autouse=True)
def offline_plan_mode(services):
    """仅为计划套件的隔离 Services 打开待测能力，进程和外部调用保持关闭。"""
    services.settings.research_autopilot_enabled = True


def ok(r):
    assert r.is_success, r.text
    return r.json()


def start(c, mode="plan", auto=False):
    chat = ok(c.post("/api/conversations", json={"title": "召回验证"}))["id"]
    task = ok(
        c.post(
            f"/api/conversations/{chat}/research-task",
            json=dict(goal="评估检索", operation_id="new", plan_mode=mode, auto_run=auto),
        )
    )
    return "/api/research-tasks/" + task["id"], task


def ctl(c, b, action, **kw):
    return c.post(
        b + "/autopilot/control",
        json=dict(
            action=action,
            expected_control_version=ok(c.get(b))["control_version"],
            **{"operation_id": str(uuid4()), **kw},
        ),
    )


class Script(BriefReader):
    def __init__(self, *calls):
        super().__init__()
        self.calls = list(calls)
        self.prefix = []

    def stream(self, messages, **kw):
        self.requests.append(messages)
        self.prefix.append((str(messages[0]), str(kw.get("tools"))))
        item = self.calls.pop(0) if self.calls else None
        if isinstance(item, tuple):
            yield AIMessageChunk(
                "",
                tool_call_chunks=[
                    dict(
                        name=item[0],
                        args=json.dumps(item[1]),
                        id="act" + str(len(self.requests)),
                        index=0,
                    )
                ],
            )
        else:
            yield AIMessageChunk(item or "核对完毕。")


def execute(s, r, saver):
    run = s.jobs.get_run(r)
    return execute_run(r, run["generation"], services=s, checkpointer=saver)


def test_g01_real_0080_upgrade_and_guard(_test_database_admin, tmp_path):
    from knowledgeops_agent.coding_bridge.service import validate
    from knowledgeops_agent.persistence.files import FileStore
    from knowledgeops_agent.research.contracts import SaveResearchCommit
    from knowledgeops_agent.research.plan_mode import planning
    from knowledgeops_agent.research.service import ResearchConflict

    cfg = Config("alembic.ini")
    data = json.loads(Path("tests/fixtures/research_30e10c7_0078.json").read_text())
    for k, v in data["files"].items():
        path = tmp_path / k
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(v)
    with _test_database_admin[1].connect() as conn, conn.begin() as tx:
        schema = "old_" + uuid4().hex
        conn.execute(text(f"create schema {schema}"))
        conn.execute(text(f"set local search_path to {schema}"))
        cfg.attributes["connection"] = conn
        command.upgrade(cfg, "0078")
        conn.execute(text("SET CONSTRAINTS ALL DEFERRED"))
        for t, rows in data.items():
            if t in ("files", "snapshot"):
                continue
            for row in rows:
                if t == "conversations":
                    row["latest_snapshot_id"] = None
                conn.execute(
                    text(
                        f"insert into {t} select * from jsonb_populate_record(null::{t},cast(:d as jsonb))"
                    ),
                    dict(d=json.dumps(row)),
                )
        conn.execute(text("SET CONSTRAINTS ALL IMMEDIATE"))
        command.upgrade(cfg, "0080")
        conn.execute(
            text("""insert into coding_delegations(id,task_id,branch_id,series_id,repo_role,agent_kind,
        source_revision_id,source_control_version,goal,status,created_at,updated_at)
        select 'old',b.task_id,b.id,s.id,'candidate','codex',b.head_revision_id,t.control_version,'实现候选','awaiting_approval',now(),now()
        from research_experiment_series s join research_branches b on b.id=s.branch_id join research_tasks t on t.id=b.task_id""")
        )
        sessions = sessionmaker(
            conn,
            expire_on_commit=False,
            join_transaction_mode="create_savepoint",
            info={"file_store": FileStore(tmp_path)},
        )
        for i in range(2):
            command.upgrade(cfg, "0081")
            with sessions() as s:
                d = s.get(db.CodingDelegation, "old")
                if i == 0:
                    task, branch, series = validate(s, d)
                else:
                    task = s.get(db.ResearchTask, d.task_id)
                    branch = s.get(db.ResearchBranch, d.branch_id)
                    series = s.get(db.ResearchExperimentSeries, d.series_id)
                state = s.get(db.ResearchRevision, branch.head_revision_id).state
                assert not planning(state) and "plan_md" not in state
                assert not d.brief_digest and series.verifier_precheck is None
                assert commits._series_snapshot(series) == data["snapshot"]
                d.source_revision_id = "stale"
                with pytest.raises(ResearchConflict):
                    validate(s, d)
                tid, bid = task.id, branch.id
            if not i:
                conn.execute(text("SET CONSTRAINTS ALL DEFERRED"))
                p = commits.preview(sessions, tid, bid)
                commits.save(
                    sessions,
                    tid,
                    bid,
                    SaveResearchCommit(operation_id="base", preview_hash=p["preview_hash"]),
                )
                conn.execute(text("SET CONSTRAINTS ALL IMMEDIATE"))
                for query in [
                    "update coding_delegations set origin='autopilot'",
                    "insert into research_autopilot_sessions(id,task_id,branch_id,grant_id) select 'a',task_id,id,'g' from research_branches",
                    "insert into research_evaluation_runs(id,task_id,branch_id,parent_run_id,source_revision_id) select 'e',task_id,id,'p',head_revision_id from research_branches",
                ]:
                    sp = conn.begin_nested()
                    conn.execute(text(query))
                    with pytest.raises(RuntimeError, match="0081"):
                        command.downgrade(cfg, "0080")
                    sp.rollback()
                command.downgrade(cfg, "0080")
            else:
                assert not commits.working_diff(sessions, tid, bid)["has_changes"]
        tx.rollback()


def test_g02_g03_g05_g19_plan_real_tool_steer_approval(client, services):
    b, t = start(client, auto=True)
    r = t["initial_run_id"]
    assert t["plan_status"] == "planning" and ctl(client, b, "start").status_code == 409
    provider = Script(
        ("update_research_map", {}),
        ("submit_research_plan", PLAN),
        ("submit_research_plan", PLAN),
        None,
    )
    services.gateway.enabled, services.gateway.client = True, provider
    saver = InMemorySaver()
    assert execute(services, r, saver)["status"] == "waiting_input"
    from knowledgeops_agent.app.runs.questions import RunQuestions

    q = RunQuestions(services.jobs)
    first = q.list(r)[0]
    assert first["kind"] == "research_plan"
    services.jobs.recover_on_startup()
    run = services.jobs.get_run(r)
    assert run["status"] == "waiting_input"
    ok(
        client.post(
            f"/api/runs/{r}/steer",
            json=dict(
                content="补充重排实验", expected_generation=run["generation"], request_key="adjust"
            ),
        )
    )
    assert execute(services, r, saver)["status"] == "waiting_input"
    assert {x["status"] for x in q.list(r)} == {"stale", "pending"}
    assert ok(client.get(b + "/autopilot"))["plan_status"] == "planning"
    last = next(x for x in q.list(r) if x["status"] == "pending")
    path = f"/api/runs/{r}/questions/{last['id']}/answer"
    body = dict(
        choice="approve_autopilot", expected_revision=last["revision"], operation_id="approve"
    )
    assert ok(client.post(path, json=body)) == ok(client.post(path, json=body))
    assert client.post(path, json={**body, "choice": "revise"}).status_code == 409
    state = ok(client.get(b))["head"]["state"]
    assert (
        state["phase"] == "investigation"
        and state["plan_version"] == 1
        and state["plan_md"] == PLAN["plan_md"]
    )
    for key in ("goal", "scope", "constraints", "acceptance_criteria"):
        assert state["brief"][key] == PLAN[key]
    view = ok(client.get(b + "/autopilot"))
    assert view["active_session"]["current_run_id"] == r and view["required_progress"] == dict(
        done=0, total=2, blocked=0
    )
    assert len(ok(client.get(b + "/map"))["nodes"]) == 3
    from types import SimpleNamespace

    from knowledgeops_agent.research.execution import background
    from knowledgeops_agent.research.plan_mode import guard

    with pytest.raises(PermissionError, match="修订"):
        guard(
            SimpleNamespace(jobs=services.jobs, root_id=r, run_id=r),
            dict(name="update_research_docs", args={"plan_md": "改计划"}),
        )
    assert execute(services, r, saver)["status"] == "completed"
    with services.sessions() as s:
        root = s.get(db.Run, r)
        s.get(db.Conversation, root.conversation_id).user_sequence = 5
        assert background(s, root.input_data["research"])["plan_md"] == PLAN["plan_md"]
        packets = [
            x.request_snapshot
            for x in s.scalars(select(db.ModelStep).where(db.ModelStep.run_id == r))
        ]
    assert len(packets) >= 4
    assert len({json.dumps([p["tools"], p["messages"][0]], sort_keys=True) for p in packets}) == 1
    assert "submit_research_plan" in str(packets[0]["tools"])
    assert any(
        isinstance(m, ToolMessage) and "计划模式" in str(m.content) and m.status == "error"
        for m in provider.requests[1]
    )
    assert all(k not in str(provider.requests) and k not in str(packets) for k in HIDDEN)
    assert "models_remaining" not in str(packets) and "tools_remaining" not in str(packets)


def test_g02_gate_matrix(client, services):
    from types import SimpleNamespace

    from knowledgeops_agent.harness.runtime.control import RuntimeControlMiddleware
    from knowledgeops_agent.research.plan_mode import READ_ONLY, guard

    b, t = start(client, auto=True)
    r = t["initial_run_id"]
    assert services.jobs.claim("w", run_id=r, generation=1)
    context = SimpleNamespace(
        root_id=r,
        run_id=r,
        worker_id="w",
        jobs=services.jobs,
        gateway=services.gateway,
        resources=None,
    )
    for name in READ_ONLY:
        guard(context, {"name": name})
    middleware = RuntimeControlMiddleware()
    for key in "set_research_focus update_research_map update_research_docs submit_research_delivery create_experiment_series propose_experiment_run promote_experiment_export propose_coding_delegation request_external_download propose_research_knowledge_draft batch_search_web submit_search_plan record_autopilot_blocker delegate_research".split():
        assert key not in READ_ONLY
        request = SimpleNamespace(
            runtime=SimpleNamespace(context=context),
            state={},
            tool_call=dict(name=key, args={}, id=key),
        )
        result = middleware.wrap_tool_call(request, lambda _: pytest.fail("越权到达工具"))
        assert (
            result.status == "error"
            and "计划模式" in result.content
            and "submit_research_plan" in result.content
        )
    assert {
        "ask_clarification",
        "list_knowledge",
        "read_source",
        "submit_research_plan",
        "read_research_map",
    } <= READ_ONLY


@pytest.mark.parametrize("mode", ["skip", "plan"])
def test_g04_skip_docs_zip(client, mode):
    b, t = start(client, mode)
    if mode == "plan":
        ok(ctl(client, b, "skip_plan"))

    def plan():
        z = zipfile.ZipFile(
            io.BytesIO(client.get(b + "/branches/" + t["main_branch_id"] + "/export").content)
        )
        return [z.read(n).decode() for n in z.namelist() if n.split("/")[-1] == "PLAN.md"]

    assert not plan()
    old = ok(client.get(b))
    assert old["head"]["state"]["phase"] == "investigation"
    for i in (1, 2):
        doc = "人工修订" * 2200 + str(i)
        result = ok(
            client.post(
                b + "/docs",
                json=dict(
                    operation_id=str(i),
                    expected_revision_id=old["head"]["id"],
                    expected_control_version=old["control_version"],
                    plan_md=doc,
                ),
            )
        )
        assert result["head"]["state"]["plan_version"] == i and plan() == [doc]
        old = result


def test_g20_g21_contract_settings_and_kill_switch(client, services):
    cfg = ok(client.get(SETTINGS))
    assert set(cfg) == set(
        "revision checkpoint_profile checkpoint_steps_map hard_step_cap max_eval_rejections default_auto_external_coding default_external_agent verifier_precheck_enabled updated_at".split()
    )
    assert (
        cfg["checkpoint_steps_map"] == dict(standard=200, extended=500, off=None)
        and cfg["hard_step_cap"] == 1000
    )
    body = dict(operation_id="setting", expected_revision=cfg["revision"], max_eval_rejections=3)
    assert client.patch(SETTINGS, json={**body, "max_eval_rejections": "2"}).status_code == 422
    assert ok(client.patch(SETTINGS, json=body))["revision"] == 2
    assert ok(client.patch(SETTINGS, json=body))["revision"] == 2
    assert client.patch(SETTINGS, json={**body, "operation_id": "stale"}).status_code == 409
    services.settings.research_autopilot_enabled = False
    b, t = start(client)
    assert t["plan_status"] == "legacy"
    assert ctl(client, b, "start").json()["code"] == "autopilot_disabled"
    view = ok(client.get(b + "/autopilot"))
    assert set(view) == set(
        "plan_status plan_version plan_md_present plan_meta active_session required_progress recent_evaluations feature_enabled".split()
    )
    assert not view["feature_enabled"]
    assert ok(client.get(b + "/evaluations")) == []
    paths = client.app.openapi()["paths"]
    for suffix in (
        "/autopilot",
        "/autopilot/control",
        "/autopilot/decisions/{decision_id}/resolve",
        "/evaluations",
        "/experiment-series/{series_id}/precheck-verifier",
        "/docs",
    ):
        route = paths["/api/research-tasks/{task_id}" + suffix]
        for method in route.values():
            assert (
                method["responses"]["200"]["content"]["application/json"]["schema"].get("$ref")
                or suffix == "/evaluations"
            )
