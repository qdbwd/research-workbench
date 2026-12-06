"""学习任务生命周期与按需工具包。"""

from sqlalchemy import select

from knowledgeops_agent.app.runs.adapters import FeaturePack
from knowledgeops_agent.learning import budget, coordinator
from knowledgeops_agent.persistence.models import (
    Conversation,
    LearningAdvance,
    LearningTask,
    LearningUnit,
)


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
        if run.parent_id is None and run.origin == "human" and run.learning_task_id and not run.learning_unit_id:
            task = session.get(LearningTask, run.learning_task_id)
            conversation = session.get(Conversation, run.conversation_id)
            if task and conversation and conversation.selected_learning_task_id == task.id:
                run.learning_unit_id = self.interactive_unit(session, task)

    def interactive_unit(self, session, task):
        if (task.mode != "interactive" or task.status != "active"
                or task.confirmed_requirements_revision != task.requirements_revision):
            return None
        units = list(session.scalars(select(LearningUnit).where(LearningUnit.task_id == task.id)
                                     .order_by(LearningUnit.position)))
        by_key = {unit.key: unit for unit in units}
        # 真人轮次按当前进度取首个可执行单元。委托模式继续由自己的调度器开新轮次。
        return next((unit.id for unit in units if unit.status in coordinator.ELIGIBLE
                     and all(by_key[key].status == "published" for key in unit.dependencies)), None)

    def automatic_binding_valid(self, session, run, conversation):
        return has_active_learning(session, run) and conversation.selected_learning_task_id == run.learning_task_id

    def on_turn_finished(self, session, run):
        coordinator.finished(session, run)
