"""受控示例夹具。只在明确创建试用会话时写入独立的固定版本。"""

import json
from functools import cache

from sqlalchemy import or_, select

from knowledgeops_agent.core.resources import bundled_resource
from knowledgeops_agent.persistence.models import (
    Conversation,
    KnowledgeDocument,
    KnowledgeVersion,
    OperationReceipt,
    ResearchBranchConversation,
    ResearchTask,
    Run,
    Source,
    new_id,
)
from knowledgeops_agent.retrieval.index import add_knowledge_index

CASE = "operations-pilot-v1"
FAILURE_LOG_TITLE = "试点问答失败记录"


@cache
def _case(key: str) -> dict:
    if key != CASE:
        raise ValueError("这个试用案例版本不可用。")
    return json.loads(bundled_resource(f"config/research-trial/{CASE}.json").read_text(encoding="utf-8"))


def trial_catalog(key: str = CASE) -> dict:
    """只有展示字段可进空白会话。留出题和评测标注不进入模型语料。"""
    case = _case(key)
    return {
        "key": key, "title": case["title"], "notice": case["notice"],
        "prompts": case["prompts"],
        "knowledge": [entry["title"] for entry in case["knowledge"]],
        "materials": [*(entry["title"] for entry in case["materials"]), FAILURE_LOG_TITLE],
    }


@cache
def completed_trial() -> dict | None:
    """只读随版本发布的模拟案例，独立于任何会话和运行库。"""
    path = bundled_resource(f"config/research-trial/{CASE}.completed.json")
    if not path.is_file():
        return None
    case = json.loads(path.read_text(encoding="utf-8"))
    if case["schema_version"] != 1 or case["key"] != CASE:
        raise ValueError("已完成案例与当前版本不匹配。")
    return case


def trial_owner_for_task(session, task: ResearchTask | None) -> str | None:
    """确定性解析试用研发任务的初始资产宿主会话 ID（即最初写入试用知识与材料的宿主会话）。"""
    if task is None:
        return None
    initial = session.scalar(
        select(Conversation.id)
        .join(
            OperationReceipt,
            OperationReceipt.result["home_conversation_id"].as_string() == Conversation.id,
        )
        .where(
            Conversation.trial_case.is_not(None),
            OperationReceipt.result["id"].as_string() == task.id,
            or_(
                OperationReceipt.operation_key.startswith("research:create:"),
                OperationReceipt.operation_key.startswith("research:start:"),
            ),
        )
        .limit(1)
    )
    if initial is not None:
        return initial
    linked = select(ResearchBranchConversation.conversation_id).where(
        ResearchBranchConversation.research_task_id == task.id,
    )
    seeded = session.scalar(
        select(Conversation.id)
        .where(
            Conversation.id.in_(linked),
            Conversation.trial_case.is_not(None),
            or_(
                select(KnowledgeDocument.id)
                .where(KnowledgeDocument.trial_conversation_id == Conversation.id)
                .exists(),
                select(Source.id)
                .where(Source.trial_conversation_id == Conversation.id)
                .exists(),
            ),
        )
        .limit(1)
    )
    if seeded is not None:
        return seeded
    earliest = session.scalar(
        select(Conversation.id)
        .join(
            ResearchBranchConversation,
            ResearchBranchConversation.conversation_id == Conversation.id,
        )
        .where(
            ResearchBranchConversation.research_task_id == task.id,
            Conversation.trial_case.is_not(None),
        )
        .order_by(
            (ResearchBranchConversation.branch_id == task.main_branch_id).desc(),
            ResearchBranchConversation.created_at.asc(),
            ResearchBranchConversation.id.asc(),
        )
        .limit(1)
    )
    if earliest is not None:
        return earliest
    if not task.home_conversation_id:
        return None
    conversation = session.get(Conversation, task.home_conversation_id)
    return conversation.id if conversation is not None and conversation.trial_case else None


def trial_owner_for_conversation(session, conversation_id: str | None) -> str | None:
    """解析会话归属的试用资产宿主会话 ID；同一试用研发任务下所有分支会话共享初始宿主资产。"""
    if not conversation_id:
        return None
    conversation = session.get(Conversation, conversation_id)
    if conversation is None or not conversation.trial_case:
        return None
    link = session.scalar(
        select(ResearchBranchConversation).where(
            ResearchBranchConversation.conversation_id == conversation_id,
        )
    )
    if link is not None:
        owner = trial_owner_for_task(session, session.get(ResearchTask, link.research_task_id))
        if owner is not None:
            return owner
    return conversation.id


def trial_shared_research_tasks(session, conversation_id: str) -> list[str]:
    """若待删会话是某试用研发任务的初始资产宿主，且该任务仍有其他未删除存活分支会话，返回对应任务 ID。"""
    conversation = session.get(Conversation, conversation_id)
    if conversation is None or not conversation.trial_case:
        return []
    task_ids = set(
        session.scalars(
            select(ResearchBranchConversation.research_task_id).where(
                ResearchBranchConversation.conversation_id == conversation_id,
            )
        )
    )
    task_ids.update(
        session.scalars(
            select(OperationReceipt.result["id"].as_string()).where(
                OperationReceipt.result["home_conversation_id"].as_string() == conversation_id,
                or_(
                    OperationReceipt.operation_key.startswith("research:create:"),
                    OperationReceipt.operation_key.startswith("research:start:"),
                ),
            )
        )
    )
    blocked: list[str] = []
    for task_id in sorted(task_ids):
        task = session.get(ResearchTask, task_id)
        if task is None or trial_owner_for_task(session, task) != conversation_id:
            continue
        other = session.scalar(
            select(ResearchBranchConversation.conversation_id)
            .join(Conversation, Conversation.id == ResearchBranchConversation.conversation_id)
            .where(
                ResearchBranchConversation.research_task_id == task_id,
                ResearchBranchConversation.conversation_id != conversation_id,
                Conversation.deletion_state != "deleted",
            )
            .limit(1)
        )
        if other is not None:
            blocked.append(task_id)
    return blocked


def run_trial_owner(session, root_id: str | None) -> str | None:
    if root_id is None:
        return None
    conversation_id = session.scalar(select(Run.conversation_id).where(Run.id == root_id))
    return trial_owner_for_conversation(session, conversation_id)


def seed_trial(session, conversation: Conversation, sources) -> None:
    case = _case(conversation.trial_case)
    store = session.info.get("file_store")
    for entry in case["knowledge"]:
        document = KnowledgeDocument(id=new_id(), trial_conversation_id=conversation.id)
        session.add(document)
        session.flush()
        for edition in entry["versions"]:
            version = KnowledgeVersion(
                id=new_id(), document_id=document.id, number=edition["number"], title=entry["title"],
                body=edition["body"], tags=[], summary="", category="模拟已发布知识",
                action="create" if edition["number"] == 1 else "update", root_id=conversation.id,
            )
            if store is not None:
                version.body_storage_key = f"knowledge/versions/{version.id}.md"
                version.body_sha256 = store.put(version.body_storage_key, edition["body"], session=session, purpose="knowledge")
                version.body = ""
            session.add(version)
            session.flush()
        document.current_version_id = version.id
        add_knowledge_index(session, version)

    failures = "\n\n".join(
        f"## {item['question']}\n候选：{', '.join(item['candidates'])}\n"
        f"送入模型：{item['context']}\n回答：{item['answer']}"
        for item in case["failures"]
    )
    for entry in [*case["materials"], {"title": FAILURE_LOG_TITLE, "body": failures}]:
        sources.import_text(entry["title"], entry["body"], conversation_id=conversation.id, session=session)
