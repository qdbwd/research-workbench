"""L2 附件的权限、两阶段绑定及按物理地址回收。"""

import hashlib
import logging
from datetime import timedelta

from sqlalchemy import delete, select

from knowledgeops_agent.app.lifecycle.access import require_conversation
from knowledgeops_agent.app.lifecycle.files import _unlink
from knowledgeops_agent.app.runs.control import lock_control
from knowledgeops_agent.harness.models.vision import (
    estimate_image_tokens,
    normalize_upload,
    read_image,
)
from knowledgeops_agent.knowledge.files import workspace_lock
from knowledgeops_agent.persistence.installations import validate
from knowledgeops_agent.persistence.models import ChatAttachment as Attachment
from knowledgeops_agent.persistence.models import ChatMessage, Conversation, Run, utcnow
from knowledgeops_agent.persistence.models import ChatMessageAttachment as Link


class AttachmentConflict(ValueError):
    """附件状态与本次操作冲突。"""


def view(row, cid):
    return dict(
        id=row.id,
        kind=row.kind,
        filename=row.filename,
        mime_type=row.mime_type,
        bytes_size=row.bytes_size,
        width=row.width,
        height=row.height,
        url=f"/api/conversations/{cid}/attachments/{row.id}",
    )


def image_ref(row):
    return dict(
        type="image_ref",
        source_kind="chat_attachment",
        ref_id=row.id,
        storage_key=row.storage_key,
        sha256=row.sha256,
        mime_type=row.mime_type,
        filename=row.filename,
        width=row.width,
        height=row.height,
        bytes_size=row.bytes_size,
        estimated_vision_tokens=estimate_image_tokens(row.width, row.height),
    )


def _linked(aid):
    return select(Link.conversation_id).where(Link.attachment_id == aid)


def resolve(session, conversation, ids):
    """持控制锁。允许本会话暂存图、已执行历史与祖先分支已绑定图。"""
    rows = {
        a.id: a
        for a in session.scalars(
            select(Attachment).where(Attachment.id.in_(ids), Attachment.kind == "image")
        )
    }
    ancestors = set()
    current = conversation
    if any(a.status == "attached" for a in rows.values()):
        for _ in range(32):
            parent = current.forked_from_conversation_id
            if not parent or parent in ancestors:
                break
            current = session.get(Conversation, parent)
            if not current or current.deletion_state != "active":
                break
            ancestors.add(parent)
    for aid in ids:
        row = rows.get(aid)
        if row and row.status == "staged" and row.conversation_id == conversation.id:
            continue
        if row and row.status == "attached":
            owners = set(session.scalars(_linked(aid)))
            if owners & ancestors:
                continue
            if conversation.id in owners:
                # 已结束的历史消息可复用。新上传图被另一窗口抢先排队/执行时仍报冲突。
                history = (
                    select(Link.message_id)
                    .join(ChatMessage, ChatMessage.id == Link.message_id)
                    .join(Run, Run.id == ChatMessage.run_id)
                    .where(
                        Link.conversation_id == conversation.id,
                        Link.attachment_id == aid,
                        Run.execution_sequence.is_not(None),
                        Run.status.in_(("completed", "failed", "cancelled", "budget_exhausted")),
                    )
                )
                if session.scalar(history.limit(1)):
                    continue
                raise AttachmentConflict("attachment_already_attached")
        raise KeyError("attachment not found")
    return [rows[aid] for aid in ids]


def bind(session, message, rows):
    for pos, row in enumerate(rows):
        row.status = "attached"
        session.add(
            Link(
                message_id=message.id,
                attachment_id=row.id,
                conversation_id=message.conversation_id,
                position=pos,
            )
        )
    session.flush()
    session.expire(message, ["attachments"])


def release(session, message, keep=()):
    """排队编辑/撤回只解除当前消息。引用归零时从现在起保留 24 小时。"""
    previous = list(message.attachments)
    session.execute(delete(Link).where(Link.message_id == message.id))
    for row in previous:
        if row not in keep and not session.scalar(_linked(row.id).limit(1)):
            row.status = "staged"
            row.conversation_id = message.conversation_id
            row.created_at = utcnow()
    bind(session, message, keep)


def _remove(session, rows):
    keys = {row.storage_key: row.sha256 for row in rows}
    for row in rows:
        session.delete(row)
    session.flush()
    referenced = (
        set(session.scalars(select(Attachment.storage_key).where(Attachment.storage_key.in_(keys))))
        if keys
        else set()
    )
    return [(key, digest) for key, digest in keys.items() if key not in referenced]


def unlink_pending(sessions, pending, *, best_effort=False):
    """仅在提交成功后、仍持有工作区锁时调用，防止同哈希重新安装与回收交错。"""
    for key, digest in pending:
        try:
            validate("chat_attachment", key, digest)
            _unlink(sessions.kw["info"]["file_store"], key, digest)
        except Exception as error:
            if not best_effort:
                raise
            logging.getLogger(__name__).warning(
                "附件记录已清理，物理回收失败 %s (%s)", digest, type(error).__name__
            )


def _require_uploadable(session, cid):
    if require_conversation(session, cid).archived_at is not None:
        raise ValueError("会话已归档，无法上传图片")


def detach_batch(session, cid, limit):
    """每批只处理有限行；若多个分支同时被封闭，最后清理的分支负责收尾。"""
    message_ids = select(Link.message_id).where(Link.conversation_id == cid).limit(limit)
    deleted = session.execute(
        delete(Link)
        .where(Link.message_id.in_(message_ids))
        .execution_options(synchronize_session=False)
    )
    if deleted.rowcount >= limit:
        return True, []
    owned = list(
        session.scalars(
            select(Attachment)
            .where(Attachment.conversation_id == cid)
            .order_by(Attachment.id)
            .limit(limit)
        )
    )
    unused = []
    for row in owned:
        survivor = session.scalar(
            _linked(row.id)
            .join(Conversation, Conversation.id == Link.conversation_id)
            .order_by(Conversation.deletion_state != "active", Conversation.id)
            .limit(1)
        )
        if survivor:
            row.conversation_id = survivor
        else:
            unused.append(row)
    return len(owned) == limit, _remove(session, unused)


class ChatAttachmentService:
    def __init__(self, sessions):
        self.sessions = sessions

    def check_conversation(self, cid):
        with self.sessions() as s:
            _require_uploadable(s, cid)

    def stage(self, cid, filename, data):
        clean, ext, mime, (width, height) = normalize_upload(data)
        digest = hashlib.sha256(clean).hexdigest()
        key = f"attachments/{digest[:2]}/{digest}.{ext}"
        name = "".join(
            c for c in (filename or "").replace("\\", "/").split("/")[-1] if c.isprintable()
        ).strip()[:255]
        # Session.begin 仅创建逻辑事务。安装日志与硬链落盘前不取 PG 连接。
        with workspace_lock(self.sessions), self.sessions.begin() as s:
            store = s.info.get("file_store")
            if not store:
                raise ValueError("未配置工作区")
            store.put_bytes(key, clean, session=s, purpose="chat_attachment")
            lock_control(s)
            _require_uploadable(s, cid)
            row = Attachment(
                conversation_id=cid,
                storage_key=key,
                sha256=digest,
                mime_type=mime,
                width=width,
                height=height,
                bytes_size=len(clean),
                filename=name if name not in ("", ".", "..") else f"image.{ext}",
            )
            s.add(row)
            s.flush()
            return {
                **view(row, cid),
                "status": row.status,
                "created_at": row.created_at,
                "conversation_id": cid,
            }

    def download(self, cid, aid):
        with self.sessions() as s:
            require_conversation(s, cid)
            row = s.get(Attachment, aid)
            if (
                not row
                or row.kind != "image"
                or (
                    row.conversation_id != cid
                    and not s.scalar(_linked(aid).where(Link.conversation_id == cid).limit(1))
                )
            ):
                raise KeyError("attachment not found")
            store = s.info.get("file_store")
            key, digest, mime, name = row.storage_key, row.sha256, row.mime_type, row.filename
        try:
            validate("chat_attachment", key, digest)
            data = read_image(store.root if store else None, key, digest)
        except (ValueError, OSError):
            raise KeyError("attachment not found") from None
        return data, digest, mime, name

    def remove(self, cid, aid):
        with workspace_lock(self.sessions):
            with self.sessions.begin() as s:
                lock_control(s)
                require_conversation(s, cid)
                row = s.get(Attachment, aid)
                if not row or row.conversation_id != cid or row.kind != "image":
                    raise KeyError("attachment not found")
                if row.status != "staged" or s.scalar(_linked(aid).limit(1)):
                    raise AttachmentConflict("attachment_already_attached")
                pending = _remove(s, [row])
            unlink_pending(self.sessions, pending)

    def expire(self, now):
        with workspace_lock(self.sessions):
            with self.sessions.begin() as s:
                lock_control(s)
                rows = list(
                    s.scalars(
                        select(Attachment)
                        .where(
                            Attachment.status == "staged",
                            Attachment.created_at < now - timedelta(hours=24),
                            ~_linked(Attachment.id).exists(),
                        )
                        .order_by(Attachment.created_at)
                        .limit(100)
                    )
                )
                pending = _remove(s, rows)
            unlink_pending(self.sessions, pending, best_effort=True)
            return len(rows)
