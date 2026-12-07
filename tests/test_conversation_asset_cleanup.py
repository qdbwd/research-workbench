"""隔离真实PG/保存器/文件验证：三层隔离下删会话仅解绑不删 L1 材料与草稿，手动删材料支持重试与共享原件保护。"""

import pytest
from sqlalchemy import select
from test_lifecycle_conversations import (
    checkpoint_case as checkpoint_case,
)
from test_lifecycle_conversations import (
    conversation_case as conversation_case,
)
from test_lifecycle_conversations import (
    detail_case as detail_case,
)
from test_lifecycle_conversations import (
    drain_conversation,
)
from test_lifecycle_conversations import (
    ledger as ledger,
)
from test_lifecycle_conversations import (
    redis_case as redis_case,
)

from knowledgeops_agent.app.lifecycle import assets
from knowledgeops_agent.app.lifecycle.asset_cleanup import AssetCleaner
from knowledgeops_agent.persistence import models as db
from knowledgeops_agent.persistence.files import FileStore
from knowledgeops_agent.sources.service import SourceService


def sources_for(cleaner, store):
    source_store = FileStore(store.root / "uploads")
    cleaner.sessions.configure(info={**cleaner.sessions.kw["info"], "source_store": source_store})
    return SourceService(cleaner.sessions, source_store.root)


def asset_cleaner_for(cleaner) -> AssetCleaner:
    return AssetCleaner(
        cleaner.sessions,
        cleaner.jobs,
        batch_size=cleaner.batch_size,
        eligibility=cleaner.details.eligibility,
    )


def drain_asset_job(asset_cleaner: AssetCleaner, job_id: str) -> dict:
    for _ in range(100):
        result = asset_cleaner.get_job(job_id)
        if result["status"] in {"failed", "completed"}:
            return result
        asset_cleaner.step(identity=job_id)
    pytest.fail("asset cleanup job did not converge")


def test_conversation_delete_detaches_views_and_preserves_all_l1_sources_and_drafts(conversation_case):
    cleaner, jobs, run, chat, store = conversation_case
    sources = sources_for(cleaner, store)
    private = sources.import_text("聊天附件", "普通聊天导入即进材料库", conversation_id=chat["id"])
    saved = sources.import_text("主动保留", "主动保留正文", conversation_id=chat["id"])
    sources.save_source(saved["id"])
    with cleaner.sessions.begin() as session:
        legacy_temp = db.ChangeSet(root_id=run["id"], operations=[], retention_intent="temporary")
        independent = db.ChangeSet(root_id=run["id"], operations=[], retention_intent="saved")
        session.add_all([legacy_temp, independent])
        session.flush()
        legacy_temp_id, independent_id = legacy_temp.id, independent.id

    preview = cleaner.preview(chat["id"])
    assert preview["eligible"]
    assert preview["counts"]["unpublished_drafts"] == 0
    assert preview["counts"]["exclusive_temp_sources"] == 0
    result = drain_conversation(cleaner, cleaner.admit(chat["id"], expected_version=preview["version"])["id"])
    assert result["status"] == "completed", result
    with cleaner.sessions() as session:
        assert not list(session.scalars(select(db.SourceUse).where(db.SourceUse.owner_id == chat["id"])))
        assert session.get(db.Source, private["id"]) is not None
        assert session.get(db.Source, saved["id"]) is not None
        assert session.get(db.ChangeSet, legacy_temp_id) is not None
        assert session.get(db.ChangeSet, independent_id) is not None
    assert sources.get_source(private["id"])["id"] == private["id"]
    assert sources.get_source(saved["id"])["id"] == saved["id"]


def test_shared_blob_and_changed_preview_are_protected(conversation_case):
    cleaner, jobs, _, chat, store = conversation_case
    sources = sources_for(cleaner, store)
    private = sources.import_text("第一份", "相同物理原件", origin="a", conversation_id=chat["id"])
    kept = sources.import_text("第二份", "相同物理原件", origin="b")
    before = cleaner.preview(chat["id"])
    # 预览后会话状态变化（新入队运行），旧预览必须被 409 拒绝。
    late = jobs.enqueue(chat["id"], "并发新任务", request_key=db.new_id())
    with pytest.raises(ValueError, match="状态已变化"):
        cleaner.admit(chat["id"], expected_version=before["version"])
    jobs.cancel(late["id"])
    preview = cleaner.preview(chat["id"])
    result = drain_conversation(cleaner, cleaner.admit(chat["id"], expected_version=preview["version"])["id"])
    assert result["status"] == "completed", result
    # 手动删第一份后，第二份共享原件不受影响。
    asset_cleaner = asset_cleaner_for(cleaner)
    p = asset_cleaner.preview("source", private["id"])
    job = asset_cleaner.admit("source", private["id"], expected_version=p["version"])
    assert drain_asset_job(asset_cleaner, job["id"])["status"] == "completed"
    with cleaner.sessions() as session:
        assert session.get(db.Source, private["id"]) is None
    assert sources.original(kept["version_id"])[0].decode() == "相同物理原件"


def test_source_file_cleanup_retries_after_unlink_without_reopening_removed_metadata(conversation_case, monkeypatch):
    cleaner, _, _, chat, store = conversation_case
    sources = sources_for(cleaner, store)
    private = sources.import_text("重试附件", "只应删除一次", conversation_id=chat["id"])
    asset_cleaner = asset_cleaner_for(cleaner)
    preview = asset_cleaner.preview("source", private["id"])
    job = asset_cleaner.admit("source", private["id"], expected_version=preview["version"])
    job_id = job["id"]
    original = assets._unlink

    def fail_after_unlink(*args):
        original(*args)
        raise OSError("simulated crash")

    monkeypatch.setattr(assets, "_unlink", fail_after_unlink)
    failed = drain_asset_job(asset_cleaner, job_id)
    assert failed["status"] == "failed" and failed["phase"] == "asset_files", failed
    with cleaner.sessions() as session:
        assert session.get(db.SourceVersion, private["version_id"]) is None
    # 重试窗口中重新导入相同内容是新身份；旧文件作业不能删除它重新使用的原件。
    replacement = sources.import_text("重新保存", "只应删除一次")
    monkeypatch.setattr(assets, "_unlink", original)
    asset_cleaner.retry(job_id)
    assert drain_asset_job(asset_cleaner, job_id)["status"] == "completed"
    assert sources.original(replacement["version_id"])[0].decode() == "只应删除一次"
