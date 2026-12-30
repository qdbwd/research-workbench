"""有界对话事件投影。诊断日志和模型历史仍由原模块维护。"""

import json

from sqlalchemy import select

from knowledgeops_agent.app.conversations import message_view
from knowledgeops_agent.app.runs.watchdog import STALL_REASON
from knowledgeops_agent.persistence.models import (
    ChatMessage,
    ConversationEvent,
    ExecutionAction,
    MCPCall,
    MessageDelivery,
    Run,
    RunEvent,
    RunQuestion,
)

TURN_EVENTS = {
    "queued": "turn_queued", "started": "turn_started", "paused": "turn_paused",
    "resumed": "turn_resumed", "approval_resumed": "turn_resumed", "input_ready": "turn_resumed",
    "children_ready": "turn_resumed", "guidance_ready": "turn_resumed",
    "waiting_input": "turn_waiting", "waiting_children": "turn_waiting",
    "research_delivery_draining": "turn_waiting", "finished": "turn_finished",
    "cancel_requested": "turn_cancelled", "interrupted": "turn_interrupted",
    "execution_reconciliation_required": "turn_interrupted", "pause_requested": "turn_waiting",
    "queue_updated": "queue_updated", "queue_withdrawn": "queue_withdrawn",
}
STEER_EVENTS = {"guidance_pending": "steer_received", "guidance_applied": "steer_applied", "guidance_stale": "steer_stale"}
PROMPT_EVENTS = {
    "question_pending": "question_opened", "question_answered": "question_resolved",
    "approval_required": "approval_opened", "approval_resolved": "approval_resolved",
    "approval_invalidated": "approval_resolved",
    "mcp_prepared": "approval_opened", "mcp_reviewed": "approval_opened", "mcp_decision": "approval_resolved",
}
MODEL_EVENTS = {"model_retrying", "model_fallback", "model_started", "reasoning_delta", "model_delta", "model_finished", "model_aborted"}
TOOL_EVENTS = {"tool_started", "tool_finished", "tool_replayed", "tool_skipped", "browser_capture"}
CHILD_EVENTS = {"child_started", "child_updated", "child_finished", "child_dispatched"}
PROJECTED = set(TURN_EVENTS) | set(STEER_EVENTS) | set(PROMPT_EVENTS) | MODEL_EVENTS | TOOL_EVENTS | CHILD_EVENTS


def original_message(session, run_id):
    # 直接引导与起始消息共用 run_id，按最早真人序号锚定本轮首发。
    return session.scalar(select(ChatMessage).where(
        ChatMessage.run_id == run_id, ChatMessage.role == "user",
        ~select(MessageDelivery.id).where(MessageDelivery.message_id == ChatMessage.id).exists(),
    ).order_by(ChatMessage.user_sequence, ChatMessage.created_at, ChatMessage.id).limit(1))


def turn_fields(run):
    return {
        "id": run.id, "root_id": run.root_id, "parent_id": run.parent_id,
        "conversation_id": run.conversation_id, "conversation_sequence": run.conversation_sequence,
        "execution_sequence": run.execution_sequence, "checkpoint_id": run.checkpoint_id,
        "request_key": run.request_key, "kind": run.kind, "origin": run.origin,
        "task": run.task, "status": run.status, "generation": run.generation, "result_version": run.result_version,
        "stop_reason": run.stop_reason, "cancel_requested": run.cancel_requested,
        "details_available": run.lifecycle_state == "active", "lifecycle_state": run.lifecycle_state,
        "resumable": run.lifecycle_state == "active" and run.format_version == 2 and (
            run.status == "paused" or (
                run.status == "interrupted"
                and run.stop_reason in {"服务重启，等待用户明确恢复", STALL_REASON}
                and run.outcome.get("kind") not in {"waiting_approval", "execution_unknown", "research_finalizing"}
            )
        ),
        "created_at": run.created_at.isoformat(),
        "finished_at": run.finished_at.isoformat() if run.finished_at else None,
        "budgets": run.budgets, "tool_calls": run.tool_calls, "searches": run.searches,
        "active_ms": run.active_ms, "last_event": run.event_sequence,
        "outcome": {key: value for key, value in run.outcome.items() if key in {
            "kind", "draft_ids", "published_ids", "reference_citations", "source_id", "source_version_id",
            "research_task_id", "message", "research_delivery_id", "target_root_id",
        }},
        "input": {key: value for key, value in run.input_data.items() if key in {
            "research", "publication_mode", "knowledge_only", "delegation", "source_ids",
        }},
    }


def is_queue_candidate(run):
    return (run.kind == "agent" and run.origin == "human" and run.status == "queued"
            and run.execution_sequence is None and run.conversation_sequence is not None)


def primary_queue_id(session, cid):
    """有一轮占用同会话时，所有后续未领真人消息都留在托盘。"""
    open_turn = session.scalar(select(Run.id).where(
        Run.conversation_id == cid, Run.parent_id.is_(None), Run.kind != "evolution_review",
        Run.cancel_requested.is_(False),
        (Run.status.in_(("running", "waiting_input", "waiting_children")))
        | ((Run.status == "queued") & (Run.execution_sequence.is_not(None)))
        | ((Run.status == "interrupted") & Run.outcome["kind"].astext.in_(("waiting_approval", "execution_unknown"))),
    ).limit(1))
    if open_turn:
        return None
    primary = session.scalar(select(Run.id).where(
        Run.conversation_id == cid, Run.parent_id.is_(None), Run.status == "queued",
        Run.kind == "agent", Run.origin == "human", Run.execution_sequence.is_(None),
        Run.conversation_sequence.is_not(None),
    ).order_by(Run.conversation_sequence).limit(1))
    behind = session.scalar(select(ConversationEvent.data["turn"]["queued_behind"].as_boolean()).where(
        ConversationEvent.conversation_id == cid, ConversationEvent.run_id == primary,
        ConversationEvent.kind == "turn_queued",
    ).order_by(ConversationEvent.sequence).limit(1)) if primary else None
    return None if behind else primary


def queue_item(run, message):
    return {"attachments": message_view(message)["attachments"] if message else [],
            "id": run.id, "run_id": run.id, "message_id": message.id if message else None,
            "conversation_sequence": run.conversation_sequence,
            "content": message.content if message else run.task, "task": run.task,
            "created_at": run.created_at.isoformat()}


def _step_key(session, row):
    if row.data.get("call_id"):
        return row.data["call_id"]
    if row.kind == "model_started":
        return str(row.sequence)
    started = session.scalar(select(RunEvent).where(
        RunEvent.run_id == row.run_id, RunEvent.kind == "model_started", RunEvent.sequence <= row.sequence,
    ).order_by(RunEvent.sequence.desc()).limit(1))
    return (started.data.get("call_id") or str(started.sequence)) if started else None


def _item(kind, identity, **fields):
    return {"item": {"id": identity, "kind": kind, **fields}}


def plan_item(row: RunQuestion) -> dict:
    """实时与历史投影共用问题快照，避免读取后续已变更的分支正文。"""
    return _item(
        "plan_proposal", f"plan:{row.id}", question_id=row.id, request=row.request,
        answer=row.answer, resolved_at=row.updated_at.isoformat() if row.updated_at else None,
        status="completed",
    )["item"]


def _has_open_retry(session, row, step):
    # 只看上一个模型事件，避免每段增量都持久化一次空的完成通知。
    previous = session.scalar(select(RunEvent).where(
        RunEvent.run_id == row.run_id, RunEvent.sequence < row.sequence, RunEvent.kind.in_(MODEL_EVENTS),
    ).order_by(RunEvent.sequence.desc()).limit(1))
    return (previous is not None and previous.kind == "model_retrying"
            and (_step_key(session, previous) or "stream") == step)


def _model_items(session, row):
    step = _step_key(session, row) or "stream"
    reasoning = f"reasoning:{row.run_id}:{step}"
    answer = f"answer:{row.run_id}:{step}"
    if row.kind == "model_started":
        return [("item_started", _item("reasoning", reasoning, status="running"))]
    retry = f"retrying:{row.run_id}:{step}"
    if row.kind == "model_retrying":
        fields = ("attempt", "max_attempts", "delay_seconds", "reason")
        return [("item_started", _item("model_resilience", retry, status="running",
                                       **{key: row.data.get(key) for key in fields}))]
    settled = []
    if _has_open_retry(session, row, step):
        settled.append(("item_completed", {
            **_item("model_resilience", retry, status="completed"), "existing_only": True,
        }))
    if row.kind == "model_fallback":
        # 先关闭重试再展示切备，SSE 分帧送达时也不会同时显示两枚芯片。
        return settled + [("item_completed", _item("model_resilience", f"fallback:{row.run_id}:{step}",
                                         status="completed", reason=row.data.get("reason"),
                                         from_model=row.data.get("from_model"), to_model=row.data.get("to_model")))]
    if row.kind in {"reasoning_delta", "model_delta"}:
        is_reasoning = row.kind == "reasoning_delta"
        item = _item("reasoning" if is_reasoning else "assistant_text", reasoning if is_reasoning else answer)
        content = str(row.data.get("text", ""))
        return [("item_delta", {**item, "delta": content[start:start + 4000]})
                for start in range(0, len(content), 4000)] + settled
    aborted = row.kind == "model_aborted"
    return [("item_completed", _item("reasoning", reasoning, status="completed")),
            ("item_completed", {**_item("assistant_text", answer, status="completed", aborted=aborted),
                                "existing_only": True})] + settled


def _preview(value):
    if value is None:
        return None
    return (value if isinstance(value, str) else json.dumps(value, ensure_ascii=False))[:2000]


def _tool_item(row):
    data = row.data
    call_id = data.get("tool_call_id") or data.get("call_id")
    if not call_id:
        return []
    identity = f"tool:{row.run_id}:{call_id}"
    if row.kind == "browser_capture":
        capture = {key: data[key] for key in ("source_id", "source_version_id", "title") if key in data}
        if screenshot := data.get("screenshot"):
            capture.update({key: screenshot[key] for key in ("artifact_id", "image_url") if key in screenshot})
        return [("item_completed", _item("tool_call", identity, capture=capture))] if capture else []
    status = {"tool_started": "running", "tool_skipped": "skipped", "tool_replayed": "replayed"}.get(
        row.kind, "failed" if data.get("status") == "error" else "completed",
    )
    fields = {"name": data.get("name", "工具"), "status": status}
    for target, source in (("summary", "summary"), ("arguments", "args"), ("result", "content")):
        if source in data:
            fields[target] = _preview(data[source])
    for key in ("duration_ms", "artifact_id"):
        if key in data:
            fields[key] = data[key]
    if "preview" in data and "result" not in fields:
        fields["result"] = _preview(data["preview"])
    return [("item_started" if status == "running" else "item_completed", _item("tool_call", identity, **fields))]


def _final_answer(session, row, run):
    if not run.outcome.get("answer"):
        return []
    message = session.scalar(select(ChatMessage).where(
        ChatMessage.run_id == run.id, ChatMessage.role == "assistant",
    ).order_by(ChatMessage.created_at.desc(), ChatMessage.id.desc()).limit(1))
    if not message or message.created_at < row.created_at:
        return []
    step = _step_key(session, row)
    identity = f"answer:{row.run_id}:{step}" if step else f"message:{message.id}"
    return [("item_completed", _item("assistant_text", identity, content=message.content,
                                    message_id=message.id, status="completed", aborted=bool(row.data.get("aborted"))))]


def active_prompts(session, root_ids):
    from knowledgeops_agent.app.runs.questions import question_view
    from knowledgeops_agent.harness.permissions.approvals import action_view

    question = session.scalar(select(RunQuestion).where(
        RunQuestion.root_id.in_(root_ids), RunQuestion.status == "pending",
    ).order_by(RunQuestion.created_at, RunQuestion.id).limit(1))
    approval = session.scalar(select(ExecutionAction).where(
        ExecutionAction.root_id.in_(root_ids), ExecutionAction.status == "pending",
    ).order_by(ExecutionAction.created_at, ExecutionAction.position, ExecutionAction.id).limit(1))
    pending = action_view(approval) if approval else None
    if pending is None:
        # MCP 的决定仍走自己的指纹校验和许可复查。这里只投影现有脱敏参数。
        row = session.execute(select(MCPCall, Run.root_id).join(Run, Run.id == MCPCall.run_id).where(
            Run.root_id.in_(root_ids), MCPCall.status == "pending",
        ).order_by(MCPCall.created_at, MCPCall.id).limit(1)).one_or_none()
        if row is not None:
            call, root_id = row
            pending = {"id": call.id, "run_id": call.run_id, "root_id": root_id, "protocol": "mcp",
                       "tool_name": call.tool_name, "fingerprint": call.input_hash,
                       "arguments": call.request.get("arguments", {}),
                       "description": call.request.get("description"), "status": call.status}
    return {"question": question_view(question) if question else None, "approval": pending}


def project(session, run, row, base_turn):
    """在拿叶子锁前读取显示所需业务事实，按原事件顺序生成有界差量。"""
    kind, data = row.kind, row.data
    if run.parent_id:
        return []
    if kind in MODEL_EVENTS:
        return _model_items(session, row)
    if kind in TOOL_EVENTS:
        return _tool_item(row)
    if kind in STEER_EVENTS:
        message = session.get(ChatMessage, data.get("message_id")) if data.get("message_id") else None
        if message is None:
            return []
        item = _item("steer", f"steer:{data['id']}", message_id=message.id,
                     attachments=message_view(message)["attachments"],
                     created_at=message.created_at.isoformat(), content=message.content, status=data["status"])
        if kind == "guidance_pending":
            item.update(active_prompts(session, [run.id]))
        return [(STEER_EVENTS[kind], item)]
    if kind in CHILD_EVENTS and data.get("child_id"):
        child = session.get(Run, data["child_id"])
        if child is None:
            return []
        return [("item_completed" if kind == "child_finished" else "item_started",
                 _item("subagent", f"child:{child.id}", name=child.task[:100],
                       status=data.get("status", child.status), summary=child.task[:300],
                       child_id=child.id))]
    if kind in PROMPT_EVENTS:
        events = []
        if kind == "question_answered" and (qid := data.get("question_id")):
            question = session.get(RunQuestion, qid)
            if (question and question.run_id == run.id and question.kind == "research_plan"
                    and question.status == "answered"):
                events.append(("item_completed", {"item": plan_item(question)}))
        events.append((PROMPT_EVENTS[kind], {
            **active_prompts(session, [run.id]), "turn": base_turn,
            **{key: data[key] for key in ("question_id", "action_id", "receipt_id") if key in data},
        }))
        return events
    if kind not in TURN_EVENTS:
        return []
    result = {"turn": base_turn}
    if kind in {"queued", "started", "queue_updated"}:
        message = original_message(session, run.id)
        queued_behind = is_queue_candidate(run) and run.id != primary_queue_id(session, run.conversation_id)
        result["turn"] = {**base_turn, "queued_behind": queued_behind,
                          "user_message": message_view(message) if message else None}
        if queued_behind:
            result["queue_item"] = queue_item(run, message)
    if kind in {"finished", "cancel_requested", "waiting_input", "approval_resumed", "input_ready"}:
        result.update(active_prompts(session, [run.id]))
    projected = TURN_EVENTS[kind]
    if kind == "finished":
        from knowledgeops_agent.app.runs.outputs import output_counts

        result["turn"] = {**base_turn, "output_counts": output_counts(session, [run])[run.id]}
        if run.status == "cancelled":
            projected = "turn_cancelled"
        elif run.status == "interrupted":
            projected = "turn_interrupted"
        return [*_final_answer(session, row, run), (projected, result)]
    return [(projected, result)]
