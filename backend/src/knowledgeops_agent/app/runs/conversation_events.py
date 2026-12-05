"""会话 SSE 的事务序号、提交后转发与 PG 缺口修复。"""

from __future__ import annotations

import asyncio
import json
import time
from collections import defaultdict
from collections.abc import Callable
from dataclasses import dataclass
from datetime import datetime
from typing import TYPE_CHECKING

from redis.exceptions import RedisError
from sqlalchemy import event, select
from sqlalchemy.dialects.postgresql import insert

from knowledgeops_agent.app.lifecycle.access import require_conversation
from knowledgeops_agent.app.runs.thread_items import (
    PROJECTED,
    PROMPT_EVENTS,
    TURN_EVENTS,
    project,
    turn_fields,
)
from knowledgeops_agent.persistence.models import (
    Conversation,
    ConversationEvent,
    ConversationEventClock,
    Run,
    utcnow,
)

if TYPE_CHECKING:
    from knowledgeops_agent.app.runs.events import RedisEventBridge


@dataclass(frozen=True)
class _Pending:
    conversation_id: str
    run_id: str | None
    run_sequence: int | None
    created_at: datetime
    resolve: Callable[..., list[tuple[str, dict]]]
    bridge: RedisEventBridge | None


def _stage(session, pending_event):
    marker = "conversation_events_pending"
    if marker not in session.info:
        pending = defaultdict(list)
        session.info[marker] = pending

        def flush_before_leaf_lock(current):
            if current.in_nested_transaction() or not pending.get(current.get_transaction()):
                return
            # before_flush 的引用钩子可以合法地申请控制锁。所有 ORM 写入、引用处理、
            # 投影所需业务读取必须结束，再通过同一连接直接写入叶子序号及事件。
            current.flush()
            grouped = defaultdict(list)
            for item in pending.pop(current.get_transaction()):
                for kind, data in item.resolve(current):
                    grouped[item.conversation_id].append((item, kind, data))
            current.flush()
            _allocate(current, grouped)

        def committed(current):
            transaction = current.get_nested_transaction()
            if transaction is not None:
                pending[transaction.parent].extend(pending.pop(transaction, ()))

        def rolled_back(_current, previous):
            pending.pop(previous, None)

        def ended(_current, transaction):
            if transaction.parent is None:
                pending.clear()

        event.listen(session, "before_commit", flush_before_leaf_lock)
        event.listen(session, "after_commit", committed)
        event.listen(session, "after_soft_rollback", rolled_back)
        event.listen(session, "after_transaction_end", ended)
    transaction = session.get_nested_transaction() or session.get_transaction() or session.begin()
    session.info[marker][transaction].append(pending_event)


def _allocate(session, grouped):
    if not grouped:
        return
    connection = session.connection()
    clocks, events = ConversationEventClock.__table__, ConversationEvent.__table__
    # 先取 FK 检查需要的键共享锁，禁止在叶子锁后反向等待 Run 或 Conversation。
    live = set(connection.scalars(select(Conversation.id).where(
        Conversation.id.in_(grouped), Conversation.deletion_state == "active",
    ).order_by(Conversation.id).with_for_update(read=True, key_share=True)))
    run_ids = {item.run_id for cid in live for item, _, _ in grouped[cid] if item.run_id}
    present = set(connection.scalars(select(Run.id).where(Run.id.in_(run_ids)).order_by(Run.id)
                                    .with_for_update(read=True, key_share=True))) if run_ids else set()
    for cid in sorted(live):
        batch = grouped[cid]
        allocation = insert(clocks).values(conversation_id=cid, last_sequence=len(batch))
        last = connection.scalar(allocation.on_conflict_do_update(
            index_elements=[clocks.c.conversation_id],
            set_={"last_sequence": clocks.c.last_sequence + allocation.excluded.last_sequence},
        ).returning(clocks.c.last_sequence))
        rows = []
        for sequence, (item, kind, data) in enumerate(batch, start=last - len(batch) + 1):
            row = {"conversation_id": cid, "sequence": sequence,
                   "run_id": item.run_id if item.run_id in present else None, "run_sequence": item.run_sequence,
                   "kind": kind, "data": data, "created_at": item.created_at}
            rows.append(row)
            if item.bridge:
                item.bridge.stage(session, ConversationEvent(**row))
        connection.execute(events.insert(), rows)


def append_conversation_event(session, conversation_id, kind, data, *, run_id=None, run_sequence=None,
                              bridge=None):
    """记录已鉴权的业务事务通知，延期至 ORM 最后一次 flush 之后才物理入库。"""
    if run_id and ((run := session.get(Run, run_id)) is None or run.kind == "evolution_review"):
        return
    _stage(session, _Pending(conversation_id, run_id, run_sequence, utcnow(), lambda _: [(kind, data)], bridge))


def stage_run_projection(session, run, row, bridge):
    if run.parent_id or not run.conversation_id or run.kind == "evolution_review" or row.kind not in PROJECTED:
        return
    base_turn = turn_fields(run) if row.kind in TURN_EVENTS or row.kind in PROMPT_EVENTS else {}
    _stage(session, _Pending(run.conversation_id, run.id, row.sequence, row.created_at,
                            lambda current: project(current, run, row, base_turn), bridge))


def conversation_event_view(row):
    return {"sequence": row.sequence, "run_id": row.run_id, "run_sequence": row.run_sequence,
            "kind": row.kind, "data": row.data, "created_at": row.created_at.isoformat()}


def _page(sessions, cid, cursor):
    with sessions() as session:
        require_conversation(session, cid)
        return [conversation_event_view(row) for row in session.scalars(select(ConversationEvent).where(
            ConversationEvent.conversation_id == cid, ConversationEvent.sequence > cursor,
        ).order_by(ConversationEvent.sequence).limit(200))]


def require_event_conversation(sessions, cid):
    with sessions() as session:
        require_conversation(session, cid)


def _sse(row):
    return f"id: {row['sequence']}\nevent: conversation\ndata: {json.dumps(row, ensure_ascii=False)}\n\n"


async def iter_conversation_events(sessions, bridge, cid, cursor, disconnected, *, reconcile_seconds=5.0):
    """Redis 仅加速下一序号，丢失、过期或乱序时总由 PG 补齐。"""
    next_check = retry_at = 0.0
    heartbeat = time.monotonic()
    reader = bridge.reader() if bridge else None
    try:
        while not await disconnected():
            now = time.monotonic()
            if now >= next_check:
                rows = await asyncio.to_thread(_page, sessions, cid, cursor)
                for row in rows:
                    cursor = row["sequence"]
                    yield _sse(row)
                if len(rows) == 200:
                    continue
                next_check = time.monotonic() + (reconcile_seconds if reader and now >= retry_at else 0.5)
            if reader is not None and time.monotonic() >= retry_at:
                try:
                    result = await reader.xread({bridge.conversation_key(cid): f"{cursor}-0"}, count=200, block=1000)
                    if result:
                        await asyncio.to_thread(require_event_conversation, sessions, cid)
                    for _, entries in result:
                        for identity, fields in entries:
                            row = json.loads(fields.get(b"event", b"{}"))
                            if (not isinstance(row, dict) or identity != f"{cursor + 1}-0".encode()
                                    or row.get("sequence") != cursor + 1
                                    or not isinstance(row.get("kind"), str) or not isinstance(row.get("data"), dict)):
                                next_check = 0
                                break
                            cursor = row["sequence"]
                            yield _sse(row)
                except (RedisError, ValueError, TypeError):
                    retry_at, next_check = time.monotonic() + 5, 0
            else:
                await asyncio.sleep(0.5)
            if time.monotonic() - heartbeat >= 10:
                yield ": keepalive\n\n"
                heartbeat = time.monotonic()
    except KeyError:
        yield 'event: closed\ndata: {"reason":"conversation_deleted"}\n\n'
    finally:
        if reader is not None:
            await reader.aclose()
