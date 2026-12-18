"""会话目录写操作与分支事务。"""

from datetime import timedelta

from langchain_core.messages import AIMessage, HumanMessage, message_to_dict
from sqlalchemy import or_, select

from knowledgeops_agent.app.activity import update_conversation_unread
from knowledgeops_agent.app.conversations import (
    conversation_summary,
    fingerprint,
    ordered_messages,
    touch_directory,
)
from knowledgeops_agent.app.lifecycle.access import require_conversation
from knowledgeops_agent.app.runs.control import lock_control
from knowledgeops_agent.app.runs.conversation_events import append_conversation_event
from knowledgeops_agent.harness.runtime.resources import content_hash
from knowledgeops_agent.persistence.models import (
    ChatMessage,
    ContinuationSnapshot,
    Conversation,
    ConversationProject,
    MessageDelivery,
    OperationReceipt,
    Run,
    new_id,
    utcnow,
)

INFLIGHT_ROOT_STATUSES = ("queued", "running", "waiting_input", "waiting_children", "paused")


class EmptyConversation(ValueError):
    """分支需要至少一条原始聊天消息。"""


def _inflight_roots():
    return select(Run.conversation_id).where(Run.parent_id.is_(None), Run.status.in_(INFLIGHT_ROOT_STATUSES))


def _notify_directory_change(session, row):
    append_conversation_event(session, row.id, "conversation_meta_updated", {
        "conversation": conversation_summary(row),
    }, bridge=session.info.get("conversation_event_bridge"))


class ConversationManagement:
    def __init__(self, sessions):
        self.sessions = sessions

    def update(self, conversation_id: str, *, title=None, pinned=None, archived=None, manual_unread=None):
        with self.sessions.begin() as session:
            # 同一控制锁下校验在途根运行和写目录，提交消息无法穿过归档检查。
            lock_control(session)
            row = require_conversation(session, conversation_id)
            directory_changed = False
            if archived is not None and archived != (row.archived_at is not None):
                if archived and session.scalar(_inflight_roots().where(Run.conversation_id == row.id).limit(1)):
                    raise ValueError("会话尚有进行中或未结束任务，请先停止后再归档")
                row.archived_at = utcnow() if archived else None
                directory_changed = True
            for field, value in (("title", title), ("pinned", pinned)):
                if value is not None and value != getattr(row, field):
                    setattr(row, field, value)
                    directory_changed = True
            if directory_changed:
                touch_directory(session)
            # 归档动作在同一控制锁事务内强制清零未读标记与未读根运行回执，防止幽灵小红点。
            if archived is True:
                update_conversation_unread(session, row, False)
            elif manual_unread is not None:
                update_conversation_unread(session, row, manual_unread)
            if directory_changed:
                _notify_directory_change(session, row)
            return conversation_summary(row)

    def archive_project(self, project_id: str):
        with self.sessions.begin() as session:
            lock_control(session)
            if session.get(ConversationProject, project_id) is None:
                raise KeyError("项目已不存在。")
            rows = list(session.scalars(select(Conversation).where(
                Conversation.project_id == project_id, Conversation.deletion_state == "active",
                Conversation.archived_at.is_(None),
            ).order_by(Conversation.id)))
            active_ids = set(session.scalars(_inflight_roots().where(
                Run.conversation_id.in_([row.id for row in rows]),
            ).distinct()))
            now = utcnow()
            archived_ids = []
            for row in rows:
                if row.id not in active_ids:
                    row.archived_at = now
                    update_conversation_unread(session, row, False)
                    _notify_directory_change(session, row)
                    archived_ids.append(row.id)
            if archived_ids:
                touch_directory(session)
            return {"project_id": project_id, "archived_count": len(archived_ids),
                    "skipped_active_count": len(active_ids), "archived_ids": archived_ids}

    def fork(self, conversation_id: str, *, request_key: str, up_to_message_id: str | None,
             title: str | None, before_message_id: str | None = None):
        if before_message_id and up_to_message_id:
            raise ValueError("只能选择一种历史分支起点。")
        key = "conversation:fork:" + fingerprint(request_key)
        digest = fingerprint([conversation_id, up_to_message_id, title, before_message_id]
                             if before_message_id else [conversation_id, up_to_message_id, title])
        from knowledgeops_agent.knowledge.files import workspace_lock

        with workspace_lock(self.sessions), self.sessions.begin() as session:
            # 分支和回执同一事务落库；与源会话删除、移动、消息写入共用锁序。
            lock_control(session)
            receipt = session.get(OperationReceipt, key)
            if receipt is not None:
                if receipt.request_hash != digest:
                    raise ValueError("分支请求键已用于不同的参数，请重新发起。")
                return receipt.result
            source = require_conversation(session, conversation_id)
            result = fork_transcript(session, source, title=title, up_to_message_id=up_to_message_id,
                                     before_message_id=before_message_id)
            session.add(OperationReceipt(operation_key=key, request_hash=digest, result=result))
            return result


def fork_transcript(session, source, *, title=None, up_to_message_id=None, before_message_id=None,
                    allow_empty=False):
    """复用 0066 可见聊天与干净续接快照，调用方持控制锁并写自己的回执。"""
    query, order = ordered_messages(source.id, transcript=True)
    query = query.where(or_(
        Run.execution_sequence.is_not(None), MessageDelivery.status == "applied",
        ChatMessage.id == before_message_id,
    ))
    messages = []
    reached_before = False
    for message in session.scalars(query.order_by(*order)):
        if message.id == before_message_id and message.role == "user":
            reached_before = True
            break
        messages.append(message)
        if message.id == up_to_message_id:
            break
    if up_to_message_id is not None and (not messages or messages[-1].id != up_to_message_id):
        raise KeyError("未在源会话找到分支起点消息。")
    if before_message_id and not reached_before:
        raise KeyError("未在源会话找到可编辑的真人消息。")
    if not messages and not reached_before and not allow_empty:
        raise EmptyConversation("该会话没有可分支的消息。")

    now = utcnow()
    sequence = max((message.user_sequence for message in messages), default=0)
    branch = Conversation(
        title=title or (source.title[:296] + "（分支）"), project_id=source.project_id,
        runtime_settings=dict(source.runtime_settings), created_at=now, activity_at=now,
        forked_from_conversation_id=source.id, forked_from_message_id=messages[-1].id if messages else None,
        messages_revision=len(messages), user_sequence=sequence,
    )
    session.add(branch)
    session.flush()
    result = {**conversation_summary(branch), "message_count": len(messages),
              "forked_from_conversation_id": branch.forked_from_conversation_id,
              "forked_from_message_id": branch.forked_from_message_id}
    touch_directory(session)
    if not messages:
        return result

    seed_id = new_id()
    seed = Run(id=seed_id, root_id=seed_id, checkpoint_id=seed_id, conversation_id=branch.id,
               kind="conversation_fork", lifecycle_state="active", status="completed", task="",
               budgets={}, execution_sequence=0, created_at=now, finished_at=now)
    session.add(seed)
    session.flush()

    # 展示层保留原协议字段；供新模型请求的快照只注入干净的可见对话。
    clones = [
        ChatMessage(id=new_id(), conversation_id=branch.id, run_id=seed.id, role=message.role,
                    content=message.content, protocol_payload=message.protocol_payload,
                    user_sequence=message.user_sequence,
                    created_at=now - timedelta(microseconds=len(messages) - position))
        for position, message in enumerate(messages)
    ]
    session.add_all(clones)
    session.flush()
    from knowledgeops_agent.app.attachments import bind, image_ref
    from knowledgeops_agent.harness.context.continuation import USER_STOP_MARKER
    from knowledgeops_agent.harness.models.vision import user_content

    for original, clone in zip(messages, clones, strict=True):
        if original.attachments:
            bind(session, clone, original.attachments)
    history = [
        message_to_dict(HumanMessage(user_content(clone.content, [image_ref(a) for a in original.attachments]), id=clone.id))
        if clone.role == "user" else message_to_dict(AIMessage(
            clone.content + (USER_STOP_MARKER if (clone.protocol_payload or {}).get("stopped_by_user") else ""),
            id=clone.id,
        ))
        for original, clone in zip(messages, clones, strict=True)
    ]
    content = {"messages": history, "summary": "", "artifact_ids": [], "task_notes": []}
    snapshot = ContinuationSnapshot(
        conversation_id=branch.id, run_id=seed.id, generation=seed.generation, parent_snapshot_id=None,
        covered_sequence=sequence, format_version=2, content=content, content_hash=content_hash(content),
    )
    session.add(snapshot)
    session.flush()
    branch.latest_snapshot_id = snapshot.id
    return result
