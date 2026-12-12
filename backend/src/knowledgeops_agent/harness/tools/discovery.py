"""把摘取的延迟目录接入本应用权限、工具结果和持久图状态。"""

import json
from typing import Any

from langchain.tools import ToolRuntime, tool
from langchain_core.messages import ToolMessage
from langchain_core.utils.function_calling import convert_to_openai_function
from langgraph.types import Command

from knowledgeops_agent.harness.tools.access import filter_tools
from knowledgeops_agent.vendor.deerflow.deferred_tools import (
    DeferredToolCatalog,
    DeferredToolFilterMiddleware,
)

APPLICATION_CAPABILITIES = {
    "knowledge": "普通对话可查阅已发布知识库。维护、草稿与审阅发布请开启「知识与学习」或挂载向量知识库。",
    "research": "研发简报、分支与成果验收。由用户在输入框开启研发模式。",
    "learning": "主题学习、复习与沉淀。由用户选择学习任务。",
    "memory": "可用长期记忆按需查询。记忆不授予操作权限。",
}


def mcp_is_deferred(context) -> bool:
    """应用目录的默认可用性独立于用户保存的 MCP 延迟装配开关。"""
    if not context.gateway.capacity.deferred_mcp_tools:
        return False
    manifest = context.resources or {}
    return (
        "feature_packs" not in manifest
        or manifest.get("tool_policy", {}).get("enabled", {}).get("middleware:tool_search") is True
    )


def discovery_tool(catalog: DeferredToolCatalog, *, application_tools=(), packs=None):
    """装配与管理详情共用声明；构造工具不会查询或连接服务。"""
    @tool
    def tool_search(query: str, runtime: ToolRuntime[Any]) -> Command:
        """查询应用能力及本任务已开放的工具，按需读取完整参数定义。

        尚未加载的 MCP 工具不能调用。用关键词描述所需动作，如“浏览器 页面”；
        或用 select:完整工具名,完整工具名 精确选择。keywords: 前缀可选；普通输入
        不解释为正则。关键词取前256字符、最多16词，按覆盖与名称命中返回最多5项。
        只查询冻结目录，不联网安装工具；没找到时改用目录工具名称/原始描述关键词。
        返回 Schema 之后再按其中参数调用；停用、只读限制和原审批仍然有效。
        """
        available = DeferredToolCatalog(tuple(filter_tools(runtime.context, (*catalog.tools, *application_tools))))
        matched = available.search(query)
        names = [item.name for item in matched]
        capabilities = {
            name: {"description": value, "available": name in packs or name == "memory"}
            for name, value in APPLICATION_CAPABILITIES.items()
        } if packs is not None else {}
        content = json.dumps({
            "tools": [convert_to_openai_function(item) for item in matched],
            "available_count": len(available.tools),
            **({"application_capabilities": capabilities} if packs is not None else {}),
            "hint": "未命中时可用服务名、动作或英文原始工具名查询；搜索不扩大权限。",
        }, ensure_ascii=False)
        return Command(update={
            "promoted_tools": {"catalog_hash": catalog.hash, "run_id": runtime.context.run_id,
                               "names": [name for name in names if name in catalog.names],
                               "recent": [name for name in names if name in catalog.names]},
            "messages": [ToolMessage(content=content, name="tool_search", tool_call_id=runtime.tool_call_id)],
        })

    if packs is None:
        tool_search.description = tool_search.description.replace(
            "查询应用能力及本任务已开放的工具，按需读取完整参数定义。",
            "在本任务已授权的外部 MCP 工具目录中查询并加载完整参数定义。",
            1,
        )
    return tool_search


def build_discovery(context, external, *, search_enabled: bool, application_tools=()) -> list:
    """只对新容量合同的 MCP 延迟；旧快照维持旧可见性，不改历史待执行调用。"""
    packs = (context.resources or {}).get("feature_packs")
    if not search_enabled:
        return []
    deferred = tuple(external) if mcp_is_deferred(context) else ()
    if not deferred and (packs is None or context.run_id != context.root_id):
        return []
    catalog = DeferredToolCatalog(deferred)
    return [DeferredToolFilterMiddleware(
        catalog, context.run_id, discovery_tool(catalog, application_tools=application_tools, packs=packs),
    )]
