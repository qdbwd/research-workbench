"""一次性容器派发与两个互斥的裁判入口。HTTP 和磁盘扫描均在控制事务外执行。"""

import hashlib
import json
import os
import stat
import time
from concurrent.futures import Future, wait
from dataclasses import replace
from pathlib import Path
from threading import Thread

import httpx

from knowledgeops_agent.assets import AssetError
from knowledgeops_agent.assets.sampler import safe_path
from knowledgeops_agent.assets.vault import directory
from knowledgeops_agent.core import runtime_profiles as rt

from .code_bundle import PgImmutableCodeSource, install
from .runners import RunnerResult, RunnerUnavailable


def prepare_dirs(exchange, vault, eid, exports):
    root = Path(exchange) / eid
    stage = Path(vault) / ".exp-staging" / eid
    for path in [root] + ([stage] if exports else []):
        with directory("/", path.absolute().parts[1:-1], True) as parent:
            os.mkdir(eid, 0o755, dir_fd=parent)
            os.fsync(parent)
    for name in ("input", "work", "code", "out", "logs"):
        (root / name).mkdir()
    for path in [root / "work", root / "out"] + ([stage] if exports else []):
        os.chown(path, 65534, 65534)
        path.chmod(0o700)
    return root, stage if exports else None


def scan(path, *, digest=False):
    files = []

    def walk(fd, prefix):
        for name in os.listdir(fd):
            rel = prefix + name
            safe_path(rel)
            info = os.stat(name, dir_fd=fd, follow_symlinks=False)
            if stat.S_ISDIR(info.st_mode):
                with directory(fd, [name]) as child:
                    walk(child, rel + "/")
            elif stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and len(files) < 10000:
                entry = dict(path=rel, size=info.st_size)
                if digest:
                    with os.fdopen(
                        os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=fd), "rb"
                    ) as f:
                        if not os.path.samestat(info, os.fstat(f.fileno())):
                            raise AssetError(422, "unsafe_path")
                        entry["sha256"] = hashlib.file_digest(f, "sha256").hexdigest()
                        os.fsync(f.fileno())
                files.append(entry)
            else:
                raise AssetError(422, "unsafe_path")
        if digest:
            os.fsync(fd)

    with directory("/", path.absolute().parts[1:]) as fd:
        walk(fd, "")
    return files


def run_job(settings, packet, control):
    key = packet["attempt_id"] + "-" + packet["stage"]
    url = "/jobs/" + key
    with rt.connection(settings) as client:
        if control(packet["stage"], key):
            return dict(status="cancelled", failure_category="cancelled", exit_code=-1)
        try:
            # 只重试状态读取和幂等取消，创建请求绝不重发。
            r = client.post("/jobs", json=packet, timeout=35)
            if r.status_code == 400:
                return dict(status="failed", failure_category="infra_error", exit_code=-1)
            if r.raise_for_status().json()["job_id"] != key:
                raise ValueError("job_id")
            deadline = time.monotonic() + packet["timeout_seconds"] + 30
            failures = 0
            while time.monotonic() < deadline:
                try:
                    if control(packet["stage"], key):
                        result = client.post(url + "/cancel", timeout=22)
                    else:
                        result = client.get(url)
                    data = result.raise_for_status().json()
                except httpx.HTTPError:
                    failures += 1
                    if failures >= 3:
                        break
                    time.sleep(0.4)
                    continue
                failures = 0
                if (
                    data["job_id"] != key
                    or data["attempt_id"] != packet["attempt_id"]
                    or data["stage"] != packet["stage"]
                ):
                    break
                if data["status"] != "running":
                    return data
                time.sleep(0.4)
        except (httpx.HTTPError, KeyError, TypeError, ValueError):
            pass
        # 失联时主动尝试清理，仍按 unknown 保持资源隔离。
        try:
            client.post(url + "/cancel", timeout=22)
        except httpx.HTTPError:
            pass
    raise RunnerUnavailable("编排器未确认销毁")


def execute(settings, req, profile, mode, limit, runner, control):
    eid = req.attempt_id
    root, export = prepare_dirs(
        rt.EXCHANGE, settings.compute_assets_root, eid, profile.supports_export
    )
    if getattr(req, "materialize_code", None):
        req.materialize_code(root / "code")
    else:
        PgImmutableCodeSource(settings).materialize_to_dir(req, root / "code")

    def inputs(key, visibility):
        files = []
        for name, data in req.inputs.items():
            if req.visibility.get(name, "shared") == visibility:
                install(root / key, name, data)
                files.append(
                    dict(name=name, bytes=len(data), sha256=hashlib.sha256(data).hexdigest())
                )
        install(root / key, "manifest.json", json.dumps(dict(seed=req.seed, files=files)).encode())

    def packet(first):
        mounts = [
            {k: v for k, v in m.items() if k != "visibility"}
            for m in req.asset_mounts
            if not first or m["visibility"] == "shared"
        ]
        folders = ["input", "work"] + (["code"] if first else ["judge", "judge_input", "out"])
        return dict(
            attempt_id=eid,
            seed=req.seed,
            asset_mounts=mounts,
            timeout_seconds=req.timeout_seconds,
            **{f + "_subpath": eid + "/" + f for f in folders},
        )

    def stage(first):
        return run_job(
            settings,
            dict(
                **packet(first),
                stage="stage1" if first else "stage2",
                profile_id=profile.id,
                max_output_bytes=limit,
                export_subpath=".exp-staging/" + eid if export else None,
            ),
            control,
        )

    started = time.monotonic()

    def result(data, artifacts=None):
        err = data.get("stderr_tail", "").encode()
        return RunnerResult(
            exit_code=data.get("exit_code") or (0 if data["status"] == "completed" else -1),
            duration_ms=int((time.monotonic() - started) * 1000),
            stderr=err,
            artifacts=artifacts or {},
            failure_category=data["failure_category"],
            image_digest=data.get("image_digest"),
            timed_out=data["status"] == "timed_out",
            cancelled=data["status"] == "cancelled",
        )

    inputs("input", "shared")
    first = stage(True)
    if first["status"] != "completed":
        return result(first)
    # 只有收到销毁回执后才允许创建真值与裁判目录。
    for path in (root / "work", export):
        if path:
            scan(path)
    for key in ("judge", "judge_input"):
        (root / key).mkdir()
    inputs("judge_input", "verifier_only")
    install(root / "judge", "verifier.py", req.verifier_script.encode())
    if mode == "cpu-lite":
        body = packet(False)
        body.update(
            timeout_seconds=min(120, req.timeout_seconds), verifier_sha256=req.verifier_sha256
        )
        if control("stage2", None):
            return RunnerResult(cancelled=True)
        verified = verify_with_control(runner, body, control)
        return replace(
            verified,
            duration_ms=int((time.monotonic() - started) * 1000),
            image_digest=first["image_digest"],
        )
    second = stage(False)
    if second["status"] != "completed":
        return result(second)
    outputs = {}
    total = 0
    for f in scan(root / "out"):
        total += f["size"]
        if "/" in f["path"] or f["size"] > 4 << 20 or total > 10 << 20:
            raise ValueError("unsafe_output")
        with os.fdopen(
            os.open(root / "out" / f["path"], os.O_RDONLY | os.O_NOFOLLOW), "rb"
        ) as stream:
            outputs[f["path"]] = stream.read()
    return result(second, outputs)


def monitor_http(runner, eid, send, cancelled):
    """执行与轻量裁判共用取消协议。等待原始回执，避免把发出取消请求当成已停止。"""
    pending = Future()

    def execute_request():
        try:
            pending.set_result(send())
        except BaseException as exc:
            pending.set_exception(exc)

    # 避免解释器退出时 ThreadPoolExecutor 隐式 join 阻塞的 HTTP。
    Thread(target=execute_request, daemon=True, name="experiment-http").start()
    while not wait([pending], timeout=0.2).done:
        if cancelled():
            try:
                if runner.cancel(eid):
                    break
            except RunnerUnavailable:
                continue
    return pending.result()


def verify_with_control(runner, body, control):
    return monitor_http(
        runner, body["attempt_id"], lambda: runner.verify(body), lambda: control("stage2", None)
    )
