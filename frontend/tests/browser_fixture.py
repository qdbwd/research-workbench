"""离线浏览器数据种子：仅接受测试库中唯一匹配的临时 schema。"""

import os
import re
import sys
from contextlib import contextmanager
from uuid import UUID

from sqlalchemy import create_engine, text
from sqlalchemy.engine import make_url


def isolated_url(*ids):
    env = os.environ
    flags = ("MODEL_CALLS_ENABLED", "BROWSER_ENABLED", "BROWSER_LOCAL_ATTACH_ENABLED")
    if env.get("KNOWLEDGEOPS_DEV_CONTAINER") != "1" or any(env.get(k) != "false" for k in flags):
        raise RuntimeError("仅限显式关闭外部能力的离线开发容器")
    if any(str(UUID(value)) != value for value in ids):
        raise ValueError("无效的测试标识")
    url = make_url(env["TEST_DATABASE_URL"])
    if (
        url.drivername != "postgresql+psycopg" or url.host != "postgres" or url.port not in (None, 5432)
        or url.database != "knowledgeops_test" or url.query
    ):
        raise RuntimeError("只允许使用隔离测试库")
    return url


def find_schema(url, table, required, probe):
    # 旧测试可能只走完部分迁移。先筛字段，再只读核对本轮业务标识；拒绝猜测或首项回退。
    matches = []
    admin = create_engine(url, connect_args={"connect_timeout": 5})
    try:
        with admin.connect() as conn:
            conn.exec_driver_sql("SET TRANSACTION READ ONLY")
            if conn.scalar(text("select current_database()")) != "knowledgeops_test":
                raise RuntimeError("当前连接不在隔离测试库")
            candidates = conn.execute(text("""
                select table_schema, array_agg(column_name::text) from information_schema.columns
                where table_name = :table group by table_schema
            """), {"table": table}).all()
            for schema, columns in candidates:
                if not re.fullmatch(r"browser_[a-f0-9]{32}", schema) or not required.issubset(columns):
                    continue
                value = probe(conn, schema)
                if value:
                    matches.append((schema, value))
    finally:
        admin.dispose()
    if len(matches) != 1:
        raise RuntimeError(f"应唯一匹配隔离浏览器测试，实际匹配 {len(matches)} 个")
    return matches[0]


@contextmanager
def isolated_engine(url, schema):
    if url != isolated_url() or not re.fullmatch(r"browser_[a-f0-9]{32}", schema):
        raise RuntimeError("无效测试库或临时 schema")
    db = create_engine(url, connect_args={"options": f"-csearch_path={schema} -clock_timeout=5000"})
    try:
        with db.connect() as conn:
            if conn.execute(text("select current_database(), current_schema()")).one() != ("knowledgeops_test", schema):
                raise RuntimeError("连接未限定到当前浏览器测试")
        yield db
    finally:
        db.dispose()


def context_receipt(chat, run):
    """复用 exec16 的领取状态，在结束前补记离线用量与压缩事件，由真实接口推导比例。"""
    from sqlalchemy.orm import sessionmaker

    from knowledgeops_agent.app.runs.service import RunService
    from knowledgeops_agent.harness.models.gateway import ModelLedger

    url = isolated_url(chat, run)

    def probe(conn, schema):
        return conn.scalar(text(f"""
            select id from "{schema}".runs where id=:run and conversation_id=:chat
              and status='running' and worker_id='browser-exec16' and parent_id is null
        """), {"chat": chat, "run": run})

    schema, _ = find_schema(url, "runs", {"id", "conversation_id", "status", "worker_id", "parent_id"}, probe)
    with isolated_engine(url, schema) as db:
        ledger = ModelLedger(db, scope=schema)
        RunService(sessionmaker(db, expire_on_commit=False)).append_event(
            run, "context_compacted", {"trigger": "before_model"},
        )
        receipt = ledger.reserve(run, run, "agent", {"capacity": {
            "working_window": 102400, "summary_fraction": 0.65,
            "components": {"history": 7800, "tool_schemas": 4400, "system_rules": 2900,
                           "required_background": 1800, "optional_background": 1100, "protocol_base": 800,
                           "estimated": True, "method": "local_estimate", "output_reserve": 0, "framing_reserve": 0},
        }})
        ledger.finish(receipt, usage={"input_tokens": 18800, "input_token_details": {"cache_read": 16620}})


if __name__ == "__main__":
    context_receipt(*sys.argv[1:])
