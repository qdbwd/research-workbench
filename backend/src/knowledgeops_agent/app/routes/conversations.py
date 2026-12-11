"""conversations HTTP 接口；业务处理委托给已有应用服务。"""

from __future__ import annotations

import asyncio
from typing import Annotated, Literal

from fastapi import APIRouter, HTTPException, Query, Request, Response
from pydantic import BaseModel, ConfigDict, Field, StringConstraints
from starlette.responses import StreamingResponse

from knowledgeops_agent.app.conversation_management import ConversationManagement, EmptyConversation
from knowledgeops_agent.app.conversation_projects import ConversationProjects
from knowledgeops_agent.app.conversations import ConversationBrowser, fingerprint
from knowledgeops_agent.app.dependencies import reasoning_service, svc
from knowledgeops_agent.app.schemas import (
    ConversationForkInput,
    ConversationInput,
    ConversationUpdateInput,
    InputModel,
    MessageInput,
    RunViewResponse,
    ThreadSnapshotResponse,
)

router = APIRouter()


@router.get("/api/conversations/{conversation_id}/snapshot", response_model=ThreadSnapshotResponse)
def conversation_snapshot(conversation_id: str, request: Request,
                          cursor: str | None = Query(default=None, max_length=1024),
                          message_id: str | None = Query(default=None, max_length=36),
                          queue_after: int = Query(default=0, ge=0),
                          limit: int = Query(default=40, ge=1, le=100)):
    from knowledgeops_agent.app.runs.thread_snapshot import thread_snapshot

    return thread_snapshot(svc(request).sessions, conversation_id, cursor=cursor,
                           message_id=message_id, queue_after=queue_after, limit=limit)


@router.get("/api/conversations/{conversation_id}/events")
async def conversation_events(conversation_id: str, request: Request, after: int = Query(default=0, ge=0)):
    from knowledgeops_agent.app.runs.conversation_events import (
        iter_conversation_events,
        require_event_conversation,
    )

    services = svc(request)
    try:
        cursor = max(after, int(request.headers.get("last-event-id", "0")))
    except ValueError:
        raise HTTPException(422, "invalid event cursor") from None
    if cursor > 2**63 - 1:
        raise HTTPException(422, "invalid event cursor")
    await asyncio.to_thread(require_event_conversation, services.sessions, conversation_id)
    return StreamingResponse(iter_conversation_events(
        services.sessions, services.event_bridge, conversation_id, cursor, request.is_disconnected,
    ), media_type="text/event-stream", headers={"Cache-Control": "no-cache, no-transform", "X-Accel-Buffering": "no"})


@router.get("/api/conversations/{conversation_id}/memory-snapshot")
def get_memory_snapshot(conversation_id: str, request: Request):
    from knowledgeops_agent.evolution.snapshots import conversation_memory_snapshot_view

    with svc(request).sessions() as session:
        return conversation_memory_snapshot_view(session, conversation_id)


@router.post("/api/conversations/{conversation_id}/memory-snapshot/refresh")
def refresh_memory_snapshot(conversation_id: str, request: Request):
    from knowledgeops_agent.app.runs.control import lock_control
    from knowledgeops_agent.evolution.snapshots import refresh_conversation_memory_snapshot

    with svc(request).sessions.begin() as session:
        lock_control(session)
        return refresh_conversation_memory_snapshot(session, conversation_id)



class ConversationDeletionInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    expected_version: str = Field(pattern=r"^[0-9a-f]{64}$")


ProjectName = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=100)]


class ProjectCreate(InputModel):
    name: ProjectName
    request_key: str = Field(min_length=1, max_length=200)


class ProjectEdit(InputModel):
    name: ProjectName | None = None
    pinned: bool | None = None


class ProjectMove(InputModel):
    project_id: str | None = Field(min_length=1, max_length=36)
    expected_revision: int = Field(ge=0)


@router.get("/api/conversation-projects")
def list_projects(request: Request):
    return ConversationProjects(svc(request).sessions).list()


@router.post("/api/conversation-projects", status_code=201)
def create_project(body: ProjectCreate, request: Request):
    return ConversationProjects(svc(request).sessions).create(body.name, body.request_key)


@router.patch("/api/conversation-projects/{project_id}")
def edit_project(project_id: str, body: ProjectEdit, request: Request):
    return ConversationProjects(svc(request).sessions).edit(project_id, body.model_dump(exclude_none=True))


@router.delete("/api/conversation-projects/{project_id}", status_code=204)
def remove_project(project_id: str, request: Request):
    ConversationProjects(svc(request).sessions).remove(project_id)
    return Response(status_code=204)


@router.post("/api/conversation-projects/{project_id}/archive-conversations")
def archive_project_conversations(project_id: str, request: Request):
    return ConversationManagement(svc(request).sessions).archive_project(project_id)


@router.patch("/api/conversations/{conversation_id}/project")
def move_conversation(conversation_id: str, body: ProjectMove, request: Request):
    return ConversationProjects(svc(request).sessions).move(conversation_id, body.project_id, body.expected_revision)


def _deletion_view(row):
    # 公开进度不包含领取凭据、内部游标或文件清单。
    return {key: row[key] for key in ("id", "target_id", "status", "phase", "summary", "last_error", "created_at", "updated_at", "finished_at")}


@router.get("/api/conversations/{conversation_id}/deletion-preview")
def deletion_preview(conversation_id: str, request: Request):
    return svc(request).lifecycle.conversations.preview(conversation_id)


@router.delete("/api/conversations/{conversation_id}", status_code=202)
def delete_conversation(conversation_id: str, body: ConversationDeletionInput, request: Request):
    try:
        return _deletion_view(svc(request).lifecycle.conversations.admit(conversation_id, expected_version=body.expected_version))
    except ValueError as error:
        raise HTTPException(409, str(error)) from None


def _conversation_job(conversation_id, request):
    from sqlalchemy import select

    from knowledgeops_agent.app.lifecycle.conversations import completed_deletion_view
    from knowledgeops_agent.app.lifecycle.jobs import job_view
    from knowledgeops_agent.persistence.models import CleanupJob, Conversation

    with svc(request).sessions() as session:
        row = session.scalar(select(CleanupJob).where(CleanupJob.target_kind == "conversation", CleanupJob.target_id == conversation_id))
        if row is not None:
            return job_view(row)
        conversation = session.get(Conversation, conversation_id)
        if conversation is not None and conversation.deletion_state == "deleted":
            # 已完成作业按期限回收后，墓碑仍能回答删除是否完成。
            return completed_deletion_view(conversation)
        raise KeyError("conversation deletion not found")


@router.get("/api/conversations/{conversation_id}/deletion")
def deletion_status(conversation_id: str, request: Request):
    return _deletion_view(_conversation_job(conversation_id, request))


@router.post("/api/conversations/{conversation_id}/deletion/retry", status_code=202)
def retry_deletion(conversation_id: str, request: Request):
    row = _conversation_job(conversation_id, request)
    if row["id"] is not None:
        row = svc(request).lifecycle.conversations.retry(row["id"])
    return _deletion_view(row)


@router.get("/api/conversations")
def conversations(request: Request, include_trials: bool = True, include_archived: bool = False):
    return svc(request).jobs.conversations(include_trials=include_trials, include_archived=include_archived)


@router.get("/api/conversations/page")
def conversation_page(request: Request, q: str = Query(default="", max_length=200),
                      cursor: str | None = Query(default=None, max_length=1024), limit: int = Query(default=20, ge=1, le=100),
                      project: str | None = Query(default=None, max_length=36),
                      archived: Literal["active", "only", "all"] = "active"):
    return ConversationBrowser(svc(request).sessions).page(
        query=q, cursor=cursor, limit=limit, project=project, archived=archived,
    )


@router.get("/api/conversations/creation-receipt")
def creation_receipt(request: Request, request_key: str = Query(min_length=1, max_length=200)):
    return svc(request).jobs.creation_receipt(request_key)


@router.get("/api/client-state")
def client_state(request: Request):
    from knowledgeops_agent.persistence.redis import database_namespace

    return {"namespace": database_namespace(svc(request).engine), "contract_version": 1}


@router.post("/api/conversations", status_code=201)
def create_conversation(body: ConversationInput, request: Request):
    dependencies = svc(request)
    return dependencies.jobs.create_conversation(body.title, request_key=body.request_key,
                                                 trial_case=body.trial_case, sources=dependencies.sources,
                                                 project_id=body.project_id)


@router.get("/api/research-trial")
def research_trial_catalog():
    from knowledgeops_agent.research.trial import trial_catalog

    return trial_catalog()


@router.get("/api/research-trial/completed")
def research_trial_completed():
    from knowledgeops_agent.research.trial import completed_trial

    case = completed_trial()
    if case is None:
        raise HTTPException(404, "已完成案例暂不可用。")
    return case


@router.get("/api/conversations/{conversation_id}/trial")
def conversation_trial(conversation_id: str, request: Request):
    from knowledgeops_agent.persistence.models import Conversation
    from knowledgeops_agent.research.trial import trial_catalog

    with svc(request).sessions() as session:
        row = session.get(Conversation, conversation_id)
        if row is None or row.deletion_state != "active":
            raise KeyError("conversation not found")
        return trial_catalog(row.trial_case) if row.trial_case else None


@router.get("/api/conversations/{conversation_id}/messages")
def messages(conversation_id: str, request: Request):
    return svc(request).jobs.messages(conversation_id)


@router.get("/api/conversations/{conversation_id}/messages/page")
def message_page(conversation_id: str, request: Request, cursor: str | None = Query(default=None, max_length=1024),
                 anchor: str | None = Query(default=None, max_length=120), limit: int = Query(default=40, ge=1, le=100)):
    return ConversationBrowser(svc(request).sessions).messages(conversation_id, cursor=cursor, anchor=anchor, limit=limit)


@router.get("/api/conversations/{conversation_id}/submission-receipt")
def submission_receipt(conversation_id: str, request: Request, request_key: str = Query(min_length=1, max_length=200)):
    row = svc(request).jobs.lookup_submission(conversation_id, request_key)
    return {"state": "accepted", "run_id": row["id"], "status": row["status"]} if row else {"state": "not_accepted"}


@router.patch("/api/conversations/{conversation_id}")
def update_conversation(conversation_id: str, body: ConversationUpdateInput, request: Request):
    return ConversationManagement(svc(request).sessions).update(conversation_id, **body.model_dump(exclude_unset=True))


@router.post("/api/conversations/{conversation_id}/fork", status_code=201)
def fork_conversation(conversation_id: str, body: ConversationForkInput, request: Request):
    try:
        return ConversationManagement(svc(request).sessions).fork(conversation_id, **body.model_dump())
    except EmptyConversation as error:
        raise HTTPException(400, str(error)) from None


@router.get("/api/conversations/{conversation_id}/context-usage")
def conversation_context_usage(conversation_id: str, request: Request):
    from knowledgeops_agent.harness.context.usage import context_usage

    dependencies = svc(request)
    return context_usage(dependencies.sessions, dependencies.gateway, conversation_id)


@router.post("/api/conversations/{conversation_id}/messages", status_code=202, response_model=RunViewResponse)
def send_message(conversation_id: str, body: MessageInput, request: Request):
    dependencies = svc(request)
    excluded = {"browser_mode"} if body.browser_mode is None else set()
    if body.rag_scope == "auto":
        excluded.update(("rag_scope", "collection_ids"))
    if not body.knowledge_mode:
        excluded.add("knowledge_mode")
    if not body.deep_search:
        excluded.add("deep_search")
    if body.search_focus is None:
        excluded.add("search_focus")
    if body.replace_paused_run_id is None:
        # 保持已有提交回执摘要兼容，只有实际使用替换时才加入新字段。
        excluded.update(("replace_paused_run_id", "replace_paused_generation"))
    payload = body.model_dump(exclude=excluded)
    accepted = dependencies.jobs.lookup_submission(conversation_id, body.request_key, body=payload)
    if accepted is not None:
        return accepted
    from knowledgeops_agent.harness.permissions.settings import ExecutionSettings

    defaults = ExecutionSettings(dependencies.sessions).get(conversation_id)
    for source_id in body.source_ids:
        dependencies.sources.get_source(source_id)
    return dependencies.jobs.enqueue(
        conversation_id,
        body.content,
        request_key=body.request_key,
        publication_mode=body.publication_mode,
        knowledge_only=body.knowledge_only,
        knowledge_mode=body.knowledge_mode,
        browser_mode=body.browser_mode,
        delegation=body.delegation,
        reasoning=reasoning_service(request).freeze(
            body.reasoning_effort or defaults["reasoning_effort"]
        ),
        inherit_reasoning=body.reasoning_effort is None,
        expected_runtime_revision=defaults["revision"],
        source_ids=body.source_ids,
        rag_scope=body.rag_scope,
        collection_ids=body.collection_ids,
        deep_search=body.deep_search,
        search_focus=body.search_focus,
        explicit_searches_budget="searches" in body.budgets.model_fields_set,
        budgets=body.budgets.model_dump(),
        learning_task_id=body.learning_task_id,
        submission_fingerprint=fingerprint([conversation_id, payload]),
        replace_paused_run_id=body.replace_paused_run_id,
        replace_paused_generation=body.replace_paused_generation,
    )


class CompactionInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    request_key: str = Field(min_length=1, max_length=200)


@router.get("/api/conversations/{conversation_id}/context-compaction")
def compaction_status(conversation_id: str, request: Request):
    from knowledgeops_agent.harness.context.manual import status

    dependencies = svc(request)
    return status(dependencies.jobs, dependencies.gateway, conversation_id)


@router.post("/api/conversations/{conversation_id}/context-compaction", status_code=202)
def compact_conversation(conversation_id: str, body: CompactionInput, request: Request):
    from knowledgeops_agent.harness.context.manual import enqueue

    dependencies = svc(request)
    try:
        return enqueue(dependencies.jobs, dependencies.gateway, conversation_id, body.request_key)
    except ValueError as error:
        raise HTTPException(409, str(error)) from None
