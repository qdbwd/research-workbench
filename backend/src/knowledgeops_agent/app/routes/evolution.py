"""自进化设置、复盘任务和变更审核接口。"""

from datetime import datetime
from typing import Any, Literal

from fastapi import APIRouter, Query, Request
from pydantic import Field

from knowledgeops_agent.app.dependencies import svc
from knowledgeops_agent.app.schemas import EvolutionReviewInput, EvolutionSettingsUpdate, InputModel
from knowledgeops_agent.evolution.curator import preview
from knowledgeops_agent.evolution.history import cleanup_changes, cleanup_jobs, delete_job
from knowledgeops_agent.evolution.review import resolve_change
from knowledgeops_agent.evolution.service import EvolutionService
from knowledgeops_agent.evolution.settings import settings_view, update_settings

router = APIRouter(prefix="/api/evolution")

JobStatus = Literal["pending", "running", "completed", "failed", "cancelled", "interrupted"]
JobType = Literal["memory_review", "skill_review", "combined_review", "curator"]
ReviewState = Literal[
    "applied",
    "pending_review",
    "approved",
    "rejected",
    "superseded",
    "rolled_back",
    "skipped_conflict",
]


class ChangeView(InputModel):
    id: str
    job_id: str | None
    job_type: JobType | None
    run_id: str | None
    conversation_id: str | None
    conversation_deleted: bool
    target_kind: Literal["memory", "skill"]
    target_id: str | None
    target_available: bool
    action: str
    review_state: ReviewState
    base_revision: int | None
    applied_revision: int | None
    diff_summary: dict[str, Any]
    evidence_refs: dict[str, Any]
    security_scan_result: dict[str, Any]
    created_at: datetime
    resolved_at: datetime | None
    can_rollback: bool
    rollback_unavailable_reason: Literal["superseded", "locked", "removed", "archived"] | None


class CuratorInput(InputModel):
    request_key: str = Field(min_length=1, max_length=200)
    use_model_merge: bool = False


class HistoryCleanupInput(InputModel):
    scope: Literal["finished_no_pending", "older_than_days"]
    older_than_days: int = Field(default=30, ge=1, le=365)
    dry_run: bool = False


class ChangeCleanupResult(InputModel):
    matched: int
    deleted: int


class ChangeCleanupInput(InputModel):
    job_type: JobType | None = None
    exclude_job_type: JobType | None = None
    scope: Literal["non_applied", "older_than_days"] = "non_applied"
    older_than_days: int = Field(default=30, ge=1, le=365)
    dry_run: bool = False


@router.get("/curator/preview")
def curator_preview(request: Request):
    return preview(svc(request))


@router.post("/curator", status_code=202)
def enqueue_curator(body: CuratorInput, request: Request):
    return EvolutionService(svc(request)).trigger_curator(**body.model_dump())


@router.get("/settings")
def get_settings(request: Request):
    services = svc(request)
    with services.sessions() as session:
        return settings_view(session, services.jobs.now())


@router.patch("/settings")
def patch_settings(body: EvolutionSettingsUpdate, request: Request):
    services = svc(request)
    return update_settings(
        services.sessions,
        body.expected_revision,
        body.model_dump(exclude={"expected_revision"}, exclude_unset=True),
        now=services.jobs.now,
    )


@router.post("/reviews", status_code=202)
def create_review(body: EvolutionReviewInput, request: Request):
    return EvolutionService(svc(request)).trigger_manual_review(**body.model_dump())


@router.get("/jobs")
def jobs(
    request: Request,
    conversation_id: str | None = None,
    status: JobStatus | None = None,
    job_type: JobType | None = None,
    exclude_job_type: JobType | None = None,
    limit: int = Query(default=50, ge=1, le=100),
):
    return EvolutionService(svc(request)).list_jobs(
        conversation_id=conversation_id,
        status=status,
        job_type=job_type,
        exclude_job_type=exclude_job_type,
        limit=limit,
    )


@router.post("/jobs/cleanup")
def cleanup_history(body: HistoryCleanupInput, request: Request):
    services = svc(request)
    return cleanup_jobs(services.sessions, now=services.jobs.now, active_conversations_only=True,
                        **body.model_dump())


@router.delete("/jobs/{job_id}")
def delete_history(job_id: str, request: Request):
    return delete_job(svc(request).sessions, job_id)


@router.get("/changes", response_model=list[ChangeView])
def changes(
    request: Request,
    target_kind: Literal["memory", "skill"] | None = None,
    review_state: ReviewState | None = None,
    conversation_id: str | None = None,
    job_id: str | None = None,
    job_type: JobType | None = None,
    exclude_job_type: JobType | None = None,
    limit: int = Query(default=50, ge=1, le=100),
):
    return EvolutionService(svc(request)).list_changes(
        target_kind=target_kind,
        review_state=review_state,
        conversation_id=conversation_id,
        job_id=job_id,
        job_type=job_type,
        exclude_job_type=exclude_job_type,
        limit=limit,
    )


@router.post("/changes/cleanup", response_model=ChangeCleanupResult)
def cleanup_change_history(body: ChangeCleanupInput, request: Request):
    services = svc(request)
    return cleanup_changes(services.sessions, now=services.jobs.now, **body.model_dump())


@router.post("/changes/{change_id}/approve", response_model=ChangeView)
def approve(change_id: str, request: Request):
    return resolve_change(svc(request), change_id, "approve")


@router.post("/changes/{change_id}/reject", response_model=ChangeView)
def reject(change_id: str, request: Request):
    return resolve_change(svc(request), change_id, "reject")


@router.post("/changes/{change_id}/rollback", response_model=ChangeView)
def rollback(change_id: str, request: Request):
    return resolve_change(svc(request), change_id, "rollback")
