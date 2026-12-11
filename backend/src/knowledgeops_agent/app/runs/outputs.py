"""按当前页批量聚合运行产物，并按需展开实际研发修订。"""

from sqlalchemy import case, func, literal, select, true, union_all

from knowledgeops_agent.persistence.models import (
    ChangeSet,
    DeliveredFile,
    KnowledgeVersion,
    ResearchBranch,
    ResearchDelivery,
    ResearchExperiment,
    ResearchRevision,
    Run,
    RunArtifact,
    RunEvent,
    Source,
    SourceUse,
    SourceVersion,
    WebSearchSnapshot,
)

_KEYS = (
    "drafts", "deliveries", "captured_sources", "web_snapshots", "research_map_updates",
    "research_focus_updates", "research_deliveries", "research_experiments", "screenshots", "published_documents",
)


def _revision_updates(query):
    return query.where(
        ResearchRevision.actor == "assistant",
        ResearchRevision.origin.in_(("map_edit", "model_focus")),
    )


def output_counts(session, runs):
    if not runs:
        return {}
    page = select(Run.id, Run.root_id, Run.parent_id, Run.outcome,
                  Run.input_data["research"]["branch_id"].as_string().label("research_branch")).where(
        Run.id.in_([run.id for run in runs]),
    ).cte("output_page")
    draft_ids = page.c.outcome["draft_ids"]
    reported_drafts = func.jsonb_array_elements_text(
        case((func.jsonb_typeof(draft_ids) == "array", draft_ids)),
    ).table_valued("value", joins_implicitly=True)
    sources = union_all(
        select(page.c.id.label("run_id"), page.c.outcome["source_id"].as_string().label("source_id")),
        select(page.c.id, SourceVersion.source_id).select_from(page)
        .join(RunArtifact, RunArtifact.run_id == page.c.id)
        .join(SourceVersion, SourceVersion.id == RunArtifact.promoted_version_id),
        select(page.c.id, SourceVersion.source_id).select_from(page)
        .join(RunEvent, (RunEvent.run_id == page.c.root_id) & (RunEvent.kind == "browser_capture"))
        .join(SourceVersion, SourceVersion.id == RunEvent.data["source_version_id"].astext),
        select(page.c.id, SourceUse.source_id).select_from(page)
        .join(SourceUse, (SourceUse.owner_kind == "run") & (SourceUse.owner_id == page.c.root_id)),
    ).subquery()
    change_owner = (ResearchRevision.state["run_change"]["run_id"].as_string() == page.c.id) & (
        ResearchRevision.branch_id == page.c.research_branch
    )
    facts = union_all(
        select(page.c.id.label("run_id"), literal("drafts").label("kind"), ChangeSet.id.label("asset"))
        .select_from(page).join(reported_drafts, true()).join(ChangeSet, ChangeSet.id == reported_drafts.c.value),
        select(page.c.id, literal("deliveries"), DeliveredFile.id).select_from(page).join(DeliveredFile,
            ((page.c.parent_id.is_(None)) & (DeliveredFile.root_id == page.c.id))
            | ((page.c.parent_id.is_not(None)) & (DeliveredFile.run_id == page.c.id)),
        ).where(DeliveredFile.deleted_at.is_(None)),
        select(sources.c.run_id, literal("captured_sources"), sources.c.source_id)
        .join(Source, Source.id == sources.c.source_id).where(Source.deleted_at.is_(None)),
        select(page.c.id, literal("web_snapshots"), WebSearchSnapshot.id).select_from(page)
        .join(
            WebSearchSnapshot,
            ((page.c.parent_id.is_(None)) & (WebSearchSnapshot.root_run_id == page.c.id))
            | ((page.c.parent_id.is_not(None)) & (WebSearchSnapshot.run_id == page.c.id)),
        ),
        select(page.c.id, literal("screenshots"), RunArtifact.id).select_from(page)
        .join(RunArtifact, RunArtifact.run_id == page.c.id)
        .where(RunArtifact.kind == "browser_screenshot", RunArtifact.expired_at.is_(None)),
        select(page.c.id, literal("published_documents"), KnowledgeVersion.id).select_from(page)
        .join(KnowledgeVersion, KnowledgeVersion.root_id == page.c.id),
        _revision_updates(select(page.c.id, literal("research_map_updates"), ResearchRevision.id)
            .select_from(page).join(ResearchRevision, change_owner)
            .where(ResearchRevision.origin == "map_edit")),
        _revision_updates(select(page.c.id, literal("research_focus_updates"), ResearchRevision.id)
            .select_from(page).join(ResearchRevision, change_owner)
            .where(ResearchRevision.origin == "model_focus")),
        select(page.c.id, literal("research_deliveries"), ResearchDelivery.id).select_from(page)
        .join(ResearchDelivery, (ResearchDelivery.branch_id == page.c.research_branch)
              & (ResearchDelivery.submit_run_id == page.c.id)),
        select(page.c.id, literal("research_experiments"), ResearchExperiment.id).select_from(page)
        .join(ResearchExperiment, (ResearchExperiment.branch_id == page.c.research_branch)
              & (ResearchExperiment.propose_run_id == page.c.id)),
    ).subquery()
    counts = {run.id: dict.fromkeys(_KEYS, 0) for run in runs}
    for run_id, kind, total in session.execute(select(
        facts.c.run_id, facts.c.kind, func.count(facts.c.asset.distinct()),
    ).group_by(facts.c.run_id, facts.c.kind)):
        counts[run_id][kind] = total
    for item in counts.values():
        item["total"] = sum(item.values())
    return counts


def research_changes(session, run):
    root = session.get(Run, run.root_id) if run.parent_id else run
    binding = root.input_data.get("research") if root else None
    if not binding:
        return None
    branch = session.get(ResearchBranch, binding["branch_id"])
    map_updates, focus_updates = [], []
    for row in session.scalars(_revision_updates(select(ResearchRevision)).where(
        ResearchRevision.branch_id == binding["branch_id"],
        ResearchRevision.state["run_change"]["run_id"].as_string() == run.id,
    ).order_by(ResearchRevision.number)):
        info = row.state.get("run_change") or {}
        if row.origin == "map_edit":
            if not info.get("node_id") or not info.get("action"):
                continue
            map_updates.append({
                "revision_id": row.id, "reason": row.reason,
                **{name: info.get(name, "") for name in ("node_id", "action", "question", "status")},
            })
        else:
            focus_updates.append({
                "revision_id": row.id, "reason": row.reason, "phase": row.state.get("phase"),
                "filled_brief_fields": info.get("filled_brief_fields", []),
            })
    delivery = session.scalar(select(ResearchDelivery).where(
        ResearchDelivery.branch_id == binding["branch_id"], ResearchDelivery.submit_run_id == run.id,
    ).order_by(ResearchDelivery.created_at.desc(), ResearchDelivery.id.desc()).limit(1))
    delivery_view = None
    if delivery is not None:
        diagnosis = delivery.content.get("diagnosis") or ""
        excerpt = diagnosis.strip()
        delivery_view = {
            "id": delivery.id, "title": delivery.content["title"], "status": delivery.status,
            "source_revision_id": delivery.source_revision_id,
            "diagnosis_excerpt": excerpt if len(excerpt) <= 260 else excerpt[:259] + "…",
        }
    attempts = session.scalars(select(ResearchExperiment).where(
        ResearchExperiment.branch_id == binding["branch_id"], ResearchExperiment.propose_run_id == run.id,
    ).order_by(ResearchExperiment.created_at, ResearchExperiment.id))
    return {
        "task_id": binding["task_id"], "branch_id": binding["branch_id"],
        "branch_name": branch.name if branch else binding.get("branch_name", ""),
        "map_updates": map_updates, "focus_updates": focus_updates,
        "delivery": delivery_view,
        "experiments": [
            {"id": row.id, "question": row.specification["question"], "status": row.status}
            for row in attempts
        ],
    }
