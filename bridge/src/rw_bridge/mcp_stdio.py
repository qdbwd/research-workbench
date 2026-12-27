"""委派专用 stdio 子进程，仅读取本地管道地址与临时认证信息。"""

import json
import os
import runpy
import sys
from concurrent.futures import ThreadPoolExecutor
from multiprocessing.connection import Client
from pathlib import Path
from threading import BoundedSemaphore, Lock

output_lock = Lock()


def emit(line, *, flush=True):
    with output_lock:
        sys.stdout.write(line + "\n")
        sys.stdout.flush()


# 使用绝对路径，在 -I 下也不会从候选工作目录导入代码。
legacy = runpy.run_path(
    str(Path(__file__).with_name("clarify_stdio.py")), init_globals={"print": emit}
)


def exchange(message):
    with Client(os.environ["RW_PIPE"], authkey=bytes.fromhex(os.environ["RW_AUTH"])) as conn:
        conn.send_bytes(json.dumps(message, ensure_ascii=False).encode())
        return json.loads(conn.recv_bytes(65536))


def handle(m):
    method = m["method"]
    if method == "tools/list":
        return {"tools": legacy["handle"](m)["tools"] + exchange({"type": "list"})}
    if method != "tools/call" or m["params"]["name"] == legacy["NAME"]:
        return legacy["handle"](m)
    p = m["params"]
    args = p.get("arguments")
    if args is not None and not isinstance(args, dict):
        raise ValueError()
    reply = exchange(dict(name=p["name"], arguments={} if args is None else args))
    return dict(content=[dict(type="text", text=reply["text"])], isError=reply["is_error"])


def respond(m):
    try:
        result = dict(result=handle(m))
    except Exception:
        result = dict(error=dict(code=-32602, message="工具不可用或委派已结束"))
    emit(json.dumps(dict(jsonrpc="2.0", id=m["id"], **result)))


def main():
    slots = BoundedSemaphore(4)
    with ThreadPoolExecutor(max_workers=4) as pool:
        for line in sys.stdin.buffer:
            if not line.strip():
                continue
            try:
                msg = json.loads(line)
            except (ValueError, RecursionError):
                continue
            if isinstance(msg, dict) and "id" in msg:
                slots.acquire()
                pool.submit(respond, msg).add_done_callback(lambda _: slots.release())


if __name__ == "__main__":
    main()
