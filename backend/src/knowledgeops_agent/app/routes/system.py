"""system HTTP 接口；业务处理委托给已有应用服务。"""

from __future__ import annotations

from typing import Literal

from fastapi import APIRouter, HTTPException, Query, Request
from pydantic import BaseModel, Field
from sqlalchemy import text

from knowledgeops_agent.app.dependencies import reasoning_service, svc
from knowledgeops_agent.core.runtime_profiles import ReadinessView, RuntimeCatalogResponse, catalog
from knowledgeops_agent.harness.models.reasoning import ReasoningProfile
from knowledgeops_agent.harness.models.vision import MAX_BYTES, MIMES

router = APIRouter()


class VisionCapabilities(BaseModel):
    supports_vision: bool
    max_image_bytes: int = MAX_BYTES
    max_images_per_message: int = 5
    allowed_image_mime_types: list[str] = Field(default_factory=lambda: list(MIMES))


class ModelCapabilitiesResponse(ReasoningProfile, VisionCapabilities):
    source: str
    note: str


@router.get("/api/health")
def health(request: Request):
    """API 自身存活与 PG 可达；不依赖 Worker，供启动器判断基础可用。"""
    with svc(request).engine.connect() as connection:
        connection.execute(text("SELECT 1"))
    return {"status": "ok"}


@router.get("/api/research/runtime-profiles", response_model=RuntimeCatalogResponse)
def runtime_profiles(request: Request):
    return catalog(svc(request))


@router.get("/api/readiness", response_model=ReadinessView)
def readiness(request: Request):
    """分层就绪：进程、基础依赖、执行就绪与积压；只读、有界、短缓存。"""
    return svc(request).readiness.summary()


@router.get("/api/readiness/runs/{run_id}")
def readiness_for_run(run_id: str, request: Request):
    """按现有领取规则解释单个任务为什么还在排队；不改变调度。"""
    try:
        return svc(request).readiness.blocking_reason(run_id)
    except KeyError as exc:
        raise HTTPException(status_code=404, detail="run not found") from exc


@router.get("/api/maintenance/backups")
def maintenance_backups(request: Request, limit: int = Query(default=20, ge=1, le=50)):
    """只读列出本机备份记录；不创建备份、不下载 dump、不覆盖正式库。"""
    return svc(request).backup_records.list(limit)


class ModelChannelHealth(BaseModel):
    channel: Literal["primary", "fallback"]
    model: str
    provider: str
    total_requests: int
    succeeded: int
    failed: int
    cancelled: int
    avg_first_token_ms: float | None
    p95_first_token_ms: float | None
    avg_duration_ms: float | None
    p95_duration_ms: float | None


class ModelFailureSummary(BaseModel):
    id: str
    created_at: str
    channel: Literal["primary", "fallback"]
    model: str
    purpose: str
    attempt: int
    error_category: str
    error_summary: str


class ModelHealthResponse(BaseModel):
    window: Literal["24h", "7d"]
    generated_at: str
    total_requests: int
    succeeded: int
    failed: int
    cancelled: int
    success_rate: float | None
    avg_first_token_ms: float | None
    p95_first_token_ms: float | None
    avg_duration_ms: float | None
    p95_duration_ms: float | None
    retry_attempts: int
    fallback_switches: int
    fallback_configured: bool
    fallback_model: str | None
    channels: list[ModelChannelHealth]
    recent_failures: list[ModelFailureSummary]


class SettingsResponse(VisionCapabilities):
    model: str
    model_calls_enabled: bool
    data_scope: Literal["verification", "project"]
    auth_enabled: bool
    rate_limit_enabled: bool
    fallback_configured: bool
    fallback_model: str | None


def _fallback(settings):
    return {
        "fallback_configured": settings.model_fallback_enabled,
        "fallback_model": settings.model_fallback_model or None
        if settings.model_fallback_enabled
        else None,
    }


@router.get("/api/system/model-health", response_model=ModelHealthResponse)
def model_health(request: Request, window: Literal["24h", "7d"] = "24h"):
    deps = svc(request)
    result = deps.gateway.ledger.health_summary(
        24 if window == "24h" else 168,
        primary_model=deps.settings.agent_model,
        primary_provider=deps.settings.model_provider,
        **_fallback(deps.settings),
    )
    return deps.gateway._redact(result)


@router.get("/api/settings", response_model=SettingsResponse)
def settings(request: Request):
    dependencies = svc(request)
    return {
        "model": dependencies.settings.agent_model,
        "supports_vision": dependencies.gateway.capacity.supports_vision,
        "auth_enabled": dependencies.settings.auth_enabled,
        "rate_limit_enabled": dependencies.settings.rate_limit_enabled,
        **_fallback(dependencies.settings),
        "model_calls_enabled": dependencies.gateway.enabled,
        "data_scope": "verification"
        if dependencies.engine.url.database == "knowledgeops_test"
        else "project",
    }


@router.get("/api/model-capabilities", response_model=ModelCapabilitiesResponse)
def model_capabilities(request: Request):
    return {
        **reasoning_service(request).catalog(),
        "supports_vision": svc(request).gateway.capacity.supports_vision,
    }
