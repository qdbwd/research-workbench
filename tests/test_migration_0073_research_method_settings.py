from uuid import uuid4

import pytest
from alembic import command
from alembic.config import Config
from sqlalchemy import select, text
from test_api_worker import client as api_client
from test_api_worker import services as api_services
from test_knowledge_service import publish_article

from knowledgeops_agent.persistence import models as db
from knowledgeops_agent.persistence.files import FileStore
from knowledgeops_agent.research.methods import deployment_bundle

client = api_client
services = api_services


def test_nonempty_roundtrip(_test_database_admin):
    _, engine = _test_database_admin
    schema = "methods_" + uuid4().hex
    with engine.connect() as conn, conn.begin() as tx:
        conn.execute(text(f'CREATE SCHEMA "{schema}"'))
        conn.execute(text(f'SET LOCAL search_path TO "{schema}"'))
        cfg = Config("alembic.ini")
        cfg.attributes["connection"] = conn
        command.upgrade(cfg, "0072")
        conn.execute(text("insert into research_method_bundles values ('old', '{}')"))
        for step in range(2):
            command.upgrade(cfg, "0073")
            assert (
                conn.scalar(text("select methods from research_method_settings"))
                == deployment_bundle()["methods"]
            )
            assert (
                conn.scalar(text("select content from research_method_bundles where id='old'"))
                == {}
            )
            if not step:
                command.downgrade(cfg, "0072")
                assert conn.scalar(text("select to_regclass('research_method_settings')")) is None
        tx.rollback()


def start(client):
    conv = client.post("/api/conversations", json={"title": "新研究"}).json()
    task = client.post(
        f"/api/conversations/{conv['id']}/research-task",
        json={"auto_run": False, "operation_id": "start-methods", "goal": "验证阶段提示词"},
    ).json()
    return "/api/research-tasks/" + task["id"], task


def test_methods_and_frozen_focus(client, services):
    url = "/api/research-methods/settings"
    settings = client.get(url).json()
    stages = dict(settings["methods"], exploration="定制探索")
    stages.pop("common")
    data = {"expected_revision": settings["revision"], "methods": stages}
    assert client.patch(url, json=data).is_success
    assert client.patch(url, json=data).status_code == 409
    for bad in ("  ", "x" * 10001):
        assert (
            client.patch(url, json={**data, "methods": dict(stages, synthesis=bad)}).status_code
            == 422
        )
    path, task = start(client)
    old = client.get(path).json()["head"]
    body = dict(
        operation_id="change-method",
        expected_control_version=task["control_version"],
        expected_revision_id=old["id"],
        phase="exploration",
        stage_prompts={"exploration": "单独设置"},
    )
    for invalid in ({"unknown": "无效"}, {"exploration": "   "}, {"synthesis": "x" * 10001}):
        assert (
            client.post(path + "/focus", json=dict(body, stage_prompts=invalid)).status_code == 422
        )
    result = client.post(path + "/focus", json=body)
    assert client.post(path + "/focus", json=body).json() == result.json()
    assert result.is_success, result.text
    assert client.get(path).json()["workbench"]["stage_prompts"]["exploration"] == "单独设置"
    with services.sessions() as session:
        ref = session.get(db.ResearchRevision, old["id"]).state["method_bundle_ref"]
        assert (
            session.get(db.ResearchMethodBundle, ref).content["methods"]["exploration"]
            == "定制探索"
        )
    assert (
        client.patch(
            url,
            json={"expected_revision": settings["revision"] + 1, "methods": settings["defaults"]},
        ).json()["methods"]
        == settings["defaults"]
    )


def test_complete(client, services):
    path, task = start(client)
    url = path + "/control"
    body = dict(
        action="complete",
        operation_id="finish-task",
        expected_control_version=task["control_version"],
    )
    assert client.post(url, json=body).status_code == 409
    with services.sessions.begin() as s:
        row = s.get(db.ResearchTask, task["id"])
        branch = s.get(db.ResearchBranch, row.main_branch_id)
        s.add(
            db.ResearchDelivery(
                id=str(uuid4()),
                branch_id=branch.id,
                source_revision_id=branch.head_revision_id,
                submit_run_id=str(uuid4()),
                content={},
                status="submitted",
                drain_state="settled",
            )
        )
    assert client.post(url, json=body).status_code == 409
    with services.sessions.begin() as s:
        s.scalar(select(db.ResearchDelivery)).status = "accepted"
        s.get(db.ResearchTask, task["id"]).status = "completed"
    for action, status in (("cancel", "closed"), ("reopen", "open"), ("complete", "completed")):
        if action == "complete":
            assert client.post(url, json=body).status_code == 409
        data = dict(
            body,
            action=action,
            operation_id=action + "-test",
            expected_control_version=task["control_version"],
        )
        if action == "complete":
            with services.sessions.begin() as session:
                run = active_run(session)
                run.conversation_id = task["home_conversation_id"]
            assert client.post(url, json=data).status_code == 409
            with services.sessions.begin() as session:
                session.get(db.Run, run.id).status = "completed"
                session.add(
                    db.ResearchPermit(
                        id="stale",
                        task_id=task["id"],
                        branch_id=task["main_branch_id"],
                        scope_revision_id=task["head"]["id"],
                        status="paused",
                        budgets={},
                        usage={},
                    )
                )
        task = client.post(url, json=data).json()
        assert task["status"] == status
        assert task["control_version"] == data["expected_control_version"] + 1
        if action == "complete":
            with services.sessions() as session:
                assert session.get(db.ResearchPermit, "stale").status == "revoked"
        assert client.post(url, json=data).json() == task


def test_reviews_and_history(client, services, tmp_path):
    services.sessions.configure(info={"file_store": FileStore(tmp_path / "workspace")})
    k = services.knowledge
    _, _, doc = publish_article(k, services.sources)
    url = "/api/knowledge/" + doc["id"]
    draft = k.list_drafts()[0]
    assert client.delete("/api/changesets/" + draft["id"]).status_code == 200
    ids = [doc["version_id"]]
    for body in ("第二版", doc["body"]):
        result = client.post(
            url + "/edits",
            json=dict(
                request_key=str(uuid4()), base_version_id=ids[-1], title=doc["title"], body=body
            ),
        )
        assert result.is_success, result.text
        ids.append(client.get(url).json()["version_id"])
    with services.sessions.begin() as session:
        draft = db.ChangeSet(root_id="idle", operations=[{"base_version_id": ids[1]}])
        session.add(draft)
    assert client.delete(url + "/versions/" + ids[1]).status_code == 409
    assert client.delete("/api/changesets/" + draft.id).status_code == 200
    assert client.get(url).json()["body"] == doc["body"]
    assert client.get(url + "?version_id=" + ids[1]).json()["body"] == "第二版"
    verify_history(client, url, ids)
    with pytest.raises(KeyError):
        k.get_document(doc["id"], version_id=ids[1], strict_version=True)
    with services.sessions.begin() as session:
        session.get(db.KnowledgeDocument, doc["id"]).deleted_at = db.utcnow()
    assert client.get(url + "?version_id=" + ids[1]).status_code == 404
    assert not (tmp_path / "workspace" / "knowledge" / "versions" / (ids[1] + ".md")).exists()


def verify_history(client, url, ids):
    for n, vid in enumerate(ids, 1):
        assert client.get(url + "?version_id=" + vid).json()["version"] == n
    assert client.delete(url + "/versions/" + ids[2]).status_code == 409
    assert client.delete(url + "/versions/" + ids[1]).json()["remaining_versions"] == 2
    fallback = client.get(url + "?version_id=" + ids[1]).json()
    assert fallback["requested_version_missing"] and fallback["requested_version_id"] == ids[1]
    assert fallback["version"] == 3 and fallback["version_id"] == ids[2]
    assert client.get(url + "?version_id=" + ids[0]).json()["version"] == 1


def test_source_history(client, services, tmp_path):
    services.sessions.configure(info={"source_store": FileStore(tmp_path)})
    versions = [
        services.sources.import_text("原件", v, origin="same", raw_bytes=v.encode())
        for v in ("one", "two", "three")
    ]
    ids = [v["version_id"] for v in versions]
    url = "/api/sources/" + versions[0]["id"]
    with services.sessions.begin() as s:
        row = s.get(db.SourceVersion, ids[1])
        row.status = "processing"
        path = tmp_path / row.storage_key
        assert path.exists()
    assert client.delete(url + "/versions/" + ids[1]).status_code == 409
    with services.sessions.begin() as s:
        s.get(db.SourceVersion, ids[1]).status = "ready"
        run = active_run(s)
        s.add(
            db.RunEvent(
                run_id=run.id,
                sequence=1,
                kind="source_read",
                data={"version_id": ids[1], "source_id": versions[0]["id"]},
            )
        )
    assert client.delete(url + "/versions/" + ids[1]).status_code == 409
    with services.sessions.begin() as s:
        s.get(db.Run, run.id).status = "completed"
    verify_history(client, url, ids)
    assert not path.exists()
    with services.sessions.begin() as s:
        s.get(db.Source, versions[0]["id"]).deleted_at = db.utcnow()
    assert client.get(url + "?version_id=" + ids[1]).status_code == 404


def active_run(session):
    identity = str(uuid4())
    run = db.Run(
        id=identity,
        root_id=identity,
        checkpoint_id=identity,
        task="在途",
        status="paused",
        budgets={},
        input_data={},
    )
    session.add(run)
    session.flush()
    return run


def test_review_blockers(client, services):
    with services.sessions.begin() as s:
        run = active_run(s)
        draft = db.ChangeSet(root_id=run.id, operations=[])
        task = db.LearningTask(
            request_key="learn", creation_input={}, title="学习", goal="测试", status="active"
        )
        s.add_all([draft, task])
    url = "/api/changesets/" + draft.id
    assert client.delete(url).status_code == 409
    with services.sessions.begin() as s:
        s.get(db.Run, run.id).status = "completed"
        s.add(
            db.LearningUnit(
                task_id=task.id,
                key="test",
                position=1,
                title="学习",
                goal="目标",
                budgets={},
                draft_id=draft.id,
            )
        )
    assert client.delete(url).status_code == 409
    with services.sessions.begin() as s:
        s.get(db.LearningTask, task.id).status = "completed"
        s.get(db.ChangeSet, draft.id).status = "rejected"
    assert client.delete(url).status_code == 200
    assert client.delete(url).status_code == 404


def test_deleted_draft_operation_cannot_recreate(client, services):
    operation = [{"action": "create", "title": "首次创建", "body": "仅提交一次"}]
    draft = services.knowledge.create_draft("idle", operation, operation_key="test-replay")
    assert client.delete("/api/changesets/" + draft["id"]).status_code == 200
    with pytest.raises(ValueError, match="已删除"):
        services.knowledge.create_draft("idle", operation, operation_key="test-replay")


def test_shared_original_and_foreign_version(client, services):
    source = services.sources
    left = source.import_text("左", "共享原件", origin="left")
    right = source.import_text("右", "共享原件", origin="right")
    source.import_text("左", "更新", origin="left")
    path = "/api/sources/" + left["id"]
    assert client.delete(path + "/versions/" + right["version_id"]).status_code == 404
    assert client.get(path + "?version_id=" + right["version_id"]).status_code == 404
    assert client.delete(path + "/versions/" + left["version_id"]).is_success
    assert source.original(right["version_id"])[0] == "共享原件".encode()


def test_delete_review_blocks_pending_or_active_learning_collaboration(client, services):
    """BE-P1-1: 即使学习任务已取消且草稿已拒绝，存在 pending 协作或未终结协作运行也必须 409 拦删。"""
    with services.sessions.begin() as s:
        collab_root = active_run(s)
        collab_root.status = "completed"
        child_run = db.Run(
            id=str(uuid4()),
            root_id=collab_root.id,
            parent_id=collab_root.id,
            checkpoint_id=str(uuid4()),
            task="协作子运行",
            status="paused",
            budgets={},
            input_data={},
        )
        s.add(child_run)
        s.flush()
        draft = db.ChangeSet(
            root_id="unrelated-settled-root",
            operations=[],
            status="rejected",
        )
        task = db.LearningTask(
            request_key="learn-cancelled-collab",
            creation_input={},
            title="已取消学习任务",
            goal="验证协作阻断",
            status="cancelled",
        )
        s.add_all([draft, task])
        s.flush()
        unit = db.LearningUnit(
            task_id=task.id,
            key="unit-1",
            position=1,
            title="学习单元",
            goal="目标",
            budgets={},
            draft_id=draft.id,
        )
        s.add(unit)
        s.flush()
        collab = db.LearningCollaboration(
            task_id=task.id,
            unit_id=unit.id,
            root_id=collab_root.id,
            child_run_id=child_run.id,
            role="reviewer",
            operation_key="collab-pending-" + uuid4().hex,
            requirements_revision=1,
            draft_id=draft.id,
            draft_revision=draft.revision,
            draft_hash="0" * 64,
            configuration_hash="1" * 64,
            input_manifest={},
            storage_key="learning/test.md",
            material_hash="2" * 64,
            material_length=10,
            status="pending",
            round=1,
        )
        s.add(collab)
        s.flush()
        draft_id, collab_id, child_id = draft.id, collab.id, child_run.id

    url = "/api/changesets/" + draft_id
    # 1. LearningTask=cancelled + ChangeSet=rejected + LearningCollaboration=pending -> 409 且数据完好
    assert client.delete(url).status_code == 409
    with services.sessions() as s:
        assert s.get(db.ChangeSet, draft_id) is not None
        assert s.get(db.LearningCollaboration, collab_id) is not None

    # 2. 协作行改 completed 但 child_run 仍处于未终结 paused -> 依然 409 且数据完好
    with services.sessions.begin() as s:
        s.get(db.LearningCollaboration, collab_id).status = "completed"
    assert client.delete(url).status_code == 409
    with services.sessions() as s:
        assert s.get(db.ChangeSet, draft_id) is not None
        assert s.get(db.LearningCollaboration, collab_id) is not None

    # 3. 协作运行终结后才允许删除 -> 200
    with services.sessions.begin() as s:
        s.get(db.Run, child_id).status = "completed"
    assert client.delete(url).status_code == 200
    with services.sessions() as s:
        assert s.get(db.ChangeSet, draft_id) is None
        assert s.get(db.LearningCollaboration, collab_id) is None


def test_source_pending_version_and_strict_get(client, services, tmp_path):
    """BE-P2-1 & BE-P2-2: pending 旧版本拒删 409；get_source(strict_version=True) 缺失版本严格抛 KeyError。"""
    services.sessions.configure(info={"source_store": FileStore(tmp_path)})
    v1 = services.sources.import_text("待解析材料", "first", origin="pending-test", raw_bytes=b"first")
    v2 = services.sources.import_text("待解析材料", "second", origin="pending-test", raw_bytes=b"second")
    source_id = v1["id"]
    url = "/api/sources/" + source_id
    with services.sessions.begin() as s:
        s.get(db.SourceVersion, v1["version_id"]).status = "pending"
    assert client.delete(url + "/versions/" + v1["version_id"]).status_code == 409
    with services.sessions.begin() as s:
        s.get(db.SourceVersion, v1["version_id"]).status = "ready"
    assert client.delete(url + "/versions/" + v1["version_id"]).status_code == 200
    fallback = services.sources.get_source(source_id, version_id=v1["version_id"])
    assert fallback["requested_version_missing"] is True
    assert fallback["version_id"] == v2["version_id"]
    with pytest.raises(KeyError):
        services.sources.get_source(source_id, version_id=v1["version_id"], strict_version=True)


def test_complete_blocked_by_other_branch_pending_delivery(client, services):
    """BE-P2-4: 任务已有 accepted 成果，但另一分支仍有 submitted/finalizing 待审成果时 complete 必须返 409。"""
    path, task = start(client)
    url = path + "/control"
    with services.sessions.begin() as s:
        row = s.get(db.ResearchTask, task["id"])
        main_branch = s.get(db.ResearchBranch, row.main_branch_id)
        main_head = s.get(db.ResearchRevision, main_branch.head_revision_id)
        side_rev_id = str(uuid4())
        side_branch = db.ResearchBranch(
            id=str(uuid4()),
            task_id=row.id,
            name="side-exp",
            head_revision_id=side_rev_id,
        )
        s.add(side_branch)
        s.flush()
        side_rev = db.ResearchRevision(
            id=side_rev_id,
            branch_id=side_branch.id,
            parent_revision_id=None,
            number=1,
            schema_version=main_head.schema_version,
            content_hash=main_head.content_hash,
            actor=main_head.actor,
            origin="fork",
            reason="fork",
            state=dict(main_head.state),
        )
        s.add(side_rev)
        s.flush()
        s.add(
            db.ResearchDelivery(
                id=str(uuid4()),
                branch_id=main_branch.id,
                source_revision_id=main_branch.head_revision_id,
                submit_run_id=str(uuid4()),
                content={},
                status="accepted",
                drain_state="settled",
            )
        )
        pending_delivery = db.ResearchDelivery(
            id=str(uuid4()),
            branch_id=side_branch.id,
            source_revision_id=side_rev.id,
            submit_run_id=str(uuid4()),
            content={},
            status="submitted",
            drain_state="settled",
        )
        s.add(pending_delivery)
        pending_id = pending_delivery.id

    body = dict(
        action="complete",
        operation_id="complete-cross-branch-1",
        expected_control_version=task["control_version"],
    )
    assert client.post(url, json=body).status_code == 409
    with services.sessions.begin() as s:
        s.get(db.ResearchDelivery, pending_id).status = "finalizing"
    assert client.post(url, json=dict(body, operation_id="complete-cross-branch-2")).status_code == 409
    with services.sessions.begin() as s:
        s.get(db.ResearchDelivery, pending_id).status = "changes_requested"
    res = client.post(url, json=dict(body, operation_id="complete-cross-branch-3"))
    assert res.status_code == 200, res.text
    assert res.json()["status"] == "completed"


def test_soft_deleted_source_version_read_boundaries(client, services, tmp_path):
    """主体软删后的版本读取边界：默认 404、已删版本不回退最新版、存活版本与 allow_removed 可读、带 root_id 严格拒读。"""
    services.sessions.configure(info={"source_store": FileStore(tmp_path)})
    v1 = services.sources.import_text("软删边界", "v1", origin="soft-delete-boundary", raw_bytes=b"v1")
    v2 = services.sources.import_text("软删边界", "v2", origin="soft-delete-boundary", raw_bytes=b"v2")
    v3 = services.sources.import_text("软删边界", "v3", origin="soft-delete-boundary", raw_bytes=b"v3")
    source_id = v1["id"]
    url = "/api/sources/" + source_id
    assert client.delete(url + "/versions/" + v2["version_id"]).status_code == 200

    with services.sessions.begin() as s:
        s.get(db.Source, source_id).deleted_at = db.utcnow()

    # 1. 无 version_id 默认 404
    assert client.get(url).status_code == 404
    with pytest.raises(KeyError):
        services.sources.get_source(source_id)

    # 2. 传已删 version_id 严格 404，严禁平滑降级回退最新版
    assert client.get(url + "?version_id=" + v2["version_id"]).status_code == 404
    with pytest.raises(KeyError):
        services.sources.get_source(source_id, version_id=v2["version_id"])

    # 3. 传仍存活的历史 version_id 可读且标记 deleted=True
    surviving_res = client.get(url + "?version_id=" + v1["version_id"])
    assert surviving_res.status_code == 200, surviving_res.text
    surviving = surviving_res.json()
    assert surviving["version_id"] == v1["version_id"]
    assert surviving["deleted"] is True
    assert surviving["requested_version_missing"] is False

    # 4. allow_removed=True 不传 version_id 可读最新版且标记 deleted=True
    removed_latest = services.sources.get_source(source_id, allow_removed=True)
    assert removed_latest["version_id"] == v3["version_id"]
    assert removed_latest["deleted"] is True
    assert removed_latest["requested_version_missing"] is False

    # 5. 带 root_id 即使传存活 version_id 也严格抛 KeyError
    with pytest.raises(KeyError):
        services.sources.get_source(source_id, version_id=v1["version_id"], root_id="any-root")
