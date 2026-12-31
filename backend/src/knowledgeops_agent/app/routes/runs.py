"""runs HTTP 接口；业务处理委托给已有应用服务。"""

from __future__ import annotations

import asyncio
import json
from typing import Annotated, Literal

from fastapi import APIRouter, HTTPException, Query, Request
from fastapi.encoders import jsonable_encoder
from fastapi.responses import Response, StreamingResponse
from pydantic import BaseModel, ConfigDict, Field

from knowledgeops_agent.app.artifacts import promote_artifact, read_artifact_view
from knowledgeops_agent.app.dependencies import svc
from knowledgeops_agent.app.lifecycle.access import DetailsExpired
from knowledgeops_agent.app.runs.children import ChildRuns
from knowledgeops_agent.app.runs.details import run_process, task_details, tool_call_details
from knowledgeops_agent.app.runs.events import iter_run_events
from knowledgeops_agent.app.runs.guidance import (
    guide_and_resume,
    guide_and_resume_receipt,
    steer,
    steer_receipt,
)
from knowledgeops_agent.app.runs.questions import QuestionAnswer, QuestionView, RunQuestions
from knowledgeops_agent.app.runs.queued_message import edit_queued_message, withdraw_queued_message
from knowledgeops_agent.app.runs.service import Budgets
from knowledgeops_agent.app.schemas import (
    GuidanceInput,
    GuideAndResumeInput,
    PromoteArtifactInput,
    QueuedMessageInput,
    QueuedMessageResponse,
    ResumeInput,
    RunSummaryResponse,
    SteerInput,
)
from knowledgeops_agent.harness.mcp.calls import MCPCalls
from knowledgeops_agent.harness.runtime.resources import ResourceService
from knowledgeops_agent.research.contracts import PlanAnswer

router = APIRouter()


class ChildInstructionInput(BaseModel):
    """HTTP 入口只接收真人输入，来源不能由客户端伪造。"""

    model_config = ConfigDict(extra="forbid")
    request_key: str = Field(min_length=1, max_length=200)
    message: str = Field(min_length=1, max_length=20000)


class RunCleanupInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    mode: Literal["older_than_days", "evolution_only"]
    older_than_days: int = Field(default=30, ge=1, le=365)
    dry_run: bool = False
    limit: int = Field(default=50, ge=1, le=200)


@router.get("/api/runs/{run_id}/children")
def children(run_id: str, request: Request):
    return ChildRuns(svc(request).jobs).list(run_id)


@router.get("/api/runs/{run_id}/children/{child_id}")
def child(run_id: str, child_id: str, request: Request):
    return ChildRuns(svc(request).jobs).get(run_id, child_id)


@router.get("/api/runs/{run_id}/children/{child_id}/instructions")
def child_instructions(run_id: str, child_id: str, request: Request):
    return ChildRuns(svc(request).jobs).instructions(run_id, child_id)


@router.post("/api/runs/{run_id}/children/{child_id}/instructions")
def instruct_child(run_id: str, child_id: str, body: ChildInstructionInput, request: Request):
    return ChildRuns(svc(request).jobs).update(
        run_id, child_id, body.message, request_key=body.request_key, origin="human",
    )


@router.post("/api/runs/{run_id}/children/{child_id}/cancel")
def cancel_child(run_id: str, child_id: str, request: Request):
    return ChildRuns(svc(request).jobs).cancel(run_id, child_id)


@router.get("/api/runs")
def runs(request: Request, conversation_id: str | None = None, root_id: str | None = None):
    return svc(request).jobs.list_runs(conversation_id=conversation_id, root_id=root_id)


@router.get("/api/runs/page")
def runs_page(
    request: Request,
    conversation_id: str | None = None,
    root_id: str | None = None,
    status: str | None = None,
    exclude_kind: str | None = None,
    roots_only: bool = False,
    cursor: str | None = None,
    limit: int = Query(20, ge=1, le=100),
):
    return svc(request).jobs.runs_page(
        conversation_id=conversation_id,
        root_id=root_id,
        status=status,
        exclude_kind=exclude_kind,
        roots_only=roots_only,
        cursor=cursor,
        limit=limit,
    )


@router.get("/api/runs/{run_id}")
def run(run_id: str, request: Request):
    dependencies = svc(request)
    result = dependencies.jobs.get_run(run_id)
    ledger = dependencies.gateway.ledger
    result["model_usage"] = {
        **ledger.summary(result["root_id"]),
        "total_tokens": ledger.total_tokens(result["root_id"]),
    }
    return result


@router.post("/api/runs/cleanup")
def cleanup_runs(body: RunCleanupInput, request: Request):
    return svc(request).lifecycle.details.cleanup(**body.model_dump())


@router.get("/api/runs/{run_id}/records")
def run_records(run_id: str, request: Request, after: Annotated[int, Query(ge=0)] = 0):
    dependencies = svc(request)
    row = dependencies.jobs.get_run(run_id)
    if not row["details_available"]:
        return {"run": row, "models": [], "events": [],
                "event_page": {"after": after, "next_after": None, "total": 0, "expired": True},
                "artifacts": dependencies.jobs.artifacts(run_id), "resources": None,
                "continuation": None, "guidance": [], "mcp_calls": []}
    # 每次读取固定到已观察的事件序号；持续流式写入不会让当前页边界漂移。
    events = [
        event
        for event in dependencies.jobs.events(run_id, after=after, limit=200)
        if event["sequence"] <= row["last_event"]
    ]
    cursor = events[-1]["sequence"] if events else after
    return {
        "run": row,
        "models": dependencies.gateway.ledger.records(root_id=row["root_id"]),
        "events": events,
        "event_page": {
            "after": after,
            "next_after": cursor if cursor < row["last_event"] else None,
            "total": row["last_event"],
        },
        "artifacts": dependencies.jobs.artifacts(run_id),
        "resources": ResourceService(dependencies.sessions).read(row["root_id"]),
        "continuation": dependencies.jobs.continuation(run_id),
        "guidance": dependencies.jobs.guidance(row["root_id"]),
        "mcp_calls": MCPCalls.for_root(dependencies.sessions, row["root_id"]),
    }


@router.get("/api/runs/{run_id}/summary", response_model=RunSummaryResponse)
def run_summary(run_id: str, request: Request):
    return task_details(svc(request).sessions, run_id)


@router.get("/api/runs/{run_id}/process")
def run_process_view(run_id: str, request: Request):
    return run_process(svc(request).sessions, run_id)


@router.get("/api/runs/{run_id}/tools/{tool_call_id}")
def run_tool_detail(run_id: str, tool_call_id: str, request: Request):
    try:
        return tool_call_details(svc(request).sessions, run_id, tool_call_id)
    except PermissionError as exc:
        raise HTTPException(410, str(exc)) from None
    except KeyError:
        raise HTTPException(404, "tool call not found") from None


@router.get("/api/runs/{run_id}/artifacts/{artifact_id}")
def run_artifact(run_id: str, artifact_id: str, request: Request, start: int = 0):
    return read_artifact_view(svc(request).jobs, run_id, artifact_id, start=start)


@router.post("/api/runs/{run_id}/artifacts/{artifact_id}/promote")
def promote_run_artifact(
    run_id: str,
    artifact_id: str,
    request: Request,
    body: PromoteArtifactInput | None = None,
):
    dependencies = svc(request)
    payload = body or PromoteArtifactInput()
    try:
        return promote_artifact(
            dependencies.jobs,
            dependencies.sources,
            run_id,
            artifact_id,
            target=payload.target,
            title=payload.title,
        )
    except DetailsExpired:
        raise
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from None


@router.get("/api/runs/{run_id}/events")
async def events(run_id: str, request: Request, after: int = 0):
    dependencies = svc(request)
    await asyncio.to_thread(dependencies.jobs.get_run, run_id)
    try:
        cursor = max(after, int(request.headers.get("last-event-id", "0")))
    except ValueError:
        raise HTTPException(422, "invalid event cursor") from None

    return StreamingResponse(
        iter_run_events(
            dependencies.jobs,
            dependencies.event_bridge,
            run_id,
            cursor,
            request.is_disconnected,
        ),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache, no-transform",
            "X-Accel-Buffering": "no",
        },
    )


@router.get("/api/runs/{run_id}/guidance")
def guidance(run_id: str, request: Request):
    jobs = svc(request).jobs
    return jobs.guidance(jobs.get_run(run_id)["root_id"])


@router.post("/api/runs/{run_id}/guide")
def guide(run_id: str, body: GuidanceInput, request: Request):
    return svc(request).jobs.guide(
        run_id, target_id=body.target_root_id, target_generation=body.target_generation
    )


@router.post("/api/runs/{run_id}/guide-and-resume", status_code=202)
def resume_with_guidance(run_id: str, body: GuideAndResumeInput, request: Request):
    dependencies = svc(request)
    return guide_and_resume(
        dependencies.jobs, dependencies.gateway.ledger, run_id,
        request_key=body.request_key, expected_generation=body.expected_generation, message=body.message,
    )


@router.get("/api/runs/{run_id}/guide-and-resume-receipt")
def resume_with_guidance_receipt(
    run_id: str, request_key: Annotated[str, Query(min_length=1, max_length=200)], request: Request,
):
    return guide_and_resume_receipt(svc(request).jobs, run_id, request_key)


@router.post("/api/runs/{run_id}/steer", status_code=202)
def steer_run(run_id: str, body: SteerInput, request: Request):
    dependencies = svc(request)
    return steer(dependencies.jobs, dependencies.gateway.ledger, run_id, **body.model_dump())


class ConversationSteerInput(SteerInput):
    run_id: Annotated[str, Field(min_length=1, max_length=36)]


@router.post("/api/conversations/{conversation_id}/steer", status_code=202)
def steer_conversation(conversation_id: str, body: ConversationSteerInput, request: Request):
    dependencies = svc(request)
    return steer(dependencies.jobs, dependencies.gateway.ledger, conversation_id=conversation_id, **body.model_dump())


@router.get("/api/runs/{run_id}/steer-receipt")
def get_steer_receipt(
    run_id: str, request_key: Annotated[str, Query(min_length=1, max_length=200)], request: Request,
):
    return steer_receipt(svc(request).jobs, run_id, request_key)


@router.patch("/api/runs/{run_id}/queued-message", response_model=QueuedMessageResponse)
def edit_queued(run_id: str, body: QueuedMessageInput, request: Request):
    return edit_queued_message(svc(request).jobs, run_id, body.content, body.attachment_ids)


@router.delete("/api/runs/{run_id}/queued-message")
def withdraw_queued(run_id: str, request: Request):
    return withdraw_queued_message(svc(request).jobs, run_id)


@router.post("/api/runs/{run_id}/cancel")
def cancel(run_id: str, request: Request):
    return svc(request).jobs.cancel(run_id)


@router.get("/api/runs/{run_id}/questions")
def questions(run_id: str, request: Request):
    jobs = svc(request).jobs
    return RunQuestions(jobs).list(jobs.get_run(run_id)["root_id"])


@router.post("/api/runs/{run_id}/questions/{question_id}/answer", response_model=QuestionView)
def answer_question(
    run_id: str, question_id: str, body: QuestionAnswer | PlanAnswer, request: Request
):
    jobs = svc(request).jobs
    return RunQuestions(jobs).answer(jobs.get_run(run_id)["root_id"], question_id, body)


@router.post("/api/runs/{run_id}/pause")
def pause(run_id: str, request: Request):
    return svc(request).jobs.pause(run_id)


@router.post("/api/runs/{run_id}/resume", status_code=202)
def resume(run_id: str, body: ResumeInput, request: Request):
    dependencies = svc(request)
    row = dependencies.jobs.get_run(run_id)
    if not row["details_available"]:
        raise HTTPException(410, "运行详情已过期或正在清理，不能原地恢复；请创建新任务。")
    if row["parent_id"] or row["status"] not in {
        "failed",
        "cancelled",
        "interrupted",
        "budget_exhausted",
        "paused",
    }:
        raise ValueError("only stopped root tasks can be resumed")
    limits = Budgets.model_validate({**row["budgets"], **body.budgets})
    usage = dependencies.gateway.ledger.summary(row["root_id"])
    if row["kind"] == "material":
        # 确定性材料解析不消耗模型预算。
        return dependencies.jobs.resume(run_id, budgets=limits.model_dump())
    if usage["root_used"] >= limits.model_requests:
        raise ValueError("remaining model request budget required before resume")
    # 全部恢复校验通过并在任务入队提交前同步账本授权，避免被拒请求提前改写根上限。
    return dependencies.jobs.resume(
        run_id,
        budgets=limits.model_dump(),
        before_commit=lambda: dependencies.gateway.ledger.set_root_limit(
            row["root_id"], limits.model_requests
        ),
    )


@router.get("/api/runs/{run_id}/export")
def run_export(run_id: str, request: Request):
    records = run_records(run_id, request)
    if not records["run"]["details_available"]:
        raise HTTPException(410, "完整运行轨迹已过期或正在清理，无法导出。")
    target = records["run"]["last_event"]
    cursor = records["events"][-1]["sequence"] if records["events"] else 0
    # 导出覆盖快照中的所有页。运行仍活跃时只导出 target 之前的事件，
    # 不无限追赶新流；目标序号保留在 run.last_event/event_page.total 中。
    while cursor < target:
        batch = [
            event
            for event in svc(request).jobs.events(run_id, after=cursor, limit=1000)
            if event["sequence"] <= target
        ]
        if not batch:
            raise RuntimeError("run event snapshot is incomplete")
        records["events"].extend(batch)
        cursor = batch[-1]["sequence"]
    records["event_page"]["next_after"] = None
    return Response(
        json.dumps(jsonable_encoder(records), ensure_ascii=False, indent=2),
        media_type="application/json",
        headers={
            "Content-Disposition": f'attachment; filename="run-{run_id}.json"',
        },
    )
