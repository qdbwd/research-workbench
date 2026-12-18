"""在 Worker 领取锁下修改或撤回尚未执行的真人消息。"""

from sqlalchemy import delete, select

from knowledgeops_agent.app.attachments import image_ref, release, view
from knowledgeops_agent.app.conversations import touch_directory, touch_messages
from knowledgeops_agent.app.lifecycle.access import require_conversation
from knowledgeops_agent.app.lifecycle.idempotency import freeze_request
from knowledgeops_agent.persistence.models import ChatMessage, RunDispatch, RunEvent, TaskGrant


def require_queued_message(session, run, *, research) -> ChatMessage:
    if (
        run.parent_id
        or run.kind != "agent"
        or run.origin != "human"
        or run.status != "queued"
        or run.execution_sequence is not None
    ):
        raise ValueError("该消息已开始执行或已离开队列")
    if not run.conversation_id:
        raise ValueError("只能修改未归档会话中的排队消息")
    conversation = require_conversation(session, run.conversation_id)
    research.require_writable_conversation(session, run.conversation_id)
    if conversation.archived_at:
        raise ValueError("只能修改未归档会话中的排队消息")
    message = session.scalar(
        select(ChatMessage).where(
            ChatMessage.run_id == run.id,
            ChatMessage.role == "user",
        )
    )
    if message is None:
        raise ValueError("原始真人消息缺失")
    return message


def edit_queued_message(jobs, run_id: str, content: str | None, attachment_ids=None) -> dict:
    with jobs.sessions.begin() as session:
        run = jobs._locked(session, run_id)
        message = require_queued_message(session, run, research=jobs.adapters.research)
        content = message.content if content is None else content
        existing = {a.id: a for a in message.attachments}
        ids = list(existing) if attachment_ids is None else list(dict.fromkeys(attachment_ids))
        if not set(ids) <= existing.keys():
            raise ValueError("只能保留或移除本消息的图片")
        if (not ids and not content.strip()) or len(content) > 100000:
            raise ValueError("请填写消息或保留图片")
        rows = [existing[aid] for aid in ids]
        views = [view(a, message.conversation_id) for a in rows]
        if message.content == content and ids == list(existing):
            return {**jobs._view(run), "attachments": views}
        queued = session.scalar(
            select(RunEvent)
            .where(
                RunEvent.run_id == run.id,
                RunEvent.kind == "queued",
            )
            .order_by(RunEvent.sequence)
        )
        if queued is None:
            raise ValueError("原始排队记录缺失")
        if run.input_fingerprint is None:
            # 重放原提交仍可取到同一个 Run。排队文本由独立 PATCH 合同修改。
            freeze_request(run)
        message.content = content if content.strip() else ""
        run.task = message.content or f"[发送了 {len(rows)} 张图片]"
        if ids != list(existing):
            release(session, message, rows)
            inputs = dict(run.input_data)
            if rows:
                inputs["attachments"] = [image_ref(a) for a in rows]
            else:
                inputs.pop("attachments", None)
            run.input_data = inputs
        queued.data = {
            **queued.data,
            "publication_context": jobs._freeze_publication_context(
                session, message, run.learning_task_id
            ),
        }
        touch_messages(session, run.conversation_id)
        touch_directory(session)
        jobs._event(session, run, "queue_updated", {"message_id": message.id})
        return {**jobs._view(run), "attachments": views}


def withdraw_queued_message(jobs, run_id: str) -> dict:
    with jobs.sessions.begin() as session:
        run = jobs._locked(session, run_id)
        if run.status == "cancelled" and run.outcome.get("kind") == "withdrawn":
            return jobs._view(run)
        message = require_queued_message(session, run, research=jobs.adapters.research)
        message_id = message.id
        if message.attachments:
            freeze_request(run)
            release(session, message)
            run.input_data = {k: v for k, v in run.input_data.items() if k != "attachments"}
        session.delete(message)
        session.execute(delete(TaskGrant).where(TaskGrant.root_id == run.id))
        session.execute(delete(RunDispatch).where(RunDispatch.run_id == run.id))
        run.status, run.cancel_requested = "cancelled", True
        run.outcome, run.stop_reason = {"kind": "withdrawn"}, "已撤回排队消息"
        run.finished_at = jobs.now()
        touch_messages(session, run.conversation_id)
        touch_directory(session)
        jobs._event(
            session, run, "queue_withdrawn", {"message_id": message_id, "status": "cancelled"}
        )
        return jobs._view(run)
