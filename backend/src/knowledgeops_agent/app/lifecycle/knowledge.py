"""知识库文档显式直删：按非级联外键序全量清理版本与文档，仅同表计数归零后安全释放磁盘文件。"""

import hashlib
import json

from sqlalchemy import delete, select
from sqlalchemy.orm import defer

from knowledgeops_agent.app.lifecycle.assets import remove_knowledge_version
from knowledgeops_agent.app.lifecycle.files import _digest, _identity, _unlink
from knowledgeops_agent.app.lifecycle.jobs import job_view
from knowledgeops_agent.app.lifecycle.service import SETTLED
from knowledgeops_agent.app.runs.control import lock_control
from knowledgeops_agent.knowledge.files import workspace_lock
from knowledgeops_agent.persistence import models as db


class KnowledgeCleaner:
    PHASES = ("knowledge_collect", "knowledge_files", "knowledge_receipts", "knowledge_projection")

    def __init__(self, sessions, jobs, *, batch_size=100):
        self.sessions, self.jobs, self.batch_size = sessions, jobs, batch_size

    def _document(self, session, identity):
        row = session.get(db.KnowledgeDocument, _identity(identity))
        if row is None:
            raise KeyError("article not found")
        return row

    def _working_file(self, session, doc):
        store = session.info.get("file_store")
        if not store or not doc.workspace_path:
            return None
        key = doc.workspace_path
        if not key.startswith("knowledge/documents/") or ".." in key.split("/") or "\\" in key or not key.endswith(".md"):
            raise ValueError("invalid knowledge working path")
        path = store.path(key)
        if not path.exists():
            return None
        # 上限同知识工作树；不能将待同步的新编辑误当作已发布内容删除。
        if path.stat().st_size > 800000:
            raise ValueError("knowledge working file exceeds synchronization limit")
        digest = hashlib.sha256(path.read_bytes()).hexdigest()
        return {"key": key, "sha256": digest, "working": True}

    def _versions(self, session, doc):
        return list(session.scalars(
            select(db.KnowledgeVersion)
            .options(defer(db.KnowledgeVersion._body))
            .where(db.KnowledgeVersion.document_id == doc.id)
            .order_by(db.KnowledgeVersion.id)
        ))

    def _preview(self, session, doc):
        blockers = []
        if doc.deleted_at:
            blockers.append("文章已从知识库移除。")
        versions = self._versions(session, doc)
        version_ids = [row.id for row in versions]
        working = self._working_file(session, doc)
        current = session.get(db.KnowledgeVersion, doc.current_version_id) if doc.current_version_id else None
        if working and (current is None or working["sha256"] != hashlib.sha256(current.body.encode()).hexdigest()):
            blockers.append("工作文件存在未同步修改，请先保存或处理这些修改，再删除文章。")
        # 在途并发保护：活跃学习任务或未收束运行正在操作该文章时拒绝删除。
        if version_ids and session.scalar(
            select(db.LearningUnit.id)
            .join(db.LearningTask, db.LearningTask.id == db.LearningUnit.task_id)
            .where(db.LearningTask.status == "active", db.LearningUnit.result_version_id.in_(version_ids))
            .limit(1)
        ):
            blockers.append("存在正在进行的学习任务依赖此文章，请先暂停学习任务后再删除。")
        if session.scalar(
            select(db.ChangeSet.id)
            .join(db.Run, db.Run.id == db.ChangeSet.root_id)
            .where(
                db.ChangeSet.status.in_(("draft", "approved")),
                db.ChangeSet.operations.contains([{"document_id": doc.id}]),
                db.Run.lifecycle_state == "active",
                db.Run.status.not_in(SETTLED),
            )
            .limit(1)
        ):
            blockers.append("存在未结束的运行正在修改此文章，请先等待或停止任务后再删除。")
        values = {
            "id": doc.id,
            "deleted": str(doc.deleted_at),
            "current": doc.current_version_id,
            "versions": [(v.id, v.body_sha256) for v in versions],
            "working": working,
            "blockers": blockers,
        }
        return {
            "version": hashlib.sha256(json.dumps(values, sort_keys=True).encode()).hexdigest(),
            "eligible": not blockers,
            "blockers": blockers,
            "title": current.title if current else "已删除文章",
            "counts": {"delete": len(versions), "keep": 0},
            "reasons": [
                "从知识库、检索和常规导出中永久移除文章，并删除全部历史版本与对应工作文件。",
                "文章引用过的来源材料及独立交付文件不随文章删除；历史对话中的旧链接将显示温和的已删除提示。",
                "删除后不能直接恢复，请谨慎确认。",
            ],
        }, working

    def preview(self, identity):
        with workspace_lock(self.sessions), self.sessions.begin() as session:
            lock_control(session)
            return self._preview(session, self._document(session, identity))[0]

    def admit(self, identity, *, expected_version):
        _identity(identity)
        with workspace_lock(self.sessions), self.sessions.begin() as session:
            lock_control(session)
            existing = session.scalar(select(db.CleanupJob).where(
                db.CleanupJob.target_kind == "knowledge", db.CleanupJob.target_id == identity,
            ))
            doc = session.get(db.KnowledgeDocument, identity)
            if existing and (doc is None or doc.deleted_at is not None):
                return job_view(existing)
            if doc is None:
                raise KeyError("article not found")
            preview, working = self._preview(session, doc)
            if preview["version"] != expected_version:
                raise ValueError("文章状态已变化，请重新核对删除范围。")
            if not preview["eligible"]:
                raise ValueError("；".join(preview["blockers"]))
            from knowledgeops_agent.retrieval.indexing import remove_rag_asset

            doc.deleted_at = self.jobs.now()
            remove_rag_asset(session, "knowledge", identity)
            session.execute(delete(db.SearchEntry).where(db.SearchEntry.document_id == identity))
            job = existing or self.jobs.create(session, "knowledge", identity)
            self.jobs.advance_in(
                job,
                phase="knowledge_files",
                cursor={"files": [working] if working else []},
                summary={"title": preview["title"], "planned": preview["counts"], "deleted": 0, "kept": 0},
            )
            return job_view(job)

    def step(self, *, identity=None):
        claim = self.jobs.claim(identity=identity, phases=self.PHASES)
        if claim is None:
            return None
        try:
            with workspace_lock(self.sessions):
                if claim["phase"] == "knowledge_projection":
                    with self.sessions.begin() as session:
                        lock_control(session)
                        job = self.jobs.owned(session, claim["id"], claim["claim_token"])
                        doc = session.get(db.KnowledgeDocument, _identity(job.target_id))
                        if doc is not None:
                            from knowledgeops_agent.retrieval.indexing import remove_rag_asset

                            doc.current_version_id = None
                            session.flush()
                            session.execute(delete(db.KnowledgeRelation).where(db.KnowledgeRelation.target_id == doc.id))
                            session.execute(delete(db.SearchEntry).where(db.SearchEntry.document_id == doc.id))
                            remove_rag_asset(session, "knowledge", doc.id)
                            session.delete(doc)
                    from knowledgeops_agent.persistence.workspace import sync_knowledge_projection

                    sync_knowledge_projection(self.sessions)
                    with self.sessions.begin() as session:
                        lock_control(session)
                        job = self.jobs.owned(session, claim["id"], claim["claim_token"])
                        self.jobs.advance_in(job, phase="completed", completed=True)
                else:
                    with self.sessions.begin() as session:
                        lock_control(session)
                        job = self.jobs.owned(session, claim["id"], claim["claim_token"])
                        doc = session.get(db.KnowledgeDocument, _identity(job.target_id))
                        if doc is None:
                            self.jobs.advance_in(job, phase="knowledge_projection", cursor={})
                        elif doc.deleted_at is None:
                            raise ValueError("article deletion has not been accepted")
                        elif job.phase == "knowledge_files":
                            self._files(session, doc, job.cursor.get("files", []))
                            self.jobs.advance_in(job, phase="knowledge_collect")
                        elif job.phase == "knowledge_receipts":
                            self._receipts(session, doc, job)
                        else:
                            self._collect(session, doc, job)
        except Exception as error:
            self.jobs.fail(claim["id"], claim["claim_token"], error)
        return self.jobs.get(claim["id"])

    def _collect(self, session, doc, job):
        removed = self._versions(session, doc)[:self.batch_size]
        files = []
        for row in removed:
            if entry := remove_knowledge_version(session, doc, row):
                files.append(entry)
        self.jobs.advance_in(
            job,
            phase="knowledge_files" if files else "knowledge_collect" if removed else "knowledge_receipts",
            cursor={"files": files} if files else {},
            summary={**job.summary, "deleted": job.summary.get("deleted", 0) + len(removed), "kept": 0},
        )

    def _files(self, session, doc, files):
        store = session.info.get("file_store")
        for item in files:
            key, digest = item["key"], _digest(item["sha256"])
            if item["working"]:
                if key != doc.workspace_path or not key.startswith("knowledge/documents/") or ".." in key.split("/"):
                    raise ValueError("working file does not belong to deleted article")
            else:
                version_id = key.removeprefix("knowledge/versions/").removesuffix(".md")
                if key != f"knowledge/versions/{_identity(version_id)}.md":
                    raise ValueError("fixed version path mismatch")
                if session.scalar(select(db.KnowledgeVersion.id).where(db.KnowledgeVersion.body_storage_key == key).limit(1)):
                    continue
            if store is None:
                raise ValueError("knowledge cleanup requires its workspace")
            store.path(key)
            _unlink(store, key, digest)

    def _receipt_candidates(self, session, doc, *, after=None, limit=100):
        query = select(db.ChangeSet).where(
            db.ChangeSet.status == "published",
            db.ChangeSet.operations.contains([{"document_id": doc.id}]),
        )
        if after:
            query = query.where(db.ChangeSet.id > after)
        return list(session.scalars(query.order_by(db.ChangeSet.id).limit(limit)))

    def _receipts(self, session, doc, job):
        """压缩已删文章的已发布审阅正文，同时保留 ChangeSet 壳与 PublishReceipt 幂等回执。"""
        rows = self._receipt_candidates(session, doc, after=job.cursor.get("after"), limit=self.batch_size + 1)
        compacted = 0
        for draft in rows[:self.batch_size]:
            identities = {item.get("document_id") for item in draft.operations if item.get("document_id")}
            alive = set(session.scalars(select(db.KnowledgeDocument.id).where(
                db.KnowledgeDocument.id.in_(identities), db.KnowledgeDocument.deleted_at.is_(None),
            )))
            if not identities or alive:
                continue  # 合并/拆分的同一回执仍涉及其他未删除文章，不能局部破坏审阅。
            session.execute(delete(db.ChangeSetRevision).where(db.ChangeSetRevision.changeset_id == draft.id))
            draft.operations, draft.workspace_paths, draft.validated_evidence_ids = [], {}, []
            for receipt in session.scalars(select(db.OperationReceipt).where(
                db.OperationReceipt.result["id"].astext == draft.id,
            )):
                receipt.result = {
                    "id": draft.id,
                    "status": "published",
                    "revision": draft.revision,
                    "operations": [],
                    "content_removed": True,
                }
            compacted += 1
        more = len(rows) > self.batch_size
        self.jobs.advance_in(
            job,
            phase="knowledge_receipts" if more else "knowledge_projection",
            cursor={"after": rows[self.batch_size - 1].id} if more else {},
            summary={**job.summary, "receipts_compacted": job.summary.get("receipts_compacted", 0) + compacted},
        )
