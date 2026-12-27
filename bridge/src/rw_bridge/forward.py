"""独立桌面端 stdio 转发。仅允许固定源，不跟随重定向。"""

import json
import os
import re
import sys
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener

from .ws_client import endpoint


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def forward(url):
    endpoint(url)
    token = os.environ.pop("RW_MCP_TOKEN", "")
    if not re.fullmatch(r"rwm_[0-9a-f]{64}", token):
        raise ValueError("请设置有效的 RW_MCP_TOKEN")
    opener = build_opener(ProxyHandler({}), NoRedirect())
    headers = {
        "Authorization": "Bearer " + token,
        "Accept": "application/json, text/event-stream",
        "Content-Type": "application/json",
    }
    for line in sys.stdin.buffer:
        if not line.strip():
            continue
        msg = {}
        try:
            msg = json.loads(line)
            if not isinstance(msg, dict) or len(line) > 5 << 20:
                raise ValueError()
            req = Request(url.rstrip("/") + "/api/workbench-mcp", data=line, headers=headers)
            with opener.open(req, timeout=180) as response:
                raw = response.read(1 << 20)
            if raw.strip():
                reply = json.loads(raw)
                if msg.get("method") == "initialize" and "result" in reply:
                    version = reply["result"].get("protocolVersion")
                    if not isinstance(version, str) or not re.fullmatch(
                        r"\d{4}-\d{2}-\d{2}", version
                    ):
                        raise ValueError()
                    headers["MCP-Protocol-Version"] = version
                print(json.dumps(reply), flush=True)
        except Exception:
            if isinstance(msg, dict) and "id" in msg:
                print(
                    json.dumps(
                        dict(
                            jsonrpc="2.0",
                            id=msg["id"],
                            error=dict(
                                code=-32000, message="转发失败，请检查地址、凭证或服务状态。"
                            ),
                        )
                    ),
                    flush=True,
                )
