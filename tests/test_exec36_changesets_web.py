"""EXEC-36 C5–C7：真实隔离数据库事务与离线 Markdown 网页样本。"""

import httpx
import pytest
from sqlalchemy import select
from test_api_worker import client as client
from test_api_worker import services as services
from test_knowledge_service import publish_article
from test_migration_0073_research_method_settings import active_run

from knowledgeops_agent.persistence import models as db
from knowledgeops_agent.sources.web import (
    PublicWebReader,
    WebResearchService,
    _strip_leading_yaml_frontmatter,
)


def _update(document, body):
    return {
        "document_id": document["id"],
        "action": "update",
        "base_version_id": document["version_id"],
        "title": document["title"],
        "body": body,
    }


def _assert_not_approved(services, root):
    with services.sessions() as session:
        draft = session.scalars(select(db.ChangeSet).where(db.ChangeSet.root_id == root)).one()
        assert draft.status == "draft" and draft.approved_at is None
        assert not draft.impact_confirmed
        assert not session.scalar(
            select(db.PublishReceipt.id).where(db.PublishReceipt.changeset_id == draft.id)
        )


def test_c5_publish_and_edit_conflicts_roll_back_approval_and_success_replays(client, services):
    knowledge = services.knowledge
    _, _, doc = publish_article(knowledge, services.sources)
    stale = knowledge.create_draft("stale", [_update(doc, "旧草稿")])
    winner = knowledge.create_draft("winner", [_update(doc, "抢先发布")])
    url = f"/api/changesets/{winner['id']}/publish"
    request = {"expected_revision": winner["revision"]}
    keys = {"document_ids", "version_ids", "changeset_id", "outcome"}
    published = client.post(url, json=request)
    assert published.status_code == 200 and set(published.json()) == keys
    assert client.post(url, json=request).json() == published.json()

    failure = client.post(
        f"/api/changesets/{stale['id']}/publish",
        json={"expected_revision": stale["revision"]},
    )
    assert failure.status_code == 409 and "version conflict" in failure.json()["detail"]
    _assert_not_approved(services, "stale")

    edits = f"/api/knowledge/{doc['id']}/edits"
    edit = {
        "request_key": "stale-edit",
        "base_version_id": doc["version_id"],
        "title": doc["title"],
        "body": "过期的页面编辑",
    }
    failure = client.post(edits, json=edit)
    assert failure.status_code == 409 and "version conflict" in failure.json()["detail"]
    _assert_not_approved(services, "user-edit:stale-edit")
    assert knowledge.get_document(doc["id"])["body"] == "抢先发布"
    edit.update(request_key="new-edit", base_version_id=published.json()["version_ids"][0])
    edit["body"] = "已确认的新版本"
    saved = client.post(edits, json=edit)
    assert saved.status_code == 200 and set(saved.json()) == keys
    assert client.post(edits, json=edit).json() == saved.json()
    assert knowledge.get_document(doc["id"])["version"] == 3


def test_c5_publish_preserves_impact_confirmation(client, services):
    _, _, doc = publish_article(services.knowledge, services.sources)
    draft = services.knowledge.create_draft(
        "split",
        [
            _update(doc, "拆分后第一部分"),
            {"action": "create", "title": "拆分文章", "body": "第二部分"},
        ],
    )
    url = f"/api/changesets/{draft['id']}/publish"
    request = {"expected_revision": draft["revision"]}
    assert client.post(url, json=request).status_code == 403
    _assert_not_approved(services, "split")
    response = client.post(url, json={**request, "confirm_impact": True})
    assert response.status_code == 200 and len(response.json()["version_ids"]) == 2


def test_c6_approved_review_deletion_releases_the_old_version(client, services):
    knowledge = services.knowledge
    _, _, doc = publish_article(knowledge, services.sources)
    old = knowledge.create_draft("historical", [_update(doc, "待清理旧稿")])
    knowledge.approve(old["id"], expected_revision=old["revision"])
    new = knowledge.create_draft("new", [_update(doc, "最新正文")])
    response = client.post(
        f"/api/changesets/{new['id']}/publish", json={"expected_revision": new["revision"]}
    )
    assert response.status_code == 200
    version_url = f"/api/knowledge/{doc['id']}/versions/{doc['version_id']}"
    assert client.delete(version_url).status_code == 409
    deleted = client.delete(f"/api/changesets/{old['id']}")
    assert deleted.status_code == 200 and deleted.json() == {"id": old["id"], "deleted": True}
    assert client.delete(version_url).json()["remaining_versions"] == 1
    assert knowledge.get_document(doc["id"])["body"] == "最新正文"


def test_c6_approved_review_still_protects_run_learning_task_and_collaboration(client, services):
    with services.sessions.begin() as s:
        run = active_run(s)
        draft = db.ChangeSet(root_id=run.id, operations=[], status="approved", approved_at=db.utcnow())
        task = db.LearningTask(
            request_key="approved-task", creation_input={}, title="学习", goal="阻断删除", status="active"
        )
        s.add_all([task, draft])
    url = f"/api/changesets/{draft.id}"

    def blocked(reason):
        response = client.delete(url)
        assert response.status_code == 409 and reason in response.json()["detail"]
        with services.sessions() as session:
            assert session.get(db.ChangeSet, draft.id).status == "approved"

    blocked("运行仍在使用")
    with services.sessions.begin() as s:
        s.get(db.Run, run.id).status = "completed"
        unit = db.LearningUnit(
            task_id=task.id, key="unit", position=1, title="学习", goal="验证",
            budgets={}, draft_id=draft.id,
        )
        s.add(unit)
    blocked("学习任务仍在使用")
    with services.sessions.begin() as s:
        s.get(db.LearningTask, task.id).status = "cancelled"
        collaboration_run = active_run(s)
        collab = db.LearningCollaboration(
            task_id=task.id, unit_id=unit.id, root_id=collaboration_run.id,
            role="reviewer", operation_key="approved-collaboration", requirements_revision=1,
            draft_id=draft.id, draft_revision=draft.revision, draft_hash="0" * 64,
            configuration_hash="1" * 64, input_manifest={}, storage_key="learning/test.md",
            material_hash="2" * 64, material_length=10, status="pending", round=1,
        )
        s.add(collab)
    blocked("进行中的学习协作")
    with services.sessions.begin() as s:
        s.get(db.LearningCollaboration, collab.id).status = "completed"
    blocked("未结束的学习协作运行")
    with services.sessions.begin() as s:
        s.get(db.Run, collaboration_run.id).status = "completed"
    assert client.delete(url).status_code == 200


_BODY = (
    "# Interrupts\r\n\r\n"
    "An interrupt pauses the current graph and waits for a reviewer to supply a value.\r\n"
    "\r\n---\r\n\r\n~~~yaml\r\n---\r\nagent: example\r\n---\r\n~~~\r\n"
)
_URL = "https://docs.langchain.com/oss/python/langgraph/interrupts"


def _capture(text, mime="text/markdown"):
    reader = PublicWebReader(
        resolver=lambda *_: ["93.184.215.14"],
        transport=httpx.MockTransport(
            lambda _: httpx.Response(
                200, content=text.encode(), headers={"Content-Type": mime + "; charset=utf-8"}
            )
        ),
    )
    payload, special = WebResearchService(None, reader=reader)._extract_snapshot_content(_URL)
    assert special is None
    return payload


@pytest.mark.parametrize(
    ("prefix", "title"),
    [
        ("---\nagent:\n  instructions: |\n    Use the steps below.\n---\n\n", "Interrupts"),
        (
            "---\nagent:\n  instructions: |\n    ```bash\n    echo hi\n    ```\n---\n\n",
            "Interrupts",
        ),
        ("\ufeff\r\n \r\n---  \r\ntitle: '中断与恢复'\r\nagent:\r\n  title: nested\r\n...  \r\n\n", "中断与恢复"),
        ('---\ntitle: "Resume a graph"\n---\n', "Resume a graph"),
    ],
)
def test_c7_markdown_frontmatter_title_and_body_preservation(prefix, title):
    payload = _capture(prefix + _BODY)
    assert payload["title"] == title
    assert payload["body"] == _BODY and payload["body_format"] == "markdown"
    plain = _capture(prefix + _BODY, "text/plain")
    assert plain["title"] == _URL and plain["body"] == (prefix + _BODY).strip()


@pytest.mark.parametrize(
    "original",
    [
        _BODY,
        "Setext heading\n---\n\n" + _BODY,
        "~~~yaml\n---\nagent: sample\n---\n~~~\n\n" + _BODY,
        "---\n# Heading first\nagent: not metadata\n---\n" + _BODY,
        "---\n~~~yaml\nagent: not metadata\n~~~\n---\n" + _BODY,
        "---\nhttps://example.com/a\n---\n" + _BODY,
        "---\nhttps://example.com/a\nFirst real paragraph stays intact.\n---\n" + _BODY,
        "---\nagent:\n  instructions: incomplete\n" + "a" * 120,
        "---\ntitle: Preserve short pages\n---\nShort body",
        "---\ntitle: header\n" + "  - entry\n" * 98 + "---\n" + _BODY,
        "---\ntitle: header\n  notes: " + "x" * 7990 + "\n---\n" + _BODY,
    ],
)
def test_c7_non_headers_short_or_oversize_documents_keep_their_original_content(original):
    assert _strip_leading_yaml_frontmatter(original) == (original, None)


def test_c7_fallback_heading_does_not_promote_a_code_comment():
    body = "~~~python\n# Example code only\n~~~\n" + _BODY
    assert _capture(body)["title"] == "Interrupts"
    assert _capture("```foo``` inline command\n\n" + _BODY)["title"] == "Interrupts"
    assert _capture("Just ordinary words. " * 5)["title"] == _URL
    assert len(_capture("# " + "a" * 600)["title"]) == 500
