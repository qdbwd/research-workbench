"""原始材料与不可变解析版本。运行内读取只登记轻量已读事件。"""

from __future__ import annotations

import hashlib
import re
from contextlib import nullcontext
from datetime import timedelta
from pathlib import Path

from sqlalchemy import func, select
from sqlalchemy.dialects.postgresql import insert

from knowledgeops_agent.app.runs.control import lock_control
from knowledgeops_agent.persistence.files import FileStore
from knowledgeops_agent.persistence.models import (
    Run,
    Source,
    SourceSearchChunk,
    SourceSegment,
    SourceVersion,
    new_id,
    utcnow,
)
from knowledgeops_agent.retrieval.collections import (
    disabled_chunk_ranges_by_identity,
    require_search_range,
)
from knowledgeops_agent.retrieval.index import add_source_chunks
from knowledgeops_agent.retrieval.indexing import maybe_enqueue_asset_index
from knowledgeops_agent.retrieval.search import LexicalQuery, retrieval_excerpt, search_expressions
from knowledgeops_agent.sources.ownership import (
    claim_source,
    ownership_view,
    resolve_owner,
    scope_predicate,
)


def _search_scope(session, *, root_id=None, conversation_id=None, source_ids=None):
    latest = (
        select(func.max(SourceVersion.number)).where(SourceVersion.source_id == Source.id)
        .correlate(Source).scalar_subquery()
    )
    predicates = [
        Source.deleted_at.is_(None), SourceVersion.number == latest,
        SourceVersion.status == "ready", SourceSegment.status == "ready",
        scope_predicate(session, root_id=root_id, conversation_id=conversation_id),
    ]
    if source_ids is not None:
        predicates.append(Source.id.in_(source_ids))
    return predicates


def is_current_search_segment(session, segment_id: str, *, root_id: str, source_ids=None) -> bool:
    """在模型请求绑定事务中复查材料来源，无新增证据或归属写入。"""
    return session.scalar(
        select(SourceSegment.id)
        .join(SourceVersion, SourceVersion.id == SourceSegment.source_version_id)
        .join(Source, Source.id == SourceVersion.source_id)
        .where(
            SourceSegment.id == segment_id,
            *_search_scope(session, root_id=root_id, source_ids=source_ids),
        )
    ) is not None


class SourceService:
    def __init__(self, sessions, storage_root: Path, *, jobs=None):
        self.jobs = jobs
        self.sessions = sessions
        self.storage_root = storage_root.resolve()
        self.storage_root.mkdir(parents=True, exist_ok=True)

    def _store_original(self, data: bytes, *, session) -> tuple[str, str]:
        """先原子保存不可变原件；DB 回滚最多留下可回收孤立对象，不留下假来源。"""
        digest = hashlib.sha256(data).hexdigest()
        key = f"{digest[:2]}/{digest}"
        FileStore(self.storage_root).put_bytes(key, data, session=session, purpose="source")
        return digest, key

    def import_text(
        self,
        title: str,
        content: str,
        *,
        kind: str = "text",
        origin: str | None = None,
        raw_bytes: bytes | None = None,
        mime_type: str = "text/plain",
        parser: str = "text-v1",
        body_format: str | None = None,
        conversation_id: str | None = None,
        root_id: str | None = None,
        record_run_capture: bool = False,
        session=None,
        prepared_original=None,
    ) -> dict:
        """导入文本并按 2400 字符建立可定位片段；相同来源/内容不重复版本。

        origin 存在时识别同一外部来源，否则以内容哈希识别独立粘贴材料。
        网页只保存已提取正文，按正文、格式及解析器去重；上传文件仍保存原件。
        原有版本的内容哈希语义与ID不变，新网页的去重指纹与两种校验哈希分开。
        """
        if not title.strip() or len(title) > 500 or not content.strip():
            raise ValueError("nonempty title (<=500 characters) and content are required")
        body_format = body_format or (
            "text" if kind == "file" and not title.lower().endswith(".md") else "markdown"
        )
        if body_format not in {"text", "markdown"}:
            raise ValueError("body_format must be text or markdown")
        body_hash = hashlib.sha256(content.encode("utf-8")).hexdigest()
        original_hash, key = None, None
        if kind == "web":
            hash_kind = "body-v1"
            digest = hashlib.sha256(
                f"web-body-v1\0{parser}\0{body_format}\0{body_hash}".encode()
            ).hexdigest()
        else:
            hash_kind = "original"
            digest = hashlib.sha256(raw_bytes if raw_bytes is not None else content.encode("utf-8")).hexdigest()
            original_hash = digest
        identity = f"{kind}:{origin or (body_hash if kind == 'web' else digest)}"
        with (self.sessions.begin() if session is None else nullcontext(session)) as session:
            lock_control(session)
            session.execute(
                insert(Source)
                .values(id=new_id(), identity_key=identity, title=title, kind=kind, origin=origin,
                        ownership_known=True)
                .on_conflict_do_nothing(index_elements=["identity_key"])
            )
            source = session.scalar(
                select(Source).where(Source.identity_key == identity).with_for_update()
            )
            claim_source(session, source.id, conversation_id=conversation_id, root_id=root_id,
                         record_run_capture=record_run_capture)
            if prepared_original is not None:
                # 受控下载在事务外持安装租约写盘，此处只核对同一原件仍在位。
                key = prepared_original(digest)
            elif kind != "web":
                # 保存意图通过后才安装原件；安装到版本提交期间与回收共用控制锁。
                _, key = self._store_original(raw_bytes if raw_bytes is not None else content.encode("utf-8"), session=session)
            version = session.scalar(
                select(SourceVersion).where(
                    SourceVersion.source_id == source.id, SourceVersion.content_hash == digest
                )
            )
            if version is None:
                number = (
                    session.scalar(
                        select(func.coalesce(func.max(SourceVersion.number), 0))
                        .select_from(SourceVersion)
                        .where(SourceVersion.source_id == source.id)
                    )
                    + 1
                )
                version = SourceVersion(
                    source_id=source.id,
                    number=number,
                    content_hash=digest,
                    content_hash_kind=hash_kind,
                    body_hash=body_hash,
                    body_format=body_format,
                    original_hash=original_hash,
                    storage_key=key,
                    mime_type=mime_type,
                    status="ready",
                    parser=parser,
                )
                session.add(version)
                session.flush()
                for position, offset in enumerate(range(0, len(content), 2400)):
                    piece = content[offset : offset + 2400]
                    session.add(
                        SourceSegment(
                            source_version_id=version.id,
                            position=position,
                            start_offset=offset,
                            end_offset=offset + len(piece),
                            text=piece,
                            method="text",
                            status="ready",
                        )
                    )
                session.flush()
                add_source_chunks(session, version.id)
                maybe_enqueue_asset_index(session, asset_kind="source", asset_id=source.id, version_id=version.id)
            return self._version_view(session, source, version)

    def register_pdf(self, title: str, data: bytes, *, conversation_id: str | None = None,
                     root_id: str | None = None) -> dict:
        """上传阶段只保存原件与待解析版本；耗时的文本/OCR 工作留给 worker。"""
        if not data.startswith(b"%PDF-") or not title.strip() or len(data) > 10 * 1024 * 1024:
            raise ValueError("PDF must have a valid header and be at most 10 MiB")
        digest = hashlib.sha256(data).hexdigest()
        identity = f"pdf:{digest}"
        with self.sessions.begin() as session:
            lock_control(session)
            session.execute(
                insert(Source)
                .values(id=new_id(), identity_key=identity, title=title[:500], kind="pdf", ownership_known=True)
                .on_conflict_do_nothing(index_elements=["identity_key"])
            )
            source = session.scalar(
                select(Source).where(Source.identity_key == identity).with_for_update()
            )
            claim_source(session, source.id, conversation_id=conversation_id, root_id=root_id)
            _, key = self._store_original(data, session=session)
            version = session.scalar(
                select(SourceVersion).where(SourceVersion.source_id == source.id)
            )
            if version is None:
                version = SourceVersion(
                    source_id=source.id,
                    number=1,
                    content_hash=digest,
                    original_hash=digest,
                    body_format="text",
                    storage_key=key,
                    mime_type="application/pdf",
                    status="pending",
                    parser="pypdf+tesseract-v1",
                )
                session.add(version)
                session.flush()
            return self._version_view(session, source, version)

    def get_version(self, version_id: str) -> dict:
        """通过不可变版本 ID 定位来源，不追随当前版本指针。"""
        with self.sessions() as session:
            version = session.get(SourceVersion, version_id)
            if version is None:
                raise KeyError("source version not found")
            return self._version_view(session, session.get(Source, version.source_id), version)

    def _version_view(self, session, source, version) -> dict:
        segments = session.scalars(
            select(SourceSegment)
            .where(SourceSegment.source_version_id == version.id)
            .order_by(SourceSegment.page.asc().nulls_first(), SourceSegment.position)
        ).all()
        return {
            "id": source.id,
            "title": source.title,
            "kind": source.kind,
            "origin": source.origin,
            **ownership_view(session, source),
            "deleted": source.deleted_at is not None,
            "version_id": version.id,
            "version": version.number,
            "status": version.status,
            "error": version.error,
            "content_hash": version.content_hash,
            "content_hash_kind": version.content_hash_kind,
            "body_hash": version.body_hash,
            "body_format": version.body_format or (
                "text" if source.kind in {"pdf", "file"} and not source.title.lower().endswith(".md")
                else "markdown"
            ),
            "original_available": source.kind != "web" and bool(version.storage_key),
            "mime_type": version.mime_type,
            "parser": version.parser,
            "captured_at": version.created_at.isoformat(),
            "segments": [
                {
                    "id": item.id,
                    "position": item.position,
                    "page": item.page,
                    "start": item.start_offset,
                    "end": item.end_offset,
                    "status": item.status,
                    "method": item.method,
                    "error": item.error,
                }
                for item in segments
            ],
        }

    def delete_version(self, source_id, version_id):
        from knowledgeops_agent.app.lifecycle.assets import _remove_version, collect_source_files
        from knowledgeops_agent.app.lifecycle.service import SETTLED
        from knowledgeops_agent.knowledge.files import workspace_lock
        from knowledgeops_agent.persistence.models import Run, RunEvent

        with workspace_lock(self.sessions):
            with self.sessions.begin() as session:
                lock_control(session)
                source = session.get(Source, source_id, with_for_update=True)
                if source is None or source.deleted_at is not None:
                    raise KeyError("材料不存在。")
                row = session.scalar(select(SourceVersion).where(
                    SourceVersion.source_id == source_id, SourceVersion.id == version_id
                ).with_for_update())
                if row is None:
                    raise KeyError("版本不存在。")
                count, latest = session.execute(select(func.count(), func.max(SourceVersion.number))
                    .where(SourceVersion.source_id == source_id)).one()
                if count <= 1 or row.number == latest:
                    raise ValueError("不能删除当前最新版本；如需彻底删除，请删除整份材料。")
                if row.status not in {"ready", "failed", "partial"} or session.scalar(select(Run.id).join(
                    RunEvent, RunEvent.run_id == Run.id
                ).where(RunEvent.kind == "source_read", RunEvent.data["version_id"].as_string() == version_id,
                        Run.status.not_in(SETTLED)).limit(1)):
                    raise ValueError("材料仍在处理中或有运行使用该版本。")
                original = _remove_version(session, row)
            if original:
                with self.sessions.begin() as session:
                    lock_control(session)
                    collect_source_files(session, [original])
        return {"id": source_id, "version_id": version_id, "deleted": True, "remaining_versions": count - 1}

    def rename_source(self, source_id: str, title: str) -> dict:
        cleaned_title = title.strip()
        if not cleaned_title:
            raise ValueError("材料名称不能为空")
        with self.sessions.begin() as session:
            lock_control(session)
            source = session.scalar(select(Source).where(Source.id == source_id).with_for_update())
            if source is None or source.deleted_at is not None:
                raise KeyError("source not found")
            if source.title != cleaned_title:
                source.title = cleaned_title
                latest = session.scalar(select(SourceVersion).where(
                    SourceVersion.source_id == source_id, SourceVersion.status == "ready",
                ).order_by(SourceVersion.number.desc()).limit(1))
                if latest:
                    maybe_enqueue_asset_index(session, asset_kind="source", asset_id=source.id, version_id=latest.id)
        return self.get_source(source_id)

    def get_source(self, source_id: str, *, version_id: str | None = None, allow_removed: bool = False,
                   root_id: str | None = None, strict_version: bool = False) -> dict:
        with self.sessions() as session:
            source = session.get(Source, source_id)
            if source is None or (source.deleted_at is not None and version_id is None and not allow_removed):
                raise KeyError("source not found")
            if root_id and (source.deleted_at is not None or not session.scalar(
                select(Source.id).where(Source.id == source.id, scope_predicate(session, root_id=root_id))
            )):
                raise KeyError("source not found")
            query = select(SourceVersion).where(SourceVersion.source_id == source_id)
            version = session.get(SourceVersion, version_id) if version_id else None
            missing = bool(version_id and version is None)
            if version is None and not (missing and (strict_version or source.deleted_at is not None)):
                version = session.scalar(query.order_by(SourceVersion.number.desc()).limit(1))
            if version is None or version.source_id != source.id:
                raise KeyError("source version not found")
            result = self._version_view(session, source, version)
            result["requested_version_missing"] = missing
            if missing:
                result["requested_version_id"] = version_id
            result["versions"] = [dict(item) for item in session.execute(
                select(SourceVersion.id.label("version_id"), SourceVersion.number.label("version"))
                .where(SourceVersion.source_id == source_id).order_by(SourceVersion.number.desc())
            ).mappings()]
            return result

    def list_sources(self, *, conversation_id: str | None = None, root_id: str | None = None,
                     include_library: bool = True) -> list[dict]:
        """默认列出独立材料及归属未知的旧材料；聊天入口再合并本会话材料。"""
        with self.sessions() as session:
            query = select(Source).where(Source.deleted_at.is_(None), scope_predicate(
                session, conversation_id=conversation_id, root_id=root_id, include_library=include_library,
            )).order_by(Source.created_at.desc())
            return [
                {
                    "id": source.id,
                    "title": source.title,
                    "kind": source.kind,
                    "origin": source.origin,
                    **ownership_view(session, source),
                }
                for source in session.scalars(query)
            ]

    def search(self, query: str, *, root_id: str | None = None, conversation_id: str | None = None,
               source_ids=None, limit: int = 10) -> list[dict]:
        """只查询当前可读的材料版本；候选不会写入已读证据或扩大归属。"""
        parsed = LexicalQuery.parse(query)
        if not parsed.terms or limit <= 0 or source_ids == []:
            return []
        chunk = SourceSearchChunk
        match, score = search_expressions(chunk, parsed)
        with self.sessions() as session:
            statement = (
                select(chunk, SourceSegment, SourceVersion, Source, score.label("score"))
                .join(SourceSegment, SourceSegment.id == chunk.segment_id)
                .join(SourceVersion, SourceVersion.id == SourceSegment.source_version_id)
                .join(Source, Source.id == SourceVersion.source_id)
                .where(
                    match, chunk.enabled.is_(True), *_search_scope(
                        session, root_id=root_id, conversation_id=conversation_id, source_ids=source_ids,
                    ),
                )
                .order_by(score.desc(), Source.id, SourceSegment.position, chunk.chunk_index)
                .limit(min(limit, 50))
            )
            results = []
            candidates = session.execute(statement).all()
            disabled = disabled_chunk_ranges_by_identity(
                session, "source", {segment.id for _, segment, *_ in candidates},
            )
            for row, segment, version, source, relevance in candidates:
                hit = retrieval_excerpt(
                    segment.text, row.start, row.end, parsed, disabled_ranges=disabled.get(segment.id, ()),
                )
                if hit is None:
                    continue
                results.append({
                    "source_id": source.id, "version_id": version.id, "version": version.number,
                    "segment_id": segment.id, "title": source.title, "page": segment.page,
                    "start": segment.start_offset + hit.start, "end": segment.start_offset + hit.end,
                    "snippet": hit.text, "score": float(relevance), "chunk_index": row.chunk_index,
                })
            return results

    def retain_source(self, source_id: str, *, conversation_id: str | None = None,
                      root_id: str | None = None, record_run_capture: bool = False) -> dict:
        """复用缓存也登记新使用者；不通过重新提取/复制来表示归属。"""
        with self.sessions.begin() as session:
            claim_source(session, source_id, conversation_id=conversation_id, root_id=root_id,
                         record_run_capture=record_run_capture)
        return self.get_source(source_id)

    def save_source(self, source_id: str) -> dict:
        """用户明确保存到材料库；这是独立保留选择，不修改固定正文与旧引用。"""
        with self.sessions.begin() as session:
            claim_source(session, source_id)
            session.get(Source, source_id).ownership_known = True
        return self.get_source(source_id)

    def remove_source(self, source_id: str, *, expected_version: str, conversation_id: str | None = None) -> dict:
        """通过已预览的明确删除意图进入统一作业，不再保留另一条仅隐藏列表的路径。"""
        from knowledgeops_agent.app.lifecycle.asset_cleanup import AssetCleaner
        from knowledgeops_agent.app.lifecycle.jobs import CleanupJobs

        return AssetCleaner(self.sessions, CleanupJobs(self.sessions)).admit(
            "source", source_id, expected_version=expected_version, conversation_id=conversation_id,
        )

    def full_content(self, version_id: str) -> dict:
        """浏览器按固定版本读取全部解析正文，不新增 Agent 阅读证据。

        普通文本按偏移直接拼回原文；另返回页面数组供PDF阅读器区分失败页。
        新版本在展示前核对完整正文哈希；旧版本未完成校验迁移时明确标记。
        """
        with self.sessions() as session:
            version = session.get(SourceVersion, version_id)
            if version is None:
                raise KeyError("source version not found")
            segments, text = self._verified_body(session, version)
            return {"version_id": version_id, "text": text, "body_hash": version.body_hash,
                    "integrity": "verified" if version.body_hash else (
                        "incomplete" if version.status != "ready" else "legacy_unverified"
                    ),
                    "segments": [{"id": item.id, "page": item.page, "text": item.text,
                                  "start": item.start_offset, "end": item.end_offset,
                                  "status": item.status, "error": item.error} for item in segments]}

    @staticmethod
    def _verified_body(session, version) -> tuple[list, str]:
        """全文和模型读取共用校验，不把数据库中的意外改写当成原来的固定版本。"""
        segments = list(session.scalars(select(SourceSegment).where(
            SourceSegment.source_version_id == version.id,
        ).order_by(SourceSegment.page.asc().nulls_first(), SourceSegment.position)))
        text = "".join(item.text for item in segments)
        if version.content_hash_kind == "body-v1" and not version.body_hash:
            raise ValueError("source body integrity metadata is missing")
        if version.body_hash and hashlib.sha256(text.encode("utf-8")).hexdigest() != version.body_hash:
            raise ValueError("source body integrity check failed")
        return segments, text

    def cached_web(self, origin: str, *, conversation_id: str | None = None,
                   root_id: str | None = None) -> dict | None:
        """复用最近一小时的网页版本；显式 refresh 可绕过，旧版本不删除。"""
        with self.sessions() as session:
            resolve_owner(session, conversation_id=conversation_id, root_id=root_id)
            source = session.scalar(
                select(Source).where(Source.kind == "web", Source.origin == origin,
                                     Source.deleted_at.is_(None))
            )
            if source is None:
                return None
            version = session.scalar(
                select(SourceVersion)
                .where(
                    SourceVersion.source_id == source.id,
                    SourceVersion.status == "ready",
                    SourceVersion.content_hash_kind == "body-v1",
                    SourceVersion.created_at >= utcnow() - timedelta(hours=1),
                )
                .order_by(SourceVersion.number.desc())
                .limit(1)
            )
            return self._version_view(session, source, version) if version else None

    def read_segment(
        self, segment_id: str, *, root_id: str, session=None, mask_disabled: bool = False,
    ) -> dict:
        """读取固定版本正文；失败页/空片段不能作为模型已读证据。"""
        with (self.sessions.begin() if session is None else nullcontext(session)) as session:
            lock_control(session)
            segment = session.get(SourceSegment, segment_id)
            if segment is None or segment.status != "ready" or not segment.text.strip():
                raise ValueError("source segment is unavailable or failed to parse")
            version = session.get(SourceVersion, segment.source_version_id)
            claim_source(session, version.source_id, root_id=root_id, allow_removed=True)
            return self._segment_view(
                session, version, segment, root_id, segment.start_offset, segment.end_offset,
                mask_disabled=mask_disabled,
            )

    def read_search_hit(
        self, segment_id: str, *, version_id: str, start: int, end: int, root_id: str, source_ids=None,
    ) -> dict:
        """新检索只能读取当前有效的候选，历史引文仍走固定版本入口。"""
        with self.sessions.begin() as session:
            lock_control(session)
            hit = session.execute(
                select(SourceSegment, SourceVersion)
                .join(SourceVersion, SourceVersion.id == SourceSegment.source_version_id)
                .join(Source, Source.id == SourceVersion.source_id)
                .where(
                    SourceSegment.id == segment_id, SourceVersion.id == version_id,
                    *_search_scope(session, root_id=root_id, source_ids=source_ids),
                )
            ).one_or_none()
            if hit is None:
                raise ValueError("候选已不可用，请重新检索")
            segment, version = hit
            if not segment.start_offset <= start < end <= segment.end_offset or end - start > 600:
                raise ValueError("候选片段范围无效")
            # 锁内安全丢弃刚被排除的检索候选，直接按片段读原文继续使用独立入口。
            require_search_range(
                session, "source", version_id=version.id, segment_id=segment.id,
                start=start - segment.start_offset, end=end - segment.start_offset,
            )
            claim_source(session, version.source_id, root_id=root_id)
            return self._segment_view(session, version, segment, root_id, start, end)

    def _segment_view(self, session, version, segment, root_id, start, end, *, mask_disabled: bool = False):
        self._verified_body(session, version)
        rel_start = start - segment.start_offset
        rel_end = end - segment.start_offset
        quote = segment.text[rel_start:rel_end]
        if mask_disabled:
            from knowledgeops_agent.retrieval.collections import (
                disabled_chunk_ranges,
                mask_disabled_text,
            )

            disabled = disabled_chunk_ranges(
                session, "source", version_id=version.id, segment_id=segment.id,
            )
            if disabled:
                quote, fully_excluded = mask_disabled_text(
                    quote, base_offset=rel_start, disabled_ranges=disabled,
                )
                if fully_excluded:
                    raise PermissionError("该材料片段已在知识库中排除检索，不可读取。")
        source = session.get(Source, version.source_id)
        title = re.sub(r"[\r\n]+", " ", source.title or "").replace("[", "（").replace("]", "）")
        label = re.sub(r"[\s\\]+$", "", title).strip() or "资料"
        # 在同一控制事务内登记依赖，避免原文读取与删除预检之间出现空窗。
        target = session.get(Run, root_id) if root_id else None
        if target is not None:
            from knowledgeops_agent.app.runs.service import RunService

            jobs = self.jobs or RunService(self.sessions)
            root = jobs._locked(session, target.root_id)
            jobs._event(session, root, "source_read", {"source_id": source.id, "version_id": version.id})
        link = f"[{label}](/sources/{source.id}?version={version.id})"
        return {
            "source_id": source.id, "source_version_id": version.id, "segment_id": segment.id,
            "title": source.title, "page": segment.page, "origin": source.origin, "root_id": root_id,
            "workspace_path": f"uploads/originals/{version.storage_key}"
            if source.kind != "web" and version.storage_key else None,
            "start": start, "end": end, "text": quote, "object_link": link, "citation": link,
        }

    def get_segment(self, segment_id: str) -> dict:
        """用户查看解析结果，不把浏览器 GET 伪装为 Agent 已读取证据。"""
        with self.sessions() as session:
            segment = session.get(SourceSegment, segment_id)
            if segment is None:
                raise KeyError("source segment not found")
            self._verified_body(session, session.get(SourceVersion, segment.source_version_id))
            return {
                "id": segment.id,
                "source_version_id": segment.source_version_id,
                "position": segment.position,
                "page": segment.page,
                "text": segment.text,
                "start": segment.start_offset,
                "end": segment.end_offset,
                "method": segment.method,
                "status": segment.status,
                "error": segment.error,
            }

    def original(self, version_id: str) -> tuple[bytes, str]:
        """供下载/来源查看读取内容寻址对象，并验证磁盘文件未被篡改。"""
        with self.sessions() as session:
            version = session.get(SourceVersion, version_id)
            if version is None:
                raise KeyError("source version not found")
            if not version.storage_key:
                raise ValueError("source has no retained original; use saved body")
            path = (self.storage_root / version.storage_key).resolve()
            if not path.is_relative_to(self.storage_root):
                raise PermissionError("source path outside project storage")
            data = path.read_bytes()
            if hashlib.sha256(data).hexdigest() != (version.original_hash or version.content_hash):
                raise ValueError("source integrity check failed")
            return data, version.mime_type
