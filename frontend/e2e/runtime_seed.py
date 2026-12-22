import os
from pathlib import Path
from uuid import uuid4


def seed(app, services, temp, vault, owned):
    """仅预置隔离分支和可重复的历史状态。路由、文件、日志与入仓均为真实生产代码。"""
    from datetime import timedelta

    from fastapi.testclient import TestClient

    from knowledgeops_agent.core import runtime_profiles
    from knowledgeops_agent.persistence.models import ResearchExperiment, utcnow
    from knowledgeops_agent.research import experiment_assets, experiments
    from knowledgeops_agent.research.runners import RunnerResult

    def ok(response):
        response.raise_for_status()
        return response.json()

    with TestClient(app, base_url="http://127.0.0.1") as c:
        chat = ok(c.post("/api/conversations", json={"title": "多环境实验实况"}))["id"]
        owned.add(("conv_events", chat))
        task = ok(
            c.post(
                f"/api/conversations/{chat}/research-task",
                json={
                    "auto_run": False,
                    "operation_id": "exec52-start",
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

        sid = series("批量对照 · 运行记录", "cpu-lite")
        ok(
            c.post(
                base + "/experiment-series/" + sid + "/lock",
                json={
                    "operation_id": "lock",
                    "expected_control_version": ok(c.get(base))["control_version"],
                },
            )
        )
        runtime_profiles.EXCHANGE = temp / "exchange"  # 仅替换独立测试进程的文件根目录
        ids = {}
        for label, state in [
            ("显存上限对照", "failed"),
            ("已完成的模型权重", "completed"),
            ("正在处理评测批次", "running"),
            ("显卡队列观察", "approved"),
            ("辅助脚本审批", "awaiting_approval"),
        ]:
            item = call(
                experiments.propose_run,
                sid,
                label,
                "print('开始评测')\n",
                helper_files=[{"path": "lib/score.py", "content": "def score():\n    return 42\n"}],
            )
            eid = item["id"]
            ids[state] = eid
            with services.sessions.begin() as db:
                row = db.get(ResearchExperiment, eid)
                row.status = state
                if state == "failed":
                    row.failure_category = "gpu_oom"
                    row.verdict = "crash"
                if state in ("running", "approved", "failed"):
                    row.runtime_profile = "gpu-pytorch"
                    row.queue_pool = "gpu"
                if state == "approved":
                    row.approved_at = utcnow()
                if state == "running":
                    row.log_relpath = eid + "/logs/stage1.log"
                    folder = runtime_profiles.EXCHANGE / eid / "logs"
                    folder.mkdir(parents=True)
                    (folder / "stage1.log").write_text(
                        "第一阶段正在处理真实样本\n", encoding="utf8"
                    )
                    (folder / "stage2.log").write_bytes(b"")
                    row.receipt = {"execution_stage": "stage1"}
                if state == "completed":
                    data = b"offline-test-weights"
                    source = vault / ".exp-staging" / eid
                    source.mkdir(parents=True)
                    (source / "weights.bin").write_bytes(data)
                    row.export_staging_relpath = ".exp-staging/" + eid
                    row.export_bytes = len(data)
                    row.export_expires_at = utcnow() + timedelta(hours=72)
                    row.receipt = {
                        "export": {
                            "bytes": len(data),
                            "file_count": 1,
                            "sample_paths": ["weights.bin"],
                        }
                    }
                    row.artifacts = experiment_assets.publish(
                        db,
                        sid,
                        eid,
                        RunnerResult(stdout="归档输出：评测结束\n".encode(), artifacts={}),
                    )
        draft_id = series("待修订 · 挂载评测集", "cpu-science")
        upload = ok(
            c.post(
                "/api/compute-assets/uploads",
                json={
                    "filename": "sample.txt",
                    "expected_bytes": 4,
                    "name": "评测子集",
                    "category": "dataset",
                },
            )
        )
        path = "/api/compute-assets/uploads/" + upload["upload_id"]
        ok(
            c.put(
                path + "/chunks/0",
                content=b"data",
                headers={"content-type": "application/octet-stream"},
            )
        )
        ok(c.post(path + "/complete", json={}))
        import json

        marker = Path(os.environ["EXEC52_FIXTURE_FILE"])
        if marker.parent != Path("/tmp") or not marker.name.startswith("exec52-"):
            raise RuntimeError("invalid local fixture path")
        marker.write_text(
            json.dumps(
                dict(
                    task=task["id"],
                    branch=task["main_branch_id"],
                    chat=chat,
                    series=sid,
                    draft=draft_id,
                    runs=ids,
                )
            ),
            encoding="utf8",
        )
