"""研究状态的持久化边界。变更与回执同事务，首轮运行通过外盒投递。"""

from sqlalchemy import func, or_, select, tuple_, update
from sqlalchemy.orm import object_session

from knowledgeops_agent.app.conversations import fingerprint, touch_messages
from knowledgeops_agent.app.runs.control import lock_control
from knowledgeops_agent.app.runs.service import Budgets, RunService
from knowledgeops_agent.persistence.models import (
    ChatMessage,
    Conversation,
    OperationReceipt,
    ResearchBranch,
    ResearchDelivery,
    ResearchExperiment,
    ResearchMethodSettings,
    ResearchRevision,
    ResearchTask,
    Run,
    Source,
    SourceVersion,
    new_id,
    utcnow,
)
from knowledgeops_agent.research import branch_conversations as sessions_by_branch
from knowledgeops_agent.research.contracts import (
    ActivateBranchConversation,
    BindResearchConversation,
    BriefPatch,
    ControlResearch,
    ResearchCommand,
    SetResearchFocus,
    StartResearch,
    SwitchResearchWriteBranch,
)
from knowledgeops_agent.sources.ownership import claim_source, scope_predicate

_CONTROL_TRANSITIONS = {
    "pause": ({"open"}, "paused"),
    "resume": ({"paused"}, "open"),
    "reopen": ({"closed", "completed"}, "open"),
    "complete": ({"open"}, "completed"),
    "cancel": ({"completed", "open", "paused", "awaiting_acceptance"}, "closed"),
}


class FocusSkillUnavailable(ValueError):
    pass


class ResearchConflict(Exception):
    def __init__(self, code, message, *, task=None, branch=None):
        super().__init__(message)
        self.code = code
        self.latest = {}
        if task is not None and branch is not None:
            self.latest = {
                "current_control_version": task.control_version,
                "current_revision_id": branch.head_revision_id,
                "current_revision_url": (
                    f"/api/research-tasks/{task.id}/branches/{branch.id}/revisions/{branch.head_revision_id}"
                ),
            }


def require_writable_branch(branch):
    if branch.archived_at is not None:
        raise ResearchConflict("branch_archived", "该研发分支已归档，可查看历史或从固定提交创建新分支。")


def revision_view(row):
    return {
        "id": row.id,
        "branch_id": row.branch_id,
        "number": row.number,
        "parent_revision_id": row.parent_revision_id,
        "schema_version": row.schema_version,
        "state": row.state,
        "content_hash": row.content_hash,
        "actor": row.actor,
        "origin": row.origin,
        "reason": row.reason,
        "created_at": row.created_at.isoformat(),
    }


def _has_delivery(session, task_id, statuses):
    return bool(session.scalar(select(ResearchDelivery.id).join(
        ResearchBranch, ResearchBranch.id == ResearchDelivery.branch_id
    ).where(ResearchBranch.task_id == task_id, ResearchDelivery.status.in_(statuses)).limit(1)))


def task_view(task, head, branch):
    session = object_session(head)
    writing = (
        branch
        if branch.id == task.writing_branch_id
        else (session.get(ResearchBranch, task.writing_branch_id) if session is not None else None)
    )
    initial = head if head.branch_id == task.main_branch_id and head.number == 1 else session.scalar(
        select(ResearchRevision).where(ResearchRevision.branch_id == task.main_branch_id, ResearchRevision.number == 1),
    )
    current_topic = None
    if topic_id := head.state.get("current_topic_node_id"):
        from knowledgeops_agent.research.maps import load, researchable_node

        if node := researchable_node(load(session, head), topic_id):
            current_topic = {"id": topic_id, "question": node["question"], "revision_id": head.id, "branch_id": branch.id}
    return {
        "id": task.id,
        "title": task.title,
        "status": task.status,
        "created_at": task.created_at.isoformat(),
        "home_conversation_id": task.home_conversation_id,
        "main_branch_id": task.main_branch_id,
        "write_branch_id": task.writing_branch_id,
        "write_branch_name": writing.name if writing is not None else branch.name,
        "viewed_branch_id": branch.id,
        "viewed_branch_name": branch.name,
        "viewed_branch_archived": branch.archived_at is not None,
        "write_version": task.write_version,
        "control_version": task.control_version,
        "initial_goal": initial.state.get("brief", {}).get("goal", "") if initial else "",
        "current_topic": current_topic,
        "head": revision_view(head),
    }


def notify_revision(session, task, branch, revision, *, run_id=None, bridge=None):
    active = sessions_by_branch.active_for(session, branch.id)
    target_conversation_id = (
        active.conversation_id
        if active is not None
        else (task.home_conversation_id if branch.id == task.writing_branch_id else None)
    )
    if target_conversation_id:
        from knowledgeops_agent.app.runs.conversation_events import append_conversation_event

        append_conversation_event(session, target_conversation_id, "research_state_changed", {
            "task_id": task.id, "branch_id": branch.id, "revision_id": revision.id,
        }, run_id=run_id, bridge=bridge or session.info.get("conversation_event_bridge"))


def detach_conversation(session, conversation_id):
    """随会话删除受理解除入口绑定；任务正文及固定历史保留。"""

    from knowledgeops_agent.research.autopilot import ACTIVE, Session, end

    for ap in session.scalars(select(Session).where(Session.conversation_id == conversation_id)):
        if ap.status in ACTIVE:
            end(session, ap, "关联会话已删除。")
        ap.conversation_id = None
    sessions_by_branch.remove(session, conversation_id)
    session.execute(
        update(ResearchTask)
        .where(
            ResearchTask.home_conversation_id == conversation_id,
        )
        .values(home_conversation_id=None, control_version=ResearchTask.control_version + 1)
    )


def _read_receipt(session, key, request_hash):
    receipt = session.get(OperationReceipt, key)
    if receipt is None:
        return None
    if receipt.request_hash != request_hash:
        raise ResearchConflict("operation_conflict", "同一个操作编号已用于不同的请求。")
    return receipt.result


def _save_receipt(session, key, request_hash, result):
    session.add(OperationReceipt(operation_key=key, request_hash=request_hash, result=result))
    return result


def _current_tasks():
    # 同一条查询读取控制版本和 head，避免在两次读取之间拼出跨版本状态。
    return (
        select(ResearchTask, ResearchRevision, ResearchBranch)
        .join(
            ResearchBranch,
            ResearchBranch.id == func.coalesce(ResearchTask.write_branch_id, ResearchTask.main_branch_id),
        )
        .join(ResearchRevision, ResearchRevision.id == ResearchBranch.head_revision_id)
        .where(ResearchTask.deleted_at.is_(None))
    )


def _append(session, branch, state, *, parent, reason, origin, actor="user", run_change=None):
    # 只记录本次修订的运行归属，累积态和分叉不能继承上一次写入的事件。
    state = {key: value for key, value in state.items() if key != "run_change"}
    if run_change is not None:
        state["run_change"] = run_change
    schema_version = 1
    parent_id = parent.id if parent else None
    revision = ResearchRevision(
        id=new_id() if parent else branch.head_revision_id,
        branch_id=branch.id,
        number=parent.number + 1 if parent else 1,
        parent_revision_id=parent_id,
        schema_version=schema_version,
        state=state,
        content_hash=fingerprint([schema_version, state, parent_id]),
        actor=actor,
        origin=origin,
        reason=reason,
    )
    session.add(revision)
    branch.head_revision_id = revision.id
    session.flush()
    return revision


def _conversation(session, identity):
    conversation = session.get(Conversation, identity, with_for_update=True)
    if conversation is None:
        raise KeyError("没有找到该会话。")
    if conversation.deletion_state != "active":
        raise ResearchConflict("conversation_unavailable", "会话正在删除或已删除。")
    return conversation


def _conversation_busy(session, conversation_id):
    from knowledgeops_agent.research.commits import unsettled_run

    return session.scalar(select(Run.id).where(
        Run.conversation_id == conversation_id, unsettled_run(),
    ).limit(1)) is not None


def _require_idle_research(session, task):
    from knowledgeops_agent.coding_bridge import state as coding
    from knowledgeops_agent.research import experiments
    from knowledgeops_agent.research.commits import _unsettled

    pending = select(ResearchBranch.id).where(ResearchBranch.task_id == task.id, or_(
        ResearchBranch.pending_delivery_id.is_not(None),
        select(coding.D.id).where(coding.D.branch_id == ResearchBranch.id,
                                  coding.D.status.in_(coding.ACTIVE)).exists(),
        select(ResearchExperiment.id).where(
            ResearchExperiment.branch_id == ResearchBranch.id,
            ResearchExperiment.status.in_((*experiments.PENDING, *experiments.IN_FLIGHT)),
        ).exists(),
    ))
    if (task.home_conversation_id and _conversation_busy(session, task.home_conversation_id)
            or _unsettled(session, task.id) or session.scalar(pending.limit(1))):
        raise ResearchConflict("task_busy", "研发任务仍有运行、实验或成果在处理，请稍后重试。")


def _new_task(
    session,
    conversation_id,
    title,
    brief,
    material_refs=(),
    *,
    bind_on_enqueue=False,
    plan_mode=None,
):
    from knowledgeops_agent.research.docs import DEFAULT_RESEARCH_RULES_MD, default_handoff_md
    from knowledgeops_agent.research.methods import freeze

    task = ResearchTask(
        id=new_id(), title=title, home_conversation_id=conversation_id,
        main_branch_id=new_id(), status="open", control_version=1,
    )
    branch = ResearchBranch(
        id=task.main_branch_id, task_id=task.id, name="main", head_revision_id=new_id(),
    )
    # 两个指针由提交时检查：先插入任务，再插入主线与首个修订。
    session.add(task)
    session.flush()
    session.add(branch)
    session.flush()
    head = _append(
        session,
        branch,
        {
            "brief": brief,
            "research_rules_md": DEFAULT_RESEARCH_RULES_MD,
            "handoff_md": default_handoff_md(title, brief["goal"]),
            "phase": "investigation" if plan_mode == "skip" else "exploration",
            **(
                {
                    "plan_status": "planning" if plan_mode == "plan" else "skipped",
                    "plan_md": "",
                    "plan_meta": {},
                    "plan_version": 0,
                }
                if plan_mode
                else {}
            ),
            "active_capabilities": [],
            "capability_source": None,
            "capability_reason": "",
            "capability_override": None,
            "context_initialized": False,
            "focus_refs": [],
            "material_refs": list(material_refs),
            "deliveries": [],
            # 自动启动在同一事务的入队阶段追加 method_binding，手动启动则立即固定模板。
            "method_bundle_ref": None if bind_on_enqueue else freeze(session),
            "provenance_refs": [],
            "method_dependencies": [],
            "extensions": {},
        },
        parent=None,
        reason="用户在会话中启用研发",
        origin="activation",
    )
    sessions_by_branch.register(session, task, branch, session.get(Conversation, conversation_id))
    return task_view(task, head, branch)


def _record_goal_message(session, conversation, task, goal):
    """聊天记录需要实际关联的 Run；登记已完成的本地动作，既不投递也不借用普通 Agent 运行。"""
    now = utcnow()
    if conversation.user_sequence == 0 and conversation.title in {"新对话", "材料讨论"}:
        conversation.title = goal.splitlines()[0][:30]
    conversation.user_sequence += 1
    conversation.execution_sequence += 1
    run_id = new_id()
    tag = {"kind": "research_started", "research_task_id": task["id"]}
    session.add(Run(
        id=run_id, root_id=run_id, checkpoint_id=run_id, conversation_id=conversation.id,
        kind="research_start", status="completed", task=goal, outcome=tag,
        budgets=Budgets().model_dump(), created_at=now, finished_at=now,
        conversation_sequence=conversation.user_sequence,
        execution_sequence=conversation.execution_sequence,
    ))
    session.flush()
    message = ChatMessage(
        id=new_id(), role="user", conversation_id=conversation.id, run_id=run_id,
        content=goal, user_sequence=conversation.user_sequence, created_at=now,
    )
    session.add(message)
    session.flush()
    touch_messages(session, conversation.id, activity_at=now)


def _derive_task_title(goal: str) -> str:
    """从长研发目标提取紧凑短标题，避免 150 字需求全文撑爆目录和页头；短目标原样保留。"""
    first_line = " ".join(
        next((line for line in goal.splitlines() if line.strip()), goal).split()
    )
    if len(first_line) <= 44:
        return first_line[:300]
    for sep in ("。", "；", "？", "！", ". ", "; "):
        idx = first_line.find(sep)
        if 10 <= idx <= 48:
            return first_line[:idx].strip()
    return first_line[:43].rstrip("，,、：:（(") + "…"


class ResearchService:
    def __init__(self, sessions, jobs=None):
        self.sessions = sessions
        self.jobs = jobs

    def create(self, conversation_id: str, operation_id: str, title: str, goal: str):
        brief = BriefPatch(goal=goal).model_dump()
        key = "research:create:" + fingerprint([conversation_id, operation_id])
        request_hash = fingerprint([title, {key: value for key, value in brief.items() if key != "dead_ends"}])
        with self.sessions.begin() as session:
            # 与会话删除受理共用顺序：控制锁后才写研究任务。
            lock_control(session)
            prior = _read_receipt(session, key, request_hash)
            if prior is not None:
                return prior
            _conversation(session, conversation_id)
            if sessions_by_branch.link_for(session, conversation_id):
                raise ResearchConflict("conversation_bound", "该会话已启用研发，请打开已有简报。")

            return _save_receipt(session, key, request_hash, _new_task(session, conversation_id, title, brief))

    def start_from_chat(self, conversation_id: str, body: StartResearch, *, freeze_reasoning=None):
        """同事务登记目标消息、固定材料、简报与回执。丢失响应可只读查回。"""
        key = "research:start:" + fingerprint([conversation_id, body.operation_id])
        legacy_fields = {"goal", "source_ids"}
        payload = body.model_dump(exclude={"operation_id", *legacy_fields}, exclude_defaults=True)
        request_hash = fingerprint({**body.model_dump(include=legacy_fields), **payload})
        with self.sessions.begin() as session:
            lock_control(session)
            conversation = _conversation(session, conversation_id)
            prior = _read_receipt(session, key, request_hash)
            if prior is not None:
                return prior
            if conversation.archived_at is not None:
                raise ResearchConflict("conversation_archived", "会话已归档，请先恢复后再开始研发。")
            if body.auto_run and body.expected_runtime_revision not in (None, conversation.runtime_revision):
                raise ResearchConflict("runtime_revision_conflict", "会话运行设置已变化，请刷新后重试。")
            if relation := sessions_by_branch.link_for(session, conversation_id):
                bound = session.get(ResearchTask, relation.research_task_id)
                if bound.deleted_at is None and bound.status not in {"closed", "completed"}:
                    raise ResearchConflict("conversation_bound", "该会话已启用研发，请打开已有简报。")
                raise ResearchConflict("conversation_bound", "该会话已归属研发分支，请新开会话开始另一项研发。")
            materials = []
            visible = scope_predicate(session, conversation_id=conversation_id)
            selected = list(dict.fromkeys(body.source_ids))
            for source_id in selected:
                source = session.scalar(select(Source).where(Source.id == source_id, Source.deleted_at.is_(None), visible))
                if source is None:
                    raise ValueError("有材料已移除或不在当前会话的可用范围。")
                version = session.scalar(select(SourceVersion).where(SourceVersion.source_id == source.id)
                                         .order_by(SourceVersion.number.desc()).limit(1))
                if version is None or version.status != "ready":
                    raise ValueError(f"材料「{source.title}」还没有可用正文。")
                claim_source(session, source.id, conversation_id=conversation_id)
                materials.append({"source_id": source.id, "source_version_id": version.id, "title": source.title})
            task = _new_task(
                session,
                conversation_id,
                _derive_task_title(body.goal),
                BriefPatch(goal=body.goal).model_dump(),
                materials,
                bind_on_enqueue=body.auto_run,
                plan_mode=body.plan_mode
                if getattr(
                    getattr(getattr(self.jobs, "runtime_services", None), "settings", None),
                    "research_autopilot_enabled",
                    True,
                )
                else None,
            )
            plan_status = task["head"]["state"].get("plan_status", "legacy")
            task["plan_status"] = plan_status
            if body.auto_run:
                from knowledgeops_agent.harness.permissions.settings import settings_view

                default_effort = settings_view(conversation)["reasoning_effort"]
                effort = body.reasoning_effort or default_effort
                reasoning = conversation.runtime_settings.get("reasoning_binding") if effort == default_effort else None
                if reasoning is None and freeze_reasoning:
                    reasoning = freeze_reasoning(effort)
                def save_start(run):
                    nonlocal task
                    task_row = session.get(ResearchTask, task["id"])
                    branch = session.get(ResearchBranch, task_row.writing_branch_id)
                    head = session.get(ResearchRevision, branch.head_revision_id)
                    task = {
                        **task_view(task_row, head, branch),
                        "plan_status": plan_status,
                        "initial_run_id": run["id"],
                        "initial_run": run,
                    }
                    # 回执随业务行先 flush，最后才取得会话事件序号叶子锁。
                    _save_receipt(session, key, request_hash, task)

                self.jobs.enqueue(
                    conversation_id, body.goal, session=session,
                    request_key="research-start:" + fingerprint([conversation_id, body.operation_id]),
                    publication_mode=body.publication_mode, knowledge_only=body.knowledge_only,
                    knowledge_mode=body.knowledge_mode, delegation=body.delegation,
                    reasoning=reasoning,
                    source_ids=selected, browser_mode=body.browser_mode, rag_scope=body.rag_scope,
                    collection_ids=body.collection_ids, budgets=body.budgets,
                    before_queued_projection=save_start,
                )
                return task
            _record_goal_message(session, conversation, task, body.goal)
            return _save_receipt(session, key, request_hash, task)

    def start_receipt(self, conversation_id, operation_id):
        with self.sessions() as session:
            conversation = session.get(Conversation, conversation_id)
            if conversation is None or conversation.deletion_state != "active":
                raise KeyError("没有找到可用的会话。")
            receipt = session.get(OperationReceipt, "research:start:" + fingerprint([conversation_id, operation_id]))
            return {"state": "accepted", "task": receipt.result} if receipt else {"state": "not_accepted"}

    def unbind_conversation(self, task_id: str, body: ResearchCommand):

        key = "research:conversation-unbind:" + fingerprint([task_id, body.operation_id])
        request_hash = fingerprint(body.expected_control_version)
        with self.sessions.begin() as session:
            lock_control(session)
            prior = _read_receipt(session, key, request_hash)
            if prior is not None:
                return prior
            task = session.get(ResearchTask, task_id, with_for_update=True)
            if task is None or task.deleted_at is not None:
                raise KeyError("没有找到该研发任务。")
            branch = session.get(ResearchBranch, task.writing_branch_id)
            if task.control_version != body.expected_control_version:
                raise ResearchConflict("control_conflict", "任务状态已变化，请重新核对后解除。", task=task, branch=branch)
            if task.home_conversation_id:
                _require_idle_research(session, task)
                if active := sessions_by_branch.active_for(session, branch.id):
                    sessions_by_branch.supersede(active)
                task.home_conversation_id = None
                task.control_version += 1
            head = session.get(ResearchRevision, branch.head_revision_id)
            return _save_receipt(session, key, request_hash, task_view(task, head, branch))

    def bind_conversation(self, task_id: str, body: BindResearchConversation):
        return self._change_conversation(task_id, body, "conversation-bind")

    def activate_conversation(self, task_id: str, body: ActivateBranchConversation):
        return self._change_conversation(task_id, body, "conversation-activate")

    def switch_write_branch(self, task_id: str, body: SwitchResearchWriteBranch):
        return self._change_conversation(task_id, body, "write-branch")

    def _change_conversation(self, task_id, body, action):
        from knowledgeops_agent.research.commits import _branch, _task, require_fresh_fork

        key = f"research:{action}:" + fingerprint([task_id, body.operation_id])
        payload = body.model_dump(exclude={"operation_id"})
        switching = action == "write-branch"
        if switching:
            # 新字段缺省时兼容已有切分支回执的指纹。
            payload = body.model_dump(exclude={"operation_id"}, exclude_defaults=True)
        request_hash = fingerprint(payload)
        with self.sessions.begin() as session:
            lock_control(session)
            prior = _read_receipt(session, key, request_hash)
            if prior is not None:
                return prior
            task = _task(session, task_id)
            current = _branch(session, task, task.writing_branch_id)
            if switching and task.write_version != body.expected_write_version:
                raise ResearchConflict("write_branch_conflict", "写入分支已变化，请重新核对后选择。")
            if not switching and task.control_version != body.expected_control_version:
                raise ResearchConflict("control_conflict", "任务状态已变化，请重新核对后关联。", task=task, branch=current)
            branch = _branch(session, task, body.branch_id or current.id)
            require_writable_branch(branch)
            head = session.get(ResearchRevision, branch.head_revision_id)
            reopening = action == "conversation-bind" and body.branch_id is not None and task.status in {"completed", "closed"}
            if reopening:
                require_fresh_fork(session, task, branch, head)
            elif task.status != "open" and (switching or branch.id != current.id):
                raise ResearchConflict("task_unavailable", "当前任务状态不允许切换写入分支。", task=task, branch=current)
            _require_idle_research(session, task)
            new_clean = (body.conversation_mode == "new_clean" if switching
                         else action == "conversation-bind" and body.mode == "new")
            if new_clean:
                from knowledgeops_agent.research.docs import (
                    append_metadata,
                    can_auto_sync_handoff,
                    sync_handoff_md,
                )

                if can_auto_sync_handoff(session, task, branch, head):
                    synced = sync_handoff_md(session, task, branch, head.state)
                    if synced != (head.state.get("handoff_md") or ""):
                        head = append_metadata(
                            session, task, branch, head, {"handoff_md": synced},
                            reason="新开干净会话前自动同步 HANDOFF.md 受管区",
                            origin="handoff_sync", actor="system",
                        )
                conversation = sessions_by_branch.create_clean(session, task, branch, body.title)
            else:
                conversation = sessions_by_branch.select_existing(session, task, branch, body.conversation_id)
            sessions_by_branch.set_entry(session, task, branch, conversation)
            if reopening:
                task.status = "open"
            return _save_receipt(session, key, request_hash, {
                "task": task_view(task, head, branch), "conversation": sessions_by_branch.summary(conversation),
            })

    def control(self, task_id: str, body: ControlResearch):
        key = "research:control:" + fingerprint([task_id, body.operation_id])
        request_hash = fingerprint(body.model_dump(exclude={"operation_id"}))
        with self.sessions.begin() as session:
            lock_control(session)
            task = session.get(ResearchTask, task_id, with_for_update=True)
            if task is None or task.deleted_at is not None:
                raise KeyError("没有找到该研发任务。")
            prior = _read_receipt(session, key, request_hash)
            if prior is not None:
                return prior
            branch = session.get(ResearchBranch, task.writing_branch_id)
            if task.control_version != body.expected_control_version:
                raise ResearchConflict("control_conflict", "任务状态已更新，请确认后重试。", task=task, branch=branch)
            previous, target = _CONTROL_TRANSITIONS[body.action]
            if task.status not in previous:
                raise ResearchConflict("task_unavailable", "当前状态不支持这个操作。", task=task, branch=branch)
            if body.action in ("reopen", "complete"):
                _require_idle_research(session, task)
            if body.action == "complete":
                if _has_delivery(session, task.id, ["finalizing", "blocked", "submitted"]):
                    raise ResearchConflict("task_busy", "请先处理待审成果。", task=task, branch=branch)
                if not _has_delivery(session, task.id, ["accepted"]):
                    raise ResearchConflict("no_accepted_delivery",
                        "当前研发任务尚无已验收成果，若需直接结束请使用「取消研发任务」。", task=task, branch=branch)
            task.status = target
            task.control_version += 1
            from knowledgeops_agent.research.execution import apply_control

            action = "cancel" if body.action == "complete" else body.action
            apply_control(session, self.jobs or RunService(self.sessions), task, action)
            head = session.get(ResearchRevision, branch.head_revision_id)
            return _save_receipt(session, key, request_hash, task_view(task, head, branch))

    def delete(self, task_id: str, body: ResearchCommand):
        """撤除任务入口和资产保留根，保留回执和被其他内容引用的固定版本。"""
        key = "research:delete:" + fingerprint([task_id, body.operation_id])
        request_hash = fingerprint(body.expected_control_version)
        with self.sessions.begin() as session:
            lock_control(session)
            prior = _read_receipt(session, key, request_hash)
            if prior is not None:
                return prior
            task = session.get(ResearchTask, task_id, with_for_update=True)
            if task is None:
                raise KeyError("没有找到该研发任务。")
            if task.deleted_at is None:
                if task.control_version != body.expected_control_version:
                    branch = session.get(ResearchBranch, task.writing_branch_id)
                    raise ResearchConflict("control_conflict", "任务状态已更新，请复核后删除。", task=task, branch=branch)
                task.deleted_at = utcnow()
                task.status = "closed"
                task.home_conversation_id = None
                task.control_version += 1
                from knowledgeops_agent.research.execution import apply_control

                apply_control(session, self.jobs or RunService(self.sessions), task, "cancel")
            return _save_receipt(session, key, request_hash, {"id": task.id, "deleted": True})

    def method_settings(self, body=None):
        from knowledgeops_agent.research.methods import deployment_bundle, settings_view

        with self.sessions.begin() as session:
            if body is not None:
                lock_control(session)
                row = session.get(ResearchMethodSettings, "default", with_for_update=True)
                if row is None:
                    row = ResearchMethodSettings(id="default", revision=1, methods=deployment_bundle()["methods"])
                    session.add(row)
                if row.revision != body.expected_revision:
                    conflict = ResearchConflict("revision_conflict", f"全局提示词已更新至第 {row.revision} 版，请重新加载。")
                    conflict.latest["revision"] = row.revision
                    raise conflict
                row.methods = {**row.methods, **body.methods}
                row.revision += 1
                row.updated_at = utcnow()
                session.flush()
            return settings_view(session)

    def set_focus(self, task_id: str, body: SetResearchFocus):
        """用户纠正和固定能力使用同一固定版本合同，已有运行不得沿用旧判断。"""
        from knowledgeops_agent.research.focus_skills import available
        from knowledgeops_agent.research.methods import PHASE_LABELS, canonical_capabilities

        key = "research:focus:" + fingerprint([task_id, body.operation_id])
        payload = body.model_dump(exclude={"operation_id"})
        if payload.get("branch_id") is None:
            payload.pop("branch_id", None)
        # 新增可选字段缺省时，沿用旧客户端操作回执的原请求指纹。
        for field in ("custom_instructions", "skill_names", "stage_prompts"):
            if not payload[field]:
                del payload[field]
        request_hash = fingerprint(payload)
        with self.sessions.begin() as session:
            lock_control(session)
            task = session.get(ResearchTask, task_id, with_for_update=True)
            if task is None or task.deleted_at is not None:
                raise KeyError("没有找到该研发任务。")
            prior = _read_receipt(session, key, request_hash)
            if prior is not None:
                return prior
            branch = session.get(ResearchBranch, body.branch_id or task.writing_branch_id, with_for_update=True)
            if branch is None or branch.task_id != task.id:
                raise KeyError("没有找到该任务的研发分支。")
            require_writable_branch(branch)
            if body.expected_control_version != task.control_version:
                raise ResearchConflict("control_conflict", "任务状态已变化，请核对最新版。", task=task, branch=branch)
            if body.expected_revision_id != branch.head_revision_id:
                raise ResearchConflict("revision_conflict", "研究焦点已变化，请核对最新版。", task=task, branch=branch)
            if task.status != "open" or branch.pending_delivery_id:
                raise ResearchConflict("task_unavailable", "当前任务状态不允许调整研究焦点。")
            head = session.get(ResearchRevision, branch.head_revision_id)
            active = canonical_capabilities(body.capabilities)
            skill_names = list(dict.fromkeys(body.skill_names))
            unavailable = set(skill_names) - {item["name"] for item in available(session, names=skill_names)}
            if unavailable:
                raise FocusSkillUnavailable(f"以下受管技能未启用或不存在：{', '.join(sorted(unavailable))}")
            mode = "锁定" if body.pinned else "自动推进"
            reason = body.reason or f"调整阶段与方法：{PHASE_LABELS[body.phase]}（{mode}）"
            state = {
                **head.state,
                "phase": body.phase,
                "active_capabilities": active,
                "phase_pinned": body.pinned,
                "custom_instructions": body.custom_instructions,
                "skill_names": skill_names,
                "capability_override": active if body.pinned and active else None,
                "capability_source": "user",
                "capability_reason": reason,
            }
            if body.stage_prompts:
                from knowledgeops_agent.research.methods import fixed_bundle, freeze

                ref = head.state.get("method_bundle_ref")
                packet = fixed_bundle(session, ref) if ref else {}
                base = packet["methods"] if packet.get("version") == 2 else {}
                state["method_bundle_ref"] = freeze(session, {**base, **body.stage_prompts})
            if state != head.state:
                head = _append(session, branch, state, parent=head, reason=reason, origin="focus_edit")
                notify_revision(session, task, branch, head)
            return _save_receipt(session, key, request_hash, task_view(task, head, branch))

    def get(self, task_id, branch_id=None):
        with self.sessions() as session:
            task = session.scalar(select(ResearchTask).where(
                ResearchTask.id == task_id, ResearchTask.deleted_at.is_(None),
            ))
            if task is None:
                raise KeyError("没有找到该研发任务。")
            writing = session.get(ResearchBranch, task.writing_branch_id)
            branch = session.get(ResearchBranch, branch_id) if branch_id is not None else writing
            if branch is None or branch.task_id != task.id:
                raise KeyError("没有找到该任务的研发分支。")
            head = session.get(ResearchRevision, branch.head_revision_id)
            from knowledgeops_agent.research.workbench import project

            return {
                **task_view(task, head, branch),
                "write_branch_name": writing.name if writing is not None else branch.name,
                "viewed_branch_id": branch.id,
                "viewed_branch_name": branch.name,
                "viewed_branch_archived": branch.archived_at is not None,
                "workbench": project(session, task, head, branch),
            }

    def for_conversation(self, conversation_id):
        with self.sessions() as session:
            conversation = session.get(Conversation, conversation_id)
            if conversation is None or conversation.deletion_state != "active":
                raise KeyError("没有找到可用的会话。")
            from knowledgeops_agent.persistence.models import ResearchBranchConversation
            from knowledgeops_agent.research.workbench import project

            link = ResearchBranchConversation
            found = session.execute(select(ResearchTask, ResearchRevision, ResearchBranch, link).join(
                link, link.research_task_id == ResearchTask.id,
            ).join(
                ResearchBranch, ResearchBranch.id == link.branch_id,
            ).join(ResearchRevision, ResearchRevision.id == ResearchBranch.head_revision_id).where(
                ResearchTask.deleted_at.is_(None), link.conversation_id == conversation_id,
            )).one_or_none()
            if found is None:
                return None
            task, head, branch, relation = found
            writing = session.get(ResearchBranch, task.writing_branch_id)
            return {
                **task_view(task, head, branch),
                "write_branch_name": writing.name,
                "viewed_branch_id": branch.id,
                "viewed_branch_name": branch.name,
                "viewed_branch_archived": branch.archived_at is not None,
                "workbench": project(session, task, head, branch),
                "conversation_role": relation.status,
                "conversation_branch_id": branch.id,
                "conversation_branch_name": branch.name,
                "active_conversation": sessions_by_branch.branch_view(session, branch)["active_conversation"],
            }

    def tasks(self, limit, before):
        with self.sessions() as session:
            query = (
                select(ResearchTask)
                .where(ResearchTask.deleted_at.is_(None))
                .order_by(
                    ResearchTask.created_at.desc(),
                    ResearchTask.id.desc(),
                )
                .limit(limit + 1)
            )
            if before is not None:
                anchor = session.get(ResearchTask, before)
                if anchor is None:
                    raise KeyError("没有找到该研发任务的列表定位。")
                query = query.where(
                    tuple_(ResearchTask.created_at, ResearchTask.id)
                    < (anchor.created_at, anchor.id)
                )
            rows = list(session.scalars(query))
            items = [
                {
                    "id": task.id,
                    "title": task.title,
                    "home_conversation_id": task.home_conversation_id,
                    "created_at": task.created_at.isoformat(),
                    "control_version": task.control_version,
                    "status": task.status,
                }
                for task in rows[:limit]
            ]
            return {"items": items, "next_cursor": items[-1]["id"] if len(rows) > limit else None}

    def revision(self, task_id, branch_id, revision_id):
        with self.sessions() as session:
            row = session.scalar(
                select(ResearchRevision)
                .join(
                    ResearchBranch,
                    ResearchBranch.id == ResearchRevision.branch_id,
                )
                .where(
                    ResearchBranch.task_id == task_id,
                    ResearchBranch.id == branch_id,
                    ResearchRevision.id == revision_id,
                )
            )
            if row is None:
                raise KeyError("没有找到该研究分支的固定修订。")
            task = session.get(ResearchTask, task_id)
            if task is None or task.deleted_at is not None:
                raise KeyError("该固定修订已随研发任务移除。")
            return revision_view(row)

    def revisions(self, task_id, branch_id, limit, before):
        with self.sessions() as session:
            branch = session.get(ResearchBranch, branch_id)
            task = session.get(ResearchTask, task_id)
            if branch is None or branch.task_id != task_id or task is None or task.deleted_at is not None:
                raise KeyError("没有找到该任务的研究分支。")
            query = select(ResearchRevision).where(ResearchRevision.branch_id == branch_id)
            if before is not None:
                query = query.where(ResearchRevision.number < before)
            rows = list(
                session.scalars(query.order_by(ResearchRevision.number.desc()).limit(limit + 1))
            )
            items = [
                {
                    "id": row.id,
                    "number": row.number,
                    "reason": row.reason,
                    "created_at": row.created_at.isoformat(),
                }
                for row in rows[:limit]
            ]
            return {
                "items": items,
                "next_before": items[-1]["number"] if len(rows) > limit else None,
            }
