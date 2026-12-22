"""原始字节偏移按阶段累进。状态变更与目录回收竞态时重新读取归档指针。"""

from dataclasses import replace

from knowledgeops_agent.core import runtime_profiles as rt
from knowledgeops_agent.core.runtime_schema import log_chunk
from knowledgeops_agent.persistence.models import Run, RunArtifact

from .experiment_assets import artifact
from .experiment_views import attempt_for
from .runtime import stage


def archive(jobs, owner, eid, result):
    verifier_out = result.stdout
    logs = {}
    folder = rt.EXCHANGE / eid / "logs"
    with jobs.sessions() as s:
        run = s.get(Run, owner)
        active = run and run.lifecycle_state == "active" and not run.user_deleted_at
    for key in ("stage1", "stage2"):
        path = folder / (key + ".log")
        if path.is_file():
            data = path.read_bytes()
            if active:
                logs[key] = dict(
                    artifact_id=jobs.save_artifact(
                        owner, "experiment_log", data.decode(errors="replace").replace("\0", "")
                    ),
                    truncated=path.with_suffix(".truncated").exists(),
                )
            if key == "stage1":
                result = replace(result, stdout=data[-(256 << 10) :])
        elif key == "stage2" and verifier_out and active:
            # 常驻裁判以回执返回日志。
            logs[key] = dict(
                artifact_id=jobs.save_artifact(
                    owner, "experiment_log", verifier_out.decode(errors="replace").replace("\0", "")
                ),
                truncated=False,
            )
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
                        chunks.append(path.read_bytes())
                        truncated |= path.with_suffix(".truncated").exists()
                    except FileNotFoundError:
                        if not retry:
                            break
                elif ref := (row.receipt or {}).get("logs", {}).get(key):
                    # 兼容首版只保存产物 ID 的旧回执。
                    if isinstance(ref, dict):
                        truncated |= ref.get("truncated", False)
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
