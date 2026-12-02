"""批次 A 清理接口通过真实 PG 验证准入、外键和保留边界。"""

import hashlib
from datetime import timedelta

import pytest
from sqlalchemy import select
from test_api_worker import client as _client
from test_api_worker import services as _services
from test_lifecycle_materials import artifact
from test_research_execution import create_task

from knowledgeops_agent.app.lifecycle.asset_references import replace_asset_references
from knowledgeops_agent.app.lifecycle.maintenance import LifecycleMaintenance
from knowledgeops_agent.evolution.settings import daily_used
from knowledgeops_agent.memory.service import MemoryService
from knowledgeops_agent.persistence import models as db
from knowledgeops_agent.persistence.files import FileStore

client, services = _client, _services


def seed(services, *, status="completed", age=0, kind="evolution_review", with_job=True,
         states=(), active_cursor=False):
    chat = services.jobs.create_conversation("历史清理验证会话")
    identity, job_id = db.new_id(), db.new_id()
    now = services.jobs.now() - timedelta(days=age)
    with services.sessions.begin() as session:
        session.add(db.Run(id=identity, root_id=identity, checkpoint_id=identity,
                           conversation_id=chat["id"], task="历史清理测试", kind=kind,
                           input_data={"job_type": "memory_review"} if with_job else {},
                           status="queued" if status == "pending" else status,
                           created_at=now, finished_at=now, budgets={}))
        session.flush()
        if with_job:
            session.add(db.EvolutionJob(id=job_id, run_id=identity, conversation_id=chat["id"],
                                       job_type="memory_review", trigger_kind="manual", status=status,
                                       created_at=now, finished_at=now))
            session.flush()
            for state in states:
                session.add(db.EvolutionChange(job_id=job_id, conversation_id=chat["id"],
                                               target_kind="memory", action="create", review_state=state,
                                               idempotency_key=db.new_id()))
            if active_cursor:
                session.add(db.EvolutionCursor(conversation_id=chat["id"], active_job_id=job_id))
    return identity, job_id


def test_evolution_jobs_list_and_delete_preserve_review_history_and_budget(services, client):
    run, job = seed(services, states=("applied", "approved", "rejected", "rolled_back", "superseded"))
    memory = MemoryService(services.sessions).create("已生效的长期记忆", scope="global", topic="")
    with services.sessions.begin() as session:
        change = session.scalar(select(db.EvolutionChange.id).where(db.EvolutionChange.job_id == job,
                                                                  db.EvolutionChange.review_state == "applied"))
        session.add(db.SkillPackageState(name="cleanup-fixture", revision=2, content_hash="a" * 64))
        session.flush()
        session.add(db.SkillRevision(skill_name="cleanup-fixture", revision=2, change_id=change,
                                    content_hash="a" * 64, snapshot_path="fixture.zip",
                                    snapshot_sha256="b" * 64, source_kind="evolution_patch"))
    row = next(item for item in client.get("/api/evolution/jobs").json() if item["id"] == job)
    assert row["conversation_title"] == "历史清理验证会话"
    assert row["change_counts"] == {
        "applied": 1, "pending_review": 0, "rejected": 1, "rolled_back": 1, "total": 5,
    }
    response = client.delete(f"/api/evolution/jobs/{job}")
    assert response.status_code == 200, response.text
    assert response.json() == {"deleted": True, "job_id": job}
    assert client.delete(f"/api/evolution/jobs/{job}").status_code == 404
    with services.sessions() as session:
        assert session.get(db.EvolutionJob, job) is None
        assert session.get(db.Run, run) is not None
        assert len(list(session.scalars(select(db.EvolutionChange).where(db.EvolutionChange.job_id.is_(None))))) == 5
        assert session.get(db.Preference, memory["id"]).content == "已生效的长期记忆"
        assert session.get(db.PreferenceRevision, (memory["id"], 1)) is not None
        assert session.get(db.SkillPackageState, "cleanup-fixture").revision == 2
        assert session.get(db.SkillRevision, ("cleanup-fixture", 2)).change_id == change
        assert daily_used(session, services.jobs.now()) == 1


@pytest.mark.parametrize(("status", "states", "active_cursor"), [
    ("pending", (), False), ("running", (), False), ("interrupted", (), False),
    ("completed", ("pending_review",), False), ("completed", (), True),
])
def test_evolution_single_delete_protects_unsettled_history(services, client, status, states, active_cursor):
    _, job = seed(services, status=status, states=states, active_cursor=active_cursor)
    response = client.delete(f"/api/evolution/jobs/{job}")
    assert response.status_code == 409, response.text
    with services.sessions() as session:
        assert session.get(db.EvolutionJob, job) is not None


def test_evolution_bulk_dry_run_and_maintenance_share_eligibility(services, client):
    _, old = seed(services, age=45)
    _, recent = seed(services)
    _, pending = seed(services, age=45, states=("pending_review",))
    _, cursor = seed(services, age=45, active_cursor=True)
    url = "/api/evolution/jobs/cleanup"
    response = client.post(url, json={"scope": "older_than_days", "dry_run": True})
    assert response.status_code == 200, response.text
    assert response.json() == {"matched": 1, "deleted": 0, "skipped_pending": 1}
    with services.sessions() as session:
        assert session.get(db.EvolutionJob, old) is not None
    maintenance = LifecycleMaintenance(services.lifecycle.details, job_retention_days=30)
    assert maintenance.tick()["evolution_jobs"]["deleted"] == 1
    with services.sessions() as session:
        assert session.get(db.EvolutionJob, old) is None
        assert session.get(db.EvolutionJob, recent) is not None
    assert client.post(url, json={"scope": "finished_no_pending"}).json() == {
        "matched": 1, "deleted": 1, "skipped_pending": 1,
    }
    with services.sessions() as session:
        assert session.get(db.EvolutionJob, pending) is not None
        assert session.get(db.EvolutionJob, cursor) is not None


def test_run_bulk_cleanup_matches_modes_and_enqueues_once(services, client):
    old, _ = seed(services, kind="conversation", with_job=False, age=45)
    review, _ = seed(services)
    protected, _ = seed(services, age=45, states=("pending_review",))
    live, _ = seed(services, kind="conversation", with_job=False, status="running", age=45)
    assert {item["id"] for item in client.get("/api/activity/runs?view=all&run_type=evolution").json()["items"]} == {
        protected, review,
    }
    url = "/api/runs/cleanup"
    body = {"mode": "older_than_days"}
    assert client.post(url, json={**body, "dry_run": True}).json() == {
        "matched": 1, "enqueued": 0, "skipped_protected": 1,
    }
    with services.sessions() as session:
        assert list(session.scalars(select(db.CleanupJob))) == []
    assert client.post(url, json=body).json() == {"matched": 1, "enqueued": 1, "skipped_protected": 1}
    body = {"mode": "evolution_only"}
    assert client.post(url, json=body).json() == {"matched": 1, "enqueued": 1, "skipped_protected": 1}
    assert client.post(url, json=body).json() == {"matched": 0, "enqueued": 0, "skipped_protected": 1}
    with services.sessions() as session:
        assert {item.target_id for item in session.scalars(select(db.CleanupJob))} == {old, review}
        assert session.get(db.Run, protected).user_deleted_at is None
        assert session.get(db.Run, live).user_deleted_at is None


def test_run_bulk_dry_run_protects_pending_review_source_runs(services, client):
    source, _ = seed(services, kind="agent", with_job=False, age=45)
    _, job = seed(services, states=("pending_review",))
    with services.sessions.begin() as session:
        change = session.scalar(select(db.EvolutionChange).where(db.EvolutionChange.job_id == job))
        change.evidence_refs = {"run_ids": [source]}
    response = client.post("/api/runs/cleanup", json={"mode": "older_than_days"})
    assert response.json() == {"matched": 0, "enqueued": 0, "skipped_protected": 1}


def test_run_bulk_keeps_open_research_and_unsettled_deliveries(services, client, tmp_path):
    store = FileStore(tmp_path)
    services.sessions.configure(info={**services.sessions.kw["info"], "file_store": store})
    chat, task = create_task(client)
    research, _ = seed(services, kind="research", with_job=False, age=45)
    delivery, _ = seed(services, kind="agent", with_job=False, age=45)
    evidence, _ = seed(services, kind="agent", with_job=False, age=45)
    legacy, _ = seed(services, kind="agent", with_job=False, age=45)
    file_run, _ = seed(services, kind="agent", with_job=False, age=45)
    with services.sessions.begin() as session:
        session.get(db.Run, research).input_data = {"research": {"task_id": task["id"], "branch_id": task["main_branch_id"]}}
        session.get(db.Run, legacy).finished_at = None
        research_start = session.scalar(select(db.Run).where(db.Run.conversation_id == chat, db.Run.kind == "research_start"))
        research_start.finished_at = services.jobs.now() - timedelta(days=45)
        session.add(db.ResearchDelivery(id=db.new_id(), branch_id=task["main_branch_id"],
                                        submit_run_id=delivery, source_revision_id=task["head"]["id"],
                                        status="submitted", drain_state="settled", content={}))
        artifact_id = db.new_id()
        session.add(db.RunArtifact(id=artifact_id, run_id=evidence, kind="research_excerpt",
                                   content_hash="a" * 64, _content="仍在研究中引用的固定摘录"))
        file_artifact = artifact(session, store, file_run, "研究仍在引用的固定工具产物")
        replace_asset_references(session, "research_revision", task["head"]["id"],
                                 {"artifact_id": artifact_id, "path": file_artifact.content_storage_key})
        assert session.scalar(select(db.AssetReference.owner_id).where(
            db.AssetReference.target_node == f"material_file:{file_artifact.id}",
        )) == task["head"]["id"]
    response = client.post("/api/runs/cleanup", json={"mode": "older_than_days"})
    assert response.json() == {"matched": 1, "enqueued": 1, "skipped_protected": 5}
    with services.sessions() as session:
        assert {row.target_id for row in session.scalars(select(db.CleanupJob))} == {legacy}


def test_run_bulk_cleanup_advances_past_protected_ties_without_locking_preview(services, client, monkeypatch):
    from knowledgeops_agent.app.lifecycle import details

    runs = sorted(seed(services, kind="agent", with_job=False, age=45)[0] for _ in range(4))
    _, job = seed(services, states=("pending_review",))
    with services.sessions.begin() as session:
        same_timestamp = session.get(db.Run, runs[0]).finished_at
        for identity in runs:
            session.get(db.Run, identity).finished_at = same_timestamp
        change = session.scalar(select(db.EvolutionChange).where(db.EvolutionChange.job_id == job))
        change.evidence_refs = {"run_ids": runs[:2]}

    def unexpected_lock(_session):
        pytest.fail("run cleanup preview acquired the global control lock")

    url, body = "/api/runs/cleanup", {"mode": "older_than_days", "limit": 2}
    preview = client.post(url, json={**body, "dry_run": True})
    assert preview.json() == {"matched": 2, "enqueued": 0, "skipped_protected": 2}
    with monkeypatch.context() as patch:
        patch.setattr(details, "lock_control", unexpected_lock)
        assert client.post(url, json={**body, "dry_run": True}).json() == preview.json()
    with services.sessions() as session:
        assert list(session.scalars(select(db.CleanupJob))) == []
    assert client.post(url, json=body).json() == {"matched": 2, "enqueued": 2, "skipped_protected": 2}
    with services.sessions() as session:
        assert {row.target_id for row in session.scalars(select(db.CleanupJob))} == set(runs[2:])


def test_http_evolution_cleanup_matches_list_visibility_but_maintenance_prunes_tombstones(services, client):
    _, visible = seed(services, age=45)
    _, hidden = seed(services, age=45, states=("pending_review",))
    _, tombstone = seed(services, age=45)
    with services.sessions.begin() as session:
        for job_id in (hidden, tombstone):
            conversation = session.get(db.EvolutionJob, job_id).conversation_id
            session.get(db.Conversation, conversation).deletion_state = "deleting"
    assert {job["id"] for job in client.get("/api/evolution/jobs").json()} == {visible}
    url, body = "/api/evolution/jobs/cleanup", {"scope": "older_than_days"}
    assert client.post(url, json={**body, "dry_run": True}).json() == {
        "matched": 1, "deleted": 0, "skipped_pending": 0,
    }
    assert client.post(url, json=body).json() == {"matched": 1, "deleted": 1, "skipped_pending": 0}
    with services.sessions() as session:
        assert session.get(db.EvolutionJob, tombstone) is not None
    maintenance = LifecycleMaintenance(services.lifecycle.details, job_retention_days=30)
    assert maintenance.tick()["evolution_jobs"]["deleted"] == 1


def test_evolution_cleanup_keeps_skill_cursor_and_rejects_same_request_key(services, client, monkeypatch):
    run_id, job_id = seed(services, age=45)
    skill_cursor = {"tool_calls": 4, "last_tool_call_id": "tool-call-checkpoint"}
    request_key = "skill-history"
    with services.sessions.begin() as session:
        run, job = session.get(db.Run, run_id), session.get(db.EvolutionJob, job_id)
        run.request_key = "evolution:" + hashlib.sha256(request_key.encode()).hexdigest()
        run.input_data = {"job_type": "skill_review"}
        job.job_type = "skill_review"
        job.cursor_to = {"skill": skill_cursor}
        conversation = job.conversation_id
    assert client.post("/api/evolution/jobs/cleanup", json={"scope": "older_than_days"}).json()["deleted"] == 1
    body = {"conversation_id": conversation, "job_type": "skill_review", "request_key": request_key}
    replay = client.post("/api/evolution/reviews", json=body)
    assert replay.status_code == 409, replay.text
    assert "该请求的复盘任务记录已清理" in replay.text
    with services.sessions() as session:
        assert list(session.scalars(select(db.Run.id))) == [run_id]

    # 发起请求只入队，模型客户端为空且测试 API 关闭任务发布。
    monkeypatch.setattr(services.gateway, "enabled", True)
    review = client.post("/api/evolution/reviews", json={**body, "request_key": "next-skill-review"})
    assert review.status_code == 202, review.text
    with services.sessions() as session:
        assert session.get(db.EvolutionJob, review.json()["id"]).cursor_from["skill"] == skill_cursor


@pytest.mark.parametrize(("route", "body"), [
    ("/api/runs/cleanup", {"mode": "all"}),
    ("/api/runs/cleanup", {"mode": "older_than_days", "older_than_days": 0}),
    ("/api/runs/cleanup", {"mode": "older_than_days", "older_than_days": 366}),
    ("/api/runs/cleanup", {"mode": "evolution_only", "limit": 0}),
    ("/api/runs/cleanup", {"mode": "evolution_only", "limit": 201}),
    ("/api/evolution/jobs/cleanup", {"scope": "all"}),
    ("/api/evolution/jobs/cleanup", {"scope": "older_than_days", "older_than_days": 0}),
    ("/api/evolution/jobs/cleanup", {"scope": "older_than_days", "older_than_days": 366}),
])
def test_history_cleanup_rejects_out_of_contract_inputs(client, route, body):
    assert client.post(route, json=body).status_code == 422
