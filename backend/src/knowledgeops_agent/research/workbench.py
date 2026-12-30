"""读取研发工作区聚合，不改变历史写回执的固定视图。"""

from sqlalchemy import func, select

from knowledgeops_agent.persistence.models import (
    Conversation,
    ResearchBranch,
    ResearchCommit,
    ResearchDelivery,
    ResearchExperiment,
    ResearchExperimentSeries,
)
from knowledgeops_agent.research import (
    branch_conversations,
    commits,
    deliveries,
    focus_skills,
    maps,
    methods,
)
from knowledgeops_agent.research.docs import document_view, materials_view


def project(session, task, head, branch):
    commit, base, _ = maps.baseline(session, branch, head)
    nodes = maps.load(session, head)
    assets = commits._asset_snapshot(session, branch, head)
    initial_assets = {"material_refs": base.state.get("material_refs", []), "knowledge_refs": [],
                      "experiments": [], "deliveries": []}
    before = {"revision": {"state": base.state}, "map": {"nodes": list(maps.load(session, base).values())},
              **(commit.snapshot if commit else initial_assets)}
    after = {"revision": {"state": head.state}, "map": {"nodes": list(nodes.values())}, **assets}
    difference = commits.workspace_difference(session, commit, before, after)
    node_changes = len(difference["map"]["changes"])
    brief_changed = difference["brief_changed"]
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
    packet = methods.fixed_bundle(session, bundle) if bundle else {
        "version": 2, "methods": methods.settings_view(session)["methods"],
    }
    texts = {
        phase: "\n\n".join(text for key, text in methods.select_texts(
            packet, {**head.state, "phase": phase},
        ).items() if key != "common")
        for phase in methods.PHASES
    }
    from knowledgeops_agent.research.service import _has_delivery

    latest = deliveries.latest_for_branch(session, branch.id)
    conversation = session.get(Conversation, task.home_conversation_id) if task.home_conversation_id else None
    windows = branch_conversations.branch_view(session, branch)
    return {
        "documents": document_view(head.state),
        "materials": materials_view(session, head.state.get("material_refs", [])),
        "branch_conversations": {"active": int(windows["active_conversation"] is not None),
                                 "history": len(windows["history_conversations"])},
        "home_conversation_title": conversation.title if conversation else None,
        "counts": {
            "map_nodes": len(nodes), "map_required_total": len(required),
            "map_required_resolved": sum(node["status"] == "resolved" for node in required),
            "deliveries_total": delivery_total, "deliveries_pending": delivery_pending,
            "experiment_series_total": session.scalar(select(func.count()).where(
                ResearchExperimentSeries.branch_id == branch.id, ResearchExperimentSeries.status != "archived",
            )),
            "experiments_total": experiment_total, "experiments_pending": experiment_pending,
            "commits_total": session.scalar(select(func.count()).where(ResearchCommit.branch_id == branch.id)),
            "branches_total": session.scalar(select(func.count()).where(ResearchBranch.task_id == task.id)),
        },
        "git": {
            "branch_name": branch.name, "latest_commit_id": commit.id if commit else None,
            "latest_commit_number": commit.number if commit else None,
            "latest_commit_short_hash": commit.snapshot_hash[:7] if commit else None,
            "latest_commit_message": commit.message if commit else None,
            "uncommitted_node_changes": node_changes, "uncommitted_brief_changed": brief_changed,
            "uncommitted_total": node_changes + len(difference["brief_diff"]) + len(difference["assets"]),
        },
        "has_accepted_delivery": _has_delivery(session, task.id, ["accepted"]),
        "latest_delivery": deliveries.summary(session, latest) if latest else None,
        "stage_prompts": {
            "version": packet["version"], "common": packet["methods"]["common"], **texts,
        },
        "available_skills": focus_skills.available(session),
    }
