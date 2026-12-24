"""实验档位审批、领取与可重建展示字段。"""

from sqlalchemy import func, select, tuple_
from sqlalchemy.orm import object_session

from knowledgeops_agent.app.runs.control import lock_control
from knowledgeops_agent.assets import AssetError, storage
from knowledgeops_agent.assets.service import quota
from knowledgeops_agent.core import runtime_profiles as rt
from knowledgeops_agent.core.resources import bundled_resource
from knowledgeops_agent.persistence.models import ResearchExperiment as E
from knowledgeops_agent.persistence.models import utcnow


def settings(jobs):
    return jobs.runtime_services.settings


def catalog(jobs, live=False):
    if not hasattr(jobs, "runtime_services"):
        return rt.load_profiles(bundled_resource("config/runtime-profiles.json")), {}
    cfg = settings(jobs)
    profiles = rt.load_profiles(cfg.runtime_profiles_path)
    ready = {}
    if live and cfg.sandbox_provisioner_enabled:
        ready = {p.id: p.availability for p in rt.profiles(cfg, rt.read_status(cfg)).profiles}
    return profiles, ready


def validate(profiles, key, mode, timeout):
    p = profiles.get(key)
    if (
        not p
        or mode not in ("cpu-lite", "same-profile")
        or key == "cpu-lite"
        and mode != "cpu-lite"
    ):
        raise AssetError(400, "invalid_runtime_profile")
    if timeout is not None and (
        type(timeout) is not int or not p.min_timeout_seconds <= timeout <= p.max_timeout_seconds
    ):
        raise AssetError(400, "timeout_out_of_profile_range")
    return p


def approve(s, series, row, profiles, ready):
    p = validate(profiles, series.runtime_profile, series.verifier_mode, series.timeout_seconds)
    if p.runner_kind != series.runner_kind or p.pool != "cpu_lite" and ready.get(p.id) != "ready":
        raise AssetError(409, "runtime_profile_unavailable")
    storage.mounts(s, series)
    row.queue_pool = p.pool
    row.approved_at = utcnow()
    row.status = "approved"


def queue(pool):
    # 迁移前已批准记录没有池与时间，最先交给原轻量池。
    match = E.queue_pool == pool
    if pool == "cpu_lite":
        match = match | E.queue_pool.is_(None)
    return (
        select(E.id)
        .where(E.status == "approved", match)
        .order_by(E.approved_at.asc().nullsfirst(), E.created_at, E.id)
    )


def acquire(s, row, p, settings=None):
    pool = row.queue_pool or "cpu_lite"
    if pool != p.pool:
        raise AssetError(409, "invalid_runtime_profile")
    if s.scalar(queue(pool).limit(1)) != row.id:
        return False
    # 未确认销毁的任务仍可能占用资源，只有人工确认已停才归还槽位。
    # 与 approved → 在途共用主锁，旧 NULL 池与 unknown 均占用全局槽。
    active = E.status.in_((*rt.ACTIVE, "unknown"))
    count = select(func.count()).select_from(E).where(active)
    if s.scalar(count) >= getattr(settings, "experiment_max_concurrent", 2):
        return False
    heavy = ("gpu", "cpu_heavy")
    if (pool in heavy and getattr(settings, "experiment_heavy_gpu_shared", True)
            and s.scalar(count.where(E.queue_pool.in_(heavy)))):
        return False
    occupied = E.queue_pool == pool
    if pool == "cpu_lite":
        occupied = occupied | E.queue_pool.is_(None)
    used = s.scalar(count.where(occupied))
    if used >= rt.CAPACITY[pool]:
        return False
    row.queue_pool = pool
    if pool != "cpu_lite":
        if p.supports_export:
            lock_control(s, "compute_assets_quota")
            row.export_bytes = min(quota(s, 1)["available_bytes"], p.max_output_mb << 20)
        row.log_relpath = row.id + "/logs/stage1.log"
    return True


def hint(category, memory=None):
    return {
        "gpu_oom": "减少 batch_size，启用 bf16、gradient_checkpointing。vLLM 可尝试 gpu_memory_utilization=0.70、max_model_len=2048、enforce_eager=True，必要时手动暂停向量服务。",
        "ram_oom": f"超出内存限制（{memory or '当前档位'} MiB），请分块读取或换更大内存档。",
        "disk_quota_exceeded": "输出超出可用磁盘额度，请减少 checkpoint 或清理资产仓。",
        "timeout": "已达到超时限制，请减少训练轮数或调大超时。",
        "cancelled": "本次运行已取消。",
        "runtime_error": "请根据 stderr 末尾的异常检查依赖与输入形状。",
        "infra_error": "请检查编排器、挂载卷、GPU 驱动及 prepare_runtime_images.py 镜像准备状态。",
    }.get(category)


def stage(row):
    if row.status == "approved":
        return "queued"
    if row.status in rt.ACTIVE:
        return (row.receipt or {}).get("execution_stage", "stage1")
    return None if row.status == "awaiting_approval" else "done"


def fields(row, detail):
    receipt = row.receipt or {}
    position = None
    if row.status == "approved" and (s := object_session(row)):
        q = queue(row.queue_pool or "cpu_lite")
        if row.approved_at:
            q = q.where(
                (E.approved_at.is_(None))
                | (
                    tuple_(E.approved_at, E.created_at, E.id)
                    <= tuple_(row.approved_at, row.created_at, row.id)
                )
            )
        else:
            q = q.where(
                E.approved_at.is_(None),
                tuple_(E.created_at, E.id) <= tuple_(row.created_at, row.id),
            )
        position = s.scalar(select(func.count()).select_from(q.order_by(None).subquery()))
    summary = receipt.get("export")
    if summary:
        summary = dict(
            **summary,
            expires_at=row.export_expires_at.isoformat() if row.export_expires_at else None,
            exported_asset_id=row.exported_asset_id,
            can_promote=bool(row.export_expires_at and row.export_expires_at > utcnow()),
            promoted_by=receipt.get("promoted_by"),
        )
    return dict(
        runtime_profile=row.runtime_profile,
        runtime_image_digest=row.runtime_image_digest,
        verifier_mode=row.specification.get("verifier_mode", "cpu-lite"),
        helper_files=[
            {k: v for k, v in f.items() if detail or k != "content"} for f in row.helper_files
        ],
        queue_pool=row.queue_pool,
        queue_position=position,
        execution_stage=stage(row),
        failure_category=row.failure_category,
        failure_hint=hint(row.failure_category, receipt.get("memory_mb")),
        export_summary=summary,
    )
