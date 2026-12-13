"""回答中的链接和占位符不触发改写，字数检查继续生效。"""

from types import SimpleNamespace

import pytest
from langchain_core.messages import AIMessage, AIMessageChunk, HumanMessage
from langgraph.checkpoint.memory import InMemorySaver
from test_runtime import runtime_services, setup_run  # noqa: F401

from knowledgeops_agent.harness.models.validation import FinalAnswerValidation


@pytest.mark.parametrize("content", ["[citation:fake]", "[链接](/api/evidence/fake)", "[citation]"])
def test_no_reference_repair(runtime_services, content):  # noqa: F811
    _, context, _ = setup_run(runtime_services, task="不超过50字")
    runtime = SimpleNamespace(context=context)
    check = FinalAnswerValidation().after_model
    assert check({"messages": [AIMessage(content=content)]}, runtime) == {"final_response_feedback": []}
    long = {"messages": [AIMessage(content="字" * 51 + content)]}
    assert check(long, runtime)["jump_to"] == "model"
    with pytest.raises(ValueError, match="two repairs"):
        check({**long, "answer_repair_count": 2}, runtime)


def test_real_graph_preserves_final_marker_and_keeps_raw_gateway_response(runtime_services):  # noqa: F811
    """真实图消息归并后只有一条原始回复，原供应商输出仍留在账本。"""
    module, context, run = setup_run(runtime_services)
    original = "结论[citation:fake] [链接](/api/evidence/fake)"

    class MarkerProvider:
        def bind_tools(self, tools):
            return self

        def stream(self, messages, **kwargs):
            yield AIMessageChunk(content=original)

    context.gateway.client = MarkerProvider()
    graph = module.build_agent(context, checkpointer=InMemorySaver())
    state = graph.invoke(
        {"messages": [HumanMessage(run["task"])]},
        config={"configurable": {"thread_id": run["checkpoint_id"]}},
        context=context,
    )
    answers = [message for message in state["messages"] if isinstance(message, AIMessage)]
    assert len(answers) == 1
    assert answers[0].content == original
    records = context.gateway.ledger.records(root_id=run["id"])
    assert len(records) == 1
    assert records[0]["response"]["content"] == original
