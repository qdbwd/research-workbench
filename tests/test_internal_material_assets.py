"""L3 内部运行产物过期直接回收（无后台自动升格），显式提升至 L1 后永久保留并保持原访问边界。"""

import hashlib

import pytest
from test_lifecycle_details import checkpoint_case as _checkpoint_case
from test_lifecycle_details import detail_case as _detail_case
from test_lifecycle_details import drain
from test_lifecycle_details import ledger as _ledger
from test_lifecycle_details import redis_case as _redis_case
from test_lifecycle_materials import artifact, finish

from knowledgeops_agent.app.artifacts import promote_artifact
from knowledgeops_agent.app.lifecycle.access import DetailsExpired
from knowledgeops_agent.app.lifecycle.materials import RunRetentionCleaner
from knowledgeops_agent.persistence import models as db
from knowledgeops_agent.persistence.files import FileStore
from knowledgeops_agent.sources.service import SourceService

detail_case, ledger, checkpoint_case, redis_case = _detail_case, _ledger, _checkpoint_case, _redis_case


def setup(details, tmp_path):
    store = FileStore(tmp_path / "workspace")
    uploads = FileStore(tmp_path / "uploads")
    details.sessions.configure(info={"file_store": store, "source_store": uploads})
    return store, SourceService(details.sessions, uploads.root), RunRetentionCleaner(details)


def test_unpromoted_artifact_expires_without_auto_promotion(detail_case, tmp_path):
    details, runs, run, chat, *_ = detail_case
    store, sources, retained = setup(details, tmp_path)
    with details.sessions.begin() as session:
        row = artifact(session, store, run["id"], "不再使用的内部结果")
        identity, path = row.id, store.path(row.content_storage_key)
    sources.import_text("运行编号记录", f"记录了链接 /runs/{run['id']}/artifacts/{identity}")
    job = details.admit(run["id"])
    drain(details, job["id"])
    result = finish(retained, job["id"])
    assert result["status"] == "completed", result
    with details.sessions() as session:
        row = session.get(db.RunArtifact, identity)
        assert row.expired_at is not None and row.promoted_version_id is None
    assert not path.exists()
    with pytest.raises(DetailsExpired):
        runs.read_artifact(identity, root_id=run["id"])


def test_explicitly_promoted_artifact_survives_expiry_and_keeps_read_permissions(detail_case, tmp_path):
    details, runs, run, chat, *_ = detail_case
    store, sources, retained = setup(details, tmp_path)
    content = "固定文本\n" * 1500
    with details.sessions.begin() as session:
        row = artifact(session, store, run["id"], content)
        identity, path = row.id, store.path(row.content_storage_key)

    promoted = promote_artifact(runs, sources, run["id"], identity, target="library", title="显式保存结果")
    assert promoted["already_promoted"] is False
    version_id = promoted["version_id"]

    job = details.admit(run["id"])
    drain(details, job["id"])
    result = finish(retained, job["id"])
    assert result["status"] == "completed", result
    with details.sessions() as session:
        row = session.get(db.RunArtifact, identity)
        assert row.expired_at is not None and row.promoted_version_id == version_id
        version = session.get(db.SourceVersion, version_id)
        assert version.body_hash == hashlib.sha256(content.encode()).hexdigest()
    assert not path.exists()
    assert sources.full_content(version_id)["text"] == content
    assert runs.read_artifact(identity, root_id=run["id"], start=6000)["text"] == content[6000:]
    unrelated = runs.enqueue(runs.create_conversation("其他会话")["id"], "无访问授权", request_key=db.new_id())
    with pytest.raises(PermissionError):
        runs.read_artifact(identity, root_id=unrelated["id"])


def test_corrupt_internal_file_is_not_silently_deleted(detail_case, tmp_path):
    details, _, run, *_ = detail_case
    store, _, retained = setup(details, tmp_path)
    with details.sessions.begin() as session:
        row = artifact(session, store, run["id"], "原文")
        path = store.path(row.content_storage_key)
    path.write_text("外部改写", encoding="utf-8")
    job = details.admit(run["id"])
    drain(details, job["id"])
    result = finish(retained, job["id"])
    assert result["status"] == "failed" and result["phase"] == "retained_artifact_files", result
    assert path.read_text() == "外部改写"
