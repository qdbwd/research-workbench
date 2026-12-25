"""F11 串行离线服务。复用临时库迁移、工作区、真实应用和资源清理。"""

import json
import signal
import threading
from multi_runtime_server import main
import os
from pathlib import Path
from uuid import uuid4


def seed(app, services, temp, vault, owned):
    # 复用真实生产路由建会话和地图。测试仅替代外部编程工具，不启动任务 worker。
    from fastapi.testclient import TestClient
    from sqlalchemy import text
    from knowledgeops_agent.app.runs.queue import create_queue
    from knowledgeops_agent.research import experiments
    from knowledgeops_agent.coding_bridge.service import propose_coding_delegation

    with services.engine.connect() as conn:
        queue = conn.scalar(text("SELECT current_schema()"))
    assert queue.startswith("exec54_")
    services.experiment_queue = create_queue(os.environ["TEST_REDIS_URL"], queue_name=queue)

    def ok(response):
        response.raise_for_status()
        return response.json()

    with TestClient(app, base_url="http://127.0.0.1") as c:
        chat = ok(c.post("/api/conversations", json={"title": "检索评测 · 外部协同编码"}))["id"]
        owned.add(("conv_events", chat))
        task = ok(
            c.post(
                f"/api/conversations/{chat}/research-task",
                json={
                    "auto_run": False,
                    "operation_id": "exec54-start",
                    "goal": "比较小批量与基线的检索正确率",
                },
            )
        )
        base = "/api/research-tasks/" + task["id"]
        node = ok(
            c.post(
                base + "/map",
                json={
                    "operation_id": "node",
                    "expected_control_version": task["control_version"],
                    "expected_revision_id": task["head"]["id"],
                    "operation": {
                        "action": "save",
                        "node": {
                            "question": "批大小对召回率有何影响？",
                            "criteria": "固定评测子集，对比相同裁判分数",
                        },
                    },
                },
            )
        )["map"]["nodes"][0]["id"]

        def call(fn, *args, **kwargs):
            key = uuid4().hex
            jobs = services.jobs
            run = jobs.enqueue(chat, "离线实验记录", request_key=key)
            owned.add(("events", run["id"]))
            if not jobs.claim("fixture", run_id=run["id"], generation=run["generation"]):
                raise RuntimeError("无法建立测试轮次")
            try:
                return fn(jobs, run["id"], "fixture", key, *args, **kwargs)
            finally:
                jobs.finish(run["id"], "fixture", status="completed")

        plan = dict(
            hypothesis="相同样本上减小批大小可保持召回率。",
            baseline_plan="固定相同随机种子作为参照。",
            controlled_variables="仅修改每次处理的样本数量。",
            data_validity="留出数据仅供裁判读取以避免泄露。",
            verifier_checks="独立裁判核对样本与期望答案。",
        )

        def series(title, profile):
            return call(
                experiments.create_series,
                node,
                title,
                "比较召回率与计算开销。",
                "import json\nopen('out/metrics.json','w').write(json.dumps({'score':1}))\n",
                {"primary_metric": "score", "direction": "maximize", "seed": 42, "constraints": []},
                design_plan=plan,
                runtime_profile=profile,
            )["id"]

        sid = series("检索召回率与计算开销对照", "cpu-lite")
        marker = Path(os.environ["EXEC54_FIXTURE_FILE"])
        if marker.parent != Path("/tmp") or not marker.name.startswith("exec54-"):
            raise RuntimeError("invalid fixture marker")
        marker.write_text(
            json.dumps(
                dict(
                    task=task["id"],
                    branch=task["main_branch_id"],
                    chat=chat,
                    series=sid,
                    root=str(temp),
                )
            )
        )

    def proposals():
        # 仅在浏览器完成配对与锁定后，由离线运行调用真实提议工具。
        for i in range(2):
            trigger = temp / f"propose-{i}"
            while not trigger.exists():
                if not temp.exists():
                    return
                threading.Event().wait(0.2)
            call(propose_coding_delegation, sid, "candidate", "检查实验基线，等待用户决定是否继续")
            (temp / f"proposed-{i}").touch()

    threading.Thread(target=proposals, daemon=True).start()


if __name__ == "__main__":

    def terminate(*_args):
        raise SystemExit(0)

    signal.signal(signal.SIGTERM, terminate)
    main(seed, "EXEC54_FIXTURE_FILE", "exec54")
