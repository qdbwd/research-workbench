"""用隔离账本与受控供应商验证单次调用、崩溃及跨窗口观测。"""

import json
import time
from datetime import UTC, datetime, timedelta
from email.utils import format_datetime
from pathlib import Path
from types import SimpleNamespace

import httpx
import pytest
from langchain_core.messages import AIMessage, AIMessageChunk, HumanMessage
from sqlalchemy import update
from test_api_worker import client as _client
from test_api_worker import services as _services
from test_model_gateway import ledger as _ledger
from test_runtime import runtime_services as _runtime_services
from test_runtime import setup_run

from knowledgeops_agent.harness.context.capacity import ContextCapacityExceeded, ModelCapacity
from knowledgeops_agent.harness.models import gateway as g
from knowledgeops_agent.harness.models.chat import LedgerChatModel

client, services, ledger = _client, _services, _ledger
runtime_services = _runtime_services
CALL = dict(root_id="root", run_id="run", call_id="call")
MESSAGES = [HumanMessage("question")]


def error(code):
    req = httpx.Request("POST", "https://example.invalid")
    return httpx.HTTPStatusError(
        "provider", request=req, response=httpx.Response(code, headers={"Retry-After": "99"})
    )


class Provider:
    def __init__(self, *results):
        self.results = iter(results)
        self.calls = []

    def invoke(self, messages, **kwargs):
        self.calls.append(kwargs)
        item = next(self.results)
        if isinstance(item, BaseException):
            raise item
        return AIMessage(item)

    def stream(self, messages, **kwargs):
        yield AIMessageChunk(self.invoke(messages, **kwargs).content)


def gateway(db, primary, *backup, **options):
    return g.ModelGateway(
        db,
        enabled=True,
        client=primary,
        max_retries=2,
        fallback_client=backup[0] if backup else None,
        fallback_provider="openai-compatible",
        fallback_model="secondary",
        **options,
    )


@pytest.mark.parametrize(
    "exc", [error(429), error(502), error(503), httpx.ConnectTimeout("connect")]
)
def test_s11_retry(ledger, exc):
    provider = Provider(exc, exc, "ok")
    sleeps, events = [], []
    gw = gateway(ledger, provider, sleep_fn=sleeps.append)
    assert gw.invoke(MESSAGES, **CALL, on_retry=events.append).content == "ok"
    records = ledger.records()
    assert [r["status"] for r in records] == ["failed", "failed", "succeeded"]
    assert [r["request"]["resilience"]["attempt"] for r in records] == [1, 2, 3]
    assert records[2]["request"]["resilience"]["retry_of"] == records[1]["id"]
    assert ledger.summary("root")["root_used"] == 3
    assert ledger.linked_record("run", "call")["id"] == records[-1]["id"]
    assert [e["attempt"] for e in events] == [2, 3] and max(sleeps) <= 0.25
    if getattr(getattr(exc, "response", None), "status_code", None) == 429:
        assert sum(sleeps) == 16


def test_s11_budget_and_date(ledger):
    e = error(429)
    e.response.headers["retry-after"] = format_datetime(datetime.now(UTC) + timedelta(seconds=60))
    assert 55 < g.classify_model_error(e).retry_after <= 60
    p = Provider(e, e, "no")
    with pytest.raises(g.ModelBudgetExceeded):
        gateway(ledger, p, sleep_fn=lambda _: None).invoke(MESSAGES, **CALL, root_limit=2)
    assert len(p.calls) == ledger.summary("root")["root_used"] == 2


@pytest.mark.parametrize("code", [400, 401, 403, 404, 422])
def test_s12_fatal(ledger, code):
    backup = Provider("no")
    with pytest.raises(g.ModelCallFailed):
        gateway(ledger, Provider(error(code)), backup).invoke(MESSAGES, **CALL)
    assert not backup.calls and len(ledger.records()) == 1


@pytest.mark.parametrize(
    "chunk",
    [
        AIMessageChunk("text"),
        AIMessageChunk("", additional_kwargs={"reasoning": "x"}),
        AIMessageChunk("", tool_call_chunks=[dict(name="x", args="{}", index=0, id="x")]),
        AIMessageChunk(""),
    ],
)
def test_s12_stream(ledger, chunk):
    class Broken:
        def stream(self, *args, **kw):
            yield chunk
            raise error(503)

    backup = Provider("no")
    with pytest.raises(g.ModelCallFailed, match="stream_interrupted"):
        gateway(ledger, Broken(), backup).invoke(MESSAGES, **CALL, stream=True)
    assert not backup.calls and [x["status"] for x in ledger.records()] == ["failed"]


def test_s13_cancel(ledger):
    started = []

    def tick():
        if started and time.monotonic() > started[0] + 0.01:
            raise g.ModelCallCancelled
        return 0.25

    with pytest.raises(g.ModelCallCancelled):
        gateway(ledger, Provider(error(429), "no")).invoke(
            MESSAGES,
            **CALL,
            on_stream_tick=tick,
            on_retry=lambda _: started.append(time.monotonic()),
        )
    assert time.monotonic() - started[0] < 0.35 and ledger.summary("root")["root_used"] == 1


@pytest.mark.parametrize("crash", [True, False])
def test_s14_reopen(ledger, crash):
    p = Provider(error(503), SystemExit() if crash else "ok")
    gw = gateway(ledger, p, sleep_fn=lambda _: None)
    if crash:
        with pytest.raises(SystemExit):
            gw.invoke(MESSAGES, **CALL)
    else:
        gw.invoke(MESSAGES, **CALL)
    reopened = gateway(g.ModelLedger(ledger.engine, scope=ledger.scope), p)
    if crash:
        with pytest.raises(g.ModelCallUncertain):
            reopened.invoke(MESSAGES, **CALL)
    else:
        assert reopened.invoke(MESSAGES, **CALL).content == "ok"
    assert len(p.calls) == len(ledger.records()) == 2
    assert ledger.linked_record("run", "call")["id"] == ledger.records()[1]["id"]


def test_s14_stale_retry(ledger):
    first, _ = ledger.reserve_call("root", "run", "agent", {}, call_id="call", input_hash="h")

    def retry():
        return ledger.reserve_call(
            "root", "run", "agent", {}, call_id="call", input_hash="h", allow_retry_from=first
        )

    assert retry() == (first, False)
    ledger.finish(first, error="timeout")
    second, new = retry()
    assert new and retry() == (second, False)
    assert ledger.summary("root")["root_used"] == 2


def test_s14_atomic_competing_retries(ledger):
    from concurrent.futures import ThreadPoolExecutor

    first, _ = ledger.reserve_call("root", "run", "agent", {}, call_id="call", input_hash="old")
    ledger.finish(first, error="timeout")

    def retry(_):
        return ledger.reserve_call(
            "root", "run", "agent", {}, call_id="call", input_hash="new", allow_retry_from=first
        )

    with ThreadPoolExecutor(3) as pool:
        results = list(pool.map(retry, range(3)))
    assert sum(new for _, new in results) == 1
    assert {rid for rid, _ in results} == {ledger.linked_record("run", "call")["id"]}
    assert ledger.summary("root")["root_used"] == 2
    with pytest.raises(g.ModelReplayConflict):
        ledger.reserve_call("root", "run", "agent", {}, call_id="call", input_hash="old")


def test_s15_fallback(ledger):
    key = "fake-fallback-token"
    main = Provider(error(503), error(503), error(503))
    backup = Provider(key)
    events = []
    gw = gateway(ledger, main, backup, sleep_fn=lambda _: None, sensitive_values=[key])
    params = dict(
        extra_body={"thinking": {"type": "enabled"}, "keep": True},
        thinking=True,
        reasoning_effort="high",
    )
    gw.invoke(MESSAGES, **CALL, **params, on_fallback=events.append)
    assert len(backup.calls) == 1 and len(main.calls) == 3
    assert backup.calls[0]["extra_body"] == {"keep": True}
    assert "thinking" not in backup.calls[0] and "reasoning_effort" not in backup.calls[0]
    assert main.calls[0]["extra_body"]["thinking"]
    assert events[0]["to_model"] == "secondary"
    assert ledger.linked_record("run", "call")["request"]["resilience"]["channel"] == "fallback"
    assert key not in str(ledger.records()) and key not in str(events)
    assert gw.invoke(MESSAGES, **CALL, **params).content == "[REDACTED]"
    assert ledger.summary("root")["root_used"] == 4


def test_s15_no_switch_when_budget_exhausted(ledger):
    events = []
    backup = Provider("no")
    gw = gateway(ledger, Provider(*[error(503)] * 3), backup, sleep_fn=lambda _: None)
    with pytest.raises(g.ModelBudgetExceeded):
        gw.invoke(MESSAGES, **CALL, root_limit=3, on_fallback=events.append)
    assert not backup.calls and not events
    assert ledger.summary("root")["root_used"] == 3


def test_s15_capacity(ledger):
    backup = Provider("no")
    cap = ModelCapacity(max_output_tokens=100, output_reserve=100)
    gw = gateway(
        ledger, Provider(*[error(503)] * 3), backup, sleep_fn=lambda _: None, fallback_capacity=cap
    )
    with pytest.raises(ContextCapacityExceeded):
        gw.invoke(MESSAGES, **CALL, max_tokens=200)
    assert not backup.calls and len(ledger.records()) == 3


def test_s15_chat_events(ledger):
    events = []
    jobs = SimpleNamespace(
        guard=lambda *a, **k: {"budgets": {"model_requests": 6}},
        append_event=lambda run, kind, body: events.append((kind, body)),
        stream_cancel_requested=lambda *a, **k: False,
        note_progress=lambda _: None,
    )
    gw = gateway(ledger, Provider(*[error(502)] * 3), Provider("ok"), sleep_fn=lambda _: None)
    ctx = SimpleNamespace(
        jobs=jobs, gateway=gw, resources=None, run_id="a", root_id="a", worker_id="w"
    )
    LedgerChatModel(context=ctx)._generate(MESSAGES)
    assert [kind for kind, _ in events if kind in ("model_retrying", "model_fallback")] == [
        "model_retrying",
        "model_retrying",
        "model_fallback",
    ]
    assert len({body["call_id"] for _, body in events}) == 1


def test_s15_client_factory(ledger, monkeypatch, tmp_path):
    import sqlalchemy

    from knowledgeops_agent.core.config import Settings, create_gateway

    profile = tmp_path / "model-capacity.json"
    profile.write_text(ModelCapacity().model_dump_json())
    backup = ModelCapacity(model="secondary", endpoint_host="example.invalid", working_window=64000)
    (tmp_path / "model-capacity-fallback.json").write_text(backup.model_dump_json())
    monkeypatch.setenv("MODEL_CAPACITY_PATH", str(profile))
    monkeypatch.setattr(sqlalchemy, "create_engine", lambda *a, **kw: ledger.engine)
    settings = Settings(
        _env_file=None,
        accounting_database_url="isolated",
        model_calls_enabled=True,
        openai_api_key="fake-primary",
        openai_base_url="https://api.deepseek.com",
        model_fallback_enabled=True,
        model_fallback_model="secondary",
        model_fallback_api_key="fake-secondary",
        model_fallback_base_url="https://example.invalid",
        auth_admin_password="offline-secret",
        auth_admin_password_hash="offline-hash",
        auth_session_secret="offline-session-secret",
    )
    gw = create_gateway(settings)
    assert gw.client.max_retries == gw.fallback_client.max_retries == 0
    assert gw.max_retries == 2 and gw.fallback_capacity == backup
    assert set(gw.sensitive_values) >= {
        "fake-secondary",
        "offline-secret",
        "offline-hash",
        "offline-session-secret",
    }
    gw.client = Provider(*[error(429)] * 3)
    gw.fallback_client = Provider(ConnectionError("fake-secondary"))
    gw.sleep_fn = lambda _: None
    with pytest.raises(g.ModelCallFailed) as failure:
        gw.invoke(MESSAGES, **CALL)
    assert "fake-secondary" not in str(failure.value) + str(gw.ledger.records())
    assert gw.ledger.summary("root")["root_used"] == 4


def test_s15_missing_profile_factory(ledger, monkeypatch, tmp_path, caplog):
    import sqlalchemy

    from knowledgeops_agent.core.config import Settings, create_gateway

    profile = tmp_path / "model-capacity.json"
    profile.write_text(ModelCapacity().model_dump_json())
    monkeypatch.setenv("MODEL_CAPACITY_PATH", str(profile))
    monkeypatch.delenv("MODEL_FALLBACK_CAPACITY_PATH", raising=False)
    monkeypatch.setattr(sqlalchemy, "create_engine", lambda *a, **kw: ledger.engine)
    settings = Settings(
        _env_file=None,
        accounting_database_url="isolated",
        model_calls_enabled=True,
        model_max_retries=0,
        openai_api_key="fake-primary",
        openai_base_url="https://api.deepseek.com",
        model_fallback_enabled=True,
        model_fallback_model="secondary",
        model_fallback_api_key="fake-secondary",
        model_fallback_base_url="https://example.invalid/v1",
    )
    gw = create_gateway(settings)
    cap = gw.fallback_capacity
    assert (cap.model, cap.endpoint_host, cap.token_counter) == (
        "secondary",
        "example.invalid",
        "utf8_bytes_plus_framing_v1",
    )
    assert (cap.context_window, cap.working_window, cap.max_output_tokens, cap.output_reserve) == (
        131072,
        65536,
        8192,
        4096,
    )
    assert "WARNING" in caplog.text and "fake-secondary" not in caplog.text
    gw.client = Provider(error(503))
    gw.fallback_client = Provider("ok")
    assert gw.invoke(MESSAGES, **CALL, max_tokens=1024).content == "ok"
    assert gw.ledger.linked_record("run", "call")["request"]["resilience"]["channel"] == "fallback"
    explicit = tmp_path / "explicit.json"
    explicit.write_text(cap.model_copy(update={"working_window": 32000}).model_dump_json())
    monkeypatch.setenv("MODEL_FALLBACK_CAPACITY_PATH", str(explicit))
    assert (
        create_gateway(
            Settings(
                _env_file=None, **settings.model_dump(exclude={"model_fallback_capacity_path"})
            )
        ).fallback_capacity.working_window
        == 32000
    )
    explicit.write_text(ModelCapacity().model_dump_json())
    with pytest.raises(ValueError, match="does not match"):
        create_gateway(
            Settings(
                _env_file=None, **settings.model_dump(exclude={"model_fallback_capacity_path"})
            )
        )


@pytest.mark.parametrize("callback", ["on_retry", "on_fallback"])
def test_s15_observer_failure(ledger, callback, caplog):
    calls = []

    def broken(info):
        calls.append(info)
        raise RuntimeError("private-observer-detail")

    primary = Provider(error(503), "ok") if callback == "on_retry" else Provider(*[error(503)] * 3)
    gw = gateway(ledger, primary, Provider("ok"), sleep_fn=lambda _: None)
    assert gw.invoke(MESSAGES, **CALL, **{callback: broken}).content == "ok"
    assert len(calls) == 1
    assert ledger.linked_record("run", "call")["status"] == "succeeded"
    assert ledger.summary("root")["root_used"] == (2 if callback == "on_retry" else 4)
    assert "WARNING" in caplog.text and "private-observer-detail" not in caplog.text + str(
        ledger.records()
    )


def test_s15_guard_still_blocks(ledger):
    switches = []
    backup = Provider("no")
    gw = gateway(ledger, Provider(*[error(503)] * 3), backup, sleep_fn=lambda _: None)

    def guard(reservation, root, run):
        if ledger.record(reservation)["request"]["resilience"]["channel"] == "fallback":
            raise PermissionError("blocked")

    gw.attempt_guard = guard
    with pytest.raises(PermissionError, match="blocked"):
        gw.invoke(MESSAGES, **CALL, on_fallback=switches.append)
    assert not switches and not backup.calls
    assert ledger.linked_record("run", "call")["status"] == "failed"


def test_s15_recalculate_implicit_tokens(ledger):
    cap = ModelCapacity(model="secondary", max_output_tokens=8192, output_reserve=4096)
    primary, backup = Provider(*[error(503)] * 3), Provider("ok")
    gw = gateway(ledger, primary, backup, sleep_fn=lambda _: None, fallback_capacity=cap)
    assert (
        gw.invoke(
            MESSAGES, **CALL, extra_body={"thinking": {"type": "enabled"}}, reasoning_effort="high"
        ).content
        == "ok"
    )
    assert primary.calls[0]["max_tokens"] == 65536
    assert backup.calls == [{"max_tokens": 4096}]
    assert ledger.linked_record("run", "call")["request"]["capacity"]["output_tokens"] == 4096


@pytest.mark.parametrize("explicit", [False, True])
def test_s15_bound_step_tokens(runtime_services, explicit):
    from sqlalchemy import select

    from knowledgeops_agent.harness.models.steps import _step_scope
    from knowledgeops_agent.persistence.models import ModelStep

    _, context, _ = setup_run(runtime_services)
    gw = context.gateway
    gw.client = Provider(error(503))
    gw.fallback_client = Provider("ok")
    gw.fallback_model = "secondary"
    gw.fallback_capacity = ModelCapacity(
        model="secondary", max_output_tokens=8192, output_reserve=4096
    )
    model = LedgerChatModel(context=context)
    options = {"reasoning_effort": "high"}
    if explicit:
        options["max_tokens"] = 65536
    token = _step_scope.set((context.run_id, "bound", 0))
    try:
        if explicit:
            with pytest.raises(ContextCapacityExceeded):
                model._generate(MESSAGES, **options)
            assert not gw.fallback_client.calls
        else:
            for _ in range(2):
                assert model._generate(MESSAGES, **options).generations[0].text == "ok"
            assert gw.fallback_client.calls == [{"max_tokens": 4096}]
        with context.jobs.sessions() as session:
            step = session.scalar(select(ModelStep).where(ModelStep.run_id == context.run_id))
            assert step.request_snapshot["parameters"]["max_tokens"] == 65536
    finally:
        _step_scope.reset(token)


def test_s11_sdk_exceptions():
    import openai

    req = httpx.Request("POST", "https://example.invalid")
    for exc, category in [
        (openai.APITimeoutError(request=req), "timeout"),
        (openai.APIConnectionError(request=req), "connection"),
        (
            openai.RateLimitError("busy", response=httpx.Response(429, request=req), body=None),
            "rate_limit",
        ),
        (
            openai.InternalServerError(
                "busy", response=httpx.Response(503, request=req), body=None
            ),
            "upstream_5xx",
        ),
    ]:
        result = g.classify_model_error(exc)
        assert result.category == category and result.retryable


@pytest.mark.parametrize(
    ("exc", "category"),
    [
        (httpx.WriteTimeout("write"), "timeout"),
        (httpx.PoolTimeout("pool"), "timeout"),
        (httpx.WriteError("write"), "connection"),
        (httpx.NetworkError("network"), "connection"),
    ],
)
def test_s11_transport(exc, category):
    result = g.classify_model_error(exc)
    assert result.category == category and result.retryable


@pytest.mark.parametrize("headers", [None, {"Retry-After": "inf"}, {"Retry-After": "nan"}])
def test_s11_bad_retry_after(headers):
    exc = RuntimeError()
    exc.response = SimpleNamespace(status_code=429, headers=headers)
    result = g.classify_model_error(exc)
    assert result.retryable and result.retry_after == 0


def test_s11_budget_no_wait(ledger):
    sleeps, events = [], []
    gw = gateway(ledger, Provider(error(503), "no"), sleep_fn=sleeps.append)
    with pytest.raises(g.ModelBudgetExceeded):
        gw.invoke(MESSAGES, **CALL, root_limit=2, root_reserve=1, on_retry=events.append)
    assert not sleeps and not events


def test_s13_progress_deadline(ledger):
    sleeps, progress = [], []
    gw = gateway(ledger, Provider(error(503), "ok"), sleep_fn=sleeps.append)
    assert (
        gw.invoke(
            MESSAGES,
            **CALL,
            on_stream_tick=lambda: 0.06,
            on_stream_progress=lambda: progress.append(1),
        ).content
        == "ok"
    )
    assert max(sleeps) <= 0.06 and len(progress) >= len(sleeps)


def test_s16_health(client, services):
    db = services.gateway.ledger
    path = "/api/system/model-health"
    assert client.get(path + "?window=1d").status_code == 422
    assert set(client.get("/api/settings").json()) == {
        "supports_vision",
        "max_image_bytes",
        "max_images_per_message",
        "allowed_image_mime_types",
        "model",
        "model_calls_enabled",
        "data_scope",
        "auth_enabled",
        "rate_limit_enabled",
        "fallback_configured",
        "fallback_model",
    }
    empty = client.get(path).json()
    assert (
        empty["total_requests"] == 0
        and empty["success_rate"] is None
        and empty["avg_duration_ms"] is None
    )
    # 47e6474 原网关在隔离库写入并读回的 request，无新协议字段。
    old = json.loads(Path(__file__).with_name("exec41_47e6474_request.json").read_text())
    assert "resilience" not in old
    for index, (status, channel, attempt, days) in enumerate(
        [
            ("failed", None, 1, 0),
            ("succeeded", "primary", 2, 0),
            ("cancelled", "primary", 1, 0),
            ("succeeded", "fallback", 3, 0),
            ("failed", None, 1, 3),
            ("failed", None, 1, 9),
        ]
    ):
        packet = (
            old
            if not channel
            else {"resilience": dict(channel=channel, attempt=attempt, provider="p", model="m")}
        )
        rid = db.reserve("root", "run", "agent", packet)
        db.finish(
            rid,
            error="timeout: Bearer private-value" + "x" * 500 if status == "failed" else None,
            cancelled=status == "cancelled",
            first_token_ms=index * 10,
            duration_ms=index * 100,
        )
        if days:
            with db.engine.begin() as con:
                con.execute(
                    update(g.requests)
                    .where(g.requests.c.id == rid)
                    .values(created_at=datetime.now(UTC) - timedelta(days=days))
                )
    g.ModelLedger(db.engine, scope="other").reserve("root", "run", "agent", old)
    for window, count in (("24h", 4), ("7d", 5)):
        data = client.get(path + "?window=" + window).json()
        assert data["total_requests"] == count and data["success_rate"] == 2 / count
        assert (data["succeeded"], data["failed"], data["cancelled"]) == (2, count - 3, 1)
        for key, multiple in (("first_token_ms", 10), ("duration_ms", 100)):
            assert data["avg_" + key] == (count - 1) * multiple / 2
            assert data["p95_" + key] == pytest.approx((count - 1) * multiple * 0.95)
        assert data["fallback_switches"] == data["retry_attempts"] == 1
        assert (
            sum(c["total_requests"] for c in data["channels"] if c["channel"] == "primary")
            == count - 1
        )
        assert len(data["recent_failures"]) == count - 3
        assert all(
            f["attempt"] == 1 and len(f["error_summary"]) <= 240 for f in data["recent_failures"]
        )
        assert "private-value" not in str(data)
    for _ in range(23):
        db.finish(db.reserve("other", "run", "agent", []), error="private-value")
    assert len(client.get(path).json()["recent_failures"]) == 20
