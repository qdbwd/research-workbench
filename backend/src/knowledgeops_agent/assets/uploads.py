"""分片顺序任意。同一 .part 的定位写和最终哈希用文件锁串行，不跨慢 I/O 持有事务。"""

import os
from datetime import timedelta
from pathlib import Path

from starlette.concurrency import run_in_threadpool

from knowledgeops_agent.persistence.models import new_id, utcnow
from knowledgeops_agent.persistence.temporary import ManagedTemporary

from . import AssetError
from .sampler import safe_path, sample
from .service import Asset, Upload, one, quota, write
from .vault import digest

CHUNK = 8 * 1024**2


def total(n):
    return (n + CHUNK - 1) // CHUNK


def active(s, key):
    row = one(s, Upload, key)
    if row.status != "uploading" or row.expires_at <= utcnow():
        raise AssetError(409, "upload_not_active")
    return row


class ChunkedUploadService:
    def __init__(self, assets):
        self.assets = assets
        self.sessions = assets.sessions
        self.vault = assets.vault

    def start(self, body):
        if len(safe_path(body.filename)) != 1:
            raise AssetError(422, "unsafe_path")
        if body.expected_bytes > self.assets.svc.settings.asset_max_upload_bytes:
            raise AssetError(413, "upload_too_large")
        key = new_id()
        expiry = utcnow() + timedelta(hours=24)
        with self.vault.access(lock=True), self.vault.part(key, create=True):
            try:
                with write(self.sessions) as s:
                    quota(s, body.expected_bytes)
                    s.add(
                        Upload(
                            **body.model_dump(),
                            id=key,
                            chunk_size=CHUNK,
                            expires_at=expiry,
                            temp_relpath=f".tmp/{key}.part",
                        )
                    )
            except Exception:
                self.vault.discard(key)
                raise
        return dict(
            upload_id=key,
            chunk_size=CHUNK,
            total_chunks=total(body.expected_bytes),
            expires_at=expiry,
        )

    def expected(self, key, index):
        with self.sessions() as s:
            n = active(s, key).expected_bytes
            if not 0 <= index < total(n):
                raise AssetError(422, "invalid_chunk_index")
            return min(CHUNK, n - index * CHUNK)

    async def receive(self, key, index, request):
        expected = await run_in_threadpool(self.expected, key, index)
        if (
            request.headers.get("content-type", "").split(";")[0].strip().lower()
            != "application/octet-stream"
        ):
            raise AssetError(422, "invalid_content_type")
        with (
            self.vault.access() as root,
            ManagedTemporary(Path(f"/proc/self/fd/{root}"), kind="upload") as t,
        ):
            n = 0
            async for block in request.stream():
                n += len(block)
                if n > CHUNK:
                    raise AssetError(413, "chunk_too_large")
                if n > expected:
                    raise AssetError(422, "invalid_chunk_size")
                if block:
                    await run_in_threadpool(t.stream.write, block)
            if n != expected or t.stream.tell() != n:
                raise AssetError(422, "invalid_chunk_size")
            with os.fdopen(os.open(t.path, os.O_RDONLY | os.O_NOFOLLOW), "rb") as chunk:
                if not os.path.samestat(os.fstat(t.stream.fileno()), os.fstat(chunk.fileno())):
                    raise AssetError(422, "unsafe_path")
                return await run_in_threadpool(self.commit, key, index, n, chunk)

    def commit(self, key, index, n, chunk):
        with self.vault.part(key) as part:
            with self.sessions() as s:
                exists = index in active(s, key).received_chunks
            chunk.seek(0)
            part.seek(index * CHUNK)
            while data := chunk.read(65536):
                if exists:
                    if part.read(len(data)) != data:
                        raise AssetError(409, "chunk_conflict")
                elif part.write(data) != len(data):
                    raise OSError("short write")
            os.fsync(part.fileno())
            with write(self.sessions) as s:
                row = active(s, key)
                if not exists:
                    row.received_chunks = [*row.received_chunks, index]
                    row.received_bytes += n
                return dict(
                    upload_id=key,
                    index=index,
                    received_bytes=row.received_bytes,
                    received_chunks_count=len(row.received_chunks),
                )

    def cancel(self, key):
        with self.sessions() as s:
            key = one(s, Upload, key).id
        with self.vault.idle(key) as idle:
            with write(self.sessions) as s:
                row = one(s, Upload, key)
                if row.status not in {"uploading", "cancelled"} and not (
                    row.status == "completing" and idle
                ):
                    raise AssetError(409, "upload_not_active")
                row.status = "cancelled"
            self.vault.discard(key)
        return {"cancelled": True}

    def complete(self, key, expected):
        with self.sessions() as s:
            row = one(s, Upload, key)
            if row.status == "completed":
                return self.assets.view(s, one(s, Asset, row.asset_id))
            active(s, key)
        with self.vault.part(key) as part:
            with write(self.sessions) as s:
                row = active(s, key)
                if row.received_bytes != row.expected_bytes or len(row.received_chunks) != total(
                    row.expected_bytes
                ):
                    raise AssetError(409, "incomplete_chunks")
                row.status = "completing"
                filename = row.filename
                size = row.expected_bytes
            try:
                sha = digest(part)
                if part.tell() != size or expected and expected.lower() != sha:
                    raise AssetError(422, "checksum_mismatch")
                preview = sample(part, filename)
                with self.vault.access(lock=True) as root:
                    with self.sessions() as s:
                        if one(s, Upload, key).status != "completing":
                            raise AssetError(409, "upload_not_active")
                    try:
                        fields = self.vault.publish_file(
                            root, key + ".part", filename, sha, size, preview
                        )
                    except FileNotFoundError:
                        raise AssetError(409, "upload_not_active") from None
                    with write(self.sessions) as s:
                        row = one(s, Upload, key)
                        if row.status != "completing":
                            raise AssetError(409, "upload_not_active")
                        quota(s)
                        asset = Asset(
                            **fields,
                            origin_type="upload",
                            name=row.name,
                            category=row.category,
                            tags=row.tags,
                            notes=row.notes,
                        )
                        s.add(asset)
                        s.flush()
                        row.asset_id = asset.id
                        row.status = "completed"
                        result = self.assets.view(s, asset)
            except Exception:
                with write(self.sessions) as s:
                    row = one(s, Upload, key)
                    if row.status == "completing":
                        row.status = "cancelled"
                raise
            finally:
                self.vault.discard(key)
            return result
