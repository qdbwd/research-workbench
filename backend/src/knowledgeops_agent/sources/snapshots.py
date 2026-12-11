"""L3 临时网页快照服务：创建/同会话复用、分页预览与 410 过期提示、批量幂等保留到 L1、24h 维护清理。"""

from __future__ import annotations

import hashlib
from collections.abc import Callable, Sequence
from datetime import datetime, timedelta
from typing import Any

from sqlalchemy import and_, exists, func, or_, select
from sqlalchemy.dialects.postgresql import insert

from knowledgeops_agent.app.lifecycle.access import require_conversation, require_readable_run
from knowledgeops_agent.app.runs.children import HUMAN_WAIT, OPEN, is_unsettled
from knowledgeops_agent.app.runs.control import lock_control
from knowledgeops_agent.persistence.models import (
    Conversation,
    RagCollection,
    RagCollectionItem,
    RagIndexJob,
    ResearchBranch,
    ResearchDelivery,
    ResearchRevision,
    ResearchTask,
    Run,
    Source,
    SourceVersion,
    WebSearchSnapshot,
    new_id,
    utcnow,
)
from knowledgeops_agent.retrieval.indexing import enqueue_asset_index
from knowledgeops_agent.sources.ranking import AuthorityTier, canonicalize_url, extract_domain
from knowledgeops_agent.sources.service import SourceService

MAX_SNAPSHOT_CHARS = 120_000


class WebSnapshotExpired(Exception):
    """临时网页快照已过期且未保留进 L1，供 HTTP 路由返回 410 Gone 与原外链元数据。"""

    def __init__(self, message: str, *, meta: dict[str, Any]):
        super().__init__(message)
        self.meta = meta


class TrialSnapshotForbidden(ValueError):
    """试用会话的外部临时网页快照严禁保留进入正式材料库或知识集（对应 HTTP 400）。"""


def _canonical_url_hash(canonical_url: str) -> str:
    return hashlib.sha256(canonical_url.encode("utf-8")).hexdigest()


def _expired_meta(row: WebSearchSnapshot) -> dict[str, Any]:
    return {
        "snapshot_id": row.id,
        "url": row.url,
        "title": row.title,
        "domain": row.domain,
        "expired_at": (row.expired_at or row.expires_at).isoformat(),
    }


def _unsettled_run_exists():
    """SQL 下推判断：快照所属 root_run_id 当前仍处于活跃或人工等待（含暂停/待审批/待补问）。"""
    return exists(
        select(1).where(
            Run.id == WebSearchSnapshot.root_run_id,
            or_(
                Run.status.in_(OPEN),
                and_(Run.status == "interrupted", Run.outcome["kind"].astext.in_(HUMAN_WAIT)),
            ),
        )
    )


def _owner_run_unsettled(session, root_run_id: str | None) -> bool:
    if not root_run_id:
        return False
    owner_run = session.get(Run, root_run_id)
    if owner_run is None or owner_run.lifecycle_state == "deleted":
        return False
    outcome_kind = owner_run.outcome.get("kind") if isinstance(owner_run.outcome, dict) else None
    return is_unsettled(owner_run.status, outcome_kind)


def snapshot_is_expired(session, row: WebSearchSnapshot, *, now: datetime | None = None) -> bool:
    """统一判断快照是否已过期不可用：与 24h 清理保持完全一致的活跃/等待 Run 保护口径。"""
    stamp = now or utcnow()
    if row.status == "expired":
        return True
    if row.status == "promoted":
        if not row.promoted_source_id or not row.promoted_version_id:
            return True
        src = session.get(Source, row.promoted_source_id)
        ver = session.get(SourceVersion, row.promoted_version_id)
        return src is None or src.deleted_at is not None or ver is None or ver.status != "ready"
    if row.expires_at > stamp:
        return False
    return not _owner_run_unsettled(session, row.root_run_id)


def _make_excerpt(text: str, *, max_len: int = 360) -> str:
    compact = " ".join(text.split())
    if len(compact) <= max_len:
        return compact
    return compact[: max_len - 1] + "…"


def snapshot_meta_view(row: WebSearchSnapshot, *, can_retain: bool) -> dict[str, Any]:
    promoted_url = f"/sources/{row.promoted_source_id}" if row.promoted_source_id else None
    return {
        "id": row.id,
        "conversation_id": row.conversation_id,
        "root_run_id": row.root_run_id,
        "run_id": row.run_id,
        "url": row.url,
        "canonical_url": row.canonical_url,
        "title": row.title,
        "domain": row.domain,
        "authority_tier": row.authority_tier,
        "content_kind": row.content_kind,
        "excerpt": row.excerpt,
        "char_count": row.char_count,
        "status": row.status,
        "recommended": row.authority_tier == "primary",
        "can_retain": bool(can_retain and row.status == "active"),
        "promoted_source_id": row.promoted_source_id,
        "promoted_version_id": row.promoted_version_id,
        "promoted_source_url": promoted_url,
        "expires_at": row.expires_at.isoformat(),
        "created_at": row.created_at.isoformat(),
        "expired_at": row.expired_at.isoformat() if row.expired_at else None,
    }


def promote_snapshot_in_session(
    session,
    snap: WebSearchSnapshot,
    *,
    sources: SourceService,
    root_id: str | None = None,
    record_run_capture: bool = False,
) -> tuple[str, str, bool]:
    """在调用方已持有 lock_control 的事务内，幂等将单条快照升格为 L1 Source。

    返回 (source_id, version_id, already_promoted)。
    已升格后对应的 L1 Source 若被删除，严禁经旧快照复活，统一抛 WebSnapshotExpired。
    """
    if snap.status == "promoted":
        if snap.promoted_source_id and snap.promoted_version_id:
            existing_source = session.get(Source, snap.promoted_source_id)
            existing_version = session.get(SourceVersion, snap.promoted_version_id)
            if (
                existing_source is not None
                and existing_source.deleted_at is None
                and existing_version is not None
                and existing_version.status == "ready"
            ):
                return existing_source.id, existing_version.id, True
        raise WebSnapshotExpired(
            "该快照对应的永久材料已被删除，无法再次保留或复活。",
            meta=_expired_meta(snap),
        )

    if snap.status == "expired" or not snap.content_text.strip():
        raise WebSnapshotExpired(
            "该临时网页快照已过期清理，无法保留到材料库。",
            meta=_expired_meta(snap),
        )

    mime_map = {
        "pdf": "application/pdf",
        "browser": "text/markdown",
        "html": "text/html",
    }
    parser_map = {
        "pdf": "pypdf-text-only-v1",
        "browser": "playwright-headless-fallback-v1",
        "html": "trafilatura-markdown-v1",
    }
    effective_root = root_id or snap.root_run_id
    use_run_owner = bool(record_run_capture and effective_root)
    imported = sources.import_text(
        snap.title[:500],
        snap.content_text,
        kind="web",
        origin=snap.url,
        mime_type=mime_map.get(snap.content_kind, "text/html"),
        parser=parser_map.get(snap.content_kind, "trafilatura-markdown-v1"),
        body_format="markdown",
        conversation_id=None if use_run_owner else snap.conversation_id,
        root_id=effective_root if use_run_owner else None,
        record_run_capture=record_run_capture,
        session=session,
    )
    # 升格成功后立即清空 L3 正文，避免与 L1 双份冗余存储且彻底阻断删 L1 后借尸还魂。
    snap.status = "promoted"
    snap.promoted_source_id = imported["id"]
    snap.promoted_version_id = imported["version_id"]
    snap.content_text = ""
    session.flush()
    return imported["id"], imported["version_id"], False


class WebSnapshotService:
    """管理 L3 临时网页快照全生命周期，彻底与 L1 sources 隔离。"""

    def __init__(self, sessions, *, now: Callable[[], datetime] = utcnow):
        self.sessions = sessions
        self.now = now

    def get_cached(
        self,
        conversation_id: str,
        canonical_url: str,
        *,
        sources: SourceService | None = None,
    ) -> dict[str, Any] | None:
        stamp = self.now()
        url_hash = _canonical_url_hash(canonical_url)
        with self.sessions() as session:
            row = session.scalar(
                select(WebSearchSnapshot)
                .where(
                    WebSearchSnapshot.conversation_id == conversation_id,
                    WebSearchSnapshot.canonical_url_sha256 == url_hash,
                    WebSearchSnapshot.canonical_url == canonical_url,
                    WebSearchSnapshot.status.in_(("active", "promoted")),
                )
                .order_by(WebSearchSnapshot.created_at.desc(), WebSearchSnapshot.id.desc())
                .limit(1)
            )
            if row is None or snapshot_is_expired(session, row, now=stamp):
                return None
            content_text = row.content_text
            if row.status == "promoted" and not content_text:
                if sources is None or not row.promoted_version_id:
                    return None
                try:
                    content_text = sources.full_content(row.promoted_version_id).get("text", "")
                except (KeyError, ValueError):
                    return None
            if not content_text:
                return None
            return {
                "id": row.id,
                "conversation_id": row.conversation_id,
                "root_run_id": row.root_run_id,
                "run_id": row.run_id,
                "url": row.url,
                "canonical_url": row.canonical_url,
                "title": row.title,
                "domain": row.domain,
                "authority_tier": row.authority_tier,
                "content_kind": row.content_kind,
                "excerpt": row.excerpt,
                "content_text": content_text,
                "char_count": row.char_count,
                "status": row.status,
                "expires_at": row.expires_at.isoformat(),
                "created_at": row.created_at.isoformat(),
            }

    def save_snapshot(
        self,
        *,
        conversation_id: str,
        url: str,
        title: str,
        content_text: str,
        authority_tier: AuthorityTier,
        content_kind: str,
        ttl_hours: int = 24,
        root_run_id: str | None = None,
        run_id: str | None = None,
    ) -> dict[str, Any]:
        """在短事务内保存 L3 临时快照（正文硬截断 ≤120,000 字符），不写入 L1 sources。"""
        bounded_text = content_text.replace("\x00", "")[:MAX_SNAPSHOT_CHARS]
        canonical = canonicalize_url(url)
        canonical_hash = _canonical_url_hash(canonical)
        domain = extract_domain(canonical) or "unknown"
        digest = hashlib.sha256(bounded_text.encode("utf-8")).hexdigest()
        stamp = self.now()
        expires_at = stamp + timedelta(hours=max(6, min(int(ttl_hours), 72)))
        excerpt = _make_excerpt(bounded_text)

        with self.sessions.begin() as session:
            conversation = session.get(Conversation, conversation_id)
            if conversation is None or conversation.deletion_state != "active":
                raise KeyError("conversation not found")
            row = WebSearchSnapshot(
                id=new_id(),
                conversation_id=conversation_id,
                root_run_id=root_run_id,
                run_id=run_id,
                canonical_url=canonical,
                canonical_url_sha256=canonical_hash,
                url=url,
                title=(title.strip() or url)[:500],
                domain=domain[:255],
                authority_tier=authority_tier,
                content_kind=content_kind,
                excerpt=excerpt,
                content_text=bounded_text,
                char_count=len(bounded_text),
                content_sha256=digest,
                status="active",
                expires_at=expires_at,
                created_at=stamp,
            )
            session.add(row)
            session.flush()
            return {
                "id": row.id,
                "conversation_id": row.conversation_id,
                "root_run_id": row.root_run_id,
                "run_id": row.run_id,
                "url": row.url,
                "canonical_url": row.canonical_url,
                "title": row.title,
                "domain": row.domain,
                "authority_tier": row.authority_tier,
                "content_kind": row.content_kind,
                "excerpt": row.excerpt,
                "content_text": row.content_text,
                "char_count": row.char_count,
                "status": row.status,
                "expires_at": row.expires_at.isoformat(),
                "created_at": row.created_at.isoformat(),
            }

    def read_page(
        self,
        snapshot_id: str,
        *,
        start: int = 0,
        length: int = 6000,
        sources: SourceService | None = None,
    ) -> dict[str, Any]:
        """读取临时快照分页正文；删窗口期硬阻断，已保留走 L1，已过期或 L1 已删抛 410 Gone。"""
        stamp = self.now()
        with self.sessions() as session:
            row = session.get(WebSearchSnapshot, snapshot_id)
            if row is None:
                raise KeyError("web snapshot not found")
            # DEV-156：会话处于 deleting / deleted 窗口期或所属 Run 已删除时严禁泄露正文。
            conv = require_conversation(session, row.conversation_id)
            if row.root_run_id:
                owner_run = session.get(Run, row.root_run_id)
                if owner_run is not None and owner_run.lifecycle_state == "deleted":
                    raise KeyError("run not found or deleted")
            can_retain = bool(conv.deletion_state == "active" and conv.trial_case is None)

            # 已保留：仅当 L1 Source 存在且未软删时返回 200（正文走 L1），否则一律 410 Gone
            if row.status == "promoted":
                src = session.get(Source, row.promoted_source_id) if row.promoted_source_id else None
                ver = session.get(SourceVersion, row.promoted_version_id) if row.promoted_version_id else None
                if (
                    src is None
                    or src.deleted_at is not None
                    or ver is None
                    or ver.status != "ready"
                ):
                    raise WebSnapshotExpired(
                        "该快照对应的永久材料已被删除（仍可点击原外链访问）",
                        meta=_expired_meta(row),
                    )
                full_text = row.content_text
                if not full_text and sources is not None:
                    try:
                        full_text = sources.full_content(row.promoted_version_id).get("text", "")
                    except (KeyError, ValueError):
                        full_text = ""
                total = len(full_text)
                safe_start = min(max(0, start), total)
                safe_end = min(safe_start + max(1, min(length, 24000)), total)
                return {
                    **snapshot_meta_view(row, can_retain=False),
                    "content": full_text[safe_start:safe_end],
                    "start": safe_start,
                    "end": safe_end,
                    "total_chars": total,
                    "has_more": safe_end < total,
                    "next_start": safe_end if safe_end < total else None,
                }

            if snapshot_is_expired(session, row, now=stamp):
                raise WebSnapshotExpired(
                    "该临时网页快照已过期清理（仍可点击原外链访问）",
                    meta=_expired_meta(row),
                )

            full_text = row.content_text or ""
            total = len(full_text)
            safe_start = min(max(0, start), total)
            safe_end = min(safe_start + max(1, min(length, 24000)), total)
            return {
                **snapshot_meta_view(row, can_retain=can_retain),
                "content": full_text[safe_start:safe_end],
                "start": safe_start,
                "end": safe_end,
                "total_chars": total,
                "has_more": safe_end < total,
                "next_start": safe_end if safe_end < total else None,
            }

    def list_for_run(self, run_id: str) -> dict[str, Any]:
        """列出某次运行关联的网页快照元数据（根 Run 含子树，子 Run 仅自身，与 output_counts 一致）。"""
        with self.sessions() as session:
            run = require_readable_run(session, session.get(Run, run_id))
            conv = session.get(Conversation, run.conversation_id) if run.conversation_id else None
            can_retain = bool(conv is not None and conv.deletion_state == "active" and conv.trial_case is None)
            rows = list(
                session.scalars(
                    select(WebSearchSnapshot)
                    .where(
                        WebSearchSnapshot.root_run_id == run.id
                        if run.parent_id is None
                        else WebSearchSnapshot.run_id == run.id
                    )
                    .order_by(WebSearchSnapshot.created_at.asc(), WebSearchSnapshot.id.asc())
                )
            )
            items = [snapshot_meta_view(row, can_retain=can_retain) for row in rows]
            return {
                "run_id": run.id,
                "total": len(items),
                "items": items,
            }

    def retain_batch(
        self,
        snapshot_ids: Sequence[str],
        *,
        sources: SourceService,
        collection_ids: Sequence[str] = (),
        research_task_id: str | None = None,
        branch_id: str | None = None,
    ) -> dict[str, Any]:
        """批量幂等将 L3 临时网页快照升格为 L1 材料，可选加入知识集与锚定研发分支。"""
        if branch_id is not None and research_task_id is None:
            raise ValueError("指定 branch_id 时必须同时提供 research_task_id。")
        unique_ids = list(dict.fromkeys(snapshot_ids))
        unique_collections = list(dict.fromkeys(collection_ids))
        stamp = self.now()

        with self.sessions.begin() as session:
            lock_control(session)

            # 1. 先检查试用隔离、会话活跃态、目标知识集与研发分支全部写锁
            snaps_by_id: dict[str, WebSearchSnapshot] = {}
            inactive_conv_ids: set[str] = set()
            for sid in unique_ids:
                row = session.get(WebSearchSnapshot, sid, with_for_update=True)
                if row is not None:
                    snaps_by_id[sid] = row
                    conv = session.get(Conversation, row.conversation_id)
                    if conv is not None and conv.trial_case is not None:
                        raise TrialSnapshotForbidden("试用会话的临时网页快照不能保留进入正式材料库或知识集。")
                    if conv is None or conv.deletion_state != "active":
                        inactive_conv_ids.add(sid)

            collections: list[RagCollection] = []
            for cid in unique_collections:
                group = session.get(RagCollection, cid, with_for_update=True)
                if group is None:
                    raise KeyError(f"未找到知识集：{cid}")
                collections.append(group)

            target_task: ResearchTask | None = None
            target_branch: ResearchBranch | None = None
            if research_task_id is not None:
                from knowledgeops_agent.research import commits as research_commits
                from knowledgeops_agent.research.service import (
                    ResearchConflict,
                    require_writable_branch,
                )
                from knowledgeops_agent.research.trial import trial_owner_for_task

                target_task = session.get(ResearchTask, research_task_id, with_for_update=True)
                if target_task is None or target_task.deleted_at is not None:
                    raise KeyError("没有找到该研发任务。")
                if trial_owner_for_task(session, target_task) is not None:
                    raise TrialSnapshotForbidden("试用研发任务禁止通过正式保留接口锚定外部材料。")
                if target_task.status != "open":
                    raise ResearchConflict(
                        "task_not_open", "当前研发任务非开放可写状态，不能锚定新材料。", task=target_task
                    )
                target_branch = session.get(
                    ResearchBranch, branch_id or target_task.writing_branch_id, with_for_update=True
                )
                if target_branch is None or target_branch.task_id != target_task.id:
                    raise KeyError("没有找到该任务的研发分支。")
                require_writable_branch(target_branch)
                if target_branch.pending_delivery_id is not None:
                    raise ResearchConflict(
                        "branch_busy",
                        "该研发分支正在收尾待提交成果，请等待完成后再锚定材料。",
                        task=target_task,
                        branch=target_branch,
                    )
                submitted_delivery = session.scalar(
                    select(ResearchDelivery.id)
                    .where(
                        ResearchDelivery.branch_id == target_branch.id,
                        ResearchDelivery.source_revision_id == target_branch.head_revision_id,
                        ResearchDelivery.status == "submitted",
                    )
                    .limit(1)
                )
                if submitted_delivery is not None:
                    raise ResearchConflict(
                        "delivery_pending_acceptance",
                        "该研发分支当前有待验收成果，请先验收或退回修改后再锚定新材料。",
                        task=target_task,
                        branch=target_branch,
                    )
                if research_commits._unsettled(session, target_task.id, target_branch.id):
                    raise ResearchConflict(
                        "branch_busy",
                        "该研发分支仍有在途运行，请等待结束后再锚定材料。",
                        task=target_task,
                        branch=target_branch,
                    )

            retained: list[dict[str, Any]] = []
            already_retained: list[dict[str, Any]] = []
            failed: list[dict[str, Any]] = []
            anchored_refs: list[dict[str, str]] = []
            touched_collections: set[str] = set()

            for sid in unique_ids:
                snap = snaps_by_id.get(sid)
                if snap is None:
                    failed.append({"snapshot_id": sid, "reason": "not_found", "detail": "快照不存在"})
                    continue
                if sid in inactive_conv_ids:
                    failed.append(
                        {
                            "snapshot_id": sid,
                            "reason": "conversation_unavailable",
                            "detail": "原会话正在删除或已删除，无法保留快照",
                        }
                    )
                    continue
                if snapshot_is_expired(session, snap, now=stamp):
                    failed.append({"snapshot_id": sid, "reason": "expired", "detail": "快照已过期或原永久材料已删除"})
                    continue
                try:
                    source_id, version_id, was_promoted = promote_snapshot_in_session(
                        session,
                        snap,
                        sources=sources,
                        record_run_capture=False,
                    )
                except WebSnapshotExpired:
                    failed.append({"snapshot_id": sid, "reason": "expired", "detail": "快照已过期或原永久材料已删除"})
                    continue

                # 检查 import_text 已触发的自动向量化作业，避免重复打断已在途/已就绪的索引任务
                existing_job = session.scalar(
                    select(RagIndexJob).where(
                        RagIndexJob.asset_kind == "source",
                        RagIndexJob.asset_id == source_id,
                    )
                )
                enqueued_rag = bool(
                    not was_promoted
                    and existing_job is not None
                    and existing_job.version_id == version_id
                    and existing_job.status == "pending"
                )
                added_to_any_collection = False
                for group in collections:
                    inserted = session.execute(
                        insert(RagCollectionItem)
                        .values(collection_id=group.id, asset_kind="source", asset_id=source_id)
                        .on_conflict_do_nothing(
                            index_elements=["collection_id", "asset_kind", "asset_id"]
                        )
                    )
                    if inserted.rowcount:
                        touched_collections.add(group.id)
                        added_to_any_collection = True
                if collections:
                    already_covered = (
                        existing_job is not None
                        and existing_job.version_id == version_id
                        and existing_job.status in {"pending", "indexing", "ready"}
                    )
                    if added_to_any_collection or not already_covered:
                        if not already_covered:
                            job = enqueue_asset_index(
                                session,
                                asset_kind="source",
                                asset_id=source_id,
                                version_id=version_id,
                                force_enqueue=False,
                            )
                            enqueued_rag = enqueued_rag or (job is not None)

                anchored_refs.append(
                    {"source_id": source_id, "source_version_id": version_id, "title": snap.title}
                )
                entry = {
                    "snapshot_id": snap.id,
                    "source_id": source_id,
                    "version_id": version_id,
                    "title": snap.title,
                    "url": snap.url,
                    "collection_ids": list(unique_collections),
                    "rag_index_enqueued": enqueued_rag,
                }
                if was_promoted:
                    already_retained.append(entry)
                else:
                    retained.append(entry)

            for group in collections:
                if group.id in touched_collections:
                    group.revision += 1
                    group.updated_at = stamp

            anchored_to_branch = False
            if target_branch is not None and target_task is not None and anchored_refs:
                from knowledgeops_agent.research import autonomy
                from knowledgeops_agent.research.service import _append, notify_revision

                head = session.get(ResearchRevision, target_branch.head_revision_id)
                existing_refs = list(head.state.get("material_refs", []))
                seen_versions = {item.get("source_version_id") for item in existing_refs}
                additions: list[dict[str, str]] = []
                for ref in anchored_refs:
                    ver_id = ref["source_version_id"]
                    if ver_id not in seen_versions:
                        seen_versions.add(ver_id)
                        additions.append(ref)
                if additions:
                    new_head = _append(
                        session,
                        target_branch,
                        {**head.state, "material_refs": [*existing_refs, *additions]},
                        parent=head,
                        reason=f"从参考网页保留并锚定 {len(additions)} 份外部资料",
                        origin="material_attach",
                        actor="user",
                    )
                    autonomy.invalidate(
                        session,
                        target_task.id,
                        "用户保留并锚定了新外部参考资料，原自主许可已失效。",
                        branch_id=target_branch.id,
                    )
                    notify_revision(session, target_task, target_branch, new_head)
                    anchored_to_branch = True

            return {
                "retained": retained,
                "already_retained": already_retained,
                "failed": failed,
                "anchored_to_research": anchored_to_branch,
            }

    def expire_due(self, *, limit: int = 100) -> dict[str, int]:
        """24h TTL 过期清理：将活跃/等待 Run 过滤下推至 SQL WHERE（LIMIT 之前），彻底杜绝队头饥饿。"""
        stamp = self.now()
        with self.sessions.begin() as session:
            lock_control(session)
            unsettled_pred = _unsettled_run_exists()
            due_rows = list(
                session.scalars(
                    select(WebSearchSnapshot)
                    .where(
                        WebSearchSnapshot.status == "active",
                        WebSearchSnapshot.expires_at <= stamp,
                        or_(WebSearchSnapshot.root_run_id.is_(None), ~unsettled_pred),
                    )
                    .order_by(WebSearchSnapshot.expires_at.asc(), WebSearchSnapshot.id.asc())
                    .limit(limit)
                    .with_for_update()
                )
            )
            expired_count = 0
            for row in due_rows:
                row.content_text = ""
                row.status = "expired"
                row.expired_at = stamp
                expired_count += 1
            skipped_count = int(
                session.scalar(
                    select(func.count())
                    .select_from(WebSearchSnapshot)
                    .where(
                        WebSearchSnapshot.status == "active",
                        WebSearchSnapshot.expires_at <= stamp,
                        WebSearchSnapshot.root_run_id.is_not(None),
                        unsettled_pred,
                    )
                )
                or 0
            )
            return {"expired": expired_count, "skipped_active_runs": skipped_count}
