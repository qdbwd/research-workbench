"""EXEC-38 研发预算、草稿与实验输入边界。"""

import pytest
from test_research_execution import client as research_client
from test_research_execution import create_task, submit
from test_research_execution import services as research_services
from test_research_experiments import action, draft, lock, propose, setup_branch

from knowledgeops_agent.research import contracts

client = research_client
services = research_services
PLAN = {
    key: key + " with a controlled data sample"
    for key in (
        "hypothesis",
        "baseline_plan",
        "controlled_variables",
        "data_validity",
        "verifier_checks",
    )
}
DEFAULT = dict(model_requests=100, tool_calls=240, searches=40, active_seconds=3600)


def test_b02_removed(client, services):
    _, task = create_task(client)
    path = "/api/research-tasks/" + task["id"]
    assert (
        client.get(path + "/autonomy").status_code
        == client.post(path + "/autonomy").status_code
        == 404
    )
    view = client.get(path)
    assert view.is_success and "autonomy" not in view.json()["workbench"]


def test_b03_defaults(client, services):
    chat, _ = create_task(client)
    run = submit(client, chat)
    assert run["budgets"] == DEFAULT
    url = f"/api/conversations/{chat}/messages"
    body = dict(content="next", request_key="new", budgets={"model_requests": 15})
    explicit = client.post(url, json=body).json()
    assert explicit["budgets"] == {**DEFAULT, "model_requests": 15}
    assert client.post(url, json=body).json()["id"] == explicit["id"]
    body["budgets"]["model_requests"] = 16
    assert client.post(url, json=body).status_code == 409


def test_b06_design():
    schema = contracts.ExperimentDesignPlan
    assert schema(**{k: " " + v + " " for k, v in PLAN.items()}).model_dump() == PLAN
    for key in PLAN:
        for value in ("   ", "x" * 9, "x" * 1501, None):
            with pytest.raises(ValueError):
                schema(**{**PLAN, key: value})
        with pytest.raises(ValueError):
            schema(**{k: v for k, v in PLAN.items() if k != key})
    with pytest.raises(ValueError):
        schema(**PLAN, extra="extra")


def test_b10_b11_lifecycle(client, services, tmp_path):
    _, chat, base, node = setup_branch(client, services, tmp_path)
    series = draft(services, chat, node)
    sid = series["id"]
    url = base + "/experiment-series/" + sid
    op = dict(
        operation_id="edit", expected_control_version=client.get(base).json()["control_version"]
    )
    for script in ("from code import experiment", "import experiment", "def broken("):
        assert client.patch(url, json={**op, "verifier_script": script}).status_code == 400
    patch = dict(
        **op,
        design_plan=PLAN,
        metric_spec=dict(primary_metric="new", direction="minimize"),
        verifier_script="print(42)",
    )
    changed = client.patch(url, json=patch)
    assert changed.is_success, changed.text
    assert changed.json() == client.patch(url, json=patch).json()
    assert changed.json()["verifier_sha256"] != series["verifier_sha256"]
    assert changed.json()["metric_spec"]["primary_metric"] == "new"
    assert lock(client, base, sid)["design_plan"] == PLAN
    assert client.patch(url, json={**patch, "operation_id": "locked"}).status_code == 409
    assert client.request("DELETE", url, json=op).status_code == 409
    for i, script in enumerate(("import verifier", "from judge import verifier", "def broken(")):
        with pytest.raises(ValueError):
            propose(services, chat, sid, script=script, call=f"bad-{i}")
    eid = propose(services, chat, sid)["id"]
    assert client.post(url + "/archive", json=op).status_code == 409
    action(client, base, eid, "cancel")
    assert client.post(url + "/archive", json=op).json()["status"] == "archived"
    from knowledgeops_agent.research.service import ResearchConflict

    with pytest.raises(ResearchConflict):
        propose(services, chat, sid, call="after-archive")
    assert client.post(url + "/lock", json=op).status_code == 409
    assert client.request("DELETE", url, json=op).status_code == 409
    assert client.get(url).json()["leaderboard"][0]["id"] == eid
    assert client.patch(url, json={**patch, "operation_id": "archived"}).status_code == 409
    assert (
        client.post(url + "/auto-loop", json=dict(operation_id="again", action="start")).status_code
        == 409
    )
    assert (
        client.post(
            base + "/experiments/" + eid, json=dict(operation_id="copy", action="reproduce")
        ).status_code
        == 409
    )
    empty = draft(services, chat, node, call="empty")["id"]
    target = base + "/experiment-series/" + empty
    assert client.request("DELETE", target, json=op).json() == {"deleted": True, "series_id": empty}
    assert client.get(target).status_code == 404


def test_b03_start_normal_and_legacy_retry(client, services):
    from knowledgeops_agent.persistence.models import Run

    cid = client.post("/api/conversations", json={"title": "ordinary"}).json()["id"]
    plain = dict(model_requests=40, tool_calls=80, searches=20, active_seconds=1200)
    assert submit(client, cid, "normal")["budgets"] == plain
    deep = client.post(
        f"/api/conversations/{cid}/messages",
        json=dict(content="search", request_key="deep", deep_search=True),
    )
    assert deep.json()["budgets"] == {**plain, "searches": 40}
    chat = client.post("/api/conversations", json={"title": "research"}).json()["id"]
    started = client.post(
        f"/api/conversations/{chat}/research-task",
        json=dict(operation_id="go", goal="测试首轮", auto_run=True),
    )
    assert started.json()["initial_run"]["budgets"] == DEFAULT
    run = submit(client, chat, "legacy")
    with services.sessions.begin() as session:
        session.get(Run, run["id"]).submission_fingerprint = None
    assert submit(client, chat, "legacy")["id"] == run["id"]
    assert (
        client.post(
            f"/api/conversations/{chat}/messages",
            json=dict(
                content="请根据简报开始调查", request_key="legacy", budgets=dict(tool_calls=80)
            ),
        ).status_code
        == 409
    )
    body = dict(content="next", request_key="explicit", budgets=plain)
    assert client.post(f"/api/conversations/{chat}/messages", json=body).json()["budgets"] == plain
    del body["budgets"]
    assert client.post(f"/api/conversations/{chat}/messages", json=body).status_code == 409


def test_b10_static_imports():
    from knowledgeops_agent.research.experiment_assets import preflight

    for verifier, module in [(True, "code.experiment"), (False, "judge.verifier")]:
        for template in (
            "import {}",
            "from {} import score",
            "importlib.import_module('{}')",
            "__import__('{}')",
        ):
            with pytest.raises(ValueError, match="第 2 行"):
                preflight("import json\n" + template.format(module), verifier=verifier)
        preflight("from pathlib import Path", verifier=verifier)


def test_b02_old_policy_frozen_and_current(services):
    import copy

    from knowledgeops_agent.harness.tools.catalog import tool_options
    from knowledgeops_agent.harness.tools.policy import ToolPolicyService, baseline_policy
    from knowledgeops_agent.persistence.models import ToolPolicy, ToolPolicyRevision

    old = baseline_policy()
    old["revision"] = 1
    retired = "builtin:continue_research"
    old["enabled"][retired] = True
    with services.sessions.begin() as session:
        session.add(ToolPolicy(id="default", revision=1, content=old))
        session.flush()
        session.add(ToolPolicyRevision(policy_id="default", revision=1, content=old))
    service = ToolPolicyService(services.sessions)
    current = service.get()
    assert retired not in current["enabled"] and retired not in {t["id"] for t in tool_options()}
    assert service.allowed_ids(old, is_root=True) == service.allowed_ids(current, is_root=True)
    assert retired not in service.allowed_ids(old, is_root=True)
    changed = copy.deepcopy(current)
    changed["enabled"]["builtin:read_source"] = False
    with pytest.raises(PermissionError):
        service.allowed_ids(changed, is_root=True)
    with pytest.raises(ValueError):
        service.update(expected_revision=1, enabled={retired: True})


def test_b09_initial_template_and_custom_untouched(services):
    from knowledgeops_agent.persistence.models import ResearchMethodSettings, utcnow
    from knowledgeops_agent.research.methods import (
        EXPERIMENT_GUIDANCE,
        RESEARCH_DUTIES,
        deployment_bundle,
        settings_view,
    )

    template = deployment_bundle()["methods"]
    old = {**template, "validation": template["validation"].split("\n\n六要素科学实验协议")[0]}
    assert "continue_research" not in RESEARCH_DUTIES
    with services.sessions.begin() as session:
        row = ResearchMethodSettings(id="default", revision=1, methods=old, updated_at=utcnow())
        session.add(row)
        session.flush()
        for text in (
            settings_view(session)["methods"]["validation"],
            template["validation"],
            EXPERIMENT_GUIDANCE,
        ):
            assert all(
                key in text
                for key in (
                    "Baseline-First",
                    "单变量",
                    "parent_experiment_id",
                    "judge_input/",
                    "design_plan",
                    "反向护栏",
                )
            )
        assert row.methods == old
        row.methods = {**old, "validation": "团队自己的方法"}
        assert settings_view(session)["methods"] == row.methods


def test_b06_b10_creation_gate(client, services, tmp_path):
    from test_research_experiment_api import _tool_call

    from knowledgeops_agent.research.tools import create_experiment_series

    _, chat, base, node = setup_branch(client, services, tmp_path)
    spec = dict(
        target_node_id=node,
        title="框架",
        goal="比较",
        metric_spec=dict(primary_metric="score", direction="maximize"),
    )
    assert (
        "design_plan" in create_experiment_series.tool_call_schema.model_json_schema()["required"]
    )
    for i, script in enumerate(("def broken(", "import experiment", "from code import experiment")):
        with pytest.raises(ValueError, match="第 1 行"):
            _tool_call(
                services,
                chat,
                "create_experiment_series",
                str(i),
                **spec,
                design_plan=PLAN,
                verifier_script=script,
            )
    assert client.get(base + "/experiment-series").json() == []


@pytest.fixture
def editable(client, services, tmp_path):
    _, chat, base, node = setup_branch(client, services, tmp_path)
    series = draft(
        services,
        chat,
        node,
        inputs=[
            {"name": "a.txt", "kind": "inline_text", "content": "a"},
            {"name": "b.txt", "kind": "inline_text", "content": "b", "visibility": "verifier_only"},
        ],
    )
    url = base + "/experiment-series/" + series["id"]
    op = dict(
        operation_id="first", expected_control_version=client.get(base).json()["control_version"]
    )
    return chat, base, series, url, op


def test_r01_visibility_patch_and_dispatch(client, services, editable, tmp_path):
    import json

    from knowledgeops_agent.persistence import models as db
    from knowledgeops_agent.research.experiment_assets import request_for
    from knowledgeops_agent.research.runners import _payload
    from sandbox.server import prepare

    chat, base, series, url, op = editable
    sid = series["id"]
    changes = {"a.txt": "verifier_only", "b.txt": "shared"}
    patch = {**op, "input_visibilities": changes}
    changed = client.patch(url, json=patch)
    assert changed.status_code == 200, changed.text
    expected = [{**item, "visibility": changes[item["name"]]} for item in series["input_manifest"]]
    assert changed.json()["input_manifest"] == expected
    assert client.patch(url, json=patch).json() == changed.json()
    assert (
        client.patch(url, json={**patch, "input_visibilities": {"a.txt": "shared"}}).status_code
        == 409
    )
    for invalid in ({}, {"missing.txt": "shared", "a.txt": "shared"}):
        assert (
            client.patch(
                url, json={**op, "operation_id": "bad", "input_visibilities": invalid}
            ).status_code
            == 400
        )
    assert lock(client, base, sid)["input_manifest"] == expected
    assert client.patch(url, json={**patch, "operation_id": "locked"}).status_code == 409
    eid = propose(services, chat, sid)["id"]
    with services.sessions() as session:
        req = request_for(
            session,
            session.get(db.ResearchExperimentSeries, sid),
            session.get(db.ResearchExperiment, eid),
        )
    root = tmp_path / "packet"
    root.mkdir()
    prepare(root, json.loads(_payload(req)))
    assert (root / "judge_input/a.txt").read_text() == "a"
    assert (root / "input/b.txt").read_text() == "b"
    assert "a.txt" not in (root / "input/manifest.json").read_text()
    action(client, base, eid, "cancel")
    assert client.post(url + "/archive", json=op).is_success
    assert client.patch(url, json={**patch, "operation_id": "archived"}).status_code == 409


def test_r02_live_usage_and_unavailable_ledger(client, services, editable, monkeypatch):
    from sqlalchemy.exc import SQLAlchemyError

    from knowledgeops_agent.persistence import models as db

    chat, base, series, url, op = editable
    assert client.get(url).json()["auto_loop_usage"] is None
    lock(client, base, series["id"])
    start = client.post(
        url + "/auto-loop", json={"action": "start", "operation_id": "start"}
    ).json()
    assert start["auto_loop_usage"] == dict(model_requests=0, tool_calls=0, active_seconds=0)
    cfg = start["auto_loop_config"]
    rid, key = cfg["pending_run_id"], cfg["budget_root_id"]
    ledger = services.gateway.ledger
    res = ledger.reserve(key, rid, "agent", [], root_limit=48)
    ledger.finish(res, error="offline")
    with services.sessions.begin() as session:
        row = session.get(db.Run, rid)
        row.tool_calls, row.active_ms = 2, 1050
        for origin, root in [("automatic", key), ("human", key), ("automatic", "exp-loop:other")]:
            identity = db.new_id()
            session.add(
                db.Run(
                    id=identity,
                    root_id=identity,
                    checkpoint_id=identity,
                    task="已完成",
                    conversation_id=chat,
                    origin=origin,
                    status="completed",
                    finished_at=db.utcnow(),
                    input_data={"research": {"experiment_budget_root_id": root}},
                    tool_calls=3,
                    active_ms=450,
                    budgets=row.budgets,
                )
            )

    def check(model):
        for response in (client.get(url), client.get(base + "/experiment-series")):
            assert response.status_code == 200, response.text
            data = response.json()
            assert (data if isinstance(data, dict) else data[0])["auto_loop_usage"] == dict(
                model_requests=model, tool_calls=5, active_seconds=2
            )

    check(1)
    with monkeypatch.context() as ctx:
        ctx.setattr(services.jobs, "experiment_ledger", None)
        check(None)
    schemas = client.app.openapi()["components"]["schemas"]
    for model in ("ExperimentSeriesView", "ExperimentSeriesDetailView"):
        assert "AutoLoopUsageView" in str(schemas[model]["properties"]["auto_loop_usage"])
    assert set(schemas["AutoLoopUsageView"]["properties"]) == {
        "model_requests",
        "tool_calls",
        "active_seconds",
    }
    for error in (OSError(), SQLAlchemyError()):
        with monkeypatch.context() as ctx:

            def offline(*args, error=error, **kwargs):
                raise error

            ctx.setattr(ledger, "summary", offline)
            check(None)
    stopped = client.post(url + "/auto-loop", json={"operation_id": "stop", "action": "stop"})
    assert stopped.json()["auto_loop_usage"]["model_requests"] == 1
    assert client.post(url + "/archive", json=op).json()["auto_loop_usage"]["model_requests"] == 1


def test_r03_pending_loop_locks_ancestors_only(client, services, tmp_path):
    from test_research_experiment_map import _command, _create_node, _locked_series
    from test_research_experiment_repair_lifecycle import _start
    from test_research_experiments import enable_sandbox
    from test_research_map import update_node

    enable_sandbox(services, tmp_path)
    chat, task = create_task(client)
    base = "/api/research-tasks/" + task["id"]
    parent = _create_node(client, base, "parent")
    child = _create_node(client, base, "child", parent["id"])
    other = _create_node(client, base, "sibling", parent["id"])
    sid = _locked_series(client, services, chat, base, child)
    assert _start(client, base, sid)["pending_run_id"]
    url = base + "/experiment-series/" + sid
    assert client.get(url).json()["leaderboard"] == []
    for node in (parent, child):
        change = update_node(
            client, client.get(base).json(), "edit-" + node["id"], {**node, "question": "修改问题"}
        )
        remove = client.post(
            base + "/map",
            json={
                **_command(client, base, "drop-" + node["id"]),
                "operation": {"action": "remove", "node_id": node["id"]},
            },
        )
        for res in (change, remove):
            assert res.status_code == 409 and res.json()["code"] == "experiment_premise_locked"
    assert update_node(
        client, client.get(base).json(), "other", {**other, "criteria": "换一种方法"}
    ).is_success
    assert client.post(
        url + "/auto-loop", json={"operation_id": "stop", "action": "stop"}
    ).is_success
    assert update_node(
        client, client.get(base).json(), "after", {**child, "criteria": "已释放"}
    ).is_success


def test_r04_legacy_snapshot_no_false_changes(client, services, editable):
    from test_research_commits import _save_snapshot

    from knowledgeops_agent.persistence import models as db

    _, base, series, url, op = editable
    branch = base + "/branches/" + series["branch_id"]
    with services.sessions.begin() as session:
        session.get(db.ResearchExperimentSeries, series["id"]).design_plan = None
    saved = _save_snapshot(client, branch, "legacy")
    # 对齐 0074 实际保存格式，旧快照没有 design_plan 键。
    with services.sessions.begin() as session:
        commit = session.get(db.ResearchCommit, saved["id"])
        [entry] = commit.snapshot["experiment_series"]
        commit.snapshot = {
            **commit.snapshot,
            "experiment_series": [{k: v for k, v in entry.items() if k != "design_plan"}],
        }
    for suffix in ("/working-diff", "/commit-preview"):
        assert client.get(branch + suffix).json()["has_changes"] is False
    assert client.patch(url, json={**op, "design_plan": PLAN}).is_success
    preview = client.get(branch + "/commit-preview").json()
    assert preview["snapshot"]["experiment_series"][0]["design_plan"] == PLAN
    assert preview["has_changes"] and client.get(branch + "/working-diff").json()["has_changes"]


def test_r05_deleted_event(client, services, editable):
    from sqlalchemy import select

    from knowledgeops_agent.persistence.models import ConversationEvent

    chat, _, series, url, op = editable
    assert client.request("DELETE", url, json=op).is_success
    with services.sessions() as session:
        events = list(
            session.scalars(
                select(ConversationEvent)
                .where(
                    ConversationEvent.conversation_id == chat,
                    ConversationEvent.kind == "research_experiment_updated",
                )
                .order_by(ConversationEvent.sequence)
            )
        )
        assert events[-1].data["series_id"] == series["id"]
        assert events[-1].data["status"] == "deleted"


def test_r06_partial_defaults_without_submission_fingerprint(client, services):
    from knowledgeops_agent.persistence.models import Run

    chat, _ = create_task(client)
    path = f"/api/conversations/{chat}/messages"
    for key, budget, expected in [
        ("legacy", dict(model_requests=40, tool_calls=80, searches=20, active_seconds=1200), 202),
        ("partial", dict(model_requests=40), 409),
    ]:
        params = dict(request_key=key, content="继续")
        first = client.post(path, json={**params, "budgets": budget}).json()
        with services.sessions.begin() as session:
            session.get(Run, first["id"]).submission_fingerprint = None
        assert client.post(path, json={**params, "budgets": budget}).json()["id"] == first["id"]
        replay = client.post(path, json=params)
        assert replay.status_code == expected
        if expected == 202:
            assert replay.json()["id"] == first["id"]
        else:
            with pytest.raises(ValueError, match="idempotency"):
                services.jobs.enqueue(chat, "继续", request_key=key, budgets=None)


def test_r08_metadata_receipt_after_verifier_gc(client, services, editable):
    from datetime import timedelta

    from knowledgeops_agent.app.lifecycle.installed_content import collect_installations
    from knowledgeops_agent.app.runs.control import lock_control
    from knowledgeops_agent.persistence import models as db

    _, _, series, url, op = editable
    patch = {**op, "title": "只改标题"}
    response = client.patch(url, json=patch)
    assert response.is_success and client.patch(url, json=patch).json() == response.json()
    with services.sessions() as session:
        old = (
            session.info["file_store"].root
            / session.get(db.ResearchExperimentSeries, series["id"]).verifier_key
        )
    assert old.is_file()
    assert client.patch(
        url, json={**op, "operation_id": "replace", "verifier_script": "print(42)"}
    ).is_success
    with services.sessions.begin() as session:
        lock_control(session)
        collect_installations(
            session, session.info["file_store"].root, now=db.utcnow() + timedelta(days=2)
        )
    assert not old.exists()
    assert client.patch(url, json=patch).status_code == 409
    assert client.get(url).json()["verifier_script"] == "print(42)"


def test_r08_delete_receipt(client, editable):
    _, _, series, url, op = editable
    for _ in range(2):
        response = client.request("DELETE", url, json=op)
        assert response.status_code == 200
        assert response.json() == {"deleted": True, "series_id": series["id"]}
    assert client.get(url).status_code == 404


@pytest.fixture
def grant_pair(client, services, editable):
    from contextlib import nullcontext
    from datetime import timedelta

    from langgraph.checkpoint.memory import InMemorySaver
    from test_research_experiment_repair_lifecycle import _start

    from knowledgeops_agent.app.lifecycle.details import RunDetailCleaner
    from knowledgeops_agent.persistence import models as db

    chat, base, series, url, _ = editable
    sid = series["id"]
    lock(client, base, sid)
    cfg = _start(client, base, sid)
    key, first = cfg["budget_root_id"], cfg["pending_run_id"]
    assert client.post(
        url + "/auto-loop", json={"operation_id": "stop", "action": "stop"}
    ).is_success
    second = db.new_id()
    with services.sessions.begin() as session:
        orig = session.get(db.Run, first)
        assert orig.status == "cancelled"
        past = db.utcnow() - timedelta(days=2)
        orig.details_expires_at = orig.finished_at = past
        session.add(
            db.Run(
                id=second,
                root_id=second,
                checkpoint_id=second,
                origin="automatic",
                status="completed",
                task="实验第二轮",
                input_data=orig.input_data,
                budgets=orig.budgets,
                conversation_id=chat,
                finished_at=past,
                details_expires_at=past,
            )
        )
    ledger = services.gateway.ledger
    cleaner = RunDetailCleaner(
        services.sessions, ledger, lambda: nullcontext(InMemorySaver()), batch_size=1
    )
    return cleaner, ledger, key, first, second, chat


def test_r07_pending_blocks_current_and_conversation_only(grant_pair, services):
    from knowledgeops_agent.app.lifecycle.conversations import ConversationCleaner

    cleaner, ledger, key, first, second, chat = grant_pair
    conv = ConversationCleaner(cleaner, services.jobs)
    reservation = ledger.reserve(key, first, "agent", [], root_limit=48)
    blocker = f"model_request:{reservation}:unknown"
    assert blocker in cleaner.preview(first)["blockers"]
    assert cleaner.preview(second)["eligible"]
    preview = conv.preview(chat)
    assert blocker in preview["blockers"]
    with pytest.raises(ValueError):
        conv.admit(chat, expected_version=preview["version"])
    with pytest.raises(ValueError):
        cleaner.admit(first)
    ledger.finish(reservation, error="offline")
    assert blocker not in conv.preview(chat)["blockers"]
    with services.sessions() as session:
        eligibility = cleaner.eligibility

        def settled(rid):
            return eligibility._dependencies(session, eligibility._root(session, rid))[1]

        assert settled(first) == ledger.settled_root_at(key)
        assert settled(second) < settled(first)


def test_r07_batched_cleanup_shared_grant(grant_pair):
    from test_lifecycle_details import drain

    from knowledgeops_agent.harness.models.gateway import ModelCallFailed

    cleaner, ledger, key, first, second, _ = grant_pair
    for i in range(2):
        rid, _ = ledger.reserve_call(
            key, first, "agent", [], call_id=str(i), input_hash="x", root_limit=48
        )
        ledger.finish(rid, error="offline")
    pending = ledger.reserve(key, second, "agent", [], root_limit=48)
    assert drain(cleaner, cleaner.admit(first)["id"])["phase"] == "retained_data"
    assert [row["id"] for row in ledger.records(root_id=key)] == [pending]
    assert ledger.linked_record(first, "0") is None
    ledger.finish(pending, error="offline")
    last = ledger.reserve(key, second, "agent", [], root_limit=48)
    ledger.finish(last, error="offline")
    assert drain(cleaner, cleaner.admit(second)["id"])["phase"] == "retained_data"
    assert not ledger.records(root_id=key)
    assert ledger.summary(key) == {"root_used": 4, "root_limit": 48}
    with pytest.raises(ModelCallFailed, match="expired"):
        ledger.reserve(key, second, "agent", [], root_limit=48)


def test_r07_active_grant_stays_open_after_detail_expiry(grant_pair, services, editable, client):
    from test_lifecycle_details import drain

    from knowledgeops_agent.persistence import models as db

    cleaner, ledger, key, first, second, _ = grant_pair
    _, _, series, url, _ = editable
    with services.sessions.begin() as session:
        # 模拟本轮代理已交卷、沙箱尚未派生下一轮的窗口。
        row = session.get(db.ResearchExperimentSeries, series["id"])
        row.auto_loop_config = {**row.auto_loop_config, "enabled": True, "status": "running"}
        session.get(db.Run, first).tool_calls = 7
    for run_id in (first, second):
        reservation = ledger.reserve(key, run_id, "agent", [], root_limit=48)
        ledger.finish(reservation, error="offline")
        assert drain(cleaner, cleaner.admit(run_id)["id"])["phase"] == "retained_data"
        with services.sessions.begin() as session:
            expired = session.get(db.Run, run_id)
            expired.lifecycle_state, expired.input_data = "expired", {}
    assert client.get(url).json()["auto_loop_usage"]["tool_calls"] == 7
    more = ledger.reserve(key, db.new_id(), "agent", [], root_limit=48)
    ledger.finish(more, error="offline")
    assert ledger.summary(key)["root_used"] == 3
