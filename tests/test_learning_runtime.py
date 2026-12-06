"""真实create_agent请求装配；替身只返回文字，检验运行实际看见的配置和来源。"""

from dataclasses import replace

from fixtures.prompt_layout import fixed_task_info, runtime_background
from langchain_core.messages import AIMessageChunk, HumanMessage, SystemMessage
from langgraph.checkpoint.memory import InMemorySaver
from test_api_worker import services as _services
from test_runtime import DraftProvider, setup_run
from test_runtime import runtime_services as _runtime_services

from knowledgeops_agent.app.runs.worker import execute_run
from knowledgeops_agent.learning.profiles import LearningProfileService
from knowledgeops_agent.learning.tasks import LearningTaskService
from knowledgeops_agent.memory.service import MemoryService
from knowledgeops_agent.persistence.files import FileStore
from knowledgeops_agent.persistence.models import RunResourceSnapshot

runtime_services = _runtime_services
services = _services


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


def test_active_learning_reaches_main_model_without_an_intent_call(services, tmp_path):
    services.sessions.configure(info={"file_store": FileStore(tmp_path / "workspace")})
    conversation = services.jobs.create_conversation()
    tasks = LearningTaskService(services.sessions)
    task = tasks.create(
        conversation_id=conversation["id"], request_key="active-learning",
        title="材料整理", goal="理解材料中的概念",
    )
    task = tasks.confirm(task["id"], expected_revision=task["revision"])
    tasks.select(task["id"])
    message = "本任务先解释已有概念的联系"
    run = services.jobs.enqueue(conversation["id"], message, request_key="configure-learning")

    class Capture(DraftProvider):
        def __init__(self):
            self.requests = []

        def invoke(self, messages, **kwargs):
            raise AssertionError("交互学习不再调用意图分类模型")

        def stream(self, messages, **kwargs):
            self.requests.append(messages)
            yield AIMessageChunk(content="可以先明确材料中的概念，再讨论它们之间的联系。")

    capture = Capture()
    services.gateway.client, services.gateway.enabled = capture, True
    result = execute_run(run["id"], 1, services=services, checkpointer=InMemorySaver(), worker_id="learning")
    assert result["status"] == "completed", result
    messages = capture.requests[-1]
    assert any(isinstance(m, HumanMessage) and m.text.startswith(message) for m in messages)
    assert any(isinstance(m, SystemMessage) and "交互学习（interactive）" in m.text for m in messages)
    data = runtime_background(messages)
    assert data["learning"]["task"]["id"] == task["id"]
    assert "detail" not in tasks.get(task["id"])["configuration"]
    assert all(
        record["purpose"] != "learning_intent"
        for record in services.gateway.ledger.records(root_id=run["id"])
    )
    with services.sessions() as session:
        snapshot = session.get(RunResourceSnapshot, run["id"])
        assert snapshot.content["feature_packs"] == ["core", "knowledge", "learning"]
