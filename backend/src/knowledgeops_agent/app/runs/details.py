"""用户任务详情的有界投影；支持单步工具按需展开及运行关联来源/截图直达。"""

import json
from urllib.parse import quote

from sqlalchemy import case, func, select

from knowledgeops_agent.app.lifecycle.access import require_readable_run
from knowledgeops_agent.app.runs.outputs import research_changes
from knowledgeops_agent.harness.tools.catalog import tool_options
from knowledgeops_agent.persistence.models import (
    ChangeSet,
    Conversation,
    DeliveredFile,
    KnowledgeVersion,
    Run,
    RunArtifact,
    RunEvent,
    Source,
    SourceUse,
    SourceVersion,
    WebSearchSnapshot,
)
from knowledgeops_agent.sources.deliveries import file_view
from knowledgeops_agent.sources.snapshots import snapshot_meta_view

_MAX_PROCESS_EVENTS = 6000
_MAX_REASONING_CHARS = 80_000


def _extract_error_summary(raw_content: str | None) -> str | None:
    """仅从结构化 JSON 错误载荷中提取简短可读报错摘要（≤280 字符），不向摘要泄露原始工具正文。"""
    if not raw_content or not isinstance(raw_content, str):
        return None
    text = raw_content.strip()
    if not text or not text.startswith("{"):
        return None
    try:
        parsed = json.loads(text)
    except ValueError:
        return None
    if isinstance(parsed, dict):
        err = parsed.get("error") or parsed.get("message") or parsed.get("detail")
        if isinstance(err, str) and err.strip():
            err_type = parsed.get("type")
            prefix = f"{err_type}: " if isinstance(err_type, str) and err_type.strip() else ""
            return (prefix + err.strip())[:280]
    return None


def _captured_sources(session, run: Run) -> list[dict]:
    """聚合本次显式抓拍和导入。普通检索证据仍可通过引用回看。"""
    target_root = run.id if run.parent_id is None else run.root_id
    source_ids: list[str] = []
    versions: dict[str, str | None] = {}

    def _add(sid: str | None, version_id: str | None = None) -> None:
        if sid and sid not in versions:
            source_ids.append(sid)
            versions[sid] = version_id
        elif sid and not versions[sid]:
            versions[sid] = version_id

    if isinstance(run.outcome, dict):
        _add(run.outcome.get("source_id"), run.outcome.get("source_version_id"))
    for sid, version_id in session.execute(
        select(SourceVersion.source_id, SourceVersion.id)
        .join(RunArtifact, RunArtifact.promoted_version_id == SourceVersion.id)
        .where(RunArtifact.run_id == run.id)
        .order_by(RunArtifact.created_at.desc())
        .limit(20)
    ):
        _add(sid, version_id)
    for sid, version_id in session.execute(
        select(SourceVersion.source_id, SourceVersion.id).select_from(RunEvent)
        .join(SourceVersion, SourceVersion.id == RunEvent.data["source_version_id"].astext)
        .where(RunEvent.run_id == target_root, RunEvent.kind == "browser_capture")
        .order_by(RunEvent.sequence.desc())
        .limit(30)
    ):
        _add(sid, version_id)
    for sid in session.scalars(
        select(SourceUse.source_id)
        .where(SourceUse.owner_kind == "run", SourceUse.owner_id == target_root)
        .limit(20)
    ):
        _add(sid)
    if not source_ids:
        return []
    current_version = select(SourceVersion.id).where(SourceVersion.source_id == Source.id).order_by(
        SourceVersion.number.desc(),
    ).limit(1).scalar_subquery()
    rows = session.execute(
        select(Source, current_version)
        .where(Source.id.in_(source_ids[:20]), Source.deleted_at.is_(None))
    ).all()
    by_id = {source.id: (source, version_id) for source, version_id in rows}
    library_ids = set(
        session.scalars(
            select(SourceUse.source_id).where(
                SourceUse.source_id.in_(list(by_id.keys())),
                SourceUse.owner_kind == "library",
            )
        )
    )
    items = []
    for sid in source_ids:
        if sid not in by_id:
            continue
        src, version_id = by_id[sid]
        suffix = f"?conversation_id={quote(src.trial_conversation_id)}" if src.trial_conversation_id else ""
        items.append({
            "id": src.id,
            "version_id": versions[sid] or version_id,
            "title": src.title,
            "kind": src.kind,
            "origin": src.origin,
            "independently_saved": sid in library_ids or not src.ownership_known,
            "view_url": f"/sources/{src.id}{suffix}",
        })
    return items[:20]


def task_details(sessions, run_id: str, *, adapters=None) -> dict:
    """资产独立于诊断期限；工具活动只投影必要字段，单步详情按需展开或沿诊断标签查看。"""
    with sessions() as session:
        run = require_readable_run(session, session.get(Run, run_id))
        active = run.lifecycle_state == "active"
        tools = []
        screenshots = []
        if active:
            call_id = RunEvent.data["tool_call_id"].astext
            summary = func.nullif(func.left(RunEvent.data["summary"].astext, 140), "")
            error_content = case(
                (
                    RunEvent.data["status"].astext == "error",
                    func.nullif(func.left(RunEvent.data["content"].astext, 1024), ""),
                ),
                else_=None,
            )
            # 每个动作取最后一个已观测事件，数据库不向应用传输大结果正文；仅出错时截断回传简短报错摘要。
            latest = select(
                call_id.label("call_id"), RunEvent.sequence, RunEvent.kind,
                RunEvent.data["name"].astext.label("name"),
                RunEvent.data["status"].astext.label("status"), RunEvent.created_at,
                func.first_value(summary).over(
                    partition_by=call_id, order_by=(summary.is_(None), RunEvent.sequence.desc()),
                ).label("arg_summary"),
                error_content.label("raw_content"),
                func.left(RunEvent.data["duration_ms"].astext, 24).label("duration_ms"),
                func.min(RunEvent.created_at).filter(RunEvent.kind == "tool_started").over(
                    partition_by=call_id,
                ).label("started_at"),
                func.row_number().over(partition_by=call_id, order_by=RunEvent.sequence.desc()).label("position"),
            ).where(
                RunEvent.run_id == run.id, RunEvent.sequence <= run.event_sequence,
                RunEvent.kind.in_(["tool_started", "tool_finished", "tool_replayed"]),
                call_id.is_not(None),
            ).subquery()
            names = {item["name"]: item["display_name"] for item in tool_options()}
            for event in session.execute(select(latest).where(latest.c.position == 1).order_by(latest.c.sequence.desc()).limit(51)).mappings():
                status = "returned" if event["kind"] != "tool_started" else "started"
                if event["kind"] == "tool_replayed":
                    status = "replayed"
                elif event["status"] == "error":
                    status = "error"
                elif status == "started" and run.status != "running":
                    status = "unsettled"
                duration = None
                if event["kind"] != "tool_started":
                    recorded = event["duration_ms"]
                    if recorded and recorded.isascii() and recorded.isdecimal():
                        duration = int(recorded)
                    elif event["started_at"] is not None:
                        duration = max(0, int((event["created_at"] - event["started_at"]).total_seconds() * 1000))
                tools.append({
                    "id": event["call_id"],
                    "sequence": int(event["sequence"]),
                    "name": event["name"],
                    "display_name": names.get(event["name"], "外部工具"),
                    "status": status,
                    "arg_summary": event["arg_summary"],
                    "error": _extract_error_summary(event["raw_content"]) if status == "error" else None,
                    "duration_ms": duration,
                    "created_at": event["created_at"].isoformat(),
                })
            screenshots = [
                {"id": row.id, "created_at": row.created_at.isoformat()}
                for row in session.scalars(
                    select(RunArtifact)
                    .where(
                        RunArtifact.run_id == run.id,
                        RunArtifact.kind == "browser_screenshot",
                        RunArtifact.expired_at.is_(None),
                    )
                    .order_by(RunArtifact.created_at.desc(), RunArtifact.id)
                    .limit(20)
                )
            ]
        draft_rows = session.execute(select(
            ChangeSet.id, ChangeSet.operations[0]["title"].astext.label("title"), ChangeSet.status,
        ).where(ChangeSet.id.in_(run.outcome.get("draft_ids") or []))
            .order_by(ChangeSet.created_at.desc(), ChangeSet.id).limit(51)).mappings().all()
        deliveries = [file_view(row) for row in session.scalars(select(DeliveredFile).where(
            DeliveredFile.root_id == run.id if run.parent_id is None else DeliveredFile.run_id == run.id,
            DeliveredFile.deleted_at.is_(None),
        ).order_by(DeliveredFile.created_at.desc(), DeliveredFile.id).limit(51))]
        captured_sources = _captured_sources(session, run)
        conv = session.get(Conversation, run.conversation_id) if run.conversation_id else None
        can_retain = bool(conv is not None and conv.deletion_state == "active" and conv.trial_case is None)
        web_snapshots = [
            snapshot_meta_view(row, can_retain=can_retain)
            for row in session.scalars(
                select(WebSearchSnapshot)
                .where(
                    WebSearchSnapshot.root_run_id == run.id
                    if run.parent_id is None
                    else WebSearchSnapshot.run_id == run.id
                )
                .order_by(WebSearchSnapshot.created_at.asc(), WebSearchSnapshot.id.asc())
                .limit(50)
            )
        ]
        publications = session.execute(select(
            KnowledgeVersion.document_id.label("id"), KnowledgeVersion.id.label("version_id"), KnowledgeVersion.title,
        ).where(KnowledgeVersion.root_id == run.id)
            .order_by(KnowledgeVersion.created_at.desc(), KnowledgeVersion.id).limit(50)).mappings()
        if adapters is None:
            from knowledgeops_agent.app.services import feature_adapters

            adapters = feature_adapters()
        evolution_review = adapters.evolution.details(session, run)
        return {
            "run_id": run.id, "details_available": active,
            "tools": tools[:50], "tools_truncated": len(tools) > 50,
            "drafts": [dict(row) for row in draft_rows[:50]], "drafts_truncated": len(draft_rows) > 50,
            "deliveries": deliveries[:50], "deliveries_truncated": len(deliveries) > 50,
            "captured_sources": captured_sources,
            "web_snapshots": web_snapshots,
            "screenshots": screenshots,
            "published_documents": [dict(row) for row in publications],
            "evolution_review": evolution_review,
            "research_changes": research_changes(session, run),
        }


def run_process(sessions, run_id: str) -> dict:
    """按事件递增序号还原思考过程与工具步骤组的真实交替时间线，供聊天页懒加载展开。"""
    with sessions() as session:
        run = require_readable_run(session, session.get(Run, run_id))
        if run.lifecycle_state != "active":
            return {
                "run_id": run.id,
                "details_available": False,
                "segments": [],
                "tool_count": 0,
                "reasoning_chars": 0,
                "truncated": False,
            }
        rows = session.scalars(
            select(RunEvent)
            .where(
                RunEvent.run_id == run.id,
                RunEvent.sequence <= run.event_sequence,
                RunEvent.kind.in_(["reasoning_delta", "tool_started", "tool_finished", "tool_replayed"]),
            )
            .order_by(RunEvent.sequence.asc())
            .limit(_MAX_PROCESS_EVENTS + 1)
        ).all()
        truncated = len(rows) > _MAX_PROCESS_EVENTS
        if truncated:
            rows = rows[:_MAX_PROCESS_EVENTS]
        names = {item["name"]: item["display_name"] for item in tool_options()}
        segments: list[dict] = []
        reasoning_buf: list[str] = []
        reasoning_chars = 0
        reasoning_round = 0
        current_group: list[dict] = []
        tools_by_call_id: dict[str, dict] = {}
        started_at_by_call_id: dict[str, object] = {}

        def _flush_reasoning() -> None:
            nonlocal reasoning_round
            if not reasoning_buf:
                return
            text = "".join(reasoning_buf).strip()
            reasoning_buf.clear()
            if not text:
                return
            reasoning_round += 1
            segments.append({
                "kind": "reasoning",
                "round": reasoning_round,
                "text": text,
                "char_count": len(text),
            })

        def _flush_tools() -> None:
            if not current_group:
                return
            segments.append({
                "kind": "tool_group",
                "items": list(current_group),
            })
            current_group.clear()

        for row in rows:
            data = row.data if isinstance(row.data, dict) else {}
            if row.kind == "reasoning_delta":
                piece = data.get("text")
                if not isinstance(piece, str) or not piece:
                    continue
                _flush_tools()
                remaining = _MAX_REASONING_CHARS - reasoning_chars
                if remaining <= 0:
                    truncated = True
                    continue
                if len(piece) > remaining:
                    piece = piece[:remaining]
                    truncated = True
                reasoning_buf.append(piece)
                reasoning_chars += len(piece)
                continue

            call_id = data.get("tool_call_id")
            if not isinstance(call_id, str) or not call_id:
                continue
            _flush_reasoning()
            summary = data.get("summary")
            summary_str = summary[:140] if isinstance(summary, str) and summary.strip() else None
            existing = tools_by_call_id.get(call_id)
            if existing is None:
                name = data.get("name") if isinstance(data.get("name"), str) else ""
                item = {
                    "id": call_id,
                    "sequence": int(row.sequence),
                    "name": name,
                    "display_name": names.get(name, "外部工具"),
                    "status": "started",
                    "arg_summary": summary_str,
                    "error": None,
                    "duration_ms": None,
                    "created_at": row.created_at.isoformat(),
                }
                tools_by_call_id[call_id] = item
                current_group.append(item)
                if row.kind == "tool_started":
                    started_at_by_call_id[call_id] = row.created_at
                existing = item
            else:
                if summary_str and not existing["arg_summary"]:
                    existing["arg_summary"] = summary_str
                if row.kind == "tool_started" and call_id not in started_at_by_call_id:
                    started_at_by_call_id[call_id] = row.created_at

            if row.kind in {"tool_finished", "tool_replayed"}:
                if row.kind == "tool_replayed":
                    existing["status"] = "replayed"
                elif data.get("status") == "error":
                    existing["status"] = "error"
                    existing["error"] = _extract_error_summary(data.get("content"))
                else:
                    existing["status"] = "returned"
                recorded = data.get("duration_ms")
                if isinstance(recorded, (int, float)):
                    existing["duration_ms"] = int(recorded)
                elif isinstance(recorded, str) and recorded.isascii() and recorded.isdecimal():
                    existing["duration_ms"] = int(recorded)
                elif call_id in started_at_by_call_id:
                    started_at = started_at_by_call_id[call_id]
                    existing["duration_ms"] = max(0, int((row.created_at - started_at).total_seconds() * 1000))

        _flush_reasoning()
        _flush_tools()

        for item in tools_by_call_id.values():
            if item["status"] == "started" and run.status != "running":
                item["status"] = "unsettled"

        return {
            "run_id": run.id,
            "details_available": True,
            "segments": segments,
            "tool_count": len(tools_by_call_id),
            "reasoning_chars": reasoning_chars,
            "truncated": truncated,
        }


def tool_call_details(sessions, run_id: str, tool_call_id: str) -> dict:
    """按需读取单步工具调用的脱敏起止事件（入参、结果或报错），不在列表接口传输大字段。"""
    with sessions() as session:
        run = require_readable_run(session, session.get(Run, run_id))
        if run.lifecycle_state != "active":
            raise PermissionError("完整执行详情已过期或正在清理，无法查看单步工具详情。")
        rows = session.scalars(
            select(RunEvent)
            .where(
                RunEvent.run_id == run.id,
                RunEvent.sequence <= run.event_sequence,
                RunEvent.kind.in_(["tool_started", "tool_finished", "tool_replayed"]),
                RunEvent.data["tool_call_id"].astext == tool_call_id,
            )
            .order_by(RunEvent.sequence.asc())
            .limit(10)
        ).all()
        if not rows:
            raise KeyError("tool call not found")
        events = [
            {
                "sequence": int(row.sequence),
                "kind": row.kind,
                "data": row.data,
                "created_at": row.created_at.isoformat(),
            }
            for row in rows
        ]
        args = None
        output = None
        status = "started"
        duration_ms = None
        for item in events:
            data = item["data"] if isinstance(item["data"], dict) else {}
            if item["kind"] == "tool_started" and "args" in data:
                args = data["args"]
            if item["kind"] in {"tool_finished", "tool_replayed"}:
                output = data.get("content")
                status = "replayed" if item["kind"] == "tool_replayed" else (data.get("status") or "returned")
                if isinstance(data.get("duration_ms"), (int, float)):
                    duration_ms = int(data["duration_ms"])
        return {
            "run_id": run.id,
            "tool_call_id": tool_call_id,
            "status": status,
            "duration_ms": duration_ms,
            "args": args,
            "output": output,
            "events": events,
        }
