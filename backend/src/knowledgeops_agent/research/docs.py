"""分支固定文档及只追加修订的任务内元数据。"""

from sqlalchemy import select

from knowledgeops_agent.persistence.models import Source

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


def default_handoff_md(title, goal):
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
    digest = fingerprint(body.model_dump(exclude={"operation_id"}))
    with sessions.begin() as session:
        lock_control(session)
        prior = _read_receipt(session, key, digest)
        if prior is not None:
            return prior
        task = _task(session, task_id)
        branch = _branch(session, task, task.writing_branch_id)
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
