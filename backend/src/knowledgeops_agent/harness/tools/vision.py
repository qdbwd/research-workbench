"""按当前运行的可信归属查图。工具状态和事件都不携带图像字节。"""

import hashlib
import json
from typing import Any
from urllib.parse import quote

from langchain.tools import ToolRuntime, tool
from langchain_core.messages import ToolMessage
from pydantic import BaseModel, ConfigDict, Field, model_validator
from sqlalchemy import select

from knowledgeops_agent.app.lifecycle.access import require_conversation, require_readable_run
from knowledgeops_agent.harness.browser.capture import SCREENSHOT_KIND, screenshot_metadata
from knowledgeops_agent.harness.models.vision import decode, estimate_image_tokens, read_image
from knowledgeops_agent.harness.sandbox.tools import _root, workspace_file
from knowledgeops_agent.persistence import models as db


class ImageInput(BaseModel):
    model_config = ConfigDict(extra="forbid", arbitrary_types_allowed=True)
    runtime: ToolRuntime[Any] = Field(default=None, exclude=True)
    workspace_path: str | None = Field(default=None, min_length=1, max_length=2000)
    experiment_attempt_id: str | None = Field(default=None, min_length=1, max_length=36)
    artifact_name: str | None = Field(default=None, min_length=1, max_length=255)
    browser_artifact_id: str | None = Field(default=None, min_length=1, max_length=36)

    @model_validator(mode="after")
    def single_source(self):
        if (
            bool(self.artifact_name) != bool(self.experiment_attempt_id)
            or sum(
                map(
                    bool,
                    (self.workspace_path, self.experiment_attempt_id, self.browser_artifact_id),
                )
            )
            != 1
        ):
            raise ValueError("请指定且仅指定一个完整的图片来源")
        return self


def _managed(context, attempt, name, shot):
    """只在读事务内核对来源和不可变指针，退出后才解码图片。"""
    with context.jobs.sessions() as s:
        root = require_readable_run(s, s.get(db.Run, context.root_id))
        require_conversation(s, root.conversation_id)
        store = s.info["file_store"]
        if shot:
            row = s.get(db.RunArtifact, shot)
            if not row or row.kind != SCREENSHOT_KIND or row.expired_at:
                raise KeyError
            owner = require_readable_run(s, s.get(db.Run, row.run_id))
            if owner.conversation_id != root.conversation_id:
                raise PermissionError
            entry = screenshot_metadata(row)
            return (
                store.root,
                entry,
                "browser_screenshot",
                "screenshot.png",
                f"/api/runs/{row.run_id}/artifacts/{shot}/image",
            )

        research = root.input_data.get("research") or {}
        tid, bid = research.get("task_id"), research.get("branch_id")
        if not tid or not bid:
            raise PermissionError
        # 当前运行快照、活跃会话和实验必须同时指向同一条仍可用的分支。
        exp, branch = db.ResearchExperiment, db.ResearchBranch
        task, link = db.ResearchTask, db.ResearchBranchConversation
        row = s.scalar(
            select(exp)
            .join(branch, branch.id == exp.branch_id)
            .join(task, task.id == branch.task_id)
            .join(link, link.branch_id == branch.id)
            .where(
                exp.id == attempt,
                branch.id == bid,
                branch.archived_at.is_(None),
                task.id == tid,
                task.deleted_at.is_(None),
                link.research_task_id == tid,
                link.conversation_id == root.conversation_id,
                link.status == "active",
            )
        )
        if not row:
            raise PermissionError
        entry = next((a for a in row.artifacts or [] if a["name"] == name), None)
        if (
            not entry
            or entry.get("mime_type") != "image/png"
            or entry["storage_key"]
            != f"research/experiments/{row.series_id}/runs/{row.id}/{entry['sha256']}.png"
        ):
            raise KeyError
        return (
            store.root,
            entry,
            "experiment_artifact",
            name,
            f"/api/research-tasks/{tid}/experiments/{attempt}/artifacts/{quote(name, safe='')}",
        )


@tool(args_schema=ImageInput)
def inspect_image(
    runtime: ToolRuntime[Any],
    workspace_path: str | None = None,
    experiment_attempt_id: str | None = None,
    artifact_name: str | None = None,
    browser_artifact_id: str | None = None,
):
    """查看图片。三选一：work/ 或 outputs/ 相对路径、当前任务实验尝试 ID 与产物名、本会话浏览器截图 ID。"""
    ctx = runtime.context
    if not getattr(getattr(ctx.gateway, "capacity", None), "supports_vision", False):
        return {
            "status": "unsupported",
            "error_code": "vision_not_supported",
            "message": "当前模型不支持图像理解，无法查看图片画面。请诚实告知用户并建议切换支持看图的模型，切勿猜测画面内容。",
        }
    try:
        ctx.jobs.guard(ctx.run_id, worker_id=ctx.worker_id)
        if ctx.root_id != ctx.run_id:
            raise PermissionError
        if workspace_path:
            if "//" in workspace_path or ".." in workspace_path.split("/"):
                raise PermissionError
            key = workspace_path.removeprefix("/")
            if not key.startswith(("work/", "outputs/")):
                raise PermissionError
            root = _root(ctx)
            name = workspace_file(root, key, delivery=True).name
            data = read_image(root, key)
            source = "workspace_file"
            url = "/api/workspace/download?path=" + quote(key)
            digest = hashlib.sha256(data).hexdigest()
        else:
            root, entry, source, name, url = _managed(
                ctx, experiment_attempt_id, artifact_name, browser_artifact_id
            )
            key, digest = entry["storage_key"], entry["sha256"]
            data = read_image(root, key, digest)
            if len(data) != entry["bytes"]:
                raise ValueError
        fmt, image = decode(data)
        if not workspace_path and fmt != "PNG":
            raise ValueError
        fields = dict(
            source_kind=source,
            filename=name,
            width=image.width,
            height=image.height,
            bytes_size=len(data),
        )
        receipt = json.dumps(
            dict(
                status="ok",
                **fields,
                preview_url=url,
                note="图片画面已加载到本步视觉观察中，请结合画面客观回答。",
            ),
            ensure_ascii=False,
            separators=(",", ":"),
        )
        if len(receipt.encode()) >= 4096:
            raise ValueError
        ref = dict(
            type="image_ref",
            ref_id=browser_artifact_id or experiment_attempt_id or key,
            storage_key=key,
            sha256=digest,
            mime_type="image/" + fmt.lower(),
            **fields,
            estimated_vision_tokens=estimate_image_tokens(*image.size),
        )
        return ToolMessage(
            content=receipt,
            tool_call_id=runtime.tool_call_id,
            additional_kwargs={"vision_image_refs": [ref]},
        )
    except (KeyError, ValueError, OSError):
        return {
            "status": "error",
            "error_code": "image_unavailable",
            "message": "图片不可用、超限或不在本次运行的允许范围内。",
        }
