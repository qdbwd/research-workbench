"""APP-02 活动聚合与独立已读回执；运行结果仍由既有业务服务产生。"""

from test_api_worker import client as _client
from test_api_worker import services as _services

from knowledgeops_agent.persistence import models as db

services, client = _services, _client


def queued(client, title="活动验收"):
    chat = client.post("/api/conversations", json={"title": title}).json()
    reply = client.post(f"/api/conversations/{chat['id']}/messages", json={
        "content": title, "request_key": db.new_id(),
    })
    assert reply.status_code == 202
    return chat, reply.json()


def finish(jobs, run, *, status="completed", outcome=None):
    assert jobs.claim("activity-worker", run_id=run["id"], generation=run["generation"])
    return jobs.finish(run["id"], "activity-worker", status=status, outcome=outcome or {"answer": "已完成的公开结果"})


def test_automatic_read_preserves_manual_unread(client, services):
    chat, run = queued(client)
    finish(services.jobs, run)
    with services.sessions.begin() as session:
        session.get(db.Conversation, chat["id"]).manual_unread = True
    url = f"/api/activity?conversation_ids={chat['id']}"
    status = client.get(url).json()["conversations"][chat["id"]]
    assert status["run_unread"] and status["manual_unread"]
    read = client.post(f"/api/activity/runs/{run['id']}/read", json={
        "version": client.get("/api/activity/runs?view=unread").json()["items"][0]["result_version"],
        "preserve_manual_unread": True,
    })
    assert read.status_code == 200, read.text
    status = client.get(url).json()["conversations"][chat["id"]]
    assert status["unread"] and status["manual_unread"] and not status["run_unread"]


def test_root_results_are_unread_and_late_read_cannot_clear_newer_version(client, services):
    chat, run = queued(client)
    first = finish(services.jobs, run, status="failed", outcome={"answer": "保留第一版进展"})
    feed = client.get("/api/activity", params={"conversation_ids": chat["id"]})
    assert feed.status_code == 200
    feed = feed.json()
    first_clock = feed["revision"]
    assert feed["counts"]["attention"] == 0 and feed["counts"]["unread"] == 1
    shown = client.get("/api/activity/runs?view=unread").json()["items"][0]
    assert shown["id"] == run["id"] and shown["result_version"] > 0
    old_version = shown["result_version"]
    ack = client.post(f"/api/activity/runs/{run['id']}/read", json={"version": old_version})
    assert ack.status_code == 200 and ack.json()["unread"] is False
    read_clock = client.get("/api/activity").json()["revision"]
    assert read_clock > first_clock
    client.post(f"/api/activity/runs/{run['id']}/read", json={"version": old_version})
    assert client.get("/api/activity").json()["revision"] == read_clock
    assert services.jobs.get_run(run["id"])["status"] == first["status"]
    assert client.get("/api/activity").json()["counts"]["attention"] == 0
    resumed = services.jobs.resume(run["id"])
    finish(services.jobs, resumed)
    stale = client.post(f"/api/activity/runs/{run['id']}/read", json={"version": old_version})
    assert stale.status_code == 200 and stale.json()["unread"] is True
    latest = client.get("/api/activity").json()
    assert latest["counts"]["attention"] == 0 and latest["counts"]["unread"] == 1
    assert client.post(f"/api/activity/runs/{run['id']}/read", json={"version": 999999}).status_code == 409


def test_all_kinds_are_visible_children_aggregate_and_read_does_not_answer(client, services):
    chat, root = queued(client)
    assert services.jobs.claim("activity-worker", run_id=root["id"], generation=root["generation"])
    child = services.jobs.start_child(root["id"], "子任务公开问题")
    finish(services.jobs, child, status="interrupted", outcome={"kind": "waiting_approval"})
    for kind in ("material", "context_compaction", "memory_classification"):
        _, other = queued(client, kind)
        with services.sessions.begin() as session:
            session.get(db.Run, other["id"]).kind = kind
    rows = client.get("/api/activity/runs?view=all").json()["items"]
    assert len(rows) == 4 and child["id"] not in {item["id"] for item in rows}
    assert {item["kind"] for item in rows} == {"agent", "material", "context_compaction", "memory_classification"}
    group = next(item for item in rows if item["id"] == root["id"])
    assert group["attention"] and group["children"][0]["id"] == child["id"]
    assert "approval" in group["attention_reasons"]
    before = services.jobs.get_run(child["id"])
    assert client.post(f"/api/activity/runs/{root['id']}/read", json={"version": group["result_version"]}).status_code == 200
    after = services.jobs.get_run(child["id"])
    assert (after["status"], after["generation"], after["outcome"]) == (before["status"], before["generation"], before["outcome"])
    assert client.get("/api/activity", params={"conversation_ids": chat["id"]}).json()["conversations"][chat["id"]]["attention"]


def test_deleted_conversations_and_removed_runs_disappear_without_reads_retaining_content(client, services):
    chat, removed = queued(client, "会话被删除")
    _, hidden = queued(client, "运行被移除")
    finish(services.jobs, removed)
    with services.sessions.begin() as session:
        session.get(db.Conversation, chat["id"]).deletion_state = "deleting"
        session.get(db.Run, hidden["id"]).user_deleted_at = db.utcnow()
    assert client.get("/api/activity").json()["counts"]["all"] == 0
    assert client.get("/api/activity/runs?view=all").json()["items"] == []
    assert client.post(f"/api/activity/runs/{removed['id']}/read", json={"version": 1}).status_code == 404


def test_management_operations_link_original_pages_and_do_not_copy_sensitive_details(client, services):
    with services.sessions.begin() as session:
        session.add(db.ExtensionOperation(kind="mcp_candidate", target="local-tool", status="failed",
            parameters={"credential": "must-not-leak"}, result={"log": "private log"}, error_code="prepare_failed"))
        job_id = db.new_id()
        session.add(db.CleanupJob(id=job_id, target_kind="source", target_id="old-source", status="failed", last_error="secret path"))
    reply = client.get("/api/activity")
    assert reply.status_code == 200
    notices = reply.json()["management"]["items"]
    assert {item["href"].split("?")[0] for item in notices} == {"/mcp", "/system"}
    asset = next(item for item in notices if item["kind"] == "deletion")
    assert asset == {
        "id": job_id, "target_kind": "source", "target_id": None, "kind": "deletion",
        "status": "failed", "attention": True, "label": "后台删除未完成：已移除的内容",
        "href": f"/system?deletion={job_id}",
    }
    assert reply.json()["management"]["attention"] == 2
    assert "must-not-leak" not in reply.text and "private log" not in reply.text and "secret path" not in reply.text


def test_older_child_attention_is_not_lost_when_only_three_summaries_are_shown(client, services):
    _, root = queued(client)
    with services.sessions.begin() as session:
        # 创建历史子运行，不改变实际调度上限；只有最早的子运行仍等待核对。
        for index in range(5):
            identity = db.new_id()
            session.add(db.Run(id=identity, root_id=root["id"], parent_id=root["id"], checkpoint_id=identity,
                task=f"历史子任务{index}", budgets={},
                status="interrupted" if index == 0 else "completed",
                outcome={"kind": "execution_unknown"} if index == 0 else {},
                created_at=db.utcnow()))
    row = client.get("/api/activity/runs").json()["items"][0]
    assert row["attention"] and row["child_count"] == 5 and len(row["children"]) == 3
    assert row["attention_reasons"] == ["unknown"]


def test_management_overflow_is_reachable_and_cleanup_links_target_the_existing_handler(client, services):
    with services.sessions.begin() as session:
        for index in range(23):
            session.add(db.CleanupJob(target_kind="conversation", target_id=db.new_id(), status="failed",
                summary={"title": f"删除历史{index}"}, last_error="must-not-leak"))
        cleanup = db.ExtensionOperation(kind="mcp_cleanup", target="old-tool", status="waiting")
        session.add(cleanup)
        session.flush()
        cleanup_id = cleanup.id
    feed = client.get("/api/activity").json()["management"]
    assert feed["truncated"] and feed["attention"] == 23
    assert any(item["href"] == f"/mcp?cleanup={cleanup_id}" for item in feed["items"])
    found, cursor = [], None
    while True:
        response = client.get("/api/activity/management", params={"kind": "deletion", "limit": 7, **({"cursor": cursor} if cursor else {})})
        assert response.status_code == 200
        assert "must-not-leak" not in response.text
        page = response.json()
        found.extend(page["items"])
        cursor = page["next_cursor"]
        if cursor is None:
            break
    assert len({item["id"] for item in found}) == len(found) == 23
    assert all(item["href"] == f"/system?deletion={item['target_id']}" for item in found)
    assert all(item["target_kind"] == "conversation" and item["target_id"] for item in found)


def test_conversation_attention_clears_after_reading_historical_failure_but_keeps_active_blocker(client, services):
    """历史失败 Run 被用户查看或续发新消息后，会话侧栏橙点应消失；真正阻塞（含子任务）仍保持橙点且不破坏全局 APP-02 合同。"""
    chat, failed_run = queued(client, "历史失败会话")
    finish(services.jobs, failed_run, status="failed", outcome={"answer": "首次执行超时"})
    before_payload = client.get("/api/activity", params={"conversation_ids": chat["id"]}).json()
    before = before_payload["conversations"][chat["id"]]
    assert before["attention"] is True and before["unread"] is True
    assert before_payload["counts"]["attention"] == 0

    # 模拟点进会话自动消未读：历史失败查看后，会话级橙点与绿点消退，但全局 Run 级 APP-02 计数合同维持不变。
    ack = client.patch(f"/api/conversations/{chat['id']}", json={"manual_unread": False})
    assert ack.status_code == 200
    after_read_payload = client.get("/api/activity", params={"conversation_ids": chat["id"]}).json()
    after_read = after_read_payload["conversations"][chat["id"]]
    assert after_read["attention"] is False and after_read["unread"] is False
    assert after_read_payload["counts"]["attention"] == 0

    # 原地续发新消息：即使旧失败未单独标记已读，新轮次成功完成后旧失败橙点也被覆盖消退（不篡改既有已读回执）。
    followup_chat, old_failed = queued(client, "续发新消息会话")
    finish(services.jobs, old_failed, status="failed", outcome={"answer": "旧轮次失败"})
    assert client.get("/api/activity", params={"conversation_ids": followup_chat["id"]}).json()["conversations"][followup_chat["id"]]["attention"] is True
    next_run = client.post(
        f"/api/conversations/{followup_chat['id']}/messages",
        json={"content": "继续下一步", "request_key": db.new_id()},
    )
    assert next_run.status_code == 202
    finish(services.jobs, next_run.json(), status="completed", outcome={"answer": "新轮次成功"})
    after_followup = client.get("/api/activity", params={"conversation_ids": followup_chat["id"]}).json()["conversations"][followup_chat["id"]]
    assert after_followup["attention"] is False and after_followup["unread"] is True

    # 公开 /api/activity/runs 契约不暴露内部 blocking 视图与字段。
    assert client.get("/api/activity/runs", params={"view": "blocking"}).status_code in (400, 409, 422)
    run_items = client.get("/api/activity/runs", params={"view": "all"}).json()["items"]
    assert run_items and all("blocking" not in item for item in run_items)

    # 逆向：若会话存在真正等待人工恢复的 interrupted 阻塞（含子任务阻塞），即使标记已读，会话级橙点仍须保留。
    blocker_chat, blocker_run = queued(client, "真正阻塞会话")
    assert services.jobs.claim("activity-worker", run_id=blocker_run["id"], generation=blocker_run["generation"])
    child = services.jobs.start_child(blocker_run["id"], "子任务等待核对")
    finish(services.jobs, child, status="interrupted", outcome={"kind": "execution_unknown"})
    assert client.patch(f"/api/conversations/{blocker_chat['id']}", json={"manual_unread": False}).status_code == 200
    blocker_state = client.get("/api/activity", params={"conversation_ids": blocker_chat["id"]}).json()["conversations"][blocker_chat["id"]]
    assert blocker_state["attention"] is True and blocker_state["unread"] is False

def test_only_live_blockers_count_globally_and_survive_read(client, services):
    cases = [
        ("paused", "", "paused"),
        ("waiting_input", "", "input"),
        ("interrupted", "waiting_input", "input"),
        ("interrupted", "waiting_approval", "approval"),
        ("interrupted", "execution_unknown", "unknown"),
        ("interrupted", "restart", None),
        ("interrupted", "", None),
        ("failed", "waiting_approval", None),
        ("budget_exhausted", "", None),
    ]
    expected = {}
    for status, kind, reason in cases:
        chat, run = queued(client, f"{status}-{kind}")
        with services.sessions.begin() as session:
            row = session.get(db.Run, run["id"])
            row.status = status
            row.outcome = {"kind": kind} if kind else {}
            row.result_version = 1
        url = f"/api/activity?conversation_ids={chat['id']}"
        before = client.get(url).json()["conversations"][chat["id"]]
        assert before["attention"] is (bool(reason) or status in {"failed", "budget_exhausted"})
        assert client.post(f"/api/activity/runs/{run['id']}/read", json={"version": 1}).is_success
        after = client.get(url).json()["conversations"][chat["id"]]
        assert after["attention"] is bool(reason) and not after["unread"]
        if reason:
            expected[run["id"]] = [reason]
    assert client.get("/api/activity").json()["counts"]["attention"] == len(expected)
    rows = client.get("/api/activity/runs?view=attention").json()["items"]
    assert {row["id"]: row["attention_reasons"] for row in rows} == expected
