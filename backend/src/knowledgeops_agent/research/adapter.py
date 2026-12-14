"""研发绑定、许可与交付的运行生命周期钩子。"""

from knowledgeops_agent.app.runs.adapters import FeaturePack
from knowledgeops_agent.research import autonomy, branch_conversations, deliveries, execution


def _resume_research(session, jobs, run):
    if not (binding := run.input_data.get("research")):
        return
    from knowledgeops_agent.app.runs.service import RunStopped
    from knowledgeops_agent.persistence.models import ResearchTask
    from knowledgeops_agent.research.execution import (
        check_resume_binding,
        conversation_matches_branch,
        paused_runs_for_resume,
        resume_paused_runs,
    )

    unavailable = "研发状态、简报或授权已变化。请放弃这次暂停，或在新会话下继续。"
    task = session.get(ResearchTask, binding["task_id"], with_for_update=True)
    if (
        task is None
        or task.deleted_at is not None
        or not conversation_matches_branch(session, task, run.conversation_id, binding["branch_id"])
    ):
        raise ValueError(unavailable)
    if task.status == "paused":
        # 只接受暂停前的写入上下文。不得将旧版本或审阅模式悄悄升级为写入。
        if binding.get("review_only") or task.control_version != binding["control_version"] + 1:
            raise ValueError(unavailable)
        siblings = paused_runs_for_resume(session, task, exclude_run_id=run.id)
        task.status, task.control_version = "open", task.control_version + 1
        run.input_data = {
            **run.input_data, "research": {**binding, "control_version": task.control_version},
        }
        resume_paused_runs(session, jobs, task, siblings, require_progress=False)
    try:
        check_resume_binding(session, jobs, run)
    except RunStopped as exc:
        raise ValueError(f"{exc} {unavailable}") from exc


class ResearchAdapter:
    name = "research"
    admit = staticmethod(execution.admit)
    require_writable_conversation = staticmethod(branch_conversations.require_writable)
    record_root = staticmethod(autonomy.record_root)
    restore_latest_root = staticmethod(autonomy.restore_latest_root)
    guard = staticmethod(execution.guard)
    reserve_tool = staticmethod(autonomy.reserve_tool)
    pending_delivery = staticmethod(deliveries.pending_for_run)
    on_guided_resume = staticmethod(_resume_research)

    def assemble_pack(self, session, run):
        if run.input_data.get("research"):
            return FeaturePack(self.name, "【研发工作台】按已绑定的简报、当前阶段与分支推进。核对证据及授权，按阶段交付可核验结果。")
        return None

    def time_exhausted(self, session, root, active_ms):
        return autonomy.time_exhausted(autonomy.bound_permit(session, root), root, active_ms)

    def on_claim(self, session, jobs, run):
        from knowledgeops_agent.research.experiment_loop import refresh_budget

        self.guard(session, run, jobs._active_ms(run))
        refresh_budget(session, jobs, run)

    def on_recover(self, session, jobs):
        from knowledgeops_agent.research.experiments import recover_in_session

        autonomy.recover(session)
        recover_in_session(session, jobs)
        deliveries.recover(session, jobs)

    def on_agent_stopped(self, session, run):
        if run.input_data.get("research", {}).get("experiment_series_id"):
            from knowledgeops_agent.research.experiment_loop import agent_finished

            agent_finished(session, run)

    def on_turn_finished(self, session, jobs, run, delivery):
        self.on_agent_stopped(session, run)
        if delivery:
            deliveries.advance(session, jobs, delivery)
        elif "research" in run.input_data:
            autonomy.finished(session, jobs, run)
