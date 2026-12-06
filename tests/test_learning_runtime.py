"""真实create_agent请求装配；替身只返回文字，检验运行实际看见的配置和来源。"""

import json
from dataclasses import replace

from fixtures.prompt_layout import fixed_task_info, runtime_background
from langchain_core.messages import AIMessage, AIMessageChunk, HumanMessage, SystemMessage
from langgraph.checkpoint.memory import InMemorySaver
from test_runtime import DraftProvider, setup_run
from test_runtime import runtime_services as _runtime_services

from knowledgeops_agent.harness.runtime.resources import prepare_resources
from knowledgeops_agent.learning.profiles import LearningProfileService
from knowledgeops_agent.learning.tasks import LearningTaskService
from knowledgeops_agent.memory.service import MemoryService
from knowledgeops_agent.persistence.files import FileStore

runtime_services = _runtime_services


def test_learning_config_enters_real_graph_once_and_is_frozen(runtime_services, tmp_path):
    module, old_context, old_run = setup_run(runtime_services)
    jobs = old_context.jobs
    jobs.sessions.configure(info={"file_store": FileStore(tmp_path / "workspace")})
    jobs.cancel(old_run["id"])
    jobs.finish(old_run["id"], "worker-test", status="cancelled")
    tasks = LearningTaskService(jobs.sessions)
    task = tasks.create(
        conversation_id=old_run["conversation_id"],
        request_key="learning",
        title="数据库",
        goal="理解数据库事务",
        topic="数据库",
    )
    tasks.confirm(task["id"], expected_revision=task["revision"])
    tasks.select(task["id"])
    profiles = LearningProfileService(jobs.sessions)
    profile = profiles.get(task_id=task["id"])
    profiles.update(profile["id"], expected_revision=1, content="本任务重点：并发事务的执行顺序。")
    memory = MemoryService(jobs.sessions).create(
        "独特习惯：学习数据库时先给例子", scope="global", topic=""
    )
    run = jobs.enqueue(old_run["conversation_id"], "先解释事务", request_key="learning-message")
    assert jobs.claim("worker-test", run_id=run["id"], generation=1) is not None

    class Capture(DraftProvider):
        def __init__(self):
            self.requests = []

        def stream(self, messages, **kwargs):
            self.requests.append(messages)
            yield AIMessageChunk(content="事务把相关操作放在一起执行。")

    context = replace(old_context, run_id=run["id"], root_id=run["id"], resources=None)
    capture = Capture()
    context.gateway.client = capture
    graph = module.build_agent(context, checkpointer=InMemorySaver())
    graph.invoke(
        {"messages": [HumanMessage(run["task"])]},
        {"configurable": {"thread_id": run["checkpoint_id"]}},
        context=context,
    )
    messages = capture.requests[-1]
    assert any(
        isinstance(m, SystemMessage) and "交互学习（interactive）" in m.text for m in messages
    )
    value = runtime_background(messages)
    assert value["learning"]["task"]["id"] == task["id"]
    assert "并发事务" in value["learning"]["configuration"]["profiles"][1]["content"]
    assert memory["id"] not in {m["id"] for m in fixed_task_info(messages)["preferences"]}
    assert sum(message.text.count("独特习惯") for message in messages) == 1
    profiles.update(profile["id"], expected_revision=2, content="后来的修改")
    frozen = profiles.effective(context.resources["learning"]["profiles"])
    assert "并发事务" in frozen["profiles"][1]["content"]


def test_active_learning_configuration_reuses_one_intent_call_and_reaches_main_model(
    runtime_services, tmp_path,
):
    module, previous, old_run = setup_run(runtime_services)
    jobs = previous.jobs
    jobs.sessions.configure(info={"file_store": FileStore(tmp_path / "workspace")})
    jobs.finish(old_run["id"], previous.worker_id)
    tasks = LearningTaskService(jobs.sessions)
    task = tasks.create(
        conversation_id=old_run["conversation_id"], request_key="active-learning",
        title="材料整理", goal="理解材料中的概念",
    )
    task = tasks.confirm(task["id"], expected_revision=task["revision"])
    tasks.select(task["id"])
    run = jobs.enqueue(old_run["conversation_id"], "本任务先解释已有概念的联系", request_key="configure-learning")
    jobs.claim(previous.worker_id, run_id=run["id"], generation=1)
    context = replace(previous, run_id=run["id"], root_id=run["id"], resources=None)

    class Capture(DraftProvider):
        def __init__(self):
            self.intent_calls = 0
            self.requests = []

        def invoke(self, messages, **kwargs):
            self.intent_calls += 1
            payload = json.loads(messages[-1].text)
            assert set(payload) == {"message", "learning_context"}
            return AIMessage(json.dumps({"learning": [{
                "action": "configure", "clear": True, "quote": payload["message"]["content"],
                "target_id": "current", "expected_revision": task["revision"],
                "fields": {"detail": "先解释已有概念的联系"},
            }]}, ensure_ascii=False))

        def stream(self, messages, **kwargs):
            self.requests.append(messages)
            yield AIMessageChunk(content="可以先明确材料中的概念，再讨论它们之间的联系。")

    capture = Capture()
    context.gateway.client = capture
    original = prepare_resources(context)
    assert original["feature_packs"] == ["core", "knowledge", "learning"]
    learning = jobs.adapters.learning
    learning.on_before_agent(context, run)
    learning.on_before_agent(context, run)
    graph = module.build_agent(context, checkpointer=InMemorySaver())
    graph.invoke(
        {"messages": [HumanMessage(run["task"])]},
        {"configurable": {"thread_id": run["checkpoint_id"]}},
        context=context,
    )
    assert capture.intent_calls == 1
    data = runtime_background(capture.requests[-1])
    assert (
        data["learning"]["configuration"]["task_configuration"]["detail"]["value"]
        == "先解释已有概念的联系"
    )
    assert prepare_resources(context) == original
    assert any(
        isinstance(m, SystemMessage) and "交互学习（interactive）" in m.text
        for m in capture.requests[-1]
    )
