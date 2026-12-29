"""两级实验读模型：旧 0052 记录只读；统一详情仅在显式读取时载入不可变脚本与日志。"""

import difflib
from collections import Counter

from sqlalchemy import select
from sqlalchemy.exc import SQLAlchemyError

from knowledgeops_agent.persistence.models import (
    ResearchExperiment,
    ResearchExperimentSeries,
    ResearchRevision,
)
from knowledgeops_agent.research import experiment_assets as assets
from knowledgeops_agent.research.deliveries import for_task
from knowledgeops_agent.research.experiment_scope import (
    compute_ancestor_digest,
    compute_brief_digest,
)
from knowledgeops_agent.research.service import ResearchConflict


def series_for(session, task_id, sid):
    series = session.get(ResearchExperimentSeries, sid)
    if not series:
        raise KeyError("没有找到该实验系列。")
    task, branch = for_task(session, task_id, series.branch_id)
    return task, branch, series


def attempt_for(session, task_id, eid):
    row = session.get(ResearchExperiment, eid)
    if not row:
        raise KeyError("没有找到该实验运行。")
    task, branch = for_task(session, task_id, row.branch_id)
    return task, branch, row


def approval_expired(session, task, branch, row):
    """只让前提确实改变的待审提案失效；无关修订不影响并发实验。"""
    if row.status != "awaiting_approval" or not row.series_id:
        return False
    if (task.status != "open" or task.control_version != row.source_control_version
            or branch.archived_at or branch.pending_delivery_id):
        return True
    if branch.head_revision_id == row.source_revision_id:
        return False
    from knowledgeops_agent.research.maps import load

    head = session.get(ResearchRevision, branch.head_revision_id)
    try:
        return (compute_brief_digest(head.state) != row.brief_digest
                or compute_ancestor_digest(load(session, head), row.target_node_id) != row.ancestor_digest)
    except ResearchConflict:
        return True


def view(row, *, include_dataset=False, expired=False):
    spec = row.specification
    legacy = row.series_id is None
    from .runtime import fields
    receipt = row.receipt or {}
    return {
        **(
            fields(row, include_dataset)
            if not legacy
            else dict(
                runtime_profile="cpu-lite",
                runtime_image_digest=None,
                verifier_mode="cpu-lite",
                helper_files=[],
                queue_pool=None,
                queue_position=None,
                execution_stage=None,
                failure_category=None,
                failure_hint=None,
                export_summary=None,
            )
        ),
        "id": row.id,
        "branch_id": row.branch_id,
        "legacy": legacy,
        "code_source": "pg_inline" if legacy else row.code_source,
        "code_commit_sha": None if legacy else row.code_commit_sha,
        "coding_delegation_id": None if legacy else row.coding_delegation_id,
        "coding_agent_label": None if legacy else row.coding_agent_label,
        "series_id": row.series_id,
        "target_node_id": row.target_node_id,
        "iteration_no": row.iteration_no,
        "parent_experiment_id": row.parent_experiment_id,
        "hypothesis_delta": row.hypothesis_delta,
        "status": "cancelled" if expired else row.status,
        "reason": "实验前提已改变，请重新提交。" if expired else row.reason,
        "evidence_id": row.evidence_id,
        "source_revision_id": row.source_revision_id,
        "reproduced_from": row.reproduced_from,
        "question": spec.get("question", ""),
        "hypothesis": spec.get("hypothesis", ""),
        "evidence_ids": spec.get("evidence_ids", []),
        "image": spec.get("image", ""),
        "script_sha256": row.script_sha256 or spec.get("script_sha256") or "",
        "input_sha256": spec.get("input_sha256") or "",
        "script_key": row.script_key,
        "timeout_seconds": spec.get("timeout_seconds", 30),
        "case_count": len(spec.get("input", {}).get("cases", [])),
        "result": receipt.get("output")
        if legacy and row.status in ("completed", "stale")
        else None,
        "metrics": row.metrics,
        "verdict": row.verdict,
        "duration_ms": row.duration_ms,
        "exit_code": row.exit_code,
        "artifacts": row.artifacts or [],
        "ancestor_digest": row.ancestor_digest,
        "brief_digest": row.brief_digest,
        "started_at": row.started_at.isoformat() if row.started_at else None,
        "finished_at": row.finished_at.isoformat() if row.finished_at else None,
        "created_at": row.created_at.isoformat(),
        **({"dataset": spec.get("input", {})} if include_dataset else {}),
    }


def design_context(session, series):
    """设计来自系列，失败教训始终跟随当前分支的最新修订。"""
    from knowledgeops_agent.persistence.models import ResearchBranch
    from knowledgeops_agent.research.maps import load

    branch = session.get(ResearchBranch, series.branch_id)
    nodes = load(session, session.get(ResearchRevision, branch.head_revision_id))
    return {"design_plan": series.design_plan, "ruled_out": nodes.get(series.target_node_id, {}).get("ruled_out", "")}


def _loop_usage(session, cfg, ledger):
    from knowledgeops_agent.research.experiment_loop import run_usage

    grant = cfg.get("grant_id")
    root_id = cfg.get("budget_root_id")
    if not grant or root_id != f"exp-loop:{grant}":
        return None
    tools, seconds = run_usage(session, root_id)
    try:
        requests = ledger.summary(root_id)["root_used"] if ledger is not None else None
    except (SQLAlchemyError, OSError):
        # 仅展示允许降级；执行仍须成功核账。
        requests = None
    return {"model_requests": requests, "tool_calls": tools, "active_seconds": seconds}


def series_view(session, series, *, detail=False, ledger=None):
    rows = list(session.scalars(select(ResearchExperiment).where(
        ResearchExperiment.series_id == series.id,
    ).order_by(ResearchExperiment.iteration_no.desc())))
    from knowledgeops_agent.assets.storage import mounts
    best = next((row for row in rows if row.id == series.baseline_experiment_id), None)
    result = {
        "id": series.id,
        "branch_id": series.branch_id,
        "target_node_id": series.target_node_id,
        "title": series.title,
        "goal": series.goal,
        "runner_kind": series.runner_kind,
        "runtime_profile": series.runtime_profile,
        "verifier_mode": series.verifier_mode,
        "asset_mounts": mounts(session, series, display=True),
        "status": series.status,
        "verifier_sha256": series.verifier_sha256,
        "verifier_commit_sha": series.verifier_commit_sha,
        "design_plan": series.design_plan,
        "input_manifest": [{"visibility": "shared", **item} for item in series.input_manifest],
        "metric_spec": series.metric_spec,
        "timeout_seconds": series.timeout_seconds,
        "baseline_experiment_id": series.baseline_experiment_id,
        "auto_loop_usage": _loop_usage(session, series.auto_loop_config, ledger),
        "auto_loop_config": series.auto_loop_config,
        "run_counts": dict(Counter(row.status for row in rows)),
        "best_summary": {"id": best.id, "iteration_no": best.iteration_no, "metrics": best.metrics}
        if best
        else None,
        "locked_at": series.locked_at.isoformat() if series.locked_at else None,
        "created_at": series.created_at.isoformat(),
    }
    if detail:
        cache = series.verifier_precheck
        result["verifier_precheck"] = (
            cache if cache and cache["verifier_sha256"] == series.verifier_sha256 else None
        )
        result.update(design_context(session, series))
        result.update(verifier_script=assets.script(session, series), leaderboard=[view(row) for row in rows])
    return result


def list_series(sessions, task_id, branch_id=None, target_node_id=None, *, ledger=None):
    with sessions() as session:
        _, branch = for_task(session, task_id, branch_id)
        query = select(ResearchExperimentSeries).where(ResearchExperimentSeries.branch_id == branch.id)
        if target_node_id is not None:
            query = query.where(ResearchExperimentSeries.target_node_id == target_node_id)
        return [series_view(session, series, ledger=ledger) for series in session.scalars(query.order_by(
            ResearchExperimentSeries.created_at.desc(), ResearchExperimentSeries.id,
        ))]


def get_series(sessions, task_id, series_id, *, branch_id=None, ledger=None):
    with sessions() as session:
        _, branch, series = series_for(session, task_id, series_id)
        if branch_id is not None and branch.id != branch_id:
            raise KeyError("该系列不属于当前分支。")
        return series_view(session, series, detail=True, ledger=ledger)


def list_attempts(sessions, task_id, branch_id=None, series_id=None, target_node_id=None):
    with sessions() as session:
        task, branch = for_task(session, task_id, branch_id)
        query = select(ResearchExperiment).where(ResearchExperiment.branch_id == branch.id)
        if series_id is not None:
            if series_for(session, task_id, series_id)[1].id != branch.id:
                raise KeyError("该系列不属于当前分支。")
            query = query.where(ResearchExperiment.series_id == series_id)
        if target_node_id is not None:
            query = query.where(ResearchExperiment.target_node_id == target_node_id)
        rows = session.scalars(query.order_by(ResearchExperiment.created_at.desc(), ResearchExperiment.id.desc()))
        return {"enabled": bool(session.info.get("sandbox_enabled")), "items": [
            view(row, expired=approval_expired(session, task, branch, row)) for row in rows
        ]}


def get_attempt(sessions, task_id, attempt_id, diff_against=None, *, branch_id=None):
    with sessions() as session:
        task, branch, row = attempt_for(session, task_id, attempt_id)
        if branch_id is not None and branch.id != branch_id:
            raise KeyError("该实验不属于当前分支。")
        result = dict(view(row, include_dataset=True, expired=approval_expired(session, task, branch, row)),
                      experiment_script=None, diff_against_id=None,
                      unified_diff="", stdout_preview="", stderr_preview="")
        if row.series_id is None:
            result["experiment_script"] = row.specification.get("script")
            return result
        try:
            result["experiment_script"] = assets.script(session, row)
        except (OSError, ValueError):
            if row.verdict != "crash":
                raise
        series = session.get(ResearchExperimentSeries, row.series_id)
        expected = diff_against or row.parent_experiment_id or series.baseline_experiment_id
        if expected and (expected != row.id or diff_against):
            base = session.get(ResearchExperiment, expected)
            if not base or base.series_id != row.series_id or base.branch_id != row.branch_id:
                raise KeyError("只能与同一实验系列内的运行作比较。")
            result["diff_against_id"] = base.id
            if result["experiment_script"] is not None:
                result["unified_diff"] = "".join(difflib.unified_diff(
                    assets.script(session, base).splitlines(keepends=True),
                    result["experiment_script"].splitlines(keepends=True),
                    fromfile=f"{base.iteration_no}/experiment.py", tofile=f"{row.iteration_no}/experiment.py",
                ))
        for entry in row.artifacts:
            name = entry["name"]
            if name in ("stdout.log", "stderr.log"):
                content = assets.artifact(session, row, name)[0]
                result[name[:-4] + "_preview"] = content[-8192:].decode(errors="replace").replace("\x00", "")
        root = session.info["file_store"].root if row.code_source == "git_commit" else None
    if root is not None and result["experiment_script"] is not None:
        from .git_code_source import GitRepoCodeSource

        try:
            result["helper_files"] = GitRepoCodeSource(root).list_files(row)[1:]
        except (OSError, ValueError):
            if row.verdict != "crash":
                raise
    return result


def get_artifact(sessions, task_id, attempt_id, name):
    with sessions() as session:
        _, _, row = attempt_for(session, task_id, attempt_id)
        return assets.artifact(session, row, name)
