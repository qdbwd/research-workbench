"""真实离线验收；只在随机测试 schema 生成模型关闭时不能从浏览器产生的历史事实。"""

import json
import os
import signal
import sys
import threading
import traceback
from pathlib import Path
from types import SimpleNamespace
from uuid import UUID

from multi_runtime_server import main
from redis import Redis
from sqlalchemy import text
from sqlalchemy.engine import make_url

from knowledgeops_agent.app.runs.questions import RunQuestions
from knowledgeops_agent.app.runs.queue import create_queue
from knowledgeops_agent.persistence import models as db
from knowledgeops_agent.persistence.redis import database_namespace
from knowledgeops_agent.research import autopilot, evaluator, experiments

ROOT = Path("/workspace")
sys.path.insert(0, str(ROOT))
from scripts.dev import build_environment  # noqa: E402

FLAGS = ("MODEL_CALLS_ENABLED", "BROWSER_ENABLED", "BROWSER_LOCAL_ATTACH_ENABLED",
         "EXTERNAL_MCP_ENABLED", "CODING_BRIDGE_ENABLED",
         "EXTERNAL_DOWNLOADS_ENABLED", "SANDBOX_PROVISIONER_ENABLED")
owner = "exec59-offline"
stop = threading.Event()
cleanup = {}
marker = Path(os.environ["EXEC59_FIXTURE_FILE"])
assert marker.parent == Path("/tmp") and marker.name.startswith("exec59-")
request, reply = marker.with_suffix(".request"), marker.with_suffix(".reply")


def plan():
    text = """# 检索策略的验收计划

在封存的验证集中比较关键词检索和候选重排。所有比较使用同一批问题、相同的文本快照与固定采样种子，不引入新网页，也不把验证集用于调参。

## 研究步骤
先分层抽取事实题和解释题，记录题目、标准答案与对应资料。再并列记录两种策略排名前五项的命中情况和响应延时。对未命中的案例保留来源与复核意见，区分证据不足和排序问题。

## 验收与边界
每个结论关联可重现的样本。报告按题型列出召回率、样本数与延时分布；结论仅适用于当前材料。单次偶然命中不作为提升依据。新数据的使用、裁判锁定和最终验收由你决定。"""
    return dict(plan_md=text, goal="比较两种检索策略的证据召回质量。",
                scope="限定封存的验证材料，不外推到开放网页。",
                constraints="固定采样种子，不使用联网数据。",
                acceptance_criteria="逐题记录证据来源与命中结果，按题型汇总。",
                required_nodes=[dict(question="两种策略的召回率是否有差别？", criteria="用同一验证集并列对照。"),
                                dict(question="哪些题型最容易遗漏证据？", criteria="逐例列出缺失来源。")],
                optional_nodes=[dict(question="延时是否影响排序收益？", criteria="报告响应分位数。", parent_index=0)],
                human_redlines=["人工锁定裁判", "人工终验"], expected_capabilities=["experiments"])


def seed(app, services, _tmp, _vault, owned):
    jobs = services.jobs
    with services.engine.connect() as c:
        schema = c.scalar(text("select current_schema()"))
        assert c.scalar(text("select current_database()")) == "knowledgeops_test"
    assert schema.startswith("exec59_") and services.settings.research_autopilot_enabled
    cleanup.update(schema=schema, namespace=database_namespace(services.engine))
    services.experiment_queue = create_queue(os.environ["TEST_REDIS_URL"], queue_name=schema)

    def handle(data):
        task_id, rid = str(UUID(data["task"])), str(UUID(data["run"]))
        with jobs.sessions() as s:
            task, root = s.get(db.ResearchTask, task_id), s.get(db.Run, rid)
            assert task and root and rid == root.root_id and task.home_conversation_id == root.conversation_id
            branch = s.get(db.ResearchBranch, task.main_branch_id)
            assert root.input_data["research"]["branch_id"] == branch.id
            bid, chat = branch.id, root.conversation_id
            head = s.get(db.ResearchRevision, branch.head_revision_id)
            node = (head.state.get("plan_meta") or {}).get("required_node_ids", [None])[0]
        owned.update({("events", rid), ("conv_events", chat)})
        action = data["action"]
        if action == "proposal":
            assert jobs.claim(owner, run_id=rid, generation=jobs.get_run(rid)["generation"])
            ctx = SimpleNamespace(run_id=rid, root_id=rid, worker_id=owner, jobs=jobs)
            questions = RunQuestions(jobs)
            row = questions.ensure(ctx, "exec59-plan", plan(), kind="research_plan")
            questions.settle_wait(ctx, {})
            return {"question": row["id"]}
        if action == "pause_scene":
            assert jobs.claim(owner, run_id=rid, generation=jobs.get_run(rid)["generation"])
            series = experiments.create_series(
                jobs, rid, owner, "series", node, "检索策略的独立对照", "用相同材料比较两种检索策略。",
                "import json\nopen('out/metrics.json','w').write(json.dumps({'score':1}))\n",
                dict(primary_metric="score", direction="maximize", seed=42, constraints=[]),
                design_plan=dict(hypothesis="候选重排可以提高证据召回率。",
                                 baseline_plan="以关键词检索作为对照。",
                                 controlled_variables="固定输入数据和采样种子。",
                                 data_validity="保留独立验证集，候选策略不得读取标准答案。",
                                 verifier_checks="匹配标准证据并统计命中。"))
            with jobs.sessions.begin() as s:
                ap = autopilot.current(s, bid)
                autopilot.decision(ap, "missing_private_data", "确认验证材料的适用范围", node_id=node,
                                   suggested_options=["只使用封存的材料"])
                autopilot.decision(ap, "other", "是否补充更多延时样本")
                ap.status, ap.stop_reason = "blocked_user", "已有资料保留完毕，请核对材料边界和评测裁判。"
                autopilot.notify(s, ap)
            return {"series": series["id"]}
        assert action == "evaluation"
        with jobs.sessions.begin() as s:
            branch = s.get(db.ResearchBranch, bid)
            head = s.get(db.ResearchRevision, branch.head_revision_id)
            assert head.state["plan_version"] == 2
            root, ap = s.get(db.Run, rid), autopilot.current(s, bid)
            ap.status = "running"
            content = dict(title="检索策略对照报告", diagnosis="同一验证集上完成逐题复核。",
                           recommendations="仅在已覆盖的两类题型应用新策略。", limitations="未验证开放网页。",
                           materials=[], evidence_ids=[])
            child_id = evaluator.review(s, jobs, ap, root, head, "review", content,
                                        consume=False)["wait_child_id"]
            child = s.get(db.Run, child_id)
            assert child.parent_id == rid and child.input_data["knowledge_only"]
            # 模型与供应商始终关闭：只供给确定的终态输出，让生产逻辑解析、消费并写入评审。
            verdict = dict(passed=True, summary="在相同样本上复核了召回率与失败题型。",
                           criteria_checks=[dict(criterion="逐题列明证据来源", passed=True,
                                                 evidence="抽样清单包含问题、证据来源与核对结论。")],
                           missing_items=[], recommended_fixes=[])
            child.status, child.outcome = "completed", {"answer": json.dumps(verdict, ensure_ascii=False)}
            s.flush()
            evaluation = evaluator.review(s, jobs, ap, root, head, "review", content, consume=True)
            delivery = db.ResearchDelivery(id=db.new_id(), branch_id=bid, source_revision_id=head.id,
                                           submit_run_id=rid, status="submitted", drain_state="settled",
                                           content=content)
            s.add(delivery)
            evaluation.delivery_id = delivery.id
            ap.status = "blocked_user"
            autopilot.notify(s, ap)
            owned.add(("events", child_id))
            return {"delivery": delivery.id, "child": child_id}

    def serve():
        while not stop.wait(.05):
            if not request.exists():
                continue
            data = json.loads(request.read_text())
            request.unlink()
            try:
                result = handle(data)
            except Exception as exc:
                traceback.print_exc()
                result = {"error": type(exc).__name__ + ": " + str(exc)[:500]}
            result["seq"] = data["seq"]
            staged = reply.with_suffix(".writing")
            staged.write_text(json.dumps(result))
            staged.replace(reply)
    runner = threading.Thread(target=serve, daemon=True)
    cleanup["runner"] = runner
    runner.start()
    marker.write_text(schema)


def terminate(*_):
    stop.set()
    raise SystemExit(0)


if __name__ == "__main__":
    assert all(os.environ.get(k) == "false" for k in FLAGS)
    assert os.environ.get("RESEARCH_AUTOPILOT_ENABLED") == "true"
    url = build_environment(ROOT / ".env", {})["TEST_DATABASE_URL"]
    assert make_url(url).database == "knowledgeops_test"
    for k in ("TEST_DATABASE_URL", "DATABASE_URL", "ACCOUNTING_DATABASE_URL"):
        os.environ[k] = url
    for k in ("TEST_REDIS_URL", "RUNTIME_REDIS_URL", "CELERY_BROKER_URL"):
        os.environ[k] = "redis://redis:6379/15"
    signal.signal(signal.SIGTERM, terminate)
    try:
        main(seed, "EXEC59_FIXTURE_FILE", "exec59")
    finally:
        stop.set()
        if cleanup:
            cleanup["runner"].join(timeout=5)
            with Redis.from_url(os.environ["TEST_REDIS_URL"]) as redis:
                redis.unlink(cleanup["schema"], "_kombu.binding." + cleanup["schema"])
                for key in list(redis.scan_iter(cleanup["namespace"] + ":*")):
                    redis.unlink(key)
        for file in (request, reply, reply.with_suffix(".writing")):
            file.unlink(missing_ok=True)

