"""配额域统一使用同一把短事务锁。卷锁总在该锁之前领取，提交之后才删盘。"""

import hashlib
import json
import os
import re
from contextlib import contextmanager

from sqlalchemy import func, select, text
from sqlalchemy.dialects.postgresql import insert

from knowledgeops_agent.app.runs.control import lock_control
from knowledgeops_agent.persistence.models import AssetUploadSession as Upload
from knowledgeops_agent.persistence.models import ComputeAsset as Asset
from knowledgeops_agent.persistence.models import ExternalDownloadJob as Job
from knowledgeops_agent.persistence.models import ExternalDownloadSettings as Policy
from knowledgeops_agent.persistence.models import OperationReceipt, utcnow
from knowledgeops_agent.persistence.temporary import collect_temporaries
from knowledgeops_agent.sources.web import public_url

from . import AssetError
from .contracts import ComputeAssetDetail, ComputeAssetItem, Summary
from .vault import AssetVault, directory, remove

ACTIVE = ("queued", "downloading", "verifying")
UPLOADING = ("uploading", "completing")
DEFAULT_DOMAINS = [
    "huggingface.co",
    "hf.co",
    "hf-mirror.com",
    "modelscope.cn",
    "github.com",
    "githubusercontent.com",
    "arxiv.org",
]


@contextmanager
def write(sessions):
    with sessions.begin() as s:
        lock_control(s)
        lock_control(s, "compute_assets_quota")
        yield s


def one(s, model, key):
    row = s.get(model, key)
    if row is None or row.status == "deleted":
        raise AssetError(404, "not_found")
    return row


def repeat(s, operation, params, perform):
    if not operation:
        return perform()
    key = "compute:" + operation
    fingerprint = hashlib.sha256(json.dumps(params, sort_keys=True).encode()).hexdigest()
    if record := s.get(OperationReceipt, key):
        if record.request_hash != fingerprint:
            raise AssetError(409, "operation_conflict")
        return record.result
    result = perform()
    s.add(OperationReceipt(operation_key=key, request_hash=fingerprint, result=result))
    return result


def policy(s):
    # create_all 的隔离库没有 Alembic 种子；生产路径直接命中 id=1。
    if not (row := s.get(Policy, 1)):
        lock_control(s, "compute_assets_quota")
        s.execute(
            insert(Policy).values(id=1, allowed_domains=DEFAULT_DOMAINS).on_conflict_do_nothing()
        )
        row = s.get(Policy, 1)
    return row


def quota(s, needed=0):
    def total(col, where):
        return int(s.scalar(select(func.sum(col)).where(where)) or 0)

    used = total(Asset.byte_size, Asset.status == "ready")
    reserved = total(Upload.expected_bytes, Upload.status.in_(UPLOADING)) + total(
        Job.reserved_bytes, Job.status.in_(ACTIVE)
    )
    from knowledgeops_agent.persistence.models import ResearchExperiment as E

    reserved += total(E.export_bytes, E.export_bytes > 0)
    limit = policy(s).vault_quota_bytes
    available = limit - used - reserved
    if needed > available:
        raise AssetError(409, "quota_exceeded")
    return dict(
        used_bytes=used, reserved_bytes=reserved, vault_quota_bytes=limit, available_bytes=available
    )


def counts(s):
    def count(statuses):
        return s.scalar(select(func.count()).select_from(Job).where(Job.status.in_(statuses)))

    return dict(active_count=count(ACTIVE), pending_approval_count=count(["awaiting_approval"]))


class DownloadSettingsService:
    def __init__(self, svc):
        self.svc = svc

    def read(self, patch=None):
        with write(self.svc.sessions) if patch is not None else self.svc.sessions.begin() as s:
            row = policy(s)
            if patch is not None:
                if row.revision != patch.expected_revision:
                    raise AssetError(409, "revision_conflict")
                for k, v in patch.model_dump(
                    exclude_unset=True, exclude={"expected_revision"}
                ).items():
                    if v is None and k != "hf_mirror_url":
                        raise AssetError(422, "invalid_settings")
                    if k == "allowed_domains":
                        v = list(dict.fromkeys(x.lower() for x in v))
                        if any(
                            not re.fullmatch(r"(?:[a-z0-9][a-z0-9-]*\.)+[a-z]{2,63}", d) for d in v
                        ):
                            raise AssetError(422, "invalid_domain")
                    if k == "hf_mirror_url" and v:
                        try:
                            url = public_url(v)
                        except ValueError:
                            raise AssetError(422, "invalid_mirror") from None
                        if (
                            url.scheme != "https"
                            or url.path != "/"
                            or url.query
                            or url.fragment
                            or "#" in v
                        ):
                            raise AssetError(422, "invalid_mirror")
                        v = "https://" + url.host
                    setattr(row, k, v)
                quota(s)
                row.revision += 1
            return dict(
                allowed_domains=row.allowed_domains,
                hf_mirror_url=row.hf_mirror_url,
                revision=row.revision,
                vault_quota_bytes=row.vault_quota_bytes,
                auto_approve_max_bytes=row.auto_approve_max_bytes,
                downloads_enabled=self.svc.settings.external_downloads_enabled,
            )


class ComputeAssetService:
    def __init__(self, svc):
        self.svc = svc
        self.sessions = svc.sessions
        self.vault = AssetVault(svc.settings.compute_assets_root)
        from .storage import history, usages

        self.active_usage_checkers = [usages]
        self.history_reference_counters = [history]

    def view(self, s, row):
        data = ComputeAssetDetail.model_validate(row).model_dump(mode="json")
        data.update(
            can_redownload=row.status == "evicted" and row.origin_type not in ("upload","experiment"),
            history_reference_count=sum(
                counter(s, row.id) for counter in self.history_reference_counters
            ),
            active_usages=[u for check in self.active_usage_checkers for u in check(s, row.id)],
        )
        return data

    def detail(self, key, changes=None):
        with write(self.sessions) if changes is not None else self.sessions() as s:
            row = one(s, Asset, key)
            for k, v in (changes or {}).items():
                setattr(row, k, v)
            return self.view(s, row)

    def summary(self, key):
        with self.sessions() as s:
            row = s.get(Asset, key)
            if row is None:
                raise AssetError(404, "not_found")
            return Summary.model_validate(row).model_dump()

    def listing(self, category=None, status=None, q=None, limit=50, offset=0):
        stmt = select(Asset).where(Asset.status != "deleted")
        if category:
            stmt = stmt.where(Asset.category == category)
        if status:
            stmt = stmt.where(Asset.status == status)
        if q:
            stmt = stmt.where(Asset.name.icontains(q, autoescape=True))
        with self.sessions.begin() as s:
            total = s.scalar(select(func.count()).select_from(stmt.subquery()))
            rows = s.scalars(
                stmt.order_by(Asset.created_at.desc(), Asset.id).limit(limit).offset(offset)
            )
            return dict(
                items=[ComputeAssetItem.model_validate(x).model_dump(mode="json") for x in rows],
                total=total,
                quota=quota(s),
            )

    def remove(self, key, *, evict=False, confirm=False, operation=None):
        paths = []
        with self.vault.access(lock=True) as root:
            with write(self.sessions) as s:

                def perform():
                    row = one(s, Asset, key)
                    detail = self.view(s, row)
                    if detail["active_usages"] or s.scalar(
                        select(Job.id).where(Job.status.in_(ACTIVE), Job.redownload_asset_id == key)
                    ):
                        raise AssetError(409, "asset_in_use", active_usages=detail["active_usages"])
                    count = detail["history_reference_count"]
                    if evict and row.status != "ready":
                        raise AssetError(409, "asset_already_evicted")
                    if not evict and count and not confirm:
                        raise AssetError(409, "asset_has_history_references", reference_count=count)
                    freed = 0
                    if row.status == "ready":
                        shared = s.scalar(
                            select(Asset.id).where(
                                Asset.status == "ready",
                                Asset.id != key,
                                Asset.storage_relpath == row.storage_relpath,
                            )
                        )
                        if not shared:
                            freed = row.byte_size
                            paths.extend(
                                p for p in (row.storage_relpath, row.manifest_relpath) if p
                            )
                    row.storage_relpath = row.manifest_relpath = None
                    if evict:
                        row.status = "evicted"
                        row.evicted_at = utcnow()
                        return dict(asset=self.view(s, row), freed_bytes=freed)
                    if count:
                        row.status = "deleted"
                        row.deleted_at = utcnow()
                        row.notes = ""
                        row.tags = row.allow_patterns = []
                        row.origin_uri = row.origin_ref = None
                        row.preview_json = {}
                    else:
                        s.delete(row)
                    return dict(
                        deleted=True, mode="tombstone" if count else "hard", freed_bytes=freed
                    )

                result = repeat(
                    s, operation, ["evict" if evict else "delete", key, confirm], perform
                )
            for path in paths:
                *parts, name = path.split("/")
                try:
                    with directory(root, parts) as parent:
                        remove(parent, name)
                except FileNotFoundError:
                    pass
            return result

    def maintain(self, now):
        with self.vault.access(lock=True) as root:
            # 先取 completing 快照，再在事务外探测锁。合并先锁文件再变更状态，
            # 因此新开始的合并不会误入本次崩溃回收集合。
            with self.sessions() as s:
                candidates = s.scalars(select(Upload.id).where(Upload.status == "completing")).all()
            abandoned = set()
            for key in candidates:
                with self.vault.idle(key) as idle:
                    if idle:
                        abandoned.add(key)
            with write(self.sessions) as s:
                expired = s.scalars(
                    select(Upload).where(
                        ((Upload.status == "uploading") & (Upload.expires_at <= now))
                        | ((Upload.status == "completing") & Upload.id.in_(abandoned))
                    )
                ).all()
                for row in expired:
                    row.status = "cancelled" if row.status == "completing" else "expired"
                s.flush()
                uploads = set(s.scalars(select(Upload.id).where(Upload.status.in_(UPLOADING))))
                live = {
                    p
                    for pair in s.execute(
                        select(Asset.storage_relpath, Asset.manifest_relpath).where(
                            Asset.status == "ready"
                        )
                    )
                    for p in pair
                    if p
                }
            self.vault.sweep(root, live, uploads)
            collect_temporaries(self.vault.root, now=now)
            return len(expired)

    def readiness(self):
        root = self.vault.root
        try:
            exists = root.is_dir() and not root.is_symlink()
            writable = (
                exists and bool(root.stat().st_mode & 0o222) and os.access(root, os.W_OK | os.X_OK)
            )
        except OSError:
            exists = writable = False
        with self.sessions.begin() as s:
            s.execute(text("SET LOCAL statement_timeout = '2000ms'"))
            return dict(
                ok=writable,
                exists=exists,
                writable=writable,
                **quota(s),
                **counts(s),
            )
