"""冲刺包 2 端到端联调热修回归：平铺地图工具、畸形工具调用有界纠偏、知识集与分块全工具收敛及研发检索权限。"""

from __future__ import annotations

import json

import pytest
from fixtures.legacy_reads import legacy_read
from fixtures.legacy_source import conversation_only
from fixtures.prompt_layout import fixed_task_info, runtime_background, tool_result
from langchain_core.messages import AIMessageChunk, ToolMessage
from langgraph.checkpoint.memory import InMemorySaver
from test_api_worker import client as _client
from test_api_worker import services as _services
from test_pgvector_retrieval import _publish_doc
from test_research_map import BriefReader, create_task, submit

from knowledgeops_agent.app.runs.worker import execute_run
from knowledgeops_agent.harness.models.validation import (
    INVALID_TOOL_CALL_FAILURE,
    INVALID_TOOL_CALL_REPAIR_FEEDBACK,
)
from knowledgeops_agent.harness.tools.policy import ToolPolicyService

client = _client
services = _services


def test_update_research_map_flat_params_save_and_remove(client, services):
    """平铺参数支持新增/更新/删除地图节点并保持幂等。"""
    chat, task = create_task(client)
    policy = ToolPolicyService(services.sessions)
    policy.update(expected_revision=policy.get()["revision"], enabled={
        "builtin:update_research_map": True,
        "builtin:read_research_map": True,
    })

    class FlatMapProvider(BriefReader):
        def stream(self, messages, **kwargs):
            self.requests.append(messages)
            if len(self.requests) == 1:
                tool, arguments = "update_research_map", {
                    "action": "save",
                    "question": "入口限流与渠道并发池是否存在容量落差？",
                    "criteria": "基于压测数据完成定量核算",
                    "status": "investigating",
                    "conclusion": "存在约 2 倍容量落差。",
                    "reason": "建立容量核算子议题",
                }
            elif len(self.requests) == 2:
                tool, arguments = "read_research_map", {}
            elif len(self.requests) == 3:
                listed = next(
                    tool_result(msg)
                    for msg in reversed(messages)
                    if isinstance(msg, ToolMessage) and msg.name == "read_research_map"
                )
                node_id = listed["nodes"][0]["id"]
                tool, arguments = "update_research_map", {
                    "action": "remove",
                    "node_id": node_id,
                    "reason": "移除临时探索议题",
                }
            else:
                yield AIMessageChunk("已完成平铺参数地图增删。")
                return
            yield AIMessageChunk("", tool_call_chunks=[{
                "name": tool,
                "args": json.dumps(arguments, ensure_ascii=False),
                "id": f"flat-map-{len(self.requests)}",
                "index": 0,
            }])

    services.gateway.enabled, services.gateway.client = True, FlatMapProvider()
    run = submit(client, chat)
    finished = execute_run(run["id"], run["generation"], services=services, checkpointer=InMemorySaver())
    assert finished["status"] == "completed", finished
    assert client.get(f"/api/research-tasks/{task['id']}/map").json()["nodes"] == []


def test_invalid_tool_calls_repaired_once_and_fails_safely_on_repeat(client, services):
    """单次畸形 JSON 工具调用经 1 次有界纠偏恢复且不抛 ConversionError；连续两次安全失败。"""
    chat, task = create_task(client)
    policy = ToolPolicyService(services.sessions)
    policy.update(expected_revision=policy.get()["revision"], enabled={"builtin:update_research_map": True})

    class RepairOnceProvider(BriefReader):
        def __init__(self):
            super().__init__()
            self.bound_tool_counts: list[int] = []

        def bind_tools(self, tools):
            self.bound_tool_counts.append(len(tools))
            return self

        def stream(self, messages, **kwargs):
            self.requests.append(messages)
            if len(self.requests) == 1:
                # 模拟 DeepSeek 结尾多一个 '}' 落入 invalid_tool_calls。
                yield AIMessageChunk("", tool_call_chunks=[{
                    "name": "update_research_map",
                    "args": '{"action": "save", "question": "容量核算", "criteria": "完成定量核对", "reason": "建节点"}}',
                    "id": "bad-json-1",
                    "index": 0,
                }])
            elif len(self.requests) == 2:
                instruction = runtime_background(messages)["controls"]["revision_instruction"]
                assert INVALID_TOOL_CALL_REPAIR_FEEDBACK in instruction
                # 纠偏轮仍保留工具定义，模型可重新发起合法调用。
                assert self.bound_tool_counts[-1] > 0
                yield AIMessageChunk("", tool_call_chunks=[{
                    "name": "update_research_map",
                    "args": json.dumps({
                        "action": "save",
                        "question": "容量核算是否存在落差？",
                        "criteria": "完成定量核对",
                        "reason": "纠偏后成功建节点",
                    }, ensure_ascii=False),
                    "id": "good-json-2",
                    "index": 0,
                }])
            else:
                yield AIMessageChunk("纠偏后已成功更新地图。")

    provider = RepairOnceProvider()
    services.gateway.enabled, services.gateway.client = True, provider
    run = submit(client, chat)
    finished = execute_run(run["id"], run["generation"], services=services, checkpointer=InMemorySaver())
    assert finished["status"] == "completed", finished
    nodes = client.get(f"/api/research-tasks/{task['id']}/map").json()["nodes"]
    assert len(nodes) == 1 and nodes[0]["question"] == "容量核算是否存在落差？"

    # 逆向：连续两次返回畸形 JSON，安全中止为 InvalidModelOutput，绝不报 ConversionError。
    class AlwaysMalformedProvider(BriefReader):
        def stream(self, messages, **kwargs):
            self.requests.append(messages)
            yield AIMessageChunk("", tool_call_chunks=[{
                "name": "update_research_map",
                "args": '{"action": "save", "reason": "bad"}}',
                "id": f"always-bad-{len(self.requests)}",
                "index": 0,
            }])

    bad_provider = AlwaysMalformedProvider()
    services.gateway.client = bad_provider
    run2 = client.post(
        f"/api/conversations/{chat}/messages",
        json={"content": "再次尝试更新地图", "request_key": "repeat-bad-json"},
    ).json()
    failed = execute_run(run2["id"], run2["generation"], services=services, checkpointer=InMemorySaver())
    assert failed["status"] == "failed"
    assert len(bad_provider.requests) == 2
    assert INVALID_TOOL_CALL_FAILURE in (failed.get("stop_reason") or "")


def test_mounted_collection_and_disabled_chunks_enforced_across_all_tools(client, services):
    """挂载知识集与已排除分块必须同时收敛 list/inspect/read/search 全部工具，防止绕过泄露。"""
    in_src = services.sources.import_text(
        "集内故障复盘",
        "核心技术正文：渠道 B 缺少 read_timeout 导致连接池打满。\n\n"
        + ("背景补充段落内容。" * 280)
        + "\n\n秘密噪声附录：行政预订美式咖啡 12 杯与生椰拿铁 8 杯。",
    )
    out_src = services.sources.import_text(
        "集外前端灰度规范",
        "前端 Nginx 灰度切流比例为 5% -> 20% -> 100%。",
    )
    assert client.post(f"/api/sources/{in_src['id']}/save").status_code == 200
    assert client.post(f"/api/sources/{out_src['id']}/save").status_code == 200
    # 建立知识文档（集内 + 集外）
    in_doc = _publish_doc(services, title="集内规范 V2", body="现行 V2 入口限流 3500 QPS。")
    out_doc = _publish_doc(services, title="集外文档", body="仅限集外查看的秘密配置 9999。")

    col = client.post("/api/retrieval/collections", json={"name": "支付专题", "description": "仅支付资料"}).json()
    put_resp = client.put(
        f"/api/retrieval/collections/{col['id']}/items",
        json={
            "expected_revision": col["revision"],
            "items": [
                {"asset_kind": "source", "asset_id": in_src["id"]},
                {"asset_kind": "knowledge", "asset_id": in_doc["id"]},
            ],
        },
    )
    assert put_resp.status_code == 200, put_resp.text
    # 排除包含“美式咖啡 12 杯”的分块
    chunks_path = f"/api/retrieval/assets/source/{in_src['id']}/chunks"
    chunks = client.get(chunks_path).json()
    noise = next(item for item in chunks["items"] if "美式咖啡" in item["text"])
    patch_resp = client.patch(
        chunks_path + "/status",
        json={
            "version_id": chunks["version_id"],
            "chunk_index": noise["chunk_index"],
            "segment_id": noise["segment_id"],
            "enabled": False,
        },
    )
    assert patch_resp.status_code == 200, patch_resp.text

    conv = services.jobs.create_conversation("挂载隔离测试")
    created = client.post(
        f"/api/conversations/{conv['id']}/messages",
        json={
            "content": "尝试绕过挂载读取集外资料和禁用噪声块",
            "request_key": "mount-enforce-1",
            "rag_scope": "collections",
            "collection_ids": [col["id"]],
        },
    )
    assert created.status_code == 202
    run = created.json()
    services.jobs.claim("enforce-worker", run_id=run["id"], generation=run["generation"])

    from types import SimpleNamespace

    from knowledgeops_agent.harness.runtime.state import RunContext
    from knowledgeops_agent.knowledge.tools import (
        knowledge_history,
        list_knowledge,
        read_knowledge,
        search_knowledge,
    )
    from knowledgeops_agent.sources.tools import inspect_material, list_materials, read_source

    context = RunContext(
        run_id=run["id"],
        root_id=run["id"],
        worker_id="enforce-worker",
        jobs=services.jobs,
        knowledge=services.knowledge,
        sources=services.sources,
        gateway=services.gateway,
    )
    rt = SimpleNamespace(context=context, tool_call_id="call-1", state={})

    # 1. list_materials / list_knowledge / search_knowledge 仅返回集内资产
    mats = list_materials.func(runtime=rt)
    assert {m["id"] for m in mats} == {in_src["id"]}
    docs = list_knowledge.func(runtime=rt)
    assert {d["id"] for d in docs} == {in_doc["id"]}
    hits = search_knowledge.func(query="秘密配置", runtime=rt)
    assert all(h["document_id"] == in_doc["id"] for h in hits)

    # 2. inspect_material / read_source / read_knowledge / knowledge_history 拒绝集外资产
    with pytest.raises(PermissionError, match="知识集范围"):
        inspect_material.func(source_id=out_src["id"], runtime=rt)
    out_detail = services.sources.get_source(out_src["id"], root_id=run["id"])
    with pytest.raises(PermissionError, match="知识集范围"):
        read_source.func(segment_id=out_detail["segments"][0]["id"], runtime=rt)
    with pytest.raises(PermissionError, match="知识集范围"):
        read_knowledge.func(document_id=out_doc["id"], runtime=rt)
    with pytest.raises(PermissionError, match="知识集范围"):
        knowledge_history.func(document_id=out_doc["id"], runtime=rt)

    # 3. 排除检索的分块在 RAG 检索入口零泄露，但已授权的集内直读原文（read_source）可连贯读取且不报 PermissionError
    from knowledgeops_agent.retrieval.tools import search_references

    ref_noise = search_references.func(query="美式咖啡", scope="material", runtime=rt)
    assert all("美式咖啡" not in (ev.get("text", "") + ev.get("quote", "")) for ev in ref_noise["evidence"])
    in_detail = inspect_material.func(source_id=in_src["id"], runtime=rt)
    visible_texts = [read_source.func(segment_id=seg["id"], runtime=rt)["text"] for seg in in_detail["segments"]]
    combined = "\n".join(visible_texts)
    assert "read_timeout" in combined
    assert "美式咖啡" in combined


def test_research_search_references_allows_materials_when_web_disabled(client, services):
    """研发自主运行未开联网（knowledge_only=True）时，search_references 仍允许检索本地已导入材料。"""
    src = services.sources.import_text(
        "研发材料",
        "支付网关熔断阈值为连续 30 秒错误率大于 15%。",
    )
    assert client.post(f"/api/sources/{src['id']}/save").status_code == 200
    chat, task = create_task(client)
    policy = ToolPolicyService(services.sessions)
    policy.update(expected_revision=policy.get()["revision"], enabled={
        "builtin:search_references": True,
        "builtin:read_source": True,
    })
    # 以 searches=0 授予自主许可（research/autonomy.py 会写入 knowledge_only=True）
    granted = client.post(
        f"/api/research-tasks/{task['id']}/autonomy",
        json={
            "operation_id": "grant-no-web",
            "expected_control_version": task["control_version"],
            "expected_revision_id": task["head"]["id"],
            "action": "grant",
            "budgets": {"model_requests": 4, "tool_calls": 8, "searches": 0, "active_seconds": 300},
        },
    )
    assert granted.status_code == 200, granted.text
    runs = client.get(f"/api/runs/page?conversation_id={chat}&roots_only=true").json()["items"]
    auto_run = next(r for r in runs if r["kind"] == "agent")
    assert auto_run["input"]["knowledge_only"] is True
    services.jobs.claim("research-ref-worker", run_id=auto_run["id"], generation=auto_run["generation"])

    from types import SimpleNamespace

    from knowledgeops_agent.harness.runtime.resources import prepare_resources
    from knowledgeops_agent.harness.runtime.state import RunContext
    from knowledgeops_agent.retrieval.tools import search_references
    from knowledgeops_agent.sources.tools import search_web

    context = RunContext(
        run_id=auto_run["id"],
        root_id=auto_run["id"],
        worker_id="research-ref-worker",
        jobs=services.jobs,
        knowledge=services.knowledge,
        sources=services.sources,
        gateway=services.gateway,
    )
    prepare_resources(context)
    rt = SimpleNamespace(context=context, tool_call_id="ref-1", state={})
    res = search_references.func(query="熔断阈值", scope="material", runtime=rt)
    assert res["scope"] == "material"
    assert any(ev["asset_id"] == src["id"] for ev in res["evidence"])
    assert client.get(f"/api/runs/{auto_run['id']}/summary").json()["captured_sources"] == []
    active = client.get(f"/api/conversations/{chat}/snapshot").json()
    turn = next(item for item in active["turns"] if item["id"] == auto_run["id"])
    assert turn["output_counts"]["total"] == 0
    # 联网搜索仍严格被 knowledge_only 拒绝
    with pytest.raises(PermissionError, match="knowledge-only"):
        search_web.func(query="熔断", runtime=rt)


def test_invalid_tool_call_cleaned_message_strips_wire_tool_calls_for_deepseek(client, services):
    """P0-1：净化后的 AIMessage 必须剥离 additional_kwargs['tool_calls']，真实 DeepSeek 序列化不带孤立 tool_calls。"""
    from types import SimpleNamespace

    from langchain_core.messages import AIMessage, HumanMessage

    from knowledgeops_agent.harness.models.deepseek import DeepSeekClient
    from knowledgeops_agent.harness.models.validation import FinalAnswerValidation
    from knowledgeops_agent.harness.runtime.state import RunContext

    conv = services.jobs.create_conversation("DeepSeek 净化序列化测试")
    run = client.post(
        f"/api/conversations/{conv['id']}/messages",
        json={"content": "测试净化消息", "request_key": "clean-ds-wire"},
    ).json()
    services.jobs.claim("ds-wire-worker", run_id=run["id"], generation=run["generation"])
    context = RunContext(
        run_id=run["id"],
        root_id=run["id"],
        worker_id="ds-wire-worker",
        jobs=services.jobs,
        knowledge=services.knowledge,
        sources=services.sources,
        gateway=services.gateway,
    )
    malformed = AIMessage(
        content="",
        tool_calls=[],
        invalid_tool_calls=[
            {
                "name": "update_research_map",
                "args": '{"action":"save"}}',
                "id": "call-bad-1",
                "error": "JSONDecodeError",
                "type": "invalid_tool_call",
            }
        ],
        additional_kwargs={
            "tool_calls": [
                {
                    "id": "call-bad-1",
                    "type": "function",
                    "function": {"name": "update_research_map", "arguments": '{"action":"save"}}'},
                }
            ],
            "function_call": {"name": "update_research_map", "arguments": "{}"},
            "reasoning_content": "先检查平铺参数格式",
        },
    )
    rt = SimpleNamespace(context=context)
    patch = FinalAnswerValidation().after_model(
        {"messages": [HumanMessage(content="请更新地图"), malformed], "protocol_repair_count": 0},
        rt,
    )
    assert patch is not None and patch["jump_to"] == "model"
    cleaned = patch["messages"][0]
    assert "tool_calls" not in cleaned.additional_kwargs
    assert "function_call" not in cleaned.additional_kwargs
    assert cleaned.additional_kwargs["reasoning_content"] == "先检查平铺参数格式"

    ds_client = DeepSeekClient(api_key="test-key", model="deepseek-chat")
    payload = ds_client._get_request_payload(
        [HumanMessage(content="请更新地图"), cleaned],
        extra_body={"thinking": {"type": "enabled"}},
    )
    assistant_msgs = [m for m in payload["messages"] if m["role"] == "assistant"]
    assert len(assistant_msgs) == 1
    assert "tool_calls" not in assistant_msgs[0]
    assert "function_call" not in assistant_msgs[0]
    assert assistant_msgs[0]["reasoning_content"] == "先检查平铺参数格式"


def test_protocol_repair_mixed_batch_not_executed_and_finalize_uses_wrapup(client, services):
    """P1-2 & 同批不执行：合法+畸形混合批次全批跳过；进入 finalize 收尾时清空 tools 且不要求重调工具。"""
    chat, task = create_task(client)
    policy = ToolPolicyService(services.sessions)
    policy.update(expected_revision=policy.get()["revision"], enabled={"builtin:update_research_map": True})

    # Part A: 同批 1 个合法 + 1 个畸形，整批都不执行，纠偏轮收到全批未执行提示后再提交
    class MixedBatchProvider(BriefReader):
        def stream(self, messages, **kwargs):
            self.requests.append(messages)
            if len(self.requests) == 1:
                yield AIMessageChunk("", tool_call_chunks=[
                    {
                        "name": "update_research_map",
                        "args": json.dumps({
                            "action": "save",
                            "question": "同批合法调用不应先落地",
                            "criteria": "核对",
                            "reason": "混合批次测试",
                        }, ensure_ascii=False),
                        "id": "valid-in-mixed",
                        "index": 0,
                    },
                    {
                        "name": "update_research_map",
                        "args": '{"action": "save", "reason": "bad"}}',
                        "id": "invalid-in-mixed",
                        "index": 1,
                    },
                ])
            elif len(self.requests) == 2:
                # 验证同批那个合法调用绝没有被提前执行
                assert client.get(f"/api/research-tasks/{task['id']}/map").json()["nodes"] == []
                assert "同批所有工具调用均未执行" in (
                    runtime_background(messages)["controls"]["revision_instruction"]
                )
                yield AIMessageChunk("确认同批均未执行，直接总结。")

    services.gateway.enabled, services.gateway.client = True, MixedBatchProvider()
    run1 = submit(client, chat)
    done1 = execute_run(run1["id"], run1["generation"], services=services, checkpointer=InMemorySaver())
    assert done1["status"] == "completed", done1
    assert client.get(f"/api/research-tasks/{task['id']}/map").json()["nodes"] == []

    # Part B: remaining <= 2（finalize=True）叠加 protocol_repair=True 时，tools=[] 且不要求重调工具
    class FinalizeRepairProvider(BriefReader):
        def __init__(self):
            super().__init__()
            self.bound_tool_counts: list[int] = []

        def bind_tools(self, tools):
            self.bound_tool_counts.append(len(tools))
            return self

        def stream(self, messages, **kwargs):
            self.requests.append(messages)
            if len(self.requests) == 1:
                yield AIMessageChunk("", tool_call_chunks=[{
                    "name": "update_research_map",
                    "args": '{"action": "save", "reason": "bad"}}',
                    "id": "bad-near-budget",
                    "index": 0,
                }])
            else:
                instruction = runtime_background(messages)["controls"]["revision_instruction"]
                # tools=[] 时 gateway 直接调用裸 client 跳过 bind_tools，故调用次数仍为 1。
                assert len(self.bound_tool_counts) == 1
                assert "当前任务额度已进入收尾阶段，不再执行新工具" in instruction
                assert INVALID_TOOL_CALL_REPAIR_FEEDBACK not in instruction
                yield AIMessageChunk("额度收尾，基于已有信息给出结论。")

    fin_provider = FinalizeRepairProvider()
    services.gateway.client = fin_provider
    run2 = client.post(
        f"/api/conversations/{chat}/messages",
        json={"content": "收尾边界测试", "request_key": "finalize-protocol-repair"},
    ).json()
    # 将根运行 model_requests 预算设为 3：第 1 轮耗 1 次后 remaining=2 即触发 finalize=True
    from knowledgeops_agent.persistence.models import Run

    with services.sessions.begin() as session:
        row = session.get(Run, run2["id"])
        budgets = dict(row.budgets)
        budgets["model_requests"] = 3
        row.budgets = budgets
    done2 = execute_run(run2["id"], run2["generation"], services=services, checkpointer=InMemorySaver())
    assert done2["status"] == "completed", done2
    assert len(fin_provider.requests) == 2


def test_disabled_chunk_no_evidence_leak_and_overlap_masking(client, services):
    """P0-2：禁用分块不得写入 Evidence.quote、全排除知识文档不落脏证据、160 字重叠区同样脱敏。"""
    from types import SimpleNamespace

    from sqlalchemy import func, select

    from knowledgeops_agent.harness.runtime.state import RunContext
    from knowledgeops_agent.knowledge.tools import read_knowledge
    from knowledgeops_agent.persistence.models import Evidence
    from knowledgeops_agent.retrieval.tools import search_references
    from knowledgeops_agent.sources.tools import inspect_material, list_evidence, read_source

    src = services.sources.import_text(
        "证据脱敏测试材料",
        "有效正文：支付通道超时需配置连接池隔离。\n\n"
        + ("技术规格填充段落内容。" * 280)
        + "\n\n禁止外泄噪声：行政预订美式咖啡 12 杯与生椰拿铁 8 杯。",
    )
    assert client.post(f"/api/sources/{src['id']}/save").status_code == 200
    src_chunks_url = f"/api/retrieval/assets/source/{src['id']}/chunks"
    src_chunks = client.get(src_chunks_url).json()
    noise_chunk = next(item for item in src_chunks["items"] if "美式咖啡" in item["text"])
    assert client.patch(
        src_chunks_url + "/status",
        json={
            "version_id": src_chunks["version_id"],
            "chunk_index": noise_chunk["chunk_index"],
            "segment_id": noise_chunk["segment_id"],
            "enabled": False,
        },
    ).status_code == 200

    # 1. 单块知识文档全排除 -> 必须抛 PermissionError 且零写入 Evidence
    full_disabled_doc = _publish_doc(services, title="全禁用文档", body="绝密单块内容_ONLY_DISABLED。")
    fd_chunks_url = f"/api/retrieval/assets/knowledge/{full_disabled_doc['id']}/chunks"
    fd_chunks = client.get(fd_chunks_url).json()
    for item in fd_chunks["items"]:
        assert client.patch(
            fd_chunks_url + "/status",
            json={
                "version_id": fd_chunks["version_id"],
                "chunk_index": item["chunk_index"],
                "segment_id": item["segment_id"],
                "enabled": False,
            },
        ).status_code == 200

    # 2. 多块知识文档：把机密口令放在第 0/1 块的 160 字重叠区（约 1120 字处），禁用第 1 块，
    #    验证经由第 0 块召回时重叠区同样被脱敏，绝不写入 Evidence.quote。
    overlap_prefix = "核心检索定位词_OVERLAP_TEST。" + ("正常技术正文段落。" * 123)
    overlap_body = overlap_prefix + "重叠机密口令_XYZ_999。" + ("后续第二块正文内容。" * 60)
    overlap_doc = _publish_doc(services, title="重叠脱敏文档", body=overlap_body)
    ov_chunks_url = f"/api/retrieval/assets/knowledge/{overlap_doc['id']}/chunks"
    ov_chunks = client.get(ov_chunks_url).json()
    assert len(ov_chunks["items"]) >= 2
    secret_chunks = [item for item in ov_chunks["items"] if "重叠机密口令_XYZ_999" in item["text"]]
    assert len(secret_chunks) >= 2, f"期望机密口令落在重叠区，实际仅命中 {len(secret_chunks)} 块"
    target_disable = secret_chunks[-1]
    assert client.patch(
        ov_chunks_url + "/status",
        json={
            "version_id": ov_chunks["version_id"],
            "chunk_index": target_disable["chunk_index"],
            "segment_id": target_disable["segment_id"],
            "enabled": False,
        },
    ).status_code == 200

    conv = services.jobs.create_conversation("证据二次泄露回归")
    run = client.post(
        f"/api/conversations/{conv['id']}/messages",
        json={"content": "核对脱敏与证据落库", "request_key": "evidence-mask-1"},
    ).json()
    services.jobs.claim("evidence-mask-worker", run_id=run["id"], generation=run["generation"])
    context = RunContext(
        run_id=run["id"],
        root_id=run["id"],
        worker_id="evidence-mask-worker",
        jobs=services.jobs,
        knowledge=services.knowledge,
        sources=services.sources,
        gateway=services.gateway,
    )
    rt = SimpleNamespace(context=context, tool_call_id="ev-call-1", state={})

    # 1. RAG 检索（search_references）绝不召回被排除的噪声块，也不将其写入 Evidence.quote
    ref_noise = search_references.func(query="美式咖啡", scope="material", runtime=rt)
    assert all("美式咖啡" not in (ev.get("text", "") + ev.get("quote", "")) for ev in ref_noise["evidence"])
    matched = list_evidence.func(query="美式咖啡", runtime=rt)
    assert "美式咖啡" not in json.dumps(matched, ensure_ascii=False)

    # 2. 全禁用知识文档：RAG 检索（search_references / search_knowledge）零召回该文档且零写入该文档 Evidence；
    #    但已授权的直接读正文工具（read_source / read_knowledge）不受检索排除限制，不再抛 PermissionError。
    from knowledgeops_agent.knowledge.tools import search_knowledge

    with services.sessions() as session:
        before_count = session.scalar(select(func.count()).select_from(Evidence).where(Evidence.root_id == run["id"]))
    ref_full_disabled = search_references.func(query="ONLY_DISABLED", scope="knowledge", runtime=rt)
    assert ref_full_disabled["evidence"] == []
    kw_full_disabled = search_knowledge.func(query="ONLY_DISABLED", runtime=rt)
    assert kw_full_disabled == []
    with services.sessions() as session:
        after_count = session.scalar(select(func.count()).select_from(Evidence).where(Evidence.root_id == run["id"]))
    assert after_count == before_count

    detail = inspect_material.func(source_id=src["id"], runtime=rt)
    direct_src_text = "\n".join(read_source.func(segment_id=seg["id"], runtime=rt)["text"] for seg in detail["segments"])
    assert "美式咖啡" in direct_src_text
    direct_doc = read_knowledge.func(document_id=full_disabled_doc["id"], runtime=rt)
    assert "绝密单块内容_ONLY_DISABLED" in direct_doc["text"]

    # 3. 重叠区间：search_references 与 search_knowledge 命中相邻启用块时，返回片段与落库 quote 均不可包含已禁用块的“重叠机密口令_XYZ_999”
    ref_res = search_references.func(query="核心检索定位词_OVERLAP_TEST", scope="knowledge", runtime=rt)
    assert ref_res["evidence"]
    for ev in ref_res["evidence"]:
        assert "重叠机密口令_XYZ_999" not in ev.get("text", "")
        assert "重叠机密口令_XYZ_999" not in ev.get("quote", "")
        assert "evidence_id" not in ev and ev["object_link"].endswith(f"](/knowledge/{ev['asset_id']})")
        old = legacy_read(services.knowledge, ev["asset_id"], version_id=ev["version_id"], root_id=run["id"],
                          start=ev["start"], length=ev["end"] - ev["start"], current_only=True)
        api_ev = client.get(f"/api/evidence/{old['evidence_id']}").json()
        assert api_ev["text"] == ev["text"]
        assert "重叠机密口令_XYZ_999" not in api_ev["text"]
    kw_hits = search_knowledge.func(query="重叠机密口令_XYZ_999", runtime=rt)
    assert all("重叠机密口令_XYZ_999" not in hit["snippet"] for hit in kw_hits)
    kw_hits2 = search_knowledge.func(query="核心检索定位词_OVERLAP_TEST", runtime=rt)
    assert kw_hits2 and all("重叠机密口令_XYZ_999" not in hit["snippet"] for hit in kw_hits2)


def test_search_knowledge_mounted_collection_no_recall_starvation(client, services):
    """P1-3：挂载知识集时 search_knowledge 下推 SQL 过滤，不被 12 篇高分集外文档挤出 Top-10。"""
    from types import SimpleNamespace

    from knowledgeops_agent.harness.runtime.state import RunContext
    from knowledgeops_agent.knowledge.tools import search_knowledge

    for idx in range(12):
        _publish_doc(
            services,
            title=f"集外高分文档-{idx}",
            body=("雪崩熔断饥饿测试词 " * 8) + f" 编号 {idx}",
        )
    in_doc = _publish_doc(
        services,
        title="集内唯一规范",
        body="本规范包含 雪崩熔断饥饿测试词 供集合内检索。",
    )
    col = client.post("/api/retrieval/collections", json={"name": "饥饿测试集", "description": "仅 1 篇"}).json()
    assert client.put(
        f"/api/retrieval/collections/{col['id']}/items",
        json={
            "expected_revision": col["revision"],
            "items": [{"asset_kind": "knowledge", "asset_id": in_doc["id"]}],
        },
    ).status_code == 200

    conv = services.jobs.create_conversation("召回饥饿回归")
    run = client.post(
        f"/api/conversations/{conv['id']}/messages",
        json={
            "content": "检索集内文档",
            "request_key": "starvation-1",
            "rag_scope": "collections",
            "collection_ids": [col["id"]],
        },
    ).json()
    services.jobs.claim("starvation-worker", run_id=run["id"], generation=run["generation"])
    context = RunContext(
        run_id=run["id"],
        root_id=run["id"],
        worker_id="starvation-worker",
        jobs=services.jobs,
        knowledge=services.knowledge,
        sources=services.sources,
        gateway=services.gateway,
    )
    rt = SimpleNamespace(context=context, tool_call_id="starve-1", state={})
    hits = search_knowledge.func(query="雪崩熔断饥饿测试词", runtime=rt)
    assert [h["document_id"] for h in hits] == [in_doc["id"]]


def test_tei_reranker_batches_large_candidate_lists(monkeypatch):
    """P0-3：TEIRerankerProvider 对超过 max_batch_size 的候选自动分批并合并全局排序。"""
    import httpx

    from knowledgeops_agent.retrieval.embeddings import TEIRerankerProvider

    batch_sizes: list[int] = []

    class FakeResponse:
        def __init__(self, payload):
            self._payload = payload

        def raise_for_status(self):
            return None

        def json(self):
            return self._payload

    def fake_post(self, url, *, json=None, headers=None):
        assert url == "http://tei-reranker:80/rerank"
        assert json["truncate"] is True
        texts = json["texts"]
        batch_sizes.append(len(texts))
        # 按文档编号构造可预测分数：doc-24 最高（0.99），doc-10 次高（0.95），其余按索引递增
        payload = []
        for local_idx, text in enumerate(texts):
            doc_num = int(text.split("-")[1])
            score = 0.99 if doc_num == 24 else (0.95 if doc_num == 10 else doc_num * 0.01)
            payload.append({"index": local_idx, "score": score})
        return FakeResponse(payload)

    monkeypatch.setattr(httpx.Client, "post", fake_post)
    provider = TEIRerankerProvider(base_url="http://tei-reranker:80", max_batch_size=8)
    ranked = provider.rerank("测试查询", [f"doc-{i}" for i in range(25)], top_n=5)
    assert batch_sizes == [8, 8, 8, 1]
    assert ranked[0] == (24, 0.99)
    assert ranked[1] == (10, 0.95)
    assert len(ranked) == 5


def test_research_manual_knowledge_only_blocks_materials_and_runs_page_excludes_kind(client, services):
    """P1-4 & P1-6：研发会话手动开启 knowledge_only 仍拒绝材料；/api/runs/page 支持 SQL 级 exclude_kind。"""
    from datetime import UTC, datetime, timedelta
    from types import SimpleNamespace

    from knowledgeops_agent.harness.runtime.resources import prepare_resources
    from knowledgeops_agent.harness.runtime.state import RunContext
    from knowledgeops_agent.persistence.models import Run
    from knowledgeops_agent.retrieval.tools import search_references

    src = services.sources.import_text("研发本地材料", "熔断阈值 15% 仅供自主研发阶段查阅。")
    assert client.post(f"/api/sources/{src['id']}/save").status_code == 200
    chat, _task = create_task(client)
    policy = ToolPolicyService(services.sessions)
    policy.update(expected_revision=policy.get()["revision"], enabled={"builtin:search_references": True})

    # 手动发起消息且勾选仅用知识库（origin="human"）
    manual_run = client.post(
        f"/api/conversations/{chat}/messages",
        json={"content": "仅查正式知识库", "request_key": "manual-ko-1", "knowledge_only": True},
    ).json()
    assert manual_run["origin"] == "human"
    services.jobs.claim("manual-ko-worker", run_id=manual_run["id"], generation=manual_run["generation"])
    context = RunContext(
        run_id=manual_run["id"],
        root_id=manual_run["id"],
        worker_id="manual-ko-worker",
        jobs=services.jobs,
        knowledge=services.knowledge,
        sources=services.sources,
        gateway=services.gateway,
    )
    prepare_resources(context)
    rt = SimpleNamespace(context=context, tool_call_id="manual-ko-ref", state={})
    with pytest.raises(PermissionError, match="读取许可"):
        search_references.func(query="熔断阈值", scope="material", runtime=rt)

    # P1-6：写入一条更新时间戳的 evolution_review 运行，验证 exclude_kind 在 SQL 分页层过滤
    with services.sessions.begin() as session:
        agent_row = session.get(Run, manual_run["id"])
        evo_id = "evo-review-page-test-1"
        session.add(
            Run(
                id=evo_id,
                root_id=evo_id,
                parent_id=None,
                conversation_id=chat,
                checkpoint_id=evo_id,
                kind="evolution_review",
                origin="automatic",
                status="completed",
                lifecycle_state="active",
                generation=0,
                task="后台复盘",
                input_data={},
                budgets=agent_row.budgets,
                outcome={"kind": "evolution_review"},
                created_at=datetime.now(UTC) + timedelta(seconds=10),
            )
        )
    page_all = client.get(f"/api/runs/page?conversation_id={chat}&roots_only=true&limit=1").json()
    assert page_all["items"][0]["kind"] == "evolution_review"
    page_filtered = client.get(
        f"/api/runs/page?conversation_id={chat}&roots_only=true&exclude_kind=evolution_review&limit=1"
    ).json()
    assert len(page_filtered["items"]) == 1
    assert page_filtered["items"][0]["id"] == manual_run["id"]
    assert page_filtered["items"][0]["kind"] != "evolution_review"


def test_run_summary_captured_sources_screenshots_and_tool_call_details(client, services):
    """任务详情返回抓取来源、截图预览及出错工具摘要；单步工具详情按需拉取，过期运行返回 410。"""
    from knowledgeops_agent.persistence.models import Run, RunArtifact, Source, utcnow

    conv = services.jobs.create_conversation("浏览器抓取与工具展开回归")
    src = services.sources.import_text(
        "Python 3.12 官方文档",
        "Python 3.12 新增功能摘要。",
        kind="web",
        origin="https://docs.python.org/3/whatsnew/3.12.html",
        conversation_id=conv["id"],
    )
    run = client.post(
        f"/api/conversations/{conv['id']}/messages",
        json={"content": "核对浏览器抓取与工具报错", "request_key": "run-detail-ux-1"},
    ).json()
    services.jobs.claim("detail-ux-worker", run_id=run["id"], generation=run["generation"])
    # 只读已有材料不会被算为本次抓拍；显式重新采集即使去重也算产出。
    detail = services.sources.get_source(src["id"], root_id=run["id"])
    services.sources.read_segment(detail["segments"][0]["id"], root_id=run["id"])
    assert client.get(f"/api/runs/{run['id']}/summary").json()["captured_sources"] == []
    services.sources.retain_source(src["id"], root_id=run["id"], record_run_capture=True)
    # 登记截图产物与一条失败工具调用事件
    with services.sessions.begin() as session:
        shot = RunArtifact(
            run_id=run["id"],
            kind="browser_screenshot",
            content_hash="a" * 64,
            content="",
            content_storage_key="dummy-shot.png",
        )
        session.add(shot)
        session.flush()
        shot_id = shot.id
    services.jobs.append_event(
        run["id"],
        "tool_started",
        {
            "tool_call_id": "call-err-1",
            "name": "read_source",
            "summary": "seg-123",
            "args": {"segment_id": "seg-123"},
        },
    )
    services.jobs.append_event(
        run["id"],
        "tool_finished",
        {
            "tool_call_id": "call-err-1",
            "name": "read_source",
            "status": "error",
            "summary": "seg-123",
            "duration_ms": 28,
            "content": json.dumps(
                {"error": "该材料片段已在知识库中排除检索，不可读取。", "type": "PermissionError"},
                ensure_ascii=False,
            ),
        },
    )

    summary = client.get(f"/api/runs/{run['id']}/summary")
    assert summary.status_code == 200, summary.text
    body = summary.json()
    assert len(body["captured_sources"]) == 1
    cap = body["captured_sources"][0]
    assert cap["version_id"] == src["version_id"]
    assert cap["id"] == src["id"]
    # 三层存储模型：普通会话导入材料直接进入材料库。
    assert cap["independently_saved"] is True
    assert cap["view_url"] == f"/sources/{src['id']}"
    assert [s["id"] for s in body["screenshots"]] == [shot_id]
    assert body["tools"][0]["status"] == "error"
    assert "PermissionError: 该材料片段已在知识库中排除检索，不可读取。" in (body["tools"][0]["error"] or "")

    # 单步详情按需拉取返回完整入参与脱敏输出
    step = client.get(f"/api/runs/{run['id']}/tools/call-err-1")
    assert step.status_code == 200, step.text
    assert step.json()["args"] == {"segment_id": "seg-123"}
    assert "排除检索" in step.json()["output"]
    assert client.get(f"/api/runs/{run['id']}/tools/non-existent-call").status_code == 404

    # 保存到材料库后 independently_saved 变为 True；软删后不再出现在 captured_sources
    assert client.post(f"/api/sources/{src['id']}/save").status_code == 200
    assert client.get(f"/api/runs/{run['id']}/summary").json()["captured_sources"][0]["independently_saved"] is True
    with services.sessions.begin() as session:
        session.get(Source, src["id"]).deleted_at = utcnow()
    assert client.get(f"/api/runs/{run['id']}/summary").json()["captured_sources"] == []

    # 详情过期运行拒绝单步详情读取（410）
    with services.sessions.begin() as session:
        session.get(Run, run["id"]).lifecycle_state = "expired"
    assert client.get(f"/api/runs/{run['id']}/tools/call-err-1").status_code == 410


def test_rag_status_index_queue_aligns_with_library_assets_and_separates_ephemeral(client, services):
    """检索页顶栏队列 KPI 仅统计已入库资产，与下方资产列表一致；历史会话独占材料失败单列 ephemeral_failed。"""
    from knowledgeops_agent.persistence.models import RagIndexJob

    conv = services.jobs.create_conversation("队列口径回归")
    ephemeral = services.sources.import_text("历史材料", "仅挂在旧会话里的正文。", conversation_id=conv["id"])
    conversation_only(services.sessions, ephemeral, conv["id"])
    saved = services.sources.import_text("已入库正式材料", "已保存到材料库的正文。")
    assert client.post(f"/api/sources/{saved['id']}/save").status_code == 200

    with services.sessions.begin() as session:
        session.add(
            RagIndexJob(
                asset_kind="source",
                asset_id=ephemeral["id"],
                version_id=ephemeral["version_id"],
                status="failed",
                attempts=3,
                last_error="嵌入请求暂时失败",
            )
        )
        session.add(
            RagIndexJob(
                asset_kind="source",
                asset_id=saved["id"],
                version_id=saved["version_id"],
                status="ready",
                attempts=1,
            )
        )

    status = client.get("/api/retrieval/status").json()
    failed_assets = client.get("/api/retrieval/assets?status=failed").json()
    assert failed_assets["total"] == 0
    assert status["index_queue"]["failed"] == 0
    assert status["index_queue"]["ready"] == 1
    assert status["index_queue"]["ephemeral_failed"] == 1


def test_run_process_returns_chronological_segments_and_guards_boundaries(client, services):
    """GET /api/runs/{id}/process 按事件序号还原交替思考与工具组，并处理截断、无思考、404 与过期边界。"""
    from knowledgeops_agent.persistence.models import Run

    conv = services.jobs.create_conversation("思考与工具时间线回归")
    run = client.post(
        f"/api/conversations/{conv['id']}/messages",
        json={"content": "核对多轮思考与工具分组", "request_key": "run-process-1"},
    ).json()
    services.jobs.claim("process-worker", run_id=run["id"], generation=run["generation"])
    # 交替写入：思考1 -> 工具组1(两步，其中一步出错) -> 思考2 -> 工具组2(一步未结束)
    services.jobs.append_event(run["id"], "reasoning_delta", {"text": "第一轮先检索"})
    services.jobs.append_event(run["id"], "reasoning_delta", {"text": "渠道 B 故障资料。"})
    services.jobs.append_event(
        run["id"],
        "tool_started",
        {"tool_call_id": "c1", "name": "search_references", "summary": "渠道 B 超时"},
    )
    services.jobs.append_event(
        run["id"],
        "tool_started",
        {"tool_call_id": "c2", "name": "read_source", "summary": "seg-4"},
    )
    services.jobs.append_event(
        run["id"],
        "tool_finished",
        {"tool_call_id": "c1", "name": "search_references", "status": "ok", "duration_ms": 120},
    )
    services.jobs.append_event(
        run["id"],
        "tool_finished",
        {
            "tool_call_id": "c2",
            "name": "read_source",
            "status": "error",
            "duration_ms": 35,
            "content": json.dumps({"type": "PermissionError", "error": "该分块已排除检索"}, ensure_ascii=False),
        },
    )
    services.jobs.append_event(run["id"], "reasoning_delta", {"text": "第二轮确认不可读分块，不再猜测。"})
    services.jobs.append_event(
        run["id"],
        "tool_started",
        {"tool_call_id": "c3", "name": "read_knowledge", "summary": "doc-1"},
    )
    with services.sessions.begin() as session:
        session.get(Run, run["id"]).status = "completed"

    res = client.get(f"/api/runs/{run['id']}/process")
    assert res.status_code == 200, res.text
    payload = res.json()
    assert payload["details_available"] is True
    assert payload["tool_count"] == 3
    assert payload["truncated"] is False
    segs = payload["segments"]
    assert [s["kind"] for s in segs] == ["reasoning", "tool_group", "reasoning", "tool_group"]
    assert segs[0]["round"] == 1 and segs[0]["text"] == "第一轮先检索渠道 B 故障资料。"
    assert [item["id"] for item in segs[1]["items"]] == ["c1", "c2"]
    assert segs[1]["items"][0]["status"] == "returned" and segs[1]["items"][0]["duration_ms"] == 120
    assert segs[1]["items"][1]["status"] == "error"
    assert "PermissionError: 该分块已排除检索" in (segs[1]["items"][1]["error"] or "")
    assert segs[2]["round"] == 2 and "不再猜测" in segs[2]["text"]
    assert segs[3]["items"][0]["status"] == "unsettled"

    # 逆向 1：不存在的 run_id 返回 404
    assert client.get("/api/runs/non-existent-run-id/process").status_code == 404

    # 逆向 2：海量思考字符触发上限截断
    big_run = client.post(
        f"/api/conversations/{conv['id']}/messages",
        json={"content": "超长思考截断测试", "request_key": "run-process-big"},
    ).json()
    services.jobs.append_event(big_run["id"], "reasoning_delta", {"text": "思" * 90000})
    big_payload = client.get(f"/api/runs/{big_run['id']}/process").json()
    assert big_payload["truncated"] is True
    assert big_payload["reasoning_chars"] == 80000

    # 逆向 3：历史旧运行无思考事件，仅返回工具分组
    tool_only = client.post(
        f"/api/conversations/{conv['id']}/messages",
        json={"content": "仅工具运行", "request_key": "run-process-tool-only"},
    ).json()
    services.jobs.append_event(
        tool_only["id"],
        "tool_started",
        {"tool_call_id": "t-only", "name": "read_file", "summary": "a.md"},
    )
    services.jobs.append_event(
        tool_only["id"],
        "tool_finished",
        {"tool_call_id": "t-only", "name": "read_file", "status": "ok", "duration_ms": 12},
    )
    only_payload = client.get(f"/api/runs/{tool_only['id']}/process").json()
    assert [s["kind"] for s in only_payload["segments"]] == ["tool_group"]
    assert only_payload["reasoning_chars"] == 0

    # 逆向 4：详情过期运行返回 details_available=False 且不泄露旧事件
    with services.sessions.begin() as session:
        session.get(Run, run["id"]).lifecycle_state = "expired"
    expired_payload = client.get(f"/api/runs/{run['id']}/process").json()
    assert expired_payload["details_available"] is False
    assert expired_payload["segments"] == []


def test_run_summary_includes_evolution_review_changes_inline(client, services):
    """evolution_review 类型的 Run 在 /summary 中内联返回复盘任务状态、计数与变更明细。"""
    from knowledgeops_agent.persistence.models import EvolutionChange, EvolutionJob, Run, new_id

    conv = services.jobs.create_conversation("复盘结果内联回归")
    run_id = new_id()
    job_id = new_id()
    with services.sessions.begin() as session:
        session.add(
            Run(
                id=run_id,
                root_id=run_id,
                conversation_id=conv["id"],
                checkpoint_id=run_id,
                origin="system",
                kind="evolution_review",
                task="后台复盘技能",
                input_data={"job_type": "skill_review"},
                budgets={"model_requests": 3, "tool_calls": 6, "searches": 0, "active_seconds": 180},
                status="completed",
                outcome={"kind": "evolution_review"},
            )
        )
        session.flush()
        session.add(
            EvolutionJob(
                id=job_id,
                run_id=run_id,
                conversation_id=conv["id"],
                job_type="skill_review",
                trigger_kind="auto_threshold",
                status="completed",
                cursor_from={},
                result_summary={"applied": 1},
            )
        )
        session.flush()
        session.add(
            EvolutionChange(
                id=new_id(),
                job_id=job_id,
                conversation_id=conv["id"],
                target_kind="skill",
                target_id="deep-research",
                action="patch",
                review_state="applied",
                base_revision=1,
                applied_revision=2,
                diff_summary={"reason_code": "automatic_write", "reason": "补充不可读片段标注规则"},
                evidence_refs={},
                security_scan_result={"passed": True, "reasons": []},
                idempotency_key="evo-change-inline-test-1",
            )
        )

    res = client.get(f"/api/runs/{run_id}/summary")
    assert res.status_code == 200, res.text
    evo = res.json()["evolution_review"]
    assert evo is not None
    assert evo["job"]["id"] == job_id
    assert evo["job"]["job_type"] == "skill_review"
    assert evo["counts"]["applied"] == 1
    assert len(evo["changes"]) == 1
    assert evo["changes"][0]["target_id"] == "deep-research"
    assert evo["changes"][0]["applied_revision"] == 2


def test_evidence_api_exposes_workspace_path_for_local_source_and_knowledge(client, services):
    """GET /api/evidence/{id} 为本地导入材料与知识库文章返回工作区实际文件路径。"""
    from sqlalchemy import update

    from knowledgeops_agent.persistence.models import KnowledgeDocument, KnowledgeVersion

    conv = services.jobs.create_conversation("引用工作区路径回归")
    src = services.sources.import_text("本地故障复盘", "触发原因为渠道 B TLS 抖动。", conversation_id=conv["id"])
    doc = _publish_doc(services, title="支付规范文档", body="必须设置显式 read_timeout。")
    with services.sessions.begin() as session:
        session.get(KnowledgeDocument, doc["id"]).workspace_path = f"knowledge/documents/{doc['id']}.md"

    run = client.post(
        f"/api/conversations/{conv['id']}/messages",
        json={"content": "读取引用路径", "request_key": "evidence-path-1"},
    ).json()
    services.jobs.claim("evidence-path-worker", run_id=run["id"], generation=run["generation"])

    detail = services.sources.get_source(src["id"], root_id=run["id"])
    src_ev = legacy_read(services.sources, detail["segments"][0]["id"], root_id=run["id"])
    src_ev_resp = client.get(f"/api/evidence/{src_ev['evidence_id']}")
    assert src_ev_resp.status_code == 200, src_ev_resp.text
    assert (src_ev_resp.json().get("workspace_path") or "").startswith("uploads/originals/")

    kb_read = legacy_read(services.knowledge, doc["id"], root_id=run["id"])
    kb_ev_resp = client.get(f"/api/evidence/{kb_read['evidence_id']}")
    assert kb_ev_resp.status_code == 200, kb_ev_resp.text
    assert kb_ev_resp.json().get("workspace_path") == f"knowledge/documents/{doc['id']}.md"

    # 若工作区可编辑路径为空，则回退到不可变版本文件路径
    with services.sessions.begin() as session:
        session.get(KnowledgeDocument, doc["id"]).workspace_path = None
        session.execute(
            update(KnowledgeVersion)
            .where(KnowledgeVersion.id == doc["version_id"])
            .values(body_storage_key=f"knowledge/versions/{doc['version_id']}.md")
        )
    fallback_resp = client.get(f"/api/evidence/{kb_read['evidence_id']}")
    assert fallback_resp.status_code == 200
    assert fallback_resp.json().get("workspace_path") == f"knowledge/versions/{doc['version_id']}.md"


def test_mounted_knowledge_instruction_allows_web_fallback_unless_knowledge_only(client, services):
    """挂载知识库且未勾选仅使用已有知识库时，明确允许联网补充并区分来源；勾选 knowledge_only 时禁止外推。"""
    conv = services.jobs.create_conversation("挂载知识库联网分流回归")
    col = client.post("/api/retrieval/collections", json={"name": "专题集", "description": ""}).json()
    captured: list[dict] = []

    class CaptureProvider(BriefReader):
        def stream(self, messages, **kwargs):
            captured.append(fixed_task_info(messages)["mounted_knowledge"])
            yield AIMessageChunk("收到。")

    services.gateway.enabled, services.gateway.client = True, CaptureProvider()

    # 1. 默认 knowledge_only=False：允许知识库 + 联网补充
    run_open = client.post(
        f"/api/conversations/{conv['id']}/messages",
        json={
            "content": "查一下专题与最新行业方案",
            "request_key": "mount-web-allowed",
            "rag_scope": "collections",
            "collection_ids": [col["id"]],
            "knowledge_only": False,
        },
    ).json()
    execute_run(run_open["id"], run_open["generation"], services=services, checkpointer=InMemorySaver())
    assert captured[-1]["web_allowed"] is True
    assert "可继续调用已启用的联网搜索或浏览器取证工具补充" in captured[-1]["instruction"]

    # 2. 显式 knowledge_only=True：仅用已有知识库
    run_strict = client.post(
        f"/api/conversations/{conv['id']}/messages",
        json={
            "content": "仅用知识库核对",
            "request_key": "mount-web-strict",
            "rag_scope": "collections",
            "collection_ids": [col["id"]],
            "knowledge_only": True,
        },
    ).json()
    execute_run(run_strict["id"], run_strict["generation"], services=services, checkpointer=InMemorySaver())
    assert captured[-1]["web_allowed"] is False
    assert "开启仅使用已有知识库" in captured[-1]["instruction"]


def test_research_focus_updates_live_brief_and_preserves_old_revisions(client, services):
    """长研发目标自动生成紧凑短标题；set_research_focus 追加简报修订且保留已有历史。"""
    from types import SimpleNamespace

    from knowledgeops_agent.harness.runtime.state import RunContext
    from knowledgeops_agent.research.contracts import StartResearch
    from knowledgeops_agent.research.service import ResearchService
    from knowledgeops_agent.research.tools import set_research_focus

    conv = services.jobs.create_conversation("研发短标题与简报补全测试")
    long_goal = (
        "面向 3 周后的双 11 大促（目标峰值 3500 QPS），综合评审当前支付网关在防雪崩与跨渠道防重扣款方面的真实隐患。"
        "请基于 6 份专题资料完成配置冲突核对、定量容量核算与 RFC-A/B 取舍建议。"
    )
    research = ResearchService(services.sessions, services.jobs)
    task = research.start_from_chat(
        conv["id"],
        StartResearch(operation_id="short-title-op-1", goal=long_goal, source_ids=[], auto_run=False),
    )
    assert len(task["title"]) <= 48
    assert task["head"]["state"]["brief"]["goal"] == long_goal

    from fixtures.research_revisions import append_legacy_brief

    revised = append_legacy_brief(services, task, {"constraints": "用户硬约束：距离封网仅 3 周"})
    run = client.post(
        f"/api/conversations/{conv['id']}/messages",
        json={"content": "先分析范围并匹配专业方法", "request_key": "focus-brief-run-1"},
    ).json()
    services.jobs.claim("focus-brief-worker", run_id=run["id"], generation=run["generation"])
    context = RunContext(
        run_id=run["id"],
        root_id=run["id"],
        worker_id="focus-brief-worker",
        jobs=services.jobs,
        knowledge=services.knowledge,
        sources=services.sources,
        gateway=services.gateway,
    )
    rt = SimpleNamespace(context=context, tool_call_id="call-focus-brief-1", state={})
    res = set_research_focus.func(
        phase="investigation",
        capabilities=["technical_research"],
        reason="结合 6 份支付资料进入技术调研并补全空白简报",
        scope="6 份支付网关压测、配置与 RFC 专题材料",
        constraints="对话已明确封网降为两周",
        acceptance_criteria="全部结论锚定固定版本证据",
        next_action="逐项核对生产 YAML 与 V2 规范冲突",
        runtime=rt,
    )
    assert res["capabilities"] == ["technical_research"]
    assert res["filled_brief_fields"] == ["scope", "acceptance_criteria", "next_action"]

    # 幂等重放不重复写修订
    replayed = set_research_focus.func(
        phase="investigation",
        capabilities=["technical_research"],
        reason="结合 6 份支付资料进入技术调研并补全空白简报",
        scope="6 份支付网关压测、配置与 RFC 专题材料",
        constraints="对话已明确封网降为两周",
        acceptance_criteria="全部结论锚定固定版本证据",
        next_action="逐项核对生产 YAML 与 V2 规范冲突",
        runtime=rt,
    )
    assert replayed == res

    latest = research.get(task["id"])
    brief = latest["head"]["state"]["brief"]
    assert latest["head"]["id"] == res["revision_id"]
    assert latest["head"]["number"] > revised["head"]["number"]
    assert brief["goal"] == long_goal
    assert brief["constraints"] == "对话已明确封网降为两周"
    assert research.revision(task["id"], task["main_branch_id"], revised["head"]["id"])["state"]["brief"]["constraints"] == "用户硬约束：距离封网仅 3 周"
    assert brief["scope"] == "6 份支付网关压测、配置与 RFC 专题材料"
    assert brief["acceptance_criteria"] == "全部结论锚定固定版本证据"
    assert brief["next_action"] == "逐项核对生产 YAML 与 V2 规范冲突"


def test_set_research_focus_rejects_non_research_run(client, services):
    """逆向：非研发会话中的运行调用 set_research_focus 必须拒绝。"""
    from types import SimpleNamespace

    from knowledgeops_agent.harness.runtime.state import RunContext
    from knowledgeops_agent.research.tools import set_research_focus

    plain_conv = services.jobs.create_conversation("普通对话")
    plain_run = client.post(
        f"/api/conversations/{plain_conv['id']}/messages",
        json={"content": "普通提问", "request_key": "plain-focus-deny-1"},
    ).json()
    assert services.jobs.claim("plain-worker", run_id=plain_run["id"], generation=plain_run["generation"]) is not None
    plain_ctx = RunContext(
        run_id=plain_run["id"],
        root_id=plain_run["id"],
        worker_id="plain-worker",
        jobs=services.jobs,
        knowledge=services.knowledge,
        sources=services.sources,
        gateway=services.gateway,
    )
    with pytest.raises(PermissionError, match="未绑定"):
        set_research_focus.func(
            phase="investigation",
            capabilities=["technical_research"],
            reason="非研发尝试调用",
            runtime=SimpleNamespace(context=plain_ctx, tool_call_id="deny-1", state={}),
        )
