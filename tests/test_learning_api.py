"""学习配置HTTP与资源装配使用真实服务；无供应商调用。"""

import pytest
from sqlalchemy import select
from test_api_worker import client as _client
from test_api_worker import services as _services

from knowledgeops_agent.persistence import models as db
from knowledgeops_agent.persistence.files import FileStore

services = _services
client = _client


@pytest.fixture(autouse=True)
def profile_workspace(services, tmp_path):
    services.sessions.configure(info={"file_store": FileStore(tmp_path / "profiles-test")})


def test_delete_learning_task_checks_revision_and_preserves_chat(client, services):
    conversation_id = client.post("/api/conversations", json={}).json()["id"]
    task = client.post("/api/learning-tasks", json={
        "conversation_id": conversation_id, "request_key": "delete-learning",
        "title": "事务", "goal": "学习锁与隔离",
        "units": [{"key": "locks", "title": "锁", "goal": "识别待加锁的资源"}],
    }).json()
    path = f"/api/learning-tasks/{task['id']}"
    run = client.post(f"/api/conversations/{conversation_id}/messages", json={
        "content": "保留这条聊天", "request_key": "keep-learning-chat",
    }).json()
    body = {"expected_revision": task["revision"]}
    assert client.request("DELETE", path, json=body).status_code == 409
    global_profile = client.get("/api/learning-profiles").json()
    unit_id = task["units"][0]["id"]
    published_draft = services.knowledge.create_draft(run["id"], [
        {"action": "create", "title": "独立事务文档", "body": "锁保护共享资源。"},
    ])
    receipt = services.knowledge.publish(
        published_draft["id"], idempotency_key="learning-delete-published",
        user_approval=True, expected_revision=published_draft["revision"],
    )
    document = services.knowledge.get_document(receipt["document_ids"][0])
    with services.sessions.begin() as session:
        row = session.get(db.Run, run["id"])
        row.status, row.learning_unit_id = "cancelled", unit_id
    draft = services.knowledge.create_draft(run["id"], [
        {"action": "create", "title": "未发布的学习笔记", "body": "隔离级别由事务的可见性决定。"},
    ])
    with services.sessions.begin() as session:
        text = "这是等待独立读者核对的材料。"
        storage_key = "test/material.txt"
        material_hash = session.info["file_store"].put(storage_key, text)
        collaboration = db.LearningCollaboration(
            task_id=task["id"], unit_id=unit_id, root_id=run["id"], role="reader",
            operation_key="learning-delete-pending", requirements_revision=1,
            draft_id=draft["id"], draft_revision=draft["revision"], draft_hash="a" * 64,
            configuration_hash="b" * 64, input_manifest={}, storage_key=storage_key,
            material_hash=material_hash, material_length=len(text), round=1,
        )
        session.add(collaboration)
        session.flush()
        collaboration_id = collaboration.id
    assert client.request("DELETE", path, json=body).status_code == 409
    with services.sessions.begin() as session:
        session.get(db.LearningCollaboration, collaboration_id).status = "completed"
    task_profile = client.get("/api/learning-profiles", params={"task_id": task["id"]}).json()
    imported = client.post(f"/api/learning-profiles/{task_profile['id']}/import-preview", json={
        "expected_revision": 1, "filename": "reader.md", "content": "任务私有读者配置",
    })
    assert imported.is_success, imported.text
    artifact = services.jobs.save_artifact(run["id"], "tool_result", "任务引用的独立产物")
    removed_owners = {
        f"learning:{task['id']}:{task['revision']}", f"learning-unit:{unit_id}",
        f"profile:{task_profile['id']}:1", f"profile-import:{imported.json()['id']}",
        f"collaboration:{collaboration_id}",
    }
    retained_owner = f"profile:{global_profile['id']}:1"
    with services.sessions.begin() as session:
        for owner in removed_owners | {retained_owner}:
            session.add(db.AssetReference(owner_kind="asset", owner_id=owner,
                origin_node=f"asset:{owner}", target_node=f"material:{artifact}"))
            session.add(db.ArtifactRetentionReference(artifact_id=artifact, owner_kind="asset",
                owner_id=owner, reason="content_reference"))
    assert client.request("DELETE", path, json={"expected_revision": task["revision"] + 1}).status_code == 409
    assert client.request("DELETE", path, json=body).json() == {"deleted": True, "task_id": task["id"]}
    assert client.request("DELETE", path, json=body).status_code == 404
    with services.sessions() as session:
        assert session.get(db.Conversation, conversation_id).selected_learning_task_id is None
        row = session.get(db.Run, run["id"])
        assert row.learning_task_id is None and row.learning_unit_id is None
        preserved = session.get(db.ChangeSet, draft["id"])
        assert preserved.learning_unit_id is None and preserved.retention_intent == "saved"
        assert session.get(db.LearningCollaboration, collaboration_id) is None
        for model in (db.AssetReference, db.ArtifactRetentionReference):
            assert set(session.scalars(select(model.owner_id).where(
                model.owner_kind == "asset", model.owner_id.in_(removed_owners | {retained_owner}),
            ))) == {retained_owner}
        assert session.get(db.RunArtifact, artifact) is not None
    assert services.knowledge.get_draft(draft["id"])["operations"] == draft["operations"]
    assert services.knowledge.get_document(receipt["document_ids"][0]) == document
    assert client.get("/api/learning-profiles").json() == global_profile
    assert client.get(f"/api/conversations/{conversation_id}/messages").json()[0]["content"] == "保留这条聊天"


@pytest.mark.parametrize("publication_mode", ["ask", "direct"])
def test_active_interactive_human_run_binds_current_unit_without_auto_dispatch(client, services, publication_mode):
    conversation_id = client.post("/api/conversations", json={}).json()["id"]
    task = client.post("/api/learning-tasks", json={
        "conversation_id": conversation_id, "request_key": "interactive-task", "title": "事务",
        "goal": "理解事务", "units": [{"key": "one", "title": "事务隔离", "goal": "理解快照读取"}],
    }).json()
    active = client.post(f"/api/learning-tasks/{task['id']}/confirm", json={
        "expected_revision": task["revision"],
    }).json()
    assert active["status"] == "active"
    assert services.jobs.list_runs() == []
    assert client.request("DELETE", f"/api/learning-tasks/{task['id']}", json={
        "expected_revision": active["revision"],
    }).status_code == 409
    run = client.post(f"/api/conversations/{conversation_id}/messages", json={
        "content": "先梳理快照读取", "request_key": "interactive-run", "knowledge_mode": True,
        "publication_mode": publication_mode,
    }).json()
    claimed = services.jobs.claim("interactive-worker", run_id=run["id"], generation=run["generation"])
    assert claimed["learning_unit_id"] == task["units"][0]["id"]
    assert claimed["origin"] == "human"
    draft = services.knowledge.create_draft(run["id"], [
        {"action": "create", "title": "快照读取", "body": "事务只读取预期的数据库版本。"},
    ])
    options = {"idempotency_key": "interactive-publish", "actor_run_id": run["id"],
               "expected_revision": draft["revision"]}
    if publication_mode == "ask":
        with pytest.raises(PermissionError, match="user publication choice is required"):
            services.knowledge.publish(draft["id"], **options)
    else:
        assert services.knowledge.publish(draft["id"], **options)["document_ids"]


def test_http_task_profile_import_and_chat_link(client, services):
    conversation = client.post("/api/conversations", json={"title": "配置学习"}).json()
    task = client.post(
        "/api/learning-tasks",
        json={
            "conversation_id": conversation["id"],
            "request_key": "task-create",
            "title": "事务隔离",
            "goal": "理解隔离级别",
            "topic": "数据库",
        },
    )
    assert task.status_code == 201, task.text
    task_id = task.json()["id"]
    profile = client.get("/api/learning-profiles", params={"task_id": task_id}).json()
    assert profile["task_id"] == task_id
    imported = client.post(
        f"/api/learning-profiles/{profile['id']}/import-preview",
        json={"expected_revision": 1, "filename": "reader.md", "content": "用SQL执行序列解释。"},
    )
    assert imported.status_code == 200
    preview = imported.json()
    applied = client.post(
        f"/api/learning-profiles/{profile['id']}/import-apply",
        json={"preview_id": preview["id"], "expected_hash": preview["sha256"]},
    )
    assert applied.json()["content"] == "用SQL执行序列解释。"
    assert (
        client.get(f"/api/learning-profiles/{profile['id']}/export").text == "用SQL执行序列解释。"
    )
    conflict = client.patch(
        f"/api/learning-profiles/{profile['id']}",
        json={"expected_revision": 1, "content": "过期编辑"},
    )
    assert conflict.status_code == 409
    run = client.post(
        f"/api/conversations/{conversation['id']}/messages",
        json={"content": "先解释脏读", "request_key": "new-user-message"},
    )
    assert run.status_code == 202
    assert run.json()["learning_task_id"] == task_id and run.json()["origin"] == "human"
    assert len(services.jobs.messages(conversation["id"])) == 1
    assert services.gateway.ledger.records() == []


@pytest.mark.parametrize("ending", ["cancelled", "budget_exhausted"])
def test_interactive_task_resume_does_not_restart_stopped_human_run(client, services, ending):
    chat = client.post("/api/conversations", json={}).json()
    task = client.post("/api/learning-tasks", json={
        "conversation_id": chat["id"], "request_key": "interactive-recovery", "title": "事务",
        "goal": "理解事务", "units": [{"key": "one", "title": "事务隔离", "goal": "理解快照读取"}],
    }).json()
    path = f"/api/learning-tasks/{task['id']}"
    active = client.post(path + "/confirm", json={"expected_revision": task["revision"]}).json()
    run = client.post(f"/api/conversations/{chat['id']}/messages", json={
        "content": "先梳理快照读取", "request_key": "human-run", "knowledge_mode": True,
    }).json()
    claimed = services.jobs.claim("human-worker", run_id=run["id"], generation=run["generation"])
    assert claimed["learning_unit_id"] == task["units"][0]["id"]
    if ending == "cancelled":
        assert client.post(f"/api/runs/{run['id']}/cancel", json={}).is_success
    services.jobs.finish(run["id"], "human-worker", status=ending)
    latest = client.get(path).json()
    assert latest["status"] == "active"
    paused = client.post(path + "/pause", json={"expected_revision": active["revision"]})
    assert paused.is_success, paused.text
    resumed = client.post(path + "/resume", json={"expected_revision": paused.json()["revision"]})
    assert resumed.status_code == 200 and resumed.json()["status"] == "active", resumed.text
    assert [(item["id"], item["status"], item["generation"]) for item in services.jobs.list_runs()] == [
        (run["id"], ending, run["generation"]),
    ]


def test_task_cannot_attach_to_another_conversation(client):
    first = client.post("/api/conversations", json={"title": "一"}).json()
    second = client.post("/api/conversations", json={"title": "二"}).json()
    task = client.post(
        "/api/learning-tasks",
        json={
            "conversation_id": first["id"],
            "request_key": "one",
            "title": "事务",
            "goal": "学事务",
        },
    ).json()
    rejected = client.post(
        f"/api/conversations/{second['id']}/messages",
        json={"content": "继续", "request_key": "wrong-task", "learning_task_id": task["id"]},
    )
    assert rejected.status_code == 409
    assert client.get(f"/api/conversations/{second['id']}/messages").json() == []


def test_task_requirements_reuse_and_rollback_never_copy_authority(client):
    conv = client.post("/api/conversations", json={"title": "复用配置"}).json()

    def create(key):
        return client.post(
            "/api/learning-tasks",
            json={
                "conversation_id": conv["id"],
                "request_key": key,
                "title": key,
                "goal": "学习事务",
            },
        ).json()

    source, target = create("source"), create("target")
    updated = client.post(
        f"/api/learning-tasks/{source['id']}/configuration",
        json={"expected_revision": 1, "changes": {"examples": "先给SQL例子"}},
    ).json()
    copied = client.post(
        f"/api/learning-tasks/{target['id']}/configuration-reuse",
        json={
            "expected_revision": 1,
            "source_task_id": source["id"],
            "source_revision": updated["revision"],
        },
    )
    assert copied.status_code == 200, copied.text
    value = copied.json()
    assert value["configuration"]["examples"]["value"] == "先给SQL例子"
    assert value["configuration"]["examples"]["source"]["reused_task_id"] == source["id"]
    assert not value["auto_publish"] and value["confirmed_requirements_revision"] is None
    assert value["status"] == "draft"
    assert (
        client.post(
            f"/api/learning-tasks/{target['id']}/configuration-reuse",
            json={"expected_revision": 1, "source_task_id": source["id"], "source_revision": 1},
        ).status_code
        == 409
    )
    reverted = client.post(
        f"/api/learning-tasks/{target['id']}/configuration-reuse",
        json={
            "expected_revision": value["revision"],
            "source_task_id": target["id"],
            "source_revision": 1,
        },
    )
    assert reverted.status_code == 200 and reverted.json()["configuration"] == {}
