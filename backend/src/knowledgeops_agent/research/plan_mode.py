"""计划审批以当前分支为准，不能从模型参数或摘要取得写权限。"""

from copy import deepcopy

from knowledgeops_agent.persistence import models as db
from knowledgeops_agent.research import maps
from knowledgeops_agent.research.contracts import PlanProposal, ResearchNode
from knowledgeops_agent.research.execution import active_binding
from knowledgeops_agent.research.service import ResearchConflict, _append, notify_revision

READ_ONLY = set(
    """list_knowledge search_knowledge read_knowledge knowledge_history list_materials
inspect_material read_source search_references list_compute_assets inspect_compute_asset
list_runtime_profiles get_coding_bridge_status read_research_map read_experiment_series
read_research_experiment search_web read_web inspect_image read_tool_result task_note
ask_clarification submit_research_plan browser_navigate browser_observe browser_wait browser_back
browser_close browser_capture""".split()
)


def planning(state):
    return state.get("plan_status") in {"planning", "revision_pending"}


def guard(context, call):
    with context.jobs.sessions() as s:
        root = s.get(db.Run, context.root_id)
        binding = root.input_data.get("research") if root else None
        if not binding:
            return
        name = call["name"]
        if context.run_id != context.root_id:
            from knowledgeops_agent.harness.subagents.registry import EVALUATOR_TOOLS, is_evaluator

            child = s.get(db.Run, context.run_id)
            if (
                child
                and child.input_data.get("system_role")
                and (not is_evaluator(child) or name not in EVALUATOR_TOOLS)
            ):
                raise PermissionError("独立验收仅可使用指定只读查证工具。")
        if name == "update_research_docs" and "plan_md" in (call.get("args") or {}):
            raise PermissionError("修改计划请单独提交修订提案，等待用户批准。")
        branch = s.get(db.ResearchBranch, binding["branch_id"])
        if (
            planning(s.get(db.ResearchRevision, branch.head_revision_id).state)
            and name not in READ_ONLY
        ):
            raise PermissionError(
                "当前处于研发计划模式（只读），请先通过 submit_research_plan 提交研究计划并待用户批准后再执行写/下载/实验操作。"
            )


def revise(s, root, proposal):
    binding = root.input_data["research"]
    branch = active_binding(s, binding)
    head = s.get(db.ResearchRevision, branch.head_revision_id)
    if binding.get("review_only"):
        raise PermissionError("当前分支只读。")
    if head.state.get("plan_status") in {"approved", "revision_pending"}:
        if not proposal["is_revision"]:
            raise ValueError("已批准的计划须提交修订提案。")
        if not planning(head.state):
            write(
                s,
                s.get(db.ResearchTask, branch.task_id),
                branch,
                head,
                root,
                {"plan_status": "revision_pending"},
                "申请调整研究计划",
            )


def write(s, task, branch, head, root, patch, reason):
    new = _append(
        s, branch, {**head.state, **patch}, parent=head, reason=reason, origin="research_plan"
    )
    if root:
        root.input_data = {
            **root.input_data,
            "research": {**root.input_data["research"], "research_revision_id": new.id},
        }
    notify_revision(s, task, branch, new, run_id=root.id if root else None)
    return new


def skip(s, task, branch, head, root=None):
    status = head.state.get("plan_status", "legacy")
    if status == "revision_pending":
        return write(s, task, branch, head, root, {"plan_status": "approved"}, "保留已批准的计划")
    if status not in ("planning", "legacy", "skipped"):
        raise ResearchConflict("plan_approved", "已批准的计划不能跳过。")
    return write(
        s,
        task,
        branch,
        head,
        root,
        {"plan_status": "skipped", "phase": "investigation"},
        "跳过计划",
    )


def resume_interrupted_plan(s, jobs, root):
    """只有用户操作当前计划，才恢复原推进授权；开关停用时转为逐轮续跑。"""
    from knowledgeops_agent.research import autopilot

    binding = root.input_data.get("research")
    if not binding:
        return
    ap = autopilot.current(s, binding["branch_id"])
    if not ap or ap.current_run_id != root.id or ap.status != "interrupted":
        return
    branch = s.get(db.ResearchBranch, ap.branch_id)
    if not planning(s.get(db.ResearchRevision, branch.head_revision_id).state):
        return
    if autopilot.enabled(jobs):
        ap.status, ap.stop_reason = "running", None
        autopilot.notify(s, ap)
    else:
        autopilot.end(s, ap, "持续推进已停用，切回逐轮协作。", root=root)


def apply_answer(s, jobs, root, row, body):
    from knowledgeops_agent.research import autopilot

    binding = root.input_data["research"]
    branch = active_binding(s, binding)
    task = s.get(db.ResearchTask, branch.task_id)
    if task.status != "open" or branch.archived_at or binding.get("review_only"):
        raise ResearchConflict("branch_readonly", "分支只读。")
    head = s.get(db.ResearchRevision, branch.head_revision_id)
    if body.choice in ("skip_plan", "revise"):
        resume_interrupted_plan(s, jobs, root)
        if body.choice == "revise":
            return {}
        kept_previous = head.state.get("plan_status") == "revision_pending"
        skip(s, task, branch, head, root)
        return {"kept_previous": kept_previous}
    p = PlanProposal.model_validate(row.request)
    previous = maps.load(s, head)
    nodes = deepcopy(previous)
    prior = head.state.get("plan_meta", {}).get("required_node_ids", [])
    for nid in prior:
        if nid in nodes:
            nodes[nid]["required"] = False
    ids = []
    # 沿用同名节点，撤下的必答项保留为可选历史，避免误删其证据或依赖。
    s.flush()
    with s.begin_nested():
        for i, n in enumerate(p.required_nodes + p.optional_nodes):
            old = next((v for v in previous.values() if v["question"] == n.question), None)
            key = old["id"] if old else db.new_id()
            parent = ids[n.parent_index] if n.parent_index is not None else None
            node = old.copy() if old else ResearchNode(question=n.question, id=key).model_dump()
            if old and (old["criteria"], old["parent_id"]) != (n.criteria, parent):
                node.update(status="needs_review")
            node.update(criteria=n.criteria, parent_id=parent, required=i < len(p.required_nodes))
            if old:
                maps._guard_experiment_premises(s, branch.id, previous, key, node)
            nodes[key] = node
            ids.append(key)
        maps._validate(nodes, None)
        map_ref = maps._freeze_map(s, nodes)
    brief = {
        **head.state["brief"],
        **p.model_dump(include={"goal", "scope", "constraints", "acceptance_criteria"}),
        "next_action": p.required_nodes[0].question,
    }
    new_rev = write(
        s,
        task,
        branch,
        head,
        root,
        dict(
            brief=brief,
            map_ref=map_ref,
            phase="investigation",
            plan_md=p.plan_md,
            plan_version=head.state.get("plan_version", 0) + 1,
            plan_status="approved",
            plan_meta=dict(
                expected_capabilities=p.expected_capabilities,
                human_redlines=p.human_redlines,
                required_node_ids=ids[: len(p.required_nodes)],
            ),
        ),
        p.revision_reason or "批准研究计划",
    )
    current = autopilot.current(s, branch.id)
    if current and (
        current.current_run_id != root.id
        or current.conversation_id != root.conversation_id
        or current.task_id != task.id
    ):
        raise ResearchConflict("autopilot_active", "该分支已有其他推进会话。")
    if body.choice == "approve_autopilot":
        if not current:
            autopilot.start(s, jobs, task, branch, body, root=root)
        else:
            if not autopilot.enabled(jobs):
                raise ResearchConflict("autopilot_disabled", "持续推进已停用。")
            current.status, current.stop_reason = "running", None
            for field in ("checkpoint_profile", "auto_external_coding", "external_agent"):
                if getattr(body, field) is not None:
                    setattr(current, field, getattr(body, field))
            autopilot.notify(s, current)
    elif current:
        autopilot.end(s, current, "切回逐轮协作", root=root)
    return {"plan_version": new_rev.state["plan_version"]}


def answer_question(jobs, root_id, question_id, answer):
    """审批与问题关闭必须和计划、地图以及续派回执一同提交。"""
    from knowledgeops_agent.app.conversations import fingerprint
    from knowledgeops_agent.app.runs.questions import question_view, queue_after_answers
    from knowledgeops_agent.research.contracts import PlanAnswer
    from knowledgeops_agent.research.service import _read_receipt, _save_receipt

    if not isinstance(answer, PlanAnswer):
        raise ValueError("无效的计划审批内容。")
    key = "research:answer:" + fingerprint([root_id, answer.operation_id or question_id])
    digest = fingerprint([question_id, answer.model_dump()])
    with jobs.sessions.begin() as session:
        root = jobs._locked(session, root_id)
        if prior := _read_receipt(session, key, digest):
            return prior
        row = session.get(db.RunQuestion, question_id)
        if not row or row.kind != "research_plan" or row.run_id != root.id:
            raise KeyError("未找到研究计划提案")
        if (
            row.revision != answer.expected_revision
            or row.status != "pending"
            or root.cancel_requested
            or row.authority_epoch != root.authority_epoch
            or root.status not in ("running", "waiting_input")
        ):
            raise ResearchConflict("revision_conflict", "提案已变化，请刷新。")
        # 工具会把答复回传给模型，只允许选择、反馈和本次计划结果进入回执。
        result = apply_answer(session, jobs, root, row, answer)
        row.answer = {**answer.model_dump(include={"choice", "feedback"}), **result}
        row.revision += 1
        row.status = "answered"
        row.updated_at = jobs.now()
        session.flush()
        jobs._event(
            session,
            root,
            "question_answered",
            {"question_id": row.id, "status": row.status},
        )
        queue_after_answers(jobs, root.id, session=session)
        return _save_receipt(session, key, digest, question_view(row))
