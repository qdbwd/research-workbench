"""研发实验的事务外执行端口：单次投递，失联或回执错配由调用方记为 unknown。"""

from __future__ import annotations

import base64
import hashlib
import json
import re
from collections.abc import Callable
from dataclasses import dataclass, field
from threading import Lock
from typing import Protocol
from urllib.parse import urlsplit

import httpx


class RunnerUnavailable(RuntimeError):
    """没有可确认的执行结果，不能自动重投同一尝试。"""


@dataclass(frozen=True, slots=True)
class RunnerRequest:
    attempt_id: str
    verifier_script: str
    verifier_sha256: str
    experiment_script: str
    inputs: dict[str, bytes]
    timeout_seconds: int = 30
    seed: int = 0
    experiment_sha256: str = ""
    helper_files: list = field(default_factory=list)
    asset_mounts: list = field(default_factory=list)
    visibility: dict[str, str] = field(default_factory=dict)
    # 仅供进程内重型物化使用，不进入沙箱协议。
    materialize_code: Callable | None = field(default=None, repr=False, compare=False)


@dataclass(frozen=True, slots=True)
class RunnerResult:
    exit_code: int = 0
    stdout: bytes = b""
    stderr: bytes = b""
    artifacts: dict[str, bytes] = field(default_factory=dict)
    timed_out: bool = False
    cancelled: bool = False
    duration_ms: int = 0
    failure_category: str | None = None
    image_digest: str | None = None


class ExperimentRunner(Protocol):
    def execute(self, request: RunnerRequest) -> RunnerResult: ...
    def cancel(self, attempt_id: str) -> bool: ...
    def health(self) -> bool: ...


def _sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _payload(request: RunnerRequest) -> bytes:
    if not re.fullmatch(r"[a-zA-Z0-9_-]{1,64}", request.attempt_id):
        raise ValueError("非法实验编号")
    if type(request.timeout_seconds) is not int or not 1 <= request.timeout_seconds <= 120:
        raise ValueError("超时秒数须在 1 到 120 之间")
    script_sha256 = _sha(request.experiment_script.encode())
    if request.verifier_sha256 != _sha(request.verifier_script.encode()) or (
        request.experiment_sha256 and request.experiment_sha256 != script_sha256
    ):
        raise ValueError("裁判或实验脚本 SHA256 不匹配")
    if len(request.inputs) > 20 or sum(map(len, request.inputs.values())) > 8 << 20:
        raise ValueError("实验输入文件超限")
    packet = {
        "attempt_id": request.attempt_id,
        **({"helper_files": request.helper_files} if request.helper_files else {}),
        **({"asset_mounts": request.asset_mounts} if request.asset_mounts else {}),
        "timeout_seconds": request.timeout_seconds,
        "verifier": request.verifier_script,
        "verifier_sha256": request.verifier_sha256,
        "experiment": request.experiment_script,
        "experiment_sha256": script_sha256,
        "seed": request.seed,
        "inputs": [
            {
                "name": name,
                "visibility": request.visibility.get(name, "shared"),
                "sha256": _sha(data),
                "data": base64.b64encode(data).decode(),
            }
            for name, data in request.inputs.items()
        ],
    }
    body = json.dumps(packet, ensure_ascii=False, allow_nan=False).encode()
    if len(body) > 16 << 20:
        raise ValueError("实验请求超限")
    return body


def _receipt(attempt_id: str, request_hash: str, body: dict) -> RunnerResult:
    if body["attempt_id"] != attempt_id or body["request_sha256"] != request_hash:
        raise ValueError("执行回执不匹配")
    if (type(body["exit_code"]) is not int or type(body["duration_ms"]) is not int
            or body["duration_ms"] < 0 or type(body["timed_out"]) is not bool
            or type(body["cancelled"]) is not bool or (body["timed_out"] and body["cancelled"])):
        raise ValueError("回执字段非法")
    stdout = base64.b64decode(body["stdout"], validate=True)
    stderr = base64.b64decode(body["stderr"], validate=True)
    if max(len(stdout), len(stderr)) > 256 << 10 or not isinstance(body["artifacts"], dict):
        raise ValueError("回执日志超限或产物字段无效")
    artifacts = {}
    total = len(stdout) + len(stderr)
    for name, encoded in body["artifacts"].items():
        if (not re.fullmatch(r"[\w .()-]{1,135}\.(?:csv|txt|json|png)", name)
                or ".." in name or name != name.strip() or len(name.encode()) > 255 or len(artifacts) >= 128):
            raise ValueError("产物文件名非法或数量超限")
        data = base64.b64decode(encoded, validate=True)
        total += len(data)
        if total > 10 << 20 or len(data) > 4 << 20:
            raise ValueError("产物超限")
        if name.endswith(".png"):
            if len(data) > 2 << 20 or not data.startswith(b"\x89PNG\r\n\x1a\n"):
                raise ValueError("PNG 图表非法")
        else:
            data.decode("utf-8")
        artifacts[name] = data
    return RunnerResult(
        exit_code=body["exit_code"], duration_ms=body["duration_ms"],
        cancelled=body["cancelled"], timed_out=body["timed_out"],
        artifacts=artifacts, stdout=stdout, stderr=stderr,
    )


class HttpSandboxRunner:
    """直连受信的内部服务。禁继承 HTTP 代理、禁跳转、禁重试，令牌不进入异常。"""

    def __init__(self, url: str, token: str):
        parsed = urlsplit(url)
        if (parsed.scheme != "http" or not parsed.hostname or parsed.port is None
                or parsed.username is not None or parsed.query or parsed.fragment
                or parsed.path not in ("", "/") or not token or not token.isascii()
                or any(not 33 <= ord(char) <= 126 for char in token)):
            raise ValueError("沙箱地址或鉴权配置不完整")
        self._url = url.rstrip("/")
        self._token = token

    def _call(self, path: str, data: bytes = b"", timeout: int = 3) -> dict:
        headers = {
            "X-Sandbox-Token": self._token,
            "Content-Type": "application/json",
            "Accept-Encoding": "identity",
        }
        try:
            with httpx.Client(trust_env=False, follow_redirects=False,
                              timeout=httpx.Timeout(timeout, connect=3)) as client:
                with client.stream("GET" if path == "/health" else "POST", self._url + path,
                                   headers=headers, content=data) as response:
                    response.raise_for_status()
                    if response.headers.get("content-encoding", "identity") != "identity":
                        raise ValueError("不接受压缩的沙箱回执")
                    buf = bytearray()
                    for chunk in response.iter_bytes():
                        if len(buf) + len(chunk) > 16 << 20:
                            raise ValueError("沙箱回执超限")
                        buf.extend(chunk)
            result = json.loads(buf)
            if not isinstance(result, dict):
                raise ValueError("沙箱回执不是对象")
            return result
        except (httpx.HTTPError, ValueError, RecursionError):
            raise RunnerUnavailable("沙箱未回复有效回执，请人工核对执行状态") from None

    def verify(self, packet):
        body = json.dumps(packet).encode()
        data = self._call("/verify", body, packet["timeout_seconds"] + 15)
        try:
            return _receipt(packet["attempt_id"], _sha(body), data)
        except (ValueError, TypeError, KeyError):
            raise RunnerUnavailable("裁判回执无效") from None

    def execute(self, request: RunnerRequest) -> RunnerResult:
        body = _payload(request)
        response = self._call("/execute", body, request.timeout_seconds + 15)
        try:
            return _receipt(request.attempt_id, _sha(body), response)
        except (KeyError, TypeError, ValueError):
            raise RunnerUnavailable("沙箱回执校验失败，请人工核对执行状态") from None

    def cancel(self, attempt_id: str) -> bool:
        if not re.fullmatch(r"[a-zA-Z0-9_-]{1,64}", attempt_id):
            raise ValueError("非法实验编号")
        return self._call(f"/cancel/{attempt_id}").get("cancelled") is True

    def health(self) -> bool:
        try:
            return self._call("/health").get("ok") is True
        except RunnerUnavailable:
            return False


class FakeExperimentRunner:
    """仅供离线测试显式注入。模拟持久层防重复投递、未决失联和预取消，不执行脚本。"""

    def __init__(self, callback: Callable[[RunnerRequest], RunnerResult] | None = None):
        self._callback = callback
        self._lock = Lock()
        self.calls: list[RunnerRequest] = []
        self.cancelled: set[str] = set()
        self._claimed: dict[str, str] = {}
        self._receipts: dict[str, RunnerResult] = {}

    def execute(self, request: RunnerRequest) -> RunnerResult:
        key = request.attempt_id
        digest = _sha(_payload(request))
        with self._lock:
            if key in self._claimed:
                if self._claimed[key] != digest or key not in self._receipts:
                    raise RunnerUnavailable("同一运行的输入不同或已有未确认的领取")
                return self._receipts[key]
            self._claimed[key] = digest
            if key in self.cancelled:
                self._receipts[key] = RunnerResult(exit_code=-9, cancelled=True)
                return self._receipts[key]
            self.calls.append(request)
        result = self._callback(request) if self._callback else RunnerResult()
        with self._lock:
            if key in self.cancelled:
                result = RunnerResult(exit_code=-9, cancelled=True)
            self._receipts[key] = result
            return result

    def cancel(self, attempt_id: str) -> bool:
        with self._lock:
            if attempt_id in self._receipts:
                return False
            self.cancelled.add(attempt_id)
            return True

    def health(self) -> bool:
        return True
