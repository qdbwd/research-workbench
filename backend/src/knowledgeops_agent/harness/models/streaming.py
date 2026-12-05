"""同步 worker 接收可中止的异步供应商流。"""

from __future__ import annotations

import asyncio
from atexit import register
from contextlib import aclosing
from queue import Empty, SimpleQueue
from threading import Event, Lock

from anyio.from_thread import BlockingPortal, start_blocking_portal

_portal: BlockingPortal | None = None
_portal_lock = Lock()
_END = object()


def _stream_portal() -> BlockingPortal:
    global _portal
    with _portal_lock:
        if _portal is None:
            # 同一进程中的 SDK 客户端复用连接池。所有流都在同一循环读取，
            # 避免把已连接的 HTTP 客户端移入一次性事件循环。
            context = start_blocking_portal(name="knowledgeops-model-streams")
            _portal = context.__enter__()
            register(context.__exit__, None, None, None)
        return _portal


def consume_stream(client, messages, parameters, receive, tick) -> None:
    """数据库回调仍在调用方线程，HTTP 接收在等待下一片时也能被取消。"""
    astream = getattr(client, "astream", None)
    if not callable(astream) or tick is None:
        # 同步替身仍可沿用原有接口，收到下一片时检查取消并关闭迭代器。
        stream = iter(client.stream(messages, **parameters))
        try:
            for chunk in stream:
                if tick is not None:
                    tick()
                receive(chunk)
        finally:
            if (close := getattr(stream, "close", None)) is not None:
                close()
        return

    chunks = SimpleQueue()
    capacity = asyncio.Semaphore(16)
    closed = Event()

    async def read(*, task_status):
        task_status.started(asyncio.current_task())
        try:
            async with aclosing(astream(messages, **parameters)) as stream:
                while True:
                    await capacity.acquire()
                    try:
                        chunk = await anext(stream)
                    except StopAsyncIteration:
                        return
                    chunks.put(chunk)
        finally:
            closed.set()

    result, reader = _stream_portal().start_task(read)
    loop = reader.get_loop()
    result.add_done_callback(lambda _: chunks.put(_END))
    try:
        while True:
            timeout = tick()
            try:
                chunk = chunks.get(timeout=timeout)
            except Empty:
                continue
            if chunk is _END:
                result.result()
                return
            receive(chunk)
            loop.call_soon_threadsafe(capacity.release)
    finally:
        if not result.done():
            # 取消当前读取任务，使 SDK 清理 HTTP 响应的 finally 仍能 await。
            loop.call_soon_threadsafe(reader.cancel)
            closed.wait(timeout=1)
