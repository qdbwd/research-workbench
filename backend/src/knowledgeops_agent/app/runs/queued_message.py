"""在 Worker 领取锁下修改或撤回尚未执行的真人消息。"""

from sqlalchemy import delete, select

from knowledgeops_agent.app.conversations import touch_directory, touch_messages
from knowledgeops_agent.app.lifecycle.access import require_conversation
from knowledgeops_agent.app.lifecycle.idempotency import freeze_request
from knowledgeops_agent.app.lifecycle.references import replace_references
from knowledgeops_agent.persistence.models import ChatMessage, RunDispatch, RunEvent, TaskGrant
from knowledgeops_agent.research.autonomy import restore_latest_root


def require_queued_message(session, run) -> ChatMessage:
    if (run.parent_id or run.kind != "agent" or run.origin != "human"
            or run.status != "queued" or run.execution_sequence is not None):
        raise ValueError("该消息已开始执行或已离开队列")
    if not run.conversation_id or require_conversation(session, run.conversation_id).archived_at:
        raise ValueError("只能修改未归档会话中的排队消息")
    message = session.scalar(select(ChatMessage).where(
        ChatMessage.run_id == run.id, ChatMessage.role == "user",
    ))
    if message is None:
        raise ValueError("原始真人消息缺失")
    return message


def edit_queued_message(jobs, run_id: str, content: str) -> dict:
    if not content.strip() or len(content) > 100_000:
        raise ValueError("排队消息须为不超过 100000 字符的非空内容")
    with jobs.sessions.begin() as session:
        run = jobs._locked(session, run_id)
        message = require_queued_message(session, run)
        if message.content == content:
            return jobs._view(run)
        queued = session.scalar(select(RunEvent).where(
            RunEvent.run_id == run.id, RunEvent.kind == "queued",
        ).order_by(RunEvent.sequence))
        if queued is None:
            raise ValueError("原始排队记录缺失")
        if run.input_fingerprint is None:
            # 重放原提交仍可取到同一个 Run。排队文本由独立 PATCH 合同修改。
            freeze_request(run)
        message.content = run.task = content
        queued.data = {
            **queued.data,
            "publication_context": jobs._freeze_publication_context(session, message, run.learning_task_id),
        }
        replace_references(session, "message", message.id, content)
        touch_messages(session, run.conversation_id)
        touch_directory(session)
        jobs._event(session, run, "queue_updated", {"message_id": message.id})
        return jobs._view(run)


def withdraw_queued_message(jobs, run_id: str) -> dict:
    with jobs.sessions.begin() as session:
        run = jobs._locked(session, run_id)
        if run.status == "cancelled" and run.outcome.get("kind") == "withdrawn":
            return jobs._view(run)
        message = require_queued_message(session, run)
        message_id = message.id
        session.delete(message)
        replace_references(session, "message", message_id, "")
        session.execute(delete(TaskGrant).where(TaskGrant.root_id == run.id))
        session.execute(delete(RunDispatch).where(RunDispatch.run_id == run.id))
        run.status, run.cancel_requested = "cancelled", True
        run.outcome, run.stop_reason = {"kind": "withdrawn"}, "已撤回排队消息"
        run.finished_at = jobs.now()
        restore_latest_root(session, run)
        touch_messages(session, run.conversation_id)
        touch_directory(session)
        jobs._event(session, run, "queue_withdrawn", {"message_id": message_id, "status": "cancelled"})
        return jobs._view(run)
