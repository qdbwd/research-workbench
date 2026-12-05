"""显式引导的持久投递与安全点协议；普通排队消息不会进入当前任务。

请求引导先锁当前root并撤下写入许可。模型调用不能持有事务锁，解释完成后
再校验代次/授权epoch。新消息与发布争锁：先提交的事务决定是否已发生写入。
"""

from langchain.agents.middleware import AgentMiddleware, hook_config
from langchain_core.messages import AIMessage, HumanMessage, ToolMessage
from sqlalchemy import delete, select
from sqlalchemy.dialects.postgresql import insert

from knowledgeops_agent.app.conversations import fingerprint, touch_messages
from knowledgeops_agent.app.lifecycle.access import require_readable_run
from knowledgeops_agent.app.runs.control import lock_control
from knowledgeops_agent.app.runs.queued_message import require_queued_message
from knowledgeops_agent.harness.sandbox.receipts import invalidate_prepared_files
from knowledgeops_agent.persistence.models import (
    ChatMessage,
    Conversation,
    MessageDelivery,
    OperationReceipt,
    Run,
    RunDispatch,
    RunEvent,
    TaskGrant,
)


def view(delivery: MessageDelivery) -> dict:
    return {
        "id": delivery.id,
        "message_id": delivery.message_id,
        "source_run_id": delivery.source_run_id,
        "target_root_id": delivery.target_root_id,
        "target_generation": delivery.target_generation,
        "authority_epoch": delivery.authority_epoch,
        "user_sequence": delivery.user_sequence,
        "status": delivery.status,
        "result": delivery.result,
    }


def _route(jobs, session, target, message, *, source=None, request_key=None) -> dict:
    from knowledgeops_agent.app.runs.questions import invalidate_inputs
    from knowledgeops_agent.persistence.models import ExecutionAction

    target.authority_epoch += 1
    invalidate_inputs(session, root_id=target.id)
    for action in session.scalars(select(ExecutionAction).where(
        ExecutionAction.root_id == target.id,
        ExecutionAction.status.in_(["pending", "reviewing", "approved"]),
    )):
        action.status = "invalidated"
    invalidate_prepared_files(session, root_id=target.id, reason="新的用户引导撤回原文件操作")
    delivery = MessageDelivery(
        message_id=message.id, source_run_id=source.id if source else None, target_root_id=target.id,
        target_generation=target.generation, authority_epoch=target.authority_epoch,
        user_sequence=message.user_sequence, request_key=request_key,
    )
    session.add(delivery)
    session.flush()
    touch_messages(session, target.conversation_id, activity_at=message.created_at if source is None else None)
    # 目标的写入许可等待新的真人引导解释后决定。
    grant_roots = [target.id, source.id] if source else [target.id]
    session.execute(delete(TaskGrant).where(TaskGrant.root_id.in_(grant_roots)))
    result = view(delivery)
    if source:
        from knowledgeops_agent.research.autonomy import restore_latest_root

        session.execute(delete(RunDispatch).where(RunDispatch.run_id == source.id))
        source.status, source.cancel_requested = "cancelled", True
        source.stop_reason = "消息已转为当前运行的引导，不再作为独立任务执行"
        source.finished_at = jobs.now()
        source.outcome = {
            "kind": "guidance", "queue_disposition": "promoted", "delivery_id": delivery.id,
            "target_root_id": target.id, "target_generation": target.generation,
        }
        restore_latest_root(session, source)
        jobs._event(session, source, "guidance_routed", result)
        jobs._event(session, source, "queue_withdrawn", {"message_id": message.id, "status": "cancelled"})
        pending = result
    else:
        pending = {
            **result,
            "publication_context": jobs._freeze_publication_context(session, message, target.learning_task_id),
        }
    jobs._event(session, target, "guidance_pending", pending)
    return result


def request_guidance(jobs, queued_id: str, *, target_id: str, target_generation: int) -> dict:
    """用户入口的转换是原子的；错误目标保持原消息排队，重复转换返回同一回执。"""
    if queued_id == target_id:
        raise ValueError("引导消息必须来自独立的排队消息")
    with jobs.sessions.begin() as session:
        target = jobs._locked(session, target_id)
        queued = jobs._locked(session, queued_id)
        prior = session.scalar(
            select(MessageDelivery).where(MessageDelivery.source_run_id == queued_id)
        )
        if prior:
            if prior.target_root_id != target_id or target_generation not in {
                prior.target_generation,
                queued.outcome.get("target_generation"),
            }:
                raise ValueError("该消息已投递给另一个运行代次")
            return view(prior)
        waiting = (
            target.status == "interrupted" and target.outcome.get("kind") == "waiting_approval"
        )
        if (
            target.parent_id
            or (target.status not in {"running", "paused", "waiting_input", "waiting_children"} and not waiting)
            or target.cancel_requested
            or target.generation != target_generation
        ):
            raise ValueError("目标运行或代次已变化，原消息仍保持排队")
        if not queued.conversation_id or queued.conversation_id != target.conversation_id:
            raise ValueError("只能引导同一会话的当前运行")
        message = require_queued_message(session, queued)
        status = "waiting_approval" if waiting else target.status
        result = _route(jobs, session, target, message, source=queued)
        _wake_waiting(jobs, session, target, status)
        return result


def _wake_waiting(jobs, session, target, status):
    # 等待状态、被撤回的输入及新消息必须与继续执行的外盒同时落盘。
    if status not in {"waiting_approval", "waiting_input", "waiting_children"}:
        return
    session.flush()
    if status == "waiting_approval":
        from knowledgeops_agent.harness.permissions.approvals import queue_after_decisions

        queue_after_decisions(jobs, target.id, session=session)
    elif status == "waiting_input":
        from knowledgeops_agent.app.runs.questions import queue_after_answers

        queue_after_answers(jobs, target.id, session=session)
    else:
        from knowledgeops_agent.app.runs.children import queue_if_ready

        queue_if_ready(jobs, session, target)


def _resume_research(session, jobs, run, binding):
    from knowledgeops_agent.app.runs.service import RunStopped
    from knowledgeops_agent.persistence.models import ResearchTask
    from knowledgeops_agent.research.execution import (
        check_resume_binding,
        paused_runs_for_resume,
        resume_paused_runs,
    )

    unavailable = "研发状态、简报或授权已变化。请放弃这次暂停，或在新会话下继续。"
    task = session.get(ResearchTask, binding["task_id"], with_for_update=True)
    if task is None or task.deleted_at is not None or task.home_conversation_id != run.conversation_id:
        raise ValueError(unavailable)
    if task.status == "paused":
        # 只接受暂停前的写入上下文。不得将旧版本或审阅模式悄悄升级为写入。
        if binding.get("review_only") or task.control_version != binding["control_version"] + 1:
            raise ValueError(unavailable)
        siblings = paused_runs_for_resume(session, task, exclude_run_id=run.id)
        task.status, task.control_version = "open", task.control_version + 1
        run.input_data = {
            **run.input_data, "research": {**binding, "control_version": task.control_version},
        }
        resume_paused_runs(session, jobs, task, siblings)
    try:
        check_resume_binding(session, jobs, run)
    except RunStopped as exc:
        raise ValueError(f"{exc} {unavailable}") from exc


def _steer_key(run_id: str, request_key: str) -> str:
    return "run:steer:" + fingerprint([run_id, request_key])


def _prior_steer(session, run_id, request_key):
    return session.get(OperationReceipt, _steer_key(run_id, request_key)) or session.get(
        OperationReceipt, "run:guide-and-resume:" + fingerprint([run_id, request_key]),
    )


def _steer_response(receipt: dict) -> dict:
    delivery = receipt.get("delivery") or receipt["guidance"]
    return {**{key: receipt[key] for key in ("run_id", "generation", "status")}, "delivery": delivery}


def steer_receipt(jobs, run_id: str, request_key: str, *, resumed_only=False) -> dict:
    with jobs.sessions() as session:
        require_readable_run(session, session.get(Run, run_id))
        prior = _prior_steer(session, run_id, request_key)
        if prior is None or (resumed_only and not prior.result.get("resume", True)):
            return {"state": "not_accepted"}
        result = {"state": "accepted", "run_id": run_id}
        if not resumed_only:
            result["delivery"] = _steer_response(prior.result)["delivery"]
        return result


def _resume_with_steer(jobs, ledger, session, run):
    from knowledgeops_agent.app.runs.service import GUIDED_RESUME_GENERATION

    usage = ledger.summary(run.id)
    # 不申请新额度。独立账本与运行预算共同限制原有剩余额度。
    limit = min(run.budgets["model_requests"], usage["root_limit"] or run.budgets["model_requests"])
    if usage["root_used"] >= limit:
        raise ValueError("原任务剩余模型请求额度不足，不能引导并恢复。")
    if binding := run.input_data.get("research"):
        _resume_research(session, jobs, run, binding)
    resumed = jobs.resume(run.id, session=session, invalidate_pending_guidance=True)
    run.outcome = {**run.outcome, GUIDED_RESUME_GENERATION: resumed["generation"]}


def steer(jobs, ledger, run_id: str, *, request_key: str, expected_generation: int,
          content: str, resume: bool = False) -> dict:
    """真人原话、回执、授权失效及可选的新代次恢复事务一次提交。"""
    from knowledgeops_agent.app.lifecycle.references import replace_references

    if not content.strip() or len(content) > 20_000 or not 1 <= len(request_key) <= 200:
        raise ValueError("引导须为不超过 20000 字符的非空内容，并提供有效的操作编号")
    request_hash = fingerprint([expected_generation, content, resume])
    with jobs.sessions.begin() as session:
        lock_control(session)
        prior = _prior_steer(session, run_id, request_key)
        if prior is not None:
            require_readable_run(session, session.get(Run, run_id))
            expected_hash = (fingerprint([expected_generation, content])
                             if resume and "guidance" in prior.result else request_hash)
            if prior.request_hash != expected_hash:
                raise ValueError("同一个操作编号已用于不同的引导请求。")
            return _steer_response(prior.result)
        run = jobs._locked(session, run_id)
        waiting = run.status == "interrupted" and run.outcome.get("kind") == "waiting_approval"
        status = "waiting_approval" if waiting else run.status
        editable = {"paused"} if resume else {"running", "waiting_input", "waiting_children", "waiting_approval"}
        if (run.parent_id or run.kind != "agent" or status not in editable
                or run.cancel_requested or run.generation != expected_generation):
            raise ValueError("运行状态或代次已变化，请刷新后重新引导。")
        conversation = session.get(Conversation, run.conversation_id, with_for_update=True) if run.conversation_id else None
        if conversation is None or conversation.deletion_state != "active" or conversation.archived_at is not None:
            raise ValueError("只有未归档会话中的运行可以引导。")
        if resume:
            _resume_with_steer(jobs, ledger, session, run)
        conversation.user_sequence += 1
        user = ChatMessage(
            conversation_id=conversation.id, run_id=run.id, role="user", content=content,
            user_sequence=conversation.user_sequence, created_at=jobs.now(),
        )
        session.add(user)
        session.flush()
        replace_references(session, "message", user.id, content)
        delivery = _route(jobs, session, run, user, request_key=request_key)
        _wake_waiting(jobs, session, run, status)
        delivery = view(session.get(MessageDelivery, delivery["id"]))
        result = {"run_id": run.id, "generation": run.generation, "status": run.status, "delivery": delivery}
        session.add(OperationReceipt(
            operation_key=_steer_key(run_id, request_key), request_hash=request_hash,
            result={**result, "resume": resume},
        ))
    return result


def guide_and_resume_receipt(jobs, run_id: str, request_key: str) -> dict:
    return steer_receipt(jobs, run_id, request_key, resumed_only=True)


def guide_and_resume(jobs, ledger, run_id: str, *, request_key: str, expected_generation: int, message: str) -> dict:
    """旧 HTTP 入口仍返回原字段，运行和投递走共同的 steer 事务。"""
    result = steer(jobs, ledger, run_id, request_key=request_key,
                   expected_generation=expected_generation, content=message, resume=True)
    return {**{key: result[key] for key in ("run_id", "generation", "status")}, "guidance": result["delivery"]}


def deliveries(jobs, root_id: str) -> list[dict]:
    with jobs.sessions() as session:
        return [
            view(row)
            for row in session.scalars(
                select(MessageDelivery)
                .where(MessageDelivery.target_root_id == root_id)
                .order_by(MessageDelivery.authority_epoch)
            )
        ]


def invalidate_pending(jobs, session, run, *, reason: str) -> bool:
    """只撤回未应用的真人引导，应用过的真实对话历史不变。"""
    stale = list(
        session.scalars(
            select(MessageDelivery).where(
                MessageDelivery.target_root_id == run.id, MessageDelivery.status == "pending"
            )
        )
    )
    for delivery in stale:
        delivery.status = "stale"
        delivery.result = {"reason": reason}
        jobs._event(session, run, "guidance_stale", view(delivery))
    return bool(stale)


def invalidate_on_resume(jobs, session, run) -> None:
    """旧代次未应用的投递不会暗中进入新代次。"""
    if invalidate_pending(jobs, session, run,
                          reason="目标已恢复到新代次，此条未应用；如仍需引导请重新发送并选择。"):
        session.execute(delete(TaskGrant).where(TaskGrant.root_id == run.id))
        run.applied_authority_epoch = run.authority_epoch
        jobs._event(
            session,
            run,
            "publication_intent",
            {
                "mode": "ask",
                "published_ids": [],
                "continue_task": True,
                "authority_epoch": run.authority_epoch,
                "authorization_error": "旧代次引导未应用，写入许可已撤下。",
            },
        )


def pending_payload(jobs, delivery: dict) -> dict:
    """每条真实原话独立解释；默认模式来自本root已应用决定，不从模型历史恢复。"""
    with jobs.sessions() as session:
        message = session.get(ChatMessage, delivery["message_id"])
        if delivery["source_run_id"] is None:
            received = session.scalar(select(RunEvent).where(
                RunEvent.run_id == delivery["target_root_id"], RunEvent.kind == "guidance_pending",
                RunEvent.data["id"].as_string() == delivery["id"],
            ))
        else:
            received = session.scalar(select(RunEvent).where(
                RunEvent.run_id == delivery["source_run_id"], RunEvent.kind.in_(["queued", "guidance_received"]),
            ))
        frozen = received.data.get("publication_context", {}) if received else {}
        events = list(
            session.scalars(
                select(RunEvent)
                .where(
                    RunEvent.run_id == delivery["target_root_id"],
                    RunEvent.kind == "publication_intent",
                )
                .order_by(RunEvent.sequence.desc())
            )
        )
        prior: dict = next(
            (
                event.data
                for event in events
                if event.data.get("authority_epoch", 0) < delivery["authority_epoch"]
            ),
            {},
        )
        root = jobs.get_run(delivery["target_root_id"])
        return {
            "message": {"id": message.id, "content": message.content},
            "root_id": delivery["target_root_id"],
            "ui_mode": prior.get("mode", root["input"]["publication_mode"]),
            "candidates": frozen.get("candidates", []),
            "candidates_truncated": frozen.get("candidates_truncated", False),
            "known_preferences": frozen.get("known_preferences", []),
            **({"memory_categories": frozen["memory_categories"]} if "memory_categories" in frozen else {}),
            "learning_context": frozen.get("learning_context", {}),
        }


def apply_decision(context, delivery: dict, result: dict) -> dict:
    """解释结果仅在相同运行代次和顺序内生效；比它新的消息仍保持写入屏障。"""
    jobs = context.jobs
    with jobs.sessions.begin() as session:
        run = jobs._active_root_guard(session, context.root_id, context.worker_id)
        row = session.get(MessageDelivery, delivery["id"])
        if row is None or row.target_root_id != run.id:
            raise ValueError("引导记录不存在")
        if row.status == "applied":
            return row.result
        if row.status != "pending" or row.target_generation != run.generation:
            raise ValueError("引导的目标代次已失效")
        earlier = session.scalar(
            select(MessageDelivery.id)
            .where(
                MessageDelivery.target_root_id == run.id,
                MessageDelivery.status == "pending",
                MessageDelivery.authority_epoch < row.authority_epoch,
            )
            .limit(1)
        )
        if earlier:
            raise ValueError("必须先处理较早的引导")
        result = {**result, "authority_epoch": row.authority_epoch}
        row.status, row.result = "applied", result
        run.applied_authority_epoch = row.authority_epoch
        session.execute(delete(TaskGrant).where(TaskGrant.root_id == run.id))
        if result["mode"] == "direct" and run.authority_epoch == row.authority_epoch:
            session.execute(insert(TaskGrant).values(root_id=run.id, mode="direct", actor="user"))
        jobs._event(session, run, "publication_intent", result)
        jobs._event(session, run, "guidance_applied", view(row))
    from knowledgeops_agent.app.runs.questions import queue_after_answers

    queue_after_answers(jobs, context.root_id)
    return result


def applied_messages(jobs, root_id: str) -> list[dict]:
    """原始真人消息与应用回执配对。撤回/失败的投递不伪装为已看到的指令。"""
    with jobs.sessions() as session:
        rows = session.execute(
            select(MessageDelivery, ChatMessage)
            .join(ChatMessage, ChatMessage.id == MessageDelivery.message_id)
            .where(
                MessageDelivery.target_root_id == root_id,
                MessageDelivery.status == "applied",
            )
            .order_by(MessageDelivery.authority_epoch)
        )
        return [
            {
                "id": message.id,
                "content": message.content,
                "sequence": delivery.user_sequence,
                "authority_epoch": delivery.authority_epoch,
            }
            for delivery, message in rows
        ]


class GuidanceMiddleware(AgentMiddleware):
    """复用LangChain模型前后钩子，事务回执与确定消息ID弥合DB/checkpoint提交间隙。

    新指令在before_model处理；若在模型请求中到达，after_model取消尚未执行的
    工具提案，补齐明确未执行的ToolMessage，再回到安全点。不会伪称撤销已执行动作。
    """

    def before_model(self, state, runtime):
        from knowledgeops_agent.knowledge.intent import (
            interpret_user_intent,
            publish_approved_intent,
        )

        context = runtime.context
        if context.run_id != context.root_id:
            return None
        root = context.jobs.guard(context.run_id, worker_id=context.worker_id)
        for delivery in deliveries(context.jobs, context.root_id):
            if (
                delivery["status"] == "pending"
                and delivery["target_generation"] == root["generation"]
            ):
                result = interpret_user_intent(context, pending_payload(context.jobs, delivery))
                apply_decision(context, delivery, result)
        result = context.jobs.publication_intent(context.root_id)
        if result:
            publish_approved_intent(context, result)
        # 即使DB已应用、图节点尚未checkpoint就崩溃，也从真实回执重新构造同ID消息。
        known = {message.id for message in state["messages"]}
        applied = applied_messages(context.jobs, context.root_id)
        messages = [
            HumanMessage(row["content"], id="guidance-" + row["id"])
            for row in applied
            if "guidance-" + row["id"] not in known
        ]
        latest = context.jobs.guard(context.run_id, worker_id=context.worker_id)
        update = {"decision_authority_epoch": latest["applied_authority_epoch"]}
        if messages:
            update.update(
                {
                    "messages": messages,
                    "guidance_seen_sequence": max(row["sequence"] for row in applied),
                    "final_response_feedback": [],
                    "answer_repair_count": 0,
                    "protocol_repair_count": 0,
                }
            )
        return update

    def _pending(self, context) -> bool:
        if context.run_id != context.root_id:
            return False
        root = context.jobs.guard(context.run_id, worker_id=context.worker_id)
        return root["authority_epoch"] != root["applied_authority_epoch"]

    @hook_config(can_jump_to=["model"])
    def after_model(self, state, runtime):
        if not self._pending(runtime.context):
            return None
        last = state["messages"][-1]
        calls = last.tool_calls if isinstance(last, AIMessage) else []
        if any(not call.get("id") for call in calls):
            raise ValueError("模型工具提议缺少调用ID，不能可靠构造引导后的协议记录")
        for call in calls:
            runtime.context.jobs.append_event(runtime.context.run_id, "tool_skipped", {
                "tool_call_id": call["id"], "name": call["name"], "status": "skipped",
            })
        return {
            "messages": [
                ToolMessage(
                    "未执行：收到新的用户引导，先重新判断下一步。",
                    tool_call_id=call["id"],
                    name=call["name"],
                    status="error",
                    id=f"guidance-skip-{call['id']}",
                )
                for call in calls
            ],
            "jump_to": "model",
            "final_response_feedback": [],
        }

    @hook_config(can_jump_to=["model"])
    def after_agent(self, state, runtime):
        # 最后一次模型钩子之后、终态之前到达的消息仍有一次安全点机会。
        return {"jump_to": "model"} if self._pending(runtime.context) else None
