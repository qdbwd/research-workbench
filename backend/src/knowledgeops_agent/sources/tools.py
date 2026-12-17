"""材料与联网工具：按需列出、检索、多源并发搜索、计划门控与 L3 网页直读。"""

from __future__ import annotations

from typing import Annotated

from langchain.tools import ToolRuntime, tool
from langgraph.types import interrupt
from pydantic import Field

from knowledgeops_agent.app.runs.questions import RunQuestions
from knowledgeops_agent.harness.browser.fallback import fetch_dynamic_page_atomic
from knowledgeops_agent.harness.browser.settings import task_allowed
from knowledgeops_agent.harness.runtime.state import RunContext
from knowledgeops_agent.persistence.models import SourceSegment, SourceVersion, new_id
from knowledgeops_agent.retrieval.collections import mounted_reference_scope
from knowledgeops_agent.sources.deep_search import (
    get_deep_search_state,
    increment_deep_search_counter,
    resolve_deep_search_eligibility,
    try_reserve_dynamic_fallback,
    update_deep_search_state,
)
from knowledgeops_agent.sources.search_config import (
    SearchFocus,
    SearchTimeRange,
    WebSearchConfig,
)
from knowledgeops_agent.sources.web import WebResearchService


def _mounted_source_ids(context: RunContext) -> set[str] | None:
    """当本次运行挂载了指定知识集时，返回允许访问的材料 ID 白名单。"""
    root = context.jobs.get_run(context.root_id)
    inputs = root["input"]
    if inputs.get("rag_scope") != "collections" and not inputs.get("collection_ids"):
        return None
    with context.jobs.sessions() as session:
        _, source_ids = mounted_reference_scope(session, inputs)
    return set(source_ids or [])


@tool
def list_materials(runtime: ToolRuntime[RunContext]) -> list[dict]:
    """列出独立材料库及当前会话材料的 ID 和标题；正文须通过来源片段读取。"""
    context = runtime.context
    allowed = _mounted_source_ids(context)
    rows = context.sources.list_sources(root_id=context.root_id)
    if allowed is None:
        return rows
    return [row for row in rows if row["id"] in allowed]


@tool
def inspect_material(source_id: str, runtime: ToolRuntime[RunContext]) -> dict:
    """获得材料版本、页码、解析状态和可读取片段 ID；没有读取正文的副作用。"""
    context = runtime.context
    allowed = _mounted_source_ids(context)
    if allowed is not None and source_id not in allowed:
        raise PermissionError("该材料不在当前挂载的知识集范围内，无法查看。")
    return context.sources.get_source(source_id, root_id=context.root_id)


@tool
def read_source(segment_id: str, runtime: ToolRuntime[RunContext]) -> dict:
    """实际读取来源片段，返回正文、固定版本、页码及持久 object_link，首次提及时自然引用一次。"""
    context = runtime.context
    allowed = _mounted_source_ids(context)
    if allowed is not None:
        with context.jobs.sessions() as session:
            segment = session.get(SourceSegment, segment_id)
            version = session.get(SourceVersion, segment.source_version_id) if segment is not None else None
            if version is None or version.source_id not in allowed:
                raise PermissionError("该材料不在当前挂载的知识集范围内，无法读取。")
    # 排除检索只影响检索候选，已授权的直接读取得到完整原文。
    return context.sources.read_segment(segment_id, root_id=context.root_id)


def _dynamic_fallback_allowed(context: RunContext, root_input: dict, search_config) -> bool:
    """判断动态页无头降级全部前提（绝不允许离线总闸关闭、knowledge_only 或 review_only）。"""
    if root_input.get("knowledge_only"):
        return False
    research = root_input.get("research") or {}
    if isinstance(research, dict) and research.get("review_only"):
        return False
    browser_frozen = (context.resources or {}).get("browser", {})
    settings = context.jobs.browser_config
    return bool(
        search_config.dynamic_fallback_enabled
        and search_config.dynamic_fallback_max_pages > 0
        and settings.web_search_external_enabled
        and settings.browser_enabled
        and browser_frozen.get("enabled") is True
        and task_allowed(root_input)
    )


def _web_service(context: RunContext) -> WebResearchService:
    """工具可见性之外再次检查可信选项，防止检查点重放绕过仅知识库模式。"""
    root = context.jobs.guard(context.run_id, worker_id=context.worker_id)
    if root["input"]["knowledge_only"]:
        raise PermissionError("network research is disabled in knowledge-only mode")
    if (root["input"].get("research") or {}).get("review_only"):
        raise PermissionError("network research is disabled in research review-only mode")
    # 新运行使用已冻结配置；旧快照缺少此字段时保持旧默认，恢复不重新读 YAML。
    search_config = WebSearchConfig.from_snapshot((context.resources or {}).get("web_search"))
    settings = context.jobs.browser_config

    def _atomic_fetch(target_url: str) -> dict:
        return fetch_dynamic_page_atomic(
            target_url,
            sessions=context.jobs.sessions,
            settings=settings,
            timeout_seconds=min(15.0, float(search_config.timeout_seconds)),
        )

    return WebResearchService(
        context.sources,
        search_config=search_config,
        settings=settings,
        dynamic_fetcher=_atomic_fetch if _dynamic_fallback_allowed(context, root["input"], search_config) else None,
    )


@tool
def search_web(
    query: str,
    runtime: ToolRuntime[RunContext],
    count: Annotated[int | None, Field(ge=1, le=10)] = None,
    time_range: SearchTimeRange | None = None,
    focus: SearchFocus | None = None,
) -> list[dict]:
    """搜索公开网页以发现来源（自动过滤低质黑名单并标注一级/二级/社区权威度）。

    摘要不是已读证据，须调用 read_web 精读后再引用。
    query 为具体检索词，可用 site: 限定官网。count 省略时用运行配置。
    focus 可选 general（全网）/ docs（官方文档）/ academic（学术论文）/ code（开源代码）。
    time_range 仅在需要近期信息时传 day/week/month/year。
    """
    context = runtime.context
    root = context.jobs.get_run(context.root_id)
    effective_focus = focus or root["input"].get("search_focus")
    return _web_service(context).search(
        query, count=count, time_range=time_range, focus=effective_focus
    )


@tool
def batch_search_web(
    queries: Annotated[list[str], Field(min_length=2, max_length=5)],
    runtime: ToolRuntime[RunContext],
    focus: SearchFocus | None = None,
    count: Annotated[int | None, Field(ge=1, le=10)] = None,
    time_range: SearchTimeRange | None = None,
) -> dict:
    """并发执行 2–5 条多源子查询并自动跨查询去重、交叉命中加权与权威度分级。

    仅在深度搜索检索计划获批后可用；每条子查询均计入根任务搜索配额。
    """
    context = runtime.context
    root = context.jobs.get_run(context.root_id)
    effective_focus = focus or root["input"].get("search_focus")
    return _web_service(context).batch_search(
        queries, focus=effective_focus, count=count, time_range=time_range
    )


_SEARCH_TIME_RANGE_LABELS: dict[str, str] = {
    "day": "近 1 天",
    "week": "近 1 周",
    "month": "近 1 个月",
    "year": "近 1 年",
}


def _build_search_plan_context(
    dimensions: list[str],
    *,
    time_range: SearchTimeRange | None = None,
    internal_gaps: str = "",
    max_length: int = 2000,
) -> str:
    """将待确认深度搜索计划的检索维度、时间范围与本地缺口说明拼入可读 context（严格 <= max_length）。"""
    parts: list[str] = []
    if time_range:
        parts.append(f"时间范围：{_SEARCH_TIME_RANGE_LABELS.get(time_range, time_range)}")
    if dimensions:
        lines = "\n".join(f"{idx}. {dim}" for idx, dim in enumerate(dimensions, start=1))
        parts.append(f"计划检索要点：\n{lines}")
    gaps = internal_gaps.strip()
    if gaps:
        parts.append(f"补充说明 / 本地资料缺口：\n{gaps}")
    return "\n".join(parts)[:max_length].strip()


@tool
def submit_search_plan(
    dimensions: Annotated[list[str], Field(min_length=1, max_length=6)],
    runtime: ToolRuntime[RunContext],
    focus: SearchFocus | None = None,
    time_range: SearchTimeRange | None = None,
    internal_gaps: Annotated[str, Field(max_length=2000)] = "",
) -> dict:
    """提交结构化深度搜索计划并触发程序化确认门控。

    调用前请先核查已挂载本地资料，并在主聊天区以清晰 Markdown 列出检索维度、来源偏好与护栏。
    确认模式完全由用户全局设置控制（confirm 需等待确认或直接聊天微调；skip 自动解锁），模型不可绕过。
    """
    context = runtime.context
    if context.run_id != context.root_id or not runtime.tool_call_id:
        raise PermissionError("只有当前主 Agent 可以提交深度搜索计划。")
    root = context.jobs.guard(context.run_id, worker_id=context.worker_id)
    search_config = WebSearchConfig.from_snapshot((context.resources or {}).get("web_search"))
    allowed, _ = resolve_deep_search_eligibility(root["input"], search_config)
    if not allowed:
        raise PermissionError(
            "当前会话未启用深度搜索（普通聊天需用户手动开启深度搜索开关，或受知识库只读限制）。"
        )
    cleaned_dims = [item.strip()[:300] for item in dimensions if item and item.strip()]
    if not cleaned_dims:
        raise ValueError("检索计划至少需要包含 1 条非空搜索维度。")

    effective_focus: SearchFocus = focus or root["input"].get("search_focus") or search_config.default_focus
    plan_id = new_id()
    plan_mode = search_config.plan_confirmation_mode

    service = RunQuestions(context.jobs)
    existing_question = service.find_by_tool_call(context.run_id, runtime.tool_call_id)
    with context.jobs.sessions() as session:
        persisted_state = get_deep_search_state(session, context.root_id, root["input"], search_config)

    # 非中断恢复重入（全新 tool_call_id）时严格执行终态护栏与已批准短路，禁止二次确认死循环或复活降级深搜
    if existing_question is None:
        if persisted_state["state"] == "downgraded_light":
            raise PermissionError("用户已选择改为普通轻搜索，禁止再次提交深度搜索计划或复活深度搜索。")
        if persisted_state["state"] in {"approved", "approved_with_revision"}:
            return {
                "status": persisted_state["state"],
                "plan_state": persisted_state["state"],
                "plan_id": persisted_state.get("plan_id") or plan_id,
                "mode": plan_mode,
                "focus": effective_focus,
                "time_range": time_range,
                "max_read_pages": search_config.max_read_pages,
                "max_reflection_rounds": search_config.max_reflection_rounds,
                "ttl_hours": search_config.snapshot_ttl_hours,
                "revision_message": persisted_state.get("revision_message"),
                "instruction": "检索计划已批准并解锁，无需重复提交；请直接开始多源并发搜索与精读。",
            }

    if plan_mode == "skip" and existing_question is None:
        with context.jobs.sessions.begin() as session:
            root_row = context.jobs._locked(session, context.root_id)
            update_deep_search_state(
                session,
                root_row.id,
                allowed=True,
                state="approved",
                plan_id=plan_id,
                dimensions=cleaned_dims,
                focus=effective_focus,
                time_range=time_range,
                internal_gaps=internal_gaps.strip(),
            )
            context.jobs._event(
                session,
                root_row,
                "search_plan_approved",
                {
                    "plan_id": plan_id,
                    "mode": "skip",
                    "focus": effective_focus,
                    "dimensions": cleaned_dims,
                },
            )
        return {
            "status": "approved",
            "plan_state": "approved",
            "plan_id": plan_id,
            "mode": "skip",
            "focus": effective_focus,
            "time_range": time_range,
            "max_read_pages": search_config.max_read_pages,
            "max_reflection_rounds": search_config.max_reflection_rounds,
            "ttl_hours": search_config.snapshot_ttl_hours,
            "instruction": "已按全局配置自动确认检索计划，现已解锁多源并发搜索与只读搜索子 Agent。",
        }

    # confirm 模式：落极简 RunQuestion(kind="search_plan") 并通过 interrupt() 释放并发槽
    raw_gaps = internal_gaps.strip()[:2000]
    plan_context = _build_search_plan_context(
        cleaned_dims,
        time_range=time_range,
        internal_gaps=internal_gaps,
    )
    # 兼容升级前已落库的旧 pending search_plan 重入（其 context 仅存原始 internal_gaps），防止恢复误判漂移
    if (
        existing_question is not None
        and existing_question["kind"] == "search_plan"
        and existing_question["status"] == "pending"
        and existing_question["request"].get("context") == raw_gaps
    ):
        plan_context = raw_gaps
    request_payload = {
        "question": "请确认上方深度搜索计划，或直接在聊天输入框发送微调意见。",
        "options": ["approve", "fallback_light"],
        "context": plan_context,
        "plan_id": plan_id,
        "dimensions": cleaned_dims,
        "focus": effective_focus,
        "time_range": time_range,
        "max_read_pages": search_config.max_read_pages,
        "ttl_hours": search_config.snapshot_ttl_hours,
    }
    # 恢复已解决的既有 search_plan 中断时直接复用原问题并校验存活/租约，避免被后续 steer 的 authority_epoch 触发 SteeringPending 截断
    if (
        existing_question is not None
        and existing_question["kind"] == "search_plan"
        and existing_question["status"] != "pending"
    ):
        with context.jobs.sessions() as session:
            context.jobs._active_root_guard(session, context.root_id, context.worker_id)
        question = existing_question
    else:
        question = service.ensure(context, runtime.tool_call_id, request_payload, kind="search_plan")
        with context.jobs.sessions.begin() as session:
            root_row = context.jobs._locked(session, context.root_id)
            current_state = get_deep_search_state(session, root_row.id, root_row.input_data, search_config)
            # 仅当仍处于待提交/等待确认态时写入 waiting_confirmation（防止重入覆盖已批准态）
            if current_state["state"] in {"awaiting_plan", "waiting_confirmation"}:
                update_deep_search_state(
                    session,
                    root_row.id,
                    allowed=True,
                    state="waiting_confirmation",
                    plan_id=question["request"].get("plan_id", plan_id),
                    question_id=question["id"],
                    dimensions=cleaned_dims,
                    focus=effective_focus,
                    time_range=time_range,
                )

    interrupt({"run_question_id": question["id"]})
    outcome = service.result(question["id"], context.root_id)
    with context.jobs.sessions() as session:
        latest = get_deep_search_state(session, context.root_id, root["input"], search_config)
    return {
        **outcome,
        "plan_id": question["request"].get("plan_id", plan_id),
        "plan_state": latest["state"],
        "focus": effective_focus,
        "time_range": time_range,
        "max_read_pages": search_config.max_read_pages,
        "max_reflection_rounds": search_config.max_reflection_rounds,
        "ttl_hours": search_config.snapshot_ttl_hours,
        "revision_message": latest.get("revision_message"),
    }


@tool
def read_web(
    url: str,
    runtime: ToolRuntime[RunContext],
    query: Annotated[str | None, Field(max_length=500)] = None,
    start: Annotated[int, Field(ge=0)] = 0,
    length: Annotated[int, Field(ge=200, le=12000)] = 6000,
    refresh: bool = False,
) -> dict:
    """抓取公开网页或在线纯文本 PDF 并保存为 24 小时临时网页快照（不污染正式材料库）。

    支持传入 query 按子问题定位返回文档骨架（outline）与最相关核心片段（matched_passages）；
    不传 query 时返回首段正文及分页游标（start/next_start）。回答中直接使用返回的 citation 链接。
    """
    context = runtime.context
    root = context.jobs.guard(context.run_id, worker_id=context.worker_id)
    service = _web_service(context)
    config = service.search_config
    conversation_id = root.get("conversation_id")
    if not conversation_id:
        raise ValueError("读取网页需要有效会话上下文。")

    # 检查本根任务是否已达精读页数软收敛上限（对未缓存新页生效）
    from knowledgeops_agent.sources.ranking import canonicalize_url
    from knowledgeops_agent.sources.web import public_url

    canonical = canonicalize_url(str(public_url(url)))
    already_cached = (
        False
        if refresh
        else (
            service.snapshots is not None
            and service.snapshots.get_cached(conversation_id, canonical, sources=context.sources) is not None
        )
    )
    with context.jobs.sessions() as session:
        ds_state = get_deep_search_state(session, context.root_id, root["input"], config)
    if not already_cached and int(ds_state.get("read_pages", 0)) >= config.max_read_pages:
        return {
            "status": "read_page_limit_reached",
            "url": url,
            "max_read_pages": config.max_read_pages,
            "read_pages": int(ds_state.get("read_pages", 0)),
            "message": (
                f"本轮已精读 {ds_state.get('read_pages', 0)} 页，达到上限（{config.max_read_pages} 页）。"
                "请基于已有证据汇总作答，并对未核实部分如实标注缺口。"
            ),
        }

    allow_fallback = _dynamic_fallback_allowed(context, root["input"], config)

    def _reserve_fallback() -> bool:
        with context.jobs.sessions.begin() as session:
            context.jobs._locked(session, context.root_id)
            return try_reserve_dynamic_fallback(
                session, context.root_id, config.dynamic_fallback_max_pages
            )

    result = service.read(
        url,
        root_id=context.root_id,
        conversation_id=conversation_id,
        run_id=context.run_id,
        query=query,
        start=start,
        length=length,
        refresh=refresh,
        allow_dynamic_fallback=allow_fallback,
        fallback_budget_check=_reserve_fallback,
    )
    if not result.get("cached") and result.get("snapshot_id"):
        with context.jobs.sessions.begin() as session:
            context.jobs._locked(session, context.root_id)
            increment_deep_search_counter(session, context.root_id, "read_pages")
    return result
