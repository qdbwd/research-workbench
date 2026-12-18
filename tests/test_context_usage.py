"""上下文占用来自当前会话主Agent的单次输入，不是累计消费或子任务用量。"""

import pytest
from langchain_core.messages import HumanMessage
from test_api_worker import client as _client
from test_api_worker import services as _services

client = _client
services = _services


def make_run(services):
    conversation = services.jobs.create_conversation()
    run = services.jobs.enqueue(conversation["id"], "任务", request_key=conversation["id"])
    return conversation, run


def record(services, run, *, purpose="agent", actual=None, legacy=False, run_id=None, cache=None):
    capacity = services.gateway.capacity.measure({"messages": [{"role": "user", "content": "hi"}]})
    if legacy:
        capacity["method"] = "utf8_bytes_plus_framing_v1"
    reservation = services.gateway.ledger.reserve(
        run["id"], run_id or run["id"], purpose, {"capacity": capacity}
    )
    services.gateway.ledger.finish(
        reservation,
        response={"content": "ok"},
        usage={"input_tokens": actual, "output_tokens": 10, "total_tokens": actual + 10, **(cache or {})}
        if actual is not None
        else None,
    )


def test_usage_unknown_until_first_model_input_and_unknown_conversation_is_404(client, services):
    conversation, _ = make_run(services)
    response = client.get(f"/api/conversations/{conversation['id']}/context-usage")
    assert response.status_code == 200
    body = response.json()
    assert body["input_tokens"] is None
    assert body["percentage"] is None
    assert body["model_window"] == 1048576
    assert body["summary_trigger_basis"] == services.gateway.capacity.summary_trigger_basis
    assert client.get("/api/conversations/missing/context-usage").status_code == 404


def test_usage_uses_latest_root_agent_input_excluding_other_work(client, services):
    conversation, run = make_run(services)
    record(services, run, actual=131072)
    record(services, run, purpose="context_summary", actual=100)
    record(services, run, purpose="agent", actual=200, run_id="child")
    _, other = make_run(services)
    record(services, other, actual=900000)
    before = len(services.gateway.ledger.records())
    result = client.get(f"/api/conversations/{conversation['id']}/context-usage").json()
    assert result["input_tokens"] == 131072
    assert result["percentage"] == 25
    assert result["method"] == "provider_usage"
    assert result["basis"] == "last_model_input"
    assert result["run_id"] == run["id"]
    assert result["output_reserve"] == 16384
    assert result["working_window"] == 524288
    assert result["model_window"] == 1048576
    assert result["summary_trigger_tokens"] == 471859
    assert len(services.gateway.ledger.records()) == before


def test_usage_shows_token_estimate_but_never_labels_old_bytes_as_tokens(client, services):
    conversation, run = make_run(services)
    record(services, run)
    endpoint = f"/api/conversations/{conversation['id']}/context-usage"
    estimate = client.get(endpoint).json()
    assert estimate["method"] == "deepseek_v41_tokenizer_v1"
    assert estimate["input_tokens"] > 0 and estimate["estimated"] is True
    record(services, run, legacy=True)
    legacy = client.get(endpoint).json()
    assert legacy["input_tokens"] is None
    assert legacy["percentage"] is None
    assert legacy["unavailable_reason"] == "legacy_byte_estimate"


def test_usage_after_completed_turn_prefers_matching_compaction_estimate(client, services):
    conversation, run = make_run(services)
    record(services, run, actual=240000, cache={"prompt_cache_hit_tokens": 200000})
    latest = services.gateway.ledger.latest_agent_request(run["id"])
    after = services.gateway.capacity.measure({"messages": [{"role": "user", "content": "摘要"}]})
    services.jobs.append_event(
        run["id"],
        "context_compacted",
        {
            "trigger": "after_turn",
            "based_on_request_id": latest["id"],
            "after": after,
        },
    )
    endpoint = f"/api/conversations/{conversation['id']}/context-usage"
    assert client.get(endpoint).json()["basis"] == "last_model_input"
    services.jobs.claim("offline-worker", run_id=run["id"], generation=1)
    services.jobs.finish(run["id"], "offline-worker", outcome={"answer": "已完成"})
    current = client.get(endpoint).json()
    assert current["basis"] == "after_turn_compaction_estimate"
    assert current["estimated"] is True
    assert current["input_tokens"] == after["input_tokens"]
    assert current["compaction_count"] == 1
    assert all(current[key] is None for key in ("cache_read_tokens", "uncached_input_tokens", "cache_hit_ratio"))
    assert current["session_cache_read_tokens"] == current["last_cache_read_tokens"] == 200000
    assert current["session_input_tokens"] == current["last_input_tokens"] == 240000
    assert current["session_cache_hit_ratio"] == current["last_cache_hit_ratio"] == 83.3
    assert current["session_cache_requests"] == 1 and current["last_uncached_input_tokens"] == 40000
    record(services, run, actual=1000)
    assert client.get(endpoint).json()["basis"] == "last_model_input"


@pytest.mark.parametrize(("cache", "expected"), [
    ({"input_token_details": {"cache_read": 986}}, (986, 14, 98.6)),
    ({"prompt_tokens_details": {"cached_tokens": 986}}, (986, 14, 98.6)),
    ({"prompt_cache_hit_tokens": 986}, (986, 14, 98.6)),
    ({"input_token_details": {"cache_read": None}, "prompt_tokens_details": {
        "cached_tokens": 986,
    }, "prompt_cache_hit_tokens": 8}, (986, 14, 98.6)),
    ({"input_token_details": {"cache_read": None}, "prompt_tokens_details": {
        "cached_tokens": None,
    }, "prompt_cache_hit_tokens": 986}, (986, 14, 98.6)),
    ({"input_token_details": {"cache_read": False}, "prompt_cache_hit_tokens": 986}, (None, None, None)),
    ({"prompt_cache_hit_tokens": 0}, (0, 1000, 0.0)),
    ({"prompt_cache_hit_tokens": 1001}, (None, None, None)),
    ({"prompt_cache_hit_tokens": True}, (None, None, None)),
    ({}, (None, None, None)),
])
def test_usage_cache_reflects_only_provider_measurement(client, services, cache, expected):
    conversation, run = make_run(services)
    record(services, run, actual=1000, cache=cache)
    result = client.get(f"/api/conversations/{conversation['id']}/context-usage").json()
    assert tuple(result[key] for key in ("cache_read_tokens", "uncached_input_tokens", "cache_hit_ratio")) == expected
    assert result["compaction_count"] == 0
    assert result["session_cache_requests"] == int(expected[0] is not None)
    assert result["session_cache_read_tokens"] == result["last_cache_read_tokens"] == expected[0]
    assert result["session_cache_hit_ratio"] == result["last_cache_hit_ratio"] == expected[2]
    assert result["session_input_tokens"] == result["last_input_tokens"] == (
        1000 if expected[0] is not None else None
    )


def test_session_cache_counts_only_reported_root_inputs_even_after_manual_compaction(client, services):
    conversation, first = make_run(services)
    endpoint = f"/api/conversations/{conversation['id']}/context-usage"
    hit = {"prompt_cache_hit_tokens": 600}
    record(services, first, actual=1000, cache=hit)
    record(services, first, actual=2000, cache={"input_token_details": {"cache_read": 0}})
    record(services, first, actual=9000, cache=hit, run_id="child")
    record(services, first, actual=9000, cache=hit, purpose="context_summary")
    _, other = make_run(services)
    record(services, other, actual=9000, cache=hit)
    second = services.jobs.enqueue(conversation["id"], "继续", request_key="second")
    record(services, second, actual=3000, cache={"prompt_tokens_details": {"cached_tokens": 2400}})
    record(services, second, actual=True, cache={"prompt_cache_hit_tokens": 1})
    record(services, second, actual=0, cache={"prompt_cache_hit_tokens": 0})
    record(services, second, actual=1200, cache={"prompt_cache_hit_tokens": False})
    record(services, second, actual=7000)
    before = client.get(endpoint).json()
    assert before["input_tokens"] == 7000 and before["cache_read_tokens"] is None
    after = services.gateway.capacity.measure({"messages": [{"role": "user", "content": "hi"}]}, 65536)
    after["summary_trigger_tokens"] = 471859  # 模拟旧事件仍存名义值。
    services.jobs.append_event(first["id"], "context_compacted", {
        "trigger": "manual", "after": after, "full_input_estimate": True,
    })
    services.jobs.claim("offline-worker", run_id=first["id"], generation=1)
    services.jobs.finish(first["id"], "offline-worker", outcome={"answer": "已完成"})
    current = client.get(endpoint).json()
    assert current["basis"] == "manual_compaction_estimate" and current["estimated"]
    assert current["summary_trigger_tokens"] == 454656
    for result in (before, current):
        assert result["cache_read_tokens"] is None
        assert result["session_cache_requests"] == 3
        assert result["session_input_tokens"] == 6000
        assert result["session_cache_read_tokens"] == 3000
        assert result["session_cache_hit_ratio"] == 50.0
        assert result["last_input_tokens"] == 3000 and result["last_cache_read_tokens"] == 2400
        assert result["last_uncached_input_tokens"] == 600 and result["last_cache_hit_ratio"] == 80.0


def test_context_usage_response_contract(client, services):
    conversation, run = make_run(services)
    messages = [HumanMessage("显示实际输入组成")]
    capacity = services.gateway.measure(messages, max_tokens=65536)
    capacity["components"] = services.gateway.measure_components(messages, max_tokens=65536)
    reservation = services.gateway.ledger.reserve(run["id"], run["id"], "agent", {"capacity": capacity})
    services.gateway.ledger.finish(reservation, response={"content": "ok"}, usage={"input_tokens": 123})
    result = client.get(f"/api/conversations/{conversation['id']}/context-usage").json()
    assert result["components"] == capacity["components"]
    assert result["summary_trigger_tokens"] == 454656
    expected = set("""
        basis model model_window working_window input_tokens percentage method estimated components
        unavailable_reason output_reserve framing_reserve summary_fraction summary_trigger_basis
        summary_trigger_tokens request_id run_id measured_at compaction_count cache_read_tokens
        uncached_input_tokens cache_hit_ratio session_input_tokens session_cache_read_tokens
        session_cache_hit_ratio session_cache_requests last_input_tokens last_cache_read_tokens
        last_uncached_input_tokens last_cache_hit_ratio
    """.split())
    assert set(result) == expected
    schema = client.app.openapi()["paths"]["/api/conversations/{conversation_id}/context-usage"]
    assert schema["get"]["responses"]["200"]["content"]["application/json"]["schema"] == {
        "$ref": "#/components/schemas/ContextUsageResponse"
    }


def test_usage_trigger_tokens_respects_legacy_total_tokens_basis(client, services):
    from knowledgeops_agent.harness.context.capacity import ModelCapacity
    from knowledgeops_agent.persistence.models import Run

    conversation, run = make_run(services)
    legacy = ModelCapacity.from_snapshot({"working_window": 262144})
    capacity = legacy.measure({"messages": [{"role": "user", "content": "hi"}]}, 65536)
    assert capacity["summary_trigger_basis"] == "total_tokens"
    assert capacity["summary_trigger_tokens"] == 235929
    reservation = services.gateway.ledger.reserve(
        run["id"], run["id"], "agent", {"capacity": capacity}
    )
    services.gateway.ledger.finish(
        reservation, response={"content": "ok"}, usage={"input_tokens": 1200}
    )
    endpoint = f"/api/conversations/{conversation['id']}/context-usage"
    live = client.get(endpoint).json()
    assert live["summary_trigger_basis"] == "total_tokens"
    assert live["summary_trigger_tokens"] == 235929

    # 归档快照路径同样按 total_tokens 口径返回名义触发线。
    with services.sessions.begin() as session:
        row = session.get(Run, run["id"])
        row.details_summary = {"context_usage": live}
        row.lifecycle_state = "expired"
    archived = client.get(endpoint).json()
    assert archived["summary_trigger_basis"] == "total_tokens"
    assert archived["summary_trigger_tokens"] == 235929
