"""分支推进控制。所有写入口共享主控制锁，推送由现有会话叶子锁延迟提交。"""

from copy import deepcopy

from sqlalchemy import and_, or_, select
from sqlalchemy.exc import SQLAlchemyError

from knowledgeops_agent.app.conversations import fingerprint
from knowledgeops_agent.app.runs.control import lock_control
from knowledgeops_agent.app.runs.conversation_events import append_conversation_event
from knowledgeops_agent.app.runs.service import RunStopped
from knowledgeops_agent.persistence import models as db
from knowledgeops_agent.research import docs, execution, experiment_loop, maps, plan_mode
from knowledgeops_agent.research.contracts import AutopilotSessionView, ResearchEvaluationView
from knowledgeops_agent.research.execution_settings import (
    CHECKPOINTS,
    HARD_SESSION_MODEL_STEPS,
    settings,
)
from knowledgeops_agent.research.service import (
    ResearchConflict,
    _append,
    _read_receipt,
    _save_receipt,
    notify_revision,
)
from knowledgeops_agent.research.stuck import ResearchStuckDetector

Session = db.ResearchAutopilotSession
Evaluation = db.ResearchEvaluationRun
LIVE = ("running", "waiting_async", "evaluating")
PAUSED = ("blocked_user", "checkpoint_paused", "interrupted")
ACTIVE = LIVE + PAUSED
CODING_HOLD = ("awaiting_permission", "awaiting_user_clarification")
CODING_DONE = ("completed", "failed", "cancelled", "timed_out", "interrupted", "discarded")
CODING_WAIT_REASON = "外部编码等待人工处理。"
SEGMENT_MODEL_STEPS = 100
SEGMENT_TOOL_CALLS = 240
SEGMENT_SEARCHES = 60
SEGMENT_ACTIVE_SECONDS = 3600
MAX_AUTO_EXP_PER_SEGMENT = 3
AUTO_EXP_NO_IMPROVE_LIMIT = 3


def enabled(jobs):
    return getattr(
        getattr(getattr(jobs, "runtime_services", None), "settings", None),
        "research_autopilot_enabled",
        True,
    )


def current(s, bid):
    return s.scalar(select(Session).where(Session.branch_id == bid, Session.status.in_(ACTIVE)))


def by_run(s, run):
    sid = run.input_data.get("autopilot_session_id")
    ap = s.get(Session, sid) if sid else None
    if (
        ap
        and ap.current_run_id == run.id
        and ap.branch_id == run.input_data["research"]["branch_id"]
        and ap.status in ("running", "evaluating")
    ):
        return ap


def budget(s, root):
    ap = by_run(s, root)
    if (
        not ap
        or ap.conversation_id != root.conversation_id
        or ap.task_id != root.input_data["research"]["task_id"]
    ):
        raise RunStopped("持续推进授权已结束。")
    return "autopilot:" + ap.grant_id


def rebind(run, branch):
    run.input_data = {
        **run.input_data,
        "research": {**run.input_data["research"], "research_revision_id": branch.head_revision_id},
    }


def notify(s, ap):
    ap.revision += 1
    ap.updated_at = db.utcnow()
    if ap.conversation_id:
        append_conversation_event(
            s,
            ap.conversation_id,
            "research_autopilot_updated",
            {
                "task_id": ap.task_id,
                "branch_id": ap.branch_id,
                "session_id": ap.id,
                "status": ap.status,
                "revision": ap.revision,
            },
            bridge=s.info.get("conversation_event_bridge"),
        )


def decision(ap, category, title, *, node_id=None, ref_id=None, **extra):
    for item in ap.pending_decisions:
        if (item["category"], item.get("node_id"), item.get("ref_id"), item["title"]) == (
            category,
            node_id,
            ref_id,
            title,
        ):
            return item
    item = dict(
        id=db.new_id(), category=category, title=title, node_id=node_id, ref_id=ref_id, **extra
    )
    ap.pending_decisions = [*ap.pending_decisions, item]
    return item


def record_asset(s, ap, kind, ref_id, title):
    if not any(x["ref_id"] == ref_id for x in ap.async_ledger):
        ap.async_ledger = [
            *ap.async_ledger,
            dict(kind=kind, ref_id=ref_id, title=title, created_at=db.utcnow().isoformat()),
        ]
        progress(ap)
        notify(s, ap)


def progress(ap):
    ap.stuck_state = {**ap.stuck_state, "progress": True, "idle": 0}


def clear_external(s, bid, ref_id):
    ap = current(s, bid)
    if ap and any(x.get("ref_id") == ref_id for x in ap.pending_decisions):
        ap.pending_decisions = [x for x in ap.pending_decisions if x.get("ref_id") != ref_id]
        notify(s, ap)


def remaining(ap, nodes):
    limited = set(ap.stuck_state.get("external_limits", [])) if ap else set()
    return [
        n
        for n in nodes.values()
        if n["required"] and n["status"] != "resolved" and n["id"] not in limited
    ]


def semantic(s, branch, state, nodes):
    result = {}
    if state.get("plan_status", "legacy") != "legacy" or state.get("plan_md"):
        result.update(
            plan_status=state.get("plan_status", "legacy"),
            plan_version=state.get("plan_version", 0),
        )
        if state.get("plan_md"):
            result["plan_md"] = state["plan_md"]
        if plan_mode.planning(state):
            result["instruction"] = (
                "当前仅可勘察或澄清，请单独调用 submit_research_plan 提交计划待批。"
            )
    if ap := current(s, branch.id):
        result["autopilot"] = dict(
            mode=ap.mode,
            status=ap.status,
            required_nodes_remaining=[
                {k: n[k] for k in ("id", "question", "status")} for n in remaining(ap, nodes)
            ],
            pending_decision_count=len(ap.pending_decisions),
            async_ledger_count=len(ap.async_ledger),
            allow_auto_experiment=ap.status == "running" and bool(s.info.get("sandbox_enabled")),
            allow_auto_external_coding=ap.status == "running" and ap.auto_external_coding,
            external_agent=ap.external_agent,
        )
    return result


def evaluations(s, bid, delivery_id=None, limit=5):
    stmt = select(Evaluation).where(Evaluation.branch_id == bid)
    if delivery_id:
        stmt = stmt.where(Evaluation.delivery_id == delivery_id)
    return [
        {
            **{
                k: getattr(e, k)
                for k in ResearchEvaluationView.model_fields
                if not k.endswith("_at")
            },
            "created_at": e.created_at.isoformat(),
            "completed_at": e.completed_at.isoformat() if e.completed_at else None,
        }
        for e in s.scalars(stmt.order_by(Evaluation.created_at.desc()).limit(limit))
    ]


def view(s, jobs, b):
    s.flush()
    ap = current(s, b.id)
    head = s.get(db.ResearchRevision, b.head_revision_id)
    state = head.state
    nodes = maps.load(s, head)
    total = sum(n["required"] for n in nodes.values())
    todo = remaining(ap, nodes)
    blocked = {x.get("node_id") for x in ap.pending_decisions} if ap else set()
    return dict(
        plan_status=state.get("plan_status", "legacy"),
        plan_version=state.get("plan_version", 0),
        plan_md_present=bool(state.get("plan_md")),
        plan_meta=state.get("plan_meta", {}),
        active_session={k: getattr(ap, k) for k in AutopilotSessionView.model_fields}
        if ap
        else None,
        required_progress=dict(
            done=total - len(todo), total=total, blocked=sum(n["id"] in blocked for n in todo)
        ),
        recent_evaluations=evaluations(s, b.id),
        feature_enabled=enabled(jobs),
    )


def _attach(s, ap, run):
    from knowledgeops_agent.sources.deep_search import update_deep_search_state

    ap.segment_index += 1
    ap.segment_exp_runs = 0
    ap.current_run_id = run.id
    ap.status = "running"
    ap.stop_reason = None
    ap.stuck_state = {**ap.stuck_state, "segment_steps": 0, "seen": []}
    run.input_data = {**run.input_data, "autopilot_session_id": ap.id}
    run.budgets = dict(
        model_requests=SEGMENT_MODEL_STEPS,
        tool_calls=SEGMENT_TOOL_CALLS,
        searches=SEGMENT_SEARCHES,
        active_seconds=SEGMENT_ACTIVE_SECONDS,
    )
    update_deep_search_state(s, run.id, state="approved")
    notify(s, ap)


def _queue(s, jobs, ap, guidance=None):
    from knowledgeops_agent.harness.permissions.settings import runtime_inputs

    task = s.get(db.ResearchTask, ap.task_id)
    b = s.get(db.ResearchBranch, ap.branch_id)
    chat = s.get(db.Conversation, ap.conversation_id) if ap.conversation_id else None
    if (
        not enabled(jobs)
        or not chat
        or chat.archived_at
        or chat.deletion_state != "active"
        or b.archived_at
        or b.pending_delivery_id
        or task.status != "open"
        or task.deleted_at
        or experiment_loop.active_chat(s, task, b) != chat.id
    ):
        end(s, ap, "当前分支、会话或推进授权已不可用。")
        return
    binding = execution.admit(s, chat.id)
    if not binding or binding["branch_id"] != b.id or binding.get("review_only"):
        raise ResearchConflict("branch_readonly", "当前分支不可写。")
    old = s.get(db.Run, ap.current_run_id) if ap.current_run_id else None
    options = {
        k: v
        for k, v in (old.input_data if old else {}).items()
        if k
        in (
            "source_ids",
            "knowledge_only",
            "rag_scope",
            "collection_ids",
            "browser_mode",
            "reasoning",
            "delegation",
        )
    }
    key = f"autopilot:{ap.id}:seg:{ap.segment_index + 1}"
    run_id = db.new_id()
    run = db.Run(
        id=run_id,
        root_id=run_id,
        checkpoint_id=run_id,
        conversation_id=chat.id,
        origin="automatic",
        request_key=key,
        task="依据研究计划、交接和地图继续查证，绕行受阻议题。证据齐备后调用 submit_research_delivery。"
        + ("\n用户补充：" + guidance if guidance else ""),
        input_data={
            **runtime_inputs(s, chat),
            "research": binding,
            "publication_mode": "preview",
            "source_ids": [],
            "knowledge_only": False,
            "delegation": False,
            **options,
        },
        budgets=dict(
            model_requests=SEGMENT_MODEL_STEPS,
            tool_calls=SEGMENT_TOOL_CALLS,
            searches=SEGMENT_SEARCHES,
            active_seconds=SEGMENT_ACTIVE_SECONDS,
        ),
        created_at=jobs.now(),
    )
    s.add(run)
    s.flush()
    _attach(s, ap, run)
    s.add(db.RunDispatch(run_id=run.id, generation=run.generation, next_attempt_at=jobs.now()))
    jobs._event(s, run, "queued", {"status": "queued"})


def start(s, jobs, task, b, body, *, root=None, existing=None):
    if not enabled(jobs):
        raise ResearchConflict("autopilot_disabled", "持续推进已停用。")
    if plan_mode.planning(s.get(db.ResearchRevision, b.head_revision_id).state):
        raise ResearchConflict("plan_not_approved", "请先批准计划或明确跳过。")
    if not existing and current(s, b.id):
        raise ResearchConflict("autopilot_active", "该分支已有推进会话。")
    chat = experiment_loop.active_chat(s, task, b)
    if not chat:
        raise ResearchConflict("branch_readonly", "请先绑定活跃会话。")
    if not root and s.scalar(
        select(db.Run.id)
        .where(
            db.Run.conversation_id == chat,
            db.Run.parent_id.is_(None),
            or_(
                and_(
                    db.Run.status.in_(("queued", "running", "waiting_children", "waiting_input")),
                    # 用户暂停已撤权，允许一次 resume 入队；旧 worker 仍须先释放会话执行槽。
                    ~and_(db.Run.id == existing.current_run_id, db.Run.cancel_requested.is_(True))
                    if existing and existing.status == "checkpoint_paused"
                    else True,
                    db.Run.input_data["research"]["experiment_series_id"].as_string().is_(None),
                ),
                and_(
                    db.Run.status == "interrupted",
                    db.Run.outcome["kind"]
                    .as_string()
                    .in_(("waiting_approval", "execution_unknown")),
                ),
            ),
        )
        .limit(1)
    ):
        raise ResearchConflict("task_busy", "当前会话仍有未结束的运行。")
    cfg = settings(s)
    ap = existing or Session(
        task_id=task.id,
        branch_id=b.id,
        conversation_id=chat,
        checkpoint_profile=cfg.checkpoint_profile,
        auto_external_coding=cfg.default_auto_external_coding,
        external_agent=cfg.default_external_agent,
    )
    guidance = getattr(body, "guidance", None)
    if existing:
        guidance = guidance or ap.stuck_state.get("guidance")
        if ap.status not in PAUSED or ap.conversation_id != chat:
            raise ResearchConflict("revision_conflict", "请刷新推进状态。")
        if ap.stuck_state.get("budget_exhausted"):
            ap.grant_id = db.new_id()
            ap.stuck_state = {**ap.stuck_state, "grant_start": ap.total_model_steps}
        elif (
            ap.total_model_steps - ap.stuck_state.get("grant_start", 0) >= HARD_SESSION_MODEL_STEPS
        ):
            # 人工确认推进窗口；没有耗尽的独立账本不可借 resume 换根。
            ap.stuck_state = {**ap.stuck_state, "grant_start": ap.total_model_steps}
        ap.pending_decisions = [
            x for x in ap.pending_decisions if x["category"] not in ("stuck", "evaluation_dispute")
        ]
        ap.stuck_state = {
            k: v for k, v in ap.stuck_state.items() if k in ("external_limits", "grant_start")
        }
        ap.steps_since_checkpoint = ap.eval_rejection_count = 0
    for k in ("checkpoint_profile", "auto_external_coding", "external_agent"):
        if getattr(body, k) is not None:
            setattr(ap, k, getattr(body, k))
    s.add(ap)
    s.flush()
    for series in s.scalars(
        select(db.ResearchExperimentSeries).where(db.ResearchExperimentSeries.branch_id == b.id)
    ):
        loop = series.auto_loop_config
        if not loop.get("enabled"):
            continue
        if getattr(body, "action", None) != "takeover_auto_loop":
            raise ResearchConflict("auto_loop_active", "请显式接管当前系列自动迭代。")
        s.flush()
        with s.begin_nested():
            experiment_loop.stop(series, "已交由持续推进统一接管")
            if rid := loop.get("pending_run_id"):
                jobs.cancel(rid, session=s)
            if eid := loop.get("active_attempt_id"):
                row = s.get(db.ResearchExperiment, eid)
                if row and row.status in ("approved", "running", "dispatched", "cancel_requested"):
                    track(ap, "experiment", eid, series)
            if did := loop.get("coding_delegation_id"):
                from knowledgeops_agent.coding_bridge.state import ACTIVE as CODING_ACTIVE

                d = s.get(db.CodingDelegation, did)
                if (
                    d
                    and d.branch_id == b.id
                    and d.series_id == series.id
                    and d.origin == "auto_loop"
                    and d.status in CODING_ACTIVE
                ):
                    d.origin = "autopilot"
                    track(ap, "coding", d.id, series)
                series.auto_loop_config = {**series.auto_loop_config, "coding_delegation_id": None}
    if root:
        _attach(s, ap, root)
    elif ap.waiting_async_refs and not can_bypass(s, ap):
        ap.status = "waiting_async"
        notify(s, ap)
    else:
        _queue(s, jobs, ap, guidance)
    return ap


def end(s, ap, reason, *, jobs=None, root=None, completed=False):
    ap.status = "completed" if completed else "stopped"
    ap.ended_at = db.utcnow()
    ap.stop_reason = reason
    if root:
        root.input_data = {k: v for k, v in root.input_data.items() if k != "autopilot_session_id"}
    elif (
        jobs
        and ap.current_run_id
        and (r := s.get(db.Run, ap.current_run_id))
        and (
            r.status in ("running", "queued", "waiting_input", "waiting_children", "paused")
            or (r.status == "interrupted" and r.outcome.get("kind") == "waiting_approval")
        )
    ):
        from knowledgeops_agent.research import evaluator

        # 先撤回并消费本次子评审，再封住主回合；结果未知的外部执行不能代为确认。
        evaluator.interrupt(s, jobs, ap, r)
        jobs.cancel(r.id, session=s)
    for e in s.scalars(
        select(Evaluation).where(
            Evaluation.autopilot_session_id == ap.id, Evaluation.status == "running"
        )
    ):
        e.status = "interrupted"
        e.completed_at = db.utcnow()
    notify(s, ap)


def _pause(s, jobs, ap):
    if ap.status == "checkpoint_paused":
        return
    root = s.get(db.Run, ap.current_run_id) if ap.current_run_id else None
    if root and ap.status == "evaluating":
        from knowledgeops_agent.research import evaluator

        evaluator.interrupt(s, jobs, ap, root)
    ap.status, ap.stop_reason = "checkpoint_paused", "用户已暂停推进，现场已保留。"
    if root:
        # 运行中由原 worker 保存真实图快照；无 worker 的等待态封口后保留原历史与程序回执。
        if root.status in ("queued", "running", "paused", "waiting_input", "waiting_children") or (
            root.status == "interrupted" and root.outcome.get("kind") == "waiting_approval"
        ):
            jobs.cancel(root.id, session=s)
            if root.status == "cancelled" and not s.scalar(
                select(db.ContinuationSnapshot.id).where(
                    db.ContinuationSnapshot.run_id == root.id,
                    db.ContinuationSnapshot.generation == root.generation,
                )
            ):
                from knowledgeops_agent.harness.context.continuation import save_snapshot

                if not root.continuation_bound:
                    root.continuation_snapshot_id = s.get(
                        db.Conversation, ap.conversation_id
                    ).latest_snapshot_id
                    root.continuation_bound = True
                save_snapshot(s, root, None)
    _handoff(s, ap, root, manual=True)
    notify(s, ap)


def _defer(s, task, branch, ap, item, note):
    head = s.get(db.ResearchRevision, branch.head_revision_id)
    original = maps.load(s, head)
    nid = item.get("node_id")
    if nid not in original:
        return
    nodes = deepcopy(original)
    node = nodes[nid]
    node["required"] = False
    if node["status"] == "blocked":
        node["status"] = "deferred"
        node["reason"] = node.get("reason") or item.get("detail") or note or item["title"]
    maps._guard_experiment_premises(s, branch.id, original, nid, node)
    maps._validate(nodes, nid)
    meta = head.state.get("plan_meta", {})
    maps._write(
        s,
        task,
        branch,
        head,
        nodes,
        note or "用户将议题改为可选",
        actor="user",
        origin="map_edit",
        plan_meta={
            **meta,
            "required_node_ids": [x for x in meta.get("required_node_ids", []) if x != nid],
        },
    )
    root = s.get(db.Run, ap.current_run_id) if ap.current_run_id else None
    if root and root.input_data.get("research", {}).get("research_revision_id") == head.id:
        rebind(root, branch)


def manage(svc, tid, body, decision_id=None):
    from knowledgeops_agent.research.commits import _branch, _task

    key = "research:autopilot:" + fingerprint([tid, body.operation_id])
    digest = fingerprint([decision_id, body.model_dump()])
    with svc.sessions.begin() as s:
        lock_control(s)
        if prior := _read_receipt(s, key, digest):
            return prior
        task = _task(s, tid)
        if decision_id:
            ap = next(
                (
                    a
                    for a in s.scalars(
                        select(Session).where(Session.task_id == tid, Session.status.in_(ACTIVE))
                    )
                    if any(x["id"] == decision_id for x in a.pending_decisions)
                ),
                None,
            )
            if not ap:
                raise KeyError("待拍板项不存在。")
            b = _branch(s, task, ap.branch_id)
        else:
            b = _branch(s, task, body.branch_id or task.writing_branch_id)
            ap = current(s, b.id)
            if body.expected_control_version != task.control_version:
                raise ResearchConflict("control_version_conflict", "任务状态已变化。")
        if b.archived_at or task.status != "open" or b.pending_delivery_id:
            raise ResearchConflict("branch_readonly", "分支当前不可写。")
        if decision_id:
            if body.expected_revision != ap.revision:
                raise ResearchConflict("revision_conflict", "推进状态已改变。")
            item = next(x for x in ap.pending_decisions if x["id"] == decision_id)
            if item["category"] in ("download", "lock_verifier", "coding", "experiment_unknown"):
                raise ResearchConflict("external_decision", "请在原审批入口处理。")
            ap.pending_decisions = [x for x in ap.pending_decisions if x["id"] != decision_id]
            if body.resolution == "defer_optional":
                _defer(s, task, b, ap, item, body.note)
            if body.resolution == "mark_external_limit" and item.get("node_id"):
                ap.stuck_state = {
                    **ap.stuck_state,
                    "external_limits": [
                        *ap.stuck_state.get("external_limits", []),
                        item["node_id"],
                    ],
                }
            if body.note:
                ap.stuck_state = {**ap.stuck_state, "guidance": body.note}
            notify(s, ap)
        elif body.action == "skip_plan":
            run = s.scalar(
                select(db.Run)
                .where(
                    db.Run.input_data["research"]["branch_id"].as_string() == b.id,
                    db.Run.parent_id.is_(None),
                    db.Run.status.in_(("running", "queued", "waiting_input")),
                )
                .order_by(db.Run.created_at)
            )
            if run and run.status == "waiting_input":
                raise ResearchConflict("plan_pending", "请通过提案卡处理。")
            plan_mode.skip(s, task, b, s.get(db.ResearchRevision, b.head_revision_id), run)
        elif body.action in ("start", "takeover_auto_loop", "resume"):
            if not enabled(svc.jobs):
                raise ResearchConflict("autopilot_disabled", "持续推进已停用。")
            if body.action == "resume" and not ap:
                raise ResearchConflict("revision_conflict", "没有可恢复的会话。")
            start(s, svc.jobs, task, b, body, existing=ap if body.action == "resume" else None)
        elif ap and body.action == "pause":
            _pause(s, svc.jobs, ap)
        elif ap:
            end(s, ap, "用户已停止持续推进。", jobs=svc.jobs)
        return _save_receipt(s, key, digest, view(s, svc.jobs, b))


def track(ap, kind, ref_id, series):
    if any(x["kind"] == kind and x["id"] == ref_id for x in ap.waiting_async_refs):
        return
    ap.waiting_async_refs = [
        *ap.waiting_async_refs,
        dict(kind=kind, id=ref_id, series_id=series.id, added_at=db.utcnow().isoformat()),
    ]


def can_bypass(s, ap):
    b = s.get(db.ResearchBranch, ap.branch_id)
    nodes = maps.load(s, s.get(db.ResearchRevision, b.head_revision_id))
    blocked = {x.get("node_id") for x in ap.pending_decisions}
    for item in ap.waiting_async_refs:
        if series := s.get(db.ResearchExperimentSeries, item["series_id"]):
            blocked.add(series.target_node_id)
    # 父子依赖不能当作独立工作线。
    from knowledgeops_agent.research.experiment_scope import premise_chain

    ancestors = {p[0] for k in blocked if k in nodes for p in premise_chain(nodes, k)}
    return any(
        n["id"] not in ancestors and not any(p[0] in blocked for p in premise_chain(nodes, n["id"]))
        for n in remaining(ap, nodes)
    )


def boundary(s, ap, *, run=None, jobs=None):
    st = ap.stuck_state
    if st.get("halt"):
        return "blocked_user", st["halt"]
    if ap.total_model_steps - st.get("grant_start", 0) >= HARD_SESSION_MODEL_STEPS:
        return "blocked_user", "已达安全上限，请核对成果后手动继续。"
    if (limit := CHECKPOINTS[ap.checkpoint_profile]) and ap.steps_since_checkpoint >= limit:
        return "checkpoint_paused", "已保存阶段成果，等待确认继续。"
    if (ap.pending_decisions or ap.waiting_async_refs) and not can_bypass(s, ap):
        if ap.waiting_async_refs:
            if _all_waiting_on_coding(s, ap):
                return "blocked_user", CODING_WAIT_REASON
            return "waiting_async", "等待实验或外部编码返回。"
        return "blocked_user", "剩余议题受阻，请处理待拍板事项。"
    if st.get("segment_steps", 0) >= SEGMENT_MODEL_STEPS or (
        run is not None
        and (
            run.tool_calls >= SEGMENT_TOOL_CALLS
            or run.searches >= SEGMENT_SEARCHES
            or jobs._active_ms(run) >= SEGMENT_ACTIVE_SECONDS * 1000
        )
    ):
        return "running", "继续下一段。"
    return None


def observe_model(s, root, key, monologue=False):
    ap = by_run(s, root)
    if not ap or ap.stuck_state.get("last_step") == key:
        return
    st = dict(ap.stuck_state)
    d = ResearchStuckDetector(st)
    reason = d.model(monologue=monologue, progress=st.get("progress", False))
    ap.total_model_steps += 1
    ap.steps_since_checkpoint += 1
    ap.stuck_state = {
        **d.state,
        "last_step": key,
        "progress": False,
        "segment_steps": st.get("segment_steps", 0) + 1,
    }
    if reason:
        halt(ap, reason)


def halt(ap, reason, category="stuck"):
    ap.stuck_state = {**ap.stuck_state, "halt": reason}
    decision(ap, category, reason, detail="最近尝试：" + ", ".join(ap.stuck_state.get("tools", [])))


def observe_compression(context, ok):
    """只统计主图实际发生的压缩，普通未达触发阈值的轮次不计。"""
    if context.run_id != context.root_id:
        return
    with context.jobs.sessions.begin() as s:
        root = context.jobs._locked(s, context.root_id)
        if ap := by_run(s, root):
            detector = ResearchStuckDetector(ap.stuck_state)
            reason = detector.compression(ok)
            ap.stuck_state = detector.state
            if reason:
                halt(ap, reason)


def observe_tool(context, call, result):
    with context.jobs.sessions.begin() as s:
        root = context.jobs._locked(s, context.root_id)
        ap = by_run(s, root)
        if not ap or context.run_id != root.id or call["id"] in ap.stuck_state.get("seen", []):
            return
        st = ap.stuck_state
        d = ResearchStuckDetector(st)
        reason = d.tool(call["name"], call["args"], result.content, result.status == "error")
        ap.stuck_state = {
            **d.state,
            "tools": [*st.get("tools", [])[-4:], call["name"]],
            "seen": [*st.get("seen", [])[-31:], call["id"]],
        }
        if reason:
            halt(ap, reason)
        if result.status == "success" and call["name"] in (
            "read_source",
            "read_knowledge",
            "read_web",
            "read_research_experiment",
        ):
            digest = fingerprint(result.content)
            if digest not in st.get("read", []):
                ap.stuck_state = {**ap.stuck_state, "read": [*st.get("read", [])[-24:], digest]}
                progress(ap)


def _handoff(s, ap, run, *, manual=False):
    b = s.get(db.ResearchBranch, ap.branch_id)
    task = s.get(db.ResearchTask, ap.task_id)
    head = s.get(db.ResearchRevision, b.head_revision_id)
    bound = run and run.input_data["research"]["research_revision_id"] == head.id
    if (
        b.archived_at
        or b.pending_delivery_id
        or task.status != "open"
        or (not bound and not manual)
    ):
        return
    text = docs.sync_handoff_md(s, task, b, head.state)
    if text == head.state.get("handoff_md", ""):
        return
    new = _append(
        s,
        b,
        {**head.state, "handoff_md": text},
        parent=head,
        reason="保存持续推进交接",
        origin="autopilot_suspend",
        actor="system",
    )
    if bound:
        rebind(run, b)
    notify_revision(s, task, b, new, run_id=run.id if run else None)


def finish(s, jobs, run):
    if run.parent_id or not (ap := by_run(s, run)):
        return
    if run.status == "cancelled":
        end(s, ap, "用户已取消推进。")
        return
    if run.status == "interrupted" and run.outcome.get("kind") in (
        "waiting_approval",
        "execution_unknown",
    ):
        return
    if run.status not in ("completed", "budget_exhausted") and not ap.stuck_state.get("halt"):
        ap.status = "interrupted"
        ap.stop_reason = "运行中断，请核对后手动继续。"
        notify(s, ap)
        return
    if run.status == "budget_exhausted" or (
        ap.total_model_steps - ap.stuck_state.get("grant_start", 0) >= HARD_SESSION_MODEL_STEPS
    ):
        try:
            usage = jobs.runtime_services.gateway.ledger.summary("autopilot:" + ap.grant_id)
        except SQLAlchemyError:
            # 查不到可信账本时不能推测已耗尽或暗中换根、续派。
            ap.status, ap.stop_reason = "interrupted", "暂时无法核对推进额度，请稍后确认。"
            _handoff(s, ap, run)
            notify(s, ap)
            return
        if usage["root_limit"] is not None and usage["root_used"] >= min(
            usage["root_limit"], HARD_SESSION_MODEL_STEPS
        ):
            ap.stuck_state = {**ap.stuck_state, "budget_exhausted": True}
            halt(ap, "已触及运行安全限制，请核对后继续。")
    action, reason = boundary(s, ap, run=run, jobs=jobs) or ("running", "接续推进")
    _handoff(s, ap, run)
    if action == "running":
        _queue(s, jobs, ap)
    else:
        ap.status = action
        ap.stop_reason = reason
        notify(s, ap)


def _all_waiting_on_coding(s, ap):
    return bool(ap.waiting_async_refs) and all(
        x["kind"] == "coding"
        and (d := s.get(db.CodingDelegation, x["id"]))
        and d.status in CODING_HOLD
        for x in ap.waiting_async_refs
    )


def on_async_settled(s, jobs, *, kind, ref_id, branch_id, locked=False):
    """结算方已持主锁时复用原事务，避免持配额锁后反向取主锁。"""
    if not locked:
        lock_control(s)
    ap = current(s, branch_id)
    if not ap:
        return
    item = next((x for x in ap.waiting_async_refs if x["id"] == ref_id and x["kind"] == kind), None)
    if not item:
        return
    series = s.get(db.ResearchExperimentSeries, item["series_id"])
    if not series or series.branch_id != branch_id:
        return
    if kind == "coding":
        d = s.get(db.CodingDelegation, ref_id)
        if not d or d.series_id != series.id or d.branch_id != branch_id:
            return
        if d.status in CODING_HOLD:
            before = len(ap.pending_decisions)
            decision(
                ap,
                "coding_attention",
                "外部编码需要核对",
                node_id=series.target_node_id,
                ref_id=d.id,
            )
            if (
                ap.status == "waiting_async"
                and _all_waiting_on_coding(s, ap)
                and not can_bypass(s, ap)
            ):
                ap.status, ap.stop_reason = "blocked_user", CODING_WAIT_REASON
            elif len(ap.pending_decisions) == before:
                return
            notify(s, ap)
            return
        cleared = [
            x
            for x in ap.pending_decisions
            if not (x["category"] == "coding_attention" and x.get("ref_id") == d.id)
        ]
        changed = len(cleared) != len(ap.pending_decisions)
        if changed:
            ap.pending_decisions = cleared
        if ap.status == "blocked_user" and ap.stop_reason == CODING_WAIT_REASON:
            if d.status in CODING_DONE or not _all_waiting_on_coding(s, ap):
                ap.status, ap.stop_reason = "waiting_async", "等待外部编码返回。"
                changed = True
        if d.status not in CODING_DONE:
            if changed:
                notify(s, ap)
            return
        if d.status != "completed" or d.preflight_status != "passed":
            decision(
                ap,
                "coding_attention",
                "外部编码需要核对",
                node_id=series.target_node_id,
                ref_id=d.id,
            )
        elif d.repo_role == "verifier":
            decision(
                ap,
                "lock_verifier",
                "请核对并锁定裁判",
                node_id=series.target_node_id,
                ref_id=series.id,
            )
    else:
        row = s.get(db.ResearchExperiment, ref_id)
        if row.status == "unknown":
            decision(
                ap,
                "experiment_unknown",
                "请核对实验是否停止",
                node_id=series.target_node_id,
                ref_id=row.id,
            )
        if row.export_bytes:
            record_asset(s, ap, "experiment_export", row.id, "实验产出可转正")
        if ap.current_run_id and (run := s.get(db.Run, ap.current_run_id)):
            b = s.get(db.ResearchBranch, branch_id)
            head = s.get(db.ResearchRevision, b.head_revision_id)
            if (
                head.origin == "experiment_result"
                and head.parent_revision_id == run.input_data["research"]["research_revision_id"]
            ):
                rebind(run, b)
    ap.waiting_async_refs = [x for x in ap.waiting_async_refs if x != item]
    if ap.status == "waiting_async":
        bypass = can_bypass(s, ap)
        if bypass or (not ap.waiting_async_refs and not ap.pending_decisions):
            _queue(s, jobs, ap)
            return
        if not ap.waiting_async_refs:
            ap.status, ap.stop_reason = "blocked_user", "异步工作需要人工处理。"
        elif _all_waiting_on_coding(s, ap):
            ap.status, ap.stop_reason = "blocked_user", CODING_WAIT_REASON
    notify(s, ap)


def authorize(s, root, series, row):
    ap = by_run(s, root)
    if not ap:
        return
    if (
        series.status != "locked"
        or ap.status != "running"
        or ap.segment_exp_runs >= MAX_AUTO_EXP_PER_SEGMENT
    ):
        raise ValueError("本段不能继续自动实验，请分析已有结果。")
    last = s.scalars(
        select(db.ResearchExperiment)
        .where(
            db.ResearchExperiment.series_id == series.id,
            db.ResearchExperiment.id != row.id,
            db.ResearchExperiment.verdict.is_not(None),
        )
        .order_by(db.ResearchExperiment.iteration_no.desc())
        .limit(AUTO_EXP_NO_IMPROVE_LIMIT)
    ).all()
    if len(last) == AUTO_EXP_NO_IMPROVE_LIMIT and all(
        x.verdict in ("discard", "crash") for x in last
    ):
        raise ValueError("本系列连续未提升，请更换思路或收口。")
    ap.segment_exp_runs += 1
    row.status = "approved"
    track(ap, "experiment", row.id, series)
    progress(ap)
    notify(s, ap)


def recover(s):
    for e in s.scalars(select(Evaluation).where(Evaluation.status == "running")):
        e.status = "interrupted"
        e.completed_at = db.utcnow()
    for ap in s.scalars(select(Session).where(Session.status.in_(ACTIVE))):
        if ap.status in LIVE:
            ap.status = "interrupted"
            ap.stop_reason = "服务重启，已保留最近检查点与交接文档，请核对后手动继续推进。"
        elif not ap.waiting_async_refs:
            continue
        for item in ap.waiting_async_refs:
            series = s.get(db.ResearchExperimentSeries, item.get("series_id"))
            node_id = series.target_node_id if series and series.branch_id == ap.branch_id else None
            category, title = "async_interrupted", "请核对中断的实验或编码委派"
            if item["kind"] == "experiment":
                from knowledgeops_agent.research.experiments import _cancel, _emit

                row = s.get(db.ResearchExperiment, item["id"])
                # 重启后队列可能重投旧消息。未领取的自动授权必须先撤销，
                # 已经启动的执行器则交给实验恢复流程标记 unknown。
                if row and row.branch_id == ap.branch_id and row.status == "approved":
                    category, title = "async_withdrawn", "尚未领取的自动实验已撤回"
                    _cancel(row, "服务重启，已撤回尚未领取的自动实验。")
                    _emit(
                        s,
                        s.get(db.ResearchTask, ap.task_id),
                        s.get(db.ResearchBranch, ap.branch_id),
                        s.get(db.ResearchExperimentSeries, row.series_id),
                        row,
                    )
                elif (
                    row
                    and row.branch_id == ap.branch_id
                    and row.status in ("running", "dispatched", "cancel_requested", "unknown")
                ):
                    category, title = "experiment_unknown", "请在实验原入口确认执行器已经停止"
            if item["kind"] == "coding":
                # 旧权限/澄清卡已经随桥中断，保留目标明确的一张恢复决议。
                ap.pending_decisions = [
                    x
                    for x in ap.pending_decisions
                    if not (x["category"] == "coding_attention" and x.get("ref_id") == item["id"])
                ]
            decision(ap, category, title, node_id=node_id, ref_id=item["id"])
        ap.waiting_async_refs = []
        notify(s, ap)


def retire_branch(s, bid):
    if ap := current(s, bid):
        if ap.status in LIVE:
            raise ResearchConflict("autopilot_active", "请先停止持续推进。")
        end(s, ap, "分支已归档或删除。")
