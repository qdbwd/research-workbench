"""执行批 C+D：真实 PG、HTTP、孤儿记录与锁保护。"""
from sqlalchemy import select
from test_api_worker import client as client
from test_api_worker import services as services
from test_batch_a_history_cleanup import seed

from knowledgeops_agent.persistence import models as db
from knowledgeops_agent.persistence.files import FileStore


def test_manual_publish_and_replay(client, services, tmp_path):
    # Mounted workspaces return internal projection diagnostics in addition to the public receipt.
    services.sessions.configure(info={"file_store": FileStore(tmp_path / "workspace")})
    article = dict(title="  独立手记  ", body="  正文  ", request_key="unique-article")
    url = "/api/knowledge"
    r = client.post(url, json=article)
    assert r.status_code == 201, r.text
    assert set(r.json()) == {"changeset_id", "document_ids", "version_ids", "outcome"}
    assert r.json()["outcome"] == "published"
    assert client.post(url, json=article).json() == r.json()
    doc = client.get(url + "/" + r.json()["document_ids"][0]).json()
    assert doc["title"] == "独立手记" and doc["body"].strip() == "正文"
    for key in ("title", "body"):
        assert client.post(url, json={**article, key: "  "}).status_code == 422


def test_rename_only_changes_display_title(client, services):
    src = client.post("/api/sources/text", json={"title": "旧名", "content": "既有材料正文"}).json()
    url = "/api/sources/" + src["id"]
    before = client.get(url).json()
    r = client.patch(url, json={"title": " 新名 "})
    assert r.status_code == 200, r.text
    after = r.json()
    assert after["title"] == "新名" and after["versions"] == before["versions"]
    assert client.get(url).json() == after
    assert client.patch(url, json={"title": " "}).status_code == 422
    assert client.patch(url + "-gone", json={"title": "有效"}).status_code == 404


def test_clear_only_terminal(client, services):
    Job = db.ExternalDownloadJob
    keep = ("awaiting_approval", "queued", "downloading", "verifying")
    with services.sessions.begin() as s:
        for status in (*keep, "completed", "failed", "cancelled", "rejected"):
            s.add(Job(id=status, status=status, provider="direct_url", target_domain="reading_source",
                      requested_by="user", uri="https://example.invalid/read", display_name="材料"))
    assert client.post("/api/downloads/clear-terminal").json() == {"deleted": 4}
    with services.sessions() as s:
        assert set(s.scalars(select(Job.status))) == set(keep)
    assert client.post("/api/downloads/clear-terminal").json() == {"deleted": 0}


def test_cleanup_scoped_and_orphan(client, services):
    _, first = seed(services, states=["rejected", "pending_review", "applied"])
    seed(services, states=["rejected", "rolled_back"])
    with services.sessions.begin() as s:
        s.get(db.EvolutionJob, first).job_type = "curator"
        for key in ("curator:orphan", "ordinary_orphan"):
            s.add(db.EvolutionChange(idempotency_key=key, target_kind="memory",
                                     action="create", review_state="rejected"))
    url = "/api/evolution/changes/cleanup"
    assert client.post(url, json={"job_type": "curator", "dry_run": True}).json() == {"matched": 2, "deleted": 0}
    assert client.post(url, json={"exclude_job_type": "curator"}).json() == {"matched": 2, "deleted": 2}
    with services.sessions() as s:
        remaining = s.scalars(select(db.EvolutionChange).where(db.EvolutionChange.review_state == "rejected")).all()
        assert {r.job_id for r in remaining} == {None, first}
        assert any(r.idempotency_key == "curator:orphan" for r in remaining)
    assert client.post(url, json={"job_type": "curator"}).json() == {"matched": 2, "deleted": 2}
    with services.sessions() as s:
        assert set(s.scalars(select(db.EvolutionChange.review_state))) == {"pending_review", "applied", "rolled_back"}
