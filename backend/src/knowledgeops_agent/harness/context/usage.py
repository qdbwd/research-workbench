"""只读展示最近主模型输入的上下文占用，不把费用累计或历史字节数称为token。"""

from datetime import datetime

from pydantic import BaseModel
from sqlalchemy import case, func, select

from knowledgeops_agent.app.lifecycle.access import require_conversation
from knowledgeops_agent.harness.context.capacity import effective_summary_trigger
from knowledgeops_agent.harness.models.gateway import requests
from knowledgeops_agent.persistence.models import Run, RunEvent


class ContextComponentsView(BaseModel):
    system_rules: int
    required_background: int
    optional_background: int
    history: int
    tool_schemas: int
    protocol_base: int
    estimated: bool
    method: str
    output_reserve: int
    framing_reserve: int


class ContextUsageResponse(BaseModel):
    basis: str
    model: str
    model_window: int
    working_window: int
    input_tokens: int | None
    percentage: float | None
    method: str | None
    estimated: bool
    components: ContextComponentsView | None = None
    unavailable_reason: str | None
    output_reserve: int
    framing_reserve: int
    summary_fraction: float
    summary_trigger_basis: str
    summary_trigger_tokens: int
    request_id: str | None
    run_id: str | None
    measured_at: datetime | None
    compaction_count: int
    cache_read_tokens: int | None
    uncached_input_tokens: int | None
    cache_hit_ratio: float | None
    session_input_tokens: int | None
    session_cache_read_tokens: int | None
    session_cache_hit_ratio: float | None
    session_cache_requests: int = 0
    last_input_tokens: int | None
    last_cache_read_tokens: int | None
    last_uncached_input_tokens: int | None
    last_cache_hit_ratio: float | None


def _summary_trigger_tokens(
    working_window: int, fraction: float, reserve: int, trigger_basis: str
) -> int:
    """按触发口径计算自动压缩线；历史 total_tokens 口径保持名义比例。"""
    if trigger_basis == "total_tokens":
        return int(working_window * fraction)
    return effective_summary_trigger(working_window, fraction, reserve)


def _cache_usage(usage: dict, input_tokens: int | None) -> dict:
    """缓存命中只认供应商实报，估算输入没有对应的缓存分母。"""
    values = {"cache_read_tokens": None, "uncached_input_tokens": None, "cache_hit_ratio": None}
    if type(input_tokens) is not int or input_tokens <= 0:
        return values
    for container, key in (
        ("input_token_details", "cache_read"),
        ("prompt_tokens_details", "cached_tokens"),
        (None, "prompt_cache_hit_tokens"),
    ):
        source = usage.get(container) if container else usage
        if not isinstance(source, dict) or key not in source:
            continue
        cached = source[key]
        if cached is None:
            continue
        if type(cached) is int and 0 <= cached <= input_tokens:
            values.update(cache_read_tokens=cached, uncached_input_tokens=input_tokens - cached,
                          cache_hit_ratio=round(cached / input_tokens * 100, 1))
        break
    return values


def _request_usage(gateway, run_ids: list[str], archived: dict[str, dict]):
    """账本只查一次。最新主请求提供窗口，全部有效实报提供加权命中率。"""
    latest = None
    last_at = last_input = last_read = None
    total = read = count = 0
    live = set()
    if run_ids:
        agent = requests.c.purpose == "agent"
        # ordinal 只在根内递增。只为最新主请求提取容量，避免逐行解析完整请求。
        order = (agent.desc(), requests.c.created_at.desc(), requests.c.ordinal.desc(), requests.c.id.desc())
        first = func.row_number().over(order_by=order) == 1
        query = select(
            requests.c.id, requests.c.run_id, requests.c.created_at, agent.label("agent"),
            case((agent, requests.c.usage)).label("usage"),
            case((agent & first, requests.c.request["capacity"])).label("capacity"),
        ).where(
            requests.c.scope == gateway.ledger.scope,
            requests.c.run_id.in_(run_ids),
            agent | requests.c.run_id.in_(archived.keys()),
        ).order_by(*order)
        with gateway.ledger.engine.connect() as connection:
            for row in connection.execute(query).mappings():
                live.add(row["run_id"])
                if not row["agent"]:
                    continue
                if latest is None:
                    latest = row
                usage = row["usage"] or {}
                tokens = usage.get("input_tokens")
                cached = _cache_usage(usage, tokens)["cache_read_tokens"]
                if cached is None:
                    continue
                total += tokens
                read += cached
                count += 1
                if last_at is None:
                    last_at, last_input, last_read = row["created_at"], tokens, cached

    # 清理会分批删除。只要这个 Run 还剩任意账本行，就不能再叠加其清理前快照。
    for run_id, snapshot in archived.items():
        if run_id in live:
            continue
        tokens = snapshot.get("session_input_tokens")
        cached = snapshot.get("session_cache_read_tokens")
        n = snapshot.get("session_cache_requests")
        if (type(tokens) is int and type(cached) is int and type(n) is int
                and 0 < n <= tokens and 0 <= cached <= tokens):
            total += tokens
            read += cached
            count += n
        # 旧快照只有单步实报，可显示最近一步，不能据此推断整轮累计。
        tokens = snapshot.get("last_input_tokens", snapshot.get("input_tokens"))
        cached = snapshot.get("last_cache_read_tokens", snapshot.get("cache_read_tokens"))
        if (type(tokens) is int and tokens > 0 and type(cached) is int and 0 <= cached <= tokens
                and snapshot.get("measured_at")):
            at = datetime.fromisoformat(snapshot["measured_at"])
            if last_at is None or at > last_at:
                last_at, last_input, last_read = at, tokens, cached
    last = _cache_usage({"prompt_cache_hit_tokens": last_read}, last_input)
    return latest, {
        "session_input_tokens": total if count else None,
        "session_cache_read_tokens": read if count else None,
        "session_cache_hit_ratio": round(read / total * 100, 1) if count else None,
        "session_cache_requests": count,
        "last_input_tokens": last_input,
        **{f"last_{key}": value for key, value in last.items()},
    }


def context_usage(sessions, gateway, conversation_id: str, *, only_run_id: str | None = None) -> dict:
    """从现有运行与账本取数，无模型请求、重分词或新一套状态存储。

    UI以应用工作窗口作分母，模型物理容量另列；本项目取完整请求的输入量，
    优先供应商usage，否则用本地tokenizer估计。运行完成且轮末压缩成功后，
    改用压缩后工作视图的本地估计并明确标注。两者都不声称已计入未来输入。
    """
    with sessions() as session:
        require_conversation(session, conversation_id)
        query = select(Run.id, Run.lifecycle_state, Run.details_summary["context_usage"].label("saved")).where(
            Run.conversation_id == conversation_id, Run.parent_id.is_(None),
        )
        if only_run_id is not None:
            query = query.where(Run.id == only_run_id)
        runs = session.execute(query).all()
        run_ids = [run.id for run in runs]
        counts = dict(session.execute(select(Run.id, func.count()).join(
            RunEvent, Run.id == RunEvent.run_id,
        ).where(
            Run.id.in_(run_ids), RunEvent.kind == "context_compacted",
            (Run.status == "completed") | (RunEvent.data["trigger"].astext == "before_model"),
        ).group_by(Run.id)).all())
        # 已清理明细的 Run 使用清理前保存的本轮计数，随会话汇总时避免重复。
        archived = {run.id: run.saved for run in runs
                    if run.lifecycle_state in {"cleaning", "expired"} and isinstance(run.saved, dict)}
        compaction_count = sum(max(counts.get(key, 0), archived.get(key, {}).get("compaction_count", 0))
                               for key in run_ids)
        saved = [item for item in archived.values() if item.get("measured_at")]
    row, reports = _request_usage(gateway, run_ids, archived)
    measured = dict(row["capacity"] or {}) if row else {}
    basis = "last_model_input"
    measured_at = row["created_at"] if row else None
    manual = None
    if row:
        # 轮末压缩在最后一次主模型之后发生。只显示已经完成运行的匹配事件，
        # 防止图尚未提交/失败时让界面声称压缩已生效；后续模型请求自然取代它。
        with sessions() as session:
            event = session.scalar(
                select(RunEvent)
                .join(Run, Run.id == RunEvent.run_id)
                .where(
                    RunEvent.run_id == row["run_id"],
                    Run.status == "completed",
                    RunEvent.kind == "context_compacted",
                    RunEvent.data["trigger"].astext == "after_turn",
                    RunEvent.data["based_on_request_id"].astext == row["id"],
                )
                .order_by(RunEvent.sequence.desc())
                .limit(1)
            )
            if event and event.data.get("after"):
                measured = event.data["after"]
                basis, measured_at = "after_turn_compaction_estimate", event.created_at
    with sessions() as session:
        manual = session.scalar(select(RunEvent).join(Run, Run.id == RunEvent.run_id).where(
            Run.id.in_(run_ids), Run.status == "completed", RunEvent.kind == "context_compacted",
            RunEvent.data["trigger"].astext == "manual",
        ).order_by(RunEvent.created_at.desc(), RunEvent.sequence.desc()).limit(1))
        if manual and (measured_at is None or manual.created_at > measured_at):
            measured, measured_at = manual.data["after"], manual.created_at
            basis = "manual_compaction_estimate"
    if saved:
        latest = max(saved, key=lambda item: datetime.fromisoformat(item["measured_at"]))
        if measured_at is None or datetime.fromisoformat(latest["measured_at"]) >= measured_at:
            fields = _cache_usage({}, None)
            trigger_basis = latest.get("summary_trigger_basis", "total_tokens")
            return {
                **fields, **latest, **reports, "compaction_count": compaction_count,
                "summary_trigger_tokens": _summary_trigger_tokens(
                    latest["working_window"], latest["summary_fraction"],
                    latest["output_reserve"] + latest["framing_reserve"], trigger_basis,
                ),
            }
    profile = gateway.capacity
    window = measured.get("model_window", profile.context_window)
    working = measured.get("working_window", profile.working_window)
    raw_method = measured.get("method")
    method = raw_method
    fraction = measured.get(
        "summary_fraction",
        0.85 if method == "utf8_bytes_plus_framing_v1" else profile.summary_fraction,
    )
    input_tokens: int | None = None
    estimated = True
    reason: str | None = "no_model_input"
    if row or basis == "manual_compaction_estimate":
        actual = (row["usage"] or {}).get("input_tokens") if row is not None and basis == "last_model_input" else None
        if isinstance(actual, int) and not isinstance(actual, bool) and actual >= 0:
            input_tokens, method, estimated, reason = actual, "provider_usage", False, None
        elif method in {"deepseek_v41_tokenizer_v1", "deepseek_v41_json_estimate_v1"}:
            input_tokens, reason = measured.get("input_tokens"), None
        else:
            reason = "legacy_byte_estimate"
    if basis == "manual_compaction_estimate" and manual and not manual.data.get("full_input_estimate"):
        input_tokens, reason = None, "full_prompt_unavailable"
    cache = _cache_usage(row["usage"] or {}, input_tokens) if row and not estimated else _cache_usage({}, None)
    output = measured.get("output_tokens", profile.output_reserve)
    framing = measured.get("framing_reserve", profile.framing_reserve)
    trigger_basis = measured.get(
        "summary_trigger_basis",
        "total_tokens" if raw_method == "utf8_bytes_plus_framing_v1" else profile.summary_trigger_basis,
    )
    return {
        **cache,
        **reports,
        "compaction_count": compaction_count,
        "basis": basis,
        "model": measured.get("model", profile.model),
        "model_window": window,
        "working_window": working,
        "input_tokens": input_tokens,
        "percentage": round(input_tokens / working * 100, 1) if input_tokens is not None else None,
        "method": method,
        "estimated": estimated,
        "components": measured.get("components"),
        "unavailable_reason": reason,
        "output_reserve": output,
        "framing_reserve": framing,
        "summary_fraction": fraction,
        "summary_trigger_basis": trigger_basis,
        "summary_trigger_tokens": _summary_trigger_tokens(
            working, fraction, output + framing, trigger_basis
        ),
        "request_id": row["id"] if row else None,
        "run_id": manual.run_id if basis == "manual_compaction_estimate" and manual else row["run_id"] if row else None,
        "measured_at": measured_at,
    }
