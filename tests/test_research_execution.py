"""研发会话进入真实 Run/Agent 循环，模型供应商使用本地确定性替身。"""

import json
from types import SimpleNamespace

import pytest
from fixtures.execution_provider import ExecutionProvider
from fixtures.prompt_layout import runtime_background
from fixtures.research_revisions import append_legacy_brief
from langchain_core.messages import AIMessageChunk
from langgraph.checkpoint.memory import InMemorySaver
from test_api_worker import client as api_client
from test_api_worker import services as api_services

from knowledgeops_agent.app.runs.worker import execute_run
from knowledgeops_agent.harness.tools.policy import ToolPolicyService

client = api_client
services = api_services


class BriefReader(ExecutionProvider):
    def __init__(self):
        self.requests = []

    def stream(self, messages, **kwargs):
        self.requests.append(messages)
        yield AIMessageChunk("先核对候选片段，再比较最终上下文和回答。")


def create_task(client):
    chat = client.post("/api/conversations", json={"title": "诊断验收"}).json()["id"]
    response = client.post(f"/api/conversations/{chat}/research-task", json={
        "auto_run": False,
        "operation_id": "start", "goal": "检查内部问答的证据在哪一步丢失",
    })
    assert response.status_code == 201, response.text
    return chat, response.json()


def submit(client, chat, key="inspect"):
    response = client.post(f"/api/conversations/{chat}/messages", json={
        "content": "请根据简报开始调查", "request_key": key,
    })
    assert response.status_code == 202, response.text
    return response.json()


def focus_runtime(services, run, call_id, *, worker="focus-worker"):
    return SimpleNamespace(tool_call_id=call_id, context=SimpleNamespace(
        jobs=services.jobs, run_id=run["id"], root_id=run["id"], worker_id=worker,
    ))


def test_set_research_focus_advances_matching_permit_without_changing_budget(client, services):
    from test_research_autonomy import authorize

    from knowledgeops_agent.research.tools import set_research_focus

    _, task = create_task(client)
    base = f"/api/research-tasks/{task['id']}"
    grant = authorize(client, task)
    assert grant.is_success, grant.text
    permit = grant.json()["permit"]
    run = services.jobs.get_run(permit["run_id"])
    assert services.jobs.claim("focus-worker", run_id=run["id"], generation=run["generation"])
    before = client.get(base + "/autonomy").json()
    assert before["scope_revision_id"] == task["head"]["id"]
    result = set_research_focus.func(
        phase="investigation", reason="修订本次核对范围", scope="核对连接池",
        runtime=focus_runtime(services, run, "permit-moves"),
    )
    current = client.get(base + "/autonomy").json()
    assert current == {**before, "scope_revision_id": result["revision_id"]}
    assert result["revision_id"] != before["scope_revision_id"]
    latest = services.jobs.get_run(run["id"])
    assert latest["status"] == "running" and latest["generation"] == run["generation"]
    assert latest["input"]["research"]["research_revision_id"] == current["scope_revision_id"]


@pytest.mark.parametrize("invalidate", [None, "before", "during"])
def test_research_message_binds_real_model_request_and_rejects_stale_goal(client, services, invalidate):
    chat, task = create_task(client)
    run = submit(client, chat)
    provider = BriefReader()
    services.gateway.enabled, services.gateway.client = True, provider

    def change_goal():
        append_legacy_brief(services, task, {"goal": "改用另一批文档"})

    if invalidate == "before":
        change_goal()
    if invalidate == "during":
        policy = ToolPolicyService(services.sessions)
        policy.update(expected_revision=policy.get()["revision"], enabled={"builtin:set_research_focus": True})

        def late(messages, **kwargs):
            provider.requests.append(messages)
            change_goal()
            yield AIMessageChunk("", tool_call_chunks=[{
                "name": "set_research_focus", "id": "proposal-from-obsolete-goal", "index": 0,
                "args": json.dumps({
                    "phase": "investigation", "capabilities": ["technical_research"],
                    "reason": "根据旧目标转入技术调研",
                }),
            }])

        provider.stream = late

    result = execute_run(run["id"], run["generation"], services=services, checkpointer=InMemorySaver())
    if invalidate:
        assert result["status"] == "interrupted", result
        assert len(provider.requests) == int(invalidate == "during")
        history = client.get(f"/api/conversations/{chat}/messages").json()
        assert all(row["role"] == "user" for row in history)
        latest = client.get(f"/api/research-tasks/{task['id']}").json()["head"]["state"]
        assert latest["phase"] == "exploration" and latest["brief"]["goal"] == "改用另一批文档"
        assert not any(event["kind"] == "tool_started" for event in services.jobs.events(run["id"]))
    else:
        assert result["status"] == "completed", result
        [messages] = provider.requests
        background = runtime_background(messages)["research"]
        assert background["task_id"] == task["id"]
        assert background["brief"]["goal"] == "检查内部问答的证据在哪一步丢失"
        assert background["phase"] == "exploration"
        assert list(background["methods"]) == ["common", "exploration"]
        assert all(background["methods"].values())
        assert submit(client, chat)["id"] == run["id"]


def test_user_can_pin_and_clear_research_focus(client, services):
    chat, task = create_task(client)
    active = f"/api/research-tasks/{task['id']}"
    body = {
        "operation_id": "pin", "expected_control_version": 1,
        "expected_revision_id": task["head"]["id"], "phase": "investigation",
        "capabilities": ["product_design", "technical_research"], "pinned": True,
        "reason": "同时需要产品设计与技术核对",
    }
    response = client.post(active + "/focus", json=body)
    assert response.status_code == 200, response.text
    pinned = response.json()
    assert pinned["head"]["state"]["capability_override"] == body["capabilities"]
    assert client.post(active + "/focus", json=body).json() == pinned
    assert client.post(active + "/focus", json={**body, "operation_id": "stale"}).status_code == 409

    provider = BriefReader()
    services.gateway.enabled, services.gateway.client = True, provider
    run = submit(client, chat, "research-product-design")
    completed = execute_run(run["id"], run["generation"], services=services, checkpointer=InMemorySaver())
    assert completed["status"] == "completed", completed
    [messages] = provider.requests
    background = runtime_background(messages)["research"]
    assert background["phase_pinned"] is True
    assert list(background["methods"]) == ["common", "investigation"]
    frozen = client.get(active).json()
    cleared = client.post(active + "/focus", json={
        **body, "operation_id": "clear", "pinned": False,
        "expected_revision_id": frozen["head"]["id"],
        "expected_control_version": frozen["control_version"],
    }).json()
    assert cleared["head"]["state"]["capability_override"] is None
    assert cleared["head"]["state"]["method_bundle_ref"] == background["method_bundle_ref"]


def test_assistant_changes_focus_in_run_only_as_a_separate_decision(client, services):
    from langchain_core.messages import ToolMessage

    chat, task = create_task(client)
    policy = ToolPolicyService(services.sessions)
    policy.update(expected_revision=policy.get()["revision"], enabled={"builtin:set_research_focus": True})

    class FocusProvider(BriefReader):
        def stream(self, messages, **kwargs):
            self.requests.append(messages)
            calls = [
                message for message in messages
                if isinstance(message, ToolMessage) and message.name == "set_research_focus"
            ]
            args = json.dumps({
                "phase": "investigation", "capabilities": ["technical_research"], "reason": "目标已明确",
                "goal": "核对线上检索", "key_decisions": "先对照缓存", "next_action": "排查召回",
                "blockers": "缺日志", "scope": "线上", "constraints": "只读",
                "acceptance_criteria": "保留根因证据",
            })
            if not calls:
                yield AIMessageChunk("", tool_call_chunks=[
                    {"name": "set_research_focus", "args": args, "id": "mixed-focus", "index": 0},
                    {"name": "list_knowledge", "args": "{}", "id": "mixed-read", "index": 1},
                ])
            elif len(calls) == 1:
                yield AIMessageChunk("", tool_call_chunks=[
                    {"name": "set_research_focus", "args": args, "id": "focus-alone", "index": 0},
                ])
            else:
                yield AIMessageChunk("研究焦点已调整，接下来检查检索流水线。")

    provider = FocusProvider()
    services.gateway.enabled, services.gateway.client = True, provider
    run = submit(client, chat, "research-method-selection")
    finished = execute_run(run["id"], run["generation"], services=services, checkpointer=InMemorySaver())
    assert finished["status"] == "completed", finished
    assert len(provider.requests) == 3
    assert not any(
        event["kind"] == "tool_started" and event["data"]["name"] == "list_knowledge"
        for event in services.jobs.events(run["id"])
    )
    current = client.get(f"/api/research-tasks/{task['id']}").json()
    assert current["initial_goal"] == task["head"]["state"]["brief"]["goal"]
    assert current["head"]["state"]["brief"]["goal"] == "核对线上检索"
    assert current["head"]["state"]["brief"]["key_decisions"] == "先对照缓存"
    assert current["head"]["state"]["brief"]["scope"] == "线上"
    assert current["head"]["id"] != task["head"]["id"]
    assert current["head"]["state"]["active_capabilities"] == ["technical_research"]
    assert current["head"]["state"]["phase"] == "investigation"
    assert list(runtime_background(provider.requests[-1])["research"]["methods"]) == [
        "common", "investigation",
    ]


def test_research_controls_pause_resume_and_cancel_the_same_run(client, services):
    chat, task = create_task(client)
    run = submit(client, chat)
    endpoint = f"/api/research-tasks/{task['id']}/control"
    paused = {"action": "pause", "operation_id": "pause", "expected_control_version": 1}
    assert client.post(endpoint, json=paused).json()["status"] == "paused"
    scheduled = services.jobs.get_run(run["id"])
    assert scheduled["status"] == "paused"
    assert scheduled["checkpoint_id"] == run["checkpoint_id"]
    assert execute_run(run["id"], run["generation"], services=services) is None
    assert client.post(endpoint, json=paused).json()["status"] == "paused"

    resumed = {"action": "resume", "operation_id": "resume", "expected_control_version": 2}
    assert client.post(endpoint, json=resumed).json()["status"] == "open"
    same = services.jobs.get_run(run["id"])
    assert same["generation"] == scheduled["generation"] + 1
    assert same["checkpoint_id"] == scheduled["checkpoint_id"]
    assert same["budgets"] == scheduled["budgets"]
    assert same["input"]["research"]["control_version"] == 3

    cancelled = {"action": "cancel", "operation_id": "cancel", "expected_control_version": 3}
    assert client.post(endpoint, json=cancelled).json()["status"] == "closed"
    assert services.jobs.get_run(run["id"])["status"] == "cancelled"
    assert execute_run(run["id"], same["generation"], services=services) is None


def test_active_stage_method_is_preserved_after_compaction_and_resume(client, services):
    from test_manual_compaction import SummaryProvider

    chat = client.post("/api/conversations", json={"title": "产品设计探索"}).json()["id"]
    started = client.post(f"/api/conversations/{chat}/research-task", json={
        "auto_run": False,
        "operation_id": "product-start", "goal": "明确企业知识助手的文档交接问题与首版验收目标",
    }).json()
    base = f"/api/research-tasks/{started['id']}"
    checkpointer = InMemorySaver()
    explorer = BriefReader()
    services.gateway.enabled, services.gateway.client = True, explorer
    for number in range(4):
        response = client.post(f"/api/conversations/{chat}/messages", json={
            "content": f"第 {number} 次探索。有产品经理、维护者和使用答复的员工，需要明确决策与原始材料。",
            "request_key": f"product-explore-{number}",
        })
        assert response.status_code == 202, response.text
        run = response.json()
        assert execute_run(run["id"], run["generation"], services=services, checkpointer=checkpointer)["status"] == "completed"
    latest = client.get(base).json()
    focus = client.post(base + "/focus", json={
        "operation_id": "product-focus", "expected_control_version": latest["control_version"],
        "expected_revision_id": latest["head"]["id"], "phase": "investigation",
        "capabilities": ["product_design"], "pinned": True,
        "reason": "用户要求先收敛验收流程及不同使用者的责任",
    })
    assert focus.status_code == 200, focus.text
    services.gateway.client = SummaryProvider()
    compact = client.post(f"/api/conversations/{chat}/context-compaction", json={"request_key": "product-compact"})
    assert compact.status_code == 202, compact.text
    ran = compact.json()
    compacted = execute_run(ran["id"], ran["generation"], services=services)
    assert compacted["outcome"]["kind"] == "context_compacted", compacted

    following = submit(client, chat, "product-after-compaction")
    for version, action in enumerate(("pause", "resume"), start=focus.json()["control_version"]):
        response = client.post(base + "/control", json={
            "operation_id": action, "action": action, "expected_control_version": version,
        })
        assert response.status_code == 200, response.text
    resumed = services.jobs.get_run(following["id"])
    assert resumed["checkpoint_id"] == following["checkpoint_id"]
    recorder = BriefReader()
    services.gateway.client = recorder
    finished = execute_run(resumed["id"], resumed["generation"], services=services, checkpointer=checkpointer)
    assert finished["status"] == "completed", finished
    [messages] = recorder.requests
    observed = runtime_background(messages)["research"]
    assert observed["brief"]["goal"] == "明确企业知识助手的文档交接问题与首版验收目标"
    assert observed["research_revision_id"] == focus.json()["head"]["id"]
    assert observed["method_bundle_ref"] == focus.json()["head"]["state"]["method_bundle_ref"]
    assert list(observed["methods"]) == ["common", "investigation"]
    assert any("早期讨论要求保留约束" in str(item.content) for item in messages)


def test_workbench_v2_stage_projection_and_optional_focus(client):
    chat, task = create_task(client)
    route = f"/api/research-tasks/{task['id']}"
    workbench = client.get(route).json()["workbench"]
    assert workbench == client.get(f"/api/conversations/{chat}/research-task").json()["workbench"]
    assert workbench["stage_prompts"]["version"] == 2
    assert workbench["counts"]["map_nodes"] == 0
    assert workbench["git"]["branch_name"] == "main"
    focus = {
        "operation_id": "stage-pin", "expected_control_version": task["control_version"],
        "expected_revision_id": task["head"]["id"], "phase": "validation", "pinned": True,
        "custom_instructions": "先核查固定材料",
    }
    assert client.post(route + "/focus", json={**focus, "skill_names": ["missing-skill"]}).status_code in (400, 422)
    response = client.post(route + "/focus", json=focus)
    assert response.status_code == 200, response.text
    head = response.json()["head"]
    assert head["state"]["phase_pinned"] is True
    assert head["state"]["custom_instructions"] == focus["custom_instructions"]
    assert head["reason"]



def test_frozen_v1_methods_and_v2_stage_projection(client, services):

    from knowledgeops_agent.app.conversations import fingerprint
    from knowledgeops_agent.persistence.models import ResearchMethodBundle, ResearchRevision
    from knowledgeops_agent.research.methods import for_state
    from knowledgeops_agent.research.tools import set_research_focus

    chat, task = create_task(client)
    packet = {
        "version": 1,
        "methods": {name: "已冻结的" + name for name in (
            "common", "exploration", "product_design", "technical_research", "experiment_analysis",
        )},
    }
    with services.sessions.begin() as session:
        identity = fingerprint(packet)
        session.add(ResearchMethodBundle(id=identity, content=packet))
        session.flush()
        state = {**task["head"]["state"], "method_bundle_ref": identity, "active_capabilities": ["technical_research"]}
        assert list(for_state(session, state)) == ["common", "exploration", "technical_research"]
        assert list(for_state(session, {**state, "phase": "investigation"})) == ["common", "technical_research"]
        session.get(ResearchRevision, task["head"]["id"]).state = state

    run = submit(client, chat, "legacy-focus")
    assert services.jobs.claim("legacy-focus", run_id=run["id"], generation=run["generation"])
    set_research_focus.func(
        phase="investigation", reason="保留旧任务的已选方法",
        runtime=focus_runtime(services, run, "legacy-focus", worker="legacy-focus"),
    )
    state = client.get(f"/api/research-tasks/{task['id']}").json()["head"]["state"]
    assert state["phase"] == "investigation" and state["active_capabilities"] == ["technical_research"]


def test_focused_managed_skill_and_assistant_stage_lock(client, services, monkeypatch, tmp_path):
    from langchain_core.messages import ToolMessage

    from knowledgeops_agent.harness.skills.management import SkillManagement

    root = tmp_path / "research-skills"
    skill = root / "fixed-method"
    skill.mkdir(parents=True)
    (skill / "SKILL.md").write_text(
        "---\nname: fixed-method\ndescription: 固定核对方法\n---\n逐条检查证据。\n",
        encoding="utf-8",
    )
    monkeypatch.setenv("SKILLS_DIRECTORY", str(root))
    SkillManagement(services.sessions, root).adopt_existing()
    policy = ToolPolicyService(services.sessions)
    policy.update(expected_revision=policy.get()["revision"], enabled={"builtin:set_research_focus": True})
    def reject_resource_walk(*_args, **_kwargs):
        pytest.fail("研发工作台不应递归读取技能资源")

    (skill / "binary.dat").write_bytes(bytes([255, 0, 254]))
    chat, task = create_task(client)
    base = f"/api/research-tasks/{task['id']}"
    with monkeypatch.context() as patch:
        patch.setattr("knowledgeops_agent.harness.skills.packages._package_resources", reject_resource_walk)
        assert client.get(base).json()["workbench"]["available_skills"] == [
            {"name": "fixed-method", "description": "固定核对方法"},
        ]
    fixed = append_legacy_brief(services, task, {"scope": "真人已确认的范围"})
    body = {
        "operation_id": "pin-stage", "expected_revision_id": fixed["head"]["id"],
        "expected_control_version": task["control_version"], "phase": "validation",
        "pinned": True, "skill_names": ["fixed-method"], "custom_instructions": "限定在固定资料。",
    }
    pinned = client.post(base + "/focus", json=body)
    assert pinned.status_code == 200, pinned.text

    class StageProvider(BriefReader):
        def __init__(self, stages):
            super().__init__()
            self.stages = stages
            self.followups = []

        def stream(self, messages, **kwargs):
            self.requests.append(messages)
            self.followups.extend(message for message in messages if isinstance(message, ToolMessage))
            index = len(self.requests) - 1
            if index >= len(self.stages):
                yield AIMessageChunk("本轮简报已核对。")
                return
            yield AIMessageChunk("", tool_call_chunks=[{
                "name": "set_research_focus", "id": f"stage-{index}", "index": 0,
                "args": json.dumps({
                    "phase": self.stages[index], "reason": "已有固定证据",
                    "scope": "按对话更新研究范围", "constraints": "仅离线验证",
                }, ensure_ascii=False),
            }])

    provider = StageProvider(["synthesis", "validation"])
    services.gateway.enabled, services.gateway.client = True, provider
    run = submit(client, chat, "locked-stage")
    result = execute_run(run["id"], run["generation"], services=services, checkpointer=InMemorySaver())
    assert result["status"] == "completed", result
    assert any("锁定当前研发阶段" in str(message.content) for message in provider.followups)
    state = client.get(base).json()["head"]["state"]
    assert state["brief"]["scope"] == "按对话更新研究范围"
    assert state["brief"]["constraints"] == "仅离线验证"
    assert state["phase"] == "validation"
    background = runtime_background(provider.requests[0])["research"]
    assert background["phase_pinned"] and background["custom_instructions"] == "限定在固定资料。"
    assert background["focus_skills"] == [{
        "name": "fixed-method", "description": "固定核对方法", "instructions_excerpt": "逐条检查证据。",
    }]
    assert list(background["methods"]) == ["common", "validation"]
    summary = client.get(f"/api/runs/{run['id']}/summary").json()["research_changes"]
    assert [item["filled_brief_fields"] for item in summary["focus_updates"]] == [["constraints"]]
    current = client.get(base).json()
    assert current["head"]["state"]["run_change"]["run_id"] == run["id"]
    policy.update(expected_revision=policy.get()["revision"], skill_enabled={"fixed-method": False})
    unlocked = {**body, "operation_id": "unlock", "expected_revision_id": current["head"]["id"],
                "pinned": False, "phase": "exploration"}
    assert client.post(base + "/focus", json=unlocked).status_code == 422
    assert client.post(base + "/focus", json={**unlocked, "skill_names": []}).is_success
    provider = StageProvider(["investigation", "validation", "synthesis"])
    services.gateway.client = provider
    run = submit(client, chat, "auto-stage")
    result = execute_run(run["id"], run["generation"], services=services, checkpointer=InMemorySaver())
    assert result["status"] == "completed", result
    assert [runtime_background(request)["research"]["phase"] for request in provider.requests] == [
        "exploration", "investigation", "validation", "synthesis",
    ]
    current = client.get(base).json()
    assert current["head"]["state"]["run_change"]["run_id"] == run["id"]
    commits = f"{base}/branches/{task['main_branch_id']}/commits"
    preview = client.get(commits.removesuffix("/commits") + "/commit-preview").json()
    commit = client.post(commits, json={
        "operation_id": "commit-focus", "preview_hash": preview["preview_hash"], "message": "固定焦点",
    })
    assert commit.is_success, commit.text
    fork = client.post(base + "/branches", json={
        "operation_id": "fork-focus", "source_commit_id": commit.json()["id"], "name": "焦点分支",
    })
    assert fork.is_success, fork.text
    brief = append_legacy_brief(services, task, {"key_decisions": "人工下一步"})
    from knowledgeops_agent.persistence.models import ResearchRevision
    with services.sessions() as session:
        for revision_id in (fork.json()["head"]["id"], brief["head"]["id"]):
            assert "run_change" not in session.get(ResearchRevision, revision_id).state
