"""一个委派一个 ACP 进程组和一个本地管道；管道仅收 JSON 字节，不反序列化对象。"""

import asyncio
import json
import os
import queue
import secrets
import signal
import subprocess
import sys
import tempfile
import threading
from multiprocessing.connection import Client, Listener
from pathlib import Path
from uuid import uuid4


class McpPipe:
    def __init__(self, ask, read=None, tools=None):
        self.tools = tools or []
        self.read = read
        self.slots = threading.BoundedSemaphore(4)
        self.auth = secrets.token_bytes(32)
        self.temp = tempfile.TemporaryDirectory(prefix="rw-")
        address = None if os.name == "nt" else str(Path(self.temp.name) / "q")
        self.listener = Listener(
            address, family="AF_PIPE" if os.name == "nt" else "AF_UNIX", authkey=self.auth
        )
        self.ask = ask
        self.loop = asyncio.get_running_loop()
        self.closed = False
        self.thread = threading.Thread(target=self.listen, daemon=True)
        self.thread.start()

    def server(self):
        env = {"RW_PIPE": self.listener.address, "RW_AUTH": self.auth.hex()}
        return dict(
            name="research-workbench",
            command=sys.executable,
            args=["-I", str(Path(__file__).with_name("mcp_stdio.py").resolve())],
            env=[dict(name=k, value=v) for k, v in env.items()],
        )

    def listen(self):
        while not self.closed:
            try:
                con = self.listener.accept()
            except Exception:
                continue
            if not self.slots.acquire(blocking=False):
                con.close()
                continue
            threading.Thread(target=self.handle, args=(con,), daemon=True).start()

    def handle(self, con):
        task = None
        try:
            if not con.poll(5) or self.closed:
                return
            args = json.loads(con.recv_bytes(65536))
            if args == {"type": "list"}:
                con.send_bytes(json.dumps(self.tools, ensure_ascii=False).encode())
                return
            frames = queue.SimpleQueue()
            if set(args) == {"question", "context_hint"}:
                work = self.ask(**args, progress=lambda: frames.put({"type": "keepalive"}))
            elif (
                set(args) == {"name", "arguments"}
                and self.read
                and args["name"] in {v["name"] for v in self.tools}
            ):
                work = self.read(args["name"], args["arguments"])
            else:
                return
            task = asyncio.run_coroutine_threadsafe(work, self.loop)
            task.add_done_callback(lambda _: frames.put(None))
            while not self.closed:
                try:
                    frame = frames.get(timeout=0.2)
                except queue.Empty:
                    continue
                if frame is None:
                    result = task.result()
                    frame = (
                        {"type": "answer", "answer": result}
                        if "question" in args
                        else {"type": "result", **result}
                    )
                con.send_bytes(json.dumps(frame, ensure_ascii=False).encode())
                if frame["type"] != "keepalive":
                    return
        except Exception:
            return
        finally:
            if task:
                task.cancel()
            con.close()
            self.slots.release()

    def close(self):
        if self.closed:
            return
        self.closed = True
        # 不参与认证：短连立即关闭，唤醒 AF_PIPE / AF_UNIX 阻塞的 accept。
        try:
            Client(self.listener.address, authkey=None).close()
        except (EOFError, OSError):
            pass
        self.listener.close()
        self.temp.cleanup()


# 兼容旧连接器和仅提供澄清工具的工作台。
ClarifyPipe = McpPipe


class Runner:
    def __init__(self, cmd, path, did, send):
        self.cmd = cmd
        self.path = path
        self.did = did
        self.send = send
        self.pending = {}
        self.reads = {}
        self.tools = []
        self.progress = {}
        self.session = None
        self.proc = None
        self.stopping = False

    def keepalive(self, rid):
        callback = self.progress.get(rid)
        if callback and not self.pending[rid].done():
            callback()

    async def ask(self, question, context_hint, progress=None):
        if (
            not isinstance(question, str)
            or not 1 <= len(question.strip()) <= 4000
            or not isinstance(context_hint, str)
            or len(context_hint) > 2000
            or "\0" in question
            or "\0" in context_hint
            or self.pending
        ):
            raise ValueError()
        rid = str(uuid4())
        future = self.pending[rid] = asyncio.get_running_loop().create_future()
        self.progress[rid] = progress
        try:
            await self.send(
                dict(
                    channel="control",
                    type="clarification.request",
                    delegation_id=self.did,
                    request_id=rid,
                    question=question,
                    context_hint=context_hint,
                )
            )
            return await future
        finally:
            self.progress.pop(rid, None)
            self.pending.pop(rid, None)

    async def read_tool(self, name, args):
        if len(self.reads) >= 2 or self.stopping:
            raise ValueError()
        rid = uuid4().hex
        frame = dict(
            channel="control",
            type="mcp.call",
            delegation_id=self.did,
            request_id=rid,
            tool_name=name,
            arguments=args,
        )
        if len(json.dumps(frame, ensure_ascii=False).encode()) > 65536:
            raise ValueError()
        future = self.reads[rid] = asyncio.get_running_loop().create_future()
        try:
            async with asyncio.timeout(15):
                await self.send(frame)
                return await future
        finally:
            self.reads.pop(rid, None)

    async def start(self, env):
        flags = (
            dict(creationflags=subprocess.CREATE_NEW_PROCESS_GROUP)
            if os.name == "nt"
            else dict(start_new_session=True)
        )
        self.proc = await asyncio.create_subprocess_exec(
            *self.cmd,
            cwd=self.path,
            env=env,
            stdin=-1,
            stdout=-1,
            stderr=asyncio.subprocess.DEVNULL,
            limit=524288,
            **flags,
        )
        self.pipe = McpPipe(self.ask, self.read_tool, self.tools)
        self.reader = asyncio.create_task(self.receive())

    @staticmethod
    async def lines(stream):
        # 仅保留一条可转发的帧。丢弃超长记录直至换行，不吞掉同块中的后续 RPC。
        buf = bytearray()
        dropping = False
        while block := await stream.read(65536):
            parts = block.split(b"\n")
            for idx, part in enumerate(parts):
                if not dropping:
                    if len(buf) + len(part) <= 524288:
                        buf.extend(part)
                    else:
                        buf.clear()
                        dropping = True
                if idx < len(parts) - 1:
                    if not dropping and buf.strip():
                        yield bytes(buf)
                    buf.clear()
                    dropping = False
        if not dropping and buf.strip():
            yield bytes(buf)

    async def receive(self):
        try:
            async for raw in self.lines(self.proc.stdout):
                p = json.loads(raw)
                if isinstance(p.get("result"), dict) and "sessionId" in p["result"]:
                    self.session = p["result"]["sessionId"]
                frame = dict(channel="acp", delegation_id=self.did, payload=p)
                if len(json.dumps(frame, ensure_ascii=False).encode()) > 524288:
                    if "id" not in p:
                        continue
                    frame["payload"] = dict(
                        jsonrpc="2.0",
                        id=p["id"],
                        error={"code": -32603, "message": "ACP 帧超过上限"},
                    )
                await self.send(frame)
        finally:
            if not self.stopping:
                await self.send(
                    dict(
                        channel="control",
                        type="workspace.collected",
                        ok=False,
                        delegation_id=self.did,
                        error="ACP exited",
                    )
                )

    async def write(self, p):
        if p.get("method") == "session/new":
            p["params"].update(cwd=str(self.path), mcpServers=[self.pipe.server()])
        data = json.dumps(p, ensure_ascii=False).encode()
        if len(data) > 524288:
            raise ValueError()
        self.proc.stdin.write(data + b"\n")
        await self.proc.stdin.drain()

    async def stop(self, cancel=True):
        if self.stopping or not self.proc:
            return
        self.stopping = True
        for future in (*self.pending.values(), *self.reads.values()):
            if not future.done():
                future.cancel()
        if hasattr(self, "pipe"):
            self.pipe.close()
        if self.proc.returncode is None:
            if cancel and self.session:
                try:
                    await asyncio.wait_for(
                        self.write(
                            dict(
                                jsonrpc="2.0",
                                method="session/cancel",
                                params=dict(sessionId=self.session),
                            )
                        ),
                        1,
                    )
                except (OSError, TimeoutError):
                    pass
            self.proc.stdin.close()
            if cancel:
                try:
                    await asyncio.wait_for(self.proc.wait(), 5)
                except TimeoutError:
                    pass
        if os.name == "nt" and self.proc.returncode is None:
            killer = await asyncio.create_subprocess_exec(
                "taskkill", "/T", "/F", "/PID", str(self.proc.pid), stdout=-3, stderr=-3
            )
            await killer.wait()
        elif os.name != "nt":
            try:
                os.killpg(self.proc.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
        await self.proc.wait()
        if hasattr(self, "reader"):
            await asyncio.gather(self.reader, return_exceptions=True)
