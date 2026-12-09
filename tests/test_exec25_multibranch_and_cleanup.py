"""EXEC-25 后端不变量离线测试合同（B1–B8，严格 0 迁移）。"""

from datetime import timedelta

from sqlalchemy import select
from test_api_worker import client as api_client
from test_api_worker import services as api_services
from test_research_execution import BriefReader, submit
from test_research_map import update_node

client = api_client
services = api_services


def _start_task(client, *, chat=None, goal="评审 3500 QPS 支付网关架构", materials=()):
    chat = chat or client.post("/api/conversations", json={"title": "主分支会话"}).json()
    task = client.post(
        f"/api/conversations/{chat['id']}/research-task",
        json={
            "operation_id": f"start-{chat['id']}",
            "goal": goal,
            "auto_run": False,
            "source_ids": list(materials),
        },
    ).json()
    return chat, task, f"/api/research-tasks/{task['id']}"


def _commit_branch(client, branch_url, op_id, message=""):
    preview = client.get(branch_url + "/commit-preview")
    assert preview.status_code == 200, preview.text
    saved = client.post(
        branch_url + "/commits",
        json={
            "operation_id": op_id,
            "message": message,
            "preview_hash": preview.json()["preview_hash"],
        },
    )
    assert saved.status_code == 201, saved.text
    return saved.json()


def test_b1_multibranch_parallel_active_conversations_sse_handoff_and_pause_resume(client, services):
    from langgraph.checkpoint.memory import InMemorySaver

    from knowledgeops_agent.app.runs.worker import execute_run
    from knowledgeops_agent.harness.context.budget import background_data
    from knowledgeops_agent.persistence.models import (
        ConversationEvent,
        ResearchBranch,
        ResearchDelivery,
        Run,
    )
    from knowledgeops_agent.research.execution import active_binding

    main_chat, task, base = _start_task(client)
    main_branch_url = f"{base}/branches/{task['main_branch_id']}"
    first_commit = _commit_branch(client, main_branch_url, "c1", "初始提交")

    # 分叉分支 B 并新开干净会话，此时 task.writing_branch_id / home_conversation_id 指向分支 B，
    # 但 main 的活跃会话 main_chat 仍必须可写且绑定到 main_branch_id。
    fork = client.post(
        f"{base}/commits/{first_commit['id']}/fork",
        json={"operation_id": "fork-b", "name": "RFC-B 评估", "conversation_mode": "clean"},
    )
    assert fork.status_code == 201, fork.text
    branch_b = fork.json()
    chat_b = branch_b["conversation"]

    # 切回 main 作为写作分支，验证非主分支 B 活跃会话直接发消息、收 SSE、注 HANDOFF、暂停与恢复
    switched = client.post(
        base + "/write-branch",
        json={
            "operation_id": "back-main",
            "branch_id": task["main_branch_id"],
            "expected_write_version": 2,
            "conversation_mode": "use_existing",
        },
    )
    assert switched.status_code == 200, switched.text
    assert switched.json()["task"]["write_branch_id"] == task["main_branch_id"]

    # 1) 非主分支 B 活跃会话直接发消息，绑定到 branch_b["id"]
    msg_b = client.post(
        f"/api/conversations/{chat_b['id']}/messages",
        json={"request_key": "b-msg-1", "content": "评估 RFC-B 长期 ROI"},
    )
    assert msg_b.status_code == 202, msg_b.text
    run_b_id = msg_b.json()["id"]
    with services.sessions() as session:
        run_b = session.get(Run, run_b_id)
        assert active_binding(session, run_b.input_data["research"]).id == branch_b["id"]

    # 2) 非主分支 B 收到 HANDOFF.md（前 2 轮）且第 3 轮停止注入
    provider = BriefReader()
    services.gateway.enabled, services.gateway.client = True, provider
    try:
        res1 = execute_run(run_b_id, 1, services=services, checkpointer=InMemorySaver())
        assert res1["status"] == "completed", res1["outcome"]
        run_b2 = submit(client, chat_b["id"], key="b-msg-2")
        res2 = execute_run(run_b2["id"], run_b2["generation"], services=services, checkpointer=InMemorySaver())
        assert res2["status"] == "completed", res2["outcome"]
        run_b3 = submit(client, chat_b["id"], key="b-msg-3")
        res3 = execute_run(run_b3["id"], run_b3["generation"], services=services, checkpointer=InMemorySaver())
        assert res3["status"] == "completed", res3["outcome"]
    finally:
        services.gateway.enabled = False

    bgs = [
        next(data["research"] for m in req if (data := background_data(m)))
        for req in provider.requests
    ]
    assert bgs[0]["branch_id"] == branch_b["id"]
    assert bgs[0].get("handoff_md")
    assert bgs[1].get("handoff_md")
    assert "handoff_md" not in bgs[2]

    # 3) 非主分支修订通过 notify_revision 精准推送 research_state_changed 到 chat_b，不误推 main_chat
    current_b = client.get(base, params={"branch_id": branch_b["id"]}).json()
    edited_docs = client.post(
        base + "/docs",
        json={
            "operation_id": "edit-b-docs",
            "branch_id": branch_b["id"],
            "expected_control_version": current_b["control_version"],
            "expected_revision_id": current_b["head"]["id"],
            "handoff_md": "# 分支 B 交接更新",
        },
    )
    assert edited_docs.status_code == 200, edited_docs.text
    with services.sessions() as session:
        b_events = list(
            session.scalars(
                select(ConversationEvent).where(
                    ConversationEvent.conversation_id == chat_b["id"],
                    ConversationEvent.kind == "research_state_changed",
                )
            )
        )
        assert any(ev.data.get("branch_id") == branch_b["id"] and ev.data.get("revision_id") == edited_docs.json()["head"]["id"] for ev in b_events)

    # 4) 非主分支暂停与集体恢复 / 单 Run 引导恢复闭环
    run_b_pause = submit(client, chat_b["id"], key="b-pause-1")
    cur = client.get(base).json()
    paused = client.post(
        base + "/control",
        json={"operation_id": "pause-all", "expected_control_version": cur["control_version"], "action": "pause"},
    )
    assert paused.status_code == 200, paused.text
    assert services.jobs.get_run(run_b_pause["id"])["status"] == "paused"
    # 4a) 集体恢复恢复非主分支暂停 Run
    resumed = client.post(
        base + "/control",
        json={"operation_id": "resume-all", "expected_control_version": paused.json()["control_version"], "action": "resume"},
    )
    assert resumed.status_code == 200, resumed.text
    assert services.jobs.get_run(run_b_pause["id"])["status"] == "queued"

    # 4b) 再次暂停后，在非主分支 B 上执行单 Run 引导恢复（on_guided_resume）
    paused2 = client.post(
        base + "/control",
        json={"operation_id": "pause-all-2", "expected_control_version": resumed.json()["control_version"], "action": "pause"},
    )
    assert paused2.status_code == 200, paused2.text
    assert services.jobs.get_run(run_b_pause["id"])["status"] == "paused"
    guided = client.post(
        f"/api/runs/{run_b_pause['id']}/resume",
        json={},
    )
    assert guided.status_code == 202, guided.text
    assert services.jobs.get_run(run_b_pause["id"])["status"] == "queued"
    assert client.get(base).json()["status"] == "open"
    services.jobs.cancel(run_b_pause["id"])

    # 5) 逆向边界：pending_delivery_id 返 409 delivery_finalizing；归档返 409 branch_archived
    with services.sessions.begin() as session:
        br = session.get(ResearchBranch, branch_b["id"])
        session.add(
            ResearchDelivery(
                id="deliv-fin-b",
                branch_id=br.id,
                source_revision_id=br.head_revision_id,
                submit_run_id=run_b_id,
                content={"title": "收尾中"},
            )
        )
        session.flush()
        br.pending_delivery_id = "deliv-fin-b"
    fin_resp = client.post(
        f"/api/conversations/{chat_b['id']}/messages",
        json={"request_key": "b-blocked-fin", "content": "收尾中尝试发送"},
    )
    assert fin_resp.status_code == 409 and fin_resp.json()["code"] == "delivery_finalizing"

    with services.sessions.begin() as session:
        br = session.get(ResearchBranch, branch_b["id"])
        br.pending_delivery_id = None
        session.delete(session.get(ResearchDelivery, "deliv-fin-b"))
    cur_b2 = client.get(base, params={"branch_id": branch_b["id"]}).json()
    archived = client.post(
        f"{base}/branches/{branch_b['id']}/archive",
        json={"operation_id": "arch-b", "expected_revision_id": cur_b2["head"]["id"]},
    )
    assert archived.status_code == 200, archived.text
    arch_resp = client.post(
        f"/api/conversations/{chat_b['id']}/messages",
        json={"request_key": "b-blocked-arch", "content": "归档后尝试发送"},
    )
    assert arch_resp.status_code == 409 and arch_resp.json()["code"] == "branch_archived"

    # 6) 关闭任务后 main_chat 退回普通聊天，不抛 409
    cur_main = client.get(base).json()
    closed = client.post(
        base + "/control",
        json={"operation_id": "close-task", "expected_control_version": cur_main["control_version"], "action": "cancel"},
    )
    assert closed.status_code == 200
    after_close = client.post(
        f"/api/conversations/{main_chat['id']}/messages",
        json={"request_key": "main-after-close", "content": "任务关闭后继续普通对话"},
    )
    assert after_close.status_code == 202, after_close.text
    services.jobs.cancel(after_close.json()["id"])


def test_b2_non_main_branch_delivery_routing_and_acceptance_cycle(client, services):
    from knowledgeops_agent.persistence.models import ChatMessage, Run
    from knowledgeops_agent.research import deliveries

    main_chat, task, base = _start_task(client)
    main_branch_url = f"{base}/branches/{task['main_branch_id']}"
    c1 = _commit_branch(client, main_branch_url, "b2-c1", "基线")
    branch_b = client.post(
        f"{base}/commits/{c1['id']}/fork",
        json={"operation_id": "b2-fork", "name": "实验路线 B", "conversation_mode": "clean"},
    ).json()
    chat_b = branch_b["conversation"]

    # 切回 main 作为 writing_branch，使分支 B 成为非主分支
    assert client.post(
        base + "/write-branch",
        json={
            "operation_id": "b2-main",
            "branch_id": task["main_branch_id"],
            "expected_write_version": 2,
            "conversation_mode": "use_existing",
        },
    ).status_code == 200

    # 在非主分支 B 上发起运行并提交交付
    run_b = submit(client, chat_b["id"], key="b2-submit-run")
    assert services.jobs.claim("b2-worker", run_id=run_b["id"], generation=run_b["generation"])
    submitted = deliveries.submit(
        services.jobs,
        run_b["id"],
        "b2-worker",
        "call-deliv-b",
        {
            "title": "RFC-B 异步方案阶段成果",
            "diagnosis": "峰值超 2800 QPS 时进入正收益区间",
            "recommendations": "双 11 后灰度接入新商户",
            "limitations": "离线样本无压测实测数据",
            "evidence_ids": [],
        },
    )
    delivery_id = submitted["delivery_id"]

    # 排空交付：先把 submit_run 置为非 OPEN（模拟 turn 结束前调用 advance）
    with services.sessions.begin() as session:
        run_row = session.get(Run, run_b["id"])
        run_row.status = "completed"
        row = session.get(deliveries.ResearchDelivery, delivery_id)
        deliveries.advance(session, services.jobs, row)

    # 1) 交付消息精准写入 chat_b（submit_run.conversation_id），绝不串流到 main_chat
    with services.sessions() as session:
        msg = session.get(ChatMessage, delivery_id)
        assert msg is not None
        assert msg.conversation_id == chat_b["id"]
        assert msg.conversation_id != main_chat["id"]

    # 2) 任务进入 awaiting_acceptance，控制版本递增
    after_adv = client.get(base).json()
    assert after_adv["status"] == "awaiting_acceptance"

    # 3) 退回修改 -> 任务恢复 open（无死锁）
    rev = client.post(
        f"{base}/deliveries/{delivery_id}/review",
        json={
            "operation_id": "b2-req-changes",
            "expected_control_version": after_adv["control_version"],
            "source_revision_id": submitted["source_revision_id"],
            "action": "request_changes",
            "reason": "补充回滚耗时估算",
        },
    )
    assert rev.status_code == 200, rev.text
    assert rev.json()["task"]["status"] == "open"
    assert rev.json()["delivery"]["status"] == "changes_requested"

    # 4) 再次在分支 B 提交交付并验收通过 -> 任务推进 completed，且备注写入里程碑提交说明
    run_b2 = submit(client, chat_b["id"], key="b2-submit-run-2")
    assert services.jobs.claim("b2-worker-2", run_id=run_b2["id"], generation=run_b2["generation"])
    sub2 = deliveries.submit(
        services.jobs,
        run_b2["id"],
        "b2-worker-2",
        "call-deliv-b2",
        {
            "title": "RFC-B 终版评审",
            "diagnosis": "已补回滚耗时估算",
            "recommendations": "分两阶段落地",
            "limitations": "离线校验",
            "evidence_ids": [],
        },
    )
    with services.sessions.begin() as session:
        session.get(Run, run_b2["id"]).status = "completed"
        deliveries.advance(session, services.jobs, session.get(deliveries.ResearchDelivery, sub2["delivery_id"]))
    awaiting2 = client.get(base).json()
    assert awaiting2["status"] == "awaiting_acceptance"
    accepted = client.post(
        f"{base}/deliveries/{sub2['delivery_id']}/review",
        json={
            "operation_id": "b2-accept",
            "expected_control_version": awaiting2["control_version"],
            "source_revision_id": sub2["source_revision_id"],
            "action": "accept",
            "reason": "RFC-B 方案已通过架构评审",
        },
    )
    assert accepted.status_code == 200, accepted.text
    assert accepted.json()["task"]["status"] == "completed"
    milestone = client.get(f"{base}/branches/{branch_b['id']}/commits/{accepted.json()['acceptance_commit_id']}").json()
    assert "RFC-B 方案已通过架构评审" in milestone["message"]


def test_b3_multibranch_5tab_read_write_api_and_branch_rename(client, services):
    from knowledgeops_agent.persistence.models import ResearchExperiment

    src = client.post("/api/sources/text", json={"title": "压测报告", "content": "3500 QPS 报告"}).json()
    _, task, base = _start_task(client, materials=[src["id"]])
    main_id = task["main_branch_id"]
    c1 = _commit_branch(client, f"{base}/branches/{main_id}", "b3-c1", "基线")
    fork = client.post(
        f"{base}/commits/{c1['id']}/fork",
        json={"operation_id": "b3-fork", "name": "并行探索", "conversation_mode": "none"},
    ).json()
    branch_b_id = fork["id"]

    # 1) GET /api/research-tasks/{id}?branch_id=... 保留 write_branch_name 并返回 viewed_branch_*
    view_b = client.get(base, params={"branch_id": branch_b_id})
    assert view_b.status_code == 200, view_b.text
    vb = view_b.json()
    assert vb["write_branch_id"] == main_id and vb["write_branch_name"] == "main"
    assert vb["viewed_branch_id"] == branch_b_id
    assert vb["viewed_branch_name"] == "并行探索"
    assert vb["viewed_branch_archived"] is False
    assert vb["head"]["branch_id"] == branch_b_id
    assert client.get(base, params={"branch_id": "nonexistent-branch"}).status_code == 404

    # 2) 非写作分支支持写入 /docs /materials /map /focus，且不污染 main
    edit_docs = client.post(
        base + "/docs",
        json={
            "operation_id": "b3-docs-b",
            "branch_id": branch_b_id,
            "expected_control_version": vb["control_version"],
            "expected_revision_id": vb["head"]["id"],
            "research_rules_md": "# 分支 B 专属守则",
        },
    )
    assert edit_docs.status_code == 200, edit_docs.text
    assert edit_docs.json()["head"]["branch_id"] == branch_b_id
    vb = client.get(base, params={"branch_id": branch_b_id}).json()
    assert vb["workbench"]["documents"]["research_rules_md"] == "# 分支 B 专属守则"
    assert client.get(base).json()["workbench"]["documents"]["research_rules_md"] != "# 分支 B 专属守则"

    edit_mat = client.post(
        base + "/materials",
        json={
            "operation_id": "b3-mat-b",
            "branch_id": branch_b_id,
            "expected_control_version": vb["control_version"],
            "expected_revision_id": vb["head"]["id"],
            "source_version_id": src["version_id"],
            "category": "experiment",
            "note": "分支 B 压测数据",
        },
    )
    assert edit_mat.status_code == 200, edit_mat.text
    vb = client.get(base, params={"branch_id": branch_b_id}).json()

    edit_map = client.post(
        base + "/map",
        json={
            "operation_id": "b3-map-b",
            "branch_id": branch_b_id,
            "expected_control_version": vb["control_version"],
            "expected_revision_id": vb["head"]["id"],
            "operation": {"action": "save", "node": {"question": "分支 B 专属议题？"}},
        },
    )
    assert edit_map.status_code == 200, edit_map.text
    assert len(client.get(base + "/map", params={"branch_id": branch_b_id}).json()["nodes"]) == 1
    assert len(client.get(base + "/map", params={"branch_id": main_id}).json()["nodes"]) == 0
    assert client.get(base + "/map/evidence", params={"branch_id": branch_b_id}).status_code == 200
    assert client.get(base + "/deliveries", params={"branch_id": branch_b_id}).json()["items"] == []
    assert client.get(base + "/experiments", params={"branch_id": branch_b_id}).json()["items"] == []

    # 3) set_focus 支持 branch_id，且对旧客户端（不传 branch_id）幂等指纹完全兼容
    vb = client.get(base, params={"branch_id": branch_b_id}).json()
    focus_b = client.post(
        base + "/focus",
        json={
            "operation_id": "b3-focus-b",
            "branch_id": branch_b_id,
            "expected_control_version": vb["control_version"],
            "expected_revision_id": vb["head"]["id"],
            "phase": "investigation",
            "pinned": True,
        },
    )
    assert focus_b.status_code == 200, focus_b.text
    assert focus_b.json()["head"]["state"]["phase"] == "investigation"

    # 旧客户端 branch_id 省略与显式 None 共享同一 OperationReceipt
    vm = client.get(base).json()
    focus_legacy_req = {
        "operation_id": "b3-focus-legacy",
        "expected_control_version": vm["control_version"],
        "expected_revision_id": vm["head"]["id"],
        "phase": "validation",
        "pinned": False,
    }
    first_focus = client.post(base + "/focus", json=focus_legacy_req)
    assert first_focus.status_code == 200, first_focus.text
    replay_focus = client.post(base + "/focus", json={**focus_legacy_req, "branch_id": None})
    assert replay_focus.status_code == 200 and replay_focus.json() == first_focus.json()

    # 4) 非写作分支实验 POST /experiments/{attempt_id} 按 row.branch_id 定位
    vb = client.get(base, params={"branch_id": branch_b_id}).json()
    with services.sessions.begin() as session:
        session.add(
            ResearchExperiment(
                id="exp-on-b",
                branch_id=branch_b_id,
                source_revision_id=vb["head"]["id"],
                source_control_version=vb["control_version"],
                propose_run_id="run-exp-b",
                specification={
                    "question": "分支 B 实验",
                    "hypothesis": "验证排序",
                    "evidence_ids": [],
                    "image": "img",
                    "script_sha256": "0" * 64,
                    "input_sha256": "0" * 64,
                    "timeout_seconds": 30,
                    "input": {"cases": []},
                },
                status="awaiting_approval",
            )
        )
    exp_list_b = client.get(base + "/experiments", params={"branch_id": branch_b_id}).json()
    assert [row["id"] for row in exp_list_b["items"]] == ["exp-on-b"]
    cancel_exp = client.post(
        f"{base}/experiments/exp-on-b",
        json={
            "operation_id": "cancel-exp-b",
            "expected_control_version": vb["control_version"],
            "expected_revision_id": vb["head"]["id"],
            "action": "cancel",
        },
    )
    assert cancel_exp.status_code == 200, cancel_exp.text
    assert cancel_exp.json()["status"] == "cancelled"

    # 5) 分支重命名 PATCH /branches/{branch_id}（不递增 control_version，禁改 main/归档/重名/非 open）
    cv_before = client.get(base).json()["control_version"]
    renamed = client.patch(
        f"{base}/branches/{branch_b_id}",
        json={"operation_id": "ren-1", "name": "RFC-B 深度压测"},
    )
    assert renamed.status_code == 200, renamed.text
    assert renamed.json()["name"] == "RFC-B 深度压测"
    assert client.patch(
        f"{base}/branches/{branch_b_id}",
        json={"operation_id": "ren-1", "name": "RFC-B 深度压测"},
    ).json() == renamed.json()
    assert client.get(base).json()["control_version"] == cv_before

    # main 不可改名
    ren_main = client.patch(
        f"{base}/branches/{main_id}",
        json={"operation_id": "ren-main", "name": "other"},
    )
    assert ren_main.status_code == 409 and ren_main.json()["code"] == "main_branch_rename_forbidden"

    # 同名冲突
    ren_dup = client.patch(
        f"{base}/branches/{branch_b_id}",
        json={"operation_id": "ren-dup", "name": "main"},
    )
    assert ren_dup.status_code == 409 and ren_dup.json()["code"] == "branch_name_conflict"

    # 归档后不可重命名，也不可 set_focus
    vb = client.get(base, params={"branch_id": branch_b_id}).json()
    assert client.post(
        f"{base}/branches/{branch_b_id}/archive",
        json={"operation_id": "arch-b3", "expected_revision_id": vb["head"]["id"]},
    ).status_code == 200
    ren_arch = client.patch(
        f"{base}/branches/{branch_b_id}",
        json={"operation_id": "ren-arch", "name": "改名归档"},
    )
    assert ren_arch.status_code == 409 and ren_arch.json()["code"] == "branch_archived"
    focus_arch = client.post(
        base + "/focus",
        json={
            "operation_id": "focus-arch",
            "branch_id": branch_b_id,
            "expected_control_version": vb["control_version"],
            "expected_revision_id": vb["head"]["id"],
            "phase": "validation",
            "pinned": False,
        },
    )
    assert focus_arch.status_code == 409 and focus_arch.json()["code"] == "branch_archived"


def test_b4_handoff_md_deterministic_sync_and_guards(client, services):
    from fixtures.research_revisions import append_legacy_brief

    from knowledgeops_agent.persistence.models import ResearchBranch, ResearchRevision, ResearchTask
    from knowledgeops_agent.research import deliveries
    from knowledgeops_agent.research.docs import AUTO_SYNC_END, AUTO_SYNC_START, sync_handoff_md

    chat, task, base = _start_task(client, goal="验证 HANDOFF 确定性同步")
    main_id = task["main_branch_id"]
    main_url = f"{base}/branches/{main_id}"

    # 1) 历史无锚点自定义正文必须 100% 保留在 <!-- AUTO-SYNC:END --> 之后，且 <= 8000 字仅裁受管区
    manual_note = "人工保留隐性上下文：所有索引必须 CONCURRENTLY 在线创建。"
    long_dead_ends = "踩坑记录：" + ("连接池不足引发超时。" * 600)  # ~6000 chars -> 压测 8000 预算裁剪
    task = update_node(client, task, "b4-n1", {"question": "连接池容量如何核算？", "ruled_out": "排除盲目切渠道"}).json()["task"]
    task = append_legacy_brief(services, task, {"key_decisions": "短期采纳 RFC-A", "dead_ends": long_dead_ends[:3900]})
    task = client.get(base).json()
    edited = client.post(
        base + "/docs",
        json={
            "operation_id": "b4-manual",
            "expected_control_version": task["control_version"],
            "expected_revision_id": task["head"]["id"],
            "handoff_md": manual_note + "\n" + ("人工备注详情。" * 400),
        },
    )
    assert edited.status_code == 200, edited.text

    with services.sessions() as session:
        t_row = session.get(ResearchTask, task["id"])
        b_row = session.get(ResearchBranch, main_id)
        h_row = session.get(ResearchRevision, b_row.head_revision_id)
        synced = sync_handoff_md(session, t_row, b_row, h_row.state)
    assert len(synced) <= 8000
    assert AUTO_SYNC_START in synced and AUTO_SYNC_END in synced
    assert manual_note in synced.split(AUTO_SYNC_END, 1)[1]
    assert "连接池容量如何核算？" in synced.split(AUTO_SYNC_END, 1)[0]
    assert "排除盲目切渠道" in synced.split(AUTO_SYNC_END, 1)[0]

    # 2) 提交（Commit）时自动同步受管区；提交后工作区干净，历史无锚点干净分支不造假变更
    committed = _commit_branch(client, main_url, "b4-commit-1", "提交并同步 HANDOFF")
    committed_handoff = committed["snapshot"]["revision"]["state"]["handoff_md"]
    assert AUTO_SYNC_START in committed_handoff and AUTO_SYNC_END in committed_handoff
    assert manual_note in committed_handoff.split(AUTO_SYNC_END, 1)[1]
    clean_preview = client.get(main_url + "/commit-preview").json()
    assert clean_preview["has_changes"] is False

    # 2b) 历史干净分支（仅缺少锚点）绝不制造假变更；单锚点/反序锚点/空白 conclusion 不崩溃；待审批实验跳过 HANDOFF 自动同步
    with services.sessions.begin() as session:
        rev_c = session.get(ResearchRevision, committed["revision_id"])
        # 模拟历史上无锚点的已提交版本：preview 仍必须 has_changes=False
        legacy_state = {**rev_c.state, "handoff_md": f"历史无锚点人工交接\n{manual_note}"}
        rev_c.state = legacy_state
    assert client.get(main_url + "/commit-preview").json()["has_changes"] is False

    from knowledgeops_agent.persistence.models import ResearchExperiment
    from knowledgeops_agent.research.docs import can_auto_sync_handoff

    with services.sessions() as session:
        t_row = session.get(ResearchTask, task["id"])
        b_row = session.get(ResearchBranch, main_id)
        h_row = session.get(ResearchRevision, b_row.head_revision_id)
        # 单锚点与反序锚点均不丢失人工正文；空白 conclusion 不触发 IndexError
        malformed_single = f"前缀说明\n{AUTO_SYNC_START}\n{manual_note}"
        synced_single = sync_handoff_md(session, t_row, b_row, {**h_row.state, "handoff_md": malformed_single})
        assert manual_note in synced_single and len(synced_single) <= 8000
        malformed_rev = f"{AUTO_SYNC_END}\n{manual_note}\n{AUTO_SYNC_START}"
        synced_rev = sync_handoff_md(session, t_row, b_row, {**h_row.state, "handoff_md": malformed_rev})
        assert manual_note in synced_rev and len(synced_rev) <= 8000
        from knowledgeops_agent.research.docs import _render_auto_sync_block
        rendered_blank = _render_auto_sync_block("exploration", {"goal": "g"}, {"n1": {"id": "n1", "question": "空白结论", "status": "resolved", "conclusion": "   \n  "}})
        assert "空白结论" in rendered_blank

    # 挂载待审批实验到当前 head：can_auto_sync_handoff 必须返回 False 避免破坏审批基线
    with services.sessions.begin() as session:
        t_row = session.get(ResearchTask, task["id"])
        b_row = session.get(ResearchBranch, main_id)
        h_row = session.get(ResearchRevision, b_row.head_revision_id)
        exp_row = ResearchExperiment(
            id="exp-b4-guard",
            branch_id=b_row.id,
            source_revision_id=h_row.id,
            source_control_version=t_row.control_version,
            propose_run_id="b4-exp-guard-run",
            specification={"question": "待审批实验守卫校验"},
            status="awaiting_approval",
        )
        session.add(exp_row)
        session.flush()
        assert can_auto_sync_handoff(session, t_row, b_row, h_row) is False
        session.delete(exp_row)

    # 3) 放弃并新开干净会话前自动同步 HANDOFF.md 并刷新 head
    task = append_legacy_brief(services, client.get(base).json(), {"next_action": "执行阶段 1 压测回归"})
    bound = client.post(
        base + "/conversation/bind",
        json={"operation_id": "b4-clean-conv", "expected_control_version": client.get(base).json()["control_version"], "mode": "new"},
    )
    assert bound.status_code == 200, bound.text
    after_bind = client.get(base).json()
    assert "执行阶段 1 压测回归" in after_bind["head"]["state"]["handoff_md"]
    assert manual_note in after_bind["head"]["state"]["handoff_md"].split(AUTO_SYNC_END, 1)[1]

    # 4) 交付时直接在 delivery_prepared 修订合入最新 HANDOFF.md（零额外修订）
    new_conv_id = bound.json()["conversation"]["id"]
    append_legacy_brief(services, after_bind, {"blockers": "待确认灰度流量比例"})
    run = submit(client, new_conv_id, key="b4-deliv-run")
    assert services.jobs.claim("b4-w", run_id=run["id"], generation=run["generation"])
    sub = deliveries.submit(
        services.jobs,
        run["id"],
        "b4-w",
        "b4-deliv-call",
        {
            "title": "交付同步验证",
            "diagnosis": "核心诊断",
            "recommendations": "核心建议",
            "limitations": "离线测试",
            "evidence_ids": [],
        },
    )
    with services.sessions() as session:
        rev_row = session.get(ResearchRevision, sub["source_revision_id"])
        assert rev_row.origin == "delivery_prepared"
        assert "待确认灰度流量比例" in rev_row.state["handoff_md"]
        assert manual_note in rev_row.state["handoff_md"].split(AUTO_SYNC_END, 1)[1]
    services.jobs.cancel(run["id"])


def test_b5_sidebar_visibility_preference_inheritance_and_deletion_guard(client, services):
    from knowledgeops_agent.persistence.models import Conversation, ResearchExperiment

    # 创建知识集并在初始会话挂载后跑一轮，验证新开干净会话与分叉会话自动继承偏好且 0 消息即刻在侧栏可见
    col_valid = client.post("/api/retrieval/collections", json={"name": "专题有效集"}).json()
    col_stale = client.post("/api/retrieval/collections", json={"name": "待删失效集"}).json()
    chat = client.post("/api/conversations", json={"title": "初始研发会话"}).json()
    # 修改 runtime_settings 权限模式以验证 create_clean 继承 runtime_settings
    snap0 = client.get(f"/api/conversations/{chat['id']}/snapshot").json()
    patched_rt = client.patch(
        f"/api/conversations/{chat['id']}/runtime-settings",
        json={"expected_revision": snap0["conversation"]["runtime_revision"], "permission_mode": "auto_review"},
    )
    assert patched_rt.status_code == 200, patched_rt.text

    first_run = client.post(
        f"/api/conversations/{chat['id']}/messages",
        json={
            "request_key": "b5-seed-prefs",
            "content": "挂载两个知识集",
            "rag_scope": "collections",
            "collection_ids": [col_valid["id"], col_stale["id"]],
            "knowledge_mode": True,
        },
    )
    assert first_run.status_code == 202, first_run.text
    services.jobs.cancel(first_run.json()["id"])

    # 删除其中一个知识集，验证继承时自动剔除失效 ID
    del_col = client.delete(
        f"/api/retrieval/collections/{col_stale['id']}", params={"expected_revision": col_stale["revision"]}
    )
    assert del_col.status_code == 200, del_col.text

    _, task, base = _start_task(client, chat=chat)
    c1 = _commit_branch(client, f"{base}/branches/{task['main_branch_id']}", "b5-c1", "基线")
    fork = client.post(
        f"{base}/commits/{c1['id']}/fork",
        json={"operation_id": "b5-fork-clean", "name": "干净分支", "conversation_mode": "clean"},
    )
    assert fork.status_code == 201, fork.text
    clean_conv_id = fork.json()["conversation"]["id"]

    # 1) 0 条消息的活跃研发会话立刻出现在侧栏目录，且具备 activity_at 与继承的 runtime_settings
    directory = client.get("/api/conversations").json()
    items = directory["items"] if isinstance(directory, dict) else directory
    assert any(item["id"] == clean_conv_id for item in items)
    with services.sessions() as session:
        clean_row = session.get(Conversation, clean_conv_id)
        assert clean_row.activity_at is not None
        assert clean_row.runtime_settings.get("permission_mode") == "auto_review"

    # 2) /snapshot 自动继承知识集挂载（过滤失效集）
    snap_clean = client.get(f"/api/conversations/{clean_conv_id}/snapshot").json()
    prefs = snap_clean["last_run_preferences"]
    assert prefs is not None
    assert prefs["rag_scope"] == "collections"
    assert prefs["collection_ids"] == [col_valid["id"]]
    assert prefs["stale_collection_ids"] == [col_stale["id"]]
    assert prefs["knowledge_mode"] is True

    # 2b) 普通分叉会话（forked_from_conversation_id）也继承偏好，且 trial_case 隔离绝不跨界继承
    forked_conv = client.post(
        f"/api/conversations/{chat['id']}/fork",
        json={"request_key": "b5-fork-conv", "title": "普通分叉会话"},
    )
    assert forked_conv.status_code == 201, forked_conv.text
    snap_fork = client.get(f"/api/conversations/{forked_conv.json()['id']}/snapshot").json()
    assert snap_fork["last_run_preferences"]["collection_ids"] == [col_valid["id"]]
    # 模拟 trial_case 不一致的伪来源：不得继承正式会话偏好
    with services.sessions.begin() as session:
        from knowledgeops_agent.persistence.models import new_id
        trial_c = Conversation(id=new_id(), title="隔离试用", trial_case="operations-pilot-v1", forked_from_conversation_id=chat["id"])
        session.add(trial_c)
        session.flush()
        trial_cid = trial_c.id
    assert client.get(f"/api/conversations/{trial_cid}/snapshot").json()["last_run_preferences"] is None

    # 3) 切回 main，在非主分支「干净分支」登记在途实验，删除 clean_conv_id 必须被硬阻断且计入 research_tasks
    assert client.post(
        base + "/write-branch",
        json={
            "operation_id": "b5-back-main",
            "branch_id": task["main_branch_id"],
            "expected_write_version": 2,
            "conversation_mode": "use_existing",
        },
    ).status_code == 200
    with services.sessions.begin() as session:
        session.add(
            ResearchExperiment(
                id="b5-inflight-exp",
                branch_id=fork.json()["id"],
                source_revision_id=fork.json()["head"]["id"],
                source_control_version=task["control_version"],
                propose_run_id="b5-exp-run",
                specification={"question": "在途实验"},
                status="running",
            )
        )
    del_preview = client.get(f"/api/conversations/{clean_conv_id}/deletion-preview").json()
    assert del_preview["eligible"] is False
    assert del_preview["counts"]["research_tasks"] >= 1
    assert any(b.startswith("research_experiment:b5-inflight-exp:running") for b in del_preview["blockers"])


def test_b6_memory_trash_restore_purge_empty_and_30d_auto_cleanup(client, services):
    from knowledgeops_agent.persistence.models import (
        EvolutionChange,
        MemoryEvidence,
        MemorySearchChunk,
        Preference,
        PreferenceRevision,
        utcnow,
    )

    m1 = client.post("/api/memories", json={"content": "回复保持精炼并附定量依据", "scope": "global"}).json()
    m2 = client.post("/api/memories", json={"content": "旧缓存策略备忘", "scope": "global"}).json()
    m_locked = client.post(
        "/api/memories", json={"content": "受保护锁定记忆", "scope": "global", "protection_level": "locked"}
    ).json()

    # 移入回收站 -> 写入 trashed_at，列表返出 trashed_at
    del1 = client.patch(f"/api/memories/{m1['id']}", json={"expected_revision": m1["revision"], "status": "deleted"})
    assert del1.status_code == 200, del1.text
    assert del1.json()["trashed_at"] is not None
    listed = client.get("/api/memories", params={"include_deleted": True}).json()
    found1 = next(row for row in listed if row["id"] == m1["id"])
    assert found1["trashed_at"] is not None

    # 1) 恢复为有效：清 trashed_at，递增修订，重建检索分块
    restored = client.post(f"/api/memories/{m1['id']}/restore", json={"expected_revision": del1.json()["revision"]})
    assert restored.status_code == 200, restored.text
    assert restored.json()["status"] == "active"
    assert restored.json()["trashed_at"] is None
    assert any(r["id"] == m1["id"] for r in client.get("/api/memories/search", params={"query": "定量依据"}).json())

    # 2) 物理彻底删除：先置关联 pending_review 变更为 superseded，按 4 表外键序清除
    # 让 m1 取代 m2 后把 m2 删入回收站，再测试物理删 m2 时 m1.supersedes_id 置空不报 FK 错
    with services.sessions.begin() as session:
        session.get(Preference, m1["id"]).supersedes_id = m2["id"]
        session.add(
            EvolutionChange(
                id="ch-pending-m2",
                target_kind="memory",
                target_id=m2["id"],
                action="update",
                review_state="pending_review",
                idempotency_key="k-pending-m2",
                proposal_payload={"content": "更新 m2"},
            )
        )
        session.add(
            EvolutionChange(
                id="ch-merge-m2",
                target_kind="memory",
                target_id=f"{m1['id']}/{m2['id']}",
                action="merge",
                review_state="pending_review",
                idempotency_key="k-merge-m2",
                proposal_payload={"revisions": {m1["id"]: 1, m2["id"]: 1}},
            )
        )
    # 活跃记忆不可直接 purge（409）
    assert client.delete(f"/api/memories/{m2['id']}/purge").status_code == 409
    del2 = client.patch(f"/api/memories/{m2['id']}", json={"expected_revision": m2["revision"], "status": "deleted"})
    assert del2.status_code == 200
    purged = client.delete(f"/api/memories/{m2['id']}/purge", params={"expected_revision": del2.json()["revision"]})
    assert purged.status_code == 200 and purged.json()["purged"] is True
    with services.sessions() as session:
        assert session.get(Preference, m2["id"]) is None
        assert not list(session.scalars(select(PreferenceRevision).where(PreferenceRevision.preference_id == m2["id"])))
        assert not list(session.scalars(select(MemoryEvidence).where(MemoryEvidence.preference_id == m2["id"])))
        assert not list(session.scalars(select(MemorySearchChunk).where(MemorySearchChunk.preference_id == m2["id"])))
        assert session.get(Preference, m1["id"]).supersedes_id is None
        for ch_id in ("ch-pending-m2", "ch-merge-m2"):
            ch = session.get(EvolutionChange, ch_id)
            assert ch.review_state == "superseded" and ch.resolved_at is not None and ch.proposal_payload == {}

    # 3) 30 天自动清理与一键清空（跳过 locked）
    m_old = client.post("/api/memories", json={"content": "35 天前废记忆", "scope": "global"}).json()
    m_new = client.post("/api/memories", json={"content": "今天刚删记忆", "scope": "global"}).json()
    assert client.patch(f"/api/memories/{m_old['id']}", json={"expected_revision": m_old["revision"], "status": "deleted"}).status_code == 200
    assert client.patch(f"/api/memories/{m_new['id']}", json={"expected_revision": m_new["revision"], "status": "deleted"}).status_code == 200
    with services.sessions.begin() as session:
        old_row = session.get(Preference, m_old["id"])
        old_row.source = {**(old_row.source or {}), "trashed_at": (utcnow() - timedelta(days=35)).isoformat()}
        # 模拟历史上存在的 locked+deleted 行，确保被保护不被清空
        locked_row = session.get(Preference, m_locked["id"])
        locked_row.status = "deleted"
        locked_row.source = {**(locked_row.source or {}), "trashed_at": (utcnow() - timedelta(days=40)).isoformat()}

    # 3a) LifecycleMaintenance.tick() 仅清满 30 天且非 locked
    services.lifecycle.memory_trash_scan_after = None
    tick_res = services.lifecycle.tick()
    assert tick_res["memory_trash"]["purged"] == 1
    with services.sessions() as session:
        assert session.get(Preference, m_old["id"]) is None
        assert session.get(Preference, m_new["id"]) is not None
        assert session.get(Preference, m_locked["id"]) is not None

    # 3b) 一键清空 dry_run + 实际执行（跳过 locked，返回 deleted 与 skipped_locked）
    dry = client.post("/api/memories/trash/empty", json={"dry_run": True}).json()
    assert dry == {"matched": 1, "purged": 0, "deleted": 0, "skipped_locked": 1}
    emptied = client.post("/api/memories/trash/empty", json={"dry_run": False}).json()
    assert emptied == {"matched": 1, "purged": 1, "deleted": 1, "skipped_locked": 1}
    with services.sessions() as session:
        assert session.get(Preference, m_new["id"]) is None
        assert session.get(Preference, m_locked["id"]) is not None


def test_b7_evolution_cascade_delete_and_orphan_changes_cleanup(client, services):
    from knowledgeops_agent.persistence.models import EvolutionChange, EvolutionJob, Run, utcnow

    mem = client.post("/api/memories", json={"content": "用于回滚检测的记忆", "scope": "global"}).json()
    now = utcnow()
    with services.sessions.begin() as session:
        run_fin = Run(id="evo-fin-run", root_id="evo-fin-run", checkpoint_id="evo-fin-run", kind="evolution_review",
                      origin="system", status="completed", task="复盘", budgets={}, created_at=now, finished_at=now)
        run_live = Run(id="evo-live-run", root_id="evo-live-run", checkpoint_id="evo-live-run", kind="evolution_review",
                       origin="system", status="running", task="运行中复盘", budgets={}, created_at=now)
        session.add_all([run_fin, run_live])
        session.flush()
        job_fin = EvolutionJob(id="job-fin", run_id=run_fin.id, job_type="memory_review", trigger_kind="manual",
                               status="completed", created_at=now, updated_at=now, finished_at=now)
        job_live = EvolutionJob(id="job-live", run_id=run_live.id, job_type="memory_review", trigger_kind="manual",
                                status="running", created_at=now, updated_at=now)
        session.add_all([job_fin, job_live])
        session.flush()
        session.add_all([
            EvolutionChange(id="ch-rej-job", job_id="job-fin", target_kind="memory", target_id=mem["id"],
                            action="update", review_state="rejected", idempotency_key="k1"),
            EvolutionChange(id="ch-skip-job", job_id="job-fin", target_kind="memory", target_id=mem["id"],
                            action="update", review_state="skipped_conflict", idempotency_key="k2"),
            EvolutionChange(id="ch-app-job", job_id="job-fin", target_kind="memory", target_id=mem["id"],
                            action="create", review_state="applied", applied_revision=1, idempotency_key="k3"),
            EvolutionChange(id="ch-orphan-sup", job_id=None, target_kind="memory", target_id="gone",
                            action="update", review_state="superseded", idempotency_key="k4"),
            EvolutionChange(id="ch-orphan-pend", job_id=None, target_kind="memory", target_id=mem["id"],
                            action="update", review_state="pending_review", idempotency_key="k5"),
            EvolutionChange(id="ch-live-rej", job_id="job-live", target_kind="memory", target_id=mem["id"],
                            action="update", review_state="rejected", idempotency_key="k6"),
        ])

    # 1) 删除已完成复盘任务：级联删 rejected/skipped_conflict，保留 applied
    deleted_job = client.delete("/api/evolution/jobs/job-fin")
    assert deleted_job.status_code == 200, deleted_job.text
    with services.sessions() as session:
        assert session.get(EvolutionChange, "ch-rej-job") is None
        assert session.get(EvolutionChange, "ch-skip-job") is None
        app_ch = session.get(EvolutionChange, "ch-app-job")
        assert app_ch is not None and app_ch.job_id is None

    # 2) POST /api/evolution/changes/cleanup 清理 job_id IS NULL 孤儿，绝不碰 applied/pending_review/running-job
    dry = client.post("/api/evolution/changes/cleanup", json={"scope": "non_applied", "dry_run": True}).json()
    assert dry == {"matched": 1, "deleted": 0}
    cleaned = client.post("/api/evolution/changes/cleanup", json={"scope": "non_applied", "dry_run": False}).json()
    assert cleaned == {"matched": 1, "deleted": 1}
    with services.sessions() as session:
        assert session.get(EvolutionChange, "ch-orphan-sup") is None
        assert session.get(EvolutionChange, "ch-app-job") is not None
        assert session.get(EvolutionChange, "ch-orphan-pend") is not None
        assert session.get(EvolutionChange, "ch-live-rej") is not None

    # 3) 物理删除目标记忆后，/api/evolution/changes 标记 target_available = False
    del_m = client.patch(f"/api/memories/{mem['id']}", json={"expected_revision": mem["revision"], "status": "deleted"}).json()
    assert client.delete(f"/api/memories/{mem['id']}/purge", params={"expected_revision": del_m["revision"]}).status_code == 200
    changes = client.get("/api/evolution/changes").json()
    app_view = next(item for item in changes if item["id"] == "ch-app-job")
    assert app_view["target_available"] is False


def test_b8_research_duties_prompt_clarification_and_first_turn_pacing():
    from knowledgeops_agent.research.methods import RESEARCH_DUTIES

    assert "ask_clarification" in RESEARCH_DUTIES
    assert "submit_research_delivery" in RESEARCH_DUTIES
    assert "update_research_docs" in RESEARCH_DUTIES
    assert "HANDOFF.md" in RESEARCH_DUTIES
    assert "首轮" in RESEARCH_DUTIES


def test_deleted_conversation_removes_non_applied_and_exposes_applied_changes(client, services):
    """方案 A：删会话直接物理清除未生效/无效变更，已生效变更仅擦除原话隐私且在全局列表保持可见可回滚。"""
    from knowledgeops_agent.persistence.models import (
        Conversation,
        EvolutionChange,
        EvolutionJob,
        Run,
        utcnow,
    )

    mem = client.post("/api/memories", json={"content": "回答附真实基准数据", "scope": "global"}).json()
    chat = client.post("/api/conversations", json={"title": "待删除复盘来源会话"}).json()
    now = utcnow()
    with services.sessions.begin() as session:
        run = Run(
            id="evo-del-conv-run",
            root_id="evo-del-conv-run",
            checkpoint_id="evo-del-conv-run",
            conversation_id=chat["id"],
            kind="evolution_review",
            origin="system",
            status="completed",
            task="复盘",
            budgets={},
            created_at=now,
            finished_at=now,
        )
        session.add(run)
        session.flush()
        job = EvolutionJob(
            id="evo-del-conv-job",
            run_id=run.id,
            conversation_id=chat["id"],
            job_type="memory_review",
            trigger_kind="manual",
            status="completed",
            created_at=now,
            updated_at=now,
            finished_at=now,
        )
        session.add(job)
        session.flush()
        session.add_all([
            EvolutionChange(
                id="ch-del-app",
                job_id=job.id,
                conversation_id=chat["id"],
                target_kind="memory",
                target_id=mem["id"],
                action="create",
                review_state="applied",
                applied_revision=mem["revision"],
                diff_summary={"reason_code": "automatic_write", "reason": "保留的结构化改动说明"},
                evidence_refs={"quote": "绝不可泄露的私密聊天原话"},
                proposal_payload={"content": "敏感草稿"},
                idempotency_key="del-conv-k1",
            ),
            EvolutionChange(
                id="ch-del-pend",
                job_id=job.id,
                conversation_id=chat["id"],
                target_kind="memory",
                target_id=mem["id"],
                action="update",
                review_state="pending_review",
                idempotency_key="del-conv-k2",
            ),
            EvolutionChange(
                id="ch-del-rej",
                job_id=job.id,
                conversation_id=chat["id"],
                target_kind="memory",
                target_id=mem["id"],
                action="update",
                review_state="rejected",
                idempotency_key="del-conv-k3",
            ),
            EvolutionChange(
                id="ch-del-skip",
                job_id=job.id,
                conversation_id=chat["id"],
                target_kind="memory",
                target_id=mem["id"],
                action="update",
                review_state="skipped_conflict",
                idempotency_key="del-conv-k4",
            ),
            EvolutionChange(
                id="ch-del-sup",
                job_id=job.id,
                conversation_id=chat["id"],
                target_kind="memory",
                target_id=mem["id"],
                action="update",
                review_state="superseded",
                idempotency_key="del-conv-k5",
            ),
        ])

    # 1) 删除会话（进入 deleting 窗口）：尚未执行 step() 前读侧即须兜底隐匿原话隐私并隐藏幽灵待审项
    preview = client.get(f"/api/conversations/{chat['id']}/deletion-preview").json()
    deleted = client.request(
        "DELETE",
        f"/api/conversations/{chat['id']}",
        json={"expected_version": preview["version"]},
    )
    assert deleted.status_code == 202, deleted.text
    deleting_listed = client.get("/api/evolution/changes").json()
    assert not any(item["id"] == "ch-del-pend" for item in deleting_listed)
    deleting_app = next(item for item in deleting_listed if item["id"] == "ch-del-app")
    assert deleting_app["conversation_deleted"] is True
    assert deleting_app["conversation_id"] is None and deleting_app["run_id"] is None
    assert deleting_app["evidence_refs"] == {}
    assert client.post("/api/evolution/changes/ch-del-pend/approve").status_code == 404
    assert client.post("/api/evolution/changes/ch-del-pend/reject").status_code == 404
    assert client.get(f"/api/evolution/changes?conversation_id={chat['id']}").status_code == 404

    cleanup_job_id = deleted.json()["id"]
    for _ in range(60):
        step_res = services.lifecycle.conversations.step(identity=cleanup_job_id)
        if step_res is not None:
            assert step_res["status"] != "failed", step_res
            if step_res["status"] == "completed":
                break
    else:
        raise AssertionError(client.get(f"/api/conversations/{chat['id']}/deletion").json())

    # 2) 验证非生效变更全部随会话物理删除，已生效变更保留 diff_summary 且清空 evidence_refs/proposal_payload
    with services.sessions() as session:
        assert session.get(Conversation, chat["id"]).deletion_state == "deleted"
        assert session.get(EvolutionChange, "ch-del-pend") is None
        assert session.get(EvolutionChange, "ch-del-rej") is None
        assert session.get(EvolutionChange, "ch-del-skip") is None
        assert session.get(EvolutionChange, "ch-del-sup") is None
        kept = session.get(EvolutionChange, "ch-del-app")
        assert kept is not None
        assert kept.diff_summary == {"reason_code": "automatic_write", "reason": "保留的结构化改动说明"}
        assert kept.evidence_refs == {}
        assert kept.proposal_payload == {}

    # 3) 全局列表展示该已生效变更（无隐形记录）、脱敏 conversation_id/run_id、不泄露原话且可正常回滚并幂等
    listed = client.get("/api/evolution/changes").json()
    app_row = next(item for item in listed if item["id"] == "ch-del-app")
    assert app_row["conversation_id"] is None
    assert app_row["run_id"] is None
    assert app_row["conversation_deleted"] is True
    assert app_row["diff_summary"]["reason"] == "保留的结构化改动说明"
    assert app_row["evidence_refs"] == {}
    rolled = client.post("/api/evolution/changes/ch-del-app/rollback")
    assert rolled.status_code == 200, rolled.text
    rolled_body = rolled.json()
    assert rolled_body["review_state"] == "rolled_back"
    assert rolled_body["conversation_id"] is None and rolled_body["run_id"] is None
    assert rolled_body["conversation_deleted"] is True
    assert rolled_body["evidence_refs"] == {}
    assert client.post("/api/evolution/changes/ch-del-app/rollback").json() == rolled_body

    # 4) 历史存量已删会话的无效记录同样在列表可见，列表条数与 cleanup matched 严格相等
    with services.sessions.begin() as session:
        session.add(
            EvolutionChange(
                id="ch-legacy-del-rej",
                job_id=job.id,
                conversation_id=chat["id"],
                target_kind="skill",
                target_id="deep-research",
                action="patch",
                review_state="rejected",
                idempotency_key="del-conv-legacy-rej",
            )
        )
    listed_with_legacy = client.get("/api/evolution/changes").json()
    legacy_non_applied = [
        item for item in listed_with_legacy
        if item["review_state"] in {"rejected", "skipped_conflict", "superseded"}
    ]
    assert any(item["id"] == "ch-legacy-del-rej" and item["conversation_deleted"] is True for item in legacy_non_applied)
    dry = client.post("/api/evolution/changes/cleanup", json={"scope": "non_applied", "dry_run": True}).json()
    assert dry["matched"] == len(legacy_non_applied) == 1
    cleaned = client.post("/api/evolution/changes/cleanup", json={"scope": "non_applied", "dry_run": False}).json()
    assert cleaned == {"matched": 1, "deleted": 1}
