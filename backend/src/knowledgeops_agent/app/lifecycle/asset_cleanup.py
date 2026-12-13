"""单份 L1 资产（材料与独立交付）的显式直删与可续跑文件回收。"""

import fcntl
import hashlib
import json
import os
import stat

from sqlalchemy import delete, or_, select

from knowledgeops_agent.app.lifecycle.assets import _remove_version, collect_source_files
from knowledgeops_agent.app.lifecycle.files import _digest, _identity, _unlink
from knowledgeops_agent.app.lifecycle.jobs import job_view
from knowledgeops_agent.app.lifecycle.service import SETTLED
from knowledgeops_agent.app.runs.control import lock_control
from knowledgeops_agent.knowledge.files import workspace_lock
from knowledgeops_agent.persistence import models as db


def public_job(row):
    """产品只读取进度和影响，不暴露租约令牌或物理文件删除清单。"""
    return {key: row[key] for key in ("id", "target_kind", "target_id", "status", "phase", "summary",
                                     "last_error", "created_at", "updated_at", "finished_at")}


class AssetCleaner:
    PHASES = ("asset_collect", "asset_files")

    def __init__(self, sessions, jobs, *, batch_size=100, eligibility=None):
        self.sessions, self.jobs, self.batch_size = sessions, jobs, batch_size
        self.eligibility = eligibility

    @staticmethod
    def target(kind, identity, conversation_id=None):
        if kind not in {"source", "delivery"} or (kind == "delivery" and conversation_id):
            raise ValueError("unsupported asset deletion scope")
        _identity(identity)
        return identity + (":" + _identity(conversation_id) if conversation_id else "")

    @staticmethod
    def _owner(conversation_id):
        return ("conversation", conversation_id) if conversation_id else ("library", "default")

    def _active_runs_for_asset(self, kind, row, uses, conversation_id):
        runs = select(db.Run).where(db.Run.parent_id.is_(None), db.Run.lifecycle_state == "active")
        if kind == "delivery":
            return runs.where(db.Run.id == row.root_id)
        if conversation_id:
            return runs.where(db.Run.conversation_id == conversation_id)
        conv_ids = [use.owner_id for use in uses if use.owner_kind == "conversation"]
        run_ids = [use.owner_id for use in uses if use.owner_kind == "run"]
        # 材料归属与运行依赖是两件事。普通选材和只读证据沿其持久事实保护在途运行。
        evidence_roots = select(db.Evidence.root_id).join(
            db.SourceSegment, db.SourceSegment.id == db.Evidence.source_segment_id,
        ).join(db.SourceVersion, db.SourceVersion.id == db.SourceSegment.source_version_id).where(
            db.SourceVersion.source_id == row.id,
        )
        read_by_root = select(db.RunEvent.run_id).where(
            db.RunEvent.kind == "source_read",
            db.RunEvent.data["source_id"].as_string() == row.id,
        )
        pinned_material = select(db.ResearchRevision.id).where(
            db.ResearchRevision.id == db.Run.input_data["research"]["research_revision_id"].astext,
            db.ResearchRevision.state["material_refs"].contains([{"source_id": row.id}]),
        ).correlate(db.Run).exists()
        predicates = [
            db.Run.id.in_(read_by_root),
            db.Run.id.in_(evidence_roots),
            db.Run.input_data["source_ids"].contains([row.id]),
            pinned_material,
        ]
        if conv_ids:
            predicates.append(db.Run.conversation_id.in_(conv_ids))
        if run_ids:
            predicates.append(db.Run.id.in_(run_ids))
        return runs.where(or_(*predicates))

    def _preview(self, session, kind, identity, conversation_id=None):
        self.target(kind, identity, conversation_id)
        row = session.get(db.Source if kind == "source" else db.DeliveredFile, identity)
        if row is None:
            raise KeyError("asset not found")
        blockers: list[str] = []
        reasons: list[str] = []
        state: list[object] = []
        owner = self._owner(conversation_id)
        uses: list[db.SourceUse] = []
        if kind == "source":
            if row.deleted_at is not None:
                blockers.append("材料已从列表中移除，请刷新页面。")
            uses = list(session.scalars(select(db.SourceUse).where(db.SourceUse.source_id == identity)
                                       .order_by(db.SourceUse.owner_kind, db.SourceUse.owner_id)))
            owns = any((use.owner_kind, use.owner_id) == owner for use in uses)
            if not owns and not (not row.ownership_known and owner[0] == "library"):
                blockers.append("材料已不在这个列表中，请刷新页面。")
            if conversation_id:
                chat = session.get(db.Conversation, conversation_id)
                if chat is None or chat.deletion_state != "active":
                    blockers.append("会话已关闭，不能单独修改它的材料。")
            state = [(use.owner_kind, use.owner_id, use.created_at.isoformat()) for use in uses]
            state += [row.ownership_known, row.deleted_at.isoformat() if row.deleted_at else None]
            versions = list(session.execute(
                select(db.SourceVersion.id, db.SourceVersion.content_hash, db.SourceVersion.status)
                .where(db.SourceVersion.source_id == identity)
                .order_by(db.SourceVersion.id)
            ))
            full_delete = conversation_id is None
            title = row.title
        else:
            if row.deleted_at is not None:
                blockers.append("文件已从交付列表移除，请刷新页面。")
            versions = [(row.id, row.sha256, "ready")]
            full_delete = True
            title = row.name

        # 在途执行并发保护：活跃/等待 Run 未收束时拒绝删除。
        runs = self._active_runs_for_asset(kind, row, uses, conversation_id)
        for root in session.scalars(runs).yield_per(100):
            pending = self.eligibility._dependencies(session, root)[0] if self.eligibility else root.status not in SETTLED
            if pending:
                blockers.append("所属任务仍在执行、等待或需要核对，请先处理该任务。")
                break

        digest = hashlib.sha256(json.dumps([kind, identity, owner, state], sort_keys=True).encode())
        for version in versions:
            digest.update(json.dumps(list(version)).encode())
            if version[2] not in {"ready", "failed", "partial"}:
                blockers.append("材料仍在解析，请等待处理完成后再删除。")

        counts = {"delete": len(versions) if full_delete else 0, "keep": 0}
        if kind == "source":
            reasons.append(
                "将删除该材料及其全部版本、检索索引与独占原件；历史对话中的旧链接将显示温和的已删除提示。"
                if full_delete
                else "仅从当前会话材料视图移出，材料库中的原件保留。"
            )
        else:
            reasons.append("将删除该交付文件及其固定副本；工作区中的原工作文件不受影响。")
        digest.update(json.dumps(sorted(set(blockers))).encode())
        return {
            "kind": kind,
            "identity": identity,
            "title": title,
            "version": digest.hexdigest(),
            "eligible": not blockers,
            "blockers": sorted(set(blockers)),
            "counts": counts,
            "reasons": reasons,
            "scope": "conversation" if conversation_id else "library",
        }

    def preview(self, kind, identity, *, conversation_id=None):
        with workspace_lock(self.sessions), self.sessions.begin() as session:
            lock_control(session)
            return self._preview(session, kind, identity, conversation_id)

    def admit(self, kind, identity, *, expected_version, conversation_id=None):
        """在控制锁下核对预览版本并登记删除作业；物理文件留待作业下一阶段回收。"""
        target = self.target(kind, identity, conversation_id)
        with workspace_lock(self.sessions), self.sessions.begin() as session:
            lock_control(session)
            existing = session.scalar(select(db.CleanupJob).where(
                db.CleanupJob.target_kind == kind, db.CleanupJob.target_id == target,
            ))
            if existing and existing.status != "completed":
                return job_view(existing)
            row = session.get(db.Source if kind == "source" else db.DeliveredFile, identity)
            if existing and (row is None or row.deleted_at is not None):
                return job_view(existing)
            preview = self._preview(session, kind, identity, conversation_id)
            if preview["version"] != expected_version:
                raise ValueError("材料状态已变化，请重新预览后删除。")
            if not preview["eligible"]:
                raise ValueError("；".join(preview["blockers"]))
            if kind == "source":
                from knowledgeops_agent.retrieval.indexing import remove_rag_asset

                full_delete = conversation_id is None
                if full_delete:
                    session.execute(delete(db.SourceUse).where(db.SourceUse.source_id == identity))
                    row.ownership_known = True
                    row.deleted_at = self.jobs.now()
                    row.identity_key = f"deleted:{row.id}:{row.identity_key}"
                    remove_rag_asset(session, "source", identity)
                else:
                    session.execute(delete(db.SourceUse).where(
                        db.SourceUse.source_id == identity,
                        db.SourceUse.owner_kind == "conversation",
                        db.SourceUse.owner_id == conversation_id,
                    ))
            else:
                row.deleted_at = self.jobs.now()
            job = existing or self.jobs.create(session, kind, target)
            self.jobs.advance_in(job, phase="asset_collect", summary={
                "title": preview["title"],
                "scope": preview["scope"],
                "planned": preview["counts"],
                "reasons": preview["reasons"],
                "deleted": 0,
                "kept": 0,
            })
            return job_view(job)

    def list_jobs(self, *, limit=20, kind=None):
        with self.sessions() as session:
            from sqlalchemy import and_

            query = select(db.CleanupJob).where(or_(
                db.CleanupJob.target_kind.in_(["source", "delivery", "draft", "knowledge"]),
                and_(db.CleanupJob.target_kind == "run", db.CleanupJob.summary["user_requested"].as_boolean().is_(True)),
            ))
            if kind:
                query = query.where(db.CleanupJob.target_kind == kind)
            else:
                query = query.where(db.CleanupJob.target_kind.in_(["source", "delivery", "draft"]))
            return [public_job(job_view(row)) for row in session.scalars(query.order_by(
                (db.CleanupJob.status == "completed").asc(), db.CleanupJob.updated_at.desc(),
            ).limit(limit))]

    def get_job(self, identity):
        job = self.jobs.get(identity)
        if job["target_kind"] not in {"source", "delivery", "draft", "knowledge", "run"} or (
            job["target_kind"] == "run" and not job["summary"].get("user_requested")
        ):
            raise KeyError("asset deletion job not found")
        return public_job(job)

    def retry(self, identity):
        self.get_job(identity)
        return public_job(self.jobs.retry(identity))

    def step(self, *, identity=None):
        claim = self.jobs.claim(identity=identity, phases=self.PHASES)
        if claim is None:
            return None
        try:
            with workspace_lock(self.sessions), self.sessions.begin() as session:
                lock_control(session)
                job = self.jobs.owned(session, claim["id"], claim["claim_token"])
                if job.phase == "asset_files":
                    if job.target_kind == "source":
                        collect_source_files(session, job.cursor["files"])
                    else:
                        self._delivery_files(session, job.cursor["files"])
                    self.jobs.advance_in(job, phase="asset_collect")
                else:
                    self._collect(session, job)
        except Exception as error:
            self.jobs.fail(claim["id"], claim["claim_token"], error)
        return self.get_job(claim["id"])

    def _collect(self, session, job):
        identity = job.target_id.split(":", 1)[0]
        files, removed = [], 0
        if job.target_kind == "source":
            row = session.get(db.Source, identity)
            if row is not None and row.deleted_at is not None:
                versions = list(session.scalars(
                    select(db.SourceVersion)
                    .where(db.SourceVersion.source_id == identity)
                    .order_by(db.SourceVersion.id)
                    .limit(self.batch_size)
                ))
                for version in versions:
                    if original := _remove_version(session, version):
                        files.append(original)
                removed = len(versions)
                # 兜底清理无任何版本的空来源记录
                if not versions and session.get(db.Source, identity) is not None:
                    from knowledgeops_agent.retrieval.indexing import remove_rag_asset

                    remove_rag_asset(session, "source", identity)
                    session.execute(delete(db.SourceUse).where(db.SourceUse.source_id == identity))
                    session.execute(delete(db.Source).where(db.Source.id == identity))
        elif job.target_kind == "draft":
            # L1 保护下草稿不走后台自动删除；兼容历史残留 draft 清理作业直接安全收敛。
            removed = 0
        else:
            row = session.get(db.DeliveredFile, identity)
            if row is not None and row.deleted_at is not None:
                if row.storage_key != f"deliveries/blobs/{_digest(row.sha256)[:2]}/{row.sha256}":
                    raise ValueError("delivery storage key is outside its content-addressed storage")
                files = [[row.storage_key, row.sha256]]
                session.delete(row)
                removed = 1
        summary = {**job.summary, "deleted": job.summary.get("deleted", 0) + removed, "kept": 0}
        self.jobs.advance_in(
            job,
            phase="asset_files" if files else "asset_collect" if removed else "completed",
            cursor={"files": files} if files else {},
            summary=summary,
            completed=not files and not removed,
        )

    @staticmethod
    def _delivery_files(session, files):
        """与交付登记的共享锁配合，非阻塞独占锁避免控制锁与文件锁顺序反转。"""
        store = session.info.get("file_store")
        if store is None:
            raise ValueError("delivery cleanup requires the configured workspace")
        for key, digest in files:
            if key != f"deliveries/blobs/{_digest(digest)[:2]}/{digest}":
                raise ValueError("invalid delivery cleanup manifest")
            try:
                target = store.path(key)
                descriptor = os.open(target, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
            except FileNotFoundError:
                continue
            with os.fdopen(descriptor, "rb") as stream:
                before = os.fstat(stream.fileno())
                if not stat.S_ISREG(before.st_mode):
                    raise ValueError("delivery cleanup only removes regular files")
                fcntl.flock(stream.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
                current = target.stat()
                if (before.st_dev, before.st_ino) != (current.st_dev, current.st_ino):
                    raise ValueError("delivery file changed during cleanup")
                if not session.scalar(select(db.DeliveredFile.id).where(db.DeliveredFile.storage_key == key).limit(1)):
                    _unlink(store, key, digest)
