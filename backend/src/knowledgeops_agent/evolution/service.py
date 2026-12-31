"""后台复盘入队、游标和运行生命周期。模型执行与变更审核由 review 模块负责。"""

import hashlib
import logging
import re

from sqlalchemy import DateTime, cast, func, select, union_all
from sqlalchemy.orm import object_session

from knowledgeops_agent.app.lifecycle.access import require_conversation
from knowledgeops_agent.app.runs.control import lock_control
from knowledgeops_agent.app.runs.service import Budgets
from knowledgeops_agent.evolution.security import redact_credentials
from knowledgeops_agent.evolution.settings import EvolutionConflict, daily_used, settings_values
from knowledgeops_agent.persistence.models import (
    ChatMessage,
    Conversation,
    EvolutionChange,
    EvolutionCursor,
    EvolutionJob,
    Preference,
    Run,
    RunDispatch,
    RunEvent,
    SkillPackageState,
    new_id,
)

logger = logging.getLogger(__name__)
ACTIVE_JOBS = {"pending", "running"}
COUNTERS = ("pending_human_turns", "pending_tool_calls", "pending_high_signal_events")
_HIGH_SIGNAL = re.compile(
    r"(?:^|[。！？!?\n])\s*(?:不对|搞错了|纠正一下)|以后记住|不要再|总是用|"
    r"\bactually\s*[,:]|\b(?:from now on|remember that)\b",
    re.IGNORECASE,
)


def message_position(message):
    return message.user_sequence, message.created_at, message.id


def _job(session, run_id):
    return session.scalar(
        select(EvolutionJob).where(EvolutionJob.run_id == run_id).with_for_update()
    )


def mark_running(session, run, now):
    job = _job(session, run.id)
    if job is None or job.status != "pending":
        raise ValueError("复盘任务已经领取或结束")
    job.status, job.updated_at = "running", now


def settle_job(session, run, now):
    """与 Run 终态同事务。失败、取消和重启均保留未处理消息及计数。"""
    job = _job(session, run.id)
    if job is None:
        return
    job.status = "failed" if run.status == "budget_exhausted" else run.status
    job.error_message = run.stop_reason
    job.finished_at = job.updated_at = now
    cursor = (
        session.get(EvolutionCursor, job.conversation_id, with_for_update=True)
        if job.conversation_id
        else None
    )
    if cursor is None or cursor.active_job_id != job.id:
        return
    cursor.active_job_id = None
    cursor.updated_at = now
    if job.status != "completed" or not job.cursor_to:
        return
    if job.job_type in {"memory_review", "combined_review"}:
        cursor.last_reviewed_message_id = job.cursor_to["message_id"]
        cursor.last_reviewed_run_id = job.cursor_to["run_id"]
        cursor.last_reviewed_at = now
        for field in ("pending_human_turns", "pending_high_signal_events"):
            setattr(
                cursor, field, max(0, getattr(cursor, field) - job.cursor_to["consumed"][field])
            )
    if job.job_type in {"skill_review", "combined_review"}:
        cursor.pending_tool_calls = max(
            0, cursor.pending_tool_calls - job.cursor_to["skill"]["tool_calls"]
        )


def job_view(row):
    fields = (
        "id",
        "run_id",
        "conversation_id",
        "job_type",
        "trigger_kind",
        "focus_hint",
        "status",
        "result_summary",
        "error_message",
        "created_at",
        "updated_at",
        "finished_at",
    )
    return {field: getattr(row, field) for field in fields}


CURATOR_RECEIPT_PREFIX = "curator:"


def _rollback_targets(session, changes):
    """列表共享最多三次查询（还原合并时须同时检查被合并的来源），不读取记忆正文。"""
    skills, memories = {}, {}
    if session is None:
        return skills, memories
    names = {r.target_id for r in changes if r.target_kind == "skill" and r.target_id}
    if names:
        for r in session.execute(select(SkillPackageState.name, SkillPackageState.revision,
                                        SkillPackageState.removed, SkillPackageState.protection_level,
                                        SkillPackageState.archived_at).where(SkillPackageState.name.in_(names))):
            skills[r.name] = r
    ids = {part for r in changes if r.target_kind == "memory" and r.target_id for part in r.target_id.split("/") if part}

    def read_memories(keys):
        if keys:
            query = select(Preference.id, Preference.status, Preference.revision, Preference.protection_level,
                           Preference.source["merged_from"].label("merged_from")).where(Preference.id.in_(keys))
            memories.update((r.id, r) for r in session.execute(query))

    read_memories(ids)
    sources = {source["id"] for r in changes if r.target_kind == "memory" and r.action == "merge"
               and r.review_state in {"approved", "applied"} and r.target_id in memories
               for source in memories[r.target_id].merged_from or []}
    read_memories(sources - memories.keys())
    return skills, memories


def _rollback_view(row, targets):
    skills, memories = targets
    eligible = row.review_state in {"applied", "approved"}
    if row.target_kind == "skill":
        target = skills.get(row.target_id)
        available = target is not None and not target.removed
        if not eligible:
            return available, False, None
        if not available:
            return False, False, "removed"
        if target.protection_level == "locked":
            return True, False, "locked"
        if row.action != "archive" and target.archived_at is not None:
            return True, False, "archived"
    else:
        ids = (row.target_id or "").split("/") if row.target_id else []
        available = all(i in memories for i in ids)
        if not eligible:
            return available, False, None
        target = memories.get(row.target_id)
        if not available or target is None:
            return False, False, "removed"
        sources = (target.merged_from or []) if row.action == "merge" else []
        if any(source["id"] not in memories for source in sources):
            return False, False, "removed"
        if any(memories[i].protection_level == "locked" for i in [*ids, *(item["id"] for item in sources)]):
            return True, False, "locked"
        if row.action == "merge" and (not sources or target.status != "active" or any(
            memories[item["id"]].revision != item["withdrawn_revision"] or memories[item["id"]].status != "inactive"
            for item in sources
        )):
            return True, False, "superseded"
    if row.applied_revision is None or row.applied_revision != target.revision:
        return True, False, "superseded"
    return True, True, None


def change_view(row, *, job_type=None, run_id=None, targets=None, conversation_deleted=None):
    fields = (
        "id",
        "job_id",
        "conversation_id",
        "target_kind",
        "target_id",
        "action",
        "review_state",
        "base_revision",
        "applied_revision",
        "diff_summary",
        "evidence_refs",
        "security_scan_result",
        "created_at",
        "resolved_at",
    )
    value = {field: getattr(row, field) for field in fields}
    session = object_session(row)
    # 列表直接传入联查字段，单条审核等入口仍可从原事务解析任务。
    if job_type is None and row.job_id is not None and session is not None:
        job = session.get(EvolutionJob, row.job_id)
        if job is not None:
            job_type, run_id = job.job_type, job.run_id
    if row.job_id is None and row.idempotency_key.startswith(CURATOR_RECEIPT_PREFIX):
        job_type = "curator"
    if conversation_deleted is None:
        if row.conversation_id is not None and session is not None:
            conv = session.get(Conversation, row.conversation_id)
            conversation_deleted = bool(conv is not None and conv.deletion_state != "active")
        else:
            conversation_deleted = False
    if conversation_deleted:
        # 原会话已删除或正在删除：隐藏失效会话与运行跳转链接，读侧兜底置空聊天原话证据，仍保留变更摘要供查看与回滚。
        value["conversation_id"] = None
        if job_type != "curator":
            run_id = None
            value["evidence_refs"] = {}
    available, can_rollback, reason = _rollback_view(
        row, targets if targets is not None else _rollback_targets(session, [row]),
    )
    value.update(
        job_type=job_type,
        run_id=run_id,
        target_available=available,
        can_rollback=can_rollback,
        rollback_unavailable_reason=reason,
        conversation_deleted=bool(conversation_deleted),
    )
    if row.diff_artifact_path:
        from knowledgeops_agent.evolution.skill_review import read_diff

        try:
            value["diff_summary"] = {
                **value["diff_summary"],
                "unified_diff": read_diff(row, session),
            }
        except (ValueError, OSError):
            value["diff_summary"] = {
                **value["diff_summary"],
                "reason": "技能差异文件不可用或校验失败",
            }
    return value


class EvolutionService:
    def __init__(self, services):
        self.jobs = services.jobs
        self.gateway = services.gateway
        self.sessions = services.jobs.sessions

    def _cursor(self, session, conversation_id):
        cursor = session.get(EvolutionCursor, conversation_id, with_for_update=True)
        if cursor is None:
            cursor = EvolutionCursor(conversation_id=conversation_id, updated_at=self.jobs.now())
            session.add(cursor)
            session.flush()
        return cursor

    def _active(self, session, cursor):
        job = session.get(EvolutionJob, cursor.active_job_id) if cursor.active_job_id else None
        return job is not None and job.status in ACTIVE_JOBS

    def _enqueue(
        self,
        session,
        cursor,
        trigger,
        *,
        request_key=None,
        focus_hint="",
        job_type="memory_review",
        inputs=None,
    ):
        conversation_id = cursor.conversation_id if cursor else None
        cursor_from = (
            {
                "message_id": cursor.last_reviewed_message_id,
                "run_id": cursor.last_reviewed_run_id,
                **{name: getattr(cursor, name) for name in COUNTERS},
            }
            if cursor
            else {}
        )
        if job_type in {"skill_review", "combined_review"}:
            saved = Run.details_summary["evolution_history"]
            checkpoints = union_all(
                select(EvolutionJob.id.label("job_id"), EvolutionJob.finished_at.label("finished_at"),
                       EvolutionJob.cursor_to["skill"].label("skill"))
                .where(
                    EvolutionJob.conversation_id == conversation_id,
                    EvolutionJob.status == "completed",
                    EvolutionJob.job_type.in_(["skill_review", "combined_review"]),
                    EvolutionJob.finished_at.is_not(None),
                ),
                select(saved["job_id"].astext, cast(saved["finished_at"].astext, DateTime(timezone=True)),
                       saved["skill"]).where(
                    Run.conversation_id == conversation_id,
                    Run.kind == "evolution_review",
                    saved["job_id"].astext.is_not(None),
                ),
            ).subquery()
            cursor_from["skill"] = session.scalar(
                select(checkpoints.c.skill).order_by(checkpoints.c.finished_at.desc(),
                                                     checkpoints.c.job_id.desc()).limit(1),
            ) or {}

        now = self.jobs.now()
        identity = new_id()
        run = Run(
            id=identity,
            root_id=identity,
            checkpoint_id=identity,
            conversation_id=conversation_id,
            request_key=request_key,
            kind="evolution_review",
            origin="system",
            task={
                "memory_review": "后台复盘长期记忆",
                "skill_review": "后台复盘技能",
                "combined_review": "后台复盘记忆与技能",
                "curator": "整理长期记忆与技能",
            }[job_type],
            input_data={"job_type": job_type, **(inputs or {})},
            budgets=Budgets(
                model_requests=4
                if job_type == "combined_review"
                else 1
                if job_type == "curator"
                else 3,
                tool_calls=6,
                searches=0,
                active_seconds=180,
            ).model_dump(),
            created_at=now,
        )
        session.add(run)
        session.flush()
        session.add(RunDispatch(run_id=run.id, generation=run.generation, next_attempt_at=now))
        self.jobs._event(
            session, run, "queued", {"status": "queued", "operation": "evolution_review"}
        )
        job = EvolutionJob(
            run_id=run.id,
            job_type=job_type,
            trigger_kind=trigger,
            conversation_id=conversation_id,
            focus_hint=focus_hint,
            cursor_from=cursor_from,
            created_at=now,
            updated_at=now,
        )
        session.add(job)
        session.flush()
        if cursor is not None:
            cursor.active_job_id = job.id
        return job

    def trigger_manual_review(
        self, conversation_id, focus_hint="", *, request_key, job_type="memory_review"
    ):
        if (
            not 1 <= len(request_key) <= 200
            or len(focus_hint) > 500
            or job_type not in {"memory_review", "skill_review", "combined_review"}
        ):
            raise ValueError("无效的复盘请求")
        key = "evolution:" + hashlib.sha256(request_key.encode()).hexdigest()
        focus = redact_credentials(self.gateway._redact(focus_hint.strip()))
        with self.sessions.begin() as session:
            lock_control(session)
            require_conversation(session, conversation_id)
            prior = session.execute(
                select(Run.id, EvolutionJob)
                .outerjoin(EvolutionJob, Run.id == EvolutionJob.run_id)
                .where(Run.request_key == key)
            ).one_or_none()
            if prior is not None:
                _, prior = prior
                if prior is None:
                    raise EvolutionConflict("该请求的复盘任务记录已清理")
                if (
                    prior.conversation_id != conversation_id
                    or prior.focus_hint != focus
                    or prior.job_type != job_type
                ):
                    raise EvolutionConflict("请求标识已用于另一个复盘请求")
                return job_view(prior)
            if not self.gateway.enabled:
                raise ValueError("模型调用未开启，无法发起复盘")
            cursor = self._cursor(session, conversation_id)
            if self._active(session, cursor):
                raise EvolutionConflict("该会话已有待运行或正在运行的复盘")
            if (
                daily_used(session, self.jobs.now())
                >= settings_values(session)["daily_budget_requests"]
            ):
                raise EvolutionConflict("今日复盘预算已用完")
            return job_view(
                self._enqueue(
                    session, cursor, "manual", request_key=key, focus_hint=focus, job_type=job_type
                )
            )

    def trigger_curator(self, request_key, *, use_model_merge=False):
        if not 1 <= len(request_key) <= 200:
            raise ValueError("无效的整理请求")
        key = "curator:" + hashlib.sha256(request_key.encode()).hexdigest()
        with self.sessions.begin() as session:
            lock_control(session)
            prior = session.scalar(select(Run).where(Run.request_key == key))
            if prior is not None:
                job = _job(session, prior.id)
                if job is None:
                    raise EvolutionConflict("该请求的整理任务记录已清理")
                if (
                    prior.kind != "evolution_review"
                    or prior.input_data.get(
                        "use_model_merge", prior.details_summary.get("evolution_history", {}).get("counts_daily"),
                    ) != use_model_merge
                ):
                    raise EvolutionConflict("请求标识已用于其他整理请求")
                return job_view(job)
            if use_model_merge and not self.gateway.enabled:
                raise ValueError("模型调用未开启，请使用确定性整理")
            if session.scalar(
                select(EvolutionJob.id)
                .where(
                    EvolutionJob.job_type == "curator",
                    EvolutionJob.status.in_(ACTIVE_JOBS),
                )
                .limit(1)
            ):
                raise EvolutionConflict("已有待运行或正在运行的整理任务")
            if (
                use_model_merge
                and daily_used(session, self.jobs.now())
                >= settings_values(session)["daily_budget_requests"]
            ):
                raise EvolutionConflict("今日复盘预算已用完")
            return job_view(
                self._enqueue(
                    session,
                    None,
                    "manual",
                    request_key=key,
                    job_type="curator",
                    inputs={"use_model_merge": use_model_merge},
                )
            )

    def on_research_delivery_accepted(self, session, conversation_id, delivery_id):
        """接受成果提交后，同事务登记受预算约束的技能复盘。"""
        if not conversation_id:
            return
        conversation = session.get(Conversation, conversation_id)
        if (
            conversation is None
            or conversation.deletion_state != "active"
        ):
            return
        cursor = self._cursor(session, conversation_id)
        cursor.updated_at = self.jobs.now()
        settings = settings_values(session)
        if self._can_auto_enqueue(session, cursor, settings):
            self._enqueue(
                session,
                cursor,
                "high_signal",
                job_type="skill_review",
                inputs={"research_delivery_id": delivery_id},
            )

    def _can_auto_enqueue(self, session, cursor, settings):
        return (
            settings["auto_review_enabled"]
            and self.gateway.enabled
            and not self._active(session, cursor)
            and daily_used(session, self.jobs.now()) < settings["daily_budget_requests"]
        )

    def on_foreground_run_finished(self, finished):
        """已结束的真人运行只累计一次；复盘入队失败不影响前台交付。"""
        if (
            finished["kind"] != "agent"
            or finished["parent_id"] is not None
            or finished["origin"] != "human"
            or finished["status"] not in {"completed", "failed", "budget_exhausted"}
            or not finished["conversation_id"]
        ):
            return
        try:
            self._accumulate(finished["id"], finished["conversation_id"])
        except Exception as exc:
            logger.warning(
                "evolution cursor update failed for run %s (%s)", finished["id"], type(exc).__name__
            )

    def _accumulate(self, run_id, conversation_id):
        with self.sessions.begin() as session:
            lock_control(session)
            require_conversation(session, conversation_id)
            run = session.get(Run, run_id)
            if run is None or run.status not in {"completed", "failed", "budget_exhausted"}:
                return
            marker = (
                select(RunEvent.sequence)
                .where(
                    RunEvent.run_id == run_id,
                    RunEvent.kind == "evolution_cursor_counted",
                )
                .limit(1)
            )
            if session.scalar(marker) is not None:
                return
            message = session.scalar(
                select(ChatMessage)
                .where(
                    ChatMessage.run_id == run_id,
                    ChatMessage.role == "user",
                    ChatMessage.conversation_id == conversation_id,
                )
                .limit(1)
            )
            if message is None:
                return
            errors = session.scalar(
                select(func.count())
                .select_from(RunEvent)
                .where(
                    RunEvent.run_id == run_id,
                    RunEvent.kind == "tool_finished",
                    RunEvent.data["status"].astext == "error",
                )
            )
            from knowledgeops_agent.evolution.telemetry import settle_usage

            correction = bool(_HIGH_SIGNAL.search(message.content))
            high = run.status == "failed" or errors >= 2 or correction
            used_managed_skill = bool(
                settle_usage(session, run, correction=correction, now=self.jobs.now())
            )
            cursor = self._cursor(session, conversation_id)
            reviewed = (
                session.get(ChatMessage, cursor.last_reviewed_message_id)
                if cursor.last_reviewed_message_id
                else None
            )
            if reviewed is not None and message_position(message) <= message_position(reviewed):
                # 复盘可先取得刚提交的真人消息，迟到的完成通知不再重复累计。
                self.jobs._event(
                    session, run, "evolution_cursor_counted", {"already_reviewed": True}
                )
                return
            cursor.pending_human_turns += 1
            cursor.pending_tool_calls += run.tool_calls
            cursor.pending_high_signal_events += int(high)
            cursor.updated_at = self.jobs.now()
            self.jobs._event(
                session,
                run,
                "evolution_cursor_counted",
                {
                    "high_signal": high,
                    "tool_calls": run.tool_calls,
                },
            )
            settings = settings_values(session)
            memory_due = bool(cursor.pending_high_signal_events) or (
                cursor.pending_human_turns >= settings["review_turn_threshold"]
            )
            skill_due = cursor.pending_tool_calls >= settings["skill_tool_threshold"] or (
                used_managed_skill and high
            )
            if (memory_due or skill_due) and self._can_auto_enqueue(session, cursor, settings):
                trigger = "high_signal" if high else "auto_threshold"
                job_type = (
                    "combined_review"
                    if memory_due and skill_due
                    else "skill_review"
                    if skill_due
                    else "memory_review"
                )
                self._enqueue(session, cursor, trigger, job_type=job_type)

    def list_jobs(
        self, *, conversation_id=None, status=None, job_type=None, exclude_job_type=None, limit=50,
    ):
        with self.sessions() as session:
            if conversation_id:
                require_conversation(session, conversation_id)
            query = select(EvolutionJob, Conversation.title).outerjoin(
                Conversation,
                Conversation.id == EvolutionJob.conversation_id,
            ).where(EvolutionJob.conversation_id.is_(None) | (Conversation.deletion_state == "active"))
            if conversation_id:
                query = query.where(EvolutionJob.conversation_id == conversation_id)
            if status is not None:
                query = query.where(EvolutionJob.status == status)
            if job_type is not None:
                query = query.where(EvolutionJob.job_type == job_type)
            if exclude_job_type is not None:
                query = query.where(EvolutionJob.job_type != exclude_job_type)
            rows = session.execute(query.order_by(EvolutionJob.created_at.desc(), EvolutionJob.id.desc()).limit(limit))
            items = {
                row.id: {**job_view(row), "conversation_title": title,
                         "change_counts": dict.fromkeys(("applied", "pending_review", "rejected", "rolled_back", "total"), 0)}
                for row, title in rows
            }
            if items:
                counts = session.execute(select(
                    EvolutionChange.job_id, EvolutionChange.review_state, func.count(),
                ).where(EvolutionChange.job_id.in_(items)).group_by(
                    EvolutionChange.job_id, EvolutionChange.review_state,
                ))
                for job_id, state, count in counts:
                    changes = items[job_id]["change_counts"]
                    changes["total"] += count
                    if state in changes:
                        changes[state] = count
            return list(items.values())

    def list_changes(
        self, *, conversation_id=None, target_kind=None, review_state=None, job_id=None,
        job_type=None, exclude_job_type=None, limit=50,
    ):
        with self.sessions() as session:
            if conversation_id:
                require_conversation(session, conversation_id)
            change = EvolutionChange
            # 全局变更列表展示全部真实记录（取消已删会话隐形过滤），仅排除已封闭删除中（deleting）会话尚未收敛清除的幽灵待审项。
            query = (
                select(change, EvolutionJob.job_type, EvolutionJob.run_id, Conversation.deletion_state)
                .outerjoin(EvolutionJob, EvolutionJob.id == change.job_id)
                .outerjoin(Conversation, Conversation.id == change.conversation_id)
                .where(
                    ~(
                        (change.review_state == "pending_review")
                        & Conversation.deletion_state.is_not(None)
                        & (Conversation.deletion_state != "active")
                    )
                )
            )
            for column, value in (
                (change.conversation_id, conversation_id), (change.target_kind, target_kind),
                (change.review_state, review_state), (change.job_id, job_id),
            ):
                if value is not None:
                    query = query.where(column == value)
            # 清理任务会置空外键。只对已失去任务的 Curator 回执按固定前缀补归属。
            is_curator = (EvolutionJob.job_type == "curator") | (
                change.job_id.is_(None) & change.idempotency_key.startswith(CURATOR_RECEIPT_PREFIX)
            )
            if job_type is not None:
                query = query.where(is_curator if job_type == "curator" else EvolutionJob.job_type == job_type)
            if exclude_job_type is not None:
                # SQL NOT NULL 仍为 NULL，IS NOT TRUE 才能保留普通复盘的无任务历史。
                query = query.where(
                    is_curator.is_not(True)
                    if exclude_job_type == "curator"
                    else EvolutionJob.job_type.is_distinct_from(exclude_job_type)
                )
            rows = session.execute(
                query.order_by(change.created_at.desc(), change.id.desc()).limit(limit)
            ).all()
            targets = _rollback_targets(session, [row for row, _, _, _ in rows])
            return [
                change_view(
                    row,
                    job_type=kind,
                    run_id=run_id,
                    conversation_deleted=bool(
                        row.conversation_id is not None and conv_state is not None and conv_state != "active"
                    ),
                    targets=targets,
                )
                for row, kind, run_id, conv_state in rows
            ]
