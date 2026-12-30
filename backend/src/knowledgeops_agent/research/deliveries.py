"""提交固定成果，再由运行控制确认收尾，最终由用户验收。"""

import re

from sqlalchemy import or_, select

from knowledgeops_agent.app.conversations import fingerprint, touch_messages
from knowledgeops_agent.app.runs.children import unsettled_children
from knowledgeops_agent.app.runs.control import lock_control
from knowledgeops_agent.persistence.models import (
    ChangeSet,
    ChatMessage,
    CommandExecution,
    FileOperation,
    KnowledgeVersion,
    MCPCall,
    OperationReceipt,
    ResearchBranch,
    ResearchBranchConversation,
    ResearchCommit,
    ResearchDelivery,
    ResearchRevision,
    ResearchTask,
    Run,
    RunEvent,
    Source,
    SourceVersion,
    WebSearchSnapshot,
    new_id,
)
from knowledgeops_agent.research import evidence
from knowledgeops_agent.research.service import (
    ResearchConflict,
    _append,
    _read_receipt,
    _save_receipt,
    require_writable_branch,
    task_view,
)

_STOPPABLE = ("queued", "running", "paused", "waiting_input", "waiting_children")
_CHAT_DELIVERY_LIMIT = 1200
_MARKDOWN_LINK = re.compile(r"\[[^\]\n]*\]\([^\s)]+\)")
_MARKDOWN_FENCE = re.compile(r"^ {0,3}(`{3,}|~{3,})([^\n]*)", re.MULTILINE)
_WEB_SNAPSHOT_URL = re.compile(r"(?<![a-zA-Z0-9_/:.-])/api/web-snapshots/([A-Za-z0-9_-]+)")
_WEB_SNAPSHOT_LINK_TARGET = re.compile(r"/api/web-snapshots/([A-Za-z0-9_-]+)(?:[?#][^\s)]*)?$")
_BARE_WEB_SNAPSHOT_URL = re.compile(
    r"(?<![a-zA-Z0-9_/:.-])/api/web-snapshots/([A-Za-z0-9_-]+)(?!/)"
    r"(?:[?#][A-Za-z0-9_./~:@!$&'*+,;=%?#-]+)?"
)
_INLINE_OBJECT_PATH = re.compile(r"/(knowledge|sources)/([A-Za-z0-9_-]+)(?:\?version=([A-Za-z0-9_-]+))?")


def summary(session, row):
    draft = session.get(OperationReceipt, f"research:delivery-draft-latest:{row.id}")
    if draft and session.get(ChangeSet, draft.result["draft_id"]) is None:
        draft = None
    accepted = session.get(OperationReceipt, f"research:delivery-acceptance:{row.id}") if row.status == "accepted" else None
    milestone = accepted.result["commit_id"] if accepted else None
    if row.status == "accepted" and not milestone:
        milestone = session.scalar(select(ResearchCommit.id).where(
            ResearchCommit.branch_id == row.branch_id,
            ResearchCommit.revision_id == row.source_revision_id,
            ResearchCommit.snapshot["deliveries"].contains([{"id": row.id, "status": "accepted"}]),
        ).order_by(ResearchCommit.number).limit(1))
    commit = session.get(ResearchCommit, milestone) if milestone else None
    return {
        "id": row.id, "title": row.content["title"], "status": row.status,
        "acceptance_commit_short_hash": commit.snapshot_hash[:7] if commit else None,
        "acceptance_commit_number": commit.number if commit else None,
        "source_revision_id": row.source_revision_id, "acceptance_commit_id": milestone,
        "knowledge_draft_id": draft.result["draft_id"] if draft else None,
        "auto_promoted_web_sources": row.content.get("auto_promoted_web_sources", []),
    }


def view(session, row):
    branch = session.get(ResearchBranch, row.branch_id)
    return {
        **summary(session, row), "branch_id": row.branch_id,
        "branch_name": branch.name, "branch_archived": branch.archived_at is not None,
        "submit_run_id": row.submit_run_id, "drain_state": row.drain_state,
        "content": row.content, "blockers": row.blockers, "review_reason": row.review_reason,
        "evidence": evidence.views(session, row.content.get("evidence_ids", []), task_id=branch.task_id),
        "created_at": row.created_at.isoformat(),
        "reviewed_at": row.reviewed_at.isoformat() if row.reviewed_at else None,
    }


def for_task(session, task_id, branch_id=None):
    task = session.get(ResearchTask, task_id)
    if task is None or task.deleted_at is not None:
        raise KeyError("没有找到该研发任务。")
    branch = session.get(ResearchBranch, branch_id or task.writing_branch_id)
    if branch is None or branch.task_id != task.id:
        raise KeyError("没有找到该任务的研发分支。")
    return task, branch


def list_deliveries(sessions, task_id, branch_id=None):
    with sessions() as session:
        for_task(session, task_id, branch_id)
        query = select(ResearchDelivery).join(
            ResearchBranch, ResearchBranch.id == ResearchDelivery.branch_id,
        ).where(ResearchBranch.task_id == task_id)
        if branch_id is not None:
            query = query.where(ResearchDelivery.branch_id == branch_id)
        items = list(session.scalars(query.order_by(ResearchDelivery.created_at.desc(), ResearchDelivery.id.desc()).limit(20)))
        return {"items": [view(session, row) for row in items]}


def get_delivery(sessions, task_id, delivery_id):
    with sessions() as session:
        for_task(session, task_id)
        row = session.scalar(select(ResearchDelivery).join(
            ResearchBranch, ResearchBranch.id == ResearchDelivery.branch_id,
        ).where(ResearchBranch.task_id == task_id, ResearchDelivery.id == delivery_id))
        if row is None:
            raise KeyError("没有找到该任务的研发成果。")
        return view(session, row)


def pending_for_run(session, root):
    binding = root.input_data.get("research")
    if not binding:
        return None
    branch = session.get(ResearchBranch, binding["branch_id"])
    if branch and branch.pending_delivery_id:
        row = session.get(ResearchDelivery, branch.pending_delivery_id)
        if row and row.submit_run_id == root.id:
            return row
    return None


def _materials(session, head, branch, evidence_ids, requested_ids):
    del evidence_ids
    if not requested_ids:
        return []
    index = {item["source_version_id"]: item for item in head.state.get("material_refs", [])}
    binding = Run.input_data["research"]
    seen_versions = (
        select(RunEvent.data["version_id"].as_string()).join(Run, Run.id == RunEvent.run_id).where(
            RunEvent.kind == "source_read", binding["task_id"].as_string() == branch.task_id,
            binding["branch_id"].as_string() == branch.id,
        )
    )
    allowed = session.execute(
        select(SourceVersion.id, Source.id, Source.title)
        .join(Source, Source.id == SourceVersion.source_id)
        .where(SourceVersion.status == "ready", Source.deleted_at.is_(None),
               or_(SourceVersion.id.in_(index), SourceVersion.id.in_(seen_versions)))
        .order_by(SourceVersion.id)
    )
    materials = {
        version_id: index.get(version_id, {"source_id": source_id, "source_version_id": version_id, "title": title})
        for version_id, source_id, title in allowed
    }
    diagnostics = []
    for identifier in dict.fromkeys(requested_ids):
        if identifier in materials:
            continue
        if session.get(KnowledgeVersion, identifier):
            why = "知识库版本 (knowledge_version)，请在正文使用 object_link"
        elif session.get(Source, identifier):
            why = "材料主 ID (source_id)，请使用固定的资料版本 ID"
        elif session.get(SourceVersion, identifier):
            why = "资料版本未关联、未在当前分支读取、未就绪或已删除"
        else:
            why = "无法识别的资料版本 ID"
        diagnostics.append(f"{identifier}（{why}）")
    if diagnostics:
        candidates = "、".join(list(materials)[:20]) or "无"
        raise ValueError(f"成果包含不可用的 source_version_ids：{'；'.join(diagnostics)}。当前分支可用的 source_version_ids：{candidates}。")
    return [materials[identifier] for identifier in dict.fromkeys(requested_ids)]


_DELIVERY_FIELDS = ("diagnosis", "recommendations", "limitations")
# 单独捕获目标位置，只替换 URL；标题、标签、尖括号、引号及原有空白均保留。
_DELIVERY_LINK = re.compile(
    r'(?<![!\\])\[(?:\\.|[^\[\]\\\n]|\[[^\[\]\n]*\])*\]\([ \t]*'
    r'(?P<target><[^<>\n]+>|(?:\\.|[^\s()\\<>]|\([^\s()]*\))+)'
    r'''(?:[ \t]+(?:"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|\([^()\n]*\)))?[ \t]*\)'''
)
_INLINE_CODE = re.compile(
    r"(?<![\\`])(`+)(?!`)(?:(?!\r?\n[ \t]*\r?\n).)*?(?<!`)\1(?!`)",
    re.DOTALL,
)


def _visible_prose(text: str) -> str:
    """遮住 Markdown 示例，保持字符串偏移不变；未闭合围栏保护到文末。"""
    parts = []
    start = 0
    opening = None
    for fence in _MARKDOWN_FENCE.finditer(text):
        if opening is None:
            # CommonMark 4.5：反引号围栏的 info string 不能包含反引号，避免行首行内代码被误判为开围栏。
            if fence[1][0] == "`" and "`" in fence[2]:
                continue
            parts.append(_INLINE_CODE.sub(lambda m: " " * len(m[0]), text[start:fence.start()]))
            opening = fence
        elif fence[1][0] == opening[1][0] and len(fence[1]) >= len(opening[1]) and not fence[2].strip():
            start = fence.end()
            parts.append(" " * (start - opening.start()))
            opening = None
    if opening is None:
        parts.append(_INLINE_CODE.sub(lambda m: " " * len(m[0]), text[start:]))
    else:
        parts.append(" " * (len(text) - opening.start()))
    return "".join(parts)


def _canonical_web_url(url: str) -> str:
    from knowledgeops_agent.sources.ranking import canonicalize_url

    try:
        return canonicalize_url(url)
    except ValueError:
        # 不规范的外部链接不参与匹配，也不阻止提交其余材料。
        return url


def _delivery_references(content):
    """显式 ID 和正文中的站内路径须逐一验证；外链只在分支内存在对应快照时采用。"""
    ids = [sid.strip() for sid in content.get("web_snapshot_ids") or [] if sid.strip()]
    urls = set()
    for field in _DELIVERY_FIELDS:
        prose = _visible_prose(content.get(field) or "")
        # 兼容直接粘贴的站内路径，但不要把其他站点上的同名路径识别为本站快照。
        ids.extend(_WEB_SNAPSHOT_URL.findall(prose))
        for match in _DELIVERY_LINK.finditer(prose):
            target = match["target"].removeprefix("<").removesuffix(">")
            if target.lower().startswith(("https://", "http://")):
                urls.update((target, _canonical_web_url(target)))
    return list(dict.fromkeys(ids)), urls


def _validate_delivery_snapshots(session, root, branch, snapshot_ids, *, urls=()):
    """控制事务内只查元数据，不导入材料、不写文件；同一网址取分支内最新可用快照。"""
    if not snapshot_ids and not urls:
        return {}, {}
    from sqlalchemy.orm import defer

    from knowledgeops_agent.sources.snapshots import snapshot_is_expired

    allowed_conversations = select(ResearchBranchConversation.conversation_id).where(
        ResearchBranchConversation.branch_id == branch.id
    )
    snap = WebSearchSnapshot
    candidates = session.scalars(
        select(snap)
        .options(defer(snap.content_text))
        .where(
            or_(snap.conversation_id == root.conversation_id, snap.conversation_id.in_(allowed_conversations)),
            or_(
                snap.id.in_(snapshot_ids),
                snap.status.in_(("active", "promoted"))
                & (snap.canonical_url.in_(urls) | snap.url.in_(urls)),
            ),
        )
        .order_by(snap.created_at.desc(), snap.id.desc())
    )
    by_id, by_url, expired = {}, {}, {}
    for row in candidates:
        if snapshot_is_expired(session, row):
            expired[row.id] = row.url
            continue
        if row.status == "promoted":
            # snapshot_is_expired 已检查 L1 软删和版本可读性；还必须是同一份材料的版本。
            version = session.get(SourceVersion, row.promoted_version_id)
            if version.source_id != row.promoted_source_id:
                expired[row.id] = row.url
                continue
            target = f"/sources/{row.promoted_source_id}?version={row.promoted_version_id}"
        elif row.status == "active":
            target = f"/api/web-snapshots/{row.id}"
        else:
            continue
        item = {
            "snapshot_id": row.id, "title": row.title, "url": row.url, "target_url": target,
            "status": row.status, "promoted_source_id": row.promoted_source_id,
            "promoted_version_id": row.promoted_version_id,
        }
        by_id[row.id] = item
        newest = by_url.setdefault(row.canonical_url, item)
        by_url.setdefault(row.url, newest)
    for sid in snapshot_ids:
        if sid in expired:
            raise ValueError(f"交付引用的临时网页快照已过期清理：{sid}（{expired[sid]}）")
        if sid not in by_id:
            raise ValueError(f"交付引用的临时网页快照不可用或不属于当前研发分支：{sid}")
    return by_id, by_url


def _trim_bare_snapshot_end(text: str, start: int, end: int) -> int:
    """剥离裸快照路径可选查询串/锚点尾部的英文句末标点，保留正文本身标点。"""
    if "?" not in text[start:end] and "#" not in text[start:end]:
        return end
    while end > start and text[end - 1] in ".,;:!?'\"])":
        if text[end - 1] == ")" and text[start:end].count("(") >= text[start:end].count(")"):
            break
        if text[end - 1] == "]" and text[start:end].count("[") >= text[start:end].count("]"):
            break
        end -= 1
    return end


def _rewrite_delivery_web_links(text, snapshot_id_to_target, url_to_target):
    """定点替换标准 Markdown 链接与正文裸快照路径，返回实际命中的快照 ID。"""
    prose = _visible_prose(text)
    parts, referenced = [], []
    emitted = 0
    cursor = 0

    def _rewrite_bare_segment(seg_start: int, seg_end: int) -> None:
        nonlocal emitted
        for bare in _BARE_WEB_SNAPSHOT_URL.finditer(prose, seg_start, seg_end):
            sid = bare[1]
            item = snapshot_id_to_target.get(sid)
            if not item:
                continue
            referenced.append(item["snapshot_id"])
            if item["target_url"] != f"/api/web-snapshots/{sid}":
                b_end = _trim_bare_snapshot_end(text, bare.start(), bare.end())
                parts.extend((text[emitted:bare.start()], item["target_url"]))
                emitted = b_end

    for match in _DELIVERY_LINK.finditer(prose):
        _rewrite_bare_segment(cursor, match.start())
        begin, end = match.span("target")
        if text[begin] == "<":
            begin, end = begin + 1, end - 1
        url = text[begin:end]
        snapshot = _WEB_SNAPSHOT_LINK_TARGET.fullmatch(url)
        if snapshot:
            sid = snapshot[1]
            item = snapshot_id_to_target.get(sid)
            if item:
                referenced.append(item["snapshot_id"])
                if item["target_url"] != f"/api/web-snapshots/{sid}":
                    parts.extend((text[emitted:begin], item["target_url"]))
                    emitted = end
        else:
            item = url_to_target.get(url)
            if item is None and url.lower().startswith(("https://", "http://")):
                item = url_to_target.get(_canonical_web_url(url))
            if item:
                parts.extend((text[emitted:begin], item["target_url"]))
                emitted = end
                referenced.append(item["snapshot_id"])
        cursor = match.end()
    _rewrite_bare_segment(cursor, len(prose))
    parts.append(text[emitted:])
    return "".join(parts), referenced


def _has_verified_inline_basis(session, branch, root, rewritten_content: dict) -> bool:
    """核对交付正文中的持久对象链接是否命中当前分支或根任务族的真实已读事件。"""
    knowledge_ids: set[str] = set()
    source_ids: set[str] = set()
    paths: set[str] = set()
    for field in ("diagnosis", "recommendations"):
        text = rewritten_content.get(field) or ""
        if not isinstance(text, str):
            continue
        for match in _INLINE_OBJECT_PATH.finditer(text):
            kind, obj_id, version_id = match.group(1), match.group(2), match.group(3)
            if kind == "knowledge":
                if obj_id == "reviews":
                    continue
                knowledge_ids.add(obj_id)
                paths.add(f"/knowledge/{obj_id}")
            else:
                source_ids.add(obj_id)
                paths.add(f"/sources/{obj_id}")
                if version_id:
                    paths.add(f"/sources/{obj_id}?version={version_id}")
    if not knowledge_ids and not source_ids:
        return False
    binding = Run.input_data["research"]
    branch_roots = select(Run.id).where(
        binding["task_id"].as_string() == branch.task_id,
        binding["branch_id"].as_string() == branch.id,
    )
    run_ids = select(Run.id).where(
        or_(Run.root_id == root.root_id, Run.root_id.in_(branch_roots))
    )
    conditions = []
    if knowledge_ids:
        conditions.append(
            (RunEvent.kind == "knowledge_read")
            & RunEvent.data["document_id"].as_string().in_(knowledge_ids)
        )
    if source_ids:
        conditions.append(
            (RunEvent.kind == "source_read")
            & RunEvent.data["source_id"].as_string().in_(source_ids)
        )
    if paths:
        conditions.append(
            (RunEvent.kind == "reference_read")
            & RunEvent.data["path"].as_string().in_(paths)
        )
    return session.scalar(
        select(RunEvent.sequence).where(RunEvent.run_id.in_(run_ids), or_(*conditions)).limit(1)
    ) is not None


def submit(jobs, run_id, worker_id, call_id, content, *, consume=False):
    from knowledgeops_agent.research.execution import active_binding
    from knowledgeops_agent.research.experiments import cancel_branch

    normalized_content = {**content, "source_version_ids": content.get("source_version_ids") or []}
    fingerprint_payload = dict(normalized_content)
    if not fingerprint_payload.get("web_snapshot_ids"):
        fingerprint_payload.pop("web_snapshot_ids", None)
    key = "research:delivery:" + fingerprint([run_id, call_id])
    request_hash = fingerprint(fingerprint_payload)
    snapshot_ids, urls = _delivery_references(normalized_content)
    with jobs.sessions.begin() as session:
        lock_control(session)
        prior = _read_receipt(session, key, request_hash)
        if prior is not None:
            return prior
        root, run = jobs.execution_guard(session, run_id, worker_id)
        binding = root.input_data.get("research")
        if run.id != root.id or not call_id or not binding or binding.get("review_only"):
            raise PermissionError("只有当前研发主运行可以提交成果。")
        branch = active_binding(session, binding)
        head = session.get(ResearchRevision, branch.head_revision_id)
        task = session.get(ResearchTask, branch.task_id)
        from knowledgeops_agent.research import autopilot, evaluator

        ap = autopilot.by_run(session, root)
        if ap:
            evaluator.hard_check(session, ap, head, content)
        by_id, by_url = _validate_delivery_snapshots(session, root, branch, snapshot_ids, urls=urls)
        rewritten_content = dict(normalized_content)
        referenced = dict.fromkeys(snapshot_ids)
        for field in _DELIVERY_FIELDS:
            rewritten_content[field], matched = _rewrite_delivery_web_links(
                normalized_content.get(field) or "", by_id, by_url
            )
            referenced.update(dict.fromkeys(matched))
        validated_snapshots = [by_id[sid] for sid in referenced]
        source_version_ids = list(dict.fromkeys(normalized_content["source_version_ids"]))
        previous_refs = head.state.get("provenance_refs", [])
        pinned = {ref.get("evidence_id") or ref.get("artifact_id") for ref in previous_refs}
        identifiers = evidence.compatible_refs(
            session, normalized_content.get("evidence_ids") or [], branch, pinned
        )
        materials = _materials(session, head, branch, identifiers, source_version_ids)
        if (
            not materials
            and not identifiers
            and not validated_snapshots
            and not normalized_content["limitations"]
            and not _has_verified_inline_basis(session, branch, root, rewritten_content)
        ):
            raise ValueError("缺少固定依据时请具体说明依据不足的限制。")
        if ap:
            review = evaluator.review(
                session, jobs, ap, root, head, call_id, normalized_content, consume=consume
            )
            if isinstance(review, dict):
                if "rejected" in review:
                    return _save_receipt(session, key, request_hash, review)
                return review
        delivery_id = new_id()
        if ap:
            review.delivery_id = delivery_id
            autopilot.end(session, ap, "独立评审已通过，等待人工验收。", completed=True)
        from knowledgeops_agent.coding_bridge.state import require_idle
        from knowledgeops_agent.research.docs import sync_handoff_md

        require_idle(session, branch=branch.id)
        synced_handoff = sync_handoff_md(session, task, branch, head.state)
        head = _append(session, branch, {
            **head.state,
            "handoff_md": synced_handoff,
            "deliveries": [*head.state.get("deliveries", []), delivery_id],
            "provenance_refs": [
                *previous_refs,
                *({"kind": "delivery_evidence", **evidence.projection(session, identifier)}
                  for identifier in identifiers if identifier not in pinned),
            ],
        }, parent=head, reason="固定提交成果及证据", origin="delivery_prepared", actor="assistant")
        root.input_data = {
            **root.input_data, "research": {**binding, "research_revision_id": head.id},
        }
        row = ResearchDelivery(
            id=delivery_id,
            branch_id=branch.id,
            source_revision_id=head.id,
            submit_run_id=root.id,
            content={
                **rewritten_content,
                "source_version_ids": source_version_ids,
                "materials": materials,
                "evidence_ids": identifiers,
                "web_snapshots": validated_snapshots,
                "auto_promoted_web_sources": [],
            },
        )
        session.add(row)
        session.flush()
        branch.pending_delivery_id = row.id
        cancel_branch(session, branch.id, "准备交付，撤回尚未收录的实验授权。")
        for child in unsettled_children(session, root.id):
            jobs.cancel(child.id, session=session)
        for queued in session.scalars(select(Run).where(
            Run.parent_id.is_(None), Run.id != root.id, Run.status == "queued",
            Run.input_data["research"]["branch_id"].as_string() == branch.id,
        )):
            jobs.cancel(queued.id, session=session)
        jobs._event(session, root, "research_delivery_finalizing", {"delivery_id": row.id})
        return _save_receipt(session, key, request_hash, {
            "delivery_id": row.id,
            "source_revision_id": head.id,
            "status": "finalizing",
            **({"web_snapshots": validated_snapshots} if validated_snapshots else {}),
        })


def _blockers(session, root_id):
    blockers = []
    for identifier, status in session.execute(select(Run.id, Run.status).where(
        Run.root_id == root_id, Run.status.in_(_STOPPABLE),
    )):
        blockers.append({"kind": "run", "id": identifier, "status": status})
    for model, kind, statuses in (
        (CommandExecution, "command", ("running", "unknown")),
        (FileOperation, "file", ("running", "unknown", "conflict")),
        (MCPCall, "mcp", ("running", "unknown")),
    ):
        scope = model.run_id.in_(select(Run.id).where(Run.root_id == root_id))
        for identifier, status in session.execute(select(model.id, model.status).where(scope, model.status.in_(statuses))):
            blockers.append({"kind": kind, "id": identifier, "status": status})
    return sorted(blockers, key=lambda item: (item["kind"], item["id"]))


def _chat_excerpt(text, limit):
    excerpt = text
    if len(text) > limit:
        end = limit - 1
        for link in _MARKDOWN_LINK.finditer(text):
            if link.start() < end < link.end():
                end = link.start()
                break
        excerpt = text[:end].rstrip() + "…"
    # 截断后未闭合的围栏会让后续小节和固定入口变成代码，略过该段。
    opening = None
    for fence in _MARKDOWN_FENCE.finditer(excerpt):
        if opening is None:
            if fence[1][0] == "`" and "`" in fence[2]:
                continue
            opening = fence
        elif fence[1][0] == opening[1][0] and len(fence[1]) >= len(opening[1]) and not fence[2].strip():
            opening = None
    return excerpt if opening is None else excerpt[:opening.start()].rstrip() + "…"


def _chat_delivery(session, task, row, answer):
    diagnosis, recommendations = (row.content.get(key, "").strip() for key in ("diagnosis", "recommendations"))
    diagnosis_heading = "\n\n**核心诊断精要**\n\n"
    recommendations_heading = "\n\n**落地建议精要**\n\n"
    budget = _CHAT_DELIVERY_LIMIT - len(answer + diagnosis_heading + recommendations_heading)
    # 为两节都保留阅读空间，较短的一节用不完的字数交给另一节。
    recommendation_budget = min(len(recommendations), budget - min(len(diagnosis), budget * 3 // 5))
    diagnosis = _chat_excerpt(diagnosis, budget - recommendation_budget)
    recommendations = _chat_excerpt(recommendations, recommendation_budget)
    text = answer + diagnosis_heading + diagnosis + recommendations_heading + recommendations
    return text, []


def advance(session, jobs, row):
    """由原运行的结束或显式复查询触发。重复事件不再发布同一提交消息。"""
    branch = session.get(ResearchBranch, row.branch_id)
    if branch.pending_delivery_id != row.id:
        return
    task = session.get(ResearchTask, branch.task_id)
    if (
        branch.archived_at is not None
        or task.status != "open"
        or branch.head_revision_id != row.source_revision_id
    ):
        row.status = "superseded"
    session.flush()
    from knowledgeops_agent.research.experiments import blockers as experiment_blockers

    row.blockers = [*_blockers(session, row.submit_run_id), *experiment_blockers(session, branch.id)]
    if row.blockers:
        unknown = any(item["status"] in {"unknown", "conflict"} for item in row.blockers)
        row.drain_state = "blocked" if unknown else "pending"
        if row.status != "superseded":
            row.status = "blocked" if unknown else "finalizing"
        return
    row.drain_state = "settled"
    branch.pending_delivery_id = None
    if row.status == "superseded":
        return
    row.status = "submitted"
    task.status = "awaiting_acceptance"
    task.control_version += 1
    root = session.get(Run, row.submit_run_id)
    if root is None or root.lifecycle_state != "active":
        return
    answer = f"已提交研发成果《{row.content['title']}》，待验收。"
    root.status, root.stop_reason = "completed", None
    root.outcome = {**root.outcome, "kind": "research_delivery", "answer": answer, "research_delivery_id": row.id}
    root.finished_at = jobs.now()
    jobs._event(session, root, "finished", {"status": root.status, "outcome": root.outcome})
    target_conversation_id = root.conversation_id or task.home_conversation_id
    if target_conversation_id:
        text, _ = _chat_delivery(session, task, row, answer)
        session.add(ChatMessage(
            id=row.id, conversation_id=target_conversation_id, run_id=root.id, role="assistant",
            content=text, user_sequence=root.conversation_sequence or 0, created_at=jobs.now(),
        ))
        touch_messages(session, target_conversation_id, activity_at=jobs.now())


def recover(session, jobs):
    for row in session.scalars(select(ResearchDelivery).join(
        ResearchBranch, ResearchBranch.pending_delivery_id == ResearchDelivery.id,
    )):
        advance(session, jobs, row)


def refresh_drain(sessions, jobs, task_id, delivery_id):
    with sessions.begin() as session:
        lock_control(session)
        row = session.get(ResearchDelivery, delivery_id)
        if row is None:
            raise KeyError("没有找到该研发成果。")
        for_task(session, task_id, row.branch_id)
        advance(session, jobs, row)
        return view(session, row)


def review(sessions, task_id, delivery_id, body, *, evolution=None):
    key = "research:review:" + fingerprint([task_id, delivery_id, body.operation_id])
    request_hash = fingerprint(body.model_dump(exclude={"operation_id"}))
    with sessions.begin() as session:
        lock_control(session)
        prior = _read_receipt(session, key, request_hash)
        if prior is not None:
            return prior
        row = session.get(ResearchDelivery, delivery_id)
        if row is None:
            raise KeyError("没有找到该研发成果。")
        task, branch = for_task(session, task_id, row.branch_id)
        require_writable_branch(branch)
        is_writing = task.writing_branch_id == branch.id
        allowed = {"open", "awaiting_acceptance"} if is_writing else {"open", "awaiting_acceptance", "completed"}
        if (
            task.status not in allowed or task.control_version != body.expected_control_version
            or row.status != "submitted" or row.drain_state != "settled"
            or branch.head_revision_id != row.source_revision_id or body.source_revision_id != row.source_revision_id
        ):
            raise ResearchConflict("delivery_conflict", "待验收成果或研发状态已变化，请重新核对。", task=task, branch=branch)
        from knowledgeops_agent.persistence.models import utcnow

        row.review_reason = body.reason or "用户验收通过"
        row.reviewed_at = utcnow()
        acceptance_commit_id = None
        if body.action == "accept":
            from knowledgeops_agent.research.commits import ensure_acceptance_commit

            row.status = "accepted"
            commit_msg = f"验收里程碑：{body.reason}" if body.reason else None
            acceptance_commit_id = ensure_acceptance_commit(session, task, branch, row, message=commit_msg).id
            _save_receipt(session, f"research:delivery-acceptance:{row.id}", request_hash, {
                "commit_id": acceptance_commit_id,
            })
            if evolution is not None and (submitted_by := session.get(Run, row.submit_run_id)):
                # 验收历史分支成果时，复盘仍以该成果的提交会话为上下文。
                evolution.on_research_delivery_accepted(session, submitted_by.conversation_id, row.id)
        else:
            row.status = "changes_requested"
        if task.status == "awaiting_acceptance" or is_writing:
            task.status = "completed" if body.action == "accept" else "open"
            task.control_version += 1
        writing = session.get(ResearchBranch, task.writing_branch_id)
        head = session.get(ResearchRevision, writing.head_revision_id)
        return _save_receipt(session, key, request_hash, {
            "task": task_view(task, head, writing), "delivery": view(session, row),
            "acceptance_commit_id": acceptance_commit_id,
        })


def latest_for_branch(session, branch_id):
    return session.scalar(select(ResearchDelivery).where(ResearchDelivery.branch_id == branch_id)
                          .order_by(ResearchDelivery.created_at.desc(), ResearchDelivery.id.desc()).limit(1))



def _resolve_live_promoted_target(session, snapshot_id: str) -> str | None:
    """只读检查交付后用户是否已手动保留为存活就绪的 L1 材料；过期/已删静默返回 None。"""
    if session is None or not snapshot_id:
        return None
    from sqlalchemy.orm import defer

    snap = session.scalar(
        select(WebSearchSnapshot)
        .options(defer(WebSearchSnapshot.content_text))
        .where(WebSearchSnapshot.id == snapshot_id)
    )
    if snap is None or snap.status != "promoted":
        return None
    if not snap.promoted_source_id or not snap.promoted_version_id:
        return None
    source = session.get(Source, snap.promoted_source_id)
    if source is None or source.deleted_at is not None:
        return None
    version = session.get(SourceVersion, snap.promoted_version_id)
    if version is None or version.source_id != source.id or version.status != "ready":
        return None
    return f"/sources/{source.id}?version={version.id}"


def _draft_web_references(markdown, content, *, session=None):
    """保留交付当时的弱引用；提交后已手动保留的存活 L1 同步升级为永久链接，过期/已删绝不阻塞转草稿。"""
    legacy = content.get("auto_promoted_web_sources") or []
    records = legacy or content.get("web_snapshots") or []
    by_id, by_url, lines = {}, {}, []
    for item in records:
        if not isinstance(item, dict):
            continue
        status = item.get("status")
        if legacy:
            version_id = item.get("source_version_id")
            if not version_id:
                continue
            source_id = item.get("source_id")
            old = f"/api/source-versions/{version_id}/content"
            target = f"/sources/{source_id}?version={version_id}" if source_id else old
            record = {"snapshot_id": item.get("snapshot_id"), "target_url": target}
            by_url[old] = record
            if item.get("snapshot_id"):
                by_id[item["snapshot_id"]] = record
        else:
            target = item.get("target_url")
            if not target:
                continue
            snapshot_id = item.get("snapshot_id")
            if status == "active" and snapshot_id:
                promoted_target = _resolve_live_promoted_target(session, snapshot_id)
                if promoted_target:
                    target = promoted_target
                    status = "promoted"
                    by_id[snapshot_id] = {"snapshot_id": snapshot_id, "target_url": promoted_target}
        title = " ".join((item.get("title") or "").splitlines()).strip() or "外部参考资料"
        label = re.sub(r"([\\\[\]])", r"\\\1", title)
        origin = " ".join((item.get("url") or "").splitlines()).strip()
        suffix = f"（原链接：{origin}）" if origin else ""
        retained = "（已保留）" if not legacy and status == "promoted" else ""
        lines.append(f"- [{label}]({target}){suffix}{retained}")
    if not lines:
        return markdown
    if by_id or by_url:
        markdown, _ = _rewrite_delivery_web_links(markdown, by_id, by_url)
    heading = "外部参考资料（已固化）" if legacy else "外部参考网页"
    return markdown + f"\n\n## {heading}\n\n" + "\n".join(lines)


def knowledge_draft(knowledge, task_id, delivery_id, body):
    key = "research:delivery-draft:" + fingerprint([task_id, delivery_id, body.operation_id])
    request_hash = fingerprint(body.model_dump(exclude={"operation_id"}))
    with knowledge.sessions.begin() as session:
        lock_control(session)
        row = session.get(ResearchDelivery, delivery_id)
        if row is None:
            raise KeyError("没有找到该研发成果。")
        task, branch = for_task(session, task_id, row.branch_id)
        if row.status != "accepted":
            raise ResearchConflict("delivery_not_accepted", "只有已验收成果可以转为知识库草稿。")
        prior = _read_receipt(session, key, request_hash)
        if prior is not None:
            if session.get(ChangeSet, prior["draft"]["id"]) is None:
                raise ResearchConflict("draft_deleted", "原审阅记录已删除，请重新创建草稿。")
            return {**prior, "reused": True}

        content = row.content
        markdown = (
            f"## 核心诊断\n\n{content['diagnosis']}\n\n## 落地建议\n\n{content['recommendations']}\n\n"
            f"## 已知局限\n\n{content['limitations'] or '未记录额外局限。'}"
        )
        markdown = _draft_web_references(markdown, content, session=session)
        draft = knowledge.create_draft(
            root_id=row.submit_run_id, operations=[{
                "action": "create", "title": body.title or content["title"], "body": markdown,
                "summary": content["diagnosis"][:3000], "category": body.category, "tags": body.tags,
            }], operation_key=key, independently_saved=True, session=session,
        )
        latest_key = f"research:delivery-draft-latest:{row.id}"
        latest = session.get(OperationReceipt, latest_key)
        pointer = {"draft_id": draft["id"]}
        if latest is None:
            _save_receipt(session, latest_key, request_hash, pointer)
        else:
            latest.request_hash, latest.result = request_hash, pointer
        return _save_receipt(session, key, request_hash, {"draft": draft, "delivery_id": row.id, "reused": False})
