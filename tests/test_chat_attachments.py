"""L2 真实路由、队列、清理和离线模型调用。"""

import base64
import hashlib
import io
import struct
import zlib
from concurrent.futures import ThreadPoolExecutor
from datetime import timedelta

import pytest
from langgraph.checkpoint.memory import InMemorySaver
from PIL import Image
from sqlalchemy import select, text
from test_api_worker import client as api_client
from test_api_worker import services as api_services
from test_exec41_access import LOGIN, VALID, browser
from test_exec41_access import buckets as redis_buckets
from test_lifecycle_conversations import checkpoint_case as checks
from test_lifecycle_conversations import detail_case as details
from test_lifecycle_conversations import drain_conversation
from test_lifecycle_conversations import ledger as model_ledger
from test_lifecycle_conversations import redis_case as redis_fixture
from test_research_execution import BriefReader

from knowledgeops_agent.app.lifecycle.maintenance import LifecycleMaintenance
from knowledgeops_agent.app.runs.worker import execute_run
from knowledgeops_agent.harness.context.capacity import load_model_capacity
from knowledgeops_agent.persistence import models as db
from knowledgeops_agent.persistence.files import FileStore

client, services, buckets = api_client, api_services, redis_buckets
checkpoint_case, detail_case, ledger, redis_case = checks, details, model_ledger, redis_fixture


def picture(fmt="PNG", size=(36, 18), color="red"):
    stream = io.BytesIO()
    im = Image.new("RGB", size, color)
    options = {}
    if fmt == "JPEG":
        exif = Image.Exif()
        exif[274] = 6
        exif[34853] = {1: "N", 3: "W"}
        options["exif"] = exif
    if fmt == "GIF":
        options.update(save_all=True, append_images=[Image.new("RGB", size, "blue")], duration=80)
    im.save(stream, fmt, **options)
    return stream.getvalue()


def chat(client):
    return (
        "/api/conversations/" + client.post("/api/conversations", json={"title": "图"}).json()["id"]
    )


@pytest.fixture
def room(services, client, tmp_path):
    services.sessions.configure(
        info={**services.sessions.kw["info"], "file_store": FileStore(tmp_path / "workspace")}
    )
    services.gateway.capacity = load_model_capacity("deepseek-flash", "https://api.deepseek.com")
    return chat(client)


def upload(c, room, data=None):
    return c.post(
        room + "/attachments",
        files={"file": ("../测\t试.png", picture() if data is None else data, "image/png")},
    )


def post(c, room, ids, content="", key=None):
    return c.post(
        room + "/messages",
        json={"request_key": key or db.new_id(), "attachment_ids": ids, "content": content},
    )


@pytest.mark.parametrize(
    "fmt,mime", [("PNG", "png"), ("JPEG", "jpeg"), ("WEBP", "webp"), ("GIF", "gif")]
)
def test_m02_real_formats(client, room, fmt, mime):
    r = upload(client, room, picture(fmt))
    assert r.status_code == 201, r.text
    a = r.json()
    assert set(a) == set(
        "id conversation_id kind filename mime_type bytes_size width height status url created_at".split()
    )
    assert a["status"] == "staged" and a["kind"] == "image" and a["mime_type"] == "image/" + mime
    assert "/" not in a["filename"] and "\t" not in a["filename"]
    d = client.get(a["url"])
    assert d.status_code == 200 and d.headers["content-type"] == a["mime_type"]
    assert d.headers["etag"] == '"' + hashlib.sha256(d.content).hexdigest() + '"'
    assert (
        d.headers["x-content-type-options"] == "nosniff"
        and d.headers["cache-control"] == "private, max-age=3600"
    )
    assert d.headers["content-disposition"].startswith("inline; filename*=UTF-8''")
    im = Image.open(io.BytesIO(d.content))
    assert im.size == (a["width"], a["height"]) == ((18, 36) if fmt == "JPEG" else (36, 18))
    assert not im.getexif()
    if fmt == "GIF":
        assert im.n_frames == 2
    assert client.delete(a["url"]).json() == {"deleted": True, "attachment_id": a["id"]}
    assert client.get(a["url"]).status_code == 404


def test_m02_reject_and_no_disk(client, room, tmp_path):
    png = picture()
    header = png[12:16] + struct.pack(">II", 8001, 5000) + png[24:29]
    bomb = png[:12] + header + struct.pack(">I", zlib.crc32(header)) + png[33:]
    for data in (
        b"",
        b"<svg onload='alert(1)'/>",
        b"<html><script>bad()</script>",
        b"%PDF",
        bomb,
        png[:-12],
        png[:36],
        b"x" * (10485760 + 1),
    ):
        assert upload(client, room, data).status_code == (413 if len(data) > 10485760 else 400)
    assert not list((tmp_path / "workspace/attachments").rglob("*.*"))


def test_m02_write_limit(services, buckets):
    with browser(services, rate_limit_enabled=True, rate_limit_write_per_minute=1) as c:
        assert c.post(LOGIN, json=VALID).is_success
        r = upload(c, chat(c))
        assert r.status_code == 429 and r.json()["meta"]["bucket"] == "write"


def test_m03_binding_queue(client, room, services):
    a, b = [upload(client, room).json() for _ in range(2)]
    assert "id" in a
    aid = a["id"]
    assert post(client, chat(client), [aid], "test").status_code == 404
    assert post(client, room, [db.new_id() for _ in range(6)]).status_code in (400, 422)
    assert post(client, room, [], " ").status_code in (400, 422)
    r = post(client, room, [aid], key="same")
    assert r.status_code == 202, r.text
    run = r.json()
    assert run["task"] == "[发送了 1 张图片]"
    assert (
        client.post(
            room + "/messages", json={"client_request_id": "same", "attachment_ids": [aid]}
        ).json()["id"]
        == run["id"]
    )
    assert client.delete(a["url"]).status_code == 409
    msg = client.get(room + "/messages").json()[0]
    assert msg["content"] == "" and msg["attachments"][0]["id"] == aid
    assert a["url"] in client.get(room + "/snapshot").text
    with services.sessions() as s:
        assert s.get(db.ChatAttachment, aid).status == "attached"
        assert s.get(db.Run, run["id"]).input_data["attachments"][0]["type"] == "image_ref"
    path = "/api/runs/" + run["id"] + "/queued-message"
    assert client.patch(path, json={"content": "再看"}).json()["attachments"][0]["id"] == aid
    assert (
        client.patch(path, json={"content": "移除", "attachment_ids": []}).json()["attachments"]
        == []
    )
    assert client.delete(a["url"]).is_success
    assert client.get(b["url"]).is_success
    q = post(client, room, [b["id"]], "混发").json()
    assert client.delete("/api/runs/" + q["id"] + "/queued-message").is_success
    assert client.delete(b["url"]).is_success


def test_m03_race(client, room):
    a = upload(client, room)
    assert a.status_code == 201
    with ThreadPoolExecutor(2) as pool:
        codes = list(
            pool.map(lambda i: post(client, room, [a.json()["id"]], str(i)).status_code, range(2))
        )
    assert sorted(codes) == [202, 409]


@pytest.mark.parametrize("parent_first", [True, False])
def test_m04_fork_and_gc(client, services, detail_case, room, tmp_path, parent_first):
    maintenance = LifecycleMaintenance(detail_case[0], run_service=services.jobs)
    maintenance.now = db.utcnow
    cleaner = maintenance.conversations
    a = upload(client, room).json()
    assert "id" in a
    aid = a["id"]
    run = post(client, room, [aid], "看图").json()
    assert services.jobs.claim("worker", run_id=run["id"], generation=run["generation"])
    services.jobs.finish(run["id"], "worker", status="completed")
    original = client.get(room + "/messages").json()[0]
    fork = client.post(room + "/fork", json={"request_key": "fork"}).json()
    child = "/api/conversations/" + fork["id"]
    copied = client.get(child + "/messages").json()[0]["attachments"][0]
    assert client.get(copied["url"]).is_success and client.get(a["url"]).is_success
    assert len(list((tmp_path / "workspace/attachments").rglob("*.png"))) == 1
    edit = client.post(
        room + "/fork", json={"request_key": "edit", "before_message_id": original["id"]}
    ).json()
    edited = post(client, "/api/conversations/" + edit["id"], [aid], "重发")
    assert edited.status_code == 202, edited.text
    assert client.delete("/api/runs/" + edited.json()["id"] + "/queued-message").is_success
    new = upload(client, room, picture(color="green")).json()
    old = upload(client, room, picture(color="blue")).json()
    with services.sessions.begin() as s:
        snap = s.get(db.ContinuationSnapshot, s.get(db.Conversation, fork["id"]).latest_snapshot_id)
        assert "image_ref" in str(snap.content) and "data:image/" not in str(snap.content)
        for ident in (old["id"], aid):
            s.get(db.ChatAttachment, ident).created_at -= timedelta(hours=25)
        assert not s.scalar(select(db.Source))
    maintenance._expire_chat_attachments()
    assert client.get(old["url"]).status_code == 404 and client.get(new["url"]).is_success
    assert client.get(a["url"]).is_success
    order = [room, child] if parent_first else [child, room]
    for i, path in enumerate(order):
        cid = path.split("/")[-1]
        job = cleaner.admit(cid, expected_version=cleaner.preview(cid)["version"])
        assert client.get(path + "/attachments/" + aid).status_code == 404
        result = drain_conversation(cleaner, job["id"])
        assert result["status"] == "completed", result
        if i == 0:
            assert client.get(order[1] + "/attachments/" + aid).status_code == 200
            with services.sessions() as s:
                assert s.get(db.ChatAttachment, aid).conversation_id == order[1].split("/")[-1]
    with services.sessions() as s:
        assert not s.scalar(select(db.ChatAttachment)) and not s.scalar(
            select(db.ChatMessageAttachment)
        )
    assert not list((tmp_path / "workspace/attachments").rglob("*.*"))


def test_m05_run_and_m07_continue(client, room, services):
    provider = BriefReader()
    services.gateway.enabled, services.gateway.client = True, provider
    uploads = [upload(client, room, picture(fmt, (3000, 900))).json() for fmt in ("PNG", "GIF")]
    assert all("id" in a for a in uploads)
    saver = InMemorySaver()

    def execute(resp):
        assert resp.status_code == 202, resp.text
        run = resp.json()
        result = execute_run(run["id"], run["generation"], services=services, checkpointer=saver)
        assert result["status"] == "completed", result

    execute(post(client, room, [a["id"] for a in uploads]))
    blocks = [
        b
        for m in provider.requests[0]
        if isinstance(m.content, list)
        for b in m.content
        if b["type"] == "image_url"
    ]
    assert len(blocks) == 2
    for b in blocks:
        im = Image.open(io.BytesIO(base64.b64decode(b["image_url"]["url"].split(",")[1])))
        assert (
            im.width == 2048
            and getattr(im, "n_frames", 1) == 1
            and im.convert("RGB").getpixel((0, 0))[0] > 230
        )
    with services.sessions() as s:
        for table in (
            "chat_messages",
            "continuation_snapshots",
            "model_steps",
            "model_requests",
            "conversation_events",
            "run_artifacts",
            "runs",
        ):
            rows = s.scalars(text(f"select row_to_json(t)::text from {table} t")).all()
            assert "data:image/" not in str(rows)
            if table in ("continuation_snapshots", "model_steps", "model_requests"):
                assert "image_ref" in str(rows), table
    assert "data:image/" not in repr(saver.storage)
    services.gateway.capacity = services.gateway.capacity.model_copy(
        update={"supports_vision": False}
    )
    execute(post(client, room, [], "继续"))
    assert "当前模型不支持" in str(provider.requests[-1]) and "image_url" not in str(
        provider.requests[-1]
    )


def test_m07_capability(client, room, services):
    for path in ("/api/settings", "/api/model-capabilities"):
        body = client.get(path).json()
        assert body.get("supports_vision") is True
        assert body["max_images_per_message"] == 5 and body["max_image_bytes"] == 10485760
        assert body["allowed_image_mime_types"] == [
            "image/png",
            "image/jpeg",
            "image/webp",
            "image/gif",
        ]
    a = upload(client, room).json()
    services.gateway.capacity = services.gateway.capacity.model_copy(
        update={"supports_vision": False}
    )
    for response in (upload(client, room), post(client, room, [a["id"]], "看")):
        assert response.status_code == 409 and "vision_not_supported" in response.text


def test_m03_same_conversation_completed_reuse(client, room, services):
    aid = upload(client, room).json()["id"]
    run = post(client, room, [aid]).json()
    assert services.jobs.claim("worker", run_id=run["id"], generation=run["generation"])
    services.jobs.finish(run["id"], "worker", status="completed")
    assert post(client, room, [aid], "重新提问").status_code == 202


def test_m02_missing_file_and_cross_read(client, room, services):
    row = upload(client, room).json()
    url = chat(client) + "/attachments/" + row["id"]
    assert client.get(url).status_code == client.delete(url).status_code == 404
    with services.sessions() as s:
        a = s.get(db.ChatAttachment, row["id"])
        s.info["file_store"].path(a.storage_key).unlink()
    assert client.get(row["url"]).status_code == 404


def test_m03_reject_more_than_five(client, room):
    assert post(client, room, [db.new_id() for _ in range(6)], "more").status_code == 400


def test_m05_fallback_snapshot(client, room, services):
    aid = upload(client, room).json()["id"]
    run = post(client, room, [aid]).json()
    assert services.jobs.claim("worker", run_id=run["id"], generation=run["generation"])
    services.jobs.finish(run["id"], "worker", status="completed", continuation={})
    with services.sessions() as s:
        snap = s.scalar(
            select(db.ContinuationSnapshot).where(db.ContinuationSnapshot.run_id == run["id"])
        )
        assert snap and "image_ref" in str(snap.content)


def test_m03_guide_with_image(client, room, services):
    from types import SimpleNamespace

    from knowledgeops_agent.app.runs.guidance import GuidanceMiddleware

    aid = upload(client, room).json()["id"]
    active = post(client, room, [], "开始").json()
    rid = active["id"]
    assert services.jobs.claim("worker", run_id=rid, generation=active["generation"])
    queued = post(client, room, [aid], "补图").json()
    services.jobs.guide(queued["id"], target_id=rid, target_generation=active["generation"])
    ctx = SimpleNamespace(root_id=rid, run_id=rid, worker_id="worker", jobs=services.jobs)
    result = GuidanceMiddleware().before_model({"messages": []}, SimpleNamespace(context=ctx))
    assert "image_ref" in str(result["messages"]) and aid in str(result["messages"])
    assert "/attachments/" + aid in client.get(room + "/snapshot").text


def test_m03_inline_rejected(client, room):
    assert post(client, room, [], "data:image/png;base64,aGVsbG8=").status_code in (400, 422)
    assert client.get(room + "/messages").json() == []


def test_m02_abort_stream_before_spooling(client, room):
    from unittest.mock import patch

    from starlette.formparsers import MultiPartParser

    sizes = []
    original = MultiPartParser.on_part_data

    def record(parser, data, start, end):
        sizes.append(end - start)
        return original(parser, data, start, end)

    with patch.object(MultiPartParser, "on_part_data", record):
        r = upload(client, room, b"Z" * (10 * 1024 * 1024 + 1))
        assert r.status_code == 413
        assert sum(sizes) <= 10 * 1024 * 1024


def test_m02_inactive_or_missing_before_model_check(client, room, services):
    services.gateway.capacity = services.gateway.capacity.model_copy(
        update={"supports_vision": False}
    )
    assert upload(client, "/api/conversations/missing").status_code == 404


@pytest.mark.parametrize("action", ["remove", "expire", "conversation"])
def test_m04_r1_rollback(client, services, room, detail_case, action):
    from sqlalchemy import event

    from knowledgeops_agent.app.attachments import ChatAttachmentService

    cid = room.split("/")[-1]
    a = upload(client, room).json()
    service = ChatAttachmentService(services.sessions)
    with services.sessions() as s:
        path = s.info["file_store"].root / s.get(db.ChatAttachment, a["id"]).storage_key
    original = path.read_bytes()
    failed = []

    def fail(s):
        if not failed and s.get(db.ChatAttachment, a["id"]) is None:
            failed.append(True)
            raise RuntimeError("precommit")

    event.listen(services.sessions, "before_commit", fail)
    try:
        if action == "conversation":
            cleaner = LifecycleMaintenance(detail_case[0], run_service=services.jobs).conversations
            job = cleaner.admit(cid, expected_version=cleaner.preview(cid)["version"])
            for _ in range(20):
                cleaner.step(identity=job["id"])
                if failed:
                    break
        else:
            with pytest.raises(RuntimeError, match="precommit"):
                if action == "remove":
                    service.remove(cid, a["id"])
                else:
                    service.expire(db.utcnow() + timedelta(hours=25))
    finally:
        event.remove(services.sessions, "before_commit", fail)
    assert failed
    with services.sessions() as s:
        assert s.get(db.ChatAttachment, a["id"])
    assert path.read_bytes() == original


def test_m04_r1_expire_continues(client, services, room, monkeypatch, caplog):
    from knowledgeops_agent.app import attachments

    ids = [upload(client, room, picture(color=c)).json()["id"] for c in ["red", "blue"]]
    unlink = attachments._unlink
    calls = []

    def flaky(store, key, digest):
        calls.append(key)
        if len(calls) == 1:
            raise OSError("locked")
        unlink(store, key, digest)

    monkeypatch.setattr(attachments, "_unlink", flaky)
    assert (
        attachments.ChatAttachmentService(services.sessions).expire(
            db.utcnow() + timedelta(hours=25)
        )
        == 2
    )
    assert len(calls) == 2 and any(r.levelname == "WARNING" for r in caplog.records)
    with services.sessions() as s:
        assert all(not s.get(db.ChatAttachment, aid) for aid in ids)
        assert not (s.info["file_store"].root / calls[1]).exists()


@pytest.mark.parametrize("mode", ["idle", "error", "full"])
def test_m04_r1_scan(services, detail_case, monkeypatch, mode):
    from types import SimpleNamespace

    from knowledgeops_agent.app.attachments import ChatAttachmentService

    calls = []

    def expire(self, now):
        calls.append(now)
        if mode == "error":
            raise OSError
        return 100 if mode == "full" else 0

    monkeypatch.setattr(ChatAttachmentService, "expire", expire)
    manager = SimpleNamespace(maintain=lambda **kwargs: "ok")
    m = LifecycleMaintenance(
        detail_case[0], run_service=services.jobs, skill_manager=manager, mcp_manager=manager
    )
    monkeypatch.setattr(m, "_expire_web_snapshots", lambda: "ok")
    first = m.tick()
    assert first["skills"] == first["mcp"] == first["web_snapshots"] == "ok"
    if mode == "error":
        assert first["chat_attachments"] == {"error": "OSError"}
    seconds = {"idle": 900, "error": m.jobs.retry_seconds, "full": 0}[mode]
    assert m.chat_attachments_scan_after == calls[0] + timedelta(seconds=seconds)
    assert m.tick()["chat_attachments"] == (100 if mode == "full" else None)
    assert len(calls) == (2 if mode == "full" else 1)


def test_m03_r1_page_queries(client, services, room):
    from sqlalchemy import event

    from knowledgeops_agent.app.conversations import ConversationBrowser

    for i in range(6):
        aid = upload(client, room).json()["id"]
        assert post(client, room, [aid], str(i)).status_code == 202

    def count(n):
        queries = []

        def record(*args):
            queries.append(args[2])

        event.listen(services.engine, "before_cursor_execute", record)
        try:
            page = ConversationBrowser(services.sessions).messages(room.split("/")[-1], limit=n)
        finally:
            event.remove(services.engine, "before_cursor_execute", record)
        assert len(page["items"]) == n and all(row["attachments"] for row in page["items"])
        return len(queries)

    assert count(1) == count(6)


def test_m02_r1_archive(client, services, room):
    a = upload(client, room).json()
    with services.sessions.begin() as s:
        s.get(db.Conversation, a["conversation_id"]).archived_at = db.utcnow()
    assert client.get(a["url"]).status_code == 200
    assert upload(client, room).status_code == 409


@pytest.mark.parametrize("name", [".", ".."])
def test_m02_r1_name(client, room, name):
    a = client.post(room + "/attachments", files={"file": (name, picture(), "image/png")}).json()
    assert a["filename"] == "image.png"


def test_m02_r1_defaults():
    from knowledgeops_agent.app.routes.system import VisionCapabilities

    assert VisionCapabilities.model_fields["allowed_image_mime_types"].default_factory
    assert db.ChatAttachment.kind.default.arg == "image"
    assert db.ChatAttachment.status.default.arg == "staged"
