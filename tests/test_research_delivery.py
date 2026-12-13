"""成果从实际模型工具递交，程序完成收尾，最终验收由请求方处理。"""

import json

import pytest
from fixtures.legacy_reads import legacy_read
from langchain_core.messages import AIMessageChunk
from langgraph.checkpoint.memory import InMemorySaver
from test_research_autonomy import authorize
from test_research_execution import BriefReader, create_task
from test_research_execution import client as research_client
from test_research_execution import services as research_services

from knowledgeops_agent.app.runs.worker import execute_run
from knowledgeops_agent.harness.tools.policy import ToolPolicyService

client = research_client
services = research_services


@pytest.mark.parametrize(("action", "delivery_status", "task_status", "switch_branch", "precommit"), [
    ("accept", "accepted", "completed", False, False),
    ("accept", "accepted", "completed", False, True),
    ("request_changes", "changes_requested", "open", False, False),
    ("accept", "accepted", "open", True, False),
])
def test_review_fixed_delivery_and_stop_autonomy(
    client, services, action, delivery_status, task_status, switch_branch, precommit,
):
    chat, task = create_task(client)
    base = f"/api/research-tasks/{task['id']}"
    policy = ToolPolicyService(services.sessions)
    policy.update(expected_revision=policy.get()["revision"], enabled={"builtin:submit_research_delivery": True})

    class DeliveryProvider(BriefReader):
        def stream(self, messages, **kwargs):
            self.requests.append(messages)
            assert len(self.requests) == 1, "交付完成后的提示由程序生成，无需新的模型响应"
            yield AIMessageChunk("", tool_call_chunks=[{
                "name": "submit_research_delivery", "id": "deliver", "index": 0,
                "args": json.dumps({
                    "title": "内部问答诊断",
                    "diagnosis": "先核实正确候选进入最终上下文的比例。[依据](/sources/ref?version=v1)",
                    "recommendations": "固定问题集，逐步追踪检索、截断和生成环节。",
                    "limitations": "当前没有标注样本，先验证假设。",
                    **({"source_version_ids": []} if switch_branch else {}),
                }, ensure_ascii=False),
            }])

    provider = DeliveryProvider()
    services.gateway.enabled, services.gateway.client = True, provider
    grant = authorize(client, task)
    assert grant.status_code == 200, grant.text
    root_id = grant.json()["permit"]["run_id"]
    if switch_branch:
        main = f"{base}/branches/{task['main_branch_id']}"
        preview = client.get(main + "/commit-preview").json()
        commit = client.post(main + "/commits", json={
            "operation_id": "commit", "message": "固定对照起点", "preview_hash": preview["preview_hash"],
        })
        assert commit.status_code == 201, commit.text
        fork = client.post(base + "/branches", json={
            "operation_id": "fork", "name": "新方向", "source_commit_id": commit.json()["id"],
        })
        assert fork.status_code == 201, fork.text
        selected = client.post(base + "/write-branch", json={
            "operation_id": "select", "branch_id": fork.json()["id"], "expected_write_version": 1,
        })
        assert selected.status_code == 409 and selected.json()["code"] == "task_busy"
    finished = execute_run(root_id, 1, services=services, checkpointer=InMemorySaver())
    assert finished["status"] == "completed", finished
    assert finished["outcome"]["kind"] == "research_delivery"
    assert len(provider.requests) == 1
    messages = client.get(f"/api/conversations/{chat}/messages").json()
    assert sum("待验收" in row["content"] for row in messages if row["role"] == "assistant") == 1
    [posted] = [row["content"] for row in messages if row["role"] == "assistant"]
    assert "先核实正确候选进入最终上下文的比例。" in posted
    assert "固定问题集，逐步追踪检索、截断和生成环节。" in posted
    [delivery] = client.get(base + "/deliveries").json()["items"]
    if switch_branch:
        # 旧版本允许在已受理运行期间切工作线，迁移后仍可验收这类历史成果。
        from knowledgeops_agent.persistence.models import Conversation, ResearchBranch, ResearchTask
        from knowledgeops_agent.research.branch_conversations import create_clean, set_entry

        with services.sessions.begin() as session:
            legacy = session.get(ResearchTask, task["id"])
            target = session.get(ResearchBranch, fork.json()["id"])
            entered = create_clean(session, legacy, target)
            assert isinstance(entered, Conversation)
            set_entry(session, legacy, target, entered)
            legacy.status = "open"
    current = client.get(base).json()
    assert delivery["status"] == "submitted"
    commit_route = f"{base}/branches/{delivery['branch_id']}/commits"
    manual = None
    if precommit:
        preview = client.get(commit_route.rsplit("/", 1)[0] + "/commit-preview").json()
        saved = client.post(commit_route, json={
            "operation_id": "save-before-review", "message": "固定待验收成果", "preview_hash": preview["preview_hash"],
        })
        assert saved.status_code == 201, saved.text
        manual = saved.json()
    count_before_review = len(client.get(commit_route).json()["items"])
    if switch_branch:
        assert current["status"] == "open"
        assert current["write_branch_id"] == fork.json()["id"]
        assert current["head"]["id"] == fork.json()["head"]["id"]
        assert delivery["branch_id"] == task["main_branch_id"]
    else:
        assert delivery["source_revision_id"] == current["head"]["id"]
        assert current["status"] == "awaiting_acceptance"
    permit = client.get(base + "/autonomy").json()
    if switch_branch:
        assert permit is None
    else:
        assert permit["status"] == "revoked"
        assert permit["run_id"] == root_id

    body = {
        "operation_id": "review",
        "expected_control_version": current["control_version"],
        "source_revision_id": delivery["source_revision_id"],
        "action": action,
        "reason": "复核固定成果和适用范围",
    }
    route = base + f"/deliveries/{delivery['id']}/review"
    draft_route = base + f"/deliveries/{delivery['id']}/knowledge-draft"
    assert client.post(draft_route, json={"operation_id": "early"}).status_code == 409
    if action == "request_changes":
        assert client.post(route, json={**body, "reason": ""}).status_code == 422
    else:
        body.pop("reason")
    invalid = client.post(route, json={**body, "source_revision_id": "other"})
    assert invalid.status_code == 409, invalid.text
    reviewed = client.post(route, json=body)
    assert reviewed.status_code == 200, reviewed.text
    assert client.post(route, json=body).json() == reviewed.json()
    assert reviewed.json()["task"]["status"] == task_status
    assert reviewed.json()["delivery"]["status"] == delivery_status
    assert reviewed.json()["delivery"]["content"] == delivery["content"]
    assert client.get(base + "/autonomy").json() == permit
    jobs = client.get(f"/api/evolution/jobs?conversation_id={chat}").json()
    if action == "accept":
        milestone_id = reviewed.json()["acceptance_commit_id"]
        assert milestone_id == reviewed.json()["delivery"]["acceptance_commit_id"]
        milestone = client.get(f"{commit_route}/{milestone_id}").json()
        history = client.get(commit_route).json()["items"]
        tag = {"id": delivery["id"], "title": delivery["content"]["title"]}
        assert milestone["accepted_delivery_ids"] == [delivery["id"]]
        assert milestone["accepted_deliveries"] == [tag]
        assert history[0]["accepted_deliveries"] == [tag]
        if manual is not None:
            assert milestone_id == manual["id"]
            assert milestone["snapshot"] == manual["snapshot"]
            assert len(history) == count_before_review
            branch_route = commit_route.rsplit("/", 1)[0]
            preview = client.get(branch_route + "/commit-preview").json()
            assert preview["has_changes"] is False
            assert client.get(branch_route + "/working-diff").json()["has_changes"] is False
            assert client.get(base).json()["workbench"]["git"]["uncommitted_total"] == 0
            assert client.post(commit_route, json={
                "operation_id": "duplicate-after-review", "preview_hash": preview["preview_hash"],
            }).json()["code"] == "nothing_to_commit"
            comparison = client.get(base + "/commit-comparison", params={
                "before": milestone_id, "after": "head:" + delivery["branch_id"],
            }).json()
            assert [(item["before"]["status"], item["after"]["status"]) for item in comparison["deliveries"]] == [
                ("submitted", "accepted"),
            ]
        else:
            assert milestone["message"] == f"验收里程碑：{delivery['content']['title']}"
            assert any(item["id"] == delivery["id"] and item["status"] == "accepted"
                       for item in milestone["snapshot"]["deliveries"])
            assert len(history) == count_before_review + 1
        from knowledgeops_agent.persistence.models import ResearchDelivery

        with services.sessions.begin() as session:
            legacy = session.get(ResearchDelivery, delivery["id"])
            legacy.content = {**legacy.content, "evidence_ids": ["missing"]}
        saved = client.post(draft_route, json={"operation_id": "save"})
        assert saved.status_code == 201, saved.text
        draft = saved.json()["draft"]
        markdown = draft["operations"][0]["body"]
        assert "[依据](/sources/ref?version=v1)" in markdown
        assert "## 引用证据" not in markdown and "/api/evidence/" not in markdown
        assert draft["status"] == "draft" and draft["revision"] == 1
        replay = client.post(draft_route, json={"operation_id": "save"}).json()
        assert replay["reused"] and replay["draft"]["id"] == draft["id"]
        assert client.post(draft_route, json={"operation_id": "save", "title": "不同标题"}).status_code == 409
        assert client.get(base + "/deliveries").json()["items"][0]["knowledge_draft_id"] == draft["id"]
        (review_job,) = jobs
        assert review_job["job_type"] == "skill_review"
        assert review_job["trigger_kind"] == "high_signal"
        assert services.jobs.get_run(review_job["run_id"])["input"]["research_delivery_id"] == delivery["id"]
        services.jobs.cancel(review_job["run_id"])
    else:
        assert jobs == []
    assert services.jobs.claim("no-new-research") is None

    if task_status == "completed":
        main = f"{base}/branches/{task['main_branch_id']}"
        fixed = milestone
        branch = client.post(base + "/branches", json={
            "operation_id": "fork-accepted", "source_commit_id": fixed["id"], "name": "试点开放条件复核",
        })
        assert branch.status_code == 201, branch.text
        branch_id = branch.json()["id"]
        restart = f"{base}/branches/{branch_id}/restart"
        expected = reviewed.json()["task"]["control_version"]
        stale = client.post(restart, json={"operation_id": "stale", "expected_control_version": expected - 1})
        assert stale.status_code == 409 and stale.json()["code"] == "control_conflict"
        operation = {"operation_id": "restart", "expected_control_version": expected}
        started = client.post(restart, json=operation)
        assert started.status_code == 200, started.text
        assert started.json()["id"] == task["id"]
        assert started.json()["status"] == "open"
        assert started.json()["write_branch_id"] == branch_id
        assert started.json()["head"]["state"] == fixed["snapshot"]["revision"]["state"]
        assert client.post(restart, json=operation).json() == started.json()
        assert client.get(main + "/commits/" + fixed["id"]).json() == fixed
        assert client.get(base + "/autonomy").json() is None
        with services.sessions() as session:
            from knowledgeops_agent.persistence.models import ResearchPermit

            assert session.get(ResearchPermit, permit["id"]).status == "revoked"
        assert services.jobs.claim("no-implicit-restart") is None
        reentered_chat = started.json()["home_conversation_id"]
        assert reentered_chat != chat
        sent = client.post(f"/api/conversations/{reentered_chat}/messages", json={
            "request_key": "fresh", "content": "从固定证据继续研究。",
        })
        assert sent.status_code == 202, sent.text
        assert sent.json()["input"]["research"]["branch_id"] == branch_id
        assert not sent.json()["input"]["research"].get("permit_id")



@pytest.mark.parametrize(("attempt_status", "delivery_status"), [
    ("running", "finalizing"),
    ("unknown", "blocked"),
])
def test_acceptance_creates_clean_milestone_after_precommit_during_drain(
    client, services, attempt_status, delivery_status,
):
    from test_research_execution import submit

    from knowledgeops_agent.persistence.models import ResearchExperiment, new_id
    from knowledgeops_agent.research.deliveries import submit as submit_delivery

    chat, task = create_task(client)
    root = submit(client, chat)
    assert services.jobs.claim("delivery", run_id=root["id"], generation=root["generation"])
    experiment_id = new_id()
    with services.sessions.begin() as session:
        session.add(ResearchExperiment(
            id=experiment_id, branch_id=task["main_branch_id"], source_revision_id=task["head"]["id"],
            source_control_version=task["control_version"], propose_run_id=root["id"],
            specification={"question": "核对边界", "script": "fixed-test-script"}, status=attempt_status,
        ))
    prepared = submit_delivery(services.jobs, root["id"], "delivery", "prepare", {
        "title": "待收尾的固定成果", "diagnosis": "核对原始设置。", "recommendations": "应用修正。",
        "limitations": "固定离线样本", "evidence_ids": [],
    })
    services.jobs.finish(root["id"], "delivery")
    base = f"/api/research-tasks/{task['id']}"
    branch = f"{base}/branches/{task['main_branch_id']}"
    [pending] = client.get(base + "/deliveries").json()["items"]
    assert pending["status"] == delivery_status
    preview = client.get(branch + "/commit-preview").json()
    saved = client.post(branch + "/commits", json={
        "operation_id": "save-during-drain", "preview_hash": preview["preview_hash"],
    })
    assert saved.status_code == 201, saved.text
    manual = saved.json()
    assert manual["revision_id"] == prepared["source_revision_id"]
    assert manual["snapshot"]["deliveries"][0]["status"] == delivery_status

    with services.sessions.begin() as session:
        session.get(ResearchExperiment, experiment_id).status = "cancelled"
    refreshed = client.post(f"{base}/deliveries/{pending['id']}/refresh")
    assert refreshed.status_code == 200 and refreshed.json()["status"] == "submitted", refreshed.text
    current = client.get(base).json()
    reviewed = client.post(f"{base}/deliveries/{pending['id']}/review", json={
        "operation_id": "accept-when-settled", "action": "accept", "reason": "数据已核对。",
        "source_revision_id": pending["source_revision_id"], "expected_control_version": current["control_version"],
    })
    assert reviewed.status_code == 200, reviewed.text
    milestone_id = reviewed.json()["acceptance_commit_id"]
    assert milestone_id != manual["id"]
    [latest, original] = client.get(branch + "/commits").json()["items"]
    assert [latest["id"], original["id"]] == [milestone_id, manual["id"]]
    assert original["accepted_delivery_ids"] == []
    assert latest["accepted_delivery_ids"] == [pending["id"]]
    milestone = client.get(f"{branch}/commits/{milestone_id}").json()
    assert milestone["snapshot"]["deliveries"][0]["status"] == "accepted"
    assert milestone["snapshot"]["experiments"][0]["status"] == "cancelled"
    assert client.get(branch + "/working-diff").json()["has_changes"] is False
    assert client.get(branch + "/commit-preview").json()["has_changes"] is False
    assert client.get(base).json()["workbench"]["git"]["uncommitted_total"] == 0


def test_bounded_chat_summary_does_not_append_fixed_citations(client, services):
    from test_research_execution import submit

    from knowledgeops_agent.research.deliveries import submit as submit_delivery

    chat, task = create_task(client)
    root = submit(client, chat)
    assert services.jobs.claim("delivery", run_id=root["id"], generation=root["generation"])
    source = services.sources.import_text("固定离线材料", "核对固定压测事实。", conversation_id=chat)
    observed = legacy_read(services.sources, source["segments"][0]["id"], root_id=root["id"])
    citation = f"[citation](/api/evidence/{observed['id']})"
    prepared = submit_delivery(services.jobs, root["id"], "delivery", "prepare", {
        "title": "核对压测结论",
        "diagnosis": "核心诊断第一条。\n\n```text\n" + "诊" * 850 + "\n```\n\n" + citation + "诊" * 850,
        "recommendations": "落地建议第一条。" + "建" * 900,
        "limitations": "固定离线样本", "evidence_ids": [observed["id"]],
    })
    services.jobs.finish(root["id"], "delivery")
    messages = client.get(f"/api/conversations/{chat}/messages").json()
    [entry] = [message for message in messages if message["role"] == "assistant"]
    assert entry["id"] == prepared["delivery_id"]
    body = entry["content"]
    assert len(body) <= 1200 and "…" in body
    assert "```" not in body
    assert "核心诊断精要" in body and "核心诊断第一条。" in body
    assert "落地建议精要" in body and "落地建议第一条。" in body
    assert citation not in body and "固定证据：" not in body
    assert f"[查看研发成果](/research/{task['id']}?delivery={entry['id']})" in body
    assert "[固定研究版本](" in body


def test_material_scope_cross_run_draft_map_links_and_bulk_outputs(client, services):
    from sqlalchemy import event
    from test_research_execution import submit as send_research

    from knowledgeops_agent.persistence.models import (
        KnowledgeDocument,
        KnowledgeVersion,
        ResearchExperiment,
        Source,
        new_id,
        utcnow,
    )
    from knowledgeops_agent.research.deliveries import submit as submit_delivery

    chat = client.post("/api/conversations", json={"title": "验证固定证据归属"}).json()["id"]
    initial = services.sources.import_text("已固定的资料", "这是启动时固定的原始材料。", conversation_id=chat)
    historical = services.sources.import_text("前一轮读取", "这里有上一轮读取的证据。", conversation_id=chat)
    current = services.sources.import_text("当轮读取", "这里有当前轮读取的证据。", conversation_id=chat)
    unread = services.sources.import_text("未读资料", "没有任何分支读取过这一版本。", conversation_id=chat)
    deleted = services.sources.import_text("已移除资料", "这个版本已在前一轮后删除。", conversation_id=chat)
    task = client.post(f"/api/conversations/{chat}/research-task", json={
        "auto_run": False,
        "operation_id": "start", "goal": "核对已读资料是否支持结论", "source_ids": [initial["id"]],
    }).json()
    base = f"/api/research-tasks/{task['id']}"
    older = send_research(client, chat, "older-reads")
    historical_read = legacy_read(services.sources, historical["segments"][0]["id"], root_id=older["id"])
    legacy_read(services.sources, deleted["segments"][0]["id"], root_id=older["id"])
    excerpt_id = services.jobs.save_artifact(older["id"], "research_excerpt", json.dumps({
        "kind": "workspace", "title": "固定摘录", "text": "摘录正文", "start": 0, "end": 4, "offset_unit": "characters",
    }, ensure_ascii=False))
    unnamed_excerpt = services.jobs.save_artifact(older["id"], "research_excerpt", json.dumps({
        "kind": "workspace", "title": "  ", "text": "未命名摘录", "start": 0, "end": 5, "offset_unit": "characters",
    }, ensure_ascii=False))
    assert services.jobs.cancel(older["id"])["status"] == "cancelled"
    live = send_research(client, chat, "delivery-scope")
    assert services.jobs.claim("delivery-scope", run_id=live["id"], generation=live["generation"])
    current_read = legacy_read(services.sources, current["segments"][0]["id"], root_id=live["id"])
    with services.sessions.begin() as session:
        session.get(Source, deleted["id"]).deleted_at = utcnow()
        doc = KnowledgeDocument(id=new_id())
        session.add(doc)
        session.flush()
        version = KnowledgeVersion(
            id=new_id(), document_id=doc.id, number=1, title="知识正文", category="工程",
            body="知识内容。", action="create", root_id=live["id"],
        )
        session.add(version)
        wrong_version = version.id

    content = {
        "title": "固定诊断",
        "diagnosis": (
            f"**核对**三类来源：[Citation: {excerpt_id}]、[citation : {excerpt_id} ]、"
            f"[固定参考](/api/evidence/{excerpt_id})、裸地址 /api/evidence/{excerpt_id}。"
        ),
        "recommendations": "保留引用",
        "limitations": "离线固定样例", "evidence_ids": [current_read["id"], historical_read["id"], excerpt_id, unnamed_excerpt],
    }
    bad = [wrong_version, current_read["id"], current["id"], unread["version_id"], deleted["version_id"]]
    with pytest.raises(ValueError) as failure:
        submit_delivery(services.jobs, live["id"], "delivery-scope", "bad", {**content, "source_version_ids": bad})
    for identifier in [*bad, initial["version_id"], historical["version_id"], current["version_id"]]:
        assert identifier in str(failure.value)
    for label in ("knowledge_version", "evidence_id", "source_id", "已删除", "当前分支可用"):
        assert label in str(failure.value)

    from knowledgeops_agent.app.runs.control import lock_control
    from knowledgeops_agent.persistence.models import ResearchBranch, ResearchTask, Run
    from knowledgeops_agent.research.contracts import SaveResearchNode
    from knowledgeops_agent.research.maps import apply

    # 在同一 Run 写入一个助手地图修订，保留真实可核对的 Run 归属。
    with services.sessions.begin() as session:
        lock_control(session)
        row = session.get(Run, live["id"])
        binding = row.input_data["research"]
        branch = session.get(ResearchBranch, binding["branch_id"])
        saved = apply(session, session.get(ResearchTask, task["id"]), branch, SaveResearchNode(action="save", node={
            "question": "固定证据支持哪项结论？", "criteria": "核对历史已读证据",
            "evidence_ids": [historical_read["id"]],
        }), "", actor="assistant", run_id=row.id)
        node = saved["map"]["nodes"][0]
        row.input_data = {**row.input_data, "research": {**binding, "research_revision_id": saved["map"]["revision_id"]}}
        experiment_id = new_id()
        session.add(ResearchExperiment(
            id=experiment_id, branch_id=branch.id, source_revision_id=saved["map"]["revision_id"],
            source_control_version=binding["control_version"], propose_run_id=live["id"],
            specification={"question": "验证固定样本", "script": "fixed-offline-suite"},
            status="completed", evidence_id=historical_read["id"],
        ))
    ids = [initial["version_id"], current["version_id"], historical["version_id"]]
    prepared = submit_delivery(
        services.jobs, live["id"], "delivery-scope", "good", {**content, "source_version_ids": ids},
    )
    services.jobs.finish(live["id"], "delivery-scope")
    delivery = client.get(base + "/deliveries").json()["items"][0]
    assert [item["source_version_id"] for item in delivery["content"]["materials"]] == ids
    view = client.get(base + "/map").json()
    assert view["baseline_kind"] == "first_revision"
    [map_node] = view["nodes"]
    assert map_node["diff_vs_baseline"] == "added"
    assert map_node["linked_experiments"][0]["id"] == experiment_id
    assert map_node["linked_deliveries"][0]["id"] == delivery["id"]
    task_now = client.get(base).json()
    assert task_now["workbench"]["counts"]["map_required_total"] == 1
    assert task_now["workbench"]["latest_delivery"]["id"] == delivery["id"]

    review_path = f"{base}/deliveries/{delivery['id']}"
    accepted = client.post(review_path + "/review", json={
        "operation_id": "accept", "action": "accept", "source_revision_id": prepared["source_revision_id"],
        "expected_control_version": task_now["control_version"],
    })
    assert accepted.is_success, accepted.text
    assert client.get(base + "/map").json()["nodes"][0]["diff_vs_baseline"] == "unchanged"
    response = client.post(review_path + "/knowledge-draft", json={"operation_id": "draft"})
    assert response.status_code == 201, response.text
    markdown = response.json()["draft"]["operations"][0]["body"]
    assert content["diagnosis"] in markdown and "## 引用证据" not in markdown
    assert "## 参考摘录" not in markdown

    summary = client.get(f"/api/runs/{live['id']}/summary").json()["research_changes"]
    assert summary["delivery"]["id"] == delivery["id"]
    assert summary["map_updates"][0]["node_id"] == node["id"]
    assert summary["experiments"][0]["id"] == experiment_id
    statements = []

    def record(*args):
        statements.append(args[2])

    event.listen(services.sessions.kw["bind"], "before_cursor_execute", record)
    try:
        one = client.get(f"/api/runs/page?conversation_id={chat}&limit=1")
        single_count = len(statements)
        statements.clear()
        many = client.get(f"/api/runs/page?conversation_id={chat}&limit=20")
        assert len(statements) == single_count
        aggregate = next(sql for sql in statements if "output_page" in sql)
        assert "research_deliveries.branch_id = output_page.research_branch" in aggregate
        assert "research_experiments.branch_id = output_page.research_branch" in aggregate
    finally:
        event.remove(services.sessions.kw["bind"], "before_cursor_execute", record)
    assert one.is_success and many.is_success, many.text
    listed = next(row for row in many.json()["items"] if row["id"] == live["id"])
    outputs = listed["output_counts"]
    assert outputs["research_deliveries"] == outputs["research_map_updates"] == outputs["research_experiments"] == 1
    assert outputs["drafts"] == 0 and outputs["captured_sources"] == 0
    delivery_url = f"/api/research-tasks/{task['id']}/deliveries/{delivery['id']}"
    listed = client.get(f"/api/research-tasks/{task['id']}/deliveries").json()["items"]
    assert client.get(delivery_url).json() == next(row for row in listed if row["id"] == delivery["id"])
    assert client.get(f"/api/research-tasks/{task['id']}/deliveries/missing").status_code == 404
    _, other_task = create_task(client)
    assert client.get(f"/api/research-tasks/{other_task['id']}/deliveries/{delivery['id']}").status_code == 404
    assert outputs["total"] == sum(value for key, value in outputs.items() if key != "total")


def test_pure_knowledge_delivery_with_verified_inline_link_allows_empty_limitations(client, services):
    """纯知识库研发成果引用当前分支真实已读知识链接时，limitations 为空也应允许提交；伪造未读链接仍须拦截。"""
    from types import SimpleNamespace

    from langchain.tools import ToolRuntime
    from test_research_execution import submit

    from knowledgeops_agent.knowledge.tools import read_knowledge
    from knowledgeops_agent.research.deliveries import submit as submit_delivery

    chat, task = create_task(client)
    root = submit(client, chat)
    assert services.jobs.claim("kb-delivery", run_id=root["id"], generation=root["generation"])

    draft = services.knowledge.create_draft(
        "seed-kb",
        [{"action": "create", "title": "容量规划基线", "body": "连接池上限固定为 80。"}],
    )
    services.knowledge.approve(draft["id"])
    doc_id = services.knowledge.publish(draft["id"], idempotency_key="seed-kb-delivery")["document_ids"][0]

    ctx = SimpleNamespace(
        jobs=services.jobs,
        knowledge=services.knowledge,
        run_id=root["id"],
        root_id=root["id"],
    )
    rt = ToolRuntime(state={}, context=ctx, config={}, stream_writer=lambda _: None, tool_call_id="read-kb", store=None)
    read = read_knowledge.func(doc_id, rt)
    assert read["object_link"] == f"[容量规划基线](/knowledge/{doc_id})"

    # 逆向：伪造未读知识链接且 limitations 为空时，必须仍被原有报错拦截。
    with pytest.raises(ValueError, match="缺少固定依据时请具体说明依据不足的限制。"):
        submit_delivery(
            services.jobs,
            root["id"],
            "kb-delivery",
            "forged-kb-call",
            {
                "title": "未读伪造依据",
                "diagnosis": "参见[伪造文章](/knowledge/nonexistent-doc-id)。",
                "recommendations": "补充核验。",
                "limitations": "",
                "source_version_ids": [],
                "evidence_ids": [],
            },
        )

    # 正向：引用当前分支已通过 read_knowledge 写入 knowledge_read 事件的知识链接，limitations="" 可正常提交。
    prepared = submit_delivery(
        services.jobs,
        root["id"],
        "kb-delivery",
        "verified-kb-call",
        {
            "title": "纯知识库容量核对",
            "diagnosis": f"基线已确认，详见{read['object_link']}。",
            "recommendations": f"按{read['object_link']}设定连接池上限。",
            "limitations": "",
            "source_version_ids": [],
            "evidence_ids": [],
        },
    )
    assert prepared["status"] == "finalizing"
    assert prepared["delivery_id"]

