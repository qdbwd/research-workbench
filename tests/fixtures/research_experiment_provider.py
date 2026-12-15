"""贯穿浏览器验收的确定性模型供应商。锁定裁判后交给真实 sandbox 计算。"""

import hashlib
import json
from pathlib import Path

from fixtures.execution_provider import ExecutionProvider
from fixtures.prompt_layout import runtime_background, tool_result
from langchain_core.messages import AIMessageChunk, ToolMessage

QUESTION = "问答错在候选漏选，还是使用已有证据时出错？"
RECOMMENDATION = "只对候选中已有正确片段但被截断的案例试点重排；已有证据被回答误用时，优先核对生成约束。"


def historical_result():
    """模拟 0052 旧行，不启动旧执行器，不使用提议或审批接口制造历史记录。"""
    packet = json.loads(Path(__file__).with_name("research_retrieval_case.json").read_text(encoding="utf-8"))
    raw = json.dumps(packet, sort_keys=True, ensure_ascii=False, separators=(",", ":")).encode()
    spec = {
        "kind": "reranker-check-v1", "question": QUESTION, "hypothesis": "保持候选与截断长度不变，仅调整排名。",
        "image": "ghcr.io/astral-sh/uv@sha256:e5b65587bce7de595f299855d7385fe7fca39b8a74baa261ba1b7147afa78e58",
        "script_sha256": "9be7b2f74d8f1b7c76fdd4fadd2a1a101a76bbd9c98411bd7b0af9c8baa4d37a",
        "timeout_seconds": 15, "evidence_ids": [], "input": packet, "input_sha256": hashlib.sha256(raw).hexdigest(),
    }
    result = {
        "conclusion": RECOMMENDATION, "limitation": "未重新生成回答。",
        "cases": [
            {"id": "missing-from-context", "fault": "retrieval_or_context_selection",
             "observed_context_has_gold": False, "reranked_context_has_gold": True, "observed_answer_correct": False},
            {"id": "visible-misused", "fault": "answer_misuse",
             "observed_context_has_gold": True, "reranked_context_has_gold": True, "observed_answer_correct": False},
        ],
    }
    return spec, result


# 两个脚本随测试中的真实提案进入 FileStore，不在应用进程执行。
EXPERIMENT = """import json
import re
from pathlib import Path

def rank(question, documents, candidates):
    def tokens(text):
        return set(re.findall(r"[a-z0-9_]+", text.casefold()))
    query = tokens(question)
    return sorted(candidates, key=lambda key: -len(query & tokens(documents[key])))

data = json.loads(Path("input/cases.json").read_text())
rows = {item["id"]: rank(item["question"], data["documents"], item["candidate_ids"])
        for item in data["cases"]}
Path("work/rankings.json").write_text(json.dumps(rows))
"""

VERIFIER = """import json
from pathlib import Path

data = json.loads(Path("input/cases.json").read_text())
rankings = json.loads(Path("work/rankings.json").read_text())
assert set(rankings) == {item["id"] for item in data["cases"]}
cases = {}
for item in data["cases"]:
    ids = item["candidate_ids"]
    ranking = rankings[item["id"]]
    assert isinstance(ranking, list) and sorted(ids) == sorted(ranking)
    observed = item["gold_id"] in item["observed_context"]
    reranked = item["gold_id"] in ranking[:data["context_limit"]]
    correct = item["observed_answer"].strip().casefold() == item["expected_answer"].strip().casefold()
    fault = "retrieval_or_context_selection" if not observed else "none_observed" if correct else "answer_misuse"
    cases[item["id"]] = {"observed": observed, "reranked": reranked, "fault": fault}
metrics = {
    "hit_count": sum(row["reranked"] for row in cases.values()),
    "missing": sum(row["fault"] == "retrieval_or_context_selection" for row in cases.values()),
    "misused": sum(row["fault"] == "answer_misuse" for row in cases.values()),
}
Path("out/metrics.json").write_text(json.dumps(metrics))
Path("out/cases.json").write_text(json.dumps(cases))
"""


class ResearchExperimentProvider(ExecutionProvider):
    def __init__(self, source, *, attempt=None, series_id=None):
        self.source = source
        self.attempt = attempt
        self.series_id = series_id
        self.step = 0

    def stream(self, messages, **kwargs):
        research = runtime_background(messages)["research"]
        self.step += 1
        if self.attempt:
            tool = self._interpret(messages, research)
        elif self.series_id:
            tool = self._propose(messages)
        else:
            tool = self._draft(messages, research)
        if isinstance(tool, str):
            yield AIMessageChunk(tool)
            return
        name, arguments = tool
        yield AIMessageChunk("", tool_call_chunks=[{
            "name": name, "args": json.dumps(arguments, ensure_ascii=False),
            "id": f"research-{self.attempt or self.series_id or 'request'}-{self.step}", "index": 0,
        }])

    @staticmethod
    def _result(messages, name):
        item = next(message for message in reversed(messages) if isinstance(message, ToolMessage) and message.name == name)
        assert item.status == "success", item.content
        return tool_result(item)

    def _draft(self, messages, research):
        if self.step == 1:
            assert research["phase"] == "exploration" and "exploration" in research["methods"]
            return "set_research_focus", {
                "phase": "validation", "capabilities": ["experiment_analysis"],
                "reason": "分别固定候选、最终上下文和回答，再比较只改变排序的结果。",
            }
        if self.step == 2:
            assert research["phase"] == "validation" and "validation" in research["methods"]
            assert self.source["version_id"] in {item["source_version_id"] for item in research["material_refs"]}
            return "read_source", {"segment_id": self.source["segments"][0]["id"]}
        if self.step == 3:
            observed = self._result(messages, "read_source")
            assert observed["source_version_id"] == self.source["version_id"]
            return "update_research_map", {
                "action": "save", "question": QUESTION, "details": observed["object_link"],
                "criteria": "分别核对正确片段是否进入最终上下文及原回答是否正确。",
                "reason": "把只改变排序的验证绑定至当前议题。",
            }
        if self.step == 4:
            assert self._result(messages, "update_research_map")["updated"]
            return "read_research_map", {}
        if self.step == 5:
            node, = self._result(messages, "read_research_map")["nodes"]
            assert node["question"] == QUESTION
            return "create_experiment_series", {
                "target_node_id": node["id"], "title": QUESTION, "goal": "区分上下文漏选与回答误用。",
                "inputs": [{"kind": "source_body", "name": "cases.json", "version_id": self.source["version_id"]}],
                "metric_spec": {"primary_metric": "hit_count", "direction": "maximize", "seed": 42},
                "verifier_script": VERIFIER, "design_plan": DESIGN,
            }
        assert self._result(messages, "create_experiment_series")["status"] == "draft"
        return "请核对只读输入材料与评测裁判后锁定系列。"

    def _propose(self, messages):
        if self.step == 1:
            return "read_experiment_series", {"series_id": self.series_id}
        if self.step == 2:
            assert self._result(messages, "read_experiment_series")["status"] == "locked"
            return "propose_experiment_run", {
                "series_id": self.series_id, "experiment_script": EXPERIMENT,
                "hypothesis_delta": "仅按问题与候选文本的词项重合度排序，检验漏选是否可改善。",
            }
        assert self._result(messages, "propose_experiment_run")["status"] == "awaiting_approval"
        return "请核对脚本后批准第 1 轮实验。"

    def _interpret(self, messages, research):
        assert research["phase"] == "validation" and "validation" in research["methods"]
        if self.step == 1:
            return "read_research_experiment", {"attempt_id": self.attempt}
        result = self._result(messages, "read_research_experiment")
        assert result["status"] == "completed" and result["evidence_id"]
        assert result["metrics"]["values"] == {"hit_count": 2, "missing": 1, "misused": 1}
        diagnosis = "第一组正确片段未进入上下文；第二组正确片段已在上下文中，回答仍误用。"
        ids = [result["evidence_id"]]
        if self.step == 2:
            return "update_research_map", {
                "action": "save", "node_id": result["target_node_id"], "status": "resolved",
                "node_reason": diagnosis, "conclusion": RECOMMENDATION, "evidence_ids": ids,
                "reason": "依据固定原文与真实实验修订建议",
            }
        if self.step == 3:
            return "submit_research_delivery", {
                "title": "问答错因诊断与重排建议",
                "diagnosis": diagnosis, "recommendations": RECOMMENDATION,
                "limitations": "夹具只改变排序，没有重新生成回答。实验回执固定输入、脚本和镜像，可在实验页复现。",
                "source_version_ids": [self.source["version_id"]], "evidence_ids": ids,
            }
        raise AssertionError("提交成果后应停在固定验收状态，不再调用模型")


DESIGN = {
    "hypothesis": "提升候选召回能够减少上下文遗漏，影响策略选择",
    "baseline_plan": "第一轮使用未经修改的现有排序基线",
    "controlled_variables": "固定原始样本和随机种子，仅改变排序权重",
    "data_validity": "使用固定的多类问题，留出集答案不供候选读取",
    "verifier_checks": "独立核对每条记录的完整性及真实命中数",
}
