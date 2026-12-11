"""Conversation cursor and timeline invariants on real PostgreSQL and Redis."""

import asyncio
import json
import os
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier
from uuid import uuid4

from alembic import command
from alembic.config import Config
from redis import Redis
from sqlalchemy import event, inspect, text
from test_api_worker import client as _client
from test_api_worker import services as _services
from test_lifecycle_conversations import conversation_case as _conversation_case
from test_lifecycle_conversations import drain_conversation
from test_lifecycle_details import checkpoint_case as _checkpoint_case
from test_lifecycle_details import detail_case as _detail_case
from test_lifecycle_details import ledger as _ledger
from test_lifecycle_details import redis_case as _redis_case

client, services = _client, _services
conversation_case, detail_case, checkpoint_case = _conversation_case, _detail_case, _checkpoint_case
ledger, redis_case = _ledger, _redis_case


def test_snapshot_restores_last_human_preferences_and_discards_deleted_collections(client, services):
    from knowledgeops_agent.persistence.models import RagCollection, Run

    jobs = services.jobs
    cid = jobs.create_conversation()["id"]
    first = jobs.enqueue(cid, "用户配置", request_key="preferences", knowledge_mode=True, delegation=False)
    second = jobs.enqueue(cid, "已撤回", request_key="withdrawn")
    third = jobs.enqueue(cid, "自主推进", request_key="automatic")
    with services.sessions.begin() as session:
        original = session.get(Run, first["id"])
        original.input_data = {**original.input_data, "rag_scope": "collections", "collection_ids": ["missing"],
                               "browser_mode": "launch"}
        session.get(Run, second["id"]).outcome = {"kind": "withdrawn"}
        session.get(Run, third["id"]).origin = "automatic"
    snapshot = client.get(f"/api/conversations/{cid}/snapshot").json()
    assert snapshot["conversation"]["trial_case"] is None
    assert snapshot["last_run_preferences"] == {
        "rag_scope": "auto", "collection_ids": [], "stale_collection_ids": ["missing"],
        "knowledge_mode": True, "publication_mode": "ask", "knowledge_only": False,
        "delegation": False, "browser_mode": None, "search_focus": None,
    }
    with services.sessions.begin() as session:
        session.add(RagCollection(id="restored", name="可用知识集"))
        original = session.get(Run, first["id"])
        original.input_data = {**original.input_data, "collection_ids": ["missing", "restored"],
                               "browser_mode_requested": "launch"}
    preferences = client.get(f"/api/conversations/{cid}/snapshot").json()["last_run_preferences"]
    assert preferences["rag_scope"] == "collections"
    assert preferences["collection_ids"] == ["restored"]
    assert preferences["stale_collection_ids"] == ["missing"]
    assert preferences["browser_mode"] == "launch"


def test_snapshot_keeps_live_and_final_item_identity(client, services):
    jobs = services.jobs
    cid = jobs.create_conversation()["id"]
    rid = jobs.enqueue(cid, "首发", request_key="first")["id"]
    jobs.claim("worker", run_id=rid, generation=1)
    jobs.append_event(rid, "model_started", {"call_id": "call-1"})
    jobs.append_event(rid, "reasoning_delta", {"call_id": "call-1", "text": "先分析"})
    jobs.append_event(rid, "model_delta", {"call_id": "call-1", "text": "回答"})
    url = f"/api/conversations/{cid}/snapshot"
    response = client.get(url)
    assert response.status_code == 200
    live = response.json()
    assert live["active_turn_id"] == rid
    assert live["turns"][0]["user_message"]["content"] == "首发"
    reasoning, answer = live["turns"][0]["items"]
    assert (reasoning["kind"], reasoning["content"]) == ("reasoning", "先分析")
    assert (answer["kind"], answer["content"]) == ("assistant_text", "回答")

    jobs.append_event(rid, "model_finished", {"call_id": "call-1"})
    jobs.finish(rid, "worker", outcome={"answer": "回答（最终全文）"})
    final = client.get(url).json()
    assert final["event_cursor"] > live["event_cursor"]
    assert final["active_turn_id"] is None
    items = final["turns"][0]["items"]
    assert [item["id"] for item in items] == [reasoning["id"], answer["id"]]
    assert items[-1]["content"] == "回答（最终全文）" and items[-1]["message_id"]


async def test_stream_replays_pg_gap_without_redis_or_evolution_rows(services):
    from knowledgeops_agent.app.runs.conversation_events import iter_conversation_events
    from knowledgeops_agent.app.runs.events import RedisEventBridge
    from knowledgeops_agent.app.runs.service import Budgets
    from knowledgeops_agent.persistence.models import Run, new_id

    url = os.environ["TEST_REDIS_URL"]
    redis = Redis.from_url(url)
    assert redis.connection_pool.connection_kwargs["db"] == 15
    bridge = RedisEventBridge(redis, url, "exec16-" + uuid4().hex)
    jobs = services.jobs
    jobs.event_bridge = bridge
    cid = jobs.create_conversation()["id"]
    rid = jobs.enqueue(cid, "保留用户内容", request_key="first")["id"]
    erid = new_id()
    try:
        with jobs.sessions.begin() as session:
            background = Run(id=erid, root_id=erid, checkpoint_id=erid,
                             kind="evolution_review", conversation_id=cid, task="隐藏复盘",
                             budgets=Budgets().model_dump())
            session.add(background)
            session.flush()
            jobs._event(session, background, "queued", {})
        jobs.claim("worker", run_id=rid, generation=1)
        jobs.append_event(rid, "model_started", {"call_id": "one"})
        key = bridge.conversation_key(cid)
        assert redis.exists(key) == 1
        redis.unlink(key)
        jobs.append_event(rid, "model_delta", {"call_id": "one", "text": "接续"})

        async def connected():
            return False

        stream = iter_conversation_events(jobs.sessions, bridge, cid, 1, connected)
        try:
            rows = []
            for _ in range(3):
                body = await asyncio.wait_for(anext(stream), 3)
                assert "event: conversation\n" in body
                rows.append(json.loads(body.split("data: ", 1)[1]))
            assert [row["sequence"] for row in rows] == [2, 3, 4]
            assert {row["run_id"] for row in rows} == {rid}
            assert rows[-1]["data"]["delta"] == "接续"
        finally:
            await stream.aclose()
    finally:
        redis.unlink(bridge.key(rid), bridge.key(erid), bridge.conversation_key(cid))
        redis.close()


def test_conversation_sequence_is_leaf_and_nested_rollback_leaves_no_gap(services):
    from knowledgeops_agent.app.runs.conversation_events import append_conversation_event
    from knowledgeops_agent.persistence.models import Conversation

    cid = services.jobs.create_conversation()["id"]
    with services.sessions.begin() as session:
        @event.listens_for(session, "before_flush")
        def verify_no_leaf_lock_during_flush(current, _context, _objects):
            assert current.connection().scalar(text(
                "SELECT last_sequence FROM conversation_event_clocks WHERE conversation_id=:cid"
            ), {"cid": cid}) is None

        append_conversation_event(session, cid, "queue_updated", {})
        nested = session.begin_nested()
        append_conversation_event(session, cid, "queue_withdrawn", {})
        nested.rollback()
        with session.begin_nested():
            append_conversation_event(session, cid, "steer_received", {})
        session.get(Conversation, cid).title = "新的标题"
        append_conversation_event(session, cid, "turn_started", {})
    with services.sessions() as session:
        assert session.execute(text("SELECT sequence, kind FROM conversation_events "
                                    "WHERE conversation_id=:cid ORDER BY sequence"), {"cid": cid}).all() == [
            (1, "queue_updated"), (2, "steer_received"), (3, "turn_started"),
        ]


def test_leaf_writers_with_and_without_control_lock_commit_contiguous_events(services):
    from knowledgeops_agent.app.runs.control import lock_control
    from knowledgeops_agent.app.runs.conversation_events import append_conversation_event

    cid = services.jobs.create_conversation()["id"]
    barrier = Barrier(2)

    def append(controlled):
        with services.jobs.sessions.begin() as session:
            session.execute(text("SET LOCAL lock_timeout = '2s'"))
            if controlled:
                lock_control(session)
                session.execute(text("SELECT id FROM conversations WHERE id=:id FOR UPDATE"), {"id": cid})
            append_conversation_event(session, cid, "queue_updated", {"controlled": controlled})
            barrier.wait(timeout=3)

    with ThreadPoolExecutor(max_workers=2) as workers:
        futures = [workers.submit(append, flag) for flag in (False, True)]
        for future in futures:
            future.result(timeout=6)
    with services.jobs.sessions() as session:
        rows = session.execute(text("SELECT sequence, data FROM conversation_events "
                                    "WHERE conversation_id=:cid ORDER BY sequence"), {"cid": cid}).all()
        assert rows == [(1, {"controlled": True}), (2, {"controlled": False})]


def test_conversation_cleanup_removes_projection_and_stream(conversation_case):
    cleaner, jobs, _, chat, _ = conversation_case
    cid = chat["id"]
    key = jobs.event_bridge.conversation_key(cid)
    assert jobs.event_bridge.client.exists(key)
    preview = cleaner.preview(cid)
    job = cleaner.admit(cid, expected_version=preview["version"])
    assert drain_conversation(cleaner, job["id"])["status"] == "completed"
    assert not jobs.event_bridge.client.exists(key)
    with jobs.sessions() as session:
        for table in ("conversation_event_clocks", "conversation_events"):
            assert not session.scalar(text(f"SELECT count(*) FROM {table} WHERE conversation_id=:cid"), {"cid": cid})


def test_0067_is_reversible_and_keeps_original_conversation(_test_database_admin):
    from knowledgeops_agent.persistence.models import (
        ChatMessage,
        ConversationEvent,
        ConversationEventClock,
        MemoryEvidence,
        MessageDelivery,
        Preference,
        PreferenceExtraction,
        Run,
        utcnow,
    )

    _, engine = _test_database_admin
    schema = "conversation_0067_" + uuid4().hex
    with engine.begin() as connection:
        connection.execute(text(f'CREATE SCHEMA "{schema}"'))
        connection.execute(text(f'SET LOCAL search_path TO "{schema}"'))
        config = Config("alembic.ini")
        config.attributes["connection"] = connection
        command.upgrade(config, "0066")
        connection.execute(text("INSERT INTO conversations (id,title,created_at) VALUES ('old','旧会话',now())"))
        before = set(inspect(connection).get_table_names())
        for attempt in range(2):
            command.upgrade(config, "0067")
            assert connection.scalar(text("SELECT version_num FROM alembic_version")) == "0067"
            columns = {column["name"]: column for column in inspect(connection).get_columns("message_deliveries")}
            assert columns["source_run_id"]["nullable"] and columns["request_key"]["nullable"]
            assert {"conversation_event_clocks", "conversation_events"} <= set(inspect(connection).get_table_names())
            if attempt == 0:
                connection.execute(Run.__table__.insert(), [
                    {"id": rid, "root_id": rid, "checkpoint_id": rid, "conversation_id": "old",
                     "task": "已有记录", "budgets": {}, "status": "completed"}
                    for rid in ("target", "legacy-source")
                ])
                states = ("applied", "pending", "stale", "legacy")
                for sequence, state in enumerate(states, 1):
                    connection.execute(ChatMessage.__table__.insert().values(
                        id=state, conversation_id="old", run_id="legacy-source" if state == "legacy" else "target",
                        role="user", content=f"原话 {state}", user_sequence=sequence,
                    ))
                    connection.execute(MessageDelivery.__table__.insert().values(
                        id=f"delivery-{state}", message_id=state, target_root_id="target", target_generation=1,
                        source_run_id="legacy-source" if state == "legacy" else None,
                        request_key=None if state == "legacy" else f"key-{state}",
                        authority_epoch=sequence, user_sequence=sequence,
                        status="applied" if state == "legacy" else state,
                    ))
                    connection.execute(Preference.__table__.insert().values(
                        id=f"preference-{state}", scope="global", content=f"偏好 {state}", source_message_id=state,
                    ))
                    connection.execute(MemoryEvidence.__table__.insert().values(
                        id=f"evidence-{state}", preference_id=f"preference-{state}", message_id=state, kind="message",
                    ))
                    connection.execute(PreferenceExtraction.__table__.insert().values(
                        message_id=state, extractor_version="fixture", result={"status": state},
                    ))
                connection.execute(ConversationEventClock.__table__.insert().values(conversation_id="old", last_sequence=1))
                connection.execute(ConversationEvent.__table__.insert().values(
                    conversation_id="old", sequence=1, run_id="target", kind="steer_received",
                    data={"message_id": "pending"}, created_at=utcnow(),
                ))
                assert connection.scalar(text("SELECT count(*) FROM message_deliveries WHERE source_run_id IS NULL")) == 3
                assert connection.scalar(text("SELECT count(*) FROM conversation_events")) == 1
            command.downgrade(config, "0066")
            assert set(inspect(connection).get_table_names()) == before
            assert connection.scalar(text("SELECT title FROM conversations WHERE id='old'")) == "旧会话"
            assert connection.execute(text("SELECT id, content FROM chat_messages ORDER BY id")).all() == [
                ("applied", "原话 applied"), ("legacy", "原话 legacy"),
            ]
            assert connection.execute(text("SELECT message_id, source_run_id FROM message_deliveries")).all() == [
                ("legacy", "legacy-source"),
            ]
            assert connection.execute(text("SELECT message_id FROM preference_extractions ORDER BY message_id")).scalars().all() == [
                "applied", "legacy",
            ]
            assert dict(connection.execute(text("SELECT id, source_message_id FROM preferences")).all()) == {
                "preference-applied": "applied", "preference-legacy": "legacy",
                "preference-pending": None, "preference-stale": None,
            }
            assert dict(connection.execute(text("SELECT id, message_id FROM memory_evidence")).all()) == {
                "evidence-applied": "applied", "evidence-legacy": "legacy",
                "evidence-pending": None, "evidence-stale": None,
            }
        connection.execute(text(f'DROP SCHEMA "{schema}" CASCADE'))
