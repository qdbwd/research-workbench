"""E11 真实离线服务，只预置业务记录，所有写入和抽样均经过生产路由。"""

import os
import signal
from pathlib import Path
from tempfile import TemporaryDirectory
from uuid import uuid4

import uvicorn
from alembic import command
from alembic.config import Config
from redis import Redis
from sqlalchemy import create_engine, text
from sqlalchemy.engine import make_url
from sqlalchemy.orm import sessionmaker

from knowledgeops_agent.app.application import create_app
from knowledgeops_agent.app.runs.service import RunService
from knowledgeops_agent.app.services import Services
from knowledgeops_agent.core.config import Settings
from knowledgeops_agent.harness.context.capacity import load_model_capacity
from knowledgeops_agent.harness.models.gateway import ModelGateway, ModelLedger, prepare_accounting
from knowledgeops_agent.knowledge.service import KnowledgeService
from knowledgeops_agent.persistence.files import FileStore
from knowledgeops_agent.sources.service import SourceService


def main(seed_fixture=None, marker_env="EXEC52_FIXTURE_FILE", prefix="exec52"):
    url = make_url(os.environ["TEST_DATABASE_URL"])
    if url.database != "knowledgeops_test" or any(
        make_url(os.environ[k]) != url for k in ("DATABASE_URL", "ACCOUNTING_DATABASE_URL")
    ):
        raise RuntimeError("E11 only permits knowledgeops_test for both databases")
    if any(
        os.environ.get(k) != "false"
        for k in (
            "MODEL_CALLS_ENABLED",
            "BROWSER_ENABLED",
            "BROWSER_LOCAL_ATTACH_ENABLED",
            "EXTERNAL_DOWNLOADS_ENABLED",
            "SANDBOX_PROVISIONER_ENABLED",
        )
    ):
        raise RuntimeError("external capabilities must be explicitly off")
    if any(
        os.environ.get(k) != "redis://redis:6379/15"
        for k in ("TEST_REDIS_URL", "CELERY_BROKER_URL", "RUNTIME_REDIS_URL")
    ):
        raise RuntimeError("E11 only permits Redis DB 15")
    redis = Redis.from_url(os.environ["TEST_REDIS_URL"])
    if redis.dbsize():
        raise RuntimeError("Redis 15 must be idle")
    schema = prefix + "_" + uuid4().hex
    owned = set()
    admin = create_engine(url)
    with admin.begin() as conn:
        conn.execute(text(f'CREATE SCHEMA "{schema}"'))
    engine = create_engine(
        url,
        connect_args={
            "options": f"-csearch_path={schema} -clock_timeout=5000 -cstatement_timeout=15000"
        },
    )
    try:
        with engine.begin() as conn:
            cfg = Config("/workspace/alembic.ini")
            cfg.set_main_option("script_location", "/workspace/migrations")
            cfg.attributes["connection"] = conn
            command.upgrade(cfg, "head")
        prepare_accounting(engine)
        with TemporaryDirectory(prefix=prefix + "-") as tmp:
            workspace = Path(tmp) / "workspace"
            (workspace / "outputs").mkdir(parents=True)
            assets = Path(tmp) / "compute-assets"
            assets.mkdir()
            os.environ["COMPUTE_ASSETS_ROOT"] = str(assets)
            for name in ("SKILLS_DIRECTORY", "MCP_DIRECTORY", "BACKUP_ARTIFACT_ROOT"):
                directory = Path(tmp) / name
                directory.mkdir()
                os.environ[name] = str(directory)
            sessions = sessionmaker(
                engine, expire_on_commit=False, info={"file_store": FileStore(workspace)}
            )
            settings = Settings(
                _env_file=None,
                agent_model="deepseek-flash",
                openai_base_url="https://api.deepseek.com",
                model_calls_enabled=False,
                browser_enabled=False,
                browser_local_attach_enabled=False,
                sandbox_enabled=True,
                sandbox_token="offline-fixture-only",
                sandbox_url="http://127.0.0.1:19999",
                sandbox_provisioner_enabled=False,
                auth_enabled=False,
                database_url=os.environ["TEST_DATABASE_URL"],
                accounting_database_url=os.environ["TEST_DATABASE_URL"],
                celery_broker_url=os.environ["TEST_REDIS_URL"],
                runtime_redis_url=os.environ["TEST_REDIS_URL"],
                compute_assets_root=assets,
                external_downloads_enabled=False,
                workspace_root=workspace,
                source_storage_root=Path(tmp),
                rate_limit_enabled=False,
            )
            # Read the frozen production profile; do not simulate a provider or override its API response.
            capacity = load_model_capacity(settings.agent_model, settings.openai_base_url)
            services = Services(
                settings,
                engine,
                sessions,
                RunService(sessions),
                KnowledgeService(sessions),
                SourceService(sessions, Path(tmp)),
                ModelGateway(
                    ModelLedger(engine, scope=schema), enabled=False, client=None, capacity=capacity
                ),
            )
            app = create_app(services=services, publish_jobs=False)
            if seed_fixture is None:
                from runtime_seed import seed as seed_fixture
            seed_fixture(app, services, Path(tmp), assets, owned)
            uvicorn.run(app, host="127.0.0.1", port=8001, log_level="warning")
    finally:
        engine.dispose()
        with admin.begin() as conn:
            conn.execute(text(f'DROP SCHEMA "{schema}" CASCADE'))
        admin.dispose()
        # Test owns only the streams scoped to its seeded conversation/run IDs.
        for stream, identifier in owned:
            for key in redis.scan_iter(f"knowledgeops:runtime:v1:*:{stream}:{identifier}"):
                redis.unlink(key)
        if prefix == "exec54":
            # 队列名与临时 schema 相同，仅回收本次离线送评产生的消息及绑定。
            redis.unlink(schema, "_kombu.binding." + schema)
            # 入口已校验专用 DB 15 为空。异常中断时连接器可能留下心跳和命令。
            for key in list(redis.scan_iter("ko:coding:*")):
                redis.unlink(key)
        redis.close()
        marker = Path(os.environ[marker_env])
        if marker.parent == Path("/tmp") and marker.name.startswith(prefix + "-"):
            marker.unlink(missing_ok=True)


if __name__ == "__main__":

    def terminate(*_args):
        raise SystemExit(0)

    signal.signal(signal.SIGTERM, terminate)
    main()
