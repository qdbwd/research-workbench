"""详情清理后仍能判断重复接单，不以保留完整任务输入维持幂等。"""

import hashlib
import json


def normalized_inputs(value: dict) -> dict:
    # 保持历史已归档 Run 的 input_fingerprint 兼容（原规范化包含 auxiliary=False）。
    result = {"auxiliary": False, **value}
    if "attachments" in result:
        result["attachments"] = [{"ref_id": a["ref_id"]} for a in result["attachments"]]
    result.pop("runtime_settings", None)
    result.pop("research", None)
    result.pop("research_next", None)
    result.pop("browser_mode", None)
    if (requested := result.pop("browser_mode_requested", None)) is not None:
        result["browser_mode"] = requested
    if not result.get("deep_search"):
        result.pop("deep_search", None)
    if result.get("search_focus") is None:
        result.pop("search_focus", None)
    result["reasoning"] = result.get("reasoning", {}).get("requested", "default")
    return result


def request_fingerprint(conversation_id, task: str, inputs: dict, budgets: dict) -> str:
    payload = json.dumps([conversation_id, task, inputs, budgets], ensure_ascii=False, sort_keys=True)
    return hashlib.sha256(payload.encode()).hexdigest()


def freeze_request(row) -> None:
    """在清除原输入前冻结，沿用原先重试比较的字段与理由选择语义。"""
    if row.input_fingerprint is not None:
        return
    inputs = normalized_inputs(row.input_data) if row.kind == "agent" else row.input_data
    row.input_fingerprint = request_fingerprint(row.conversation_id, row.task, inputs, row.budgets)
    row.details_summary = {
        **row.details_summary, **({"research_budget": True} if row.input_data.get("research") else {}),
        "requested_reasoning": inputs.get("reasoning", "default"),
    }
