"""EXEC-37：用真实隔离库、路由与主图工具核验 OpenAPI、旧界面和研发权限边界。"""

from urllib.parse import quote

import pytest
from fixtures.research_experiment_provider import DESIGN
from test_research_execution import client as research_client
from test_research_execution import create_task, focus_runtime, submit
from test_research_execution import services as research_services

from knowledgeops_agent.app.routes.research import router
from knowledgeops_agent.harness.runtime.agent import LOCAL_TOOLS
from knowledgeops_agent.harness.tools.catalog import (
    feature_tool_ids,
    local_tool_names,
    tool_options,
)
from knowledgeops_agent.harness.tools.policy import ToolPolicyService
from knowledgeops_agent.research import tools
from knowledgeops_agent.research.methods import RESEARCH_DUTIES

client = research_client
services = research_services
PREFIX = "/api/research-tasks/{task_id}"
SERIES = "/experiment-series/{series_id}"
RUN = "/experiments/{attempt_id}"
TOOLS = {
    "create_experiment_series", "propose_experiment_run",
    "read_experiment_series", "read_research_experiment",
}


def test_e14_all_response_models_and_openapi(client):
    expected = {
        ("get", "/experiment-series"): "ExperimentSeriesView",
        ("patch", SERIES): "ExperimentSeriesDetailView",
        ("delete", SERIES): "DeleteExperimentSeriesView",
        ("post", SERIES + "/archive"): "ExperimentSeriesView",
        ("get", SERIES): "ExperimentSeriesDetailView",
        ("post", SERIES + "/lock"): "ExperimentSeriesView",
        ("post", SERIES + "/auto-loop"): "ExperimentSeriesView",
        ("get", "/experiments"): "ExperimentRunListView",
        ("get", RUN): "ExperimentRunDetailView",
        ("post", RUN): "ExperimentRunView",
        ("get", RUN + "/artifacts/{name}"): "ExperimentArtifactView",
        ("get", "/map"): "ResearchMapView",
    }
    spec = client.app.openapi()
    for (method, suffix), model in expected.items():
        path = PREFIX + suffix
        [route] = [r for r in router.routes if r.path == path and method.upper() in r.methods]
        assert route.response_model is not None, path
        operation = spec["paths"][path][method]
        content = operation["responses"]["200"]["content"]
        if model == "ExperimentArtifactView":
            assert route.response_model.__name__ == model
            assert set(content) == {"application/json", "text/plain", "text/csv", "image/png"}
            assert all(row["schema"]["format"] == "binary" for row in content.values())
            continue
        schema = content["application/json"]["schema"]
        if suffix == "/experiment-series":
            assert schema["type"] == "array"
            schema = schema["items"]
        assert schema["$ref"] == f"#/components/schemas/{model}"
    schemas = spec["components"]["schemas"]
    assert schemas["ExperimentRunListView"]["properties"]["items"]["items"]["$ref"].endswith("/ExperimentRunView")
    assert schemas["ExperimentSeriesDetailView"]["properties"]["leaderboard"]["items"]["$ref"].endswith("/ExperimentRunView")
    assert {"branch_id", "series_id", "target_node_id"} == {
        p["name"] for p in spec["paths"][PREFIX + "/experiments"]["get"]["parameters"] if p["in"] == "query"
    }
    assert {"review_verdict", "record_ruled_out", "reject", "acknowledge_stop"} <= set(
        schemas["ExperimentAction"]["properties"]["action"]["enum"]
    )


def _tool_call(services, chat, name, key, **args):
    """运行身份取自主库实际领取者；不把任务号、分支号或角色交给模型指定。"""
    run = services.jobs.enqueue(chat, "对比实验", request_key=key)
    assert services.jobs.claim("focus-worker", run_id=run["id"], generation=run["generation"])
    try:
        return LOCAL_TOOLS[name].func(runtime=focus_runtime(services, run, key), **args)
    finally:
        services.jobs.finish(run["id"], "focus-worker", status="completed")


def test_e14_live_keys_artifact_and_e16_legacy_ui_shape(client, services, tmp_path):
    from test_research_experiments import action, finish, lock, runner_result, setup_branch

    schemas = client.app.openapi()["components"]["schemas"]

    def check(model, data):
        assert set(data) == set(schemas[model]["properties"]), model

    sent, chat, base, node = setup_branch(client, services, tmp_path)
    draft = _tool_call(
        services, chat, "create_experiment_series", "create", target_node_id=node,
        design_plan=DESIGN, title="候选策略", goal="固定样本比较",
        verifier_script="import json\nvalue = json.load(open('work/value.json'))\n"
                        "with open('out/metrics.json','w') as f: json.dump({'score':value},f)\n",
        metric_spec={"primary_metric": "score", "direction": "maximize", "seed": 7},
        inputs=[{"name": "固定.txt", "kind": "inline_text", "content": "样本"}],
    )
    sid = draft["id"]
    series_path = base + f"/experiment-series/{sid}"
    locked = lock(client, base, sid)
    check("ExperimentSeriesView", locked)
    [series] = client.get(base + "/experiment-series", params={"target_node_id": node}).json()
    check("ExperimentSeriesView", series)
    assert series["status"] == "locked" and series["id"] == sid
    assert client.get(base + "/experiment-series", params={"target_node_id": "other"}).json() == []
    row = _tool_call(
        services, chat, "propose_experiment_run", "propose",
        series_id=sid, hypothesis_delta="第一轮", experiment_script="value = 1\n",
    )
    eid = row["id"]
    assert row["status"] == "awaiting_approval" and not sent
    check("ExperimentRunView", action(client, base, eid, "approve"))
    assert sent == [eid]
    detail = finish(client, services, base, eid, runner_result())
    check("ExperimentRunDetailView", detail)
    assert detail["experiment_script"] == "value = 1\n"
    response = client.get(base + "/experiments", params={"target_node_id": node, "series_id": sid})
    assert response.status_code == 200, response.text
    collection = response.json()
    check("ExperimentRunListView", collection)
    [item] = collection["items"]
    check("ExperimentRunView", item)
    # 旧 Tab 3 使用 .items/.slice，以及 result 非空时的 .cases.length。
    assert collection["enabled"] and not item["legacy"] and item["id"] == eid
    assert item["result"] is None and len(item["script_sha256"]) == 64
    assert all(isinstance(item[k], str) for k in ("image", "input_sha256", "question", "hypothesis"))
    assert isinstance(item["timeout_seconds"], int) and isinstance(item["case_count"], int)
    assert client.get(base + "/experiments", params={"target_node_id": "other"}).json()["items"] == []
    series = client.get(series_path).json()
    check("ExperimentSeriesDetailView", series)
    assert series["leaderboard"] == [item]
    board = _tool_call(services, chat, "read_experiment_series", "board", series_id=sid)
    read = _tool_call(services, chat, "read_research_experiment", "read", attempt_id=eid)
    assert board["design_plan"] == DESIGN and "ruled_out" in board
    assert board["leaderboard"][0]["id"] == eid and "verifier_script" not in board
    assert read["metrics"] == item["metrics"] and read["stdout_preview"].strip() == "OK"
    assert "experiment_script" not in read and "script_key" not in read
    mapped = client.get(base + "/map").json()
    check("ResearchMapView", mapped)
    [topic] = mapped["nodes"]
    assert "linked_experiments" in topic and topic["experiment_summary"]["total_runs"] == 1
    check("ExperimentSummaryView", topic["experiment_summary"])
    artifact = base + f"/experiments/{eid}/artifacts/"
    download = client.get(artifact + "metrics.json")
    assert download.status_code == 200 and download.json()["score"] == 1
    assert download.headers["content-type"].startswith("application/json")
    assert download.headers["content-disposition"] == "attachment; filename*=UTF-8''metrics.json"
    assert download.headers["x-content-type-options"] == "nosniff"
    assert "sandbox" in download.headers["content-security-policy"]
    for name in ("..", r"..\metrics.json", "x\r\nz.txt", "data.html", "missing.png"):
        # httpx 按正常 URL 规范折叠裸点段；编码点段确保断言命中产物路由。
        segment = "%2E%2E" if name == ".." else quote(name, safe="")
        assert client.get(artifact + segment).status_code in {400, 404}
    # 不允许另一个研发任务或该任务下的模型自行传入已知 ID 越权补读。
    other_chat, other = create_task(client)
    foreign = f"/api/research-tasks/{other['id']}"
    for suffix in (f"/experiment-series/{sid}", f"/experiments/{eid}", f"/experiments/{eid}/artifacts/metrics.json"):
        assert client.get(foreign + suffix).status_code == 404
    for name, params in (("read_experiment_series", {"series_id": sid}), ("read_research_experiment", {"attempt_id": eid})):
        with pytest.raises((KeyError, PermissionError)):
            _tool_call(services, other_chat, name, "cross-" + name, **params)


def test_e14_auto_loop_http_bounds_and_contract(client, services, tmp_path):
    from test_research_experiments import draft, lock, setup_branch

    _, chat, base, node = setup_branch(client, services, tmp_path)
    sid = draft(services, chat, node)["id"]
    path = base + f"/experiment-series/{sid}/auto-loop"
    assert client.post(path, json={"operation_id": "draft", "action": "start"}).status_code == 409
    lock(client, base, sid)
    for key, low, high in (
        ("max_valid_runs", 0, 6), ("max_total_executions", 0, 9),
        ("max_crash_retries_per_step", -1, 3), ("early_stop_no_improve", 0, 4),
    ):
        for value in (low, high):
            response = client.post(path, json={"action": "start", "operation_id": f"{key}-{value}", key: value})
            assert response.status_code == 400, response.text
    properties = client.app.openapi()["components"]["schemas"]["ExperimentSeriesView"]["properties"]
    for choice in ("start", "stop"):
        body = {"operation_id": choice, "action": choice}
        response = client.post(path, json=body)
        assert response.status_code == 200, response.text
        assert set(response.json()) == set(properties)
        assert client.post(path, json=body).json() == response.json()


def test_e15_research_pack_only_main_only_and_frozen_denials(client, services):
    ids = {"builtin:" + name for name in TOOLS}
    assert ids <= set(feature_tool_ids(["research"]))
    assert not ids.intersection(feature_tool_ids(["core", "knowledge", "learning"]))
    assert TOOLS <= LOCAL_TOOLS.keys()
    assert not hasattr(tools, "propose_research_experiment")
    assert "propose_research_experiment" not in LOCAL_TOOLS
    assert "propose_research_experiment" not in {row["name"] for row in tool_options()}
    assert not TOOLS.intersection(local_tool_names({}, is_root=True))
    root = {"research": {"branch_id": "bound"}}
    assert TOOLS <= set(local_tool_names(root, is_root=True))
    assert not TOOLS.intersection(local_tool_names(root, is_root=False, role_tools=list(TOOLS)))
    assert not TOOLS.intersection(row["name"] for row in tool_options(child_only=True))
    readonly = local_tool_names({"research": {"review_only": True}}, is_root=True)
    assert TOOLS.intersection(readonly) == {"read_experiment_series", "read_research_experiment"}
    for name in TOOLS:
        params = LOCAL_TOOLS[name].tool_call_schema.model_json_schema()["properties"]
        assert not {"task_id", "branch_id", "worker_id", "run_id", "runtime", "approve", "auto_loop"}.intersection(params)
    policy = ToolPolicyService(services.sessions)
    original = policy.get()
    assert ids <= policy.allowed_ids(original, is_root=True, include_features=True)
    assert not ids.intersection(policy.allowed_ids(original, is_root=True))
    policy.update(expected_revision=original["revision"], enabled={key: False for key in ids})
    assert not ids.intersection(policy.allowed_ids(original, is_root=True, include_features=True))
    assert "create_experiment_series" in RESEARCH_DUTIES
    guidance = client.get("/api/research-methods/settings").json()["defaults"]["validation"]
    assert all(text in guidance for text in ("随机种子", "只读裁判", "榜单", "traceback"))


def test_e15_plain_and_child_runs_cannot_read_via_forged_binding(client, services):
    chat = client.post("/api/conversations", json={}).json()["id"]
    run = submit(client, chat)
    assert services.jobs.claim("focus-worker", run_id=run["id"], generation=run["generation"])
    runtime = focus_runtime(services, run, "not-research")
    runtime.context.research = {"task_id": "not-from-db", "branch_id": "forged"}
    with pytest.raises(PermissionError):
        tools.read_experiment_series.func("missing", runtime=runtime)
    runtime.context.root_id = "different"
    with pytest.raises(PermissionError):
        tools.read_research_experiment.func("missing", runtime=runtime)
    services.jobs.finish(run["id"], "focus-worker", status="completed")
