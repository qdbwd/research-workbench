"""清理协调器的执行详情阶段：先封闭执行，再清理可恢复详情与缓存。

此阶段完成后交接到 retained_data；它不自行宣称材料/会话清理已经完成。
跨库或缓存失败由同一持久作业续跑，所有外部操作都允许重复。
"""

import hashlib
import json
from collections.abc import Callable
from contextlib import AbstractContextManager, nullcontext
from datetime import timedelta

from sqlalchemy import delete, func, or_, select, tuple_

from knowledgeops_agent.app.lifecycle.continuity import plan_protocol_backfill
from knowledgeops_agent.app.lifecycle.idempotency import freeze_request
from knowledgeops_agent.app.lifecycle.jobs import CleanupJobs, job_view
from knowledgeops_agent.app.lifecycle.service import (
    SETTLED,
    LifecycleService,
    experiment_budget_root,
)
from knowledgeops_agent.app.runs.control import lock_control
from knowledgeops_agent.persistence import models as db


def evolution_run():
    return (db.Run.kind == "evolution_review") | db.Run.input_data["job_type"].astext.in_(
        ("memory_review", "skill_review", "combined_review", "curator"),
    )


class RunDetailCleaner:
    """一次步骤有界执行；删除已成功但提交前崩溃时，重放不会重做业务。"""

    PHASES = ("seal", "checkpoints", "requests", "runtime_records", "caches")

    def __init__(
        self, sessions, ledger, saver: Callable[[], AbstractContextManager], *,
        now=db.utcnow, batch_size: int = 100, lease_seconds: int = 60,
        retry_seconds: int = 60, retention_days: int = 30,
        event_bridge=None, checkpoint_cache=None, usage_reader=None,
    ):
        if not 1 <= batch_size <= 1000:
            raise ValueError("batch size must be between 1 and 1000")
        self.sessions, self.ledger, self.saver = sessions, ledger, saver
        self.now, self.batch_size = now, batch_size
        self.event_bridge, self.checkpoint_cache = event_bridge, checkpoint_cache
        self.usage_reader = usage_reader
        self.jobs = CleanupJobs(sessions, now=now, lease_seconds=lease_seconds, retry_seconds=retry_seconds)
        self.eligibility = LifecycleService(sessions, ledger, now=now, retention_days=retention_days)

    def _plan(self, session, root: db.Run, *, ignore_age: bool = False, preserve_protocol: bool = True,
              allow_missing_finished: bool = False) -> tuple[dict, dict]:
        blockers, _ = self.eligibility._dependencies(session, root, allow_missing_finished=allow_missing_finished)
        if root.lifecycle_state != "active":
            blockers.append(f"lifecycle:{root.lifecycle_state}")
        if not ignore_age:
            if root.details_expires_at is None:
                blockers.append("retention_not_scheduled")
            elif root.details_expires_at > self.now():
                blockers.append("retention_period")
        group = list(session.scalars(select(db.Run).where(db.Run.root_id == root.id).order_by(db.Run.id)))
        updates = {}
        if not blockers and preserve_protocol:
            try:
                grant = experiment_budget_root(root)
                records = (self.ledger.records(root_id=grant, run_ids=[r.id for r in group])
                           if grant else self.ledger.records(root_id=root.id))
                for run in group:
                    changes, reasons = plan_protocol_backfill(session, run, records)
                    updates.update(changes)
                    blockers.extend(reasons)
            except Exception:
                blockers.append("conversation_protocol_unavailable")
        return {
            "root_id": root.id, "eligible": not blockers, "blockers": sorted(set(blockers)),
            "run_ids": [run.id for run in group],
            "details_expires_at": root.details_expires_at.isoformat() if root.details_expires_at else None,
            "protocol_backfill_count": len(updates),
        }, updates

    def preview(self, root_id: str) -> dict:
        with self.sessions() as session:
            root = self.eligibility._root(session, root_id)
            return self._plan(session, root)[0]

    def _removal_plan(self, session, root, *, bulk=False):
        if root.lifecycle_state == "active":
            preview, updates = self._plan(session, root, ignore_age=True, allow_missing_finished=bulk)
        else:
            blockers, _ = self.eligibility._dependencies(session, root)
            preview, updates = {"blockers": blockers}, {}
        group = list(session.scalars(select(db.Run).where(db.Run.root_id == root.id).order_by(db.Run.id)))
        blockers = list(preview["blockers"])
        conversation = session.get(db.Conversation, root.conversation_id) if root.conversation_id else None
        if conversation and conversation.deletion_state != "active":
            blockers.append("conversation_not_active")
        state = [(r.id, r.status, r.generation, r.lifecycle_state, str(r.user_deleted_at), str(r.finished_at)) for r in group]
        fingerprint = hashlib.sha256(json.dumps([state, sorted(blockers), sorted(updates)], sort_keys=True).encode()).hexdigest()
        return {"version": fingerprint, "eligible": not blockers, "blockers": sorted(set(blockers)),
            "title": root.task[:300], "counts": {"delete": len(group), "keep": 0},
            "reasons": [f"将移除这组 {len(group)} 条运行记录，并清理模型请求详情、工具活动、检查点和无依赖的内部临时副本。",
                "聊天消息及接续信息、已发布文章、仍被引用的内容、独立材料和交付文件保留。",
                "仅能删除已结束且没有待处理操作的任务；删除后不能从原执行位置恢复。"]}, updates

    def removal_preview(self, root_id):
        with self.sessions.begin() as session:
            lock_control(session)
            return self._removal_plan(session, self.eligibility._root(session, root_id))[0]

    def remove(self, root_id, *, expected_version):
        return self.admit(root_id, removal_version=expected_version)

    def _bulk_protected(self, session, root):
        run_ids = select(db.Run.id).where(db.Run.root_id == root.id)
        binding = root.input_data.get("research") or {}
        task = db.ResearchTask
        active_task = (task.deleted_at.is_(None), task.status.in_(("open", "paused", "awaiting_acceptance")))
        task_id = binding.get("task_id")
        if root.kind == "research_start":
            task_id = task_id or root.outcome.get("research_task_id")
        if task_id or (root.kind in {"research", "research_start"} and root.conversation_id):
            link = task.id == task_id if task_id else task.home_conversation_id == root.conversation_id
            if session.scalar(select(task.id).where(link, *active_task)):
                return True
        if binding.get("branch_id"):
            if session.scalar(
                select(task.id)
                .join(db.ResearchBranch, db.ResearchBranch.task_id == task.id)
                .where(db.ResearchBranch.id == binding["branch_id"], *active_task)
                .limit(1)
            ):
                return True
        if self._research_references_run(session, run_ids, active_task):
            return True
        delivery, experiment = db.ResearchDelivery, db.ResearchExperiment
        delivery_link = delivery.submit_run_id.in_(run_ids)
        if binding.get("branch_id"):
            delivery_link = or_(delivery_link, delivery.branch_id == binding["branch_id"])
        return bool(
            session.scalar(select(delivery.id).where(
                delivery_link, delivery.status.in_(("finalizing", "blocked", "submitted")),
            ).limit(1))
            or session.scalar(select(experiment.id).where(experiment.propose_run_id.in_(run_ids),
                experiment.status.in_(("awaiting_approval", "approved", "dispatched", "running",
                                       "cancel_requested", "unknown"))).limit(1))
            or session.scalar(select(db.EvolutionChange.id).outerjoin(db.EvolutionJob,
                db.EvolutionJob.id == db.EvolutionChange.job_id).where(
                    db.EvolutionChange.review_state == "pending_review",
                    or_(db.EvolutionJob.run_id.in_(run_ids), select(db.Run.id).where(
                        db.Run.root_id == root.id,
                        db.EvolutionChange.evidence_refs["run_ids"].has_key(db.Run.id),
                    ).exists()),
                ).limit(1))
        )

    @staticmethod
    def _research_references_run(session, run_ids, active_task):
        # 基于确定性归属关系保护活跃未删研发任务关联的交付、实验与修订运行。
        branch, task = db.ResearchBranch, db.ResearchTask
        delivery, experiment = db.ResearchDelivery, db.ResearchExperiment
        rev = db.ResearchRevision
        return bool(
            session.scalar(
                select(delivery.id)
                .join(branch, branch.id == delivery.branch_id)
                .join(task, task.id == branch.task_id)
                .where(*active_task, branch.archived_at.is_(None), delivery.submit_run_id.in_(run_ids))
                .limit(1)
            )
            or session.scalar(
                select(experiment.id)
                .join(branch, branch.id == experiment.branch_id)
                .join(task, task.id == branch.task_id)
                .where(*active_task, branch.archived_at.is_(None), experiment.propose_run_id.in_(run_ids))
                .limit(1)
            )
            or session.scalar(
                select(rev.id)
                .join(branch, branch.id == rev.branch_id)
                .join(task, task.id == branch.task_id)
                .where(
                    *active_task,
                    branch.archived_at.is_(None),
                    rev.state["run_change"]["run_id"].as_string().in_(run_ids),
                )
                .limit(1)
            )
        )

    def _cleanup_candidates(self, candidates, timestamp, limit, preview_session):
        run_id = db.Run.id
        page_query = candidates.with_only_columns(timestamp, run_id).order_by(timestamp, run_id)
        scan_budget = max(limit * 10, 1000)
        cursor = None
        while scan_budget:
            page = page_query if cursor is None else page_query.where(tuple_(timestamp, run_id) > cursor)
            page_size = min(limit, scan_budget)
            # 真实清理在逐根写事务开始前归还分页连接。预估始终复用同一会话。
            with (nullcontext(preview_session) if preview_session is not None else self.sessions()) as session:
                rows = session.execute(page.limit(page_size)).all()
            for _, identity in rows:
                yield identity
            if len(rows) < page_size:
                break
            scan_budget -= len(rows)
            cursor = tuple(rows[-1])

    def cleanup(self, *, mode, older_than_days=30, dry_run=False, limit=50):
        """预估共用一个只读会话。真实清理逐根加锁复核后交给既有清理作业。"""
        run = db.Run
        timestamp = func.coalesce(run.finished_at, run.created_at)
        candidates = select(run).where(run.parent_id.is_(None), run.root_id == run.id,
            run.user_deleted_at.is_(None), run.lifecycle_state == "active", run.status.in_(SETTLED))
        if mode == "evolution_only":
            candidates = candidates.where(evolution_run())
        else:
            candidates = candidates.where(timestamp < self.now() - timedelta(days=older_than_days))
        matched = skipped = 0
        with (self.sessions() if dry_run else nullcontext()) as preview_session:
            for identity in self._cleanup_candidates(candidates, timestamp, limit, preview_session):
                with (nullcontext(preview_session) if dry_run else self.sessions.begin()) as session:
                    if not dry_run:
                        lock_control(session)
                    root = session.scalar(candidates.where(run.id == identity))
                    if root is None:
                        continue
                    if self._bulk_protected(session, root):
                        skipped += 1
                        continue
                    removal = self._removal_plan(session, root, bulk=True)
                    if not removal[0]["eligible"]:
                        skipped += 1
                        continue
                    if not dry_run:
                        self.admit(identity, removal_version=removal[0]["version"],
                                   _session=session, _removal=removal)
                matched += 1
                if matched == limit:
                    break
        return {"matched": matched, "enqueued": 0 if dry_run else matched, "skipped_protected": skipped}

    def admit(self, root_id: str, *, deleting_conversation: str | None = None, removal_version: str | None = None,
              _session=None, _removal=None) -> dict:
        """与消息/恢复共享控制锁，原子提交协议和封闭状态，之后才允许删除。

        这里只保存程序可证明的消息协议；旧记录不能转换时阻止清理。
        root已封闭时返回原作业，不建立新预算或重新开放运行。
        """
        with (nullcontext(_session) if _session is not None else self.sessions.begin()) as session:
            if _session is None:
                lock_control(session)
            root = self.eligibility._root(session, root_id)
            if deleting_conversation is not None:
                conversation = session.get(db.Conversation, deleting_conversation)
                if (conversation is None or conversation.deletion_state != "deleting"
                        or root.conversation_id != deleting_conversation):
                    raise ValueError("conversation deletion has not sealed this root")
            existing = session.scalar(select(db.CleanupJob).where(
                db.CleanupJob.target_kind == "run", db.CleanupJob.target_id == root.id,
            ))
            removal, removal_updates = None, {}
            if removal_version is not None:
                if root.user_deleted_at and existing:
                    return job_view(existing)
                removal, removal_updates = _removal if _removal is not None else self._removal_plan(session, root)
                if removal["version"] != removal_version:
                    raise ValueError("运行状态已变化，请重新核对删除范围。")
                if not removal["eligible"]:
                    raise ValueError("运行仍有执行或接续依赖，暂不能删除：" + ", ".join(removal["blockers"]))
                for row in session.scalars(select(db.Run).where(db.Run.root_id == root.id)):
                    row.user_deleted_at = self.now()
                if existing:
                    existing.summary = {**existing.summary, "title": removal["title"], "user_requested": True}
                elif root.lifecycle_state == "expired":
                    job = self.jobs.create(session, "run", root.id)
                    root.lifecycle_state = "cleaning"
                    self.jobs.advance_in(job, phase="retained_data", summary={"title": removal["title"],
                        "user_requested": True, "run_count": removal["counts"]["delete"]})
                    return job_view(job)
            # 聊天引用已经解除时，旧详情到期作业也需再走材料阶段。不能重新打开执行。
            if deleting_conversation is not None and root.lifecycle_state == "expired":
                job = existing or self.jobs.create(session, "run", root.id)
                root.lifecycle_state = "cleaning"
                self.jobs.advance_in(job, phase="retained_data")
                return job_view(job)
            if existing is not None:
                return job_view(existing)
            preview, updates = (removal, removal_updates) if removal is not None else self._plan(
                session, root, ignore_age=deleting_conversation is not None, preserve_protocol=deleting_conversation is None)
            if not preview["eligible"]:
                raise ValueError("cleanup is protected: " + ", ".join(preview["blockers"]))
            usage = self.usage_reader(root.id) if self.usage_reader and root.conversation_id and deleting_conversation is None else None
            for identity, payload in updates.items():
                session.get(db.ChatMessage, identity).protocol_payload = payload
            group = list(session.scalars(select(db.Run).where(db.Run.root_id == root.id)))
            for row in group:
                evolution_history = row.details_summary.get("evolution_history")
                if row.kind == "evolution_review" and row.input_data.get("job_type") == "curator":
                    evolution_history = {
                        "counts_daily": row.input_data.get("use_model_merge") is True, **(evolution_history or {}),
                    }
                row.details_summary = {
                    "status": row.status, "kind": row.kind,
                    "answer": str(row.outcome.get("answer", ""))[:2000],
                    "draft_ids": row.outcome.get("draft_ids", []),
                    "published_ids": row.outcome.get("published_ids", []),
                    "stop_reason": (row.stop_reason or "")[:500],
                    "finished_at": row.finished_at.isoformat() if row.finished_at else None,
                    "business_outcome": {key: row.outcome[key] for key in (
                        "kind", "source_id", "source_version_id", "delivery_id", "target_root_id", "target_generation", "answer_origin",
                    ) if key in row.outcome},
                }
                if evolution_history is not None:
                    row.details_summary = {**row.details_summary, "evolution_history": evolution_history}
                if row.outcome.get("answer_origin") == "application_receipt":
                    row.details_summary["business_outcome"]["application_receipt_sha256"] = hashlib.sha256(
                        str(row.outcome.get("answer", "")).encode(),
                    ).hexdigest()
                freeze_request(row)
                row.lifecycle_state = "cleaning"
            if usage:
                usage = dict(usage)
                if hasattr(usage.get("measured_at"), "isoformat"):
                    usage["measured_at"] = usage["measured_at"].isoformat()
                root.details_summary = {**root.details_summary, "context_usage": usage}
            job = self.jobs.create(session, "run", root.id)
            job.phase, job.summary = "seal", {"run_count": len(group)}
            if removal:
                job.summary = {**job.summary, "title": removal["title"], "user_requested": True}
            return job_view(job)

    def step(self, *, identity: str | None = None) -> dict | None:
        """只领取本组件拥有的阶段，结束后保留作业供材料/引用阶段接续。"""
        claim = self.jobs.claim(identity=identity, phases=self.PHASES)
        if claim is None:
            return None
        try:
            # 保存器setup可能创建并发索引；必须在业务事务开始前完成，避免等待自己。
            with (self.saver() if claim["phase"] == "checkpoints" else nullcontext()) as saver, self.sessions.begin() as session:
                lock_control(session)
                job = self.jobs.owned(session, claim["id"], claim["claim_token"])
                root = self.eligibility._root(session, job.target_id)
                if root.lifecycle_state != "cleaning":
                    raise ValueError("cleanup root is not sealed for detail removal")
                if job.phase == "seal":
                    if not experiment_budget_root(root):
                        self.ledger.seal_root(root.id)
                    self.jobs.advance_in(job, phase="checkpoints")
                elif job.phase == "checkpoints":
                    assert saver is not None
                    rows, more = self._run_batch(session, root.id, job.cursor)
                    for row in rows:
                        saver.delete_thread(row.checkpoint_id)
                    self.jobs.advance_in(job, phase="checkpoints" if more else "requests",
                                         cursor={"after": rows[-1].id} if more else {})
                elif job.phase == "requests":
                    grant = experiment_budget_root(root)
                    result = (self._purge_experiment_requests(session, root, grant) if grant else
                              self.ledger.purge_root_details(root.id, limit=self.batch_size))
                    self.jobs.advance_in(job, phase="requests" if result["remaining"] else "runtime_records")
                elif job.phase == "runtime_records":
                    self._runtime_step(session, root, job)
                elif job.phase == "caches":
                    rows, more = self._run_batch(session, root.id, job.cursor)
                    for row in rows:
                        if self.checkpoint_cache is not None:
                            self.checkpoint_cache.delete_thread(row.checkpoint_id, strict=True)
                        if self.event_bridge is not None:
                            self.event_bridge.delete_run(row.id)
                    self.jobs.advance_in(job, phase="caches" if more else "retained_data",
                                         cursor={"after": rows[-1].id} if more else {})
        except Exception as error:
            self.jobs.fail(claim["id"], claim["claim_token"], error)
        return self.jobs.get(claim["id"])

    def _purge_experiment_requests(self, session, root, grant):
        """控制锁内逐轮回收。只在最后一轮清完且授权已停用时封存独立账本。"""
        result = self.ledger.purge_experiment_run_details(grant, root.id, limit=self.batch_size)
        if result["remaining"]:
            return result
        # 准入即为 cleaning，不能把正在清理的兄弟误判为已完成。用摘要标记明细已清，
        # 同时使输入脱敏后仍能汇总本轮工具次数与耗时；不保留任务或材料内容。
        root.details_summary = {**root.details_summary, "experiment_budget_root_id": grant}
        cfg = db.ResearchExperimentSeries.auto_loop_config
        enabled = session.scalar(select(db.ResearchExperimentSeries.id).where(
            cfg["budget_root_id"].as_string() == grant, cfg["enabled"].as_boolean().is_(True),
        ).limit(1))
        other = session.scalar(select(db.Run.id).where(
            db.Run.id != root.id, db.Run.origin == "automatic",
            db.Run.input_data["research"]["experiment_budget_root_id"].as_string() == grant,
            db.Run.lifecycle_state.not_in(("expired", "deleted")),
            db.Run.details_summary["experiment_budget_root_id"].as_string().is_distinct_from(grant),
        ).limit(1))
        if not enabled and not other:
            self.ledger.seal_root(grant)
        return result

    def _run_batch(self, session, root_id: str, cursor: dict):
        query = select(db.Run).where(db.Run.root_id == root_id)
        if cursor.get("after"):
            query = query.where(db.Run.id > cursor["after"])
        rows = list(session.scalars(query.order_by(db.Run.id).limit(self.batch_size + 1)))
        return rows[:self.batch_size], len(rows) > self.batch_size

    def _runtime_step(self, session, root: db.Run, job: db.CleanupJob) -> None:
        """只删完整运行详情；文件操作和材料另阶段核对文件/引用后处理。

        先删MCP续接再删问答/调用，保持外键。保留草稿、发布及独立业务回执。
        一步至多一张表的一批记录，游标由表名决定，不依赖已删除行的存在。
        """
        run_ids = select(db.Run.id).where(db.Run.root_id == root.id)
        call_ids = select(db.MCPCall.id).where(db.MCPCall.run_id.in_(run_ids))
        specifications = [
            (db.MCPContinuation, db.MCPContinuation.mcp_call_id.in_(call_ids)),
            (db.MCPCall, db.MCPCall.run_id.in_(run_ids)),
            (db.RunQuestion, db.RunQuestion.run_id.in_(run_ids)),
            (db.ExecutionAction, db.ExecutionAction.root_id == root.id),
            (db.CommandExecution, db.CommandExecution.root_id == root.id),
            (db.ModelStep, db.ModelStep.run_id.in_(run_ids)),
            (db.ChildInstruction, db.ChildInstruction.root_id == root.id),
            (db.ChildNotification, db.ChildNotification.root_id == root.id),
            (db.ToolBudgetReservation, db.ToolBudgetReservation.run_id.in_(run_ids)),
            (db.RunControl, db.RunControl.run_id.in_(run_ids)),
            (db.RunDispatch, db.RunDispatch.run_id.in_(run_ids)),
            (db.RunResourceSnapshot, db.RunResourceSnapshot.root_id == root.id),
            (db.RunEvent, db.RunEvent.run_id.in_(run_ids)),
            # 追加到末尾，保持已经持久化的旧表序号游标含义不变。
            (db.RunSkillUse, db.RunSkillUse.run_id.in_(run_ids)),
        ]
        index = int(job.cursor.get("table", 0))
        model, predicate = specifications[index]
        columns = list(model.__mapper__.primary_key)
        keys = list(session.execute(select(*columns).where(predicate).order_by(*columns).limit(self.batch_size + 1)))
        if keys:
            session.execute(delete(model).where(tuple_(*columns).in_([tuple(key) for key in keys[:self.batch_size]])))
        if len(keys) <= self.batch_size:
            index += 1
        self.jobs.advance_in(job, phase="runtime_records" if index < len(specifications) else "caches",
                             cursor={"table": index} if index < len(specifications) else {})
