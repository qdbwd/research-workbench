"""F11 真实离线服务，只预置业务记录，所有写入和抽样均经过生产路由。"""
import os
import signal
from pathlib import Path
from tempfile import TemporaryDirectory
from uuid import uuid4

from redis import Redis
import uvicorn
from alembic import command
from alembic.config import Config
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
from knowledgeops_agent.persistence.models import Conversation, ExternalDownloadJob
from knowledgeops_agent.persistence.files import FileStore
from knowledgeops_agent.sources.service import SourceService


def main():
    url = make_url(os.environ["TEST_DATABASE_URL"])
    if url.database != "knowledgeops_test" or any(
        make_url(os.environ[k]) != url for k in ("DATABASE_URL", "ACCOUNTING_DATABASE_URL")
    ):
        raise RuntimeError("F11 only permits knowledgeops_test for both databases")
    if any(os.environ.get(k) != "false" for k in
           ("MODEL_CALLS_ENABLED", "BROWSER_ENABLED", "BROWSER_LOCAL_ATTACH_ENABLED", "EXTERNAL_DOWNLOADS_ENABLED")):
        raise RuntimeError("external capabilities must be explicitly off")
    if os.environ.get("TEST_REDIS_URL") != "redis://redis:6379/15":
        raise RuntimeError("F11 only permits Redis DB 15")
    redis = Redis.from_url(os.environ["TEST_REDIS_URL"])
    if redis.dbsize():
        raise RuntimeError("Redis 15 must be idle")
    schema = "exec49_" + uuid4().hex
    admin = create_engine(url)
    with admin.begin() as conn:
        conn.execute(text(f'CREATE SCHEMA "{schema}"'))
    engine = create_engine(url, connect_args={"options": f"-csearch_path={schema} -clock_timeout=5000 -cstatement_timeout=15000"})
    try:
        with engine.begin() as conn:
            cfg = Config("/workspace/alembic.ini")
            cfg.set_main_option("script_location", "/workspace/migrations")
            cfg.attributes["connection"] = conn
            command.upgrade(cfg, "head")
        prepare_accounting(engine)
        with TemporaryDirectory(prefix="exec49-") as tmp:
            workspace = Path(tmp) / "workspace"
            (workspace / "outputs").mkdir(parents=True)
            assets = Path(tmp) / "compute-assets"
            assets.mkdir()
            os.environ["COMPUTE_ASSETS_ROOT"] = str(assets)
            for name in ("SKILLS_DIRECTORY", "MCP_DIRECTORY", "BACKUP_ARTIFACT_ROOT"):
                directory = Path(tmp) / name
                directory.mkdir()
                os.environ[name] = str(directory)
            sessions = sessionmaker(engine, expire_on_commit=False, info={"file_store": FileStore(workspace)})
            settings = Settings(_env_file=None, agent_model="deepseek-flash",
                openai_base_url="https://api.deepseek.com", model_calls_enabled=False, browser_enabled=False,
                browser_local_attach_enabled=False, sandbox_enabled=False, auth_enabled=False,
                database_url=os.environ["TEST_DATABASE_URL"], accounting_database_url=os.environ["TEST_DATABASE_URL"],
                celery_broker_url=os.environ["TEST_REDIS_URL"], runtime_redis_url=os.environ["TEST_REDIS_URL"],
                compute_assets_root=assets, external_downloads_enabled=False,
                workspace_root=workspace, source_storage_root=Path(tmp), rate_limit_enabled=False)
            # Read the frozen production profile; do not simulate a provider or override its API response.
            capacity = load_model_capacity(settings.agent_model, settings.openai_base_url)
            services = Services(settings, engine, sessions, RunService(sessions), KnowledgeService(sessions),
                SourceService(sessions, Path(tmp)), ModelGateway(ModelLedger(engine, scope=schema),
                    enabled=False, client=None, capacity=capacity))
            with sessions.begin() as session:
                chat = Conversation(title="中文检索数据与缓存评测")
                session.add(chat)
                session.flush()
                session.add(ExternalDownloadJob(
                    target_domain="reading_source", provider="direct_url", requested_by="user",
                    display_name="检索评测说明.txt", status="completed",
                    uri="https://arxiv.org/benchmark.txt", estimated_bytes=8192, downloaded_bytes=8192,
                ))
                session.add(ExternalDownloadJob(
                    target_domain="compute_asset", provider="huggingface", asset_category="dataset",
                    display_name="C-MTEB 中文检索子集", requested_by="agent", status="awaiting_approval",
                    conversation_id=chat.id, uri="C-MTEB/T2Retrieval", allow_patterns=["*.parquet"],
                    notes="用于核对中文检索召回率与缓存开销", estimated_bytes=842 * 1024**2,
                    preflight_json={"files": [{"path": "test.parquet", "size": 842 * 1024**2}]},
                ))
            uvicorn.run(create_app(services=services, publish_jobs=False), host="127.0.0.1", port=8001, log_level="warning")
    finally:
        engine.dispose()
        with admin.begin() as conn:
            conn.execute(text(f'DROP SCHEMA "{schema}" CASCADE'))
        admin.dispose()
        redis.flushdb()
        redis.close()


if __name__ == "__main__":
    def terminate(*_args):
        raise SystemExit(0)
    signal.signal(signal.SIGTERM, terminate)
    main()
