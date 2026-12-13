"""以真实 PostgreSQL 验证发布边界，任何测试清理都限定到 knowledgeops_test。"""

from __future__ import annotations

import importlib
import io
import zipfile

import pytest
from sqlalchemy import event, select


@pytest.fixture
def services(tmp_path, business_sessions):
    db = importlib.import_module("knowledgeops_agent.persistence.models")
    sources = importlib.import_module("knowledgeops_agent.sources.service")
    knowledge = importlib.import_module("knowledgeops_agent.knowledge.service")
    sessions = business_sessions
    yield (
        db,
        sources.SourceService(sessions, tmp_path),
        knowledge.KnowledgeService(sessions),
        sessions,
    )


def test_policy_v7_and_persistent_links(services):
    from knowledgeops_agent.knowledge.policy import load_knowledge_policy

    policy = load_knowledge_policy()
    assert policy.version == "knowledgeops-domain-v7"
    assert "object_link" in policy.content and "不强制文末附 ## 参考资料" in policy.content
    assert "禁止生成 /api/evidence/" in policy.content and "[citation:...]" in policy.content
    _, sources, knowledge, _ = services
    source, evidence, doc = publish_article(knowledge, sources)
    assert evidence["object_link"].endswith(f"](/sources/{source['id']}?version={evidence['source_version_id']})")
    read = knowledge.read_document(doc["id"], root_id="reader")
    assert read["object_link"].endswith(f"](/knowledge/{doc['id']})")
    assert "evidence_id" not in read


def test_object_link_and_citation_sanitize_newlines_and_trailing_backslash(services):
    _, sources, knowledge, _ = services
    raw_source_title = "第一行\r\n第二行 [草稿] \\\n"
    source = sources.import_text(raw_source_title, "来源正文内容。")
    evidence = sources.read_segment(source["segments"][0]["id"], root_id="sanitize-root")
    assert evidence["object_link"] == f"[第一行 第二行 （草稿）](/sources/{source['id']}?version={evidence['source_version_id']})"
    assert evidence["citation"] == evidence["object_link"]
    knowledge.grant_direct("sanitize-root")
    draft = knowledge.create_draft(
        "sanitize-root",
        [
            {
                "action": "create",
                "title": "知识标题\n附注 [v2] \\\\",
                "body": f"正文内容。{evidence['citation']}",
            }
        ],
    )
    doc_id = knowledge.publish(draft["id"], idempotency_key="sanitize-doc")["document_ids"][0]
    read = knowledge.read_document(doc_id, root_id="sanitize-reader")
    assert read["object_link"] == f"[知识标题 附注 （v2）](/knowledge/{doc_id})"
    assert read["citation"] == read["object_link"]

    # 纯反斜杠标题清理后为空时回退默认文案
    slash_source = sources.import_text("\\", "仅反斜杠标题。")
    slash_ev = sources.read_segment(slash_source["segments"][0]["id"], root_id="sanitize-slash")
    assert slash_ev["object_link"] == f"[资料](/sources/{slash_source['id']}?version={slash_ev['source_version_id']})"
    assert slash_ev["citation"] == slash_ev["object_link"]


def evidence_for(sources, root="root", body="版本检查防止并发写入覆盖。"):
    source = sources.import_text("并发控制材料", body)
    evidence = sources.read_segment(source["segments"][0]["id"], root_id=root)
    return source, evidence


def record_knowledge_read(sessions, knowledge, document_id, *, root_id, version_id=None, start=0, length=6000):
    from knowledgeops_agent.app.runs.service import RunService
    from knowledgeops_agent.persistence.models import Run

    row = knowledge.read_document(document_id, root_id=root_id, version_id=version_id, start=start, length=length)
    with sessions.begin() as session:
        if session.get(Run, root_id) is None:
            session.add(Run(
                id=root_id, root_id=root_id, checkpoint_id=root_id, kind="agent", status="running",
                task="read", input_data={}, budgets={}, outcome={},
            ))
    RunService(sessions).append_event(root_id, "knowledge_read", {
        key: row[key] for key in ("document_id", "version_id", "start", "end")
    })
    return row


def draft_article(service, evidence, *, root="root", title="并发更新"):
    return service.create_draft(
        root,
        [
            {
                "action": "create",
                "title": title,
                "body": f"# {title}\n\n版本检查保护并发修改。{evidence['citation']}",
            }
        ],
    )


def publish_article(service, sources, root="root"):
    source, evidence = evidence_for(sources, root)
    service.grant_direct(root)
    draft = draft_article(service, evidence, root=root)
    receipt = service.publish(draft["id"], idempotency_key=f"publish-{root}")
    document = service.get_document(receipt["document_ids"][0])
    return source, evidence, document


def metadata_article(service, sources):
    """建立带真实关系的文章，供正文修改与元数据清空合同验证。"""
    _, _, related = publish_article(service, sources, root="related")
    _, evidence = evidence_for(sources, "metadata")
    service.grant_direct("metadata")
    draft = service.create_draft(
        "metadata",
        [
            {
                "action": "create",
                "title": "事务中的幂等",
                "body": "正文。" + evidence["citation"],
                "summary": "保留摘要",
                "category": "工程/事务",
                "tags": ["幂等", "PostgreSQL"],
                "relations": [{"target_id": related["document_id"], "label": "关联文章"}],
            }
        ],
    )
    receipt = service.publish(draft["id"], idempotency_key="metadata-create")
    return service.get_document(receipt["document_ids"][0])


def test_body_update_inherits_omitted_metadata_and_exposes_it_on_read(services):
    _, sources, knowledge, sessions = services
    original = metadata_article(knowledge, sources)
    read = record_knowledge_read(sessions, knowledge, original["document_id"], root_id="metadata")
    for key in ("summary", "category", "tags", "relations", "archived"):
        assert read[key] == original[key]
    assert "citation_ids" not in read and "citation_ids" not in original
    assert read["is_current_version"] is True
    draft = knowledge.create_draft(
        "metadata",
        [
            {
                "action": "update",
                "document_id": original["document_id"],
                "base_version_id": original["version_id"],
                "title": original["title"],
                "body": original["body"] + "\n增加已确认的解释。",
            }
        ],
        require_prior_read=True,
    )
    knowledge.publish(draft["id"], idempotency_key="metadata-update")
    updated = knowledge.get_document(original["document_id"])
    for key in ("summary", "category", "tags", "relations"):
        assert updated[key] == original[key]
        assert draft["after"][original["document_id"]][key] == original[key]
    assert updated["version"] == 2


def test_read_version_exposes_historical_metadata_without_cross_authorizing(services):
    """读取历史版本返回其真实归档状态，且必须完整读取当前版本才可更新。"""
    _, sources, knowledge, sessions = services
    _, evidence, original = publish_article(knowledge, sources)
    archived = knowledge.create_draft(
        "root",
        [
            {
                "action": "archive",
                "document_id": original["id"],
                "base_version_id": original["version_id"],
            }
        ],
    )
    knowledge.publish(archived["id"], idempotency_key="archive-citation-fixture")
    historical = record_knowledge_read(
        sessions, knowledge, original["id"], root_id="reader", version_id=original["version_id"]
    )
    current = record_knowledge_read(sessions, knowledge, original["id"], root_id="reader")
    assert historical["is_current_version"] is False
    assert historical["archived"] is False
    assert current["is_current_version"] is True and current["archived"] is True
    assert "citation_ids" not in historical and "citation_ids" not in current
    assert sources.full_content(evidence["source_version_id"])["text"] == evidence["text"]
    knowledge.create_draft(
        "reader",
        [
            {
                "action": "update",
                "document_id": original["id"],
                "base_version_id": current["version_id"],
                "title": current["title"],
                "body": current["text"] + "\n补充说明。",
            }
        ],
        require_prior_read=True,
    )


def test_explicit_empty_metadata_clears_fields_and_differs_from_omitted_request(services):
    _, sources, knowledge, _ = services
    original = metadata_article(knowledge, sources)
    operation = {
        "action": "update",
        "document_id": original["document_id"],
        "base_version_id": original["version_id"],
        "title": original["title"],
        "body": original["body"],
    }
    draft = knowledge.create_draft("metadata", [operation], operation_key="same-tool-call")
    explicit = {**operation, "summary": "", "category": "", "tags": [], "relations": []}
    with pytest.raises(ValueError, match="another draft request"):
        knowledge.create_draft("metadata", [explicit], operation_key="same-tool-call")
    revised = knowledge.edit_draft(draft["id"], [explicit], expected_revision=1)
    # 用户编辑使旧任务的自动许可失效，按UI同一流程确认这份修订后发布。
    knowledge.approve(revised["id"], expected_revision=revised["revision"])
    knowledge.publish(revised["id"], idempotency_key="clear-metadata")
    current = knowledge.get_document(original["document_id"])
    assert [current[key] for key in ("summary", "category", "tags", "relations")] == [
        "",
        "",
        [],
        [],
    ]


def test_old_draft_update_requires_review_instead_of_guessing_empty_field_intent(services):
    db, sources, knowledge, sessions = services
    original = metadata_article(knowledge, sources)
    operation = {
        "action": "update",
        "document_id": original["document_id"],
        "base_version_id": original["version_id"],
        "title": original["title"],
        "body": original["body"],
        "summary": "",
        "category": "",
        "tags": [],
        "relations": [],
    }
    draft = knowledge.create_draft("metadata", [operation])
    with sessions.begin() as session:
        row = session.get(db.ChangeSet, draft["id"])
        row.operation_format = 1
    with pytest.raises(ValueError, match="legacy draft"):
        knowledge.publish(draft["id"], idempotency_key="legacy-publish")
    revised = knowledge.edit_draft(draft["id"], [operation], expected_revision=1)
    assert revised["requires_impact_confirmation"]
    with pytest.raises(PermissionError):
        knowledge.publish(draft["id"], idempotency_key="legacy-publish")
    knowledge.approve(draft["id"], expected_revision=2, confirm_impact=True)
    knowledge.publish(draft["id"], idempotency_key="legacy-publish")
    assert knowledge.get_document(original["document_id"])["summary"] == ""


def test_source_import_is_deduplicated_and_evidence_has_exact_location(services):
    db, sources, _, sessions = services
    one, evidence = evidence_for(sources)
    two = sources.import_text("相同材料另一个显示名", "版本检查防止并发写入覆盖。")
    assert one["version_id"] == two["version_id"]
    assert evidence["text"] == "版本检查防止并发写入覆盖。"
    assert evidence["start"] == 0 and evidence["end"] == 13
    with sessions() as session:
        assert len(session.scalars(select(db.SourceVersion)).all()) == 1


def test_preview_cannot_publish_then_approval_atomically_updates_search(services):
    db, sources, knowledge, sessions = services
    _, evidence = evidence_for(sources)
    draft = draft_article(knowledge, evidence)
    with pytest.raises(PermissionError):
        knowledge.publish(draft["id"], idempotency_key="attempt-before-approval")
    assert knowledge.list_documents() == []
    knowledge.approve(draft["id"])
    receipt = knowledge.publish(draft["id"], idempotency_key="approved-operation")
    repeated = knowledge.publish(draft["id"], idempotency_key="approved-operation")
    assert repeated == receipt
    hit = knowledge.search("并发更新")[0]
    assert hit["document_id"] == receipt["document_ids"][0]
    assert hit["version"] == 1
    assert "版本检查" in hit["snippet"]
    with sessions() as session:
        assert len(session.scalars(select(db.KnowledgeVersion)).all()) == 1
        assert len(session.scalars(select(db.PublishReceipt)).all()) == 1


def test_unread_links_do_not_grant_publication(services):
    _, sources, knowledge, _ = services
    _, evidence = evidence_for(sources, root="another-run")
    draft = draft_article(knowledge, evidence)
    assert draft["status"] == "draft"
    assert not knowledge.list_documents()


def test_object_links_and_legacy_text_publish_cleanly_without_citation_ids(services):
    """正文中的对象链接与旧链接文本均按原文发布，不再写入 citation_ids。"""
    _, sources, knowledge, _ = services
    _, evidence = evidence_for(sources)
    body = f"原文 `{evidence['object_link']}`。另见 {evidence['object_link']}，可追溯。"
    draft = knowledge.create_draft(
        "root", [{"action": "create", "title": "引用展示", "body": body}]
    )
    knowledge.grant_direct("root")
    receipt = knowledge.publish(draft["id"], idempotency_key="inline-citation")
    doc = knowledge.get_document(receipt["document_ids"][0])
    assert doc["body"] == body and "citation_ids" not in doc


def test_verified_citation_markers_are_preserved_in_preview_publish_and_export(services):
    """旧占位符只作普通文本。"""
    _, sources, knowledge, _ = services
    _, evidence = evidence_for(sources)
    body = f"材料结论[citation:{evidence['source_version_id']}]。"
    draft = knowledge.create_draft(
        "root", [{"action": "create", "title": "来源可追溯", "body": body}]
    )
    rendered = body
    assert draft["operations"][0]["body"] == rendered
    assert next(iter(draft["after"].values()))["body"] == rendered
    knowledge.grant_direct("root")
    receipt = knowledge.publish(draft["id"], idempotency_key="render-verified-marker")
    document = knowledge.get_document(receipt["document_ids"][0])
    assert document["body"] == rendered
    assert "citation_ids" not in document
    with zipfile.ZipFile(io.BytesIO(knowledge.export_markdown())) as archive:
        article = archive.read(f"documents/{document['id']}.md").decode()
        assert body in article


@pytest.mark.parametrize("marker", ["[citation]", "[citation:]", "[citation:not-real]"])
def test_unmapped_markers_do_not_gain_provenance(services, marker):
    _, sources, knowledge, _ = services
    _, evidence = evidence_for(sources, root="another-task")
    body = marker + evidence["citation"]
    draft = knowledge.create_draft("root", [{"action": "create", "title": "未定位", "body": body}])
    knowledge.grant_direct("root")
    result = knowledge.publish(draft["id"], idempotency_key="legacy-placeholder")
    doc = knowledge.get_document(result["document_ids"][0])
    assert doc["body"] == body and "citation_ids" not in doc


def test_literal_placeholder_examples_are_preserved(services):
    _, sources, knowledge, _ = services
    _, evidence = evidence_for(sources)
    body = "示例：`[citation]`。\n\n```text\n[citation:not-real]\n```\n" + evidence["citation"]
    draft = knowledge.create_draft(
        "root", [{"action": "create", "title": "格式说明", "body": body}]
    )
    assert draft["operations"][0]["body"] == body


def test_version_conflict_preserves_new_content_and_index(services):
    _, sources, knowledge, _ = services
    _, evidence, document = publish_article(knowledge, sources)
    original_version = document["version_id"]
    first = knowledge.create_draft(
        "root",
        [
            {
                "action": "update",
                "document_id": document["id"],
                "base_version_id": original_version,
                "title": "事务隔离",
                "body": f"事务必须整体提交。{evidence['citation']}",
            }
        ],
    )
    stale = knowledge.create_draft(
        "root",
        [
            {
                "action": "update",
                "document_id": document["id"],
                "base_version_id": original_version,
                "title": "过期更新",
                "body": f"旧编辑内容。{evidence['citation']}",
            }
        ],
    )
    knowledge.publish(first["id"], idempotency_key="first-update")
    with pytest.raises(ValueError, match="version conflict"):
        knowledge.publish(stale["id"], idempotency_key="stale-update")
    current = knowledge.get_document(document["id"])
    assert current["title"] == "事务隔离" and current["version"] == 2
    assert knowledge.search("事务隔离")[0]["version_id"] == current["version_id"]
    assert knowledge.search("过期更新") == []


def test_archive_and_restore_create_versions_and_keep_historical_evidence(services):
    _, sources, knowledge, _ = services
    _, evidence, document = publish_article(knowledge, sources)
    old_version = document["version_id"]
    archive = knowledge.create_draft(
        "root",
        [
            {
                "action": "archive",
                "document_id": document["id"],
                "base_version_id": old_version,
            }
        ],
    )
    knowledge.publish(archive["id"], idempotency_key="archive")
    assert knowledge.search("并发更新") == []
    assert sources.full_content(evidence["source_version_id"])["text"] == "版本检查防止并发写入覆盖。"
    archived = knowledge.get_document(document["id"])
    restore = knowledge.create_draft(
        "root",
        [
            {
                "action": "restore",
                "document_id": document["id"],
                "base_version_id": archived["version_id"],
                "restore_version_id": old_version,
            }
        ],
    )
    knowledge.publish(restore["id"], idempotency_key="restore")
    current = knowledge.get_document(document["id"])
    assert current["version"] == 3 and current["archived"] is False
    assert knowledge.get_document(document["id"], version_id=old_version)["version"] == 1


def test_merge_requires_impact_confirmation_even_with_direct_grant(services):
    _, sources, knowledge, _ = services
    _, evidence, one = publish_article(knowledge, sources)
    two_draft = draft_article(knowledge, evidence, title="第二篇")
    two_receipt = knowledge.publish(two_draft["id"], idempotency_key="second-article")
    two = knowledge.get_document(two_receipt["document_ids"][0])
    operations = [
        {"action": "archive", "document_id": doc["id"], "base_version_id": doc["version_id"]}
        for doc in (one, two)
    ]
    operations.append(
        {"action": "create", "title": "合并文章", "body": f"合并后的知识。{evidence['citation']}"}
    )
    draft = knowledge.create_draft("root", operations)
    assert draft["requires_impact_confirmation"] is True
    with pytest.raises(PermissionError):
        knowledge.publish(draft["id"], idempotency_key="no-impact-confirmation")
    knowledge.approve(draft["id"], confirm_impact=True)
    knowledge.publish(draft["id"], idempotency_key="confirmed-merge")
    assert [doc["title"] for doc in knowledge.list_documents()] == ["合并文章"]


def test_merge_into_existing_document_still_requires_impact_confirmation(services):
    """合并可以复用目标文档 ID；直接保存授权不能代替影响范围确认。"""
    _, sources, knowledge, _ = services
    _, evidence, destination = publish_article(knowledge, sources)
    other = draft_article(knowledge, evidence, title="待合入文章")
    receipt = knowledge.publish(other["id"], idempotency_key="second-article")
    source = knowledge.get_document(receipt["document_ids"][0])
    draft = knowledge.create_draft(
        "root",
        [
            {
                "action": "update",
                "document_id": destination["id"],
                "base_version_id": destination["version_id"],
                "title": "合并后的现有文章",
                "body": f"合并后的知识。{evidence['citation']}",
            },
            {
                "action": "archive",
                "document_id": source["id"],
                "base_version_id": source["version_id"],
            },
        ],
    )
    with pytest.raises(PermissionError):
        knowledge.publish(draft["id"], idempotency_key="before-impact-confirmation")
    assert draft["requires_impact_confirmation"]
    assert knowledge.get_document(destination["id"])["version"] == 1
    assert not knowledge.get_document(source["id"])["archived"]
    knowledge.approve(draft["id"], confirm_impact=True)
    knowledge.publish(draft["id"], idempotency_key="confirmed-existing-merge")
    assert knowledge.get_document(destination["id"])["version"] == 2
    assert knowledge.get_document(source["id"])["archived"]


def test_mid_transaction_failure_rolls_back_all_documents_and_index(services):
    db, sources, knowledge, sessions = services
    _, evidence = evidence_for(sources)
    knowledge.grant_direct("root")
    draft = knowledge.create_draft(
        "root",
        [
            {"action": "create", "title": title, "body": f"测试事务。{evidence['citation']}"}
            for title in ("事务一", "事务二")
        ],
    )
    engine = sessions.kw["bind"]
    seen = 0

    def break_second_version(conn, cursor, statement, parameters, context, executemany):
        nonlocal seen
        if statement.startswith("INSERT INTO knowledge_versions"):
            seen += 1
            if seen == 2:
                raise RuntimeError("injected database interruption")

    event.listen(engine, "before_cursor_execute", break_second_version)
    try:
        with pytest.raises(RuntimeError, match="injected database"):
            knowledge.publish(draft["id"], idempotency_key="atomic-operation")
    finally:
        event.remove(engine, "before_cursor_execute", break_second_version)
    assert seen == 2
    assert knowledge.list_documents() == []
    assert knowledge.search("事务") == []
    with sessions() as session:
        assert list(session.scalars(select(db.PublishReceipt))) == []
    knowledge.publish(draft["id"], idempotency_key="atomic-operation")
    assert len(knowledge.list_documents()) == 2


def test_editing_draft_invalidates_old_approval_and_stale_editor(services):
    _, sources, knowledge, _ = services
    _, evidence = evidence_for(sources)
    draft = draft_article(knowledge, evidence)
    knowledge.approve(draft["id"], expected_revision=1)
    changes = [{**draft["operations"][0], "title": "修订后的标题"}]
    edited = knowledge.edit_draft(draft["id"], changes, expected_revision=1)
    assert edited["revision"] == 2 and edited["status"] == "draft"
    with pytest.raises(PermissionError):
        knowledge.publish(draft["id"], idempotency_key="stale-approval")
    with pytest.raises(ValueError, match="revision"):
        knowledge.approve(draft["id"], expected_revision=1)
    with pytest.raises(ValueError, match="revision"):
        knowledge.edit_draft(draft["id"], changes, expected_revision=1)
    knowledge.approve(draft["id"], expected_revision=2)
    assert (
        knowledge.publish(draft["id"], idempotency_key="current-approval")["outcome"] == "published"
    )


def test_replayed_draft_tool_returns_same_draft_but_rejects_different_payload(services):
    _, sources, knowledge, _ = services
    _, evidence = evidence_for(sources)
    operations = [{"action": "create", "title": "幂等", "body": evidence["citation"]}]
    one = knowledge.create_draft("root", operations, operation_key="run:tool-1")
    again = knowledge.create_draft("root", operations, operation_key="run:tool-1")
    assert one["id"] == again["id"]
    assert len(knowledge.list_drafts()) == 1
    with pytest.raises(ValueError, match="idempotency"):
        knowledge.create_draft("other", operations, operation_key="run:tool-1")


def test_agent_update_requires_reading_entire_base_version(services):
    _, sources, knowledge, sessions = services
    _, _, doc = publish_article(knowledge, sources)
    operation = {
        "action": "update",
        "document_id": doc["id"],
        "base_version_id": doc["version_id"],
        "title": "补充后的文章",
        "body": doc["body"],
    }
    with pytest.raises(ValueError, match="read"):
        knowledge.create_draft("new-root", [operation], require_prior_read=True)
    half = max(1, len(doc["body"]) // 2)
    record_knowledge_read(sessions, knowledge, doc["id"], root_id="new-root", start=0, length=half)
    with pytest.raises(ValueError, match="read"):
        knowledge.create_draft("new-root", [operation], require_prior_read=True)
    evidence = record_knowledge_read(sessions, knowledge, doc["id"], root_id="new-root", start=half)
    assert evidence["knowledge_version_id"] == doc["version_id"]
    assert evidence["text"] == doc["body"][half:]
    assert (
        knowledge.create_draft("new-root", [operation], require_prior_read=True)["status"]
        == "draft"
    )


def test_split_retaining_original_still_requires_impact_confirmation(services):
    _, sources, knowledge, _ = services
    _, evidence, doc = publish_article(knowledge, sources)
    split = knowledge.create_draft(
        "root",
        [
            {
                "action": "update",
                "document_id": doc["id"],
                "base_version_id": doc["version_id"],
                "title": "主题一",
                "body": evidence["citation"],
            },
            {"action": "create", "title": "主题二", "body": evidence["citation"]},
        ],
    )
    assert split["requires_impact_confirmation"] is True
    with pytest.raises(PermissionError):
        knowledge.publish(split["id"], idempotency_key="unconfirmed-split")


def test_markdown_export_contains_object_links_and_manifest(services):
    import io
    import json
    import zipfile

    _, sources, knowledge, _ = services
    _, evidence, doc = publish_article(knowledge, sources)
    with zipfile.ZipFile(io.BytesIO(knowledge.export_markdown())) as archive:
        article = archive.read(f"documents/{doc['id']}.md").decode("utf-8")
        assert evidence["object_link"] in article
        assert "/api/evidence/" not in article
        manifest = json.loads(archive.read("manifest.json"))
        assert manifest["documents"][0]["version_id"] == doc["version_id"]


def test_rejected_draft_cannot_publish_even_with_root_direct_grant(services):
    _, sources, knowledge, _ = services
    _, evidence = evidence_for(sources)
    knowledge.grant_direct("root")
    draft = draft_article(knowledge, evidence)
    knowledge.reject(draft["id"], expected_revision=1)
    with pytest.raises(PermissionError):
        knowledge.publish(draft["id"], idempotency_key="rejected-draft")


def test_publish_replay_rejects_key_owned_by_other_completed_changeset(services):
    _, sources, knowledge, _ = services
    _, evidence = evidence_for(sources)
    knowledge.grant_direct("root")
    first = draft_article(knowledge, evidence)
    second = draft_article(knowledge, evidence, title="第二篇")
    knowledge.publish(first["id"], idempotency_key="key-one")
    knowledge.publish(second["id"], idempotency_key="key-two")
    with pytest.raises(ValueError, match="another changeset"):
        knowledge.publish(first["id"], idempotency_key="key-two")


def test_restore_preview_shows_historical_body_not_current_body(services):
    _, sources, knowledge, _ = services
    _, evidence, original = publish_article(knowledge, sources)
    update = knowledge.create_draft(
        "root",
        [
            {
                "action": "update",
                "document_id": original["id"],
                "base_version_id": original["version_id"],
                "title": "新标题",
                "body": "新的正文。" + evidence["citation"],
            }
        ],
    )
    receipt = knowledge.publish(update["id"], idempotency_key="update")
    restore = knowledge.create_draft(
        "root",
        [
            {
                "action": "restore",
                "document_id": original["id"],
                "base_version_id": receipt["version_ids"][0],
                "restore_version_id": original["version_id"],
            }
        ],
    )
    assert restore["before"][original["id"]]["title"] == "新标题"
    assert restore["after"][original["id"]]["body"] == original["body"]
    assert restore["after"][original["id"]]["title"] == original["title"]
    assert restore["after"][original["id"]]["archived"] is False


def test_export_closes_related_archived_documents(services):
    import io
    import json
    import zipfile

    _, sources, knowledge, _ = services
    _, _, original = publish_article(knowledge, sources)
    draft = knowledge.create_draft(
        "root",
        [
            {
                "action": "create",
                "title": "引用原文的文章",
                "body": f"参见[原文](/knowledge/{original['id']})。",
                "relations": [{"target_id": original["id"], "label": "基础概念"}],
            }
        ],
    )
    related = knowledge.publish(draft["id"], idempotency_key="related")
    archived = knowledge.create_draft(
        "root",
        [
            {
                "action": "archive",
                "document_id": original["id"],
                "base_version_id": original["version_id"],
            }
        ],
    )
    knowledge.publish(archived["id"], idempotency_key="archive")
    with zipfile.ZipFile(io.BytesIO(knowledge.export_markdown())) as archive:
        manifest = json.loads(archive.read("manifest.json"))
        assert len(manifest["documents"]) == 2
        reference = next(d for d in manifest["documents"] if d["id"] == original["id"])
        assert reference["reference_only"] and reference["archived"]
        body = archive.read(f"documents/{related['document_ids'][0]}.md").decode()
        assert "/knowledge/" not in body and "基础概念" in body
        assert f"../{reference['path']}" in body


def test_require_read_range_stitching_and_malformed_events(services):
    """验证 _require_read 防御性过滤畸形事件与乱序/分段区间拼接。"""
    from knowledgeops_agent.app.runs.service import RunService

    _, sources, knowledge, sessions = services
    body = "A" * 30 + "B" * 30 + "C" * 30
    _, evidence = evidence_for(sources, root="seed-stitch")
    knowledge.grant_direct("seed-stitch")
    draft = knowledge.create_draft(
        "seed-stitch",
        [{"action": "create", "title": "分段拼接测试", "body": body + evidence["citation"]}],
    )
    doc_id = knowledge.publish(draft["id"], idempotency_key="stitch-seed")["document_ids"][0]
    doc = knowledge.get_document(doc_id)
    total = len(doc["body"])
    mid = total // 2

    jobs = RunService(sessions)
    chat = jobs.create_conversation()
    run1 = jobs.enqueue(chat["id"], "乱序与畸形事件", request_key="stitch-run1")
    # 写入多条畸形 knowledge_read 事件（缺字段、非整型、bool、非法倒置区间）与不完整乱序区间（中间留缺口 [20, 40)）。
    for payload in (
        {"document_id": doc_id, "version_id": doc["version_id"]},
        {"document_id": doc_id, "version_id": doc["version_id"], "start": "0", "end": total},
        {"document_id": doc_id, "version_id": doc["version_id"], "start": False, "end": True},
        {"document_id": doc_id, "version_id": doc["version_id"], "start": 10, "end": 5},
        {"document_id": doc_id, "version_id": doc["version_id"], "start": -1, "end": 10},
        {"document_id": doc_id, "version_id": doc["version_id"], "start": 40, "end": total},
        {"document_id": doc_id, "version_id": doc["version_id"], "start": 0, "end": 20},
    ):
        jobs.append_event(run1["id"], "knowledge_read", payload)

    op = {
        "action": "update",
        "document_id": doc_id,
        "base_version_id": doc["version_id"],
        "title": doc["title"],
        "body": doc["body"] + "\n修订",
    }
    with pytest.raises(ValueError, match="read the entire base version before modifying it"):
        knowledge.create_draft(run1["id"], [op], require_prior_read=True)

    # 补齐缺口区间 [20, 40) 后，乱序三段拼接覆盖全文应放行。
    jobs.append_event(
        run1["id"],
        "knowledge_read",
        {"document_id": doc_id, "version_id": doc["version_id"], "start": 20, "end": 40},
    )
    ok_draft = knowledge.create_draft(run1["id"], [op], require_prior_read=True)
    assert ok_draft["status"] == "draft"

    # 跨分段拼接：前半段 [0, mid) + 后半段 [mid, total)。
    run2 = jobs.enqueue(chat["id"], "两段事件拼接", request_key="stitch-run2")
    jobs.append_event(
        run2["id"],
        "knowledge_read",
        {"document_id": doc_id, "version_id": doc["version_id"], "start": 0, "end": mid},
    )
    with pytest.raises(ValueError, match="read the entire base version before modifying it"):
        knowledge.create_draft(run2["id"], [op], require_prior_read=True)

    jobs.append_event(
        run2["id"],
        "knowledge_read",
        {"document_id": doc_id, "version_id": doc["version_id"], "start": mid, "end": total},
    )
    stitched = knowledge.create_draft(run2["id"], [op], require_prior_read=True)
    assert stitched["status"] == "draft"

