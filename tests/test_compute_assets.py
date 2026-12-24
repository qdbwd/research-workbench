"""EXEC-48：真实 API、临时 PG schema 与本地离线传输。"""

import hashlib
import io
import json
import os
import stat
import tarfile
import threading
import time
import zipfile
from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from uuid import uuid4

import httpx
import pytest
from alembic import command
from alembic.config import Config
from alembic.script import ScriptDirectory
from reportlab.pdfgen.canvas import Canvas
from sqlalchemy import inspect, text
from sqlalchemy.orm import Session
from test_api_worker import client as api_client
from test_api_worker import services as api_services
from test_exec41_access import browser
from test_exec41_access import buckets as redis_buckets

from knowledgeops_agent.persistence import models as db
from knowledgeops_agent.sources import web

client, services, buckets = api_client, api_services, redis_buckets
A = "/api/compute-assets"
U = A + "/uploads"
D = "/api/downloads"
M = 1024**2
sha = "e" * 40


def ok(r):
    assert r.is_success, r.text
    return r.json()


def error(r, status, code):
    assert r.status_code == status and r.json()["code"] == code, r.text
    return r.json()


def test_a01_roundtrip(_test_database_admin):
    _, engine = _test_database_admin
    cfg = Config("alembic.ini")
    assert ScriptDirectory.from_config(cfg).get_current_head() == "0079"
    schema = "vault_" + uuid4().hex
    with engine.connect() as c, c.begin() as tx:
        c.execute(text(f'CREATE SCHEMA "{schema}"'))
        c.execute(text(f'SET LOCAL search_path TO "{schema}"'))
        cfg.attributes["connection"] = c
        command.upgrade(cfg, "0076")
        with Session(c) as s:
            s.add(db.Conversation(id="original", title="保留会话"))
            s.commit()
        before = set(inspect(c).get_table_names())
        for step in range(2):
            command.upgrade(cfg, "0077")
            assert set(inspect(c).get_table_names()) - before == {
                "compute_assets",
                "external_download_jobs",
                "external_download_settings",
                "asset_upload_sessions",
            }
            assert c.execute(
                text(
                    "select id,jsonb_array_length(allowed_domains),auto_approve_max_bytes,vault_quota_bytes,revision from external_download_settings"
                )
            ).all() == [(1, 7, 0, 50 * 1024**3, 1)]
            assert (
                c.scalar(text("select title from conversations where id='original'")) == "保留会话"
            )
            if not step:
                command.downgrade(cfg, "0076")
                assert set(inspect(c).get_table_names()) == before
        tx.rollback()


@pytest.fixture(autouse=True)
def isolate(monkeypatch, tmp_path):
    monkeypatch.setenv("COMPUTE_ASSETS_ROOT", str(tmp_path / "vault"))
    monkeypatch.setenv("EXTERNAL_DOWNLOADS_ENABLED", "false")


def start(c, n=4, filename="demo.bin"):
    return c.post(
        U, json=dict(filename=filename, name="试验", category="dataset", expected_bytes=n)
    )


def put(c, key, index, data):
    return c.put(
        f"{U}/{key}/chunks/{index}",
        content=data,
        headers={"content-type": "application/octet-stream"},
    )


def upload(c, data=b"demo", name="demo.bin"):
    key = ok(start(c, len(data), name))["upload_id"]
    ok(put(c, key, 0, data))
    return c.post(f"{U}/{key}/complete", json={})


def test_a02_atomic_nofollow(client, tmp_path, monkeypatch):
    root = tmp_path / "vault"
    calls = []
    real = os.fsync

    def sync(fd):
        calls.append(stat.S_ISDIR(os.fstat(fd).st_mode))
        real(fd)

    monkeypatch.setattr(os, "fsync", sync)
    item = ok(upload(client))
    h = hashlib.sha256(b"demo").hexdigest()
    assert (root / f"blobs/{h[:2]}/{h}/demo.bin").read_bytes() == b"demo"
    assert item["content_sha256"] == h and set(calls) == {True, False}
    h2 = hashlib.sha256(b"other").hexdigest()
    (root / "blobs" / h2[:2]).symlink_to(tmp_path)
    assert upload(client, b"other").status_code == 422
    assert not (tmp_path / h2).exists()


def test_a03_chunks(services, buckets, tmp_path):
    r, prefix = buckets
    with browser(
        services, auth_enabled=False, rate_limit_enabled=True, rate_limit_write_per_minute=30
    ) as c:
        data = b"x" * (11 * M)
        info = ok(start(c, len(data)))
        assert info["chunk_size"] == 8 * M and info["total_chunks"] == 2
        key = info["upload_id"]
        ok(put(c, key, 1, data[8 * M :]))
        error(c.post(f"{U}/{key}/complete", json={}), 409, "incomplete_chunks")
        assert ok(put(c, key, 0, data[: 8 * M]))["received_bytes"] == len(data)
        out = ok(
            c.post(
                f"{U}/{key}/complete", json={"expected_sha256": hashlib.sha256(data).hexdigest()}
            )
        )
        assert out["byte_size"] == len(data)
        key = ok(start(c))["upload_id"]
        for _ in range(34):
            assert ok(put(c, key, 0, b"demo"))["received_bytes"] == 4
        assert int(r.get(prefix + "asset_chunk:203.0.113.7")) == 36
        assert list(tmp_path.rglob("*.part"))
        ok(c.delete(U + "/" + key))
        assert not list(tmp_path.rglob("*.part"))
        error(start(c, 4 * 1024**3 + 1), 413, "upload_too_large")
        ok(c.patch(D + "/settings", json=dict(expected_revision=1, vault_quota_bytes=100 * M)))
        error(start(c, 90 * M), 409, "quota_exceeded")


def test_a04_real_samples(client):
    import pyarrow as pa
    import pyarrow.parquet as pq

    data = '列,值\n"引""号","中文\n换行"\n' + "2,3\n" * 9
    sample = ok(upload(client, data.encode(), "test.csv"))["preview_json"]
    assert len(sample["rows"]) == 5 and sample["rows"][0] == ['引"号', "中文\n换行"]
    buf = io.BytesIO()
    pq.write_table(
        pa.table({"id": list(range(12)), "列": [None, "中文"] * 6}), buf, row_group_size=3
    )
    sample = ok(upload(client, buf.getvalue(), "d.parquet"))["preview_json"]
    assert sample["columns"] == ["id", "列"] and sample["row_count"] == 12
    assert len(sample["rows"]) == 5 and sample["rows"][0] == [0, None]
    lines = b'{"id":1,"labels":["a","b"]}\n' * 8
    sample = ok(upload(client, lines, "data.jsonl"))["preview_json"]
    assert sample == {"columns": ["id", "labels"], "rows": [json.loads(lines.splitlines()[0])] * 5}
    for name in ("../../evil.txt", "link", "bomb"):
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w") as z:
            info = zipfile.ZipInfo(name)
            if name == "link":
                info.external_attr = 0o120777 << 16
            z.writestr(
                info, b"x" * (2 * M if name == "bomb" else 2), compress_type=zipfile.ZIP_DEFLATED
            )
        error(upload(client, buf.getvalue(), "bad.zip"), 422, "unsafe_archive")
    sample = ok(upload(client, tar_data("./data/a.csv", root=True), "sample.tar.gz"))[
        "preview_json"
    ]
    assert sample["files"] == [{"path": "data/a.csv", "size": 4}]


def request(name="test.bin", **kw):
    return (
        dict(
            target_domain="compute_asset",
            asset_category="dataset",
            provider="direct_url",
            uri="https://huggingface.co/" + name,
            display_name=name,
        )
        | kw
    )


@pytest.fixture
def wire(services, monkeypatch):
    # 仅替换外部 DNS 和 socket，仍走生产的域名/IP/重定向策略。
    services.settings = services.settings.model_copy(update={"external_downloads_enabled": True})
    monkeypatch.setattr(
        web,
        "resolve_addresses",
        lambda host, port: ["93.184.216.34"] if not host[0].isdigit() else [host],
    )

    def respond(self, req):
        assert req.url.host == "93.184.216.34" and req.extensions["sni_hostname"]
        return wire_state["handler"](req)

    wire_state = {
        "handler": lambda req: httpx.Response(
            200, headers={"Content-Length": "4"}, stream=httpx.ByteStream(b"demo")
        )
    }
    monkeypatch.setattr(httpx.HTTPTransport, "handle_request", respond)
    return wire_state


def finish(c, services, job):
    services.downloads.execute(job["id"])
    return next(j for j in ok(c.get(D))["items"] if j["id"] == job["id"])


@pytest.mark.parametrize("fmt", ["txt", "pdf"])
def test_a05_source(client, services, fmt, monkeypatch):
    services.settings = services.settings.model_copy(update={"external_downloads_enabled": True})
    buf = io.BytesIO()
    pdf = Canvas(buf)
    pdf.drawString(80, 700, "orbitproof offline document")
    pdf.save()
    data = buf.getvalue() if fmt == "pdf" else b"orbitproof text"

    class Server(BaseHTTPRequestHandler):
        def do_HEAD(self):
            self.send_response(200)
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()

        def do_GET(self):
            self.do_HEAD()
            self.wfile.write(data)

    with ThreadingHTTPServer(("127.0.0.1", 0), Server) as server:
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            monkeypatch.setattr(web, "resolve_addresses", lambda *_: ["93.184.216.34"])
            real = httpx.HTTPTransport.handle_request

            def local(self, req):
                assert req.url.host == "93.184.216.34"
                req.url = req.url.copy_with(
                    host="127.0.0.1", scheme="http", port=server.server_port
                )
                return real(self, req)

            monkeypatch.setattr(httpx.HTTPTransport, "handle_request", local)
            body = request("demo." + fmt, target_domain="reading_source", asset_category=None)
            job = finish(client, services, ok(client.post(D, json=body)))
            assert job["status"] == "completed", job
            assert services.sources.get_source(job["result_source_id"])["status"] == "ready"
            assert services.sources.search("orbitproof")
            assert ok(client.get(A))["total"] == 0
        finally:
            server.shutdown()


@pytest.mark.parametrize("provider", ["huggingface", "modelscope"])
def test_a06_hubs(client, services, wire, provider, tmp_path):
    urls = []

    def reply(req):
        assert req.headers["host"] == (
            "hf-mirror.com" if provider == "huggingface" else "www.modelscope.cn"
        )
        urls.append(str(req.url))
        if "/api/models/" in req.url.path:
            return httpx.Response(
                200,
                json={
                    "id": "org/name",
                    "sha": sha,
                    "siblings": [{"rfilename": p, "size": 4} for p in names],
                },
            )
        if "/repo/files" in req.url.path:
            return httpx.Response(
                200,
                json={
                    "Code": 200,
                    "Data": {
                        "Revision": sha,
                        "Files": [{"Path": p, "Size": 4, "Type": "blob"} for p in names],
                    },
                },
            )
        assert sha in str(req.url) and "skip" not in str(req.url)
        return httpx.Response(200, stream=httpx.ByteStream(b"demo"))

    names = ["data/a.bin", "b.bin", "skip.md"]
    wire["handler"] = reply
    ok(
        client.patch(
            D + "/settings", json={"expected_revision": 1, "hf_mirror_url": "https://hf-mirror.com"}
        )
    )
    body = request(
        provider=provider,
        uri="org/name",
        revision="main",
        asset_category="model",
        allow_patterns=["*.bin"],
    )
    job = services.downloads.create(body, agent=True)
    assert job["status"] == "awaiting_approval" and job["estimated_bytes"] == 8
    assert len(job["preflight_json"]["files"]) == 2 and job["revision"] == sha
    ok(client.post(f"{D}/{job['id']}/approve", json={}))
    job = finish(client, services, job)
    item = ok(client.get(A + "/" + job["result_asset_id"]))
    assert (
        item["storage_kind"] == "bundle"
        and item["file_count"] == 2
        and item["preview_json"]["files"]
    )
    root = tmp_path / "vault"
    manifest = (root / item["manifest_relpath"]).read_bytes()
    assert hashlib.sha256(manifest).hexdigest() == item["content_sha256"]
    assert len(json.loads(manifest)) == 2
    assert (root / item["storage_relpath"] / "data/a.bin").read_bytes() == b"demo"
    assert len(urls) == 3


def test_a07_approval(client, services, wire):
    assert ok(client.post(D, json=request()))["status"] == "queued"
    job = services.downloads.create(request("a"), agent=True)
    assert job["status"] == "awaiting_approval"
    url = f"{D}/{job['id']}/reject"
    assert ok(client.post(url, json={"reason": "暂缓"}))["rejection_reason"] == "暂缓"
    settings = dict(expected_revision=1, auto_approve_max_bytes=100 * M)
    ok(client.patch(D + "/settings", json=settings))
    error(client.patch(D + "/settings", json=settings), 409, "revision_conflict")
    assert services.downloads.create(request("b"), agent=True)["status"] == "queued"
    for n in (None, 101 * M):
        wire["handler"] = lambda req, n=n: httpx.Response(
            200, headers={"Content-Length": str(n)} if n else {}, stream=httpx.ByteStream(b"")
        )
        assert (
            services.downloads.create(request(str(n)), agent=True)["status"] == "awaiting_approval"
        )
    with services.sessions() as s:
        assert not s.scalar(text("select count(*) from runs"))


def test_a08_ssrf_limit(client, services, wire, tmp_path):
    for host in ["127.0.0.1", "169.254.169.254", "evil-huggingface.co"]:
        assert client.post(D, json=request(uri=f"https://{host}/x")).status_code == 403
    wire["handler"] = lambda req: httpx.Response(302, headers={"Location": "http://127.0.0.1"})
    assert client.post(D, json=request()).status_code == 403
    ok(client.patch(D + "/settings", json=dict(expected_revision=1, vault_quota_bytes=100 * M)))
    upload_id = ok(start(client, 100 * M - 1))["upload_id"]
    wire["handler"] = lambda req: httpx.Response(200, stream=httpx.ByteStream(b"xx"))
    job = ok(client.post(D, json=request()))
    assert job["estimated_bytes"] is None
    assert finish(client, services, job)["error_code"] == "quota_exceeded"
    assert list((tmp_path / "vault" / ".tmp").iterdir()) == [
        tmp_path / "vault" / ".tmp" / (upload_id + ".part")
    ]
    ok(client.delete(U + "/" + upload_id))
    assert not list(tmp_path.rglob("*.part"))


def test_a09_concurrent(client, services, wire):
    ok(client.patch(D + "/settings", json=dict(expected_revision=1, vault_quota_bytes=100 * M)))
    wire["handler"] = lambda req: httpx.Response(200, headers={"Content-Length": str(60 * M)})
    with ThreadPoolExecutor(2) as pool:
        responses = list(pool.map(lambda n: client.post(D, json=request(str(n))), range(2)))
    assert sum(r.is_success for r in responses) == 1
    error(next(r for r in responses if not r.is_success), 409, "quota_exceeded")
    wire["handler"] = lambda req: httpx.Response(
        200, headers={"Content-Length": "4"}, stream=httpx.ByteStream(b"demo")
    )
    job = finish(client, services, ok(client.post(D, json=request())))
    assert (
        error(client.post(D, json=request()), 409, "asset_already_exists")["existing_asset_id"]
        == job["result_asset_id"]
    )


def test_a10_evict_restore(client, services, wire, tmp_path):
    j = finish(client, services, ok(client.post(D, json=request())))
    path = A + "/" + j["result_asset_id"]
    item = ok(client.get(path))
    file = tmp_path / "vault" / item["storage_relpath"]
    services.assets.active_usage_checkers.append(lambda s, i: [{"name": "busy"}])
    error(client.post(path + "/evict", json={}), 409, "asset_in_use")
    assert file.exists()
    services.assets.active_usage_checkers.clear()
    assert ok(client.post(path + "/evict", json={}))["freed_bytes"] == 4
    assert not file.exists() and ok(client.get(A))["quota"]["used_bytes"] == 0
    finish(client, services, ok(client.post(path + "/redownload", json={})))
    assert file.exists() and ok(client.get(path))["status"] == "ready"
    local = ok(upload(client))
    error(
        client.post(A + "/" + local["id"] + "/redownload", json={}), 409, "asset_not_redownloadable"
    )


def test_a11_history(client, services, tmp_path):
    first = ok(upload(client))
    path = tmp_path / "vault" / first["storage_relpath"]
    second = ok(upload(client))
    assert ok(client.delete(A + "/" + first["id"]))["mode"] == "hard"
    assert client.get(A + "/" + first["id"] + "/summary").status_code == 404
    unique = ok(upload(client, b"unique"))
    assert ok(client.delete(A + "/" + unique["id"]))["freed_bytes"] == 6
    assert not (tmp_path / "vault" / unique["storage_relpath"]).exists()
    assert path.exists()
    services.assets.history_reference_counters.append(lambda s, i: 3)
    url = A + "/" + second["id"]
    assert error(client.delete(url), 409, "asset_has_history_references")["reference_count"] == 3
    assert ok(client.delete(url + "?confirm_with_references=true"))["mode"] == "tombstone"
    assert not path.exists() and client.get(url).status_code == 404
    assert ok(client.get(A))["total"] == 0
    assert ok(client.get(url + "/summary"))["status"] == "deleted"


def test_a12_cancel_recover(client, services, wire, tmp_path):
    wire["handler"] = lambda req: httpx.Response(200, headers={"Content-Length": str(65536 * 200)})
    job = ok(client.post(D, json=request()))
    j = job["id"]
    started = threading.Event()

    class Slow(httpx.SyncByteStream):
        def __iter__(self):
            started.set()
            for _ in range(200):
                time.sleep(0.03)
                yield b"x" * 65536

    wire["handler"] = lambda req: httpx.Response(200, stream=Slow())
    # 已知长度给另一笔恢复任务预留配额。
    with ThreadPoolExecutor(1) as pool:
        fut = pool.submit(services.downloads.execute, j)
        assert started.wait(3)
        assert ok(client.post(f"{D}/{j}/cancel"))["status"] == "cancelled"
        fut.result(3)
    assert not list(tmp_path.rglob("*.part"))
    ok(client.post(f"{D}/{j}/retry", json={}))
    wire["handler"] = lambda req: httpx.Response(200, headers={"Content-Length": "4"})
    ok(client.post(D, json=request("x")))
    with services.sessions.begin() as s:
        s.execute(
            text(
                "update external_download_jobs set status=case when id=:id then 'downloading' else 'verifying' end"
            ),
            {"id": j},
        )
    services.downloads.recover()
    assert [x["error_code"] for x in ok(client.get(D))["items"]] == ["worker_restarted"] * 2
    wire["handler"] = lambda req: httpx.Response(200, stream=httpx.ByteStream(b"demo"))
    resumed = next(x for x in ok(client.get(D))["items"] if x["id"] != j)
    j = resumed["id"]
    done = finish(client, services, ok(client.post(f"{D}/{j}/retry", json={})))
    assert done["status"] == "completed"
    ok(client.delete(f"{D}/{j}"))
    assert ok(client.get(A + "/" + done["result_asset_id"]))["status"] == "ready"


def test_a13_auth(client, services):
    error(client.post(D, json=request()), 403, "downloads_disabled")
    with browser(services, hf_token="private-hf", modelscope_token="private-ms") as c:
        paths = c.app.openapi()["paths"]
        for path, methods in paths.items():
            if path.startswith((A, D)):
                for method in methods:
                    assert (
                        c.request(
                            method, path.replace("{id}", "x").replace("{index}", "0")
                        ).status_code
                        == 401
                    )
        assert "private-" not in str(services.settings)
        assert {"private-ms", "private-hf"} <= set(services.settings.asset_secrets())


def test_a14_research_only():
    from knowledgeops_agent.harness.tools.catalog import STATIC_TOOLS

    tools = [
        t
        for t in STATIC_TOOLS
        if t.name in {"request_external_download", "list_compute_assets", "inspect_compute_asset"}
    ]
    assert len(tools) == 3 and all(t.condition == "research" and t.main_only for t in tools)


def test_a12_pool_shutdown(client, services, wire, tmp_path):
    from knowledgeops_agent.app.runs import worker

    started = threading.Event()

    class Slow(httpx.SyncByteStream):
        def __iter__(self):
            started.set()
            for _ in range(150):
                time.sleep(0.05)
                yield b"x" * 65536

    wire["handler"] = lambda req: httpx.Response(200, stream=Slow())
    ok(client.post(D, json=request()))
    stop = threading.Event()
    assert hasattr(worker, "download_pool")
    with worker.download_pool(services, stop, lambda: None):
        assert started.wait(3)
        begin = time.monotonic()
        stop.set()
    assert time.monotonic() - begin < 3
    assert ok(client.get(D))["items"][0]["error_code"] == "worker_restarted"
    assert not list(tmp_path.rglob("*.part"))


def test_a12_expiry_and_gc(client, services, tmp_path):
    key = ok(start(client))["upload_id"]
    root = tmp_path / "vault"
    with services.sessions.begin() as s:
        s.execute(text("update asset_upload_sessions set expires_at=now() - interval '1 second'"))
    orphan = root / "blobs" / "ab" / ("ab" * 32) / "gone"
    orphan.parent.mkdir(parents=True)
    orphan.write_bytes(b"demo")
    assert services.lifecycle.compute_assets.maintain(db.utcnow()) == 1
    assert not orphan.exists() and not list(root.rglob("*.part"))
    error(put(client, key, 0, b"demo"), 409, "upload_not_active")
    assert ok(client.get(A))["quota"]["reserved_bytes"] == 0


def test_a08_range_retry(client, services, wire):
    class Truncated(httpx.SyncByteStream):
        def __iter__(self):
            yield b"a" * 65536
            raise httpx.ReadError("broken")

    def reply(req):
        if req.method == "HEAD":
            return httpx.Response(200, headers={"Content-Length": "65537"})
        if "range" in req.headers:
            assert req.headers["range"] == "bytes=65536-" and req.headers["if-range"] == '"v1"'
            return httpx.Response(
                206,
                headers={"ETag": '"v1"', "Content-Range": "bytes 65536-65536/65537"},
                stream=httpx.ByteStream(b"b"),
            )
        return httpx.Response(200, headers={"ETag": '"v1"'}, stream=Truncated())

    wire["handler"] = reply
    job = finish(client, services, ok(client.post(D, json=request())))
    assert job["status"] == "completed", job
    assert (
        ok(client.get(A))["items"][0]["content_sha256"]
        == hashlib.sha256(b"a" * 65536 + b"b").hexdigest()
    )


def test_a02_corrupt_existing_file_not_reused(client, tmp_path):
    data = ok(upload(client))
    path = tmp_path / "vault" / data["storage_relpath"]
    path.write_bytes(b"oops")
    error(upload(client), 409, "content_conflict")
    assert ok(client.get(A))["total"] == 1


def test_a03_limits_and_replay(client):
    key = ok(start(client, 8 * M))["upload_id"]
    error(put(client, key, 0, b"x" * (8 * M + 1)), 413, "chunk_too_large")
    error(put(client, key, 0, b"bad"), 422, "invalid_chunk_size")
    ok(client.delete(U + "/" + key))
    key = ok(start(client))["upload_id"]
    ok(put(client, key, 0, b"demo"))
    error(put(client, key, 0, b"diff"), 409, "chunk_conflict")
    error(
        client.post(f"{U}/{key}/complete", json={"expected_sha256": "0" * 64}),
        422,
        "checksum_mismatch",
    )
    assert ok(client.get(A))["quota"]["reserved_bytes"] == 0
    asset = ok(upload(client))
    url = A + "/" + asset["id"]
    assert ok(client.patch(url, json={"name": "新名字", "tags": ["样本"]}))["name"] == "新名字"
    assert ok(client.get(A + "?q=新名"))["total"] == 1
    evict = client.post(url + "/evict", json={"operation_id": "evict1"})
    assert ok(evict) == ok(client.post(url + "/evict", json={"operation_id": "evict1"}))


def test_a07_real_research_tool(client, services, wire):
    from test_research_execution import create_task, focus_runtime, submit

    from knowledgeops_agent.assets.tools import (
        inspect_compute_asset,
        list_compute_assets,
        request_external_download,
    )
    from knowledgeops_agent.harness.tools.catalog import feature_tool_ids

    tools = {
        "builtin:request_external_download",
        "builtin:list_compute_assets",
        "builtin:inspect_compute_asset",
    }
    assert tools <= set(feature_tool_ids(["core", "research"]))
    assert tools.isdisjoint(feature_tool_ids(["core"]))
    chat, _ = create_task(client)
    run = submit(client, chat)
    assert services.jobs.claim("focus-worker", run_id=run["id"], generation=run["generation"])
    runtime = focus_runtime(services, run, "first")
    job = request_external_download.func(runtime=runtime, **request())
    assert job["status"] == "awaiting_approval"
    assert request_external_download.func(runtime=runtime, **request()) == job
    assert services.jobs.get_run(run["id"])["status"] == "running"
    assert ok(client.get(D))["pending_approval_count"] == 1
    path = D + "/" + job["id"] + "/approve"
    approval = ok(client.post(path, json={"operation_id": "approve1"}))
    assert approval == ok(client.post(path, json={"operation_id": "approve1"}))
    assert approval["conversation_id"] == chat
    done = finish(client, services, job)
    runtime.tool_call_id = "second"
    assert (
        request_external_download.func(runtime=runtime, **request())["asset_id"]
        == done["result_asset_id"]
    )
    assert list_compute_assets.func(runtime=runtime)["total"] == 1
    assert (
        inspect_compute_asset.func(runtime=runtime, asset_id=done["result_asset_id"])["byte_size"]
        == 4
    )


def test_a08_redirect_rebind_and_token_scope(client, services, wire, monkeypatch):
    from pydantic import SecretStr

    services.settings.hf_token = SecretStr("private-hf-token")
    seen = []

    def relay(req):
        seen.append((req.headers["host"], req.headers.get("authorization")))
        if len(seen) == 1:
            return httpx.Response(302, headers={"Location": "https://cdn-lfs.hf.co/files"})
        return httpx.Response(
            200,
            json={"id": "org/name", "sha": sha, "siblings": [{"rfilename": "demo.bin", "size": 4}]},
        )

    wire["handler"] = relay
    body = request(uri="org/name", provider="huggingface", asset_category="model")
    monkeypatch.setenv("HF_ENDPOINT", "https://huggingface.co")
    job = ok(client.post(D, json=body))
    assert seen == [("huggingface.co", "Bearer private-hf-token"), ("cdn-lfs.hf.co", None)]
    assert "private-hf-token" not in json.dumps(job)
    monkeypatch.setattr(web, "resolve_addresses", lambda *_: ["10.0.0.1", "93.184.216.34"])
    assert finish(client, services, job)["error_code"] == "domain_not_allowed"
    assert len(seen) == 2
    assert client.post(D, json=request()).status_code == 403


def test_a12_progress_and_remote_cancel(client, services, buckets, wire, tmp_path):
    from knowledgeops_agent.assets.jobs import DownloadJobService

    r, _ = buckets
    worker = DownloadJobService(services)
    ready = threading.Event()

    class Slow(httpx.SyncByteStream):
        def __iter__(self):
            for _ in range(80):
                time.sleep(0.03)
                yield b"x" * 65536
                ready.set()

    wire["handler"] = lambda req: httpx.Response(200, stream=Slow())
    job = ok(client.post(D, json=request()))
    key = worker.progress.prefix + job["id"] + ":1"
    with ThreadPoolExecutor(1) as pool:
        future = pool.submit(worker.execute, job["id"])
        assert ready.wait(4)
        time.sleep(0.4)
        assert 0 < r.ttl(key) <= 300 and r.type(key) == b"hash"
        assert ok(client.get(D))["items"][0]["downloaded_bytes"] > 0
        ok(client.post(D + "/" + job["id"] + "/cancel"))
        future.result(2)
    assert not r.exists(key) and not list((tmp_path / "vault" / ".tmp").iterdir())
    assert ok(client.get(D))["items"][0]["status"] == "cancelled"


def test_a13_gateway_and_readiness(services, client):
    from pydantic import SecretStr

    from knowledgeops_agent.core.config import create_gateway

    engine = services.engine
    with engine.connect() as connection:
        schema = connection.scalar(text("select current_schema()"))
    assert engine.url.database == "knowledgeops_test" and schema.startswith("test_")
    settings = services.settings.model_copy(
        update={
            "accounting_database_url": engine.url.update_query_dict(
                {"options": "-csearch_path=" + schema}
            ).render_as_string(hide_password=False),
            "hf_token": SecretStr("fake-hf"),
            "modelscope_token": SecretStr("fake-ms"),
        }
    )
    gateway = create_gateway(settings)
    try:
        assert gateway._redact({"error": "fake-hf fake-ms"}) == {"error": "[REDACTED] [REDACTED]"}
    finally:
        gateway.ledger.engine.dispose()
    services.settings.accounting_database_url = ""
    ok(upload(client))
    response = ok(client.get("/api/readiness"))
    assert set(response) == {"status", "checked_at", "layers", "compute_assets", "cached", "runtimes"}
    assert set(response["runtimes"]) == {
        "provisioner_enabled", "provisioner_ok", "stale", "ready_profile_ids", "gpu_available",
        "gpu_name", "free_vram_mib", "total_vram_mib", "tei_active", "low_vram_warning",
        "active_gpu_jobs", "queued_gpu_jobs",
    }
    ready = response["compute_assets"]
    assert set(ready) == {
        "ok",
        "exists",
        "writable",
        "used_bytes",
        "reserved_bytes",
        "available_bytes",
        "vault_quota_bytes",
        "active_count",
        "pending_approval_count",
    }
    assert ready["used_bytes"] == 4 and ready["writable"] and ready["active_count"] == 0


def test_a05_source_install_outside_pg(client, services, wire, monkeypatch):
    from sqlalchemy import event

    connections = set()
    event.listen(services.engine, "checkout", lambda _, record, proxy: connections.add(record))
    event.listen(services.engine, "checkin", lambda _, record: connections.discard(record))
    job = ok(
        client.post(
            D, json=request("test.txt", target_domain="reading_source", asset_category=None)
        )
    )
    real = os.fsync
    occupied = []

    def observe(fd):
        if connections:
            occupied.append(fd)
        real(fd)

    monkeypatch.setattr(os, "fsync", observe)
    done = finish(client, services, job)
    assert done["status"] == "completed"
    assert occupied == []


def test_a06_bundle_rejects_extra_files(client, services, wire, tmp_path):
    def respond(req):
        if "/api/models/" in req.url.path:
            return httpx.Response(
                200,
                json={"id": "org/one", "sha": sha, "siblings": [{"rfilename": "a.bin", "size": 4}]},
            )
        return httpx.Response(200, stream=httpx.ByteStream(b"demo"))

    wire["handler"] = respond
    body = request(uri="org/one", asset_category="model", provider="huggingface")
    first = finish(client, services, ok(client.post(D, json=body)))
    item = ok(client.get(A + "/" + first["result_asset_id"]))
    path = tmp_path / "vault" / item["storage_relpath"]
    (path / "extra").write_text("unexpected")
    second = finish(client, services, ok(client.post(D, json=body | {"uri": "org/two"})))
    assert second["error_code"] == "content_conflict"


def test_r1_p11_expiry_during_hash(client, services, monkeypatch, tmp_path):
    from knowledgeops_agent.assets import uploads

    key = ok(start(client))["upload_id"]
    ok(put(client, key, 0, b"demo"))
    digest = uploads.digest
    entered, resume = threading.Event(), threading.Event()

    def pause(part):
        entered.set()
        assert resume.wait(6)
        return digest(part)

    monkeypatch.setattr(uploads, "digest", pause)
    with ThreadPoolExecutor(1) as pool:
        future = pool.submit(services.uploads.complete, key, None)
        try:
            assert entered.wait(3)
            with services.sessions.begin() as s:
                s.execute(
                    text("update asset_upload_sessions set expires_at=now() - interval '1 second'")
                )
            error(client.delete(f"{U}/{key}"), 409, "upload_not_active")
            services.assets.maintain(db.utcnow())
            assert (tmp_path / "vault/.tmp" / (key + ".part")).exists()
            assert ok(client.get(A))["quota"]["reserved_bytes"] == 4
        finally:
            resume.set()
        assert future.result(3)["byte_size"] == 4


def test_r1_p11_sweep_locked_orphan(client, services, tmp_path):
    key = ok(start(client))["upload_id"]
    vault = services.assets.vault
    with vault.part(key), vault.access(lock=True) as root:
        vault.sweep(root, set(), set())
        assert (tmp_path / "vault/.tmp" / (key + ".part")).exists()


@pytest.mark.parametrize("method", ["maintain", "missing", "cancel"])
def test_r1_p11_crashed_complete(client, services, method):
    key = ok(start(client))["upload_id"]
    with services.sessions.begin() as s:
        s.get(db.AssetUploadSession, key).status = "completing"
    if method == "missing":
        services.assets.vault.discard(key)
    if method == "cancel":
        ok(client.delete(f"{U}/{key}"))
    else:
        services.assets.maintain(db.utcnow())
    with services.sessions() as s:
        assert s.get(db.AssetUploadSession, key).status == "cancelled"
    assert ok(client.get(A))["quota"]["reserved_bytes"] == 0


@pytest.mark.parametrize("missing", [True, False])
def test_r1_p11_before_publish(client, services, monkeypatch, tmp_path, missing):
    from knowledgeops_agent.assets import uploads

    key = ok(start(client))["upload_id"]
    ok(put(client, key, 0, b"demo"))
    digest = uploads.digest

    def withdraw(part):
        if missing:
            services.assets.vault.discard(key)
        else:
            with services.sessions.begin() as s:
                s.get(db.AssetUploadSession, key).status = "cancelled"
        return digest(part)

    monkeypatch.setattr(uploads, "digest", withdraw)
    error(client.post(f"{U}/{key}/complete"), 409, "upload_not_active")
    assert not list(tmp_path.rglob("demo.bin"))
    assert ok(client.get(A))["quota"]["reserved_bytes"] == 0


@pytest.mark.parametrize("bundle", [False, True])
def test_r1_p12_published_modes(client, services, wire, bundle):
    root = services.assets.vault.root
    if bundle:
        reply = wire["handler"]
        wire["handler"] = lambda req: (
            httpx.Response(
                200,
                json={
                    "id": "org/name",
                    "sha": sha,
                    "siblings": [{"rfilename": "data/a.bin", "size": 4}],
                },
            )
            if "/api/models/" in req.url.path
            else reply(req)
        )
        body = request(uri="org/name", provider="huggingface", asset_category="model")
        job = finish(client, services, ok(client.post(D, json=body)))
        item = ok(client.get(A + "/" + job["result_asset_id"]))
        paths = [root / item["storage_relpath"] / "data/a.bin", root / item["manifest_relpath"]]
    else:
        key = ok(start(client))["upload_id"]
        assert stat.S_IMODE((root / ".tmp").stat().st_mode) == 0o700
        assert stat.S_IMODE((root / ".tmp" / (key + ".part")).stat().st_mode) == 0o600
        ok(put(client, key, 0, b"demo"))
        item = ok(client.post(f"{U}/{key}/complete"))
        paths = [root / item["storage_relpath"]]
    for path in paths:
        assert stat.S_IMODE(path.stat().st_mode) in (0o444, 0o644)
        for directory in path.parents:
            assert stat.S_IMODE(directory.stat().st_mode) == 0o755
            if directory == root:
                break
    ok(client.delete(A + "/" + item["id"]))
    assert not any(path.exists() for path in paths)


def test_r1_p13_timeouts(client, wire):
    seen = []
    reply = wire["handler"]

    def inspect_timeout(req):
        seen.append(req.extensions["timeout"])
        return reply(req)

    wire["handler"] = inspect_timeout
    ok(client.post(D, json=request()))
    assert seen == [dict(connect=10, read=30, write=10, pool=10)]


@pytest.mark.parametrize("signal", ["stop", "local", "remote"])
def test_r1_p13_stalled_socket(client, services, wire, signal):
    from knowledgeops_agent.assets.jobs import DownloadJobService

    key = ok(client.post(D, json=request()))["id"]
    entered, closed, stop = threading.Event(), threading.Event(), threading.Event()

    class Stalled(httpx.SyncByteStream):
        def __iter__(self):
            entered.set()
            closed.wait(6)
            yield b"demo"

        def close(self):
            closed.set()

    wire["handler"] = lambda req: httpx.Response(200, stream=Stalled())
    worker = DownloadJobService(services) if signal == "remote" else services.downloads
    with ThreadPoolExecutor(1) as pool:
        future = pool.submit(worker.execute, key, stop)
        try:
            assert entered.wait(3)
            begin = time.monotonic()
            if signal == "stop":
                stop.set()
            else:
                ok(client.post(f"{D}/{key}/cancel"))
            assert closed.wait(2.5), "blocked read was not closed"
            future.result(1)
            assert time.monotonic() - begin < 2.8
        finally:
            closed.set()
    job = ok(client.get(D))["items"][0]
    if signal == "stop":
        assert job["error_code"] == "worker_restarted"
    else:
        assert job["status"] == "cancelled"
    assert ok(client.get(A))["total"] == 0


def test_r1_p13_shutdown_during_registration(services, monkeypatch):
    from knowledgeops_agent.app.runs import worker

    launched, joined, stop = threading.Event(), threading.Event(), threading.Event()

    class DelayedRegistration(threading.Thread):
        def start(self):
            super().start()
            if self.name == "asset-download":
                launched.set()
                assert stop.wait(3)
                time.sleep(1.2)  # 比调度线程的 join 超时稍长，停机快照必须包含已启动线程。

        def join(self, timeout=None):
            super().join(timeout)
            if self.name == "asset-download":
                joined.set()

    monkeypatch.setattr(worker, "Thread", DelayedRegistration)
    monkeypatch.setattr(services.downloads, "queued", lambda limit: ["demo"])
    monkeypatch.setattr(services.downloads, "execute", lambda key, event: event.wait(3))
    with worker.download_pool(services, stop, lambda: None):
        assert launched.wait(3)
    assert joined.is_set()


def tar_data(name, data=b"demo", *, root=False, kind=tarfile.REGTYPE):
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w:gz", format=tarfile.GNU_FORMAT) as tar:
        if root:
            entry = tarfile.TarInfo("./")
            entry.type = tarfile.DIRTYPE
            tar.addfile(entry)
        entry = tarfile.TarInfo(name)
        entry.type = kind
        entry.size = len(data) if entry.isfile() else 0
        tar.addfile(entry, io.BytesIO(data))
    return buf.getvalue()


@pytest.mark.parametrize("name", [".env", "...", "  ", " data", "data "])
def test_r1_p14_upload_paths(client, name):
    error(start(client, filename=name), 422, "unsafe_path")


@pytest.mark.parametrize(
    "name", ["./../escape", "/absolute", "././a", "a/./b", "a/.secret", "a/   /b", "a/.../b"]
)
def test_r1_p14_tar_paths(client, name):
    error(upload(client, tar_data(name), "bad.tgz"), 422, "unsafe_archive")


@pytest.mark.parametrize("kind", [tarfile.SYMTYPE, tarfile.LNKTYPE, tarfile.CHRTYPE])
def test_r1_p14_tar_special(client, kind):
    error(upload(client, tar_data("./file", kind=kind), "bad.tgz"), 422, "unsafe_archive")


def test_r1_p14_hub_metadata():
    from knowledgeops_agent.assets.downloaders import subset

    assert subset([(".gitattributes", 10), ("data/a", 4)], [], sha)[1] == [
        {"path": "data/a", "size": 4}
    ]


@pytest.mark.parametrize("state", ["missing", "symlink", "readonly", "writable"])
def test_r1_p15_readiness(client, services, state, tmp_path):
    services.settings.accounting_database_url = ""
    root = services.assets.vault.root
    if state == "symlink":
        root.symlink_to(tmp_path)
    elif state != "missing":
        root.mkdir(exist_ok=True)
        if state == "readonly":
            root.chmod(0o555)
    try:
        probe = ok(client.get("/api/readiness"))["compute_assets"]
        assert probe["ok"] is probe["writable"] is (state == "writable")
        assert services.assets.readiness()["ok"] is probe["ok"]
    finally:
        if state == "readonly":
            root.chmod(0o755)


@pytest.mark.parametrize("name", ["bomb.tar.gz", "bomb.tgz"])
def test_r1_p16_tar_ratio(client, name, monkeypatch):
    data = tar_data("large.txt", b"x" * (2 * M))
    assert len(data) * 200 < 2 * M
    skipped = []
    original = tarfile.TarFile.next

    def observe(tar):
        if tar.members and tar.firstmember is None:
            skipped.append(tar.offset)
        return original(tar)

    monkeypatch.setattr(tarfile.TarFile, "next", observe)
    error(upload(client, data, name), 422, "unsafe_archive")
    assert not skipped, "ratio check must precede skipping the member"


@pytest.mark.parametrize(
    "provider,host", [("huggingface", "huggingface.co:bad"), ("modelscope", "user@modelscope.cn")]
)
@pytest.mark.parametrize("channel", ["rest", "tool"])
def test_r1_p17_invalid_repo(client, services, wire, provider, host, channel):
    from test_research_execution import create_task, focus_runtime, submit

    from knowledgeops_agent.assets.tools import request_external_download

    body = request(provider=provider, uri=f"https://{host}/org/model")
    if channel == "rest":
        error(client.post(D, json=body), 403, "domain_not_allowed")
    else:
        chat, _ = create_task(client)
        run = submit(client, chat)
        assert services.jobs.claim("focus-worker", run_id=run["id"], generation=run["generation"])
        runtime = focus_runtime(services, run, "invalid")
        assert request_external_download.func(runtime=runtime, **body) == {
            "error_code": "domain_not_allowed"
        }
    assert not ok(client.get(D))["items"]


@pytest.mark.parametrize("action", ["approve", "retry"])
def test_r1_p2_revalidate(client, services, wire, action):
    job = services.downloads.create(request(), agent=True)
    key = job["id"]
    if action == "retry":
        ok(client.post(f"{D}/{key}/cancel"))
    ok(
        client.patch(
            D + "/settings", json=dict(expected_revision=1, allowed_domains=["github.com"])
        )
    )
    error(client.post(f"{D}/{key}/{action}"), 403, "domain_not_allowed")
    assert ok(client.get(A))["quota"]["reserved_bytes"] == 0


def test_r1_p2_read_limit(client, services, wire):
    from knowledgeops_agent.assets import AssetError

    wire["handler"] = lambda req: httpx.Response(200, headers={"Content-Length": str(50 * M + 1)})
    with pytest.raises(AssetError, match="quota_exceeded"):
        services.downloads.create(
            request("large.txt", target_domain="reading_source", asset_category=None), agent=True
        )
    assert not ok(client.get(D))["items"]


def test_r1_p2_read_locks(client, services):
    from sqlalchemy import event

    key = ok(upload(client))["id"]
    locks = []

    def observe(conn, cursor, stmt, *args):
        if "pg_advisory_xact_lock(748616002, 77)" in stmt:
            locks.append(stmt)

    event.listen(services.engine, "before_cursor_execute", observe)
    try:
        ok(client.get(A + "/" + key))
        ok(client.get(D + "/settings"))
        assert locks == []
        ok(
            client.patch(
                D + "/settings", json=dict(expected_revision=1, allowed_domains=["github.com"])
            )
        )
        assert len(locks) == 1
    finally:
        event.remove(services.engine, "before_cursor_execute", observe)


def test_r1_p2_parquet(client):
    import pyarrow as pa
    import pyarrow.parquet as pq

    buf = io.BytesIO()
    pq.write_table(pa.table({"v": [float("inf"), float("nan"), -float("inf"), 2.5]}), buf)
    preview = ok(upload(client, buf.getvalue(), "v.parquet"))["preview_json"]
    assert preview == {"columns": ["v"], "row_count": 4, "rows": [[None], [None], [None], [2.5]]}


def test_r1_p2_upload_media_type(client):
    key = ok(start(client))["upload_id"]
    ok(
        client.put(
            f"{U}/{key}/chunks/0",
            content=b"demo",
            headers={"content-type": "Application/Octet-Stream ; x=y"},
        )
    )


def test_r1_p2_identity(client, wire):
    wire["handler"] = lambda req: httpx.Response(200, headers={"Content-Encoding": " Identity "})
    ok(client.post(D, json=request()))


def test_r1_p2_plain_text(services):
    assert services.downloads._read(b"a\x00b", "a.txt") == "ab"


@pytest.mark.parametrize("headers", [False, True])
def test_r1_p13_interrupt_real_tcp(services, client, monkeypatch, headers):
    # 本地服务分别阻塞在响应头前和响应体中；确认对端收到 EOF，而不是等 HTTP 超时。
    services.settings = services.settings.model_copy(update={"external_downloads_enabled": True})
    stop, entered, eof = threading.Event(), threading.Event(), threading.Event()

    class Server(BaseHTTPRequestHandler):
        def do_HEAD(self):
            self.send_response(200)
            self.send_header("Content-Length", "4")
            self.end_headers()

        def do_GET(self):
            if headers:
                self.do_HEAD()
            entered.set()
            self.connection.settimeout(5)
            if self.connection.recv(1) == b"":
                eof.set()

    with ThreadingHTTPServer(("127.0.0.1", 0), Server) as server:
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            monkeypatch.setattr(web, "resolve_addresses", lambda *_: ["93.184.216.34"])
            real = httpx.HTTPTransport.handle_request

            def local(self, req):
                assert req.url.host == "93.184.216.34"
                req.url = req.url.copy_with(
                    host="127.0.0.1", scheme="http", port=server.server_port
                )
                return real(self, req)

            monkeypatch.setattr(httpx.HTTPTransport, "handle_request", local)
            key = ok(client.post(D, json=request()))["id"]
            with ThreadPoolExecutor(1) as pool:
                task = pool.submit(services.downloads.execute, key, stop)
                assert entered.wait(3)
                stop.set()
                assert eof.wait(1.5), "no active socket shutdown before original 2s timeout"
                task.result(1)
            assert ok(client.get(D))["items"][0]["error_code"] == "worker_restarted"
        finally:
            server.shutdown()


def test_r1_p13_interrupt_tls_handshake(services, client, monkeypatch):
    import socketserver

    # TLS 握手接管原 TCP 描述符后，远端若一直不回 ServerHello，停机仍须唤醒读操作。
    services.settings = services.settings.model_copy(update={"external_downloads_enabled": True})
    entered, eof, stop = threading.Event(), threading.Event(), threading.Event()

    class SilentPeer(socketserver.BaseRequestHandler):
        def handle(self):
            self.request.settimeout(4)
            if self.request.recv(65536).startswith(b"\x16"):
                entered.set()
                while self.request.recv(65536):
                    pass
                eof.set()

    with socketserver.ThreadingTCPServer(("127.0.0.1", 0), SilentPeer) as server:
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            monkeypatch.setattr(web, "resolve_addresses", lambda *_: ["93.184.216.34"])
            real = httpx.HTTPTransport.handle_request

            def local(self, req):
                if req.method == "HEAD":
                    return httpx.Response(200, headers={"Content-Length": "4"})
                assert req.url.host == "93.184.216.34"
                req.url = req.url.copy_with(host="127.0.0.1", port=server.server_address[1])
                return real(self, req)

            monkeypatch.setattr(httpx.HTTPTransport, "handle_request", local)
            key = ok(client.post(D, json=request()))["id"]
            with ThreadPoolExecutor(1) as pool:
                task = pool.submit(services.downloads.execute, key, stop)
                assert entered.wait(3)
                stop.set()
                assert eof.wait(1.5), "TLS handshake still blocked"
                task.result(1)
            assert ok(client.get(D))["items"][0]["error_code"] == "worker_restarted"
        finally:
            server.shutdown()
