"""真实投影和快照回放共享相同步骤标识。"""

import pytest
from sqlalchemy import select
from test_api_worker import client as _client
from test_api_worker import services as _services

from knowledgeops_agent.persistence.models import ConversationEvent

client, services = _client, _services


@pytest.mark.parametrize("end", ["reasoning_delta", "model_delta", "model_finished", "model_aborted"])
def test_retry_converges_and_fallback_survives_reload(client, services, end):
    jobs = services.jobs
    cid = jobs.create_conversation()["id"]
    rid = jobs.enqueue(cid, "容灾", request_key="retry")["id"]
    jobs.claim("worker", run_id=rid, generation=1)
    url = f"/api/conversations/{cid}/snapshot"
    step = {"call_id": "s1"}
    jobs.append_event(rid, "model_started", step)
    retry = dict(attempt=2, max_attempts=3, delay_seconds=1.5, reason="timeout")
    jobs.append_event(rid, "model_retrying", step | retry)
    key = f"retrying:{rid}:s1"
    assert client.get(url).json()["turns"][0]["items"][-1] == {
        "id": key, "kind": "model_resilience", "status": "running", **retry,
    }
    switch = dict(reason="timeout", from_model="a", to_model="b")
    jobs.append_event(rid, "model_fallback", step | switch)
    jobs.append_event(rid, end, step | {"text": "恢复"})
    with jobs.sessions() as session:
        events = session.scalars(select(ConversationEvent).where(
            ConversationEvent.run_id == rid).order_by(ConversationEvent.sequence))
        assert [(e.kind, e.data.get("existing_only")) for e in events
                if e.data.get("item", {}).get("kind") == "model_resilience"] == [
            ("item_started", None), ("item_completed", True), ("item_completed", None)]
    items = client.get(url).json()["turns"][0]["items"]
    assert [i["status"] for i in items if i["id"] == key] == ["completed"]
    assert {"id": f"fallback:{rid}:s1", "kind": "model_resilience",
            "status": "completed", **switch} in items


def resilience_rows(jobs, rid):
    with jobs.sessions() as session:
        events = session.scalars(select(ConversationEvent).where(
            ConversationEvent.run_id == rid).order_by(ConversationEvent.sequence))
        return [(e.kind, e.data["item"]["id"], e.data.get("existing_only"))
                for e in events if e.data.get("item", {}).get("kind") == "model_resilience"]


@pytest.fixture
def streaming_run(client, services):
    jobs = services.jobs
    cid = jobs.create_conversation()["id"]
    rid = jobs.enqueue(cid, "流式输出", request_key="stream")["id"]
    jobs.claim("worker", run_id=rid, generation=1)
    jobs.append_event(rid, "model_started", {"call_id": "one"})
    return jobs, rid


def test_plain_stream_never_writes_resilience_rows(streaming_run):
    jobs, rid = streaming_run
    for kind in ("reasoning_delta", "model_delta", "model_delta", "model_finished"):
        jobs.append_event(rid, kind, {"text": "片段"})
    assert resilience_rows(jobs, rid) == []


@pytest.mark.parametrize("first", ["reasoning_delta", "model_delta", "model_finished", "model_aborted"])
def test_only_first_recovery_settles_retry(streaming_run, first):
    jobs, rid = streaming_run
    jobs.append_event(rid, "model_retrying", {"call_id": "one"})
    jobs.append_event(rid, first, {"text": "恢复"})
    if first.endswith("_delta"):
        for kind in ("model_delta", "model_delta", "model_finished"):
            jobs.append_event(rid, kind, {"text": "继续"})
    key = f"retrying:{rid}:one"
    assert resilience_rows(jobs, rid) == [("item_started", key, None), ("item_completed", key, True)]


def test_fallback_closes_retry_before_showing_switch(streaming_run):
    jobs, rid = streaming_run
    jobs.append_event(rid, "model_retrying", {})
    jobs.append_event(rid, "model_fallback", {"from_model": "a", "to_model": "b"})
    key = f"retrying:{rid}:one"
    assert resilience_rows(jobs, rid) == [
        ("item_started", key, None),
        ("item_completed", key, True),
        ("item_completed", f"fallback:{rid}:one", None),
    ]


def test_another_step_does_not_settle_a_retry(streaming_run):
    jobs, rid = streaming_run
    jobs.append_event(rid, "model_retrying", {"call_id": "one"})
    jobs.append_event(rid, "model_delta", {"call_id": "two", "text": "另一步"})
    assert resilience_rows(jobs, rid) == [("item_started", f"retrying:{rid}:one", None)]
