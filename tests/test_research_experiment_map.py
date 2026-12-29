"""EXEC-37 E06–E08：真实分支、控制事务与地图；仅隔离计算由可控替身完成。"""

from concurrent.futures import ThreadPoolExecutor
from io import BytesIO
from threading import Event
from zipfile import ZipFile

import pytest
from fixtures.research_revisions import append_legacy_brief
from test_research_execution import client as research_client
from test_research_execution import create_task
from test_research_execution import services as research_services
from test_research_experiments import (
    action,
    draft,
    enable_sandbox,
    lock,
    propose,
    runner_result,
)
from test_research_map import update_node

from knowledgeops_agent.app.runs.worker import execute_research_experiment
from knowledgeops_agent.research import experiments
from knowledgeops_agent.research.experiment_scope import (
    compute_ancestor_digest,
    compute_brief_digest,
)
from knowledgeops_agent.research.runners import FakeExperimentRunner, RunnerResult
from knowledgeops_agent.research.service import ResearchConflict

client = research_client
services = research_services


def _create_node(client, base, label, parent=None):
    node = {"question": f"实验主题 {label}", "criteria": "比较固定样本", "parent_id": parent}
    response = update_node(client, client.get(base).json(), f"node-{label}", node)
    assert response.status_code == 200, response.text
    [result] = [n for n in response.json()["map"]["nodes"] if n["question"] == node["question"]]
    return {**node, "id": result["id"]}


def _map_node(client, base, node, revision=None):
    response = client.get(base + "/map", params={"revision_id": revision} if revision else {})
    assert response.status_code == 200, response.text
    return next(n for n in response.json()["nodes"] if n["id"] == node["id"])


def _locked_series(client, services, chat, base, node):
    series = draft(services, chat, node["id"], call=f"create-{node['id']}", inputs=[
        {"name": "answers.csv", "kind": "inline_text", "content": "42", "visibility": "verifier_only"},
    ])
    return lock(client, base, series["id"])["id"]


def _approved(client, services, chat, base, series_id, tag):
    run = propose(services, chat, series_id, call=f"propose-{tag}")
    result = action(client, base, run["id"], "approve")
    assert result["status"] == "approved"
    return run["id"]


def _command(client, base, operation_id):
    task = client.get(base).json()
    return {"operation_id": operation_id, "expected_revision_id": task["head"]["id"],
            "expected_control_version": task["control_version"]}


def test_e06_two_slots_sibling_handoff_and_collection_do_not_cancel_second(client, services, tmp_path):
    dispatched = enable_sandbox(services, tmp_path)
    chat, task = create_task(client)
    base = f"/api/research-tasks/{task['id']}"
    parent = _create_node(client, base, "上级")
    a, b, c, d = [_create_node(client, base, tag, parent["id"]) for tag in "ABCD"]
    attempts = [
        _approved(client, services, chat, base, _locked_series(client, services, chat, base, n), tag)
        for n, tag in ((a, "A"), (b, "B"), (d, "D"))
    ]
    assert dispatched == attempts
    entered, release = [Event(), Event()], [Event(), Event()]

    def execute(index):
        def compute(_request):
            entered[index].set()
            assert release[index].wait(30)
            return runner_result()

        return execute_research_experiment(
            attempts[index], services=services, runner=FakeExperimentRunner(callback=compute),
        )

    def status(index):
        return client.get(f"{base}/experiments/{attempts[index]}").json()["status"]

    # 三次调用的是生产执行入口，不靠测试自己的线程池上限冒充两个实验槽。
    with ThreadPoolExecutor(max_workers=3) as pool:
        first = pool.submit(execute, 0)
        try:
            assert entered[0].wait(10)
            second = pool.submit(execute, 1)
            assert entered[1].wait(10)
            assert [status(0), status(1)] == ["running", "running"]
            third = FakeExperimentRunner(callback=lambda _: runner_result())
            assert pool.submit(
                execute_research_experiment, attempts[2], services=services, runner=third,
            ).result(timeout=5) is None
            assert status(2) == "approved" and not third.calls
            assert _map_node(client, base, b)["experiment_summary"]["active_runs"] == 1
            edited = update_node(client, client.get(base).json(), "sibling", {**c, "criteria": "另查耗时"})
            assert edited.status_code == 200, edited.text
            docs = client.post(base + "/docs", json={
                **_command(client, base, "sync"), "handoff_md": "# HANDOFF\n\n完成了另一子树的调查。",
            })
            assert docs.status_code == 200, docs.text
            before = client.get(base).json()["head"]
            release[0].set()
            first.result(timeout=10)
            assert status(0) == "completed" and status(1) == "running"
            after = client.get(base).json()["head"]
            assert after["parent_revision_id"] == before["id"]
            release[1].set()
            second.result(timeout=10)
            assert status(1) == "completed"
            latest = client.get(base).json()["head"]
            assert latest["parent_revision_id"] == after["id"]
            assert latest["state"]["handoff_md"] == before["state"]["handoff_md"]
            assert _map_node(client, base, c)["criteria"] == "另查耗时"
            execute_research_experiment(attempts[2], services=services, runner=third)
            assert status(2) == "completed" and len(third.calls) == 1
        finally:
            for event in release:
                event.set()


def test_e07_digests_cover_ancestry_and_core_brief_only():
    root = {"id": "p", "parent_id": None, "question": "主目标", "criteria": "约束"}
    leaf = {"id": "q", "parent_id": "p", "question": "子目标"}
    nodes = {"q": leaf, "p": root}
    digest = compute_ancestor_digest(nodes, "q")
    assert len(digest) == 64
    assert digest == compute_ancestor_digest({"p": root, "q": {**leaf, "ruled_out": "一条经验"}}, "q")
    assert digest != compute_ancestor_digest({**nodes, "p": {**root, "criteria": "新约束"}}, "q")
    for bad in ({"q": leaf}, {**nodes, "p": {**root, "parent_id": "q"}}):
        with pytest.raises(ResearchConflict):
            compute_ancestor_digest(bad, "q")
    core = {"goal": "时延", "constraints": "有界"}
    initial = compute_brief_digest({"brief": core})
    assert initial == compute_brief_digest({"brief": {**core, "next_action": "待核对"}, "handoff_md": "新"})
    assert initial != compute_brief_digest({"brief": {**core, "constraints": "低耗时"}})
    assert initial != compute_brief_digest({"brief": {**core, "goal": "正确率"}})


@pytest.mark.parametrize(("field", "choice"), [("goal", "keep"), ("constraints", "discard")])
def test_e07_premise_write_lock_and_review_after_brief_change(
    client, services, tmp_path, field, choice,
):
    enable_sandbox(services, tmp_path)
    chat, task = create_task(client)
    base = f"/api/research-tasks/{task['id']}"
    root = _create_node(client, base, "父")
    target = _create_node(client, base, "子", root["id"])
    sibling = _create_node(client, base, "另一根")
    series = _locked_series(client, services, chat, base, target)
    attempt = _approved(client, services, chat, base, series, "locked")
    run_url = f"{base}/experiments/{attempt}"
    waiting = update_node(client, client.get(base).json(), "approved-guard", {**root, "criteria": "新口径"})
    assert waiting.status_code == 409 and waiting.json()["code"] == "experiment_premise_locked"

    def compute(_request):
        assert client.get(run_url).json()["status"] == "running"
        current = client.get(base).json()
        for node in (root, target):
            for name, value in (("question", "另一假设"), ("criteria", "另一标准"), ("parent_id", sibling["id"])):
                denied = update_node(client, current, f"{node['id']}-{name}", {**node, name: value})
                assert denied.status_code == 409 and denied.json()["code"] == "experiment_premise_locked"
            denied = client.post(base + "/map", json={
                **_command(client, base, "remove-" + node["id"]),
                "operation": {"action": "remove", "node_id": node["id"]},
            })
            assert denied.status_code == 409 and denied.json()["code"] == "experiment_premise_locked"
        assert client.get(base).json()["head"]["id"] == current["head"]["id"]
        accepted = update_node(client, current, "progress", {
            **target, "conclusion": "阶段性观察", "ruled_out": "先排除采样偏差", "evidence_ids": [],
        })
        assert accepted.status_code == 200, accepted.text
        append_legacy_brief(services, task, {field: "采用新评估口径"})
        assert client.get(run_url).json()["status"] == "running"
        return runner_result(score=7)

    experiments.execute(services.jobs, attempt, FakeExperimentRunner(callback=compute))
    run = client.get(run_url).json()
    assert run["status"] == "completed" and run["verdict"] == "needs_review"
    assert run["metrics"]["primary_value"] == 7
    series_url = f"{base}/experiment-series/{series}"
    assert client.get(series_url).json()["baseline_experiment_id"] is None
    verdict = action(client, base, attempt, "review_verdict", verdict_choice=choice, reason="已按新口径核对")
    assert verdict["verdict"] == choice
    assert client.get(series_url).json()["baseline_experiment_id"] == (attempt if choice == "keep" else None)
    changed = update_node(client, client.get(base).json(), "released", {**root, "criteria": "更新标准"})
    assert changed.status_code == 200, changed.text


def test_e08_ruled_out_revision_map_badges_and_markdown_export(client, services, tmp_path):
    enable_sandbox(services, tmp_path)
    chat, task = create_task(client)
    base = f"/api/research-tasks/{task['id']}"
    untouched = _create_node(client, base, "无实验")
    node = _create_node(client, base, "策略比较")
    saved = update_node(client, client.get(base).json(), "initial-notes", {**node, "ruled_out": "已知问题"})
    assert saved.status_code == 200, saved.text
    series = _locked_series(client, services, chat, base, node)

    def finish(tag, result):
        attempt = _approved(client, services, chat, base, series, tag)
        experiments.execute(services.jobs, attempt, FakeExperimentRunner(callback=lambda _: result))
        return client.get(f"{base}/experiments/{attempt}").json()

    initial = finish("first", runner_result(score=1))
    best = finish("best", runner_result(score=3))
    worse = finish("discard", runner_result(score=5, latency=101))
    crash = finish("crash", RunnerResult(exit_code=1, stderr=b"ValueError: empty sample"))
    assert [run["verdict"] for run in (initial, best, worse, crash)] == ["keep", "keep", "discard", "crash"]
    denied = client.post(f"{base}/experiments/{best['id']}", json={
        **_command(client, base, "invalid-note"), "action": "record_ruled_out", "reason": "不应写入",
    })
    assert denied.status_code == 409
    old = client.get(base).json()["head"]["id"]
    for item, lesson in ((worse, "时延超过阈值"), (crash, "排除空样本")):
        path = f"{base}/experiments/{item['id']}"
        body = {**_command(client, base, "note-" + item["id"]), "action": "record_ruled_out", "reason": lesson}
        saved = client.post(path, json=body)
        assert saved.status_code == 200, saved.text
        assert client.post(path, json=body).json() == saved.json()
        assert client.get(base).json()["head"]["parent_revision_id"] == body["expected_revision_id"]
    updated = _map_node(client, base, node)
    assert updated["ruled_out"].startswith("已知问题")
    assert all(updated["ruled_out"].count(text) == 1 for text in ("时延超过阈值", "排除空样本"))
    assert _map_node(client, base, node, old)["ruled_out"] == "已知问题"
    assert updated["experiment_summary"] == {
        "series_count": 1, "total_runs": 4, "active_runs": 0, "best_metric": "score",
        "best_value": 3, "best_delta": 2, "best_verdict": "keep",
    }
    assert _map_node(client, base, untouched)["experiment_summary"] == {
        "series_count": 0, "total_runs": 0, "active_runs": 0, "best_metric": None,
        "best_value": None, "best_delta": None, "best_verdict": None,
    }
    assert "linked_experiments" in updated
    download = client.get(f"{base}/branches/{task['main_branch_id']}/export")
    assert download.status_code == 200, download.text
    with ZipFile(BytesIO(download.content)) as archive:
        table = archive.read("experiments/INDEX.md").decode()
        from fixtures.research_experiment_provider import DESIGN

        assert "visibility=verifier_only" in table and "answers.csv" in table
        assert all(value in table for value in DESIGN.values())
        assert "| 轮次 |" in table and "Δ" in table and "score" in table
        assert all(marker in table for marker in ("采纳", "舍弃", "报错", "latency=101", "score=5"))
        assert "排除空样本" in archive.read("MAP.md").decode()
    # 满额时绝不截掉用户旧记录，也不声称追加成功。
    full = update_node(client, client.get(base).json(), "full", {**node, "ruled_out": "甲" * 2000})
    assert full.status_code == 200, full.text
    denied = client.post(f"{base}/experiments/{worse['id']}", json={
        **_command(client, base, "over-limit"), "action": "record_ruled_out", "reason": "不能覆盖旧教训",
    })
    assert denied.status_code == 409
    assert _map_node(client, base, node)["ruled_out"] == "甲" * 2000
