"""在同一 PG 快照读取会话游标、分页轮次与输入区等待状态。"""

from collections import defaultdict

from sqlalchemy import and_, func, or_, select, tuple_

from knowledgeops_agent.app.conversations import conversation_summary, message_view
from knowledgeops_agent.app.lifecycle.access import require_conversation
from knowledgeops_agent.app.runs.outputs import output_counts
from knowledgeops_agent.app.runs.thread_items import (
    active_prompts,
    plan_item,
    primary_queue_id,
    queue_item,
    turn_fields,
)
from knowledgeops_agent.harness.permissions.settings import settings_view
from knowledgeops_agent.persistence.models import (
    ChatMessage,
    Conversation,
    ConversationEvent,
    ConversationEventClock,
    MessageDelivery,
    RagCollection,
    ResearchBranchConversation,
    Run,
    RunQuestion,
)


def _root_scope(cid):
    return (Run.conversation_id == cid, Run.parent_id.is_(None), Run.lifecycle_state != "deleted",
            Run.kind != "evolution_review", func.coalesce(Run.outcome["kind"].astext, "").not_in(("guidance", "withdrawn")))


def _queue_scope():
    return (Run.kind == "agent", Run.origin == "human", Run.status == "queued",
            Run.conversation_sequence.is_not(None), Run.execution_sequence.is_(None))


def _queue_page(session, scope, primary, after, limit):
    query = select(Run).where(*scope, *_queue_scope(), Run.id != (primary or ""))
    total = session.scalar(select(func.count()).select_from(query.subquery()))
    page = list(session.scalars(query.where(Run.conversation_sequence > after)
                                .order_by(Run.conversation_sequence).limit(limit + 1)))
    more = len(page) > limit
    page = page[:limit]
    next_after = page[-1].conversation_sequence if more else None
    messages = _messages(session, [run.id for run in page])
    return {"items": [queue_item(run, _first_user(messages[run.id])) for run in page],
            "total": total, "next_after": next_after}


def _run_page(session, scope, cid, cursor, message_id, limit):
    sort = (func.coalesce(Run.execution_sequence, 2147483647), Run.created_at, Run.id)
    query = select(Run).where(*scope)
    direction = "before"
    anchor = None
    if message_id:
        anchor = session.scalar(select(func.coalesce(MessageDelivery.target_root_id, ChatMessage.run_id)).select_from(
            ChatMessage,
        ).outerjoin(MessageDelivery, MessageDelivery.message_id == ChatMessage.id).where(
            ChatMessage.conversation_id == cid, ChatMessage.id == message_id,
        ))
        if anchor is None:
            raise KeyError("conversation message not found")
        direction = "anchor"
    elif cursor:
        direction, _, anchor = cursor.partition(":")
        if direction not in {"before", "after"} or not anchor:
            raise ValueError("invalid conversation turn cursor")
    if anchor:
        key = session.execute(select(*sort).where(*_root_scope(cid), Run.id == anchor)).one_or_none()
        if key is None:
            raise ValueError("conversation turn cursor has expired")
        ordering = tuple_(*sort)
        if direction == "after":
            query = query.where(ordering > tuple_(*key))
        elif direction == "before":
            query = query.where(ordering < tuple_(*key))
        else:
            query = query.where(ordering <= tuple_(*key))
    result = list(session.scalars(query.order_by(*(sort if direction == "after" else [field.desc() for field in sort]))
                                  .limit(limit + 1)))
    more = len(result) > limit
    result = result[:limit]
    if direction != "after":
        result.reverse()
    if not result:
        return [], None, None
    older = f"before:{result[0].id}" if (more and direction != "after") or direction == "after" else None
    newer = f"after:{result[-1].id}" if (more and direction == "after") or (anchor and direction != "after") else None
    return result, older, newer


def _messages(session, ids):
    from sqlalchemy.orm import selectinload

    messages = defaultdict(list)
    for message in session.scalars(select(ChatMessage).options(selectinload(ChatMessage.attachments)).where(
        ChatMessage.run_id.in_(ids), ~select(MessageDelivery.id).where(
            MessageDelivery.message_id == ChatMessage.id,
        ).exists(),
    ).order_by(ChatMessage.user_sequence, ChatMessage.created_at, ChatMessage.id)):
        messages[message.run_id].append(message)
    return messages


def _first_user(messages):
    return next((message for message in messages if message.role == "user"), None)


def _projected_items(session, cid, ids):
    items = defaultdict(dict)
    query = select(ConversationEvent.run_id, ConversationEvent.kind, ConversationEvent.data).where(
        ConversationEvent.conversation_id == cid, ConversationEvent.run_id.in_(ids),
        ConversationEvent.kind.in_(("item_started", "item_delta", "item_completed", "steer_received",
                                    "steer_applied", "steer_stale")),
    ).order_by(ConversationEvent.sequence)
    for run_id, kind, data in session.execute(query):
        fields = data["item"]
        item_id = fields["id"]
        current = items[run_id]
        if data.get("existing_only") and item_id not in current:
            continue
        if kind == "steer_stale":
            current.pop(item_id, None)
            continue
        if kind == "steer_applied":
            # 应用时才锚到真实步骤边界。等待气泡与已应用气泡共用同一个 id。
            current.pop(item_id, None)
        item = current.setdefault(item_id, {})
        item.update(fields)
        if "delta" in data:
            item.setdefault("_deltas", []).append(data["delta"])
        if "content" in fields:
            item.pop("_deltas", None)
    for current in items.values():
        for item in current.values():
            if deltas := item.pop("_deltas", None):
                item["content"] = item.get("content", "") + "".join(deltas)
    return items


def _missing_plans(session, ids, items):
    # 旧会话未记录提案完成事件。仅查询本页，一次读取并保留多次修订的顺序。
    missing = defaultdict(list)
    if ids:
        for q in session.scalars(select(RunQuestion).where(
            RunQuestion.run_id.in_(ids), RunQuestion.kind == "research_plan",
            RunQuestion.status == "answered",
        ).order_by(RunQuestion.created_at, RunQuestion.id)):
            if f"plan:{q.id}" not in items[q.run_id]:
                missing[q.run_id].append(plan_item(q))
    return missing


def _turn(run, messages, projected, counts, missing_plans):
    # 无事件的历史消息直接使用持久正文。分支种子可能含多个用户/助手气泡。
    initial = _first_user(messages) if not messages or messages[0].role == "user" else None
    projected_message_ids = {item.get("message_id") for item in projected.values()}
    legacy_items = [
        {"id": f"message:{message.id}", "kind": "user_message" if message.role == "user" else "assistant_text",
         "attachments": message_view(message)["attachments"], "message_id": message.id, "content": message.content, "created_at": message.created_at.isoformat(),
         "status": "completed"}
        for message in messages if message is not initial and message.id not in projected_message_ids
    ]
    timeline = [*projected.values(), *legacy_items]
    if missing_plans:
        index = next((i for i in reversed(range(len(timeline)))
                      if timeline[i]["kind"] == "assistant_text"), len(timeline))
        timeline[index:index] = missing_plans
    return {**turn_fields(run), "output_counts": counts, "items": timeline,
            "user_message": message_view(initial) if initial else None}


def _latest_human_run_inputs(session, cid):
    return session.scalar(select(Run.input_data).where(
        Run.conversation_id == cid, Run.parent_id.is_(None), Run.lifecycle_state == "active",
        Run.kind == "agent", Run.origin == "human",
        func.coalesce(Run.outcome["kind"].astext, "").not_in(("guidance", "withdrawn")),
    ).order_by(Run.conversation_sequence.desc().nullslast(), Run.created_at.desc(), Run.id.desc()).limit(1))


def _last_run_preferences(session, conversation):
    inputs = _latest_human_run_inputs(session, conversation.id)
    if inputs is None and conversation.forked_from_conversation_id:
        source = session.get(Conversation, conversation.forked_from_conversation_id)
        if source is not None and source.deletion_state == "active":
            inputs = _latest_human_run_inputs(session, source.id)
    if inputs is None:
        link = session.scalar(select(ResearchBranchConversation).where(
            ResearchBranchConversation.conversation_id == conversation.id,
        ))
        if link is not None:
            inputs = session.scalar(
                select(Run.input_data)
                .join(Conversation, Conversation.id == Run.conversation_id)
                .join(ResearchBranchConversation, ResearchBranchConversation.conversation_id == Conversation.id)
                .where(
                    ResearchBranchConversation.research_task_id == link.research_task_id,
                    Conversation.deletion_state == "active",
                    Run.parent_id.is_(None),
                    Run.lifecycle_state == "active",
                    Run.kind == "agent",
                    Run.origin == "human",
                    func.coalesce(Run.outcome["kind"].astext, "").not_in(("guidance", "withdrawn")),
                )
                .order_by(Run.created_at.desc(), Run.id.desc())
                .limit(1)
            )
    if inputs is None:
        return None
    ids = inputs.get("collection_ids") or []
    valid = set(session.scalars(select(RagCollection.id).where(RagCollection.id.in_(ids)))) if ids else set()
    scope = inputs.get("rag_scope", "auto")
    return {
        "rag_scope": "auto" if scope == "collections" and not valid else scope,
        "collection_ids": [identity for identity in ids if identity in valid],
        "stale_collection_ids": [identity for identity in ids if identity not in valid],
        "knowledge_mode": inputs.get("knowledge_mode", False),
        "publication_mode": inputs.get("publication_mode", "ask"),
        "knowledge_only": inputs.get("knowledge_only", False),
        "delegation": inputs.get("delegation", True),
        "browser_mode": inputs.get("browser_mode_requested"),
        "search_focus": inputs.get("search_focus"),
    }


def thread_snapshot(sessions, cid, *, cursor=None, message_id=None, queue_after=0, limit=40):
    with sessions.begin() as session:
        session.connection(execution_options={"isolation_level": "REPEATABLE READ"})
        conversation = require_conversation(session, cid)
        event_cursor = session.scalar(select(ConversationEventClock.last_sequence).where(
            ConversationEventClock.conversation_id == cid,
        )) or 0
        root_scope = _root_scope(cid)
        primary = primary_queue_id(session, cid)
        queue = _queue_page(session, root_scope, primary, queue_after, limit)
        scope = (*root_scope, or_(Run.id == (primary or ""), ~and_(*_queue_scope())))
        page, older, newer = _run_page(session, scope, cid, cursor, message_id, limit)
        ids = [run.id for run in page]
        messages = _messages(session, ids)
        items = _projected_items(session, cid, ids)
        missing = _missing_plans(session, ids, items)
        counts = output_counts(session, page)
        running = session.scalar(select(Run.id).where(*root_scope, Run.status == "running")
                                 .order_by(Run.execution_sequence.desc().nullslast(), Run.id).limit(1))
        waiting = list(session.scalars(select(Run.id).where(*root_scope, or_(
            Run.status.in_(("waiting_input", "waiting_children", "paused")),
            and_(Run.status == "interrupted", Run.outcome["kind"].astext.in_(("waiting_approval", "execution_unknown"))),
        )).order_by(Run.execution_sequence.desc().nullslast(), Run.id)))
        prompts = active_prompts(session, [*waiting, *([running] if running else [])])
        return {
            "conversation": {**conversation_summary(conversation),
                             "selected_learning_task_id": conversation.selected_learning_task_id,
                             "forked_from_conversation_id": conversation.forked_from_conversation_id,
                             "forked_from_message_id": conversation.forked_from_message_id,
                             "runtime_settings": settings_view(conversation), "runtime_revision": conversation.runtime_revision},
            "last_run_preferences": _last_run_preferences(session, conversation),
            "event_cursor": event_cursor, "active_turn_id": running, "waiting_turn_ids": waiting,
            "turns": [_turn(run, messages[run.id], items[run.id], counts[run.id], missing[run.id])
                      for run in page],
            "older_cursor": older, "newer_cursor": newer, "queue": queue,
            "active_question": prompts["question"], "active_approval": prompts["approval"],
        }
