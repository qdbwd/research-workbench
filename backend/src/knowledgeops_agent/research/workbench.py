"""读取研发工作区聚合，不改变历史写回执的固定视图。"""

from sqlalchemy import func, select

from knowledgeops_agent.persistence.models import (
    ResearchBranch,
    ResearchCommit,
    ResearchDelivery,
    ResearchExperiment,
)
from knowledgeops_agent.research import autonomy, deliveries, focus_skills, maps, methods


def project(session, task, head, branch):
    commit, base, _ = maps.baseline(session, branch, head)
    before = maps.load(session, base) if base else {}
    nodes = maps.load(session, head)
    node_changes = sum(before.get(key) != nodes.get(key) for key in before.keys() | nodes.keys())
    brief_changed = head.state.get("brief") != base.state.get("brief") if base else bool(head.state.get("brief"))
    delivery_total, delivery_pending = session.execute(select(
        func.count(), func.count().filter(ResearchDelivery.status.in_(("finalizing", "blocked", "submitted"))),
    ).where(ResearchDelivery.branch_id == branch.id, ResearchDelivery.status != "superseded")).one()
    experiment_total, experiment_pending = session.execute(select(
        func.count(), func.count().filter(ResearchExperiment.status.in_(
            ("awaiting_approval", "approved", "dispatched", "running", "cancel_requested"),
        )),
    ).where(ResearchExperiment.branch_id == branch.id)).one()
    required = [node for node in nodes.values() if node["required"]]
    bundle = head.state.get("method_bundle_ref")
    packet = methods.fixed_bundle(session, bundle) if bundle else methods.deployment_bundle()
    texts = {
        phase: "\n\n".join(text for key, text in methods.select_texts(
            packet, {**head.state, "phase": phase},
        ).items() if key != "common")
        for phase in methods.PHASES
    }
    latest = deliveries.latest_for_branch(session, branch.id)
    return {
        "counts": {
            "map_nodes": len(nodes), "map_required_total": len(required),
            "map_required_resolved": sum(node["status"] == "resolved" for node in required),
            "deliveries_total": delivery_total, "deliveries_pending": delivery_pending,
            "experiments_total": experiment_total, "experiments_pending": experiment_pending,
            "commits_total": session.scalar(select(func.count()).where(ResearchCommit.branch_id == branch.id)),
            "branches_total": session.scalar(select(func.count()).where(ResearchBranch.task_id == task.id)),
        },
        "git": {
            "branch_name": branch.name, "latest_commit_id": commit.id if commit else None,
            "latest_commit_number": commit.number if commit else None,
            "latest_commit_message": commit.message if commit else None,
            "uncommitted_node_changes": node_changes, "uncommitted_brief_changed": brief_changed,
            "uncommitted_total": node_changes + int(brief_changed),
        },
        "autonomy": autonomy.view(autonomy.latest(session, task.id, branch.id)),
        "latest_delivery": deliveries.summary(session, latest) if latest else None,
        "stage_prompts": {
            "version": packet["version"], "common": packet["methods"]["common"], **texts,
        },
        "available_skills": focus_skills.available(session),
    }
