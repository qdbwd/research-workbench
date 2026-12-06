"""EXEC-12 暂停引导使用真实的 HTTP、持久事务和领取约束。"""

from concurrent.futures import ThreadPoolExecutor
from threading import Barrier

import pytest
from fixtures.prompt_layout import runtime_background
from fixtures.research_revisions import append_legacy_brief
from langchain_core.messages import HumanMessage
from langgraph.checkpoint.memory import InMemorySaver
from sqlalchemy import select
from test_api_worker import client as _client
from test_api_worker import services as _services
from test_research_autonomy import authorize
from test_research_execution import BriefReader, create_task, submit

from knowledgeops_agent.app.runs.worker import execute_run
from knowledgeops_agent.harness.context.budget import split_context_tail
from knowledgeops_agent.persistence.models import ChatMessage, ResearchPermit, Run, RunDispatch

client = _client
services = _services


def _urls(run_id):
    url = f"/api/runs/{run_id}/guide-and-resume"
    return url, url + "-receipt"


def test_guidance_is_saved_only_on_new_generation_and_replays(client, services):
    jobs = services.jobs
    cid = jobs.create_conversation()["id"]
    target = jobs.enqueue(cid, "开展研究", request_key="initial")
    jobs.claim("first", run_id=target["id"], generation=1)
    old_source = jobs.enqueue(cid, "先调查旧资料", request_key="old")
    old = jobs.guide(old_source["id"], target_id=target["id"], target_generation=1)
    jobs.pause(target["id"])
    jobs.settle_pause(target["id"], "first", outcome={})
    url, lookup = _urls(target["id"])
    params = {"request_key": "new"}
    assert client.get(lookup, params=params).json() == {"state": "not_accepted"}
    barrier = Barrier(2)

    def submit_guide():
        barrier.wait(timeout=5)
        return client.post(url, json={**params, "expected_generation": 1, "message": "转查新资料"})

    with ThreadPoolExecutor(max_workers=2) as pool:
        first, second = pool.submit(submit_guide), pool.submit(submit_guide)
        response, replay = first.result(timeout=10), second.result(timeout=10)
    assert response.status_code == 202, response.text
    result = response.json()
    assert replay.status_code == 202 and replay.json() == result
    assert result["run_id"] == target["id"] and result["status"] == "queued" and result["generation"] == 2
    assert client.get(lookup, params=params).json() == {"state": "accepted", "run_id": target["id"]}
    assert client.post(url, json={**params, "expected_generation": 1, "message": "转查新资料"}).json() == result
    assert client.post(url, json={**params, "expected_generation": 1, "message": "换一条消息"}).status_code == 409
    assert client.post(url, json={"request_key": "other", "expected_generation": 2, "message": "已不在暂停态"}).status_code == 409
    assert jobs.get_run(target["id"])["authority_epoch"] == 2
    assert jobs.get_run(target["id"])["applied_authority_epoch"] == 1
    previous, delivery = jobs.guidance(target["id"])
    assert previous["id"] == old["id"] and previous["status"] == "stale"
    assert result["guidance"] == delivery
    assert delivery["status"] == "pending" and delivery["target_generation"] == 2
    assert delivery["source_run_id"] is None
    messages = client.get(f"/api/conversations/{cid}/messages").json()
    assert [row["content"] for row in messages] == ["开展研究", "先调查旧资料", "转查新资料"]
    events = jobs.events(target["id"])
    assert [event["kind"] for event in events[-3:]] == ["publication_intent", "resumed", "guidance_pending"]
    with services.sessions() as session:
        message = session.get(ChatMessage, delivery["message_id"])
        assert message.run_id == target["id"]
        assert set(session.scalars(select(Run.id).where(Run.conversation_id == cid))) == {target["id"], old_source["id"]}
        assert session.scalar(select(RunDispatch).where(
            RunDispatch.run_id == target["id"], RunDispatch.generation == 2,
        )) is not None
        assert session.scalar(select(RunDispatch).where(RunDispatch.run_id == old_source["id"])) is None


def test_model_ledger_exhaustion_preserves_pause(client, services):
    jobs = services.jobs
    cid = jobs.create_conversation()["id"]
    run = jobs.enqueue(cid, "等待执行", request_key="pause", budgets={"model_requests": 1})
    jobs.pause(run["id"])
    services.gateway.ledger.reserve(run["id"], run["id"], "agent", {}, root_limit=1)
    url, lookup = _urls(run["id"])
    response = client.post(url, json={"request_key": "blocked", "expected_generation": 1, "message": "新方向"})
    assert response.status_code == 409 and "额度" in response.json()["detail"]
    assert jobs.get_run(run["id"])["status"] == "paused"
    assert jobs.guidance(run["id"]) == []
    assert client.get(lookup, params={"request_key": "blocked"}).json() == {"state": "not_accepted"}


def test_collective_research_pause_guidance_resumes_selected_automatic_run(client, services):
    cid, task = create_task(client)
    granted = authorize(client, task)
    assert granted.status_code == 200, granted.text
    run_id = granted.json()["permit"]["run_id"]
    jobs = services.jobs
    auto = jobs.get_run(run_id)
    assert auto["input"]["research"]["task_title"] == task["title"]
    assert auto["input"]["research"]["automatic_round"] == 1
    follow_up = submit(client, cid, key="after-automatic")
    base = f"/api/research-tasks/{task['id']}"
    paused = client.post(base + "/control", json={
        "operation_id": "pause", "action": "pause",
        "expected_control_version": granted.json()["task"]["control_version"],
    })
    assert paused.status_code == 200, paused.text
    assert jobs.get_run(run_id)["status"] == jobs.get_run(follow_up["id"])["status"] == "paused"
    url, _ = _urls(run_id)
    body = {"request_key": "guide", "expected_generation": 1, "message": "先核对日志。"}
    response = client.post(url, json=body)
    assert response.status_code == 202, response.text
    assert client.post(url, json=body).json() == response.json()
    current = client.get(base).json()
    assert current["status"] == "open" and current["control_version"] == paused.json()["control_version"] + 1
    assert jobs.get_run(run_id)["input"]["research"]["control_version"] == current["control_version"]
    sibling = jobs.get_run(follow_up["id"])
    assert sibling["status"] == "queued" and sibling["generation"] == 2
    assert sibling["input"]["research"]["control_version"] == current["control_version"]
    assert client.get(base + "/autonomy").json()["status"] == "active"
    with services.sessions() as session:
        dispatches = session.scalars(select(RunDispatch.run_id).where(
            RunDispatch.run_id.in_([run_id, sibling["id"]]), RunDispatch.generation == 2,
        )).all()
        assert sorted(dispatches) == sorted([run_id, sibling["id"]])
    provider = BriefReader()
    services.gateway.enabled, services.gateway.client = True, provider
    finished = execute_run(run_id, 2, services=services, checkpointer=InMemorySaver())
    assert finished["status"] == "completed", finished
    assert jobs.guidance(run_id)[0]["status"] == "applied"
    model_request = provider.requests[0]
    assert any(isinstance(message, HumanMessage) and split_context_tail(message)[0].content == "先核对日志。"
               for message in model_request)
    assert runtime_background(model_request)["user_guidance"][0]["content"] == "先核对日志。"
    later = submit(client, cid, key="after-guidance")
    assert jobs.claim("after-guide", run_id=later["id"], generation=1) is None
    assert jobs.claim("after-guide", run_id=sibling["id"], generation=2)
    assert jobs.finish(sibling["id"], "after-guide")["status"] == "completed"
    assert jobs.claim("after-guide", run_id=later["id"], generation=1)["status"] == "running"


def test_collective_guidance_waits_for_running_sibling_to_settle(client, services):
    cid, task = create_task(client)
    jobs = services.jobs
    active = submit(client, cid)
    assert jobs.claim("finishing", run_id=active["id"], generation=1)
    selected = submit(client, cid, key="selected")
    base = f"/api/research-tasks/{task['id']}"
    current = client.get(base).json()
    paused = client.post(base + "/control", json={
        "operation_id": "pause", "action": "pause", "expected_control_version": current["control_version"],
    })
    assert paused.status_code == 200, paused.text
    assert jobs.get_run(active["id"])["status"] == "running"
    assert jobs.get_run(selected["id"])["status"] == "paused"

    url, lookup = _urls(selected["id"])
    body = {"request_key": "guide", "expected_generation": 1, "message": "先核对日志。"}
    blocked = client.post(url, json=body)
    assert blocked.status_code == 409
    assert blocked.json()["detail"] == "研发仍在安全边界收尾，请等运行暂停后再继续。"
    assert client.get(base).json()["control_version"] == paused.json()["control_version"]
    assert client.get(base).json()["status"] == "paused"
    assert jobs.get_run(selected["id"])["generation"] == 1
    assert jobs.guidance(selected["id"]) == []
    assert client.get(lookup, params={"request_key": body["request_key"]}).json() == {"state": "not_accepted"}

    assert jobs.settle_pause(active["id"], "finishing", outcome={})["status"] == "paused"
    assert client.post(url, json=body).status_code == 202
    assert jobs.claim("finishing", run_id=active["id"], generation=2) is None
    assert jobs.claim("guided", run_id=selected["id"], generation=2)["status"] == "running"


def test_collective_guidance_cancels_drifted_sibling_and_releases_queue(client, services):
    cid, task = create_task(client)
    old = submit(client, cid)
    base = f"/api/research-tasks/{task['id']}"
    append_legacy_brief(services, task, {"goal": "改用另一批日志"})
    selected = submit(client, cid, key="new-head")
    current = client.get(base).json()
    paused = client.post(base + "/control", json={
        "operation_id": "pause", "action": "pause", "expected_control_version": current["control_version"],
    })
    assert paused.status_code == 200, paused.text
    jobs = services.jobs
    assert jobs.get_run(old["id"])["status"] == "paused"
    assert jobs.get_run(selected["id"])["status"] == "paused"

    response = client.post(_urls(selected["id"])[0], json={
        "request_key": "guide", "expected_generation": 1, "message": "先核对新日志。",
    })
    assert response.status_code == 202, response.text
    cancelled = jobs.get_run(old["id"])
    assert cancelled["status"] == "cancelled" and cancelled["generation"] == 1
    services.gateway.enabled, services.gateway.client = True, BriefReader()
    finished = execute_run(selected["id"], 2, services=services, checkpointer=InMemorySaver())
    assert finished["status"] == "completed", finished
    assert jobs.guidance(selected["id"])[0]["status"] == "applied"
    later = submit(client, cid, key="after-guidance")
    assert jobs.claim("guided", run_id=later["id"], generation=1)["status"] == "running"


@pytest.fixture
def dirty_permits_at_savepoint(services, monkeypatch):
    dirty_permits = []
    session_type = services.sessions.class_
    begin_nested = session_type.begin_nested

    def observe(session):
        dirty_permits.extend(row.id for row in session.dirty if isinstance(row, ResearchPermit))
        return begin_nested(session)

    monkeypatch.setattr(session_type, "begin_nested", observe)
    return dirty_permits


def _revise_next_action(services, task):
    return append_legacy_brief(services, task, {"next_action": "先比对最新日志"})


@pytest.mark.parametrize("resume_action", ["guide-and-resume", "control"])
def test_collective_resume_keeps_permit_active_after_drifted_sibling(
    client, services, dirty_permits_at_savepoint, resume_action,
):
    cid, task = create_task(client)
    base = f"/api/research-tasks/{task['id']}"
    granted = authorize(client, task)
    assert granted.status_code == 200, granted.text
    permit = granted.json()["permit"]
    drifted_id = permit["run_id"]
    jobs = services.jobs
    # 仅编辑下一步，制造修订漂移并保留自主授权的原范围。
    current = _revise_next_action(services, task)
    binding = jobs.get_run(drifted_id)["input"]["research"]
    assert binding["research_revision_id"] != current["head"]["id"]
    assert binding["control_version"] == current["control_version"]
    selected = submit(client, cid, key="new-head-with-permit")
    assert jobs.get_run(selected["id"])["input"]["research"]["permit_id"] == permit["id"]
    assert client.get(base + "/autonomy").json()["status"] == "active"

    paused = client.post(base + "/control", json={
        "operation_id": "pause", "action": "pause", "expected_control_version": current["control_version"],
    })
    assert paused.status_code == 200, paused.text
    assert client.get(base + "/autonomy").json()["status"] == "paused"
    assert jobs.get_run(drifted_id)["status"] == jobs.get_run(selected["id"])["status"] == "paused"

    if resume_action == "guide-and-resume":
        resumed = client.post(_urls(selected["id"])[0], json={
            "request_key": "guide-with-permit", "expected_generation": 1, "message": "先核对新日志。",
        })
        assert resumed.status_code == 202, resumed.text
    else:
        resumed = client.post(base + "/control", json={
            "operation_id": "resume", "action": "resume",
            "expected_control_version": paused.json()["control_version"],
        })
        assert resumed.status_code == 200, resumed.text

    assert client.get(base).json()["status"] == "open"
    assert client.get(base + "/autonomy").json()["status"] == "active"
    assert jobs.get_run(drifted_id)["status"] == "cancelled"
    services.gateway.enabled, services.gateway.client = True, BriefReader()
    finished = execute_run(selected["id"], 2, services=services, checkpointer=InMemorySaver())
    assert finished["status"] == "completed", finished
    if resume_action == "guide-and-resume":
        assert jobs.guidance(selected["id"])[0]["status"] == "applied"
    later = submit(client, cid, key="after-permit-resume")
    assert jobs.claim("after-resume", run_id=later["id"], generation=1)["status"] == "running"
    # 观察真实 Session 的入口，防止测试依赖 SQLAlchemy 自行预刷外层状态。
    assert permit["id"] not in dirty_permits_at_savepoint


def test_collective_resume_keeps_temporarily_blocked_sibling_paused(client, services):
    from knowledgeops_agent.persistence.models import RunQuestion

    cid, task = create_task(client)
    base = f"/api/research-tasks/{task['id']}"
    blocked = submit(client, cid, key="will-need-answer")
    healthy = submit(client, cid, key="healthy-paused")
    latest = client.get(base).json()
    paused = client.post(base + "/control", json={
        "operation_id": "pause-both", "action": "pause", "expected_control_version": latest["control_version"],
    }).json()
    with services.sessions.begin() as session:
        session.add(RunQuestion(run_id=blocked["id"], root_id=blocked["id"], tool_call_id="prior-question",
            kind="clarification", request={"question": "需明确证据范围"}, authority_epoch=0))
    response = client.post(base + "/control", json={
        "operation_id": "resume-healthy", "action": "resume", "expected_control_version": paused["control_version"],
    })
    assert response.status_code == 200, response.text
    assert services.jobs.get_run(blocked["id"])["status"] == "paused"
    assert services.jobs.get_run(healthy["id"])["status"] == "queued"
    assert services.jobs.claim("healthy-worker", run_id=healthy["id"], generation=2)["status"] == "running"


@pytest.mark.parametrize("via_guidance", [False, True])
def test_approval_resume_keeps_priority_over_paused_sibling(client, services, via_guidance):
    from knowledgeops_agent.harness.permissions.approvals import queue_after_decisions
    from knowledgeops_agent.persistence.models import ExecutionAction, RunQuestion

    jobs = services.jobs
    cid, task = create_task(client)
    base = f"/api/research-tasks/{task['id']}/control"
    sibling = submit(client, cid, key="paused-sibling")
    target = submit(client, cid, key="resumed-target")
    paused = client.post(base, json={
        "operation_id": "pause-for-review", "action": "pause",
        "expected_control_version": task["control_version"],
    })
    assert paused.is_success, paused.text
    with services.sessions.begin() as session:
        session.add(RunQuestion(run_id=sibling["id"], root_id=sibling["id"], tool_call_id="sibling-question",
            kind="clarification", request={"question": "需明确证据范围"}, authority_epoch=0))
    if via_guidance:
        response = client.post(_urls(target["id"])[0], json={
            "request_key": "resume-with-guidance", "expected_generation": 1, "message": "先核对日志。",
        })
    else:
        response = client.post(base, json={
            "operation_id": "resume-for-review", "action": "resume",
            "expected_control_version": paused.json()["control_version"],
        })
    assert response.is_success, response.text
    assert jobs.get_run(sibling["id"])["status"] == "paused"
    claimed = jobs.claim("review-worker", run_id=target["id"], generation=2)
    assert claimed["status"] == "running"
    jobs.finish(target["id"], "review-worker", status="interrupted", outcome={"kind": "waiting_approval"})
    # 写入真实审批行，模拟外部工具批准已持久化，直接检验审批后的再入队。
    with services.sessions.begin() as session:
        action = ExecutionAction(root_id=target["id"], run_id=target["id"], tool_call_id="reviewed-tool",
            tool_name="execute", arguments={}, fingerprint="a" * 64, workspace="/workspace", cwd="/workspace",
            authority_epoch=claimed["authority_epoch"], batch_key="approval", position=0, origin="user")
        session.add(action)
        session.flush()
        action_id = action.id
    assert queue_after_decisions(jobs, target["id"]) is None
    with services.sessions.begin() as session:
        session.get(ExecutionAction, action_id).status = "approved"
    queued = queue_after_decisions(jobs, target["id"])
    assert queued["status"] == "queued" and queued["generation"] == 3
    resumed = jobs.claim("approved-worker", run_id=target["id"], generation=3)
    assert resumed is not None and resumed["status"] == "running"


def _claim_resumed_target_with_paused_sibling(client, services, *, via_guidance: bool, worker: str):
    from knowledgeops_agent.persistence.models import RunQuestion

    jobs = services.jobs
    cid, task = create_task(client)
    base = f"/api/research-tasks/{task['id']}/control"
    sibling = submit(client, cid, key="paused-sibling")
    target = submit(client, cid, key="resumed-target")
    paused = client.post(base, json={
        "operation_id": "pause-for-wait", "action": "pause",
        "expected_control_version": task["control_version"],
    })
    assert paused.is_success, paused.text
    with services.sessions.begin() as session:
        session.add(RunQuestion(run_id=sibling["id"], root_id=sibling["id"], tool_call_id="sibling-question",
            kind="clarification", request={"question": "需明确证据范围"}, authority_epoch=0))
    if via_guidance:
        response = client.post(_urls(target["id"])[0], json={
            "request_key": "resume-with-guidance", "expected_generation": 1, "message": "先核对日志。",
        })
    else:
        response = client.post(base, json={
            "operation_id": "resume-for-wait", "action": "resume",
            "expected_control_version": paused.json()["control_version"],
        })
    assert response.is_success, response.text
    assert jobs.get_run(sibling["id"])["status"] == "paused"
    claimed = jobs.claim(worker, run_id=target["id"], generation=2)
    assert claimed is not None and claimed["status"] == "running"
    if via_guidance:
        from types import SimpleNamespace

        from knowledgeops_agent.app.runs.guidance import apply_decision

        context = SimpleNamespace(jobs=jobs, root_id=target["id"], run_id=target["id"], worker_id=worker)
        for delivery in jobs.guidance(target["id"]):
            if delivery["status"] == "pending":
                apply_decision(context, delivery, {"mode": "ask", "published_ids": [], "continue_task": True})
    return target


@pytest.mark.parametrize("via_guidance", [False, True])
def test_question_wait_resume_keeps_priority_over_paused_sibling(client, services, via_guidance):
    from types import SimpleNamespace

    from knowledgeops_agent.app.runs.questions import QuestionAnswer, RunQuestions
    from knowledgeops_agent.app.runs.queue_order import (
        COLLECTIVE_RESUME_GENERATION,
        GUIDED_RESUME_GENERATION,
    )

    jobs = services.jobs
    questions = RunQuestions(jobs)
    target = _claim_resumed_target_with_paused_sibling(
        client, services, via_guidance=via_guidance, worker="question-worker",
    )
    marker = GUIDED_RESUME_GENERATION if via_guidance else COLLECTIVE_RESUME_GENERATION

    context = SimpleNamespace(jobs=jobs, root_id=target["id"], run_id=target["id"], worker_id="question-worker")
    question = questions.ensure(context, "clarify-1", {"question": "请确认需要核对的分支"})
    waiting = questions.settle_wait(context, {})
    assert waiting["status"] == "waiting_input"
    assert waiting["outcome"].get(marker) == 2

    questions.answer(target["id"], question["id"], QuestionAnswer(
        kind="text", value="核对最新提交分支", expected_revision=question["revision"],
    ))
    queued = jobs.get_run(target["id"])
    assert queued["status"] == "queued" and queued["generation"] == 3
    resumed = jobs.claim("answered-worker", run_id=target["id"], generation=3)
    assert resumed is not None and resumed["status"] == "running"

    # 若在落盘前已请求暂停，进入 paused 时不得保留恢复优先级标记。
    context_paused = SimpleNamespace(
        jobs=jobs, root_id=target["id"], run_id=target["id"], worker_id="answered-worker",
    )
    questions.ensure(context_paused, "clarify-2", {"question": "是否需要继续扩展"})
    jobs.pause(target["id"])
    paused_wait = questions.settle_wait(context_paused, {})
    assert paused_wait["status"] == "paused"
    assert GUIDED_RESUME_GENERATION not in paused_wait["outcome"]
    assert COLLECTIVE_RESUME_GENERATION not in paused_wait["outcome"]


@pytest.mark.parametrize("via_guidance", [False, True])
@pytest.mark.parametrize("finish_before_wait", [False, True])
def test_children_wait_resume_keeps_priority_over_paused_sibling(
    client, services, via_guidance, finish_before_wait,
):
    from knowledgeops_agent.app.runs.children import ChildRuns
    from knowledgeops_agent.app.runs.queue_order import (
        COLLECTIVE_RESUME_GENERATION,
        GUIDED_RESUME_GENERATION,
    )

    jobs = services.jobs
    children = ChildRuns(jobs)
    target = _claim_resumed_target_with_paused_sibling(
        client, services, via_guidance=via_guidance, worker="children-worker",
    )
    marker = GUIDED_RESUME_GENERATION if via_guidance else COLLECTIVE_RESUME_GENERATION

    child = jobs.start_child(target["id"], "核对子证据", operation_key="wait-child-1")
    assert jobs.claim("child-worker", run_id=child["id"], generation=child["generation"])["status"] == "running"
    if finish_before_wait:
        jobs.finish(child["id"], "child-worker", status="completed", outcome={"answer": "子证据已完成"})
        waited = children.wait(target["id"], "children-worker", [child["id"]])
        assert waited["status"] == "queued" and waited["generation"] == 3
        assert waited["outcome"].get(marker) == 3
    else:
        waited = children.wait(target["id"], "children-worker", [child["id"]])
        assert waited["status"] == "waiting_children"
        assert waited["outcome"].get(marker) == 2
        jobs.finish(child["id"], "child-worker", status="completed", outcome={"answer": "子证据已完成"})
        queued = jobs.get_run(target["id"])
        assert queued["status"] == "queued" and queued["generation"] == 3
        assert queued["outcome"].get(marker) == 3

    resumed = jobs.claim("children-resumed-worker", run_id=target["id"], generation=3)
    assert resumed is not None and resumed["status"] == "running"

    # 若在落盘前已请求暂停，进入 paused 时不得保留恢复优先级标记。
    second = jobs.start_child(target["id"], "后续核对", operation_key="wait-child-2")
    jobs.pause(target["id"])
    paused_wait = children.wait(target["id"], "children-resumed-worker", [second["id"]])
    assert paused_wait["status"] == "paused"
    assert GUIDED_RESUME_GENERATION not in paused_wait["outcome"]
    assert COLLECTIVE_RESUME_GENERATION not in paused_wait["outcome"]


def test_collective_resume_keeps_direct_cancellation_after_drifted_sibling(client, services):
    cid, task = create_task(client)
    base = f"/api/research-tasks/{task['id']}"
    older = submit(client, cid)
    another = submit(client, cid, key="another-sibling")
    direct_id, drifted_id = sorted((older["id"], another["id"]))
    # 恢复按 ID 排序。固定首条的只读绑定，确保先直接取消，再进入漂移兄弟的保存点。
    with services.sessions.begin() as session:
        direct = session.get(Run, direct_id)
        direct.input_data = {
            **direct.input_data, "research": {**direct.input_data["research"], "review_only": True},
        }
    current = _revise_next_action(services, task)
    selected = submit(client, cid, key="new-head")
    paused = client.post(base + "/control", json={
        "operation_id": "pause", "action": "pause", "expected_control_version": current["control_version"],
    })
    assert paused.status_code == 200, paused.text
    jobs = services.jobs
    run_ids = [direct_id, drifted_id, selected["id"]]
    assert [jobs.get_run(run_id)["status"] for run_id in run_ids] == ["paused"] * 3

    resumed = client.post(_urls(selected["id"])[0], json={
        "request_key": "guide-after-drift", "expected_generation": 1, "message": "先核对新日志。",
    })
    assert resumed.status_code == 202, resumed.text
    assert [jobs.get_run(run_id)["status"] for run_id in run_ids] == ["cancelled", "cancelled", "queued"]
    services.gateway.enabled, services.gateway.client = True, BriefReader()
    finished = execute_run(selected["id"], 2, services=services, checkpointer=InMemorySaver())
    assert finished["status"] == "completed", finished
    with services.sessions() as session:
        assert session.scalar(select(Run.id).where(Run.conversation_id == cid, Run.status == "paused")) is None
    later = submit(client, cid, key="after-cancelled-siblings")
    assert jobs.claim("after-resume", run_id=later["id"], generation=1)["status"] == "running"


@pytest.mark.parametrize("how", ["wrong_generation", "drift"])
def test_stale_research_guidance_changes_neither_run_nor_task(client, services, how):
    cid, task = create_task(client)
    run = submit(client, cid)
    base = f"/api/research-tasks/{task['id']}"
    current = client.get(base).json()
    if how == "drift":
        current = append_legacy_brief(services, task, {"goal": "另一个研究目标"})
    paused = client.post(base + "/control", json={
        "operation_id": "pause", "action": "pause", "expected_control_version": current["control_version"],
    })
    assert paused.status_code == 200, paused.text
    url, lookup = _urls(run["id"])
    messages_url = f"/api/conversations/{cid}/messages"
    original_messages = client.get(messages_url).json()
    response = client.post(url, json={
        "request_key": "try-guide", "expected_generation": 2 if how == "wrong_generation" else 1,
        "message": "补充调查要求",
    })
    assert response.status_code == 409
    after = client.get(base).json()
    assert after["status"] == "paused" and after["control_version"] == paused.json()["control_version"]
    assert services.jobs.get_run(run["id"])["generation"] == 1
    assert services.jobs.guidance(run["id"]) == []
    assert client.get(lookup, params={"request_key": "try-guide"}).json() == {"state": "not_accepted"}
    assert client.get(messages_url).json() == original_messages


def test_paused_conversation_does_not_block_claim_in_other_conversation(services):
    jobs = services.jobs
    cid = jobs.create_conversation()["id"]
    active = jobs.enqueue(cid, "等待恢复", request_key="paused")
    jobs.pause(active["id"])
    queued = jobs.enqueue(cid, "等当前任务结束才执行", request_key="later")
    other = jobs.enqueue(jobs.create_conversation()["id"], "无关会话可正常领取", request_key="unrelated")
    assert jobs.claim("worker", run_id=queued["id"], generation=1) is None
    assert jobs.claim("worker")["id"] == other["id"]


def test_paused_conversation_does_not_block_background_review(services):
    from knowledgeops_agent.evolution.service import EvolutionService

    jobs = services.jobs
    cid = jobs.create_conversation()["id"]
    paused = jobs.enqueue(cid, "等待恢复", request_key="paused")
    jobs.pause(paused["id"])
    ordinary = jobs.enqueue(cid, "等待原任务完成", request_key="later")
    services.gateway.enabled = True
    review = EvolutionService(services).trigger_manual_review(cid, request_key="review")
    background = jobs.get_run(review["run_id"])

    assert jobs.claim("worker", run_id=ordinary["id"], generation=1) is None
    assert jobs.claim("worker", run_id=background["id"], generation=background["generation"])["status"] == "running"
    assert jobs.get_run(paused["id"])["status"] == "paused"
