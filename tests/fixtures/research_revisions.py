"""构造生产旧版本曾允许保存的人工简报，用于测试修订漂移与历史兼容。"""

from knowledgeops_agent.app.runs.control import lock_control
from knowledgeops_agent.persistence.models import ResearchBranch, ResearchRevision, ResearchTask
from knowledgeops_agent.research.autonomy import SCOPE_KEYS, invalidate
from knowledgeops_agent.research.service import _append, task_view


def append_legacy_brief(services, task, changes, *, branch_id=None):
    with services.sessions.begin() as session:
        lock_control(session)
        row = session.get(ResearchTask, task["id"], with_for_update=True)
        branch = session.get(ResearchBranch, branch_id or row.writing_branch_id, with_for_update=True)
        head = session.get(ResearchRevision, branch.head_revision_id)
        brief = {**head.state["brief"], **changes}
        if any(brief[key] != head.state["brief"][key] for key in SCOPE_KEYS):
            invalidate(session, row.id, "研究范围已更新", branch_id=branch.id)
        head = _append(session, branch, {**head.state, "brief": brief}, parent=head,
                       reason="历史人工编辑夹具", origin="brief_edit")
        return task_view(row, head, branch)
