"""压缩只改变模型工作上下文，原始输入、证据与权限事实必须保留。"""

import json
from types import SimpleNamespace

import pytest
from fixtures.prompt_layout import runtime_background
from langchain_core.messages import AIMessage, AIMessageChunk, HumanMessage, ToolMessage
from langgraph.checkpoint.memory import InMemorySaver
from test_runtime import runtime_services as _runtime_services
from test_runtime import setup_run

runtime_services = _runtime_services


def test_recent_history_retention_uses_capacity_not_an_eight_message_ceiling():
    from knowledgeops_agent.harness.context.capacity import ModelCapacity
    from knowledgeops_agent.harness.context.management import capacity_history_split

    capacity = ModelCapacity(working_window=100000)
    messages = [HumanMessage("较早资料" * 20000, id="old")]
    messages += [HumanMessage(f"最新约束{index}", id=str(index)) for index in range(24)]

    def measure(view):
        tokens = 1000 + sum(len(message.content) for message in view)
        return {"input_tokens": tokens, "total_tokens": tokens + 8192 + 4096}

    prefix, tail = capacity_history_split(messages, measure, capacity)
    assert prefix == messages[:1]
    assert tail == messages[1:]


def test_long_history_is_summarized_through_ledger_with_originals_preserved(runtime_services):
    module, context, run = setup_run(runtime_services)
    # 小窗口强制覆盖真实分词后的摘要分支，不生成百万token的慢测试材料。
    context.gateway.capacity = context.gateway.capacity.model_copy(update={"working_window": 32768})

    class ContextProvider:
        def invoke(self, messages, **kwargs):
            assert "早期要求" in str(messages)
            assert "应用附加状态" not in str(messages)
            return AIMessage(content="早期要求：保持段落与来源，禁止自行发布。")

        def bind_tools(self, tools):
            return self

        def stream(self, messages, **kwargs):
            assert "早期要求：保持段落与来源" in str(messages)
            # 预算和草稿状态仍由运行控制注入，不能使用摘要产生的权限。
            assert runtime_background(messages)["controls"]["publication_mode"] == "preview"
            yield AIMessageChunk(content="记得早期要求；仅起草。")

    context.gateway.client = ContextProvider()
    messages = [HumanMessage("早期要求：保持段落与来源，禁止自行发布。" + "旧讨论" * 20000)]
    for index in range(10):
        messages += [HumanMessage(f"讨论 {index}"), AIMessage("已讨论")]
    graph = module.build_agent(context, checkpointer=InMemorySaver())
    result = graph.invoke(
        {"messages": messages}, {"configurable": {"thread_id": run["id"]}}, context=context
    )
    # 原始State不删除，只有发给模型的工作视图被压缩；检查点仍可恢复原文。
    assert result["messages"][0].content == messages[0].content
    assert "早期要求" in result["working_summary"]
    records = context.gateway.ledger.records(root_id=run["id"])
    assert records[-1]["purpose"] == "agent"
    assert all(row["purpose"] == "context_summary" for row in records[:-1])
    assert len(str(records[-1]["request"]["messages"])) < len(messages[0].content)
    artifacts = context.jobs.artifacts(run["id"])
    original = next(a for a in artifacts if a["kind"] == "context_original")
    restored = context.jobs.read_artifact(original["id"], root_id=run["id"], length=12000)
    assert "早期要求" in restored["text"] and restored["next_start"] is not None


def test_large_tool_result_is_retrievable_but_not_all_repeated_in_context(runtime_services):
    module, context, run = setup_run(runtime_services)
    middleware = module.RuntimeControlMiddleware()
    content = "完整工具结果" * 4000
    request = SimpleNamespace(
        runtime=SimpleNamespace(context=context),
        state={},
        tool_call={
            "id": "long-call",
            "name": "inspect_material",
            "args": {},
        },
    )
    result = middleware.wrap_tool_call(
        request, lambda _: ToolMessage(content=content, tool_call_id="long-call")
    )
    info = json.loads(result.content)
    assert info["truncated"] and len(result.content) < 6000
    page = context.jobs.read_artifact(info["artifact_id"], root_id=run["id"])
    assert page["text"] == content[:6000]
    assert page["next_start"] == 6000
    event = next(item for item in context.jobs.events(run["id"]) if item["kind"] == "tool_finished")
    assert len(json.dumps(event["data"], ensure_ascii=False)) < 6000
    assert info["artifact_id"] in json.dumps(event["data"])


def test_tool_observation_and_event_redact_known_secrets(runtime_services):
    module, context, run = setup_run(runtime_services)
    secret = "test-secret-only-in-memory"
    context.gateway.sensitive_values = [secret]
    request = SimpleNamespace(
        runtime=SimpleNamespace(context=context),
        state={},
        tool_call={
            "id": "secret-call",
            "name": "inspect_material",
            "args": {"extra": secret},
        },
    )
    result = module.RuntimeControlMiddleware().wrap_tool_call(
        request, lambda _: ToolMessage(content=secret, tool_call_id="secret-call")
    )
    assert secret not in result.content
    assert secret not in json.dumps(context.jobs.events(run["id"]), ensure_ascii=False)


def test_context_compaction_keeps_tool_calls_and_results_together(runtime_services):
    module, context, _ = setup_run(runtime_services)
    from knowledgeops_agent.harness.context.management import split_history

    messages = [HumanMessage("原始任务"), AIMessage("较早输出")]
    messages += [
        AIMessage(content="", tool_calls=[{"name": "read_source", "args": {}, "id": "read"}])
    ]
    messages += [ToolMessage(content="读取结果", tool_call_id="read")]
    messages += [HumanMessage("继续"), AIMessage("好的")]
    prefix, tail = split_history(messages, keep=3)
    assert prefix == messages[:2]
    assert tail[0].tool_calls[0]["id"] == "read"
    assert tail[1].tool_call_id == "read"


def test_long_recent_messages_are_compacted_by_capacity_not_fixed_count(runtime_services):
    """真实I04暴露：最近八条本身超限时，不能反复付费只摘要更早的小前缀。"""
    module, context, run = setup_run(runtime_services)
    context.gateway.capacity = context.gateway.capacity.model_copy(update={"working_window": 32768})

    class LongRecentProvider:
        def invoke(self, messages, **kwargs):
            return AIMessage("早期要求：保留Q17例子和原文位置，超时先查结果；当前只读。")

        def bind_tools(self, tools):
            return self

        def stream(self, messages, **kwargs):
            assert "最新问题" in str(messages)
            assert "Q17" in str(messages)
            yield AIMessageChunk(content="依照原约束回答最新问题。")

    context.gateway.client = LongRecentProvider()
    messages = [HumanMessage("早期要求：保留Q17例子和原文位置，超时先查结果。")]
    for index in range(5):
        messages += [HumanMessage(f"旧材料{index}:" + "0123456789" * 4000), AIMessage("收到")]
    messages += [HumanMessage("最新问题：按照早期约束解释，保持只读。")]
    graph = module.build_agent(context, checkpointer=InMemorySaver())
    result = graph.invoke(
        {"messages": messages}, {"configurable": {"thread_id": run["id"]}}, context=context
    )
    assert len(result["messages"]) == len(messages) + 1
    records = context.gateway.ledger.records(root_id=run["id"])
    assert records[-1]["purpose"] == "agent"
    assert (
        records[-1]["request"]["capacity"]["total_tokens"]
        <= context.gateway.capacity.working_window
    )
    assert any(e["kind"] == "context_compacted" for e in context.jobs.events(run["id"]))


@pytest.mark.parametrize("failure", ["empty", "truncated", "network"])
def test_invalid_summary_does_not_replace_history(runtime_services, failure):
    from knowledgeops_agent.harness.context.capacity import ContextCapacityExceeded

    module, context, run = setup_run(runtime_services)
    context.gateway.capacity = context.gateway.capacity.model_copy(update={"working_window": 32768})

    class BrokenSummary:
        def invoke(self, messages, **kwargs):
            if failure == "network":
                raise ConnectionError("summary unavailable")
            return AIMessage(
                "" if failure == "empty" else "incomplete",
                response_metadata={"finish_reason": "length" if failure == "truncated" else "stop"},
            )

        def bind_tools(self, tools):
            return self

        def stream(self, messages, **kwargs):
            pytest.fail("oversize request must not reach the main provider")

    context.gateway.client = BrokenSummary()
    graph = module.build_agent(context, checkpointer=InMemorySaver())
    config = {"configurable": {"thread_id": run["id"]}}
    original = "不可丢失的历史" * 30000
    messages = [HumanMessage(original), *[HumanMessage("后续") for _ in range(10)]]
    with pytest.raises(ContextCapacityExceeded):
        graph.invoke({"messages": messages}, config, context=context)
    state = graph.get_state(config).values
    assert state["messages"][0].content == original
    assert not state.get("working_summary")
    assert not any(a["kind"] == "working_summary" for a in context.jobs.artifacts(run["id"]))
    assert any(a["kind"] == "context_original" for a in context.jobs.artifacts(run["id"]))


def test_large_system_rules_are_checked_even_with_short_history(runtime_services, monkeypatch):
    from knowledgeops_agent.harness.context.capacity import ContextCapacityExceeded

    module, context, run = setup_run(runtime_services)
    context.gateway.capacity = context.gateway.capacity.model_copy(update={"working_window": 32768})
    monkeypatch.setattr(module, "SYSTEM_PROMPT", "必需规则" * 20000)
    graph = module.build_agent(context, checkpointer=InMemorySaver())
    with pytest.raises(ContextCapacityExceeded):
        graph.invoke(
            {"messages": [HumanMessage("简短任务")]},
            {"configurable": {"thread_id": run["id"]}},
            context=context,
        )
    assert context.gateway.ledger.records(root_id=run["id"]) == []


@pytest.mark.parametrize("status", ["success", "error"])
def test_offloaded_tool_result_exposes_exact_unicode_preview_and_resume_offset(
    runtime_services, status
):
    """外置回执必须能定位真实字符范围，且不能覆盖原工具状态或材料状态。"""
    module, context, run = setup_run(runtime_services)
    content = json.dumps(
        {
            "status": "ready",
            "segments": [{"position": index, "label": "原文😀"} for index in range(700)],
        },
        ensure_ascii=False,
    )
    request = SimpleNamespace(
        runtime=SimpleNamespace(context=context),
        state={},
        tool_call={"id": "unicode-index", "name": "inspect_material", "args": {}},
    )
    original = ToolMessage(
        content=content, tool_call_id="unicode-index", name="inspect_material", status=status
    )
    result = module.RuntimeControlMiddleware().wrap_tool_call(request, lambda _: original)
    receipt = json.loads(result.content)

    assert receipt["delivery"] == "tool_output_artifact"
    assert receipt["tool_name"] == "inspect_material"
    assert receipt["offset_unit"] == "unicode_code_points"
    assert receipt["preview_start"] == 0
    assert receipt["preview_end"] == len(receipt["preview"]) < len(content)
    assert receipt["preview"] == content[: receipt["preview_end"]]
    assert receipt["total_length"] == len(content)
    assert receipt["next_start"] == receipt["preview_end"]
    assert receipt["truncated"] is True
    assert result.status == status
    assert result.tool_call_id == original.tool_call_id
    assert result.name == original.name

    # 直接使用回执偏移续读应无重叠或漏字；只需一页，不要求读完整份材料。
    page = context.jobs.read_artifact(
        receipt["artifact_id"], root_id=run["id"], start=receipt["next_start"]
    )
    assert page["kind"] == "tool_result"
    assert page["start"] == receipt["preview_end"]
    assert receipt["preview"] + page["text"] == content[: page["end"]]
    assert page["next_start"] is not None
    stored = context.jobs.artifact_content(receipt["artifact_id"], root_id=run["id"])
    assert stored == content
    assert json.loads(stored)["status"] == "ready"


def test_single_existing_summary_is_never_resummarized(runtime_services, monkeypatch):
    """仅有单条旧摘要加当前轮时，软触发跳过、硬超窗直抛、主动压缩跳过，均不重摘要。"""
    from knowledgeops_agent.harness.context.capacity import ContextCapacityExceeded
    from knowledgeops_agent.harness.context.management import (
        ContextMiddleware,
        capacity_history_split,
    )

    _, context, run = setup_run(runtime_services)
    context.gateway.capacity = context.gateway.capacity.model_copy(
        update={"working_window": 20000, "output_reserve": 1024, "framing_reserve": 512}
    )
    history = [
        HumanMessage("极早历史", id="ancient"),
        HumanMessage("当前复杂任务", id="cur"),
        AIMessage("处理中", id="a1"),
    ]
    state = {
        "messages": history,
        "context_compaction": {
            "last_message_id": "ancient",
            "summary": "既有工作摘要",
            "original_artifact_id": "orig-1",
            "summary_artifact_id": "old",
        },
    }
    view = [HumanMessage("既有工作摘要", id="summary-old"), history[1], history[2]]

    def measure_soft(messages):
        ids = {m.id or "" for m in messages}
        if not ids:
            return {"input_tokens": 500, "total_tokens": 2036}
        if any(i.startswith("summary-") for i in ids):
            return {"input_tokens": 18200, "total_tokens": 19736}
        return {"input_tokens": 12000, "total_tokens": 13536}

    assert capacity_history_split(view, measure_soft, context.gateway.capacity) == ([], view)

    monkeypatch.setattr(
        "knowledgeops_agent.harness.context.management.summarize",
        lambda *args, **kwargs: pytest.fail("must not re-summarize a lone existing summary"),
    )
    update, event = ContextMiddleware()._compact(
        context, state, history, measure_soft, strict=True
    )
    assert update is None and event == {}
    assert context.jobs.artifacts(run["id"]) == []

    def measure_over(messages):
        ids = {m.id or "" for m in messages}
        if not ids:
            return {"input_tokens": 500, "total_tokens": 2036}
        return {"input_tokens": 19500, "total_tokens": 21036}

    with pytest.raises(ContextCapacityExceeded, match="未调用摘要"):
        ContextMiddleware()._compact(context, state, history, measure_over, strict=True)
    assert context.jobs.artifacts(run["id"]) == []

    # 主动压缩在切出唯一既有摘要时也直接跳过，不重复调用摘要模型。
    force_history = [
        HumanMessage("极早历史", id="ancient"),
        HumanMessage("当前任务", id="cur"),
        AIMessage("步骤1", id="a1"),
        HumanMessage("补充", id="u2"),
        AIMessage("步骤2", id="a2"),
    ]
    force_update, force_event = ContextMiddleware()._compact(
        context,
        {**state, "messages": force_history},
        force_history,
        measure_soft,
        strict=False,
        force=True,
    )
    assert force_update is None
    assert force_event == {"skipped": "当前仅有既有工作摘要，无需重复压缩。"}
    assert context.jobs.artifacts(run["id"]) == []


@pytest.mark.parametrize("saved", [0, -200, 1500, 23591])
def test_strict_soft_trigger_skips_low_or_negative_reclaim_without_orphan_summary_artifact(
    runtime_services, monkeypatch, saved
):
    """strict=True 未超硬窗时同样受最小净收益防抖保护，且跳过后零 working_summary 产物。"""
    from knowledgeops_agent.harness.context.management import ContextMiddleware

    _, context, run = setup_run(runtime_services)
    context.gateway.capacity = context.gateway.capacity.model_copy(
        update={"working_window": 524288, "output_reserve": 16384, "framing_reserve": 4096}
    )
    history = [
        HumanMessage("旧讨论", id="past"),
        HumanMessage("当前任务", id="latest"),
    ]
    state = {"messages": history}

    def measure(messages):
        ids = {m.id or "" for m in messages}
        if "past" in ids:
            size = 472000
        elif any(i.startswith("summary-") for i in ids):
            size = 472000 - saved
        else:
            size = 442000 if "latest" in ids else 1000
        return {"input_tokens": size, "total_tokens": size + 20480}

    monkeypatch.setattr(
        "knowledgeops_agent.harness.context.management.summarize",
        lambda *args, **kwargs: "摘要正文",
    )
    update, event = ContextMiddleware()._compact(context, state, history, measure, strict=True)
    assert update is None
    assert event == {"skipped": "净释放空间不足，保留原前缀缓存。"}
    artifacts = context.jobs.artifacts(run["id"])
    assert not any(a["kind"] == "working_summary" for a in artifacts)


def test_strict_over_window_negative_reclaim_raises_and_saves_no_summary_artifact(
    runtime_services, monkeypatch
):
    """strict=True 已超硬窗且摘要未能缩减占用时，拒绝负收益替换并明确报错。"""
    from knowledgeops_agent.harness.context.capacity import ContextCapacityExceeded
    from knowledgeops_agent.harness.context.management import ContextMiddleware

    _, context, run = setup_run(runtime_services)
    context.gateway.capacity = context.gateway.capacity.model_copy(
        update={"working_window": 524288, "output_reserve": 16384, "framing_reserve": 4096}
    )
    history = [HumanMessage("旧讨论", id="past"), HumanMessage("当前任务", id="latest")]
    state = {"messages": history}

    def measure(messages):
        ids = {m.id or "" for m in messages}
        if "past" in ids:
            size = 504000
        elif any(i.startswith("summary-") for i in ids):
            size = 504500
        else:
            size = 460000 if "latest" in ids else 1000
        return {"input_tokens": size, "total_tokens": size + 20480}

    monkeypatch.setattr(
        "knowledgeops_agent.harness.context.management.summarize",
        lambda *args, **kwargs: "冗长摘要",
    )
    with pytest.raises(ContextCapacityExceeded, match="摘要未能缩减上下文占用"):
        ContextMiddleware()._compact(context, state, history, measure, strict=True)
    assert not any(a["kind"] == "working_summary" for a in context.jobs.artifacts(run["id"]))


@pytest.mark.parametrize("strict", [True, False])
def test_pre_pruning_skips_before_saving_original_or_calling_summarize(
    runtime_services, monkeypatch, strict
):
    """未超硬窗且理论最大可释放空间已低于门槛时，零 context_original、零 working_summary、零摘要调用。"""
    from knowledgeops_agent.harness.context.management import ContextMiddleware

    _, context, run = setup_run(runtime_services)
    context.gateway.capacity = context.gateway.capacity.model_copy(
        update={"working_window": 524288, "output_reserve": 16384, "framing_reserve": 4096}
    )
    history = [HumanMessage("短前缀", id="past"), HumanMessage("长当前任务", id="latest")]
    state = {"messages": history}

    def measure(messages):
        ids = {m.id or "" for m in messages}
        if "past" in ids:
            size = 472000
        elif "latest" in ids:
            # 理论最大可释放仅 10000 < 23592，必被前置剪枝拦下。
            size = 462000
        else:
            size = 1000
        return {"input_tokens": size, "total_tokens": size + 20480}

    monkeypatch.setattr(
        "knowledgeops_agent.harness.context.management.summarize",
        lambda *args, **kwargs: pytest.fail("pre-pruning must skip before summarize()"),
    )
    update, event = ContextMiddleware()._compact(context, state, history, measure, strict=strict)
    assert update is None
    assert event == {"skipped": "净释放空间不足，保留原前缀缓存。"}
    assert context.jobs.artifacts(run["id"]) == []


def test_force_and_legacy_v0_negative_reclaim_skip_without_working_summary_artifact(
    runtime_services, monkeypatch
):
    """force 负收益跳过与旧版 v0 负收益跳过均不提交替换且不残留 working_summary 产物。"""
    from knowledgeops_agent.harness.context.management import ContextMiddleware

    _, context, run = setup_run(runtime_services)
    history = [
        HumanMessage("极短前文", id="u0"),
        AIMessage("好", id="a0"),
        HumanMessage("当前1", id="u1"),
        AIMessage("答1", id="a1"),
        HumanMessage("当前2", id="u2"),
        AIMessage("答2", id="a2"),
    ]
    state = {"messages": history}

    def measure(messages):
        ids = {m.id or "" for m in messages}
        if "u0" in ids:
            size = 19000
        elif any(i.startswith("summary-") for i in ids):
            size = 19500
        else:
            size = 10000 if "u2" in ids else 500
        return {"input_tokens": size, "total_tokens": size + 500}

    monkeypatch.setattr(
        "knowledgeops_agent.harness.context.management.summarize",
        lambda *args, **kwargs: "比原历史更长的摘要",
    )
    update, event = ContextMiddleware()._compact(
        context, state, history, measure, strict=False, force=True
    )
    assert update is None
    assert event == {"skipped": "摘要没有缩短上下文，原工作历史保持不变。"}
    assert not any(a["kind"] == "working_summary" for a in context.jobs.artifacts(run["id"]))

    # 旧版 input_budget_version=0 显式打开 compact_after_turn 时也拒绝负收益替换。
    context.gateway.capacity = context.gateway.capacity.model_copy(
        update={
            "working_window": 20000,
            "output_reserve": 500,
            "framing_reserve": 0,
            "input_budget_version": 0,
            "summary_trigger_basis": "total_tokens",
            "compact_after_turn": True,
        }
    )
    v0_update, v0_event = ContextMiddleware()._compact(
        context, state, history, measure, strict=False
    )
    assert v0_update is None
    assert v0_event == {"skipped": "净释放空间不足，保留原前缀缓存。"}
    assert not any(a["kind"] == "working_summary" for a in context.jobs.artifacts(run["id"]))
