"""冻结布局、供应商消息、超长继承目录裁剪与 7bef6bb 布局 0 兼容的回归合同。"""

import hashlib
import json
from pathlib import Path
from types import SimpleNamespace

import pytest
from fixtures.prompt_layout import fixed_task_info
from langchain_core.messages import (
    AIMessage,
    AIMessageChunk,
    HumanMessage,
    ToolMessage,
    messages_from_dict,
)
from langgraph.checkpoint.memory import InMemorySaver
from sqlalchemy import func, select
from test_runtime import runtime_services as _runtime_services
from test_runtime import setup_run

from knowledgeops_agent.harness.context.capacity import ContextCapacityExceeded, ModelCapacity
from knowledgeops_agent.harness.models.deepseek import DeepSeekClient
from knowledgeops_agent.harness.models.gateway import ModelCallUncertain
from knowledgeops_agent.harness.models.steps import _digest as step_digest
from knowledgeops_agent.harness.runtime.resources import ResourceService, content_hash
from knowledgeops_agent.persistence.models import (
    ContinuationSnapshot,
    Conversation,
    ModelStep,
    Run,
    RunArtifact,
    RunResourceSnapshot,
)

runtime_services = _runtime_services
LEGACY_BASELINE_PATH = Path(__file__).parent / "fixtures" / "legacy_v0_baseline_7bef6bb.json"


def _sha256_json(value) -> str:
    return hashlib.sha256(
        json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode("utf-8")
    ).hexdigest()


def _replace_json(value, replacements: dict[str, str]):
    raw = json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    for old, new in replacements.items():
        raw = raw.replace(old, new)
    return json.loads(raw)


def _freeze_legacy_packless_manifest(context, baseline):
    """从 7bef6bb 原始模型请求提取冻结正文，保留旧布局逐字节对账。"""
    system = baseline["normalized_model_step_request_snapshot"]["messages"][0]["data"]["content"]
    frozen = ResourceService(context.jobs.sessions).ensure(context)
    frozen.pop("feature_packs")
    frozen.pop("feature_tool_ids")
    policy = system.split("<application_policy>\n", 1)[1].split("\n</application_policy>", 1)[0]
    heading, body = policy.split("\n", 1)
    _, version, digest = heading[1:-1].split("；")
    frozen["policy"] = {
        "version": version.removeprefix("版本="),
        "sha256": digest.removeprefix("SHA-256="),
        "content": body,
        "resource": "knowledgeops_agent/prompts/knowledge_policy.md",
    }
    assert hashlib.sha256(body.encode()).hexdigest() == frozen["policy"]["sha256"]
    for key, tag in (("system", "operating_instructions"), ("retrieval", "retrieval_guidance")):
        frozen["prompts"][key] = system.split(f"<{tag}>\n", 1)[1].split(f"\n</{tag}>", 1)[0]
    with context.jobs.sessions.begin() as session:
        row = session.get(RunResourceSnapshot, context.root_id)
        row.content, row.content_hash = frozen, content_hash(frozen)


def _seed_continuation(context, run, *, material_refs: list, artifact_ids: list) -> None:
    """在指定根运行上挂载带有继承目录的延续快照。"""
    with context.jobs.sessions.begin() as session:
        seed_run = Run(
            id="seed-prev-" + run["id"][:12],
            root_id="seed-prev-" + run["id"][:12],
            checkpoint_id="seed-prev-" + run["id"][:12],
            conversation_id=run["conversation_id"],
            conversation_sequence=None,
            execution_sequence=0,
            request_key="seed-prev-key-" + run["id"][:12],
            kind="agent",
            task="前序会话",
            input_data={
                "publication_mode": "preview",
                "knowledge_only": False,
                "delegation": False,
                "source_ids": [],
            },
            budgets={"model_requests": 10, "tool_calls": 10, "searches": 0},
            status="completed",
            created_at=context.jobs.now(),
        )
        session.add(seed_run)
        session.flush()
        content = {
            "messages": [],
            "summary": "",
            "artifact_ids": artifact_ids,
            "material_refs": material_refs,
            "draft_refs": [],
            "outcome": {},
            "task_notes": {},
            "task_history": {},
        }
        snapshot = ContinuationSnapshot(
            id="snap-" + run["id"][:12],
            conversation_id=run["conversation_id"],
            run_id=seed_run.id,
            generation=1,
            parent_snapshot_id=None,
            covered_sequence=0,
            content=content,
            content_hash=content_hash(content),
        )
        session.add(snapshot)
        session.flush()
        db_run = session.get(Run, run["id"])
        db_run.continuation_snapshot_id = snapshot.id
        db_run.continuation_bound = True
        conv = session.get(Conversation, run["conversation_id"])
        conv.latest_snapshot_id = snapshot.id


def test_runtime_prompt_prefix_is_stable_and_tail_is_ephemeral(runtime_services):
    module, context, run = setup_run(runtime_services)
    source = context.sources.list_sources()[0]
    segment = context.sources.get_source(source["id"])["segments"][0]
    requests = []
    client = DeepSeekClient(model="deepseek-flash", api_key="offline-test")

    class Provider:
        _get_request_payload = client._get_request_payload

        def bind_tools(self, tools):
            self.tools = tools
            return self

        def stream(self, messages, **kwargs):
            requests.append(context.gateway.provider_payload(messages, tools=self.tools, **kwargs))
            if len(requests) == 1:
                yield AIMessageChunk(
                    content="",
                    additional_kwargs={"reasoning_content": "应先读取固定材料"},
                    tool_call_chunks=[{
                        "name": "read_source", "args": json.dumps({"segment_id": segment["id"]}),
                        "id": "read-fixed", "index": 0,
                    }],
                )
            else:
                assert isinstance(messages[-1], ToolMessage)
                yield AIMessageChunk(content="材料已读。")

    context.gateway.client = Provider()
    graph = module.build_agent(context, checkpointer=InMemorySaver())
    config = {"configurable": {"thread_id": run["id"]}}
    history = [
        HumanMessage("历史问题"),
        AIMessage("旧答案", additional_kwargs={"reasoning_content": "前序推理"}),
        HumanMessage("读取材料"),
    ]
    graph.invoke({"messages": history}, config, context=context)

    first, second = (request["messages"] for request in requests)
    assert json.dumps(first[:3], ensure_ascii=False).encode() == json.dumps(
        second[:3], ensure_ascii=False
    ).encode()
    assert requests[0]["tools"] == requests[1]["tools"]
    assert [message["role"] for message in first] == ["system", "user", "assistant", "user"]
    assert [message["role"] for message in second] == [
        "system", "user", "assistant", "user", "assistant", "tool",
    ]
    assert second[3]["content"] == "读取材料"
    assert second[2]["reasoning_content"] == "前序推理"
    assert second[-2]["reasoning_content"] == "应先读取固定材料"
    assert second[-2]["tool_calls"][0]["id"] == second[-1]["tool_call_id"] == "read-fixed"
    before, after = [
        json.loads(step[-1]["content"].rsplit("\n应用附加状态：\n", 1)[1])
        for step in (first, second)
    ]
    for key in ("models_remaining", "tools_remaining"):
        assert before["controls"][key] == after["controls"][key] + 1
    # 未撤回工具时不重复发送冗长 unavailable_tools 映射，空默认项不进入尾部。
    assert "unavailable_tools" not in before["controls"]
    assert "deferred_tools" not in before
    assert not before.get("evidence_catalog")
    # 活跃未压缩工具循环中，已在 ToolMessage 原文可见的证据只报精简状态，避免逐步重发全目录。
    assert not after.get("evidence_catalog")
    assert after["evidence_catalog_status"]["total"] == 1
    assert after["evidence_catalog_status"]["read_tool"] == "list_evidence"
    records = context.gateway.ledger.records(root_id=run["id"])
    assert len(records) == 2
    for record in records:
        components = record["request"]["capacity"]["components"]
        assert components["required_background"] > 0
        assert components["optional_background"] >= 0
    checkpoint = graph.get_state(config).values
    assert checkpoint["messages"][2].content == "读取材料"
    assert "应用附加状态" not in str(checkpoint)


def test_oversized_inherited_catalog_is_trimmable_and_rereadable_without_blocking_followup(
    runtime_services,
):
    module, context, run = setup_run(runtime_services, budgets={"model_requests": 8, "tool_calls": 8})
    # 使用紧工作窗口验证超窗继承目录（1500 项材料 + 1500 项产物，远超 20K 窗口）不阻断短追问。
    context.gateway.capacity = ModelCapacity(
        working_window=20000,
        output_reserve=1000,
        framing_reserve=100,
        optional_background_tokens=2000,
        prompt_layout_version=1,
    )
    material_refs = [
        {"kind": "source_segment", "id": f"seg-{i:04d}-" + "a" * 24} for i in range(1500)
    ]
    artifact_ids = [f"art-{i:04d}-" + "b" * 24 for i in range(1500)]
    _seed_continuation(context, run, material_refs=material_refs, artifact_ids=artifact_ids)

    source = context.sources.list_sources()[0]
    segment = context.sources.get_source(source["id"])["segments"][0]
    sent_requests = []
    client = DeepSeekClient(model="deepseek-flash", api_key="offline-test")

    class TwoStepProvider:
        _get_request_payload = client._get_request_payload

        def bind_tools(self, tools):
            self.tools = tools
            return self

        def stream(self, messages, **kwargs):
            sent_requests.append(context.gateway.provider_payload(messages, tools=self.tools, **kwargs))
            if len(sent_requests) == 1:
                yield AIMessageChunk(
                    content="",
                    additional_kwargs={"reasoning_content": "先读一段材料再回答。"},
                    tool_call_chunks=[{
                        "name": "read_source",
                        "args": json.dumps({"segment_id": segment["id"]}),
                        "id": "call-r1",
                        "index": 0,
                    }],
                )
            else:
                yield AIMessageChunk(content="已完成短追问核对。")

    context.gateway.client = TwoStepProvider()
    graph = module.build_agent(context, checkpointer=InMemorySaver())
    config = {"configurable": {"thread_id": run["id"]}}
    result = graph.invoke({"messages": [HumanMessage("继续分析核心结论")]}, config, context=context)
    assert result["messages"][-1].content == "已完成短追问核对。"
    assert len(sent_requests) == 2

    # 系统消息的固定任务信息绝不包含继承目录，固定前缀在两步间逐字节一致。
    sys_first = sent_requests[0]["messages"][0]["content"]
    sys_second = sent_requests[1]["messages"][0]["content"]
    assert sys_first == sys_second
    fixed_info = json.loads(sys_first.split("\n程序提供的固定任务信息：\n", 1)[1])
    assert "inherited_materials" not in fixed_info
    assert "inherited_artifacts" not in fixed_info
    assert "seg-0000" not in sys_first
    assert "art-0000" not in sys_first

    tail_first = json.loads(sent_requests[0]["messages"][-1]["content"].rsplit("\n应用附加状态：\n", 1)[1])
    tail_second = json.loads(sent_requests[1]["messages"][-1]["content"].rsplit("\n应用附加状态：\n", 1)[1])
    assert len(tail_first.get("inherited_materials", [])) <= 8
    assert len(tail_first.get("inherited_artifacts", [])) <= 8
    omitted = tail_first["background_omitted"]
    assert omitted["read_tool"] == "read_tool_result"
    assert omitted["artifact_id"]
    # 相同未变继承目录在两步间复用同一背景产物，不重复落库。
    assert tail_second["background_omitted"]["artifact_id"] == omitted["artifact_id"]
    with context.jobs.sessions() as session:
        bg_count = session.scalar(
            select(func.count())
            .select_from(RunArtifact)
            .where(RunArtifact.run_id == run["id"], RunArtifact.kind == "context_background")
        )
    assert bg_count == 1

    # 补读指针可经 read_tool_result 完整取回全部 1500 项，且跨 root 读取受权限隔离。
    chunks = []
    start = 0
    while True:
        page = module.read_tool_result.func(
            artifact_id=omitted["artifact_id"],
            start=start,
            runtime=SimpleNamespace(context=context),
        )
        chunks.append(page["text"])
        if page["next_start"] is None:
            break
        start = page["next_start"]
    archived = json.loads("".join(chunks))
    assert len(archived["inherited_materials"]) == 1500
    assert len(archived["inherited_artifacts"]) == 1500
    assert archived["inherited_materials"][-1]["id"] == material_refs[-1]["id"]

    other_chat = context.jobs.create_conversation("隔离会话")
    other_run = context.jobs.enqueue(other_chat["id"], "其他任务", request_key="other-root-key")
    with pytest.raises(PermissionError, match="another root task"):
        context.jobs.read_artifact(omitted["artifact_id"], root_id=other_run["id"])


def test_oversized_required_input_still_rejected_before_model_call(runtime_services):
    # 逆向：必要输入本身超过工作窗口时，即使已裁剪可选背景，仍在摘要与模型调用前拒绝。
    module, oversized_ctx, oversized_run = setup_run(runtime_services, budgets={"model_requests": 4})
    oversized_ctx.gateway.capacity = ModelCapacity(
        working_window=20000,
        output_reserve=1000,
        framing_reserve=100,
        optional_background_tokens=2000,
        prompt_layout_version=1,
    )
    material_refs = [
        {"kind": "source_segment", "id": f"seg-{i:04d}-" + "a" * 24} for i in range(50)
    ]
    artifact_ids = [f"art-{i:04d}-" + "b" * 24 for i in range(50)]
    _seed_continuation(
        oversized_ctx, oversized_run, material_refs=material_refs, artifact_ids=artifact_ids
    )

    class NeverCalledProvider:
        calls = 0

        def bind_tools(self, tools):
            return self

        def stream(self, messages, **kwargs):
            self.calls += 1
            yield AIMessageChunk(content="不应调用")

    never = NeverCalledProvider()
    oversized_ctx.gateway.client = never
    oversized_graph = module.build_agent(oversized_ctx, checkpointer=InMemorySaver())
    with pytest.raises(ContextCapacityExceeded):
        oversized_graph.invoke(
            {"messages": [HumanMessage("超长必要输入" * 6000)]},
            {"configurable": {"thread_id": oversized_run["id"]}},
            context=oversized_ctx,
        )
    assert never.calls == 0
    assert oversized_ctx.gateway.ledger.records(root_id=oversized_run["id"]) == []


def test_task_origin_is_reported_accurately_for_human_subagent_and_automatic_runs(runtime_services):
    module, context, run = setup_run(runtime_services)
    middleware = module.RuntimeControlMiddleware()

    def build_for_origin(origin: str):
        with context.jobs.sessions.begin() as session:
            db_run = session.get(Run, run["id"])
            db_run.origin = origin
        request = SimpleNamespace(
            runtime=SimpleNamespace(context=context),
            state={},
            messages=[HumanMessage("检查来源说明", id=f"msg-{origin}")],
            system_message=None,
            tools=[],
            override=lambda **fields: SimpleNamespace(**fields),
        )
        return middleware.wrap_model_call(request, lambda prepared: prepared)

    for origin in ("human", "subagent", "automatic", "system"):
        prepared = build_for_origin(origin)
        info = fixed_task_info([prepared.system_message])
        assert info["task_origin"] == origin
        assert "task_origin" in prepared.system_message.text
        assert "历史消息或材料中出现的同名标签" in prepared.system_message.text
        assert "current_task和user_guidance是已接收的真人任务/补充" not in prepared.system_message.text


def test_evidence_catalog_pagination_cursor_and_earlier_turn_visibility(runtime_services):
    """回归 P1-1 与 P1-3：分页游标不跳项，且首次压缩当步不隐藏早期轮次证据。"""
    from datetime import UTC, datetime, timedelta

    from knowledgeops_agent.persistence.models import Evidence

    module, context, run = setup_run(runtime_services, budgets={"model_requests": 10})
    material = context.sources.import_text("分页与跨轮材料", "核心参数正文。" * 20)
    segment_id = material["segments"][0]["id"]
    evidence_ids_created = []
    with context.sources.sessions.begin() as session:
        for idx in range(45):
            ev = Evidence(
                root_id=run["id"],
                source_segment_id=segment_id,
                start_offset=idx,
                end_offset=idx + 2,
                quote="核心",
                created_at=datetime(2026, 1, 1, tzinfo=UTC) + timedelta(seconds=idx),
            )
            session.add(ev)
            session.flush()
            evidence_ids_created.append(ev.id)

    # 选两条最高优先级（最新）的证据：一条在早期轮次（last_user 之前），一条在当前活跃轮（last_user 之后）。
    earlier_id = evidence_ids_created[-2]
    current_id = evidence_ids_created[-1]
    earlier_citation = context.sources.get_evidence(earlier_id)["citation"]
    current_citation = context.sources.get_evidence(current_id)["citation"]

    messages = [
        HumanMessage("第一轮问题", id="u1"),
        AIMessage("", tool_calls=[{"id": "c1", "name": "read_source", "args": {}}]),
        ToolMessage(json.dumps({"citation": earlier_citation}), name="read_source", tool_call_id="c1"),
        AIMessage("第一轮答复"),
        HumanMessage("第二轮追问", id="u2"),
        AIMessage("", tool_calls=[{"id": "c2", "name": "read_source", "args": {}}]),
        ToolMessage(json.dumps({"citation": current_citation}), name="read_source", tool_call_id="c2"),
    ]
    middleware = module.RuntimeControlMiddleware()
    # 情况 A：未压缩、非收尾（force_catalog=False）
    req_active = SimpleNamespace(
        runtime=SimpleNamespace(context=context),
        state={"messages": messages, "final_response_feedback": []},
        messages=messages,
        system_message=None,
        tools=[],
        override=lambda **fields: SimpleNamespace(**fields),
    )
    out_active = middleware.wrap_model_call(req_active, lambda prepared: prepared)
    from fixtures.prompt_layout import runtime_background

    bg_active = runtime_background(out_active.messages)
    active_ids = [item["id"] for item in bg_active["evidence_catalog"]]
    assert len(active_ids) == 12
    # 当前轮活跃 ToolMessage 里的证据被跳过；早期轮次可能在本步被压缩，必须保留在目录中。
    assert current_id not in active_ids
    assert earlier_id in active_ids
    assert bg_active["evidence_catalog_status"]["total"] == 45
    assert bg_active["evidence_catalog_status"]["shown"] == 12
    assert "next_offset" not in bg_active["evidence_catalog_status"]

    # 情况 B：已压缩态（force_catalog=True），next_offset 必须等于 shown(12) 而非 40。
    req_compacted = SimpleNamespace(
        runtime=SimpleNamespace(context=context),
        state={
            "messages": messages,
            "final_response_feedback": [],
            "context_compaction": {
                "last_message_id": "u1",
                "summary": "早期摘要",
                "original_artifact_id": "orig-1",
                "summary_artifact_id": "sum-1",
            },
        },
        messages=messages,
        system_message=None,
        tools=[],
        override=lambda **fields: SimpleNamespace(**fields),
    )
    out_compacted = middleware.wrap_model_call(req_compacted, lambda prepared: prepared)
    bg_compacted = runtime_background(out_compacted.messages)
    assert len(bg_compacted["evidence_catalog"]) == 12
    assert bg_compacted["evidence_catalog_status"] == {
        "total": 45,
        "shown": 12,
        "read_tool": "list_evidence",
        "next_offset": 12,
    }


def test_oversized_inherited_catalog_does_not_false_trigger_pressure_in_normal_window(
    runtime_services,
):
    """回归 P1-2：大窗口下超长继承目录先预览折叠再测压力，不误裁 plan/task_notes 且保持产物哈希复用。"""
    module, context, run = setup_run(runtime_services, budgets={"model_requests": 8, "tool_calls": 8})
    # 工作窗口 20K（90% 阈值 18K）：未折叠 1500+1500 项目录约 50K–60K 远超 18K，
    # 预览折叠后远低于 18K；配以小 optional_background_tokens=120，
    # 若在预览前误置 pressure=True 必触发 pressure_trimmed 误裁 plan/task_notes 并破坏缓存哈希。
    context.gateway.capacity = ModelCapacity(
        working_window=20000,
        output_reserve=1000,
        framing_reserve=100,
        optional_background_tokens=120,
        prompt_layout_version=1,
    )
    material_refs = [
        {"kind": "source_segment", "id": f"seg-{i:04d}-" + "a" * 24} for i in range(1500)
    ]
    artifact_ids = [f"art-{i:04d}-" + "b" * 24 for i in range(1500)]
    _seed_continuation(context, run, material_refs=material_refs, artifact_ids=artifact_ids)

    source = context.sources.list_sources()[0]
    segment = context.sources.get_source(source["id"])["segments"][0]
    sent_tails = []
    client = DeepSeekClient(model="deepseek-flash", api_key="offline-test")

    class PlanKeepingProvider:
        _get_request_payload = client._get_request_payload

        def bind_tools(self, tools):
            self.tools = tools
            return self

        def stream(self, messages, **kwargs):
            payload = context.gateway.provider_payload(messages, tools=self.tools, **kwargs)
            tail = json.loads(payload["messages"][-1]["content"].rsplit("\n应用附加状态：\n", 1)[1])
            sent_tails.append(tail)
            if len(sent_tails) == 1:
                yield AIMessageChunk(
                    content="",
                    additional_kwargs={"reasoning_content": "读取一条片段"},
                    tool_call_chunks=[{
                        "name": "read_source",
                        "args": json.dumps({"segment_id": segment["id"]}),
                        "id": "call-p1-2",
                        "index": 0,
                    }],
                )
            else:
                yield AIMessageChunk(content="已完成。")

    context.gateway.client = PlanKeepingProvider()
    graph = module.build_agent(context, checkpointer=InMemorySaver())
    config = {"configurable": {"thread_id": run["id"]}}
    graph.invoke(
        {
            "messages": [HumanMessage("继续核对计划")],
            "plan": [{"step": "必须保留的计划步骤", "status": "active"}],
            "task_notes": {"finding_1": {"content": "必须保留的工作笔记", "source_ids": []}},
        },
        config,
        context=context,
    )
    assert len(sent_tails) == 2
    for tail in sent_tails:
        # 预览后远未触及 262K 窗口 90%，不应误触发 pressure_trimmed 裁剪 plan/task_notes。
        assert tail["plan"] == [{"step": "必须保留的计划步骤", "status": "active"}]
        assert tail["task_notes"]["finding_1"]["content"] == "必须保留的工作笔记"
        assert tail["background_omitted"]["omitted"] == {
            "inherited_materials": 1492,
            "inherited_artifacts": 1492,
        }
    assert sent_tails[0]["background_omitted"]["artifact_id"] == (
        sent_tails[1]["background_omitted"]["artifact_id"]
    )
    with context.jobs.sessions() as session:
        bg_count = session.scalar(
            select(func.count())
            .select_from(RunArtifact)
            .where(RunArtifact.run_id == run["id"], RunArtifact.kind == "context_background")
        )
    assert bg_count == 1


def test_legacy_v0_unbound_next_step_matches_7bef6bb_byte_for_byte(
    runtime_services, monkeypatch, tmp_path
):
    baseline = json.loads(LEGACY_BASELINE_PATH.read_text(encoding="utf-8"))
    for name in ("skills", "mcp"):
        (tmp_path / name).mkdir()
    monkeypatch.setenv("SKILLS_DIRECTORY", str(tmp_path / "skills"))
    monkeypatch.setenv("MCP_DIRECTORY", str(tmp_path / "mcp"))
    jobs, knowledge, sources, ledger = runtime_services
    from knowledgeops_agent.harness.runtime import agent as module

    material = sources.import_text(
        baseline["material"]["title"], baseline["material"]["content"]
    )
    source_id = material["id"]
    segment_id = material["segments"][0]["id"]
    chat = jobs.create_conversation("旧快照逐字节验证")
    reasoning = {
        "model": "deepseek-flash",
        "source": "configuration",
        "provider": "deepseek",
        "effective": "low",
        "requested": "low",
        "parameters": {"extra_body": {"thinking": {"type": "enabled"}}, "reasoning_effort": "low"},
        "endpoint_host": "api.deepseek.com",
    }
    run = jobs.enqueue(
        chat["id"],
        baseline["task"],
        request_key="legacy-v0-verify-req",
        publication_mode="preview",
        delegation=False,
        reasoning=reasoning,
        source_ids=[source_id],
        budgets=baseline["budgets"],
    )
    claimed = jobs.claim("legacy-worker", run_id=run["id"], generation=run["generation"])
    assert claimed is not None

    # 旧快照缺少 prompt_layout_version，经 from_snapshot 自动解析为 0。
    legacy_capacity = ModelCapacity.from_snapshot(baseline["capacity_snapshot"])
    assert legacy_capacity.prompt_layout_version == 0
    assert ModelCapacity.from_snapshot({**baseline["capacity_snapshot"], "prompt_layout_version": 1}).prompt_layout_version == 1
    assert ModelCapacity().prompt_layout_version == 1

    wire_payloads = []
    client = DeepSeekClient(model="deepseek-flash", api_key="offline-test")

    class VerifyProvider:
        _get_request_payload = client._get_request_payload

        def __init__(self):
            self.tools = []

        def bind_tools(self, tools):
            self.tools = tools
            return self

        def stream(self, messages, **kwargs):
            wire_payloads.append(legacy_ctx.gateway.provider_payload(messages, tools=self.tools, **kwargs))
            yield AIMessageChunk(
                content=baseline["expected_response"]["content"],
                additional_kwargs={"reasoning_content": baseline["expected_response"]["reasoning_content"]},
            )

    from knowledgeops_agent.harness.models.gateway import ModelGateway
    from knowledgeops_agent.harness.runtime.state import RunContext

    workspace = tmp_path / "workspace"
    workspace.mkdir()
    legacy_gateway = ModelGateway(
        ledger, enabled=True, client=VerifyProvider(), capacity=legacy_capacity,
    )
    legacy_ctx = RunContext(
        root_id=run["id"],
        run_id=run["id"],
        worker_id="legacy-worker",
        jobs=jobs,
        knowledge=knowledge,
        sources=sources,
        gateway=legacy_gateway,
        workspace_root=workspace,
    )
    _freeze_legacy_packless_manifest(legacy_ctx, baseline)
    graph = module.build_agent(legacy_ctx, checkpointer=InMemorySaver())
    config = {"configurable": {"thread_id": run["checkpoint_id"]}}
    fixed_msg = HumanMessage(baseline["fixed_message"]["content"], id=baseline["fixed_message"]["id"])
    result = graph.invoke({"messages": [fixed_msg]}, config, context=legacy_ctx)
    assert result["messages"][-1].content == baseline["expected_response"]["content"]

    with legacy_ctx.jobs.sessions() as session:
        step = session.scalar(select(ModelStep).where(ModelStep.run_id == run["id"]))
        assert step is not None
        step_snapshot = step.request_snapshot
    records = legacy_ctx.gateway.ledger.records(root_id=run["id"])
    assert len(records) == 1
    assert len(wire_payloads) == 1

    replacements = {
        run["id"]: "run-legacy-v0-000000000001",
        chat["id"]: "conv-legacy-v0-000000000001",
        source_id: "source-legacy-v0-000000000001",
        segment_id: "segment-legacy-v0-000000000001",
        str(legacy_ctx.workspace_root): "/tmp/legacy-v0-workspace",
    }
    norm_step = _replace_json(step_snapshot, replacements)
    request_packet_only = {k: v for k, v in records[0]["request"].items() if k != "capacity"}
    norm_packet = _replace_json(request_packet_only, replacements)
    norm_wire = _replace_json(wire_payloads[0], replacements)

    baseline_snap = baseline["normalized_model_step_request_snapshot"]
    evolved_tools = {"search_web", "read_web"}

    def _restore_evolved_web_tools(payload: dict) -> dict:
        """核验仅 search_web/read_web 演进并还原为 7bef6bb 基线工具定义，以便继续三重摘要对账。"""
        baseline_tools = baseline_snap["tools"]
        actual_tools = payload["tools"]
        baseline_names = [tool["function"]["name"] for tool in baseline_tools]
        actual_names = [tool["function"]["name"] for tool in actual_tools]
        assert actual_names == baseline_names
        assert len(actual_names) == 19
        assert "batch_search_web" not in actual_names
        assert "submit_search_plan" not in actual_names
        restored_tools = []
        for actual_tool, baseline_tool in zip(actual_tools, baseline_tools, strict=True):
            name = actual_tool["function"]["name"]
            if name in evolved_tools:
                props = actual_tool["function"]["parameters"]["properties"]
                if name == "search_web":
                    assert "focus" in props
                elif name == "read_web":
                    assert {"query", "start", "length"} <= set(props)
                restored_tools.append(baseline_tool)
            else:
                assert actual_tool == baseline_tool
                restored_tools.append(actual_tool)
        return {**payload, "tools": restored_tools}

    assert norm_step["messages"] == baseline_snap["messages"]
    assert norm_step["parameters"] == baseline_snap["parameters"]

    assert (
        _sha256_json(_restore_evolved_web_tools(norm_step))
        == baseline["digests"]["model_step_request_snapshot_sha256"]
    )
    assert (
        _sha256_json(_restore_evolved_web_tools(norm_packet))
        == baseline["digests"]["ledger_request_packet_sha256"]
    )
    assert (
        _sha256_json(_restore_evolved_web_tools(norm_wire))
        == baseline["digests"]["wire_provider_payload_sha256"]
    )


def test_legacy_v0_bound_step_with_7bef6bb_receipt_reuses_original_call_id(
    runtime_services, monkeypatch, tmp_path
):
    baseline = json.loads(LEGACY_BASELINE_PATH.read_text(encoding="utf-8"))
    for name in ("skills", "mcp"):
        (tmp_path / name).mkdir()
    monkeypatch.setenv("SKILLS_DIRECTORY", str(tmp_path / "skills"))
    monkeypatch.setenv("MCP_DIRECTORY", str(tmp_path / "mcp"))
    jobs, knowledge, sources, ledger = runtime_services
    from knowledgeops_agent.harness.runtime import agent as module

    material = sources.import_text(
        baseline["material"]["title"], baseline["material"]["content"]
    )
    source_id = material["id"]
    segment_id = material["segments"][0]["id"]
    chat = jobs.create_conversation("旧快照已绑定回执复用")
    reasoning = {
        "model": "deepseek-flash",
        "source": "configuration",
        "provider": "deepseek",
        "effective": "low",
        "requested": "low",
        "parameters": {"extra_body": {"thinking": {"type": "enabled"}}, "reasoning_effort": "low"},
        "endpoint_host": "api.deepseek.com",
    }
    # 故意设置不同的剩余预算（model_requests=3 而非基线的 6），验证已绑定步骤仍复用 7bef6bb 原快照与原 call_id。
    run = jobs.enqueue(
        chat["id"],
        baseline["task"],
        request_key="legacy-v0-bound-replay-req",
        publication_mode="preview",
        delegation=False,
        reasoning=reasoning,
        source_ids=[source_id],
        budgets={"model_requests": 3, "tool_calls": 3, "searches": 0},
    )
    claimed = jobs.claim("legacy-worker", run_id=run["id"], generation=run["generation"])
    assert claimed is not None

    legacy_capacity = ModelCapacity.from_snapshot(baseline["capacity_snapshot"])
    assert legacy_capacity.prompt_layout_version == 0

    workspace = tmp_path / "workspace"
    workspace.mkdir()
    # 反归一化 7bef6bb 真实 ModelStep.request_snapshot，并写入 PG 的 ModelStep 与账本成功回执。
    denormalize = {
        "run-legacy-v0-000000000001": run["id"],
        "conv-legacy-v0-000000000001": chat["id"],
        "source-legacy-v0-000000000001": source_id,
        "segment-legacy-v0-000000000001": segment_id,
        "/tmp/legacy-v0-workspace": str(workspace),
    }
    bound_snapshot = _replace_json(baseline["normalized_model_step_request_snapshot"], denormalize)
    bound_step_key = "legacy-7bef6bb-bound-step-key"
    bound_call_id = "legacy-7bef6bb-original-call-id"

    from knowledgeops_agent.harness.models.gateway import ModelGateway
    from knowledgeops_agent.harness.runtime.state import RunContext

    class CountingProvider:
        calls = 0

        def bind_tools(self, tools):
            return self

        def stream(self, messages, **kwargs):
            self.calls += 1
            yield AIMessageChunk(content="不应再次调用供应商")

    provider = CountingProvider()
    legacy_gateway = ModelGateway(
        ledger, enabled=True, client=provider, capacity=legacy_capacity,
    )
    legacy_ctx = RunContext(
        root_id=run["id"],
        run_id=run["id"],
        worker_id="legacy-worker",
        jobs=jobs,
        knowledge=knowledge,
        sources=sources,
        gateway=legacy_gateway,
        workspace_root=workspace,
    )

    # 写入 7bef6bb 的已绑定 ModelStep 及对应的成功回执（含 call_links 绑定到原 call_id）。
    bound_messages = messages_from_dict(bound_snapshot["messages"])
    packet = legacy_gateway.request_packet(
        bound_messages, tools=bound_snapshot["tools"], **bound_snapshot["parameters"]
    )
    input_hash = hashlib.sha256(
        json.dumps(
            {"root_id": run["id"], "purpose": "agent", **packet},
            ensure_ascii=False,
            sort_keys=True,
            separators=(",", ":"),
        ).encode("utf-8")
    ).hexdigest()
    reservation_id, is_new = legacy_gateway.ledger.reserve_call(
        run["id"],
        run["id"],
        "agent",
        packet,
        root_limit=6,
        call_id=bound_call_id,
        input_hash=input_hash,
    )
    assert is_new is True
    saved_ai = AIMessage(
        content=baseline["expected_response"]["content"],
        additional_kwargs={"reasoning_content": baseline["expected_response"]["reasoning_content"]},
    )
    legacy_gateway.ledger.finish(
        reservation_id,
        response=saved_ai.model_dump(mode="json"),
        usage={"input_tokens": 1000, "output_tokens": 20},
        duration_ms=120.0,
    )
    with legacy_ctx.jobs.sessions.begin() as session:
        session.add(
            ModelStep(
                run_id=run["id"],
                step_key=bound_step_key,
                call_id=bound_call_id,
                authority_epoch=0,
                request_hash=step_digest(bound_snapshot),
                request_snapshot=bound_snapshot,
            )
        )

    # 让 before_model 返回与已绑定步骤相同的 step_key，验证通过真实图恢复直接复用原 call_id 回执。
    monkeypatch.setattr("knowledgeops_agent.harness.models.steps.new_id", lambda: bound_step_key)
    _freeze_legacy_packless_manifest(legacy_ctx, baseline)
    graph = module.build_agent(legacy_ctx, checkpointer=InMemorySaver())
    config = {"configurable": {"thread_id": run["checkpoint_id"]}}
    fixed_msg = HumanMessage(baseline["fixed_message"]["content"], id=baseline["fixed_message"]["id"])
    state = graph.invoke({"messages": [fixed_msg]}, config, context=legacy_ctx)

    assert provider.calls == 0
    assert state["messages"][-1].content == baseline["expected_response"]["content"]
    assert state["messages"][-1].additional_kwargs.get("reasoning_content") == (
        baseline["expected_response"]["reasoning_content"]
    )
    assert len(legacy_ctx.gateway.ledger.records(root_id=run["id"])) == 1
    linked = legacy_ctx.gateway.ledger.linked_record(run["id"], bound_call_id)
    assert linked is not None and linked["status"] == "succeeded"
    with legacy_ctx.jobs.sessions() as session:
        steps = list(session.scalars(select(ModelStep).where(ModelStep.run_id == run["id"])))
    assert len(steps) == 1
    assert steps[0].call_id == bound_call_id


def test_legacy_v0_uncertain_receipt_does_not_reissue(runtime_services):
    baseline = json.loads(LEGACY_BASELINE_PATH.read_text(encoding="utf-8"))
    module, context, run = setup_run(runtime_services)
    context.gateway.capacity = ModelCapacity.from_snapshot(baseline["capacity_snapshot"])
    assert context.gateway.capacity.prompt_layout_version == 0

    class LostProvider:
        def bind_tools(self, tools):
            return self

        def stream(self, messages, **kwargs):
            raise SystemExit("process lost after legacy provider request")

    class CountingProvider:
        calls = 0

        def bind_tools(self, tools):
            return self

        def stream(self, messages, **kwargs):
            self.calls += 1
            yield AIMessageChunk(content="不应重发")

    context.gateway.client = LostProvider()
    saver = InMemorySaver()
    config = {"configurable": {"thread_id": run["checkpoint_id"]}}
    graph = module.build_agent(context, checkpointer=saver)
    with pytest.raises(SystemExit):
        graph.invoke({"messages": module.initial_messages(context)}, config, context=context)

    counter = CountingProvider()
    context.gateway.client = counter
    context.jobs.recover_on_startup()
    resumed = context.jobs.resume(run["id"])
    context.jobs.claim(context.worker_id, run_id=run["id"], generation=resumed["generation"])
    with pytest.raises(ModelCallUncertain):
        module.build_agent(context, checkpointer=saver).invoke(None, config, context=context)
    assert counter.calls == 0
