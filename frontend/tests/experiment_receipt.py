"""仅给离线浏览器的已审批运行补一份历史回执；不启动沙箱，不绕过领域判定。"""

import json
import os
import sys
from pathlib import Path
from tempfile import gettempdir

from sqlalchemy import text
from sqlalchemy.orm import sessionmaker

from browser_fixture import find_schema, isolated_engine, isolated_url
from knowledgeops_agent.app.runs.service import RunService
from knowledgeops_agent.persistence.files import FileStore
from knowledgeops_agent.research import experiments
from knowledgeops_agent.research.runners import RunnerResult


def locate(url, sid, eid):
    key = f"research/experiments/{sid}/runs/{eid}/experiment.py"

    def probe(conn, schema):
        return conn.scalar(text(f"""
            select script_sha256 from "{schema}".research_experiments
            where id=:eid and series_id=:sid and status='approved' and script_key=:key
        """), {"eid": eid, "sid": sid, "key": key})

    required = {"id", "series_id", "status", "script_key", "script_sha256"}
    schema, digest = find_schema(url, "research_experiments", required, probe)
    tmp = Path(gettempdir())
    if tmp.resolve() != tmp or not tmp.is_relative_to("/tmp"):
        raise RuntimeError("浏览器测试临时目录必须位于 /tmp")
    roots = []
    for folder in tmp.glob("knowledgeops-browser-*"):
        root = folder / "workspace"
        script = root / key
        if not script.is_file() or script.resolve() != script:
            continue
        # 同时核对运行 ID、真实目录和受管脚本摘要，不凭系列目录猜测归属。
        experiments.assets.read_verified(FileStore(root), key, digest, experiments.assets.SCRIPT_LIMIT)
        roots.append(root)
    if len(roots) != 1:
        raise RuntimeError(f"应唯一匹配当前运行的临时工作区，实际匹配 {len(roots)} 个")
    return schema, roots[0]


def main(sid, eid):
    if os.getenv("EXPERIMENT_RECEIPT_FIXTURE") != "1" or os.getenv("KNOWLEDGEOPS_TEST_SANDBOX") != "1":
        raise RuntimeError("历史回执夹具仅限显式开启的离线浏览器测试")
    url = isolated_url(sid, eid)
    schema, root = locate(url, sid, eid)
    with isolated_engine(url, schema) as db:
        sessions = sessionmaker(db, expire_on_commit=False, info={"file_store": FileStore(root)})
        jobs = RunService(sessions)
        if experiments._claim(jobs, eid) != sid:
            raise RuntimeError("实验未获批准")
        values = {"hit_count": 2, "missing": 1, "misused": 1}
        receipt = RunnerResult(duration_ms=138, stdout=b"2 cases reviewed", artifacts={
            "metrics.json": json.dumps(values).encode(), "cases.csv": b"id,hit\n1,true\n2,true\n",
        })
        with sessions.begin() as session:
            files = experiments.assets.publish(session, sid, eid, receipt)
            experiments._settle(session, jobs, eid, receipt, files, values, None)


if __name__ == "__main__":
    main(*sys.argv[1:])
