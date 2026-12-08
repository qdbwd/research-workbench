"""研发分支的会话归属。调用方持运行控制锁后才能改变入口。"""

from copy import deepcopy

from sqlalchemy import delete, select

from knowledgeops_agent.app.conversations import touch_directory
from knowledgeops_agent.persistence.models import (
    Conversation,
    ResearchBranch,
    ResearchBranchConversation,
    ResearchTask,
    utcnow,
)


def summary(row):
    return {"id": row.id, "title": row.title}


def link_for(session, conversation_id):
    return session.scalar(select(ResearchBranchConversation).where(
        ResearchBranchConversation.conversation_id == conversation_id,
    ))


def active_for(session, branch_id):
    return session.scalar(select(ResearchBranchConversation).where(
        ResearchBranchConversation.branch_id == branch_id, ResearchBranchConversation.status == "active",
    ))


def register(session, task, branch, conversation):
    link = ResearchBranchConversation(research_task_id=task.id, branch_id=branch.id, conversation_id=conversation.id)
    session.add(link)
    session.flush()
    return link


def remove(session, conversation_id):
    session.execute(delete(ResearchBranchConversation).where(
        ResearchBranchConversation.conversation_id == conversation_id,
    ))


def branch_view(session, branch):
    relation = ResearchBranchConversation
    rows = session.execute(select(relation, Conversation).join(
        Conversation, Conversation.id == relation.conversation_id,
    ).where(
        relation.research_task_id == branch.task_id, relation.branch_id == branch.id,
        Conversation.deletion_state == "active",
    ).order_by(relation.superseded_at.desc().nulls_last(), relation.created_at.desc(), relation.id.desc()))
    active = None
    history = []
    for link, conversation in rows:
        if link.status == "active":
            active = summary(conversation)
        else:
            history.append({
                **summary(conversation),
                "created_at": link.created_at.isoformat(),
                "superseded_at": link.superseded_at.isoformat() if link.superseded_at else None,
            })
    return {"active_conversation": active, "history_conversations": history}


def supersede(link):
    link.status = "history"
    link.superseded_at = utcnow()


def create_clean(session, task, branch, title=None):
    source = session.get(Conversation, task.home_conversation_id) if task.home_conversation_id else None
    if source is None:
        link = ResearchBranchConversation
        source = session.scalar(select(Conversation).join(link, link.conversation_id == Conversation.id).where(
            link.research_task_id == task.id, Conversation.deletion_state == "active",
        ).order_by((link.branch_id == task.writing_branch_id).desc(),
                   link.superseded_at.desc().nulls_last(), link.created_at.desc(), link.id.desc()).limit(1))
    conversation = Conversation(
        title=title or f"{task.title} · {branch.name}"[:300],
        project_id=source.project_id if source else None,
        trial_case=source.trial_case if source else None,
        activity_at=utcnow(),
        runtime_settings=deepcopy(source.runtime_settings) if source and source.runtime_settings else {},
    )
    session.add(conversation)
    session.flush()
    touch_directory(session)
    return conversation


def select_existing(session, task, branch, conversation_id=None):
    from knowledgeops_agent.research.service import (
        ResearchConflict,
        _conversation,
        _conversation_busy,
    )

    link = link_for(session, conversation_id) if conversation_id else active_for(session, branch.id)
    if link is None or link.research_task_id != task.id or link.branch_id != branch.id:
        if conversation_id:
            raise ResearchConflict("conversation_not_in_branch", "请选择登记在该研发分支内的会话。")
        raise ResearchConflict("branch_has_no_conversation", "该分支没有当前活跃会话，请选择历史会话或新开会话。")
    conversation = _conversation(session, link.conversation_id)
    if conversation.archived_at is not None:
        raise ResearchConflict("conversation_unavailable", "请先恢复已归档的会话。")
    if _conversation_busy(session, conversation.id):
        raise ResearchConflict("task_busy", "目标会话仍有运行在处理，请稍后重试。")
    return conversation


def set_entry(session, task, branch, conversation):
    from knowledgeops_agent.app.runs.conversation_events import append_conversation_event
    from knowledgeops_agent.research.autonomy import invalidate

    active = active_for(session, branch.id)
    affected = {task.home_conversation_id, conversation.id}
    if active:
        affected.add(active.conversation_id)
    if active and active.conversation_id != conversation.id:
        supersede(active)
        # 部分唯一索引即时校验，先释放目标分支的活跃槽。
        session.flush()
    link = link_for(session, conversation.id)
    if link:
        link.status, link.superseded_at = "active", None
    else:
        register(session, task, branch, conversation)
    invalidate(session, task.id, "研发写入分支或会话入口已更新。")
    task.write_branch_id = None if branch.id == task.main_branch_id else branch.id
    task.home_conversation_id = conversation.id
    task.write_version += 1
    task.control_version += 1
    session.flush()
    # 业务写入完成后再推进各会话的 SSE 叶子时钟。
    for identity in sorted(affected - {None}):
        append_conversation_event(session, identity, "research_state_changed", {
            "task_id": task.id, "branch_id": branch.id, "revision_id": branch.head_revision_id,
        }, bridge=session.info.get("conversation_event_bridge"))


def require_writable(session, conversation_id):
    from knowledgeops_agent.research.service import ResearchConflict

    link = link_for(session, conversation_id)
    if link is None:
        return
    task = session.get(ResearchTask, link.research_task_id)
    if task is None or task.deleted_at is not None:
        return
    if link.status == "history":
        raise ResearchConflict(
            "research_history_conversation_readonly",
            "该会话为分支历史研发会话，请前往当前活跃会话或先将其重新激活",
        )
    branch = session.get(ResearchBranch, link.branch_id)
    if branch is not None and branch.archived_at is not None:
        raise ResearchConflict("branch_archived", "该研发分支已归档，可查看历史或从固定提交创建新分支。")
    if branch is not None and branch.pending_delivery_id is not None:
        raise ResearchConflict("delivery_finalizing", "研发成果仍在收尾，请先查看提交状态。")
