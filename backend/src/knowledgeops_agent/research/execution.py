"""从可信会话绑定生成研发运行；旧研究请求不能在新前提下执行。"""

from collections import defaultdict

from sqlalchemy import select

from knowledgeops_agent.app.runs.queue_order import COLLECTIVE_RESUME_GENERATION
from knowledgeops_agent.app.runs.service import ResumeBlocked, ResumeRejected, RunStopped
from knowledgeops_agent.persistence.models import (
    Conversation,
    ResearchBranch,
    ResearchDelivery,
    ResearchExperimentSeries,
    ResearchRevision,
    ResearchTask,
    Run,
)
from knowledgeops_agent.research import methods
from knowledgeops_agent.research.docs import DEFAULT_RESEARCH_RULES_MD, document_view


def admit(session, conversation_id: str):
    """调用者已持有运行控制锁，与消息、Run 和 outbox 一并提交。"""
    from knowledgeops_agent.research import branch_conversations
    from knowledgeops_agent.research.service import (
        ResearchConflict,
        _append,
        require_writable_branch,
    )

    link = branch_conversations.link_for(session, conversation_id)
    if link is not None:
        if link.status != "active":
            return None
        task = session.get(ResearchTask, link.research_task_id)
        if task is None or task.deleted_at is not None or task.status not in {
            "open", "paused", "awaiting_acceptance", "completed",
        }:
            return None
        branch = session.get(ResearchBranch, link.branch_id)
    else:
        task = session.scalar(select(ResearchTask).where(
            ResearchTask.home_conversation_id == conversation_id,
            ResearchTask.status.in_(["open", "paused", "awaiting_acceptance", "completed"]),
            ResearchTask.deleted_at.is_(None),
        ))
        if task is None:
            return None
        branch = session.get(ResearchBranch, task.writing_branch_id)
    if branch is None or branch.task_id != task.id:
        return None
    require_writable_branch(branch)
    if branch.pending_delivery_id:
        raise ResearchConflict("delivery_finalizing", "研发成果仍在收尾，请先查看提交状态。")
    revision = session.get(ResearchRevision, branch.head_revision_id)
    review_only = task.status != "open"
    if not review_only and not revision.state.get("method_bundle_ref"):
        revision = _append(
            session, branch,
            {**revision.state, "method_bundle_ref": methods.freeze(session)},
            parent=revision, reason="首次开展研发，固定专业方法", origin="method_binding",
            actor="system",
        )
    from knowledgeops_agent.research.autonomy import attach

    binding = {
        "task_id": task.id,
        "branch_id": branch.id,
        "branch_name": branch.name,
        "research_revision_id": revision.id,
        "control_version": task.control_version,
    }
    if review_only:
        binding["review_only"] = True
    elif permit_id := attach(session, task, revision):
        binding["permit_id"] = permit_id
    return binding


def _rebase_agent(session, binding, branch, run):
    """只有原分支的当前续跑可跨无关修订；不复用已失效的代理或历史授权。"""
    from knowledgeops_agent.research import maps
    from knowledgeops_agent.research.experiment_loop import validate_agent
    from knowledgeops_agent.research.experiment_scope import (
        compute_ancestor_digest,
        compute_brief_digest,
    )
    from knowledgeops_agent.research.service import ResearchConflict

    stale = "实验目标、祖先前提或简报已变化，请核对后重新开启。"
    sid = binding.get("experiment_series_id")
    series = session.get(ResearchExperimentSeries, sid) if sid else None
    if (not series or series.status != "locked" or series.branch_id != branch.id
            or not series.auto_loop_config.get("enabled")):
        raise RunStopped(stale)
    if run is None:
        # 只读动态背景没有携带 ORM 对象，仍须比对当前授权运行的真实绑定。
        agent_id = series.auto_loop_config.get("agent_run_id")
        run = session.get(Run, agent_id) if agent_id else None
        if run is None or run.input_data.get("research") != binding:
            raise RunStopped(stale)
        validate_agent(session, run)
    previous = session.get(ResearchRevision, binding["research_revision_id"])
    head = session.get(ResearchRevision, branch.head_revision_id)
    if (not previous or not head or previous.branch_id != branch.id or head.branch_id != branch.id
            or previous.number >= head.number or compute_brief_digest(previous.state) != compute_brief_digest(head.state)):
        raise RunStopped(stale)
    target = series.target_node_id
    try:
        before, after = maps.load(session, previous), maps.load(session, head)
        if (not maps.researchable_node(after, target)
                or compute_ancestor_digest(before, target) != compute_ancestor_digest(after, target)):
            raise RunStopped(stale)
    except (ResearchConflict, ValueError, KeyError) as exc:
        raise RunStopped(stale) from exc
    run.input_data = {**run.input_data, "research": {**binding, "research_revision_id": head.id}}


def active_binding(session, binding, *, run=None):
    """重新核对真实任务与活动 head；已过时的 Run 不能更换目标后继续。"""
    task = session.get(ResearchTask, binding["task_id"])
    if task is None or task.deleted_at is not None or task.status == "closed":
        raise RunStopped("cancelled: 研发任务已取消或删除")
    branch = session.get(ResearchBranch, binding["branch_id"])
    expected = {"paused", "awaiting_acceptance", "completed"} if binding.get("review_only") else {"open"}
    if (
        task.status not in expected or task.control_version != binding["control_version"]
        or branch is None or branch.task_id != task.id or branch.archived_at is not None
    ):
        raise RunStopped("研发状态或研究简报已变化，请在新版本下继续。")
    if branch.pending_delivery_id:
        raise RunStopped("研发成果已提交，等待执行收尾。")
    if branch.head_revision_id != binding["research_revision_id"]:
        if not binding.get("experiment_series_id"):
            raise RunStopped("研发状态或研究简报已变化，请在新版本下继续。")
        _rebase_agent(session, binding, branch, run)
    return branch


def guard(session, root, active_ms=None, *, check_permit=True):
    if binding := root.input_data.get("research"):
        from knowledgeops_agent.research.experiment_loop import validate_agent

        validate_agent(session, root)
        active_binding(session, binding, run=root)
        if check_permit:
            from knowledgeops_agent.research.autonomy import active_permit

            active_permit(session, root, active_ms)


def check_resume_binding(session, jobs, run):
    from knowledgeops_agent.research import autonomy
    from knowledgeops_agent.research.experiment_loop import validate_agent

    binding = run.input_data["research"]
    validate_agent(session, run)
    branch = active_binding(session, binding, run=run)
    permit = autonomy.active_permit(session, run, jobs._active_ms(run))
    if permit and (
        permit.task_id != branch.task_id or permit.branch_id != branch.id
        or not autonomy._available(permit)
        or not autonomy._matches_scope(session, permit, session.get(ResearchRevision, branch.head_revision_id))
    ):
        raise RunStopped("研发授权范围或剩余额度已变化。")


def paused_runs_for_resume(session, task, *, exclude_run_id=None):
    """调用者持控制锁。只要同一研发仍有根运行收尾，就不能切回研究开放态。"""
    query = select(Run).where(
        Run.parent_id.is_(None),
        Run.lifecycle_state == "active",
        Run.input_data["research"]["task_id"].as_string() == task.id,
        Run.status.in_(["running", "paused"]),
    )
    if exclude_run_id is not None:
        query = query.where(Run.id != exclude_run_id)
    runs = session.scalars(query.order_by(Run.id)).all()
    if any(run.status == "running" for run in runs):
        raise ValueError("研发仍在安全边界收尾，请等运行暂停后再继续。")
    return runs


def conversation_matches_branch(session, task, conversation_id, branch_id):
    """核对运行归属的会话仍为目标分支的活跃未归档窗口；无映射的历史任务回退 home_conversation_id。"""
    from knowledgeops_agent.research import branch_conversations

    branch = session.get(ResearchBranch, branch_id)
    if branch is None or branch.task_id != task.id or branch.archived_at is not None:
        return False
    link = branch_conversations.link_for(session, conversation_id)
    if link is not None:
        return (
            link.research_task_id == task.id
            and link.branch_id == branch_id
            and link.status == "active"
        )
    return task.home_conversation_id == conversation_id


def resume_paused_runs(session, jobs, task, runs, *, require_progress=True):
    """任务恢复与合法兄弟入队同事务，过期兄弟不能继续占住会话暂停屏障。"""
    from knowledgeops_agent.research.autonomy import apply_control as control_permit

    control_permit(session, task, "resume")
    session.flush()
    before_pause = task.control_version - 2  # 暂停与恢复各推进一次。
    blocked, resumed = None, []
    for run in runs:
        binding = run.input_data["research"]
        if (run.cancel_requested
                or not conversation_matches_branch(session, task, run.conversation_id, binding["branch_id"])
                or binding.get("review_only") or binding["control_version"] != before_pause):
            jobs.cancel(run.id, session=session, stop_reason="原暂停运行已过期，未在当前研发版本下恢复。")
            continue
        # 先在外层事务刷入前序取消，保存点只负责当前兄弟运行。
        session.flush()
        try:
            # 暂时无法恢复的兄弟继续保持暂停，旧绑定才退场。
            with session.begin_nested():
                run.input_data = {
                    **run.input_data, "research": {**binding, "control_version": task.control_version},
                }
                check_resume_binding(session, jobs, run)
                session.flush()
                jobs.resume(run.id, session=session, prioritize_paused=False)
                resumed.append(run)
        except (RunStopped, ResumeRejected) as exc:
            jobs.cancel(run.id, session=session, stop_reason=str(exc))
        except ResumeBlocked as exc:
            blocked = exc
            run.input_data = {
                **run.input_data, "research": {**binding, "control_version": task.control_version},
            }
    if require_progress and blocked and not resumed:
        raise blocked
    if blocked:
        for run in resumed:
            # 从顶檐集体恢复时，仍需人工处理的兄弟不得挡住已恢复运行的领取。
            run.outcome = {**run.outcome, COLLECTIVE_RESUME_GENERATION: run.generation}


def apply_control(session, jobs, task, action):
    """在研究状态和回执的事务内使用原 Run 控制，避免跨事务留下半暂停。"""
    from knowledgeops_agent.research.autonomy import apply_control as control_permit

    if action == "reopen":
        # 重开只恢复任务可写性，不进入许可或历史运行的恢复路径。
        return
    if action == "resume":
        return resume_paused_runs(session, jobs, task, paused_runs_for_resume(session, task))
    control_permit(session, task, action)
    withdrawn = []
    if action in {"pause", "cancel"}:
        from knowledgeops_agent.research.experiments import cancel_branch

        for research_branch in session.scalars(select(ResearchBranch).where(ResearchBranch.task_id == task.id)):
            cancel_branch(session, research_branch.id, "任务已暂停或结束，撤回实验授权。")
            if research_branch.pending_delivery_id:
                withdrawn.append(session.get(ResearchDelivery, research_branch.pending_delivery_id))
    withdrawn_runs = {delivery.submit_run_id for delivery in withdrawn}
    runs = session.scalars(select(Run).where(
        Run.parent_id.is_(None),
        Run.lifecycle_state == "active",
        Run.input_data["research"]["task_id"].as_string() == task.id,
        Run.status.in_(["queued", "running", "paused", "waiting_input", "waiting_children", "interrupted"]),
    ).order_by(Run.id)).all()
    for run in runs:
        # 已提交成果的图只需要停止。让它进入可恢复暂停会卡住自己的收尾屏障。
        if (action == "cancel" or run.id in withdrawn_runs
                or (action == "pause" and "experiment_series_id" in run.input_data["research"])):
            jobs.cancel(run.id, session=session)
        elif action == "pause":
            if run.status != "interrupted":
                jobs.pause(run.id, session=session)
    if withdrawn:
        from knowledgeops_agent.research.deliveries import advance

        for delivery in withdrawn:
            advance(session, jobs, delivery)


def _map_outline(nodes):
    children = defaultdict(list)
    for node in sorted(nodes.values(), key=lambda node: (node["question"], node["id"])):
        parent = node.get("parent_id")
        children[parent if parent in nodes else None].append(node)
    pending = list(reversed(children[None]))
    result = []
    while pending and len(result) < 40:
        node = pending.pop()
        result.append({
            "id": node["id"], "parent_id": node.get("parent_id"), "status": node["status"],
            "question": node["question"][:80], "has_conclusion": bool(node.get("conclusion")),
            "has_ruled_out": bool(node.get("ruled_out")),
        })
        pending.extend(reversed(children[node["id"]]))
    return result


def background(session, binding):
    branch = active_binding(session, binding)
    revision = session.get(ResearchRevision, branch.head_revision_id)
    state = revision.state
    from knowledgeops_agent.persistence.models import ResearchExperiment, ResearchPermit
    from knowledgeops_agent.research import branch_conversations
    from knowledgeops_agent.research.autonomy import view
    from knowledgeops_agent.research.deliveries import latest_for_branch
    from knowledgeops_agent.research.experiment_loop import background as loop_background
    from knowledgeops_agent.research.focus_skills import available
    from knowledgeops_agent.research.maps import load

    task = session.get(ResearchTask, branch.task_id)
    active_link = branch_conversations.active_for(session, branch.id)
    conversation_id = (
        active_link.conversation_id
        if active_link is not None
        else (task.home_conversation_id if branch.id == task.writing_branch_id else None)
    )
    conversation = session.get(Conversation, conversation_id) if conversation_id else None
    docs = document_view(state)
    handoff = docs["handoff_md"]
    nodes = load(session, revision)
    outline = _map_outline(nodes)
    permit = session.get(ResearchPermit, binding["permit_id"]) if "permit_id" in binding else None
    delivery = latest_for_branch(session, branch.id)
    attempts = session.scalars(select(ResearchExperiment).where(
        ResearchExperiment.branch_id == branch.id,
    ).order_by(ResearchExperiment.created_at.desc(), ResearchExperiment.id.desc()).limit(6))
    return {
        **binding,
        "research_revision_id": revision.id,
        "research_rules_md": (docs["research_rules_md"] or DEFAULT_RESEARCH_RULES_MD)[:8000],
        **({"handoff_md": handoff[:8000]} if handoff and conversation and conversation.user_sequence <= 2 else {}),
        "map_outline": outline,
        "map_outline_truncated": len(nodes) > len(outline),
        "map_node_total": len(nodes),
        "phase": state["phase"],
        "phase_pinned": state.get("phase_pinned", False),
        "custom_instructions": state.get("custom_instructions", ""),
        "focus_skills": available(session, names=state.get("skill_names", []), include_excerpt=True),
        "capabilities": state["active_capabilities"],
        "brief": state["brief"],
        "current_topic_node_id": state.get("current_topic_node_id"),
        "material_refs": state["material_refs"],
        "method_bundle_ref": state["method_bundle_ref"],
        "has_research_map": bool(state.get("map_ref")),
        "methods": methods.for_state(session, state) if state["method_bundle_ref"] else {},
        "autonomy": view(permit),
        "experiments": {
            "enabled": bool(session.info.get("sandbox_enabled")),
            **loop_background(session, binding),
            "recent": [
                {"id": row.id, "status": row.status,
                 "question": row.specification.get("question") or row.hypothesis_delta or "",
                 "evidence_id": row.evidence_id, "series_id": row.series_id, "verdict": row.verdict,
                 "metrics": row.metrics} for row in attempts
            ],
        },
        "latest_delivery": {
            "status": delivery.status, "title": delivery.content["title"],
            "review_reason": delivery.review_reason,
        } if delivery else None,
    }
