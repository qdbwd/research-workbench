"""后台复盘的运行准备、结算和提交后触发。"""

from pydantic import ValidationError
from sqlalchemy import select

from knowledgeops_agent.evolution.security import redact_credentials
from knowledgeops_agent.persistence.models import EvolutionChange, EvolutionJob, Run


def _evolution_review_summary(session, run: Run) -> dict | None:
    """为后台复盘 Run 内联投影复盘任务状态、变更计数与差异明细，供任务详情页直接审阅/回滚。"""
    if run.kind != "evolution_review":
        return None
    from knowledgeops_agent.evolution.service import change_view, job_view

    job = session.scalar(select(EvolutionJob).where(EvolutionJob.run_id == run.id))
    if job is None:
        return None
    rows = session.scalars(
        select(EvolutionChange)
        .where(EvolutionChange.job_id == job.id)
        .order_by(EvolutionChange.created_at.asc(), EvolutionChange.id.asc())
        .limit(30)
    ).all()
    counts = {
        "applied": 0,
        "pending_review": 0,
        "approved": 0,
        "rejected": 0,
        "rolled_back": 0,
        "skipped_conflict": 0,
    }
    for row in rows:
        if row.review_state in counts:
            counts[row.review_state] += 1
    return {
        "job": job_view(job),
        "changes": [change_view(row, job_type=job.job_type, run_id=job.run_id) for row in rows],
        "counts": counts,
    }


class EvolutionAdapter:
    name = "evolution"
    details = staticmethod(_evolution_review_summary)

    def on_claim(self, session, run, now):
        from knowledgeops_agent.evolution.service import mark_running

        if run.kind == "evolution_review":
            mark_running(session, run, now)

    def on_terminal(self, session, run, now):
        from knowledgeops_agent.evolution.service import settle_job

        if run.kind == "evolution_review":
            settle_job(session, run, now)

    def on_after_commit_finished(self, services, run):
        from knowledgeops_agent.evolution.service import EvolutionService

        EvolutionService(services).on_foreground_run_finished(run)

    def execute(self, context, run):
        from knowledgeops_agent.evolution.runner import prepare_evolution
        from knowledgeops_agent.evolution.skill_review import skill_manager

        complete = prepare_evolution(context, run)
        try:
            return context.jobs.finish(context.run_id, context.worker_id, complete_evolution=complete)
        finally:
            skill_manager(context.jobs.sessions).recover()

    def refresh_context_memory(self, session, run):
        from knowledgeops_agent.evolution.snapshots import refresh_conversation_memory_snapshot

        if run.kind == "context_compaction" and not run.input_data.get("trial_case"):
            refresh_conversation_memory_snapshot(session, run.conversation_id)

    def failure_reason(self, context, exc):
        if isinstance(exc, ValidationError):
            return f"复盘模型响应未通过结构校验（{exc.error_count()} 项错误）"
        return redact_credentials(context.gateway._redact(str(exc)))[:500] or "复盘操作未通过校验"
