"""G09 隔离联调。复用测试库和临时工作区，仅预置公开文章与两组已锁定的实验。"""

import json
import os
import signal
from pathlib import Path
from uuid import uuid4

from fastapi.testclient import TestClient
from multi_runtime_server import main
from redis import Redis
from sqlalchemy import text

from knowledgeops_agent.app.runs.queue import create_queue
from knowledgeops_agent.persistence.redis import database_namespace
from knowledgeops_agent.research import experiments


def seed(app, services, temp, vault, owned):
    with services.engine.connect() as conn:
        queue = conn.scalar(text("SELECT current_schema()"))
    assert queue.startswith("exec56_") and services.settings.external_mcp_enabled
    services.experiment_queue = create_queue(os.environ["TEST_REDIS_URL"], queue_name=queue)
    cleanup.update(queue=queue, namespace=database_namespace(services.engine))
    kb = services.knowledge
    kb.grant_direct("fixture")
    draft = kb.create_draft("fixture", [
        dict(action="create", title="检索评测基线", body="相同数据集上比较召回率和尾延迟。")
    ])
    kb.publish(draft["id"], idempotency_key="fixture")

    with TestClient(app, base_url="http://127.0.0.1") as c:
        def post(path, **body):
            response = c.post(path, json=body)
            response.raise_for_status()
            return response.json()

        chat = post("/api/conversations", title="检索评测策略对照")["id"]
        owned.add(("conv_events", chat))
        task = post(f"/api/conversations/{chat}/research-task", auto_run=False,
                    operation_id="start", goal="比较不同召回策略的准确率和耗时")
        base = "/api/research-tasks/" + task["id"]
        node = post(
            base + "/map", operation_id="node", expected_control_version=task["control_version"],
            expected_revision_id=task["head"]["id"],
            operation=dict(action="save", node=dict(
                question="召回数量对准确率的影响？", criteria="固定采样种子，对比同一评测集的结果。"
            )),
        )["map"]["nodes"][0]["id"]

        def locked_series(title):
            key = uuid4().hex
            jobs = services.jobs
            run = jobs.enqueue(chat, "创建对照系列", request_key=key)
            owned.add(("events", run["id"]))
            assert jobs.claim("fixture", run_id=run["id"], generation=run["generation"])
            try:
                sid = experiments.create_series(
                    jobs, run["id"], "fixture", key, node, title, "比较检索策略与召回质量。",
                    "import json\nopen('out/metrics.json','w').write(json.dumps({'score':1}))\n",
                    dict(primary_metric="score", direction="maximize", seed=42, constraints=[]),
                    design_plan=dict(
                        hypothesis="增加召回数量可提高准确率。",
                        baseline_plan="以十条候选作为参照。",
                        controlled_variables="固定输入数据和采样种子，仅修改候选数量。",
                        data_validity="保留独立验证集，不向候选公开。",
                        verifier_checks="检查候选与期望结果的交集。",
                    ),
                    runtime_profile="cpu-lite",
                )["id"]
            finally:
                jobs.finish(run["id"], "fixture", status="completed")
            post(base + f"/experiment-series/{sid}/lock", operation_id=uuid4().hex,
                 expected_control_version=c.get(base).json()["control_version"])
            return sid

        marker = Path(os.environ["EXEC56_FIXTURE_FILE"])
        assert marker.parent == Path("/tmp") and marker.name.startswith("exec56-")
        fixture = dict(task=task["id"], branch=task["main_branch_id"],
                       direct=locked_series("召回策略基线 · 直接入队"),
                       review=locked_series("候选重排对照 · 人工批准"))
        marker.write_text(json.dumps(fixture))


def terminate(*_):
    raise SystemExit(0)


if __name__ == "__main__":
    signal.signal(signal.SIGTERM, terminate)
    cleanup = {}
    try:
        main(seed, "EXEC56_FIXTURE_FILE", "exec56")
    finally:
        # 只回收当前随机 schema 的独立队列及命名空间，绝不清空整个 Redis 库。
        if cleanup:
            with Redis.from_url(os.environ["TEST_REDIS_URL"]) as redis:
                queue = cleanup["queue"]
                redis.unlink(queue, "_kombu.binding." + queue)
                for key in list(redis.scan_iter(cleanup["namespace"] + ":*")):
                    redis.unlink(key)
