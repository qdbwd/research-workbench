"""实验系列、用户授权与执行收口。先安装文件，短事务中复查身份；执行器永不持有业务事务。"""

import logging

from sqlalchemy import func, select

from knowledgeops_agent.app.conversations import fingerprint
from knowledgeops_agent.app.runs.control import lock_control
from knowledgeops_agent.app.runs.conversation_events import append_conversation_event
from knowledgeops_agent.assets import AssetError, storage
from knowledgeops_agent.coding_bridge import relay
from knowledgeops_agent.coding_bridge import state as coding
from knowledgeops_agent.persistence.models import (
    ResearchBranch,
    ResearchDelivery,
    ResearchExperiment,
    ResearchExperimentSeries,
    ResearchRevision,
    ResearchTask,
    Run,
    new_id,
    utcnow,
)
from knowledgeops_agent.research import experiment_assets as assets
from knowledgeops_agent.research import experiment_loop as loop
from knowledgeops_agent.research import experiment_metrics as metrics
from knowledgeops_agent.research import maps
from knowledgeops_agent.research.experiment_scope import (
    compute_ancestor_digest,
    compute_brief_digest,
)
from knowledgeops_agent.research.experiment_views import (
    approval_expired,
    attempt_for,
    get_artifact,
    get_attempt,
    get_series,
    list_attempts,
    list_series,
    series_for,
    series_view,
    view,
)
from knowledgeops_agent.research.runners import ExperimentRunner, RunnerResult, RunnerUnavailable
from knowledgeops_agent.research.service import (
    ResearchConflict,
    _append,
    _read_receipt,
    _save_receipt,
    notify_revision,
    require_writable_branch,
)

from . import heavy, runtime
from .code_bundle import freeze_helpers
from .contracts import ExperimentAssetMountInput

__all__ = [
    "act", "change_series", "auto_loop", "awaits_experiment", "blockers", "cancel_branch", "create_series",
    "execute", "get_artifact", "get_attempt", "get_series", "list_attempts", "list_series",
    "lock_series", "propose_run", "recover", "view",
]

logger = logging.getLogger(__name__)

IN_FLIGHT = ("dispatched", "running", "cancel_requested", "unknown")
PENDING = ("awaiting_approval", "approved")


def _conflict(message):
    raise ResearchConflict("experiment_conflict", message)


def _enabled(jobs):
    if not getattr(jobs, "sandbox_enabled", False):
        raise ResearchConflict("experiment_unavailable", "当前部署没有启用隔离实验执行器。")


def _emit(session, task, branch, series, row=None, *, deleted=False):
    chat_id = loop.active_chat(session, task, branch)
    if chat_id:
        append_conversation_event(session, chat_id, "research_experiment_updated", {
            "task_id": task.id, "branch_id": branch.id, "series_id": series.id if series else None,
            "attempt_id": row.id if row else None, "experiment_id": row.id if row else None,
            "status": "deleted" if deleted else row.status if row else series.status,
            "verdict": row.verdict if row else None,
            "auto_loop_status": series.auto_loop_config.get("status") if series else None,
        }, bridge=session.info.get("conversation_event_bridge"))


def _writable(task, branch):
    require_writable_branch(branch)
    if task.deleted_at or task.status != "open" or branch.pending_delivery_id:
        _conflict("研发任务未开放或分支正在交付。")


def _scope(session, branch, node):
    revision = session.get(ResearchRevision, branch.head_revision_id)
    return compute_ancestor_digest(maps.load(session, revision), node), compute_brief_digest(revision.state)


def _main(session, jobs, run_id, worker_id):
    from knowledgeops_agent.research.execution import active_binding

    root, current = jobs.execution_guard(session, run_id, worker_id)
    binding = root.input_data.get("research")
    if root.id != current.id or not binding or binding.get("review_only"):
        raise PermissionError("仅当前研发主运行可提出实验。")
    branch = active_binding(session, binding)
    task = session.get(ResearchTask, branch.task_id)
    _writable(task, branch)
    return root, task, branch


def _payload(value):
    return value.model_dump(mode="json") if hasattr(value, "model_dump") else value


def create_series(
    jobs,
    run_id,
    worker_id,
    call_id,
    target_node_id,
    title,
    goal,
    verifier_script,
    metric_spec,
    *,
    design_plan,
    inputs=None,
    timeout_seconds=None,
    runtime_profile="cpu-lite",
    verifier_mode="cpu-lite",
    asset_mounts=None,
):
    _enabled(jobs)
    from knowledgeops_agent.research.contracts import ExperimentDesignPlan

    plan = ExperimentDesignPlan.model_validate(design_plan).model_dump()
    assets.preflight(verifier_script, verifier=True)
    spec = metrics.validate_spec(_payload(metric_spec))
    items = [_payload(item) for item in inputs] if inputs is not None else []
    profiles, _ = runtime.catalog(jobs)
    p = runtime.validate(profiles, runtime_profile, verifier_mode, timeout_seconds)
    timeout = (
        timeout_seconds
        if timeout_seconds is not None
        else (
            jobs.sandbox_default_timeout_seconds
            if runtime_profile == "cpu-lite"
            else p.default_timeout_seconds
        )
    )
    runtime.validate(profiles, runtime_profile, verifier_mode, timeout)
    mounts = [ExperimentAssetMountInput.model_validate(m) for m in asset_mounts or []]
    extra = (
        []
        if runtime_profile == "cpu-lite" and not mounts
        else [runtime_profile, verifier_mode, [m.model_dump() for m in mounts]]
    )
    if not call_id or not title.strip() or len(title) > 200 or not goal.strip() or len(goal) > 6000:
        raise ValueError("请填写合法的实验标题、目标和调用标识。")
    key = "research:series:create:" + fingerprint([run_id, call_id])
    digest = fingerprint([target_node_id, title, goal, verifier_script, spec, items, timeout, plan,*extra])
    with jobs.sessions.begin() as session:
        if (prior := _read_receipt(session, key, digest)) is not None:
            return prior
        # 文件预安装只读校验权限，不能为未授权运行抓取资料。完成后在短控制锁下重读身份与所有引用。
        root = session.get(Run, run_id)
        if (not root or root.id != root.root_id or root.status != "running" or root.worker_id != worker_id
                or not root.input_data.get("research") or root.input_data["research"].get("review_only")
                or root.input_data["research"].get("experiment_series_id")):
            raise PermissionError("仅当前研发主运行可以创建实验系列。")
        jobs.guard(run_id, worker_id=worker_id)
        sid = new_id()
        manifest = assets.freeze_inputs(session, sid, items, root)
        verifier_key, sha = assets.put_script(session, sid, verifier_script)
        session.expire_all()
        lock_control(session)
        if (prior := _read_receipt(session, key, digest)) is not None:
            return prior
        root, task, branch = _main(session, jobs, run_id, worker_id)
        _scope(session, branch, target_node_id)
        assets.recheck_inputs(session, manifest, root)
        series = ResearchExperimentSeries(
            id=sid,
            branch_id=branch.id,
            target_node_id=target_node_id,
            title=title,
            goal=goal,
            verifier_key=verifier_key,
            verifier_sha256=sha,
            input_manifest=manifest,
            runtime_profile=p.id,
            runner_kind=p.runner_kind,
            verifier_mode=verifier_mode,
            asset_mounts=[],
            design_plan=plan,
            metric_spec=spec,
            timeout_seconds=timeout,
            created_by_run_id=root.id,
        )
        session.add(series)
        session.flush()
        from knowledgeops_agent.research import autopilot

        if ap := autopilot.by_run(session, root):
            autopilot.decision(
                ap, "lock_verifier", "请核对并锁定裁判", node_id=target_node_id, ref_id=sid
            )
            autopilot.notify(session, ap)
        if mounts:
            storage.bind(session, series, mounts)
        session.flush()
        result = _save_receipt(session, key, digest, series_view(session, series, ledger=getattr(jobs, "experiment_ledger", None)))
        _emit(session, task, branch, series)
        return result


def change_series(sessions, task_id, series_id, body, *, action, jobs):
    """与锁定、审批和自动迭代串行。回执只存文件指针，重放读取当次裁判。"""
    profiles, _ = runtime.catalog(jobs)
    key = f"research:series:{action}:" + fingerprint([task_id, series_id, body.operation_id])
    digest = fingerprint(body.model_dump(exclude={"operation_id"}, exclude_unset=True))
    with sessions.begin() as session:
        lock_control(session)
        prior = _read_receipt(session, key, digest)
        if prior is not None:
            if action == "update":
                result = dict(prior)
                verifier_key = result.pop("verifier_key")
                # 同请求重放可从已比对过摘要的请求恢复正文。仅改元数据时需读取原文件。
                if body.verifier_script is not None:
                    result["verifier_script"] = body.verifier_script
                else:
                    try:
                        result["verifier_script"] = assets.read_verified(
                            session.info["file_store"], verifier_key, result["verifier_sha256"], assets.SCRIPT_LIMIT,
                        ).decode()
                    except FileNotFoundError:
                        _conflict("该修订的裁判已回收，请刷新系列。")
                return result
            return prior
        task, branch, series = series_for(session, task_id, series_id)
        _writable(task, branch)
        if task.control_version != body.expected_control_version:
            _conflict("任务控制版本已变化，请刷新。")
        attempts = select(ResearchExperiment.id).where(ResearchExperiment.series_id == series_id).limit(1)
        if action in ("archive", "delete", "update"):
            coding.require_idle(session, series=series_id)
        if action in ("archive", "delete"):
            from knowledgeops_agent.research import autopilot

            autopilot.clear_external(session, branch.id, series.id)
        if action == "archive":
            if series.status not in ("draft", "locked"):
                _conflict("系列已归档。")
            if series.auto_loop_config.get("enabled") or session.scalar(
                attempts.where(ResearchExperiment.status.in_(PENDING + IN_FLIGHT))
            ):
                raise ResearchConflict("experiment_busy", "请先停止自动迭代并处理在途运行。")
            series.status, series.updated_at = "archived", jobs.now()
            result = series_view(session, series, ledger=getattr(jobs, "experiment_ledger", None))
        elif action == "delete":
            if series.status != "draft" or session.scalar(attempts):
                _conflict("只能删除从未运行过的空草稿。")
            relay.cleanup(session, series.id)
            session.delete(series)
            result = {"deleted": True, "series_id": series_id}
        elif action == "update":
            if series.status != "draft":
                _conflict("仅可修订尚未锁定的草稿。")
            head = session.get(ResearchRevision, branch.head_revision_id)
            if not maps.researchable_node(maps.load(session, head), series.target_node_id):
                _conflict("目标节点已删除或不再活跃。")
            _scope(session, branch, series.target_node_id)
            mode = body.verifier_mode or series.verifier_mode
            new_id = body.runtime_profile or series.runtime_profile
            timeout = (
                body.timeout_seconds
                if new_id != series.runtime_profile
                else (body.timeout_seconds or series.timeout_seconds)
            )
            p = runtime.validate(profiles, new_id, mode, timeout)
            series.runtime_profile, series.runner_kind, series.verifier_mode = (
                p.id,
                p.runner_kind,
                mode,
            )
            series.timeout_seconds = timeout or p.default_timeout_seconds
            if body.asset_mounts is not None:
                storage.bind(session, series, body.asset_mounts)
            if body.input_visibilities is not None:
                changes = body.input_visibilities
                if not changes or not changes.keys() <= {item["name"] for item in series.input_manifest}:
                    raise ValueError("请指定至少一个已冻结的输入文件名。")
                # 只更换投递目录，保留未涉及的旧清单原貌及全部文件指针和摘要。
                series.input_manifest = [
                    {**item, "visibility": changes[item["name"]]} if item["name"] in changes else item
                    for item in series.input_manifest
                ]
            if body.verifier_script is not None:
                series.verifier_commit_sha = None
                assets.preflight(body.verifier_script, verifier=True)
                series.verifier_key, series.verifier_sha256 = assets.put_script(session, series.id, body.verifier_script)
            if body.metric_spec is not None:
                series.metric_spec = metrics.validate_spec(body.metric_spec.model_dump())
            if body.design_plan is not None:
                series.design_plan = body.design_plan.model_dump()
            for field in ("title", "goal", "timeout_seconds"):
                if field in body.model_fields_set:
                    setattr(series, field, getattr(body, field))
            series.updated_at = jobs.now()
            result = series_view(session, series, detail=True, ledger=getattr(jobs, "experiment_ledger", None))
        else:
            raise ValueError("未知系列操作。")
        receipt = result
        if action == "update":
            receipt = {k: v for k, v in result.items() if k != "verifier_script"}
            receipt["verifier_key"] = series.verifier_key
        _save_receipt(session, key, digest, receipt)
        _emit(session, task, branch, series, deleted=action == "delete")
        return result


def lock_series(sessions, task_id, series_id, body, *, jobs):
    from .git_code_source import CodingRepoStore

    key = "research:series:lock:" + fingerprint([task_id, series_id, body.operation_id])
    digest = fingerprint(body.model_dump(exclude={"operation_id"}))
    with CodingRepoStore.before_lock(sessions, series_id), sessions.begin() as session:
        lock_control(session)
        if (prior := _read_receipt(session, key, digest)) is not None:
            return prior
        task, branch, series = series_for(session, task_id, series_id)
        _writable(task, branch)
        if series.status != "draft" or task.control_version != body.expected_control_version:
            _conflict("裁判已锁定，或当前任务控制版本已变化。")
        _scope(session, branch, series.target_node_id)
        coding.require_idle(session, series=series_id)
        from knowledgeops_agent.research import autopilot

        autopilot.clear_external(session, branch.id, series.id)
        series.status, series.locked_at = "locked", jobs.now()
        series.updated_at = series.locked_at
        result = _save_receipt(session, key, digest, series_view(session, series, ledger=getattr(jobs, "experiment_ledger", None)))
        _emit(session, task, branch, series)
        return result


def auto_loop(sessions, task_id, series_id, body, *, jobs):
    key = "research:series:loop:" + fingerprint([task_id, series_id, body.operation_id])
    digest = fingerprint(body.model_dump(exclude={"operation_id"}))
    with sessions.begin() as session:
        lock_control(session)
        if (prior := _read_receipt(session, key, digest)) is not None:
            return prior
        task, branch, series = series_for(session, task_id, series_id)
        require_writable_branch(branch)
        if series.status != "locked":
            _conflict("请先锁定实验裁判。")
        if body.action == "start":
            from knowledgeops_agent.research import autopilot

            if (ap := autopilot.current(session, branch.id)) and ap.status in autopilot.LIVE:
                raise ResearchConflict(
                    "autopilot_active_single_commander",
                    "当前分支正由持续推进统一指挥实验调优，无需重复开启。",
                )
            _enabled(jobs)
            _writable(task, branch)
            _scope(session, branch, series.target_node_id)
            coding.require_idle(session, series=series_id)
            if body.allow_external_coding and not jobs.runtime_services.settings.coding_bridge_enabled:
                raise PermissionError("外部编码已关闭")
            loop.start(session, jobs, task, branch, series, body)
        else:
            cfg = series.auto_loop_config
            if not cfg.get("enabled"):
                _conflict("自动迭代未开启。")
            loop.stop(series, "用户已中止自动迭代。")
            if delegated := cfg.get("coding_delegation_id"):
                d = session.get(coding.D, delegated)
                if d and d.series_id == series.id:
                    coding.finish(session, d, "cancelled", "用户已中止自动迭代。")
            if pending := cfg.get("pending_run_id"):
                jobs.cancel(pending, session=session)
            if active := cfg.get("active_attempt_id"):
                row = session.get(ResearchExperiment, active)
                if row and row.series_id == series.id and row.branch_id == branch.id:
                    _cancel(row, "用户已中止自动迭代。")
                    _emit(session, task, branch, series, row)
        series.updated_at = jobs.now()
        result = _save_receipt(session, key, digest, series_view(session, series, ledger=getattr(jobs, "experiment_ledger", None)))
        _emit(session, task, branch, series)
        return result


def _attempt(session, task, branch, series, run_id, hypothesis, eid, script_key, script_sha, parent, reproduced=None):
    _writable(task, branch)
    if series.status != "locked":
        _conflict("仅可为已锁定裁判的系列提交实验运行。")
    if parent is not None:
        original = session.get(ResearchExperiment, parent)
        if not original or original.series_id != series.id or original.branch_id != branch.id:
            _conflict("父运行必须属于同一实验系列。")
    ancestor, brief = _scope(session, branch, series.target_node_id)
    iteration = session.scalar(select(func.max(ResearchExperiment.iteration_no)).where(
        ResearchExperiment.series_id == series.id,
    )) or 0
    row = ResearchExperiment(
        id=eid,
        branch_id=branch.id,
        series_id=series.id,
        target_node_id=series.target_node_id,
        runtime_profile=series.runtime_profile,
        iteration_no=iteration + 1,
        parent_experiment_id=parent,
        reproduced_from=reproduced,
        source_revision_id=branch.head_revision_id,
        source_control_version=task.control_version,
        propose_run_id=run_id,
        hypothesis_delta=hypothesis,
        ancestor_digest=ancestor,
        brief_digest=brief,
        script_key=script_key,
        script_sha256=script_sha,
        specification={
            "baseline_id": series.baseline_experiment_id,
            "verifier_mode": series.verifier_mode,
            "question": series.title,
            "hypothesis": hypothesis,
            "image": series.runner_kind,
            "input_sha256": assets.sha(assets.canonical(series.input_manifest)),
            "verifier_sha256": series.verifier_sha256,
            "script_sha256": script_sha,
            "metric_sha256": assets.sha(assets.canonical(series.metric_spec)),
            "timeout_seconds": series.timeout_seconds,
        },
    )
    session.add(row)
    return row


def _dispatch(jobs, result):
    if result["status"] == "approved":
        # 先持久化批准状态；消息重复送达仍需在短事务中原子抢占 approved。
        try:
            jobs.dispatch_experiment(result["id"])
        except Exception as exc:
            # 批准已提交，租约 Worker 会补投；异常正文可能含 broker 连接信息。
            logger.warning("实验派发暂不可用，将由 Worker 补投 (%s)", type(exc).__name__)


def propose_run(
    jobs,
    run_id,
    worker_id,
    call_id,
    series_id,
    hypothesis_delta,
    experiment_script,
    parent_experiment_id=None,
    helper_files=None,
):
    _enabled(jobs)
    if not call_id or not hypothesis_delta.strip() or len(hypothesis_delta) > 6000:
        raise ValueError("请说明本轮假设改动。")
    key = "research:experiment:propose:" + fingerprint([run_id, call_id])
    helpers = freeze_helpers(
        helper_files or [], getattr(getattr(jobs, "runtime_services", None), "settings", None)
    )
    profiles, ready = runtime.catalog(jobs, True)
    digest = fingerprint(
        [series_id, hypothesis_delta, experiment_script, parent_experiment_id]
        + ([helpers] if helpers else [])
    )
    with jobs.sessions.begin() as session:
        if (prior := _read_receipt(session, key, digest)) is not None:
            return prior
        run = jobs.guard(run_id, worker_id=worker_id)
        series = session.get(ResearchExperimentSeries, series_id)
        if (not series or run_id != run["id"]
                or run["input"].get("research", {}).get("branch_id") != series.branch_id):
            raise KeyError("当前研发分支没有该实验系列。")
        if series.status != "locked":
            _conflict("请先锁定实验裁判。")
        eid = new_id()
        assets.preflight(experiment_script, verifier=False)
        storage, sha = assets.put_script(session, series.id, experiment_script, eid)
        session.expire_all()
        lock_control(session)
        if (prior := _read_receipt(session, key, digest)) is not None:
            return prior
        root, task, branch = _main(session, jobs, run_id, worker_id)
        series = session.get(ResearchExperimentSeries, series_id)
        if not series or series.branch_id != branch.id:
            raise KeyError("实验系列已失效。")
        row = _attempt(session, task, branch, series, root.id, hypothesis_delta, eid, storage, sha, parent_experiment_id)
        row.helper_files=helpers
        loop.authorize(session, root, series, row)
        from knowledgeops_agent.research import autopilot

        autopilot.authorize(session, root, series, row)
        if row.status == "approved":
            runtime.approve(session, series, row, profiles, ready)
        session.flush()
        result = _save_receipt(session, key, digest, view(row))
        jobs._event(session, root, "research_experiment_proposed", {"experiment_id": row.id})
        _emit(session, task, branch, series, row)
    _dispatch(jobs, result)
    return result


def _cancel(row, reason):
    if row.status in PENDING:
        row.failure_category="cancelled"
        row.status, row.reason, row.finished_at = "cancelled", reason, utcnow()
    elif row.status in ("dispatched", "running"):
        row.status, row.reason = "cancel_requested", reason


def cancel_branch(session, branch_id, message):
    coding.cancel_branch(session, branch_id, message)
    branch = session.get(ResearchBranch, branch_id)
    task = session.get(ResearchTask, branch.task_id)
    for series in session.scalars(select(ResearchExperimentSeries).where(
        ResearchExperimentSeries.branch_id == branch_id,
    )):
        if series.auto_loop_config.get("enabled"):
            loop.stop(series, message)
            _emit(session, task, branch, series)
    for row in session.scalars(select(ResearchExperiment).where(
        ResearchExperiment.branch_id == branch_id, ResearchExperiment.series_id.is_not(None),
        ResearchExperiment.status.in_((*PENDING, "dispatched", "running")),
    )):
        _cancel(row, message)
        _emit(session, task, branch, session.get(ResearchExperimentSeries, row.series_id), row)


def blockers(session, branch_id, *, include_approved=False):
    statuses = (*IN_FLIGHT, "approved") if include_approved else IN_FLIGHT
    return coding.blockers(session, branch_id) + [{"kind": "experiment", "id": row.id, "status": row.status}
            for row in session.scalars(select(ResearchExperiment).where(
                ResearchExperiment.branch_id == branch_id, ResearchExperiment.status.in_(statuses),
            ))]


def awaits_experiment(session, branch_id):
    return session.scalar(select(ResearchExperiment.id).where(
        ResearchExperiment.branch_id == branch_id,
        ResearchExperiment.status.in_((*IN_FLIGHT, *PENDING)),
    ).limit(1)) is not None


def _drain(session, jobs, branch):
    if branch.pending_delivery_id:
        from knowledgeops_agent.research.deliveries import advance

        advance(session, jobs, session.get(ResearchDelivery, branch.pending_delivery_id))


def _collect(session, jobs, branch, row):
    """沿用历史摘录引用和修订；日志及代码不进入研发快照。"""
    owner = session.get(Run, row.propose_run_id)
    if not owner or owner.lifecycle_state != "active" or owner.user_deleted_at:
        return
    text = assets.canonical({"verdict": row.verdict, "metrics": row.metrics}).decode()
    excerpt = {
        "kind": "experiment", "title": row.specification["question"], "text": text,
        "start": 0, "end": len(text), "offset_unit": "characters", "experiment_id": row.id,
        "image": row.specification["image"], "input_sha256": row.specification["input_sha256"],
        "script_sha256": row.script_sha256,
    }
    row.evidence_id = jobs.save_artifact(owner.id, "research_excerpt", assets.canonical(excerpt).decode(), session=session)
    head = session.get(ResearchRevision, branch.head_revision_id)
    revision = _append(session, branch, {
        **head.state, "provenance_refs": [*head.state.get("provenance_refs", []), {
            "kind": "experiment_result", "artifact_id": row.evidence_id,
        }],
    }, parent=head, reason="收录经核验的独立实验结果", origin="experiment_result", actor="system")
    jobs._event(session, owner, "research_experiment_collected", {"experiment_id": row.id, "evidence_id": row.evidence_id})
    return revision


def _baseline(session, series):
    if not series.baseline_experiment_id:
        return None
    row = session.get(ResearchExperiment, series.baseline_experiment_id)
    if not row or row.series_id != series.id or row.verdict != "keep":
        _conflict("实验基线不属于当前系列。")
    return row


def _review(session, jobs, branch, series, row, body):
    if row.verdict != "needs_review" or body.verdict_choice not in ("keep", "discard"):
        _conflict("请明确复核待确认的实验判定。")
    row.metrics, recommendation = metrics.compare(row.metrics["values"], series.metric_spec, _baseline(session, series))
    if body.verdict_choice == "keep":
        if recommendation != "keep":
            _conflict("该结果不满足硬约束或已不优于当前基线。")
        series.baseline_experiment_id = row.id
    row.verdict, row.reason = body.verdict_choice, body.reason or "人工复核完成。"
    return _collect(session, jobs, branch, row)


def act(sessions, task_id, attempt_id, body, *, jobs):
    profiles, ready = runtime.catalog(jobs, body.action in ("approve", "reproduce"))
    key = "research:experiment:user:" + fingerprint([task_id, attempt_id, body.operation_id])
    digest = fingerprint(body.model_dump(exclude={"operation_id"}))
    with sessions.begin() as session:
        lock_control(session)
        if (prior := _read_receipt(session, key, digest)) is not None:
            return prior
        task, branch, row = attempt_for(session, task_id, attempt_id)
        require_writable_branch(branch)
        if not row.series_id and body.action != "acknowledge_stop":
            _conflict("历史实验仅供查阅。")
        series = session.get(ResearchExperimentSeries, row.series_id) if row.series_id else None
        if (row.series_id and (not series or series.status != "locked" or series.branch_id != branch.id)):
            _conflict("实验系列无效，请重新核对。")
        if (body.expected_control_version not in (None, task.control_version)
                or body.expected_revision_id not in (None, branch.head_revision_id)):
            _conflict("任务、分支或实验状态已变化，请重新核对。")
        revision = None
        if body.action in ("approve", "reproduce", "review_verdict", "record_ruled_out"):
            _writable(task, branch)
        if body.action == "approve":
            _enabled(jobs)
            if (row.status != "awaiting_approval" or row.source_control_version != task.control_version
                    or (row.ancestor_digest, row.brief_digest) != _scope(session, branch, row.target_node_id)):
                _conflict("实验前提或审批状态已改变，请重新核对。")
            runtime.approve(session, series, row, profiles, ready)
            row.reason=None
        elif body.action in ("reject", "cancel"):
            if row.status not in (*PENDING, "running", "dispatched") or (
                body.action == "reject" and row.status != "awaiting_approval"
            ):
                _conflict("当前状态不能撤回或拒绝该实验。")
            _cancel(row, body.reason or "已撤回本次实验授权。")
            if row.status == "cancelled":
                _wake_autopilot(session, jobs, row)
            if series.auto_loop_config.get("active_attempt_id") == row.id:
                loop.stop(series, "已撤回本次实验授权。")
        elif body.action == "acknowledge_stop":
            if row.status != "unknown" or not body.reason.strip():
                _conflict("请先核对执行器确实已停止，并记录核对依据。")
            row.export_bytes = 0
            row.failure_category="cancelled"
            row.status, row.reason = "cancelled", "用户确认已停止，原结果未知。" + body.reason
            from knowledgeops_agent.research.autopilot import clear_external

            clear_external(session, branch.id, row.id)
            _wake_autopilot(session, jobs, row)
            _drain(session, jobs, branch)
        elif body.action == "reproduce":
            _enabled(jobs)
            if approval_expired(session, task, branch, row):
                _cancel(row, "实验前提已改变，原审批失效。")
            if row.status not in ("completed", "failed", "timed_out", "cancelled", "stale"):
                _conflict("请在实验结束后再复现。")
            source = row
            helpers = row.helper_files
            row = _attempt(session, task, branch, series, row.propose_run_id, row.hypothesis_delta,
                           new_id(), row.script_key, row.script_sha256, row.id, reproduced=row.id)
            row.helper_files=helpers
            row.code_source, row.code_commit_sha = source.code_source, source.code_commit_sha
            row.coding_delegation_id = source.coding_delegation_id
            row.coding_agent_label = source.coding_agent_label
        elif body.action == "review_verdict":
            revision = _review(session, jobs, branch, series, row, body)
        elif body.action == "record_ruled_out":
            revision = maps.record_ruled_out(session, task, branch, row, body.reason)
        else:
            raise ValueError("未知实验操作。")
        session.flush()
        result = _save_receipt(session, key, digest, view(row))
        if revision:
            notify_revision(session, task, branch, revision)
        _emit(session, task, branch, series, row)
    _dispatch(jobs, result)
    return result


def _wake_autopilot(session, jobs, row):
    """持有主控制锁，在同一事务消费等待引用、创建外盒，提交后才可派发。"""
    from knowledgeops_agent.research import autopilot

    session.flush()
    autopilot.on_async_settled(
        session, jobs, locked=True, kind="experiment", ref_id=row.id, branch_id=row.branch_id
    )


def _claim(jobs, eid):
    profiles, ready = runtime.catalog(jobs, True)
    with jobs.sessions.begin() as session:
        lock_control(session)
        row = session.get(ResearchExperiment, eid)
        if not row or row.status != "approved" or not row.series_id:
            return None
        branch = session.get(ResearchBranch, row.branch_id)
        task = session.get(ResearchTask, branch.task_id)
        series = session.get(ResearchExperimentSeries, row.series_id)
        try:
            _writable(task, branch)
            ancestor, _ = _scope(session, branch, row.target_node_id)
            if ancestor != row.ancestor_digest or series.status != "locked" or series.branch_id != branch.id:
                _conflict("实验前提已变化。")
        except ResearchConflict:
            _cancel(row, "实验前提已变化，未执行。")
            _wake_autopilot(session, jobs, row)
            if series.auto_loop_config.get("active_attempt_id") == eid:
                loop.stop(series, row.reason)
            _emit(session, task, branch, series, row)
            return None
        try:
            p = runtime.validate(
                profiles, row.runtime_profile, series.verifier_mode, series.timeout_seconds
            )
            if p.runner_kind != series.runner_kind:
                raise AssetError(409, "invalid_runtime_profile")
            storage.mounts(session, series)
            if p.pool != "cpu_lite":
                state = ready.get(p.id)
                if state == "image_missing":
                    raise AssetError(409, "runtime_profile_unavailable")
                if state != "ready":
                    # 重启、探活短暂失联或显卡暂不可用都不消费原审批。
                    return None
            cfg = runtime.settings(jobs) if hasattr(jobs, "runtime_services") else None
            if not runtime.acquire(session, row, p, cfg):
                return None
        except AssetError as exc:
            if exc.code == "quota_exceeded":
                return None
            _cancel(row, exc.code)
            _wake_autopilot(session, jobs, row)
            row.failure_category = "infra_error"
            if series.auto_loop_config.get("active_attempt_id") == eid:
                loop.stop(series, exc.code)
            _emit(session, task, branch, series, row)
            return None
        row.started_at = row.dispatched_at = jobs.now()
        row.status = "running" if p.pool == "cpu_lite" else "dispatched"
        _emit(session, task, branch, series, row)
        return row.series_id


def _run(jobs, runner, request):
    """阻塞式 HTTP 调用与控制检测分离；等待中无会话占用，无 PG 锁。"""

    def cancelled():
        with jobs.sessions() as session:
            status = session.scalar(
                select(ResearchExperiment.status).where(
                    ResearchExperiment.id == request.attempt_id,
                )
            )
        return status != "running"

    return heavy.monitor_http(
        runner, request.attempt_id, lambda: runner.execute(request), cancelled
    )


def _settle(session, jobs, eid, result, artifacts, values, error, extra=None):
    lock_control(session)
    row = session.get(ResearchExperiment, eid)
    if not row or row.status not in ("dispatched","running", "cancel_requested"):
        return
    branch = session.get(ResearchBranch, row.branch_id)
    task = session.get(ResearchTask, branch.task_id)
    series = session.get(ResearchExperimentSeries, row.series_id)
    row.finished_at = series.updated_at = jobs.now()
    row.artifacts = artifacts
    revision = None
    if result is None:
        row.status, row.reason = "unknown", "执行器失联或无法核对回执，请核对隔离进程。"
    else:
        row.exit_code, row.duration_ms = result.exit_code, result.duration_ms
        if values is not None:
            row.metrics, verdict = metrics.compare(values, series.metric_spec, _baseline(session, series))
        if result.cancelled:
            row.status, row.reason = "cancelled", "隔离执行器已确认回收。"
        elif (row.status == "cancel_requested" or branch.archived_at or task.deleted_at
              or task.status != "open" or branch.pending_delivery_id):
            row.status, row.reason = "stale", "结果已迟到或授权已撤回，仅保留回执。"
        elif result.timed_out or result.exit_code or values is None:
            row.status = "timed_out" if result.timed_out else "failed"
            row.verdict = "crash"
            row.reason = error or ("执行超时。" if result.timed_out else "执行失败，或指标输出无效。")
        else:
            row.status = "completed"
            try:
                same_scope = _scope(session, branch, row.target_node_id) == (row.ancestor_digest, row.brief_digest)
            except ResearchConflict:
                # 节点消失或前提断链也保留执行回执和产物，只禁止自动采纳。
                same_scope = False
            if not same_scope:
                row.verdict, row.reason = "needs_review", "实验期间简报或前提已变化，请人工复核。"
            else:
                row.verdict = verdict
                if verdict == "keep":
                    series.baseline_experiment_id = row.id
                revision = _collect(session, jobs, branch, row)
    extra = extra or {}
    if result:
        row.runtime_image_digest = result.image_digest
        row.failure_category = result.failure_category or {
            "failed": "runtime_error",
            "cancelled": "cancelled",
            "timed_out": "timeout",
        }.get(row.status)
    else:
        row.failure_category = "infra_error"
    if row.export_bytes and result is not None:
        from datetime import timedelta

        lock_control(session, "compute_assets_quota")
        export = extra.pop("export", None)
        row.export_bytes = 0
        if row.status == "completed" and export:
            row.export_staging_relpath = ".exp-staging/" + eid
            row.export_expires_at = utcnow() + timedelta(
                hours=runtime.settings(jobs).experiment_export_staging_ttl_hours
            )
            row.export_bytes = export["bytes"]
            extra["export"] = export
    row.receipt = {
        **extra,
        "status": row.status, "attempt_id": eid, "script_sha256": row.script_sha256,
        "verifier_sha256": series.verifier_sha256, "input_sha256": row.specification["input_sha256"],
    }
    _wake_autopilot(session, jobs, row)
    loop.advance(session, jobs, task, branch, series, row, result.stderr if result else b"")
    _drain(session, jobs, branch)
    if revision:
        notify_revision(session, task, branch, revision)
    _emit(session, task, branch, series, row)


def execute(jobs, attempt_id, runner: ExperimentRunner):
    """先短事务认领，再事务外运行，最后先安装产物、后取控制锁比较最新基线。"""
    sid = _claim(jobs, attempt_id)
    if not sid:
        return
    error = None
    extra = {}
    large = False
    try:
        with jobs.sessions() as session:
            series = session.get(ResearchExperimentSeries, sid)
            row = session.get(ResearchExperiment, attempt_id)
            request = assets.request_for(session, series, row)
            spec = series.metric_spec
            large = series.runner_kind == "provisioner-v1"
            limit = row.export_bytes
            profile_id, mode = series.runtime_profile, series.verifier_mode
            owner = row.propose_run_id
            git_root = session.info["file_store"].root if row.code_source == "git_commit" else None
        if git_root is not None:
            request = assets.resolve_git_request(request, git_root, row, large)
        if large:
            p = runtime.catalog(jobs)[0][profile_id]
            extra["memory_mb"] = p.memory_mb
            settings = runtime.settings(jobs)

            def control(stage, key):
                with jobs.sessions.begin() as s:
                    current = s.get(ResearchExperiment, attempt_id)
                    if not current or current.status not in ("running", "dispatched"):
                        return True
                    if (
                        current.external_job_id != key
                        or (current.receipt or {}).get("execution_stage") != stage
                    ):
                        lock_control(s)
                        s.refresh(current)
                        if current.status not in ("running", "dispatched"):
                            return True
                        current.status = "running"
                        current.external_job_id = key
                        current.receipt = {"execution_stage": stage}
                return False

            if control("stage1", attempt_id + "-stage1"):
                result = RunnerResult(cancelled=True)
            else:
                if not p.supports_export:
                    limit = p.max_output_mb << 20
                result = heavy.execute(settings, request, p, mode, limit, runner, control)
                control("settling", None)
                if p.supports_export and not result.exit_code:
                    path = settings.compute_assets_root / ".exp-staging" / attempt_id
                    if path.exists():
                        files = heavy.scan(path)
                        size = sum(f["size"] for f in files)
                        if size > limit:
                            result = RunnerResult(
                                exit_code=-1, failure_category="disk_quota_exceeded"
                            )
                        elif size:
                            extra["export"] = dict(
                                bytes=size,
                                file_count=len(files),
                                sample_paths=[f["path"] for f in files[:10]],
                            )
        else:
            result = _run(jobs, runner, request)
    except RunnerUnavailable:
        result = None
    except (OSError, ValueError, KeyError, TypeError, AssetError):
        result = RunnerResult(exit_code=-1)
        error = "输入、脚本或裁判摘要核验失败，已拒绝执行。"
    values, artifacts = None, []
    with jobs.sessions.begin() as session:
        if large and result is not None:
            from .runtime_logs import archive

            # 先取得安装共享锁，日志和产物都安装完毕后才由 _settle 取得控制锁。
            try:
                result, extra["logs"] = archive(jobs, owner, attempt_id, result, session=session)
            except (OSError, ValueError, KeyError):
                # 归档与指标各自结算，日志盘不可写时仍保留有效成绩。
                extra["log_error"] = "日志归档失败。"
        if result is not None:
            try:
                artifacts = assets.publish(session, sid, attempt_id, result)
                if not error:
                    values = metrics.parse_metrics(result.artifacts.get("metrics.json"), spec)
            except (ValueError, OSError):
                error = "实验产物校验或安装失败。"
        _settle(session, jobs, attempt_id, result, artifacts, values, error, extra)
    if large and result is not None:
        from .exports import clean

        clean(jobs.runtime_services, attempt_id)


def recover_in_session(session, jobs):
    """启动时已持控制锁：未领取的自动批准需撤回，无尝试的排队间隙也须收敛。"""
    reason = "服务重启，自动迭代已停止，请核对后重新开启。"
    for series in session.scalars(select(ResearchExperimentSeries).where(
        ResearchExperimentSeries.auto_loop_config["enabled"].as_boolean().is_(True),
    )):
        branch = session.get(ResearchBranch, series.branch_id)
        task = session.get(ResearchTask, branch.task_id)
        cfg = series.auto_loop_config
        agent_id = cfg.get("agent_run_id") or cfg.get("pending_run_id")
        agent = session.get(Run, agent_id) if agent_id else None
        active = cfg.get("active_attempt_id")
        row = session.get(ResearchExperiment, active) if active else None
        loop.stop(series, reason)
        if (agent and agent.origin == "automatic" and agent.status in {"queued", "running", "paused", "interrupted"}
                and agent.input_data.get("research", {}).get("experiment_series_id") == series.id):
            jobs.cancel(agent.id, session=session, stop_reason=reason)
        if row and row.series_id == series.id and row.branch_id == branch.id and row.status == "approved":
            _cancel(row, reason)
            _drain(session, jobs, branch)
            _emit(session, task, branch, series, row)
        else:
            _emit(session, task, branch, series)
    rows = list(session.scalars(select(ResearchExperiment).where(
        ResearchExperiment.status.in_(("running", "dispatched", "cancel_requested")),
    )))
    for row in rows:
        series = session.get(ResearchExperimentSeries, row.series_id) if row.series_id else None
        branch = session.get(ResearchBranch, row.branch_id)
        task = session.get(ResearchTask, branch.task_id)
        row.status, row.reason = "unknown", "服务曾中断，请确认原实验进程是否已经停止。"
        _drain(session, jobs, branch)
        _emit(session, task, branch, series, row)
    return len(rows)


def recover(jobs):
    """仅由持有独占执行租约的启动流程调用。已发出的执行身份不可重投。"""
    with jobs.sessions.begin() as session:
        lock_control(session)
        pending = list(
            session.scalars(
                select(ResearchExperiment.external_job_id).where(
                    ResearchExperiment.status.in_(
                        ("running", "dispatched", "cancel_requested", "unknown")
                    ),
                    ResearchExperiment.external_job_id.is_not(None),
                )
            )
        )
        count = recover_in_session(session, jobs)
    if (
        pending
        and hasattr(jobs, "runtime_services")
        and runtime.settings(jobs).sandbox_provisioner_enabled
    ):
        from knowledgeops_agent.core import runtime_profiles as rt

        for key in pending:
            try:
                with rt.connection(runtime.settings(jobs)) as client:
                    client.post("/jobs/" + key + "/cancel", timeout=12)
            except Exception as exc:
                logger.warning("编排器取消未确认 (%s)", type(exc).__name__)
    return count
