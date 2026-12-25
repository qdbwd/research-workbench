"""仅从标准输入读一次性令牌。真实 WS、MCP、Git，外部程序使用离线 ACP 对端。"""

import asyncio
import json
import subprocess
import sys
import time
from pathlib import Path


def emit(**frame):
    print(json.dumps(dict(jsonrpc="2.0", **frame)), flush=True)


def clarify(server, question, expected):
    body = dict(
        id=1,
        jsonrpc="2.0",
        method="tools/call",
        params={"name": "ask_research_workbench", "arguments": {"question": question}},
    )
    data = subprocess.check_output(
        [server["command"], *server["args"]],
        input=json.dumps(body).encode(),
        env={e["name"]: e["value"] for e in server["env"]},
        timeout=55,
    )
    assert json.loads(data)["result"]["content"][0]["text"] == expected


def offline_acp(root):
    for line in sys.stdin:
        req = json.loads(line)
        method = req.get("method")
        if method == "initialize":
            result = {"protocolVersion": 1}
        elif method == "session/new":
            server = req["params"]["mcpServers"][0]
            result = {"sessionId": "offline"}
        elif method == "session/prompt":
            text = req["params"]["prompt"][0]["text"]
            if Path.cwd().name == "verifier":
                Path("verifier.py").write_text(
                    "import json\nopen('out/metrics.json','w').write(json.dumps({'score': 0.86}))\n"
                )
            elif "等待用户决定" in text:
                continue
            elif "只保留一项变量" in text:
                Path("experiment.py").write_text("import score\nprint(score.recall)\n")
                Path("score.py").write_text("recall = 0.86\n")
            elif "作废演练" in text:
                Path("experiment.py").write_text("print('baseline')\n")
            else:
                clarify(server, "训练数据的标签列是什么？", "使用 relevance_label")
                clarify(server, "能否调整主指标为准确率？", "保持召回率")
                for kind in ("reject_once", "allow_always"):
                    emit(
                        id=42,
                        method="session/requestPermission",
                        params=dict(
                            sessionId="offline",
                            toolCall={"title": "python -m py_compile experiment.py"},
                            options=[
                                dict(name="检查", kind=k, optionId=k + "-id")
                                for k in ("allow_always", "reject_always", "reject_once")
                            ],
                        ),
                    )
                    assert (
                        json.loads(next(sys.stdin))["result"]["outcome"]["optionId"] == kind + "-id"
                    )
                for _ in range(600):
                    if (root / "steered").exists():
                        break
                    time.sleep(0.1)
                else:
                    raise TimeoutError()
            result = {"stopReason": "end_turn"}
        else:
            continue
        emit(id=req["id"], result=result)


async def connect(root):
    sys.path.insert(0, "/workspace/bridge/src")
    from rw_bridge.ws_client import run_once

    commands = {"antigravity": [sys.executable, str(Path(__file__).resolve()), str(root), "acp"]}
    async with asyncio.TaskGroup() as group:
        client = group.create_task(
            run_once("http://127.0.0.1:8001", sys.stdin.readline().strip(), root / "host", commands)
        )
        while not client.done() and not (root / "disconnect").exists():
            await asyncio.sleep(0.1)
        client.cancel()


if __name__ == "__main__":
    path = Path(sys.argv[1])
    if len(sys.argv) > 2:
        offline_acp(path)
    else:
        asyncio.run(connect(path))
