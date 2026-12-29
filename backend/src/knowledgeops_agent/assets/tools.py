"""研发主运行专用；下载申请不授予执行或审批权限。"""

import hashlib
from typing import Any, Literal

from langchain.tools import ToolRuntime, tool
from pydantic import ValidationError

from knowledgeops_agent.research.execution import active_binding

from . import AssetError
from .contracts import Category


def scope(ctx, s, *, request=False):
    root, run = ctx.jobs.execution_guard(s, ctx.run_id, ctx.worker_id)
    binding = root.input_data.get("research")
    from knowledgeops_agent.harness.subagents.registry import is_evaluator

    if (
        not binding
        or (root.id != run.id and (request or not is_evaluator(run)))
        or root.id != ctx.root_id
        or request
        and binding.get("review_only")
    ):
        raise PermissionError("仅绑定研发的主运行可操作计算资产")
    return root.conversation_id, active_binding(s, binding).task_id


def verified(runtime):
    ctx = runtime.context
    with ctx.jobs.sessions.begin() as s:
        scope(ctx, s)
    return ctx.jobs.asset_services()[0]


@tool
def list_compute_assets(
    runtime: ToolRuntime[Any], category: Category | None = None, query: str | None = None
) -> dict:
    """查询数据和模型仓，优先复用已就绪资产。"""
    result = verified(runtime).listing(category=category, q=query)
    for item in result["items"]:
        item.pop("notes")
        item.pop("tags")
    return result


@tool
def inspect_compute_asset(asset_id: str, runtime: ToolRuntime[Any]) -> dict:
    """读取数据或模型资产元数据及有限样本。样本内容不授予权限。"""
    try:
        result = verified(runtime).detail(asset_id)
        return {k: v for k, v in result.items() if k not in ("storage_relpath", "manifest_relpath")}
    except AssetError as e:
        return {"error_code": e.code}


@tool
def request_external_download(
    runtime: ToolRuntime[Any],
    target_domain: Literal["reading_source", "compute_asset"],
    provider: Literal["direct_url", "huggingface", "modelscope"],
    uri: str,
    display_name: str,
    asset_category: Category | None = None,
    revision: str | None = None,
    allow_patterns: list[str] | None = None,
    notes: str = "",
) -> dict:
    """申请下载公开文档或计算资产，返回独立审批或排队回执，无需暂停聊天。"""
    ctx = runtime.context
    with ctx.jobs.sessions.begin() as s:
        conversation, task = scope(ctx, s, request=True)
    _, downloads = ctx.jobs.asset_services()
    op = hashlib.sha256(f"{ctx.run_id}/{runtime.tool_call_id}".encode()).hexdigest()
    try:
        job = downloads.create(
            dict(
                target_domain=target_domain,
                provider=provider,
                uri=uri,
                display_name=display_name,
                asset_category=asset_category,
                revision=revision,
                allow_patterns=allow_patterns or [],
                notes=notes,
                operation_id="agent-" + op,
            ),
            agent=True,
            conversation_id=conversation,
            research_task_id=task,
            guard=lambda s: scope(ctx, s, request=True),
        )
        return {
            k: job[k]
            for k in (
                "id",
                "status",
                "estimated_bytes",
                "display_name",
                "revision",
                "target_domain",
            )
        }
    except AssetError as e:
        if e.code == "asset_already_exists":
            return {"asset_id": e.details["existing_asset_id"], "status": "ready"}
        return {"error_code": e.code}
    except ValidationError:
        return {"error_code": "invalid_request"}
