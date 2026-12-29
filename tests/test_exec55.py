"""EXEC-55 双入口、真实数据库与文件存储验收。"""

import asyncio
import hashlib
import json
import os
import re
import sys
from pathlib import Path
from uuid import uuid4

import pytest
import redis
from alembic import command
from alembic.config import Config
from alembic.script import ScriptDirectory
from sqlalchemy import select, text
from sqlalchemy.exc import IntegrityError
from test_compute_assets import upload
from test_exec53 import client as client
from test_exec53 import connect, ctl, ok, pair, rpc, start
from test_exec53 import isolate as isolate
from test_exec53 import scenario as scenario
from test_exec53 import services as services
from test_knowledge_service import publish_article
from test_research_experiments import lock, propose, runner_result

from knowledgeops_agent.persistence import models as db
from knowledgeops_agent.research import runtime_logs as logs

ROOT = "/api/external-mcp"
URL = "/api/workbench-mcp"
CREATE = "create_knowledge_draft"
NOTE = "append_research_note"
SUBMIT = "submit_experiment_candidate"
OPS = [dict(action="create", title="入口", body="正文绝不进审计")]
S, E = db.ResearchExperimentSeries, db.ResearchExperiment
VIEW = set(
    "id name status token_prefix allow_draft_write allow_experiment_submit require_experiment_approval read_rpm_override write_rpm_override total_calls blocked_calls last_used_at revoked_at revision created_at updated_at".split()
)


@pytest.fixture(autouse=True)
def switches(monkeypatch, isolate):
    monkeypatch.setenv("EXTERNAL_MCP_ENABLED", "true")


def enable(c, **kw):
    result = c.patch(
        ROOT + "/settings", json=dict(operation_id="open", expected_revision=1, enabled=True, **kw)
    )
    assert result.is_success, result.status_code
    return result.json()


def issue(c, name="测试端", **kw):
    r = c.post(ROOT + "/clients", json=dict(name=name, operation_id=name, **kw))
    assert r.is_success, r.status_code
    return r.json()


def change(c, user, **kw):
    return ok(
        c.patch(
            ROOT + "/clients/" + user["id"],
            json=dict(expected_revision=user["revision"], operation_id=uuid4().hex, **kw),
        )
    )


def revoke(c, user, confirm=None):
    return c.post(
        ROOT + "/clients/" + user["id"] + "/revoke",
        json=dict(
            expected_revision=user["revision"],
            operation_id=uuid4().hex,
            confirm_name=confirm or user["name"],
        ),
    )


def headers(x):
    return {
        "Authorization": "Bearer " + x["access_token"],
        "Accept": "application/json, text/event-stream",
        "MCP-Protocol-Version": "2025-03-26",
    }


def request(c, x, method="ping", params=None):
    body = dict(jsonrpc="2.0", method=method, params=params or {})
    if not method.startswith("notifications/"):
        body["id"] = 5
    return c.post(URL, json=body, headers=headers(x), follow_redirects=False)


def result(c, x, method, params=None):
    r = request(c, x, method, params)
    assert r.status_code == 200 and r.headers["X-Request-Id"]
    payload = r.json()
    assert payload["jsonrpc"] == "2.0" and payload["id"] == 5
    return payload["result"]


def call(c, x, name, err=False, **args):
    v = result(c, x, "tools/call", dict(name=name, arguments=args))
    raw = v["content"][0]["text"]
    assert len(raw.encode()) <= 49152
    assert bool(v.get("isError")) == err, raw[:120]
    data = json.loads(raw)
    if err:
        assert data["error_code"]
    return data


def names(c, x):
    return {v["name"] for v in result(c, x, "tools/list")["tools"]}


def assert_annotations(tool, *, read_only=True, idempotent=True):
    hints = tool["annotations"]
    assert hints["readOnlyHint"] is read_only
    assert hints["destructiveHint"] is False
    assert hints["idempotentHint"] is idempotent
    assert hints["openWorldHint"] is False


def test_exec57_http_annotations(client):
    enable(client)
    reader = issue(client)
    reads = names(client, reader)
    writes = {CREATE, NOTE, SUBMIT}
    assert len(reads) == 13 and reads.isdisjoint(writes)
    full = issue(client, "受控写", allow_draft_write=True, allow_experiment_submit=True)
    for account, expected in [(reader, reads), (full, reads | writes)]:
        tools = result(client, account, "tools/list")["tools"]
        assert len(tools) == len(expected)
        assert {t["name"] for t in tools} == expected
        for tool in tools:
            assert_annotations(tool, read_only=tool["name"] in reads)


def test_exec57_clarify_annotations():
    from rw_bridge import clarify_stdio

    (tool,) = clarify_stdio.handle({"method": "tools/list"})["tools"]
    assert tool["name"] == "ask_research_workbench"
    assert_annotations(tool, idempotent=False)


def test_exec57_delegation_annotations(scenario):
    from rw_bridge.acp_runner import McpPipe

    c, _, b, _, _, sid, _ = scenario
    lock(c, b, sid)
    with connect(c, pair(c)) as ws:
        ok(start(c, b, sid, role="candidate"))
        frame = ws.receive_json()
        assert frame["type"] == "workspace.prepare"
        prepared = frame["mcp_tools"]
        assert len(prepared) == 11

    # 将真实委派清单交给桥接管道，检查独立进程输出的 JSON-RPC 结果。
    async def list_tools():
        pipe = McpPipe(None, tools=prepared)
        try:
            server = pipe.server()
            proc = await asyncio.create_subprocess_exec(
                server["command"], *server["args"],
                env={item["name"]: item["value"] for item in server["env"]},
                stdin=-1, stdout=-1,
            )
            msg = b'{"jsonrpc":"2.0","id":1,"method":"tools/list"}\n'
            out, _ = await asyncio.wait_for(proc.communicate(msg), 8)
            return json.loads(out)["result"]["tools"]
        finally:
            pipe.close()

    tools = asyncio.run(list_tools())
    assert len(tools) == len({t["name"] for t in tools}) == 12
    assert tools[0]["name"] == "ask_research_workbench"
    assert tools[1:] == prepared
    for tool in tools:
        assert_annotations(tool, idempotent=tool["name"] != "ask_research_workbench")


def audit(c, **kw):
    return ok(c.get(ROOT + "/audit", params=kw))["items"]


def submit(b, sid):
    return dict(
        idempotency_key="train",
        task_id=b.split("/")[-1],
        series_id=sid,
        hypothesis_delta="基线",
        experiment_script="from lib.mod import score\nprint(score)",
        helper_files=[dict(path="lib/mod.py", content="score=1")],
    )


def test_p02_roundtrip(_test_database_admin):
    cfg = Config("alembic.ini")
    assert ScriptDirectory.from_config(cfg).get_current_head() == "0081"
    data = json.loads(Path("tests/fixtures/research_30e10c7_0078.json").read_text())
    with _test_database_admin[1].connect() as c, c.begin() as tx:
        schema = "external_" + uuid4().hex
        c.execute(text(f"create schema {schema}"))
        c.execute(text(f"set local search_path to {schema}"))
        cfg.attributes["connection"] = c
        command.upgrade(cfg, "0078")
        c.execute(text("SET CONSTRAINTS ALL DEFERRED"))
        for table, rows in data.items():
            if table in {"files", "snapshot"}:
                continue
            for row in rows:
                if table == "conversations":
                    row["latest_snapshot_id"] = None
                c.execute(
                    text(
                        f"insert into {table} select * from jsonb_populate_record(null::{table},cast(:r as jsonb))"
                    ),
                    dict(r=json.dumps(row)),
                )
        c.execute(text("SET CONSTRAINTS ALL IMMEDIATE"))
        command.upgrade(cfg, "0079")
        c.execute(
            text("""insert into changesets(id,root_id,operations,status,created_at,proactive,requires_impact_confirmation,impact_confirmed,workspace_paths)
        values ('old','legacy','[]','draft',now(),false,false,false,'{}')""")
        )
        before = c.execute(text("select to_jsonb(e) from research_experiments e order by id")).all()
        assert before
        for i in range(2):
            command.upgrade(cfg, "0080")
            assert c.scalar(text("select enabled from external_mcp_settings")) is False
            assert c.execute(
                text("select status,external_source_label from changesets where id='old'")
            ).one() == ("draft", None)
            assert (
                c.execute(text("select to_jsonb(e) from research_experiments e order by id")).all()
                == before
            )
            insert = text(
                "insert into external_mcp_clients(id,name,token_hash,token_prefix,created_at,updated_at) values(:k,:n,:k,'rwm_',now(),now())"
            )
            c.execute(insert, dict(k="a", n=" Dot "))
            with pytest.raises(IntegrityError), c.begin_nested():
                c.execute(insert, dict(k="b", n="dot"))
            c.execute(text("update external_mcp_clients set status='revoked'"))
            c.execute(insert, dict(k="b", n="dot"))
            with pytest.raises(IntegrityError), c.begin_nested():
                c.execute(text("update external_mcp_settings set default_read_rpm=0"))
            if not i:
                command.downgrade(cfg, "0079")
        tx.rollback()


def test_p03_handshake(client):
    enable(client)
    x = issue(client)
    init = result(
        client,
        x,
        "initialize",
        dict(
            protocolVersion="2025-03-26", capabilities={}, clientInfo=dict(name="test", version="1")
        ),
    )
    assert init["protocolVersion"] == "2025-03-26" and "tools" in init["capabilities"]
    assert request(client, x, "notifications/initialized").status_code == 202
    assert result(client, x, "ping") == {}
    assert len(names(client, x)) == 13
    assert call(client, x, "list_research_tasks")["items"] == []
    assert client.get(URL).status_code == client.delete(URL).status_code == 405
    assert client.post(URL + "/mcp").status_code == 404


def test_p04_closed(client, services):
    c = client
    assert c.post(URL).status_code == 503
    enable(c)
    x = issue(c)
    services.settings.external_mcp_enabled = False
    assert request(c, x).status_code == 503
    services.settings.external_mcp_enabled = True
    assert (
        c.post(URL).status_code
        == request(c, dict(access_token="rwm_" + "a" * 64)).status_code
        == 401
    )
    for k, v, status in [
        ("Host", "invalid", 400),
        ("Origin", "http://testserver", 403),
        ("Origin", "", 403),
        ("Sec-Fetch-Site", "cross-site", 403),
    ]:
        assert c.post(URL, headers={**headers(x), k: v}).status_code == status
    u = change(c, x["client"], status="paused")
    assert request(c, x).status_code == 403
    u = change(c, u, status="active")
    assert request(c, x).status_code == 200
    assert revoke(c, u, "bad").status_code == 409
    assert ok(revoke(c, u))["status"] == "revoked"
    assert request(c, x).status_code == 403


def test_p05_issue_once(client, services):
    enable(client)
    x = issue(client)
    secret = x["access_token"]
    assert re.fullmatch("rwm_[a-f0-9]{64}", secret)
    replay = client.post(ROOT + "/clients", json=dict(name="测试端", operation_id="测试端"))
    assert secret not in replay.text and replay.status_code == 409
    with services.sessions() as s:
        assert (
            s.scalar(text("select token_hash from external_mcp_clients"))
            == hashlib.sha256(secret.encode()).hexdigest()
        )
        assert secret not in str(s.scalars(select(db.OperationReceipt.result)).all())
    u = change(client, x["client"], name="new")
    assert u["name"] == "new" and u["revision"] == 2
    for i in range(19):
        issue(client, str(i))
    assert (
        client.post(ROOT + "/clients", json=dict(name="21", operation_id="21")).status_code == 409
    )


def test_p06_dynamic(client):
    enable(client)
    x = issue(client)
    read = names(client, x)
    assert not read.intersection({CREATE, SUBMIT, NOTE})
    assert (
        call(client, x, CREATE, True, idempotency_key="k", operations=OPS)["error_code"]
        == "permission_denied"
    )
    assert audit(client)[0]["reason_code"] == "permission_denied"
    u = change(client, x["client"], allow_draft_write=True)
    assert names(client, x) == read | {CREATE, NOTE}
    change(client, u, allow_draft_write=False, allow_experiment_submit=True)
    assert names(client, x) == read | {SUBMIT}


def hidden(c, svc, sid):
    public = ok(upload(c))["id"]
    private = ok(upload(c, b"classified", "hidden.bin"))["id"]
    with svc.sessions.begin() as s:
        series = s.get(S, sid)
        series.asset_mounts = [
            dict(asset_id=public, alias="aid", visibility="shared"),
            dict(asset_id=private, alias="secretmount", visibility="verifier_only"),
        ]
        series.input_manifest = [dict(visibility="verifier_only", name="secretfile.csv")]
    return public, private


def safe(obj, private):
    raw = json.dumps(obj, ensure_ascii=False)
    for value in (
        private,
        "secretmount",
        "secretfile.csv",
        "verifier_only",
        "verifier_script",
        "out/metrics.json",
    ):
        assert value not in raw


def test_p04_sessions_are_separate(services):
    from test_exec41_access import LOGIN, VALID, browser

    with browser(services, external_mcp_enabled=True) as c:
        assert c.get(ROOT + "/overview").status_code == 401
        ok(c.post(LOGIN, json=VALID))
        enable(c)
        x = issue(c)
        assert c.post(URL, json={}).status_code == 401
        c.cookies.clear()
        assert c.get(ROOT + "/overview", headers=headers(x)).status_code == 401
        assert len(names(c, x)) == 13


def test_p07_locked_projection(scenario):
    c, svc, b, chat, _, sid, _ = scenario
    enable(c)
    x = issue(c)
    lock(c, b, sid)
    eid = propose(svc, chat, sid)["id"]
    public, private = hidden(c, svc, sid)
    with svc.sessions.begin() as s:
        row = s.get(E, eid)
        owner = row.propose_run_id
    aid = svc.jobs.save_artifact(
        owner,
        "experiment_log",
        "public\nsecretfile.csv "
        + private
        + "\ntrace: open('out/metrics.json','w').write('{\"score\":1}')",
    )
    with svc.sessions.begin() as s:
        s.get(E, eid).receipt = {"logs": {"stage2": aid}}
        s.get(E, eid).metrics = {"extra": [{"note": "see secretfile.csv", "tag": private}]}
    task = b.split("/")[-1]
    safe(call(c, x, "list_experiment_series", task_id=task), private)
    safe(call(c, x, "get_experiment_series", series_id=sid), private)
    safe(call(c, x, "get_experiment_run", attempt_id=eid, include_script=True), private)
    safe(call(c, x, "read_experiment_logs", attempt_id=eid), private)
    safe(call(c, x, "list_compute_assets"), private)
    safe(call(c, x, "inspect_compute_asset", True, asset_id=private), private)
    assert public in str(call(c, x, "inspect_compute_asset", asset_id=public))
    assert (
        call(c, x, "get_experiment_series", True, series_id=sid, include_verifier=True)[
            "error_code"
        ]
        == "verifier_locked_forbidden"
    )


def test_p08_tunnel(scenario):
    c, svc, b, _, _, sid, _ = scenario
    lock(c, b, sid)
    with connect(c, pair(c)) as ws:
        did = ok(start(c, b, sid, role="candidate"))["delegation"]["id"]
        f = ws.receive_json()
        assert len(f.get("mcp_tools", [])) == 11
        ctl(
            ws,
            did,
            "workspace.prepared",
            ok=True,
            head_commit_sha=f["base_commit_sha"],
            workspace_path_hint="test",
        )
        for answer in [dict(protocolVersion=1), dict(sessionId=did)]:
            rpc(ws, did, id=ws.receive_json()["payload"]["id"], result=answer)
        assert ws.receive_json()["payload"]["method"] == "session/prompt"
        public, private = hidden(c, svc, sid)

        def via(tool, err=False, **args):
            rid = uuid4().hex
            ctl(ws, did, "mcp.call", request_id=rid, tool_name=tool, arguments=args)
            result = ws.receive_json()
            assert result["type"] == "mcp.result" and result["request_id"] == rid
            assert result["ok"] != err and result["is_error"] == err
            safe(result, private)
            return result["text"]

        assert public in via("list_compute_assets")
        assert sid in via("get_experiment_series", series_id=sid)
        via("inspect_compute_asset", True, asset_id=private)
        for key in ["task_id", "branch_id", "series_id"]:
            via("list_experiment_series", True, **{key: str(uuid4())})
        via(CREATE, True, idempotency_key="bad", operations=OPS)
        assert len(audit(c, mode="delegation")) >= 6


async def test_p09_pipe(monkeypatch):
    from rw_bridge import acp_runner, ws_client

    assert hasattr(acp_runner, "McpPipe")
    monkeypatch.setenv("RW_MCP_TOKEN", "local-secret")
    assert "RW_MCP_TOKEN" not in ws_client.environment(None)

    async def ask(question, context_hint, progress):
        progress()
        return "答复"

    async def read(name, args):
        return dict(text=name + "结果", is_error=False)

    for tools in [
        [],
        [dict(name="search_knowledge", description="检索", inputSchema={"type": "object"})],
    ]:
        pipe = acp_runner.McpPipe(ask, read, tools)
        server = pipe.server()
        env = {item["name"]: item["value"] for item in server["env"]}
        assert set(env) == {"RW_PIPE", "RW_AUTH"}
        messages = [
            dict(id=1, method="tools/list"),
            dict(
                id=2,
                method="tools/call",
                params=dict(
                    name="ask_research_workbench",
                    arguments=dict(question="依据"),
                    _meta={"progressToken": "p"},
                ),
            ),
        ]
        if tools:
            messages.append(
                dict(id=3, method="tools/call", params=dict(name="search_knowledge", arguments={}))
            )
        try:
            proc = await asyncio.create_subprocess_exec(
                server["command"], *server["args"], env=env, stdin=-1, stdout=-1
            )
            out, _ = await asyncio.wait_for(
                proc.communicate(b"".join(json.dumps(m).encode() + b"\n" for m in messages)), 8
            )
            frames = [json.loads(line) for line in out.splitlines()]
            items = {f["id"]: f["result"] for f in frames if "id" in f}
            assert len(items[1]["tools"]) == 1 + len(tools)
            assert any(f.get("method") == "notifications/progress" for f in frames)
            assert "答复" in str(items[2])
            if tools:
                assert "search_knowledge结果" in str(items[3])
        finally:
            pipe.close()


async def test_p09_parallel_reads_during_question():
    from rw_bridge.acp_runner import Runner

    sent = asyncio.Queue()
    runner = Runner(None, None, "delegated", sent.put)
    pending = asyncio.create_task(runner.ask("如何选择", "", lambda: None))
    question = await asyncio.wait_for(sent.get(), 2)
    reads = [
        asyncio.create_task(runner.read_tool("get_experiment_run", {"attempt_id": i}))
        for i in ("first", "second")
    ]
    requests = [await asyncio.wait_for(sent.get(), 2) for _ in reads]
    with pytest.raises(ValueError):
        await runner.read_tool("list_runtime_profiles", {})
    for frame in reversed(requests):
        assert frame["type"] == "mcp.call" and frame["delegation_id"] == "delegated"
        runner.reads[frame["request_id"]].set_result(frame["arguments"]["attempt_id"])
    assert await asyncio.gather(*reads) == ["first", "second"]
    assert not pending.done()
    runner.pending[question["request_id"]].set_result("ok")
    assert await pending == "ok" and not runner.reads


def test_p10_library(client, services):
    enable(client)
    x = issue(client)
    src, _, doc = publish_article(services.knowledge, services.sources)
    assert call(client, x, "read_knowledge_document", document_id=doc["id"], limit_chars=2)[
        "has_more"
    ]
    assert call(client, x, "read_source_material", source_id=src["id"], limit_chars=2)["has_more"]
    assert call(client, x, "search_knowledge", query=doc["title"], limit=1)["items"]
    assert call(client, x, "list_rag_collections")["items"] == []
    with services.sessions.begin() as s:
        s.query(db.SourceUse).filter_by(source_id=src["id"]).delete()
        s.add(db.SourceUse(source_id=src["id"], owner_kind="conversation", owner_id="deleting"))
    call(client, x, "read_source_material", True, source_id=src["id"])
    assert src["id"] not in str(call(client, x, "search_knowledge", query="数据库"))
    aid = ok(upload(client, b"\x00secretbinary" * 10000))["id"]
    details = call(client, x, "inspect_compute_asset", asset_id=aid)
    assert "preview_json" in details and "secretbinary" not in str(details)
    assert len(call(client, x, "list_compute_assets", limit=1)["items"]) == 1


def test_p11_draft(client, services):
    c = client
    enable(c)
    x = issue(c, allow_draft_write=True)
    kw = dict(idempotency_key="draft", operations=OPS)
    d = call(c, x, CREATE, **kw)
    assert call(c, x, CREATE, **kw) == d
    call(c, x, CREATE, True, idempotency_key="draft", operations=[dict(OPS[0], title="不同")])
    call(c, x, CREATE, True, idempotency_key="delete", operations=[dict(action="archive")])
    ok(revoke(c, x["client"]))
    with services.sessions() as s:
        row = s.get(db.ChangeSet, d["changeset_id"])
        assert row.status == "draft" and row.publication_root_id is None
        assert row.root_id == "ext-mcp:" + x["client"]["id"]
        assert not s.scalar(select(db.PublishReceipt))
    assert ok(c.get("/api/changesets/" + d["changeset_id"]))["external_source_label"] == "测试端"
    assert "测试端" in str(ok(c.get("/api/changesets/page")))
    old = services.knowledge.create_draft("old", OPS)
    assert old["external_source_label"] is None
    services.knowledge.grant_direct("old")
    assert services.knowledge.publish(old["id"], idempotency_key="old")["document_ids"]


def test_p12_notes(scenario):
    c, svc, b, chat, node, sid, _ = scenario
    enable(c)
    x = issue(c, allow_draft_write=True)
    tid = b.split("/")[-1]

    def note(k, err=False, kind="ruled_out"):
        return call(
            c,
            x,
            NOTE,
            err,
            idempotency_key=k,
            task_id=tid,
            node_id=node,
            note_kind=kind,
            content="不可重试",
        )

    rev = note("one")
    assert rev == note("one")
    assert note("two", kind="conclusion") != rev
    context = call(c, x, "get_research_context", task_id=tid)
    assert "不可重试" in str(context)
    with svc.sessions.begin() as s:
        old = s.get(db.ResearchRevision, rev["revision_id"])
        assert old.actor == "external_mcp" and old.origin == "external_mcp_note"
        branch = old.branch_id
        s.get(db.ResearchTask, tid).status = "paused"
    note("paused", True)
    with svc.sessions.begin() as s:
        s.get(db.ResearchTask, tid).status = "open"
        s.get(db.ResearchBranch, branch).archived_at = db.utcnow()
    note("archived", True)
    with svc.sessions.begin() as s:
        br = s.get(db.ResearchBranch, branch)
        br.archived_at = None
        s.add(
            db.ResearchDelivery(
                id="pending",
                branch_id=branch,
                source_revision_id=br.head_revision_id,
                submit_run_id="old",
                content={"title": "测试交付", "evidence_ids": []},
            )
        )
        s.flush()
        br.pending_delivery_id = "pending"
    note("pending", True)
    with svc.sessions.begin() as s:
        s.get(db.ResearchBranch, branch).pending_delivery_id = None
        s.flush()
        s.delete(s.get(db.ResearchDelivery, "pending"))
    lock(c, b, sid)
    from test_research_experiments import action

    action(c, b, propose(svc, chat, sid)["id"], "approve")
    assert note("locked", True)["error_code"] == "experiment_premise_locked"
    ok(revoke(c, x["client"]))
    with svc.sessions() as s:
        assert "测试端" in s.get(db.ResearchRevision, rev["revision_id"]).reason


def test_p13_submit(scenario):
    c, svc, b, _, _, sid, sent = scenario
    enable(c)
    x = issue(c, allow_experiment_submit=True)
    lock(c, b, sid)
    data = submit(b, sid)
    v = call(c, x, SUBMIT, **data)
    assert call(c, x, SUBMIT, **data) == v and sent == [v["attempt_id"]]
    assert v["status"] == "approved"
    ok(revoke(c, x["client"]))
    with svc.sessions() as s:
        row = s.get(E, sent[0])
        assert row.code_source == "pg_inline" and row.coding_agent_label == "测试端"
        assert row.propose_run_id == "mcp:" + x["client"]["id"].replace("-", "")
        assert row.helper_files[0]["path"] == "lib/mod.py" and row.queue_pool == "cpu_lite"
    assert audit(c)[0]["client_label"] == "测试端"


def test_p14_approval(scenario):
    c, svc, b, _, _, sid, sent = scenario
    enable(c)
    x = issue(c, allow_experiment_submit=True, require_experiment_approval=True)
    data = submit(b, sid)
    call(c, x, SUBMIT, True, **data)
    lock(c, b, sid)
    for helpers in [
        [dict(path=p, content=src)]
        for p, src in [("x.py", "import verifier"), ("../x.py", "pass"), ("json.py", "pass")]
    ] + [
        [dict(path=f"f{i}.py", content="pass") for i in range(65)],
        [dict(path=f"x{i}.txt", content="x" * 510000) for i in range(9)],
    ]:
        call(c, x, SUBMIT, True, **dict(data, helper_files=helpers))
    with svc.sessions.begin() as s:
        s.get(S, sid).auto_loop_config = {"enabled": True}
    assert call(c, x, SUBMIT, True, **data)["error_code"] == "experiment_busy"
    with svc.sessions.begin() as s:
        s.get(S, sid).auto_loop_config = {}
    with connect(c, pair(c)) as ws:
        ok(start(c, b, sid, role="candidate"))
        assert ws.receive_json()["type"] == "workspace.prepare"
        assert call(c, x, SUBMIT, True, **data)["error_code"] == "experiment_busy"
    assert call(c, x, SUBMIT, **data)["status"] == "awaiting_approval" and not sent


@pytest.mark.parametrize("deleted", [True, False])
def test_p15_archive(scenario, tmp_path, monkeypatch, deleted):
    from knowledgeops_agent.app.lifecycle.installed_content import _registered

    c, svc, b, chat, _, sid, _ = scenario
    lock(c, b, sid)
    eid = propose(svc, chat, sid)["id"]
    task = b.split("/")[-1]
    monkeypatch.setattr(logs.rt, "EXCHANGE", tmp_path / "logs")
    folder = logs.rt.EXCHANGE / eid / "logs"
    folder.mkdir(parents=True)
    (folder / "stage1.log").write_bytes(b"abc" + b"z" * (2 << 20))
    (folder / "stage2.log").write_bytes(b"second")

    def read(stage):
        return logs.read(svc, task, eid, stage, 1, 2)

    with svc.sessions.begin() as s:
        row = s.get(E, eid)
        row.status = "completed"
        owner = row.propose_run_id
    aid = svc.jobs.save_artifact(owner, "experiment_log", "legacy")
    with svc.sessions.begin() as s:
        s.get(E, eid).receipt = {
            "logs": {"stage1": aid, "stage2": dict(artifact_id=aid, truncated=True)}
        }
    assert read("stage1")["text"] == read("stage2")["text"] == "eg"
    assert read("stage2")["truncated"]
    with svc.sessions.begin() as s:
        s.get(S, sid).runner_kind = "provisioner-v1"
        if deleted:
            s.get(db.Run, owner).user_deleted_at = db.utcnow()
        else:
            owner = "mcp:" + uuid4().hex
            s.get(E, eid).propose_run_id = owner
    _, refs = logs.archive(svc.jobs, owner, eid, runner_result())
    assert set(refs) == {"stage1", "stage2"}
    assert refs["stage1"]["bytes"] == 2 << 20 and refs["stage1"]["truncated"]
    with svc.sessions.begin() as s:
        s.get(E, eid).receipt = {"logs": refs}
    with svc.sessions() as s:
        for k, v in refs.items():
            key = f"research/experiments/{sid}/runs/{eid}/logs/{k}.log"
            assert v["storage_key"] == key and _registered(
                s, s.info["file_store"].root, "research_experiment_asset", key
            )
    assert read("stage1")["text"] == "bc" and read("stage2")["text"] == "ec"
    with svc.sessions.begin() as s:
        s.get(E, eid).receipt = {"logs": {"stage1": refs["stage2"]}}
    with pytest.raises(ValueError):
        read("stage1")


def test_p15_refuse_directory_link(tmp_path, monkeypatch):
    monkeypatch.setattr(logs.rt, "EXCHANGE", tmp_path / "exchange")
    folder = logs.rt.EXCHANGE / uuid4().hex
    folder.mkdir(parents=True)
    (tmp_path / "stage1.log").write_bytes(b"unrelated")
    (folder / "logs").symlink_to(tmp_path, target_is_directory=True)
    with pytest.raises((OSError, ValueError)):
        logs._chunk(folder / "logs" / "stage1.log")


def test_p15_log_failure_preserves_metrics(client, services, tmp_path, monkeypatch):
    import test_multi_runtime as mr

    from knowledgeops_agent.research import heavy

    mr.enable(services, monkeypatch, tmp_path)
    _, chat, b, node = mr.setup_branch(client, services, tmp_path)
    sid = mr.series(services, chat, node, "gpu-pytorch")
    lock(client, b, sid)
    eid = propose(services, chat, sid)["id"]
    mr.action(client, b, eid, "approve")
    with services.sessions.begin() as s:
        s.get(E, eid).propose_run_id = "mcp:" + uuid4().hex

    def unavailable(*args, session=None):
        assert session is not None and session.in_transaction()
        raise OSError("simulated disk error")

    monkeypatch.setattr(heavy, "execute", lambda *a, **kw: runner_result())
    monkeypatch.setattr(logs, "archive", unavailable)
    mr.exp.execute(services.jobs, eid, None)
    with services.sessions() as s:
        row = s.get(E, eid)
        assert row.status == "completed" and row.metrics["primary_value"] == 1
        assert row.receipt["log_error"] == "日志归档失败。"


@pytest.mark.parametrize("real", [True, False])
def test_p16_limits(services, real):
    from fastapi.testclient import TestClient

    from knowledgeops_agent.app.application import create_app

    if real:
        services.runtime_redis = redis.Redis.from_url(os.environ["TEST_REDIS_URL"])
    with TestClient(create_app(services=services, publish_jobs=False)) as c:
        enable(c, default_read_rpm=10, default_write_rpm=1)
        x = issue(c, allow_draft_write=True)
        r = c.post(ROOT + "/clients", json=dict(access_token="do-not-echo"))
        assert r.status_code == 422 and "do-not-echo" not in r.text
        for body in (b"x" * (5242881), iter([b"x" * 3000000, b"x" * 3000000])):
            assert c.post(URL, headers=headers(x), content=body).status_code == 413
        for _ in range(10):
            assert len(names(c, x)) == 15
        r = request(c, x, "tools/list")
        assert r.status_code == 429 and int(r.headers["retry-after"]) > 0
        call(c, x, CREATE, idempotency_key="first", operations=OPS)
        assert request(c, x, "tools/call", dict(name=CREATE, arguments={})).status_code == 429
        assert audit(c, only_abnormal=True)[0]["reason_code"] == "rate_limited"
        assert names(c, issue(c, "另一个"))
        if real:
            assert list(services.runtime_redis.scan_iter("*ext_mcp:*"))


def test_p17_audit(client, services):
    c = client
    enable(c, audit_max_entries=100, default_read_rpm=600)
    x = issue(c)
    for _ in range(101):
        call(c, x, "list_research_tasks")
    call(c, x, CREATE, True, idempotency_key="private", operations=OPS)
    rows = audit(c, client_id=x["client"]["id"], mode="desktop", only_abnormal=True)
    assert len(rows) == 1 and rows[0]["outcome"] == "blocked"
    page = ok(c.get(ROOT + "/audit?limit=2"))
    assert page["next_cursor"] and audit(c, cursor=page["next_cursor"])[0]["id"] != rows[0]["id"]
    with services.sessions() as s:
        raw = s.execute(text("select * from external_mcp_audit_logs")).all()
        assert (
            len(raw) == 100
            and "正文绝不进审计" not in str(raw)
            and x["access_token"] not in str(raw)
        )
    assert ok(c.post(ROOT + "/audit/clear", json={"operation_id": "clear"})) == {
        "deleted_count": 100
    }
    assert not audit(c)


def test_p18_forward(monkeypatch):
    import io
    from http.server import BaseHTTPRequestHandler, HTTPServer
    from threading import Thread

    from rw_bridge import cli

    seen = []
    token = "rwm_" + os.urandom(32).hex()
    monkeypatch.setenv("RW_MCP_TOKEN", token)

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self):
            seen.append((self.path, self.headers["Authorization"]))
            self.rfile.read(int(self.headers["Content-Length"]))
            self.send_response(200)
            self.end_headers()
            self.wfile.write(b'{"jsonrpc":"2.0","id":1,"result":{}}')

    with HTTPServer(("127.0.0.1", 0), Handler) as server:
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            monkeypatch.setattr(
                sys, "argv", ["rw-bridge", "mcp", "--url", f"http://127.0.0.1:{server.server_port}"]
            )
            monkeypatch.setattr(
                sys,
                "stdin",
                io.TextIOWrapper(io.BytesIO(b'{"jsonrpc":"2.0","id":1,"method":"ping"}\n')),
            )
            out = io.StringIO()
            monkeypatch.setattr(sys, "stdout", out)
            try:
                cli.main()
            except SystemExit as e:
                assert e.code == 0
            assert seen == [(URL, "Bearer " + token)] and json.loads(out.getvalue())["id"] == 1
        finally:
            server.shutdown()
            thread.join()
    for args in [["--url", "http://example.org"], ["--token", "bad"]]:
        monkeypatch.setattr(sys, "argv", ["rw-bridge", "mcp", *args])
        with pytest.raises((ValueError, SystemExit)):
            cli.main()


def test_p19_hostile(scenario):
    c, svc, b, _, _, sid, _ = scenario
    enable(c)
    x = issue(c, allow_draft_write=True, allow_experiment_submit=True)
    lock(c, b, sid)
    call(
        c,
        x,
        SUBMIT,
        True,
        **dict(submit(b, sid), helper_files=[dict(path="aa/bb/../../x.py", content="pass")]),
    )
    for invalid in ["\0", {"broken": [[False]]}]:
        call(c, x, CREATE, True, idempotency_key="k", operations=[dict(OPS[0], body=invalid)])
        call(c, x, "read_knowledge_document", True, document_id=invalid)
        call(c, x, SUBMIT, True, **dict(submit(b, sid), experiment_script=invalid))
    r = c.post(
        URL,
        headers={**headers(x), "Content-Type": "application/json"},
        content=json.dumps(
            dict(
                jsonrpc="2.0",
                method="tools/call",
                id=9,
                params=dict(
                    name=CREATE,
                    arguments=dict(idempotency_key="k", operations=[dict(OPS[0], body="\ud800")]),
                ),
            )
        ),
    )
    assert r.status_code in (400, 422) or r.json()["result"]["isError"]
    v = call(
        c,
        x,
        CREATE,
        idempotency_key="long",
        operations=[dict(OPS[0], body="|中文|测试|\n" * 12000)],
    )
    receipt = svc.knowledge.publish(
        v["changeset_id"], idempotency_key="review", user_approval=True, expected_revision=1
    )
    assert call(c, x, "read_knowledge_document", document_id=receipt["document_ids"][0])["has_more"]


def test_p20_contract(client):
    schema = client.app.openapi()
    routes = [
        method
        for path, ops in schema["paths"].items()
        if path.startswith(ROOT + "/")
        for method in ops.values()
    ]
    assert len(routes) == 7
    assert all(
        "$ref" in next(iter(m["responses"].values()))["content"]["application/json"]["schema"]
        for m in routes
    )
    assert set(enable(client)) == set(
        "enabled default_read_rpm default_write_rpm audit_retention_days audit_max_entries revision updated_at".split()
    )
    x = issue(client)
    assert set(x) == {"client", "snippets", "access_token"} and set(x["client"]) == VIEW
    assert set(x["snippets"]) == {"agy_cli", "codex_cli", "mcp_config_json", "bridge_stdio_json"}
    if not x["snippets"]["agy_cli"].startswith("agy mcp add --header "):
        pytest.fail("agy 选项须在服务名称之前", pytrace=False)
    assert call(client, x, "list_runtime_profiles")["profiles"]
    overview = ok(client.get(ROOT + "/overview"))
    assert set(overview) == {"feature_enabled", "settings", "clients", "endpoint_url", "stats_24h"}
    assert set(overview["stats_24h"]) == {"total_calls", "blocked_calls", "active_clients"}
    assert overview["endpoint_url"].endswith(URL) and set(overview["clients"][0]) == VIEW
    assert set(ok(client.get(ROOT + "/audit"))) == {"items", "next_cursor"}
    assert set(audit(client)[0]) == set(
        "id mode client_id client_label delegation_id tool_name target_summary outcome reason_code duration_ms request_id created_at".split()
    )


# Round 1：对照真实清单、指标和回执，验证外部用户最终可见的结果。
@pytest.mark.parametrize("status", ["locked", "archived"])
@pytest.mark.parametrize(
    "method", ["search_knowledge", "read_source_material", "read_knowledge_document"]
)
def test_r1_a01_hidden_library(scenario, status, method):
    c, svc, b, _, _, sid, _ = scenario
    enable(c)
    x = issue(c)
    src, _, doc = publish_article(svc.knowledge, svc.sources)
    assert call(c, x, "search_knowledge", query=doc["title"])["items"]
    lock(c, b, sid)
    with svc.sessions.begin() as s:
        row = s.get(S, sid)
        row.status = status
        row.input_manifest = [
            dict(
                name="truth.txt",
                kind="source_body" if status == "locked" else "source_original",
                ref_id=src["id"],
                visibility="verifier_only",
            ),
            dict(
                name="labels.txt",
                kind="knowledge_body",
                ref_id=doc["id"],
                visibility="verifier_only",
            ),
        ]
    if method == "search_knowledge":
        for term in [doc["title"], src["title"]]:
            hits = call(c, x, method, query=term)
            assert doc["id"] not in str(hits) and src["id"] not in str(hits)
    else:
        args = (
            {"source_id": src["id"]}
            if method == "read_source_material"
            else {"document_id": doc["id"]}
        )
        assert call(c, x, method, True, **args)["error_code"] == "permission_denied"


@pytest.mark.parametrize("check", ["shared", "private"])
def test_r1_a02_storage_bind(scenario, check):
    from knowledgeops_agent.assets import storage
    from knowledgeops_agent.research.contracts import ExperimentAssetMountInput as Mount

    c, svc, b, chat, _, sid, _ = scenario
    enable(c)
    x = issue(c)
    lock(c, b, sid)
    eid = propose(svc, chat, sid)["id"]
    public = ok(upload(c, b"common", "common.csv"))["id"]
    private = ok(upload(c, b"targets", "held-out.csv"))["id"]
    with svc.sessions.begin() as s:
        sr = s.get(S, sid)
        storage.bind(
            s,
            sr,
            [
                Mount(asset_id=public, alias="samples"),
                Mount(asset_id=private, alias="targets", visibility="verifier_only"),
            ],
        )
        a = s.get(db.ComputeAsset, private)
        snapshot = a.name
        a.name = "renamed-hidden"
        secrets = [snapshot, a.name, a.storage_relpath, a.content_sha256]
        row = s.get(E, eid)
        owner = row.propose_run_id
        row.metrics = {"notes": secrets}
        expected = sr.asset_mounts[0]
    if check == "shared":
        [item] = call(c, x, "get_experiment_series", series_id=sid)["asset_mounts"]
        for key in ("asset_name_snapshot", "asset_category", "storage_kind"):
            assert item.get(key) == expected[key]
    else:
        aid = svc.jobs.save_artifact(owner, "experiment_log", "\n".join(secrets))
        with svc.sessions.begin() as s:
            s.get(E, eid).receipt = {"logs": {"stage2": aid}}
        for method in ("read_experiment_logs", "get_experiment_run"):
            data = call(c, x, method, attempt_id=eid)
            assert all(secret not in str(data) for secret in secrets)


@pytest.mark.parametrize("view", ["series", "script", "stage1", "stage2", "all"])
def test_r1_a03_project_by_origin(scenario, view):
    from knowledgeops_agent.research import experiment_assets

    c, svc, b, chat, _, sid, _ = scenario
    enable(c)
    x = issue(c)
    common = "import json\nfrom pathlib import Path\n"
    verifier = (
        common
        + """primary_metric = 'public_score'
primary_value = json.loads(Path('work/value.json').read_text())['value']
secret = 'holdout_X9'
Path('out/metrics.json').write_text(json.dumps({primary_metric: primary_value, 'elapsed_ms': 12}))
"""
    )
    with svc.sessions.begin() as s:
        sr = s.get(S, sid)
        sr.verifier_key, sr.verifier_sha256 = experiment_assets.put_script(s, sid, verifier)
        sr.metric_spec = dict(
            primary_metric="public_score",
            direction="maximize",
            seed=1,
            constraints=[dict(metric="elapsed_ms", op="<=", value=15)],
        )
    lock(c, b, sid)
    candidate = common + "Path('work/value.json').write_text(json.dumps({'value': 7}))\n"
    eid = propose(svc, chat, sid, script=candidate)["id"]
    with svc.sessions.begin() as s:
        row = s.get(E, eid)
        owner = row.propose_run_id
        row.status = "completed"
        row.verdict = "keep"
        row.metrics = {
            "primary_value": 7,
            "values": {"public_score": 7, "elapsed_ms": 12},
            "note": "failed on holdout_X9 in fold 3",
        }
        s.get(S, sid).baseline_experiment_id = eid
    stage1 = (
        "Traceback (most recent call last):\n  from pathlib import Path\nValueError: my failure\n"
        "expected format described by verifier.py\n"
    )
    stage2 = (
        "safe start\nbad holdout_X9 at index 2\njudge/labels.tsv\n"
        'Traceback (most recent call last):\n  File "score.py", line 7\n'
        "    secret_line()\nRuntimeError: leaked_final\n"
    )
    refs = {
        k: svc.jobs.save_artifact(owner, "experiment_log", v)
        for k, v in [
            ("stage1", stage1 + "path=judge_input/hidden.csv\nverifier_only protected\n"),
            ("stage2", stage2),
        ]
    }
    with svc.sessions.begin() as s:
        s.get(E, eid).receipt = {"logs": refs}
    if view == "series":
        data = call(c, x, "get_experiment_series", series_id=sid)
        assert data["metric_spec"]["primary_metric"] == "public_score"
        metrics = data["best_summary"]["metrics"]
        assert metrics["primary_value"] == 7 and metrics["values"] == {
            "public_score": 7,
            "elapsed_ms": 12,
        }
        assert "holdout_X9" not in str(data)
    elif view == "script":
        assert (
            call(c, x, "get_experiment_run", attempt_id=eid, include_script=True)[
                "experiment_script"
            ]
            == candidate
        )
        other = propose(svc, chat, sid, call="diff", script=common + "print('changed')\n")
        diff = call(c, x, "get_experiment_run", attempt_id=other["id"], diff_against=eid)
        assert (
            "from pathlib import Path" in diff["unified_diff"] and "+print(" in diff["unified_diff"]
        )
    else:

        def page(offset=0, limit=32768):
            return call(
                c,
                x,
                "read_experiment_logs",
                attempt_id=eid,
                stage=view,
                offset=offset,
                limit_bytes=limit,
            )

        raw = page()["text"]
        if view != "stage2":
            assert raw.startswith(stage1)
            assert "hidden.csv" not in raw and "verifier_only" not in raw
        if view != "stage1":
            assert "safe start" in raw
            for word in ("holdout_X9", "judge/", "secret_line", "score.py", "leaked_final"):
                assert word not in raw
        head = page(limit=19)
        assert head["text"] + page(head["next_offset"])["text"] == raw


def test_r1_a11_request_id(client):
    enable(client)
    x = issue(client)
    r = request(client, x, "tools/call", dict(name="list_research_tasks", arguments={}))
    assert audit(client)[0]["request_id"] == r.headers["X-Request-Id"]


@pytest.mark.parametrize("check", ["proxy", "token", "initialize"])
def test_r1_a12_direct_forward(monkeypatch, check):
    import io
    from http.server import BaseHTTPRequestHandler, HTTPServer
    from threading import Thread

    from rw_bridge.forward import forward

    seen = []

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self):
            seen.append(self.path)
            self.rfile.read(int(self.headers["Content-Length"]))
            self.send_response(200)
            self.end_headers()
            self.wfile.write(b'{"jsonrpc":"2.0","id":77,"result":{}}')

    with HTTPServer(("127.0.0.1", 0), Handler) as server:
        url = f"http://127.0.0.1:{server.server_port}"
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            monkeypatch.setenv("RW_MCP_TOKEN", "rwm_" + os.urandom(32).hex())
            monkeypatch.setenv("http_proxy", url)
            monkeypatch.setenv("no_proxy", "unrelated.invalid")
            monkeypatch.setattr(
                sys,
                "stdin",
                io.TextIOWrapper(io.BytesIO(b'{"jsonrpc":"2.0","id":77,"method":"initialize"}\n')),
            )
            out = io.StringIO()
            monkeypatch.setattr(sys, "stdout", out)
            forward(url)
            if check == "proxy":
                assert seen == [URL]
            elif check == "token":
                if "RW_MCP_TOKEN" in os.environ:
                    pytest.fail("转发后环境中仍有令牌")
            else:
                [reply] = out.getvalue().splitlines()
                assert json.loads(reply)["id"] == 77
        finally:
            server.shutdown()
            thread.join()


def test_r1_a13_null_http(client):
    enable(client)
    x = issue(client)
    for value in [[], "", 0, False]:
        assert (
            request(
                client, x, "tools/call", dict(name="list_research_tasks", arguments=value)
            ).status_code
            == 422
        )
    assert not result(client, x, "tools/call", dict(name="list_research_tasks", arguments=None))[
        "isError"
    ]


def test_r1_a13_null_ws(scenario):
    c, svc, b, chat, _, sid, _ = scenario
    lock(c, b, sid)
    eid = propose(svc, chat, sid)["id"]
    with svc.sessions.begin() as s:
        owner = s.get(E, eid).propose_run_id
    aid = svc.jobs.save_artifact(owner, "experiment_log", '"' * 23000)
    with svc.sessions.begin() as s:
        row = s.get(E, eid)
        row.status = "completed"
        row.receipt = {"logs": {"stage1": aid}}
    with connect(c, pair(c)) as ws:
        did = ok(start(c, b, sid, role="candidate"))["delegation"]["id"]
        f = ws.receive_json()
        ctl(
            ws,
            did,
            "workspace.prepared",
            ok=True,
            head_commit_sha=f["base_commit_sha"],
            workspace_path_hint="test",
        )
        for answer in [dict(protocolVersion=1), dict(sessionId=did)]:
            rpc(ws, did, id=ws.receive_json()["payload"]["id"], result=answer)
        assert ws.receive_json()["payload"]["method"] == "session/prompt"
        for args in ([], "", None):
            ctl(
                ws,
                did,
                "mcp.call",
                request_id=uuid4().hex,
                tool_name="list_runtime_profiles",
                arguments=args,
            )
            assert ws.receive_json()["ok"] == (args is None)
        ctl(
            ws,
            did,
            "mcp.call",
            request_id=uuid4().hex,
            tool_name="read_experiment_logs",
            arguments={"stage": "stage1", "attempt_id": eid},
        )
        frame = ws.receive_text()
        assert len(frame.encode()) <= 65536
        reply = json.loads(frame)
        assert reply["ok"]
        body = json.loads(reply["text"])
        assert body["truncated"] and 0 < body["next_offset"] == len(body["text"]) < 23000


@pytest.mark.parametrize("malformed", [False, True])
async def test_r1_a13_null_stdio(malformed):
    from rw_bridge.acp_runner import McpPipe

    async def read(name, args):
        return {"is_error": False, "text": json.dumps(args)}

    pipe = McpPipe(None, read, [dict(name="lookup")])
    server = pipe.server()
    try:
        proc = await asyncio.create_subprocess_exec(
            server["command"],
            *server["args"],
            env={i["name"]: i["value"] for i in server["env"]},
            stdin=-1,
            stdout=-1,
            stderr=-1,
        )
        payload = b"bad json\n" if malformed else b""
        payload += b'{"method":"tools/call","params":{"name":"lookup","arguments":null},"id":3}\n'
        out, _ = await asyncio.wait_for(proc.communicate(payload), 8)
        assert proc.returncode == 0 and json.loads(out)["result"]["content"][0]["text"] == "{}"
    finally:
        pipe.close()


def test_r1_b11_lease_until_receipt(client, services, tmp_path, monkeypatch):
    from concurrent.futures import ThreadPoolExecutor
    from datetime import timedelta

    import test_multi_runtime as mr

    from knowledgeops_agent.app.lifecycle.installed_content import collect_installations
    from knowledgeops_agent.app.runs.control import lock_control
    from knowledgeops_agent.research import heavy

    mr.enable(services, monkeypatch, tmp_path)
    _, chat, b, node = mr.setup_branch(client, services, tmp_path)
    sid = mr.series(services, chat, node, "gpu-pytorch")
    lock(client, b, sid)
    eid = propose(services, chat, sid)["id"]
    mr.action(client, b, eid, "approve")
    with services.sessions.begin() as s:
        s.get(E, eid).propose_run_id = "mcp:" + uuid4().hex
        root = s.info["file_store"].root

    def execute(*args):
        folder = logs.rt.EXCHANGE / eid / "logs"
        folder.mkdir(parents=True, exist_ok=True)
        (folder / "stage1.log").write_bytes(b"candidate")
        (folder / "stage2.log").write_bytes(b"judge")
        return runner_result()

    def sweep():
        with services.sessions.begin() as s:
            lock_control(s)
            return collect_installations(s, root, now=db.utcnow() + timedelta(days=2))

    publish = mr.exp.assets.publish
    window = []

    def collect_before_publish(*args):
        assert (root / f"research/experiments/{sid}/runs/{eid}/logs/stage1.log").exists()
        with ThreadPoolExecutor(max_workers=1) as pool:
            window.append(pool.submit(sweep).result(timeout=5))
        return publish(*args)

    monkeypatch.setattr(heavy, "execute", execute)
    monkeypatch.setattr(mr.exp.assets, "publish", collect_before_publish)
    mr.exp.execute(services.jobs, eid, None)
    assert window[0]["busy"] and not window[0]["removed"]
    assert not sweep()["busy"]
    assert logs.read(services, b.split("/")[-1], eid, "all", 0, 100)["text"] == "candidatejudge"


@pytest.mark.parametrize("reason", ["busy", "paused", "parent", "mount", "runtime", "pending"])
def test_r1_b12_no_orphan(scenario, reason):
    c, svc, b, chat, _, sid, sent = scenario
    enable(c)
    x = issue(c, allow_experiment_submit=True)
    lock(c, b, sid)
    args = submit(b, sid)
    if reason == "pending":
        propose(svc, chat, sid)
    with svc.sessions.begin() as s:
        sr = s.get(S, sid)
        if reason == "busy":
            sr.auto_loop_config = {"enabled": True}
        if reason == "paused":
            s.get(db.ResearchTask, args["task_id"]).status = "paused"
        if reason == "parent":
            args["parent_experiment_id"] = str(uuid4())
        if reason == "mount":
            sr.asset_mounts = [{"asset_id": str(uuid4())}]
        if reason == "runtime":
            sr.runtime_profile = "gpu-pytorch"
        root = s.info["file_store"].root
    before = set(root.rglob("*"))
    error = call(c, x, SUBMIT, True, **args)
    if reason in {"pending", "busy"}:
        assert error["error_code"] == "experiment_busy"
    assert not sent and set(root.rglob("*")) == before


def test_r1_b13_deleted_draft(client, services):
    enable(client)
    x = issue(client, allow_draft_write=True)
    args = dict(idempotency_key="gone", operations=OPS)
    prior = call(client, x, CREATE, **args)
    services.knowledge.delete_review(prior["changeset_id"])
    reply = call(client, x, CREATE, True, **args)
    assert reply["error_code"] == "draft_deleted" and "idempotency_key" in reply["message"]


@pytest.mark.parametrize("name", [NOTE, SUBMIT])
def test_r1_p2_blank(scenario, name):
    c, _, b, _, node, sid, _ = scenario
    enable(c)
    x = issue(c, allow_experiment_submit=True, allow_draft_write=True)
    lock(c, b, sid)
    args = (
        dict(submit(b, sid), hypothesis_delta=" \n\t")
        if name == SUBMIT
        else dict(
            idempotency_key="blank",
            task_id=b.split("/")[-1],
            node_id=node,
            note_kind="conclusion",
            content=" \n\t",
        )
    )
    assert call(c, x, name, True, **args)["error_code"] == "invalid_arguments"


def test_r1_p2_namespace(services):
    from fastapi.testclient import TestClient

    from knowledgeops_agent.app.application import create_app
    from knowledgeops_agent.persistence.redis import database_namespace

    services.settings.rate_limit_enabled = False
    services.runtime_redis = redis.Redis.from_url(os.environ["TEST_REDIS_URL"])
    with TestClient(create_app(services=services, publish_jobs=False)) as c:
        enable(c)
        x = issue(c)
        names(c, x)
        key = (
            database_namespace(services.engine)
            + ":ratelimit:ext_mcp:"
            + x["client"]["id"]
            + ":read"
        )
        assert services.runtime_redis.zcard(key) == 1


def test_r1_p2_prune_skip_locked(client, services):
    from datetime import timedelta

    from knowledgeops_agent.external_mcp.service import Log, prune, settings

    enable(client)
    x = issue(client)
    for _ in range(2):
        call(client, x, "list_research_tasks")
    with services.sessions.begin() as s:
        s.query(Log).update({Log.created_at: db.utcnow() - timedelta(days=60)})
    with services.sessions.begin() as first:
        oldest = first.scalar(select(Log).order_by(Log.id).limit(1).with_for_update())
        with services.sessions.begin() as second:
            second.execute(text("SET LOCAL lock_timeout='500ms'"))
            prune(second, settings(second))
            assert list(second.scalars(select(Log.id))) == [oldest.id]
    with services.sessions.begin() as s:
        prune(s, settings(s))
        assert not s.scalar(select(Log.id))


def test_r1_p2_ws_budget():
    from knowledgeops_agent.coding_bridge.socket import mcp_result
    from knowledgeops_agent.external_mcp.anti_cheat import bounded

    data = dict(body='"' * 23000, offset=0, next_offset=23000, has_more=False)
    reply = bounded(data, delegated=True)
    frame = mcp_result(str(uuid4()), uuid4().hex, dict(text=reply, is_error=False))
    assert frame["ok"] and len(json.dumps(frame, ensure_ascii=False).encode()) <= 65536
    part = json.loads(frame["text"])
    assert part["truncated"] and part["next_offset"] == len(part["body"]) > 0


@pytest.fixture
def r2_exchange(scenario):
    from knowledgeops_agent.assets import storage
    from knowledgeops_agent.research import experiment_assets
    from knowledgeops_agent.research.contracts import ExperimentAssetMountInput as Mount

    c, svc, b, chat, node, sid, _ = scenario
    enable(c)
    x = issue(c, allow_draft_write=True)
    private = ok(upload(c, b"truth", "held-out.tsv"))["id"]
    verifier = """from pathlib import Path
result = Path('work/value.json')
manifest = Path('input/manifest.json')
sample = 'examples.csv'
secret = 'holdout_X9'
if not result.exists():
    raise ValueError('missing ' + str(result))
"""
    with svc.sessions.begin() as s:
        sr = s.get(S, sid)
        sr.verifier_key, sr.verifier_sha256 = experiment_assets.put_script(s, sid, verifier)
        sr.goal = "输出 work/value.json"
        sr.design_plan = dict(sr.design_plan, baseline_plan="按 input/manifest.json 对齐输入")
        storage.bind(s, sr, [Mount(asset_id=private, alias="truth", visibility="verifier_only")])
        asset = s.get(db.ComputeAsset, private)
        filename = asset.storage_relpath.rsplit("/", 1)[-1]
        assert asset.storage_kind == "file" and filename != asset.name
    lock(c, b, sid)
    call(
        c,
        x,
        NOTE,
        task_id=b.split("/")[-1],
        node_id=node,
        note_kind="ruled_out",
        content="不要覆盖 work/value.json",
        idempotency_key="r2-note",
    )
    eid = propose(svc, chat, sid)["id"]
    with svc.sessions.begin() as s:
        sr = s.get(S, sid)
        sr.input_manifest = [dict(name="examples.csv", visibility="shared", kind="inline_text")]
        owner = s.get(E, eid).propose_run_id
    return c, svc, x, sid, eid, owner, filename


def test_r2_series_exchange(r2_exchange):
    c, _, x, sid, *_ = r2_exchange
    data = call(c, x, "get_experiment_series", series_id=sid)
    assert data["goal"] == "输出 work/value.json"
    assert data["design_plan"]["baseline_plan"] == "按 input/manifest.json 对齐输入"
    assert data["ruled_out"] == "不要覆盖 work/value.json"


def test_r2_public_context(r2_exchange):
    from knowledgeops_agent.external_mcp.anti_cheat import project

    _, svc, _, sid, _, _, filename = r2_exchange
    exchange = "按 input/manifest.json 写入 work/value.json"
    fields = dict(
        title=exchange,
        brief={"goal": exchange, "private": "judge/labels.tsv"},
        research_rules_md=exchange,
        handoff_md=exchange,
        nodes=[dict(ruled_out=exchange, conclusion="judge_input/private.tsv")],
        design_plan={"baseline_plan": filename},
        goal="verifier_only",
        ruled_out="judge/labels.tsv",
        metrics={"note": "failed on holdout_X9"},
    )
    with svc.sessions() as s:
        data = project(s, s.get(S, sid), fields)
    assert data["title"] == data["research_rules_md"] == data["handoff_md"] == exchange
    assert data["brief"] == {"goal": exchange, "private": "[已隐藏]"}
    assert data["nodes"] == [dict(ruled_out=exchange, conclusion="[已隐藏]")]
    assert data["design_plan"]["baseline_plan"] == data["goal"] == data["ruled_out"] == "[已隐藏]"
    assert data["metrics"]["note"] == "[已隐藏]"


@pytest.mark.parametrize("case", ["public", "private"])
def test_r2_stage2_exchange(r2_exchange, case):
    c, svc, x, _, eid, owner, filename = r2_exchange
    public = ["missing work/value.json", "missing input/manifest.json", "missing examples.csv"]
    private = [
        "judge/labels.tsv",
        "bad holdout_X9 in row",
        f"failed opening {filename}",
        "missing work/value.json with holdout_X9",
        'Traceback (most recent call last):\n  File "score.py", line 7\nRuntimeError: detail',
    ]
    lines = public if case == "public" else private
    aid = svc.jobs.save_artifact(owner, "experiment_log", "\n".join(lines) + "\n")
    with svc.sessions.begin() as s:
        s.get(E, eid).receipt = {"logs": {"stage2": aid}}
    result = call(c, x, "read_experiment_logs", attempt_id=eid, stage="stage2")
    assert result["text"].splitlines() == (
        public if case == "public" else ["[已隐藏]"] * len(private)
    )


@pytest.mark.parametrize(
    "spec",
    [
        {},
        {"primary_metric": "score", "constraints": None},
        {"constraints": [{}, {"metric": "latency"}]},
    ],
)
def test_r2_partial_metrics(spec):
    from types import SimpleNamespace

    from knowledgeops_agent.external_mcp.anti_cheat import _metrics

    names = _metrics(SimpleNamespace(metric_spec=spec))
    assert names == ({"score"} if "primary_metric" in spec else {"latency"} if spec else set())
