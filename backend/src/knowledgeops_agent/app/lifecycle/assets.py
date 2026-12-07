"""L1 资产非级联外键清理与 L2 会话资产解绑；三层隔离下普通会话删除绝不删非试用材料与草稿。"""

from sqlalchemy import delete, or_, select, update

from knowledgeops_agent.app.lifecycle.files import _digest, _identity, _unlink
from knowledgeops_agent.persistence import models as db


def remove_draft(session, draft):
    """删除未发布草稿及其修订；已发布草稿必须保留幂等回执壳。"""
    if draft.status == "published":
        raise ValueError("published identity must retain its idempotency receipt")
    if session.scalar(
        select(db.LearningCollaboration.id)
        .where(
            db.LearningCollaboration.draft_id == draft.id,
            db.LearningCollaboration.status == "pending",
        )
        .limit(1)
    ):
        raise ValueError("存在进行中的学习协作任务依赖此草稿，暂不能删除。")
    session.execute(
        update(db.LearningUnit).where(db.LearningUnit.draft_id == draft.id).values(draft_id=None)
    )
    # LearningCollaboration.draft_id 为非空外键，先清理已收束的协作记录再删草稿。
    session.execute(
        delete(db.LearningCollaboration).where(db.LearningCollaboration.draft_id == draft.id)
    )
    session.execute(delete(db.ChangeSetRevision).where(db.ChangeSetRevision.changeset_id == draft.id))
    session.delete(draft)


def _remove_version(session, version):
    """按非级联外键顺序清理单个来源版本，返回需核对共享计数后再删除的物理原件清单。"""
    original = None
    if version.storage_key:
        if session.info.get("source_store") is None:
            raise ValueError("source cleanup requires the configured source store")
        digest = _digest(version.original_hash or version.content_hash)
        if version.storage_key != f"{digest[:2]}/{digest}":
            raise ValueError("source original is outside its content-addressed storage")
        original = [version.storage_key, digest]
    segments = select(db.SourceSegment.id).where(db.SourceSegment.source_version_id == version.id)
    evidences = select(db.Evidence.id).where(db.Evidence.source_segment_id.in_(segments))
    # 严格按非级联外键序：citations -> evidence -> source_search_chunks -> source_segments -> run_artifacts -> source_versions
    session.execute(delete(db.Citation).where(db.Citation.evidence_id.in_(evidences)))
    session.execute(delete(db.Evidence).where(db.Evidence.source_segment_id.in_(segments)))
    session.execute(delete(db.SourceSearchChunk).where(db.SourceSearchChunk.segment_id.in_(segments)))
    session.execute(delete(db.SourceSegment).where(db.SourceSegment.source_version_id == version.id))
    session.execute(
        update(db.RunArtifact)
        .where(db.RunArtifact.promoted_version_id == version.id)
        .values(promoted_version_id=None)
    )
    source_id = version.source_id
    session.delete(version)
    session.flush()
    if not session.scalar(select(db.SourceVersion.id).where(db.SourceVersion.source_id == source_id).limit(1)):
        from knowledgeops_agent.retrieval.indexing import remove_rag_asset

        remove_rag_asset(session, "source", source_id)
        session.execute(delete(db.SourceUse).where(db.SourceUse.source_id == source_id))
        session.execute(delete(db.Source).where(db.Source.id == source_id))
    return original


def collect_source_files(session, originals):
    """元数据已提交移除；控制锁下按同表 storage_key 计数为 0 后安全 _unlink 原件。"""
    store = session.info.get("source_store")
    if originals and store is None:
        raise ValueError("source cleanup requires the configured source store")
    for key, digest in originals:
        if key != f"{_digest(digest)[:2]}/{digest}":
            raise ValueError("invalid source cleanup manifest")
        if not session.scalar(select(db.SourceVersion.id).where(db.SourceVersion.storage_key == key).limit(1)):
            _unlink(store, key, digest)


def remove_knowledge_version(session, doc, row) -> dict | None:
    """按非级联外键顺序清理单个知识版本，返回需后续安全 _unlink 的不可变版本文件清单。"""
    file_entry = None
    if row.body_storage_key:
        expected = f"knowledge/versions/{_identity(row.id)}.md"
        if row.body_storage_key != expected or session.info.get("file_store") is None:
            raise ValueError("invalid fixed knowledge storage")
        file_entry = {"key": expected, "sha256": _digest(row.body_sha256), "working": False}
    evidence = select(db.Evidence.id).where(db.Evidence.knowledge_version_id == row.id)
    # 非级联外键序：citations -> evidence -> knowledge_relations -> search_entries -> knowledge_search_chunks -> learning_units
    session.execute(delete(db.Citation).where(db.Citation.evidence_id.in_(evidence)))
    session.execute(delete(db.Citation).where(db.Citation.version_id == row.id))
    session.execute(delete(db.Evidence).where(db.Evidence.knowledge_version_id == row.id))
    session.execute(delete(db.KnowledgeRelation).where(db.KnowledgeRelation.version_id == row.id))
    session.execute(delete(db.SearchEntry).where(db.SearchEntry.version_id == row.id))
    session.execute(delete(db.KnowledgeSearchChunk).where(db.KnowledgeSearchChunk.version_id == row.id))
    session.execute(
        update(db.LearningUnit)
        .where(db.LearningUnit.result_version_id == row.id)
        .values(result_version_id=None)
    )
    if doc.current_version_id == row.id:
        doc.current_version_id = None
        session.flush()
    session.delete(row)
    return file_entry


def collect_knowledge_version_files(session, files) -> None:
    """元数据提交后，按同表 knowledge_versions.body_storage_key 计数为 0 再安全 _unlink。"""
    if not files:
        return
    store = session.info.get("file_store")
    if store is None:
        raise ValueError("knowledge cleanup requires its workspace")
    for item in files:
        key, digest = item["key"], _digest(item["sha256"])
        version_id = key.removeprefix("knowledge/versions/").removesuffix(".md")
        if key != f"knowledge/versions/{_identity(version_id)}.md":
            raise ValueError("fixed version path mismatch")
        if session.scalar(select(db.KnowledgeVersion.id).where(db.KnowledgeVersion.body_storage_key == key).limit(1)):
            continue
        store.path(key)
        _unlink(store, key, digest)


def detach_conversation_assets(session, conversation_id) -> None:
    """仅解除会话及其运行对材料的关联视图行；绝不删除任何非试用 L1 材料或草稿。"""
    session.execute(delete(db.SourceUse).where(or_(
        (db.SourceUse.owner_kind == "conversation") & (db.SourceUse.owner_id == conversation_id),
        (db.SourceUse.owner_kind == "run") & db.SourceUse.owner_id.in_(select(db.Run.id).where(
            db.Run.conversation_id == conversation_id)),
    )))


def collect_trial_assets(session, conversation_id: str, *, limit: int) -> dict:
    """仅用于试用会话（trial_case IS NOT NULL）删除时清理其专属试用材料与试用知识。"""
    originals: list[list[str]] = []
    trial_versions = list(
        session.scalars(
            select(db.SourceVersion)
            .join(db.Source, db.Source.id == db.SourceVersion.source_id)
            .where(db.Source.trial_conversation_id == conversation_id)
            .order_by(db.SourceVersion.id)
            .limit(limit + 1)
        )
    )
    for version in trial_versions[:limit]:
        if original := _remove_version(session, version):
            originals.append(original)
    if trial_versions:
        return {"more": True, "originals": originals, "knowledge_files": []}

    # 兜底清理无版本的空试用来源
    empty_sources = list(
        session.scalars(
            select(db.Source)
            .where(db.Source.trial_conversation_id == conversation_id)
            .order_by(db.Source.id)
            .limit(limit + 1)
        )
    )
    for source in empty_sources[:limit]:
        session.execute(delete(db.SourceUse).where(db.SourceUse.source_id == source.id))
        session.delete(source)
    if empty_sources:
        return {"more": True, "originals": [], "knowledge_files": []}

    knowledge_files: list[dict] = []
    trial_k_versions = list(
        session.scalars(
            select(db.KnowledgeVersion)
            .join(db.KnowledgeDocument, db.KnowledgeDocument.id == db.KnowledgeVersion.document_id)
            .where(db.KnowledgeDocument.trial_conversation_id == conversation_id)
            .order_by(db.KnowledgeVersion.id)
            .limit(limit + 1)
        )
    )
    for row in trial_k_versions[:limit]:
        doc = session.get(db.KnowledgeDocument, row.document_id)
        if entry := remove_knowledge_version(session, doc, row):
            knowledge_files.append(entry)
    if trial_k_versions:
        return {"more": True, "originals": [], "knowledge_files": knowledge_files}

    trial_docs = list(
        session.scalars(
            select(db.KnowledgeDocument)
            .where(db.KnowledgeDocument.trial_conversation_id == conversation_id)
            .order_by(db.KnowledgeDocument.id)
            .limit(limit + 1)
        )
    )
    for doc in trial_docs[:limit]:
        doc.current_version_id = None
        session.flush()
        session.execute(delete(db.KnowledgeRelation).where(db.KnowledgeRelation.target_id == doc.id))
        session.execute(delete(db.SearchEntry).where(db.SearchEntry.document_id == doc.id))
        session.delete(doc)
    if trial_docs:
        return {"more": len(trial_docs) > limit, "originals": [], "knowledge_files": []}

    detach_conversation_assets(session, conversation_id)
    return {"more": False, "originals": [], "knowledge_files": []}
