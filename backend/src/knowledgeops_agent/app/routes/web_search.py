"""在线搜索与深度搜索 HTTP 接口：全局配置面板与 L3 临时网页快照预览/批量保留。

全部路由强制声明 Pydantic response_model；绝不回显 .env 中的任何密钥或明文凭据。
"""

from __future__ import annotations

from typing import Literal

from fastapi import APIRouter, HTTPException, Query, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field, model_validator

from knowledgeops_agent.app.dependencies import svc
from knowledgeops_agent.sources.search_config import (
    GeneralProviderName,
    PlanConfirmationMode,
    SearchFocus,
    WebSearchSettingsPatch,
    WebSearchSettingsService,
    WebSearchSettingsValidationError,
)
from knowledgeops_agent.sources.snapshots import (
    TrialSnapshotForbidden,
    WebSnapshotExpired,
    WebSnapshotService,
)

router = APIRouter()


class WebSearchDefaultsModel(BaseModel):
    model_config = ConfigDict(extra="forbid")
    ddgs_enabled: bool
    ddgs_backends: list[str]
    region: str
    safesearch: Literal["on", "moderate", "off"]
    arxiv_enabled: bool
    openalex_enabled: bool
    github_enabled: bool
    searxng_enabled: bool
    tavily_enabled: bool
    brave_api_enabled: bool
    provider_priority: list[GeneralProviderName]
    default_focus: SearchFocus
    preferred_domains: list[str]
    blocked_domains: list[str]
    pdf_read_enabled: bool
    pdf_max_bytes: int
    pdf_max_pages: int
    dynamic_fallback_enabled: bool
    dynamic_fallback_max_pages: int
    plan_confirmation_mode: PlanConfirmationMode
    allow_business_auto_deep_search: bool
    max_read_pages: int
    max_reflection_rounds: int
    subagent_fanout_enabled: bool
    snapshot_ttl_hours: int
    max_results: int
    timeout_seconds: int


class WebSearchDeploymentStatusModel(BaseModel):
    model_config = ConfigDict(extra="forbid")
    external_enabled: bool
    github_token_configured: bool
    searxng_configured: bool
    tavily_configured: bool
    brave_api_configured: bool
    browser_env_enabled: bool
    browser_settings_enabled: bool
    browser_runtime_available: bool


class WebSearchSettingsResponse(WebSearchDefaultsModel):
    revision: int
    updated_at: str | None
    defaults: WebSearchDefaultsModel
    deployment: WebSearchDeploymentStatusModel


class WebSnapshotMetaResponse(BaseModel):
    model_config = ConfigDict(extra="forbid")
    id: str
    conversation_id: str
    root_run_id: str | None
    run_id: str | None
    url: str
    canonical_url: str
    title: str
    domain: str
    authority_tier: Literal["primary", "secondary", "community"]
    content_kind: Literal["html", "pdf", "browser"]
    excerpt: str
    char_count: int
    status: Literal["active", "promoted", "expired"]
    recommended: bool
    can_retain: bool
    promoted_source_id: str | None
    promoted_version_id: str | None
    promoted_source_url: str | None
    expires_at: str
    created_at: str
    expired_at: str | None


class WebSnapshotReadResponse(WebSnapshotMetaResponse):
    content: str
    start: int
    end: int
    total_chars: int
    has_more: bool
    next_start: int | None


class RunWebSnapshotsResponse(BaseModel):
    model_config = ConfigDict(extra="forbid")
    run_id: str
    total: int
    items: list[WebSnapshotMetaResponse]


class WebSnapshotRetainRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", hide_input_in_errors=True)
    snapshot_ids: list[str] = Field(min_length=1, max_length=50)
    collection_ids: list[str] = Field(default_factory=list, max_length=10)
    research_task_id: str | None = Field(default=None, min_length=1, max_length=36)
    branch_id: str | None = Field(default=None, min_length=1, max_length=36)

    @model_validator(mode="after")
    def _validate_branch_requires_task(self):
        if self.branch_id is not None and self.research_task_id is None:
            raise ValueError("指定 branch_id 时必须同时提供 research_task_id。")
        return self


class RetainedSnapshotEntry(BaseModel):
    model_config = ConfigDict(extra="forbid")
    snapshot_id: str
    source_id: str
    version_id: str
    title: str
    url: str
    collection_ids: list[str]
    rag_index_enqueued: bool


class FailedSnapshotEntry(BaseModel):
    model_config = ConfigDict(extra="forbid")
    snapshot_id: str
    reason: str
    detail: str


class WebSnapshotRetainResponse(BaseModel):
    model_config = ConfigDict(extra="forbid")
    retained: list[RetainedSnapshotEntry]
    already_retained: list[RetainedSnapshotEntry]
    failed: list[FailedSnapshotEntry]
    anchored_to_research: bool


def _settings_service(request: Request) -> WebSearchSettingsService:
    dependencies = svc(request)
    return WebSearchSettingsService(dependencies.sessions, dependencies.settings)


@router.get("/api/web-search/settings", response_model=WebSearchSettingsResponse)
def get_web_search_settings(request: Request):
    return _settings_service(request).get()


@router.patch("/api/web-search/settings", response_model=WebSearchSettingsResponse)
def patch_web_search_settings(body: WebSearchSettingsPatch, request: Request):
    try:
        return _settings_service(request).update(body)
    except WebSearchSettingsValidationError as exc:
        raise HTTPException(422, str(exc)) from None


@router.get("/api/web-snapshots/{snapshot_id}", response_model=WebSnapshotReadResponse)
def get_web_snapshot(
    snapshot_id: str,
    request: Request,
    start: int = Query(default=0, ge=0),
    length: int = Query(default=6000, ge=1, le=24000),
):
    dependencies = svc(request)
    try:
        return WebSnapshotService(dependencies.sessions).read_page(
            snapshot_id, start=start, length=length, sources=dependencies.sources
        )
    except WebSnapshotExpired as exc:
        return JSONResponse(
            status_code=410,
            content={
                "detail": str(exc),
                "code": "web_snapshot_expired",
                "meta": exc.meta,
                "request_id": getattr(request.state, "request_id", ""),
            },
        )


@router.get("/api/runs/{run_id}/web-snapshots", response_model=RunWebSnapshotsResponse)
def list_run_web_snapshots(run_id: str, request: Request):
    return WebSnapshotService(svc(request).sessions).list_for_run(run_id)


@router.post("/api/web-snapshots/retain", response_model=WebSnapshotRetainResponse)
def retain_web_snapshots(body: WebSnapshotRetainRequest, request: Request):
    dependencies = svc(request)
    try:
        return WebSnapshotService(dependencies.sessions).retain_batch(
            body.snapshot_ids,
            sources=dependencies.sources,
            collection_ids=body.collection_ids,
            research_task_id=body.research_task_id,
            branch_id=body.branch_id,
        )
    except TrialSnapshotForbidden as exc:
        raise HTTPException(400, str(exc)) from None
