"""详情阶段之后的 L3 过程缓存 TTL 清理、内部文件回收和结果收束。"""

from contextlib import nullcontext

from sqlalchemy import or_, select

from knowledgeops_agent.app.lifecycle.files import (
    operation_tree_manifest,
    remove_artifact_file,
    remove_operation_file,
    remove_operation_tree_entry,
)
from knowledgeops_agent.app.lifecycle.retained import (
    history_reachability,
    prune_history,
    prune_snapshots,
    root_history_scopes,
)
from knowledgeops_agent.app.runs.control import lock_control
from knowledgeops_agent.knowledge.files import workspace_lock
from knowledgeops_agent.persistence import models as db


class RunRetentionCleaner:
    """复用同一个CleanupJob，不复制任务正文；每次处理一批记录，失败保留原阶段。"""

    # 保留 retained_checkpoints 仅用于安全跳过并收敛升级前残留的旧作业。
    PHASES = (
        "retained_data",
        "retained_history",
        "retained_checkpoints",
        "retained_artifacts",
        "retained_artifact_files",
        "retained_files",
        "retained_file_tree",
        "retained_guidance",
        "finalize",
    )

    def __init__(self, details):
        self.details = details
        self.sessions, self.jobs, self.now = details.sessions, details.jobs, details.now
        self.batch_size = details.batch_size

    def step(self, *, identity: str | None = None) -> dict | None:
        claim = self.jobs.claim(identity=identity, phases=self.PHASES)
        if claim is None:
            return None
        try:
            # 首次setup的并发索引不能放在一个尚未提交的业务事务内。
            with (
                self.details.saver() if claim["phase"] == "retained_history" else nullcontext()
            ) as saver, workspace_lock(self.sessions), self.sessions.begin() as session:
                lock_control(session)
                job = self.jobs.owned(session, claim["id"], claim["claim_token"])
                root = self.details.eligibility._root(session, job.target_id)
                if root.lifecycle_state != "cleaning":
                    raise ValueError("retained cleanup requires a sealed run")
                if job.phase == "retained_data":
                    result = (
                        prune_snapshots(session, root.conversation_id, limit=self.batch_size)
                        if root.conversation_id
                        else {}
                    )
                    self.jobs.advance_in(
                        job, phase="retained_data" if result.get("remaining") else "retained_history"
                    )
                elif job.phase == "retained_history":
                    self._history_step(session, root, job, saver)
                elif job.phase == "retained_checkpoints":
                    # 兼容迁移 0068 前残留的旧阶段作业，直接跳过并进入产物清理。
                    self.jobs.advance_in(job, phase="retained_artifacts", cursor={})
                elif job.phase == "retained_artifacts":
                    result = self.collect_materials(session, root.id, after=job.cursor.get("after"))
                    self.jobs.advance_in(
                        job,
                        phase="retained_artifact_files" if result["files"] else (
                            "retained_artifacts" if result["more"] else "retained_files"
                        ),
                        cursor=(
                            {"after": result["after"], "more": result["more"], "files": result["files"]}
                            if result["files"]
                            else ({"after": result["after"]} if result["more"] else {})
                        ),
                        summary={
                            **job.summary,
                            "materials_expired": job.summary.get("materials_expired", 0) + result["expired"],
                            "materials_promoted": job.summary.get("materials_promoted", 0),
                        },
                    )
                elif job.phase == "retained_artifact_files":
                    self._artifact_file_step(session, job)
                elif job.phase == "retained_files":
                    self._file_step(session, root, job)
                elif job.phase == "retained_file_tree":
                    self._tree_step(session, root, job)
                elif job.phase == "retained_guidance":
                    self._guidance_step(session, root, job)
                elif job.phase == "finalize":
                    self._finalize(session, root, job)
        except Exception as error:
            self.jobs.fail(claim["id"], claim["claim_token"], error)
        return self.jobs.get(claim["id"])

    def _states(self, saver, run):
        """通过公开分页接口检查每个namespace的最新状态，包括尚未合并的写入。"""
        config = {"configurable": {"thread_id": run.checkpoint_id}}
        before, seen = None, set()
        while rows := list(saver.list(config, before=before, limit=self.batch_size)):
            for checkpoint in rows:
                namespace = checkpoint.config["configurable"].get("checkpoint_ns", "")
                if namespace in seen:
                    continue
                seen.add(namespace)
                yield checkpoint.checkpoint.get("channel_values", {})
                for _, channel, value in checkpoint.pending_writes or []:
                    yield {channel: value}
            before = rows[-1].config

    def _history_step(self, session, root, job, saver):
        scopes = sorted(scope for scope in root_history_scopes(session, root) if scope > job.cursor.get("after", ""))
        scope = job.cursor.get("scope") or next(iter(scopes), None)
        if scope is None:
            self.jobs.advance_in(job, phase="retained_artifacts")
            return
        # 主历史按会话、子历史按Run；同会话的所有仍可恢复Run可能绑定不同快照。
        live = list(session.scalars(select(db.Run).where(db.Run.lifecycle_state == "active", or_(
            db.Run.conversation_id == root.conversation_id if root.conversation_id else db.Run.conversation_id.is_(None),
            db.Run.root_id == root.id,
        ))))
        states = [state for row in live for state in self._states(saver, row)]
        batches, sources = history_reachability(session, scope, states=states)
        result = prune_history(session, scope, protected_batches=batches, protected_sources=sources, limit=self.batch_size)
        self.jobs.advance_in(job, phase="retained_history", cursor={**job.cursor, "scope": scope} if result["remaining"] else {"after": scope})

    def collect_materials(self, session, root_id, *, after=None):
        """冷 Run 的 L3 过程产物到期直接失效并生成物理文件清理清单；绝不自动升格到材料库。

        若用户已通过显式提升将产物复制到 L1 材料库，promoted_version_id 保持不变，
        旧产物链接继续重定向至对应 L1 材料版本。
        """
        store = session.info.get("file_store")
        owned = select(db.Run.id).where(db.Run.root_id == root_id, db.Run.lifecycle_state.in_(["cleaning", "expired"]))
        query = select(db.RunArtifact).where(
            db.RunArtifact.run_id.in_(owned),
            db.RunArtifact.expired_at.is_(None),
        )
        if after:
            query = query.where(db.RunArtifact.id > after)
        rows = list(session.scalars(query.order_by(db.RunArtifact.id).limit(self.batch_size + 1)))
        files, expired = [], 0
        for row in rows[:self.batch_size]:
            if row.content_storage_key:
                if store is None:
                    raise ValueError("material cleanup requires the configured workspace")
                digest = row.content_hash
                if row.kind == "browser_screenshot":
                    from knowledgeops_agent.harness.browser.capture import screenshot_metadata

                    digest = screenshot_metadata(row)["sha256"]
                expected = (
                    f"artifacts/{row.run_id}/browser/{digest}.png"
                    if row.kind == "browser_screenshot"
                    else f"artifacts/{row.run_id}/{digest}.txt"
                )
                if row.content_storage_key != expected:
                    raise ValueError("artifact storage key is outside its managed identity")
                files.append({
                    "run_id": row.run_id,
                    "content_hash": digest,
                    "storage_key": row.content_storage_key,
                    "kind": row.kind,
                })
            row.expired_at, row._content, row.content_storage_key = self.now(), "", None
            expired += 1
            session.flush()
        return {
            "expired": expired,
            "promoted": 0,
            "files": files,
            "more": len(rows) > self.batch_size,
            "after": rows[self.batch_size - 1].id if len(rows) > self.batch_size else None,
        }

    def _artifact_file_step(self, session, job):
        """DB失效已提交，失败重试只处理清单；同表未过期行计数为 0 后安全 _unlink。"""
        store = session.info.get("file_store")
        for entry in job.cursor.get("files", []):
            shared = session.scalar(select(db.RunArtifact.id).where(
                db.RunArtifact.content_storage_key == entry["storage_key"],
                db.RunArtifact.expired_at.is_(None),
            ).limit(1))
            if shared is None:
                if store is None:
                    raise ValueError("material cleanup requires the configured workspace")
                remove_artifact_file(store, **entry)
        more = job.cursor.get("more", False)
        self.jobs.advance_in(job, phase="retained_artifacts" if more else "retained_files",
                             cursor={"after": job.cursor["after"]} if more else {})

    def _file_step(self, session, root, job):
        rows = list(session.scalars(select(db.FileOperation).where(db.FileOperation.root_id == root.id)
                                   .order_by(db.FileOperation.id).limit(self.batch_size + 1)))
        store = session.info.get("file_store")
        for row in rows[:self.batch_size]:
            if row.status not in {"succeeded", "failed", "skipped"}:
                raise ValueError("file operation has an unresolved outcome")
            if store is None and (row.content_key or row.operation == "delete"):
                raise ValueError("file operation cleanup requires the configured workspace")
            if row.content_key:
                expected = f"artifacts/file-operations/{row.id}/content"
                if row.content_key != expected:
                    raise ValueError("file operation key differs from its owned address")
                remove_operation_file(store, operation_id=row.id, digest=row.after_hash)
            if row.operation == "delete" and row.before_hash:
                manifest = operation_tree_manifest(store, row.id, row.before_hash)
                if manifest is not None:
                    self.jobs.advance_in(job, phase="retained_file_tree", cursor={"operation": row.id, "entries": manifest})
                    return  # 先提交清单，下一个步骤才删除目录内容。
                remove_operation_file(store, operation_id=row.id, digest=row.before_hash, deleted=True)
            session.delete(row)
        self.jobs.advance_in(job, phase="retained_files" if len(rows) > self.batch_size else "retained_guidance")

    def _tree_step(self, session, root, job):
        row = session.get(db.FileOperation, job.cursor["operation"])
        if row is None or row.root_id != root.id or row.operation != "delete" or row.status not in {"succeeded", "failed", "skipped"}:
            raise ValueError("operation archive no longer belongs to this cleanup")
        store = session.info.get("file_store")
        entries = job.cursor["entries"]
        for entry in entries[:self.batch_size]:
            remove_operation_tree_entry(store, row.id, entry)
        remaining = entries[self.batch_size:]
        if not remaining:
            session.delete(row)
        self.jobs.advance_in(job, phase="retained_file_tree" if remaining else "retained_files",
                             cursor={"operation": row.id, "entries": remaining} if remaining else {})

    def _guidance_step(self, session, root, job):
        # 投递身份还决定聊天排序，随聊天保存；解释结果只是执行详情，可以释放。
        closed = select(db.Run.id).where(db.Run.lifecycle_state.in_(["cleaning", "expired"]))
        owned = select(db.Run.id).where(db.Run.root_id == root.id)
        rows = list(session.scalars(select(db.MessageDelivery).where(
            or_(db.MessageDelivery.target_root_id == root.id, db.MessageDelivery.source_run_id.in_(owned)),
            db.MessageDelivery.target_root_id.in_(closed), db.MessageDelivery.source_run_id.in_(closed),
            db.MessageDelivery.status.in_(["applied", "stale"]), db.MessageDelivery.result != {},
        ).order_by(db.MessageDelivery.id).limit(self.batch_size + 1)))
        for row in rows[:self.batch_size]:
            row.result = {}
        self.jobs.advance_in(job, phase="retained_guidance" if len(rows) > self.batch_size else "finalize")

    def _finalize(self, session, root, job):
        rows, more = self.details._run_batch(session, root.id, job.cursor)
        for row in rows:
            row.task = row.task if row.kind == "material" else row.task[:300]
            row.input_data = {}
            row.outcome = {key: row.details_summary.get(key, [] if key.endswith("_ids") else "")
                           for key in ("answer", "draft_ids", "published_ids")}
            row.outcome = {**row.outcome, **row.details_summary.get("business_outcome", {})}
            row.stop_reason = row.details_summary.get("stop_reason") or None
            row.worker_id, row.heartbeat_at, row.active_since = None, None, None
            row.lifecycle_state = "expired"
        # 根标记最后收束；否则中途失败会被后续步骤误认为非cleaning。
        root.lifecycle_state = "cleaning" if more else "expired"
        self.jobs.advance_in(job, phase="finalize" if more else "completed",
                             cursor={"after": rows[-1].id} if more else {}, completed=not more)
