"""复盘历史清理保留变更审计、预算计数和技能读取游标。"""

from datetime import timedelta

from sqlalchemy import delete, func, or_, select

from knowledgeops_agent.app.runs.control import lock_control
from knowledgeops_agent.evolution.settings import EvolutionConflict
from knowledgeops_agent.persistence import models as db

FINISHED = ("completed", "failed", "cancelled")
NON_APPLIED_STATES = ("rejected", "skipped_conflict", "superseded")


def pending_change():
    return select(db.EvolutionChange.id).where(
        db.EvolutionChange.job_id == db.EvolutionJob.id,
        db.EvolutionChange.review_state == "pending_review",
    ).exists()


def active_cursor():
    return select(db.EvolutionCursor.conversation_id).where(
        db.EvolutionCursor.active_job_id == db.EvolutionJob.id,
    ).exists()


def _remove(session, job):
    # 先级联清理该任务下的非生效变更，保留 pending_review / applied / approved / rolled_back 审计回滚链。
    session.execute(delete(db.EvolutionChange).where(
        db.EvolutionChange.job_id == job.id,
        db.EvolutionChange.review_state.in_(NON_APPLIED_STATES),
    ))
    run = session.get(db.Run, job.run_id)
    if run is not None:
        history = {"counts_daily": job.job_type != "curator" or run.input_data.get(
            "use_model_merge", run.details_summary.get("evolution_history", {}).get("counts_daily"),
        ) is True}
        if job.status == "completed" and job.finished_at and job.job_type in {"skill_review", "combined_review"}:
            history.update(job_id=job.id, finished_at=job.finished_at.isoformat(), skill=job.cursor_to.get("skill", {}))
        run.details_summary = {**run.details_summary, "evolution_history": history}
    session.delete(job)


def delete_job(sessions, job_id):
    with sessions.begin() as session:
        lock_control(session)
        row = session.execute(select(db.EvolutionJob, pending_change(), active_cursor()).where(
            db.EvolutionJob.id == job_id,
        ).with_for_update(of=db.EvolutionJob)).one_or_none()
        if row is None:
            raise KeyError("复盘任务不存在")
        job, pending, active = row
        if job.status not in FINISHED:
            raise EvolutionConflict("复盘任务尚未结束，暂不能删除")
        if pending:
            raise EvolutionConflict("复盘任务仍有待审核变更，处理后才能删除")
        if active:
            raise EvolutionConflict("复盘任务仍被活跃游标引用，暂不能删除")
        _remove(session, job)
    return {"deleted": True, "job_id": job_id}


def cleanup_jobs(sessions, *, now, scope, older_than_days=30, dry_run=False, limit=None,
                 active_conversations_only=False):
    job = db.EvolutionJob
    timestamp = func.coalesce(job.finished_at, job.created_at)
    candidates = [job.status.in_(FINISHED)]
    if active_conversations_only:
        conversation = db.Conversation
        active = select(conversation.id).where(
            conversation.id == job.conversation_id, conversation.deletion_state == "active",
        ).exists()
        candidates.append(job.conversation_id.is_(None) | active)
    if scope == "older_than_days":
        candidates.append(timestamp < now() - timedelta(days=older_than_days))
    pending = pending_change()
    eligible = [*candidates, ~pending, ~active_cursor()]
    with sessions.begin() as session:
        lock_control(session)
        skipped = session.scalar(select(func.count()).select_from(job).where(*candidates, pending))
        if dry_run:
            matched = session.scalar(select(func.count()).select_from(job).where(*eligible))
            return {"matched": matched, "deleted": 0, "skipped_pending": skipped}
        rows = session.scalars(select(job).where(*eligible).order_by(timestamp, job.id)
                               .limit(limit).with_for_update(of=job)).all()
        for row in rows:
            _remove(session, row)
        return {"matched": len(rows), "deleted": len(rows), "skipped_pending": skipped}


def cleanup_changes(sessions, *, now, scope="non_applied", older_than_days=30, dry_run=False,
                    job_type=None, exclude_job_type=None):
    """清理非生效历史变更（含 job_id IS NULL 孤儿记录），严禁碰待审与已生效回滚链。"""
    change = db.EvolutionChange
    finished_job = select(db.EvolutionJob.id).where(
        db.EvolutionJob.id == change.job_id,
        db.EvolutionJob.status.in_(FINISHED),
    ).exists()
    criteria = [
        change.review_state.in_(NON_APPLIED_STATES),
        or_(change.job_id.is_(None), finished_job),
    ]
    if job_type is not None or exclude_job_type is not None:
        from knowledgeops_agent.evolution.service import CURATOR_RECEIPT_PREFIX

        kind = select(db.EvolutionJob.job_type).where(db.EvolutionJob.id == change.job_id).scalar_subquery()
        is_curator = (kind == "curator") | (change.job_id.is_(None) & change.idempotency_key.startswith(CURATOR_RECEIPT_PREFIX))
        if job_type is not None:
            criteria.append(is_curator if job_type == "curator" else kind == job_type)
        if exclude_job_type is not None:
            criteria.append(is_curator.is_not(True) if exclude_job_type == "curator" else kind.is_distinct_from(exclude_job_type))
    if scope == "older_than_days":
        timestamp = func.coalesce(change.resolved_at, change.created_at)
        criteria.append(timestamp < now() - timedelta(days=older_than_days))
    with sessions.begin() as session:
        lock_control(session)
        matched = session.scalar(select(func.count()).select_from(change).where(*criteria)) or 0
        if dry_run:
            return {"matched": matched, "deleted": 0}
        result = session.execute(delete(change).where(*criteria))
        return {"matched": matched, "deleted": result.rowcount or 0}
