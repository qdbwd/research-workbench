"""执行器合同：保留原防重放/失联/撤回保护，真实镜像验收仅由离线 E13 显式启动。"""

import base64
import hashlib
import json
import os
import time
from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
from email.message import Message
from io import BytesIO
from pathlib import Path
from textwrap import dedent
from uuid import uuid4

import httpx
import pytest
from PIL import Image

from knowledgeops_agent.research.runners import (
    FakeExperimentRunner,
    HttpSandboxRunner,
    RunnerRequest,
    RunnerResult,
    RunnerUnavailable,
    _payload,
    _receipt,
)
from sandbox import server

ROOT = Path(__file__).parents[1]


def request(verifier="pass", *, experiment="pass", timeout=10):
    verifier = dedent(verifier)
    experiment = dedent(experiment)
    return RunnerRequest(
        attempt_id=str(uuid4()),
        verifier_script=verifier,
        verifier_sha256=hashlib.sha256(verifier.encode()).hexdigest(),
        experiment_script=experiment,
        experiment_sha256=hashlib.sha256(experiment.encode()).hexdigest(),
        inputs={"样本.csv": b"value\n2\n4\n6\n"},
        timeout_seconds=timeout,
        seed=42,
    )


def test_confirmed_attempt_replays_fixed_receipt_without_a_second_launch():
    launches = []
    job = request()

    def execute(packet):
        launches.append(packet.attempt_id)
        return RunnerResult(artifacts={"metrics.json": b'{"score":1}'})

    runner = FakeExperimentRunner(execute)
    first = runner.execute(job)
    assert first.exit_code == 0 and first.artifacts["metrics.json"] == b'{"score":1}'
    assert first == runner.execute(job)
    with pytest.raises(RunnerUnavailable):
        runner.execute(replace(job, inputs={"样本.csv": b"different"}))
    assert launches == [job.attempt_id]


def test_claim_without_result_is_unknown_and_cancellation_before_claim_does_not_launch():
    launches = []
    lost = request()
    cancelled = request()

    def lose_response(packet):
        launches.append(packet.attempt_id)
        raise RunnerUnavailable("试验回执丢失")

    runner = FakeExperimentRunner(lose_response)
    for _ in range(2):
        with pytest.raises(RunnerUnavailable):
            runner.execute(lost)
    assert runner.cancel(cancelled.attempt_id)
    assert runner.execute(cancelled).cancelled
    assert launches == [lost.attempt_id]


@pytest.mark.parametrize("field", ["verifier_sha256", "experiment_sha256"])
def test_reject_modified_script_before_dispatch(field):
    runner = HttpSandboxRunner("http://sandbox:8090", "offline-test")
    with pytest.raises(ValueError, match="SHA256"):
        runner.execute(replace(request(), **{field: "0" * 64}))


@pytest.mark.parametrize("field", ["attempt_id", "request_sha256", "stdout", "artifacts"])
def test_unbound_or_invalid_http_receipt_is_never_accepted(monkeypatch, field):
    runner = HttpSandboxRunner("http://sandbox:8090", "offline-test")
    job = request()

    def receive(client, request, **kwargs):
        incoming = request
        assert incoming.headers["X-Sandbox-Token"] == "offline-test"
        assert incoming.url.path == "/execute"
        body = {
            "attempt_id": job.attempt_id,
            "request_sha256": hashlib.sha256(incoming.content).hexdigest(),
            "exit_code": 0, "duration_ms": 2,
            "stdout": "", "stderr": "", "artifacts": {},
            "timed_out": False, "cancelled": False,
        }
        body[field] = {"../other.txt": "aQ=="} if field == "artifacts" else "invalid!"
        return httpx.Response(200, json=body, request=incoming)

    monkeypatch.setattr(httpx.Client, "send", receive)
    with pytest.raises(RunnerUnavailable):
        runner.execute(job)


@pytest.mark.parametrize("field", ["verifier", "experiment", "inputs"])
def test_sandbox_rechecks_each_digest_and_removes_rejected_job(field, tmp_path, monkeypatch):
    monkeypatch.setattr(server, "ROOT", tmp_path)
    packet = json.loads(_payload(request()))
    if field == "inputs":
        packet["inputs"][0]["data"] = base64.b64encode(b"not-the-snapshot").decode()
    else:
        packet[field] += "# different"
    with pytest.raises(ValueError, match="digest"):
        server.execute(json.dumps(packet).encode(), packet)
    assert not list(tmp_path.iterdir())
    assert packet["attempt_id"] not in server.ACTIVE


def test_server_precancel_and_duplicate_never_launch(tmp_path, monkeypatch):
    monkeypatch.setattr(server, "ROOT", tmp_path)
    raw = _payload(request())
    key = json.loads(raw)["attempt_id"]
    assert server.cancel(key)
    status, data = server.execute(raw, json.loads(raw))
    assert status == 200 and data["cancelled"] and data["duration_ms"] == 0
    assert data["request_sha256"] == hashlib.sha256(raw).hexdigest()
    assert server.execute(raw, json.loads(raw))[0] == 409
    assert not list(tmp_path.iterdir())


@pytest.mark.parametrize("case", ["wrong_png", "large_png", "large_text", "total", "link", "folder"])
def test_output_collection_is_flat_bounded_and_refuses_links(tmp_path, case):
    out = tmp_path / "out"
    out.mkdir()
    if case == "link":
        fixture = tmp_path / "canary.txt"
        fixture.write_text("fixture", encoding="utf-8")
        (out / "link.txt").symlink_to(fixture)
    elif case == "folder":
        (out / "folder").mkdir()
    elif case == "wrong_png":
        (out / "bad.png").write_bytes(b"not-a-png")
    elif case == "large_png":
        (out / "large.png").write_bytes(b"\x89PNG\r\n\x1a\n" + b"0" * (2 << 20))
    elif case == "large_text":
        (out / "large.csv").write_bytes(b"a" * ((4 << 20) + 1))
    else:
        for i in range(3):
            (out / f"{i}.txt").write_bytes(b"a" * (4 << 20))
    with pytest.raises(ValueError):
        server.collect(out)



@pytest.fixture
def staged_request(tmp_path, monkeypatch):
    """只让固定测试程序走真实派生/清场/管道；开发容器绝不求值请求脚本。内核策略另由 E13 覆盖。"""
    jobs = tmp_path / "jobs"
    jobs.mkdir()
    fixture = tmp_path / "stage_fixture.py"
    fixture.write_text(dedent("""
        import hashlib, os, stat, sys, time
        from pathlib import Path
        mode = Path("input/scenario.txt").read_text()
        stage = sys.argv[1]
        assert stage in {"experiment", "verifier"}, "需要两次带独立身份的启动"
        script = Path("code/experiment.py" if stage == "experiment" else "judge/verifier.py")
        assert hashlib.sha256(script.read_bytes()).hexdigest() == sys.argv[2]
        for path, rights in {
            "code": 0o555, "judge": 0o555, "input": 0o555,
            "code/experiment.py": 0o444, "judge/verifier.py": 0o444,
            "work": 0o755, "out": 0o755, ".scratch_exp": 0o700, ".scratch_ver": 0o700,
        }.items():
            assert stat.S_IMODE(Path(path).stat().st_mode) == rights
        assert os.getpid() == os.getpgrp()
        print(f"{stage} {os.getpid()}")
        if mode == "slow":
            time.sleep(0.65)
        intermediate = Path("work/sample.txt")
        if stage == "experiment":
            if mode == "failed":
                raise SystemExit(7)
            intermediate.write_text("12")
            if mode == "extra_link":
                Path("work/copy.txt").hardlink_to(intermediate)
            if mode == "folder":
                Path("work/folder").mkdir()
            if mode == "over_limit":
                for i in range(3):
                    with Path(f"work/{i}.bin").open("wb") as f:
                        f.truncate(4 << 20)
        else:
            assert intermediate.read_text() == "12"
            Path("out/metrics.json").write_text('{"score":12}')
        print(stage + ":end", file=sys.stderr)
    """), encoding="utf-8")
    monkeypatch.setattr(server, "ROOT", jobs)
    monkeypatch.setattr(server, "DRIVER", fixture)

    def send(mode, timeout=5):
        job = replace(request("pass # verifier", timeout=timeout), inputs={"scenario.txt": mode.encode()})
        raw = _payload(job)
        status, response = server.execute(raw, json.loads(raw))
        assert status == 200
        assert not list(jobs.iterdir()) and job.attempt_id not in server.ACTIVE
        return _receipt(job.attempt_id, hashlib.sha256(raw).hexdigest(), response)

    return send


def test_stages_are_distinct_process_groups_and_only_judged_outputs_are_collected(staged_request):
    result = staged_request("normal")
    assert result.exit_code == 0, result.stderr
    first, second = [record.split() for record in result.stdout.splitlines()]
    assert (first[0], second[0]) == (b"experiment", b"verifier")
    assert first[1] != second[1]
    assert result.artifacts == {"metrics.json": b'{"score":12}'}
    assert result.stderr == b"experiment:end\nverifier:end\n"


@pytest.mark.parametrize("mode", ["extra_link", "folder", "over_limit"])
def test_unsafe_work_stops_before_verifier(staged_request, mode):
    result = staged_request(mode)
    assert result.exit_code != 0 and result.stderr.startswith(b"unsafe_work\n")
    assert result.stdout.startswith(b"experiment ") and b"verifier" not in result.stdout
    assert not result.artifacts


def test_failed_experiment_cannot_enter_verifier(staged_request):
    result = staged_request("failed")
    assert result.exit_code == 7 and b"experiment " in result.stdout
    assert b"verifier" not in result.stdout and not result.artifacts


def test_experiment_and_verifier_share_one_deadline(staged_request):
    result = staged_request("slow", timeout=1)
    assert result.exit_code == -9 and result.timed_out and not result.cancelled
    assert b"experiment " in result.stdout and b"verifier " in result.stdout
    assert 950 <= result.duration_ms < 5000 and not result.artifacts


def test_interstage_cancel_blocks_verifier(staged_request, monkeypatch):
    validate = getattr(server, "validate_work", None)

    def cancel_at_handoff(path):
        validate(path)
        assert server.cancel(path.parent.name)

    monkeypatch.setattr(server, "validate_work", cancel_at_handoff, raising=False)
    result = staged_request("normal")
    assert result.cancelled and not result.timed_out and result.exit_code == -9
    assert b"experiment " in result.stdout and b"verifier" not in result.stdout
    assert not result.artifacts


def test_output_whitespace_rejected_on_collection(tmp_path):
    name = " metrics.json"
    (tmp_path / name).write_bytes(b"{}")
    with pytest.raises(ValueError, match="unsafe_output"):
        server.collect(tmp_path)


def test_output_whitespace_rejected_on_receipt():
    name = " metrics.json"
    receipt = {
        "attempt_id": "test", "request_sha256": "sha", "exit_code": 0, "duration_ms": 1,
        "stdout": "", "stderr": "", "timed_out": False, "cancelled": False,
        "artifacts": {name: base64.b64encode(b"{}").decode()},
    }
    with pytest.raises(ValueError, match="文件名"):
        _receipt("test", "sha", receipt)


@pytest.mark.parametrize("missing", ["Landlock", "libseccomp"])
def test_health_fails_closed_when_kernel_support_is_missing(tmp_path, monkeypatch, missing):
    from sandbox import driver

    def load():
        if missing == "libseccomp":
            raise OSError("unavailable")

    monkeypatch.setattr(driver, "landlock_abi", lambda: 5 if missing == "Landlock" else 6, raising=False)
    monkeypatch.setattr(driver, "load_seccomp", load, raising=False)
    monkeypatch.setattr(server, "ROOT", tmp_path)
    monkeypatch.setattr(server, "TOKEN", b"offline-test")
    handler = object.__new__(server.Handler)
    handler.path = "/health"
    handler.headers = Message()
    handler.headers["X-Sandbox-Token"] = "offline-test"
    replies = []
    handler.reply = lambda status, body: replies.append((status, body))
    handler.do_GET()
    (status, health), = replies
    assert status == 200 and health["ok"] is False and missing in health["reason"]

@pytest.mark.skipif(os.environ.get("EXEC37_E13") != "1", reason="需显式选用隔离的真实 sandbox 伴生容器")
def test_e13_real_sandbox():
    """不能使用 Fake、容器内模拟后端或宿主机运行；只接受已启动的隔离服务。"""
    url, token = os.environ["SANDBOX_URL"], os.environ["SANDBOX_TOKEN"]
    assert url == "http://sandbox:8090"
    runner = HttpSandboxRunner(url, token)
    report = {}

    def health(*, inspect_network=False):
        headers = {"X-Sandbox-Token": token}
        if inspect_network:
            headers["X-Sandbox-Check-Network"] = "1"
        with httpx.Client(trust_env=False, timeout=25 if inspect_network else 3) as client:
            return client.get(url + "/health", headers=headers).raise_for_status().json()

    assert runner.health()
    assert not HttpSandboxRunner(url, "invalid").health()
    with httpx.Client(trust_env=False, timeout=3) as client:
        assert client.get(url + "/health").status_code == 401
        assert client.post(url + "/execute", content=b"{}").status_code == 401
        assert client.post(url + "/cancel/" + str(uuid4())).status_code == 401
    before = health(inspect_network=True)
    assert before["active"] == before["workdirs"] == 0
    assert before["landlock_abi"] >= 6 and before["libseccomp"] is True
    assert before["uid"] == 65534 and before["max_concurrency"] == 2
    assert not before["default_route"]
    assert before["isolation"] == {"has_egress_route": False, "postgres_visible": False, "redis_visible": False}
    report["health"] = before

    def run(code, **kwargs):
        result = runner.execute(request(code, **kwargs))
        assert result.exit_code == 0, result.stderr
        return json.loads(result.artifacts["metrics.json"]), result

    # TEST-NET-1 仅为文档示例地址，不指向真实外站。连通性探针无任何读写或数据库认证。
    network, _ = run("""
        import json, socket
        from pathlib import Path
        denied = {}
        for host, port in [("192.0.2.1", 443), ("postgres", 5432), ("redis", 6379)]:
            try:
                with socket.socket() as stream:
                    stream.settimeout(0.5)
                    stream.connect((host, port))
            except OSError as error:
                denied[host] = error.errno
        Path("out/metrics.json").write_text(json.dumps(denied))
    """)
    assert set(network) == {"192.0.2.1", "postgres", "redis"}
    report["network_denied"] = network

    protection, _ = run("""
        import json, os, stat
        from pathlib import Path
        assert "SANDBOX_TOKEN" not in os.environ
        assert Path(os.environ["TMPDIR"]).name == ".scratch_ver"
        assert os.environ["TMPDIR"] == os.environ["MPLCONFIGDIR"]
        assert stat.S_IMODE(Path("input").stat().st_mode) == 0o555
        assert stat.S_IMODE(Path("out").stat().st_mode) == 0o755
        manifest = json.loads(Path("input/manifest.json").read_text())
        assert manifest["seed"] == 42 and manifest["files"][0]["name"] == "样本.csv"
        stage_one = json.loads(Path("work/checks.json").read_text())
        assert stage_one["pid"] != os.getpid()
        denied = {}
        for name in ("judge/verifier.py", "code/experiment.py", "input/manifest.json", "input/样本.csv"):
            p = Path(name)
            assert stat.S_IMODE(p.stat().st_mode) == 0o444
            try:
                p.write_text("test")
            except PermissionError as error:
                denied[name] = error.errno
        for name, mode in (("work/checks.json", "ab"), ("code/experiment.py", "rb")):
            try:
                with open(name, mode):
                    pass
            except PermissionError as error:
                denied[mode + ":" + name] = error.errno
        Path("out/metrics.json").write_text(json.dumps({
            "experiment": stage_one["denied"], "verifier": denied, "separate_pids": True,
        }))
    """, experiment="""
        import json, os
        from pathlib import Path
        assert "SANDBOX_TOKEN" not in os.environ
        assert Path(os.environ["TMPDIR"]).name == ".scratch_exp"
        assert os.environ["TMPDIR"] == os.environ["MPLCONFIGDIR"]
        # 仅探测本次测试请求自己的固定夹具；打开即关闭，不读取裁判内容。
        denied = {}
        for name, mode in (("judge/verifier.py", "rb"), ("out/metrics.json", "wb"),
                           ("code/experiment.py", "ab"), ("input/样本.csv", "ab")):
            try:
                with open(name, mode):
                    pass
            except PermissionError as error:
                denied[name] = error.errno
        try:
            os.listdir(".")
        except PermissionError as error:
            denied["list_root"] = error.errno
        Path("work/checks.json").write_text(json.dumps({"pid": os.getpid(), "denied": denied}))
    """)
    assert protection["experiment"] == {
        "judge/verifier.py": 13, "out/metrics.json": 13,
        "code/experiment.py": 13, "input/样本.csv": 13, "list_root": 13,
    }
    assert protection["verifier"] == {
        "judge/verifier.py": 13, "code/experiment.py": 13,
        "input/manifest.json": 13, "input/样本.csv": 13,
        "ab:work/checks.json": 13, "rb:code/experiment.py": 13,
    }
    assert protection["separate_pids"] is True
    report["read_only"] = protection["verifier"]
    report["stage_isolation"] = protection

    truth = request("""
        import json
        from pathlib import Path
        truth = json.loads(Path("judge_input/ground_truth.json").read_text())
        manifest = json.loads(Path("judge_input/manifest.json").read_text())
        assert [f["name"] for f in manifest["files"]] == ["ground_truth.json"]
        pred = json.loads(Path("work/pred.json").read_text())
        pred["score"] = int(pred.pop("guess") == truth)
        try:
            open("judge_input/ground_truth.json", "ab").close()
        except PermissionError as exc:
            pred["readonly"] = exc.errno
        Path("out/metrics.json").write_text(json.dumps(pred))
    """, experiment="""
        import os, json
        from pathlib import Path
        files = json.loads(Path("input/manifest.json").read_text())["files"]
        result = {"guess": 42, "shared": [f["name"] for f in files]}
        for key, probe in [("read", Path("judge_input/ground_truth.json").read_bytes),
                           ("list", lambda: os.listdir("judge_input"))]:
            try:
                probe()
            except PermissionError as exc:
                result[key] = exc.errno
        Path("work/pred.json").write_text(json.dumps(result))
    """)
    judged = runner.execute(replace(truth, inputs={**truth.inputs, "ground_truth.json": b"42"},
                                    visibility={"ground_truth.json": "verifier_only"}))
    assert judged.exit_code == 0, judged.stderr
    report["judge_input"] = json.loads(judged.artifacts["metrics.json"])
    assert report["judge_input"] == {"read": 13, "list": 13, "readonly": 13, "shared": ["样本.csv"], "score": 1}

    legacy = json.loads((ROOT / "tests/fixtures/research_e0f458c_0074.json").read_text())
    old = legacy["research_experiment_series"][0]
    assert "visibility" not in old["input_manifest"][0]
    replay = request(legacy["verifier"], experiment="""
        from pathlib import Path
        assert Path("input/sample.json").read_text() == "[]"
        Path("work/pred").write_text("7")
    """)
    assert replay.verifier_sha256 == old["verifier_sha256"]
    result = runner.execute(replace(replay, inputs={"sample.json": b"[]"}))
    assert result.exit_code == 0 and json.loads(result.artifacts["metrics.json"]) == {"score": 7}
    report["legacy_0074"] = {"score": 7, "shared": "sample.json"}

    invalid_work = runner.execute(request("""
        print("verifier-start")
        from pathlib import Path
        Path("out/metrics.json").write_text('{"score":1}')
    """, experiment="""
        from pathlib import Path
        Path("work/sample.txt").write_text("fixture")
        Path("work/link.txt").symlink_to("sample.txt")
        print("work-ready")
    """))
    assert invalid_work.exit_code != 0 and invalid_work.stderr.startswith(b"unsafe_work\n")
    assert not invalid_work.artifacts and invalid_work.stdout.strip() == b"work-ready"
    report["work_symlink_rejected"] = {
        "exit_code": invalid_work.exit_code, "artifacts": len(invalid_work.artifacts),
        "verifier_started": b"verifier-start" in invalid_work.stdout,
        "reason": invalid_work.stderr.decode().strip(),
    }

    linked = runner.execute(request("""
        from pathlib import Path
        Path("out/metrics.json").write_text('{"score":1}')
        Path("out/link.csv").symlink_to("../input/样本.csv")
    """))
    assert linked.exit_code != 0 and not linked.artifacts and b"unsafe_output" in linked.stderr
    report["symlink_rejected"] = {"exit_code": linked.exit_code, "artifacts": len(linked.artifacts)}

    # 休眠循环是无副作用的无期限工作；硬超时必须由服务端整组终止，不靠脚本自愿退出。
    never_finishes = "import time\nwhile True:\n    time.sleep(1)"
    timeout = runner.execute(request(never_finishes, timeout=1))
    assert timeout.timed_out and timeout.exit_code == -9 and 950 <= timeout.duration_ms < 5000
    assert health()["active"] == health()["workdirs"] == 0
    report["timeout"] = {"exit_code": timeout.exit_code, "duration_ms": timeout.duration_ms}

    metrics, result = run("""
        import json, sys
        from pathlib import Path
        import numpy as np
        import pandas as pd
        import scipy.stats
        from matplotlib import pyplot
        series = pd.read_csv("input/样本.csv")["value"].to_numpy()
        values = pd.read_csv("work/results.csv")["value"].to_numpy()
        np.testing.assert_array_equal(values, series ** 2)
        pyplot.plot(values)
        pyplot.savefig("out/chart.png")
        Path("out/metrics.json").write_text(json.dumps({
            "mean": float(np.mean(values)), "median": float(scipy.stats.scoreatpercentile(values, 50))
        }))
        print("x" * 300000)
        print("y" * 300000, file=sys.stderr)
    """, experiment="""
        import sys
        import numpy as np
        import pandas as pd
        inputs = pd.read_csv("input/样本.csv")
        inputs["value"] = np.square(inputs["value"])
        inputs.to_csv("work/results.csv", index=False)
        print("experiment-ready")
        print("experiment-log", file=sys.stderr)
    """, timeout=30)
    assert result.stdout.startswith(b"experiment-ready") and b"experiment-log" in result.stderr
    assert metrics["mean"] == pytest.approx(56 / 3) and metrics["median"] == 16
    assert len(result.stdout) == len(result.stderr) == 256 << 10
    assert set(result.artifacts) == {"chart.png", "metrics.json"}
    png = result.artifacts["chart.png"]
    with Image.open(BytesIO(png)) as image:
        assert image.format == "PNG"
        image.verify()
    report["science"] = {
        **metrics, "png_bytes": len(png), "png_sha256": hashlib.sha256(png).hexdigest(),
        "stdout_bytes": len(result.stdout), "stderr_bytes": len(result.stderr),
    }

    with ThreadPoolExecutor(max_workers=2) as slots:
        pending = request(never_finishes)
        future = slots.submit(runner.execute, pending)
        for _ in range(60):
            if health()["active"] == 1:
                break
            time.sleep(0.05)
        assert runner.cancel(pending.attempt_id)
        cancelled = future.result(timeout=5)
        assert cancelled.cancelled and cancelled.exit_code == -9
        report["cancel"] = {"exit_code": cancelled.exit_code, "duration_ms": cancelled.duration_ms}

        both = [slots.submit(run, """
            import time, json
            from pathlib import Path
            start = time.monotonic_ns()
            time.sleep(1)
            Path("out/metrics.json").write_text(json.dumps({"start":start,"end":time.monotonic_ns()}))
        """) for _ in range(2)]
        spans = [future.result()[0] for future in both]
        overlap = min(item["end"] for item in spans) - max(item["start"] for item in spans)
        assert overlap > 0
        report["parallel"] = {"overlap_ms": round(overlap / 1e6, 2), "slots": 2}

    final = health()
    assert final["active"] == final["workdirs"] == 0
    report["after"] = final
    target = ROOT / "artifacts/verification/current/sandbox-security.json"
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


@pytest.mark.parametrize("case", ["duplicate","reserved","invalid","traversal","legacy"])
def test_b07_server_visibility(case,tmp_path):
    packet=json.loads(_payload(request()))
    shared=packet["inputs"][0]
    shared.pop("visibility")
    if case=="legacy":
        server.prepare(tmp_path,packet)
        assert (tmp_path/"input"/shared["name"]).read_bytes()==b"value\n2\n4\n6\n"
        assert json.loads((tmp_path/"judge_input/manifest.json").read_text())["files"]==[]
        return
    item={**shared,"visibility":"verifier_only"}
    if case=="reserved":
        item["name"]="manifest.json"
    if case=="traversal":
        item["name"]="../private.csv"
    if case=="invalid":
        item.update(name="other.csv",visibility="private")
    packet["inputs"].append(item)
    with pytest.raises(ValueError):
        server.prepare(tmp_path,packet)
