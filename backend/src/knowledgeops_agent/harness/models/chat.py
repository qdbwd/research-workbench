"""LangChain 模型适配层：工具绑定与请求统一经过模型网关。"""

from __future__ import annotations

from time import monotonic
from typing import Any

from langchain_core.language_models.chat_models import BaseChatModel
from langchain_core.messages import AIMessage
from langchain_core.outputs import ChatGeneration, ChatResult
from pydantic import Field

from knowledgeops_agent.app.runs.service import RunStopped
from knowledgeops_agent.harness.models.gateway import ModelCallCancelled
from knowledgeops_agent.harness.models.validation import leaked_tool_protocol
from knowledgeops_agent.harness.runtime.resources import ResourceService
from knowledgeops_agent.harness.tools.access import (
    filter_tools,
)
from knowledgeops_agent.persistence.models import new_id

STREAM_FLUSH_CHARACTERS = 32
STREAM_FLUSH_SECONDS = 0.060
STREAM_CANCEL_CHECK_SECONDS = 0.250


class LedgerChatModel(BaseChatModel):
    """将 LangChain 的标准模型接口接到统一账本，禁止旁路模型请求。

    bind_tools 只记录本轮工具说明。真正的 _generate 才检查取消、预占额度、
    请求供应商，并把流式片段作为可恢复事件写入数据库。
    """

    context: Any = Field(exclude=True)

    @property
    def _llm_type(self) -> str:
        return "knowledgeops-ledger-model"

    def bind_tools(self, tools, *, tool_choice=None, **kwargs):
        if tool_choice is not None:
            kwargs["tool_choice"] = tool_choice
        return self.bind(tools=tools, **kwargs)

    def _generate(self, messages, stop=None, run_manager=None, **kwargs):
        context = self.context
        root = context.jobs.guard(context.run_id, worker_id=context.worker_id)
        # 摘要中间件可能已执行模型请求；每次真正发出研究/主请求前重新核对撤回。
        if context.resources is not None:
            ResourceService(context.jobs.sessions).validate(context, context.resources)
        tools = kwargs.pop("tools", ())
        if context.resources is not None:
            # 上下文压缩本身可能耗时；真正发送前再次检查期间发生的工具撤回。
            tools = filter_tools(context, tools)
        from knowledgeops_agent.harness.models.reasoning import run_reasoning_parameters

        # 以根运行的冻结思考参数解析输出上限，已绑定的模型步骤仍使用原请求。
        kwargs.update(run_reasoning_parameters(context))
        from knowledgeops_agent.harness.models.steps import bind_step_request

        explicit_max_tokens = "max_tokens" in kwargs
        call_id, messages, tools, kwargs = bind_step_request(
            context, messages, tools, {**({"stop": stop} if stop else {}), **kwargs},
        )
        # 步骤快照会预填自动输出上限。仅在主模型能精确重现冻结值时恢复其自动语义，
        # 让网关按备用容量重算，不改动快照、原请求指纹或调用方显式限制。
        if call_id and not explicit_max_tokens and "max_tokens" in kwargs:
            automatic = dict(kwargs)
            frozen = automatic.pop("max_tokens")
            if context.gateway.request_parameters(automatic)["max_tokens"] == frozen:
                kwargs = automatic
        event_scope = {"call_id": call_id or new_id()}
        fragments: list[str] = []
        pending_kind = ""
        pending_size = 0
        flush_after = 0.0
        check_after = 0.0

        def flush() -> None:
            nonlocal pending_size
            if fragments:
                context.jobs.append_event(
                    context.run_id, pending_kind, {**event_scope, "text": "".join(fragments)},
                )
                fragments.clear()
                pending_size = 0

        def collect(kind: str, content: str) -> None:
            nonlocal pending_kind, pending_size, flush_after
            if kind != pending_kind:
                flush()
                pending_kind = kind
            if not fragments:
                flush_after = monotonic() + STREAM_FLUSH_SECONDS
            fragments.append(content)
            pending_size += len(content)
            if pending_size >= STREAM_FLUSH_CHARACTERS:
                flush()

        def tick() -> float:
            nonlocal check_after
            now = monotonic()
            if now >= check_after:
                check_after = now + STREAM_CANCEL_CHECK_SECONDS
                if context.jobs.stream_cancel_requested(
                    context.run_id, root_id=context.root_id, worker_id=context.worker_id,
                ):
                    raise ModelCallCancelled("generation interrupted")
            if fragments and now >= flush_after:
                flush()
            deadline = min(check_after, flush_after) if fragments else check_after
            return max(0.0, deadline - monotonic())

        evaluating = (
            context.run_id != context.root_id
            and (context.jobs.get_run(context.run_id).get("input") or {}).get("system_role")
            == "builtin-research-evaluator"
        )
        context.jobs.append_event(context.run_id, "model_started", event_scope)
        try:
            response = context.gateway.invoke(
                messages,
                root_id=context.root_id,
                run_id=context.run_id,
                purpose="research_evaluator"
                if evaluating
                else "research"
                if context.run_id != context.root_id
                else "agent",
                root_limit=1000
                if (root.get("input") or {}).get("autopilot_session_id")
                else root["budgets"]["model_requests"],
                root_reserve=1 if context.run_id != context.root_id else 0,
                tools=tools,
                stream=True,
                on_chunk=lambda content: collect("model_delta", content),
                on_reasoning=lambda content: collect("reasoning_delta", content),
                on_stream_tick=tick,
                on_retry=lambda info: context.jobs.append_event(
                    context.run_id,
                    "model_retrying",
                    {**info, **event_scope},
                ),
                on_fallback=lambda info: context.jobs.append_event(
                    context.run_id,
                    "model_fallback",
                    {**info, **event_scope},
                ),
                on_stream_progress=lambda: context.jobs.note_progress(context.run_id),
                call_id=call_id,
                **kwargs,
            )
        except ModelCallCancelled as error:
            # 图保留原续跑位置。可见正文由终态事务写到下一轮的延续快照。
            text = context.jobs.abort_model_stream(
                context.run_id, event_scope["call_id"], worker_id=context.worker_id,
                pending_kind=pending_kind, pending_text="".join(fragments),
            )
            if text.strip() and not leaked_tool_protocol(AIMessage(text)):
                context.aborted_response = (event_scope["call_id"], text)
            raise RunStopped("cancelled") from error
        flush()
        context.jobs.append_event(
            context.run_id,
            "model_finished",
            {
                **event_scope,
                "tool_calls": len(response.tool_calls),
                "usage": response.usage_metadata,
            },
        )
        return ChatResult(generations=[ChatGeneration(message=response)])
