"""交付两道关。短事务派发独立子图，重入时只消费绑定本次提案及修订的回执。"""

import json
import re

from pydantic import Field, ValidationError
from sqlalchemy import func, select, update

from knowledgeops_agent.app.conversations import fingerprint
from knowledgeops_agent.harness.subagents.registry import (
    EVALUATOR_BUILTIN_ID,
    evaluator_definition,
    is_evaluator,
)
from knowledgeops_agent.persistence import models as db
from knowledgeops_agent.research import autopilot as auto
from knowledgeops_agent.research import maps
from knowledgeops_agent.research.contracts import StrictInput
from knowledgeops_agent.research.execution_settings import settings

BUDGET = dict(model_requests=12, tool_calls=25, searches=0, active_seconds=300)


class Criterion(StrictInput):
    criterion: str = Field(min_length=1)
    passed: bool
    evidence: str


class Verdict(StrictInput):
    passed: bool
    summary: str = Field(min_length=1)
    criteria_checks: list[Criterion]
    missing_items: list[str]
    recommended_fixes: list[str]


def json_payload(value):
    """只剥完整包围 JSON 的外层代码块；夹带指令、尾随文本仍按无效回执处理。"""
    if isinstance(value, str) and (
        m := re.fullmatch(
            r"\s*```(?:json)?[ \t]*\r?\n(.*?)\r?\n```\s*", value, re.IGNORECASE | re.DOTALL
        )
    ):
        return m[1]
    return value


def consume_notice(s, root_id, child_id):
    s.flush()
    s.execute(
        update(db.ChildNotification)
        .where(
            db.ChildNotification.root_id == root_id,
            db.ChildNotification.run_id == child_id,
            db.ChildNotification.consumed_at.is_(None),
        )
        .values(consumed_at=db.utcnow())
    )


def interrupt(s, jobs, ap, root):
    """只撤回本次推进自己的独立评审。正在执行的子图由已有取消栅栏收尾。"""
    for e in s.scalars(
        select(auto.Evaluation).where(
            auto.Evaluation.autopilot_session_id == ap.id,
            auto.Evaluation.parent_run_id == root.id,
            auto.Evaluation.status == "running",
        )
    ):
        child = s.get(db.Run, e.evaluator_run_id)
        if not is_evaluator(child) or child.parent_id != root.id:
            raise ValueError("评审运行身份不一致，无法撤回其他子任务。")
        e.status, e.completed_at = "interrupted", db.utcnow()
        jobs.cancel(child.id, session=s)
        consume_notice(s, root.id, child.id)


def parse(answer):
    try:
        v = Verdict.model_validate_json(json_payload(answer))
        if (
            not v.criteria_checks
            or v.missing_items
            or not all(c.passed and c.evidence.strip() for c in v.criteria_checks)
        ):
            v.passed = False
        return v.model_dump()
    except (ValidationError, TypeError):
        return dict(
            passed=False,
            summary="评审未提供可核验的结构化结论。",
            criteria_checks=[],
            missing_items=["缺少有效验收依据"],
            recommended_fixes=["逐项补证后重审"],
        )


def hard_check(s, ap, head, content):
    from knowledgeops_agent.research.experiments import blockers

    gaps = ["未完成必答议题：" + n["question"] for n in auto.remaining(ap, maps.load(s, head))]
    for field in ("title", "diagnosis", "recommendations"):
        if not str(content.get(field) or "").strip():
            gaps.append("缺少 " + field)
    for item in blockers(s, ap.branch_id, include_approved=True):
        gaps.append(f"{item['kind']} 未收尾 {item['id']} {item['status']}")
    for cls in (db.ResearchExperiment, db.CodingDelegation):
        for key in s.scalars(
            select(cls.id).where(cls.branch_id == ap.branch_id, cls.status == "awaiting_approval")
        ):
            gaps.append("待审批：" + key)
    job = db.ExternalDownloadJob
    for key in s.scalars(
        select(job.id).where(
            job.research_task_id == ap.task_id,
            job.conversation_id == ap.conversation_id,
            job.status.in_(("awaiting_approval", "queued", "downloading", "verifying")),
        )
    ):
        gaps.append("下载未完成：" + key)
    if gaps:
        raise ValueError("；".join(gaps))


def review(s, jobs, ap, root, head, call_id, content, *, consume):
    key = "eval:" + fingerprint([root.id, call_id])
    digest = fingerprint([head.id, content])
    child = s.scalar(select(db.Run).where(db.Run.request_key == key))
    if not child:
        if consume or ap.status != "running":
            raise ValueError("请先处理当前评审。")
        from knowledgeops_agent.app.runs.children import unsettled_children

        if unsettled_children(s, root.id):
            raise ValueError("请先收齐子任务结果。")
        nodes = maps.load(s, head)
        attempts = s.scalars(
            select(db.ResearchExperiment)
            .where(db.ResearchExperiment.branch_id == ap.branch_id)
            .order_by(db.ResearchExperiment.created_at.desc())
            .limit(12)
        )
        payload = dict(
            plan_md=head.state.get("plan_md", ""),
            brief=head.state["brief"],
            map=[
                {
                    k: n[k]
                    for k in ("id", "question", "required", "status", "criteria", "conclusion")
                }
                for n in nodes.values()
            ],
            experiments=[
                dict(id=a.id, series_id=a.series_id, verdict=a.verdict, metrics=a.metrics)
                for a in attempts
            ],
            delivery=content,
        )
        child = db.Run(
            id=db.new_id(),
            root_id=root.id,
            parent_id=root.id,
            origin="subagent",
            kind="research",
            checkpoint_id=db.new_id(),
            generation=root.generation,
            request_key=key,
            conversation_id=root.conversation_id,
            task=json.dumps(payload, ensure_ascii=False),
            input_data=dict(
                system_role=EVALUATOR_BUILTIN_ID,
                subagent=evaluator_definition(),
                evaluation_digest=digest,
                publication_mode="preview",
                delegation=False,
                knowledge_only=True,
                source_ids=[],
                research=root.input_data["research"],
            ),
            budgets=BUDGET.copy(),
            created_at=jobs.now(),
        )
        s.add(child)
        s.flush()
        e = auto.Evaluation(
            task_id=ap.task_id,
            branch_id=ap.branch_id,
            autopilot_session_id=ap.id,
            parent_run_id=root.id,
            evaluator_run_id=child.id,
            source_revision_id=head.id,
            plan_version=head.state.get("plan_version", 0),
            round_no=1
            + s.scalar(
                select(func.count())
                .select_from(auto.Evaluation)
                .where(auto.Evaluation.autopilot_session_id == ap.id)
            ),
        )
        s.add(e)
        s.add(
            db.RunDispatch(run_id=child.id, generation=child.generation, next_attempt_at=jobs.now())
        )
        ap.status = "evaluating"
        s.flush()
        jobs._event(s, child, "queued", {"status": "queued"})
        jobs._event(
            s,
            root,
            "delegated",
            {"child_id": child.id, "agent_name": EVALUATOR_BUILTIN_ID, "agent_revision": 1},
        )
        auto.notify(s, ap)
    if child.parent_id != root.id or child.input_data.get("evaluation_digest") != digest:
        raise ValueError("评审内容或基准已变化，请重新申报。")
    if not consume:
        return {"wait_child_id": child.id}
    e = s.scalar(select(auto.Evaluation).where(auto.Evaluation.evaluator_run_id == child.id))
    if (
        not e
        or e.status != "running"
        or child.status
        not in ("completed", "cancelled", "failed", "budget_exhausted", "interrupted")
    ):
        raise ValueError("评审仍在进行或已失效。")
    consume_notice(s, root.id, child.id)
    verdict = parse(child.outcome.get("answer", "") if child.status == "completed" else "")
    e.completed_at = db.utcnow()
    e.verdict_json = verdict
    if verdict["passed"]:
        e.status = "passed"
        return e
    e.status = "rejected"
    ap.status = "running"
    ap.eval_rejection_count += 1
    if ap.eval_rejection_count >= settings(s).max_eval_rejections:
        auto.halt(ap, "独立评审连续未通过，请人工核对。", "evaluation_dispute")
    auto.notify(s, ap)
    return {"rejected": verdict}
