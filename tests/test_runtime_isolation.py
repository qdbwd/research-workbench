"""离线执行真实 Linux 限制与 UDS 传输。Docker 端仅用本地假引擎。"""

import base64
import hashlib
import json
import logging
import os
import socketserver
import struct
import threading
import time
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from sandbox import server

CFG = Path("config/runtime-profiles.json")


def test_m09_landlock(tmp_path, monkeypatch):
    assert hasattr(server, "VAULT")
    monkeypatch.setattr(server, "VAULT", tmp_path)
    monkeypatch.setattr(server, "ROOT", tmp_path)
    sub = "blobs/aa/" + "a" * 64
    for folder in [sub, "blobs/bb/" + "b" * 64, ".tmp"]:
        d = tmp_path / folder
        d.mkdir(parents=True)
        (d / "data").write_text("yes")
    script = f"""from helper import v
assert v==3 and open('assets/x/data').read()=='yes'
for p in {list(map(str, [tmp_path / "blobs/bb" / ("b" * 64) / "data", tmp_path / ".tmp/data"]))}:
 try:open(p)
 except PermissionError as e:assert e.errno==13
 else:raise AssertionError()
"""

    def sha(v):
        return hashlib.sha256(v.encode()).hexdigest()

    packet = dict(
        attempt_id="landlock",
        timeout_seconds=10,
        seed=1,
        inputs=[],
        experiment=script,
        experiment_sha256=sha(script),
        verifier="pass",
        verifier_sha256=sha("pass"),
        helper_files=[dict(path="helper.py", content="v=3", sha256=sha("v=3"))],
        asset_mounts=[dict(alias="x", subpath=sub, storage_kind="file", visibility="shared")],
    )
    code, r = server.execute(json.dumps(packet).encode(), packet)
    assert code == 200 and r["exit_code"] == 0, base64.b64decode(r["stderr"])


@contextmanager
def engine(
    tmp, *, hang=False, oom=False, stderr=b"warning", orphan=False, fail_create=False, info=None
):
    from provisioner.server import create_app

    calls = []

    class Mock(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def handle_request(self):
            size = int(self.headers.get("content-length", 0))
            body = json.loads(self.rfile.read(size)) if size else {}
            path = self.path.split("?", 1)[0]
            calls.append((self.command, self.path, body))
            data = {}
            if path.endswith("/version"):
                data = {"ApiVersion": "1.47"}
            elif path == "/info":
                data = info if info is not None else {}
            elif path.endswith("/containers/json"):
                data = [dict(Id="old", Labels={"knowledgeops.managed": "true"})] if orphan else []
                if fail_create and any("/create" in p for _, p, _ in calls):
                    data = [
                        dict(
                            Id="lost",
                            Labels={
                                "knowledgeops.managed": "true",
                                "knowledgeops.attempt_id": "abc",
                                "knowledgeops.stage": "stage1",
                            },
                        )
                    ]
            elif path.endswith("/images/json"):
                data = [
                    dict(RepoTags=[p["image"]], Id="sha256:abc")
                    for p in json.loads(CFG.read_text())["profiles"]
                    if p["image"]
                ]
            elif path.endswith("/create"):
                data = {"Id": "cid"}
            elif path.endswith("/json"):
                data = {
                    "State": dict(Running=hang, OOMKilled=oom, ExitCode=137 if oom else 1),
                    "Image": "sha256:abc",
                }
            if path.endswith("/logs"):

                def frame(channel, data):
                    return struct.pack(">BxxxI", channel, len(data)) + data

                payload = (
                    frame(1, b"a" * 65535 + "中文".encode())
                    + frame(2, stderr)
                    + frame(1, b"CUDA out of memory")
                )
            else:
                payload = json.dumps(data).encode()
            self.send_response((500 if fail_create else 201) if path.endswith("/create") else 200)
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            for part in (payload[:3], payload[3:65544], payload[65544:]):
                self.wfile.write(part)

        do_GET = do_POST = do_DELETE = handle_request

    sock = str(tmp / "docker-test.sock")
    with socketserver.UnixStreamServer(sock, Mock) as mock:
        th = threading.Thread(target=mock.serve_forever, daemon=True)
        th.start()
        try:
            with TestClient(create_app(CFG, "local-test", sock, tmp, tmp)) as client:
                yield client, calls
        finally:
            mock.shutdown()
            th.join()


H = {"X-Provisioner-Token": "local-test"}


@pytest.mark.parametrize(
    "available,info,warn",
    [
        (False, {"Runtimes": {"nvidia": {}, "runc": {}}}, True),
        (True, {"Runtimes": {"nvidia": {}}}, False),
        (False, {"Runtimes": {"runc": {}}}, False),
        (False, {"Runtimes": None}, False),
    ],
)
def test_gpu_startup_hint(tmp_path, monkeypatch, caplog, available, info, warn):
    from provisioner import server as prov

    caplog.set_level(logging.WARNING)
    monkeypatch.setattr(prov, "gpu_info", lambda: {"available": available})
    with engine(tmp_path, info=info) as (client, calls):
        assert client.get("/health", headers=H).json()["gpu"]["available"] is available
        assert client.get("/profiles", headers=H).is_success
        assert calls.count(("GET", "/info", {})) == (0 if available else 1)
    hints = [r for r in caplog.records if "-f compose.gpu.yaml" in r.message]
    assert len(hints) == int(warn)
    if warn:
        assert hints[0].levelname == "WARNING"
        assert "nvidia-smi" in hints[0].message and "NVIDIA" in hints[0].message


def test_gpu_startup_info_timeout_is_optional(tmp_path, monkeypatch, caplog):
    import httpx

    from provisioner import server as prov

    caplog.set_level(logging.WARNING)
    original = httpx.Client.get

    def get(client, url, **kwargs):
        if url == "/info":
            raise httpx.ReadTimeout("offline")
        return original(client, url, **kwargs)

    monkeypatch.setattr(prov, "gpu_info", lambda: {"available": False})
    monkeypatch.setattr(httpx.Client, "get", get)
    with engine(tmp_path) as (client, _):
        assert client.get("/health", headers=H).json()["ok"]
    assert "compose.gpu.yaml" not in caplog.text


def test_gpu_overlay_only_requests_utility_for_provisioner():
    import yaml
    from test_exec37r1_compose import ComposeLoader

    base = yaml.load(Path("compose.yaml").read_text(), Loader=ComposeLoader)
    sidecar = base["services"]["sandbox-provisioner"]
    assert sidecar["environment"]["NVIDIA_DRIVER_CAPABILITIES"] == "utility"
    assert not sidecar.get("deploy", {}).get("resources", {}).get("reservations", {}).get("devices")
    overlay = yaml.safe_load(Path("compose.gpu.yaml").read_text())
    devices = [{"driver": "nvidia", "count": 1, "capabilities": ["utility"]}]
    assert overlay == {
        "services": {
            "sandbox-provisioner": {"deploy": {"resources": {"reservations": {"devices": devices}}}}
        }
    }


def packet(tmp, profile="gpu-pytorch", stage="stage1"):
    d = dict(
        attempt_id="abc",
        stage=stage,
        profile_id=profile,
        seed=4,
        max_output_bytes=128,
        timeout_seconds=15,
        asset_mounts=[],
        export_subpath=".exp-staging/abc",
    )
    for key in ["work", "input"] + (
        ["code"] if stage == "stage1" else ["judge", "judge_input", "out"]
    ):
        d[key + "_subpath"] = "abc/" + key
    for p in [
        *("abc/" + k for k in ["code", "input", "work", "logs", "out", "judge", "judge_input"]),
        ".exp-staging/abc",
    ]:
        (tmp / p).mkdir(parents=True, exist_ok=True)
    return d


def launch(c, d):
    r = c.post("/jobs", json=d, headers=H)
    assert r.status_code == 201, r.text
    return "/jobs/" + r.json()["job_id"]


def wait_job(c, url):
    for _ in range(180):
        r = c.get(url, headers=H).json()
        if r["status"] != "running":
            return r
        time.sleep(0.05)
    pytest.fail("未收敛")


@pytest.mark.parametrize("profile", ["gpu-pytorch", "gpu-vllm"])
def test_m08_uds_cancel(tmp_path, profile):
    assert CFG.exists()
    with engine(tmp_path, hang=True) as (c, calls):
        assert (
            c.get("/health").status_code
            == c.get("/profiles", headers={"X-Provisioner-Token": "wrong"}).status_code
            == 401
        )
        d = packet(tmp_path, profile)
        for change in [
            dict(profile_id="unknown"),
            dict(work_subpath="../work"),
            dict(code_subpath="/etc"),
            dict(image="override"),
            dict(env={}),
            dict(network="host"),
        ]:
            assert c.post("/jobs", headers=H, json={**d, **change}).status_code == 400
        url = launch(c, d)
        assert c.post("/jobs", json=d, headers=H).status_code == 409
        spec = next(b for _, p, b in calls if "/create" in p)
        h = spec["HostConfig"]
        assert (
            h["NetworkMode"] == "none"
            and h["Init"]
            and h["ReadonlyRootfs"]
            and h["CapDrop"] == ["ALL"]
            and not h["Binds"]
            and not h["Privileged"]
        )
        assert h["SecurityOpt"] == ["no-new-privileges:true"] and spec["User"] == "65534:65534"
        assert (
            h["MemorySwap"] == h["Memory"]
            and "noexec" in h["Tmpfs"]["/tmp"]
            and "rw,exec" in h["Tmpfs"]["/exp/cache"]
        )
        assert any(x.startswith("TRITON_CACHE_DIR=") for x in spec["Env"]) == (
            profile == "gpu-pytorch"
        )
        assert all(m["Type"] == "volume" and m["VolumeOptions"]["Subpath"] for m in h["Mounts"])
        assert c.post(url + "/cancel", headers=H).json()["status"] == "cancelled"
        paths = " ".join(p for _, p, _ in calls)
        assert paths.index("SIGTERM") < paths.index("SIGKILL") < paths.index("force=true")


@pytest.mark.parametrize(
    "oom,err,category",
    [
        (False, b"warning", "runtime_error"),
        (True, b"ram", "ram_oom"),
        (False, b"torch.OutOfMemoryError", "gpu_oom"),
        (False, b"RuntimeError: CUDA driver error: out of memory", "gpu_oom"),
    ],
)
def test_m11_frames_m13_oom(tmp_path, oom, err, category):
    assert CFG.exists()
    with engine(tmp_path, oom=oom, stderr=err) as (c, calls):
        url = launch(c, packet(tmp_path))
        assert wait_job(c, url)["failure_category"] == category
        a = c.get(url + "/logs", headers=H).json()
        b = c.get(url + "/logs?offset=65535", headers=H).json()
        assert (
            a["next_offset"] == 65535
            and a["text"] + b["text"] == "a" * 65535 + "中文" + err.decode() + "CUDA out of memory"
        )
        assert (tmp_path / "abc/logs/stage1.stderr.log").read_bytes() == err


def test_m12_watchdog(tmp_path):
    assert CFG.exists()
    with engine(tmp_path, hang=True) as (c, calls):
        url = launch(c, packet(tmp_path))
        (tmp_path / "abc/work/data").write_bytes(b"x" * 129)
        assert wait_job(c, url)["failure_category"] == "disk_quota_exceeded"


def test_m14_orphan_shutdown(tmp_path):
    assert CFG.exists()
    with engine(tmp_path, orphan=True) as (c, calls):
        assert any(m == "DELETE" and "/old?" in p for m, p, b in calls)
    from knowledgeops_agent.app.runs.worker import ExperimentPools

    pool = ExperimentPools()
    event = threading.Event()
    try:
        pool.submit("gpu", lambda: event.wait(20))
        t = time.monotonic()
        pool.shutdown()
        assert time.monotonic() - t < 3
    finally:
        event.set()


@pytest.mark.parametrize("mode", ["same-profile", "cpu-lite"])
def test_m07_two_stages(tmp_path, mode, monkeypatch):
    assert CFG.exists()
    from types import SimpleNamespace

    from knowledgeops_agent.core import runtime_profiles as rt
    from knowledgeops_agent.research import heavy
    from knowledgeops_agent.research.runners import RunnerRequest, RunnerResult

    monkeypatch.setattr(rt, "EXCHANGE", tmp_path / "exchange")
    script = "pass"
    sha = hashlib.sha256(script.encode()).hexdigest()
    req = RunnerRequest(
        "a",
        script,
        sha,
        script,
        {},
        experiment_sha256=sha,
        asset_mounts=[
            dict(
                alias="hidden",
                visibility="verifier_only",
                subpath="bundles/aa/" + "a" * 64,
                storage_kind="bundle",
            )
        ],
    )
    stages = []

    def job(settings, packet, *args):
        stages.append(packet["stage"])
        if len(stages) == 1:
            assert not packet["asset_mounts"] and not (rt.EXCHANGE / "a/judge/verifier.py").exists()
        else:
            assert packet["asset_mounts"][0]["alias"] == "hidden"
            (rt.EXCHANGE / "a/out/metrics.json").write_text("{}")
        return dict(
            status="completed",
            exit_code=0,
            image_digest="sha256:abc",
            duration_ms=1,
            failure_category=None,
            stderr_tail="",
        )

    monkeypatch.setattr(heavy, "run_job", job)

    def verify(packet):
        stages.append("verify")
        return RunnerResult(artifacts={"metrics.json": b"{}"})

    settings = SimpleNamespace(compute_assets_root=tmp_path / "vault")
    can_chown = os.geteuid() == 0 or (os.geteuid() == 65534 and os.getegid() == 65534)
    chown_calls = []
    if not can_chown:
        monkeypatch.setattr(os, "chown", lambda p, uid, gid: chown_calls.append((Path(p), uid, gid)))
    result = heavy.execute(
        settings,
        req,
        rt.load_profiles(CFG)["cpu-science"],
        mode,
        1000,
        SimpleNamespace(verify=verify),
        lambda *a: False,
    )
    assert result.artifacts["metrics.json"] == b"{}" and stages == [
        "stage1",
        "stage2" if mode == "same-profile" else "verify",
    ]
    if not can_chown:
        assert len(chown_calls) == 3 and all((uid, gid) == (65534, 65534) for _, uid, gid in chown_calls)


def test_m08_timeout(tmp_path):
    with engine(tmp_path, hang=True) as (c, calls):
        d = packet(tmp_path)
        url = launch(c, d)
        for _ in range(250):
            if c.get(url, headers=H).json()["status"] != "running":
                break
            time.sleep(0.1)
        assert wait_job(c, url)["failure_category"] == "timeout"
        paths = " ".join(p for _, p, _ in calls)
        assert paths.index("SIGTERM") < paths.index("SIGKILL") < paths.index("force=true")


def test_m07_uds_stage2(tmp_path):
    with engine(tmp_path) as (c, calls):
        for stage in ["stage1", "stage2"]:
            data = packet(tmp_path, stage=stage)
            wait_job(c, launch(c, data))
        creates = [(i, b) for i, (_, path, b) in enumerate(calls) if "/create" in path]
        assert len(creates) == 2 and any(
            m == "DELETE" for m, _, _ in calls[creates[0][0] : creates[1][0]]
        )
        first, second = (v["HostConfig"] for _, v in creates)
        assert all("judge" not in m["Target"] for m in first["Mounts"])
        assert second["NetworkMode"] == "none"
        assert {m["Target"] for m in second["Mounts"] if m["ReadOnly"]} >= {
            "/exp/work",
            "/exp/judge",
            "/exp/judge_input",
            "/exp/export",
        }


def test_m07_real_verify_http(monkeypatch, tmp_path):
    from http.server import ThreadingHTTPServer

    from knowledgeops_agent.research.runners import HttpSandboxRunner

    root = tmp_path / "exchange"
    key = "realverify"
    for folder in ("input", "work", "judge", "judge_input", "out"):
        (root / key / folder).mkdir(parents=True)
    hidden = "bundles/aa/" + "a" * 64
    (tmp_path / hidden).mkdir(parents=True)
    (tmp_path / hidden / "truth").write_text("correct")
    (root / key / "work/pred").write_text("correct")
    script = """assert open('work/pred').read()==open('assets/test/truth').read()
try:open('work/pred','w')
except PermissionError:pass
else:raise AssertionError('work writable')
open('out/metrics.json','w').write('{"score":1}')
"""
    (root / key / "judge/verifier.py").write_text(script)
    monkeypatch.setattr(server, "EXCHANGE", root)
    monkeypatch.setattr(server, "VAULT", tmp_path)
    monkeypatch.setattr(server, "TOKEN", b"offline-test")
    scratch = tmp_path / "scratch"
    scratch.mkdir()
    monkeypatch.setattr(server, "ROOT", scratch)
    with ThreadingHTTPServer(("127.0.0.1", 0), server.Handler) as http:
        t = threading.Thread(target=http.serve_forever, daemon=True)
        t.start()
        try:
            runner = HttpSandboxRunner(f"http://127.0.0.1:{http.server_port}", "offline-test")
            packet = dict(
                attempt_id=key,
                timeout_seconds=5,
                seed=1,
                asset_mounts=[dict(alias="test", subpath=hidden, storage_kind="bundle")],
                verifier_sha256=hashlib.sha256(script.encode()).hexdigest(),
            )
            packet.update(
                {
                    k + "_subpath": key + "/" + k
                    for k in ("work", "input", "judge", "judge_input", "out")
                }
            )
            result = runner.verify(packet)
            assert result.exit_code == 0 and result.artifacts["metrics.json"] == b'{"score":1}', (
                result.stderr
            )
        finally:
            http.shutdown()
            t.join()


def test_m08_no_cross_attempt_or_injected_bootstrap(tmp_path):
    with engine(tmp_path) as (c, calls):
        body = packet(tmp_path)
        (tmp_path / "abc/bootstrap-stage1").mkdir()
        assert c.post("/jobs", headers=H, json=body).status_code == 409
        assert not any("/create" in path for _, path, _ in calls)


def test_m08_uds_failed_creation(tmp_path):
    with engine(tmp_path, fail_create=True) as (c, calls):
        body = packet(tmp_path)
        assert c.post("/jobs", headers=H, json=body).status_code == 503
        assert c.get("/health", headers=H).json()["active_jobs"] == 0
        assert c.get("/jobs/abc-stage1", headers=H).status_code == 503
        assert c.post("/jobs", headers=H, json=body).status_code == 409
        assert sum(path.endswith("/create") for m, path, b in calls) == 1


def test_m09_unprivileged_landlock():
    """以实际服务 UID 复用同一对抗输入。兄弟文件原本同属该 UID，排除普通文件权限误判。"""
    import subprocess
    import sys

    as_root = os.geteuid() == 0
    uid_assert = (
        "assert os.geteuid()==65534 and os.getegid()==65534"
        if as_root
        else "assert os.geteuid()!=0 and os.getegid()!=0"
    )
    program = f"""
import sys, tempfile, os
sys.path.insert(0,"tests")
from test_runtime_isolation import test_m09_landlock, Path, pytest
{uid_assert}
with tempfile.TemporaryDirectory(dir='/tmp') as d, pytest.MonkeyPatch.context() as m:
    test_m09_landlock(Path(d),m)
"""
    extra = {"user": 65534, "group": 65534, "extra_groups": []} if as_root else {}
    subprocess.run(
        [sys.executable, "-B", "-c", program],
        check=True,
        timeout=20,
        env={"PATH": "/usr/local/bin:/usr/bin:/bin", "HOME": "/tmp"},
        **extra,
    )


def test_m15_production_bootstrap():
    import yaml
    from test_exec37r1_compose import ComposeLoader

    prod = yaml.load(Path("compose.yaml").read_text(), Loader=ComposeLoader)
    for key in ("init", "api", "worker"):
        service = prod["services"][key]
        path = service["environment"]["RUNTIME_PROFILES_PATH"]
        assert f"./config/runtime-profiles.json:{path}:ro" in service["volumes"]


def test_m16_cancel_during_verify():
    from types import SimpleNamespace

    from knowledgeops_agent.research.heavy import verify_with_control
    from knowledgeops_agent.research.runners import RunnerResult

    active = threading.Event()
    released = threading.Event()

    def verify(body):
        active.set()
        assert released.wait(3)
        return RunnerResult(cancelled=True, exit_code=-9)

    def cancel(key):
        assert key == "trial" and active.is_set()
        released.set()
        return True

    assert verify_with_control(
        SimpleNamespace(cancel=cancel, verify=verify),
        {"attempt_id": "trial"},
        lambda stage, key: active.is_set(),
    ).cancelled


def test_driver_readonly_library_dirs_supports_custom_python_prefix(tmp_path, monkeypatch):
    """非 /usr 安装的 Python（如 CI hostedtoolcache）须自动纳入只读标准库目录，且不扩大标准容器授权面。"""
    from sandbox import driver

    custom_prefix = tmp_path / "hostedtoolcache/Python/3.12.16/x64"
    custom_stdlib = custom_prefix / "lib/python3.12"
    custom_stdlib.mkdir(parents=True)
    fake_os = custom_stdlib / "os.py"
    fake_os.write_text("", encoding="utf-8")

    monkeypatch.setattr(driver.sys, "base_prefix", "/usr/local")
    monkeypatch.setattr(driver.os, "__file__", "/usr/local/lib/python3.12/os.py")
    standard_dirs = driver._readonly_library_dirs()
    assert str(custom_prefix / "lib") not in standard_dirs
    assert standard_dirs == [
        p
        for p in (
            "/usr/local/lib",
            "/usr/lib",
            "/usr/share/fonts",
            "/usr/share/fontconfig",
            "/usr/share/zoneinfo",
            "/etc/fonts",
        )
        if driver.os.path.isdir(p)
    ]

    monkeypatch.setattr(driver.sys, "base_prefix", str(custom_prefix))
    monkeypatch.setattr(driver.os, "__file__", str(fake_os))
    custom_dirs = driver._readonly_library_dirs()
    assert str((custom_prefix / "lib").resolve()) in custom_dirs
    assert str(custom_stdlib.resolve()) not in custom_dirs
