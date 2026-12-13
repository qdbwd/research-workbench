"""从实际模型输入提取联合检索已读证据，并在绑定时复查资料资格。"""

import hashlib
import json

from langchain_core.messages import ToolMessage
from sqlalchemy import select

from knowledgeops_agent.harness.context.budget import assemble_messages, split_context_tail
from knowledgeops_agent.knowledge.citations import clickable_evidence_ids
from knowledgeops_agent.persistence.models import (
    Evidence,
    KnowledgeDocument,
    KnowledgeVersion,
    ModelStep,
    Run,
    RunEvent,
)
from knowledgeops_agent.retrieval.collections import mounted_reference_scope
from knowledgeops_agent.sources.service import is_current_search_segment


def reference_digest(item):
    """只在运行事件中保存指纹，避免把检索正文复制到数据库。"""
    return hashlib.sha256(json.dumps(item, sort_keys=True, ensure_ascii=False).encode()).hexdigest()


def _current_reference(session, root, item: dict, *, verify_text: bool) -> bool:
    identity = item.get("evidence_id")
    row = session.get(Evidence, identity) if isinstance(identity, str) else None
    if identity is None and "object_link" in item:
        if verify_text and session.scalar(
            select(RunEvent.sequence).join(Run, Run.id == RunEvent.run_id).where(
                Run.root_id == root.id, RunEvent.kind == "reference_read",
                RunEvent.data["digest"].as_string() == reference_digest(item),
            ).limit(1)
        ) is None:
            return False
        segment_id = item.get("segment_id")
        version_id = item.get("version_id")
    else:
        if row is None or row.root_id != root.id:
            return False
        if verify_text and (
            row.quote != item.get("text") or row.start_offset != item.get("start")
            or row.end_offset != item.get("end")
        ):
            return False
        segment_id, version_id = row.source_segment_id, row.knowledge_version_id
    # 新旧记录都要按当前授权、撤回状态和挂载范围复核。
    document_ids, source_ids = mounted_reference_scope(session, root.input_data)
    if segment_id:
        return (
            not root.input_data.get("knowledge_only") and item.get("kind") == "material"
            and is_current_search_segment(
                session, segment_id, root_id=root.id,
                source_ids=source_ids,
            )
        )
    return item.get("kind") == "knowledge" and session.scalar(
        select(KnowledgeVersion.id)
        .join(KnowledgeDocument, KnowledgeDocument.id == KnowledgeVersion.document_id)
        .where(
            KnowledgeVersion.id == version_id, KnowledgeVersion.archived.is_(False),
            KnowledgeDocument.current_version_id == KnowledgeVersion.id,
            True if document_ids is None else KnowledgeDocument.id.in_(document_ids),
            KnowledgeDocument.deleted_at.is_(None),
        )
    ) is not None


def prepare_reference_messages(session, root, messages, *, verify_text: bool = True):
    """只检查联合检索工具消息；被压缩掉的证据不会误计入本次模型输入。"""
    prepared, ids = [], set()
    for message in messages:
        if not isinstance(message, ToolMessage) or message.name != "search_references" or message.status == "error":
            prepared.append(message)
            continue
        message, tail = split_context_tail(message)
        try:
            result = json.loads(message.content) if isinstance(message.content, str) else {}
        except ValueError:
            result = {}
        if not isinstance(result, dict) or not isinstance(result.get("evidence"), list):
            result = {"evidence": [], "unavailable_reason": "引用已无法核验，请重新检索"}
        original = result["evidence"]
        kept = [
            item for item in original if isinstance(item, dict)
            and _current_reference(session, root, item, verify_text=verify_text)
        ]
        # 诊断沿用旧快照字段。新记录只保留对象路径，避免复制标题或依赖 Markdown 标签。
        for item in kept:
            if item.get("evidence_id"):
                ids.add(item["evidence_id"])
            elif item["kind"] == "material":
                ids.add(f"/sources/{item['asset_id']}?version={item['version_id']}")
            else:
                ids.add(f"/knowledge/{item['asset_id']}")
        if len(kept) < len(original):
            result["unavailable_count"] = result.get("unavailable_count", 0) + len(original) - len(kept)
        result["evidence"] = kept
        verified = message.model_copy(update={
            "content": json.dumps(result, ensure_ascii=False, separators=(",", ":")), "artifact": None,
        })
        prepared.extend(assemble_messages([tail] if tail is not None else [], [verified]))
    return prepared, sorted(ids)


def final_reference_ids(session, run_id: str, answer: str) -> list[str]:
    """用户看到的引用与已绑定证据求交集，三类诊断事实分别保存。"""
    cited = set(clickable_evidence_ids(answer))
    bindings = session.scalars(select(ModelStep.request_snapshot["reference_evidence_ids"]).where(
        ModelStep.run_id == run_id, ModelStep.request_snapshot.has_key("reference_evidence_ids"),
    ))
    return sorted({key for ids in bindings for key in ids if key in cited or (key.startswith("/") and f"]({key})" in answer)})
