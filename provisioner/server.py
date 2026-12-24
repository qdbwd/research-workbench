"""唯一可访问 Docker UDS 的服务。外部只能选择档位、阶段及受管子目录。"""

import hmac
import json
import logging
import os
import re
import struct
import subprocess
import threading
import time
from collections import OrderedDict
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Literal

import httpx
from fastapi import Depends, FastAPI, Header, HTTPException, Query
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field

from knowledgeops_agent.core.runtime_schema import load_profiles, log_chunk

JOB_HISTORY_LIMIT = 4096
DOCKER_TIMEOUT = 12
LOG_LIMIT = 4 << 20
STDERR_TAIL = 64 << 10
TMPFS_OWNER = "uid=65534,gid=65534,mode=0700"


class Input(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)


class Mount(Input):
    alias: str = Field(pattern=r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$")
    subpath: str = Field(pattern=r"^(blobs|bundles)/[a-f0-9]{2}/[a-f0-9]{64}$")
    entry_filename: str | None = Field(default=None, pattern=r"^[^/\\\x00]{1,255}$")
    storage_kind: Literal["file", "bundle"]


class Job(Input):
    attempt_id: str = Field(pattern=r"^[a-zA-Z0-9_-]{1,64}$")
    profile_id: str
    stage: Literal["stage1", "stage2"]
    timeout_seconds: int
    max_output_bytes: int = Field(gt=0)
    seed: int = Field(ge=0, lt=2**32)
    work_subpath: str
    input_subpath: str
    code_subpath: str | None = None
    judge_subpath: str | None = None
    judge_input_subpath: str | None = None
    out_subpath: str | None = None
    export_subpath: str | None = None
    asset_mounts: list[Mount] = Field(max_length=16)


def checked(root, sub):
    p = root
    for part in sub.split("/"):
        p = p / part
        if p.is_symlink() or not p.is_dir():
            raise HTTPException(400, "invalid_subpath")
    return p


def spec_for(j, p, exchange, vault):
    first = j.stage == "stage1"
    if (
        not p
        or not p.image
        or not p.min_timeout_seconds <= j.timeout_seconds <= p.max_timeout_seconds
        or j.max_output_bytes > p.max_output_mb << 20
    ):
        raise HTTPException(400, "invalid_profile")
    expected = {"work", "input"} | ({"code"} if first else {"judge", "judge_input", "out"})
    mounts = []

    def mount(root, sub, target, ro):
        checked(root, sub)
        mounts.append(
            dict(
                Type="volume",
                Source=os.environ.get("ASSET_VOLUME", "knowledgeops-agent_compute-assets")
                if root is vault
                else os.environ.get("EXCHANGE_VOLUME", "knowledgeops-agent_sandbox-exchange"),
                Target="/exp/" + target if target else "/exp",
                ReadOnly=ro,
                VolumeOptions=dict(Subpath=sub, NoCopy=True),
            )
        )

    for key in ("code", "work", "input", "judge", "judge_input", "out"):
        sub = getattr(j, key + "_subpath")
        if sub != (j.attempt_id + "/" + key if key in expected else None):
            raise HTTPException(400, "invalid_subpath")
        if sub:
            mount(exchange, sub, key, key != ("work" if first else "out"))
    if j.export_subpath:
        if not p.supports_export or j.export_subpath != ".exp-staging/" + j.attempt_id:
            raise HTTPException(400, "invalid_export")
        mount(vault, j.export_subpath, "export", not first)
    if len({m.alias for m in j.asset_mounts}) != len(j.asset_mounts):
        raise HTTPException(400, "duplicate_alias")
    for m in j.asset_mounts:
        if (
            m.subpath.split("/")[1] != m.subpath.split("/")[-1][:2]
            or ".." in m.alias
            or (m.storage_kind == "file") != m.subpath.startswith("blobs/")
        ):
            raise HTTPException(400, "invalid_asset")
        mount(vault, m.subpath, "assets/" + m.alias, True)
    # 父卷只含固定引导脚本与空挂载点，绝不把整个 attempt 目录交给候选程序。
    bootstrap = j.attempt_id + "/bootstrap-" + j.stage
    base = exchange / bootstrap
    try:
        base.mkdir()
    except FileExistsError:
        raise HTTPException(409, "already_claimed") from None
    for m in mounts:
        (base / m["Target"].removeprefix("/exp/")).mkdir(parents=True, exist_ok=True)
    script = "code/experiment.py" if first else "judge/verifier.py"
    (base / "runner_bootstrap.py").write_text(
        "import runpy,sys\n"
        + ('sys.path.append("/exp/code")\n' if first else "")
        + f'runpy.run_path("/exp/{script}",run_name="__main__")\n'
    )
    mount(exchange, bootstrap, "", True)
    tmp = {"/tmp": f"rw,noexec,nosuid,nodev,size=256m,{TMPFS_OWNER}"}
    env = {
        **p.env,
        "HOME": "/tmp",
        "EXPERIMENT_SEED": str(j.seed),
        "HF_HUB_OFFLINE": "1",
        "TRANSFORMERS_OFFLINE": "1",
    }
    if p.cache_tmpfs_mb:
        tmp["/exp/cache"] = f"rw,exec,nosuid,nodev,size={p.cache_tmpfs_mb}m,{TMPFS_OWNER}"
        (base / "cache").mkdir()
        env.update(XDG_CACHE_HOME="/exp/cache", TORCHINDUCTOR_CACHE_DIR="/exp/cache/inductor")
        if p.use_triton_cache_env:
            env["TRITON_CACHE_DIR"] = "/exp/cache/triton"
    host = dict(
        NetworkMode="none",
        Init=True,
        ReadonlyRootfs=True,
        CapDrop=["ALL"],
        SecurityOpt=["no-new-privileges:true"],
        Binds=[],
        Privileged=False,
        Memory=p.memory_mb << 20,
        MemorySwap=p.memory_mb << 20,
        NanoCpus=int(p.cpu_cores * 1e9),
        PidsLimit=p.pids_limit,
        ShmSize=p.shm_size_mb << 20,
        Mounts=mounts[::-1],
        Tmpfs=tmp,
        LogConfig=dict(Type="json-file", Config={"max-size": "8m", "max-file": "2"}),
    )
    if p.gpu:
        host["DeviceRequests"] = [dict(Driver="nvidia", Count=1, Capabilities=[["gpu"]])]
    return dict(
        Image=p.image,
        User="65534:65534",
        WorkingDir="/exp",
        Tty=False,
        Entrypoint=["python3", "-P", "-B", "-u", "/exp/runner_bootstrap.py"],
        Cmd=[],
        HostConfig=host,
        Env=[f"{k}={v}" for k, v in env.items()],
        Labels={
            "knowledgeops.managed": "true",
            "knowledgeops.attempt_id": j.attempt_id,
            "knowledgeops.stage": j.stage,
        },
    )


def gpu_info():
    try:
        raw = subprocess.check_output(
            [
                "nvidia-smi",
                "--query-gpu=name,compute_cap,driver_version,memory.total,memory.free",
                "--format=csv,noheader,nounits",
            ],
            timeout=2,
            stderr=subprocess.DEVNULL,
        )
        name, cap, driver, total, free = raw.decode().splitlines()[0].split(", ")
        return dict(
            available=True,
            name=name,
            compute_cap=cap,
            driver_version=driver,
            total_vram_mib=int(total),
            free_vram_mib=int(free),
        )
    except (OSError, subprocess.SubprocessError, ValueError, IndexError):
        return dict(available=False)


def warn_missing_gpu_probe(client):
    """仅补充启动诊断，Docker 的可选信息接口不可用时仍允许 CPU 实验。"""
    if gpu_info()["available"]:
        return
    try:
        info = client.get("/info", timeout=2).raise_for_status().json()
    except (httpx.HTTPError, ValueError):
        return
    runtimes = info.get("Runtimes") if isinstance(info, dict) else None
    if isinstance(runtimes, dict) and "nvidia" in runtimes:
        logging.warning(
            "宿主机已注册 NVIDIA runtime，但实验侧车无法通过 nvidia-smi 探活。"
            "请检查是否挂载了 nvidia-smi，有卡机器请叠加 -f compose.gpu.yaml 启动 sandbox-provisioner。"
        )


def frames(stream):
    buffer = bytearray()
    for chunk in stream:
        buffer.extend(chunk)
        while len(buffer) >= 8:
            channel, sz = struct.unpack_from(">BxxxI", buffer)
            if channel not in (1, 2) or sz > 16 << 20:
                raise ValueError("invalid_frame")
            if len(buffer) < 8 + sz:
                break
            yield channel, bytes(buffer[8 : 8 + sz])
            del buffer[: 8 + sz]
    if buffer:
        raise ValueError("incomplete_frame")


def drain(client, path, log):
    with (
        client.stream("GET", path + "/logs?stdout=true&stderr=true&follow=true", timeout=None) as r,
        log.open("xb", buffering=0) as out,
        log.with_suffix(".stderr.log").open("xb", buffering=0) as err,
    ):
        r.raise_for_status()
        tail = bytearray()
        truncated = False
        stderr_size = 0
        for channel, data in frames(r.iter_bytes()):
            # 进度和报错按实际到达顺序合并。即使展示已截断也继续排空并保留纯错误尾部。
            room = LOG_LIMIT - out.tell()
            if room:
                out.write(data[:room])
            if len(data) > room and not truncated:
                log.with_suffix(".truncated").touch(exist_ok=False)
                truncated = True
            if channel == 2:
                stderr_size += len(data)
                tail.extend(data[-STDERR_TAIL:])
                del tail[:-STDERR_TAIL]
                if err.tell() < LOG_LIMIT:
                    err.write(data[: LOG_LIMIT - err.tell()])
        if stderr_size > LOG_LIMIT:
            err.seek(LOG_LIMIT - STDERR_TAIL)
            err.write(tail)
        if truncated:
            # 字节配额可能截断最后一个 UTF-8 字符。归档和实时读使用同一有效前缀。
            with log.open("rb") as saved:
                saved.seek(-4, os.SEEK_END)
                end = log_chunk(saved.read(), 0, 4, False)["next_offset"]
            out.truncate(LOG_LIMIT - 4 + end)
        return bytes(tail)


def usage(folder):
    total = 0
    # 容器仍在写，不跟随瞬时符号链接。
    for _, _, names, fd in os.fwalk(folder, follow_symlinks=False):
        for name in names:
            try:
                total += os.stat(name, dir_fd=fd, follow_symlinks=False).st_size
            except FileNotFoundError:
                pass
    return total


def destroy(client, path, running):
    def send(method, tail):
        r = client.request(method, path + tail, timeout=DOCKER_TIMEOUT if method == "DELETE" else 4)
        if r.status_code not in (404, 409):
            r.raise_for_status()
        return r

    if running:
        send("POST", "/kill?signal=SIGTERM")
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            r = send("GET", "/json")
            if r.status_code == 404 or not r.json()["State"]["Running"]:
                break
            time.sleep(0.1)
        else:
            send("POST", "/kill?signal=SIGKILL")
    r = send("DELETE", "?force=true&v=true")
    if r.status_code == 409:
        r.raise_for_status()


def classify(state, err):
    if not state.get("ExitCode") and not state.get("OOMKilled"):
        return None
    if re.search(
        r"CUDA out of memory|CUDA (?:driver )?error:\s*out of memory"
        r"|torch(?:\.cuda)?\.OutOfMemoryError|CUBLAS_STATUS_ALLOC_FAILED"
        r"|Free memory on device .* is less than desired GPU memory utilization",
        err,
        re.IGNORECASE,
    ):
        return "gpu_oom"
    if state.get("OOMKilled") or state.get("ExitCode") == 137:
        return "ram_oom"
    return "runtime_error"


class Running:
    def __init__(self, j, exchange, vault):
        self.job = j
        self.folder = exchange / j.attempt_id
        self.export = vault / j.export_subpath if j.export_subpath else None
        self.log = checked(exchange, j.attempt_id + "/logs") / (j.stage + ".log")
        self.cancel = threading.Event()
        self.done = threading.Event()
        self.info = dict(
            job_id=j.attempt_id + "-" + j.stage,
            attempt_id=j.attempt_id,
            stage=j.stage,
            status="running",
            exit_code=None,
            oom_killed=False,
            failure_category=None,
            image_digest=None,
            duration_ms=0,
            output_bytes=0,
            export_bytes=0,
            stderr_tail="",
        )

    def monitor(self, c, path):
        started = time.monotonic()
        state = {}
        failure = None
        error = threading.Event()

        stderr = b""

        def logs():
            nonlocal stderr
            try:
                stderr = drain(c, path, self.log)
            except Exception:
                error.set()

        thread = threading.Thread(target=logs, daemon=True)
        thread.start()
        try:
            while True:
                state = c.get(path + "/json").raise_for_status().json()["State"]
                size = usage(self.export) if self.export else 0
                total = size + usage(self.folder / "work") + usage(self.folder / "out")
                self.info.update(output_bytes=total, export_bytes=size)
                if self.cancel.is_set():
                    failure = "cancelled"
                elif total > self.job.max_output_bytes:
                    failure = "disk_quota_exceeded"
                elif time.monotonic() - started >= self.job.timeout_seconds:
                    failure = "timeout"
                if failure or not state["Running"]:
                    break
                self.cancel.wait(
                    min(2, max(0, self.job.timeout_seconds - (time.monotonic() - started)))
                )
        except Exception:
            failure = "infra_error"
        try:
            if not state.get("Running", True):
                thread.join(10)
            destroy(c, path, state.get("Running", True))
            thread.join(2)
            if error.is_set() or thread.is_alive():
                failure = failure or "infra_error"
            message = stderr.decode(errors="replace")
            failure = failure or classify(state, message)
            status = {None: "completed", "timeout": "timed_out", "cancelled": "cancelled"}.get(
                failure, "failed"
            )
            self.info.update(
                status=status,
                exit_code=state.get("ExitCode"),
                oom_killed=bool(state.get("OOMKilled")),
                failure_category=failure,
                stderr_tail=message,
                duration_ms=int((time.monotonic() - started) * 1000),
            )
        except Exception:
            # 销毁未确认，不发终态。Worker 须按失联路径标 unknown。
            self.info["uncertain"] = True


def create_app(config, token, uds, exchange, vault):
    if not token.strip():
        raise ValueError("missing token")
    profiles = load_profiles(config)
    c = httpx.Client(
        transport=httpx.HTTPTransport(uds=str(uds)), base_url="http://docker", timeout=4
    )
    jobs = {}
    history = OrderedDict()
    lock = threading.Lock()
    stopping = False

    def sweep(attempt=None):
        labels = {"knowledgeops.managed": "true"}
        if attempt:
            labels.update(
                {"knowledgeops.attempt_id": attempt.attempt_id, "knowledgeops.stage": attempt.stage}
            )
        query = {
            "filters": json.dumps({"label": [f"{k}={v}" for k, v in labels.items()]}),
            "all": "1",
        }
        for container in c.get("/containers/json", params=query).raise_for_status().json():
            if all((container.get("Labels") or {}).get(k) == v for k, v in labels.items()):
                destroy(c, "/containers/" + container["Id"], True)

    def retire(key, run):
        with lock:
            jobs.pop(key, None)
            history[key] = run
            while len(history) > JOB_HISTORY_LIMIT:
                history.popitem(last=False)
            run.done.set()

    @asynccontextmanager
    async def lifespan(app):
        nonlocal stopping
        try:
            sweep()
            warn_missing_gpu_probe(c)
            yield
        finally:
            # 注册和停机共用同一把短锁。等待时释放锁，让 monitor 能完成销毁及回执。
            with lock:
                stopping = True
                active = list(jobs.values())
                for run in active:
                    run.cancel.set()
            deadline = time.monotonic() + 8
            for run in active:
                run.done.wait(max(0, deadline - time.monotonic()))
            c.close()

    def auth(x_provisioner_token: str = Header("")):
        if not hmac.compare_digest(token.encode(), x_provisioner_token.encode()):
            raise HTTPException(401)

    app = FastAPI(
        lifespan=lifespan,
        dependencies=[Depends(auth)],
        docs_url=None,
        openapi_url=None,
        redoc_url=None,
    )

    @app.exception_handler(RequestValidationError)
    async def invalid(request, exc):
        return JSONResponse({"detail": "invalid_request"}, 400)

    @app.get("/health")
    def health():
        version = c.get("/version").raise_for_status().json()["ApiVersion"]
        ok = tuple(map(int, version.split("."))) >= (1, 45)
        with lock:
            active = sum(not x.done.is_set() for x in jobs.values())
        return dict(
            ok=ok, docker_ok=ok, docker_api_version=version, active_jobs=active, gpu=gpu_info()
        )

    @app.get("/profiles")
    def listing():
        images = {
            tag: i["Id"]
            for i in c.get("/images/json").raise_for_status().json()
            for tag in (i.get("RepoTags") or []) + (i.get("RepoDigests") or [])
        }
        gpu = gpu_info()
        result = []
        for p in profiles.values():
            state = (
                "image_missing"
                if p.image and p.image not in images
                else "gpu_unavailable"
                if p.gpu and not gpu["available"]
                else "ready"
            )
            result.append(
                dict(
                    id=p.id,
                    availability=state,
                    unavailable_reason=None if state == "ready" else state,
                    image_digest=images.get(p.image),
                )
            )
        return result

    def find(key):
        with lock:
            run = jobs.get(key) or history.get(key)
        if not run:
            raise HTTPException(404)
        if run.info.get("uncertain"):
            raise HTTPException(503)
        return run

    @app.post("/jobs", status_code=201)
    def start(j: Job):
        key = j.attempt_id + "-" + j.stage
        with lock:
            if stopping:
                raise HTTPException(503)
            if key in jobs or key in history:
                raise HTTPException(409, "already_claimed")
            spec = spec_for(j, profiles.get(j.profile_id), exchange, vault)
            run = jobs[key] = Running(j, exchange, vault)
        path = None
        try:
            version = c.get("/version").raise_for_status().json()["ApiVersion"]
            if tuple(map(int, version.split("."))) < (1, 45):
                raise HTTPException(503)
            cid = (
                c.post("/containers/create", json=spec, timeout=DOCKER_TIMEOUT)
                .raise_for_status()
                .json()["Id"]
            )
            path = "/containers/" + cid
            c.post(path + "/start", timeout=DOCKER_TIMEOUT).raise_for_status()
            run.info["image_digest"] = c.get(path + "/json").raise_for_status().json()["Image"]

            def monitor():
                try:
                    run.monitor(c, path)
                finally:
                    retire(key, run)

            threading.Thread(target=monitor, daemon=True).start()
        except Exception:
            # 创建响应可能遗失，保留防重记录并要求人工确认。不要留下永远运行的假任务。
            run.info["uncertain"] = True
            try:
                if path:
                    destroy(c, path, True)
                else:
                    # 创建可能已经成功但响应丢失，不能清扫其他实验或本实验另一个阶段。
                    sweep(j)
            except (httpx.HTTPError, ValueError, KeyError):
                pass
            finally:
                retire(key, run)
            raise HTTPException(503) from None
        return dict(job_id=key, status="running", image_digest=run.info["image_digest"])

    @app.get("/jobs/{key}")
    def status(key: str):
        return find(key).info

    @app.post("/jobs/{key}/cancel")
    def stop(key: str):
        run = find(key)
        run.cancel.set()
        if not run.done.wait(12):
            raise HTTPException(503)
        return find(key).info

    @app.get("/jobs/{key}/logs")
    def logs(key: str, offset: int = Query(0, ge=0), limit: int = Query(65536, ge=1024, le=262144)):
        run = find(key)
        raw = run.log.read_bytes() if run.log.exists() else b""
        return log_chunk(
            raw,
            offset,
            limit,
            run.done.is_set(),
            truncated=run.log.with_suffix(".truncated").exists(),
        )

    return app


def application():
    if os.environ.get("SANDBOX_PROVISIONER_ENABLED") != "true":
        raise RuntimeError("disabled")
    return create_app(
        "/profiles.json",
        os.environ["SANDBOX_PROVISIONER_TOKEN"],
        "/var/run/docker.sock",
        Path("/data/sandbox-exchange"),
        Path("/data/compute-assets"),
    )
