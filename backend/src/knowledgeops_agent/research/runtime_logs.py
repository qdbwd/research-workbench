"""原始字节偏移按阶段累进。状态变更与目录回收竞态时重新读取归档指针。"""

import os
import stat
from contextlib import ExitStack
from dataclasses import replace

from knowledgeops_agent.core import runtime_profiles as rt
from knowledgeops_agent.core.runtime_schema import log_chunk
from knowledgeops_agent.persistence.models import ResearchExperiment, Run, RunArtifact

from .experiment_assets import artifact, put, read_verified
from .experiment_views import attempt_for
from .runtime import stage

LOG_LIMIT = 2 << 20


def _chunk(path):
    parts = path.relative_to(rt.EXCHANGE).parts
    if (len(parts) != 3 or parts[0] == ".." or parts[1] != "logs"
            or parts[2] not in ("stage1.log", "stage2.log")):
        raise ValueError("日志路径不合法")
    # 逐级固定目录描述符，防止检查后被换成指向其他实验或宿主文件的软链接。
    with ExitStack() as stack:
        directory = None
        for part in (rt.EXCHANGE, *parts[:-1]):
            directory = os.open(part, os.O_DIRECTORY | os.O_RDONLY | os.O_NOFOLLOW, dir_fd=directory)
            stack.callback(os.close, directory)
        fd = os.open(parts[-1], os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW, dir_fd=directory)
        stream = stack.enter_context(os.fdopen(fd, "rb"))
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
            raise ValueError("日志必须是独立普通文件")
        data = stream.read(LOG_LIMIT + 1)
        try:
            marker = os.stat(path.stem + ".truncated", dir_fd=directory, follow_symlinks=False)
            cut = stat.S_ISREG(marker.st_mode)
        except FileNotFoundError:
            cut = False
    return data[:LOG_LIMIT], len(data) > LOG_LIMIT or cut


def archive(jobs, owner, eid, result, *, session=None):
    if session is None:
        with jobs.sessions.begin() as standalone:
            return archive(jobs, owner, eid, result, session=standalone)
    verifier_out = result.stdout
    logs = {}
    folder = rt.EXCHANGE / eid / "logs"
    with jobs.sessions() as s:
        run = s.get(Run, owner)
        active = run and run.lifecycle_state == "active" and not run.user_deleted_at
        if not active:
            row = s.get(ResearchExperiment, eid)
            if not row or row.propose_run_id != owner or not row.series_id:
                raise ValueError("日志归属不匹配")
            sid = row.series_id
    for key in ("stage1", "stage2"):
        path = folder / (key + ".log")
        try:
            data, truncated = _chunk(path)
        except FileNotFoundError:
            if key != "stage2" or not verifier_out:
                continue
            data, truncated = verifier_out[:LOG_LIMIT], len(verifier_out) > LOG_LIMIT
        if active:
            logs[key] = dict(
                artifact_id=jobs.save_artifact(
                    owner, "experiment_log", data.decode(errors="replace").replace("\0", "")
                ),
                truncated=truncated,
            )
        else:
            # 结算事务持有安装共享锁，直到 receipt.logs 可被回收器读取。
            storage, digest = put(session, sid, f"runs/{eid}/logs/{key}.log", data)
            logs[key] = dict(storage_key=storage, sha256=digest, bytes=len(data), truncated=truncated)
        if key == "stage1":
            result = replace(result, stdout=data[-(256 << 10) :])
    return result, logs


def read(svc, task, eid, which, offset, limit):
    keys = ("stage1", "stage2") if which == "all" else (which,)
    for retry in range(2):
        with svc.sessions() as s:
            _, _, row = attempt_for(s, task, eid)
            current = stage(row)
            live = row.status in (*rt.ACTIVE, "unknown")
            chunks = []
            truncated = False
            for key in keys:
                if live and row.log_relpath:
                    try:
                        path = rt.EXCHANGE / eid / "logs" / (key + ".log")
                        data, cut = _chunk(path)
                        chunks.append(data)
                        truncated |= cut
                    except FileNotFoundError:
                        if not retry:
                            break
                elif ref := (row.receipt or {}).get("logs", {}).get(key):
                    # 兼容首版只保存产物 ID 的旧回执。
                    if isinstance(ref, dict):
                        truncated |= ref.get("truncated", False)
                        if "storage_key" in ref:
                            expected = f"research/experiments/{row.series_id}/runs/{row.id}/logs/{key}.log"
                            if not row.series_id or ref["storage_key"] != expected:
                                raise ValueError("日志指针与运行不匹配")
                            data = read_verified(s.info["file_store"], expected, ref["sha256"], LOG_LIMIT)
                            if len(data) != ref["bytes"]:
                                raise ValueError("日志字节数不一致")
                            chunks.append(data)
                            continue
                        ref = ref["artifact_id"]
                    log = s.get(RunArtifact, ref)
                    if (
                        log
                        and log.run_id == row.propose_run_id
                        and log.kind == "experiment_log"
                        and not log.expired_at
                    ):
                        chunks.append(log.content.encode())
                elif key == "stage1" and any(a["name"] == "stdout.log" for a in row.artifacts):
                    chunks.append(artifact(s, row, "stdout.log")[0])
            else:
                return dict(
                    experiment_id=eid,
                    stage=which,
                    execution_stage=current,
                    **log_chunk(
                        b"".join(chunks), offset, limit, current == "done", truncated=truncated
                    ),
                )
