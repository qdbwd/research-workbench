"""EXEC-12 工具 Patch、可读事件和有界研发成果摘要。"""

from types import SimpleNamespace

import pytest
from fixtures.legacy_reads import legacy_read
from langchain_core.messages import ToolMessage
from test_api_worker import client as _client
from test_api_worker import services as _services
from test_pgvector_retrieval import _publish_doc
from test_research_execution import create_task, submit

from knowledgeops_agent.harness.runtime.control import RuntimeControlMiddleware
from knowledgeops_agent.persistence.models import ResearchDelivery, RunArtifact, new_id
from knowledgeops_agent.research.service import ResearchConflict
from knowledgeops_agent.research.tools import update_research_map

client = _client
services = _services


def _research_context(client, services):
    cid, task = create_task(client)
    run = submit(client, cid)
    assert services.jobs.claim("worker", run_id=run["id"], generation=1)
    context = SimpleNamespace(
        run_id=run["id"], root_id=run["id"], jobs=services.jobs,
        worker_id="worker", gateway=services.gateway, resources=None, tool_catalog=None,
    )
    return cid, task, run, context


def test_screenshot_only_and_published_document_only_are_outputs(client, services):
    jobs = services.jobs
    cid = jobs.create_conversation()["id"]
    published = jobs.enqueue(cid, "发布文档", request_key="publish-only")
    assert jobs.claim("publisher", run_id=published["id"], generation=1)
    document = _publish_doc(services, root_id=published["id"], title="核对记录", body="已核对设置。")
    jobs.finish(published["id"], "publisher", outcome={"answer": "已发布。"})
    screenshot = jobs.enqueue(cid, "记录页面", request_key="screenshot-only")
    with services.sessions.begin() as session:
        session.add(RunArtifact(run_id=screenshot["id"], kind="browser_screenshot", content="",
                                content_hash="a" * 64, content_storage_key="fixture.png"))
    turns = client.get(f"/api/conversations/{cid}/snapshot").json()["turns"]
    counts = {turn["id"]: turn["output_counts"] for turn in turns}
    assert counts[published["id"]]["total"] == counts[published["id"]]["published_documents"] == 1
    assert counts[screenshot["id"]]["total"] == counts[screenshot["id"]]["screenshots"] == 1
    summary = client.get(f"/api/runs/{published['id']}/summary").json()
    assert summary["published_documents"] == [{
        "id": document["id"], "title": document["title"], "version_id": document["version_id"],
    }]


def test_existing_map_node_accepts_partial_patch_and_replays(client, services):
    _, task, run, context = _research_context(client, services)
    tool = update_research_map.func
    tool(action="save", reason="新建议", question="渠道连接池有多大？", criteria="核对指标",
         details="保留原有复核细节", required=False,
         runtime=SimpleNamespace(context=context, tool_call_id="create"))
    route = f"/api/research-tasks/{task['id']}/map"
    [previous] = client.get(route).json()["nodes"]
    patch = dict(action="save", reason="更新发现", node_id=previous["id"], status="investigating",
                 conclusion="连接池容量低于预期")
    rt = SimpleNamespace(context=context, tool_call_id="patch")
    changed = tool(**patch, runtime=rt)
    assert tool(**patch, runtime=rt) == changed
    with pytest.raises(ResearchConflict, match="已用于不同的请求"):
        tool(**{**patch, "conclusion": "不相同的请求"}, runtime=rt)
    [current] = client.get(route).json()["nodes"]
    assert {key: current[key] for key in ("question", "criteria", "details", "required")} == {
        "question": "渠道连接池有多大？", "criteria": "核对指标", "details": "保留原有复核细节", "required": False,
    }
    assert current["status"] == "investigating" and current["conclusion"] == "连接池容量低于预期"
    assert changed["revision_id"] == services.jobs.get_run(run["id"])["input"]["research"]["research_revision_id"]
    with pytest.raises(ValueError, match="question"):
        tool(action="save", reason="缺少具体问题", criteria="标准可选",
             runtime=SimpleNamespace(context=context, tool_call_id="incomplete"))


def test_map_tool_normalizes_placeholders_and_uses_update_reason_when_resolving(client, services):
    cid, task, run, context = _research_context(client, services)
    tool = update_research_map.func
    top_level = dict(action="save", node_id="", parent_id=" NoNe ", reason="登记待核对项",
                     question="渠道连接池是否不足？", criteria="核对固定样本")
    assert update_research_map.tool_call_schema.model_validate(top_level).node_id is None
    tool(**top_level, runtime=SimpleNamespace(context=context, tool_call_id="create"))
    route = f"/api/research-tasks/{task['id']}/map"
    [root] = client.get(route).json()["nodes"]
    assert root["parent_id"] is None
    source = services.sources.import_text("固定证据", "实测连接池不足。", conversation_id=cid)
    observed = legacy_read(services.sources, source["segments"][0]["id"], root_id=run["id"])
    tool(action="save", node_id=root["id"], reason="  已核对生产指标  ", node_reason=" ",
         status="resolved", conclusion="连接池确实不足。", evidence_ids=[observed["id"]],
         runtime=SimpleNamespace(context=context, tool_call_id="resolve"))
    [node] = client.get(route).json()["nodes"]
    assert node["reason"] == "已核对生产指标"
    tool(action="save", node_id=" NuLl ", parent_id="", reason="新建第二项",
         question="补足容量后是否有效？", criteria="比较两次观测结果",
         runtime=SimpleNamespace(context=context, tool_call_id="second"))
    assert all(item["parent_id"] is None for item in client.get(route).json()["nodes"])
    with pytest.raises(ValueError, match="必须提供 node_id"):
        tool(action="remove", node_id="none", reason="检查误传删除参数",
             runtime=SimpleNamespace(context=context, tool_call_id="remove-placeholder"))


@pytest.mark.parametrize(("field", "missing"), [
    ("conclusion", ""), ("node_reason", " "),
])
def test_resolved_map_error_reports_which_field_is_missing(client, services, field, missing):
    cid, task, run, _ = _research_context(client, services)
    source = services.sources.import_text("固定证据", "实测连接池不足。", conversation_id=cid)
    observed = legacy_read(services.sources, source["segments"][0]["id"], root_id=run["id"])
    values = {"conclusion": "实测连接池不足", "node_reason": "对照生产指标", "evidence_ids": [observed["id"]]}
    values[field] = missing
    values["reason"] = values.pop("node_reason")
    base = f"/api/research-tasks/{task['id']}"
    task = client.get(base).json()
    rejected = client.post(base + "/map", json={
        "operation_id": "check", "expected_control_version": task["control_version"],
        "expected_revision_id": task["head"]["id"], "operation": {"action": "save", "node": {
            "question": "连接池是否不足", "criteria": "核对指标", "status": "resolved", **values,
        }},
    })
    assert rejected.status_code == 409, rejected.text
    detail = rejected.json()["detail"]
    assert field in detail
    assert not any(other in detail for other in ("conclusion", "node_reason", "evidence_ids") if other != field)


def test_tool_events_resolve_visible_titles_and_omit_unknown_id(client, services):
    doc = _publish_doc(services, title="渠道连接池指南", body="连接池信息。")
    cid, task, run, context = _research_context(client, services)
    src = services.sources.import_text("生产 YAML/DDL 快照", "核对存储与索引。", conversation_id=cid)
    tool = update_research_map.func
    tool(action="save", reason="登记研究点", question="渠道连接池瓶颈", criteria="验证指标",
         runtime=SimpleNamespace(context=context, tool_call_id="create"))
    [node] = client.get(f"/api/research-tasks/{task['id']}/map").json()["nodes"]
    calls = [
        ("inspect_material", {"source_id": src["id"]}, "《生产 YAML/DDL 快照》"),
        ("read_source", {"segment_id": src["segments"][0]["id"]}, "《生产 YAML/DDL 快照》"),
        ("read_knowledge", {"document_id": doc["id"]}, "《渠道连接池指南》"),
        ("read_research_map", {"node_id": node["id"]}, "《渠道连接池瓶颈》"),
        ("update_research_map", {"node_id": node["id"]}, "《渠道连接池瓶颈》"),
        ("inspect_material", {"source_id": new_id()}, None),
    ]
    middleware = RuntimeControlMiddleware()
    for i, (name, args, _) in enumerate(calls):
        key = f"asset-{i}"
        request = SimpleNamespace(runtime=SimpleNamespace(context=context), state={},
                                  tool_call={"id": key, "name": name, "args": args})
        middleware.wrap_tool_call(request, lambda call: ToolMessage(content="有效输出", tool_call_id=call.tool_call["id"]))
    started = [event["data"] for event in services.jobs.events(run["id"]) if event["kind"] == "tool_started"]
    assert [step.get("summary") for step in started] == [expected for _, _, expected in calls]


@pytest.mark.parametrize(("diagnosis", "excerpt"), [
    ("  渠道\n瓶颈  ", "渠道\n瓶颈"),
    ("核" * 270, "核" * 259 + "…"),
], ids=["short", "truncated"])
def test_run_summary_projects_only_bounded_diagnosis(client, services, diagnosis, excerpt):
    cid, task = create_task(client)
    run = submit(client, cid)
    identifier = new_id()
    with services.sessions.begin() as session:
        session.add(ResearchDelivery(
            id=identifier, branch_id=task["main_branch_id"], submit_run_id=run["id"], status="submitted",
            source_revision_id=run["input"]["research"]["research_revision_id"],
            content={"title": "本次结果", "diagnosis": diagnosis, "recommendations": "不在摘要中展开"},
        ))
    response = client.get(f"/api/runs/{run['id']}/summary")
    assert response.status_code == 200, response.text
    delivery = response.json()["research_changes"]["delivery"]
    assert delivery["diagnosis_excerpt"] == excerpt and len(delivery["diagnosis_excerpt"]) <= 260
    assert "recommendations" not in delivery and "diagnosis" not in delivery
