"""EXEC-50：从真实旧版数据、受管卷及操作回执验证实验生命周期。"""

import json
import os
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor
from datetime import timedelta
from pathlib import Path
from uuid import uuid4

import pytest
from alembic import command
from alembic.config import Config
from alembic.script import ScriptDirectory
from sqlalchemy import func, select, text
from sqlalchemy.orm import Session
from test_compute_assets import A, error, ok, upload
from test_migration_0074_research_experiment_engine import _restore_0073
from test_research_experiments import (
    DESIGN,
    _with_run,
    action,
    finish,
    lock,
    propose,
    runner_result,
    setup_branch,
)
from test_research_experiments import (
    client as api_client,
)
from test_research_experiments import (
    services as api_services,
)

from knowledgeops_agent.assets import AssetError
from knowledgeops_agent.persistence import models as db
from knowledgeops_agent.research import experiments as exp
from knowledgeops_agent.research.commits import _series_snapshot

client, services = api_client, api_services
E, S = db.ResearchExperiment, db.ResearchExperimentSeries
CAT = "/api/research/runtime-profiles"
CONFIG = Path("config/runtime-profiles.json")


@pytest.fixture(autouse=True)
def isolate(monkeypatch, tmp_path):
    monkeypatch.setenv("COMPUTE_ASSETS_ROOT", str(tmp_path / "vault"))


def test_m01_legacy_roundtrip(_test_database_admin):
    _, engine = _test_database_admin
    cfg = Config("alembic.ini")
    assert ScriptDirectory.from_config(cfg).get_current_head() == "0079"
    with engine.connect() as c, c.begin() as tx:
        schema = "rt_" + uuid4().hex
        c.execute(text(f'CREATE SCHEMA "{schema}"'))
        c.execute(text(f'SET LOCAL search_path TO "{schema}"'))
        cfg.attributes["connection"] = c
        command.upgrade(cfg, "0073")
        _restore_0073(c)
        for version, file in [("0074", "research_e0f458c_0074"), ("0075", "research_12708f6_0075")]:
            command.upgrade(cfg, version)
            data = json.loads(Path("tests/fixtures", file + ".json").read_text())
            c.execute(text("SET CONSTRAINTS ALL DEFERRED"))
            for table in [
                "conversations",
                "research_tasks",
                "research_branches",
                "research_revisions",
                "research_maps",
                "research_branch_conversations",
                "research_experiment_series",
                "research_permits",
                "runs",
            ]:
                rows = data.get(table, [])
                for row in rows if type(rows) is list else [rows]:
                    if table == "conversations":
                        row["latest_snapshot_id"] = None
                    c.execute(
                        text(
                            f"INSERT INTO {table} SELECT * FROM jsonb_populate_record(NULL::{table},CAST(:row AS jsonb))"
                        ),
                        {"row": json.dumps(row)},
                    )
            c.execute(text("SET CONSTRAINTS ALL IMMEDIATE"))
        command.upgrade(cfg, "0077")

        def snapshot():
            return [
                c.scalars(text(f"select to_jsonb(r) from {table} r order by id")).all()
                for table in ("research_experiments", "research_experiment_series")
            ]

        before = snapshot()
        for i in range(2):
            command.upgrade(cfg, "0078")
            command.upgrade(cfg, "0079")
            with Session(c, join_transaction_mode="create_savepoint") as s:
                assert s.scalar(select(E)).runtime_profile == "cpu-lite"
                for row in s.scalars(select(S)):
                    assert (
                        row.runtime_profile == row.verifier_mode == "cpu-lite"
                        and row.asset_mounts == []
                    )
                    snap = _series_snapshot(row)
                    assert not set(snap) & {"runtime_profile", "asset_mounts", "verifier_mode"}
                    if row.design_plan:
                        assert snap == data["snapshot"]
            if not i:
                command.downgrade(cfg, "0077")
                assert snapshot() == before
        command.downgrade(cfg, "0078")
        for sql in [
            "update research_experiment_series set runner_kind='provisioner-v1'",
            "update research_experiment_series set timeout_seconds=500",
            "update research_experiment_series set runtime_profile='custom'",
            """insert into compute_assets (id,created_at,name,category,notes,tags,storage_kind,status,byte_size,file_count,content_sha256,origin_type,allow_patterns,preview_json) values ('e',now(),'test','model','','[]','bundle','ready',1,1,'x','experiment','[]','{}')""",
        ]:
            sp = c.begin_nested()
            c.execute(text(sql))
            with pytest.raises(RuntimeError, match="0078"):
                command.downgrade(cfg, "0077")
            sp.rollback()
        tx.rollback()


def test_m02_catalog(tmp_path):
    assert CONFIG.is_file()
    from knowledgeops_agent.core.runtime_profiles import load_profiles

    data = json.loads(CONFIG.read_text())
    p = tmp_path / "catalog.json"
    assert len(load_profiles(CONFIG)) == 4
    extra = dict(data["profiles"][1], id="my-cpu", image="mine:local", memory_mb=3072)
    data["profiles"].append(extra)
    p.write_text(json.dumps(data))
    assert load_profiles(p)["my-cpu"].memory_mb == 3072
    for override in [
        dict(id="../"),
        dict(id="cpu-lite"),
        dict(min_timeout_seconds=3600),
        dict(image=None),
        dict(image="bad tag"),
    ]:
        data["profiles"][-1] = {**extra, **override}
        p.write_text(json.dumps(data))
        with pytest.raises(ValueError):
            load_profiles(p)


def test_m03_resolver_permissions(client, services, tmp_path, monkeypatch):
    item = ok(upload(client))
    assert "runtimes" in ok(client.get("/api/readiness"))
    from knowledgeops_agent.assets.storage import LocalVolumeMountResolver
    from knowledgeops_agent.research.heavy import prepare_dirs

    with services.sessions() as s:
        a = s.get(db.ComputeAsset, item["id"])
        resolve = LocalVolumeMountResolver().resolve
        assert resolve(a).entry_filename == "demo.bin"
        assert resolve(a).mount_subpath == item["storage_relpath"].rsplit("/", 1)[0]
        for status, code in [("evicted", "asset_evicted"), ("deleted", "asset_missing")]:
            a.status = status
            with pytest.raises(AssetError, match=code):
                resolve(a)
    can_chown = os.geteuid() == 0 or (os.geteuid() == 65534 and os.getegid() == 65534)
    chown_calls = []
    if not can_chown:
        monkeypatch.setattr(os, "chown", lambda p, uid, gid: chown_calls.append((Path(p), uid, gid)))
    root, stage = prepare_dirs(tmp_path / "exchange", tmp_path / "vault", "attempt", True)
    targets = [root / "work", root / "out", stage]
    for d in targets:
        st = d.stat()
        assert st.st_mode & 0o777 == 0o700
        if can_chown:
            assert (st.st_uid, st.st_gid) == (65534, 65534)
    if not can_chown:
        assert chown_calls == [(d, 65534, 65534) for d in targets]


def series(s, chat, node, profile="cpu-lite", asset=None, mode="cpu-lite"):
    return _with_run(
        s,
        chat,
        uuid4().hex,
        exp.create_series,
        node,
        "实验",
        "测试",
        "open('out/metrics.json','w').write('{\"score\":1}')",
        dict(primary_metric="score", direction="maximize", seed=1, constraints=[]),
        design_plan=DESIGN,
        runtime_profile=profile,
        verifier_mode=mode,
        asset_mounts=[dict(asset_id=asset["id"], alias="a")] if asset else [],
    )["id"]


def mounted(c, s, tmp_path):
    _, chat, base, node = setup_branch(c, s, tmp_path)
    item = ok(upload(c))
    sid = series(s, chat, node, asset=item)
    lock(c, base, sid)
    eid = propose(s, chat, sid)["id"]
    return base, sid, eid, A + "/" + item["id"], item


def test_m04_protect_history(client, services, tmp_path):
    b, sid, eid, url, a = mounted(client, services, tmp_path)
    action(client, b, eid, "approve")
    for r in [client.post(url + "/evict", json={}), client.delete(url)]:
        error(r, 409, "asset_in_use")
    finish(client, services, b, eid, runner_result())
    assert ok(client.delete(url + "?confirm_with_references=true"))["mode"] == "tombstone"
    m = ok(client.get(b + "/experiment-series/" + sid))["asset_mounts"][0]
    assert (m["current_status"], m["asset_name_snapshot"], m["asset_sha256"]) == (
        "deleted",
        a["name"],
        a["content_sha256"],
    )


@pytest.mark.parametrize("delete", [False, True])
def test_m05_lock_order(client, services, tmp_path, delete):
    b, sid, eid, url, a = mounted(client, services, tmp_path)

    def approve():
        r = client.post(b + "/experiments/" + eid, json=dict(action="approve", operation_id="ap"))
        if r.is_success:
            assert exp._claim(services.jobs, eid) == sid
        return r

    def remove():
        return (
            client.delete(url + "?confirm_with_references=true")
            if delete
            else client.post(url + "/evict", json={})
        )

    with ThreadPoolExecutor(2) as pool:
        futures = [pool.submit(f) for f in (approve, remove)]
        responses = [f.result(timeout=10) for f in futures]
        assert sorted(r.status_code for r in responses) == [200, 409]
        assert next(r.json()["code"] for r in responses if not r.is_success) in (
            "asset_in_use",
            "asset_missing",
            "asset_evicted",
        )


def test_m06_helpers(tmp_path):
    assert Path("backend/src/knowledgeops_agent/research/code_bundle.py").exists()
    from types import SimpleNamespace

    from knowledgeops_agent.research.code_bundle import PgImmutableCodeSource, freeze_helpers

    files = freeze_helpers(
        [dict(path="x/a." + x, content="v=3") for x in "py json yaml yml txt md toml".split()]
    )
    PgImmutableCodeSource().materialize_to_dir(
        SimpleNamespace(helper_files=files, experiment_script="from x.a import v\nprint(v)"),
        tmp_path,
    )
    assert (
        subprocess.check_output(
            [
                sys.executable,
                "-P",
                "-c",
                f"import sys;sys.path.append('{tmp_path}');import experiment",
            ]
        ).strip()
        == b"3"
    )
    for path in [
        "../a.py",
        "/a.py",
        "x/.b.py",
        "x.zip",
        "json.py",
        "logging.py",
        "sitecustomize.py",
        "usercustomize.py",
        "a/" * 6 + "b.py",
        "x\\y.py",
        "verifier.py",
    ]:
        with pytest.raises(ValueError):
            freeze_helpers([dict(path=path, content="pass")])
    for body in ["bad =", "import verifier", "from verifier import a", "x" * 524289]:
        with pytest.raises(ValueError):
            freeze_helpers([dict(path="x.py", content=body)])
    for n, size in [(65, 1), (9, 524288)]:
        with pytest.raises(ValueError):
            freeze_helpers([dict(path=f"a{i}.md", content="a" * size) for i in range(n)])


def enable(s, monkeypatch, tmp_path):
    from knowledgeops_agent.core import runtime_profiles as rt

    monkeypatch.setattr(
        rt,
        "read_status",
        lambda settings: dict(
            checked_at=db.utcnow().isoformat(),
            provisioner_ok=True,
            gpu=dict(available=True, free_vram_mib=9000),
            profiles=[
                dict(id=i, availability="ready", image_digest="sha256:test")
                for i in rt.load_profiles(CONFIG)
            ],
        ),
    )
    monkeypatch.setattr(s.settings, "sandbox_provisioner_enabled", True)
    monkeypatch.setattr(rt, "EXCHANGE", tmp_path / "exchange")


def test_m10_fifo_m14_restart(client, services, tmp_path, monkeypatch):
    assert client.get(CAT).is_success
    enable(services, monkeypatch, tmp_path)
    _, chat, b, node = setup_branch(client, services, tmp_path)
    ids = []
    for p in ["gpu-pytorch", "gpu-vllm", "cpu-lite"]:
        sid = series(services, chat, node, p)
        lock(client, b, sid)
        eid = propose(services, chat, sid, call=p)["id"]
        action(client, b, eid, "approve")
        ids.append(eid)

    def view(i):
        return ok(client.get(b + "/experiments/" + ids[i]))

    assert view(1)["queue_position"] == 2

    def claim(i):
        return exp._claim(services.jobs, ids[i])

    assert not claim(1) and claim(0) and not claim(1) and claim(2)
    assert view(1)["queue_position"] == 1
    assert action(client, b, ids[1], "cancel")["queue_position"] is None
    with services.sessions.begin() as s:
        s.get(E, ids[2]).status = "dispatched"
    exp.recover(services.jobs)
    assert view(0)["status"] == view(2)["status"] == "unknown"


def test_m11_live_to_archive(client, services, tmp_path, monkeypatch):
    assert client.get(CAT).is_success
    enable(services, monkeypatch, tmp_path)
    _, chat, b, node = setup_branch(client, services, tmp_path)
    sid = series(services, chat, node, "gpu-pytorch")
    lock(client, b, sid)
    eid = propose(services, chat, sid)["id"]
    action(client, b, eid, "approve")
    url = b + "/experiments/" + eid + "/logs"
    from knowledgeops_agent.research import heavy

    def count():
        with services.sessions() as s:
            return s.scalar(select(func.count()).select_from(db.ConversationEvent))

    data = "a" * 65535 + "边界"

    def run(*args, **kwargs):
        d = tmp_path / "exchange" / eid / "logs"
        d.mkdir(parents=True, exist_ok=True)
        (d / "stage1.log").write_text(data)
        n = count()
        chunk = ok(client.get(url))
        assert (
            chunk["next_offset"] == 65535
            and chunk["text"] + ok(client.get(url + "?offset=65535"))["text"] == data
        )
        assert count() == n
        return runner_result()

    monkeypatch.setattr(heavy, "execute", run)
    exp.execute(services.jobs, eid, None)
    assert ok(client.get(url + "?offset=65535"))["text"] == "边界"


def test_m12_export_m13_limit_m05_race(client, services, tmp_path, monkeypatch):
    assert client.get(CAT).is_success
    enable(services, monkeypatch, tmp_path)
    _, chat, b, node = setup_branch(client, services, tmp_path)
    item = ok(upload(client))
    sid = series(services, chat, node, "cpu-science", item)
    lock(client, b, sid)
    from knowledgeops_agent.assets.storage import LocalVolumeMountResolver
    from knowledgeops_agent.research import exports, heavy

    def make():
        eid = propose(services, chat, sid, call=uuid4().hex)["id"]
        action(client, b, eid, "approve")
        d = tmp_path / "vault" / ".exp-staging" / eid

        def execute(*args, **kwargs):
            (d / "sub").mkdir(parents=True, exist_ok=True)
            (d / "sub/model").write_bytes(b"abc")
            (d / "params").write_bytes(b"k")
            return runner_result()

        monkeypatch.setattr(heavy, "execute", execute)
        exp.execute(services.jobs, eid, None)
        return eid, d, b + "/experiments/" + eid + "/promote-export"

    def reserved():
        return ok(client.get(A))["quota"]["reserved_bytes"]

    eid, d, url = make()
    assert reserved() == 4
    body = dict(name="训练", category="model", operation_id="promote")
    ino = d.stat().st_ino
    (d / "link").symlink_to(tmp_path)
    assert client.post(url, json=body).status_code == 422
    (d / "link").unlink()
    task = b.split("/")[-1]

    def agent(eid):
        from test_research_execution import focus_runtime

        from knowledgeops_agent.research.tools import promote_experiment_export

        run = services.jobs.enqueue(chat, "保存", request_key=eid)
        assert services.jobs.claim("focus-worker", run_id=run["id"], generation=run["generation"])
        try:
            return promote_experiment_export.func(
                runtime=focus_runtime(services, run, eid),
                task_id=task,
                experiment_id=eid,
                name="训练",
                category="model",
                reason="用户要求",
            )
        finally:
            services.jobs.finish(run["id"], "focus-worker", status="completed")

    agent(eid)
    with services.sessions() as s:
        a = s.get(db.ComputeAsset, s.get(E, eid).exported_asset_id)
        assert (
            a.origin_type == "experiment"
            and (tmp_path / "vault" / LocalVolumeMountResolver().resolve(a).mount_subpath)
            .stat()
            .st_ino
            == ino
        )
    assert reserved() == 0
    eid, d, url = make()
    with pytest.raises(AssetError, match="auto_promote_limit_reached"):
        agent(eid)
    with ThreadPoolExecutor(3) as pool:
        calls = [pool.submit(client.post, url, json=body) for _ in range(2)]
        other = pool.submit(client.post, A + "/" + item["id"] + "/evict", json={})
        assert ok(calls[0].result(10)) == ok(calls[1].result(10))
        ok(other.result(10))
    assert reserved() == 0
    assert not d.exists()
    sid = series(services, chat, node, "cpu-science")
    lock(client, b, sid)
    eid, d, url = make()
    assert d.exists() and reserved() == 4
    exports.maintain(services, db.utcnow() + timedelta(hours=73))
    assert not d.exists() and reserved() == 0
    error(client.post(url, json=body), 409, "export_expired")


def test_m13_m15_observation(client, services, monkeypatch, tmp_path):
    assert client.get(CAT).is_success
    from redis import Redis

    from knowledgeops_agent.core import runtime_profiles as rt

    r = Redis.from_url(os.environ["TEST_REDIS_URL"])
    assert r.connection_pool.connection_kwargs["db"] == 15
    monkeypatch.setattr(services.settings, "sandbox_provisioner_enabled", True)
    monkeypatch.setattr(services.settings, "runtime_redis_url", os.environ["TEST_REDIS_URL"])
    try:
        for free, tei in [(2000, False), (9000, True)]:
            r.setex(
                rt.KEY,
                30,
                json.dumps(
                    dict(
                        checked_at=db.utcnow().isoformat(),
                        provisioner_ok=True,
                        gpu=dict(available=True, free_vram_mib=free, tei_active=tei),
                    )
                ),
            )
            assert ok(client.get(CAT))["gpu"]["low_vram_warning"]
            assert ok(client.get("/api/readiness"))["runtimes"]["low_vram_warning"]
    finally:
        r.delete(rt.KEY)
    assert ok(client.get(CAT))["stale"]


def test_m16_auto_loop(client, services, tmp_path, monkeypatch):
    assert client.get(CAT).is_success
    enable(services, monkeypatch, tmp_path)
    _, chat, b, node = setup_branch(client, services, tmp_path)
    sid = series(services, chat, node, "gpu-vllm")
    lock(client, b, sid)
    url = b + "/experiment-series/" + sid
    cfg = ok(client.post(url + "/auto-loop", json=dict(operation_id="start", action="start")))[
        "auto_loop_config"
    ]
    rid = cfg["pending_run_id"]
    assert services.jobs.claim("auto", run_id=rid, generation=1)
    row = exp.propose_run(services.jobs, rid, "auto", "next", sid, "试验", "v=1")
    services.jobs.finish(rid, "auto", status="completed")
    from knowledgeops_agent.research import heavy
    from knowledgeops_agent.research.runners import RunnerResult

    monkeypatch.setattr(
        heavy,
        "execute",
        lambda *a, **kw: RunnerResult(
            duration_ms=3600000,
            exit_code=137,
            failure_category="gpu_oom",
            stderr=b"CUDA out of memory",
        ),
    )
    exp.execute(services.jobs, row["id"], None)
    cfg = ok(client.get(url))["auto_loop_config"]
    assert cfg["pending_run_id"] and cfg["last_result"]["failure_category"] == "gpu_oom"
    assert "gpu_memory_utilization=0.70" in cfg["last_result"]["failure_hint"]
    exp.recover(services.jobs)
    assert not ok(client.get(url))["auto_loop_config"]["enabled"]


def test_m17_dry_run():
    cmd = [sys.executable, "scripts/prepare_runtime_images.py", "--dry-run", "--profile"]
    for p in ("gpu-pytorch", "gpu-vllm", "cpu-science"):
        r = subprocess.run(cmd + [p], capture_output=True, text=True)
        assert r.returncode == 0 and p in r.stdout and "build" in r.stdout
        if p.startswith("gpu"):
            assert "get_device_capability" in r.stdout and "network" in r.stdout
    assert subprocess.call(cmd + ["../bad"]) != 0


def test_m15_compose_secret(tmp_path):
    import yaml
    from test_exec37r1_compose import ComposeLoader

    from knowledgeops_agent.core.config import Settings

    prod = yaml.load(Path("compose.yaml").read_text(), Loader=ComposeLoader)
    services = prod["services"]
    assert services["api"]["networks"] == ["app_net"]
    assert [k for k, v in services.items() if "docker.sock" in str(v.get("volumes", []))] == [
        "sandbox-provisioner"
    ]
    token = "sensitive-fake-sandbox-secret"
    cfg = Settings(_env_file=None, sandbox_provisioner_token=token)
    assert token not in repr(cfg)
    for key in (
        "SANDBOX_PROVISIONER_ENABLED",
        "SANDBOX_PROVISIONER_TOKEN",
        "SANDBOX_PROVISIONER_URL",
        "RUNTIME_PROFILES_PATH",
        "EXPERIMENT_MAX_HELPER_FILES",
        "EXPERIMENT_MAX_HELPER_TOTAL_BYTES",
        "EXPERIMENT_EXPORT_STAGING_TTL_HOURS",
    ):
        assert key in services["worker"]["environment"] and hasattr(cfg, key.lower())
        assert key + "=" in Path(".env.example").read_text()
        assert key in Path("compose.dev.yaml").read_text()


def test_m14_worker_cancel(client, services, tmp_path, monkeypatch):
    from contextlib import contextmanager

    from knowledgeops_agent.core import runtime_profiles as rt

    calls = []

    @contextmanager
    def connect(settings):
        from types import SimpleNamespace

        yield SimpleNamespace(post=lambda path, **kw: calls.append(path))

    enable(services, monkeypatch, tmp_path)
    monkeypatch.setattr(rt, "connection", connect)
    _, chat, b, node = setup_branch(client, services, tmp_path)
    sid = series(services, chat, node, "gpu-pytorch")
    lock(client, b, sid)
    eid = propose(services, chat, sid)["id"]
    action(client, b, eid, "approve")
    exp._claim(services.jobs, eid)
    with services.sessions.begin() as s:
        s.get(E, eid).external_job_id = eid + "-stage1"
    services.recover_sandbox_experiments()
    assert "/jobs/" + eid + "-stage1/cancel" in calls


def test_m15_gateway_redaction(monkeypatch):
    from knowledgeops_agent.core import config
    from knowledgeops_agent.harness.models import gateway

    monkeypatch.setattr(gateway, "prepare_accounting", lambda engine: None)
    token = "offline-test-provisioner-token"
    cfg = config.Settings(
        _env_file=None,
        model_calls_enabled=False,
        accounting_database_url="sqlite://",
        sandbox_provisioner_token=token,
    )
    gw = config.create_gateway(cfg)
    try:
        assert gw._redact({"message": token}) == {"message": "[REDACTED]"}
    finally:
        gw.ledger.engine.dispose()


def test_m04_conflicting_visibility(client, services, tmp_path):
    _, chat, b, node = setup_branch(client, services, tmp_path)
    item = ok(upload(client))
    sid = series(services, chat, node)
    body = {
        "operation_id": "mount",
        "expected_control_version": ok(client.get(b))["control_version"],
        "asset_mounts": [
            dict(asset_id=item["id"], alias="answer", visibility="verifier_only"),
            dict(asset_id=item["id"], alias="training"),
        ],
    }
    error(client.patch(b + "/experiment-series/" + sid, json=body), 400, "invalid_asset_mounts")


def test_m10_concurrent_pool_peak():
    from threading import Event

    from knowledgeops_agent.app.runs.worker import ExperimentPools

    active = Event()
    done = Event()
    blocked = Event()
    cpu = Event()
    pools = ExperimentPools()

    def gpu_job():
        active.set()
        done.wait(5)

    try:
        pools.submit("gpu", gpu_job)
        assert active.wait(2)
        pools.submit("gpu", blocked.set)
        pools.submit("cpu_lite", cpu.set)
        assert cpu.wait(2) and not blocked.is_set()
    finally:
        done.set()
        pools.shutdown()


def test_m15_readiness_unmigrated(client, monkeypatch):
    from sqlalchemy.exc import SQLAlchemyError

    from knowledgeops_agent.core import runtime_profiles as rt

    def unavailable(*args):
        raise SQLAlchemyError("isolated-database-failure")

    monkeypatch.setattr(rt, "catalog", unavailable)
    response = client.get("/api/readiness")
    assert response.status_code == 200 and "isolated-database-failure" not in response.text
    assert "foundation" in response.json()["layers"] and response.json()["runtimes"] is None


def test_m12_quota_cleanup(client, services, tmp_path, monkeypatch):
    from knowledgeops_agent.research import heavy
    from knowledgeops_agent.research.runners import RunnerResult

    enable(services, monkeypatch, tmp_path)
    _, chat, b, node = setup_branch(client, services, tmp_path)
    sid = series(services, chat, node, "cpu-science")
    lock(client, b, sid)
    eid = propose(services, chat, sid)["id"]
    action(client, b, eid, "approve")
    directory = tmp_path / "vault/.exp-staging" / eid

    def over_limit(settings, request, profile, mode, limit, runner, control):
        assert limit > 0 and ok(client.get(A))["quota"]["reserved_bytes"] == limit
        directory.mkdir(parents=True)
        (directory / "bad").write_bytes(b"rejected")
        return RunnerResult(exit_code=-1, failure_category="disk_quota_exceeded")

    monkeypatch.setattr(heavy, "execute", over_limit)
    exp.execute(services.jobs, eid, None)
    row = ok(client.get(b + "/experiments/" + eid))
    assert row["status"] == "failed" and row["failure_category"] == "disk_quota_exceeded"
    assert not directory.exists() and ok(client.get(A))["quota"]["reserved_bytes"] == 0


def test_m14_celery_shutdown_signal():
    import threading
    import time
    from types import SimpleNamespace

    from celery.signals import worker_shutting_down

    from knowledgeops_agent.app.runs.worker import ExperimentPools, download_pool

    stop = threading.Event()
    release = threading.Event()
    started = threading.Event()
    pool = ExperimentPools(stop=stop)
    svc = SimpleNamespace(
        downloads=SimpleNamespace(recover=lambda: None, queued=lambda n: []),
        settings=SimpleNamespace(asset_max_concurrent_downloads=1),
    )
    try:
        with download_pool(svc, stop, lambda: None):
            pool.submit("gpu", lambda: (started.set(), release.wait(30)))
            assert started.wait(2)
            start = time.monotonic()
            worker_shutting_down.send(sender=None)
            assert stop.is_set()
        pool.shutdown(0)
        assert time.monotonic() - start < 3
    finally:
        release.set()
