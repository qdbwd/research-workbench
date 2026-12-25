"""Git Smart HTTP 单仓短效授权；不转发 Cookie、客户端环境或任意 CGI 路径。"""

import asyncio
import base64
import hmac
import json
import os
import re
import signal
from uuid import UUID

from fastapi import HTTPException, Request, Response
from redis.exceptions import RedisError

from knowledgeops_agent.persistence import models as db
from knowledgeops_agent.research.git_code_source import ENV, CodingRepoStore

from . import relay, state

SERVICES = {"git-upload-pack": "read", "git-receive-pack": "write"}


def deny():
    raise HTTPException(403, "Git 授权无效")


def authorize(svc, auth, sid, role, scope):
    try:
        scheme, encoded = auth.split(" ", 1)
        if scheme.lower() != "basic" or str(UUID(sid)) != sid:
            deny()
        token = base64.b64decode(encoded, validate=True).decode().split(":", 1)[1]
        did = token.split(".", 1)[0]
        if str(UUID(did)) != did:
            deny()
        raw = relay.cache(svc).get(relay.PREFIX + "git:" + did)
        if not raw:
            deny()
        digest, series_key, repo, permission, cid = json.loads(raw)
        if (
            not hmac.compare_digest(digest, relay.sha(token))
            or (sid, role, scope) != (series_key, repo, permission)
            or not relay.lease(svc, cid)
        ):
            deny()
    except (ValueError, IndexError, RedisError):
        deny()
    with svc.sessions() as s:
        d = s.get(state.D, did)
        b = state.current(s)
        series = s.get(db.ResearchExperimentSeries, sid)
        if (
            not b
            or b.active_connection_id != cid
            or not d
            or d.bridge_id != b.id
            or state.expired(d)
            or (d.series_id, d.repo_role) != (sid, role)
            or d.status != ("preparing" if scope == "read" else "collecting")
            or not series
            or series.status != ("draft" if role == "verifier" else "locked")
        ):
            deny()
        return s.info["file_store"].root


async def backend(env, data):
    # 无请求体（如 GET info/refs）直接接 DEVNULL，避免 uvloop 下子进程先退出关闭 stdin 管道引发 RuntimeError。
    proc = await asyncio.create_subprocess_exec(
        "git",
        "http-backend",
        env=env,
        stdin=-1 if data else asyncio.subprocess.DEVNULL,
        stdout=-1,
        stderr=asyncio.subprocess.DEVNULL,
        start_new_session=True,
    )
    try:

        async def feed():
            if not proc.stdin:
                return
            try:
                if not proc.stdin.is_closing():
                    proc.stdin.write(data)
                    await proc.stdin.drain()
            except (BrokenPipeError, ConnectionResetError):
                pass  # 后续以 Git 的退出码/输出决定请求结果。
            except RuntimeError:
                # uvloop 子进程早退关闭 WriteUnixTransport 后写入会抛 RuntimeError；仅当管道已关闭时忽略。
                if not proc.stdin.is_closing():
                    raise
            finally:
                if not proc.stdin.is_closing():
                    proc.stdin.close()

        async def receive():
            buf = bytearray()
            while block := await proc.stdout.read(65536):
                buf.extend(block)
                if len(buf) > 64 << 20:
                    raise HTTPException(413)
            return bytes(buf)

        sender = asyncio.create_task(feed())
        reader = asyncio.create_task(receive())
        try:
            _, out = await asyncio.gather(sender, reader)
        finally:
            sender.cancel()
            reader.cancel()
            await asyncio.gather(sender, reader, return_exceptions=True)
        if await proc.wait():
            raise HTTPException(502)
    finally:
        if proc.returncode is None:
            try:
                os.killpg(proc.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            # 子进程可能因超过输出上限而被杀。排空管道，避免 wait 卡住。
            while await proc.stdout.read(65536):
                pass
            await proc.wait()
    headers, _, body = out.partition(b"\r\n\r\n")
    if b"Status:" in headers or not body:
        raise HTTPException(403)
    return body


def main_only(data):
    # 禁止增删其他 refs、替换历史、推送 tag 或多命令请求。
    try:
        size = int(data[:4], 16)
        cmd = data[4:size].split(b"\0", 1)[0].rstrip(b"\n")
        if (
            size < 5
            or not re.fullmatch(rb"[0-9a-f]{40} [0-9a-f]{40} refs/heads/main", cmd)
            or b"0" * 40 in cmd
            or data[size : size + 4] != b"0000"
        ):
            deny()
    except ValueError:
        deny()


async def git_http(request: Request, series_id: str, role: str, git_path: str):
    svc = request.app.state.services
    if not svc.settings.coding_bridge_enabled or role not in ("candidate", "verifier"):
        deny()
    info = request.method == "GET"
    name = request.query_params.get("service") if info else git_path
    if (
        name not in SERVICES
        or (info and git_path != "info/refs")
        or (not info and request.url.query)
    ):
        deny()
    if (
        request.headers.get("content-encoding")
        or len(request.headers.getlist("authorization")) != 1
    ):
        deny()
    args = (svc, request.headers["authorization"], series_id, role, SERVICES[name])
    root = await asyncio.to_thread(authorize, *args)
    if not info and request.headers.get("content-type") != f"application/x-{name}-request":
        deny()
    data = bytearray()
    store = CodingRepoStore(root)
    try:
        async with asyncio.timeout(60):
            async for chunk in request.stream():
                if len(data) + len(chunk) > svc.settings.coding_bridge_git_max_pack_bytes:
                    raise HTTPException(413)
                data.extend(chunk)
            if not info and name == "git-receive-pack" and data != b"0000":
                main_only(data)
            lock = store.lock(series_id)
            folder = await asyncio.to_thread(lock.__enter__)
            try:
                await asyncio.to_thread(authorize, *args)
                repo = folder / (role + ".git")
                if not repo.is_dir() or repo.is_symlink():
                    deny()
                env = {
                    **ENV,
                    "GIT_PROJECT_ROOT": str(folder),
                    "GIT_HTTP_EXPORT_ALL": "1",
                    "PATH_INFO": f"/{role}.git/{git_path}",
                    "REQUEST_METHOD": request.method,
                    "REMOTE_USER": "bridge",
                    "REMOTE_ADDR": "127.0.0.1",
                    "QUERY_STRING": "service=" + name if info else "",
                    "CONTENT_TYPE": "" if info else f"application/x-{name}-request",
                    "CONTENT_LENGTH": str(len(data)),
                }
                body = await backend(env, data)
            finally:
                lock.__exit__(None, None, None)
    except TimeoutError:
        raise HTTPException(504) from None
    return Response(
        body,
        media_type=f"application/x-{name}-" + ("advertisement" if info else "result"),
        headers={"Cache-Control": "no-store"},
    )
