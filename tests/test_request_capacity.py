"""完整请求容量在调用供应商和费用预占之前检查，不能只数历史正文。"""

import pytest
from langchain_core.messages import AIMessage, HumanMessage, SystemMessage
from test_model_gateway import ledger as _ledger

from knowledgeops_agent.harness.models.gateway import ModelGateway

ledger = _ledger


def profile():
    from knowledgeops_agent.harness.context.capacity import ModelCapacity

    return ModelCapacity(
        context_window=8192,
        max_output_tokens=2048,
        working_window=4096,
        output_reserve=256,
        framing_reserve=128,
    )


class Provider:
    def invoke(self, messages, **kwargs):
        return AIMessage("ok")


@pytest.mark.parametrize("large_part", ["system", "tools", "protocol"])
def test_complete_request_rejected_without_charge(ledger, large_part):
    from knowledgeops_agent.harness.context.capacity import ContextCapacityExceeded

    messages = [SystemMessage("small"), HumanMessage("任务")]
    tools = []
    if large_part == "system":
        messages[0] = SystemMessage("规则" * 6000)
    elif large_part == "tools":
        tools = [
            {
                "type": "function",
                "function": {
                    "name": "read",
                    "description": "schema" * 6000,
                    "parameters": {"type": "object"},
                },
            }
        ]
    else:
        messages.insert(
            1, AIMessage("done", additional_kwargs={"reasoning_content": "思考" * 6000})
        )
    gateway = ModelGateway(ledger, enabled=True, client=Provider(), capacity=profile())
    with pytest.raises(ContextCapacityExceeded, match="request capacity"):
        gateway.invoke(messages, root_id="root", run_id="run", tools=tools)
    assert ledger.records() == []


def test_output_reserve_and_capacity_evidence(ledger):
    gateway = ModelGateway(ledger, enabled=True, client=Provider(), capacity=profile())
    gateway.invoke([HumanMessage("材料")], root_id="root", run_id="run")
    evidence = ledger.records()[0]["request"]
    assert evidence["parameters"]["max_tokens"] == 256
    assert evidence["capacity"]["estimated"] is True
    assert evidence["capacity"]["output_tokens"] == 256
    assert evidence["capacity"]["input_tokens"] > len("材料")
    from knowledgeops_agent.harness.context.capacity import ContextCapacityExceeded

    with pytest.raises(ContextCapacityExceeded, match="output"):
        gateway.invoke([HumanMessage("short")], root_id="root", run_id="run", max_tokens=3000)
    assert len(ledger.records()) == 1


def test_final_provider_serializer_is_counted(ledger):
    from knowledgeops_agent.harness.context.capacity import ContextCapacityExceeded

    class ExtendedProvider(Provider):
        def _get_request_payload(self, messages, **kwargs):
            return {"messages": [{"role": "system", "content": "injected" * 6000}], **kwargs}

    gateway = ModelGateway(ledger, enabled=True, client=ExtendedProvider(), capacity=profile())
    with pytest.raises(ContextCapacityExceeded):
        gateway.invoke([HumanMessage("short")], root_id="root", run_id="run")
    assert ledger.records() == []


def test_profile_is_bound_to_the_verified_endpoint():
    from knowledgeops_agent.harness.context.capacity import load_model_capacity

    verified = load_model_capacity("deepseek-flash", "https://api.deepseek.com/v1")
    assert verified.context_window == 1048576
    assert verified.working_window == 524288
    assert verified.compact_target_fraction == 0.15
    assert verified.output_reserve == 16384
    assert verified.summary_fraction == 0.9
    assert verified.max_output_tokens == 393216
    with pytest.raises(ValueError, match="profile"):
        load_model_capacity("deepseek-flash", "https://other-provider.invalid/v1")


def test_effective_trigger_uses_actual_output_reserve_and_preserves_frozen_capacity():
    from knowledgeops_agent.harness.context.capacity import ModelCapacity

    payload = {"messages": [{"role": "user", "content": "hi"}]}
    capacity = ModelCapacity()
    assert (capacity.working_window, capacity.compact_target_fraction) == (524288, 0.15)
    assert capacity.measure(payload)["summary_trigger_tokens"] == 471859
    assert capacity.measure(payload, 65536)["summary_trigger_tokens"] == 454656
    frozen = {"working_window": 262144, "compact_target_fraction": 0.8, "input_budget_version": 1}
    restored = ModelCapacity.from_snapshot(frozen)
    assert (restored.working_window, restored.compact_target_fraction) == (262144, 0.8)
    assert restored.measure(payload, 65536)["summary_trigger_tokens"] == 192512
    legacy = ModelCapacity.from_snapshot({"working_window": 262144})
    assert legacy.input_budget_version == 0 and legacy.compact_target_fraction == 0.8
    assert legacy.measure(payload, 65536)["summary_trigger_tokens"] == 235929


def test_official_tokenizer_counts_model_prompt_instead_of_utf8_bytes():
    from knowledgeops_agent.harness.context.capacity import ModelCapacity

    payload = {
        "model": "deepseek-flash",
        "messages": [
            {"role": "system", "content": "你是知识助手。"},
            {"role": "user", "content": "请解释消息上下文。"},
        ],
        "thinking": {"type": "enabled"},
    }
    measured = ModelCapacity().measure(payload)
    # 来自官方 V4.1 模板和固定 tokenizer 的离线样例；不是供应商账单。
    assert measured["input_tokens"] == 39
    assert measured["method"] == "deepseek_v41_tokenizer_v1"
    assert measured["estimated"] is True
    assert measured["total_tokens"] == 39 + 16384 + 4096


def test_frozen_old_capacity_retains_original_counter():
    from knowledgeops_agent.harness.context.capacity import ModelCapacity

    old_profile = ModelCapacity(working_window=32768, output_reserve=8192)
    original = old_profile.model_dump(exclude={"token_counter"})
    before = dict(original)
    restored = ModelCapacity.from_snapshot(original)
    assert restored.working_window == 32768
    assert restored.output_reserve == 8192
    assert original == before
    gateway = ModelGateway(None, enabled=False, client=Provider(), capacity=restored)
    assert gateway.measure([HumanMessage("恢复旧运行")])["output_tokens"] == 8192
    assert restored.measure({"messages": []})["method"] == "utf8_bytes_plus_framing_v1"
    new_profile = ModelCapacity.from_snapshot(ModelCapacity().model_dump())
    assert new_profile.token_counter == "deepseek_v41_tokenizer_v1"


@pytest.mark.parametrize(("parameters", "expected"), [
    ({"extra_body": {"thinking": {"type": "disabled"}}}, 16384),
    ({"reasoning_effort": "none"}, 16384),
    ({"reasoning_effort": "low", "extra_body": {"thinking": {"type": "enabled"}}}, 32768),
    ({"reasoning_effort": "medium"}, 32768),
    ({"reasoning_effort": "minimal"}, 32768),
    ({"reasoning_effort": "high"}, 65536),
    ({"reasoning_effort": "xhigh"}, 65536),
    ({"reasoning_effort": "max"}, 65536),
    ({"extra_body": {"thinking": {"type": "enabled"}}}, 65536),
    ({"reasoning_effort": "high", "max_tokens": 2400}, 2400),
    ({"extra_body": {"thinking": {"type": "disabled"}}, "max_tokens": 500}, 500),
    ({"reasoning_effort": "high", "max_tokens": 4500}, 4500),
    ({}, 16384),
])
def test_output_limit_matches_measurement_validation_and_provider(ledger, parameters, expected):
    seen = []

    class CapturingProvider(Provider):
        def invoke(self, messages, **kwargs):
            seen.append(kwargs["max_tokens"])
            return super().invoke(messages, **kwargs)

    gateway = ModelGateway(ledger, enabled=True, client=CapturingProvider())
    messages = [HumanMessage("核对本次输出上限")]
    assert gateway.measure(messages, **parameters)["output_tokens"] == expected
    assert gateway.measure_components(messages, **parameters)["output_reserve"] == expected
    gateway.invoke(messages, root_id="root", run_id="run", **parameters)
    request = ledger.records()[0]["request"]
    assert seen == [expected]
    assert request["parameters"]["max_tokens"] == request["capacity"]["output_tokens"] == expected


def test_default_output_limit_clamps_to_provider_and_working_window():
    from knowledgeops_agent.harness.context.capacity import ModelCapacity

    capacity = ModelCapacity(max_output_tokens=30000, working_window=262144)
    gateway = ModelGateway(None, enabled=False, client=Provider(), capacity=capacity)
    assert gateway.request_parameters({"reasoning_effort": "high"})["max_tokens"] == 30000

    # 小工作窗口必须防挤压：默认输出预留不超过 working_window // 4，避免挤爆上下文。
    small = ModelCapacity().model_copy(update={"working_window": 32768})
    gateway.capacity = small
    for params in (
        {},
        {"extra_body": {"thinking": {"type": "disabled"}}},
        {"reasoning_effort": "low"},
        {"reasoning_effort": "high"},
    ):
        assert gateway.request_parameters(params)["max_tokens"] == 8192

    gateway.capacity = ModelCapacity(working_window=24000)
    assert gateway.request_parameters({"reasoning_effort": "high"})["max_tokens"] == 6000

    # 协议余量很大时，仍需保留至少 1024 token 输入空间。
    gateway.capacity = ModelCapacity(working_window=32768, framing_reserve=28000, output_reserve=1024)
    assert gateway.request_parameters({"reasoning_effort": "high"})["max_tokens"] == 3744
