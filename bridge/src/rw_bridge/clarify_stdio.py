"""独立 MCP stdio 子进程。仅能向本次委派的本地管道发送一条受限问题。"""

import json
import os
import sys
from multiprocessing.connection import Client

NAME = "ask_research_workbench"


def handle(m):
    method = m["method"]
    if method == "initialize":
        return dict(
            protocolVersion=m["params"]["protocolVersion"],
            capabilities={"tools": {}},
            serverInfo=dict(name="research", version="1"),
        )
    if method == "tools/list":
        return {
            "tools": [
                dict(
                    name=NAME,
                    description="向研发工作台询问依据或请求人工澄清",
                    annotations=dict(
                        readOnlyHint=True,
                        destructiveHint=False,
                        idempotentHint=False,
                        openWorldHint=False,
                    ),
                    inputSchema={
                        "type": "object",
                        "properties": {
                            "question": {"type": "string", "maxLength": 4000},
                            "context_hint": {"type": "string", "maxLength": 2000},
                        },
                        "required": ["question"],
                        "additionalProperties": False,
                    },
                )
            ]
        }
    if method == "ping":
        return {}
    p = m["params"]
    if method != "tools/call" or p["name"] != NAME:
        raise ValueError()
    args = p["arguments"]
    with Client(os.environ["RW_PIPE"], authkey=bytes.fromhex(os.environ["RW_AUTH"])) as conn:
        conn.send_bytes(
            json.dumps(
                dict(question=args["question"], context_hint=args.get("context_hint", "")),
                ensure_ascii=False,
            ).encode()
        )
        token = (p.get("_meta") or {}).get("progressToken")
        progress = 0
        while True:
            frame = json.loads(conn.recv_bytes(65536))
            if frame["type"] == "answer":
                return {"content": [{"type": "text", "text": frame["answer"]}]}
            if frame["type"] != "keepalive":
                raise ValueError("澄清已取消")
            if isinstance(token, (str, int, float)) and not isinstance(token, bool):
                progress += 1
                print(
                    json.dumps(
                        dict(
                            jsonrpc="2.0",
                            method="notifications/progress",
                            params=dict(progressToken=token, progress=progress),
                        )
                    ),
                    flush=True,
                )


def main():
    for line in sys.stdin.buffer:
        if not line.strip():
            continue
        m = json.loads(line)
        if "id" not in m:
            continue
        try:
            result = dict(result=handle(m))
        except Exception:
            result = dict(error={"code": -32602, "message": "澄清不可用或任务已结束"})
        print(json.dumps(dict(jsonrpc="2.0", id=m["id"], **result)), flush=True)


if __name__ == "__main__":
    main()
