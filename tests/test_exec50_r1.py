"""EXEC-50 Round 1。真实临时 PG、卷内文件、HTTP 沙箱与 UDS 假引擎。"""

import errno
import hashlib
import json
import os
import subprocess
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager, nullcontext
from pathlib import Path
from types import SimpleNamespace as NS
from uuid import uuid4

import httpx
import pytest
import test_multi_runtime as m
from sqlalchemy import event
from test_runtime_isolation import H, engine, launch, packet, wait_job

from knowledgeops_agent.app.runs import worker
from knowledgeops_agent.assets import AssetError
from knowledgeops_agent.core import runtime_profiles as rt
from knowledgeops_agent.core.config import Settings
from knowledgeops_agent.research import code_bundle, exports, heavy, runtime
from knowledgeops_agent.research.contracts import PromoteExperimentExportRequest as Promote
from knowledgeops_agent.research.runners import RunnerUnavailable
from provisioner import server as prov
from sandbox import server

services, client, isolate = m.services, m.client, m.isolate


@pytest.mark.parametrize(
    "message,category",
    [
        ("RuntimeError: CUDA driver error: out of memory", "gpu_oom"),
        ("CUDA error: out of memory", "gpu_oom"),
        ("CUDA DRIVER ERROR:  OUT OF MEMORY", "gpu_oom"),
        ("CUDA out of memory", "gpu_oom"),
        ("torch.OutOfMemoryError", "gpu_oom"),
        ("torch.cuda.OutOfMemoryError", "gpu_oom"),
        ("CUBLAS_STATUS_ALLOC_FAILED", "gpu_oom"),
        ("Free memory on device cuda:0 is less than desired GPU memory utilization", "gpu_oom"),
        ("RuntimeError: division by zero", "runtime_error"),
        ("RuntimeError: out of memory", "runtime_error"),
    ],
)
def test_gpu_failure_category(message, category):
    assert prov.classify({"ExitCode": 1}, message) == category
    assert prov.classify({"ExitCode": 0}, message) is None


def test_catalog_without_runtime_services_uses_relocated_config(tmp_path, monkeypatch):
    from knowledgeops_agent.core import resources

    root = tmp_path / "other checkout"
    package = root / "backend/src/knowledgeops_agent"
    package.mkdir(parents=True)
    monkeypatch.setattr(resources, "PACKAGE_ROOT", package)
    registry = json.loads(m.CONFIG.read_text())
    registry["profiles"][0]["display_name"] = "本地轻量档"
    (root / "config").mkdir()
    (root / m.CONFIG).write_text(json.dumps(registry))
    monkeypatch.chdir(tmp_path)
    profiles, ready = runtime.catalog(NS(), live=True)
    assert profiles["cpu-lite"].display_name == "本地轻量档"
    assert ready == {}


@pytest.fixture
def scenario(client, services, monkeypatch, tmp_path):
    m.enable(services, monkeypatch, tmp_path)
    _, chat, b, node = m.setup_branch(client, services, tmp_path)

    def approved(profile="gpu-pytorch", sid=None):
        if not sid:
            sid = m.series(services, chat, node, profile)
            m.lock(client, b, sid)
        eid = m.propose(services, chat, sid, call=uuid4().hex)["id"]
        m.action(client, b, eid, "approve")
        return eid, sid

    def make(sid=None):
        eid, sid = approved("cpu-science", sid)
        path = tmp_path / "vault/.exp-staging" / eid

        def success(*args):
            (path / "nested/empty").mkdir(parents=True, mode=0o700)
            (path / "weights").write_bytes(b"model")
            return m.runner_result()

        monkeypatch.setattr(heavy, "execute", success)
        m.exp.execute(services.jobs, eid, None)
        assert path.exists()
        return eid, sid, path

    def promote(eid, agent=None):
        return exports.promote_export(
            services,
            b.split("/")[-1],
            eid,
            Promote(name="实验产出", category="artifact", operation_id="save"),
            agent=agent,
        )

    @contextmanager
    def agent(cid=chat):
        jobs = services.jobs
        run = jobs.enqueue(cid, "转正", request_key=uuid4().hex)
        assert jobs.claim("r1", run_id=run["id"], generation=run["generation"])
        try:
            yield NS(jobs=jobs, run_id=run["id"], worker_id="r1")
        finally:
            jobs.finish(run["id"], "r1", status="completed")

    return NS(
        approved=approved,
        make=make,
        promote=promote,
        agent=agent,
        b=b,
        vault=services.assets.vault,
        chat=chat,
        node=node,
    )


@pytest.mark.parametrize("kind", ["branch", "limit", "replay"])
def test_r1_p0_1_no_io(scenario, client, monkeypatch, kind):
    from test_research_commits import _save_snapshot

    v = scenario
    eid, sid, _ = v.make()
    if kind == "branch":
        branch = client.get(v.b).json()["main_branch_id"]
        fixed = _save_snapshot(client, v.b + "/branches/" + branch, "snapshot")
        fork = m.ok(
            client.post(
                v.b + "/branches",
                json=dict(
                    operation_id="fork",
                    source_commit_id=fixed["id"],
                    name="另一条分支",
                    conversation_mode="clean",
                ),
            )
        )
        who = v.agent(fork["conversation"]["id"])
    elif kind == "limit":
        with v.agent() as a:
            v.promote(eid, a)
        eid, _, _ = v.make(sid)
        who = v.agent()
    else:
        saved = v.promote(eid)
        who = nullcontext(None)

    def forbidden(*args, **kwargs):
        pytest.fail("转正预检未完成就访问卷")

    monkeypatch.setattr(v.vault, "access", forbidden)
    monkeypatch.setattr(exports, "scan", forbidden)
    with who as ctx:
        if kind == "branch":
            with pytest.raises(PermissionError, match="本分支"):
                v.promote(eid, ctx)
        elif kind == "limit":
            with pytest.raises(AssetError, match="auto_promote_limit_reached"):
                v.promote(eid, ctx)
        else:
            assert v.promote(eid) == saved


def test_r1_p0_1_order(scenario, monkeypatch):
    v = scenario
    eid, _, _ = v.make()
    calls = []
    for obj, name in [
        (v.vault, "access"),
        (exports, "scan"),
        (exports, "eligible"),
        (exports, "quota"),
        (v.vault, "publish_bundle"),
    ]:
        fn = getattr(obj, name)

        def observe(*args, _fn=fn, _name=name, **kw):
            calls.append(_name)
            return _fn(*args, **kw)

        monkeypatch.setattr(obj, name, observe)
    v.promote(eid)
    assert (
        calls.index("eligible")
        < calls.index("scan")
        < calls.index("access")
        < calls.index("quota")
        < calls.index("publish_bundle")
    ), calls
    assert calls[: calls.index("publish_bundle")].count("eligible") >= 2


@pytest.mark.parametrize("case", ["none", "exdev", "commit", "hardlink", "empty", "bytes"])
def test_r1_p1_1_publish(scenario, services, monkeypatch, case):
    v = scenario
    eid, _, stage = v.make()
    inode = stage.stat().st_ino
    if case in ("none", "bytes"):
        with services.sessions.begin() as s:
            row = s.get(m.E, eid)
            if case == "none":
                row.receipt = None
            else:
                row.export_bytes += 1
    if case in ("none", "empty"):
        saved = v.promote(eid)
        assert saved["category"] == "package" and saved["origin_type"] == "experiment"
        if case == "empty":
            assert (
                v.vault.root / saved["storage_relpath"] / "nested/empty"
            ).stat().st_mode & 0o777 == 0o755
        return
    if case == "hardlink":
        os.link(stage / "weights", stage / "alias")
        with pytest.raises(AssetError) as e:
            v.promote(eid)
        assert e.value.status == 422
    elif case == "bytes":
        monkeypatch.setattr(
            v.vault, "publish_bundle", lambda *a, **kw: pytest.fail("字节数复查前已发布")
        )
        with pytest.raises(AssetError, match="export_not_available"):
            v.promote(eid)
    else:
        moves = []
        original = os.rename

        def rename(src, dst, **kw):
            if src == eid or dst == eid:
                moves.append((src, dst))
                if case == "exdev" and src == eid:
                    raise OSError(errno.EXDEV, "cross-volume")
            return original(src, dst, **kw)

        monkeypatch.setattr(os, "rename", rename)
        if case == "exdev":
            with pytest.raises(AssetError, match="cross_device"):
                v.promote(eid)
            assert len(moves) == 1
        else:

            def fail(s):
                if moves:
                    raise RuntimeError("commit aborted")

            event.listen(services.sessions, "before_commit", fail)
            try:
                with pytest.raises(RuntimeError, match="commit aborted"):
                    v.promote(eid)
            finally:
                event.remove(services.sessions, "before_commit", fail)
            assert len(moves) == 2 and moves[0] == moves[1][::-1]
    assert stage.stat().st_ino == inode and (stage / "weights").read_bytes() == b"model"
    with services.sessions() as s:
        assert not s.get(m.E, eid).exported_asset_id


@pytest.mark.parametrize("long", [False, True])
def test_r1_p0_2_stream(tmp_path, long):
    err = b"x" * (4 << 20) + b"CUDA out of memory" if long else b"progress"
    with engine(tmp_path, stderr=err) as (c, _):
        url = launch(c, packet(tmp_path))
        row = wait_job(c, url)
        if long:
            assert row["failure_category"] == "gpu_oom" and row["stderr_tail"].endswith(
                "CUDA out of memory"
            )
            assert (tmp_path / "abc/logs/stage1.stderr.log").stat().st_size <= 4 << 20
            assert c.get(url + "/logs", headers=H).json()["truncated"] is True
        else:
            chunk = c.get(url + "/logs?offset=65535", headers=H).json()
            assert chunk["text"] == "中文progressCUDA out of memory"
            assert not chunk["truncated"] and row["failure_category"] == "runtime_error"


def test_r1_p0_2_archive(scenario, services, client, tmp_path, monkeypatch):
    eid, _ = scenario.approved()
    url = scenario.b + "/experiments/" + eid + "/logs"

    def run(*args):
        d = rt.EXCHANGE / eid / "logs"
        d.mkdir(parents=True)
        (d / "stage1.log").write_text("进度")
        (d / "stage1.truncated").touch()
        assert m.ok(client.get(url))["truncated"]
        return m.runner_result()

    monkeypatch.setattr(heavy, "execute", run)
    m.exp.execute(services.jobs, eid, None)
    data = m.ok(client.get(url + "?stage=all"))
    assert data["truncated"] and data["text"].startswith("进度")
    with services.sessions() as s:
        assert s.get(m.E, eid).receipt["logs"]["stage1"]["truncated"] is True


def test_r1_p0_3_tmpfs(tmp_path):
    cfg = rt.load_profiles(m.CONFIG)["gpu-pytorch"]
    spec = prov.spec_for(prov.Job(**packet(tmp_path)), cfg, tmp_path, tmp_path)
    for name in ["/tmp", "/exp/cache"]:
        assert {"uid=65534", "gid=65534", "mode=0700"} <= set(
            spec["HostConfig"]["Tmpfs"][name].split(",")
        )


@pytest.mark.parametrize("profile", ["gpu-vllm", "gpu-pytorch", "cpu-science"])
def test_r1_p0_3_images(profile):
    cli = subprocess.check_output(
        [sys.executable, "scripts/prepare_runtime_images.py", "--dry-run", "--profile", profile],
        text=True,
    )
    dockerfile = Path("infra/runtimes", profile + ".Dockerfile").read_text()
    if profile.startswith("gpu"):
        assert "uid=65534,gid=65534,mode=0700" in cli
        assert "ENV TORCH_CUDA_ARCH_LIST=$" + "{TORCH_CUDA_ARCH_LIST}" in dockerfile
        if profile == "gpu-vllm":
            assert "import vllm" in cli
    else:
        assert "TORCH_CUDA_ARCH_LIST" not in dockerfile + cli


@pytest.mark.parametrize("reason", ["stale", "offline", "quota", "image_missing"])
def test_r1_p1_2_claim(scenario, monkeypatch, services, reason):
    eid, sid = scenario.approved()
    with services.sessions.begin() as s:
        s.get(m.S, sid).auto_loop_config = {"enabled": True, "active_attempt_id": eid}
    with monkeypatch.context() as mp:
        if reason == "quota":

            def full(*args):
                raise AssetError(409, "quota_exceeded")

            mp.setattr(runtime, "quota", full)
        else:
            state = (
                {}
                if reason == "stale"
                else dict(
                    checked_at=m.db.utcnow().isoformat(),
                    provisioner_ok=reason != "offline",
                    gpu={"available": True},
                    profiles=[{"id": "gpu-pytorch", "availability": "image_missing"}],
                )
            )
            mp.setattr(rt, "read_status", lambda settings: state)
        assert not m.exp._claim(services.jobs, eid)
        with services.sessions() as s:
            if reason == "image_missing":
                assert s.get(m.E, eid).status == "cancelled"
                return
            assert (
                s.get(m.E, eid).status == "approved" and s.get(m.S, sid).auto_loop_config["enabled"]
            )
    assert m.exp._claim(services.jobs, eid) == sid


def test_r1_p1_2_startup(monkeypatch):
    from knowledgeops_agent.retrieval import indexing

    events = []

    def noop():
        pass

    settings = NS(
        sandbox_provisioner_enabled=True,
        sandbox_available=False,
        celery_broker_url="",
        worker_concurrency=1,
        app_log_level="info",
        asset_max_concurrent_downloads=1,
    )
    svc = NS(
        engine=None,
        sessions=None,
        jobs=NS(recover_on_startup=noop),
        settings=settings,
        downloads=NS(recover=noop, queued=lambda n: []),
        recover_sandbox_experiments=noop,
        close=noop,
        check_maintenance=noop,
    )
    monkeypatch.setattr(worker, "_services", None)
    monkeypatch.setattr(worker, "get_settings", lambda: settings)
    monkeypatch.setattr(worker, "create_services", lambda cfg: svc)
    monkeypatch.setattr(worker, "worker_lease", lambda engine: nullcontext(NS(check=noop)))
    monkeypatch.setattr(indexing, "recover_interrupted_rag_jobs", lambda s: 0)
    monkeypatch.setattr(
        worker,
        "create_queue",
        lambda *a, **kw: NS(worker_main=lambda argv: events.append("consume")),
    )
    monkeypatch.setattr(rt, "probe_once", lambda settings: events.append("first"), raising=False)
    monkeypatch.setattr(
        worker,
        "Thread",
        lambda **kw: NS(start=lambda: events.append(kw["name"]), join=lambda **k: None),
    )
    worker.main()
    assert events[:2] == ["first", "runtime-health-probe"], events


def test_r1_p1_3_disabled():
    cfg = Settings(_env_file=None, sandbox_provisioner_enabled=False)
    data = rt.profiles(cfg, {})
    assert not data.stale and all(
        p.availability == "disabled" for p in data.profiles if p.pool != "cpu_lite"
    )


@pytest.mark.parametrize(
    "body",
    [
        "import judge.verifier",
        "from judge.verifier import x",
        "__import__('verifier')",
        "importlib.import_module('verifier')",
        "import_module(name='judge.verifier.x')",
        "from judge import verifier",
    ],
)
def test_r1_p1_4_import(body):
    with pytest.raises(ValueError, match="forbidden_cross_stage_import") as err:
        code_bundle.freeze_helpers([dict(path="helper.py", content=body)])
    assert err.value.status == 422


def test_r1_p2_helpers():
    assert code_bundle.freeze_helpers([dict(path="utils/types.py", content="a=1")])
    for name in ["types.py", "json/__init__.py", "../run.py"]:
        with pytest.raises(AssetError) as err:
            code_bundle.freeze_helpers([dict(path=name, content="a=1")])
        assert err.value.status == 422


def test_r1_p1_5_origin():
    assert (
        Settings(
            _env_file=None, sandbox_provisioner_url="http://private-runner:8123/"
        ).sandbox_provisioner_url
        == "http://private-runner:8123"
    )
    for url in [
        "http://host",
        "https://host:8095",
        "http://x:y@host:45",
        "http://host:45/api",
        "http://host:45?q=1",
        "http://host:45#f",
        "http://a b:80",
    ]:
        with pytest.raises(ValueError):
            Settings(_env_file=None, sandbox_provisioner_url=url)


@contextmanager
def serving(tmp_path, monkeypatch):
    from http.server import ThreadingHTTPServer

    scratch = tmp_path / "scratch"
    scratch.mkdir()
    monkeypatch.setattr(server, "ROOT", scratch)
    monkeypatch.setattr(server, "VAULT", tmp_path)
    monkeypatch.setattr(server, "EXCHANGE", tmp_path)
    monkeypatch.setattr(server, "TOKEN", b"local")
    with ThreadingHTTPServer(("127.0.0.1", 0), server.Handler) as http:
        th = threading.Thread(target=http.serve_forever, daemon=True)
        th.start()
        try:
            with httpx.Client(
                base_url=f"http://127.0.0.1:{http.server_port}",
                trust_env=False,
                timeout=12,
                headers={"X-Sandbox-Token": "local"},
            ) as c:
                yield c
        finally:
            http.shutdown()
            th.join()


def verify_packet(root):
    key = uuid4().hex
    src = "open('out/metrics.json','w').write('{}')"
    for name in ["input", "work", "judge", "judge_input", "out"]:
        (root / key / name).mkdir(parents=True)
    (root / key / "judge/verifier.py").write_text(src)
    return dict(
        attempt_id=key,
        timeout_seconds=5,
        verifier_sha256=hashlib.sha256(src.encode()).hexdigest(),
        out_subpath=key + "/out",
    )


def test_r1_p1_6_verify_cancel(tmp_path, monkeypatch):
    # 阻塞在已运行完毕、回执尚未收集的确定窗口。
    ready = threading.Event()
    release = threading.Event()
    original = server.collect

    def collect(*args):
        ready.set()
        assert release.wait(8)
        return original(*args)

    monkeypatch.setattr(server, "collect", collect)
    body = verify_packet(tmp_path)
    with serving(tmp_path, monkeypatch) as c, ThreadPoolExecutor(1) as pool:
        f = pool.submit(c.post, "/verify", json=body)
        try:
            assert ready.wait(6)
            cancel = c.post("/cancel/" + body["attempt_id"]).json()
        finally:
            release.set()
        reply = f.result().json()
        assert cancel == {"cancelled": False} and reply["exit_code"] == 0 and not reply["cancelled"]


def test_r1_p2_mounts(tmp_path, monkeypatch):
    a = dict(alias="a", visibility="shared", subpath="bundles/aa/" + "a" * 64)
    b = dict(a, alias="b", visibility="verifier_only")
    bad = dict(a, subpath="bundles/bb/" + "a" * 64)
    for item in [a, bad]:
        (tmp_path / item["subpath"]).mkdir(parents=True)
    with serving(tmp_path, monkeypatch) as c:
        codes = [
            c.post("/verify", json=dict(**verify_packet(tmp_path), asset_mounts=items)).status_code
            for items in [[a, a], [a, b], [bad], [dict(a, alias=f"f{i}") for i in range(17)]]
        ]
        assert codes == [400] * 4


@pytest.mark.parametrize("lost", [False, True])
def test_r1_p1_7_poll(monkeypatch, lost):
    calls = []

    def responder(req):
        path = req.url.path
        calls.append(path)
        if path == "/jobs":
            return httpx.Response(201, json=dict(job_id="job-stage1"))
        if path.endswith("/cancel"):
            return httpx.Response(200, json={})
        if lost or calls.count(path) == 1:
            raise httpx.ReadTimeout("transient")
        return httpx.Response(
            200,
            json=dict(job_id="job-stage1", attempt_id="job", stage="stage1", status="completed"),
        )

    monkeypatch.setattr(
        rt,
        "connection",
        lambda cfg: httpx.Client(transport=httpx.MockTransport(responder), base_url="http://mock"),
    )

    def run():
        return heavy.run_job(
            None, dict(attempt_id="job", stage="stage1", timeout_seconds=3), lambda *_: False
        )

    if lost:
        with pytest.raises(RunnerUnavailable):
            run()
        assert 3 <= calls.count("/jobs/job-stage1") <= 5 and calls[-1].endswith("/cancel")
    else:
        assert run()["status"] == "completed"
    assert calls.count("/jobs") == 1


@pytest.mark.parametrize("pool", ["gpu", "cpu_lite"])
def test_r1_p1_7_unknown(scenario, services, pool, client):
    profile = "gpu-pytorch" if pool == "gpu" else "cpu-lite"
    blocked = []
    for _ in range(rt.CAPACITY[pool]):
        eid, _ = scenario.approved(profile)
        blocked.append(eid)
        with services.sessions.begin() as s:
            row = s.get(m.E, eid)
            row.status = "unknown" if pool == "gpu" else "running"
            if pool == "cpu_lite":
                row.queue_pool = None
    nxt, sid = scenario.approved(profile)
    assert m.exp._claim(services.jobs, nxt) is None
    if pool == "gpu":
        m.action(client, scenario.b, blocked[0], "acknowledge_stop", reason="已停")
        assert m.exp._claim(services.jobs, nxt) == sid


def test_r1_p2_no_export(scenario, services, monkeypatch):
    eid, _ = scenario.approved()
    original = rt.load_profiles

    def profiles(path):
        data = original(path)
        data["gpu-pytorch"].supports_export = False
        return data

    monkeypatch.setattr(rt, "load_profiles", profiles)
    assert m.exp._claim(services.jobs, eid)
    with services.sessions() as s:
        assert s.get(m.E, eid).export_bytes == 0


def test_r1_p2_defaults():
    for cls, fields in [
        (m.E, ["runtime_profile", "helper_files", "export_bytes"]),
        (m.S, ["runtime_profile", "asset_mounts", "verifier_mode"]),
    ]:
        for field in fields:
            assert cls.__table__.c[field].default is not None


def test_r1_p1_8_shutdown(tmp_path):
    with engine(tmp_path, hang=True) as (c, calls):
        launch(c, packet(tmp_path))
        start = time.monotonic()
    assert time.monotonic() - start < 9
    assert any(method == "DELETE" and "/cid?" in path for method, path, _ in calls), calls


def test_r1_p1_8_orphan(tmp_path):
    from urllib.parse import parse_qs, urlsplit

    with engine(tmp_path, fail_create=True) as (c, calls):
        assert c.post("/jobs", headers=H, json=packet(tmp_path)).status_code == 503
        filters = [
            json.loads(parse_qs(urlsplit(path).query)["filters"][0])["label"]
            for _, path, _ in calls
            if "/containers/json" in path
        ]
        assert {
            "knowledgeops.managed=true",
            "knowledgeops.attempt_id=abc",
            "knowledgeops.stage=stage1",
        } <= set(filters[-1])
        assert any(method == "DELETE" and "/lost?" in path for method, path, _ in calls)


def test_r1_p1_8_timeouts(tmp_path, monkeypatch):
    requests = []
    original = httpx.HTTPTransport.handle_request

    def request(t, r):
        if r.url.host == "docker" and (
            r.url.path.endswith(("/create", "/start")) or r.method == "DELETE"
        ):
            requests.append(r.extensions["timeout"]["read"])
        return original(t, r)

    monkeypatch.setattr(httpx.HTTPTransport, "handle_request", request)
    with engine(tmp_path) as (c, _):
        wait_job(c, launch(c, packet(tmp_path)))
        assert len(requests) == 3 and all(10 <= n <= 15 for n in requests)


def test_r1_p1_8_retention(tmp_path, monkeypatch):
    monkeypatch.setattr(prov, "JOB_HISTORY_LIMIT", 1, raising=False)
    with engine(tmp_path) as (c, _):
        first = launch(c, packet(tmp_path))
        wait_job(c, first)
        p = packet(tmp_path, stage="stage2")
        second = launch(c, p)
        wait_job(c, second)
        assert c.get(first, headers=H).status_code == 404
        assert c.post("/jobs", headers=H, json=packet(tmp_path)).status_code == 409


def test_r1_p1_8_drain(tmp_path, monkeypatch):
    release = threading.Event()
    original = prov.drain

    def delayed(*args):
        time.sleep(2.25)
        original(*args)
        release.set()

    monkeypatch.setattr(prov, "drain", delayed)
    with engine(tmp_path) as (c, calls):
        launch(c, packet(tmp_path))
        assert release.wait(5)
        # 自然退出须在日志收齐后再删除容器。
        idx = [i for i, (_, path, _) in enumerate(calls) if "/logs?" in path]
        assert idx and not any(method == "DELETE" for method, _, _ in calls[: idx[0]])


def test_r1_p1_9_shared_deadline(monkeypatch):
    from celery.signals import worker_shutting_down

    stop = threading.Event()
    ready = threading.Event()
    saved = threading.Event()
    pool = worker.ExperimentPools(stop=stop)
    monkeypatch.setattr(worker, "_experiment_pool", pool)
    svc = NS(
        downloads=NS(recover=lambda: None, queued=lambda n: []),
        settings=NS(asset_max_concurrent_downloads=1),
    )

    def finalize():
        ready.set()
        if stop.wait(4):
            time.sleep(0.12)
            saved.set()

    with worker.download_pool(svc, stop, lambda: None):
        pool.submit("gpu", finalize)
        assert ready.wait(2)
        start = time.monotonic()
        worker_shutting_down.send(sender=None)
    assert saved.is_set() and time.monotonic() - start < 2.95
