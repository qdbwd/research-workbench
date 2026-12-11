"""深度搜索程序化计划门控状态机与根运行计数（持久化在 RunControl.wait_spec["deep_search"]）。

设计约束：
- 仅由确定性规则控制，模型绝不能传参绕过确认门控；
- 复用既有 RunControl.wait_spec JSONB，0 改动既有表结构，跨 API/Worker 与重启持久一致；
- 本模块不导入 research / learning / knowledge / evolution，供 app/runs 内核与 harness 安全复用。
"""

from __future__ import annotations

from typing import Any, Literal

from knowledgeops_agent.persistence.models import RunControl, utcnow
from knowledgeops_agent.sources.search_config import AnyWebSearchConfig

DEEP_SEARCH_BUILTIN_ID = "builtin-deep-search-worker"
DEEP_SEARCH_BUILTIN_NAME = "deep-search-worker"

PlanState = Literal[
    "not_needed",
    "awaiting_plan",
    "waiting_confirmation",
    "approved",
    "approved_with_revision",
    "downgraded_light",
]

SEARCH_PLAN_ACTION_LABELS = {
    "approve": "确认并开始搜索",
    "fallback_light": "改为普通轻搜索",
}
_SEARCH_PLAN_LABEL_TO_ACTION = {label: action for action, label in SEARCH_PLAN_ACTION_LABELS.items()}


def normalize_search_plan_action(value: str) -> str:
    """将用户提交的选项值（标准动作码或中文按钮文案）规范化为 approve / fallback_light。"""
    cleaned = value.strip()
    if cleaned in SEARCH_PLAN_ACTION_LABELS:
        return cleaned
    if cleaned in _SEARCH_PLAN_LABEL_TO_ACTION:
        return _SEARCH_PLAN_LABEL_TO_ACTION[cleaned]
    raise ValueError("检索计划仅支持选择 approve（确认并开始搜索）或 fallback_light（改为普通轻搜索）。")


def resolve_deep_search_eligibility(
    root_input: dict[str, Any],
    config: AnyWebSearchConfig,
) -> tuple[bool, PlanState]:
    """分层触发边界判定：普通聊天仅手动开启；业务工作台（研发）默认允许自主进入，可关闭。"""
    if root_input.get("knowledge_only"):
        return False, "not_needed"
    research = root_input.get("research") or {}
    if isinstance(research, dict) and research.get("review_only"):
        return False, "not_needed"
    manual = bool(root_input.get("deep_search", False))
    if manual:
        return True, "awaiting_plan"
    if research and bool(config.allow_business_auto_deep_search):
        return True, "awaiting_plan"
    return False, "not_needed"


def is_plan_unlocked(state: str) -> bool:
    return state in {"approved", "approved_with_revision"}


def _ensure_control(session, root_id: str) -> RunControl:
    control = session.get(RunControl, root_id)
    if control is None:
        control = RunControl(run_id=root_id, wait_spec={})
        session.add(control)
        session.flush()
    return control


def get_deep_search_state(
    session,
    root_id: str,
    root_input: dict[str, Any],
    config: AnyWebSearchConfig,
) -> dict[str, Any]:
    """读取根运行当前持久化的深度搜索计划态与读页/动态降级计数。"""
    allowed, default_state = resolve_deep_search_eligibility(root_input, config)
    control = session.get(RunControl, root_id)
    stored = (control.wait_spec or {}).get("deep_search") if control else None
    base = {
        "allowed": allowed,
        "state": default_state,
        "read_pages": 0,
        "dynamic_fallback_pages": 0,
        "plan_id": None,
        "question_id": None,
        "revision_message": None,
    }
    if isinstance(stored, dict):
        merged = {**base, **stored}
        # 若当前策略不允许深搜（如 knowledge_only / review_only），始终保持锁定
        if not allowed:
            merged["allowed"] = False
            merged["state"] = "not_needed"
        return merged
    return base


def update_deep_search_state(session, root_id: str, **updates: Any) -> dict[str, Any]:
    """在调用方事务内原子更新 RunControl.wait_spec["deep_search"]。"""
    control = _ensure_control(session, root_id)
    spec = dict(control.wait_spec or {})
    current = dict(spec.get("deep_search") or {})
    current.update(updates)
    spec["deep_search"] = current
    control.wait_spec = spec
    control.updated_at = utcnow()
    session.flush()
    return current


def increment_deep_search_counter(session, root_id: str, counter_key: str) -> int:
    """递增 read_pages 或 dynamic_fallback_pages 计数并返回新值。"""
    control = _ensure_control(session, root_id)
    spec = dict(control.wait_spec or {})
    current = dict(spec.get("deep_search") or {})
    new_val = int(current.get(counter_key, 0)) + 1
    current[counter_key] = new_val
    spec["deep_search"] = current
    control.wait_spec = spec
    control.updated_at = utcnow()
    session.flush()
    return new_val


def try_reserve_dynamic_fallback(session, root_id: str, max_pages: int) -> bool:
    """在调用方持有根控制锁的事务内原子检查并预占 1 次动态页降级配额（失败/超时同样计次防竞态超限）。"""
    if max_pages <= 0:
        return False
    control = _ensure_control(session, root_id)
    spec = dict(control.wait_spec or {})
    current = dict(spec.get("deep_search") or {})
    used = int(current.get("dynamic_fallback_pages", 0))
    if used >= max_pages:
        return False
    current["dynamic_fallback_pages"] = used + 1
    spec["deep_search"] = current
    control.wait_spec = spec
    control.updated_at = utcnow()
    session.flush()
    return True


def apply_plan_answer(session, root_id: str, action: str) -> PlanState:
    """用户点击确认条按钮后在同一事务推进计划状态。"""
    if action == "approve":
        next_state: PlanState = "approved"
    else:
        next_state = "downgraded_light"
    update_deep_search_state(session, root_id, state=next_state)
    return next_state


def mark_plan_revised_by_steer(session, root_id: str, revision_message: str) -> dict[str, Any]:
    """用户在 waiting_input 直接发聊天微调计划：仅当当前确处 waiting_confirmation 时置 approved_with_revision。"""
    control = session.get(RunControl, root_id)
    stored = (control.wait_spec or {}).get("deep_search") if control else None
    if not isinstance(stored, dict) or stored.get("state") != "waiting_confirmation":
        return dict(stored) if isinstance(stored, dict) else {}
    return update_deep_search_state(
        session,
        root_id,
        state="approved_with_revision",
        revision_message=revision_message[:4000],
    )
