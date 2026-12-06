"""学习任务生命周期与过渡期真人配置解释。"""

from sqlalchemy import select

from knowledgeops_agent.app.runs.adapters import FeaturePack
from knowledgeops_agent.learning import budget, coordinator
from knowledgeops_agent.persistence.models import LearningAdvance, LearningTask


def has_active_learning(session, run):
    task = session.get(LearningTask, run.learning_task_id) if run.learning_task_id else None
    return bool(task and task.conversation_id == run.conversation_id and task.status == "active")


class LearningAdapter:
    name = "learning"
    active_unit = staticmethod(budget.active_unit)
    settle_time = staticmethod(budget.settle_time)

    def assemble_pack(self, session, run):
        if run.input_data.get("knowledge_mode") or has_active_learning(session, run):
            return FeaturePack(self.name, "【知识与学习】学习、梳理与复习按 guided-learning 推进；明确要求整理、修订或入库时，直接按 knowledge-maintenance 生成草稿供审阅。")
        return None

    def intent_context(self, session, conversation_id, task_id):
        from knowledgeops_agent.learning.intent import intent_context

        return intent_context(session, conversation_id, task_id)

    def on_claim(self, session, run):
        advance = session.scalar(select(LearningAdvance).where(LearningAdvance.run_id == run.id))
        if advance:
            advance.status = "running"

    def automatic_binding_valid(self, session, run, conversation):
        return has_active_learning(session, run) and conversation.selected_learning_task_id == run.learning_task_id

    def on_turn_finished(self, session, run):
        coordinator.finished(session, run)

    def on_before_agent(self, context, run):
        if run["origin"] == "human" and run["id"] == run["root_id"]:
            self._interpret(context, lambda: context.jobs.publication_context(run["id"]))

    def on_guidance(self, context, payload):
        return self._interpret(context, payload)

    def _interpret(self, context, payload):
        from knowledgeops_agent.learning.intent import interpret_learning_intent
        from knowledgeops_agent.persistence.models import Run

        with context.jobs.sessions() as session:
            run = session.get(Run, context.root_id)
            if not run or run.input_data.get("research") or not has_active_learning(session, run):
                return {}
        return interpret_learning_intent(context, payload())
