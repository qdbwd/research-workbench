"""研发绑定与交付的运行生命周期钩子。"""

from knowledgeops_agent.app.runs.adapters import FeaturePack
from knowledgeops_agent.research import branch_conversations, deliveries, execution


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
    default_budgets = {"model_requests": 100, "tool_calls": 240, "searches": 40, "active_seconds": 3600}

    @staticmethod
    def admit(session, conversation_id):
        # 仅直接发送的新消息切回逐轮模式。协调器内部续派与 steer 不走此入口。
        from knowledgeops_agent.research import autopilot

        binding = execution.admit(session, conversation_id)
        if (
            binding
            and (ap := autopilot.current(session, binding["branch_id"]))
            and ap.status in autopilot.PAUSED
        ):
            autopilot.end(session, ap, "用户已发起新的逐轮协作。")
        return binding

    require_writable_conversation = staticmethod(branch_conversations.require_writable)
    guard = staticmethod(execution.guard)
    pending_delivery = staticmethod(deliveries.pending_for_run)
    on_guided_resume = staticmethod(_resume_research)

    @staticmethod
    def validate_plan(request):
        from knowledgeops_agent.research.contracts import PlanProposal

        return PlanProposal.model_validate(request).model_dump()

    @staticmethod
    def propose_plan(session, root, body):
        from knowledgeops_agent.research.plan_mode import revise

        revise(session, root, body)

    @staticmethod
    def answer_plan(jobs, root_id, question_id, answer):
        from knowledgeops_agent.research.plan_mode import answer_question

        return answer_question(jobs, root_id, question_id, answer)

    def assemble_pack(self, session, run):
        if run.input_data.get("research"):
            return FeaturePack(self.name, "【研发工作台】按已绑定的简报、当前阶段与分支推进。核对证据及授权，按阶段交付可核验结果。")
        return None

    def on_claim(self, session, jobs, run):
        from knowledgeops_agent.research.experiment_loop import refresh_budget

        self.guard(session, run, jobs._active_ms(run))
        refresh_budget(session, jobs, run)

    def on_recover(self, session, jobs):
        from knowledgeops_agent.coding_bridge.state import recover
        from knowledgeops_agent.research import autopilot
        from knowledgeops_agent.research.experiments import recover_in_session

        autopilot.recover(session)
        recover(session)
        recover_in_session(session, jobs)
        deliveries.recover(session, jobs)

    @staticmethod
    def on_steer(session, jobs, root):
        from knowledgeops_agent.research import autopilot, evaluator, plan_mode

        ap = autopilot.by_run(session, root)
        if ap and ap.status == "evaluating":
            evaluator.interrupt(session, jobs, ap, root)
            ap.status = "running"
            ap.stop_reason = None
            autopilot.notify(session, ap)
        elif ap is None:
            plan_mode.resume_interrupted_plan(session, jobs, root)

    @staticmethod
    def draining_evaluator(root, children):
        from knowledgeops_agent.harness.subagents.registry import is_evaluator

        return root.input_data.get("autopilot_session_id") and any(
            c.status == "running" and c.cancel_requested and is_evaluator(c) for c in children
        )

    def on_agent_stopped(self, session, run):
        # 排队撤销或领取失败不会进入正常的 on_turn_finished。
        if run.parent_id and run.input_data.get("system_role"):
            from sqlalchemy import update

            from knowledgeops_agent.persistence import models as db
            from knowledgeops_agent.research import evaluator

            if evaluator.is_evaluator(run):
                evaluator.consume_notice(session, run.parent_id, run.id)
                session.execute(
                    update(db.ResearchEvaluationRun)
                    .where(
                        db.ResearchEvaluationRun.parent_run_id == run.parent_id,
                        db.ResearchEvaluationRun.evaluator_run_id == run.id,
                        db.ResearchEvaluationRun.status == "running",
                    )
                    .values(status="interrupted", completed_at=db.utcnow())
                )
        if run.input_data.get("autopilot_session_id") and run.status in (
            "interrupted",
            "cancelled",
        ):
            from knowledgeops_agent.research import autopilot

            if ap := autopilot.by_run(session, run):
                if run.status == "cancelled":
                    autopilot.end(session, ap, "用户已取消推进。")
                else:
                    ap.status = "interrupted"
                    ap.stop_reason = run.stop_reason or "运行中断，请核对后继续。"
                    autopilot.notify(session, ap)
        self._finish_experiment(session, run)

    @staticmethod
    def _finish_experiment(session, run):
        if run.input_data.get("research", {}).get("experiment_series_id"):
            from knowledgeops_agent.research.experiment_loop import agent_finished

            agent_finished(session, run)

    def on_turn_finished(self, session, jobs, run, delivery):
        self._finish_experiment(session, run)
        if run.parent_id and run.cancel_requested:
            from knowledgeops_agent.harness.subagents.registry import is_evaluator

            if is_evaluator(run):
                from knowledgeops_agent.research.evaluator import consume_notice

                consume_notice(session, run.parent_id, run.id)
        if delivery:
            deliveries.advance(session, jobs, delivery)
        elif run.input_data.get("autopilot_session_id"):
            from knowledgeops_agent.research import autopilot

            autopilot.finish(session, jobs, run)
