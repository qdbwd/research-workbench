"""下载队列以 PG 为准。取消和重试通过执行代次隔离，慢操作不持行锁。"""

import hashlib
import os
import re
import time
from contextlib import contextmanager
from threading import Event, Lock

from redis.exceptions import RedisError
from sqlalchemy import delete, select
from sqlalchemy.exc import SQLAlchemyError

from knowledgeops_agent.persistence.files import FileStore
from knowledgeops_agent.persistence.installations import InstallationLease
from knowledgeops_agent.persistence.redis import database_namespace
from knowledgeops_agent.persistence.temporary import ManagedTemporary
from knowledgeops_agent.sources.web import extract_pdf_text_in_memory

from . import AssetError
from .contracts import Download, DownloadJobResponse
from .downloaders import SHA, adapter, repo
from .sampler import sample
from .service import ACTIVE, Asset, Job, counts, one, policy, quota, repeat, write
from .vault import digest, directory, regular, verify_existing

READ_LIMIT = 50 * 1024**2
RUNNING = ("downloading", "verifying")


@contextmanager
def installed_original(root, raw):
    """材料库与资产卷不同盘。先在材料根内受管安装，再持共享租约提交版本。"""
    store = FileStore(root)
    sha = hashlib.sha256(raw).hexdigest()
    key = f"{sha[:2]}/{sha}"
    with (
        InstallationLease(store) as lease,
        directory("/", [*store.root.parts[1:], sha[:2]], True) as parent,
    ):
        lease.record("source", key, sha, parent_fd=parent)
        with ManagedTemporary(store.root, kind="atomic") as tmp:
            if tmp.stream.write(raw) != len(raw):
                raise OSError("short source write")
            os.fsync(tmp.stream.fileno())
            try:
                os.link(tmp.path, sha, dst_dir_fd=parent, follow_symlinks=False)
            except FileExistsError:
                verify_existing(parent, sha, len(raw), sha)
            os.fsync(parent)
        stamp = regular(parent, sha)

        def confirm(digest):
            # 显式删除与来源写入由原控制锁串行，删除先完成时不建立悬空版本。
            if sha != digest or not os.path.samestat(stamp, regular(parent, sha)):
                raise AssetError(409, "source_changed")
            return key

        yield confirm


def dto(job):
    return DownloadJobResponse.model_validate(job).model_dump(mode="json")


def reserve(s, job):
    available = quota(s)["available_bytes"]
    size = job.estimated_bytes
    if job.target_domain == "reading_source":
        available = min(available, READ_LIMIT)
    # 未知长度不猜测，用剩余容量作为该执行的硬上限，终态立即释放。
    if size is None:
        size = available
    if size > available or (size == 0 and job.estimated_bytes is None):
        raise AssetError(409, "quota_exceeded")
    job.reserved_bytes = size
    job.status = "queued"


def duplicate(s, body, ref):
    if body.target_domain != "compute_asset":
        return
    existing = s.scalar(
        select(Asset.id).where(
            Asset.status == "ready",
            Asset.origin_type == body.provider,
            Asset.origin_uri == body.uri,
            Asset.origin_ref == ref,
            Asset.allow_patterns == body.allow_patterns,
        )
    )
    if existing:
        raise AssetError(409, "asset_already_exists", existing_asset_id=existing)


def current(s, key, generation, status):
    row = one(s, Job, key)
    if row.status != status or row.generation != generation:
        raise AssetError(409, "cancelled")
    return row


class Progress:
    """每秒最多四次更新缓存；PG 仅作低频回落和终态记录。"""

    def __init__(self, svc):
        self.redis = svc.runtime_redis
        self.prefix = (
            database_namespace(svc.engine) + ":download:" if self.redis is not None else ""
        )
        self.local = {}

    def update(self, key, values):
        self.local[key] = values
        if self.redis is not None:
            try:
                name = self.prefix + key
                self.redis.pipeline().hset(name, mapping=values).expire(name, 300).execute()
                return True
            except (RedisError, OSError):
                pass
        return False

    def get(self, key):
        if self.redis is not None:
            try:
                raw = self.redis.hmget(self.prefix + key, "downloaded_bytes", "speed_bps")
                if all(v is not None for v in raw):
                    return dict(downloaded_bytes=int(raw[0]), speed_bps=int(raw[1]))
            except (RedisError, OSError, ValueError):
                pass
        return self.local.get(key, {})

    def clear(self, key):
        self.local.pop(key, None)
        if self.redis is not None:
            try:
                self.redis.delete(self.prefix + key)
            except (RedisError, OSError):
                pass


class DownloadJobService:
    def __init__(self, svc):
        self.svc = svc
        self.sessions = svc.sessions
        self.vault = svc.assets.vault
        self.progress = Progress(svc)
        self.events = {}
        self.lock = Lock()

    def clear_terminal(self) -> dict:
        with write(self.sessions) as s:
            result = s.execute(delete(Job).where(Job.status.notin_((*ACTIVE, "awaiting_approval"))))
            return {"deleted": result.rowcount}

    def listing(self, status=None, target_domain=None, limit=50):
        stmt = select(Job)
        if status:
            stmt = stmt.where(Job.status == status)
        if target_domain:
            stmt = stmt.where(Job.target_domain == target_domain)
        with self.sessions() as s:
            rows = s.scalars(stmt.order_by(Job.created_at.desc()).limit(limit)).all()
            summary = counts(s)
        items = []
        for row in rows:
            item = dto(row)
            if row.status in RUNNING:
                item.update(self.progress.get(f"{row.id}:{row.generation}"))
            items.append(item)
        return dict(items=items, **summary)

    def create(
        self,
        params,
        *,
        agent=False,
        conversation_id=None,
        research_task_id=None,
        restore=None,
        guard=None,
    ):
        body = Download.model_validate(params)
        options = self.svc.download_settings.read()
        source = adapter(body.provider, self.svc.settings, options)
        if (body.target_domain == "compute_asset" and not body.asset_category) or (
            body.target_domain == "reading_source"
            and (body.provider != "direct_url" or body.asset_category)
        ):
            raise AssetError(422, "invalid_target")
        if any(t in body.model_dump_json() for t in self.svc.settings.asset_secrets()):
            raise AssetError(422, "invalid_request")
        if body.provider != "direct_url":
            body.uri = repo(body)
        else:
            body.uri = str(source.check(body.uri))
            if len(body.uri.encode()) > 1500:
                raise AssetError(422, "invalid_uri")
        fingerprint = [
            "create",
            agent,
            conversation_id,
            research_task_id,
            restore,
            body.model_dump(),
        ]
        if body.operation_id:
            with write(self.sessions) as s:
                from knowledgeops_agent.persistence.models import OperationReceipt

                if s.get(OperationReceipt, "compute:" + body.operation_id):
                    return repeat(s, body.operation_id, fingerprint, lambda: None)
        try:
            ref, files = source.preflight(body)
            if body.revision and re.fullmatch(SHA, body.revision) and ref != body.revision:
                raise AssetError(422, "revision_mismatch")
            sizes = [f["size"] for f in files]
            if any(n is not None and (type(n) is not int or not 0 <= n < 2**63) for n in sizes):
                raise AssetError(422, "invalid_size")
            estimated = None if None in sizes else sum(sizes)
            if estimated is not None and (
                estimated >= 2**63
                or body.target_domain == "reading_source"
                and estimated > READ_LIMIT
            ):
                raise AssetError(409, "quota_exceeded")
        except AssetError:
            raise
        except Exception:
            raise AssetError(422, "preflight_failed") from None
        with write(self.sessions) as s:

            def perform():
                if guard:
                    guard(s)
                cfg = policy(s)
                if cfg.revision != options["revision"]:
                    raise AssetError(409, "revision_conflict")
                if restore:
                    asset = one(s, Asset, restore)
                    if asset.status != "evicted" or asset.origin_ref != ref:
                        raise AssetError(409, "asset_not_evicted")
                    self._check_restore(s, restore)
                duplicate(s, body, ref)
                job = Job(
                    **body.model_dump(exclude={"revision"}),
                    revision=ref,
                    requested_by="agent" if agent else "user",
                    conversation_id=conversation_id,
                    research_task_id=research_task_id,
                    preflight_json={"files": files},
                    estimated_bytes=estimated,
                    redownload_asset_id=restore,
                    status="awaiting_approval",
                )
                if not agent or (
                    cfg.auto_approve_max_bytes > 0
                    and estimated is not None
                    and estimated <= cfg.auto_approve_max_bytes
                ):
                    reserve(s, job)
                elif estimated is not None:
                    quota(s, estimated)
                s.add(job)
                s.flush()
                if research_task_id and agent and job.status == "awaiting_approval":
                    from knowledgeops_agent.research import autopilot as auto

                    ap = s.scalar(
                        select(auto.Session).where(
                            auto.Session.task_id == research_task_id,
                            auto.Session.conversation_id == conversation_id,
                            auto.Session.status == "running",
                        )
                    )
                    if ap:
                        b = s.get(auto.db.ResearchBranch, ap.branch_id)
                        node = s.get(auto.db.ResearchRevision, b.head_revision_id).state.get(
                            "current_topic_node_id"
                        )
                        auto.decision(
                            ap,
                            "download",
                            "请审批下载：" + job.display_name,
                            node_id=node,
                            ref_id=job.id,
                        )
                        auto.notify(s, ap)
                return dto(job)

            return repeat(s, body.operation_id, fingerprint, perform)

    def _check_restore(self, s, key):
        if s.scalar(select(Job.id).where(Job.redownload_asset_id == key, Job.status.in_(ACTIVE))):
            raise AssetError(409, "asset_in_use")

    def redownload(self, key, operation):
        with self.sessions() as s:
            row = one(s, Asset, key)
            if row.origin_type in ("upload","experiment"):
                raise AssetError(409, "asset_not_redownloadable")
            if row.status != "evicted":
                raise AssetError(409, "asset_not_evicted")
            params = dict(
                provider=row.origin_type,
                uri=row.origin_uri,
                revision=row.origin_ref,
                allow_patterns=row.allow_patterns,
                display_name=row.name,
                asset_category=row.category,
                operation_id=operation,
                target_domain="compute_asset",
            )
        return self.create(params, restore=key)

    def transition(self, key, action, operation=None, reason=None):
        with write(self.sessions) as s:

            def perform():
                row = one(s, Job, key)
                if action == "delete":
                    if row.status in (*ACTIVE, "awaiting_approval"):
                        raise AssetError(409, "download_in_progress")
                    s.delete(row)
                    return {"deleted": True}
                valid = {
                    "approve": ("awaiting_approval",),
                    "reject": ("awaiting_approval",),
                    "cancel": ("awaiting_approval", "queued", "downloading"),
                    "retry": ("failed", "cancelled"),
                }
                if row.status not in valid[action]:
                    raise AssetError(409, "invalid_status")
                if action == "reject":
                    row.status = "rejected"
                    row.rejection_reason = reason
                elif action == "cancel":
                    row.status = "cancelled"
                else:
                    cfg = policy(s)
                    source = adapter(
                        row.provider,
                        self.svc.settings,
                        {
                            "allowed_domains": cfg.allowed_domains,
                            "hf_mirror_url": cfg.hf_mirror_url,
                        },
                    )
                    source.check(source.url(row, row.preflight_json["files"][0]["path"]))
                    if row.redownload_asset_id:
                        self._check_restore(s, row.redownload_asset_id)
                        if one(s, Asset, row.redownload_asset_id).status != "evicted":
                            raise AssetError(409, "asset_not_evicted")
                    duplicate(s, row, row.revision)
                    reserve(s, row)
                    row.error_code = row.error_message = None
                    row.generation += 1
                    row.downloaded_bytes = 0
                if row.research_task_id:
                    from knowledgeops_agent.research import autopilot as auto

                    for ap in s.scalars(
                        select(auto.Session).where(
                            auto.Session.task_id == row.research_task_id,
                            auto.Session.status.in_(auto.ACTIVE),
                        )
                    ):
                        auto.clear_external(s, ap.branch_id, row.id)
                return dto(row)

            result = repeat(s, operation, [action, key, reason], perform)
            if action == "cancel":
                generation = one(s, Job, key).generation
        if action == "cancel":
            with self.lock:
                if event := self.events.get((key, generation)):
                    event.set()
        return result

    def recover(self):
        with write(self.sessions) as s:
            for row in s.scalars(select(Job).where(Job.status.in_(RUNNING))):
                row.status = "failed"
                row.error_code = "worker_restarted"
                row.error_message = "服务已重启，下载已中断，点击重试可继续"

    def queued(self, limit):
        with self.sessions() as s:
            return s.scalars(
                select(Job.id).where(Job.status == "queued").order_by(Job.created_at).limit(limit)
            ).all()

    def execute(self, key, stop=None):
        with write(self.sessions) as s:
            job = s.get(Job, key)
            if not job or job.status != "queued" or (stop and stop.is_set()):
                return
            job.status = "downloading"
            s.flush()
            s.expunge(job)
        generation = job.generation
        cache_key = f"{key}:{generation}"
        cancel = Event()
        with self.lock:
            self.events[key, generation] = cancel
        started = time.monotonic()
        last = persisted = done = 0

        def check():
            if stop and stop.is_set():
                raise AssetError(409, "worker_restarted")
            if cancel.is_set():
                raise AssetError(409, "cancelled")

        def cancelled():
            # 进度停滞时没有分块回调，仍需观察另一进程提交的取消与代次变更。
            nonlocal last_probe
            if (stop and stop.is_set()) or cancel.is_set():
                return True
            now = time.monotonic()
            if now - max(last_probe, last) >= 0.25:
                last_probe = now
                try:
                    with self.sessions() as s:
                        current(s, key, generation, "downloading")
                except AssetError:
                    return True
                except SQLAlchemyError:
                    # 短暂断库不能让监听线程退出，终态提交仍有代次与状态校验。
                    return False
            return False

        last_probe = started

        def advance(n):
            nonlocal last, persisted, done
            check()
            if done + n > job.reserved_bytes:
                raise AssetError(409, "quota_exceeded")
            done += n
            now = time.monotonic()
            if now - last >= 0.25:
                last = now
                with self.sessions() as s:
                    current(s, key, generation, "downloading")
                cached = self.progress.update(
                    cache_key,
                    dict(downloaded_bytes=done, speed_bps=int(done / max(0.01, now - started))),
                )
                if not cached and now - persisted >= 2:
                    with write(self.sessions) as s:
                        current(s, key, generation, "downloading").downloaded_bytes = done
                    persisted = now

        try:
            source = adapter(job.provider, self.svc.settings, self.svc.download_settings.read())
            with self.vault.staging() as (stage, fd), source.interruptible(cancelled):
                files = []
                reading = job.target_domain == "reading_source"
                for entry in job.preflight_json["files"]:
                    advance(0)
                    name = entry["path"]
                    with self.vault.output(fd, name) as out:
                        source.transfer(source.url(job, name), out, advance, entry["size"])
                        size = out.tell()
                        if job.provider == "direct_url" or len(files) + 1 == len(
                            job.preflight_json["files"]
                        ):
                            with write(self.sessions) as s:
                                row = current(s, key, generation, "downloading")
                                row.downloaded_bytes = done
                                row.status = "verifying"
                        check()
                        if reading:
                            out.seek(0)
                            raw = out.read(READ_LIMIT + 1)
                            content = self._read(raw, name)
                        else:
                            files.append(dict(path=name, sha256=digest(out, check), size=size))
                            if job.provider == "direct_url" or name.lower().endswith(
                                (".zip", ".tar", ".tgz", ".tar.gz")
                            ):
                                preview = sample(out, name)
                check()
                if reading:
                    # 旧材料服务按来源与内容指纹去重，崩溃后手动重试不会重复建版本。
                    with installed_original(self.svc.sources.storage_root, raw) as confirm:
                        check()
                        result = self.svc.sources.import_text(
                            job.display_name,
                            content,
                            kind="file",
                            origin=job.uri,
                            raw_bytes=raw,
                            mime_type="application/pdf"
                            if name.lower().endswith(".pdf")
                            else "text/plain",
                            body_format="text",
                            prepared_original=confirm,
                        )
                    with write(self.sessions) as s:
                        row = current(s, key, generation, "verifying")
                        row.result_source_id = result["id"]
                        row.status = "completed"
                else:
                    with self.vault.access(lock=True) as root:
                        check()
                        if job.provider == "direct_url":
                            fields = self.vault.publish_file(
                                root, stage + "/" + name, name, files[0]["sha256"], done, preview
                            )
                        else:
                            fields = self.vault.publish_bundle(root, stage, files)
                        self.install(job, fields)
        except Exception as exc:
            code = exc.code if isinstance(exc, AssetError) else "download_failed"
            if stop and stop.is_set():
                code = "worker_restarted"
            with write(self.sessions) as s:
                row = s.get(Job, key)
                if row and row.generation == generation and row.status in RUNNING:
                    row.status = "failed"
                    row.downloaded_bytes = done
                    row.error_code = code
                    row.error_message = (
                        "服务已重启，下载已中断，点击重试可继续"
                        if code == "worker_restarted"
                        else "下载或校验失败，请核对来源与配额后重试"
                    )
        finally:
            with self.lock:
                self.events.pop((key, generation), None)
            self.progress.clear(cache_key)

    @staticmethod
    def _read(raw, name):
        if name.lower().endswith(".pdf"):
            content, meta = extract_pdf_text_in_memory(raw, max_pages=10000, min_chars=1)
            if not content or meta.get("truncated_pages"):
                raise AssetError(422, "invalid_pdf")
            return content
        return raw.decode("utf-8-sig").replace("\x00", "")

    def install(self, job, fields):
        with write(self.sessions) as s:
            row = current(s, job.id, job.generation, "verifying")
            duplicate(s, row, row.revision)
            if row.redownload_asset_id:
                asset = one(s, Asset, row.redownload_asset_id)
                if asset.status != "evicted":
                    raise AssetError(409, "asset_not_evicted")
                row.digest_changed = asset.content_sha256 != fields["content_sha256"]
                if row.revision and row.digest_changed:
                    raise AssetError(422, "digest_mismatch")
                for field, value in fields.items():
                    setattr(asset, field, value)
                asset.status = "ready"
                asset.evicted_at = None
            else:
                asset = Asset(
                    **fields,
                    category=row.asset_category,
                    name=row.display_name,
                    notes=row.notes,
                    origin_type=row.provider,
                    origin_uri=row.uri,
                    origin_ref=row.revision,
                    allow_patterns=row.allow_patterns,
                )
                s.add(asset)
                s.flush()
            row.result_asset_id = asset.id
            row.status = "completed"
