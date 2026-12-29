"""PostgreSQL 持久任务记录与运行控制，投递由 Celery/Redis 完成。

API 只入队和读取，worker 在进程级租约保护下领取任务。状态、事件和用户
消息使用同一数据库事务；程序重启不会自动重做收费操作。模型请求额度另由
ModelLedger 执行，这里负责工具/搜索/活跃时间及取消信号。
"""

from __future__ import annotations

import hashlib
from collections.abc import Callable
from contextlib import nullcontext
from datetime import datetime
from functools import cached_property
from threading import Lock
from typing import TYPE_CHECKING, Literal, cast

from pydantic import BaseModel, Field
from sqlalchemy import Table, and_, delete, func, or_, select, text
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.orm import aliased, object_session

from knowledgeops_agent.app.conversations import (
    conversation_summary,
    directory_order,
    fingerprint,
    has_visible_history,
    message_view,
    ordered_messages,
    touch_messages,
)
from knowledgeops_agent.app.lifecycle.access import (
    DetailsExpired,
    require_conversation,
    require_readable_run,
    require_writable_run,
    visible_runs,
)
from knowledgeops_agent.app.runs.control import lock_control
from knowledgeops_agent.app.runs.queue_order import (
    GUIDED_RESUME_GENERATION,
    ORDINARY_QUEUE_PRIORITY,
    advance_wait_generation,
    queue_priority,
    resume_markers,
)
from knowledgeops_agent.core.config import Settings
from knowledgeops_agent.core.pagination import page_rows
from knowledgeops_agent.harness.sandbox.receipts import invalidate_prepared_files
from knowledgeops_agent.persistence.models import (
    ChangeSet,
    ChatMessage,
    ContinuationSnapshot,
    Conversation,
    MessageDelivery,
    Run,
    RunArtifact,
    RunControl,
    RunDispatch,
    RunEvent,
    RunResourceSnapshot,
    TaskGrant,
    new_id,
    utcnow,
)

if TYPE_CHECKING:
    from knowledgeops_agent.app.runs.events import RedisEventBridge

TERMINAL = {"completed", "cancelled", "failed", "budget_exhausted", "interrupted"}


class ResumeBlocked(ValueError):
    """运行暂时不能恢复，保留暂停位置。"""

class ResumeRejected(ValueError):
    """旧格式、绑定或额度已无法继续。"""

class RunStopped(RuntimeError):
    """确定性控制信号；worker 保存部分结果，不让模型自行撤销停止。"""


class SteeringPending(RunStopped):
    """新引导尚未在模型安全点应用，所有新的业务写入先暂停。"""


class RunPaused(RunStopped):
    """响应继续接收，独立图节点/新操作边界收到此信号后保存可接续暂停。"""


class Budgets(BaseModel):
    model_requests: int = Field(default=40, ge=1, le=600)
    tool_calls: int = Field(default=80, ge=1, le=2000)
    searches: int = Field(default=20, ge=0, le=200)
    active_seconds: int = Field(default=1200, ge=1, le=7200)


class RunService:
    """持有连接工厂，单次方法持有短事务，不把数据库锁跨越模型调用。"""

    def __init__(
        self,
        sessions,
        *,
        now: Callable[[], datetime] = utcnow,
        event_bridge: RedisEventBridge | None = None,
        mcp_session_options: dict | None = None,
        max_active_roots: int = 3,
        max_active_research: int = 1,
    ):
        self.vision_enabled = lambda: False
        from knowledgeops_agent.harness.mcp.registry import MCPRegistry
        from knowledgeops_agent.harness.mcp.sessions import MCPSessionManager

        self.sessions = sessions
        self.browser_config = Settings(_env_file=None, browser_enabled=False)
        self._browser_sessions = None
        self._browser_sessions_lock = Lock()
        self.now = now
        self.event_bridge = event_bridge
        self.max_active_roots = max_active_roots
        self.max_active_research = max_active_research
        self.progress = {}
        self._progress_lock = Lock()
        self.live_check: Callable[[], None] | None = None
        # 只创建惰性管理器；API 或未启用 MCP 的 worker 不会因此启动连接/线程。
        def valid_scope(scope, binding):
            from knowledgeops_agent.app.lifecycle.access import mcp_scope_active

            with sessions() as session:
                if not mcp_scope_active(session, scope):
                    return False
            return MCPRegistry(sessions).is_binding_active(binding)

        self.mcp_sessions = MCPSessionManager(
            is_valid=valid_scope,
            **(mcp_session_options or {}),
        )

    @property
    def browser_sessions(self):
        """同一 worker 首次并发调用也只装配一套根 Run 会话管理器。"""
        from knowledgeops_agent.harness.browser.session import BrowserSessionManager

        def is_live(root_id):
            with self.sessions() as session:
                run = session.get(Run, root_id)
                return run is not None and run.status == "running" and not run.cancel_requested

        with self._browser_sessions_lock:
            if self._browser_sessions is None:
                self._browser_sessions = BrowserSessionManager(self.browser_config, self.sessions, is_live=is_live)
            return self._browser_sessions

    @cached_property
    def adapters(self):
        from knowledgeops_agent.app.services import feature_adapters

        return feature_adapters()

    def close_browser_session(self, root_id: str) -> None:
        if manager := self._browser_sessions:
            manager.close_run(root_id)

    def close_browser_sessions(self) -> None:
        if manager := self._browser_sessions:
            manager.close()

    def close_mcp_sessions(self) -> None:
        """由应用生命周期调用；关闭活动连接不清除调用回执和对话历史。"""
        self.mcp_sessions.close()

    def close_conversation_mcp(self, conversation_id: str) -> None:
        """本进程即时释放；其他worker的池通过同一PG有效性检查关闭自己的连接。"""
        with self.sessions() as session:
            roots = select(Run.id).where(Run.conversation_id == conversation_id, Run.parent_id.is_(None))
            children = list(session.scalars(select(Run.id).where(Run.parent_id.in_(roots))))
        self.mcp_sessions.close_scope(f"conversation:{conversation_id}:main")
        for child in children:
            self.mcp_sessions.close_scope(f"conversation:{conversation_id}:child:{child}")

    def _assert_live(self) -> None:
        if self.live_check:
            try:
                self.live_check()
            except RuntimeError:
                raise RunStopped("worker lease lost") from None

    def _locked(self, session, run_id: str) -> Run:
        from knowledgeops_agent.app.runs.control import lock_control

        lock_control(session)
        # 同一 Session 可能已经无锁读取过这行。拿到锁后必须刷新 identity map，
        # 否则 SQLAlchemy 仍会返回旧计数/序号，覆盖并发工具刚提交的更新。
        run = session.scalar(
            select(Run)
            .where(Run.id == run_id)
            .with_for_update()
            .execution_options(populate_existing=True)
        )
        return require_writable_run(session, run)

    def _event(self, session, run: Run, kind: str, data: dict, *, projection_data: dict | None = None,
               before_projection: Callable[[], None] | None = None) -> None:
        # 调用者已持有运行行锁；序号分配和事件插入不可分离。
        require_writable_run(session, run)
        from knowledgeops_agent.app.activity import record_result

        record_result(session, run, kind, self.now())
        run.event_sequence += 1
        row = RunEvent(
            run_id=run.id,
            sequence=run.event_sequence,
            kind=kind,
            data=data,
            created_at=self.now(),
        )
        session.add(row)
        self.note_progress(run.id)
        if run.parent_id:
            self.note_progress(run.root_id)
        if self.event_bridge:
            self.event_bridge.stage(session, row)
        if before_projection:
            before_projection()
        if run.conversation_id and run.parent_id is None and run.kind != "evolution_review":
            from knowledgeops_agent.app.runs.conversation_events import stage_run_projection

            projection = row if projection_data is None else RunEvent(
                run_id=row.run_id, sequence=row.sequence, kind=row.kind,
                data=projection_data, created_at=row.created_at,
            )
            stage_run_projection(session, run, projection, self.event_bridge)

    def _active_ms(self, run: Run, *, until: datetime | None = None) -> int:
        elapsed = (
            0
            if run.active_since is None
            else max(0, int(((until or self.now()) - run.active_since).total_seconds() * 1000))
        )
        return run.active_ms + elapsed

    def _pause_clock(self, run: Run, *, until: datetime | None = None) -> None:
        run.active_ms = self._active_ms(run, until=until)
        run.active_since = None

    def _view(self, run: Run) -> dict:
        session = object_session(run)
        if session is not None:
            require_readable_run(session, run)
        control = session.get(RunControl, run.id) if session is not None else None
        child_count = session.scalar(select(func.count()).select_from(Run).where(
            Run.parent_id == run.id,
        )) if session is not None and run.parent_id is None else 0
        return self._view_fields(run, control, child_count)

    def _view_fields(self, run, control, child_count):
        return {
            "id": run.id,
            "root_id": run.root_id,
            "parent_id": run.parent_id,
            "conversation_id": run.conversation_id,
            "learning_task_id": run.learning_task_id,
            "learning_unit_id": run.learning_unit_id,
            "origin": run.origin,
            "checkpoint_id": run.checkpoint_id,
            "generation": run.generation,
            "format_version": run.format_version,
            "conversation_sequence": run.conversation_sequence,
            "execution_sequence": run.execution_sequence,
            "continuation_snapshot_id": run.continuation_snapshot_id,
            "authority_epoch": run.authority_epoch,
            "applied_authority_epoch": run.applied_authority_epoch,
            "kind": run.kind,
            "task": run.task,
            "input": run.input_data,
            "budgets": run.budgets,
            "status": run.status,
            "lifecycle_state": run.lifecycle_state,
            "user_deleted_at": run.user_deleted_at.isoformat() if run.user_deleted_at else None,
            "details_available": run.lifecycle_state == "active",
            "details_expires_at": run.details_expires_at.isoformat() if run.details_expires_at else None,
            "details_summary": run.details_summary,
            "resumable": run.kind != "evolution_review" and run.lifecycle_state == "active" and run.parent_id is None
            and run.outcome.get("kind") not in {"guidance", "withdrawn"}
            and run.status in {"failed", "cancelled", "interrupted", "budget_exhausted", "paused"},
            "outcome": run.outcome,
            "stop_reason": run.stop_reason,
            "cancel_requested": run.cancel_requested,
            "pause_requested": bool(control and control.pause_requested),
            "question_count": len(control.wait_spec.get("question_ids", [])) if control else 0,
            "child_count": child_count,
            "tool_calls": run.tool_calls,
            "searches": run.searches,
            "active_ms": self._active_ms(run),
            "created_at": run.created_at.isoformat(),
            "finished_at": run.finished_at.isoformat() if run.finished_at else None,
            "last_event": run.event_sequence,
        }

    def create_conversation(self, title: str = "新对话", *, request_key: str | None = None,
                            project_id: str | None = None) -> dict:
        title = title.strip()[:300] or "新对话"
        if request_key is not None and not 1 <= len(request_key) <= 200:
            raise ValueError("invalid conversation creation key")
        payload = [title, project_id] if project_id else title
        creation_hash = fingerprint(payload) if request_key else None
        with self.sessions.begin() as session:
            from knowledgeops_agent.app.runs.control import lock_control
            from knowledgeops_agent.persistence.models import ConversationProject

            lock_control(session)
            if request_key:
                prior = session.scalar(select(Conversation).where(Conversation.creation_key == request_key))
                if prior:
                    require_conversation(session, prior.id)
                    if prior.creation_fingerprint != creation_hash:
                        raise ValueError("idempotency key belongs to a different creation request")
                    return {"id": prior.id, "title": prior.title}
            row = Conversation(title=title, creation_key=request_key,
                               creation_fingerprint=creation_hash, created_at=self.now(),
                               project_id=project_id if project_id and session.get(ConversationProject, project_id) else None)
            session.add(row)
            session.flush()
            return {"id": row.id, "title": row.title}

    def creation_receipt(self, request_key: str) -> dict:
        with self.sessions() as session:
            row = session.scalar(select(Conversation).where(Conversation.creation_key == request_key))
            if row is None:
                return {"state": "not_accepted"}
            return {"state": "accepted" if row.deletion_state == "active" else "deleted", "conversation_id": row.id}

    def _message_limits(self, budgets, fields, deep_search, *, research=False, prior=None):
        limits = Budgets.model_validate(budgets or {}).model_dump()
        if deep_search and "searches" not in fields:
            limits["searches"] = 40
        if research or (prior and (prior.input_data.get("research") or prior.details_summary.get("research_budget"))):
            # 旧默认预算须整组匹配，不能逐字段混用两代默认值吞掉显式限额的变化。
            if prior and prior.budgets == limits:
                return limits
            for key, value in self.adapters.research.default_budgets.items():
                if key not in fields:
                    limits[key] = value
        return limits

    def lookup_submission(self, conversation_id: str, request_key: str, *, body: dict | None = None,
                          explicit_budget_fields: set[str] | None = None) -> dict | None:
        """只读接受事实。已接单重试不能受后来材料撤回、模型档位或设置变化影响。"""
        with self.sessions() as session:
            conversation = require_conversation(session, conversation_id)
            prior = session.scalar(select(Run).where(Run.request_key == request_key))
            if prior is None:
                # 仅在确认属于新消息写入（非既有 request_key 重试）时拒绝已归档会话。
                if body is not None and conversation.archived_at is not None:
                    raise ValueError("会话已归档，请先恢复后再继续对话")
                return None
            if prior.conversation_id != conversation_id:
                raise ValueError("idempotency key belongs to a different conversation")
            if body is not None:
                if prior.submission_fingerprint:
                    matches = prior.submission_fingerprint == fingerprint([conversation_id, body])
                    if not matches and explicit_budget_fields:
                        legacy = {k: v for k, v in body.items() if k != "explicit_budget_fields"}
                        matches = (prior.submission_fingerprint == fingerprint([conversation_id, legacy])
                                   and all(prior.budgets[k] == body["budgets"][k] for k in explicit_budget_fields))
                else:
                    # 升级前没有HTTP摘要的记录沿原幂等合同比较，不补造当时的设置。
                    from knowledgeops_agent.app.lifecycle.idempotency import (
                        normalized_inputs,
                        request_fingerprint,
                    )

                    inputs = {
                        "auxiliary": False,
                        **{name: body[name] for name in ("publication_mode", "knowledge_only", "delegation", "source_ids")},
                    }
                    requested_task = body["content"]
                    if ids := body.get("attachment_ids"):
                        inputs["attachments"] = [{"ref_id": aid} for aid in ids]
                        if not requested_task.strip():
                            requested_task = f"[发送了 {len(ids)} 张图片]"
                    if body.get("learning_task_id") is not None:
                        inputs["learning_task_id"] = body["learning_task_id"]
                    if body.get("knowledge_mode"):
                        inputs["knowledge_mode"] = True
                    if body.get("browser_mode") is not None:
                        inputs["browser_mode"] = body["browser_mode"]
                    if body.get("rag_scope", "auto") != "auto":
                        inputs.update(rag_scope=body["rag_scope"], collection_ids=body["collection_ids"])
                    if body.get("deep_search"):
                        inputs["deep_search"] = True
                    if body.get("search_focus") is not None:
                        inputs["search_focus"] = body["search_focus"]
                    old_inputs = normalized_inputs(prior.input_data)
                    requested = prior.details_summary.get("requested_reasoning", "default") if prior.input_fingerprint else old_inputs["reasoning"]
                    inputs["reasoning"] = body.get("reasoning_effort") or requested
                    expected = prior.input_fingerprint or request_fingerprint(conversation_id, prior.task, old_inputs, prior.budgets)
                    fields = set(body["budgets"]) if explicit_budget_fields is None else explicit_budget_fields
                    limits = self._message_limits(body["budgets"], fields, body.get("deep_search"), prior=prior)
                    matches = expected == request_fingerprint(conversation_id, requested_task, inputs, limits)
                if not matches:
                    raise ValueError("idempotency key belongs to a different request")
            return self._view(prior)

    def conversations(self, *, include_archived: bool = False) -> list[dict]:
        with self.sessions() as session:
            query = select(Conversation).where(Conversation.deletion_state == "active")
            # 默认目录隐藏待提交空壳。直达会话时可显式加载管理信息，包括准备中的会话。
            if not include_archived:
                query = query.where(Conversation.archived_at.is_(None), has_visible_history())
            rows = session.scalars(query.order_by(*directory_order()))
            return [
                {**conversation_summary(row),
                 "selected_learning_task_id": row.selected_learning_task_id}
                for row in rows
            ]

    def messages(self, conversation_id: str) -> list[dict]:
        with self.sessions() as session:
            require_conversation(session, conversation_id)
            query, order = ordered_messages(conversation_id)
            return [message_view(row) for row in session.scalars(query.order_by(*order))]

    def messages_for_run(self, run_id: str) -> list[dict]:
        """为模型和对话快照组织截至本任务的完整轮次。

        用户可在 A 执行时提交 B。A 的答案会晚于 B 的用户消息落库，不能
        按该消息的时间截断。先按用户消息确定轮次，再带上先前轮次已经
        保存的回复；当前轮次只包含用户任务，未来轮次和子研究均不进入。
        原消息与时间戳不修改，图恢复仍以自己的检查点为准。
        """
        run = self.get_run(run_id)
        if run["parent_id"] or not run["conversation_id"]:
            raise ValueError("conversation context requires a root conversation task")
        query, order = ordered_messages(run["conversation_id"], transcript=True)
        query = query.add_columns(MessageDelivery.target_root_id).where(or_(
            Run.execution_sequence.is_not(None), Run.id == run_id, MessageDelivery.target_root_id.is_not(None),
        ))
        from knowledgeops_agent.app.attachments import image_ref

        with self.sessions() as session:
            grouped: dict[str, list[dict]] = {}
            for row, target_id in session.execute(query.order_by(*order)):
                effective_id = target_id or row.run_id
                if effective_id == run_id and row.role != "user":
                    continue
                item = message_view(row)
                if row.attachments:
                    item["image_refs"] = [image_ref(a) for a in row.attachments]
                grouped.setdefault(effective_id, []).append(item)
        result: list[dict] = []
        for effective_id, rows in grouped.items():
            result.extend(rows)
            if effective_id == run_id:
                return result
        raise ValueError("task has no user message in this conversation")

    def protocol_message(self, message_id: str):
        """仅供模型历史组装；公开messages接口始终不包含供应商附属协议。"""
        from knowledgeops_agent.app.lifecycle.continuity import restore_message

        with self.sessions() as session:
            message = session.get(ChatMessage, message_id)
            if message is None:
                raise KeyError("message not found")
            require_conversation(session, message.conversation_id)
            return restore_message(message.content, message.protocol_payload) if message.protocol_payload else None

    def enqueue(
        self,
        conversation_id: str,
        task: str,
        *,
        request_key: str,
        publication_mode: Literal["ask", "preview", "direct"] = "ask",
        knowledge_only: bool = False,
        knowledge_mode: bool = False,
        delegation: bool = True,
        reasoning: dict | None = None,
        inherit_reasoning: bool = False,
        expected_runtime_revision: int | None = None,
        source_ids: list[str] | None = None,
        budgets: dict | None = None,
        learning_task_id: str | None = None,
        submission_fingerprint: str | None = None,
        browser_mode: Literal["launch", "attach"] | None = None,
        rag_scope: Literal["auto", "all", "collections"] = "auto",
        collection_ids: list[str] | None = None,
        deep_search: bool = False,
        search_focus: Literal["general", "docs", "academic", "code"] | None = None,
        explicit_budget_fields: set[str] | None = None,
        replace_paused_run_id: str | None = None,
        replace_paused_generation: int | None = None,
        attachment_ids: list[str] | None = None,
        session=None,
        before_queued_projection: Callable[[dict], None] | None = None,
    ) -> dict:
        """可信用户入口原子保存消息和任务；重复请求必须具有相同内容与选项。"""
        from knowledgeops_agent.app.attachments import AttachmentConflict, bind, image_ref, resolve

        attachment_ids = list(dict.fromkeys(attachment_ids or ()))
        if len(attachment_ids) > 5:
            raise ValueError("单条消息最多 5 张图片")
        content = task if task.strip() else ""
        if attachment_ids and not content:
            task = f"[发送了 {len(attachment_ids)} 张图片]"
        if not task.strip() or len(task) > 100000 or not 1 <= len(request_key) <= 200:
            raise ValueError("nonempty task and valid request key are required")
        if publication_mode not in {"ask", "preview", "direct"}:
            raise ValueError("invalid publication mode")
        if deep_search and knowledge_only:
            raise ValueError("仅使用知识库模式下禁止开启深度搜索")
        if search_focus is not None and search_focus not in {"general", "docs", "academic", "code"}:
            raise ValueError("无效的搜索来源偏好（search_focus）")
        if (replace_paused_run_id is None) != (replace_paused_generation is None):
            raise ValueError("替换暂停运行需要同时指定运行和代次")
        fields = set(budgets or {}) if explicit_budget_fields is None else explicit_budget_fields
        limits = self._message_limits(budgets, fields, deep_search)
        inputs: dict = {
            "publication_mode": publication_mode,
            "knowledge_only": knowledge_only,
            "delegation": delegation,
            "source_ids": source_ids or [],
        }
        collection_ids = list(dict.fromkeys(collection_ids or []))
        if knowledge_mode:
            inputs["knowledge_mode"] = True
        if deep_search:
            inputs["deep_search"] = True
        if search_focus is not None:
            inputs["search_focus"] = search_focus
        if rag_scope == "auto" and collection_ids:
            rag_scope = "collections"
        if rag_scope not in {"auto", "all", "collections"} or len(collection_ids) > 10:
            raise ValueError("无效的知识库挂载范围")
        if rag_scope == "collections" and not collection_ids:
            raise ValueError("按知识集检索至少需要选择一个知识集")
        if rag_scope != "auto":
            inputs.update(rag_scope=rag_scope, collection_ids=collection_ids)
        if browser_mode is not None:
            if browser_mode not in {"launch", "attach"}:
                raise ValueError("invalid browser mode")
            inputs["browser_mode_requested"] = browser_mode
        if learning_task_id is not None:
            inputs["learning_task_id"] = learning_task_id
        if reasoning is not None:
            inputs["reasoning"] = reasoning
        if replace_paused_run_id is not None:
            inputs["replaces_paused"] = {"id": replace_paused_run_id, "generation": replace_paused_generation}
        with (self.sessions.begin() if session is None else nullcontext(session)) as session:
            # 同会话重试串行化；跨会话相同 key 被唯一约束拒绝。
            from knowledgeops_agent.app.runs.control import lock_control

            lock_control(session)
            conversation = session.scalar(
                select(Conversation).where(Conversation.id == conversation_id).with_for_update()
            )
            if conversation is None or conversation.deletion_state != "active":
                raise KeyError("conversation not found")
            prior = session.scalar(select(Run).where(Run.request_key == request_key))
            if prior:
                if submission_fingerprint and prior.submission_fingerprint:
                    if prior.conversation_id != conversation_id or prior.submission_fingerprint != submission_fingerprint:
                        raise ValueError("idempotency key belongs to a different request")
                    return self._view(prior)
                if attachment_ids:
                    inputs["attachments"] = [{"ref_id": aid} for aid in attachment_ids]
                limits = self._message_limits(budgets, fields, deep_search, prior=prior)
                if prior.input_fingerprint:
                    from knowledgeops_agent.app.lifecycle.idempotency import (
                        normalized_inputs,
                        request_fingerprint,
                    )

                    comparison = normalized_inputs(inputs)
                    if inherit_reasoning:
                        comparison["reasoning"] = prior.details_summary.get("requested_reasoning", "default")
                    if prior.input_fingerprint != request_fingerprint(conversation_id, task, comparison, limits):
                        raise ValueError("idempotency key belongs to a different request")
                    return self._view(prior)
                # 历史任务可能带有已下线的 auxiliary=False 字段；仅规范化比较，不回写历史输入。
                prior_inputs = {"auxiliary": False, **prior.input_data}
                comparison_inputs = {"auxiliary": False, **inputs}
                if "attachments" in prior_inputs:
                    prior_inputs["attachments"] = [{"ref_id": a["ref_id"]} for a in prior_inputs["attachments"]]
                prior_inputs.pop("runtime_settings", None)
                prior_inputs.pop("research", None)
                prior_inputs.pop("research_next", None)
                prior_inputs.pop("browser_mode", None)
                # 相同用户请求重试返回最初冻结的选择；元数据刷新不能改写原运行。
                for value in (prior_inputs, comparison_inputs):
                    value["reasoning"] = value.get("reasoning", {}).get("requested", "default")
                if inherit_reasoning:
                    comparison_inputs["reasoning"] = prior_inputs["reasoning"]
                if (prior.conversation_id, prior.task, prior_inputs, prior.budgets) != (
                    conversation_id,
                    task,
                    comparison_inputs,
                    limits,
                ):
                    raise ValueError("idempotency key belongs to a different request")
                return self._view(prior)
            self.adapters.research.require_writable_conversation(session, conversation_id)
            attachments = []
            if attachment_ids:
                if not self.vision_enabled():
                    raise AttachmentConflict("vision_not_supported")
                attachments = resolve(session, conversation, attachment_ids)
                inputs["attachments"] = [image_ref(row) for row in attachments]
            # 确认属于新消息写入后，再在与归档共用的控制锁内校验是否已归档。
            if conversation.archived_at is not None:
                raise ValueError("会话已归档，请先恢复后再继续对话")
            if (
                expected_runtime_revision is not None
                and conversation.runtime_revision != expected_runtime_revision
            ):
                raise ValueError("会话运行设置已变化，请刷新后重试")
            if collection_ids:
                from knowledgeops_agent.persistence.models import RagCollection

                if any(session.get(RagCollection, identity) is None for identity in collection_ids):
                    raise KeyError("未找到知识集")
            from knowledgeops_agent.harness.permissions.settings import runtime_inputs

            inputs = {**runtime_inputs(session, conversation), **inputs}
            selected_task_id = learning_task_id or conversation.selected_learning_task_id
            if learning_task_id is None:
                if research := self.adapters.research.admit(session, conversation_id):
                    limits = self._message_limits(budgets, fields, deep_search, research=True)
                    inputs["research"] = research
                    selected_task_id = None
            if selected_task_id:
                from knowledgeops_agent.persistence.models import LearningTask

                selected_task = session.get(LearningTask, selected_task_id)
                if selected_task is None or selected_task.conversation_id != conversation_id:
                    raise ValueError("学习任务不属于当前会话")
            if self.browser_config.browser_enabled or browser_mode is not None:
                from knowledgeops_agent.harness.browser.settings import resolve_mode

                inputs["browser_mode"] = resolve_mode(
                    session, self.browser_config, browser_mode,
                    inputs=inputs,
                )
            if replace_paused_run_id is not None:
                paused = self._locked(session, replace_paused_run_id)
                if (paused.conversation_id != conversation_id or paused.parent_id or paused.kind != "agent"
                        or paused.status != "paused" or paused.cancel_requested
                        or paused.generation != replace_paused_generation):
                    raise ValueError("暂停运行已变化，请确认后重发消息")
                # 旧运行终态、新消息及新外盒同事务提交，失败不会单独取消原运行。
                self.cancel(paused.id, session=session)
            run_id = new_id()
            if conversation.user_sequence == 0 and conversation.title in {"新对话", "材料讨论"}:
                conversation.title = task.strip()[:30] or "新对话"
            conversation.user_sequence += 1
            run = Run(
                id=run_id,
                root_id=run_id,
                checkpoint_id=run_id,
                conversation_id=conversation_id,
                learning_task_id=selected_task_id,
                conversation_sequence=conversation.user_sequence,
                request_key=request_key,
                submission_fingerprint=submission_fingerprint,
                task=task,
                input_data=inputs,
                budgets=limits,
                created_at=self.now(),
            )
            session.add(run)
            session.flush()
            from knowledgeops_agent.sources.ownership import claim_source

            for source_id in inputs["source_ids"]:
                claim_source(session, source_id, conversation_id=conversation_id)
            session.add(
                RunDispatch(run_id=run.id, generation=run.generation, next_attempt_at=self.now())
            )
            message = ChatMessage(
                conversation_id=conversation_id,
                run_id=run_id,
                role="user",
                content=content,
                user_sequence=conversation.user_sequence,
                created_at=self.now(),
            )
            session.add(message)
            session.flush()
            if attachments:
                bind(session, message, attachments)
            touch_messages(session, conversation_id, activity_at=message.created_at)
            if publication_mode == "direct" and "research" not in inputs:
                session.add(TaskGrant(root_id=run_id, mode="direct", actor="user"))
            self._event(
                session,
                run,
                "queued",
                {
                    "status": "queued",
                    "publication_context": self._freeze_publication_context(
                        session, message, selected_task_id,
                    ),
                },
                before_projection=(lambda: before_queued_projection(self._view(run))) if before_queued_projection else None,
            )
            return self._view(run)

    def _freeze_publication_context(self, session, message: ChatMessage, learning_task_id: str | None) -> dict:
        snapshot = self.adapters.knowledge.freeze_publication_context(session, message)
        if learning_task_id:
            snapshot["learning_context"] = self.adapters.learning.intent_context(
                session, message.conversation_id, learning_task_id,
            )
        return snapshot

    def publication_context(self, run_id: str) -> dict:
        """仅使用可信消息表和提交时的草稿快照，不从 Agent State/摘要恢复授权。"""
        with self.sessions() as session:
            run = session.get(Run, run_id)
            if run is None or run.parent_id or run.kind != "agent" or run.origin != "human":
                raise PermissionError("publication intent requires a root user task")
            message = session.scalar(
                select(ChatMessage).where(
                    ChatMessage.run_id == run_id,
                    ChatMessage.role == "user",
                    ChatMessage.conversation_id == run.conversation_id,
                    ~select(MessageDelivery.id).where(MessageDelivery.message_id == ChatMessage.id).exists(),
                )
            )
            if message is None or message.content != run.task:
                raise PermissionError("authoritative user message is missing")
            queued = session.scalar(
                select(RunEvent)
                .where(RunEvent.run_id == run_id, RunEvent.kind == "queued")
                .order_by(RunEvent.sequence)
            )
            snapshot = queued.data.get("publication_context", {}) if queued else {}
            if snapshot.get("message", {}).get("id") != message.id:
                # 旧运行没有提交快照时只支持本轮任务选择，绝不猜历史草稿版本。
                return {
                    "message": {"id": message.id, "content": message.content},
                    "candidates": [],
                    "candidates_truncated": False,
                }
            return snapshot

    def publication_intent(self, run_id: str) -> dict | None:
        """按事件种类读取，长运行超过分页上限也能恢复同一个意图结果。"""
        with self.sessions() as session:
            event = session.scalar(
                select(RunEvent)
                .where(RunEvent.run_id == run_id, RunEvent.kind == "publication_intent")
                .order_by(RunEvent.sequence.desc())
                .limit(1)
            )
            return event.data if event else None

    def save_publication_intent(self, run_id: str, worker_id: str, result: dict) -> dict:
        """决策记录和本轮直接保存授权原子写入；重放只读旧决定。"""
        with self.sessions.begin() as session:
            run = self._active_root_guard(session, run_id, worker_id)
            prior = session.scalar(
                select(RunEvent)
                .where(RunEvent.run_id == run_id, RunEvent.kind == "publication_intent")
                .order_by(RunEvent.sequence.desc())
                .limit(1)
            )
            if prior:
                return prior.data
            result = {**result, "authority_epoch": 0}
            if result["mode"] == "direct" and run.authority_epoch == 0:
                session.execute(
                    insert(TaskGrant)
                    .values(root_id=run.id, mode="direct", actor="user")
                    .on_conflict_do_nothing()
                )
            else:
                session.execute(delete(TaskGrant).where(TaskGrant.root_id == run.id))
            self._event(session, run, "publication_intent", result)
            return result

    def suspend_direct_grant(self, run_id: str, worker_id: str) -> None:
        """解释UI direct与当前消息是否冲突前暂挂许可，模型失败也不能留下矛盾授权。"""
        with self.sessions.begin() as session:
            self._active_root_guard(session, run_id, worker_id)
            session.execute(delete(TaskGrant).where(TaskGrant.root_id == run_id))

    def save_publication_result(self, run_id: str, worker_id: str, result: dict) -> dict:
        """保存跨轮发布回执，模型输出无法伪造它；恢复可通过发布幂等回执补写。"""
        with self.sessions.begin() as session:
            run = self._active_root_guard(session, run_id, worker_id)
            if result.get("authority_epoch", 0) < run.applied_authority_epoch:
                return result  # 新引导已应用，旧发布回执不能覆盖其授权决定。
            self._event(session, run, "publication_intent", result)
            return result

    def get_run(self, run_id: str) -> dict:
        with self.sessions() as session:
            row = session.get(Run, run_id)
            if row is None:
                raise KeyError("run not found")
            return self._view(row)

    def enqueue_material(self, inputs: dict, *, request_key: str) -> dict:
        """材料解析走同一持久任务与 outbox，但不创建对话、不调用模型。

        以请求键串行化重复提交；恢复/取消沿用相同状态机。PDF 的原件版本或
        公共网页 URL 由上传接口提供，不能把任意文件路径交给 worker。
        """
        if inputs.get("type") not in {"web", "pdf"} or not 1 <= len(request_key) <= 160:
            raise ValueError("invalid material request")
        key = "material:" + request_key
        with self.sessions.begin() as session:
            from knowledgeops_agent.app.runs.control import lock_control
            from knowledgeops_agent.sources.ownership import resolve_owner

            lock_control(session)
            resolve_owner(session, conversation_id=inputs.get("conversation_id"))
            session.execute(
                text("SELECT pg_advisory_xact_lock(hashtextextended(:key, 0))"), {"key": key}
            )
            prior = session.scalar(select(Run).where(Run.request_key == key))
            if prior:
                from knowledgeops_agent.app.lifecycle.idempotency import request_fingerprint

                matching = prior.input_fingerprint == request_fingerprint(
                    inputs.get("conversation_id"), prior.task, inputs, prior.budgets,
                ) if prior.lifecycle_state != "active" and prior.input_fingerprint else prior.input_data == inputs
                if prior.kind != "material" or not matching:
                    raise ValueError("idempotency key belongs to a different material")
                return self._view(prior)
            run_id = new_id()
            run = Run(
                id=run_id,
                root_id=run_id,
                checkpoint_id=run_id,
                request_key=key,
                kind="material",
                conversation_id=inputs.get("conversation_id"),
                origin="system",
                task="导入网页材料" if inputs["type"] == "web" else "解析 PDF 材料",
                input_data=inputs,
                budgets=Budgets(model_requests=1, tool_calls=1, searches=0).model_dump(),
                created_at=self.now(),
            )
            session.add(run)
            session.flush()
            session.add(
                RunDispatch(run_id=run.id, generation=run.generation, next_attempt_at=self.now())
            )
            self._event(session, run, "queued", {"status": "queued", "kind": "material"})
            return self._view(run)

    def related_changesets(self, run_id: str) -> list[dict]:
        """每轮刷新业务事实，避免模型把旧聊天中的待确认状态当成当前状态。

        只返回当前会话、截至本任务的最近变更集元数据；正文按需读取，不把
        所有历史草稿反复塞入提示词。此视图提供事实，不授予发布权限。
        """
        with self.sessions() as session:
            run = session.get(Run, run_id)
            if run is None:
                raise KeyError("run not found")
            query = select(ChangeSet).join(Run, Run.id == ChangeSet.root_id)
            query = query.where(
                Run.conversation_id == run.conversation_id,
                Run.created_at <= run.created_at,
            )
            return [
                {"id": row.id, "status": row.status, "revision": row.revision}
                for row in session.scalars(query.order_by(ChangeSet.created_at.desc()).limit(20))
            ]

    def list_runs(
        self, *, conversation_id: str | None = None, root_id: str | None = None
    ) -> list[dict]:
        return self.runs_page(conversation_id=conversation_id, root_id=root_id, limit=100)["items"]

    def runs_page(
        self,
        *,
        conversation_id: str | None = None,
        root_id: str | None = None,
        status: str | None = None,
        exclude_kind: str | None = None,
        roots_only: bool = False,
        cursor: str | None = None,
        limit: int = 20,
    ) -> dict:
        """运行列表提供独立的root/状态/类型过滤；当前活动任务不能从最近N条猜测。"""
        # 与单条读取的根运行/会话可见性一致，并在分页前以 SQL 统一过滤。
        root = aliased(Run)
        query = visible_runs(select(Run)).join(root, root.id == Run.root_id).outerjoin(
            Conversation, Conversation.id == root.conversation_id,
        ).where(
            Run.user_deleted_at.is_(None), root.lifecycle_state != "deleted",
            or_(root.conversation_id.is_(None), Conversation.deletion_state == "active"),
        )
        if conversation_id:
            query = query.where(Run.conversation_id == conversation_id)
        if root_id:
            query = query.where(Run.root_id == root_id)
        if roots_only:
            query = query.where(Run.parent_id.is_(None))
        if status:
            query = query.where(Run.status == status)
        if exclude_kind:
            query = query.where(Run.kind != exclude_kind)
        from knowledgeops_agent.app.runs.outputs import output_counts

        with self.sessions() as session:
            rows, next_cursor = page_rows(session, query, Run, cursor=cursor, limit=limit)
            if not rows:
                return {"items": [], "next_cursor": next_cursor}
            controls = {
                row.run_id: row for row in session.scalars(select(RunControl).where(
                    RunControl.run_id.in_([run.id for run in rows]),
                ))
            }
            root_ids = [run.id for run in rows if run.parent_id is None]
            children = {}
            if root_ids:
                children = {
                    parent_id: count for parent_id, count in session.execute(select(Run.parent_id, func.count()).where(
                        Run.parent_id.in_(root_ids),
                    ).group_by(Run.parent_id))
                }
            counts = output_counts(session, rows)
            return {
                "items": [
                    {**self._view_fields(run, controls.get(run.id), children.get(run.id, 0)),
                     "output_counts": counts[run.id]}
                    for run in rows
                ],
                "next_cursor": next_cursor,
            }

    def claim(
        self, worker_id: str, *, run_id: str | None = None, generation: int | None = None
    ) -> dict | None:
        """Celery 消费后原子领取指定运行；重复/旧代次消息不能再次执行。

        控制锁原子保护配额与状态。未传 run_id 时选择当前最早的可领取项。
        """
        self._assert_live()
        with self.sessions.begin() as session:
            lock_control(session)
            active = list(session.scalars(select(Run).where(
                Run.parent_id.is_(None), Run.lifecycle_state == "active",
                Run.status.in_(["running", "waiting_children"]),
            )))
            foreground = [root for root in active if root.kind != "evolution_review"]
            has_room = len(foreground) < self.max_active_roots
            research_room = sum(bool(root.input_data.get("research")) for root in foreground) < self.max_active_research
            rank = queue_priority(Run)
            priority = rank < ORDINARY_QUEUE_PRIORITY
            sibling = aliased(Run)
            sibling_rank = queue_priority(sibling)
            # 过滤后再取首行，避免同一条被暂停会话卡住的队列项挡住其他会话。
            # 显式恢复的目标优先于同会话未执行消息，包括研发整体暂停时留下的其他暂停根。
            blocked = select(sibling.id).where(
                sibling.conversation_id == Run.conversation_id,
                sibling.id != Run.id,
                sibling.parent_id.is_(None),
                sibling.lifecycle_state == "active",
                sibling.kind != "evolution_review",
                or_(
                    sibling.status.in_(["running", "waiting_input", "waiting_children"]),
                    and_(sibling.status == "interrupted",
                         sibling.outcome["kind"].astext.in_(["waiting_approval", "execution_unknown"])),
                    and_(sibling.status == "paused", ~priority),
                    and_(sibling.status == "queued",
                         sibling_rank < ORDINARY_QUEUE_PRIORITY,
                         or_(sibling_rank < rank, and_(sibling_rank == rank,
                             or_(sibling.created_at < Run.created_at,
                                 and_(sibling.created_at == Run.created_at, sibling.id < Run.id))))),
                ),
            ).correlate(Run).exists()
            earlier = select(sibling.id).where(
                sibling.conversation_id == Run.conversation_id,
                sibling.parent_id.is_(None), sibling.status == "queued", sibling.origin == "human",
                sibling.lifecycle_state == "active", sibling.id != Run.id,
                or_(
                    and_(Run.kind == "context_compaction",
                         or_(sibling.created_at < Run.created_at,
                             and_(sibling.created_at == Run.created_at, sibling.id < Run.id))),
                    and_(Run.kind != "context_compaction",
                         or_(Run.conversation_sequence.is_(None),
                             sibling.conversation_sequence < Run.conversation_sequence,
                             and_(sibling.kind == "context_compaction", sibling.created_at <= Run.created_at))),
                ),
            ).correlate(Run).exists()
            query = visible_runs(select(Run)).where(
                Run.status == "queued", Run.lifecycle_state == "active",
                Run.cancel_requested.is_(False),
            )
            foreground_eligible = and_(
                has_room, Run.kind != "evolution_review", Run.parent_id.is_(None),
                or_(research_room, Run.input_data["research"].astext.is_(None)),
                ~blocked, or_(priority, ~earlier),
            )
            can_review = (
                len(active) < self.max_active_roots
                and not any(root.kind == "evolution_review" for root in active)
                and session.scalar(query.where(foreground_eligible).with_only_columns(Run.id).limit(1)) is None
            )
            query = query.where(or_(
                Run.parent_id.is_not(None), foreground_eligible,
                and_(can_review, Run.kind == "evolution_review", Run.parent_id.is_(None)),
            ))
            if run_id is not None:
                if generation is None:
                    raise ValueError("delivery generation is required")
                query = query.where(Run.id == run_id, Run.generation == generation)
            run = session.scalar(
                query.order_by(Run.created_at, Run.id).with_for_update(skip_locked=True).limit(1)
            )
            if run is None:
                return None
            if run.kind in {"agent", "context_compaction"}:
                frozen = session.get(RunResourceSnapshot, run.root_id)
                if frozen is not None and "feature_packs" not in frozen.content:
                    run.status, run.stop_reason = "interrupted", "旧运行资源快照可供查阅。请发送新消息继续。"
                    self._event(session, run, "interrupted", {"reason": run.stop_reason})
                    self.adapters.research.on_agent_stopped(session, run)
                    return None
            if run.parent_id is not None:
                root = self._locked(session, run.root_id)
                try:
                    self._check(root, for_child=True)
                except RunStopped:
                    return None
                active_children = session.scalar(select(func.count()).select_from(Run).where(
                    Run.parent_id == root.id, Run.status == "running",
                ))
                if active_children >= 2:
                    return None
                run.status, run.worker_id = "running", worker_id
                run.active_since = run.heartbeat_at = self.now()
                run.finished_at = None
                from knowledgeops_agent.app.runs.children import sync_group_clock

                sync_group_clock(self, session, root)
                self._event(session, run, "started", {"status": "running"})
                self._event(session, root, "child_started", {"child_id": run.id})
                return self._view(run)
            if run.conversation_id and run.kind != "evolution_review":
                conversation = session.scalar(
                    select(Conversation)
                    .where(Conversation.id == run.conversation_id)
                    .with_for_update()
                )
                if run.origin == "automatic":
                    if run.input_data.get("research"):
                        try:
                            self.adapters.research.on_claim(session, self, run)
                        except RunStopped as exc:
                            run.status, run.stop_reason = "interrupted", str(exc)
                            self._event(session, run, "interrupted", {"reason": run.stop_reason})
                            self.adapters.research.on_agent_stopped(session, run)
                            return None
                    elif not self.adapters.learning.automatic_binding_valid(session, run, conversation):
                        run.status, run.stop_reason = "interrupted", "学习任务未启用，等待用户恢复"
                        return None
                if run.execution_sequence is None:
                    conversation.execution_sequence += 1
                    run.execution_sequence = conversation.execution_sequence
                    touch_messages(session, conversation.id)
                if not run.continuation_bound:
                    run.continuation_snapshot_id = conversation.latest_snapshot_id
                    run.continuation_bound = True
            run.status, run.worker_id = "running", worker_id
            if run.active_since is None:
                run.active_since = self.now()
            run.heartbeat_at = self.now()
            run.finished_at = None
            self.adapters.learning.on_claim(session, run)
            self.adapters.evolution.on_claim(session, run, self.now())
            self._event(session, run, "started", {"status": "running"})
            return self._view(run)

    def heartbeat(self, run_id: str, worker_id: str) -> None:
        with self.sessions.begin() as session:
            run = self._locked(session, run_id)
            if run.worker_id != worker_id:
                raise PermissionError("worker owner does not match")
            if run.status == "running":
                run.heartbeat_at = self.now()
                if run.parent_id:
                    root = self._locked(session, run.root_id)
                    root.heartbeat_at = self.now()

    def watch_progress(self, run_id: str, watchdog) -> None:
        with self._progress_lock:
            self.progress[run_id] = watchdog

    def unwatch_progress(self, run_id: str, watchdog) -> None:
        with self._progress_lock:
            if self.progress.get(run_id) is watchdog:
                self.progress.pop(run_id)

    def note_progress(self, run_id: str) -> None:
        with self._progress_lock:
            if watchdog := self.progress.get(run_id):
                watchdog.touch()

    def interrupt_stalled(self, run_id: str, worker_id: str, generation: int, watchdog) -> bool:
        """在控制锁内复查进展与代次，超时只中断正在执行的当前领取者。"""
        from knowledgeops_agent.app.runs.watchdog import STALL_REASON
        from knowledgeops_agent.persistence.models import (
            CommandExecution,
            ExecutionAction,
            FileOperation,
            MCPCall,
        )

        with self.sessions.begin() as session:
            run = self._locked(session, run_id)
            if (
                run.worker_id != worker_id or run.generation != generation
                or run.status != "running" or run.cancel_requested
                or not watchdog.stalled()
            ):
                return False
            scope = select(Run.id).where(Run.root_id == run.root_id) if not run.parent_id else select(Run.id).where(Run.id == run.id)
            unknown, approval = session.execute(select(
                or_(
                    select(CommandExecution.id).where(CommandExecution.run_id.in_(scope),
                        CommandExecution.status.in_(("running", "unknown"))).exists(),
                    select(FileOperation.id).where(FileOperation.run_id.in_(scope),
                        FileOperation.status.in_(("running", "unknown", "conflict"))).exists(),
                    select(MCPCall.id).where(MCPCall.run_id.in_(scope),
                        MCPCall.status.in_(("running", "unknown"))).exists(),
                ),
                or_(
                    select(ExecutionAction.id).where(ExecutionAction.run_id.in_(scope),
                        ExecutionAction.status == "pending").exists(),
                    select(MCPCall.id).where(MCPCall.run_id.in_(scope), MCPCall.status == "pending").exists(),
                ),
            )).one()
            kind = "execution_unknown" if unknown else "waiting_approval" if approval else "partial"
            self.finish(run_id, worker_id, status="interrupted", reason=STALL_REASON,
                        outcome={**run.outcome, "kind": kind, "answer": ""}, session=session)
        watchdog.interrupted.set()
        return True

    def recover_on_startup(self) -> int:
        """worker 已取得独占进程租约后调用；不将遗留任务自动重新入队。

        崩溃前活跃时间计到最后一次心跳，进程停机期间不计入任务运行时间。
        心跳间隔内可能少计少量时间，网络超时仍单独限制单次请求。
        """
        with self.sessions.begin() as session:
            from knowledgeops_agent.app.runs.control import lock_control

            lock_control(session)
            from knowledgeops_agent.persistence.models import RunQuestion

            pending_search_plan_runs = set(
                session.scalars(
                    select(RunQuestion.run_id).where(
                        RunQuestion.kind.in_(("search_plan", "research_plan")),
                        RunQuestion.status == "pending",
                    )
                )
            )
            runs = [
                run
                for run in session.scalars(
                    select(Run)
                    .where(Run.status.in_(["running", "queued", "waiting_children", "waiting_input"]))
                    .with_for_update()
                )
                if not (run.status == "waiting_input" and run.id in pending_search_plan_runs)
            ]
            for run in runs:
                self._pause_clock(run, until=run.heartbeat_at)
                self.adapters.learning.settle_time(session, run)
                run.status, run.worker_id = "interrupted", None
                run.stop_reason = "服务重启，等待用户明确恢复"
                # 已批准且排队的任务也需人工恢复，不能留下无待办的审批页面。
                # 下方仅对确有待办/未知副作用的根运行恢复对应的等待类型。
                run.outcome = {**run.outcome, "kind": "partial"}
                self._event(session, run, "interrupted", {"reason": run.stop_reason})
                if run.kind == "evolution_review":
                    self.adapters.evolution.on_terminal(session, run, self.now())
            from knowledgeops_agent.persistence.models import (
                CommandExecution,
                ExecutionAction,
                FileOperation,
                MCPCall,
            )

            # 只有取得 worker 独占租约后才能判定原进程已消失。未提交的副作用
            # 保留为 unknown，不能因为服务启动就自动再执行一遍。
            for receipt in session.scalars(
                select(CommandExecution)
                .where(CommandExecution.status == "running")
                .with_for_update()
            ):
                receipt.status = "unknown"
                receipt.revision += 1
                receipt.updated_at = self.now()
                root = session.get(Run, receipt.root_id)
                if root.status == "interrupted":
                    root.outcome = {**root.outcome, "kind": "execution_unknown"}
                self._event(
                    session,
                    root,
                    "execution_unknown",
                    {"receipt_id": receipt.id, "run_id": receipt.run_id},
                )
            for receipt in session.scalars(
                select(MCPCall).where(MCPCall.status == "running").with_for_update()
            ):
                receipt.status = "unknown"
                receipt.result = {
                    "status": "unknown",
                    "receipt_id": receipt.id,
                    "error": "服务重启前请求可能已执行，不能自动重试；请核对外部服务。",
                }
            # running 文件回执可在用户恢复后凭文件哈希自动核对；已经判为
            # unknown/conflict 的保留真人入口，不能被重启降为普通恢复。
            for receipt in session.scalars(select(FileOperation).where(
                FileOperation.status.in_(["unknown", "conflict"]),
            )):
                root = session.get(Run, receipt.root_id)
                if root.status == "interrupted":
                    root.outcome = {**root.outcome, "kind": "execution_unknown"}
            for run in runs:
                if (
                    not run.parent_id
                    and run.outcome.get("kind") != "execution_unknown"
                    and (
                        session.scalar(
                            select(ExecutionAction.id)
                            .where(
                                ExecutionAction.root_id == run.id,
                                ExecutionAction.status == "pending",
                            )
                            .limit(1)
                        )
                        or session.scalar(
                            select(MCPCall.id)
                            .join(Run, Run.id == MCPCall.run_id)
                            .where(Run.root_id == run.id, MCPCall.status == "pending")
                            .limit(1)
                        )
                    )
                ):
                    run.outcome = {**run.outcome, "kind": "waiting_approval"}
            # 即使崩溃恰好发生在两次Run之间，已激活的学习任务也不得自行恢复。
            from knowledgeops_agent.persistence.models import LearningTask

            for task in session.scalars(
                select(LearningTask)
                .where(LearningTask.mode == "delegated", LearningTask.status == "active")
                .with_for_update()
            ):
                task.status, task.stop_reason = "waiting", "服务重启，等待用户明确恢复"
            self.adapters.research.on_recover(session, self)
            return len(runs)

    def _check(self, run: Run, *, for_child: bool = False) -> None:
        session = object_session(run)
        if session is not None:
            require_writable_run(session, run)
        if run.cancel_requested or run.status == "cancelled":
            raise RunStopped("cancelled")
        session = object_session(run)
        control = session.get(RunControl, run.id) if session is not None else None
        if run.status == "paused" or (control and control.pause_requested):
            raise RunPaused("pause requested; stop at a safe boundary")
        if run.status != "running" and not (for_child and run.status in {"queued", "waiting_children", "waiting_input"}):
            raise RunStopped(f"run is {run.status}")
        if self._active_ms(run) >= run.budgets["active_seconds"] * 1000:
            raise RunStopped("active time budget exhausted")

    def guard(self, run_id: str, *, worker_id: str | None = None) -> dict:
        """模型及工具执行前检查根运行；模型次数由独立账本再做原子预占。"""
        self._assert_live()
        with self.sessions() as session:
            run = session.get(Run, run_id)
            if run is None:
                raise KeyError("run not found")
            if worker_id is not None and run.worker_id != worker_id:
                raise RunStopped("worker owner no longer matches")
            root = session.get(Run, run.root_id)
            self._check(root, for_child=run.id != root.id)
            self.adapters.execution_guard(session, root, self._active_ms(root))
            if run.id != root.id:
                self._check(run)
            return self._view(root)

    def stream_cancel_requested(self, run_id: str, *, root_id: str, worker_id: str | None = None) -> bool:
        """流间隙只读 Stop 信号；暂停与插话继续在图的安全点处理。"""
        with self.sessions() as session:
            return session.scalar(
                select(Run.id)
                .where(Run.id.in_((run_id, root_id)), or_(
                    Run.cancel_requested.is_(True), Run.status.in_(TERMINAL),
                    and_(Run.id == run_id, Run.worker_id.is_distinct_from(worker_id)) if worker_id else False,
                ))
                .limit(1)
            ) is not None

    def publication_guard(
        self, session, run_id: str, worker_id: str, *, authority_epoch: int | None = None
    ) -> None:
        """与发布共用事务锁根任务，使用户取消与业务提交有明确的先后顺序。

        此方法不是工具参数，只有 Runtime 传入；Web 用户主动审阅发布是独立
        用户动作，可以发布已停止任务留下的草稿，不受该 Agent 活跃性限制。
        """
        run = self._active_root_guard(session, run_id, worker_id)
        if run.authority_epoch != run.applied_authority_epoch:
            raise SteeringPending("新的用户引导待处理，已阻止本次写入；先在模型安全点应用新指令。")
        if authority_epoch is not None and authority_epoch != run.authority_epoch:
            raise SteeringPending("该工具来自引导之前的旧决定，未执行；需要重新判断。")

    def execution_guard(self, session, run_id: str, worker_id: str) -> tuple[Run, Run]:
        """锁住根控制与实际执行者；父任务等待不妨碍子任务，但暂停/撤回仍约束全组。

        文件发布等主任务专用操作继续使用原 publication_guard，不能借此获得子写权限。
        """
        self._assert_live()
        current = session.get(Run, run_id)
        if current is None:
            raise KeyError("run not found")
        root = self._locked(session, current.root_id)
        run = root if root.id == run_id else self._locked(session, run_id)
        if run.worker_id != worker_id:
            raise RunStopped("worker owner no longer matches")
        self._check(root, for_child=run.id != root.id)
        self.adapters.research.guard(session, root, self._active_ms(root))
        if run.id != root.id:
            self._check(run)
        self.adapters.learning.active_unit(session, root, self._active_ms(root))
        if root.authority_epoch != root.applied_authority_epoch or (
            run.authority_epoch != run.applied_authority_epoch
        ):
            raise SteeringPending("新要求尚未应用，旧工具提议未执行")
        return root, run

    def _active_root_guard(self, session, run_id: str, worker_id: str) -> Run:
        """控制面更新也校验存活/租约，但允许自己处理尚未应用的引导。"""
        self._assert_live()
        run = self._locked(session, run_id)
        if run.parent_id is not None:
            raise PermissionError("research children cannot publish knowledge")
        if run.worker_id != worker_id:
            raise RunStopped("worker owner no longer matches")
        self._check(run)
        self.adapters.research.guard(session, run, self._active_ms(run))
        self.adapters.learning.active_unit(session, run, self._active_ms(run))
        return run

    def reserve_tool(
        self,
        run_id: str,
        tool_name: str,
        *,
        is_search: bool = False,
        search_cost: int = 1,
        call_key: str | None = None,
    ) -> None:
        """先计数再执行；失败也消耗次数，子任务共享根计数，不能各领一套额度。"""
        self._assert_live()
        with self.sessions.begin() as session:
            self._reserve_tool(
                session,
                run_id,
                tool_name,
                is_search=is_search,
                search_cost=search_cost,
                call_key=call_key,
            )

    def _reserve_tool(
        self,
        session,
        run_id: str,
        tool_name: str,
        *,
        is_search: bool = False,
        search_cost: int = 1,
        call_key: str | None = None,
    ) -> None:
        """调用方事务内扣额，可与命令 running 回执原子提交，消除崩溃重复扣额窗口。"""
        from knowledgeops_agent.persistence.models import ToolBudgetReservation
        run = session.get(Run, run_id)
        if run is None:
            raise KeyError("run not found")
        root = self._locked(session, run.root_id)
        self._check(root, for_child=run.id != root.id)
        self.adapters.research.guard(session, root, self._active_ms(root))
        if run.id != root.id:
            self._check(run)
        if call_key:
            previous = session.get(ToolBudgetReservation, (run_id, call_key))
            if previous:
                if previous.tool_name != tool_name:
                    raise ValueError("同一调用身份不能用于其他工具")
                return
        cost = max(1, int(search_cost)) if is_search else 0
        if run.parent_id and run.input_data.get("system_role") == "builtin-research-evaluator":
            if is_search or run.tool_calls >= run.budgets["tool_calls"]:
                raise RunStopped("tool budget exhausted")
            run.tool_calls += 1
        if root.tool_calls >= root.budgets["tool_calls"]:
            raise RunStopped("tool budget exhausted")
        if is_search and root.searches + cost > root.budgets["searches"]:
            raise RunStopped("search budget exhausted")
        unit = self.adapters.learning.active_unit(session, root, self._active_ms(root), lock=True)
        if unit is not None:
            if unit.status == "waiting":
                raise RunStopped("知识单元正在等待真人决定，不能继续执行工具")
            if unit.tool_calls >= unit.budgets["tool_calls"]:
                raise RunStopped("learning unit tool budget exhausted")
            if is_search and unit.searches + cost > unit.budgets["searches"]:
                raise RunStopped("learning unit search budget exhausted")
            unit.tool_calls += 1
            unit.searches += cost
        root.tool_calls += 1
        root.searches += cost
        if call_key:
            session.add(
                ToolBudgetReservation(run_id=run_id, call_key=call_key, tool_name=tool_name)
            )
        self._event(
            session,
            root,
            "tool_attempt",
            {"run_id": run_id, "tool": tool_name, "attempt": root.tool_calls},
        )

    def start_child(
        self,
        parent_id: str,
        task: str,
        *,
        operation_key: str | None = None,
        subagent: dict | None = None,
    ) -> dict:
        """只允许主任务创建最多两个活跃研究者；子任务输入强制只读、不可递归。"""
        with self.sessions.begin() as session:
            parent = self._locked(session, parent_id)
            if parent.parent_id is not None:
                raise PermissionError("recursive delegation is disabled")
            self._check(parent)
            if not parent.input_data["delegation"]:
                raise PermissionError("delegation is disabled")
            if not task.strip() or len(task) > 20000:
                raise ValueError("research task must contain 1..20000 characters")
            prior = None
            if operation_key:
                prior = session.scalar(select(Run).where(Run.request_key == operation_key))
                if prior:
                    if (
                        prior.parent_id != parent.id
                        or prior.task != task
                        or prior.input_data.get("subagent") != subagent
                    ):
                        raise ValueError("delegation key belongs to a different task")
                    from knowledgeops_agent.app.runs.children import retry_failed_child

                    retry_failed_child(self, session, parent, prior)
                    # 正常重入仅返回原身份；确定失败只有真人恢复后才能再次投递。
                    return self._view(prior)
            from knowledgeops_agent.app.runs.children import unsettled_children

            active = unsettled_children(session, parent_id)
            if len(active) >= 2:
                raise ValueError("at most two research children may run concurrently")
            child_id = new_id()
            inputs = {**parent.input_data, "delegation": False, "publication_mode": "preview"}
            if subagent is not None:
                # 绑定由委派服务从根冻结目录校验后传入；模型参数不能提供整份定义。
                inputs["subagent"] = subagent
            child = Run(
                id=child_id,
                root_id=parent.root_id,
                parent_id=parent_id,
                origin="subagent",
                learning_task_id=parent.learning_task_id,
                learning_unit_id=parent.learning_unit_id,
                checkpoint_id=child_id,
                generation=parent.generation,
                request_key=operation_key,
                kind="research",
                conversation_id=parent.conversation_id,
                task=task,
                input_data=inputs,
                budgets=parent.budgets,
                status="queued",
                worker_id=None,
                created_at=self.now(),
            )
            session.add(child)
            session.flush()
            session.add(RunDispatch(run_id=child.id, generation=child.generation, next_attempt_at=self.now()))
            self._event(session, child, "queued", {"status": "queued"})
            self._event(
                session,
                parent,
                "delegated",
                {
                    "child_id": child_id,
                    "task": task,
                    **(
                        {"agent_name": subagent["name"], "agent_revision": subagent["revision"]}
                        if subagent
                        else {}
                    ),
                },
            )
            return self._view(child)

    def pause(self, run_id: str, *, session=None) -> dict:
        from knowledgeops_agent.app.runs.pause import request_pause

        return request_pause(self, run_id, session=session)

    def settle_pause(self, run_id: str, worker_id: str, *, outcome: dict) -> dict:
        from knowledgeops_agent.app.runs.pause import settle_pause

        return settle_pause(self, run_id, worker_id, outcome=outcome)

    def cancel(self, run_id: str, *, session=None, stop_reason: str | None = None) -> dict:
        from knowledgeops_agent.app.runs.children import is_unsettled, unsettled_children

        with (self.sessions.begin() if session is None else nullcontext(session)) as session:
            run = self._locked(session, run_id)
            waiting = run.status == "interrupted" and (
                stop_reason is not None or run.kind == "evolution_review" or is_unsettled(run.status, run.outcome.get("kind"))
            )
            if run.status in TERMINAL and not waiting:
                return self._view(run)
            run.cancel_requested = True
            if run.parent_id is None:
                from knowledgeops_agent.app.runs.guidance import invalidate_pending

                invalidate_pending(self, session, run, reason="当前运行已停止，此条指令未带入执行。")
            from knowledgeops_agent.app.runs.questions import invalidate_inputs
            from knowledgeops_agent.persistence.models import ExecutionAction

            invalidate_inputs(session, run_id=run.id if run.parent_id else None,
                              root_id=run.id if not run.parent_id else None, cancelled=True)

            # 取消撤销尚未执行的提议；保留当时的审批决定，显式恢复后交给
            # 模型重新选择，不能复活旧批准，也不能被残留 pending 卡住。
            action_scope = (
                (ExecutionAction.run_id == run.id)
                if run.parent_id
                else (ExecutionAction.root_id == run.id)
            )
            for action in session.scalars(
                select(ExecutionAction).where(
                    action_scope, ExecutionAction.status.in_(["pending", "reviewing", "approved"])
                )
            ):
                action.status = "invalidated"
                action.decision = {**action.decision, "invalidated_reason": "用户取消运行"}
            # 取消替代暂停请求；保留历史事件，但不能让已取消的任务永久受暂停标志保护。
            control_runs = select(Run.id).where(Run.id == run.id if run.parent_id else Run.root_id == run.id)
            for control in session.scalars(select(RunControl).where(
                RunControl.run_id.in_(control_runs), RunControl.pause_requested.is_(True),
            )):
                control.pause_requested = False
                control.revision += 1
                control.updated_at = self.now()
            invalidate_prepared_files(session, reason="用户取消运行", run_id=run.id if run.parent_id else None,
                                      root_id=run.id if not run.parent_id else None)
            if run.learning_unit_id and not run.parent_id:
                from knowledgeops_agent.persistence.models import LearningTask

                task = session.get(LearningTask, run.learning_task_id)
                if task is not None and task.mode == "delegated" and task.status == "active":
                    task.status, task.stop_reason = (
                        "paused",
                        "用户取消当前运行，学习任务等待明确恢复",
                    )
            if run.status in {"queued", "paused", "waiting_input", "waiting_children"} or waiting:
                run.status, run.stop_reason = "cancelled", stop_reason or "用户取消任务，已执行结果保留"
                run.outcome = {**run.outcome, "kind": "partial"}
                run.finished_at = self.now()
                if not run.parent_id:
                    self.adapters.research.on_agent_stopped(session, run)
                if run.learning_unit_id and not run.parent_id:
                    self.adapters.learning.on_turn_finished(session, run)
            if run.kind == "evolution_review" and run.status == "cancelled":
                self.adapters.evolution.on_terminal(session, run, self.now())
            self._event(session, run, "cancel_requested", {"status": run.status})
            from knowledgeops_agent.app.runs.children import child_finished, sync_group_clock

            if run.parent_id:
                if run.status == "cancelled":
                    child_finished(self, session, run)
                    self.adapters.research.on_agent_stopped(session, run)
            else:
                for child in unsettled_children(session, run.id):
                    child.cancel_requested = True
                    if child.status != "running":
                        child.status, child.stop_reason = "cancelled", "根任务已取消"
                        child.finished_at = self.now()
                        child_finished(self, session, child)
                        self.adapters.research.on_agent_stopped(session, child)
                sync_group_clock(self, session, run)
            return self._view(run)

    def finish(
        self,
        run_id: str,
        worker_id: str,
        *,
        status: str = "completed",
        outcome: dict | None = None,
        reason: str | None = None,
        continuation: dict | None = None,
        complete_evolution: Callable | None = None,
        aborted_response: tuple[str, str] | None = None,
        session=None,
    ) -> dict:
        """保存运行终态与用户结果；已提交业务数据不会被取消伪装为撤销。"""
        if status not in TERMINAL:
            raise ValueError("finish requires a terminal status")
        with self.sessions.begin() if session is None else nullcontext(session) as session:
            run = self._locked(session, run_id)
            if run.worker_id != worker_id:
                raise PermissionError("worker owner does not match")
            if run.status in TERMINAL:
                return self._view(run)
            root = session.get(Run, run.root_id) if run.parent_id else run
            delivery = self.adapters.research.pending_delivery(session, root)
            if delivery:
                status, reason = "interrupted", "研发成果已提交，等待执行收尾。"
                outcome = {**(outcome or {}), "kind": "research_finalizing", "answer": ""}
            else:
                try:
                    self.adapters.research.guard(session, root)
                except RunStopped as stale_research:
                    reason = str(stale_research)
                    status = "cancelled" if reason.startswith("cancelled:") else "interrupted"
                    outcome = {**(outcome or {}), "kind": "partial", "answer": ""}
                    continuation = None
            stopped_call_id = None
            if run.cancel_requested:
                status, reason = "cancelled", "用户取消；已提交结果保留"
                outcome = {**(outcome or {}), "kind": "partial", "answer": ""}
                if run.parent_id is None and run.kind == "agent" and aborted_response:
                    stopped_call_id, answer = aborted_response
                    outcome = {**outcome, "answer": answer}
                    continuation = {**(continuation or {}), "stopped_text": answer}
            elif status == "completed" and run.authority_epoch != run.applied_authority_epoch:
                status, reason = "interrupted", "结束时仍有未应用引导，已保留进展；请核对后继续。"
                outcome = {**(outcome or {}), "kind": "partial"}
            elif (
                status == "completed"
                and (
                    self._active_ms(run) >= run.budgets["active_seconds"] * 1000
                )
            ):
                status, reason = "budget_exhausted", "active time budget exhausted"
                outcome = {**(outcome or {}), "kind": "partial"}
            if status == "budget_exhausted" and root.input_data.get("research") and root.origin != "automatic":
                reason = (reason or "预算已耗尽") + "。已保留研究地图与 HANDOFF.md，可直接发送新消息，使用新一轮预算继续。"
            from knowledgeops_agent.app.runs.children import unsettled_children

            if status == "completed" and run.parent_id is None and unsettled_children(session, run.id):
                raise ValueError("子任务仍未收束，主任务必须等待结果或明确取消后再完成")
            if run.parent_id:
                self._pause_clock(run)
            self.adapters.learning.settle_time(session, run)
            if outcome and outcome.get("draft_ids"):
                outcome = {**outcome, "draft_revisions": self.adapters.knowledge.draft_revisions(
                    session, run, outcome["draft_ids"],
                )}
            if status == "completed" and outcome and outcome.get("answer"):
                from knowledgeops_agent.retrieval.request_evidence import final_reference_ids

                reference_ids = final_reference_ids(session, run.id, outcome["answer"])
                if reference_ids:
                    outcome = {**outcome, "reference_citations": reference_ids}
            if run.kind == "evolution_review" and status == "completed":
                if complete_evolution is None:
                    raise ValueError("复盘完成必须提供受控写回")
                outcome = complete_evolution(session)
            if status == "interrupted" and outcome and outcome.get("kind") in {"waiting_approval", "execution_unknown"}:
                # 安全等待仍属于同一次显式恢复，保留当前代次的队序直至审批放行。
                outcome = {**outcome, **resume_markers(run)}
            run.status, run.outcome, run.stop_reason = status, outcome or {}, reason
            run.finished_at = self.now()
            if run.kind == "evolution_review":
                self.adapters.evolution.on_terminal(session, run, run.finished_at)
            from knowledgeops_agent.harness.context.continuation import save_snapshot

            snapshot_id = save_snapshot(session, run, continuation)
            if snapshot_id:
                self.adapters.evolution.refresh_context_memory(session, run)
            from knowledgeops_agent.app.lifecycle.continuity import (
                confirm_child_consumption,
                message_payload,
                stopped_message_payload,
            )

            confirm_child_consumption(session, run, continuation, now=self.now())
            self._event(
                session,
                run,
                "research_delivery_draining" if delivery and run.parent_id is None else "finished",
                {
                    "status": status,
                    "outcome": run.outcome,
                    "reason": reason,
                    "continuation_snapshot_id": snapshot_id,
                    **({"call_id": stopped_call_id, "aborted": True} if stopped_call_id else {}),
                },
            )
            if run.parent_id is None:
                for child in session.scalars(
                    select(Run)
                    .where(Run.parent_id == run.id, Run.status.in_(["queued", "paused", "waiting_input", "waiting_children"]))
                    .order_by(Run.id)
                    .with_for_update()
                ):
                    self._pause_clock(child)
                    child.status, child.stop_reason = "interrupted", "根任务停止，等待显式恢复"
                    self._event(session, child, "interrupted", {"reason": child.stop_reason})
                from knowledgeops_agent.app.runs.children import sync_group_clock

                sync_group_clock(self, session, run)
            else:
                from knowledgeops_agent.app.runs.children import child_finished

                child_finished(self, session, run)
            answer = run.outcome.get("answer")
            if answer and run.parent_id is None and run.conversation_id:
                self._remove_stopped_assistant_messages(session, run)
                message_id = new_id()
                answer_at = self.now()
                session.add(
                    ChatMessage(
                        id=message_id,
                        conversation_id=run.conversation_id,
                        run_id=run.id,
                        role="assistant",
                        content=answer,
                        protocol_payload=(
                            stopped_message_payload(answer) if stopped_call_id
                            else message_payload(answer, continuation, session=session, run_id=run.id)
                        ),
                        user_sequence=run.conversation_sequence or 0,
                        created_at=answer_at,
                    )
                )
                touch_messages(session, run.conversation_id, activity_at=answer_at)
            self.adapters.research.on_turn_finished(session, self, run, delivery)
            if not delivery and "research" not in run.input_data:
                self.adapters.learning.on_turn_finished(session, run)
            return self._view(run)

    @staticmethod
    def _remove_stopped_assistant_messages(session, run: Run) -> None:
        """在控制事务中撤下旧代次的停止正文。"""
        if not run.conversation_id:
            return
        removed_ids = list(session.scalars(delete(ChatMessage).where(
            ChatMessage.run_id == run.id, ChatMessage.role == "assistant",
            ChatMessage.protocol_payload.contains({"stopped_by_user": True}),
        ).returning(ChatMessage.id)))
        if removed_ids:
            touch_messages(session, run.conversation_id)

    def resume(
        self, run_id: str, *, budgets: dict | None = None, session=None,
        invalidate_pending_guidance: bool = False, prioritize_paused: bool = True,
        before_commit=None,
    ) -> dict:
        """仅由用户入口恢复。新预算是总上限，不重置已消费次数或活跃时长。"""
        with (self.sessions.begin() if session is None else nullcontext(session)) as session:
            run = self._locked(session, run_id)
            if run.kind == "evolution_review":
                raise ValueError("复盘中断后请重新发起，原运行不会继续。")
            if run.conversation_id:
                self.adapters.research.require_writable_conversation(session, run.conversation_id)
            if run.outcome.get("kind") == "guidance":
                raise ValueError("真人引导已投递，来源不能作为独立任务恢复。")
            if run.outcome.get("kind") == "withdrawn":
                raise ValueError("排队消息已撤回，不能作为独立任务恢复。")
            if prioritize_paused and run.status == "paused":
                self.adapters.research.on_guided_resume(session, self, run)
            try:
                self.adapters.research.guard(session, run, self._active_ms(run))
            except RunStopped as exc:
                raise ResumeRejected(str(exc)) from exc
            if run.kind == "memory_classification" and any(
                value != run.budgets.get(key) for key, value in (budgets or {}).items()
            ):
                raise ValueError("分类任务仅允许一次模型请求，不能修改原分类预算；需要时请明确重新分类")
            if run.kind != "material" and run.format_version != 2:
                raise ResumeRejected("旧格式运行没有可信资源/延续快照；保留成果并发送新任务继续。")
            frozen = session.get(RunResourceSnapshot, run.id)
            if frozen is not None and "feature_packs" not in frozen.content:
                raise ResumeRejected("旧运行资源快照可供查阅。请发送新消息继续。")
            if run.parent_id or run.status not in {
                "interrupted",
                "failed",
                "cancelled",
                "budget_exhausted",
                "paused",
            }:
                raise ValueError("only a stopped root run can be resumed")
            if session.scalar(select(Run.id).where(
                Run.parent_id == run.id, Run.status == "running",
            ).limit(1)):
                raise ResumeBlocked("子任务仍在收尾停止，请等待安全暂停后继续")
            from knowledgeops_agent.persistence.models import (
                CommandExecution,
                ExecutionAction,
                FileOperation,
                MCPCall,
                RunQuestion,
            )

            if session.scalar(select(RunQuestion.id).where(
                RunQuestion.root_id == run.id, RunQuestion.status == "pending",
            ).limit(1)):
                raise ResumeBlocked("请先处理原任务的待回答问题，再继续")

            if run.outcome.get("kind") == "execution_unknown" and session.scalar(select(or_(
                select(CommandExecution.id).where(
                    CommandExecution.root_id == run.id, CommandExecution.status == "running",
                ).exists(),
                select(FileOperation.id).where(
                    FileOperation.root_id == run.id, FileOperation.status == "running",
                ).exists(),
                select(MCPCall.id).join(Run, Run.id == MCPCall.run_id).where(
                    Run.root_id == run.id, MCPCall.status == "running",
                ).exists(),
            ))):
                raise ResumeBlocked("原操作仍在停止收尾，请核对执行回执后继续。")

            if session.scalar(
                select(ExecutionAction.id)
                .where(ExecutionAction.root_id == run.id, ExecutionAction.status == "pending")
                .limit(1)
            ):
                raise ResumeBlocked("请先允许或拒绝全部待确认操作；已暂停任务仍需明确继续")
            if session.scalar(
                select(FileOperation.id).where(
                    FileOperation.root_id == run.id,
                    FileOperation.status.in_(["unknown", "conflict"]),
                ).limit(1)
            ):
                if run.status == "cancelled":
                    run.status, run.cancel_requested = "interrupted", False
                    run.outcome = {**run.outcome, "kind": "execution_unknown"}
                    run.stop_reason = "恢复前请核对原文件操作；不会自动改写文件"
                    self._event(session, run, "execution_reconciliation_required", {"status": "interrupted"})
                    return self._view(run)
                raise ResumeBlocked("请先核对未知或冲突的文件操作，再继续")
            if session.scalar(
                select(CommandExecution.id)
                .where(CommandExecution.root_id == run.id, CommandExecution.status == "unknown")
                .limit(1)
            ):
                if run.status == "cancelled":
                    # 恢复仅重开真人核对入口，不投递命令；skip/retry 决定之后才入队。
                    run.status, run.cancel_requested = "interrupted", False
                    run.outcome = {**run.outcome, "kind": "execution_unknown"}
                    run.stop_reason = "恢复前请核对未知命令结果，选择跳过或明确重试"
                    self._event(
                        session, run, "execution_reconciliation_required", {"status": "interrupted"}
                    )
                    return self._view(run)
                raise ResumeBlocked("请先核对未知执行结果，选择跳过或明确重试")
            if session.scalar(
                select(MCPCall.id)
                .join(Run, Run.id == MCPCall.run_id)
                .where(Run.root_id == run.id, MCPCall.status == "pending")
                .limit(1)
            ):
                raise ResumeBlocked("请先允许或拒绝全部待确认的MCP调用，再恢复任务")
            limits = Budgets.model_validate({**run.budgets, **(budgets or {})}).model_dump()
            if run.input_data.get("research", {}).get("experiment_series_id") and limits != run.budgets:
                raise ResumeRejected("自动迭代不能通过恢复改写授权预算。")
            if run.learning_unit_id:
                unit = self.adapters.learning.active_unit(session, run, run.active_ms, lock=True)
                if unit and (
                    unit.model_calls >= unit.budgets["model_calls"]
                    or unit.tool_calls >= unit.budgets["tool_calls"]
                ):
                    raise ResumeRejected("知识单元累计预算已耗尽，恢复不能清零")
            if (
                run.tool_calls >= limits["tool_calls"]
                or run.searches > limits["searches"]
                or run.active_ms >= limits["active_seconds"] * 1000
            ):
                raise ResumeRejected("remaining budget required before resume")
            if before_commit is not None:
                before_commit()
            self._remove_stopped_assistant_messages(session, run)
            run.budgets = limits
            was_paused = run.status == "paused"
            advance_wait_generation(run)
            if was_paused and prioritize_paused:
                run.outcome = {**run.outcome, GUIDED_RESUME_GENERATION: run.generation}
            from knowledgeops_agent.app.runs.guidance import invalidate_on_resume

            if not was_paused or invalidate_pending_guidance:
                invalidate_on_resume(self, session, run)
            else:
                for delivery in session.scalars(select(MessageDelivery).where(
                    MessageDelivery.target_root_id == run.id, MessageDelivery.status == "pending",
                )):
                    delivery.target_generation = run.generation
            control = session.get(RunControl, run.id)
            if control:
                control.pause_requested = False
                control.revision += 1
                control.updated_at = self.now()
            session.add(
                RunDispatch(run_id=run.id, generation=run.generation, next_attempt_at=self.now())
            )
            run.status, run.cancel_requested = "queued", False
            run.stop_reason, run.worker_id = None, None
            from knowledgeops_agent.app.runs.children import resume_children

            resume_children(self, session, run)
            self._event(session, run, "resumed", {
                "status": "queued", "budgets": limits, "generation": run.generation,
            })
            return self._view(run)

    def append_event(self, run_id: str, kind: str, data: dict) -> None:
        """调用方仅提交可展示、已脱敏的数据；模型密钥从不出现在运行上下文。"""
        with self.sessions.begin() as session:
            run = self._locked(session, run_id)
            self._event(session, run, kind, data)

    def abort_model_stream(
        self, run_id: str, call_id: str, *, pending_kind: str, pending_text: str, worker_id: str | None = None,
    ) -> str:
        """停止后清除该步诊断正文，保留原序号与会话时间线中的片段。"""
        with self.sessions.begin() as session:
            run = self._locked(session, run_id)
            if worker_id is not None and run.worker_id != worker_id:
                return ""
            deltas = list(session.scalars(select(RunEvent).where(
                RunEvent.run_id == run_id, RunEvent.kind == "model_delta",
                RunEvent.data["call_id"].astext == call_id,
            ).order_by(RunEvent.sequence)))
            visible = [row.data.get("text", "") for row in deltas]
            for row in deltas:
                row.data = {key: value for key, value in row.data.items() if key != "text"}
                row.data = {**row.data, "aborted": True}
            if self.event_bridge:
                self.event_bridge.redact_run_events(session, run_id, tuple(row.sequence for row in deltas))
            if run.status in TERMINAL:
                # 看门狗已提交终态。诊断脱敏继续完成，会话游标停在终态事件。
                return ""
            aborted = {"call_id": call_id, "aborted": True}
            if pending_text and pending_kind == "model_delta":
                self._event(session, run, pending_kind, aborted, projection_data={**aborted, "text": pending_text})
                visible.append(pending_text)
            elif pending_text and pending_kind == "reasoning_delta":
                self._event(session, run, pending_kind, {"call_id": call_id, "text": pending_text})
            self._event(session, run, "model_aborted", aborted)
            return "".join(visible)

    def events(self, run_id: str, *, after: int = 0, limit: int = 200) -> list[dict]:
        with self.sessions() as session:
            run = require_readable_run(session, session.get(Run, run_id))
            if run.lifecycle_state != "active":
                return []
            rows = session.scalars(
                select(RunEvent)
                .where(RunEvent.run_id == run_id, RunEvent.sequence > after)
                .order_by(RunEvent.sequence)
                .limit(max(1, min(limit, 1000)))
            )
            return [
                {
                    "sequence": row.sequence,
                    "kind": row.kind,
                    "data": row.data,
                    "created_at": row.created_at.isoformat(),
                }
                for row in rows
            ]

    def save_artifact(
        self, run_id: str, kind: str, content: str, *, worker_id: str | None = None, session=None,
    ) -> str:
        """完整内容按哈希去重；只存运行产物，不伪装为 Agent 已读来源证据。"""
        digest = hashlib.sha256(content.encode()).hexdigest()
        with (self.sessions.begin() if session is None else nullcontext(session)) as session:
            if worker_id is None:
                self._locked(session, run_id)
            else:
                self.execution_guard(session, run_id, worker_id)
            store = session.info.get("file_store")
            key = f"artifacts/{run_id}/{digest}.txt" if store else None
            if store is not None:
                store.put(key, content, session=session, purpose="artifact")
            session.execute(
                insert(cast(Table, RunArtifact.__table__))
                .values(
                    run_id=run_id,
                    kind=kind,
                    content_hash=digest,
                    content="" if store else content,
                    content_storage_key=key,
                )
                .on_conflict_do_nothing(constraint="uq_run_artifact_content")
            )
            identity = session.scalar(
                select(RunArtifact.id).where(
                    RunArtifact.run_id == run_id,
                    RunArtifact.kind == kind,
                    RunArtifact.content_hash == digest,
                )
            )
            return identity

    def save_artifact_file(self, run_id: str, kind: str, temporary) -> str:
        """登记已落盘的UTF-8产物，PG仅保存哈希/引用，正文不绕回数据库。"""
        with temporary.open("rb") as stream:
            digest = hashlib.file_digest(stream, "sha256").hexdigest()
        with self.sessions.begin() as session:
            self._locked(session, run_id)
            store = session.info.get("file_store")
            if store is None:
                raise RuntimeError("stream artifacts require the workspace FileStore")
            key = f"artifacts/{run_id}/{digest}.txt"
            store.adopt(temporary, key, session=session, purpose="artifact")
            session.execute(
                insert(cast(Table, RunArtifact.__table__)).values(
                    run_id=run_id, kind=kind, content_hash=digest,
                    content="", content_storage_key=key,
                ).on_conflict_do_nothing(constraint="uq_run_artifact_content")
            )
            identity = session.scalar(select(RunArtifact.id).where(
                RunArtifact.run_id == run_id, RunArtifact.kind == kind,
                RunArtifact.content_hash == digest,
            ))
            return identity

    @staticmethod
    def _active_promoted_version(session, artifact: RunArtifact):
        """核验已提升来源版本仍存在且所属 Source 未被软删，避免软删窗口期误判可用。"""
        if not artifact.promoted_version_id:
            return None
        from knowledgeops_agent.persistence.models import Source, SourceVersion

        version = session.get(SourceVersion, artifact.promoted_version_id)
        if version is None:
            return None
        source = session.get(Source, version.source_id)
        if source is None or source.deleted_at is not None:
            return None
        return version

    def artifacts(self, run_id: str) -> list[dict]:
        with self.sessions() as session:
            require_readable_run(session, session.get(Run, run_id))
            rows = []
            for row in session.scalars(
                select(RunArtifact)
                .where(RunArtifact.run_id == run_id)
                .order_by(RunArtifact.created_at)
            ):
                available = row.expired_at is None or self._active_promoted_version(session, row) is not None
                rows.append(
                    {
                        "id": row.id,
                        "kind": row.kind,
                        "length": len(row.content) if available else None,
                        "available": available,
                        "url": f"/api/runs/{run_id}/artifacts/{row.id}",
                    }
                )
            return rows

    def read_artifact(
        self, artifact_id: str, *, root_id: str, start: int = 0, length: int = 6000
    ) -> dict:
        """按根任务校验访问；分段返回，防止补读工具再次把全部长结果塞进上下文。"""
        with self.sessions.begin() as session:
            lock_control(session)
            require_readable_run(session, session.get(Run, root_id))
            artifact = session.get(RunArtifact, artifact_id)
            if artifact is None:
                raise KeyError("run artifact not found")
            run = session.get(Run, artifact.run_id)
            if not self._artifact_allowed(session, run, root_id, artifact_id):
                raise PermissionError("artifact belongs to another root task")
            if artifact.expired_at is not None and self._active_promoted_version(session, artifact) is None:
                raise DetailsExpired("该运行过程缓存已超过 30 天自动清理，如需长期保留请下次提前保存到材料库或工作区。")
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
            }

    def artifact_content(self, artifact_id: str, *, root_id: str) -> str:
        """内部原文装配入口，沿用同root权限；完整请求容量由统一网关最终检查。"""
        with self.sessions.begin() as session:
            lock_control(session)
            require_readable_run(session, session.get(Run, root_id))
            artifact = session.get(RunArtifact, artifact_id)
            if artifact is None:
                raise KeyError("run artifact not found")
            run = session.get(Run, artifact.run_id)
            if not self._artifact_allowed(session, run, root_id, artifact_id):
                raise PermissionError("artifact belongs to another root task")
            if artifact.expired_at is not None and self._active_promoted_version(session, artifact) is None:
                raise DetailsExpired("该运行过程缓存已超过 30 天自动清理，如需长期保留请下次提前保存到材料库或工作区。")
            return artifact.content

    def artifact_source_url(self, run_id: str, artifact_id: str) -> str | None:
        """旧人类阅读链接转到独立正文；不作为工具补读的权限旁路。"""
        with self.sessions() as session:
            artifact = session.get(RunArtifact, artifact_id)
            requested = session.get(Run, run_id)
            owner = session.get(Run, artifact.run_id) if artifact else None
            if not artifact or not requested or not owner or owner.root_id != requested.root_id:
                return None
            version = self._active_promoted_version(session, artifact)
            return f"/sources/{version.source_id}?version={version.id}" if version else None

    def _artifact_allowed(self, session, owner: Run, root_id: str, artifact_id: str) -> bool:
        """跨run只接受首次领取时冻结的继承清单，不按同会话扩大到任意新产物。"""
        if owner.root_id == root_id:
            return True
        root = session.get(Run, root_id)
        if root is None or not root.continuation_snapshot_id:
            return False
        from knowledgeops_agent.harness.context.continuation import snapshot_view

        snapshot = session.get(ContinuationSnapshot, root.continuation_snapshot_id)
        if snapshot is None or snapshot.conversation_id != root.conversation_id:
            return False
        return artifact_id in snapshot_view(snapshot)["content"]["artifact_ids"]

    def continuation(self, run_id: str) -> dict | None:
        """读取已绑定的不可变父快照；未领取时不提前绑定，恢复也不会改指针。"""
        from knowledgeops_agent.harness.context.continuation import snapshot_view

        with self.sessions() as session:
            run = require_readable_run(session, session.get(Run, run_id))
            if run.lifecycle_state != "active":
                return None
            if not run.continuation_snapshot_id:
                return None
            snapshot = session.get(ContinuationSnapshot, run.continuation_snapshot_id)
            if snapshot is None or snapshot.conversation_id != run.conversation_id:
                raise ValueError("bound continuation snapshot is unavailable")
            return snapshot_view(snapshot)

    def guide(self, queued_id: str, *, target_id: str, target_generation: int) -> dict:
        from knowledgeops_agent.app.runs.guidance import request_guidance

        return request_guidance(
            self, queued_id, target_id=target_id, target_generation=target_generation
        )

    def guidance(self, root_id: str) -> list[dict]:
        from knowledgeops_agent.app.runs.guidance import deliveries

        return deliveries(self, root_id)
