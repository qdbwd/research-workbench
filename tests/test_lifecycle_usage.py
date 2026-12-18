"""完整轨迹到期后仍能显示最后有效上下文大小，不恢复项目历史用量统计。"""

from datetime import UTC, datetime, timedelta

from sqlalchemy import select
from test_api_worker import client as _client
from test_api_worker import services as _services
from test_context_usage import make_run, record
from test_lifecycle_details import checkpoint_case as _checkpoint_case
from test_lifecycle_details import detail_case as _detail_case
from test_lifecycle_details import drain
from test_lifecycle_details import ledger as _ledger
from test_lifecycle_details import redis_case as _redis_case

from knowledgeops_agent.harness.context.usage import context_usage
from knowledgeops_agent.harness.models.gateway import ModelGateway, requests
from knowledgeops_agent.persistence.models import Run

client = _client
services = _services
checkpoint_case, detail_case, ledger, redis_case = _checkpoint_case, _detail_case, _ledger, _redis_case


def test_detail_cleaner_freezes_cache_before_purge_and_keeps_it_during_cleaning(detail_case, ledger):
    cleaner, jobs, first, chat, *_ = detail_case
    gateway = ModelGateway(ledger, enabled=False, client=None)
    cleaner.usage_reader = lambda key: context_usage(
        cleaner.sessions, gateway, chat["id"], only_run_id=key,
    )
    reservation = ledger.reserve(first["id"], first["id"], "agent", {})
    ledger.finish(reservation, response={"content": "ok"},
                  usage={"input_tokens": 2000, "prompt_cache_hit_tokens": 1700})
    job = cleaner.admit(first["id"])
    with cleaner.sessions() as session:
        saved = session.get(Run, first["id"]).details_summary["context_usage"]
        assert saved["session_cache_requests"] == 1 and saved["session_cache_read_tokens"] == 1700
    assert drain(cleaner, job["id"])["phase"] == "retained_data"
    assert not ledger.records(root_id=first["id"])
    second = jobs.enqueue(chat["id"], "继续", request_key="after-purge")
    reservation = ledger.reserve(second["id"], second["id"], "agent", {})
    ledger.finish(reservation, response={"content": "ok"}, usage={"input_tokens": 100})
    result = context_usage(cleaner.sessions, gateway, chat["id"])
    assert result["input_tokens"] == 100 and result["cache_read_tokens"] is None
    assert result["session_cache_requests"] == 1 and result["session_input_tokens"] == 2000
    assert result["last_cache_read_tokens"] == 1700 and result["session_cache_hit_ratio"] == 85.0


def test_usage_survives_detail_removal_and_new_request_replaces_it(client, services):
    conversation, run = make_run(services)
    record(services, run, actual=10000)
    before = context_usage(services.sessions, services.gateway, conversation["id"], only_run_id=run["id"])
    with services.sessions.begin() as session:
        row = session.get(Run, run["id"])
        saved = {**before, "measured_at": before["measured_at"].isoformat()}
        row.details_summary = {"context_usage": saved}
        row.lifecycle_state = "expired"
    services.gateway.ledger.seal_root(run["id"])
    services.gateway.ledger.purge_root_details(run["id"])
    endpoint = f"/api/conversations/{conversation['id']}/context-usage"
    after = client.get(endpoint).json()
    assert after["input_tokens"] == 10000 and after["request_id"] == before["request_id"]
    following = services.jobs.enqueue(conversation["id"], "下一轮", request_key="usage-next")
    record(services, following, actual=20000)
    assert client.get(endpoint).json()["input_tokens"] == 20000


def test_cache_totals_survive_purge_without_counting_live_snapshot_twice(client, services):
    conversation, first = make_run(services)
    endpoint = f"/api/conversations/{conversation['id']}/context-usage"
    record(services, first, actual=1000, cache={"prompt_cache_hit_tokens": 800})
    record(services, first, actual=3000, cache={"prompt_cache_hit_tokens": 2000})
    second = services.jobs.enqueue(conversation["id"], "下一轮", request_key="usage-next")
    record(services, second, actual=6000, cache={"prompt_cache_hit_tokens": 1200})
    saved = context_usage(services.sessions, services.gateway, conversation["id"], only_run_id=first["id"])
    assert saved["session_input_tokens"] == 4000 and saved["session_cache_requests"] == 2
    assert saved["session_cache_read_tokens"] == 2800
    saved["measured_at"] = saved["measured_at"].isoformat()
    with services.sessions.begin() as session:
        row = session.get(Run, first["id"])
        row.details_summary = {"context_usage": saved}
        row.lifecycle_state = "expired"
    live = client.get(endpoint).json()
    services.gateway.ledger.seal_root(first["id"])
    services.gateway.ledger.purge_root_details(first["id"])
    for result in (live, client.get(endpoint).json()):
        assert result["session_cache_requests"] == 3
        assert result["session_input_tokens"] == 10000
        assert result["session_cache_read_tokens"] == 4000
        assert result["session_cache_hit_ratio"] == 40.0
        assert result["last_cache_read_tokens"] == 1200
    restored = context_usage(services.sessions, services.gateway, conversation["id"], only_run_id=first["id"])
    assert restored["last_cache_read_tokens"] == 2000 and restored["session_cache_requests"] == 2


def test_new_root_low_ordinal_is_newer_than_old_root_high_ordinal(client, services):
    conversation, first = make_run(services)
    for _ in range(3):
        record(services, first, actual=90000)
    following = services.jobs.enqueue(conversation["id"], "下一轮", request_key="newer")
    record(services, following, actual=100)
    # 显式时间使断言不依赖机器是否在同一时钟粒度内完成。
    with services.gateway.ledger.engine.begin() as connection:
        connection.execute(requests.update().where(requests.c.root_id == first["id"]).values(created_at=datetime.now(UTC) - timedelta(days=1)))
        assert max(connection.scalars(select(requests.c.ordinal).where(requests.c.root_id == first["id"]))) == 3
    response = client.get(f"/api/conversations/{conversation['id']}/context-usage").json()
    assert response["run_id"] == following["id"] and response["input_tokens"] == 100
