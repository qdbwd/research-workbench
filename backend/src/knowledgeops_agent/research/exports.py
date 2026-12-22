"""同卷转正。预检与清单生成不占数据库锁，最终 rename 和回执由卷锁串行。"""

import errno
import os
import re
from contextlib import suppress

from sqlalchemy import select

from knowledgeops_agent.app.conversations import fingerprint
from knowledgeops_agent.assets import AssetError
from knowledgeops_agent.assets.service import quota, write
from knowledgeops_agent.assets.vault import directory, remove
from knowledgeops_agent.core import runtime_profiles as rt
from knowledgeops_agent.persistence.models import ComputeAsset, utcnow
from knowledgeops_agent.persistence.models import ResearchExperiment as E

from .experiment_views import attempt_for
from .heavy import scan
from .service import _read_receipt, _save_receipt


def check_agent(session, task, branch, agent):
    from .experiments import _main

    _, current, active = _main(session, agent.jobs, agent.run_id, agent.worker_id)
    if current.id != task or active.id != branch.id:
        raise PermissionError("仅可转正本分支产出")


def eligible(session, task, eid, agent):
    _, branch, row = attempt_for(session, task, eid)
    if agent:
        check_agent(session, task, branch, agent)
        if session.scalar(
            select(E.id).where(
                E.series_id == row.series_id,
                E.exported_asset_id.is_not(None),
                E.receipt["promoted_by"].as_string() == "agent",
            )
        ):
            raise AssetError(409, "auto_promote_limit_reached")
    if row.exported_asset_id:
        raise AssetError(409, "already_promoted")
    if not row.export_expires_at and (row.receipt or {}).get("export"):
        raise AssetError(409, "export_expired")
    if row.status != "completed" or not row.export_expires_at:
        raise AssetError(409, "export_not_available")
    if row.export_expires_at <= utcnow():
        raise AssetError(409, "export_expired")
    if row.export_staging_relpath != ".exp-staging/" + eid or not re.fullmatch(
        "[a-zA-Z0-9_-]+", eid
    ):
        raise AssetError(409, "export_not_available")
    return row


def move(root, eid, base, sha, *, undo=False):
    with directory(root, [".exp-staging"]) as src, directory(root, base.split("/")) as dst:

        def rename(reverse):
            try:
                if reverse:
                    os.rename(sha, eid, src_dir_fd=dst, dst_dir_fd=src)
                else:
                    os.rename(eid, sha, src_dir_fd=src, dst_dir_fd=dst)
            except OSError as exc:
                if exc.errno == errno.EXDEV:
                    raise AssetError(500, "export_cross_device", reason="EXDEV") from exc
                raise

        rename(undo)
        try:
            os.fsync(src)
            os.fsync(dst)
        except OSError:
            # rename 已成功但父目录没有持久化，外层尚未取得成功回执。
            if not undo:
                rename(True)
                os.fsync(src)
                os.fsync(dst)
            raise


def promote_export(svc, task, eid, body, *, agent=None, reason=""):
    owner = "agent" if agent else "user"
    key = (
        "experiment:promote:" + fingerprint([owner, task, eid, body.operation_id])
        if body.operation_id
        else None
    )
    digest = fingerprint([body.model_dump(), reason])
    vault = svc.assets.vault

    def check(s, size=None):
        prior = _read_receipt(s, key, digest) if key else None
        if prior is not None:
            if agent:
                check_agent(s, task, attempt_for(s, task, eid)[1], agent)
            return prior, None
        row = eligible(s, task, eid, agent)
        if size is not None:
            if size != row.export_bytes:
                raise AssetError(409, "export_not_available")
            quota(s)
        return None, row

    # 包括回执重放在内的首轮授权不得打开资产卷。大文件摘要不占卷锁或数据库连接。
    with svc.sessions() as s:
        prior, _ = check(s)
        if prior is not None:
            return prior
    try:
        files = scan(vault.root / ".exp-staging" / eid, digest=True)
    except FileNotFoundError:
        # 同一 operation 可能刚完成 rename，等持锁方提交后优先重放。
        files = []
    size = sum(f["size"] for f in files)
    with vault.access(lock=True) as root:
        with write(svc.sessions) as s:
            prior, _ = check(s, size)
            if prior is not None:
                return prior
            if not files:
                raise AssetError(409, "export_not_available")
        pending = []
        # 已有同摘要包的逐文件校验可能很慢，先释放控制锁，再在提交前复核。
        fields = vault.publish_bundle(root, eid, files, source=".exp-staging", deferred=pending)
        moved = False
        try:
            with write(svc.sessions) as s:
                prior, row = check(s, fields["byte_size"])
                if prior is not None:
                    return prior
                # 0077 已有类别 package 表达通用产物。
                asset = ComputeAsset(
                    name=body.name,
                    category="package" if body.category == "artifact" else body.category,
                    notes=body.notes,
                    tags=body.tags,
                    origin_type="experiment",
                    origin_uri=f"experiment://{task}/{eid}",
                    **fields,
                )
                s.add(asset)
                s.flush()
                row.exported_asset_id = asset.id
                row.export_staging_relpath = row.export_expires_at = None
                row.export_bytes = 0
                row.receipt = {
                    **(row.receipt or {}),
                    "promoted_by": owner,
                    "promotion_reason": reason,
                }
                s.flush()
                data = svc.assets.view(s, asset)
                if key:
                    _save_receipt(s, key, digest, data)
                if pending:
                    move(root, eid, *pending[0])
                    moved = True
        except Exception:
            if moved:
                with suppress(FileNotFoundError):
                    with svc.sessions() as s:
                        if not s.scalar(select(E.exported_asset_id).where(E.id == eid)):
                            move(root, eid, *pending[0], undo=True)
            raise
        if not pending:
            with directory(root, [".exp-staging"]) as stage:
                remove(stage, eid)
        return data


def maintain(svc, now):
    """只清理已结算或无主目录；未知态继续隔离直到人工确认。"""
    with svc.assets.vault.access(lock=True) as root:
        with write(svc.sessions) as s:
            for row in s.scalars(
                select(E).where(E.export_staging_relpath.is_not(None), E.export_expires_at <= now)
            ):
                row.export_staging_relpath = row.export_expires_at = None
                row.export_bytes = 0
            s.flush()
            busy = set(s.scalars(select(E.id).where(E.status.in_((*rt.ACTIVE, "unknown")))))
            live = set(s.scalars(select(E.id).where(E.export_staging_relpath.is_not(None))))

        def sweep(fd, keep):
            for eid in os.listdir(fd):
                if not re.fullmatch("[a-zA-Z0-9_-]{1,64}", eid) or eid in keep:
                    continue
                # 再查一次，防止目录枚举期间新领取的任务被上一轮快照误删。
                with svc.sessions() as s:
                    row = s.get(E, eid)
                    if row and (
                        row.status in (*rt.ACTIVE, "unknown") or row.export_staging_relpath
                    ):
                        continue
                remove(fd, eid)

        with directory(root, [".exp-staging"], True) as stage:
            sweep(stage, busy | live)
        if rt.EXCHANGE.is_dir():
            with directory("/", rt.EXCHANGE.parts[1:]) as folder:
                sweep(folder, busy)


def clean(svc, eid):
    with svc.assets.vault.access(lock=True) as root:
        with svc.sessions() as s:
            row = s.get(E, eid)
            if not row or row.status in (*rt.ACTIVE, "unknown"):
                return
            keep = row.export_staging_relpath
        if not keep:
            with directory(root, [".exp-staging"], True) as stage:
                remove(stage, eid)
        if rt.EXCHANGE.is_dir():
            with directory("/", rt.EXCHANGE.parts[1:]) as folder:
                remove(folder, eid)
