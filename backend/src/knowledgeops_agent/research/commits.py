"""用户建立正式提交，分支从固定提交继承。自动修订仍是工作进展。"""

from collections import defaultdict

from sqlalchemy import and_, delete, literal, or_, select, update
from sqlalchemy.orm import aliased, defer

from knowledgeops_agent.app.conversations import fingerprint
from knowledgeops_agent.app.runs.children import HUMAN_WAIT, OPEN
from knowledgeops_agent.app.runs.control import lock_control
from knowledgeops_agent.persistence.models import (
    OperationReceipt,
    ResearchBranch,
    ResearchCommit,
    ResearchDelivery,
    ResearchExperiment,
    ResearchExperimentSeries,
    ResearchRevision,
    ResearchTask,
    Run,
    new_id,
    utcnow,
)
from knowledgeops_agent.research import branch_conversations, maps
from knowledgeops_agent.research import experiments as experiment_service
from knowledgeops_agent.research.docs import DEFAULT_RESEARCH_RULES_MD
from knowledgeops_agent.research.service import (
    ResearchConflict,
    _append,
    _conversation,
    _read_receipt,
    _save_receipt,
    require_writable_branch,
    revision_view,
    task_view,
)


def _task(session, task_id):
    task = session.get(ResearchTask, task_id)
    if not task or task.deleted_at is not None:
        raise KeyError("没有找到该研发任务。")
    return task


def _branch(session, task, branch_id):
    branch = session.get(ResearchBranch, branch_id)
    if not branch or branch.task_id != task.id:
        raise KeyError("没有找到该任务的研发分支。")
    return branch


def _commit(session, task, identity, branch_id=None):
    row = session.get(ResearchCommit, identity)
    if not row or (branch_id and row.branch_id != branch_id):
        raise KeyError("没有找到该研发提交。")
    _branch(session, task, row.branch_id)
    return row


def _latest(session, branch):
    return session.scalar(select(ResearchCommit).where(ResearchCommit.branch_id == branch.id)
                          .order_by(ResearchCommit.number.desc()).limit(1))


def _fork_source(session, branch):
    if not branch.fork_commit_id:
        return None
    source = session.get(ResearchCommit, branch.fork_commit_id)
    source_branch = session.get(ResearchBranch, source.branch_id)
    return {"branch_name": source_branch.name, "commit_id": source.id, "short_hash": source.snapshot_hash[:7]}


def _summaries(session, branches):
    """一次读取各分支的快照索引和验收标签，详情正文按需读取。"""
    branch_ids = [branch.id for branch in branches]
    rows = list(session.scalars(
        select(ResearchCommit).options(defer(ResearchCommit.snapshot))
        .where(ResearchCommit.branch_id.in_(branch_ids))
        .order_by(ResearchCommit.branch_id, ResearchCommit.number.desc())
    ))
    latest_for_revision = {}
    for row in rows:
        latest_for_revision.setdefault((row.branch_id, row.revision_id), row.id)
    tags = defaultdict(list)
    for delivery_id, branch_id, revision_id, title, commit_id in session.execute(
        select(
            ResearchDelivery.id, ResearchDelivery.branch_id, ResearchDelivery.source_revision_id,
            ResearchDelivery.content["title"].as_string(), OperationReceipt.result["commit_id"].as_string(),
        ).outerjoin(OperationReceipt, OperationReceipt.operation_key == (
            literal("research:delivery-acceptance:") + ResearchDelivery.id
        )).where(ResearchDelivery.branch_id.in_(branch_ids), ResearchDelivery.status == "accepted")
        .order_by(ResearchDelivery.created_at, ResearchDelivery.id)
    ):
        # 历史成果可能缺少回执；同修订只选最新匹配的快照，避免重复展示标签。
        commit_id = commit_id or latest_for_revision.get((branch_id, revision_id))
        if commit_id:
            tags[commit_id].append({"id": delivery_id, "title": title})
    fork_sources = {branch.id: _fork_source(session, branch) for branch in branches}
    summaries = defaultdict(list)
    for row in rows:
        summaries[row.branch_id].append(_summary(row, fork_sources[row.branch_id], tags[row.id]))
    return summaries


def _branch_view(session, branch, commits=None):
    commits = _summaries(session, [branch])[branch.id] if commits is None else commits
    latest = commits[0] if commits else None
    return {
        "id": branch.id, "name": branch.name, "fork_commit_id": branch.fork_commit_id,
        "latest_commit_id": latest["id"] if latest else None,
        "short_hash": latest["short_hash"] if latest else None,
        "fork_source": latest["fork_source"] if latest else _fork_source(session, branch),
        "accepted_delivery_ids": latest["accepted_delivery_ids"] if latest else [],
        "commits": commits,
        "archived_at": branch.archived_at.isoformat() if branch.archived_at else None,
        "head": revision_view(session.get(ResearchRevision, branch.head_revision_id)),
        **branch_conversations.branch_view(session, branch),
    }


def branches(sessions, task_id):
    with sessions() as session:
        task = _task(session, task_id)
        rows = list(session.scalars(select(ResearchBranch).where(ResearchBranch.task_id == task.id)
                    .order_by((ResearchBranch.id != task.main_branch_id), ResearchBranch.name, ResearchBranch.id)))
        summaries = _summaries(session, rows)
        return {"main_branch_id": task.main_branch_id, "control_version": task.control_version,
                "items": [_branch_view(session, row, summaries[row.id]) for row in rows]}


def _branch_runs(task_id, branch_id=None):
    root = aliased(Run)
    binding = root.input_data["research"]
    query = select(Run.id).join(root, Run.root_id == root.id).where(binding["task_id"].as_string() == task_id)
    if branch_id is not None:
        query = query.where(binding["branch_id"].as_string() == branch_id)
    return query


def unsettled_run():
    return or_(Run.status.in_(OPEN), and_(Run.status == "interrupted", Run.outcome["kind"].astext.in_(HUMAN_WAIT)))


def _unsettled(session, task_id, branch_id=None):
    return session.scalar(_branch_runs(task_id, branch_id).where(unsettled_run()).limit(1))


def require_fresh_fork(session, task, branch, head):
    if (not branch.fork_commit_id or branch.id == task.writing_branch_id or head.origin != "fork"
            or session.scalar(_branch_runs(task.id, branch.id).limit(1))):
        raise ResearchConflict("branch_not_new", "请从要继承的固定提交创建一个新分支。")


def _protect_writing_branch(task, branch, message):
    # 保持原有拒绝优先级：待验收写分支不能因存在待处理成果而被误报为普通繁忙分支。
    if branch.id == task.writing_branch_id and (
        task.status not in {"completed", "closed"} or branch.id == task.main_branch_id
    ):
        raise ResearchConflict("branch_in_use", message)


def _release_terminal_writing_branch(session, task, branch) -> set[str]:
    """持有控制锁且所有依赖校验通过后，原子释放终态任务的非 main 写入口。"""
    from knowledgeops_agent.persistence.models import Conversation

    if branch.id != task.writing_branch_id:
        return set()
    _protect_writing_branch(task, branch, "请先切换写入分支。")
    main = session.get(ResearchBranch, task.main_branch_id)
    if main is None or main.task_id != task.id or main.archived_at is not None:
        raise ResearchConflict("branch_in_use", "主分支 main 当前已归档，请先恢复 main 分支后再操作。")
    old_home = task.home_conversation_id
    link = branch_conversations.active_for(session, main.id)
    home = session.get(Conversation, link.conversation_id) if link and link.research_task_id == task.id else None
    task.home_conversation_id = (
        home.id if home and home.deletion_state == "active" and home.archived_at is None else None
    )
    task.write_branch_id = None
    task.write_version += 1
    task.control_version += 1
    session.flush()  # 删除分支行之前先释放写分支外键。
    return {old_home, task.home_conversation_id} - {None}


def _notify_writer_released(session, task, affected):
    from knowledgeops_agent.app.runs.conversation_events import append_conversation_event

    if not affected:
        return
    main = session.get(ResearchBranch, task.main_branch_id)
    for cid in sorted(affected):
        append_conversation_event(session, cid, "research_state_changed", {
            "task_id": task.id, "branch_id": main.id, "revision_id": main.head_revision_id,
        }, bridge=session.info.get("conversation_event_bridge"))


def delete_branch(sessions, task_id, branch_id, body):
    """先核验回执与完整依赖，再在同一控制事务内拆除分支私有记录。"""
    key = "research:delete-branch:" + fingerprint([task_id, branch_id, body.operation_id])
    request_hash = fingerprint(body.expected_revision_id)
    with sessions.begin() as session:
        lock_control(session)
        prior = _read_receipt(session, key, request_hash)
        if prior is not None:
            return prior
        task = _task(session, task_id)
        branch = _branch(session, task, branch_id)
        if branch_id == task.main_branch_id:
            raise ResearchConflict("main_branch_delete_forbidden", "主分支 main 不允许删除。")
        from knowledgeops_agent.research.autopilot import retire_branch

        retire_branch(session, branch_id)
        _protect_writing_branch(task, branch, "当前写入分支不允许删除，请先切换写入分支。")
        commits = select(ResearchCommit.id).where(ResearchCommit.branch_id == branch_id)
        child = select(ResearchBranch.id).where(
            ResearchBranch.id != branch_id, ResearchBranch.fork_commit_id.in_(commits))
        downstream = select(ResearchCommit.id).where(
            ResearchCommit.branch_id != branch_id, ResearchCommit.parent_commit_id.in_(commits))
        if session.scalar(child) or session.scalar(downstream):
            raise ResearchConflict("branch_has_children", "该分支存在下游分叉子分支，请先删除子分支。")
        if (branch.pending_delivery_id or _unsettled(session, task_id, branch_id)
                or experiment_service.blockers(session, branch_id, include_approved=True)
                or session.scalar(select(ResearchDelivery.id).where(
                    ResearchDelivery.branch_id == branch_id,
                    ResearchDelivery.status.in_(("finalizing", "blocked", "submitted")),
                ))):
            raise ResearchConflict("branch_busy", "该分支仍有运行、已批准或在途实验，或未终结成果，请处理后再删除。")
        if session.scalar(select(ResearchDelivery.id).where(
                ResearchDelivery.branch_id == branch_id, ResearchDelivery.status == "accepted")):
            raise ResearchConflict("branch_has_accepted_delivery", "该分支包含已验收的研发成果，不允许删除。")
        if branch.head_revision_id != body.expected_revision_id:
            raise ResearchConflict("branch_conflict", "该分支进展已变化，请刷新确认后再删除。", task=task, branch=branch)

        affected = _release_terminal_writing_branch(session, task, branch)
        session.execute(update(ResearchExperimentSeries).where(
            ResearchExperimentSeries.branch_id == branch_id).values(baseline_experiment_id=None))
        experiments = select(ResearchExperiment.id).where(ResearchExperiment.branch_id == branch_id)
        # 兼顾旧版跨分支的复现来源。分开释放两个引用，不能顺手抹掉存活分支的另一条来源。
        for field in (ResearchExperiment.reproduced_from, ResearchExperiment.parent_experiment_id):
            session.execute(update(ResearchExperiment).where(
                or_(ResearchExperiment.branch_id == branch_id, field.in_(experiments)),
            ).values({field: None}))
        session.flush()
        session.execute(delete(ResearchExperiment).where(ResearchExperiment.branch_id == branch_id))
        from knowledgeops_agent.coding_bridge import relay, state

        for sid in session.scalars(select(ResearchExperimentSeries.id).where(
            ResearchExperimentSeries.branch_id == branch_id
        )):
            relay.cleanup(session, sid)
        session.execute(delete(state.D).where(state.D.branch_id == branch_id))
        session.execute(delete(ResearchExperimentSeries).where(ResearchExperimentSeries.branch_id == branch_id))
        # 实验受管文件仅在该事务成功后由安装日志回收器复核引用并按哈希回收。
        branch.pending_delivery_id = branch.fork_commit_id = None
        session.flush()
        session.execute(delete(ResearchDelivery).where(ResearchDelivery.branch_id == branch_id))
        session.execute(update(ResearchCommit).where(ResearchCommit.branch_id == branch_id).values(parent_commit_id=None))
        session.flush()
        session.execute(delete(ResearchCommit).where(ResearchCommit.branch_id == branch_id))
        # ck_research_revision_parent 禁止后续修订清空父指针。父子受同分支复合外键约束，
        # 一条 DELETE 整链移除，语句结束时无悬挂父引用。head 外键在提交时检查。
        # 分支级联仅移除会话关联，保留聊天与共享资产。
        session.execute(delete(ResearchRevision).where(ResearchRevision.branch_id == branch_id))
        session.delete(branch)
        session.flush()
        result = _save_receipt(session, key, request_hash, {"id": branch_id, "deleted": True, "task_id": task.id})
        _notify_writer_released(session, task, affected)
        return result


def archive(sessions, task_id, branch_id, body):
    key = "research:archive-branch:" + fingerprint([task_id, branch_id, body.operation_id])
    request_hash = fingerprint(body.expected_revision_id)
    with sessions.begin() as session:
        lock_control(session)
        prior = _read_receipt(session, key, request_hash)
        if prior is not None:
            return prior
        task = _task(session, task_id)
        branch = _branch(session, task, branch_id)
        if branch.head_revision_id != body.expected_revision_id:
            raise ResearchConflict("branch_conflict", "该分支进展已变化，请重新核对后归档。", task=task, branch=branch)
        from knowledgeops_agent.research.autopilot import retire_branch

        retire_branch(session, branch_id)
        _protect_writing_branch(task, branch, "该分支用于后续会话写入，请先切换写入分支。")
        if branch.pending_delivery_id or _unsettled(session, task_id, branch.id) or experiment_service.blockers(session, branch.id):
            raise ResearchConflict("branch_busy", "该分支仍有运行、实验或成果在收尾，请处理后再归档。")
        affected = _release_terminal_writing_branch(session, task, branch)
        if branch.archived_at is None:
            branch.archived_at = utcnow()
            experiment_service.cancel_branch(session, branch.id, "研发分支已归档。")
        result = _save_receipt(session, key, request_hash, _branch_view(session, branch))
        _notify_writer_released(session, task, affected)
        return result


def unarchive(sessions, task_id, branch_id, body):
    """解除分支归档：仅清空 archived_at，不复活旧授权/旧实验，也不自动切换写入分支。"""
    key = "research:unarchive-branch:" + fingerprint([task_id, branch_id, body.operation_id])
    request_hash = fingerprint(body.expected_revision_id)
    with sessions.begin() as session:
        lock_control(session)
        prior = _read_receipt(session, key, request_hash)
        if prior is not None:
            return prior
        task = _task(session, task_id)
        branch = _branch(session, task, branch_id)
        if branch.head_revision_id != body.expected_revision_id:
            raise ResearchConflict("branch_conflict", "该分支进展已变化，请重新核对后恢复。", task=task, branch=branch)
        if branch.archived_at is not None:
            branch.archived_at = None
        return _save_receipt(session, key, request_hash, _branch_view(session, branch))


def rename(sessions, task_id, branch_id, body):
    """重命名非 main 未归档分支；不递增 control_version，避免误杀同任务在途 Run。"""
    key = "research:rename-branch:" + fingerprint([task_id, branch_id, body.operation_id])
    request_hash = fingerprint(body.name)
    with sessions.begin() as session:
        lock_control(session)
        prior = _read_receipt(session, key, request_hash)
        if prior is not None:
            return prior
        task = _task(session, task_id)
        branch = _branch(session, task, branch_id)
        if task.status != "open":
            raise ResearchConflict("task_unavailable", "当前任务状态不允许重命名分支。", task=task, branch=branch)
        if branch.id == task.main_branch_id:
            raise ResearchConflict("main_branch_rename_forbidden", "主分支 main 不允许重命名。", task=task, branch=branch)
        if branch.archived_at is not None:
            raise ResearchConflict("branch_archived", "已归档分支不允许重命名。", task=task, branch=branch)
        conflict = session.scalar(select(ResearchBranch.id).where(
            ResearchBranch.task_id == task.id,
            ResearchBranch.id != branch.id,
            ResearchBranch.name == body.name,
        ))
        if conflict is not None:
            raise ResearchConflict("branch_name_conflict", "同任务下已存在同名分支。", task=task, branch=branch)
        branch.name = body.name
        session.flush()
        return _save_receipt(session, key, request_hash, _branch_view(session, branch))


def restart(sessions, task_id, branch_id, body):
    key = "research:restart-branch:" + fingerprint([task_id, branch_id, body.operation_id])
    request_hash = fingerprint(body.expected_control_version)
    with sessions.begin() as session:
        lock_control(session)
        prior = _read_receipt(session, key, request_hash)
        if prior is not None:
            return prior
        task = _task(session, task_id)
        branch = _branch(session, task, branch_id)
        require_writable_branch(branch)
        if task.control_version != body.expected_control_version:
            raise ResearchConflict("control_conflict", "任务状态已变化，请重新核对后开始。", task=task, branch=branch)
        if task.status not in {"closed", "completed"} or not task.home_conversation_id:
            raise ResearchConflict("task_unavailable", "请从保有原会话的已取消或已验收任务开始新一轮。")
        _conversation(session, task.home_conversation_id)
        head = session.get(ResearchRevision, branch.head_revision_id)
        require_fresh_fork(session, task, branch, head)
        if _unsettled(session, task.id):
            raise ResearchConflict("branch_busy", "上一轮运行仍在收尾，请等待停止后再开始。")
        # 重开将改变任务的工作范围，旧分支仍存的许可也不得跨控制版本续用。
        conversation = branch_conversations.create_clean(session, task, branch)
        branch_conversations.set_entry(session, task, branch, conversation)
        task.status = "open"
        return _save_receipt(session, key, request_hash, task_view(task, head, branch))


def _pointers(items):
    """只允许冻结来源和不可变文件地址；不复制输入内文、运行日志或预览数据。"""
    keys = ("name", "kind", "ref_id", "version_id", "storage_key", "sha256", "bytes", "mime_type", "visibility")
    return [{k: item[k] for k in keys if k in item} for item in items]


def _series_snapshot(row):
    return {
        **({"verifier_commit_sha": row.verifier_commit_sha} if row.verifier_commit_sha else {}),
        **({"code_repo_initialized_at": row.code_repo_initialized_at.isoformat()}
           if row.code_repo_initialized_at else {}),
        "id": row.id,
        "branch_id": row.branch_id,
        "target_node_id": row.target_node_id,
        **(
            {"runtime_profile": row.runtime_profile}
            if row.runtime_profile and row.runtime_profile != "cpu-lite"
            else {}
        ),
        **(
            {"verifier_mode": row.verifier_mode}
            if row.verifier_mode and row.verifier_mode != "cpu-lite"
            else {}
        ),
        **({"asset_mounts": row.asset_mounts} if row.asset_mounts else {}),
        # 0074 快照不含此键；仅在真正填写设计后才产生工作区差异。
        **({"design_plan": row.design_plan} if row.design_plan is not None else {}),
        "title": row.title,
        "status": row.status,
        "runner_kind": row.runner_kind,
        "verifier_key": row.verifier_key,
        "verifier_sha256": row.verifier_sha256,
        "input_manifest": _pointers(row.input_manifest),
        "timeout_seconds": row.timeout_seconds,
        "metric_spec": {
            key: row.metric_spec[key]
            for key in ("primary_metric", "direction", "constraints", "seed")
            if key in row.metric_spec
        },
        "baseline_experiment_id": row.baseline_experiment_id,
        "created_at": row.created_at.isoformat(),
        "locked_at": row.locked_at.isoformat() if row.locked_at else None,
    }


def _legacy_snapshot(item):
    """读旧提交不改原文，生成新提交（包括从旧提交分叉）时去掉脚本、数据集和原始回执。"""
    spec = item.get("specification") or {}
    return {
        **{k: item.get(k) for k in (
            "id", "branch_id", "research_revision_id", "status", "evidence_id", "reproduced_from", "created_at",
        )},
        "legacy": True, "series_id": None, "specification": {"question": spec.get("question", "历史实验")},
        "script_sha256": item.get("script_sha256") or spec.get("script_sha256"),
        "input_sha256": item.get("input_sha256") or spec.get("input_sha256"),
        "reason": (item.get("reason") or "")[:500] or None,
        "evidence": [{"evidence_id": ref["evidence_id"]} for ref in item.get("evidence", [])],
    }


def _experiment_snapshot(row, title):
    spec = row.specification
    common = {
        "id": row.id, "branch_id": row.branch_id, "research_revision_id": row.source_revision_id,
        "status": row.status, "reason": (row.reason or "")[:500] or None,
        "evidence_id": row.evidence_id, "reproduced_from": row.reproduced_from,
        "evidence": [{"evidence_id": identity} for identity in spec.get("evidence_ids", [])],
        "created_at": row.created_at.isoformat(),
    }
    if row.series_id is None:
        return _legacy_snapshot({**common, "specification": spec})
    # 保留旧提交浏览器使用的 specification.question。运行授权和完整回执仅归原分支。
    return {
        **common, "legacy": False, "specification": {"question": spec.get("question") or title},
        "series_id": row.series_id, "target_node_id": row.target_node_id,
        **({"code_source": row.code_source, "code_commit_sha": row.code_commit_sha,
            "coding_delegation_id": row.coding_delegation_id, "coding_agent_label": row.coding_agent_label}
           if row.code_source == "git_commit" else {}),
        "iteration_no": row.iteration_no, "parent_experiment_id": row.parent_experiment_id,
        "script_key": row.script_key, "script_sha256": row.script_sha256,
        "verdict": row.verdict, "exit_code": row.exit_code, "duration_ms": row.duration_ms,
        "metrics": None if row.metrics is None else {
            k: row.metrics[k] for k in (
                "primary_value", "delta_vs_baseline", "values", "constraints_passed", "failed_constraints",
            ) if k in row.metrics
        },
        "artifacts": _pointers(row.artifacts),
    }


def _asset_snapshot(session, branch, revision):
    """把实验及交付的可变状态按确切时点复制，原授权仅保存在原分支。"""
    inherited = session.get(ResearchCommit, branch.fork_commit_id) if branch.fork_commit_id else None
    base = inherited.snapshot if inherited else {}
    series = list(base.get("experiment_series", []))
    series.extend(_series_snapshot(row) for row in session.scalars(
        select(ResearchExperimentSeries).where(ResearchExperimentSeries.branch_id == branch.id)
        .order_by(ResearchExperimentSeries.created_at, ResearchExperimentSeries.id)
    ))
    titles = {item["id"]: item["title"] for item in series}
    experiments = [item if item.get("series_id") else _legacy_snapshot(item)
                   for item in base.get("experiments", [])]
    for row in session.scalars(
        select(ResearchExperiment).options(defer(ResearchExperiment.receipt))
        .where(ResearchExperiment.branch_id == branch.id)
        .order_by(ResearchExperiment.created_at, ResearchExperiment.id)
    ):
        experiments.append(_experiment_snapshot(row, titles.get(row.series_id, "实验运行")))
    deliveries = list(base.get("deliveries", []))
    for row in session.scalars(select(ResearchDelivery).where(ResearchDelivery.branch_id == branch.id)
                               .order_by(ResearchDelivery.created_at, ResearchDelivery.id)):
        deliveries.append({
            "id": row.id, "branch_id": row.branch_id, "research_revision_id": row.source_revision_id,
            "content": row.content, "status": row.status, "review_reason": row.review_reason,
            "evidence": [{"evidence_id": identity} for identity in row.content.get("evidence_ids", [])],
            "created_at": row.created_at.isoformat(),
        })
    known = {item["knowledge_version_id"]: item for item in base.get("knowledge_refs", [])}
    return {"material_refs": revision.state.get("material_refs", []), "knowledge_refs": list(known.values()),
            "experiment_series": series, "experiments": experiments, "deliveries": deliveries}


def _snapshot_view(session, revision, assets):
    return {"revision": revision_view(revision), "map": maps._map_view(session, revision), **assets}


def _summary(row, fork_source, accepted_deliveries):
    return {"id": row.id, "branch_id": row.branch_id, "revision_id": row.revision_id,
            "parent_commit_id": row.parent_commit_id, "number": row.number, "message": row.message,
            "created_at": row.created_at.isoformat(), "short_hash": row.snapshot_hash[:7],
            "fork_source": fork_source, "accepted_delivery_ids": [item["id"] for item in accepted_deliveries],
            "accepted_deliveries": accepted_deliveries}


def _view(session, row):
    branch = session.get(ResearchBranch, row.branch_id)
    summary = next(item for item in _summaries(session, [branch])[branch.id] if item["id"] == row.id)
    revision = session.get(ResearchRevision, row.revision_id)
    return {**summary, "snapshot_hash": row.snapshot_hash,
            "snapshot": _snapshot_view(session, revision, row.snapshot)}


def _preview(session, task, branch):
    revision = session.get(ResearchRevision, branch.head_revision_id)
    last = _latest(session, branch)
    parent = last.id if last else branch.fork_commit_id
    assets = _asset_snapshot(session, branch, revision)
    digest = fingerprint([branch.id, revision.content_hash, assets, parent])
    return last, parent, revision, assets, digest


def _preview_with_handoff(session, task, branch):
    """计算提交预览，满足守卫且存在非 HANDOFF 真实变更（或首次提交）时纳入最新 HANDOFF.md。"""
    from knowledgeops_agent.research.docs import can_auto_sync_handoff, sync_handoff_md

    last, parent, revision, assets, digest = _preview(session, task, branch)
    snapshot = _snapshot_view(session, revision, assets)
    _, difference = _working_difference(session, branch, revision, snapshot, last)
    has_non_handoff = (
        last is None
        or bool(difference["map"]["changes"])
        or bool(difference["assets"])
        or any(item["field"] != "handoff_md" for item in difference["brief_diff"])
    )
    synced_handoff = None
    if has_non_handoff and can_auto_sync_handoff(session, task, branch, revision):
        candidate = sync_handoff_md(session, task, branch, revision.state)
        if candidate != (revision.state.get("handoff_md") or ""):
            synced_handoff = candidate
    if synced_handoff is not None:
        projected_snapshot = {
            **snapshot,
            "revision": {
                **snapshot["revision"],
                "state": {**revision.state, "handoff_md": synced_handoff},
            },
        }
        _, difference = _working_difference(session, branch, revision, projected_snapshot, last)
        snapshot = projected_snapshot
        preview_hash = fingerprint([digest, task.control_version, synced_handoff])
    else:
        preview_hash = fingerprint([digest, task.control_version])
    return last, parent, revision, assets, digest, snapshot, difference, preview_hash, synced_handoff


def preview(sessions, task_id, branch_id):
    with sessions.begin() as session:
        lock_control(session)
        task = _task(session, task_id)
        branch = _branch(session, task, branch_id)
        require_writable_branch(branch)
        last, parent, _, _, _, snapshot, difference, preview_hash, _ = _preview_with_handoff(session, task, branch)
        has_changes = last is None or _has_changes(difference)
        return {"parent_commit_id": parent, "preview_hash": preview_hash,
                "snapshot": snapshot, "difference": difference, "has_changes": has_changes,
                "auto_message": _auto_message(difference) if has_changes else ""}


def save(sessions, task_id, branch_id, body):
    from knowledgeops_agent.research.docs import append_metadata

    key = "research:commit:" + fingerprint([task_id, branch_id, body.operation_id])
    request_hash = fingerprint(body.model_dump(exclude={"operation_id"}))
    with sessions.begin() as session:
        lock_control(session)
        prior = _read_receipt(session, key, request_hash)
        if prior is not None:
            return prior
        task = _task(session, task_id)
        branch = _branch(session, task, branch_id)
        require_writable_branch(branch)
        last, parent, revision, assets, digest, _, difference, preview_hash, synced_handoff = _preview_with_handoff(
            session, task, branch,
        )
        if body.preview_hash != preview_hash:
            raise ResearchConflict("commit_conflict", "研究进展或资产已变化，请重新预览。", task=task, branch=branch)
        if last is not None and not _has_changes(difference):
            raise ResearchConflict("nothing_to_commit", "工作区与最新提交一致，没有可提交的新变更。")
        if synced_handoff is not None:
            revision = append_metadata(
                session, task, branch, revision, {"handoff_md": synced_handoff},
                reason="提交前自动同步 HANDOFF.md 受管区", origin="handoff_sync", actor="system",
            )
            from knowledgeops_agent.research.service import notify_revision

            notify_revision(session, task, branch, revision)
            assets = _asset_snapshot(session, branch, revision)
            digest = fingerprint([branch.id, revision.content_hash, assets, parent])
        row = _save_snapshot(session, branch, last, parent, revision, assets, digest,
                             body.message or _auto_message(difference))
        return _save_receipt(session, key, request_hash, _view(session, row))


def _save_snapshot(session, branch, last, parent, revision, assets, digest, message):
    row = ResearchCommit(id=new_id(), branch_id=branch.id, revision_id=revision.id,
                         number=last.number + 1 if last else 1, message=message,
                         parent_commit_id=parent, snapshot=assets, snapshot_hash=digest)
    session.add(row)
    session.flush()
    return row


def ensure_acceptance_commit(session, task, branch, delivery, *, message=None):
    """调用者持控制锁，先落定验收状态，再读取不可变提交所需的资产；绝不改写 handoff_md。"""
    session.flush()
    last, parent, revision, assets, digest = _preview(session, task, branch)
    if last and last.revision_id == delivery.source_revision_id:
        # 只投影本次验收标记。未收尾的成果状态或同期资产变化仍须另立里程碑。
        before = _snapshot_view(session, session.get(ResearchRevision, last.revision_id), {
            **last.snapshot,
            "deliveries": [
                {**item, "status": delivery.status, "review_reason": delivery.review_reason}
                if item["id"] == delivery.id and item["status"] == "submitted" else item
                for item in last.snapshot.get("deliveries", [])
            ],
        })
        if not _has_changes(_compare(before, _snapshot_view(session, revision, assets))):
            return last
    return _save_snapshot(
        session, branch, last, parent, revision, assets, digest,
        message or f"验收里程碑：{delivery.content['title']}",
    )


def history(sessions, task_id, branch_id):
    with sessions() as session:
        branch = _branch(session, _task(session, task_id), branch_id)
        return {"items": _summaries(session, [branch])[branch.id]}


def get(sessions, task_id, branch_id, commit_id):
    with sessions() as session:
        return _view(session, _commit(session, _task(session, task_id), commit_id, branch_id))


def fork(sessions, task_id, body):
    from knowledgeops_agent.app.conversation_management import fork_transcript
    from knowledgeops_agent.persistence.models import Conversation
    from knowledgeops_agent.research.service import _require_idle_research

    key = "research:fork:" + fingerprint([task_id, body.operation_id])
    request_hash = fingerprint(body.model_dump(exclude={"operation_id"}, exclude_defaults=True))
    with sessions.begin() as session:
        lock_control(session)
        prior = _read_receipt(session, key, request_hash)
        if prior is not None:
            return prior
        task = _task(session, task_id)
        source = _commit(session, task, body.source_commit_id)
        if session.scalar(select(ResearchBranch.id).where(ResearchBranch.task_id == task.id,
                                                           ResearchBranch.name == body.name)):
            raise ResearchConflict("branch_name_exists", "该研发分支名称已存在。")
        branch = ResearchBranch(id=new_id(), task_id=task.id, head_revision_id=new_id(),
                                fork_commit_id=source.id, name=body.name)
        session.add(branch)
        session.flush()
        initial = session.get(ResearchRevision, source.revision_id)
        _append(session, branch, initial.state, parent=None, reason=f"从提交 {source.message} 继承", origin="fork")
        conversation = None
        if body.conversation_mode != "none":
            _require_idle_research(session, task)
            if task.status not in {"open", "closed", "completed"}:
                raise ResearchConflict("task_unavailable", "当前任务状态不允许从提交开启工作分支。")
            if body.conversation_mode == "clean":
                conversation = branch_conversations.create_clean(session, task, branch)
            else:
                source_branch = _branch(session, task, source.branch_id)
                linked = branch_conversations.select_existing(session, task, source_branch)
                cloned = fork_transcript(session, linked, title=f"{task.title} · {branch.name}"[:300], allow_empty=True)
                conversation = session.get(Conversation, cloned["id"])
            branch_conversations.set_entry(session, task, branch, conversation)
            task.status = "open"
        return _save_receipt(session, key, request_hash, {
            **_branch_view(session, branch),
            "conversation": branch_conversations.summary(conversation) if conversation else None,
        })


_BRIEF_LABELS = {
    "goal": "目标", "scope": "范围", "constraints": "约束", "acceptance_criteria": "验收标准",
    "key_decisions": "关键决策", "blockers": "阻塞问题", "next_action": "下一步行动",
    "dead_ends": "已排除方向 / 踩坑记录",
}
_STAGE_FIELDS = {
    "plan_md": ("研究计划", ""),
    "plan_status": ("计划状态", "legacy"),
    "plan_meta": ("计划依据", {}),
    "plan_version": ("计划版本", 0),
    "research_rules_md": ("研发工作守则", DEFAULT_RESEARCH_RULES_MD),
    "handoff_md": ("交接文档", ""),
    "phase": ("研发阶段", "exploration"),
    "phase_pinned": ("阶段锁定", False),
    "custom_instructions": ("补充指令", ""),
    "active_capabilities": ("研发方法", []),
    "skill_names": ("补充技能", []),
    "capability_override": ("固定研发方法", None),
    "current_topic_node_id": ("当前议题", None),
}
_ASSET_FIELDS = (
    ("material_refs", "source_version_id", "materials", "项资料"),
    ("knowledge_refs", "knowledge_version_id", "knowledge", "项知识"),
    ("experiment_series", "id", "experiment_series", "组实验系列"),
    ("experiments", "id", "experiments", "项实验"),
    ("deliveries", "id", "deliveries", "项成果"),
)


def _field_changes(before, after):
    a, b = (side["revision"]["state"] for side in (before, after))
    left, right = a.get("brief", {}), b.get("brief", {})
    labels = {**_BRIEF_LABELS, **{key: key for key in sorted((left.keys() | right.keys()) - _BRIEF_LABELS.keys())}}
    fields = [(key, label, left.get(key, ""), right.get(key, "")) for key, label in labels.items()]
    fields.extend((key, label, a.get(key, default), b.get(key, default))
                  for key, (label, default) in _STAGE_FIELDS.items())
    return [{"field": key, "label": label, "before": old, "after": new}
            for key, label, old, new in fields if old != new]


def _compare(before, after):
    groups = {}
    for key, identifier, category, _ in _ASSET_FIELDS:
        changes = []
        left, right = ({item[identifier]: item for item in side.get(key, [])} for side in (before, after))
        for identity in sorted(left.keys() | right.keys()):
            a, b = left.get(identity), right.get(identity)
            # 仅旧格式与轻量格式交界时投影，避免 0074 升级本身造成伪差异。
            if key == "experiments" and a and b and bool(a.get("legacy")) != bool(b.get("legacy")):
                if not a.get("series_id") and not b.get("series_id") and _legacy_snapshot(a) == _legacy_snapshot(b):
                    continue
            if a != b:
                changes.append({"kind": key, "id": identity, "before": a, "after": b})
        groups[category] = changes
    return {
        "map": maps.diff_maps(before["map"], after["map"]),
        "brief_diff": _field_changes(before, after),
        "brief_changed": before["revision"]["state"]["brief"] != after["revision"]["state"]["brief"],
        "assets": [change for changes in groups.values() for change in changes],
        **groups,
    }


def _has_changes(difference):
    return bool(difference["brief_diff"] or difference["map"]["changes"] or difference["assets"])


def _auto_message(difference):
    parts = []
    if difference["brief_diff"]:
        parts.append(f"更新 {len(difference['brief_diff'])} 项简报")
    map_changes = difference["map"]["changes"]
    map_added = sum("added" in change["types"] for change in map_changes)
    map_removed = sum("removed" in change["types"] for change in map_changes)
    groups = [("议题", map_added, len(map_changes) - map_added - map_removed, map_removed)]
    for _, _, category, label in _ASSET_FIELDS:
        changes = difference[category]
        added = sum(change["before"] is None for change in changes)
        removed = sum(change["after"] is None for change in changes)
        groups.append((label, added, len(changes) - added - removed, removed))
    parts.extend(f"{verb} {count} {label}" for label, *counts in groups
                 for verb, count in zip(("新增", "更新", "移除"), counts, strict=True) if count)
    return "快照：" + " · ".join(parts or ["建立初始快照"])


def _parents(session, row):
    while row:
        yield row.id
        row = session.get(ResearchCommit, row.parent_commit_id) if row.parent_commit_id else None


def _comparison_side(session, task, identity):
    if identity.startswith("head:"):
        branch = _branch(session, task, identity.removeprefix("head:"))
        last, parent, revision, assets, _ = _preview(session, task, branch)
        ancestor = last or (session.get(ResearchCommit, parent) if parent else None)
        commit = None
    else:
        commit = ancestor = _commit(session, task, identity)
        branch = _branch(session, task, commit.branch_id)
        revision = session.get(ResearchRevision, commit.revision_id)
        assets = commit.snapshot
    return ancestor, {
        "id": identity, "branch_id": branch.id, "branch_name": branch.name,
        "commit_id": commit.id if commit else None, "short_hash": commit.snapshot_hash[:7] if commit else None,
        "snapshot": _snapshot_view(session, revision, assets),
    }


def compare(sessions, task_id, before, after):
    with sessions.begin() as session:
        if before.startswith("head:") or after.startswith("head:"):
            lock_control(session)
        task = _task(session, task_id)
        left_ancestor, left = _comparison_side(session, task, before)
        right_ancestor, right = _comparison_side(session, task, after)
        parent_ids = set(_parents(session, left_ancestor))
        common = next((identity for identity in _parents(session, right_ancestor) if identity in parent_ids), None)
        return {"common_commit_id": common, "before": left, "after": right,
                **_compare(left["snapshot"], right["snapshot"])}


def _working_difference(session, branch, revision, snapshot, last):
    baseline = last or (session.get(ResearchCommit, branch.fork_commit_id) if branch.fork_commit_id else None)
    if baseline is None:
        _, first, _ = maps.baseline(session, branch, revision)
        initial_assets = {"material_refs": first.state.get("material_refs", []), "knowledge_refs": [],
                          "experiments": [], "deliveries": []}
        before = _snapshot_view(session, first, initial_assets)
    else:
        before = _snapshot_view(session, session.get(ResearchRevision, baseline.revision_id), baseline.snapshot)
    return baseline, workspace_difference(session, baseline, before, snapshot)


def workspace_difference(session, baseline, before, after):
    if baseline:
        prior_deliveries = before.get("deliveries", [])
        accepted = {delivery["id"]: delivery for delivery in after.get("deliveries", [])
                    if delivery["status"] == "accepted"}
        projected = []
        for delivery in prior_deliveries:
            current = accepted.get(delivery["id"])
            if current and delivery["status"] == "submitted":
                receipt = session.get(OperationReceipt, f"research:delivery-acceptance:{delivery['id']}")
                if receipt and receipt.result.get("commit_id") == baseline.id:
                    # 验收回执是固定快照上的标签，其状态与评语以外的资产改动仍要参与比较。
                    delivery = {**delivery, "status": current["status"], "review_reason": current.get("review_reason")}
            projected.append(delivery)
        before = {**before, "deliveries": projected}
    return _compare(before, after)


def working_diff(sessions, task_id, branch_id):
    with sessions.begin() as session:
        lock_control(session)
        task = _task(session, task_id)
        branch = _branch(session, task, branch_id)
        last, _, revision, assets, _ = _preview(session, task, branch)
        baseline, difference = _working_difference(
            session, branch, revision, _snapshot_view(session, revision, assets), last,
        )
        return {
            "base_commit_id": baseline.id if baseline else None,
            "base_commit_number": baseline.number if baseline else None,
            "base_short_hash": baseline.snapshot_hash[:7] if baseline else None,
            "has_changes": last is None or _has_changes(difference),
            "difference": difference,
        }


def restore(sessions, task_id, branch_id, body):
    key = "research:restore:" + fingerprint([task_id, branch_id, body.operation_id])
    request_hash = fingerprint(body.model_dump(exclude={"operation_id"}))
    with sessions.begin() as session:
        lock_control(session)
        prior = _read_receipt(session, key, request_hash)
        if prior is not None:
            return prior
        task = _task(session, task_id)
        branch = _branch(session, task, branch_id)
        require_writable_branch(branch)
        if task.control_version != body.expected_control_version:
            raise ResearchConflict("control_conflict", "任务状态已变化，请重新核对后恢复。", task=task, branch=branch)
        if branch.head_revision_id != body.expected_revision_id:
            raise ResearchConflict("revision_conflict", "工作区已变化，请重新核对后恢复。", task=task, branch=branch)
        if task.status != "open":
            raise ResearchConflict("task_unavailable", "当前任务状态不允许恢复工作区。", task=task, branch=branch)
        if (
            branch.pending_delivery_id or _unsettled(session, task.id, branch.id)
            or experiment_service.blockers(session, branch.id, include_approved=True)
        ):
            raise ResearchConflict("branch_busy", "该分支仍有运行、已批准或在途实验，或成果在收尾，请处理后再恢复。")
        if body.commit_id:
            target = _commit(session, task, body.commit_id)
        else:
            target = _latest(session, branch)
            if target is None and branch.fork_commit_id:
                target = _commit(session, task, branch.fork_commit_id)
        if target is None:
            raise ResearchConflict("no_commit", "该分支还没有可恢复的固定快照。")

        head = session.get(ResearchRevision, branch.head_revision_id)
        source = session.get(ResearchRevision, target.revision_id)
        fields = {"brief", "map_ref", "provenance_refs", "node_adoptions", "adopted_from", *_STAGE_FIELDS,
                  "capability_source", "capability_reason"}
        # 地图与其采纳记录、阶段与其固定方法一起恢复；资产记录仍由原分支持有。
        state = {key: value for key, value in head.state.items() if key not in fields}
        state.update({key: value for key, value in source.state.items() if key in fields})
        restored = _append(session, branch, state, parent=head,
                           reason=f"恢复到固定快照 #{target.snapshot_hash[:7]}", origin="restore")
        writing = _branch(session, task, task.writing_branch_id)
        current = restored if writing.id == branch.id else session.get(ResearchRevision, writing.head_revision_id)
        return _save_receipt(session, key, request_hash, task_view(task, current, writing))
