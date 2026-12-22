"""只在 sandbox_net 提供受鉴权的无状态计算；不持久化脚本、日志和输入。"""

import base64
import contextlib
import hashlib
import hmac
import json
import os
import re
import selectors
import shutil
import signal
import socket
import stat
import subprocess
import sys
import threading
import time
import unicodedata
from collections import OrderedDict
from dataclasses import dataclass
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

if __package__:
    from . import driver
else:  # 镜像以 python server.py 直接启动。
    import driver

VAULT = Path("/data/compute-assets")
EXCHANGE = Path("/data/sandbox-exchange")
ROOT = Path("/run/exp")
DRIVER = Path(__file__).with_name("driver.py").resolve()
LOG_LIMIT = 256 << 10
MAX = int(os.getenv("SANDBOX_MAX_CONCURRENCY", "2"))
if MAX not in (1, 2):
    raise ValueError("沙箱并发仅支持 1 或 2")
SLOTS = threading.BoundedSemaphore(MAX)
TOKEN = os.environ.get("SANDBOX_TOKEN", "").encode()
CHILD_ENV = {
    "PATH": "/usr/local/bin:/usr/bin:/bin", "HOME": "/tmp", "MPLBACKEND": "Agg",
    "OPENBLAS_NUM_THREADS": "1", "OMP_NUM_THREADS": "1", "PYTHONDONTWRITEBYTECODE": "1",
    "PYTHONUNBUFFERED": "1",
}


@dataclass
class Job:
    process: subprocess.Popen | None = None
    cancelled: bool = False
    done: bool = False

    def stop(self):
        if self.process:
            with contextlib.suppress(ProcessLookupError):
                os.killpg(self.process.pid, signal.SIGKILL)


LOCK = threading.Lock()
ACTIVE: dict[str, Job] = {}
# 永久防重由 PG 承担。仅保存近期终止标记，弥合取消先于 HTTP 抵达的窗口，不存原始回执。
CLOSED: OrderedDict[str, bool] = OrderedDict()


def close(key: str, cancelled: bool):
    CLOSED[key] = cancelled
    if len(CLOSED) > 4096:
        CLOSED.popitem(last=False)


def cancel(key: str) -> bool:
    with LOCK:
        if key in CLOSED:
            return CLOSED[key]
        job = ACTIVE.get(key)
        if job is None:
            close(key, True)
            return True
        if not job.done:
            job.cancelled = True
            job.stop()
        return job.cancelled


def install(path: Path, data: bytes, sha: str):
    if hashlib.sha256(data).hexdigest() != sha:
        raise ValueError("digest")
    with path.open("xb") as file:
        file.write(data)
    path.chmod(0o444)


def prepare(root: Path, packet: dict):
    if (type(packet["timeout_seconds"]) is not int or not 1 <= packet["timeout_seconds"] <= 120
            or type(packet["seed"]) is not int or not 0 <= packet["seed"] < 2**32
            or not isinstance(packet["inputs"], list) or len(packet["inputs"]) > 20):
        raise ValueError("bounds")
    for stem, folder in (("experiment", "code"), ("verifier", "judge")):
        script = packet[stem].encode()
        if not 0 < len(script) <= 256 << 10:
            raise ValueError("script")
        directory = root / folder
        directory.mkdir()
        install(directory / f"{stem}.py", script, packet[f"{stem}_sha256"])
        if stem == "experiment":
            for item in packet.get("helper_files", []):
                parts = item["path"].split("/")
                if len(parts) > 6 or any(not x or x.startswith(".") or "\\" in x for x in parts):
                    raise ValueError("invalid_helper_path")
                dest = directory.joinpath(*parts)
                dest.parent.mkdir(parents=True, exist_ok=True)
                install(dest, item["content"].encode(), item["sha256"])
        directory.chmod(0o555)
    directories = {"shared": root / "input", "verifier_only": root / "judge_input"}
    manifests = {}
    for directory in directories.values():
        directory.mkdir()
        manifests[directory] = []
    names, total = {"manifest.json"}, 0
    for item in packet["inputs"]:
        name = item["name"]
        visibility = item.get("visibility", "shared")
        if visibility not in ("shared", "verifier_only"):
            raise ValueError("input_visibility")
        inputs = directories[visibility]
        if (not isinstance(name, str) or not name or name == "." or ".." in name or "/" in name
                or "\\" in name or not name.isprintable() or len(name.encode()) > 200
                or name != unicodedata.normalize("NFKC", name) or name.casefold() in names):
            raise ValueError("input_name")
        data = base64.b64decode(item["data"], validate=True)
        total += len(data)
        if total > 8 << 20:
            raise ValueError("input_size")
        install(inputs / name, data, item["sha256"])
        names.add(name.casefold())
        manifests[inputs].append({"name": name, "bytes": len(data), "sha256": item["sha256"]})
    # 清单分开生成，候选程序不应获得留出集的任何元数据。
    for inputs, files in manifests.items():
        manifest = json.dumps({"seed": packet["seed"], "files": files}, ensure_ascii=False).encode()
        install(inputs / "manifest.json", manifest, hashlib.sha256(manifest).hexdigest())
        inputs.chmod(0o555)
    for name in ("work", "out"):
        (root / name).mkdir()
        (root / name).chmod(0o755)
    for name in (".scratch_exp", ".scratch_ver"):
        (root / name).mkdir(mode=0o700)
    link_assets(root, packet, False)
    root.chmod(0o555)


def trusted_dir(root, subpath):
    folder = root
    for part in subpath.split("/"):
        folder = folder / part
        if folder.is_symlink() or not folder.is_dir():
            raise ValueError("invalid_mount")
    return folder


def link_assets(root, packet, judge):
    items=packet.get("asset_mounts",[])
    if not isinstance(items,list) or len(items)>16:
        raise ValueError("asset_mounts")
    aliases=set()
    visibility={}
    # 两阶段统一校验全部元数据，创建任何别名之前就拒绝可见性冲突。
    for item in items:
        alias, sub = item["alias"], item["subpath"]
        scope=item.get("visibility","shared")
        if (scope not in ("shared","verifier_only") or alias in aliases
            or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,63}",alias)
            or not re.fullmatch(r"(?:blobs|bundles)/[0-9a-f]{2}/[0-9a-f]{64}",sub)
            or sub.split("/")[1]!=sub.split("/")[-1][:2]
            or visibility.setdefault(sub,scope)!=scope):
            raise ValueError("asset")
        aliases.add(alias)
    folder = root / "assets"
    folder.mkdir(exist_ok=True)
    for item in items:
        if (item.get("visibility","shared")=="verifier_only")==judge:
            (folder/item["alias"]).symlink_to(trusted_dir(VAULT,item["subpath"]))


def prepare_verify(root, packet):
    key = packet["attempt_id"]
    if type(packet["timeout_seconds"]) is not int or not 1 <= packet["timeout_seconds"] <= 120:
        raise ValueError("timeout")
    for name in ("work", "judge", "judge_input", "input"):
        sub = key + "/" + name
        if packet.get(name + "_subpath", sub) != sub:
            raise ValueError("invalid_exchange")
        (root / name).symlink_to(trusted_dir(EXCHANGE, sub))
    if packet["out_subpath"] != key + "/out":
        raise ValueError("invalid_out")
    # 交换卷只读，评分产物从本地临时目录经原回执通道返回。
    (root / "out").mkdir()
    (root / ".scratch_ver").mkdir()
    link_assets(root, packet, False)
    link_assets(root, packet, True)
    root.chmod(0o555)


def collect(out: Path, total: int = 0) -> dict[str, bytes]:
    """子进程组退出后才读取受限的扁平目录；任何违规均拒收整轮。"""
    files = {}
    with os.scandir(out) as entries:
        for entry in entries:
            path = Path(entry.path)
            if (entry.is_symlink() or not entry.is_file(follow_symlinks=False)
                    or path.resolve().parent != out.resolve() or len(files) >= 128
                    or ".." in entry.name or entry.name != entry.name.strip()
                    or not re.fullmatch(r"[\w .()-]{1,135}\.(?:csv|txt|json|png)", entry.name)):
                raise ValueError("unsafe_output")
            limit = (2 if path.suffix == ".png" else 4) << 20
            with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as f:
                info = os.fstat(f.fileno())
                if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_size > limit:
                    raise ValueError("unsafe_output")
                data = f.read(limit + 1)
            total += len(data)
            if len(data) > limit or total > 10 << 20:
                raise ValueError("unsafe_output")
            if path.suffix == ".png":
                if not data.startswith(b"\x89PNG\r\n\x1a\n"):
                    raise ValueError("unsafe_output")
            else:
                data.decode("utf-8")
            files[path.name] = data
    return files


def validate_work(work: Path) -> None:
    """实验进程组已清场且下一阶段只读：只允许扁平、单链接、总量有界的普通文件。"""
    total = 0
    with os.scandir(work) as entries:
        for count, entry in enumerate(entries, 1):
            info = entry.stat(follow_symlinks=False)
            total += info.st_size
            if (not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or count > 128
                    or info.st_size > 4 << 20 or total > 10 << 20):
                raise ValueError("unsafe_work")


def finish_group(job: Job, proc: subprocess.Popen, logs: list[bytearray]) -> None:
    """回收组长前终止整组，避免 PID 复用。确认组已消失才排空尾日志、移交文件。"""
    with LOCK:
        job.stop()
        job.process = None
    with proc.stdout, proc.stderr:
        proc.wait()
        # Compose 的 init 负责回收孤儿；若无法确认清场，绝不继续启动裁判。
        grace = time.monotonic() + 0.5
        while True:
            try:
                os.killpg(proc.pid, 0)
            except ProcessLookupError:
                break
            if time.monotonic() >= grace:
                raise OSError("沙箱阶段未完成回收")
            time.sleep(0.005)
        for pipe, log in zip((proc.stdout, proc.stderr), logs, strict=True):
            # 所有写端都已关闭。恢复阻塞后读至 EOF 或配额，避免丢失与 pidfd 同时就绪的尾部。
            if len(log) < LOG_LIMIT:
                os.set_blocking(pipe.fileno(), True)
                log.extend(pipe.read(LOG_LIMIT - len(log)))


def run_stage(root: Path, stage: str, digest: str, job: Job, deadline: float,
              logs: list[bytearray]) -> tuple[int, bool]:
    """两阶段共用同一请求的取消标记、单调时钟截止点及两路日志配额。"""
    with LOCK:
        if job.cancelled:
            return -9, False
        if time.monotonic() >= deadline:
            return -9, True
        proc = job.process = subprocess.Popen(
            [sys.executable, "-I", "-B", "-u", str(DRIVER), stage, digest],
            cwd=root, start_new_session=True, env=CHILD_ENV, stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        )
    timed_out = False
    try:
        with selectors.DefaultSelector() as events, contextlib.ExitStack() as stack:
            pidfd = os.pidfd_open(proc.pid)
            stack.callback(os.close, pidfd)
            events.register(pidfd, selectors.EVENT_READ)
            for pipe, log in zip((proc.stdout, proc.stderr), logs, strict=True):
                os.set_blocking(pipe.fileno(), False)
                events.register(pipe, selectors.EVENT_READ, log)
            while True:
                left = deadline - time.monotonic()
                if left <= 0:
                    timed_out = True
                    break
                ready = events.select(left)
                if any(key.fd == pidfd for key, _ in ready):
                    break
                for key, _ in ready:
                    chunk = os.read(key.fd, 65536)
                    if chunk:
                        key.data.extend(chunk[:LOG_LIMIT - len(key.data)])
                    else:
                        events.unregister(key.fd)
    finally:
        finish_group(job, proc, logs)
    return (-9 if timed_out else proc.returncode), timed_out


def run(root: Path, packet: dict, job: Job):
    started = time.monotonic()
    deadline = started + packet["timeout_seconds"]
    logs = [bytearray(), bytearray()]
    if packet.get("_verify"):
        code, timed_out = run_stage(
            root, "verifier", packet["verifier_sha256"], job, deadline, logs
        )
    else:
        code, timed_out = run_stage(root, "experiment", packet["experiment_sha256"], job, deadline, logs)
        if code == 0 and not job.cancelled:
            try:
                validate_work(root / "work")
            except (ValueError, OSError):
                code = 1
                logs[1][:] = (b"unsafe_work\n" + logs[1])[:LOG_LIMIT]
            else:
                link_assets(root, packet, True)
                code, timed_out = run_stage(
                    root, "verifier", packet["verifier_sha256"], job, deadline, logs,
                )
    with LOCK:
        job.done = True
        if job.cancelled:
            code, timed_out = -9, False
    return code, timed_out, round((time.monotonic() - started) * 1000), logs


def b64(data):
    return base64.b64encode(data).decode()


def execute(raw: bytes, packet: dict, *, verify=False):
    packet = {**packet, "_verify": verify}
    key = packet["attempt_id"]
    if not re.fullmatch(r"[a-zA-Z0-9_-]{1,64}", key):
        raise ValueError("attempt_id")
    root = ROOT / key
    with LOCK:
        if key in ACTIVE or CLOSED.get(key) is False:
            return 409, {"error": "already_claimed"}
        job = ACTIVE[key] = Job(cancelled=CLOSED.pop(key, False))
    try:
        root.mkdir(mode=0o700)
        try:
            (prepare_verify if verify else prepare)(root, packet)
            code, timed_out, duration_ms, logs = run(root, packet, job)
            artifacts = {}
            if not code and not (timed_out or job.cancelled):
                try:
                    artifacts = collect(root / "out", sum(map(len, logs)))
                except (ValueError, OSError):
                    code = 1
                    logs[1][:] = b"unsafe_output\n" + logs[1][:LOG_LIMIT - 14]
            return 200, {
                "attempt_id": key, "request_sha256": hashlib.sha256(raw).hexdigest(),
                "exit_code": code, "duration_ms": duration_ms, "timed_out": timed_out,
                "cancelled": job.cancelled, "stdout": b64(logs[0]), "stderr": b64(logs[1]),
                "artifacts": {name: b64(data) for name, data in artifacts.items()},
            }
        finally:
            root.chmod(0o700)
            for name in ("input", "judge_input", "code", "judge"):
                if not (root/name).is_symlink() and (root / name).exists():
                    (root / name).chmod(0o700)
            shutil.rmtree(root)
    finally:
        with LOCK:
            ACTIVE.pop(key)
            close(key, False)


def network_check() -> dict[str, bool]:
    """仅供显式隔离验收：内核 UDP 路由选择不发送数据；不连数据库或缓存。"""
    found = {}
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as probe:
        try:
            probe.connect(("192.0.2.1", 443))  # TEST-NET-1，非真实外网目标
            found["has_egress_route"] = True
        except OSError:
            found["has_egress_route"] = False
    for service in ("postgres", "redis"):
        try:
            socket.getaddrinfo(service, None)
            found[service + "_visible"] = True
        except socket.gaierror:
            found[service + "_visible"] = False
    return found


def support() -> dict:
    """探测当前容器实际可用的内核 ABI 和动态库，不卷入外部连接。"""
    try:
        abi = driver.landlock_abi()
    except (OSError, RuntimeError, AttributeError):
        abi = 0
    try:
        driver.load_seccomp()
        seccomp = True
    except (OSError, AttributeError):
        seccomp = False
    errors = []
    if abi < 6:
        errors.append("需要 Linux >= 6.12 且启用 Landlock ABI >= 6")
    if not seccomp:
        errors.append("libseccomp.so.2 不可用")
    return {"ok": not errors, "reason": "；".join(errors), "landlock_abi": abi, "libseccomp": seccomp}


class Handler(BaseHTTPRequestHandler):
    timeout = 12

    def log_message(self, *args):
        # 不写入请求头、原始 URI 或任何提交内容。
        pass

    def authorized(self):
        supplied = self.headers.get_all("X-Sandbox-Token") or []
        return TOKEN and len(supplied) == 1 and hmac.compare_digest(supplied[0].encode(), TOKEN)

    def reply(self, code, payload):
        data = json.dumps(payload, separators=(",", ":")).encode()
        self.send_response(code)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        if not self.authorized():
            return self.reply(401, {})
        if self.path != "/health":
            return self.reply(404, {})
        routes = Path("/proc/net/route").read_text().splitlines()[1:]
        default_route = any(line.split()[1] == "00000000" for line in routes)
        check = self.headers.get("X-Sandbox-Check-Network") == "1" and not default_route
        self.reply(200, {
            **support(), "uid": os.getuid(), "max_concurrency": MAX, "active": len(ACTIVE),
            "workdirs": sum(1 for _ in ROOT.iterdir()),
            "default_route": default_route,
            **({"isolation": network_check()} if check else {}),
        })

    def do_POST(self):
        if not self.authorized():
            return self.reply(401, {})
        if match := re.fullmatch(r"/cancel/([a-zA-Z0-9_-]{1,64})", self.path):
            return self.reply(200, {"cancelled": cancel(match[1])})
        if self.path not in ("/execute","/verify"):
            return self.reply(404, {})
        if not support()["ok"]:
            return self.reply(503, {"error": "sandbox_unavailable"})
        lengths = self.headers.get_all("Content-Length") or []
        if (self.headers.get("Transfer-Encoding") or len(lengths) != 1
                or not re.fullmatch(r"[0-9]{1,8}", lengths[0]) or not 0 < int(lengths[0]) <= 16 << 20):
            return self.reply(413, {})
        with SLOTS:
            try:
                data = self.rfile.read(int(lengths[0]))
                if len(data) != int(lengths[0]):
                    raise ValueError("incomplete_request")
                code, result = execute(data, json.loads(data), verify=self.path == "/verify")
            except (TypeError, KeyError, AttributeError, ValueError, RecursionError):
                return self.reply(400, {"error": "invalid_request"})
            except OSError:
                return self.reply(503, {"error": "sandbox_unavailable"})
            self.reply(code, result)


if __name__ == "__main__":
    enabled = os.environ.get("SANDBOX_ENABLED", "true").lower() in {"true", "1", "yes", "on"}
    if not enabled or not TOKEN.strip():
        # 关闭时不监听任何端口，避免强制要求普通离线部署生成令牌。
        signal.pause()
    elif os.getuid() != 65534 or os.getgid() != 65534:
        sys.exit("启用时必须配置沙箱令牌并以非特权用户运行")
    else:
        # 只用于受鉴权的网络诊断，单次解析至多一轮；不传给脚本。
        os.environ["RES_OPTIONS"] = "timeout:1 attempts:1"
        ThreadingHTTPServer(("0.0.0.0", 8090), Handler).serve_forever()
