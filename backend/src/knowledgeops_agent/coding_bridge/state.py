"""委派与研究轨道的联动。调用者已持有 main 控制锁，文件与网络动作全部延后。"""

from sqlalchemy import delete, select

from knowledgeops_agent.app.runs.conversation_events import append_conversation_event
from knowledgeops_agent.persistence import models as db
from knowledgeops_agent.research import experiment_loop as loop
from knowledgeops_agent.research.service import ResearchConflict

from . import relay

D = db.CodingDelegation
B = db.CodingBridge
Q = db.CodingClarification
ACTIVE = (
    "preparing",
    "running",
    "awaiting_user_clarification",
    "awaiting_permission",
    "collecting",
)
PENDING = ("pending_auto", "awaiting_user")


def conflict(code, message):
    raise ResearchConflict(code, message)


def current(s):
    return s.scalar(select(B).where(B.status != "revoked"))


def require_idle(s, *, branch=None, series=None):
    query = select(D.id).where(D.status.in_(ACTIVE))
    if branch:
        query = query.where(D.branch_id == branch)
    if series:
        query = query.where(D.series_id == series)
    if s.scalar(query.limit(1)):
        conflict("delegation_in_flight", "请先停止外部编码。")


def blockers(s, bid):
    return [
        dict(kind="coding_delegation", id=d.id, status=d.status)
        for d in s.scalars(select(D).where(D.branch_id == bid, D.status.in_(ACTIVE)))
    ]


def notify(s, d, q=None):
    d.updated_at = db.utcnow()
    if (
        d.status != "awaiting_approval"
        and d.origin in ("autopilot", "agent_proposed")
        and (svc := s.info.get("coding_services"))
    ):
        from knowledgeops_agent.research import autopilot

        if d.origin == "agent_proposed" and d.status != "interrupted":
            autopilot.clear_external(s, d.branch_id, d.id)
        if d.origin == "autopilot":
            autopilot.on_async_settled(
                s, svc.jobs, locked=True, kind="coding", ref_id=d.id, branch_id=d.branch_id
            )
    task = s.get(db.ResearchTask, d.task_id)
    branch = s.get(db.ResearchBranch, d.branch_id)
    cid = loop.active_chat(s, task, branch)
    if cid:
        data = dict(
            task_id=d.task_id,
            branch_id=d.branch_id,
            series_id=d.series_id,
            delegation_id=d.id,
            status=d.status,
        )
        if q:
            data.update(clarification_id=q.id, clarification_status=q.status)
        append_conversation_event(
            s,
            cid,
            "coding_clarification_updated" if q else "coding_delegation_updated",
            data,
            bridge=s.info.get("conversation_event_bridge"),
        )


def stop_loop(s, d, reason):
    if d.origin != "auto_loop":
        return
    series = s.get(db.ResearchExperimentSeries, d.series_id)
    if series.auto_loop_config.get("coding_delegation_id") == d.id and series.auto_loop_config.get(
        "enabled"
    ):
        from knowledgeops_agent.research.experiments import _emit

        loop.stop(series, reason)
        _emit(s, s.get(db.ResearchTask, d.task_id), s.get(db.ResearchBranch, d.branch_id), series)


def steer_rows(did):
    return db.OperationReceipt.operation_key.startswith("coding:steer:" + did + ":")


def enqueue_steer(s, did, message):
    # 已有回执表上的短命提交标记：避免主回合响应早于 after_commit 的 Redis 通知。
    # 与外部幂等回执分开，取走/取消即删，不增加产品字段或迁移。
    # 调用者持 main 锁；序号不依赖可能回拨的墙钟。整批取走后可重新从 1 编号。
    last = s.scalar(
        select(db.OperationReceipt.operation_key)
        .where(steer_rows(did))
        .order_by(db.OperationReceipt.operation_key.desc())
        .limit(1)
    )
    ordinal = int(last.rsplit(":", 1)[-1]) + 1 if last else 1
    key = f"coding:steer:{did}:{ordinal:020d}"
    s.add(
        db.OperationReceipt(
            operation_key=key,
            request_hash=relay.sha(message),
            result={"message": message},
            created_at=db.utcnow(),
        )
    )


def take_steers(s, did, limit):
    rows = s.scalars(
        select(db.OperationReceipt)
        .where(steer_rows(did))
        .order_by(db.OperationReceipt.operation_key)
        .limit(limit)
    ).all()
    for row in rows:
        s.delete(row)
    return [row.result["message"] for row in rows]


def command(s, d, **frame):
    b = s.get(B, d.bridge_id) if d.bridge_id else None
    if b and b.active_connection_id:
        relay.send(
            s, b.active_connection_id, {"channel": "control", "delegation_id": d.id, **frame}
        )


def finish(s, d, status, reason):
    if d.status not in (*ACTIVE, "awaiting_approval"):
        return
    active = d.status in ACTIVE
    s.execute(delete(db.OperationReceipt).where(steer_rows(d.id)))
    d.status = status
    d.finished_at = db.utcnow()
    d.stop_reason = reason
    d.pending_permission = None
    for q in s.scalars(select(Q).where(Q.delegation_id == d.id, Q.status.in_(PENDING))):
        q.status = "cancelled"
        notify(s, d, q)
    relay.invalidate(s, d.id)
    if status != "completed" or d.preflight_status != "passed":
        stop_loop(s, d, reason or "代码未通过准入")
        if active and status != "interrupted":
            command(s, d, type="delegation.cancel", reason=reason)
    notify(s, d)


def cancel_branch(s, bid, message):
    for d in s.scalars(
        select(D).where(D.branch_id == bid, D.status.in_((*ACTIVE, "awaiting_approval")))
    ):
        finish(s, d, "cancelled", message)


def offline(s, b):
    if not b or b.status != "online":
        return
    cid = b.active_connection_id
    b.active_connection_id = None
    b.status = "offline"
    b.updated_at = db.utcnow()
    svc = s.info.get("coding_services")
    if cid and svc:
        relay.after(s, lambda: relay.forget(svc, cid))
    for d in s.scalars(select(D).where(D.bridge_id == b.id, D.status.in_(ACTIVE))):
        finish(s, d, "interrupted", "连接中断或服务重启，请手动重新发起。")

    # 覆盖收卷提交后到自动送评前的间隙，以及正在等待主运行的外部编码授权。
    series_cls = db.ResearchExperimentSeries
    for series in s.scalars(
        select(series_cls).where(
            series_cls.auto_loop_config["enabled"].as_boolean().is_(True),
            series_cls.auto_loop_config["allow_external_coding"].as_boolean().is_(True),
        )
    ):
        from knowledgeops_agent.research.experiments import _emit

        branch = s.get(db.ResearchBranch, series.branch_id)
        loop.stop(series, "连接器离线，已停止自动迭代。")
        _emit(s, s.get(db.ResearchTask, branch.task_id), branch, series)


def recover(s):
    offline(s, current(s))
    for d in s.scalars(select(D).where(D.status.in_(ACTIVE))):
        finish(s, d, "interrupted", "服务重启，请手动重新发起。")


def expired(d):
    return d.started_at and (db.utcnow() - d.started_at).total_seconds() >= d.timeout_seconds
