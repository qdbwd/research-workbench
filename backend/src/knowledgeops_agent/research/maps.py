"""固定研究地图、版本对比及经用户确认的节点采纳。"""

from copy import deepcopy

from sqlalchemy import func, select
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.orm import aliased

from knowledgeops_agent.app.conversations import fingerprint
from knowledgeops_agent.app.runs.control import lock_control
from knowledgeops_agent.persistence.models import (
    ResearchBranch,
    ResearchCommit,
    ResearchDelivery,
    ResearchExperiment,
    ResearchExperimentSeries,
    ResearchMap,
    ResearchRevision,
    Run,
    RunArtifact,
    new_id,
)
from knowledgeops_agent.research import evidence
from knowledgeops_agent.research.deliveries import for_task
from knowledgeops_agent.research.experiment_scope import (
    PREMISE_LOCK_STATES,
    compute_ancestor_digest,
    premise_chain,
)
from knowledgeops_agent.research.service import (
    ResearchConflict,
    _append,
    _read_receipt,
    _save_receipt,
    require_writable_branch,
    task_view,
)

MAX_NODES = 80


def researchable_node(nodes, node_id):
    node = nodes.get(node_id)
    return node if node and node["status"] not in {"resolved", "deferred"} else None


def load(session, revision):
    identity = revision.state.get("map_ref")
    if identity is None:
        return {}
    manifest = session.get(ResearchMap, identity)
    if manifest is None or fingerprint(manifest.content) != identity:
        raise ValueError("固定研究地图已丢失或校验失败。")
    return manifest.content["nodes"]


def _node_view(node, known):
    return {"criteria": "", "ruled_out": "", **node,
            "evidence": [known[identifier] for identifier in node["evidence_ids"]]}


def _map_view(session, revision, nodes=None):
    nodes = load(session, revision) if nodes is None else nodes
    identifiers = list(dict.fromkeys(identifier for node in nodes.values() for identifier in node["evidence_ids"]))
    branch = session.get(ResearchBranch, revision.branch_id)
    by_id = {item["id"]: item for item in evidence.views(session, identifiers, task_id=branch.task_id)}
    return {
        "revision_id": revision.id, "branch_id": revision.branch_id, "number": revision.number,
        "node_adoptions": revision.state.get("node_adoptions", {}),
        "nodes": [_node_view(node, by_id) for node in
                  sorted(nodes.values(), key=lambda node: (node["question"], node["id"]))],
    }


def _fixed(session, branch, revision_id):
    row = session.get(ResearchRevision, revision_id)
    if row is None or row.branch_id != branch.id:
        raise KeyError("没有找到该主线的固定研究版本。")
    return row


def get(sessions, task_id, revision_id=None, branch_id=None):
    with sessions() as session:
        revision = session.get(ResearchRevision, revision_id) if revision_id else None
        if revision_id and revision is None:
            raise KeyError("没有找到该研发的固定研究版本。")
        if revision is not None and branch_id is not None and revision.branch_id != branch_id:
            raise KeyError("没有找到该主线的固定研究版本。")
        _, branch = for_task(session, task_id, revision.branch_id if revision else branch_id)
        head = _fixed(session, branch, revision_id or branch.head_revision_id)
        return _workbench_map(session, branch, head)


def baseline(session, branch, head):
    commit = session.scalar(select(ResearchCommit)
        .join(ResearchRevision, ResearchRevision.id == ResearchCommit.revision_id)
        .where(ResearchCommit.branch_id == branch.id, ResearchRevision.number <= head.number)
        .order_by(ResearchCommit.number.desc()).limit(1))
    if commit is None and branch.fork_commit_id:
        commit = session.get(ResearchCommit, branch.fork_commit_id)
    if commit is not None:
        return commit, session.get(ResearchRevision, commit.revision_id), "commit"
    first = session.scalar(select(ResearchRevision).where(
        ResearchRevision.branch_id == branch.id, ResearchRevision.number == 1,
    ))
    return None, first, "first_revision" if first else "none"


def _empty_summary():
    return {
        "series_count": 0, "total_runs": 0, "active_runs": 0, "best_metric": None,
        "best_value": None, "best_delta": None, "best_verdict": None,
    }


def _experiment_summaries(session, branch_id):
    """每系列只取一行统计，避免随地图反复读取脚本、日志和历史回执。"""
    series, run = ResearchExperimentSeries, ResearchExperiment
    best = aliased(ResearchExperiment)
    query = (
        select(
            series.target_node_id,
            series.metric_spec["primary_metric"].as_string().label("metric"),
            func.count(run.id).label("total"),
            func.count(run.id).filter(run.status.in_(PREMISE_LOCK_STATES)).label("active"),
            best.metrics["primary_value"].label("best_value"),
            best.metrics["delta_vs_baseline"].label("best_delta"),
            best.verdict,
        )
        .select_from(series)
        .outerjoin(run, (run.series_id == series.id) & (run.branch_id == series.branch_id))
        .outerjoin(best, (best.id == series.baseline_experiment_id) & (best.series_id == series.id)
                   & (best.branch_id == series.branch_id) & (best.verdict == "keep"))
        .where(series.branch_id == branch_id)
        .group_by(series.id, best.id)
        .order_by(best.finished_at.desc().nulls_last(), best.created_at.desc().nulls_last(), best.id)
    )
    summaries = {}
    for row in session.execute(query):
        summary = summaries.setdefault(row.target_node_id, _empty_summary())
        summary["series_count"] += 1
        summary["total_runs"] += row.total
        summary["active_runs"] += row.active
        # 不同系列的裁判和指标可能完全不同，展示最近达成的基线，绝不跨系列比大小。
        if row.verdict and summary["best_verdict"] is None:
            summary.update(best_metric=row.metric, best_value=row.best_value,
                           best_delta=row.best_delta, best_verdict=row.verdict)
    return summaries


def _workbench_map(session, branch, head):
    result = _map_view(session, head)
    commit, revision, kind = baseline(session, branch, head)
    old_nodes = load(session, revision) if revision else {}
    summaries = _experiment_summaries(session, branch.id)
    experiment_links = {}
    linked_ids = {identity for node in result["nodes"] for identity in node["evidence_ids"]}
    links = select(
        ResearchExperiment.id, ResearchExperiment.status,
        ResearchExperiment.specification["question"].as_string().label("question"),
        ResearchExperiment.evidence_id, ResearchExperiment.created_at,
    ).where(
        ResearchExperiment.branch_id == branch.id, ResearchExperiment.evidence_id.in_(linked_ids),
    ).order_by(ResearchExperiment.created_at.desc(), ResearchExperiment.id)
    for row in session.execute(links) if linked_ids else ():
        experiment_links.setdefault(row.evidence_id, []).append({
            "id": row.id, "status": row.status, "question": row.question or "独立实验",
            "evidence_id": row.evidence_id, "created_at": row.created_at.isoformat(),
        })
    delivery_rows = list(session.execute(select(ResearchDelivery, ResearchRevision.state["map_ref"].as_string())
        .join(ResearchRevision, ResearchRevision.id == ResearchDelivery.source_revision_id)
        .where(ResearchDelivery.branch_id == branch.id, ResearchDelivery.status != "superseded")
        .order_by(ResearchDelivery.created_at.desc(), ResearchDelivery.id)))
    map_refs = {identity for _, identity in delivery_rows if identity}
    frozen_nodes = {
        row.id: row.content["nodes"] for row in session.scalars(select(ResearchMap).where(ResearchMap.id.in_(map_refs)))
    } if map_refs else {}
    for node in result["nodes"]:
        identity = node["id"]
        identifiers = set(node["evidence_ids"])
        node["experiment_summary"] = summaries.get(identity, _empty_summary())
        node["linked_experiments"] = [item for key in node["evidence_ids"] for item in experiment_links.get(key, [])]
        node["linked_deliveries"] = [
            {"id": row.id, "title": row.content["title"], "status": row.status,
             "source_revision_id": row.source_revision_id}
            for row, map_ref in delivery_rows
            if identifiers.intersection(row.content.get("evidence_ids", []))
            or identity in frozen_nodes.get(map_ref, {})
        ]
        old = old_nodes.get(identity)
        node["diff_vs_baseline"] = "added" if old is None else (
            "modified" if _differences(old, node) else "unchanged"
        )
    result["baseline_commit"] = {
        "id": commit.id, "number": commit.number, "message": commit.message, "revision_id": commit.revision_id,
        "short_hash": commit.snapshot_hash[:7],
    } if commit else None
    result["baseline_kind"] = kind
    return result


def evidence_catalog(sessions, task_id, offset, limit, branch_id=None):
    with sessions() as session:
        task, branch = for_task(session, task_id, branch_id)
        bound = Run.input_data["research"]
        scope = (bound["task_id"].as_string() == task.id, bound["branch_id"].as_string() == branch.id)
        owner = aliased(Run)
        excerpts = select(RunArtifact.id, RunArtifact.created_at).join(
            owner, owner.id == RunArtifact.run_id,
        ).join(Run, Run.id == owner.root_id).where(
            *scope, RunArtifact.kind == "research_excerpt", RunArtifact.expired_at.is_(None),
        )
        rows = list(session.execute(excerpts.order_by(
            RunArtifact.created_at.desc(), RunArtifact.id.desc(),
        ).offset(offset).limit(limit + 1)))
        return {
            "items": evidence.views(session, [row.id for row in rows[:limit]], task_id=task.id),
            "next_offset": offset + limit if len(rows) > limit else None,
        }


def read_excerpt(sessions, task_id, identifier):
    with sessions() as session:
        _, branch = for_task(session, task_id)
        pinned = session.scalar(select(ResearchRevision.id).join(
            ResearchBranch, ResearchBranch.id == ResearchRevision.branch_id,
        ).where(
            ResearchBranch.task_id == task_id,
            ResearchRevision.state["provenance_refs"].contains([{"artifact_id": identifier}]),
        ).limit(1))
        return evidence.excerpt_content(session, identifier, branch, [identifier] if pinned else [])


def _check_head(task, branch, body):
    require_writable_branch(branch)
    if (task.control_version, branch.head_revision_id) != (body.expected_control_version, body.expected_revision_id):
        raise ResearchConflict("map_conflict", "目标分支或任务状态已更新，请核对最新版。", task=task, branch=branch)
    if task.status != "open" or branch.pending_delivery_id:
        raise ResearchConflict("map_unavailable", "当前研发状态暂不能修改研究地图。")


def _validate(nodes, edited_id):
    if len(nodes) > MAX_NODES:
        raise ValueError(f"当前地图最多保存 {MAX_NODES} 个节点。")
    for identifier, node in nodes.items():
        parent = node["parent_id"]
        path = {identifier}
        while parent:
            if parent in path or parent not in nodes:
                raise ValueError("主题的父节点不存在，或会形成环。")
            path.add(parent)
            parent = nodes[parent]["parent_id"]
        targets = [edge["target_id"] for edge in node["related"]]
        if len(set(targets)) != len(targets) or any(target == identifier or target not in nodes for target in targets):
            raise ValueError("请调整关联主题。关联目标必须存在、互不重复且不能指向自己。")
        if node["status"] == "resolved":
            missing_fields = [
                field for field, value in (
                    ("conclusion", (node["conclusion"] or "").strip()), ("node_reason", (node["reason"] or "").strip()),
                ) if not value
            ]
            if missing_fields:
                raise ValueError(f"解决节点前请补齐：{'、'.join(missing_fields)}。")

    # 必要子主题被重开时，把受影响的上层判断置为待复核，保留旧结论和历史。
    missing = [node for node in nodes.values() if node["status"] != "resolved" and node["required"]]
    while missing:
        node = missing.pop()
        parent = nodes.get(node["parent_id"])
        if parent and parent["status"] == "resolved":
            if parent["id"] == edited_id:
                raise ValueError("必要子主题仍未解决，请先核对依赖。")
            parent["status"] = "needs_review"
            if parent["required"]:
                missing.append(parent)


def _guard_experiment_premises(session, branch_id, original, identifier, replacement):
    """持控制锁检查原地图，优先于删除父节点/移动成环等常规结构校验。"""
    previous = original.get(identifier)
    if previous is None or (replacement is not None and all(
        previous.get(field, "") == replacement.get(field, "")
        for field in ("question", "criteria", "parent_id")
    )):
        return
    targets = select(ResearchExperiment.target_node_id).where(
        ResearchExperiment.branch_id == branch_id,
        ResearchExperiment.target_node_id.is_not(None),
        ResearchExperiment.status.in_(PREMISE_LOCK_STATES),
    )
    # 自动代理排队和构思期间还没有尝试行，前提仍须保持稳定。
    series = ResearchExperimentSeries
    targets = targets.union(select(series.target_node_id).where(
        series.branch_id == branch_id,
        series.auto_loop_config["enabled"].as_boolean().is_(True),
    ))
    for target in session.scalars(targets):
        if any(node_id == identifier for node_id, *_ in premise_chain(original, target)):
            raise ResearchConflict("experiment_premise_locked", "节点存在在途实验或自动迭代，请等待完成或先停止。")


def _freeze_map(session, nodes):
    content = {"schema_version": 1, "nodes": nodes}
    identity = fingerprint(content)
    session.execute(insert(ResearchMap).values(id=identity, content=content).on_conflict_do_nothing())
    return identity


def record_ruled_out(session, task, branch, row, reason=None) -> ResearchRevision:
    """在实验动作的控制事务中追加教训。回执与末尾会话事件由调用方统一写入。"""
    require_writable_branch(branch)
    if task.status != "open" or branch.pending_delivery_id:
        raise ResearchConflict("map_unavailable", "当前研发状态暂不能修改研究地图。")
    if (branch.task_id != task.id or row.branch_id != branch.id or not row.series_id
            or row.verdict not in {"discard", "crash"}):
        raise ResearchConflict("experiment_not_ruled_out", "仅可记录当前分支中已舍弃或报错的实验。")
    head = _fixed(session, branch, branch.head_revision_id)
    nodes = deepcopy(load(session, head))
    if compute_ancestor_digest(nodes, row.target_node_id) != row.ancestor_digest:
        raise ResearchConflict("experiment_premise_changed", "目标节点前提已变化，请核对后手动补充教训。")
    node = nodes[row.target_node_id]
    label = "舍弃" if row.verdict == "discard" else "报错"
    fallback = "未提升基线或未满足约束" if row.verdict == "discard" else "本轮运行失败"
    text = " ".join((reason or row.reason or fallback).split())[:300]
    lesson = f"实验第 {row.iteration_no} 轮（{label}，{row.id[:8]}）：{text}"
    prior = node.get("ruled_out", "")
    combined = f"{prior}\n{lesson}" if prior else lesson
    if len(combined) > 2000:
        raise ResearchConflict("experiment_ruled_out_full", "追加后超过 2000 字，请先精简该节点的踩坑记录。")
    node["ruled_out"] = combined
    # 仅替换地图指针，保留原有摘录、采纳记录与并行实验收录的引用。
    state = {**head.state, "map_ref": _freeze_map(session, nodes)}
    return _append(session, branch, state, parent=head, reason=lesson, origin="experiment_ruled_out")


def _write(session, task, branch, head, nodes, reason, *, actor, origin, adoption=None, run_change=None, plan_meta=None):
    identity = _freeze_map(session, nodes)
    references = sorted({identifier for node in nodes.values() for identifier in node["evidence_ids"]})
    preserved = [ref for ref in head.state.get("provenance_refs", []) if ref.get("kind") != "map_evidence"]
    state = {
        **head.state, "map_ref": identity, "provenance_refs": [
            *preserved, *({"kind": "map_evidence", **evidence.projection(session, identifier)} for identifier in references),
        ],
    }
    if plan_meta is not None:
        state["plan_meta"] = plan_meta
    if (topic_id := state.get("current_topic_node_id")) and not researchable_node(nodes, topic_id):
        state["current_topic_node_id"] = None
    records = {key: entry for key, entry in state.get("node_adoptions", {}).items() if key in nodes}
    if adoption:
        state["adopted_from"] = adoption
        if adoption.get("node_id"):
            records[adoption.get("target_node_id", adoption["node_id"])] = adoption
    if records or "node_adoptions" in state:
        state["node_adoptions"] = records
    new = _append(
        session, branch, state, parent=head, reason=reason, origin=origin, actor=actor, run_change=run_change,
    )
    from knowledgeops_agent.research.service import notify_revision

    if head.state.get("map_ref") != identity:
        from knowledgeops_agent.research import autopilot

        if ap := autopilot.current(session, branch.id):
            autopilot.progress(ap)
    notify_revision(session, task, branch, new, run_id=(run_change or {}).get("run_id"))
    return {"task": task_view(task, new, branch), "map": _map_view(session, new, nodes)}


def apply(session, task, branch, operation, reason, *, actor, run_id=None, origin="map_edit"):
    head = _fixed(session, branch, branch.head_revision_id)
    original = load(session, head)
    nodes = deepcopy(original)
    if operation.action == "remove":
        identifier = operation.node_id
        if identifier not in nodes:
            raise KeyError("没有找到该研究主题。")
        node = nodes.pop(identifier)
    else:
        node = operation.node.model_dump()
        identifier = node["id"] or new_id()
        if node["id"] and identifier not in nodes:
            raise KeyError("没有找到该研究主题。")
        prior = nodes.get(identifier)
        if prior is not None and "ruled_out" not in operation.node.model_fields_set:
            node["ruled_out"] = prior.get("ruled_out", "")
        node["id"] = identifier
        previous = (prior or {}).get("evidence_ids", [])
        requested = node["evidence_ids"] if "evidence_ids" in operation.node.model_fields_set else previous
        node["evidence_ids"] = evidence.compatible_refs(session, requested, branch, previous)
        nodes[identifier] = node
    if actor != "user" and identifier in head.state.get("plan_meta", {}).get(
        "required_node_ids", []
    ):
        if identifier not in nodes or any(
            nodes[identifier].get(k) != original[identifier].get(k)
            for k in ("question", "criteria", "required", "parent_id")
        ):
            raise ValueError("修改或移除计划必答议题须先提交修订提案。")
    _guard_experiment_premises(session, branch.id, original, identifier, nodes.get(identifier))
    _validate(nodes, identifier)
    action = "移除" if operation.action == "remove" else "保存"
    reason = reason or f"{action}研究主题：{node['question']}"
    run_change = {"run_id": run_id, "node_id": identifier, "action": operation.action,
                  "question": node["question"], "status": node["status"]} if run_id else None
    return _write(session, task, branch, head, nodes, reason, actor=actor, origin=origin, run_change=run_change)


def edit(sessions, task_id, body):
    key = "research:map:" + fingerprint([task_id, body.operation_id])
    payload = body.model_dump(exclude={"operation_id"})
    if payload.get("branch_id") is None:
        payload.pop("branch_id", None)
    if body.operation.action == "save" and "ruled_out" not in body.operation.node.model_fields_set:
        payload["operation"]["node"].pop("ruled_out")
    request_hash = fingerprint(payload)
    with sessions.begin() as session:
        lock_control(session)
        prior = _read_receipt(session, key, request_hash)
        if prior is not None:
            return prior
        task, branch = for_task(session, task_id, body.branch_id)
        _check_head(task, branch, body)
        result = apply(session, task, branch, body.operation, body.reason, actor="user")
        return _save_receipt(session, key, request_hash, result)


def _differences(before, after):
    if before is None:
        return ["added"]
    if after is None:
        return ["removed"]
    categories = (
        ("moved", ("parent_id",)), ("conclusion", ("conclusion", "reason")),
        ("status", ("status",)), ("evidence", ("evidence_ids",)),
        ("ruled_out", ("ruled_out",)),
        ("description", ("question", "criteria", "details", "required", "related")),
    )
    defaults = {"question": "", "criteria": "", "details": "", "reason": "", "conclusion": "",
                "required": True, "related": [], "ruled_out": "", "evidence_ids": [], "status": "open"}
    return [label for label, fields in categories
            if any(before.get(field, defaults.get(field)) != after.get(field, defaults.get(field)) for field in fields)]


def compare(sessions, task_id, before, after):
    with sessions() as session:
        revision = session.get(ResearchRevision, before)
        if revision is None:
            raise KeyError("没有找到该研发的固定研究版本。")
        _, branch = for_task(session, task_id, revision.branch_id)
        older = _map_view(session, _fixed(session, branch, before))
        newer = _map_view(session, _fixed(session, branch, after))
        return diff_maps(older, newer)


def diff_maps(older, newer):
    a, b = ({node["id"]: node for node in side["nodes"]} for side in (older, newer))
    changes = [{"id": identifier, "types": kinds}
               for identifier in sorted(a.keys() | b.keys())
               if (kinds := _differences(a.get(identifier), b.get(identifier)))]
    return {"before": older, "after": newer, "changes": changes}


def _common_parent(old, source_nodes, target_nodes):
    parent = old.get("parent_id")
    visited = {old["id"]}
    while parent and parent not in visited:
        if parent in target_nodes:
            return parent
        visited.add(parent)
        parent = source_nodes.get(parent, {}).get("parent_id")
    return None


def _adoption(session, task, branch, body, *, from_commit, persist=False):
    _check_head(task, branch, body)
    commit = None
    if from_commit:
        from knowledgeops_agent.research.commits import _commit

        commit = _commit(session, task, body.source_commit_id)
        source = session.get(ResearchRevision, commit.revision_id)
    else:
        source = _fixed(session, branch, body.source_revision_id)
    target = _fixed(session, branch, branch.head_revision_id)
    if target.id == source.id:
        raise ValueError("请选择目标分支当前进展以外的固定版本。")
    target_nodes = load(session, target)
    nodes = deepcopy(target_nodes)
    source_nodes = load(session, source)
    old = source_nodes.get(body.node_id)
    current = nodes.get(body.node_id)
    if not old or (current is None and commit is None):
        raise ValueError("所选版本未包含可采纳的主题。")
    cloning = from_commit and body.mode == "clone_as_new"
    if not cloning and current is not None and not old["conclusion"]:
        raise ValueError("历史节点没有可以采纳的结论。")
    if cloning and len(nodes) >= MAX_NODES:
        raise ResearchConflict("map_capacity", f"当前地图最多保存 {MAX_NODES} 个节点。")
    written_node_id = (new_id() if persist else "") if cloning else body.node_id
    if cloning or current is None:
        parent = (_common_parent(old, source_nodes, target_nodes)
                  if cloning and body.parent_strategy == "common_ancestor" else body.target_parent_id)
        if parent is not None and parent not in nodes:
            raise ValueError("请在目标分支选择有效的上级主题。")
        restored = {**old, "id": written_node_id, "parent_id": parent, "related": [], "status": "needs_review",
                    "ruled_out": old.get("ruled_out", "")}
    else:
        restored = {**current, **{key: old[key] for key in ("conclusion", "reason", "evidence_ids")},
                    "status": "needs_review", "ruled_out": old.get("ruled_out", "")}
    reviewed = evidence.views(session, old["evidence_ids"], task_id=task.id)
    nodes[written_node_id] = restored
    _validate(nodes, written_node_id)
    digest = [source.id, target.id, task.control_version, restored]
    proposal = {
        "source_revision_id": source.id, "target_revision_id": target.id, "node_id": body.node_id,
        "before": current, "after": restored, "evidence": reviewed,
    }
    origin = {"research_revision_id": source.id}
    if commit:
        reopened = [{"id": key, "question": child["question"]} for key, child in nodes.items()
                    if key != written_node_id and key in target_nodes and child["status"] != target_nodes[key]["status"]]
        parent = restored["parent_id"]
        digest = [
            body.mode, source.id, target.id, task.control_version, body.node_id, parent,
            {key: value for key, value in restored.items() if key != "id"}, commit.id, branch.id, reopened,
            body.parent_strategy, body.target_parent_id,
        ]
        origin.update(research_commit_id=commit.id, node_id=body.node_id, target_node_id=written_node_id, mode=body.mode)

        proposal.update(
            source_commit_id=commit.id, source_commit_message=commit.message,
            target_branch_id=branch.id, target_branch_name=branch.name, target_revision_number=target.number,
            target_parent_title=nodes.get(parent, {}).get("question"),
            mode=body.mode, resolved_parent_id=parent, resolved_parent_question=nodes.get(parent, {}).get("question"),
            existing_target_node=current,
            reopened_ancestors=reopened,
            omitted_relations=[{**relation, "question": source_nodes[relation["target_id"]]["question"]}
                               for relation in old["related"] if relation["target_id"] in source_nodes] if cloning or current is None else [],
        )
    return nodes, {**proposal, "preview_hash": fingerprint(digest)}, origin


def preview(sessions, task_id, body, *, from_commit=False):
    with sessions() as session:
        branch_id = body.target_branch_id if from_commit else body.branch_id
        task, branch = for_task(session, task_id, branch_id)
        _, proposal, _ = _adoption(session, task, branch, body, from_commit=from_commit)
        return proposal


def adopt(sessions, task_id, body, *, from_commit=False):
    key = ("research:commit-adopt:" if from_commit else "research:adopt:") + fingerprint([task_id, body.operation_id])
    payload = body.model_dump(exclude={"operation_id"})
    if not from_commit and payload.get("branch_id") is None:
        payload.pop("branch_id", None)
    if from_commit and body.mode == "replace" and body.parent_strategy == "common_ancestor":
        del payload["mode"], payload["parent_strategy"]
    request_hash = fingerprint(payload)
    with sessions.begin() as session:
        lock_control(session)
        prior = _read_receipt(session, key, request_hash)
        if prior is not None:
            return prior
        branch_id = body.target_branch_id if from_commit else body.branch_id
        task, branch = for_task(session, task_id, branch_id)
        nodes, proposal, origin = _adoption(session, task, branch, body, from_commit=from_commit, persist=True)
        if proposal["preview_hash"] != body.preview_hash:
            raise ResearchConflict("adoption_conflict", "预览已变化，请复核后再次确认。")
        head = _fixed(session, branch, branch.head_revision_id)
        result = _write(session, task, branch, head, nodes, body.reason, actor="user", origin="map_adopt",
                        adoption=origin)
        if from_commit:
            result.update(adopted_node_id=origin["target_node_id"], mode=body.mode)
        return _save_receipt(session, key, request_hash, result)
