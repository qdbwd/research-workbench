"""分支固定文档及只追加修订的任务内元数据。"""

from sqlalchemy import select

from knowledgeops_agent.persistence.models import (
    ResearchDelivery,
    ResearchExperiment,
    ResearchMap,
    ResearchRevision,
    Source,
)

AUTO_SYNC_START = "<!-- AUTO-SYNC:START -->"
AUTO_SYNC_END = "<!-- AUTO-SYNC:END -->"
MAX_HANDOFF_CHARS = 8000

DEFAULT_RESEARCH_RULES_MD = """# 研发工作守则

## 证据优先

- 先读固定版本和原始依据，再写结论。把实测结果、工作假设和仍待核对的事项分开。
- 在研究地图维护关键议题、依据和状态。记录已排除方向、触发条件和反例，方便后续判断何时需要复核。
- 实验、模型预算和外部写入须遵守应用中的实际授权。

## 标准交接规范

1. 核对当前分支的研究地图与简报，补齐阶段、结论、阻塞和下一步。
2. 更新 HANDOFF.md，固定证据入口、已排除方向、隐性上下文及下一会话建议首步。
3. 在对话概述接续要点，并指出需真人确认的未决事项。

## 课题专属约束

在这里补充本项目的环境、范围、命名和验收约束。
"""


def _legacy_default_handoff_md(title, goal):
    return f"""# {title} · 研发交接

## 当前阶段与目标

探索阶段。{goal}

## 已确认进展

已登记研发目标，待补固定证据。

## 已排除方向 / 踩坑记录

暂无记录。

## 隐性上下文与偏好

待补充已确认的约束、偏好和运行环境。

## 下一会话建议首步

先核对研究地图与当前简报，选择一个可验证的首要议题。
"""


def _render_auto_sync_block(phase, brief, nodes):
    from knowledgeops_agent.research.methods import PHASE_LABELS

    phase_label = PHASE_LABELS.get(phase, phase or "探索澄清")
    goal = (brief.get("goal") or "").strip()
    scope = (brief.get("scope") or "").strip()
    constraints = (brief.get("constraints") or "").strip()
    decisions = (brief.get("key_decisions") or "").strip()
    next_action = (brief.get("next_action") or "").strip()
    dead_ends = (brief.get("dead_ends") or "").strip()
    blockers = (brief.get("blockers") or "").strip()

    goal_lines = [f"{phase_label}。{goal}" if goal else phase_label]
    if scope:
        goal_lines.append(f"- 范围：{scope}")
    if constraints:
        goal_lines.append(f"- 约束：{constraints}")

    progress_lines = []
    if decisions:
        progress_lines.append(f"- 关键决策：{decisions}")
    if next_action:
        progress_lines.append(f"- 下一步：{next_action}")
    if not progress_lines:
        progress_lines.append("已登记研发目标，待补固定证据。")

    sorted_nodes = sorted(nodes.values(), key=lambda n: (n.get("question", ""), n.get("id", "")))
    resolved_nodes = [n for n in sorted_nodes if n.get("status") == "resolved"]
    active_nodes = [n for n in sorted_nodes if n.get("status") in {"open", "investigating", "blocked", "needs_review"}]
    map_lines = []
    for node in resolved_nodes:
        raw_conclusion = (node.get("conclusion") or "").strip()
        conclusion = raw_conclusion.splitlines()[0][:160] if raw_conclusion else ""
        map_lines.append(f"- [已解决] {node['question']}" + (f"：{conclusion}" if conclusion else ""))
    for node in active_nodes:
        label = {"open": "待展开", "investigating": "调研中", "blocked": "阻塞", "needs_review": "待复核"}.get(
            node.get("status"), node.get("status")
        )
        map_lines.append(f"- [{label}] {node['question']}")
    if not map_lines:
        map_lines.append("暂无议题记录。")

    ruled_lines = []
    if dead_ends:
        ruled_lines.append(f"- 简报已排除：{dead_ends}")
    for node in sorted_nodes:
        ruled = (node.get("ruled_out") or "").strip()
        if ruled:
            ruled_lines.append(f"- {node['question']}：{ruled}")
    if not ruled_lines:
        ruled_lines.append("暂无记录。")

    blocker_lines = []
    if blockers:
        blocker_lines.append(f"- 简报阻塞：{blockers}")
    for node in sorted_nodes:
        if node.get("status") in {"blocked", "needs_review"}:
            blocker_lines.append(f"- [{node['status']}] {node['question']}")
    if not blocker_lines:
        blocker_lines.append("暂无阻塞项。")

    return (
        "## 当前阶段与目标\n\n"
        + "\n".join(goal_lines)
        + "\n\n## 简报核心进展与下一步\n\n"
        + "\n".join(progress_lines)
        + "\n\n## 研究地图议题清单\n\n"
        + "\n".join(map_lines)
        + "\n\n## 已排除方向 / 踩坑记录\n\n"
        + "\n".join(ruled_lines)
        + "\n\n## 待核实缺口 / 阻塞\n\n"
        + "\n".join(blocker_lines)
    )


def default_handoff_md(title, goal):
    body = _render_auto_sync_block("exploration", {"goal": goal}, {})
    return (
        f"# {title} · 研发交接\n\n"
        f"{AUTO_SYNC_START}\n{body}\n{AUTO_SYNC_END}\n\n"
        "## 隐性上下文与偏好\n\n"
        "待补充已确认的约束、偏好和运行环境。\n\n"
        "## 下一会话建议首步\n\n"
        "先核对研究地图与当前简报，选择一个可验证的首要议题。\n"
    )


def sync_handoff_md(session, task, branch, state):
    """纯确定性刷新 HANDOFF.md 受管区，100% 保留锚点外的人工/模型正文，严格 <= 8000 字。"""
    nodes = {}
    if map_ref := state.get("map_ref"):
        manifest = session.get(ResearchMap, map_ref)
        if manifest is not None:
            nodes = manifest.content.get("nodes", {})
    managed_body = _render_auto_sync_block(state.get("phase", "exploration"), state.get("brief") or {}, nodes)
    existing = state.get("handoff_md") or ""
    start_idx = existing.find(AUTO_SYNC_START)
    end_idx = existing.find(AUTO_SYNC_END, start_idx + len(AUTO_SYNC_START)) if start_idx >= 0 else -1
    has_anchors = start_idx >= 0 and end_idx > start_idx
    if has_anchors:
        prefix = existing[:start_idx]
        suffix = existing[end_idx + len(AUTO_SYNC_END):]
    else:
        trimmed = existing.strip()
        initial = session.scalar(
            select(ResearchRevision).where(
                ResearchRevision.branch_id == task.main_branch_id, ResearchRevision.number == 1,
            )
        )
        initial_goal = (initial.state.get("brief", {}).get("goal", "") if initial else "") or (
            (state.get("brief") or {}).get("goal", "")
        )
        is_placeholder = (not trimmed) or (trimmed == _legacy_default_handoff_md(task.title, initial_goal).strip())
        prefix = f"# {task.title} · 研发交接\n\n"
        if is_placeholder:
            suffix = (
                "\n\n## 隐性上下文与偏好\n\n"
                "待补充已确认的约束、偏好和运行环境。\n\n"
                "## 下一会话建议首步\n\n"
                "先核对研究地图与当前简报，选择一个可验证的首要议题。\n"
            )
        else:
            suffix = "\n\n" + trimmed + "\n"

    overhead = len(prefix) + len(AUTO_SYNC_START) + 2 + len(AUTO_SYNC_END) + len(suffix)
    if overhead > MAX_HANDOFF_CHARS and prefix and not has_anchors:
        prefix = ""
        overhead = len(AUTO_SYNC_START) + 2 + len(AUTO_SYNC_END) + len(suffix)
    available = MAX_HANDOFF_CHARS - overhead
    if available < 0:
        # 极端场景：人工正文（含既有锚点前自定义前缀）已接近 8000 字上限，绝不截断人工正文，原样返回。
        return existing[:MAX_HANDOFF_CHARS]
    if len(managed_body) > available:
        notice = "\n…（已按 8000 字上限裁剪受管区明细）"
        if available > len(notice):
            managed_body = managed_body[: available - len(notice)].rstrip() + notice
        else:
            managed_body = managed_body[:available]
    return f"{prefix}{AUTO_SYNC_START}\n{managed_body}\n{AUTO_SYNC_END}{suffix}"


def can_auto_sync_handoff(session, task, branch, head):
    """提交或新开干净会话前核对自动同步守卫，避免破坏待验收成果或已批准/在途实验。"""
    from knowledgeops_agent.research import commits, experiments

    if task.status != "open" or branch.archived_at is not None or branch.pending_delivery_id is not None:
        return False
    if commits._unsettled(session, task.id, branch.id):
        return False
    has_submitted = session.scalar(
        select(ResearchDelivery.id).where(
            ResearchDelivery.branch_id == branch.id,
            ResearchDelivery.source_revision_id == head.id,
            ResearchDelivery.status == "submitted",
        ).limit(1)
    )
    if has_submitted is not None:
        return False
    has_experiment = session.scalar(
        select(ResearchExperiment.id).where(
            ResearchExperiment.branch_id == branch.id,
            ResearchExperiment.source_revision_id == head.id,
            ResearchExperiment.status.in_((*experiments.PENDING, *experiments.IN_FLIGHT)),
        ).limit(1)
    )
    if has_experiment is not None or experiments.blockers(session, branch.id, include_approved=True):
        return False
    return True


def document_view(state):
    return {
        "research_rules_md": state.get("research_rules_md", DEFAULT_RESEARCH_RULES_MD),
        "handoff_md": state.get("handoff_md", ""),
    }


def materials_view(session, references):
    sources = {row.id: row for row in session.scalars(select(Source).where(
        Source.id.in_({item["source_id"] for item in references}),
    ))} if references else {}
    return [{
        **item, "category": item.get("category", "raw"), "note": item.get("note", ""),
        "available": bool((source := sources.get(item["source_id"])) and source.deleted_at is None),
        "source_kind": source.kind if source else None,
    } for item in references]


def append_metadata(session, task, branch, head, changes, *, reason, origin, actor="user"):
    from knowledgeops_agent.research.autonomy import _matches_scope, latest
    from knowledgeops_agent.research.service import _append

    state = {**head.state, **changes}
    if state == head.state:
        return head
    permit = latest(session, task.id, branch.id)
    follows_head = permit and permit.status == "active" and _matches_scope(session, permit, head)
    updated = _append(session, branch, state, parent=head, reason=reason, origin=origin, actor=actor)
    if follows_head:
        permit.scope_revision_id = updated.id
    return updated


def edit(sessions, task_id, body, *, materials=False):
    from knowledgeops_agent.app.conversations import fingerprint
    from knowledgeops_agent.app.runs.control import lock_control
    from knowledgeops_agent.persistence.models import ResearchRevision
    from knowledgeops_agent.research.commits import _branch, _task
    from knowledgeops_agent.research.service import (
        ResearchConflict,
        _read_receipt,
        _save_receipt,
        notify_revision,
        require_writable_branch,
        task_view,
    )

    origin = "materials_edit" if materials else "docs_edit"
    key = f"research:{origin}:" + fingerprint([task_id, body.operation_id])
    payload = body.model_dump(exclude={"operation_id"})
    if payload.get("branch_id") is None:
        payload.pop("branch_id", None)
    digest = fingerprint(payload)
    with sessions.begin() as session:
        lock_control(session)
        prior = _read_receipt(session, key, digest)
        if prior is not None:
            return prior
        task = _task(session, task_id)
        branch = _branch(session, task, body.branch_id or task.writing_branch_id)
        require_writable_branch(branch)
        if task.status != "open" or branch.pending_delivery_id:
            raise ResearchConflict("task_unavailable", "当前研发状态暂不能更新固定文档或材料。")
        if (task.control_version, branch.head_revision_id) != (body.expected_control_version, body.expected_revision_id):
            raise ResearchConflict("revision_conflict", "任务状态或修订已变化，请重新核对。", task=task, branch=branch)
        head = session.get(ResearchRevision, branch.head_revision_id)
        if materials:
            references = head.state.get("material_refs", [])
            if not any(item["source_version_id"] == body.source_version_id for item in references):
                raise KeyError("该版本未锚定到当前研发分支。")
            changes = {"material_refs": [
                {**item, "category": body.category, "note": body.note}
                if item["source_version_id"] == body.source_version_id else item for item in references
            ]}
            reason = "更新锚定材料分类与备注"
        else:
            changes = body.model_dump(include={"research_rules_md", "handoff_md"}, exclude_none=True)
            reason = body.reason or "更新研发固定文档"
        updated = append_metadata(session, task, branch, head, changes, reason=reason, origin=origin)
        if updated is not head:
            notify_revision(session, task, branch, updated)
        return _save_receipt(session, key, digest, task_view(task, updated, branch))
