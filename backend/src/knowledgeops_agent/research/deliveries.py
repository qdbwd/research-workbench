"""提交固定成果，再由运行控制确认收尾，最终由用户验收。"""

import re
from pathlib import Path

from sqlalchemy import or_, select

from knowledgeops_agent.app.conversations import fingerprint, touch_messages
from knowledgeops_agent.app.runs.children import unsettled_children
from knowledgeops_agent.app.runs.control import lock_control
from knowledgeops_agent.knowledge.citations import EVIDENCE_LINK, EVIDENCE_URL, MARKER
from knowledgeops_agent.persistence.models import (
    ChatMessage,
    CommandExecution,
    Conversation,
    Evidence,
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
    Source,
    SourceSegment,
    SourceVersion,
    WebSearchSnapshot,
    new_id,
)
from knowledgeops_agent.research import autonomy, evidence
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
_CHAT_CITATION = re.compile(f"{EVIDENCE_LINK.pattern}|{MARKER.pattern}|{EVIDENCE_URL.pattern}", re.IGNORECASE)
_MARKDOWN_LINK = re.compile(r"\[[^\]\n]*\]\([^\s)]+\)")
_MARKDOWN_FENCE = re.compile(r"^ {0,3}(`{3,}|~{3,})([^\n]*)", re.MULTILINE)
_WEB_SNAPSHOT_URL = re.compile(r"/api/web-snapshots/([A-Za-z0-9_-]+)")


def summary(session, row):
    draft = session.get(OperationReceipt, f"research:delivery-draft-latest:{row.id}")
    accepted = session.get(OperationReceipt, f"research:delivery-acceptance:{row.id}") if row.status == "accepted" else None
    milestone = accepted.result["commit_id"] if accepted else None
    if row.status == "accepted" and not milestone:
        milestone = session.scalar(select(ResearchCommit.id).where(
            ResearchCommit.branch_id == row.branch_id,
            ResearchCommit.revision_id == row.source_revision_id,
            ResearchCommit.snapshot["deliveries"].contains([{"id": row.id, "status": "accepted"}]),
        ).order_by(ResearchCommit.number).limit(1))
    return {
        "id": row.id, "title": row.content["title"], "status": row.status,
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
    if not requested_ids:
        return []
    index = {item["source_version_id"]: item for item in head.state.get("material_refs", [])}
    binding = Run.input_data["research"]
    seen_versions = (
        select(SourceSegment.source_version_id)
        .join(Evidence, Evidence.source_segment_id == SourceSegment.id)
        .join(Run, Run.id == Evidence.root_id)
        .where(or_(
            Evidence.id.in_(evidence_ids),
            (binding["task_id"].as_string() == branch.task_id)
            & (binding["branch_id"].as_string() == branch.id),
        ))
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
            why = "知识库版本 (knowledge_version)，知识库依据只需放入 evidence_ids"
        elif session.get(Evidence, identifier):
            why = "证据记录 (evidence_id)，请放入 evidence_ids"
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


def _collect_delivery_snapshot_ids(content: dict) -> list[str]:
    """合并显式传入的 web_snapshot_ids 与交付正文里引用的 /api/web-snapshots/{id} 链接。"""
    found: list[str] = list(content.get("web_snapshot_ids") or [])
    for field in ("diagnosis", "recommendations", "limitations"):
        text = content.get(field) or ""
        if isinstance(text, str) and "/api/web-snapshots/" in text:
            found.extend(_WEB_SNAPSHOT_URL.findall(text))
    return list(dict.fromkeys(item.strip() for item in found if isinstance(item, str) and item.strip()))


def _rewrite_snapshot_links(text: str, rewrite_map: dict[str, str]) -> str:
    """将正文里已被 2A 固化的 /api/web-snapshots/{id} 确定性改写为永久 L1 材料内容链接。"""
    if not text or not rewrite_map or "/api/web-snapshots/" not in text:
        return text
    return _WEB_SNAPSHOT_URL.sub(lambda match: rewrite_map.get(match.group(1), match.group(0)), text)


def _auto_promote_delivery_snapshots(
    session, source_service, root, branch, head, snapshot_ids: list[str]
):
    """2A 自动固化：在交付控制事务内幂等将引用的临时网页快照升格为 L1 并锚定当前分支。"""
    if not snapshot_ids:
        return [], list(head.state.get("material_refs", [])), []
    from knowledgeops_agent.sources.snapshots import (
        WebSnapshotExpired,
        promote_snapshot_in_session,
        snapshot_is_expired,
    )

    # 严格限定仅允许当前分支关联会话与当前运行会话的临时快照，禁止多分支研发跨分支串用。
    allowed_conversations = {
        cid
        for cid in (
            root.conversation_id,
            *session.scalars(
                select(ResearchBranchConversation.conversation_id).where(
                    ResearchBranchConversation.branch_id == branch.id
                )
            ),
        )
        if cid
    }

    material_refs = list(head.state.get("material_refs", []))
    seen_versions = {item.get("source_version_id") for item in material_refs}
    promoted_records: list[dict] = []
    extra_version_ids: list[str] = []

    for sid in snapshot_ids:
        snap = session.get(WebSearchSnapshot, sid, with_for_update=True)
        if snap is None or snap.conversation_id not in allowed_conversations:
            raise ValueError(f"交付引用的临时网页快照不可用或不属于当前研发分支：{sid}")
        if snapshot_is_expired(session, snap):
            raise ValueError(f"交付引用的临时网页快照已过期清理：{sid}（{snap.url}）")
        try:
            source_id, version_id, already = promote_snapshot_in_session(
                session,
                snap,
                sources=source_service,
                root_id=root.id,
                record_run_capture=True,
            )
        except WebSnapshotExpired:
            raise ValueError(f"交付引用的临时网页快照已过期清理：{sid}（{snap.url}）") from None
        if version_id not in seen_versions:
            material_refs.append(
                {"source_id": source_id, "source_version_id": version_id, "title": snap.title}
            )
            seen_versions.add(version_id)
        extra_version_ids.append(version_id)
        promoted_records.append(
            {
                "snapshot_id": snap.id,
                "source_id": source_id,
                "source_version_id": version_id,
                "permanent_url": f"/api/source-versions/{version_id}/content",
                "title": snap.title,
                "url": snap.url,
                "already_promoted": already,
            }
        )
    return promoted_records, material_refs, extra_version_ids


def submit(jobs, run_id, worker_id, call_id, content):
    from knowledgeops_agent.research.execution import active_binding
    from knowledgeops_agent.research.experiments import cancel_branch
    from knowledgeops_agent.sources.service import SourceService

    normalized_content = {**content, "source_version_ids": content.get("source_version_ids") or []}
    fingerprint_payload = dict(normalized_content)
    if not fingerprint_payload.get("web_snapshot_ids"):
        fingerprint_payload.pop("web_snapshot_ids", None)
    key = "research:delivery:" + fingerprint([run_id, call_id])
    request_hash = fingerprint(fingerprint_payload)
    # 在进入 lock_control 写事务之前初始化 SourceService，避免持锁期间执行目录 mkdir。
    snapshot_ids = _collect_delivery_snapshot_ids(normalized_content)
    source_service = None
    if snapshot_ids:
        store = jobs.sessions.kw.get("info", {}).get("source_store")
        storage_root = store.root if store is not None else Path("/tmp/knowledgeops-sources")
        source_service = SourceService(jobs.sessions, storage_root)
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
        auto_promoted, updated_material_refs, promoted_version_ids = _auto_promote_delivery_snapshots(
            session, source_service, root, branch, head, snapshot_ids
        )
        rewrite_map = {
            item["snapshot_id"]: item["permanent_url"]
            for item in auto_promoted
        }
        rewritten_content = {
            **normalized_content,
            "diagnosis": _rewrite_snapshot_links(normalized_content.get("diagnosis") or "", rewrite_map),
            "recommendations": _rewrite_snapshot_links(
                normalized_content.get("recommendations") or "", rewrite_map
            ),
            "limitations": _rewrite_snapshot_links(normalized_content.get("limitations") or "", rewrite_map),
        }
        combined_source_version_ids = list(
            dict.fromkeys([*normalized_content["source_version_ids"], *promoted_version_ids])
        )
        previous_refs = head.state.get("provenance_refs", [])
        pinned = {ref.get("evidence_id") or ref.get("artifact_id") for ref in previous_refs}
        identifiers = list(dict.fromkeys(normalized_content["evidence_ids"]))
        for identifier in identifiers:
            evidence.scope_checked(session, identifier, branch, pinned)
        temp_state = {**head.state, "material_refs": updated_material_refs}
        head_for_check = ResearchRevision(
            id=head.id, branch_id=head.branch_id, number=head.number, state=temp_state
        )
        materials = _materials(session, head_for_check, branch, identifiers, combined_source_version_ids)
        if not identifiers and not auto_promoted and not normalized_content["limitations"]:
            raise ValueError("缺少固定依据时请具体说明依据不足的限制。")
        delivery_id = new_id()
        from knowledgeops_agent.research.docs import sync_handoff_md

        synced_handoff = sync_handoff_md(session, task, branch, temp_state)
        head = _append(session, branch, {
            **temp_state,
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
                "source_version_ids": combined_source_version_ids,
                "materials": materials,
                "evidence_ids": identifiers,
                "auto_promoted_web_sources": auto_promoted,
            },
        )
        session.add(row)
        session.flush()
        branch.pending_delivery_id = row.id
        cancel_branch(session, branch.id, "准备交付，撤回尚未收录的实验授权。")
        autonomy.invalidate(session, branch.task_id, "已提交成果，等待收尾与用户验收。", branch_id=branch.id)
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
            **({"auto_promoted_web_sources": auto_promoted} if auto_promoted else {}),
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
            opening = fence
        elif fence[1][0] == opening[1][0] and len(fence[1]) >= len(opening[1]) and not fence[2].strip():
            opening = None
    return excerpt if opening is None else excerpt[:opening.start()].rstrip() + "…"


def _chat_delivery(session, task, row, answer):
    fixed_ids = row.content.get("evidence_ids", [])
    evidence_ids = set(session.scalars(select(Evidence.id).where(Evidence.id.in_(fixed_ids)))) if fixed_ids else set()
    workbench = f"/research/{task.id}"
    citations = {
        identifier: (f"[citation](/api/evidence/{identifier})" if identifier in evidence_ids
                     else f"[研究摘录]({workbench}/evidence/{identifier})")
        for identifier in fixed_ids
    }

    def fixed_citation(match):
        link_id, marker, url_id = match.groups()
        token = marker.strip() if marker else ""
        identifier = link_id or url_id or token.removeprefix(":").strip()
        return citations.get(identifier, "（未列入固定证据）")

    diagnosis, recommendations = (
        _CHAT_CITATION.sub(fixed_citation, row.content.get(key, "").strip())
        for key in ("diagnosis", "recommendations")
    )
    diagnosis_heading = "\n\n**核心诊断精要**\n\n"
    recommendations_heading = "\n\n**落地建议精要**\n\n"
    revision = f"{workbench}/branches/{row.branch_id}/revisions/{row.source_revision_id}"
    footer = f"\n\n[查看研发成果]({workbench}?delivery={row.id}) · [固定研究版本]({revision})"
    fallback = f"\n\n固定证据：{citations[fixed_ids[0]]}" if fixed_ids else ""
    budget = _CHAT_DELIVERY_LIMIT - len(answer + diagnosis_heading + recommendations_heading + footer + fallback)
    # 为两节都保留阅读空间，较短的一节用不完的字数交给另一节。
    recommendation_budget = min(len(recommendations), budget - min(len(diagnosis), budget * 3 // 5))
    diagnosis = _chat_excerpt(diagnosis, budget - recommendation_budget)
    recommendations = _chat_excerpt(recommendations, recommendation_budget)
    if any(link in diagnosis or link in recommendations for link in citations.values()):
        fallback = ""
    text = answer + diagnosis_heading + diagnosis + recommendations_heading + recommendations + fallback + footer
    excerpts = [{"artifact_id": identifier} for identifier, link in citations.items()
                if identifier not in evidence_ids and link in text]
    return text, excerpts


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

            for identifier in row.content.get("evidence_ids", []):
                evidence.scope_checked(session, identifier, branch, row.content["evidence_ids"])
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



def knowledge_draft(knowledge, task_id, delivery_id, body):
    from knowledgeops_agent.knowledge.citations import EVIDENCE_LINK, EVIDENCE_URL, evidence_ids
    from knowledgeops_agent.research.trial import run_trial_owner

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
        conversation = session.get(Conversation, task.home_conversation_id) if task.home_conversation_id else None
        if (conversation and conversation.trial_case is not None) or run_trial_owner(session, row.submit_run_id):
            raise ResearchConflict("trial_delivery", "试用成果请保存在研发任务中，不能转为正式知识库草稿。")
        prior = _read_receipt(session, key, request_hash)
        if prior is not None:
            return {**prior, "reused": True}

        verified, citations, excerpts, excerpt_urls = set(), [], {}, {}
        identifiers = row.content.get("evidence_ids", [])
        content = row.content
        markdown = (
            f"## 核心诊断\n\n{content['diagnosis']}\n\n## 落地建议\n\n{content['recommendations']}\n\n"
            f"## 已知局限\n\n{content['limitations'] or '未记录额外局限。'}"
        )
        for identifier in identifiers:
            entry = evidence.scope_checked(session, identifier, branch, identifiers)
            if session.get(Evidence, identifier) is not None:
                verified.add(identifier)
                citations.append(f"- [citation](/api/evidence/{identifier})")
            else:
                title = " ".join((entry.get("title") or "").splitlines()).strip() or "研究摘录"
                label = re.sub(r"([\\\[\]])", r"\\\1", title)
                url = excerpt_urls[identifier] = f"/research/{task_id}/evidence/{identifier}"
                excerpts[identifier] = f"[{label}]({url})"

        markdown = EVIDENCE_LINK.sub(lambda match: excerpts.get(match[1], match[0]), markdown)
        for identifier, link in excerpts.items():
            markdown = re.sub(
                rf"\[citation\s*:\s*{re.escape(identifier)}\s*\]",
                lambda _, replacement=link: replacement, markdown, flags=re.IGNORECASE,
            )
        markdown = EVIDENCE_URL.sub(lambda match: excerpt_urls.get(match[1], match[0]), markdown)
        auto_promoted_web = [
            item for item in (content.get("auto_promoted_web_sources") or []) if isinstance(item, dict)
        ]
        web_rewrite_map = {
            item["snapshot_id"]: item.get("permanent_url")
            or f"/api/source-versions/{item['source_version_id']}/content"
            for item in auto_promoted_web
            if item.get("snapshot_id") and item.get("source_version_id")
        }
        markdown = _rewrite_snapshot_links(markdown, web_rewrite_map)
        if set(evidence_ids(markdown)) - verified:
            raise ResearchConflict("unlisted_evidence", "正文包含未在该成果固定的证据，请复核成果的引用。")
        if citations:
            markdown += "\n\n## 引用证据\n\n" + "\n".join(citations)
        if excerpts:
            markdown += "\n\n## 参考摘录\n\n" + "\n".join(f"- {link}" for link in excerpts.values())
        if auto_promoted_web:
            promoted_lines = []
            for item in auto_promoted_web:
                ver_id = item.get("source_version_id")
                if not ver_id:
                    continue
                perm_url = item.get("permanent_url") or f"/api/source-versions/{ver_id}/content"
                raw_title = " ".join((item.get("title") or "").splitlines()).strip() or "外部参考资料"
                safe_label = re.sub(r"([\\\[\]])", r"\\\1", raw_title)
                origin_url = (item.get("url") or "").strip()
                suffix = f"（原链接：{origin_url}）" if origin_url else ""
                promoted_lines.append(f"- [{safe_label}]({perm_url}){suffix}")
            if promoted_lines:
                markdown += "\n\n## 外部参考资料（已固化）\n\n" + "\n".join(promoted_lines)
        draft = knowledge.create_draft(
            root_id=row.submit_run_id, operations=[{
                "action": "create", "title": body.title or content["title"], "body": markdown,
                "summary": content["diagnosis"][:3000], "category": body.category, "tags": body.tags,
            }], operation_key=key, independently_saved=True, extra_evidence=verified, session=session,
        )
        latest_key = f"research:delivery-draft-latest:{row.id}"
        latest = session.get(OperationReceipt, latest_key)
        pointer = {"draft_id": draft["id"]}
        if latest is None:
            _save_receipt(session, latest_key, request_hash, pointer)
        else:
            latest.request_hash, latest.result = request_hash, pointer
        return _save_receipt(session, key, request_hash, {"draft": draft, "delivery_id": row.id, "reused": False})
