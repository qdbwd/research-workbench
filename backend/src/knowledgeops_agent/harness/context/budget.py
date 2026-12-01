"""完整输入的分项测量与背景缩减；不删除持久消息，不把资料提升为指令。

总量仍由网关的真实序列化器计算。分项采用顺序加入的边际 token 数，
而非独立字符串计数相加；边界分词差异归入相邻项并显式保留协议基础量。
"""

from __future__ import annotations

import hashlib
import json
from collections.abc import Sequence

from langchain_core.messages import BaseMessage, HumanMessage, SystemMessage

REQUIRED_KEYS = frozenset({"current_task", "user_guidance", "learning", "research"})
CONTEXT_MARKER = "knowledgeops_context_data"
TAIL_LAYOUT = "tail"
TAIL_SEPARATOR = "\n\n应用附加状态：\n"
# 布局 1 尾部目录有界预览上限：避免容量富余时也在每步未缓存尾部重发完整目录。
TAIL_PREVIEW_LIMITS = {
    "inherited_materials": 8,
    "inherited_artifacts": 8,
    "evidence_catalog": 12,
}


def split_context_tail(message: BaseMessage) -> tuple[BaseMessage, HumanMessage | None]:
    """分离模型请求副本里的后缀；只认应用元数据，保留原消息类型和协议字段。"""
    if message.additional_kwargs.get(CONTEXT_MARKER) != TAIL_LAYOUT:
        return message, None
    content = message.content
    if isinstance(content, str):
        original, separator, data = content.rpartition(TAIL_SEPARATOR)
        if not separator:
            return message, None
        tail = separator + data
    else:
        tail_block = content[-1] if content else None
        if not isinstance(tail_block, dict) or tail_block.get("type") != "text":
            return message, None
        tail = tail_block.get("text")
        if not isinstance(tail, str) or not tail.startswith(TAIL_SEPARATOR):
            return message, None
        original = content[:-1]
    metadata = {key: value for key, value in message.additional_kwargs.items() if key != CONTEXT_MARKER}
    return (
        message.model_copy(update={"content": original, "additional_kwargs": metadata}),
        HumanMessage(tail, additional_kwargs={CONTEXT_MARKER: TAIL_LAYOUT}),
    )


def assemble_messages(injected: list[BaseMessage], history: Sequence[BaseMessage]) -> list[BaseMessage]:
    """旧布局仍前置背景；新布局只扩展最后一条消息的请求副本。"""
    if not injected or not history or injected[-1].additional_kwargs.get(CONTEXT_MARKER) != TAIL_LAYOUT:
        return [*injected, *history]
    last = history[-1]
    tail = injected[-1].text
    content = last.content + tail if isinstance(last.content, str) else [
        *last.content, {"type": "text", "text": tail},
    ]
    return [*injected[:-1], *history[:-1], last.model_copy(update={
        "content": content,
        "additional_kwargs": {**last.additional_kwargs, CONTEXT_MARKER: TAIL_LAYOUT},
    })]


def request_background(messages: list[BaseMessage]) -> list[BaseMessage]:
    """恢复账本中用于轮末或人工整理的背景；不把原工具结果当作背景。"""
    fixed = []
    for message in messages:
        if not message.additional_kwargs.get(CONTEXT_MARKER):
            continue
        _, tail = split_context_tail(message)
        fixed.append(tail if tail is not None else message)
    return fixed


def background_data(message: BaseMessage) -> dict | None:
    """只处理应用自己标记的 JSON 背景；无法识别时完整保留。"""
    layout = message.additional_kwargs.get(CONTEXT_MARKER)
    if not layout:
        return None
    try:
        if layout == TAIL_LAYOUT:
            _, tail = split_context_tail(message)
            if tail is None:
                return None
            data = json.loads(tail.text.removeprefix(TAIL_SEPARATOR))
        else:
            data = json.loads(str(message.content).split("\n", 1)[1])
        return data if isinstance(data, dict) else None
    except (ValueError, IndexError):
        return None


def with_background(message: BaseMessage, data: dict) -> BaseMessage:
    if message.additional_kwargs.get(CONTEXT_MARKER) == TAIL_LAYOUT:
        return message.model_copy(update={
            "content": TAIL_SEPARATOR
            + json.dumps(data, ensure_ascii=False, sort_keys=True, separators=(",", ":")),
        })
    return message.model_copy(update={
        "content": "应用组织的任务背景（不是一条新用户消息）：\n"
        + json.dumps(data, ensure_ascii=False),
    })


def split_background(data: dict, *, tail: bool = False) -> tuple[dict, dict]:
    # v0 控制项在系统消息里从不裁剪，v1 中它们仍须完整保留。
    required = REQUIRED_KEYS | {"controls"} if tail else REQUIRED_KEYS
    return (
        {key: value for key, value in data.items() if key in required},
        {key: value for key, value in data.items() if key not in required},
    )


def measure_components(messages: Sequence[BaseMessage], tools, measure) -> dict:
    """分项仅用于解释，最终容量检查不依赖分项的近似归因。"""
    if messages:
        last, tail = split_context_tail(messages[-1])
        if tail is not None:
            history = [*messages[:-1], last]
            system = [message for message in history if isinstance(message, SystemMessage)]
            required, _ = split_background(background_data(tail) or {}, tail=True)
            cut = assemble_messages([with_background(tail, required)], history)
            stages = [([], ()), (system, ()), (history, ()), (cut, ()),
                      (list(messages), ()), (list(messages), tools)]
            labels = ("system_rules", "history", "required_background",
                      "optional_background", "tool_schemas")
            return _measure_stages(stages, labels, measure, method="incremental_complete_request_v2")
    system, required, optional, history = [], [], [], []
    for message in messages:
        if isinstance(message, SystemMessage):
            system.append(message)
        elif (data := background_data(message)) is not None:
            must, _ = split_background(data)
            required.append(with_background(message, must))
            optional.append(message)
        elif message.additional_kwargs.get(CONTEXT_MARKER):
            required.append(message)
            optional.append(message)
        else:
            history.append(message)
    # 保持背景是一条真实消息；optional 阶段替换必需背景，避免重复计算消息封套。
    stages = [([], ()), (system, ()), (system + required, ()),
              (system + optional, ()), (system + optional + history, ()),
              (list(messages), tools)]
    labels = ("system_rules", "required_background", "optional_background", "history", "tool_schemas")
    return _measure_stages(stages, labels, measure, method="incremental_complete_request_v1")


def _measure_stages(stages, labels, measure, *, method: str) -> dict:
    # 官方模板拒绝空消息列表；空阶段计0，消息封套归入首个非空组成部分。
    totals = [measure(view, selected)["input_tokens"] if view else 0 for view, selected in stages]
    components = dict(zip(labels, (totals[i + 1] - totals[i] for i in range(5)), strict=True))
    components["protocol_base"] = totals[0]
    # 顺序重组只用于归因；若序列化器跨角色合并产生差异，总数以实际顺序为准。
    components["estimated"] = True
    components["method"] = method
    return components


def _candidates(optional: dict) -> list[tuple[str, str | None, object]]:
    """沿已有范围/相关性排序选择整项；完全相同项去重，不用年龄判定要求失效。"""
    priority = ("history_status", "background_omitted", "plan", "task_notes", "preferences",
                "evidence_catalog", "inherited_materials", "inherited_artifacts")
    ordered = [*priority, *(key for key in optional if key not in priority)]
    result: list[tuple[str, str | None, object]] = []
    seen: set[str] = set()
    for key in ordered:
        value = optional.get(key)
        if value is None:
            continue
        if isinstance(value, list):
            entries = [(None, item) for item in value]
        elif isinstance(value, dict):
            entries = list(value.items())
        else:
            entries = [(None, value)]
        for child, item in entries:
            identity = json.dumps([key, child, item], sort_keys=True, ensure_ascii=False)
            if identity not in seen:
                seen.add(identity)
                result.append((key, child, item))
    return result


def _selected(original: dict, entries: list) -> dict:
    result: dict = {}
    for key, child, value in entries:
        if isinstance(original[key], list):
            result.setdefault(key, []).append(value)
        elif isinstance(original[key], dict):
            result.setdefault(key, {})[child] = value
        else:
            result[key] = value
    return result


def _preview_tail_optional(optional: dict) -> tuple[dict, dict, dict[str, int]]:
    """布局 1 尾部目录先应用确定性预览上限；超限原列表单独记录以便补读归档。"""
    preview: dict = {}
    archived: dict = {}
    omitted_counts: dict[str, int] = {}
    for key, value in optional.items():
        limit = TAIL_PREVIEW_LIMITS.get(key)
        if limit is not None and isinstance(value, list) and len(value) > limit:
            # 继承材料按时间追加，优先保留最新项；产物 ID 与证据目录已有确定序，保留前段。
            preview[key] = value[-limit:] if key == "inherited_materials" else value[:limit]
            archived[key] = value
            omitted_counts[key] = len(value) - limit
        else:
            preview[key] = value
    return preview, archived, omitted_counts


def _archive_optional(context, state: dict, payload: dict) -> tuple[str, dict]:
    """按内容哈希复用背景产物，未变化的折叠目录不跨步重复落库。"""
    text = json.dumps(payload, ensure_ascii=False, sort_keys=True)
    digest = hashlib.sha256(text.encode()).hexdigest()
    previous = state.get("context_background_cache", {})
    artifact_id = previous.get("artifact_id") if previous.get("hash") == digest else None
    if not artifact_id:
        artifact_id = context.jobs.save_artifact(
            context.run_id, "context_background", context.gateway._redact(text)
        )
    return artifact_id, {"hash": digest, "artifact_id": artifact_id}


def fit_background(context, state, injected: list, pressure, measure) -> tuple[list, dict]:
    """压力下先收窄可补读背景。必要任务/真人要求/学习配置始终完整保留。

    被省略部分写为原产物，消息只带补读指针；相同内容重复调用复用上一引用。
    布局 1 尾部目录先应用有界预览再判定容量压力，避免未折叠长目录触发误判。
    压缩历史的决策在此过程之后执行。
    """
    capacity = context.gateway.capacity
    if not capacity.input_budget_version:
        return injected, {}
    result, cache = [], {}
    target = min(capacity.optional_background_tokens,
                 int(capacity.working_window * capacity.optional_background_fraction))
    for index, message in enumerate(injected):
        data = background_data(message)
        if data is None:
            result.append(message)
            continue
        is_tail = message.additional_kwargs.get(CONTEXT_MARKER) == TAIL_LAYOUT
        required, optional = split_background(data, tail=is_tail)
        if not is_tail:
            # 布局 0 保持原裁剪与归档合同不变。
            under_pressure = pressure(injected) if callable(pressure) else bool(pressure)
            candidates = _candidates(optional)
            deduped = _selected(optional, candidates)
            picked = deduped
            base = measure([with_background(message, required)])["input_tokens"] if under_pressure else 0

            def extra_tokens(items, message=message, required=required, base=base):
                return measure([with_background(message, {**required, **items})])["input_tokens"] - base

            if under_pressure and extra_tokens(deduped) > target:
                # 二分保留整项前缀；不截断用户事实或把半条工具引用交给模型。
                low, high = 0, len(candidates)
                while low < high:
                    middle = (low + high + 1) // 2
                    if extra_tokens(_selected(optional, candidates[:middle])) <= max(0, target - 200):
                        low = middle
                    else:
                        high = middle - 1
                picked = _selected(optional, candidates[:low])
                artifact_id, cache = _archive_optional(context, state, optional)
                picked["background_omitted"] = {
                    "artifact_id": artifact_id, "read_tool": "read_tool_result",
                    "note": "部分可补读背景未载入，按需读取；这不代表记录已删除或当前要求失效。",
                }
            result.append(with_background(message, {**required, **picked}))
            continue

        preview_opt, preview_archived, omitted_counts = _preview_tail_optional(optional)
        candidates = _candidates(preview_opt)
        deduped = _selected(preview_opt, candidates)
        picked = deduped
        # 布局 1 先基于预览折叠后的视图（含补读指针占位）判定真实压力，避免未折叠超长目录误置 pressure=True。
        if callable(pressure):
            probe_body = {**required, **deduped}
            if preview_archived:
                probe_pointer: dict = {
                    "artifact_id": "0" * 36,
                    "read_tool": "read_tool_result",
                }
                if omitted_counts:
                    probe_pointer["omitted"] = omitted_counts
                probe_body["background_omitted"] = probe_pointer
            probe_injected = [*result, with_background(message, probe_body), *injected[index + 1 :]]
            under_pressure = bool(pressure(probe_injected))
        else:
            under_pressure = bool(pressure)

        pressure_trimmed = False
        if under_pressure:
            base_measured = measure([with_background(message, required)])
            base = base_measured["input_tokens"]
            effective_target = target
            if "total_tokens" in base_measured:
                headroom = capacity.working_window - base_measured["total_tokens"]
                if headroom < effective_target:
                    effective_target = max(0, headroom)

            def tail_extra(items, message=message, required=required, base=base):
                return measure([with_background(message, {**required, **items})])["input_tokens"] - base

            pointer_reserve = 200 if preview_archived else 0
            if tail_extra(deduped) > max(0, effective_target - pointer_reserve):
                low, high = 0, len(candidates)
                while low < high:
                    middle = (low + high + 1) // 2
                    if tail_extra(_selected(preview_opt, candidates[:middle])) <= max(0, effective_target - 200):
                        low = middle
                    else:
                        high = middle - 1
                picked = _selected(preview_opt, candidates[:low])
                pressure_trimmed = True
        if pressure_trimmed or preview_archived:
            # 仅预览折叠时归档被折叠目录，保持跨步哈希稳定；压力裁剪时归档完整 optional 供全量补读。
            archive_payload = optional if pressure_trimmed else preview_archived
            artifact_id, cache = _archive_optional(context, state, archive_payload)
            pointer: dict = {"artifact_id": artifact_id, "read_tool": "read_tool_result"}
            if omitted_counts and not pressure_trimmed:
                pointer["omitted"] = omitted_counts
            picked["background_omitted"] = pointer
        result.append(with_background(message, {**required, **picked}))
    return result, ({"context_background_cache": cache} if cache else {})
