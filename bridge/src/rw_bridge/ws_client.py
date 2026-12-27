"""固定同源出站 WS，按委派 ID 分发。重连只注册，不重放委派。"""

import asyncio
import json
import os
import socket
from contextlib import suppress
from pathlib import Path
from urllib.parse import urlsplit

from websockets.asyncio.client import connect

from . import discovery
from .acp_runner import Runner
from .git_sync import Workspace


def endpoint(url):
    parsed = urlsplit(url)
    if (
        not parsed.hostname
        or parsed.username is not None
        or parsed.password
        or parsed.path not in ("", "/")
        or parsed.query
        or parsed.fragment
    ):
        raise ValueError("请输入工作台源地址")
    if parsed.scheme != "https" and not (
        parsed.scheme == "http" and parsed.hostname in {"127.0.0.1", "localhost", "::1"}
    ):
        raise ValueError("非回环地址需要 HTTPS")
    return (
        ("wss" if parsed.scheme == "https" else "ws")
        + "://"
        + parsed.netloc
        + "/api/coding-bridge/ws"
    )


def environment(codex):
    env = {
        k: v
        for k, v in os.environ.items()
        if k.upper()
        in {
            "HOME",
            "PATH",
            "USER",
            "USERNAME",
            "USERPROFILE",
            "LOCALAPPDATA",
            "APPDATA",
            "PROGRAMDATA",
            "PROGRAMFILES",
            "WINDIR",
            "SYSTEMROOT",
            "COMSPEC",
            "TEMP",
            "TMP",
            "LANG",
            "TERM",
            "PATHEXT",
            "SYSTEMDRIVE",
            "HOMEDRIVE",
            "HOMEPATH",
            "CODEX_HOME",
            "HTTP_PROXY",
            "HTTPS_PROXY",
            "ALL_PROXY",
            "NO_PROXY",
            "SSL_CERT_FILE",
            "NODE_EXTRA_CA_CERTS",
        }
    }
    if codex:
        env.update(
            CODEX_PATH=codex,
            PATH=os.pathsep.join(filter(None, (str(Path(codex).parent), env.get("PATH", "")))),
        )
    return env


async def run_once(url, token, root, commands=None, *, on_connected=None, auto_approve=False):
    url = url.rstrip("/")
    uri = endpoint(url)
    paths = discovery.discover()
    if commands is None:
        commands = discovery.commands(paths, auto_approve=auto_approve)
    agents = {
        k: dict(available=k in commands, version=discovery.version(paths[key]), models=[])
        for k, key in (("antigravity", "agy"), ("codex", "codex"))
    }
    runners = {}
    tasks = {}
    workspaces = {}
    async with connect(
        uri,
        additional_headers={"Authorization": "Bearer " + token},
        proxy=None,
        max_size=524288,
        compression=None,
        close_timeout=3,
    ) as ws:

        async def send(f):
            raw = json.dumps(f, ensure_ascii=False)
            if len(raw.encode()) > 524288:
                raise ValueError()
            await ws.send(raw)

        async def control(kind, **kw):
            await send(dict(channel="control", type=kind, **kw))

        await control(
            "bridge.register",
            host_name=socket.gethostname(),
            workspace_root_hint=str(Path(root).resolve()),
            bridge_version="1.0.0",
            capabilities=dict(agents=agents, auto_approve=bool(auto_approve)),
            active_delegation_ids=[],
        )
        if json.loads(await asyncio.wait_for(ws.recv(), 10))["type"] != "bridge.ack":
            return
        if on_connected:
            on_connected()

        async def heartbeat():
            while True:
                await asyncio.sleep(15)
                await control("bridge.heartbeat", active_delegation_ids=list(workspaces))

        async def close(did, cancel=True):
            try:
                if r := runners.pop(did, None):
                    await r.stop(cancel)
            finally:
                if w := workspaces.pop(did, None):
                    await asyncio.to_thread(w.close)

        async def prepare(f):
            did = f["delegation_id"]
            try:
                w = workspaces[did] = Workspace(root, url, f)
                worker = asyncio.create_task(asyncio.to_thread(w.prepare, f))
                try:
                    sha = await asyncio.shield(worker)
                except asyncio.CancelledError:
                    # 不在 Git 线程尚在写临时目录时把它删掉。
                    await asyncio.gather(worker, return_exceptions=True)
                    raise
                if did not in workspaces:
                    return
                r = runners[did] = Runner(commands[f["agent_kind"]], w.path, did, send)
                r.tools = f.get("mcp_tools", [])
                await r.start(environment(paths["codex"] if f["agent_kind"] == "codex" else None))
                await control(
                    "workspace.prepared",
                    delegation_id=did,
                    ok=True,
                    head_commit_sha=sha,
                    workspace_path_hint=str(w.path),
                )
                await asyncio.sleep(f["timeout_seconds"])
                await close(did)
                await control("workspace.collected", delegation_id=did, ok=False)
            except Exception:
                await close(did)
                await control(
                    "workspace.prepared",
                    delegation_id=did,
                    ok=False,
                    error="workspace preparation failed",
                )

        async def collect(f):
            did = f["delegation_id"]
            try:
                await runners[did].stop(False)
                sha, n = await asyncio.to_thread(workspaces[did].collect, f)
                await control(
                    "workspace.collected",
                    delegation_id=did,
                    ok=True,
                    result_commit_sha=sha,
                    result_summary=f"提交 {n} 个文件",
                    changed_files_count=n,
                )
            except Exception as exc:
                unchanged = isinstance(exc, ValueError) and str(exc) == "无新提交"
                await control(
                    "workspace.collected",
                    delegation_id=did,
                    ok=False,
                    error="no_changes" if unchanged else "collection_failed",
                )
            finally:
                await close(did, False)

        async def cancel(did):
            if task := tasks.pop(did, None):
                task.cancel()
                await asyncio.gather(task, return_exceptions=True)
            await close(did)

        pulse = asyncio.create_task(heartbeat())
        try:
            async for raw in ws:
                f = json.loads(raw)
                del raw
                did = f.get("delegation_id")
                kind = f.get("type")
                if kind == "bridge.kick":
                    return None if f.get("reason") == "服务暂不可用" else "kicked"
                if not isinstance(did, str) or not did:
                    continue
                try:
                    if kind == "workspace.prepare":
                        if (
                            did in tasks
                            or did in workspaces
                            or len(set(tasks) | set(workspaces)) >= 3
                        ):
                            raise ValueError("重复或超额委派")
                        task = asyncio.create_task(prepare(f))
                    elif kind == "delegation.cancel":
                        await cancel(did)
                        continue
                    elif did in runners:
                        r = runners[did]
                        if f["channel"] == "acp":
                            await r.write(f["payload"])
                        elif kind == "mcp.result":
                            future = r.reads.get(f["request_id"])
                            if future and not future.done():
                                future.set_result(dict(text=f["text"], is_error=f["is_error"]))
                        elif kind == "clarification.keepalive":
                            r.keepalive(f["request_id"])
                        elif kind == "clarification.response":
                            future = r.pending.get(f["request_id"])
                            if future and not future.done():
                                future.set_result(f["answer"])
                        elif kind == "workspace.collect":
                            if old := tasks.pop(did, None):
                                old.cancel()
                                await asyncio.gather(old, return_exceptions=True)
                            task = asyncio.create_task(collect(f))
                        if kind != "workspace.collect":
                            continue
                    else:
                        continue
                    tasks[did] = task

                    def finished(done, key=did):
                        if tasks.get(key) is done:
                            tasks.pop(key, None)
                        if not done.cancelled():
                            done.exception()

                    task.add_done_callback(finished)
                except Exception:
                    with suppress(Exception):
                        await cancel(did)
                    await control(
                        "workspace.collected", delegation_id=did, ok=False, error="本次委派已停止"
                    )
        finally:
            pulse.cancel()
            await asyncio.gather(
                pulse, *(cancel(k) for k in set(tasks) | set(workspaces)), return_exceptions=True
            )
