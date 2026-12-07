"""L3 运行过程产物的阅读投影与显式提升至 L1（材料库或工作区 outputs/saved-artifacts/）。"""

from __future__ import annotations

import errno
import hashlib
import os
import re
import stat
from contextlib import ExitStack
from pathlib import PurePosixPath
from urllib.parse import quote

from sqlalchemy import select

from knowledgeops_agent.app.lifecycle.access import DetailsExpired, require_readable_run
from knowledgeops_agent.app.runs.control import lock_control
from knowledgeops_agent.harness.browser.capture import (
    SCREENSHOT_KIND,
    screenshot_bytes,
    screenshot_metadata,
)
from knowledgeops_agent.knowledge.files import workspace_lock
from knowledgeops_agent.persistence.models import (
    Conversation,
    Run,
    RunArtifact,
    Source,
    SourceVersion,
    new_id,
)
from knowledgeops_agent.persistence.temporary import ManagedTemporary
from knowledgeops_agent.sources.ownership import claim_source

_EXPIRED_READ_MESSAGE = (
    "该运行过程缓存已超过 30 天自动清理，如需长期保留请下次提前保存到材料库或工作区。"
)
_TRIAL_PROMOTE_MESSAGE = "试用会话的运行产物仅限试用范围内查看，不能保存到正式材料库或工作区。"
_SYMLINK_REJECT_MESSAGE = "保存目录或目标路径包含符号链接，已拒绝写入。"
_SAFE_NAME = re.compile(r"[^\w\u4e00-\u9fff-]+")


def _is_trial_run(session, requested: Run, owner: Run) -> bool:
    """核验当前运行或其所属会话是否属于试用隔离环境（trial_case）。"""
    for row in (requested, owner):
        if (row.input_data or {}).get("trial_case"):
            return True
        if row.conversation_id:
            conversation = session.get(Conversation, row.conversation_id)
            if conversation is not None and conversation.trial_case is not None:
                return True
    return False


def _promoted_source_url(session, artifact: RunArtifact) -> tuple[str | None, Source | None, SourceVersion | None]:
    if not artifact.promoted_version_id:
        return None, None, None
    version = session.get(SourceVersion, artifact.promoted_version_id)
    if version is None:
        return None, None, None
    source = session.get(Source, version.source_id)
    if source is None or source.deleted_at is not None:
        return None, None, None
    return f"/sources/{source.id}?version={version.id}", source, version


def _safe_prefix(raw: str | None, *, fallback: str) -> str:
    text = (raw or "").strip()
    cleaned = _SAFE_NAME.sub("-", text)
    cleaned = re.sub(r"-{2,}", "-", cleaned).strip("._-")
    if not cleaned:
        return fallback
    return cleaned[:60].rstrip("._-") or fallback


def _ensure_saved_artifacts_dir(root) -> int:
    """逐级校验 outputs/saved-artifacts 目录，拒绝任何一层符号链接穿越，返回目录 fd。"""
    stack = ExitStack()
    try:
        try:
            root_fd = os.open(root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        except OSError as exc:
            if exc.errno in {errno.ELOOP, errno.ENOTDIR}:
                raise ValueError(_SYMLINK_REJECT_MESSAGE) from None
            raise
        stack.callback(os.close, root_fd)
        current_fd = root_fd
        for part in ("outputs", "saved-artifacts"):
            try:
                os.mkdir(part, 0o755, dir_fd=current_fd)
            except FileExistsError:
                pass
            except OSError as exc:
                if exc.errno in {errno.ELOOP, errno.ENOTDIR}:
                    raise ValueError(_SYMLINK_REJECT_MESSAGE) from None
                raise
            try:
                next_fd = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=current_fd)
            except OSError as exc:
                if exc.errno in {errno.ELOOP, errno.ENOTDIR}:
                    raise ValueError(_SYMLINK_REJECT_MESSAGE) from None
                raise
            stack.callback(os.close, next_fd)
            current_fd = next_fd
        # 仅保留最内层目录 fd 交给调用方关闭，其余外层立即释放。
        leaf_fd = os.dup(current_fd)
        return leaf_fd
    finally:
        stack.close()


def _write_saved_artifact(store, filename: str, raw_bytes: bytes, sha: str) -> bool:
    """原子写入 outputs/saved-artifacts/{filename}，防符号链接穿越与 TOCTOU；同名同内容返回 already_exists=True。"""
    workspace_path = f"outputs/saved-artifacts/{filename}"
    parsed = PurePosixPath(workspace_path)
    if parsed.parts != ("outputs", "saved-artifacts", filename) or ".." in parsed.parts or "/" in filename or "\\" in filename:
        raise ValueError("非法的保存文件路径。")
    # 先经 FileStore.path 校验逻辑边界，再以 O_NOFOLLOW 目录描述符 + dst_dir_fd 防止符号链接与 TOCTOU 逃逸。
    store.path(workspace_path)
    dir_fd = _ensure_saved_artifacts_dir(store.root)
    try:
        try:
            existing_fd = os.open(filename, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=dir_fd)
        except FileNotFoundError:
            existing_fd = None
        except OSError as exc:
            if exc.errno in {errno.ELOOP, errno.ENOTDIR}:
                raise ValueError(_SYMLINK_REJECT_MESSAGE) from None
            raise
        if existing_fd is not None:
            with os.fdopen(existing_fd, "rb") as stream:
                info = os.fstat(stream.fileno())
                if not stat.S_ISREG(info.st_mode):
                    raise ValueError("目标路径不是普通文件，无法写入。")
                if hashlib.file_digest(stream, "sha256").hexdigest() == sha:
                    return True
                raise ValueError("目标文件已存在且内容不一致。")

        with ManagedTemporary(store.root, kind="atomic") as temporary:
            temporary.stream.write(raw_bytes)
            temporary.stream.flush()
            os.fsync(temporary.stream.fileno())
            try:
                os.link(temporary.path, filename, dst_dir_fd=dir_fd)
            except FileExistsError:
                try:
                    check_fd = os.open(filename, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=dir_fd)
                except OSError as exc:
                    if exc.errno in {errno.ELOOP, errno.ENOTDIR}:
                        raise ValueError(_SYMLINK_REJECT_MESSAGE) from None
                    raise
                with os.fdopen(check_fd, "rb") as stream:
                    info = os.fstat(stream.fileno())
                    if not stat.S_ISREG(info.st_mode):
                        raise ValueError("目标路径不是普通文件，无法写入。") from None
                    if hashlib.file_digest(stream, "sha256").hexdigest() == sha:
                        return True
                    raise ValueError("目标文件已存在且内容不一致。") from None
            except OSError as exc:
                if exc.errno in {errno.ELOOP, errno.ENOTDIR}:
                    raise ValueError(_SYMLINK_REJECT_MESSAGE) from None
                raise
            os.fsync(dir_fd)
        return False
    finally:
        os.close(dir_fd)


def read_artifact_view(jobs, run_id: str, artifact_id: str, *, start: int = 0, length: int = 6000) -> dict:
    """增强读取运行产物：兼容历史 source_url，补充显式提升能力字段，过期明确返 410。"""
    with jobs.sessions() as session:
        requested = require_readable_run(session, session.get(Run, run_id))
        artifact = session.get(RunArtifact, artifact_id)
        if artifact is None:
            raise KeyError("run artifact not found")
        owner = session.get(Run, artifact.run_id)
        if owner is None or not jobs._artifact_allowed(session, owner, requested.root_id, artifact_id):
            raise PermissionError("artifact belongs to another root task")
        is_trial = _is_trial_run(session, requested, owner)
        promoted_url, _, _ = _promoted_source_url(session, artifact)
        if artifact.expired_at is not None:
            if promoted_url:
                return {
                    "source_url": promoted_url,
                    "promoted_source_url": promoted_url,
                    "can_promote_library": False,
                    "can_save_workspace": False,
                }
            raise DetailsExpired(_EXPIRED_READ_MESSAGE)
        if artifact.kind == SCREENSHOT_KIND:
            return {
                "artifact_id": artifact.id,
                "kind": artifact.kind,
                "text": "",
                "start": 0,
                "end": 0,
                "total_length": 0,
                "next_start": None,
                "image_url": f"/api/runs/{artifact.run_id}/artifacts/{artifact.id}/image",
                "can_promote_library": False,
                "can_save_workspace": not is_trial,
                "promoted_source_url": None,
            }
        content = artifact.content
        if not (0 <= start < len(content) or start == 0 and not content) or not 1 <= length <= 12000:
            raise ValueError("invalid artifact range")
        end = min(len(content), start + length)
        return {
            "artifact_id": artifact.id,
            "kind": artifact.kind,
            "text": content[start:end],
            "start": start,
            "end": end,
            "total_length": len(content),
            "next_start": end if end < len(content) else None,
            "can_promote_library": not is_trial,
            "can_save_workspace": not is_trial,
            "promoted_source_url": promoted_url,
        }


def promote_artifact(
    jobs,
    sources,
    run_id: str,
    artifact_id: str,
    *,
    target: str = "library",
    title: str | None = None,
) -> dict:
    """用户显式将 L3 过程产物提升到 L1 材料库或工作区 outputs/saved-artifacts/。"""
    if target not in {"library", "workspace"}:
        raise ValueError("不支持的保存目标。")
    if target == "workspace" and title is not None:
        if any(bad in title for bad in ("/", "\\", "..", "\x00")):
            raise ValueError("文件名不能包含路径分隔符或上级目录引用。")

    if target == "library":
        with jobs.sessions.begin() as session:
            lock_control(session)
            requested = require_readable_run(session, session.get(Run, run_id))
            artifact = session.get(RunArtifact, artifact_id)
            if artifact is None:
                raise KeyError("run artifact not found")
            owner = session.get(Run, artifact.run_id)
            if owner is None or not jobs._artifact_allowed(session, owner, requested.root_id, artifact_id):
                raise PermissionError("artifact belongs to another root task")
            if _is_trial_run(session, requested, owner):
                raise ValueError(_TRIAL_PROMOTE_MESSAGE)
            if artifact.kind == SCREENSHOT_KIND:
                raise ValueError("浏览器截图请保存到工作区，材料库仅支持文本类运行产物。")
            promoted_url, existing_source, existing_version = _promoted_source_url(session, artifact)
            if promoted_url and existing_source is not None and existing_version is not None:
                # 兜底确保旧版已提升记录在 L1 library 存在挂载。
                if existing_source.trial_conversation_id is None:
                    claim_source(session, existing_source.id)
                return {
                    "target": "library",
                    "source_id": existing_source.id,
                    "version_id": existing_version.id,
                    "source_url": promoted_url,
                    "already_promoted": True,
                }
            if artifact.expired_at is not None:
                raise DetailsExpired(_EXPIRED_READ_MESSAGE)
            content = artifact.content
            if not content.strip():
                raise ValueError("运行产物正文为空，无法保存到材料库。")
            resolved_title = (
                title.strip()
                if title and title.strip()
                else f"运行产物 · {(owner.task or '任务结果').strip()[:120]}"
            )[:500]
            base_origin = f"run-artifact:{artifact.id}"
            # 若原提升来源正处于软删窗口期，分配独立 origin 重建新材料，避免碰撞软删行。
            deleting_conflict = session.scalar(
                select(Source.id).where(
                    Source.identity_key == f"text:{base_origin}",
                    Source.deleted_at.is_not(None),
                )
            )
            origin = f"{base_origin}:{new_id()[:8]}" if deleting_conflict else base_origin
            imported = sources.import_text(
                resolved_title,
                content,
                kind="text",
                origin=origin,
                mime_type="text/plain",
                parser="run-artifact-v1",
                body_format="text",
                session=session,
            )
            artifact.promoted_version_id = imported["version_id"]
            session.flush()
            return {
                "target": "library",
                "source_id": imported["id"],
                "version_id": imported["version_id"],
                "source_url": f"/sources/{imported['id']}?version={imported['version_id']}",
                "already_promoted": False,
            }

    # target == "workspace"：遵循 workspace_lock -> lock_control 固定锁序。
    with workspace_lock(jobs.sessions), jobs.sessions.begin() as session:
        lock_control(session)
        requested = require_readable_run(session, session.get(Run, run_id))
        artifact = session.get(RunArtifact, artifact_id)
        if artifact is None:
            raise KeyError("run artifact not found")
        owner = session.get(Run, artifact.run_id)
        if owner is None or not jobs._artifact_allowed(session, owner, requested.root_id, artifact_id):
            raise PermissionError("artifact belongs to another root task")
        if _is_trial_run(session, requested, owner):
            raise ValueError(_TRIAL_PROMOTE_MESSAGE)
        if artifact.expired_at is not None:
            raise DetailsExpired(_EXPIRED_READ_MESSAGE)
        store = session.info.get("file_store")
        if store is None:
            raise ValueError("当前未配置工作区目录，无法保存到工作区。")
        if artifact.kind == SCREENSHOT_KIND:
            meta = screenshot_metadata(artifact)
            raw_bytes = screenshot_bytes(store, artifact)
            ext = "png"
            default_name = meta.get("title") or "screenshot"
            fallback = "screenshot"
        else:
            raw_bytes = artifact.content.encode("utf-8")
            ext = "txt"
            default_name = owner.task or artifact.kind or "artifact"
            fallback = "artifact"
        sha = hashlib.sha256(raw_bytes).hexdigest()
        safe_prefix = _safe_prefix(title if (title and title.strip()) else default_name, fallback=fallback)
        filename = f"{safe_prefix}-{sha[:8]}.{ext}"
        workspace_path = f"outputs/saved-artifacts/{filename}"
        already_exists = _write_saved_artifact(store, filename, raw_bytes, sha)
        return {
            "target": "workspace",
            "workspace_path": workspace_path,
            "viewer_url": f"/workspace?path={quote(workspace_path, safe='/')}",
            "already_exists": already_exists,
        }
