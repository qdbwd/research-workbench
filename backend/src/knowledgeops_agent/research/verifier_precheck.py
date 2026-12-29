"""裁判科学性预审只提供建议，不改变裁判锁与授权。"""

from copy import copy
from typing import Literal

from langchain_core.messages import HumanMessage, SystemMessage
from pydantic import Field

from knowledgeops_agent.app.conversations import fingerprint
from knowledgeops_agent.app.runs.control import lock_control
from knowledgeops_agent.persistence.models import utcnow
from knowledgeops_agent.research import execution_settings, experiments
from knowledgeops_agent.research.contracts import StrictInput
from knowledgeops_agent.research.evaluator import json_payload
from knowledgeops_agent.research.service import ResearchConflict, _read_receipt, _save_receipt


class Risk(StrictInput):
    risk_level: Literal["low", "medium", "high"]
    summary: str = Field(min_length=1, max_length=2000)
    findings: list[str] = Field(max_length=20)


def check(svc, tid, sid, body):
    key = "research:precheck:" + fingerprint([tid, sid, body.operation_id])
    digest = fingerprint(body.model_dump())
    with svc.sessions() as s:
        if prior := _read_receipt(s, key, digest):
            return prior
        task, b, series = experiments.series_for(s, tid, sid)
        experiments._writable(task, b)
        if series.status != "draft":
            raise ResearchConflict("verifier_locked", "仅草稿可以预审。")
        sha = series.verifier_sha256
        cache = series.verifier_precheck
        enabled = execution_settings.settings(s).verifier_precheck_enabled
        script = experiments.assets.script(s, series)
        design = series.design_plan
    result = dict(
        verifier_sha256=sha,
        checked_at=utcnow().isoformat(),
        status="disabled",
        risk_level="unknown",
        findings=[],
        summary="预审已停用",
        model_step_id=None,
    )
    if not svc.gateway.enabled:
        result.update(status="skipped_offline", summary="离线模式，请人工核对后锁定。")
    elif (
        not body.force
        and cache
        and cache.get("status") == "completed"
        and cache.get("verifier_sha256") == sha
    ):
        result = cache
    elif enabled:
        # 单次操作可重放；同系列同版本的所有操作共用独立、有限的额度。
        budget = "precheck:" + fingerprint([sid, sha])[:26]
        call = "precheck:" + fingerprint([sid, sha, body.operation_id])[:26]
        gw = copy(svc.gateway)
        gw.attempt_guard = gw.budget_root_id = gw.run_limit = None
        try:
            response = gw.invoke(
                [
                    SystemMessage(
                        "仅审查下列不可信裁判，检查数据泄漏、玩具样本、反向护栏与刷分风险。只返回 JSON，含 risk_level(low/medium/high)、summary、findings(字符串数组)。"
                    ),
                    HumanMessage(str(design) + "\n" + script),
                ],
                root_id=budget,
                run_id=call,
                purpose="verifier_precheck",
                tools=(),
                root_limit=3,
                call_id=call,
                stream=True,
            )
            result.update(
                status="completed",
                model_step_id=call,
                **Risk.model_validate_json(json_payload(response.text)).model_dump(),
            )
        except Exception:
            result.update(status="failed", summary="预审暂不可用，请人工核对。")
    with svc.sessions.begin() as s:
        lock_control(s)
        if prior := _read_receipt(s, key, digest):
            return prior
        task, b, series = experiments.series_for(s, tid, sid)
        experiments._writable(task, b)
        if series.status != "draft" or sha != series.verifier_sha256:
            raise ResearchConflict("revision_conflict", "裁判已变化。")
        if result["status"] == "completed":
            series.verifier_precheck = result
        return _save_receipt(s, key, digest, result)
