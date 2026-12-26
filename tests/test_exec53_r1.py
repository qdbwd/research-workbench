"""EXEC-53 R1：只使用测试库、独立管道、回环/内存传输与临时仓库。"""

import asyncio
import json
import os
import sys
import threading
from types import SimpleNamespace as NS
from unittest.mock import AsyncMock, Mock
from uuid import uuid4

import pytest
from starlette.websockets import WebSocketDisconnect
from test_exec53 import (
    AGENTS,
    B,
    D,
    ask,
    connect,
    ctl,
    detail,
    ok,
    pair,
    post,
    rpc,
    running,
    start,
)
from test_exec53 import (
    client as client,
)
from test_exec53 import (
    isolate as isolate,
)
from test_exec53 import live as live
from test_exec53 import (
    scenario as scenario,
)
from test_exec53 import (
    services as services,
)

from knowledgeops_agent.coding_bridge import clarification, relay, state
from knowledgeops_agent.coding_bridge import socket as server
from knowledgeops_agent.persistence import models as db
from knowledgeops_agent.research.git_code_source import CodingRepoStore, git


@pytest.mark.parametrize("method", ["session/request_permission", "session/requestPermission"])
def test_acp_fix_cancel_bad_permission_on_same_socket(scenario, method):
    c, _, b, _, _, sid, _ = scenario
    with connect(c, pair(c)) as w:
        did, _, _ = running(w, c, b, sid)
        for params in (
            None,
            [],
            {"sessionId": did},
            {"sessionId": did, "options": {}},
            {"sessionId": did, "options": []},
            {"sessionId": did, "options": [None, {}, {"id": "\0"}]},
            {"sessionId": "wrong", "options": [{"id": "yes"}]},
        ):
            rpc(w, did, id=42, method=method, params=params)
            assert w.receive_json()["payload"] == {
                "jsonrpc": "2.0",
                "id": 42,
                "result": {"outcome": {"outcome": "cancelled"}},
            }
        detail(c, b, did, "running")


@pytest.mark.parametrize("suffix,position", [("b", 2), ("\0", 2), ("b", 17)])
def test_acp_fix_permission_id_collision(scenario, suffix, position):
    """拒绝项清洗后的 ID 不得指向另一个原始允许项，包括展示范围以外的项。"""
    c, _, b, _, _, sid, _ = scenario
    with connect(c, pair(c)) as w:
        did, _, _ = running(w, c, b, sid)
        key = "a" * 128
        options = [
            dict(id=key + suffix, kind="reject_once"),
            *(dict(id=str(i)) for i in range(position - 2)),
            dict(optionId=key, kind="allow_once"),
        ]
        rpc(
            w, did, id=45, method="session/request_permission",
            params=dict(sessionId=did, options=options),
        )
        # 用后续请求界定响应顺序，避免旧实现挂起等人审批时测试永久阻塞。
        rpc(w, did, id=46, method="unknown")
        reply = w.receive_json()["payload"]
        assert reply["id"] == 45 and reply["result"]["outcome"] == {"outcome": "cancelled"}
        assert w.receive_json()["payload"]["id"] == 46
        detail(c, b, did, "running")


def test_acp_fix_permission_on_same_socket(scenario):
    c, _, b, _, _, sid, _ = scenario
    with connect(c, pair(c)) as w:
        did, _, _ = running(w, c, b, sid)
        for tool, title in (
            (None, ""),
            ({}, ""),
            ({"title": None}, ""),
            ({"title": 123}, "123"),
            ({"title": "执\0行" + "长" * 600}, "执行" + "长" * 510),
        ):
            options = [
                {"id": "y\0es", "kind": "allow_once"},
                {"optionId": "a\0" * 140, "kind": "b\0" * 140, "name": "c\0" * 140},
                *({"id": str(i)} for i in range(16)),
            ]
            rpc(
                w, did, id=43, method="session/request_permission",
                params=dict(sessionId=did, toolCall=tool, options=options),
            )
            rpc(w, did, id=44, method="unknown")
            reply = w.receive_json()["payload"]
            assert reply["id"] == 44 and reply["error"]["code"] == -32601
            pending = detail(c, b, did, "awaiting_permission")["delegation"]["pending_permission"]
            assert pending["title"] == title and len(pending["options"]) == 16
            assert pending["options"][:3] == [
                dict(optionId="yes", name="yes", kind="allow_once"),
                dict(optionId="a" * 128, kind="b" * 128, name="c" * 128),
                dict(optionId="0", name="0", kind=""),
            ]
            ok(post(c, b + D + did + "/permission", decision="allow", option_id="yes"))
            assert w.receive_json()["payload"]["result"]["outcome"] == {
                "outcome": "selected",
                "optionId": "yes",
            }


@pytest.mark.parametrize(
    "exc,code,reason",
    [
        (ValueError("无新提交"), "no_changes", "外部工具未修改文件，无新提交。"),
        (ValueError("无新提交 /private"), "collection_failed", "代码推送失败或提交无效。"),
        (OSError("无新提交"), "collection_failed", "代码推送失败或提交无效。"),
    ],
)
def test_acp_fix_collect_wire_and_reason(live, monkeypatch, exc, code, reason):
    from rw_bridge.ws_client import Workspace

    c, _, b, _, _, sid, _ = live
    frames = []
    collected = server.Connection.collected

    def observe(self, did, frame):
        frames.append(frame)
        return collected(self, did, frame)

    monkeypatch.setattr(Workspace, "collect", Mock(side_effect=exc))
    monkeypatch.setattr(server.Connection, "collected", observe)
    did = ok(start(c, b, sid))["delegation"]["id"]
    result = detail(c, b, did, "failed")["delegation"]
    assert frames == [server.control("workspace.collected", delegation_id=did, ok=False, error=code)]
    assert result["stop_reason"] == reason


@pytest.mark.parametrize("sha", ["base", "bad", "f" * 40, None])
def test_acp_fix_collect_sha(scenario, sha):
    c, _, b, _, _, sid, _ = scenario
    with connect(c, pair(c)) as w:
        did, prep, prompt = running(w, c, b, sid)
        rpc(w, did, id=prompt["id"], result={"stopReason": "end_turn"})
        assert w.receive_json()["type"] == "workspace.collect"
        value = prep["base_commit_sha"] if sha == "base" else sha
        ctl(w, did, "workspace.collected", ok=True, result_commit_sha=value)
        reason = detail(c, b, did, "failed")["delegation"]["stop_reason"]
        assert reason == ("外部工具未修改文件，无新提交。" if sha == "base" else "代码推送失败或提交无效。")


@pytest.mark.parametrize("enabled", [False, True])
def test_acp_fix_commands(enabled):
    from rw_bridge import discovery

    paths = dict(agy="agy", codex="codex", codex_acp="codex-acp")
    extra = ["--dangerously-skip-permissions"] if enabled else []
    expected = discovery.commands(paths)
    assert expected["antigravity"] == ["agy", "acp", "--stdio"]
    assert discovery.commands(paths, auto_approve=enabled) == {
        "antigravity": [*expected["antigravity"], *extra],
        "codex": expected["codex"],
    }


@pytest.mark.parametrize("enabled", [False, True])
def test_acp_fix_host_flag_and_registration(monkeypatch, capsys, enabled):
    from rw_bridge import cli, discovery, ws_client

    paths = dict(agy="agy", codex="codex", codex_acp="codex-acp")
    commands = Mock(wraps=discovery.commands)
    monkeypatch.setattr(discovery, "discover", lambda: paths)
    monkeypatch.setattr(discovery, "commands", commands)
    monkeypatch.setattr(discovery, "version", lambda _: None)
    ws = AsyncMock()
    ws.recv.return_value = '{"type":"bridge.ack"}'
    ws.__aiter__.return_value = ['{"type":"bridge.kick"}']
    transport = AsyncMock()
    transport.__aenter__.return_value = ws
    monkeypatch.setattr(ws_client, "connect", Mock(return_value=transport))
    monkeypatch.setenv("RW_BRIDGE_TOKEN", "offline-fixture")
    monkeypatch.setattr(sys, "argv", ["rw-bridge", "run"] + (["--auto-approve"] if enabled else []))
    with pytest.raises(SystemExit) as exit_info:
        cli.main()
    assert exit_info.value.code == 0
    commands.assert_called_once_with(paths, auto_approve=enabled)
    registration = json.loads(ws.send.await_args.args[0])
    assert registration["type"] == "bridge.register"
    assert registration["capabilities"]["auto_approve"] is enabled
    err = capsys.readouterr().err
    assert ("宿主机自动放行" in err) is enabled
    assert ("--dangerously-skip-permissions" in err) is enabled


@pytest.mark.parametrize("flags,expected", [({}, False), ({"auto_approve": 1}, True)])
def test_acp_fix_register_read_only(client, flags, expected):
    token = pair(client)
    with client.websocket_connect(
        B + "/ws", headers={"Host": "localhost", "Authorization": "Bearer " + token}
    ) as ws:
        ws.send_json(server.control("bridge.register", capabilities=dict(agents=AGENTS, **flags)))
        ack = ws.receive_json()
        assert ack["type"] == "bridge.ack" and "auto_approve" not in ack
        assert ok(client.get(B))["bridge"]["capabilities"]["auto_approve"] is expected


def test_p01_codex_launch_and_environment(monkeypatch):
    from rw_bridge import discovery, ws_client

    paths = dict(agy=None, codex="/test/bin/codex", codex_acp="/test/bin/adapter")
    assert discovery.commands(paths)["codex"] == [
        paths["codex_acp"],
        "-c",
        'forced_login_method="chatgpt"',
    ]
    keys = "CODEX_HOME HTTP_PROXY HTTPS_PROXY ALL_PROXY NO_PROXY SSL_CERT_FILE NODE_EXTRA_CA_CERTS".split()
    for key in keys:
        monkeypatch.setenv(key, "fixture-" + key)
    monkeypatch.delenv("PATH", raising=False)
    monkeypatch.setenv("OPENAI_API_KEY", "ignored")
    env = ws_client.environment(paths["codex"])
    assert env["CODEX_PATH"] == paths["codex"] and "CODEX_ACP_BIN" not in env
    assert env["PATH"].split(os.pathsep)[0] == "/test/bin"
    assert {key: env[key] for key in keys} == {key: "fixture-" + key for key in keys}
    assert "OPENAI_API_KEY" not in env


@pytest.mark.parametrize("cancel", [False, True])
def test_p02_mcp_real_stdio_keepalive_answer_and_cancel(tmp_path, cancel):
    from rw_bridge import acp_runner, clarify_stdio

    async def run():
        sent = asyncio.Queue()
        runner = acp_runner.Runner([], tmp_path, "unit", sent.put)
        pipe = acp_runner.ClarifyPipe(runner.ask)
        config = pipe.server()
        proc = await asyncio.create_subprocess_exec(
            sys.executable,
            "-I",
            clarify_stdio.__file__,
            stdin=-1,
            stdout=-1,
            stderr=-1,
            env={**os.environ, **{x["name"]: x["value"] for x in config["env"]}},
        )

        def write(msg):
            proc.stdin.write(json.dumps(dict(jsonrpc="2.0", **msg)).encode() + b"\n")

        async def read():
            raw = await asyncio.wait_for(proc.stdout.readline(), 3)
            assert raw, "MCP stdio closed before response"
            return json.loads(raw)

        try:
            write(dict(id=1, method="initialize", params={"protocolVersion": "2025-03-26"}))
            assert (await read())["result"]["capabilities"] == {"tools": {}}
            write(dict(method="notifications/initialized"))
            write(dict(id=2, method="tools/list"))
            name = (await read())["result"]["tools"][0]["name"]
            write(
                dict(
                    id=3,
                    method="tools/call",
                    params={
                        "name": name,
                        "arguments": {"question": "目标？"},
                        "_meta": {"progressToken": 0},
                    },
                )
            )
            request = await asyncio.wait_for(sent.get(), 3)
            rid = request["request_id"]
            assert request["type"] == "clarification.request"
            runner.keepalive(rid)
            progress = await read()
            assert progress["method"] == "notifications/progress" and "id" not in progress
            assert progress["params"]["progressToken"] == 0
            runner.keepalive(rid)
            assert (await read())["params"]["progress"] > progress["params"]["progress"]
            if cancel:
                runner.pending[rid].cancel()
            else:
                runner.pending[rid].set_result("离线答复")
            result = await read()
            assert result["id"] == 3
            if cancel:
                assert "error" in result or result["result"].get("isError") is True
            else:
                assert result["result"]["content"] == [{"type": "text", "text": "离线答复"}]
            proc.stdin.write(b"\n")
            write(dict(id=4, method="ping"))
            assert (await read())["result"] == {}
        finally:
            for future in list(runner.pending.values()):
                if not future.done():
                    future.cancel()
            proc.stdin.close()
            try:
                await asyncio.wait_for(proc.wait(), 1)
            except TimeoutError:
                proc.kill()
                await proc.wait()
            pipe.close()

    asyncio.run(run())


@pytest.mark.parametrize("stop", ["end_turn", "cancelled"])
def test_p03_steers_are_serial_tracked_turns(scenario, monkeypatch, stop):
    c, _, b, _, _, sid, _ = scenario
    controls = []
    original = state.command

    def command(s, d, **kw):
        controls.append(kw)
        return original(s, d, **kw)

    monkeypatch.setattr(state, "command", command)
    with connect(c, pair(c)) as w:
        did, _, first = running(w, c, b, sid)
        for text in ("甲", "乙"):
            ok(post(c, b + D + did + "/action", action="steer", message=text))
            assert controls[-1].get("type") == "delegation.steer"
        rpc(w, did, id=first["id"], result={"stopReason": stop})
        ids = {first["id"]}
        for text in ("甲", "乙"):
            frame = w.receive_json()
            assert frame["channel"] == "acp" and frame["delegation_id"] == did
            p = frame["payload"]
            assert p["method"] == "session/prompt" and p["params"] == {
                "sessionId": did,
                "prompt": [{"type": "text", "text": text}],
            }
            assert p["id"] not in ids
            ids.add(p["id"])
            assert ok(c.get(b + D + did))["delegation"]["status"] == "running"
            rpc(w, did, id=p["id"], result={"stopReason": "end_turn"})
        assert w.receive_json()["type"] == "workspace.collect"
        detail(c, b, did, "collecting")


def test_p11_blocked_reads_without_increment_and_precedes_auth(client, services, monkeypatch):
    token = pair(client)
    limiter = client.app.state.limiter
    services.settings.rate_limit_enabled = True
    services.settings.rate_limit_login_per_minute = 2
    monkeypatch.setattr(limiter, "redis", None)
    assert not limiter.blocked("login", "unknown")
    for _ in range(3):
        limiter.check("login", "unknown")
    before = dict(limiter.local)
    assert limiter.blocked("login", "unknown") and limiter.blocked("login", "unknown")
    assert dict(limiter.local) == before
    spy = Mock(wraps=server.authenticate)
    monkeypatch.setattr(server, "authenticate", spy)
    with pytest.raises(WebSocketDisconnect) as err, connect(client, token):
        pass
    assert err.value.code == 4401
    spy.assert_not_called()


def test_p12_cancel_then_late_answer_is_dropped_per_delegation(monkeypatch):
    conn = server.Connection(NS(settings=NS(coding_bridge_heartbeat_ttl_seconds=45)), "bridge")
    conn.questions = {"qa": ("a", "ra"), "qb": ("b", "rb")}
    frames = iter(
        [
            dict(type="delegation.cancel", delegation_id="a"),
            dict(type="clarification.response", delegation_id="a", request_id="qa", answer="迟到"),
            dict(type="clarification.response", delegation_id="b", request_id="qb", answer="正常"),
        ]
    )
    monkeypatch.setattr(relay, "next_frame", lambda *args: next(frames, None))
    assert conn.outgoing()["type"] == "delegation.cancel"
    assert conn.outgoing() is None
    result = conn.outgoing()
    assert result["delegation_id"] == "b" and result["request_id"] == "rb"


def test_p13_brief_uses_source_revision(scenario, monkeypatch):
    c, s, b, _, _, sid, _ = scenario
    captured = []

    def invoke(messages, **kw):
        captured.append(json.loads(messages[-1].content)["facts"])
        return NS(content='{"certain":false}')

    monkeypatch.setattr(s.gateway, "invoke", invoke)
    with connect(c, pair(c)) as w:
        did, _, _ = running(w, c, b, sid)
        with s.sessions.begin() as dbs:
            rev = dbs.get(db.ResearchRevision, dbs.get(db.CodingDelegation, did).source_revision_id)
            brief = {
                "goal": "来源目标",
                "scope": ["边界"],
                "constraints": ["仅本地"],
                "acceptance_criteria": ["可复核"],
            }
            rev.state = {
                **rev.state,
                "goal": "不采用外层字段",
                "brief": {**brief, "ignored": "排除"},
            }
        q, _ = ask(c, b, did, w)
        clarification.attempt(s, q["id"])
        assert captured and captured[0].get("brief") == brief


def test_p14_edit_series_blocked_during_delegation(scenario):
    c, _, b, _, _, sid, _ = scenario
    with connect(c, pair(c)) as w:
        running(w, c, b, sid)
        res = c.patch(
            b + "/experiment-series/" + sid,
            json=dict(
                operation_id=str(uuid4()),
                expected_control_version=c.get(b).json()["control_version"],
                title="改题",
            ),
        )
        assert res.status_code == 409 and res.json()["code"] == "delegation_in_flight"


def test_p14_existing_verifier_fast_forward_and_idempotence(tmp_path):
    sid = str(uuid4())
    store = CodingRepoStore(tmp_path)
    repo = store.ensure(sid, "verifier", "old = 1\n")
    before = store.head(sid, "verifier")
    store.ensure(sid, "verifier", "manual = 2\n")
    after = store.head(sid, "verifier")
    assert after != before and git(repo, "rev-parse", after + "^").decode().strip() == before
    assert git(repo, "show", after + ":verifier.py") == b"manual = 2\n"
    store.ensure(sid, "verifier", "manual = 2\n")
    store.ensure(sid, "verifier")
    assert store.head(sid, "verifier") == after


def test_p15_windows_stdin_closed_before_wait(monkeypatch, tmp_path):
    from rw_bridge import acp_runner as m

    async def run():
        r = m.Runner([], tmp_path, "d", AsyncMock())
        stream = Mock()

        async def wait():
            assert stream.close.call_count == 1, "Windows child must receive stdin EOF"
            r.proc.returncode = 0
            return 0

        r.proc = NS(stdin=stream, returncode=None, pid=1, wait=wait)
        monkeypatch.setattr(m, "os", NS(name="nt"))
        await r.stop()

    asyncio.run(run())


def test_p15_named_pipe_close_wakes_accept(monkeypatch):
    from rw_bridge import acp_runner as m

    async def run():
        entered = threading.Event()
        original = m.Listener.accept

        def waiting(listener):
            entered.set()
            return original(listener)

        monkeypatch.setattr(m.Listener, "accept", waiting)
        pipe = m.ClarifyPipe(AsyncMock())
        assert entered.wait(2)
        monkeypatch.setattr(m, "os", NS(name="nt"))
        pipe.close()
        pipe.thread.join(1)
        assert not pipe.thread.is_alive(), "Windows close did not wake the blocked listener"

    asyncio.run(run())


def test_p16_large_notification_and_blanks_do_not_lose_next_rpc(tmp_path):
    from rw_bridge import acp_runner as m

    async def run():
        seen = []

        async def send(f):
            seen.append(f)

        r = m.Runner([], tmp_path, "sandbox", send)
        stream = asyncio.StreamReader(limit=524288)
        huge = json.dumps(
            dict(jsonrpc="2.0", method="session/update", params={"data": "x" * 900000})
        ).encode()
        result = {"jsonrpc": "2.0", "id": 7, "result": {"sessionId": "fixture"}}
        stream.feed_data(huge + b"\n\n" + json.dumps(result).encode() + b"\n")
        stream.feed_eof()
        r.proc = NS(stdout=stream)
        r.stopping = True
        await r.receive()
        assert seen[-1]["payload"] == result and r.session == "fixture"
        assert all(len(json.dumps(x).encode()) <= 524288 for x in seen)

    asyncio.run(run())


@pytest.mark.parametrize("broken", ["write", "duplicate", "keepalive"])
def test_p17_ws_keeps_other_delegations(tmp_path, monkeypatch, broken):
    from rw_bridge import ws_client as m

    async def run():
        messages = []
        writes = []
        keeps = []
        ready = asyncio.Event()

        class Transport:
            async def __aenter__(self):
                return self

            async def __aexit__(self, *exc):
                pass

            async def recv(self):
                return '{"type":"bridge.ack"}'

            async def send(self, raw):
                messages.append(json.loads(raw))
                if sum(x.get("type") == "workspace.prepared" and x["ok"] for x in messages) == 2:
                    ready.set()

            async def __aiter__(self):
                for did in ("a", "b"):
                    yield json.dumps(
                        dict(
                            type="workspace.prepare",
                            delegation_id=did,
                            agent_kind="codex",
                            timeout_seconds=60,
                        )
                    )
                await asyncio.wait_for(ready.wait(), 2)
                if broken == "write":
                    yield json.dumps(dict(channel="acp", delegation_id="a", payload={}))
                elif broken == "duplicate":
                    yield json.dumps(
                        dict(
                            type="workspace.prepare",
                            delegation_id="a",
                            agent_kind="codex",
                            timeout_seconds=60,
                        )
                    )
                else:
                    yield json.dumps(
                        dict(
                            type="clarification.keepalive",
                            channel="control",
                            delegation_id="a",
                            request_id="qa",
                        )
                    )
                yield json.dumps(dict(channel="acp", delegation_id="b", payload={"id": 2}))
                yield json.dumps(dict(type="bridge.kick"))

        class Workspace:
            def __init__(self, *args):
                self.path = tmp_path

            def prepare(self, f):
                return "unit"

            def close(self):
                pass

        class Runner:
            def __init__(self, cmd, path, did, send):
                self.did = did

            async def start(self, env):
                pass

            async def stop(self, *args):
                pass

            async def write(self, p):
                if self.did == "a":
                    raise BrokenPipeError()
                writes.append(self.did)

            def keepalive(self, rid):
                keeps.append(rid)

        monkeypatch.setattr(m, "connect", lambda *a, **kw: Transport())
        monkeypatch.setattr(m.discovery, "discover", lambda: dict(agy=None, codex=None))
        monkeypatch.setattr(m, "Workspace", Workspace)
        monkeypatch.setattr(m, "Runner", Runner)
        assert (
            await m.run_once("http://localhost", "unit", tmp_path, {"codex": ["fixture"]})
            == "kicked"
        )
        assert writes == ["b"]
        if broken == "keepalive":
            assert keeps == ["qa"]
        else:
            assert any(x.get("delegation_id") == "a" and x.get("ok") is False for x in messages)

    asyncio.run(run())


def test_p17_cli_backoff_ack_reset_and_auth_stop(monkeypatch, tmp_path, capsys):
    from rw_bridge import cli
    from websockets.exceptions import ConnectionClosed
    from websockets.frames import Close

    delays = []
    calls = []

    async def sleep(n):
        delays.append(n)

    async def attempt(url, token, root, **kw):
        assert token == "fixture"
        calls.append(1)
        if len(calls) == 8:
            kw["on_connected"]()
        if len(calls) == 9:
            raise ConnectionClosed(Close(4401, "denied"), None, None)
        if len(calls) > 9:
            pytest.fail("auth refusal must not retry")
        raise OSError("offline fixture")

    monkeypatch.setattr(cli.ws_client, "run_once", attempt)
    monkeypatch.setattr(cli.asyncio, "sleep", sleep)
    asyncio.run(cli.serve("http://localhost", tmp_path, " fixture "))
    assert delays == [1, 2, 4, 8, 16, 30, 30, 1]
    out = capsys.readouterr()
    assert "令牌" in out.err + out.out and "fixture" not in out.err + out.out


def test_p18_config_option_and_selected_denial(scenario):
    c, _, b, _, _, sid, _ = scenario
    with connect(c, pair(c)) as w:
        did = ok(start(c, b, sid, agent_model="unit-model"))["delegation"]["id"]
        f = w.receive_json()
        ctl(w, did, "workspace.prepared", ok=True, head_commit_sha=f["base_commit_sha"])
        rpc(w, did, id=w.receive_json()["payload"]["id"], result={"protocolVersion": 1})
        rpc(
            w,
            did,
            id=w.receive_json()["payload"]["id"],
            result={
                "sessionId": did,
                "configOptions": [
                    {
                        "id": "choice",
                        "category": "model",
                        "type": "select",
                        "currentValue": "old",
                        "options": [{"value": "unit-model", "name": "test"}],
                    }
                ],
            },
        )
        config = w.receive_json()["payload"]
        assert config["method"] == "session/set_config_option"
        assert config["params"] == dict(sessionId=did, configId="choice", value="unit-model")
        rpc(w, did, id=config["id"], result={})
        assert w.receive_json()["payload"]["method"] == "session/prompt"
        options = [
            dict(optionId=i, name=i, kind=k)
            for i, k in [("yes", "allow_once"), ("no", "reject_once"), ("never", "reject_always")]
        ]
        for choice, expected in [(None, "no"), ("never", "never"), ("yes", "no")]:
            rpc(
                w,
                did,
                id=98,
                method="session/requestPermission",
                params=dict(sessionId=did, options=options),
            )
            detail(c, b, did, "awaiting_permission")
            ok(post(c, b + D + did + "/permission", decision="deny", option_id=choice))
            assert w.receive_json()["payload"]["result"]["outcome"] == {
                "outcome": "selected",
                "optionId": expected,
            }


def test_p01_env_without_path(monkeypatch):
    from rw_bridge import ws_client

    monkeypatch.delenv("PATH", raising=False)
    monkeypatch.setenv("CODEX_HOME", "fixture-home")
    env = ws_client.environment("/test/bin/codex")
    assert env["CODEX_PATH"] == "/test/bin/codex" and env["CODEX_HOME"] == "fixture-home"
    assert "CODEX_ACP_BIN" not in env


def test_p18_deny_never_selects_an_allow_option(scenario):
    c, _, b, _, _, sid, _ = scenario
    with connect(c, pair(c)) as w:
        did, _, _ = running(w, c, b, sid)
        for choice, expected in [(None, "no"), ("never", "never"), ("yes", "no")]:
            options = [
                dict(optionId=i, name=i, kind=k)
                for i, k in [
                    ("yes", "allow_once"),
                    ("never", "reject_always"),
                    ("no", "reject_once"),
                ]
            ]
            rpc(
                w,
                did,
                id=12,
                method="session/requestPermission",
                params=dict(sessionId=did, options=options),
            )
            detail(c, b, did, "awaiting_permission")
            ok(post(c, b + D + did + "/permission", decision="deny", option_id=choice))
            assert w.receive_json()["payload"]["result"]["outcome"] == {
                "outcome": "selected",
                "optionId": expected,
            }


@pytest.mark.parametrize("value", [401, 403])
def test_p17_cli_http_auth_refusal_no_retry(monkeypatch, tmp_path, capsys, value):
    from rw_bridge import cli
    from websockets.datastructures import Headers
    from websockets.exceptions import InvalidStatus
    from websockets.http11 import Response

    async def attempt(*args, **kw):
        raise InvalidStatus(Response(value, "refused", Headers()))

    async def sleep(_):
        pytest.fail("unexpected auth retry")

    monkeypatch.setattr(cli.ws_client, "run_once", attempt)
    monkeypatch.setattr(cli.asyncio, "sleep", sleep)
    asyncio.run(cli.serve("http://localhost", tmp_path, "unit"))
    out = capsys.readouterr()
    assert "令牌" in out.err + out.out


@pytest.mark.parametrize("q,hint", [("a\x00b", ""), ("a", "\x00"), ("a", []), ("a", None)])
def test_p2_reject_invalid_question_before_database(q, hint):
    with pytest.raises(ValueError, match="无效提问"):
        clarification.request(None, NS(status="running"), q, hint)


def test_committed_steer_precedes_collect_even_when_wakeup_is_delayed(scenario, monkeypatch):
    c, _, b, _, _, sid, _ = scenario
    original = relay.send

    def delay(s, cid, frame):
        if frame.get("type") != "delegation.steer":
            original(s, cid, frame)

    monkeypatch.setattr(relay, "send", delay)
    with connect(c, pair(c)) as w:
        did, _, p = running(w, c, b, sid)
        ok(post(c, b + D + did + "/action", action="steer", message="已提交的补充"))
        rpc(w, did, id=p["id"], result={"stopReason": "end_turn"})
        extra = w.receive_json()["payload"]
        assert extra["params"]["prompt"][0]["text"] == "已提交的补充"
        rpc(w, did, id=extra["id"], result={"stopReason": "end_turn"})
        assert w.receive_json()["type"] == "workspace.collect"


def test_p2_collect_failure_and_notification_do_not_disconnect_other_work(scenario, monkeypatch):
    from test_multi_runtime import series

    from knowledgeops_agent.research import service

    c, s, b, chat, node, sid, _ = scenario
    second = series(s, chat, node)
    token = pair(c)
    ok(
        c.patch(
            "/api/coding-bridge/settings",
            json=dict(operation_id="two", expected_revision=1, max_concurrent_acp=2),
        )
    )
    with connect(c, token) as w:
        a, _, pa = running(w, c, b, sid)
        other, _, pb = running(w, c, b, second)
        with s.sessions() as dbs, pytest.raises(service.ResearchConflict) as conflict:
            service._require_idle_research(dbs, dbs.get(db.ResearchTask, b.split("/")[-1]))
        assert conflict.value.code == "task_busy"
        real = server.Connection.workspace

        def workspace(self, did, collecting):
            if did == a and collecting:
                raise OSError("offline fixture")
            return real(self, did, collecting)

        monkeypatch.setattr(server.Connection, "workspace", workspace)
        rpc(w, other, method="diagnostic/notice", params={})
        rpc(w, a, id=pa["id"], result={"stopReason": "end_turn"})
        cancelled = w.receive_json()
        assert (cancelled["type"], cancelled["delegation_id"]) == ("delegation.cancel", a)
        rpc(w, other, id=pb["id"], result={"stopReason": "end_turn"})
        collecting = w.receive_json()
        assert (collecting["type"], collecting["delegation_id"]) == ("workspace.collect", other)
        detail(c, b, a, "failed")


def test_p2_revoke_pending_and_maintenance_kick(scenario, monkeypatch):
    from test_research_experiments import _with_run

    from knowledgeops_agent.coding_bridge.service import propose_coding_delegation
    from knowledgeops_agent.persistence.maintenance import MaintenanceLost

    c, s, b, chat, _, sid, _ = scenario
    token = pair(c)
    with connect(c, token) as w:
        row = _with_run(s, chat, "pending", propose_coding_delegation, sid, "verifier", "研究")
        assert row["status"] == "awaiting_approval"

        def lost():
            raise MaintenanceLost("fixture")

        with monkeypatch.context() as mp:
            mp.setattr(s, "check_maintenance", lost)
            assert w.receive_json()["type"] == "bridge.kick"
    ok(post(c, "/api/coding-bridge/revoke", expected_revision=1))
    assert detail(c, b, row["id"], "cancelled")["delegation"]["stop_reason"]


def test_p2_checkout_released_before_git_reads(live, monkeypatch):
    from sqlalchemy import event
    from test_exec53 import wait
    from test_research_experiments import lock, runner_result

    from knowledgeops_agent.research import experiments as exp
    from knowledgeops_agent.research.git_code_source import GitRepoCodeSource
    from knowledgeops_agent.research.runners import FakeExperimentRunner

    c, s, b, _, _, sid, sent = live
    lock(c, b, sid)
    did = ok(start(c, b, sid, "candidate"))["delegation"]["id"]
    detail(c, b, did, "completed")
    ok(post(c, b + D + did + "/action", action="submit_experiment"))
    wait(lambda: sent)
    eid = sent[0]
    thread = threading.local()

    def checkout(*args):
        thread.n = getattr(thread, "n", 0) + 1

    def checkin(*args):
        thread.n = getattr(thread, "n", 0) - 1

    original = GitRepoCodeSource.list_files
    seen = []

    def read(self, attempt):
        seen.append(getattr(thread, "n", 0))
        return original(self, attempt)

    monkeypatch.setattr(GitRepoCodeSource, "list_files", read)
    event.listen(s.engine, "checkout", checkout)
    event.listen(s.engine, "checkin", checkin)
    try:
        exp.execute(s.jobs, eid, FakeExperimentRunner(callback=lambda req: runner_result()))
        item = ok(c.get(b + "/experiments/" + eid))
        assert [f["path"] for f in item["helper_files"]] == ["util.py"]
        assert seen == [0, 0]
    finally:
        event.remove(s.engine, "checkout", checkout)
        event.remove(s.engine, "checkin", checkin)


@pytest.mark.parametrize("name", ["SIGTERM", "SIGBREAK"])
def test_cli_signal_drains_child_and_restores_handlers(monkeypatch, tmp_path, name):
    from rw_bridge import acp_runner, cli

    async def run():
        ready = asyncio.Event()
        handlers = {}
        previous = object()
        monkeypatch.setattr(cli.signal, "SIGBREAK", 5000, raising=False)

        def install(sig, handler):
            old = handlers.get(sig, previous)
            handlers[sig] = handler
            return old

        monkeypatch.setattr(cli.signal, "signal", install)
        runner = acp_runner.Runner(
            [sys.executable, "-c", "import sys; sys.stdin.read()"], tmp_path, "fixture", AsyncMock()
        )

        async def serving(*_):
            await runner.start(dict(os.environ))
            try:
                ready.set()
                await asyncio.Event().wait()
            finally:
                await runner.stop()

        monkeypatch.setattr(cli, "serve", serving)
        app = asyncio.create_task(cli.run("http://localhost", tmp_path, "fixture"))
        await asyncio.wait_for(ready.wait(), 3)
        handlers[getattr(cli.signal, name)](None, None)
        assert await asyncio.wait_for(app, 8) == 0
        assert runner.proc.returncode is not None
        assert all(value is previous for value in handlers.values())

    asyncio.run(run())


def test_accepted_turns_stay_fifo_across_clock_step(scenario, monkeypatch):
    """通知延迟且系统墙钟向后校时时，依旧以 HTTP 接受顺序执行。"""
    from datetime import timedelta

    c, _, b, _, _, sid, _ = scenario
    original = relay.send

    def delay(s, cid, frame):
        if frame.get("type") != "delegation.steer":
            original(s, cid, frame)

    monkeypatch.setattr(relay, "send", delay)
    with connect(c, pair(c)) as w:
        did, _, first = running(w, c, b, sid)
        now = db.utcnow()
        for title, delta in [("第一条", 3), ("第二条", 0)]:
            with monkeypatch.context() as mp:
                mp.setattr(db, "utcnow", lambda shift=delta: now + timedelta(seconds=shift))
                ok(post(c, b + D + did + "/action", action="steer", message=title))
        rpc(w, did, id=first["id"], result={"stopReason": "end_turn"})
        for expected in ("第一条", "第二条"):
            extra = w.receive_json()["payload"]
            assert extra["params"]["prompt"][0]["text"] == expected
            rpc(w, did, id=extra["id"], result={"stopReason": "end_turn"})
        assert w.receive_json()["type"] == "workspace.collect"
