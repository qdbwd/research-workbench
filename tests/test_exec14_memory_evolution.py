"""双槽读者画像与复盘/整理历史分治的真实 PG 接口合同。"""

import pytest
from sqlalchemy import select
from test_api_worker import client as _client
from test_api_worker import services as _services
from test_batch_a_history_cleanup import seed
from test_learning_profiles import learning as _learning
from test_learning_profiles import task_in

from knowledgeops_agent.persistence import models as db
from knowledgeops_agent.persistence.files import FileStore

client, services, learning = _client, _services, _learning
JOBS = "/api/evolution/jobs"
CHANGES = "/api/evolution/changes"


def test_reader_profile_accepts_all_four_user_categories_and_matches_task_topic(learning):
    _, profiles, _, memories = learning
    task = task_in(learning)
    entries = [
        memories.create(f"数据库示例 {category}", category=category,
                        scope="topic" if category == "behavior" else "global",
                        topic="数据库" if category == "behavior" else "")
        for category in ("preference", "behavior", "cognitive", "correction")
    ]
    goal = memories.create("数据库的长期目标", category="goal", scope="global", topic="")
    frozen = profiles.freeze(task_id=task["id"], query="数据库")
    assert set(frozen["memory_ids"]) == {entry["id"] for entry in entries}
    assert {row["id"] for row in frozen["automatic"]} == set(frozen["memory_ids"])
    assert goal["id"] not in frozen["memory_ids"]
    by_scope = {row["scope"]: row["profile_id"] for row in frozen["automatic"]}
    assert by_scope == {"global": profiles.get()["id"], "topic": profiles.get(task_id=task["id"])["id"]}
    legacy = dict(frozen["automatic"][0])
    legacy.pop("memory_slot")
    assert profiles.freeze(task_id=task["id"], query="", memory={"selected": [legacy]})[
        "memory_ids"
    ] == [legacy["id"]]


def test_reader_profile_excludes_system_correction_from_freeze_effective_and_export(
    client, services, tmp_path,
):
    from knowledgeops_agent.learning.profiles import LearningProfileService
    from knowledgeops_agent.memory.service import MemoryService

    services.sessions.configure(info={**services.sessions.kw["info"], "file_store": FileStore(tmp_path)})
    memories = MemoryService(services.sessions)
    profiles = LearningProfileService(services.sessions)
    user = memories.create("请先给结论", scope="global", topic="", category="correction")
    system = memories.create("系统保存点调用前先刷新", scope="global", topic="",
                             category="correction", memory_slot="system")
    frozen = profiles.freeze(query=system["content"])
    response = client.get("/api/learning-profiles/effective", params={"query": system["content"]})
    assert response.status_code == 200, response.text
    for view in (frozen, profiles.effective(frozen), response.json()):
        assert view["memory_ids"] == [user["id"]]
        assert [row["id"] for row in view["automatic"]] == [user["id"]]
    legacy = {
        **frozen,
        "automatic": [*frozen["automatic"], {
            **system, "profile_id": frozen["profiles"][0]["id"],
        }],
        "memory_ids": [user["id"], system["id"]],
    }
    assert profiles.effective(legacy)["memory_ids"] == [user["id"]]
    exported = client.get("/api/learning-profiles/effective/export")
    assert exported.status_code == 200
    assert user["content"] in exported.text
    assert system["content"] not in exported.text


@pytest.fixture
def history(services):
    result = {}
    for kind in ("memory_review", "skill_review", "combined_review", "curator"):
        run_id, job_id = seed(services, states=("approved",))
        with services.sessions.begin() as session:
            job = session.get(db.EvolutionJob, job_id)
            job.job_type = kind
            row = session.scalar(select(db.EvolutionChange).where(db.EvolutionChange.job_id == job_id))
            if kind == "curator":
                row.idempotency_key = f"curator:{job_id}:0"
            result[kind] = (run_id, job_id, row.id)
    return result


def test_evolution_jobs_include_and_exclude_type(client, history):
    assert [row["id"] for row in client.get(JOBS, params={"job_type": "curator"}).json()] == [
        history["curator"][1],
    ]
    assert {row["job_type"] for row in client.get(JOBS, params={"exclude_job_type": "curator"}).json()} == {
        "memory_review", "skill_review", "combined_review",
    }


def test_evolution_changes_filter_type_and_exact_job_and_expose_run(client, history):
    curator_run, curator_job, curator_change = history["curator"]
    rows = client.get(CHANGES, params={"job_type": "curator", "limit": 1}).json()
    assert [(row["id"], row["job_type"], row["run_id"]) for row in rows] == [
        (curator_change, "curator", curator_run),
    ]
    rows = client.get(CHANGES, params={"exclude_job_type": "curator"}).json()
    assert {row["job_type"] for row in rows} == {"memory_review", "skill_review", "combined_review"}
    assert [row["id"] for row in client.get(CHANGES, params={"job_id": curator_job}).json()] == [
        curator_change,
    ]
    assert client.get(CHANGES, params={"job_id": curator_job, "job_type": "memory_review"}).json() == []


def test_cleaned_curator_and_review_changes_keep_separate_history(client, history):
    _, curator_job, curator_change = history["curator"]
    _, normal_job, normal_change = history["memory_review"]
    for job_id in (curator_job, normal_job):
        response = client.delete(f"{JOBS}/{job_id}")
        assert response.status_code == 200, response.text

    rows = client.get(CHANGES, params={"job_type": "curator"}).json()
    assert [(row["id"], row["job_id"], row["job_type"], row["run_id"]) for row in rows] == [
        (curator_change, None, "curator", None),
    ]
    rows = client.get(CHANGES, params={"exclude_job_type": "curator"}).json()
    assert {row["id"] for row in rows} == {
        normal_change, history["skill_review"][2], history["combined_review"][2],
    }
    ordinary = next(row for row in rows if row["id"] == normal_change)
    assert (ordinary["job_id"], ordinary["job_type"], ordinary["run_id"]) == (None, None, None)
    assert client.get(CHANGES, params={"job_type": "memory_review"}).json() == []
    rows = client.get(CHANGES, params={"exclude_job_type": "memory_review"}).json()
    assert {row["id"] for row in rows} == {
        normal_change, curator_change, history["skill_review"][2], history["combined_review"][2],
    }
    assert {row["id"] for row in rows if row["job_id"] is None} == {normal_change, curator_change}


@pytest.mark.parametrize("kind", ["memory_review", "curator"])
def test_resolve_change_response_carries_job_type_and_run_id(client, services, history, kind):
    run_id, job_id, change_id = history[kind]
    with services.sessions.begin() as session:
        row = session.get(db.EvolutionChange, change_id)
        row.review_state = "pending_review"
        if kind == "curator":
            row.action = "merge"
    response = client.post(f"{CHANGES}/{change_id}/reject")
    assert response.status_code == 200, response.text
    result = response.json()
    assert result["review_state"] == "rejected"
    assert (result["job_id"], result["job_type"], result["run_id"]) == (job_id, kind, run_id)


@pytest.mark.parametrize("route", [JOBS, CHANGES])
def test_evolution_filters_validate_enum_and_combine_with_and(client, history, route):
    for param in ("job_type", "exclude_job_type"):
        assert client.get(route, params={param: "invalid"}).status_code == 422
    response = client.get(route, params={"job_type": "curator", "exclude_job_type": "curator"})
    assert response.status_code == 200 and response.json() == []
