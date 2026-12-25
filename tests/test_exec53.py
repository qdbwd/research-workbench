"""EXEC-53 合同。只用临时 PG schema、Redis 15、回环 WS 与临时 Git 仓。"""

import base64
import hashlib
import json
import os
import socket
import subprocess
import sys
import threading
import time
from contextlib import contextmanager
from datetime import timedelta
from pathlib import Path
from uuid import uuid4

import pytest
import redis
import uvicorn
from alembic import command
from alembic.config import Config
from alembic.script import ScriptDirectory
from sqlalchemy import select, text
from sqlalchemy.orm import sessionmaker
from starlette.websockets import WebSocketDisconnect
from test_multi_runtime import enable, series
from test_research_experiments import (
    _with_run,
    action,
    lock,
    propose,
    runner_result,
    setup_branch,
)
from test_research_experiments import (
    client as client,
)
from test_research_experiments import (
    services as services,
)

from knowledgeops_agent.persistence import models as db
from knowledgeops_agent.research import experiments as exp
from knowledgeops_agent.research.commits import _series_snapshot

B = "/api/coding-bridge"
S = db.ResearchExperimentSeries
D = "/coding-delegations/"
AGENTS = {k: dict(available=True, models=[], version="offline") for k in ("antigravity", "codex")}


def ok(r):
    assert r.is_success, r.text
    return r.json()


def post(c, p, **kw):
    return c.post(p, json={"operation_id": str(uuid4()), **kw})


def pair(c):
    return ok(post(c, B + "/pair", label="离线测试"))["pairing_token"]


@pytest.fixture(autouse=True)
def isolate(monkeypatch, tmp_path):
    monkeypatch.setenv("CODING_BRIDGE_ENABLED", "true")
    monkeypatch.syspath_prepend(str(Path("bridge/src").resolve()))
    monkeypatch.setenv("RUNTIME_REDIS_URL", os.environ["TEST_REDIS_URL"])
    monkeypatch.setenv("COMPUTE_ASSETS_ROOT", str(tmp_path / "vault"))
    r = redis.Redis.from_url(os.environ["TEST_REDIS_URL"])
    assert r.connection_pool.connection_kwargs["db"] == 15
    before = set(r.scan_iter())
    yield
    for key in set(r.scan_iter()) - before:
        if key.startswith(b"ko:coding:") or b":ratelimit:" in key:
            r.delete(key)
    r.close()


def test_e01_roundtrip(_test_database_admin, tmp_path):
    from knowledgeops_agent.app.runs.service import RunService
    from knowledgeops_agent.persistence.files import FileStore
    from knowledgeops_agent.research.contracts import ExperimentAction

    cfg = Config("alembic.ini")
    assert ScriptDirectory.from_config(cfg).get_current_head() == "0079"
    data = json.loads(Path("tests/fixtures/research_30e10c7_0078.json").read_text())
    store = FileStore(tmp_path)
    for k, v in data["files"].items():
        p = tmp_path / k
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(v)
    with _test_database_admin[1].connect() as c, c.begin() as tx:
        schema = "coding_" + uuid4().hex
        c.execute(text(f'CREATE SCHEMA "{schema}"'))
        c.execute(text(f'SET LOCAL search_path TO "{schema}"'))
        cfg.attributes["connection"] = c
        command.upgrade(cfg, "0079")
        command.downgrade(cfg, "0078")
        c.execute(text("SET CONSTRAINTS ALL DEFERRED"))
        for t, rows in data.items():
            if t in {"files", "snapshot"}:
                continue
            for r in rows:
                if t == "conversations":
                    r["latest_snapshot_id"] = None
                c.execute(
                    text(
                        f"insert into {t} select * from jsonb_populate_record(null::{t},cast(:d as jsonb))"
                    ),
                    dict(d=json.dumps(r)),
                )
        c.execute(text("SET CONSTRAINTS ALL IMMEDIATE"))
        for i in range(2):
            command.upgrade(cfg, "0079")
            sessions = sessionmaker(
                c,
                expire_on_commit=False,
                join_transaction_mode="create_savepoint",
                info={"file_store": store},
            )
            with sessions() as s:
                assert _series_snapshot(s.scalar(select(S))) == data["snapshot"]
            tid = data["research_tasks"][0]["id"]
            eid = data["research_experiments"][0]["id"]
            assert exp.list_attempts(sessions, tid)["items"][0]["code_source"] == "pg_inline"
            assert exp.get_attempt(sessions, tid, eid)["experiment_script"] == "value = 1\n"
            if not i:
                command.downgrade(cfg, "0078")
        jobs = RunService(sessions)
        jobs.sandbox_enabled = True
        assert (
            exp.act(
                sessions,
                tid,
                eid,
                ExperimentAction(action="reproduce", operation_id="copy"),
                jobs=jobs,
            )["code_source"]
            == "pg_inline"
        )
        c.execute(text("update research_experiment_series set code_repo_initialized_at=now()"))
        with pytest.raises(RuntimeError, match="0079"):
            command.downgrade(cfg, "0078")
        tx.rollback()


@contextmanager
def connect(c, token):
    with c.websocket_connect(
        B + "/ws", headers={"Authorization": "Bearer " + token, "Host": "localhost"}
    ) as ws:
        ws.send_json(
            dict(
                channel="control",
                type="bridge.register",
                host_name="offline",
                workspace_root_hint="test",
                capabilities=dict(agents=AGENTS),
            )
        )
        assert ws.receive_json()["type"] == "bridge.ack"
        yield ws


def test_e02_pair(client, services):
    c = client
    token = pair(c)
    assert post(c, B + "/pair", label="another").json()["code"] == "bridge_already_configured"
    with services.sessions() as s:
        assert (
            s.scalar(select(db.CodingBridge)).token_hash
            == hashlib.sha256(token.encode()).hexdigest()
        )
        assert token not in str(s.scalars(select(db.OperationReceipt.result)).all())

    def denied(t, suffix="", host="localhost"):
        with (
            pytest.raises(WebSocketDisconnect) as err,
            c.websocket_connect(
                B + "/ws" + suffix, headers={"Host": host, "Authorization": "Bearer " + t}
            ) as w,
        ):
            w.receive_json()
        assert err.value.code == 4401

    denied("bad")
    denied(token, "?token=x")
    denied(token, host="bad.invalid")
    with connect(c, token) as w:
        assert ok(c.get(B))["bridge"]["online"]
        assert post(c, B + "/revoke", expected_revision=2).status_code == 409
        ok(post(c, B + "/revoke", expected_revision=1))
        assert w.receive_json()["type"] == "bridge.kick"
    denied(token)
    assert pair(c) != token


@pytest.fixture
def scenario(client, services, tmp_path):
    sent, chat, b, node = setup_branch(client, services, tmp_path)
    sid = series(services, chat, node)
    return client, services, b, chat, node, sid, sent


def start(c, b, sid, role="verifier", **kw):
    return post(
        c,
        b + "/experiment-series/" + sid + D[:-1],
        repo_role=role,
        agent_kind="antigravity",
        goal=kw.pop("goal", "比较候选"),
        expected_control_version=c.get(b).json()["control_version"],
        **kw,
    )


def ctl(w, d, t, **kw):
    w.send_json(dict(channel="control", type=t, delegation_id=d, **kw))


def rpc(w, d, **kw):
    w.send_json(dict(channel="acp", delegation_id=d, payload=dict(jsonrpc="2.0", **kw)))


def running(w, c, b, sid):
    d = ok(start(c, b, sid))["delegation"]["id"]
    f = w.receive_json()
    assert f["type"] == "workspace.prepare" and f["delegation_id"] == d
    ctl(
        w,
        d,
        "workspace.prepared",
        ok=True,
        head_commit_sha=f["base_commit_sha"],
        workspace_path_hint="test",
    )
    for method, result in [
        ("initialize", {"protocolVersion": 1}),
        ("session/new", {"sessionId": d}),
    ]:
        p = w.receive_json()["payload"]
        assert p["method"] == method
        rpc(w, d, id=p["id"], result=result)
    p = w.receive_json()["payload"]
    assert p["method"] == "session/prompt"
    return d, f, p


def wait(fn):
    end = time.monotonic() + 12
    while time.monotonic() < end:
        if x := fn():
            return x
        time.sleep(0.04)
    pytest.fail("等待状态超时")


def detail(c, b, d, status):
    def read():
        a = ok(c.get(b + D + d))
        if a["delegation"]["status"] in {"failed", "interrupted"} and status == "completed":
            pytest.fail(str(a))
        return a if a["delegation"]["status"] == status else None

    return wait(read)


def auth(t):
    return {"Authorization": "Basic " + base64.b64encode(("git:" + t).encode()).decode()}


def test_e04_smart_http(scenario):
    c, s, b, chat, node, sid, _ = scenario
    with connect(c, pair(c)) as w:
        d = ok(start(c, b, sid))["delegation"]["id"]
        f = w.receive_json()
        path = B + "/git/" + sid + "/verifier/"
        h = auth(f["git_token"])
        refs = path + "info/refs?service=git-upload-pack"
        assert c.get(refs, headers=h).status_code == 200
        assert c.get(refs.replace(sid, str(uuid4())), headers=h).status_code == 403
        for k, v in [("Origin", "http://testserver"), ("Sec-Fetch-Site", "cross-site")]:
            assert c.get(refs, headers={**h, k: v}).status_code == 403
        assert c.get(path + "HEAD", headers=h).status_code in (403, 404)
        assert c.post(path + "git-receive-pack", headers=h).status_code == 403
        assert (
            c.post(
                path + "git-upload-pack",
                headers={**h, "Content-Type": "application/x-git-upload-pack-request"},
                content=b"a" * 10485761,
            ).status_code
            == 413
        )
        ok(post(c, b + D + d + "/action", action="cancel"))
        assert c.get(refs, headers=h).status_code == 403


@pytest.mark.parametrize(
    "case",
    [
        "import verifier",
        "from judge import verifier",
        "json.py",
        "sitecustomize.py",
        "binary",
        "count",
        "size",
        "symlink",
        "submodule",
        "depth",
        "suffix",
    ],
)
def test_e05_preflight(tmp_path, case):
    from knowledgeops_agent.research.git_code_source import CodingRepoStore

    store = CodingRepoStore(tmp_path)
    sid = str(uuid4())
    repo = store.ensure(sid, "candidate")
    root = tmp_path / "client"

    def git(*args):
        return (
            subprocess.check_output(
                ["git", "-c", "user.name=test", "-c", "user.email=test@example.invalid", *args],
                cwd=root,
            )
            .decode()
            .strip()
        )

    subprocess.check_call(["git", "clone", str(repo), str(root)])
    (root / "experiment.py").write_text("import src.util")
    (root / "src").mkdir()
    (root / "src/util.py").write_text("pass")
    if case.endswith(".py"):
        (root / case).write_text("pass")
    elif case == "count":
        for i in range(65):
            (root / f"{i}.txt").touch()
    elif case == "symlink":
        (root / "evil.py").symlink_to("experiment.py")
    elif case == "submodule":
        pass
    elif case == "binary":
        (root / "raw.txt").write_bytes(b"\x00\xff")
    elif case == "size":
        (root / "raw.txt").write_bytes(b"a" * 4194305)
    elif case == "suffix":
        (root / "file.exe").touch()
    elif case == "depth":
        path = root / "a/b/c/d/e/f"
        path.mkdir(parents=True)
        (path / "x.py").touch()
    else:
        (root / "src/util.py").write_text(case)
    git("add", ".")
    if case == "submodule":
        git("update-index", "--add", "--cacheinfo", "160000", git("rev-parse", "HEAD"), "sub")
    git("commit", "-m", "unsafe")
    git("push", "origin", "HEAD:main")
    with pytest.raises(ValueError):
        store.scan(sid, "candidate", git("rev-parse", "HEAD"))
    git("reset", "--hard", "HEAD~1")
    (root / "experiment.py").write_text("pass")
    git("add", ".")
    git("commit", "-m", "diverge")
    with pytest.raises(subprocess.CalledProcessError):
        git("push", "--force", "origin", "HEAD:main")


@pytest.mark.parametrize("first", ["cpu-science", "cpu-lite"])
def test_e07_limits(first, client, services, tmp_path, monkeypatch):
    enable(services, monkeypatch, tmp_path)
    _, chat, b, node = setup_branch(client, services, tmp_path)
    ids = []
    for i, p in enumerate((first, "gpu-pytorch", "cpu-lite")):
        sid = series(services, chat, node, p)
        lock(client, b, sid)
        eid = propose(services, chat, sid, call=str(i))["id"]
        action(client, b, eid, "approve")
        ids.append(eid)

    def claim(i):
        return exp._claim(services.jobs, ids[i])

    assert claim(0)
    if first != "cpu-lite":
        assert not claim(1)
    assert claim(2) and not claim(1)
    services.settings.experiment_max_concurrent = 4
    if first != "cpu-lite":
        assert not claim(1)
    services.settings.experiment_heavy_gpu_shared = False
    assert claim(1)


def ask(c, b, d, w, question="实验的目标是什么？"):
    ident = str(uuid4())
    ctl(w, d, "clarification.request", request_id=ident, question=question, context_hint="test")

    def read():
        a = ok(c.get(b + D + d))["clarifications"]
        return a[-1] if a and a[-1]["status"] in ("pending_auto", "awaiting_user") else None

    return wait(read), ident


def answer(c, b, d, q):
    return ok(post(c, b + D + d + "/clarifications/" + q["id"] + "/answer", answer="人工答复"))


def test_e08_e09_answers(scenario, monkeypatch):
    c, s, b, chat, node, sid, _ = scenario
    token = pair(c)
    assert c.get(B).json()["bridge"]["max_auto_clarify_rounds"] == 10
    ok(
        c.patch(
            B + "/settings",
            json=dict(operation_id="set", expected_revision=1, max_auto_clarify_rounds=3),
        )
    )
    from knowledgeops_agent.coding_bridge import clarification

    with connect(c, token) as w:
        d, _, _ = running(w, c, b, sid)
        q, r = ask(c, b, d, w)
        assert answer(c, b, d, q)["routing"] == "user_override"
        assert w.receive_json()["request_id"] == r
        clarification.tick(s)
        for kind in ("更改目标和指标", "找不到资料"):
            q, r = ask(c, b, d, w, kind)
            if kind == "找不到资料":
                clarification.tick(s)
            detail(c, b, d, "awaiting_user_clarification")
            answer(c, b, d, q)
            assert w.receive_json()["request_id"] == r
        monkeypatch.setattr(
            s.gateway,
            "invoke",
            lambda *a, **kw: type(
                "Reply",
                (),
                dict(content='{"certain":true,"answer":"测试","evidence":["series.goal"]}'),
            )(),
        )
        for _i in range(3):
            q, r = ask(c, b, d, w)
            assert q["status"] == "pending_auto"
            clarification.tick(s)
            f = w.receive_json()
            assert f["answer"] == "测试" and f["request_id"] == r
        q, r = ask(c, b, d, w)
        assert q["routing"] == "escalated_limit"
        assert (
            detail(c, b, d, "awaiting_user_clarification")["delegation"]["used_auto_clarify_rounds"]
            == 3
        )
        answer(c, b, d, q)
        assert w.receive_json()["request_id"] == r
        assert detail(c, b, d, "running")["clarifications"][-2]["answer_evidence"]


@pytest.mark.parametrize("decision", ["allow", "deny"])
def test_e10_permission(scenario, decision):
    c, s, b, chat, node, sid, _ = scenario
    with connect(c, pair(c)) as w:
        d, _, first = running(w, c, b, sid)
        rpc(
            w,
            d,
            id=99,
            method="session/requestPermission",
            params=dict(
                sessionId=d,
                options=[dict(optionId="yes", name="allow", kind="allow_once")],
                toolCall={"title": "Write"},
            ),
        )
        detail(c, b, d, "awaiting_permission")
        ok(
            post(
                c,
                b + D + d + "/permission",
                decision=decision,
                option_id="yes" if decision == "allow" else None,
            )
        )
        resp = w.receive_json()["payload"]
        assert resp["id"] == 99 and resp["result"]["outcome"]["outcome"] == (
            "selected" if decision == "allow" else "cancelled"
        )
        ok(post(c, b + D + d + "/action", action="steer", message="补充"))
        rpc(w, d, id=first["id"], result={"stopReason": "end_turn"})
        extra = w.receive_json()["payload"]
        assert extra["method"] == "session/prompt" and "补充" in str(extra["params"])
        rpc(w, d, id=extra["id"], result={"stopReason": "end_turn"})
        assert w.receive_json()["type"] == "workspace.collect"


def test_e12_capacity(scenario):
    c, s, b, chat, node, sid, _ = scenario
    sid2, sid3 = [series(s, chat, node) for _ in range(2)]
    with connect(c, pair(c)) as w:
        d = ok(start(c, b, sid, operation_id="same"))
        assert ok(start(c, b, sid, operation_id="same")) == d
        assert start(c, b, sid).json()["code"] == "series_delegation_busy"
        assert start(c, b, sid2).json()["code"] == "acp_concurrency_limit_reached"
        ok(
            c.patch(
                B + "/settings",
                json=dict(operation_id="set", expected_revision=1, max_concurrent_acp=2),
            )
        )
        ok(start(c, b, sid2))
        prepares = [w.receive_json() for _ in range(2)]
        ids = {f["delegation_id"] for f in prepares}
        assert len(ids) == 2
        for f in reversed(prepares):
            ctl(
                w,
                f["delegation_id"],
                "workspace.prepared",
                ok=True,
                head_commit_sha=f["base_commit_sha"],
            )
        for method in ("initialize", "session/new", "session/prompt"):
            frames = [w.receive_json(), w.receive_json()]
            assert {f["delegation_id"] for f in frames} == ids
            for f in reversed(frames):
                did = f["delegation_id"]
                p = f["payload"]
                assert p["method"] == method
                if method == "session/prompt":
                    assert p["params"]["sessionId"] == did
                else:
                    rpc(w, did, id=p["id"], result={"protocolVersion": 1, "sessionId": did})
        assert c.get(B).json()["active_acp_count"] == 2
        assert start(c, b, sid3).json()["code"] == "acp_concurrency_limit_reached"
        assert post(c, B + "/revoke", expected_revision=2).json()["code"] == "delegation_in_flight"
        assert (
            post(
                c,
                b + "/experiment-series/" + sid + "/lock",
                expected_control_version=c.get(b).json()["control_version"],
            ).status_code
            == 409
        )
        with s.sessions.begin() as sess:
            from knowledgeops_agent.app.runs.control import lock_control

            lock_control(sess)
            branch = sess.get(S, sid).branch_id
            assert len(exp.blockers(sess, branch)) == 2
            exp.cancel_branch(sess, branch, "pause")
        assert c.get(B).json()["active_acp_count"] == 0


@pytest.mark.parametrize("mode", ["disconnect", "restart", "timeout", "replace"])
def test_e13_recover(scenario, mode):
    c, s, b, chat, node, sid, _ = scenario
    token = pair(c)
    with connect(c, token) as w:
        d, _, _ = running(w, c, b, sid)
        ask(c, b, d, w)
        if mode == "restart":
            s.jobs.recover_on_startup()
        if mode == "timeout":
            with s.sessions.begin() as sess:
                sess.get(db.CodingDelegation, d).started_at = db.utcnow() - timedelta(hours=2)
            detail(c, b, d, "timed_out")
        if mode == "replace":
            with connect(c, token):
                assert w.receive_json()["type"] == "bridge.kick"
                assert c.get(B).json()["bridge"]["online"]
    assert (
        detail(c, b, d, "timed_out" if mode == "timeout" else "interrupted")["clarifications"][0][
            "status"
        ]
        == "cancelled"
    )
    with connect(c, token):
        assert c.get(B).json()["active_acp_count"] == 0


def test_e15_disabled(client, services):
    spec = client.app.openapi()["paths"]
    paths = [
        (p, m)
        for p in spec
        if "coding-" in p or p == "/api/system/status"
        for m in spec[p]
        if m in ("get", "post", "patch")
    ]
    from pydantic import BaseModel

    from knowledgeops_agent.app.routes.coding_bridge import router

    assert len(paths) == 13
    for route in router.routes:
        if hasattr(route, "methods"):
            assert issubclass(route.response_model, BaseModel)
    from knowledgeops_agent.harness.runtime.agent import LOCAL_TOOLS
    from knowledgeops_agent.harness.tools.catalog import feature_tool_ids

    for tool in ("get_coding_bridge_status", "propose_coding_delegation"):
        assert tool in LOCAL_TOOLS
        assert "builtin:" + tool in feature_tool_ids(["research"])
        assert "builtin:" + tool not in feature_tool_ids(["core"])
    for p, m in paths:
        assert spec[p][m]["responses"]["200"]["content"]
    assert "coding_bridge" in ok(client.get("/api/system/status"))
    services.settings.coding_bridge_enabled = False
    assert ok(client.get(B))["feature_enabled"] is False
    assert post(client, B + "/pair", label="test").status_code == 403
    assert client.get(B + "/git/a/verifier/info/refs").status_code == 403
    with pytest.raises(WebSocketDisconnect), client.websocket_connect(B + "/ws") as w:
        w.receive_json()


@pytest.fixture
def live(scenario, tmp_path):
    c, s, b, chat, node, sid, sent = scenario
    token = pair(c)
    mock = tmp_path / "agent.py"
    mock.write_text("""
import sys,json
from pathlib import Path
for line in sys.stdin:
 req=json.loads(line)
 m=req['method']
 if m=='initialize':res={'protocolVersion':1}
 elif m=='session/new':
  assert req['params']['mcpServers'] and Path('.research-context/TASK.md').is_file()
  server=req['params']['mcpServers'][0]
  res={'sessionId':'test'}
 elif m=='session/prompt':
  if '核对口径' in str(req):
   import subprocess
   raw=json.dumps(dict(id=1,jsonrpc='2.0',method='tools/call',params={'name':'ask_research_workbench','arguments':{'question':'口径是什么'}}))
   data=subprocess.check_output([server['command'],*server['args']],input=raw.encode(),env={e['name']:e['value'] for e in server['env']},timeout=10)
   assert json.loads(data)['result']['content'][0]['text']=='测试'
  if Path.cwd().name=='verifier':Path('verifier.py').write_text('score=1')
  else:
   Path('experiment.py').write_text('import util')
   Path('util.py').write_text('import verifier' if '拒收测试' in str(req) else 'value=1')
   Path('model.pt').write_text('ignored')
  res={'stopReason':'end_turn'}
 else:continue
 print(json.dumps(dict(jsonrpc='2.0',id=req['id'],result=res)),flush=True)
""")
    import asyncio

    from rw_bridge.ws_client import run_once

    sock = socket.socket()
    sock.bind(("127.0.0.1", 0))
    server = uvicorn.Server(
        uvicorn.Config(c.app, lifespan="off", log_level="error", access_log=False)
    )
    t = threading.Thread(target=server.run, kwargs=dict(sockets=[sock]), daemon=True)
    t.start()
    wait(lambda: server.started)
    url = "http://127.0.0.1:" + str(sock.getsockname()[1])

    def run():
        from websockets.exceptions import ConnectionClosed

        try:
            asyncio.run(
                run_once(
                    url, token, tmp_path / "host", {"antigravity": [sys.executable, str(mock)]}
                )
            )
        except ConnectionClosed as exc:
            if exc.rcvd is None or exc.rcvd.code != 1012:
                raise

    thread = threading.Thread(target=run, daemon=True)
    thread.start()
    try:
        wait(lambda: ok(c.get(B))["bridge"]["online"])
        yield scenario
    finally:
        server.should_exit = True
        t.join(8)
        thread.join(8)
        assert not thread.is_alive()


def test_e03_verifier(live, tmp_path):
    c, s, b, chat, node, sid, _ = live
    d = ok(start(c, b, sid))["delegation"]["id"]
    a = detail(c, b, d, "completed")["delegation"]
    row = ok(post(c, b + D + d + "/action", action="apply_verifier"))["series"]
    assert row["verifier_commit_sha"] == a["result_commit_sha"]
    assert row["verifier_sha256"] == hashlib.sha256(b"score=1").hexdigest()
    lock(c, b, sid)
    assert start(c, b, sid).status_code == 409
    assert (
        c.post(B + f"/git/{sid}/verifier/git-receive-pack", headers=auth("old")).status_code == 403
    )
    d = ok(start(c, b, sid, "candidate"))["delegation"]["id"]
    assert detail(c, b, d, "completed")["delegation"]["preflight_status"] == "passed"
    git = tmp_path / "workspace" / "experiment-repos" / sid / "candidate.git"
    assert b"verifier" not in subprocess.check_output(
        ["git", "--git-dir", str(git), "log", "--all", "--name-only"]
    )


@pytest.mark.parametrize("mode", ["cpu-lite", "cpu-science", "auto"])
def test_e06_e11_e14_submit(live, tmp_path, mode, monkeypatch):
    from knowledgeops_agent.coding_bridge.service import propose_coding_delegation as delegate
    from knowledgeops_agent.research import heavy
    from knowledgeops_agent.research.runners import FakeExperimentRunner

    c, s, b, chat, node, sid, sent = live
    if mode == "cpu-science":
        # CI 普通用户不能切换目录属主，保留真实执行流程并核对每次权限设置的目标。
        can_chown = os.geteuid() == 0 or (os.geteuid() == 65534 and os.getegid() == 65534)
        chown_calls = []
        if not can_chown:
            monkeypatch.setattr(
                os, "chown", lambda p, uid, gid: chown_calls.append((Path(p), uid, gid))
            )
        enable(s, monkeypatch, tmp_path)
        sid = series(s, chat, node, mode, mode="same-profile")
    lock(c, b, sid)
    url = b + "/experiment-series/" + sid
    if mode == "auto":
        cfg = ok(post(c, url + "/auto-loop", action="start", allow_external_coding=True))[
            "auto_loop_config"
        ]
        rid = cfg["pending_run_id"]
        assert s.jobs.claim("auto", run_id=rid, generation=1)
        row = delegate(s.jobs, rid, "auto", "next", sid, "candidate", "测试")
        s.jobs.finish(rid, "auto", status="completed")
    else:
        row = _with_run(s, chat, "next", delegate, sid, "candidate", "测试")
        assert row["status"] == "awaiting_approval"
        ok(post(c, b + D + row["id"] + "/action", action="approve"))
    d = row["id"]
    result = detail(c, b, d, "completed")["delegation"]
    assert result["preflight_status"] == "passed"
    root = tmp_path / "host" / sid / "candidate"
    assert "authorization" not in (root / ".git/config").read_text().lower()
    assert "*.pt" in (root / ".gitignore").read_text()
    assert {x["path"] for x in result["result_files_manifest"]} == {"util.py", "experiment.py"}
    if mode != "auto":
        ok(post(c, b + D + d + "/action", action="submit_experiment"))
    wait(lambda: sent)
    eid = sent[0]

    def stage(settings, p, control):
        path = tmp_path / "exchange" / eid
        assert (path / "code/util.py").read_text() == "value=1"
        if p["stage"] == "stage2":
            (path / "out/metrics.json").write_text('{"score":1}')
        return dict(status="completed", failure_category=None)

    def lite(req):
        assert (
            req.experiment_script == "import util" and req.helper_files[0]["content"] == "value=1"
        )
        return runner_result()

    monkeypatch.setattr(heavy, "run_job", stage)
    exp.execute(s.jobs, eid, FakeExperimentRunner(callback=lite))
    if mode == "cpu-science" and not can_chown:
        assert len(chown_calls) >= 2
        assert all((uid, gid) == (65534, 65534) for _, uid, gid in chown_calls)
    item = ok(c.get(b + "/experiments/" + eid))
    assert item["verdict"] == "keep" and item["coding_agent_label"] == "antigravity"
    assert (
        item["code_source"] == "git_commit"
        and item["code_commit_sha"] == result["result_commit_sha"]
    )
    if mode != "auto":
        assert action(c, b, eid, "reproduce")["code_commit_sha"] == item["code_commit_sha"]
        d = ok(start(c, b, sid, "candidate"))["delegation"]["id"]
        assert detail(c, b, d, "failed")["delegation"]["stop_reason"]


def test_e06_e11_e14_submit_non_root(live, tmp_path, monkeypatch):
    """即使开发容器是 root，也按无权切换目录属主的 CI 用户跑完整送评流程。"""

    def denied(path, uid, gid):
        raise PermissionError(1, "Operation not permitted", str(path))

    monkeypatch.setattr(os, "geteuid", lambda: 1001)
    monkeypatch.setattr(os, "chown", denied)
    test_e06_e11_e14_submit(live, tmp_path, "cpu-science", monkeypatch)


@pytest.mark.parametrize("mode", ["disabled", "policy", "disconnect"])
def test_e14_stop(scenario, mode):
    c, s, b, chat, node, sid, _ = scenario
    with connect(c, pair(c)) as w:
        lock(c, b, sid)
        url = b + "/experiment-series/" + sid
        cfg = ok(
            post(c, url + "/auto-loop", action="start", allow_external_coding=mode != "disabled")
        )["auto_loop_config"]
        rid = cfg["pending_run_id"]
        assert s.jobs.claim("auto", run_id=rid, generation=1)
        from knowledgeops_agent.coding_bridge.service import propose_coding_delegation

        args = (s.jobs, rid, "auto", "call", sid, "candidate", "测试")
        if mode == "disabled":
            with pytest.raises(PermissionError):
                propose_coding_delegation(*args)
            return
        d = propose_coding_delegation(*args)["id"]
        assert w.receive_json()["type"] == "workspace.prepare"
        if mode == "policy":
            ctl(w, d, "workspace.prepared", ok=True)
            w.receive_json()
            ask(c, b, d, w, "更改目标")
            assert not ok(c.get(url))["auto_loop_config"]["enabled"]
    wait(lambda: not ok(c.get(url))["auto_loop_config"]["enabled"])


def test_e08_stdio(live, monkeypatch):
    from knowledgeops_agent.coding_bridge import clarification

    c, s, b, _, _, sid, _ = live
    monkeypatch.setattr(
        s.gateway,
        "invoke",
        lambda *a, **kw: type(
            "Reply", (), dict(content='{"certain":true,"answer":"测试","evidence":["series.goal"]}')
        )(),
    )
    d = ok(start(c, b, sid, goal="核对口径"))["delegation"]["id"]
    wait(lambda: ok(c.get(b + D + d))["clarifications"])
    clarification.tick(s)
    assert detail(c, b, d, "completed")["clarifications"][0]["responder"] == "research_agent"


@pytest.mark.parametrize("op", ["pause", "cancel"])
def test_e12_cross_track(scenario, op):
    from knowledgeops_agent.research import deliveries
    from knowledgeops_agent.research.service import ResearchConflict

    c, s, b, chat, node, sid, _ = scenario
    with connect(c, pair(c)) as w:
        d, _, _ = running(w, c, b, sid)
        with pytest.raises(ResearchConflict) as exc:
            _with_run(
                s,
                chat,
                "delivery",
                deliveries.submit,
                dict(
                    title="已有诊断",
                    diagnosis="两类错因需要分别调查。",
                    recommendations="先排查证据的读取链。",
                    limitations="还没有核验结果。",
                    source_version_ids=[],
                    evidence_ids=[],
                ),
            )
        assert exc.value.code == "delegation_in_flight"
        version = c.get(b).json()["control_version"]
        assert (
            post(
                c, b + "/experiment-series/" + sid + "/archive", expected_control_version=version
            ).status_code
            == 409
        )
        ok(post(c, b + "/control", action=op, expected_control_version=version))
        assert w.receive_json()["type"] == "delegation.cancel"
        assert detail(c, b, d, "cancelled")["delegation"]["finished_at"]


def test_e12_delete_draft(scenario, tmp_path):
    c, s, b, chat, node, sid, _ = scenario
    with connect(c, pair(c)) as w:
        d, _, _ = running(w, c, b, sid)
        ok(post(c, b + D + d + "/action", action="cancel"))
        path = tmp_path / "workspace" / "experiment-repos" / sid
        assert path.exists()
        ok(
            c.request(
                "DELETE",
                b + "/experiment-series/" + sid,
                json=dict(
                    operation_id="delete",
                    expected_control_version=c.get(b).json()["control_version"],
                ),
            )
        )
        assert not path.exists()


def test_e15_discovery(monkeypatch, tmp_path):
    from rw_bridge import discovery, git_sync, ws_client

    monkeypatch.setattr(discovery.shutil, "which", lambda x: "/opt/" + x)
    commands = discovery.commands(discovery.discover())
    assert commands["codex"] == ["/opt/codex-acp", "-c", 'forced_login_method="chatgpt"']
    assert commands["antigravity"][1:] == ["acp", "--stdio"]
    monkeypatch.setenv("OPENAI_API_KEY", "ignored")
    assert "OPENAI_API_KEY" not in ws_client.environment(None)
    with pytest.raises(ValueError):
        ws_client.endpoint("http://remote.example")
    sid = str(uuid4())
    p = tmp_path / "root"
    p.mkdir()
    (p / sid).symlink_to(tmp_path, target_is_directory=True)
    w = git_sync.Workspace(
        p,
        "http://localhost",
        dict(series_id=sid, repo_role="candidate", git_url=B + "/git/" + sid + "/candidate"),
    )
    with pytest.raises(ValueError):
        w.check()


def test_e05_reject_submit(live):
    c, s, b, _, _, sid, sent = live
    lock(c, b, sid)
    d = ok(start(c, b, sid, "candidate", goal="拒收测试"))["delegation"]["id"]
    assert detail(c, b, d, "completed")["delegation"]["preflight_status"] == "rejected"
    assert post(c, b + D + d + "/action", action="submit_experiment").status_code == 409
    assert not sent


def test_e12_fork_archive_delete(scenario, tmp_path):
    from test_research_commits import _save_snapshot

    c, s, b, chat, node, sid, _ = scenario
    task = c.get(b).json()
    main = b + "/branches/" + task["main_branch_id"]
    saved = _save_snapshot(c, main, "base")
    fork = ok(
        post(
            c,
            b + "/branches",
            source_commit_id=saved["id"],
            name="临时分支",
            conversation_mode="clean",
        )
    )
    sid = series(s, fork["conversation"]["id"], node)
    url = b + "/branches/" + fork["id"]
    task = c.get(b).json()
    ok(
        post(
            c,
            b + "/write-branch",
            branch_id=task["main_branch_id"],
            expected_write_version=task["write_version"],
            conversation_mode="use_existing",
        )
    )
    with connect(c, pair(c)) as w:
        d, _, _ = running(w, c, b, sid)
        head = detail(c, b, d, "running")["delegation"]["source_revision_id"]
        for op in ["archive", "delete"]:
            result = post(c, url + "/" + op, expected_revision_id=head)
            assert result.status_code == 409 and result.json()["code"] == "branch_busy", result.text
        ok(post(c, b + D + d + "/action", action="cancel"))
        ok(post(c, url + "/delete", expected_revision_id=head))
        assert not (tmp_path / "workspace" / "experiment-repos" / sid).exists()


def test_e13_lease_and_frame(scenario):
    from knowledgeops_agent.coding_bridge import relay

    c, s, b, _, _, sid, _ = scenario
    token = pair(c)
    with connect(c, token) as w:
        d, _, _ = running(w, c, b, sid)
        with s.sessions() as sess:
            cid = sess.scalar(select(db.CodingBridge.active_connection_id))
        relay.cache(s).delete(relay.PREFIX + "online:" + cid)
        assert w.receive_json()["type"] == "bridge.kick"
    detail(c, b, d, "interrupted")
    with connect(c, token) as w:
        w.send_text("x" * 524289)
        with pytest.raises(WebSocketDisconnect) as err:
            w.receive_json()
        assert err.value.code == 1008


@pytest.mark.parametrize("watchdog", ["ws", "worker"])
def test_e09_soft_timeout(scenario, watchdog):
    from knowledgeops_agent.coding_bridge import clarification

    c, s, b, _, _, sid, _ = scenario
    with connect(c, pair(c)) as w:
        d, _, _ = running(w, c, b, sid)
        q, _ = ask(c, b, d, w)
        with s.sessions.begin() as sess:
            sess.get(db.CodingClarification, q["id"]).created_at = db.utcnow() - timedelta(
                seconds=46
            )
        if watchdog == "worker":
            clarification.tick(s)
        assert (
            detail(c, b, d, "awaiting_user_clarification")["clarifications"][0]["routing"]
            == "escalated_uncertain"
        )
        answer(c, b, d, q)
        assert w.receive_json()["answer"] == "人工答复"
        clarification.settle(s, q["id"], ("迟到答案", ["series.goal"]))
        assert detail(c, b, d, "running")["clarifications"][0]["answer"] == "人工答复"


def test_e07_unknown_occupies_shared_slot(client, services, tmp_path, monkeypatch):
    enable(services, monkeypatch, tmp_path)
    _, chat, b, node = setup_branch(client, services, tmp_path)
    ids = []
    for key in ("gpu-pytorch", "cpu-science"):
        sid = series(services, chat, node, key)
        lock(client, b, sid)
        eid = propose(services, chat, sid, call=key)["id"]
        action(client, b, eid, "approve")
        ids.append(eid)
    assert exp._claim(services.jobs, ids[0])
    exp.recover(services.jobs)
    assert not exp._claim(services.jobs, ids[1])
    action(client, b, ids[0], "acknowledge_stop", reason="已确认容器停止")
    assert exp._claim(services.jobs, ids[1])


def test_e02_ws_maintenance_and_rate(client, services, monkeypatch):
    from knowledgeops_agent.persistence.maintenance import MaintenanceLost

    token = pair(client)
    hits = []
    monkeypatch.setattr(
        client.app.state.limiter, "check", lambda bucket, ip: hits.append((bucket, ip))
    )

    def lost():
        raise MaintenanceLost("test")

    monkeypatch.setattr(services, "check_maintenance", lost)
    with pytest.raises(WebSocketDisconnect) as err, connect(client, token):
        pass
    assert err.value.code == 4401 and hits[0][0] == "login"


def test_e04_tampered_role_and_locked_verifier(scenario):
    from knowledgeops_agent.coding_bridge import relay

    c, s, b, _, _, sid, _ = scenario
    with connect(c, pair(c)) as w:
        d, f, p = running(w, c, b, sid)
        rpc(w, d, id=p["id"], result={"stopReason": "end_turn"})
        collect = w.receive_json()
        assert collect["type"] == "workspace.collect"
        h = auth(collect["git_token"])
        path = B + "/git/" + sid + "/verifier/info/refs?service=git-receive-pack"
        assert c.get(path, headers=h).status_code == 200
        assert c.get(path.replace("verifier", "candidate"), headers=h).status_code == 403
        assert 0 < relay.cache(s).ttl(relay.PREFIX + "git:" + d) <= 120
        # 即使令牌仍在 TTL 内，模拟库状态先行变化，接口必须重查授权。
        with s.sessions.begin() as sess:
            sess.get(S, sid).status = "locked"
        assert c.get(path, headers=h).status_code == 403
        ok(post(c, b + D + d + "/action", action="cancel"))
        assert not relay.cache(s).exists(relay.PREFIX + "git:" + d)


def test_e04_uvloop_fast_exit_stdin_race(tmp_path, monkeypatch):
    """uvloop 下 git http-backend 先于 feed() 退出时，GET 空请求与早退 POST 均不得抛 RuntimeError 500。"""
    import asyncio

    uvloop = pytest.importorskip("uvloop")
    from fastapi import HTTPException

    from knowledgeops_agent.coding_bridge.git_http import backend
    from knowledgeops_agent.research.git_code_source import ENV, CodingRepoStore

    store = CodingRepoStore(tmp_path)
    sid = str(uuid4())
    store.ensure(sid, "verifier", "score = 1\n")
    folder = tmp_path / "experiment-repos" / sid

    orig_exec = asyncio.create_subprocess_exec

    async def delayed_exec(*args, **kwargs):
        proc = await orig_exec(*args, **kwargs)
        await proc.wait()
        return proc

    monkeypatch.setattr(asyncio, "create_subprocess_exec", delayed_exec)

    async def run():
        get_env = {
            **ENV,
            "GIT_PROJECT_ROOT": str(folder),
            "GIT_HTTP_EXPORT_ALL": "1",
            "PATH_INFO": "/verifier.git/info/refs",
            "REQUEST_METHOD": "GET",
            "REMOTE_USER": "bridge",
            "REMOTE_ADDR": "127.0.0.1",
            "QUERY_STRING": "service=git-upload-pack",
            "CONTENT_TYPE": "",
            "CONTENT_LENGTH": "0",
        }
        body = await backend(get_env, bytearray())
        assert b"refs/heads/main" in body

        # 模拟早退 POST（如请求无效路径触发 git http-backend 直接返回 Status: 404/403 并退出）
        post_env = {
            **get_env,
            "PATH_INFO": "/missing.git/git-upload-pack",
            "REQUEST_METHOD": "POST",
            "QUERY_STRING": "",
            "CONTENT_TYPE": "application/x-git-upload-pack-request",
            "CONTENT_LENGTH": "4",
        }
        with pytest.raises(HTTPException) as err:
            await backend(post_env, bytearray(b"0000"))
        assert err.value.status_code == 403

    uvloop.run(run())
