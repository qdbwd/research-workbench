"""rw-bridge doctor / run。凭证只从隐藏输入或一次性进程环境获取。"""

import argparse
import asyncio
import getpass
import os
import signal
import sys
from pathlib import Path

from websockets.exceptions import WebSocketException

from . import discovery, ws_client


async def serve(url, root, token, auto_approve=False):
    delay = 1
    token = token.strip()
    if not token:
        print("缺少配对令牌。", file=sys.stderr)
        return 2

    def connected():
        nonlocal delay
        delay = 1

    while True:
        try:
            result = await ws_client.run_once(
                url, token, root, on_connected=connected, auto_approve=auto_approve
            )
            if result == "kicked":
                print("连接已由工作台关闭，请核对配对状态。", file=sys.stderr)
                return 0
        except (OSError, WebSocketException, TimeoutError) as exc:
            status = getattr(getattr(exc, "response", None), "status_code", None)
            closed = getattr(exc, "rcvd", None) or getattr(exc, "sent", None)
            if status in (401, 403) or getattr(closed, "code", None) == 4401:
                print("工作台拒绝连接，请检查配对令牌和连接权限。", file=sys.stderr)
                return 2
        await asyncio.sleep(delay)
        delay = min(delay * 2, 30)


async def run(url, root, token, auto_approve=False):
    task = asyncio.current_task()
    loop = asyncio.get_running_loop()
    previous = {}

    def stop(*_):
        if not task.cancelling():
            loop.call_soon_threadsafe(task.cancel)

    try:
        for name in ("SIGTERM", "SIGBREAK"):
            if sig := getattr(signal, name, None):
                previous[sig] = signal.signal(sig, stop)
        return await serve(url, root, token, auto_approve)
    except asyncio.CancelledError:
        return 0
    finally:
        for sig, handler in previous.items():
            signal.signal(sig, handler)


def main():
    parser = argparse.ArgumentParser(prog="rw-bridge", allow_abbrev=False)
    parser.add_argument("action", choices=["doctor", "run", "mcp"])
    parser.add_argument("--url", default="http://localhost:8787")
    parser.add_argument("--workspace-root", type=Path, default=Path.home() / "rw-workspaces")
    parser.add_argument(
        "--auto-approve", action="store_true", help="仅 run 可用，允许 Antigravity 跳过权限确认"
    )
    args, extra = parser.parse_known_args()
    if extra:
        # 拒绝未知参数，不将误传的令牌写进标准错误。
        parser.error("参数无效，请使用 --help 查看用法")
    if args.action == "mcp":
        from .forward import forward

        if args.auto_approve:
            parser.error("--auto-approve 仅适用于 run")
        forward(args.url)
        return
    if args.action == "doctor":
        if args.auto_approve:
            parser.error("--auto-approve 仅适用于 run")
        for k, path in discovery.discover().items():
            print(k, path or "未发现", discovery.version(path) or "")
        return
    ws_client.endpoint(args.url)
    token = os.environ.pop("RW_BRIDGE_TOKEN", None) or getpass.getpass("配对令牌 ")
    if not token.strip():
        parser.error("缺少令牌")
    if args.auto_approve:
        print(
            "已开启宿主机自动放行模式，仅向 Antigravity 透传 --dangerously-skip-permissions。",
            file=sys.stderr,
        )
    try:
        raise SystemExit(
            asyncio.run(run(args.url, args.workspace_root, token.strip(), args.auto_approve))
        )
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
