"""Worker 负责对内探活，API 只看本地目录与短时缓存。"""

import json
from datetime import UTC, datetime
from pathlib import Path
from typing import Literal

import httpx
from pydantic import BaseModel
from redis import Redis, RedisError
from sqlalchemy import func, select

from .runtime_schema import load_profiles

KEY = "ko:runtime_status:v1"
EXCHANGE = Path("/data/sandbox-exchange")
CAPACITY = {"cpu_lite": 2, "cpu_heavy": 1, "gpu": 1}
ACTIVE = ("running", "cancel_requested", "dispatched")


class GPU(BaseModel):
    available: bool = False
    name: str | None = None
    compute_cap: str | None = None
    driver_version: str | None = None
    total_vram_mib: int | None = None
    free_vram_mib: int | None = None
    tei_active: bool = False
    low_vram_warning: bool = False
    warning_message: str | None = None


class Pool(BaseModel):
    capacity: int
    running: int = 0
    queued: int = 0


class RuntimeView(BaseModel):
    id: str
    display_name: str
    description: str
    runner_kind: str
    pool: str
    gpu: bool
    memory_mb: int
    cpu_cores: float
    default_timeout_seconds: int
    min_timeout_seconds: int
    max_timeout_seconds: int
    max_output_mb: int
    supports_export: bool
    installed_packages: list[str]
    prompt_hints: str
    availability: Literal[
        "ready", "image_missing", "gpu_unavailable", "disabled", "provisioner_offline", "unknown"
    ]
    unavailable_reason: str | None = None
    image_digest: str | None = None


class RuntimeCatalogResponse(BaseModel):
    provisioner_enabled: bool
    provisioner_ok: bool
    checked_at: datetime | None
    stale: bool
    gpu: GPU
    pools: dict[str, Pool]
    profiles: list[RuntimeView]


class ReadinessRuntimesView(BaseModel):
    provisioner_enabled: bool
    provisioner_ok: bool
    stale: bool
    ready_profile_ids: list[str]
    gpu_available: bool
    gpu_name: str | None
    free_vram_mib: int | None
    total_vram_mib: int | None
    tei_active: bool
    low_vram_warning: bool
    active_gpu_jobs: int
    queued_gpu_jobs: int


class ReadinessView(BaseModel):
    status: str
    checked_at: float
    compute_assets: dict
    layers: dict
    cached: bool
    runtimes: ReadinessRuntimesView | None = None


def cache(settings):
    return Redis.from_url(
        settings.runtime_redis_url,
        socket_connect_timeout=0.4,
        socket_timeout=0.5,
        retry_on_timeout=False,
    )


def read_status(settings):
    if not settings.runtime_redis_url or not settings.sandbox_provisioner_enabled:
        return {}
    try:
        with cache(settings) as r:
            return json.loads(r.get(KEY) or "{}")
    except (ValueError, OSError, RedisError):
        return {}


def profiles(settings, status):
    rows = load_profiles(settings.runtime_profiles_path)
    try:
        checked = datetime.fromisoformat(status["checked_at"])
        stale = not 0 <= (datetime.now(UTC) - checked).total_seconds() < 30
        gpu = GPU.model_validate(status.get("gpu", {}))
        live = {r["id"]: r for r in status.get("profiles", [])}
    except (ValueError, TypeError, AttributeError, KeyError):
        stale, checked, gpu, live = True, None, GPU(), {}
    if stale:
        gpu = GPU()
    if not settings.sandbox_provisioner_enabled:
        stale, checked, gpu, live = False, None, GPU(), {}
    ok = settings.sandbox_provisioner_enabled and not stale and bool(status.get("provisioner_ok"))
    if gpu.tei_active or (
        gpu.free_vram_mib is not None
        and any(
            p.gpu and p.recommended_min_free_vram_mib > gpu.free_vram_mib for p in rows.values()
        )
    ):
        gpu.low_vram_warning = True
        gpu.warning_message = (
            "向量服务正在使用资源或剩余显存偏低，请减小批量，必要时手动暂停向量服务。"
        )
    result = []
    for p in rows.values():
        current = live.get(p.id, {}) if ok else {}
        if p.pool == "cpu_lite":
            state = "ready" if settings.sandbox_available else "disabled"
        elif not settings.sandbox_provisioner_enabled:
            state = "disabled"
        elif stale:
            state = "unknown"
        elif not ok:
            state = "provisioner_offline"
        elif p.gpu and not gpu.available:
            state = "gpu_unavailable"
        else:
            state = current.get("availability", "unknown")
        result.append(
            RuntimeView(
                **p.model_dump(),
                availability=state,
                image_digest=current.get("image_digest"),
                unavailable_reason=current.get("unavailable_reason"),
            )
        )
    return RuntimeCatalogResponse(
        provisioner_enabled=settings.sandbox_provisioner_enabled,
        provisioner_ok=ok,
        stale=stale,
        checked_at=checked,
        gpu=gpu,
        profiles=result,
        pools={k: Pool(capacity=v) for k, v in CAPACITY.items()},
    )


def catalog(svc):
    from knowledgeops_agent.persistence.models import ResearchExperiment as E

    data = profiles(svc.settings, read_status(svc.settings))
    with svc.sessions() as s:
        for key, status, n in s.execute(
            select(E.queue_pool, E.status, func.count())
            .where(E.status.in_((*ACTIVE, "unknown", "approved")))
            .group_by(E.queue_pool, E.status)
        ):
            pool = data.pools[key or "cpu_lite"]
            if status == "approved":
                pool.queued += n
            else:
                pool.running += n
    return data


def readiness(svc):
    data = catalog(svc)
    g = data.gpu
    return dict(
        provisioner_enabled=data.provisioner_enabled,
        provisioner_ok=data.provisioner_ok,
        stale=data.stale,
        ready_profile_ids=[p.id for p in data.profiles if p.availability == "ready"],
        gpu_available=g.available,
        gpu_name=g.name,
        free_vram_mib=g.free_vram_mib,
        total_vram_mib=g.total_vram_mib,
        tei_active=g.tei_active,
        low_vram_warning=g.low_vram_warning,
        active_gpu_jobs=data.pools["gpu"].running,
        queued_gpu_jobs=data.pools["gpu"].queued,
    )


def connection(settings):
    return httpx.Client(
        base_url=settings.sandbox_provisioner_url,
        headers={"X-Provisioner-Token": settings.sandbox_provisioner_token.get_secret_value()},
        trust_env=False,
        timeout=3,
    )


def probe_once(settings):
    """单轮有界采样。失败也写入短 TTL 状态，不把缓存缺失解释成档位下线。"""
    data = {"provisioner_ok": False, "gpu": {}}
    try:
        with connection(settings) as c:
            health = c.get("/health").raise_for_status().json()
            listing = c.get("/profiles").raise_for_status().json()
            data.update(provisioner_ok=health["ok"], gpu=health["gpu"], profiles=listing)
    except (httpx.HTTPError, ValueError, KeyError):
        pass
    for service in ("tei-embedding", "tei-reranker"):
        try:
            if httpx.get(f"http://{service}/health", trust_env=False, timeout=0.5).is_success:
                data["gpu"]["tei_active"] = True
        except httpx.HTTPError:
            pass
    data["checked_at"] = datetime.now(UTC).isoformat()
    try:
        with cache(settings) as r:
            r.setex(KEY, 30, json.dumps(data))
    except (RedisError, OSError, ValueError):
        pass


def probe(settings, stop):
    # Worker 在启动消费者前已做首次采样，后续只做周期刷新。
    while not stop.wait(10):
        probe_once(settings)
