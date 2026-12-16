"""在维护库幂等创建独立账本库与可选测试库，不在此执行表迁移。"""

import argparse
import os

import psycopg
from psycopg import sql
from sqlalchemy.engine import make_url


def ensure_databases(*, include_test: bool = False) -> None:
    url = make_url(os.getenv("DATABASE_URL") or "postgresql://knowledgeops@postgres:5432/postgres")
    names = ["knowledgeops_accounting"]
    if include_test:
        names.append("knowledgeops_test")
    with psycopg.connect(
        dbname="postgres",
        user=url.username or "knowledgeops",
        password=os.getenv("POSTGRES_PASSWORD") or url.password,
        host=url.host or "postgres",
        port=url.port or 5432,
        autocommit=True,
        connect_timeout=10,
    ) as connection:
        for name in names:
            if connection.execute("SELECT 1 FROM pg_database WHERE datname=%s", (name,)).fetchone():
                continue
            try:
                connection.execute(sql.SQL("CREATE DATABASE {}").format(sql.Identifier(name)))
            except (psycopg.errors.DuplicateDatabase, psycopg.errors.UniqueViolation):
                # 并发初始化只在另一启动者已经建成同名库时视为成功。
                if not connection.execute(
                    "SELECT 1 FROM pg_database WHERE datname=%s", (name,)
                ).fetchone():
                    raise


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--include-test", action="store_true")
    try:
        ensure_databases(include_test=parser.parse_args().include_test)
    except Exception as error:
        raise SystemExit(
            f"数据库初始化失败（{type(error).__name__}），请检查连接配置与建库权限"
        ) from None
