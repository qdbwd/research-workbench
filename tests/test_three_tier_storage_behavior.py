"""三层物理隔离存储（L1/L2/L3）与显式提升核心正逆向验收测试。"""

from __future__ import annotations

import hashlib
import json
from datetime import timedelta
from types import SimpleNamespace

import pytest
from sqlalchemy import select
from test_api_worker import client as _client
from test_api_worker import services as _services
from test_lifecycle_details import checkpoint_case as _checkpoint_case
from test_lifecycle_details import detail_case as _detail_case
from test_lifecycle_details import drain
from test_lifecycle_details import ledger as _ledger
from test_lifecycle_details import redis_case as _redis_case

from knowledgeops_agent.app.lifecycle.access import DetailsExpired
from knowledgeops_agent.app.lifecycle.assets import remove_draft
from knowledgeops_agent.app.lifecycle.maintenance import SCAN_STATE, LifecycleMaintenance
from knowledgeops_agent.app.lifecycle.materials import RunRetentionCleaner
from knowledgeops_agent.harness.browser.capture import PNG, SCREENSHOT_KIND, artifact_key
from knowledgeops_agent.harness.runtime.tools import read_tool_result
from knowledgeops_agent.persistence import models as db
from knowledgeops_agent.persistence.files import FileStore
from knowledgeops_agent.research.trial import CASE as TRIAL_CASE
from knowledgeops_agent.sources.deliveries import DeliveryService

client, services = _client, _services
detail_case, ledger, checkpoint_case, redis_case = _detail_case, _ledger, _checkpoint_case, _redis_case


def _drain_cleaner(cleaner, job_id: str, limit: int = 80) -> dict:
    for _ in range(limit):
        state = cleaner.jobs.get(job_id)
        if state["status"] in {"completed", "failed"}:
            return state
        cleaner.step(identity=job_id)
    pytest.fail(f"cleanup job {job_id} did not finish")


def test_l1_chat_imports_enter_library_and_survive_conversation_deletion(services, client):
    chat_a = services.jobs.create_conversation("聊天导入会话 A")
    chat_b = services.jobs.create_conversation("聊天导入会话 B")

    # 粘贴文本与网页导入均直进 L1 材料库，跨会话可用。
    pasted = services.sources.import_text("会议纪要", "系统迁移三层存储结论", conversation_id=chat_a["id"])
    web_src = services.sources.import_text(
        "架构文档", "正文内容超过二十个字符用于验证导入", kind="web", origin="https://example.com/arch",
        conversation_id=chat_a["id"],
    )
    assert {s["id"] for s in services.sources.list_sources()} >= {pasted["id"], web_src["id"]}
    assert {s["id"] for s in services.sources.list_sources(conversation_id=chat_b["id"])} >= {
        pasted["id"], web_src["id"],
    }
    # 幂等兼容 POST /api/sources/{id}/save
    assert client.post(f"/api/sources/{pasted['id']}/save").status_code == 200

    # 新建草稿默认 saved；手工造一条历史 temporary 草稿也按 L1 保护，删会话均不删。
    run = services.jobs.enqueue(chat_a["id"], "整理纪要", request_key=db.new_id())
    with services.sessions.begin() as session:
        row = session.get(db.Run, run["id"])
        row.status, row.finished_at = "completed", services.jobs.now()
    draft_new = services.knowledge.create_draft(
        run["id"], [{"action": "create", "title": "新建草稿", "body": "默认 L1 草稿"}],
    )
    assert draft_new["retention_intent"] == "saved"
    assert client.post(
        f"/api/changesets/{draft_new['id']}/save", json={"expected_revision": draft_new["revision"]},
    ).status_code == 200
    with services.sessions.begin() as session:
        legacy_temp = db.ChangeSet(
            root_id=run["id"], operations=[{"action": "create", "title": "旧临时草稿", "body": "历史草稿"}],
            retention_intent="temporary",
        )
        session.add(legacy_temp)
        session.flush()
        legacy_temp_id = legacy_temp.id

    # 删除普通会话 A
    preview = client.get(f"/api/conversations/{chat_a['id']}/deletion-preview").json()
    assert preview["eligible"] is True
    assert preview["counts"]["unpublished_drafts"] == 0
    assert preview["counts"]["exclusive_temp_sources"] == 0
    resp = client.request("DELETE", f"/api/conversations/{chat_a['id']}", json={"expected_version": preview["version"]})
    assert resp.status_code == 202
    job_id = resp.json()["id"]
    for _ in range(100):
        st = services.lifecycle.conversations.jobs.get(job_id)
        if st["status"] in {"completed", "failed"}:
            break
        services.lifecycle.advance(identity=job_id)
    assert services.lifecycle.conversations.jobs.get(job_id)["status"] == "completed"

    # 会话 A 的 conversation SourceUse 已清理，但 L1 材料库与草稿 100% 完好
    with services.sessions() as session:
        assert session.get(db.Source, pasted["id"]) is not None
        assert session.get(db.Source, web_src["id"]) is not None
        assert session.get(db.ChangeSet, draft_new["id"]) is not None
        assert session.get(db.ChangeSet, legacy_temp_id) is not None
        uses = list(session.scalars(select(db.SourceUse).where(db.SourceUse.owner_id == chat_a["id"])))
        assert uses == []
    assert client.get(f"/api/sources/{pasted['id']}").status_code == 200


def test_trial_conversation_isolation_never_leaks_to_library_or_rag_and_cleans_on_delete(services, client, tmp_path):
    store = FileStore(tmp_path / "workspace")
    services.sessions.configure(info={**services.sessions.kw.get("info", {}), "file_store": store})
    trial = services.jobs.create_conversation("试用验证", trial_case=TRIAL_CASE, sources=services.sources)
    with services.sessions() as session:
        trial_sources = list(session.scalars(
            select(db.Source).where(db.Source.trial_conversation_id == trial["id"])
        ))
        trial_docs = list(session.scalars(
            select(db.KnowledgeDocument).where(db.KnowledgeDocument.trial_conversation_id == trial["id"])
        ))
        assert trial_sources and trial_docs
        trial_source_ids = [s.id for s in trial_sources]
        trial_doc_ids = [d.id for d in trial_docs]
        # 严禁写入 library 或主库 RAG 外盒
        lib_uses = list(session.scalars(select(db.SourceUse).where(
            db.SourceUse.source_id.in_(trial_source_ids), db.SourceUse.owner_kind == "library",
        )))
        assert lib_uses == []
        rag_jobs = list(session.scalars(select(db.RagIndexJob).where(
            db.RagIndexJob.asset_id.in_(trial_source_ids + trial_doc_ids),
        )))
        assert rag_jobs == []

    # 禁止把试用材料保存到主库
    assert client.post(f"/api/sources/{trial_source_ids[0]}/save").status_code in {400, 409}
    assert services.sources.list_sources() == []

    # 删除试用会话后，其专属试用材料与试用知识被彻底清理
    preview = client.get(f"/api/conversations/{trial['id']}/deletion-preview").json()
    assert preview["eligible"] is True
    job_id = client.request(
        "DELETE", f"/api/conversations/{trial['id']}", json={"expected_version": preview["version"]},
    ).json()["id"]
    for _ in range(120):
        st = services.lifecycle.conversations.jobs.get(job_id)
        if st["status"] in {"completed", "failed"}:
            break
        services.lifecycle.advance(identity=job_id)
    assert services.lifecycle.conversations.jobs.get(job_id)["status"] == "completed"
    with services.sessions() as session:
        assert list(session.scalars(select(db.Source).where(db.Source.id.in_(trial_source_ids)))) == []
        assert list(session.scalars(select(db.KnowledgeDocument).where(db.KnowledgeDocument.id.in_(trial_doc_ids)))) == []


def test_l1_explicit_delete_fk_order_shared_storage_key_and_404(services, client, tmp_path):
    sources = services.sources
    knowledge = services.knowledge
    store = FileStore(tmp_path / "workspace")
    services.sessions.configure(info={**services.sessions.kw.get("info", {}), "file_store": store})
    services.settings.workspace_root = store.root
    uploads = FileStore(sources.storage_root)
    deliveries = DeliveryService(services.sessions, store.root)

    # 1. 两份 Source 共享同一原件 storage_key
    s1 = sources.import_text("共享原件 A", "完全相同的原件内容", origin="fixture:same-a")
    s2 = sources.import_text("共享原件 B", "完全相同的原件内容", origin="fixture:same-b")
    with services.sessions() as session:
        v1 = session.get(db.SourceVersion, s1["version_id"])
        v2 = session.get(db.SourceVersion, s2["version_id"])
        assert v1.storage_key == v2.storage_key
        shared_key = v1.storage_key
        assert uploads.path(shared_key).exists()

    # 2. 创建引用 s1 的 Evidence + KnowledgeDocument + KnowledgeRelation + LearningUnit.result_version_id
    ev = sources.read_segment(s1["segments"][0]["id"], root_id="manual")
    d_target = knowledge.create_draft("manual", [{"action": "create", "title": "目标文档", "body": f"正文 [证据](/api/evidence/{ev['id']})"}])
    knowledge.publish(d_target["id"], idempotency_key=db.new_id(), user_approval=True, expected_revision=d_target["revision"])
    doc_id = d_target["operations"][0]["document_id"]
    doc_detail = knowledge.get_document(doc_id)

    d_other = knowledge.create_draft("manual", [{
        "action": "create", "title": "关联文档", "body": "指向目标文档",
        "relations": [{"target_id": doc_id, "relation_type": "references"}],
    }])
    knowledge.publish(d_other["id"], idempotency_key=db.new_id(), user_approval=True, expected_revision=d_other["revision"])

    with services.sessions.begin() as session:
        task = db.LearningTask(
            id=db.new_id(), request_key=db.new_id(), creation_input={}, title="测试学习", status="paused", mode="interactive",
            goal="目标",
        )
        session.add(task)
        session.flush()
        unit = db.LearningUnit(
            id=db.new_id(), task_id=task.id, key="u1", title="单元1",
            position=0, goal="目标1", status="completed", budgets={}, result_version_id=doc_detail["version_id"],
        )
        session.add(unit)
        session.flush()
        unit_id = unit.id

    # 已发布 ChangeSet 禁止硬删
    with services.sessions.begin() as session:
        published_draft = session.get(db.ChangeSet, d_target["id"])
        with pytest.raises(ValueError, match="published"):
            remove_draft(session, published_draft)

    # 删除 s1（即使被 Citation/Evidence 引用仍按非级联 FK 序直删，且共享文件因 s2 仍存在不被删）
    p1 = client.get(f"/api/assets/source/{s1['id']}/deletion-preview").json()
    assert p1["eligible"] and p1["counts"] == {"delete": 1, "keep": 0}
    j1 = client.post(f"/api/assets/source/{s1['id']}/deletion", json={"expected_version": p1["version"]}).json()
    assert _drain_cleaner(services.lifecycle.assets, j1["id"])["status"] == "completed"
    assert uploads.path(shared_key).exists()
    assert client.get(f"/api/sources/{s1['id']}").status_code == 404

    # 删除 s2 后最后引用归零，物理原件真正释放
    p2 = client.get(f"/api/assets/source/{s2['id']}/deletion-preview").json()
    j2 = client.post(f"/api/assets/source/{s2['id']}/deletion", json={"expected_version": p2["version"]}).json()
    assert _drain_cleaner(services.lifecycle.assets, j2["id"])["status"] == "completed"
    assert not uploads.path(shared_key).exists()

    # 删除 KnowledgeDocument（带 incoming KnowledgeRelation + LearningUnit.result_version_id）
    pk = client.get(f"/api/assets/knowledge/{doc_id}/deletion-preview").json()
    assert pk["eligible"] and pk["counts"] == {"delete": 1, "keep": 0}
    jk = client.post(f"/api/assets/knowledge/{doc_id}/deletion", json={"expected_version": pk["version"]}).json()
    res_k = _drain_cleaner(services.lifecycle.knowledge, jk["id"])
    assert res_k["status"] == "completed", f"{res_k.get('phase')}: {res_k.get('last_error')}"
    assert client.get(f"/api/knowledge/{doc_id}").status_code == 404
    with services.sessions() as session:
        assert session.get(db.KnowledgeDocument, doc_id) is None
        assert session.get(db.LearningUnit, unit_id).result_version_id is None
        # PublishReceipt 幂等红线保留
        assert session.scalar(select(db.PublishReceipt).where(db.PublishReceipt.changeset_id == d_target["id"])) is not None

    # DeliveredFile 共享 storage_key 计数与删除后 404
    deliveries.store.put("outputs/shared-deliv.txt", "delivered-same")
    df1 = deliveries.present(["outputs/shared-deliv.txt"], run_id="r", root_id="r", call_id="c1")[0]
    df2 = deliveries.present(["outputs/shared-deliv.txt"], run_id="r", root_id="r", call_id="c2")[0]
    with services.sessions() as session:
        blob_key = session.get(db.DeliveredFile, df1["id"]).storage_key
    pd1 = client.get(f"/api/assets/delivery/{df1['id']}/deletion-preview").json()
    assert pd1["counts"] == {"delete": 1, "keep": 0}
    jd1 = client.post(f"/api/assets/delivery/{df1['id']}/deletion", json={"expected_version": pd1["version"]}).json()
    assert _drain_cleaner(services.lifecycle.assets, jd1["id"])["status"] == "completed"
    assert store.path(blob_key).exists()
    assert client.get(f"/api/deliveries/{df1['id']}/preview").status_code == 404

    pd2 = client.get(f"/api/assets/delivery/{df2['id']}/deletion-preview").json()
    jd2 = client.post(f"/api/assets/delivery/{df2['id']}/deletion", json={"expected_version": pd2["version"]}).json()
    assert _drain_cleaner(services.lifecycle.assets, jd2["id"])["status"] == "completed"
    assert not store.path(blob_key).exists()


def test_l3_explicit_promotion_library_workspace_security_and_410(services, client, tmp_path):
    store = FileStore(tmp_path / "workspace")
    services.sessions.configure(info={**services.sessions.kw.get("info", {}), "file_store": store})
    services.settings.workspace_root = store.root
    chat = services.jobs.create_conversation("显式提升测试")
    run = services.jobs.enqueue(chat["id"], "分析性能日志", request_key=db.new_id())
    with services.sessions.begin() as session:
        r = session.get(db.Run, run["id"])
        r.status, r.finished_at = "completed", services.jobs.now()
    text_body = "长工具输出全文\n" + "line-data\n" * 20
    text_art_id = services.jobs.save_artifact(run["id"], "tool_result", text_body)

    # 准备一张浏览器 PNG 截图产物
    png_bytes = PNG + b"fake-png-content-for-promote"
    png_sha = hashlib.sha256(png_bytes).hexdigest()
    png_key = artifact_key(run["id"], png_sha)
    store.put_bytes(png_key, png_bytes)
    meta_str = json.dumps({
        "storage_key": png_key, "sha256": png_sha, "bytes": len(png_bytes), "mime_type": "image/png",
        "url": "https://example.com", "title": "性能看板截图", "location": "首页",
        "captured_at": services.jobs.now().isoformat(), "source_version_id": db.new_id(), "mode": "launch",
    }, ensure_ascii=False, sort_keys=True)
    with services.sessions.begin() as session:
        shot = db.RunArtifact(
            run_id=run["id"], kind=SCREENSHOT_KIND,
            content_hash=hashlib.sha256(meta_str.encode()).hexdigest(),
            content_storage_key=png_key, _content=meta_str,
        )
        session.add(shot)
        session.flush()
        shot_id = shot.id

    # 1. 增强 GET 返回能力字段
    g_text = client.get(f"/api/runs/{run['id']}/artifacts/{text_art_id}").json()
    assert g_text["can_promote_library"] is True
    assert g_text["can_save_workspace"] is True
    assert g_text["promoted_source_url"] is None
    assert g_text["text"] == text_body

    g_shot = client.get(f"/api/runs/{run['id']}/artifacts/{shot_id}").json()
    assert g_shot["can_promote_library"] is False
    assert g_shot["can_save_workspace"] is True

    # 2. PNG 选 library 返 400
    assert client.post(
        f"/api/runs/{run['id']}/artifacts/{shot_id}/promote", json={"target": "library"},
    ).status_code == 400

    # 3. 文本 promote(library) 幂等并回填 promoted_version_id
    p_lib_1 = client.post(
        f"/api/runs/{run['id']}/artifacts/{text_art_id}/promote",
        json={"target": "library", "title": "压测关键日志"},
    )
    assert p_lib_1.status_code == 200, p_lib_1.text
    d1 = p_lib_1.json()
    assert d1["target"] == "library" and d1["already_promoted"] is False
    assert d1["source_url"] == f"/sources/{d1['source_id']}?version={d1['version_id']}"
    p_lib_2 = client.post(
        f"/api/runs/{run['id']}/artifacts/{text_art_id}/promote", json={"target": "library"},
    ).json()
    assert p_lib_2["already_promoted"] is True and p_lib_2["version_id"] == d1["version_id"]

    # 4. 文本与 PNG promote(workspace) 原子写入 outputs/saved-artifacts/ + 防穿越 + 幂等
    assert client.post(
        f"/api/runs/{run['id']}/artifacts/{text_art_id}/promote",
        json={"target": "workspace", "title": "../../etc/passwd"},
    ).status_code == 400

    pw_text = client.post(
        f"/api/runs/{run['id']}/artifacts/{text_art_id}/promote",
        json={"target": "workspace", "title": "日志归档"},
    ).json()
    assert pw_text["target"] == "workspace" and pw_text["already_exists"] is False
    assert pw_text["workspace_path"].startswith("outputs/saved-artifacts/")
    assert store.path(pw_text["workspace_path"]).read_text(encoding="utf-8") == text_body
    pw_text_dup = client.post(
        f"/api/runs/{run['id']}/artifacts/{text_art_id}/promote",
        json={"target": "workspace", "title": "日志归档"},
    ).json()
    assert pw_text_dup["already_exists"] is True

    pw_png = client.post(
        f"/api/runs/{run['id']}/artifacts/{shot_id}/promote",
        json={"target": "workspace", "title": "截图留存"},
    ).json()
    assert pw_png["workspace_path"].startswith("outputs/saved-artifacts/") and pw_png["workspace_path"].endswith(".png")
    assert store.path(pw_png["workspace_path"]).read_bytes() == png_bytes

    # 5. 产物过期：已显式提升的 text_art 过期后仍通过 source_url 跳转可读，未提升的 shot 过期后返 410
    expired_text_id = services.jobs.save_artifact(run["id"], "tool_result", "未保存的临时输出")
    with services.sessions.begin() as session:
        for aid in (text_art_id, shot_id, expired_text_id):
            row = session.get(db.RunArtifact, aid)
            row.expired_at = services.jobs.now()
            row._content = ""
            row.content_storage_key = None

    # 已提升产物：GET 返回 source_url 重定向且 L1 Source 仍可读
    g_after = client.get(f"/api/runs/{run['id']}/artifacts/{text_art_id}").json()
    assert g_after["source_url"] == d1["source_url"]
    assert client.get(f"/api/sources/{d1['source_id']}?version_id={d1['version_id']}").status_code == 200

    # 未提升产物过期：GET / promote(library) / promote(workspace) / read_tool_result 均 410 / DetailsExpired
    assert client.get(f"/api/runs/{run['id']}/artifacts/{expired_text_id}").status_code == 410
    assert client.post(
        f"/api/runs/{run['id']}/artifacts/{expired_text_id}/promote", json={"target": "library"},
    ).status_code == 410
    assert client.post(
        f"/api/runs/{run['id']}/artifacts/{shot_id}/promote", json={"target": "workspace"},
    ).status_code == 410
    fake_runtime = SimpleNamespace(context=SimpleNamespace(jobs=services.jobs, root_id=run["id"], run_id=run["id"]))
    with pytest.raises(DetailsExpired):
        read_tool_result.func(expired_text_id, fake_runtime)


def test_l3_maintenance_six_phases_and_legacy_phase_self_healing(detail_case):
    details, _, run, *_ = detail_case
    maintenance = LifecycleMaintenance(details, enabled=True, scan_interval_seconds=60)
    # 模拟迁移前遗留的旧 phase（如 workspace），scan_step 应自动回退 adopt 且不抛异常
    with details.sessions.begin() as session:
        session.add(db.MaintenanceState(
            name=SCAN_STATE, cursor={"phase": "workspace"}, next_scan_at=details.now() - timedelta(seconds=1),
            updated_at=details.now(),
        ))
    seen_phases = []
    for _ in range(12):
        step = maintenance.scan_step()
        assert step is not None and step["error"] is None
        seen_phases.append(step["phase"])
        if step["phase"] == "adopt":
            break
    assert {"expire", "reconcile", "content", "configuration", "temporary", "adopt"} <= set(seen_phases)
    assert "workspace" not in seen_phases and "assets" not in seen_phases and "knowledge" not in seen_phases

    # 模拟遗留 retained_checkpoints 阶段作业安全跳过收敛
    job = details.admit(run["id"])
    drain(details, job["id"])
    with details.sessions.begin() as session:
        row = session.get(db.CleanupJob, job["id"])
        row.phase = "retained_checkpoints"
    retained = RunRetentionCleaner(details)
    after_skip = retained.step(identity=job["id"])
    assert after_skip["phase"] == "retained_artifacts" and after_skip["status"] != "failed"


def test_be_p1_1_trial_run_artifacts_cannot_be_promoted_to_library_or_workspace(services, client, tmp_path):
    """BE-P1-1：试用会话的运行产物不得暴露保存能力，调用 promote(library/workspace) 均返 400 且零泄露。"""
    store = FileStore(tmp_path / "workspace")
    services.sessions.configure(info={**services.sessions.kw.get("info", {}), "file_store": store})
    services.settings.workspace_root = store.root

    trial_conv = services.jobs.create_conversation("试用产物隔离验证")
    with services.sessions.begin() as session:
        session.get(db.Conversation, trial_conv["id"]).trial_case = TRIAL_CASE
    run = services.jobs.enqueue(trial_conv["id"], "试用压测日志分析", request_key=db.new_id())
    services.jobs.claim("trial-worker", run_id=run["id"], generation=run["generation"])
    text_art_id = services.jobs.save_artifact(run["id"], "tool_result", "试用会话机密压测输出")

    png_bytes = PNG + b"\x00\x00\x00\rIHDRtrial"
    png_sha = hashlib.sha256(png_bytes).hexdigest()
    png_key = artifact_key(run["id"], png_sha)
    meta = json.dumps({
        "storage_key": png_key, "sha256": png_sha, "bytes": len(png_bytes),
        "mime_type": "image/png", "url": "https://example.org/trial", "title": "试用截图",
    }, ensure_ascii=False, sort_keys=True)
    with services.sessions.begin() as session:
        store.put_bytes(png_key, png_bytes, session=session, purpose=SCREENSHOT_KIND)
        shot = db.RunArtifact(
            run_id=run["id"], kind=SCREENSHOT_KIND,
            content_hash=hashlib.sha256(meta.encode()).hexdigest(),
            content_storage_key=png_key, _content=meta,
        )
        session.add(shot)
        session.flush()
        shot_id = shot.id

    g_text = client.get(f"/api/runs/{run['id']}/artifacts/{text_art_id}")
    assert g_text.status_code == 200
    assert g_text.json()["can_promote_library"] is False
    assert g_text.json()["can_save_workspace"] is False

    g_shot = client.get(f"/api/runs/{run['id']}/artifacts/{shot_id}")
    assert g_shot.status_code == 200
    assert g_shot.json()["can_promote_library"] is False
    assert g_shot.json()["can_save_workspace"] is False

    for art_id, target in ((text_art_id, "library"), (text_art_id, "workspace"), (shot_id, "workspace")):
        resp = client.post(f"/api/runs/{run['id']}/artifacts/{art_id}/promote", json={"target": target})
        assert resp.status_code == 400, (art_id, target, resp.status_code, resp.text)

    with services.sessions() as session:
        assert session.scalars(select(db.Source).where(db.Source.trial_conversation_id.is_(None))).all() == []
        assert session.scalars(select(db.RagIndexJob)).all() == []
    saved_dir = store.root / "outputs" / "saved-artifacts"
    assert not saved_dir.exists() or list(saved_dir.iterdir()) == []


def test_be_p1_2_workspace_promote_blocks_symlink_dir_and_symlink_file_with_400(services, client, tmp_path):
    """BE-P1-2：符号链接目录与符号链接目标文件均须返回 400（而非 500），且绝不写穿到工作区外部。"""
    store = FileStore(tmp_path / "workspace")
    outside = tmp_path / "outside"
    outside.mkdir(parents=True)
    services.sessions.configure(info={**services.sessions.kw.get("info", {}), "file_store": store})
    services.settings.workspace_root = store.root

    conv = services.jobs.create_conversation("符号链接防御")
    run = services.jobs.enqueue(conv["id"], "生成安全日志", request_key=db.new_id())
    services.jobs.claim("sym-worker", run_id=run["id"], generation=run["generation"])
    body = "仅限工作区内的内容"
    art_id = services.jobs.save_artifact(run["id"], "tool_result", body)

    # 1) outputs/saved-artifacts 本身为指向工作区外部的符号链接目录
    outputs = store.root / "outputs"
    outputs.mkdir(parents=True, exist_ok=True)
    saved_link = outputs / "saved-artifacts"
    saved_link.symlink_to(outside, target_is_directory=True)
    resp_dir = client.post(
        f"/api/runs/{run['id']}/artifacts/{art_id}/promote",
        json={"target": "workspace", "title": "escape-dir"},
    )
    assert resp_dir.status_code == 400, resp_dir.text
    assert list(outside.iterdir()) == []

    # 2) outputs/saved-artifacts 为真目录，但目标文件名为指向工作区外部文件的符号链接
    saved_link.unlink()
    saved_link.mkdir()
    sha8 = hashlib.sha256(body.encode("utf-8")).hexdigest()[:8]
    victim = outside / "victim.txt"
    victim.write_text("do-not-touch", encoding="utf-8")
    (saved_link / f"escape-file-{sha8}.txt").symlink_to(victim)
    resp_file = client.post(
        f"/api/runs/{run['id']}/artifacts/{art_id}/promote",
        json={"target": "workspace", "title": "escape-file"},
    )
    assert resp_file.status_code == 400, resp_file.text
    assert victim.read_text(encoding="utf-8") == "do-not-touch"

    # 3) 工作区内符号链接目录与文件（绕过 FileStore.path 边界检查后由 O_NOFOLLOW 捕获 ELOOP -> 400 而非 500）
    inside_dir = outputs / "inside-target"
    inside_dir.mkdir()
    inside_file = inside_dir / "inner.txt"
    inside_file.write_text("inner-original", encoding="utf-8")
    (saved_link / f"escape-inner-{sha8}.txt").symlink_to(inside_file)
    resp_inner_file = client.post(
        f"/api/runs/{run['id']}/artifacts/{art_id}/promote",
        json={"target": "workspace", "title": "escape-inner"},
    )
    assert resp_inner_file.status_code == 400, resp_inner_file.text
    assert inside_file.read_text(encoding="utf-8") == "inner-original"

    for child in list(saved_link.iterdir()):
        child.unlink()
    saved_link.rmdir()
    saved_link.symlink_to(inside_dir, target_is_directory=True)
    resp_inner_dir = client.post(
        f"/api/runs/{run['id']}/artifacts/{art_id}/promote",
        json={"target": "workspace", "title": "escape-inner-dir"},
    )
    assert resp_inner_dir.status_code == 400, resp_inner_dir.text
    assert [p.name for p in inside_dir.iterdir()] == ["inner.txt"]


def test_be_p2_repromote_after_delete_soft_deleted_source_and_collaboration_guard(services, client, tmp_path):
    """BE-P2-1/2/4：软删已提升来源窗口期安全校验、删来源后再次 promote 重建、协作草稿防 NotNullViolation 与并发幂等。"""
    from concurrent.futures import ThreadPoolExecutor

    store = FileStore(tmp_path / "workspace")
    services.sessions.configure(info={**services.sessions.kw.get("info", {}), "file_store": store})
    services.settings.workspace_root = store.root

    conv = services.jobs.create_conversation("P2 边界回归")
    run = services.jobs.enqueue(conv["id"], "边界校验运行", request_key=db.new_id())
    services.jobs.claim("p2-worker", run_id=run["id"], generation=run["generation"])
    art_id = services.jobs.save_artifact(run["id"], "tool_result", "可重复提升的正文内容")

    # 1) 并发 promote(library)：多次并发仅产生同一份 SourceVersion
    with ThreadPoolExecutor(max_workers=3) as pool:
        futures = [
            pool.submit(
                client.post,
                f"/api/runs/{run['id']}/artifacts/{art_id}/promote",
                json={"target": "library", "title": "并发提升日志"},
            )
            for _ in range(3)
        ]
        results = [f.result() for f in futures]
    assert all(r.status_code == 200 for r in results), [(r.status_code, r.text) for r in results]
    first_source_id = results[0].json()["source_id"]
    first_version_id = results[0].json()["version_id"]
    assert all(r.json()["version_id"] == first_version_id for r in results)

    # 2) BE-P2-2：对应 Source 处于软删窗口期时，不误判为可用，过期后直接报 410 / available=False
    with services.sessions.begin() as session:
        session.get(db.Source, first_source_id).deleted_at = services.jobs.now()
    assert services.jobs.artifact_source_url(run["id"], art_id) is None
    g_unexpired = client.get(f"/api/runs/{run['id']}/artifacts/{art_id}").json()
    assert g_unexpired["promoted_source_url"] is None and g_unexpired["can_promote_library"] is True

    # 未过期产物在原 Source 被删除后再次 promote(library) 应成功重建新 Source
    rebuilt = client.post(
        f"/api/runs/{run['id']}/artifacts/{art_id}/promote",
        json={"target": "library", "title": "重建后的日志"},
    )
    assert rebuilt.status_code == 200, rebuilt.text
    rb = rebuilt.json()
    assert rb["already_promoted"] is False and rb["version_id"] != first_version_id
    assert client.get(f"/api/sources/{rb['source_id']}").status_code == 200

    # 软删重建后的 Source 且产物已过期时，artifacts/read_artifact/artifact_content 均不可用
    with services.sessions.begin() as session:
        session.get(db.Source, rb["source_id"]).deleted_at = services.jobs.now()
        row = session.get(db.RunArtifact, art_id)
        row.expired_at = services.jobs.now()
        row._content = ""
        row.content_storage_key = None
    listed = services.jobs.artifacts(run["id"])
    assert listed[0]["available"] is False and listed[0]["length"] is None
    with pytest.raises(DetailsExpired):
        services.jobs.read_artifact(art_id, root_id=run["id"])
    with pytest.raises(DetailsExpired):
        services.jobs.artifact_content(art_id, root_id=run["id"])

    # 3) BE-P2-1：带 LearningCollaboration 的未发布草稿，remove_draft 不应抛 NotNullViolation
    draft = services.knowledge.create_draft(run["id"], [{"action": "create", "title": "带协作草稿", "body": "内容"}])
    with services.sessions.begin() as session:
        task = db.LearningTask(
            id=db.new_id(), request_key=db.new_id(), creation_input={}, title="协作测试",
            status="paused", mode="interactive", goal="目标",
        )
        session.add(task)
        session.flush()
        unit = db.LearningUnit(
            id=db.new_id(), task_id=task.id, key="u-collab", title="单元",
            position=0, goal="目标", status="paused", budgets={}, draft_id=draft["id"],
        )
        session.add(unit)
        session.flush()
        collab = db.LearningCollaboration(
            id=db.new_id(), task_id=task.id, unit_id=unit.id, root_id=run["id"],
            role="reviewer", operation_key=db.new_id(), requirements_revision=1,
            draft_id=draft["id"], draft_revision=1, draft_hash="a" * 64,
            configuration_hash="b" * 64, input_manifest={}, storage_key="k",
            material_hash="c" * 64, material_length=10, status="completed", round=1,
        )
        session.add(collab)
        session.flush()
    with services.sessions.begin() as session:
        remove_draft(session, session.get(db.ChangeSet, draft["id"]))
    with services.sessions() as session:
        assert session.get(db.ChangeSet, draft["id"]) is None

    # 4) BE-P2-4：sources/pdf.py _set_status 与 AssetCleaner 共用 lock_control 锁序并发无死锁
    from test_pdf_sources import text_pdf

    from knowledgeops_agent.sources.pdf import _set_status

    pdf = services.sources.register_pdf("并发锁序.pdf", text_pdf())
    with services.sessions.begin() as session:
        v = session.get(db.SourceVersion, pdf["version_id"])
        assert v.status == "pending"

    def finish_pdf():
        _set_status(services.sources, pdf["version_id"], "ready")

    def preview_pdf():
        return services.lifecycle.assets.preview("source", pdf["id"])

    with ThreadPoolExecutor(max_workers=2) as pool:
        f_pdf = pool.submit(finish_pdf)
        f_prev = pool.submit(preview_pdf)
        f_pdf.result()
        prev_result = f_prev.result()
    assert isinstance(prev_result["eligible"], bool)
