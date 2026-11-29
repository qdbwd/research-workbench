"""用真实 PG 核对会话归档、已读与分支隔离。"""

from concurrent.futures import ThreadPoolExecutor
from threading import Barrier
from types import SimpleNamespace

import pytest
from langchain_core.messages import AIMessage, HumanMessage
from sqlalchemy import select, update
from test_api_worker import client as _client
from test_api_worker import services as _services
from test_conversation_projects import create_project

from knowledgeops_agent.harness.runtime.agent import initial_messages
from knowledgeops_agent.persistence import models as db
from knowledgeops_agent.research.service import ResearchService

services, client = _services, _client


def _chat(client, title, project_id=None):
    response = client.post("/api/conversations", json={"title": title, "project_id": project_id})
    assert response.status_code == 201, response.text
    return "/api/conversations/" + response.json()["id"]


def _send(client, path, content, key=None):
    return client.post(path + "/messages", json={"content": content, "request_key": key or db.new_id()})


def _finish(services, response, answer):
    assert response.status_code == 202, response.text
    run = response.json()
    assert services.jobs.claim("fork-test", run_id=run["id"], generation=run["generation"])
    services.jobs.finish(run["id"], "fork-test", status="completed", outcome={"answer": answer})
    return run["id"]


def _delete(client, services, path):
    preview = client.get(path + "/deletion-preview").json()
    assert preview["eligible"], preview
    job = client.request("DELETE", path, json={"expected_version": preview["version"]})
    assert job.status_code == 202, job.text
    for _ in range(100):
        state = client.get(path + "/deletion").json()
        if state["status"] == "completed":
            return
        assert state["status"] != "failed", state
        services.lifecycle.advance(job.json()["id"])
    pytest.fail("会话删除未完成")


def test_pin_archive_cursor_restore_and_project_bulk_skip(client, services):
    project = create_project(client, "归档项目", "archive-project")
    idle = _chat(client, "空闲会话", project["id"])
    old_key = db.new_id()
    idle_run_id = _finish(services, _send(client, idle, "已完成请求", old_key), "完成")
    working = _chat(client, "排队会话", project["id"])
    assert _send(client, working, "等待处理").status_code == 202
    empty = _chat(client, "空会话", project["id"])
    page = "/api/conversations/page"
    params = {"project": project["id"], "limit": 1}
    first = client.get(page, params=params).json()
    assert first["items"][0]["id"] == working.split("/")[-1]
    cursor = first["next_cursor"]
    mismatch = client.get(page, params={**params, "cursor": cursor, "archived": "only"})
    assert mismatch.status_code == 409 and mismatch.json()["code"] == "conflict"
    pin = client.patch(idle, json={"pinned": True})
    assert pin.status_code == 200 and pin.json()["pinned"] is True
    assert client.get(page, params=params).json()["items"][0]["id"] == idle.split("/")[-1]
    stale = client.get(page, params={**params, "cursor": cursor})
    assert stale.status_code == 409 and stale.json()["code"] == "cursor_stale"

    archived = client.patch(idle, json={"archived": True})
    assert archived.status_code == 200 and archived.json()["archived_at"]
    assert client.get(idle + "/messages").status_code == 200
    # 已受理的幂等重试在归档后仍返回原回执；只有确认新消息写入才拒绝。
    replayed = _send(client, idle, "已完成请求", old_key)
    assert replayed.status_code == 202 and replayed.json()["id"] == idle_run_id
    assert _send(client, idle, "不能追加").status_code == 409
    assert {row["id"] for row in client.get("/api/conversations").json()} == {working.split("/")[-1]}
    listed = client.get("/api/conversations?include_archived=true").json()
    assert {row["id"] for row in listed if row["archived_at"]} == {idle.split("/")[-1]}
    assert client.get(page, params={**params, "archived": "only"}).json()["items"][0]["id"] == idle.split("/")[-1]
    assert client.patch(idle, json={"archived": False}).json()["archived_at"] is None
    assert client.patch(idle, json={}).status_code == 422
    bulk = client.post(f"/api/conversation-projects/{project['id']}/archive-conversations")
    assert bulk.status_code == 200, bulk.text
    assert bulk.json()["project_id"] == project["id"]
    assert bulk.json()["archived_count"] == 2 and bulk.json()["skipped_active_count"] == 1
    assert set(bulk.json()["archived_ids"]) == {idle.split("/")[-1], empty.split("/")[-1]}
    assert client.get(page, params={"archived": "all"}).json()["total"] == 3
    assert client.post("/api/conversation-projects/missing/archive-conversations").status_code == 404
    _delete(client, services, idle)
    assert client.patch(idle, json={"archived": False}).status_code == 404


@pytest.mark.parametrize("status", ["queued", "running", "waiting_input", "waiting_children", "paused"])
def test_archive_conflicts_with_each_inflight_root_status(client, services, status):
    path = _chat(client, status)
    response = _send(client, path, "进行中的任务")
    assert response.status_code == 202, response.text
    with services.sessions.begin() as session:
        session.get(db.Run, response.json()["id"]).status = status
    denied = client.patch(path, json={"title": "本次不得修改", "archived": True})
    assert denied.status_code == 409 and "请先停止后再归档" in denied.text
    shown = client.get("/api/conversations/page").json()["items"][0]
    assert shown["title"] == status and shown["archived_at"] is None


def test_archiving_and_message_admission_cannot_both_win(client):
    path = _chat(client, "并发归档")
    ready = Barrier(2, timeout=10)

    def archive():
        ready.wait()
        return client.patch(path, json={"archived": True}).status_code

    def submit():
        ready.wait()
        return _send(client, path, "同时提交").status_code

    with ThreadPoolExecutor(max_workers=2) as executor:
        archived, submitted = executor.submit(archive), executor.submit(submit)
        assert (archived.result(), submitted.result()) in {(200, 409), (409, 202)}


def test_manual_unread_clocks_with_or_without_a_run(client, services):
    path = _chat(client, "手动标记")
    identity = path.split("/")[-1]

    def activity():
        return client.get("/api/activity", params={"conversation_ids": identity}).json()

    initial = activity()["revision"]
    assert client.patch(path, json={"manual_unread": True}).json()["manual_unread"]
    marked = activity()
    assert marked["revision"] > initial and marked["conversations"][identity]["unread"]
    assert client.patch(path, json={"manual_unread": False}).json()["manual_unread"] is False
    assert not activity()["conversations"].get(identity, {}).get("unread")
    run_id = _finish(services, _send(client, path, "检查活动"), "已完成")
    assert activity()["conversations"][identity]["unread"]
    assert client.patch(path, json={"manual_unread": False}).status_code == 200
    version = services.jobs.get_run(run_id)
    assert version["status"] == "completed"
    with services.sessions() as session:
        assert session.get(db.RunReadReceipt, run_id).version == session.get(db.Run, run_id).result_version
    assert activity()["conversations"][identity]["unread"] is False
    assert client.patch(path, json={"manual_unread": True}).status_code == 200
    receipt = client.get("/api/activity/runs?view=all").json()["items"][0]
    response = client.post(f"/api/activity/runs/{run_id}/read", json={"version": receipt["result_version"]})
    assert response.status_code == 200 and response.json()["unread"] is False
    assert activity()["conversations"][identity]["unread"] is False
    assert client.get("/api/conversations/page").json()["items"][0]["manual_unread"] is False


def test_archive_clears_run_and_manual_unread_globally(client, services):
    """单会话归档与项目批量归档均需清零全局未读计数与侧栏未读态，防止幽灵小红点。"""
    project = create_project(client, "未读清理项目", "unread-clear-project")
    single = _chat(client, "单会话归档未读", project["id"])
    single_id = single.split("/")[-1]
    bulk_run = _chat(client, "批量归档含未读Run", project["id"])
    bulk_run_id = bulk_run.split("/")[-1]
    bulk_manual = _chat(client, "批量归档仅手动未读", project["id"])
    bulk_manual_id = bulk_manual.split("/")[-1]

    # 单会话同时存在多条未读根运行与手动未读标记
    _finish(services, _send(client, single, "第一轮"), "完成一")
    _finish(services, _send(client, single, "第二轮"), "完成二")
    assert client.patch(single, json={"manual_unread": True}).status_code == 200

    # 批量归档组：一个含未读 Run，一个仅含手动未读
    _finish(services, _send(client, bulk_run, "批量轮次"), "批量完成")
    assert client.patch(bulk_manual, json={"manual_unread": True}).status_code == 200

    all_ids = [single_id, bulk_run_id, bulk_manual_id]
    query_ids = ",".join(all_ids)
    before = client.get("/api/activity", params={"conversation_ids": query_ids}).json()
    assert before["counts"]["unread"] == 3
    assert all(before["conversations"][cid]["unread"] is True for cid in all_ids)

    # 1. 单会话归档：全局未读减少 2（该会话 2 个未读根运行），该会话侧栏未读清零
    archived = client.patch(single, json={"archived": True})
    assert archived.status_code == 200 and archived.json()["manual_unread"] is False
    after_single = client.get("/api/activity", params={"conversation_ids": query_ids}).json()
    assert after_single["counts"]["unread"] == 1
    assert not after_single["conversations"].get(single_id, {}).get("unread")
    assert after_single["conversations"][bulk_run_id]["unread"] is True
    assert after_single["conversations"][bulk_manual_id]["unread"] is True

    # 2. 项目批量归档：剩余两个会话全部归档，全局未读计数与侧栏未读状态全部归零
    bulk = client.post(f"/api/conversation-projects/{project['id']}/archive-conversations")
    assert bulk.status_code == 200 and bulk.json()["archived_count"] == 2
    after_bulk = client.get("/api/activity", params={"conversation_ids": query_ids}).json()
    assert after_bulk["counts"]["unread"] == 0
    for cid in all_ids:
        assert not after_bulk["conversations"].get(cid, {}).get("unread")

    # 3. 兜底查询防线：即使数据库遗留 archived_at 非空且 manual_unread=True，活动汇总也不得暴露未读
    with services.sessions.begin() as session:
        session.get(db.Conversation, bulk_manual_id).manual_unread = True
    guarded = client.get("/api/activity", params={"conversation_ids": bulk_manual_id}).json()
    assert not guarded["conversations"].get(bulk_manual_id, {}).get("unread")


def test_archived_conversation_idempotent_retry_returns_original_receipt(client, services):
    """已受理请求在会话随后被归档后重试仍幂等返回原回执；异参或新请求返回 409。"""
    path = _chat(client, "归档后幂等重试")
    conversation_id = path.split("/")[-1]
    key = db.new_id()
    accepted = _send(client, path, "原始已受理消息", key)
    run_id = _finish(services, accepted, "已答复")
    assert client.patch(path, json={"archived": True}).status_code == 200

    # HTTP 入口重试同 key 同载荷：通过 lookup_submission 直接幂等返回原回执
    replayed = _send(client, path, "原始已受理消息", key)
    assert replayed.status_code == 202 and replayed.json()["id"] == run_id

    # 直调 enqueue（绕过 HTTP 预查）同样先查既有回执再拦归档
    direct_replay = services.jobs.enqueue(conversation_id, "原始已受理消息", request_key=key)
    assert direct_replay["id"] == run_id

    # 同 key 异参数仍按冲突拒绝
    assert _send(client, path, "篡改后的内容", key).status_code == 409

    # 新 request_key 写入已归档会话仍返回 409，且不新增消息
    rejected = _send(client, path, "新消息")
    assert rejected.status_code == 409 and "会话已归档" in rejected.text
    with pytest.raises(ValueError, match="会话已归档"):
        services.jobs.enqueue(conversation_id, "直调新消息", request_key=db.new_id())
    assert len(client.get(path + "/messages").json()) == 2


def test_fork_preserves_order_references_and_context_without_source_authority(client, services):
    project = create_project(client, "分支项目", "fork-project")
    source = _chat(client, "主会话", project["id"])
    source_id = source.split("/")[-1]
    material = client.post("/api/sources/text", json={
        "title": "引用材料", "content": "保留这份原文。", "conversation_id": source_id,
    })
    assert material.status_code == 201, material.text
    material_id = material.json()["id"]
    answer = f"第一条回答 [材料](/sources/{material_id})"
    first = _finish(services, _send(client, source, "第一条问题"), answer)
    _finish(services, _send(client, source, "第二条问题"), "第二条回答")
    with services.sessions.begin() as session:
        # 旧聊天的序列可重复。种子 Run 必须保持源执行顺序。
        session.execute(update(db.ChatMessage).where(db.ChatMessage.conversation_id == source_id).values(user_sequence=0))
    original = client.get(source + "/messages").json()
    assert [row["content"] for row in original] == ["第一条问题", answer, "第二条问题", "第二条回答"]
    ResearchService(services.sessions).create(source_id, "source-research", "研发任务", "范围")
    with services.sessions.begin() as session:
        session.add(db.TaskGrant(root_id=first, mode="direct", actor="user"))
        session.get(db.Conversation, source_id).runtime_settings = {"permission_mode": "ask"}
        session.get(db.ChatMessage, original[1]["id"]).protocol_payload = {
            "type": "ai", "data": {"content": answer, "tool_calls": [{"id": "not-copied-to-context"}]},
        }
        artifact = db.RunArtifact(run_id=first, kind="tool_output", content_hash="a" * 64, _content="内部工具原文")
        session.add(artifact)
        session.flush()
        artifact_id = artifact.id
    assert client.patch(source, json={"archived": True, "pinned": True}).status_code == 200

    endpoint = source + "/fork"
    body = {"up_to_message_id": original[1]["id"], "request_key": "fork-middle"}
    result = client.post(endpoint, json=body)
    assert result.status_code == 201, result.text
    fork = result.json()
    assert client.post(endpoint, json=body).json() == fork
    assert client.post(endpoint, json={**body, "title": "不同请求"}).status_code == 409
    assert fork["forked_from_conversation_id"] == source_id
    assert fork["forked_from_message_id"] == original[1]["id"]
    assert fork["title"] == "主会话（分支）" and fork["message_count"] == 2
    assert fork["project_id"] == project["id"] and not fork["pinned"] and fork["archived_at"] is None
    branch = "/api/conversations/" + fork["id"]
    cloned = client.get(branch + "/messages").json()
    assert [row["content"] for row in cloned] == ["第一条问题", answer]
    assert not ({row["id"] for row in original} & {row["id"] for row in cloned})
    trailing = client.post(endpoint, json={"request_key": "fork-end"})
    assert trailing.status_code == 201, trailing.text
    assert trailing.json()["message_count"] == 4 and trailing.json()["forked_from_message_id"] == original[-1]["id"]
    trailing_id = trailing.json()["id"]
    assert [row["content"] for row in client.get(f"/api/conversations/{trailing_id}/messages").json()] == [
        row["content"] for row in original
    ]
    assert client.post(endpoint, json={"up_to_message_id": cloned[0]["id"], "request_key": "foreign"}).status_code == 404
    empty = _chat(client, "空白")
    assert client.post(empty + "/fork", json={"request_key": "empty"}).status_code == 400

    with services.sessions() as session:
        new = session.get(db.Conversation, fork["id"])
        seeds = list(session.scalars(select(db.Run).where(db.Run.conversation_id == new.id)))
        assert len(seeds) == 1 and seeds[0].kind == "conversation_fork" and seeds[0].status == "completed"
        assert session.get(db.RunDispatch, seeds[0].id) is None
        assert session.get(db.TaskGrant, seeds[0].id) is None
        assert session.get(db.TaskGrant, first) is not None
        assert session.scalar(select(db.ResearchTask.id).where(db.ResearchTask.home_conversation_id == new.id)) is None
        assert new.runtime_settings == session.get(db.Conversation, source_id).runtime_settings
        assert new.messages_revision == 2 and not new.manual_unread
        assert session.get(db.ChatMessage, cloned[1]["id"]).protocol_payload == session.get(db.ChatMessage, original[1]["id"]).protocol_payload
        assert session.scalar(select(db.AssetReference).where(
            db.AssetReference.owner_kind == "message", db.AssetReference.owner_id == cloned[1]["id"],
        )) is not None

    _delete(client, services, "/api/conversations/" + trailing_id)
    assert client.get(source + "/messages").json() == original
    followup = _send(client, branch, "追问")
    assert followup.status_code == 202, followup.text
    run_id = followup.json()["id"]
    with pytest.raises(PermissionError):
        services.jobs.artifact_content(artifact_id, root_id=run_id)
    _delete(client, services, source)
    assert client.get(branch + "/messages").json()[:2] == cloned
    assert client.get(f"/api/sources/{material_id}").status_code == 200
    assert services.jobs.claim("fork-test", run_id=run_id, generation=followup.json()["generation"])
    context = SimpleNamespace(jobs=services.jobs, run_id=run_id)
    messages = initial_messages(context)
    assert [message.content for message in messages] == ["第一条问题", answer, "追问"]
    assert [type(message) for message in messages] == [HumanMessage, AIMessage, HumanMessage]
    assert messages[1].tool_calls == [] and messages[1].additional_kwargs == {}
    snapshot = services.jobs.continuation(run_id)
    assert snapshot["parent_snapshot_id"] is None and snapshot["covered_sequence"] == cloned[0]["user_sequence"]
    assert snapshot["content"]["artifact_ids"] == snapshot["content"]["task_notes"] == []
    assert snapshot["content"]["summary"] == ""

