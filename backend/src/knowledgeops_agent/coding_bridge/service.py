"""管理、委派和采纳。所有命令重放先比对参数，再验证最新状态。"""

import secrets

from sqlalchemy import func, select

from knowledgeops_agent.app.conversations import fingerprint
from knowledgeops_agent.app.runs.control import lock_control
from knowledgeops_agent.persistence import models as db
from knowledgeops_agent.research import experiment_loop as loop
from knowledgeops_agent.research import experiments as exp
from knowledgeops_agent.research.git_code_source import CodingRepoStore
from knowledgeops_agent.research.service import ResearchConflict, _read_receipt, _save_receipt

from . import contracts as api
from . import relay, state
from .state import ACTIVE, B, D, Q, conflict, current, notify


def enabled(svc):
    if not svc.settings.coding_bridge_enabled:
        raise PermissionError("外部编码已关闭")


def view(cls, row):
    return cls.model_validate(row).model_dump(mode="json")


def bridge(b, online):
    return {
        **view(api.CodingBridgeView, b),
        "online": bool(online and online == b.active_connection_id and b.status == "online"),
    }


def online_id(svc):
    with svc.sessions() as s:
        cid = s.scalar(select(B.active_connection_id).where(B.status == "online"))
    return cid if relay.lease(svc, cid) else None


def status(svc):
    on = svc.settings.coding_bridge_enabled
    with svc.sessions() as s:
        b = current(s)
        rows = [
            view(api.CodingDelegationBrief, d)
            for d in s.scalars(select(D).where(D.status.in_(ACTIVE)))
        ]
    cid = b.active_connection_id if b and on else None
    return dict(
        feature_enabled=on,
        configured=b is not None,
        bridge=bridge(b, cid if relay.lease(svc, cid) else None) if b else None,
        active_delegations=rows,
        active_acp_count=len(rows),
    )


def write(svc, scope, body, apply, install=None):
    enabled(svc)
    key = "coding:" + fingerprint([*scope, body.operation_id])
    digest = fingerprint(body.model_dump(exclude={"operation_id"}))
    with svc.sessions.begin() as s:
        # 与原实验提案一样，在控制锁前完成 FileStore 安装，事务结束才释放安装租约。
        installed = install(s) if install else None
        lock_control(s)
        prior = _read_receipt(s, key, digest)
        if prior is not None:
            if scope == ["pair"]:
                conflict("bridge_already_configured", "配对令牌仅在生成时显示一次。")
            return prior
        result = apply(s, installed) if install else apply(s)
        receipt = {k: v for k, v in result.items() if k != "pairing_token"}
        _save_receipt(s, key, digest, receipt)
        return result


def manage(svc, kind, body):
    enabled(svc)
    cid = online_id(svc)

    def apply(s):
        b = current(s)
        if kind == "pair":
            if b:
                conflict("bridge_already_configured", "请先撤销原连接器。")
            token = "rwb_" + secrets.token_hex(32)
            b = B(
                label=body.label,
                token_hash=relay.sha(token),
                token_prefix=token[:12],
                max_auto_clarify_rounds=svc.settings.coding_bridge_default_clarify_rounds,
            )
            s.add(b)
            s.flush()
            return dict(
                bridge=bridge(b, None),
                pairing_token=token,
                bridge_command_hint="rw-bridge run --url http://localhost:8787",
            )
        if not b or b.revision != body.expected_revision:
            conflict("revision_conflict", "连接器设置已变化。")
        b.revision += 1
        b.updated_at = db.utcnow()
        if kind == "settings":
            for k, v in body.model_dump(
                exclude={"operation_id", "expected_revision"}, exclude_none=True
            ).items():
                setattr(b, k, v)
            return bridge(b, cid)
        state.require_idle(s)
        state.offline(s, b)
        for pending in s.scalars(
            select(D).where(
                D.status == "awaiting_approval", (D.bridge_id == b.id) | D.bridge_id.is_(None)
            )
        ):
            state.finish(s, pending, "cancelled", "连接器已撤销，请重新发起。")
        b.status = "revoked"
        b.revoked_at = db.utcnow()
        return dict(
            configured=False,
            bridge=None,
            active_delegations=[],
            active_acp_count=0,
            feature_enabled=True,
        )

    return write(svc, [kind], body, apply)


def get(s, tid, did):
    d = s.get(D, did)
    if not d or d.task_id != tid:
        raise KeyError("没有找到委派")
    return d


def detail(s, d):
    return dict(
        delegation=view(api.CodingDelegationView, d),
        clarifications=[
            view(api.CodingClarificationView, q)
            for q in s.scalars(select(Q).where(Q.delegation_id == d.id).order_by(Q.round_no))
        ],
    )


def validate(s, d, expected=None):
    task, branch, series = exp.series_for(s, d.task_id, d.series_id)
    if branch.id != d.branch_id:
        raise KeyError("分支不匹配")
    exp._writable(task, branch)
    if d.ancestor_digest and d.brief_digest:
        try:
            changed = exp._scope(s, branch, series.target_node_id) != (
                d.ancestor_digest,
                d.brief_digest,
            )
        except ResearchConflict:
            changed = True
    else:
        changed = branch.head_revision_id != d.source_revision_id
    if (
        expected not in (None, task.control_version)
        or task.control_version != d.source_control_version
        or changed
    ):
        conflict("revision_conflict", "研发前提已改变，请重新发起。")
    if series.status != ("draft" if d.repo_role == "verifier" else "locked"):
        conflict("series_status_mismatch", "请核对裁判锁定状态。")
    if d.parent_experiment_id:
        parent = s.get(db.ResearchExperiment, d.parent_experiment_id)
        if not parent or parent.series_id != series.id or d.repo_role != "candidate":
            raise ValueError("父实验不属于该候选系列")
    return task, branch, series


def begin(s, d, cid):
    b = current(s)
    if not b or not cid or b.active_connection_id != cid or b.id != d.bridge_id:
        conflict("bridge_offline", "连接器未上线。")
    agent = b.capabilities.get("agents", {}).get(d.agent_kind, {})
    if agent.get("available") is not True:
        conflict("agent_unavailable", "本机工具不可用。")
    if s.scalar(select(D.id).where(D.series_id == d.series_id, D.status.in_(ACTIVE))):
        conflict("series_delegation_busy", "当前系列已有在途委派。")
    if (
        s.scalar(select(func.count()).select_from(D).where(D.status.in_(ACTIVE)))
        >= b.max_concurrent_acp
    ):
        conflict("acp_concurrency_limit_reached", "已达同时编码会话数上限。")
    d.status = "preparing"
    d.started_at = db.utcnow()
    s.flush()
    state.command(s, d, type="workspace.prepare")


def make(s, task, branch, series, body, cid, origin="manual", run=None):
    b = current(s)
    if not b:
        conflict("bridge_offline", "连接器尚未配对。")
    cfg = series.auto_loop_config
    if cfg.get("enabled") and origin != "auto_loop":
        conflict("experiment_busy", "请先结束自动迭代。")
    d = D(
        id=db.new_id(),
        task_id=task.id,
        branch_id=branch.id,
        series_id=series.id,
        bridge_id=b.id,
        status="awaiting_approval",
        source_revision_id=branch.head_revision_id,
        source_control_version=task.control_version,
        repo_role=body.repo_role,
        agent_kind=body.agent_kind,
        agent_model=body.agent_model,
        goal=body.goal,
        parent_experiment_id=body.parent_experiment_id,
        origin=origin,
        propose_run_id=run.id if run else None,
        timeout_seconds=body.timeout_seconds or b.default_timeout_seconds,
        max_auto_clarify_rounds=body.max_auto_clarify_rounds or b.max_auto_clarify_rounds,
    )
    d.ancestor_digest, d.brief_digest = exp._scope(s, branch, series.target_node_id)
    validate(s, d, body.expected_control_version)
    s.add(d)
    if origin != "agent_proposed":
        begin(s, d, cid)
    if origin == "auto_loop":
        series.auto_loop_config = {**cfg, "pending_run_id": None, "coding_delegation_id": d.id}
    s.flush()
    notify(s, d)
    return d


def create(svc, tid, sid, body):
    enabled(svc)
    cid = online_id(svc)
    return write(
        svc,
        ["create", tid, sid],
        body,
        lambda s: detail(s, make(s, *exp.series_for(s, tid, sid), body, cid)),
    )


def propose_coding_delegation(
    jobs,
    run_id,
    worker_id,
    call_id,
    series_id,
    repo_role,
    goal,
    agent_kind="antigravity",
    agent_model=None,
    parent_experiment_id=None,
    timeout_seconds=None,
):
    svc = jobs.runtime_services
    enabled(svc)
    if not call_id:
        raise ValueError("缺少工具调用标识")
    key = "coding:propose:" + fingerprint([run_id, call_id])
    digest = fingerprint(
        [series_id, repo_role, goal, agent_kind, agent_model, parent_experiment_id, timeout_seconds]
    )
    cid = online_id(svc)
    with jobs.sessions.begin() as s:
        lock_control(s)
        if prior := _read_receipt(s, key, digest):
            return prior
        root, task, branch = exp._main(s, jobs, run_id, worker_id)
        series = s.get(db.ResearchExperimentSeries, series_id)
        if not series or series.branch_id != branch.id:
            raise KeyError("当前分支没有此系列")
        from knowledgeops_agent.research import autopilot

        ap = autopilot.by_run(s, root)
        origin = "agent_proposed"
        if ap and ap.auto_external_coding:
            origin = "autopilot"
            agent_kind, agent_model, timeout_seconds = ap.external_agent, None, None
        if loop.validate_agent(s, root):
            cfg = series.auto_loop_config
            if (
                repo_role != "candidate"
                or cfg.get("allow_external_coding") is not True
                or cfg.get("pending_run_id") != root.id
                or cfg["used_total_executions"] >= cfg["max_total_executions"]
            ):
                raise PermissionError("本轮未授权自动编码")
            origin = "auto_loop"
            agent_kind = cfg.get("external_agent") or (
                current(s).default_agent if current(s) else "antigravity"
            )
            agent_model = cfg.get("external_model")
            timeout_seconds = None
        body = api.CreateCodingDelegationRequest(
            operation_id=key,
            repo_role=repo_role,
            goal=goal,
            agent_kind=agent_kind,
            agent_model=agent_model,
            parent_experiment_id=parent_experiment_id,
            timeout_seconds=timeout_seconds,
            expected_control_version=task.control_version,
        )
        s.flush()
        try:
            with s.begin_nested():
                d = make(s, task, branch, series, body, cid, origin, root)
        except ResearchConflict as exc:
            if not ap or exc.code not in {
                "bridge_offline",
                "agent_unavailable",
                "acp_concurrency_limit_reached",
                "series_delegation_busy",
            }:
                raise
            autopilot.decision(
                ap,
                "bridge_offline",
                "连接器离线或忙碌，请检查连接器。",
                node_id=series.target_node_id,
                ref_id=series_id,
            )
            autopilot.notify(s, ap)
            return _save_receipt(
                s, key, digest, dict(status="bridge_offline", instruction="请绕行其他议题。")
            )
        if ap:
            if origin == "autopilot":
                autopilot.track(ap, "coding", d.id, series)
            else:
                autopilot.decision(
                    ap, "coding", "请确认外部编码委派", node_id=series.target_node_id, ref_id=d.id
                )
            autopilot.notify(s, ap)
        return _save_receipt(s, key, digest, view(api.CodingDelegationView, d))


def adopt(svc, tid, did, body, automatic):
    # Git 读取及 AST 检查在任何 PG 写事务之前。回执重放不依赖仓库仍然存在。
    submitting = body.action == "submit_experiment"
    with svc.sessions() as s:
        d = get(s, tid, did)
        if (
            d.status != "completed"
            or d.preflight_status != "passed"
            or d.repo_role != ("candidate" if submitting else "verifier")
        ):
            conflict("preflight_required", "仅可采纳通过准入的对应版本。")
        store = s.info["file_store"]
    files = CodingRepoStore(store.root).scan(d.series_id, d.repo_role, d.result_commit_sha)
    profiles, ready = exp.runtime.catalog(svc.jobs, True) if submitting else (None, None)
    cid = online_id(svc) if automatic else None
    eid = db.new_id() if submitting else None

    def install(s):
        return exp.assets.put_script(s, d.series_id, files[0]["content"], eid)

    def apply(s, installed):
        row = get(s, tid, did)
        task, branch, series = validate(s, row, body.expected_control_version)
        if (
            row.status != "completed"
            or row.result_commit_sha != d.result_commit_sha
            or row.applied_experiment_id
        ):
            conflict("already_applied", "该版本已送评或作废。")
        cfg = series.auto_loop_config
        if automatic and not (
            cid
            and row.bridge_id
            and (paired := s.get(B, row.bridge_id))
            and paired.active_connection_id == cid
            and row.origin == "auto_loop"
            and cfg.get("enabled")
            and cfg.get("allow_external_coding")
            and cfg.get("coding_delegation_id") == did
            and cfg.get("agent_run_id") == row.propose_run_id
            and cfg["used_total_executions"] < cfg["max_total_executions"]
        ):
            raise PermissionError("自动授权已失效")
        if not automatic and cfg.get("enabled"):
            conflict("experiment_busy", "请先停止自动迭代。")
        if submitting:
            exp._enabled(svc.jobs)
        key, digest = installed
        result = dict(experiment=None, series=None)
        attempt = None
        if not submitting:
            series.verifier_key = key
            series.verifier_sha256 = digest
            series.verifier_commit_sha = row.result_commit_sha
            series.updated_at = db.utcnow()
            result["series"] = exp.series_view(s, series)
        else:
            attempt = exp._attempt(
                s,
                task,
                branch,
                series,
                row.propose_run_id or series.created_by_run_id,
                body.hypothesis_delta or row.goal,
                eid,
                key,
                digest,
                row.parent_experiment_id,
            )
            attempt.code_source = "git_commit"
            attempt.code_commit_sha = row.result_commit_sha
            attempt.coding_delegation_id = did
            attempt.coding_agent_label = row.agent_kind
            attempt.helper_files = [
                {k: v for k, v in f.items() if k != "content"} for f in files[1:]
            ]
            exp.runtime.approve(s, series, attempt, profiles, ready)
            row.applied_experiment_id = eid
            if automatic:
                series.auto_loop_config = {
                    **cfg,
                    "active_attempt_id": eid,
                    "coding_delegation_id": None,
                }
            s.flush()
            result["experiment"] = exp.view(attempt)
            relay.after(s, lambda: exp._dispatch(svc.jobs, result["experiment"]))
        notify(s, row)
        exp._emit(s, task, branch, series, attempt)
        return dict(**result, delegation=view(api.CodingDelegationView, row))

    return apply, install


def action(svc, tid, did, body, *, automatic=False):
    enabled(svc)
    scope = ["auto" if automatic else "action", tid, did]
    kind = body.action
    if kind in ("submit_experiment", "apply_verifier"):
        with svc.sessions() as s:
            if prior := _read_receipt(
                s,
                "coding:" + fingerprint([*scope, body.operation_id]),
                fingerprint(body.model_dump(exclude={"operation_id"})),
            ):
                return prior
        return write(svc, scope, body, *adopt(svc, tid, did, body, automatic))
    cid = online_id(svc)

    def apply(s):
        d = get(s, tid, did)
        if body.expected_control_version not in (None, s.get(db.ResearchTask, tid).control_version):
            conflict("revision_conflict", "任务版本已变化。")
        if kind == "approve" and d.status == "awaiting_approval":
            _, _, series = validate(s, d)
            if series.auto_loop_config.get("enabled"):
                conflict("experiment_busy", "存在自动迭代。")
            begin(s, d, cid)
        elif (kind == "reject" and d.status == "awaiting_approval") or (
            kind == "cancel" and d.status in (*ACTIVE, "awaiting_approval")
        ):
            state.finish(s, d, "cancelled", "用户已拒绝或停止编码。")
        elif (
            kind == "discard"
            and d.status == "completed"
            and not d.applied_experiment_id
            and s.get(db.ResearchExperimentSeries, d.series_id).verifier_commit_sha
            != d.result_commit_sha
        ):
            d.status = "discarded"
        elif kind == "steer" and d.status == "running" and d.acp_session_id and body.message:
            state.enqueue_steer(s, d.id, body.message)
            state.command(s, d, type="delegation.steer")
        else:
            conflict("invalid_transition", "当前状态不能执行此操作。")
        if kind not in ("cancel", "reject"):
            notify(s, d)
        return dict(delegation=view(api.CodingDelegationView, d), experiment=None, series=None)

    return write(svc, scope, body, apply)


def permission(svc, tid, did, body):
    def apply(s):
        d = get(s, tid, did)
        if d.status != "awaiting_permission" or not d.pending_permission:
            conflict("permission_not_pending", "没有待确认权限")
        p = d.pending_permission
        outcome = {"outcome": "cancelled"}
        if body.decision == "allow":
            option = next(
                (
                    v
                    for v in p["options"]
                    if v["kind"] in ("allow_once", "allow_always")
                    and (
                        v["optionId"] == body.option_id
                        or not body.option_id
                        and v["kind"] == "allow_once"
                    )
                ),
                None,
            )
            if not option:
                raise ValueError("请明确选择允许的动作")
            outcome = dict(outcome="selected", optionId=option["optionId"])
        else:
            rejects = [v for v in p["options"] if v["kind"] in ("reject_once", "reject_always")]
            option = next((v for v in rejects if v["optionId"] == body.option_id), None)
            option = option or next((v for v in rejects if v["kind"] == "reject_once"), None)
            if option or rejects:
                outcome = dict(outcome="selected", optionId=(option or rejects[0])["optionId"])
        state.command(
            s,
            d,
            channel="acp",
            payload=dict(jsonrpc="2.0", id=p["id"], result=dict(outcome=outcome)),
        )
        d.status = "running"
        d.pending_permission = None
        notify(s, d)
        return view(api.CodingDelegationView, d)

    return write(svc, ["permission", tid, did], body, apply)
