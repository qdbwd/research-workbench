"""单份 L1 资产显式直删、同表 storage_key 去重保护、文件锁顺序与非普通文件防御。"""

import os
import stat
from concurrent.futures import ThreadPoolExecutor
from threading import Event

import pytest
from sqlalchemy import select

from knowledgeops_agent.app.lifecycle.asset_cleanup import AssetCleaner
from knowledgeops_agent.app.lifecycle.jobs import CleanupJobs
from knowledgeops_agent.app.runs.service import RunService
from knowledgeops_agent.persistence import models as db
from knowledgeops_agent.persistence.files import FileStore
from knowledgeops_agent.sources.deliveries import DeliveryService
from knowledgeops_agent.sources.service import SourceService


@pytest.fixture
def assets(business_sessions, tmp_path):
    workspace, uploads = FileStore(tmp_path / "workspace"), FileStore(tmp_path / "uploads")
    business_sessions.configure(info={"file_store": workspace, "source_store": uploads})
    cleaner = AssetCleaner(business_sessions, CleanupJobs(business_sessions), batch_size=2)
    return cleaner, SourceService(business_sessions, uploads.root), DeliveryService(business_sessions, workspace.root)


def drain(cleaner, job):
    for _ in range(50):
        job = cleaner.jobs.get(job["id"])
        if job["status"] in {"completed", "failed"}:
            return job
        cleaner.step(identity=job["id"])
    pytest.fail("asset deletion did not finish")


def test_conversation_detach_preserves_library_and_library_delete_removes_source(assets):
    cleaner, sources, _ = assets
    chat = RunService(cleaner.sessions).create_conversation("会话视图")
    shared = sources.import_text("共享资料", "共享原件", origin="fixture:shared", conversation_id=chat["id"])
    with cleaner.sessions.begin() as session:
        session.add(db.SourceUse(source_id=shared["id"], owner_kind="conversation", owner_id=chat["id"]))
    # 仅从会话视图移出，不删除 L1 材料库原件。
    preview_conv = cleaner.preview("source", shared["id"], conversation_id=chat["id"])
    assert preview_conv["counts"] == {"delete": 0, "keep": 0}
    job_conv = cleaner.admit("source", shared["id"], expected_version=preview_conv["version"], conversation_id=chat["id"])
    assert drain(cleaner, job_conv)["status"] == "completed"
    assert sources.list_sources(conversation_id=chat["id"], include_library=False) == []
    assert [s["id"] for s in sources.list_sources()] == [shared["id"]]
    assert sources.original(shared["version_id"])[0] == "共享原件".encode()

    # 从 L1 材料库显式删除，全量清理版本与原件。
    preview_lib = cleaner.preview("source", shared["id"])
    assert preview_lib["counts"] == {"delete": 1, "keep": 0}
    job_lib = cleaner.admit("source", shared["id"], expected_version=preview_lib["version"])
    assert drain(cleaner, job_lib)["status"] == "completed"
    assert sources.list_sources() == []
    with cleaner.sessions() as session:
        assert session.get(db.Source, shared["id"]) is None


def test_stale_preview_is_rejected_when_source_versions_change(assets):
    cleaner, sources, _ = assets
    source = sources.import_text("原资料", "版本一正文", origin="fixture:versioned")
    preview = cleaner.preview("source", source["id"])
    sources.import_text("原资料", "版本二正文", origin="fixture:versioned")
    with pytest.raises(ValueError, match="状态已变化"):
        cleaner.admit("source", source["id"], expected_version=preview["version"])


def test_delivery_removal_deletes_directly_and_keeps_present_receipt_idempotent(assets):
    cleaner, _, deliveries = assets
    deliveries.store.put("outputs/报告.md", "# 固定成果")
    item = deliveries.present(["outputs/报告.md"], run_id="run", root_id="root", call_id="call")[0]
    preview = cleaner.preview("delivery", item["id"])
    assert preview["counts"] == {"delete": 1, "keep": 0}
    result = drain(cleaner, cleaner.admit("delivery", item["id"], expected_version=preview["version"]))
    assert result["status"] == "completed"
    assert deliveries.list() == []
    with pytest.raises(KeyError):
        deliveries.read(item["id"])
    assert deliveries.present(["outputs/报告.md"], run_id="run", root_id="root", call_id="call")[0]["id"] == item["id"]
    assert deliveries.list() == []  # 幂等回执不会把用户已移除的资产重新登记。


def test_delivery_files_retry_and_protect_new_shared_registration(assets, monkeypatch):
    from knowledgeops_agent.app.lifecycle import asset_cleanup

    cleaner, _, deliveries = assets
    deliveries.store.put("outputs/共享.txt", "identical")
    item = deliveries.present(["outputs/共享.txt"], run_id="r", root_id="r", call_id="one")[0]
    preview = cleaner.preview("delivery", item["id"])
    job = cleaner.admit("delivery", item["id"], expected_version=preview["version"])
    original = asset_cleanup._unlink

    def fail_after_unlink(*args):
        original(*args)
        raise OSError("simulated crash")

    monkeypatch.setattr(asset_cleanup, "_unlink", fail_after_unlink)
    assert drain(cleaner, job)["status"] == "failed"
    with cleaner.sessions() as session:
        assert session.get(db.DeliveredFile, item["id"]) is None
    replacement = deliveries.present(["outputs/共享.txt"], run_id="r", root_id="r", call_id="two")[0]
    monkeypatch.setattr(asset_cleanup, "_unlink", original)
    cleaner.jobs.retry(job["id"])
    assert drain(cleaner, job)["status"] == "completed"
    assert deliveries.read(replacement["id"])[1] == b"identical"
    with cleaner.sessions() as session:
        assert list(session.scalars(select(db.DeliveredFile.id))) == [replacement["id"]]


def test_active_conversation_attachment_cannot_be_detached_before_pending_execution(assets):
    cleaner, sources, _ = assets
    runs = RunService(cleaner.sessions)
    chat = runs.create_conversation("尚未完成")
    source = sources.import_text("执行输入", "task input", conversation_id=chat["id"])
    with cleaner.sessions.begin() as session:
        session.add(db.SourceUse(source_id=source["id"], owner_kind="conversation", owner_id=chat["id"]))
    runs.enqueue(chat["id"], "分析附件", request_key="pending")
    preview = cleaner.preview("source", source["id"], conversation_id=chat["id"])
    assert not preview["eligible"]
    with pytest.raises(ValueError, match="所属任务"):
        cleaner.admit("source", source["id"], conversation_id=chat["id"], expected_version=preview["version"])


def test_library_delete_blocks_queued_attachment_without_conversation_use(assets):
    cleaner, sources, _ = assets
    runs = RunService(cleaner.sessions)
    chat = runs.create_conversation("尚未处理")
    source = sources.import_text("待分析材料", "正文", conversation_id=chat["id"])
    runs.enqueue(chat["id"], "先读取附件", request_key="pending-source", source_ids=[source["id"]])
    assert sources.list_sources(conversation_id=chat["id"], include_library=False) == []
    assert not cleaner.preview("source", source["id"])["eligible"]


def test_blob_registration_and_cleanup_lock_order_does_not_deadlock(assets, monkeypatch):
    from knowledgeops_agent.sources import deliveries as module

    cleaner, _, deliveries = assets
    deliveries.store.put("outputs/race.txt", "shared blob")
    item = deliveries.present(["outputs/race.txt"], run_id="r", root_id="r", call_id="old")[0]
    preview = cleaner.preview("delivery", item["id"])
    job = cleaner.admit("delivery", item["id"], expected_version=preview["version"])
    assert cleaner.step(identity=job["id"])["phase"] == "asset_files"
    holding, proceed = Event(), Event()
    original = module.hold_blob

    def hold(*args):
        original(*args)
        holding.set()
        assert proceed.wait(15), "cleanup waited while holding the database lock"

    monkeypatch.setattr(module, "hold_blob", hold)
    with ThreadPoolExecutor(max_workers=1) as pool:
        pending = pool.submit(deliveries.present, ["outputs/race.txt"], run_id="r", root_id="r", call_id="new")
        assert holding.wait(15)
        try:
            blocked = cleaner.step(identity=job["id"])
            assert blocked["status"] == "failed" and blocked["last_error"] == "BlockingIOError"
        finally:
            proceed.set()
        replacement = pending.result(timeout=15)[0]
    cleaner.jobs.retry(job["id"])
    assert drain(cleaner, job)["status"] == "completed"
    assert deliveries.read(replacement["id"])[1] == b"shared blob"


@pytest.mark.parametrize("tamper", ["symlink", "fifo"])
def test_delivery_cleanup_rejects_nonregular_files_without_hanging_or_following_links(assets, tamper):
    cleaner, _, deliveries = assets
    deliveries.store.put("outputs/boundary.txt", "body")
    item = deliveries.present(["outputs/boundary.txt"], run_id="r", root_id="r", call_id="boundary")[0]
    with cleaner.sessions() as session:
        target = deliveries.store.root / session.get(db.DeliveredFile, item["id"]).storage_key
    preview = cleaner.preview("delivery", item["id"])
    job = cleaner.admit("delivery", item["id"], expected_version=preview["version"])
    assert cleaner.step(identity=job["id"])["phase"] == "asset_files"
    target.unlink()
    external = deliveries.store.root.parent / "external.txt"
    if tamper == "fifo":
        os.mkfifo(target)
    else:
        external.write_text("external survives")
        target.symlink_to(external)
    failed = cleaner.step(identity=job["id"])
    assert failed["status"] == "failed" and failed["last_error"] == "ValueError"
    if tamper == "fifo":
        assert stat.S_ISFIFO(target.lstat().st_mode)
    else:
        assert external.read_text() == "external survives" and target.is_symlink()
    target.unlink()
    target.write_text("body")
    cleaner.jobs.retry(job["id"])
    assert drain(cleaner, job)["status"] == "completed"
