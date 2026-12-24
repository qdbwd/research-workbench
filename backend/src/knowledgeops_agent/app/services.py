"""应用依赖的组合根；入口构造依赖，业务代码不从全局环境寻找连接。"""

from dataclasses import dataclass
from functools import cache, cached_property

from redis import Redis
from sqlalchemy import create_engine
from sqlalchemy.engine import Engine, make_url
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import NullPool

from knowledgeops_agent.app.runs.adapters import AdapterRegistry
from knowledgeops_agent.app.runs.events import RedisEventBridge
from knowledgeops_agent.app.runs.service import RunService
from knowledgeops_agent.core.config import Settings, create_gateway
from knowledgeops_agent.harness.models.gateway import ModelGateway
from knowledgeops_agent.harness.models.reasoning import ReasoningService
from knowledgeops_agent.knowledge.service import KnowledgeService
from knowledgeops_agent.persistence.files import FileStore
from knowledgeops_agent.persistence.maintenance import MaintenanceLease
from knowledgeops_agent.persistence.redis import RedisBlobCache, database_namespace, redis_client
from knowledgeops_agent.sources.service import SourceService


@cache
def feature_adapters() -> AdapterRegistry:
    """API、worker 与显式构造的运行服务使用同一组无状态适配器。"""
    from knowledgeops_agent.evolution.adapter import EvolutionAdapter
    from knowledgeops_agent.knowledge.adapter import KnowledgeAdapter
    from knowledgeops_agent.learning.adapter import LearningAdapter
    from knowledgeops_agent.research.adapter import ResearchAdapter

    return AdapterRegistry(KnowledgeAdapter(), ResearchAdapter(), LearningAdapter(), EvolutionAdapter())


@dataclass
class Services:
    settings: Settings
    engine: Engine
    sessions: sessionmaker
    jobs: RunService
    knowledge: KnowledgeService
    sources: SourceService
    gateway: ModelGateway
    runtime_redis: Redis | None = None
    event_bridge: RedisEventBridge | None = None
    checkpoint_cache: RedisBlobCache | None = None
    reasoning: ReasoningService | None = None
    maintenance: MaintenanceLease | None = None
    maintenance_engine: Engine | None = None

    def __post_init__(self):
        self.jobs.runtime_services = self
        self.jobs.vision_enabled = lambda: self.gateway.capacity.supports_vision
        self.jobs.browser_config = self.settings
        self.jobs.adapters = feature_adapters()
        # 显式注入的应用实例同样绑定材料存储与非密钥实验设置。
        self.jobs.sandbox_enabled = self.settings.sandbox_available
        self.jobs.sandbox_default_timeout_seconds = self.settings.sandbox_default_timeout_seconds
        self.jobs.experiment_ledger = self.gateway.ledger
        self.jobs.asset_services = lambda: (self.assets, self.downloads)
        self.jobs.dispatch_experiment = self.dispatch_research_experiment
        self.sessions.configure(info={
            **self.sessions.kw.get("info", {}),
            "coding_services": self,
            "source_store": FileStore(self.sources.storage_root),
            "sandbox_enabled": self.settings.sandbox_available,
            "sandbox_default_timeout_seconds": self.settings.sandbox_default_timeout_seconds,
        })

    @cached_property
    def experiment_queue(self):
        from knowledgeops_agent.app.runs.queue import create_queue

        return create_queue(self.settings.celery_broker_url)

    @cached_property
    def assets(self):
        from knowledgeops_agent.assets.service import ComputeAssetService

        return ComputeAssetService(self)

    @cached_property
    def uploads(self):
        from knowledgeops_agent.assets.uploads import ChunkedUploadService

        return ChunkedUploadService(self.assets)

    @cached_property
    def downloads(self):
        from knowledgeops_agent.assets.jobs import DownloadJobService

        return DownloadJobService(self)

    @cached_property
    def download_settings(self):
        from knowledgeops_agent.assets.service import DownloadSettingsService

        return DownloadSettingsService(self)

    def dispatch_research_experiment(self, attempt_id: str) -> bool:
        if not self.settings.sandbox_available:
            return False
        from knowledgeops_agent.app.runs.queue import RESEARCH_EXPERIMENT_TASK

        self.experiment_queue.send_task(RESEARCH_EXPERIMENT_TASK, args=[attempt_id])
        return True

    def execute_sandbox_experiment(self, attempt_id: str, *, runner=None):
        from knowledgeops_agent.research.experiments import execute
        from knowledgeops_agent.research.runners import HttpSandboxRunner

        if runner is None:
            runner = HttpSandboxRunner(
                self.settings.sandbox_url, self.settings.sandbox_token.get_secret_value()
            )
        return execute(self.jobs, attempt_id, runner)

    def recover_sandbox_experiments(self) -> int:
        from knowledgeops_agent.research.experiments import recover

        return recover(self.jobs)

    @cached_property
    def lifecycle(self):
        """维护协调器惰性装配；构造Services不会清理数据或打开检查点连接。"""
        from knowledgeops_agent.app.lifecycle.maintenance import LifecycleMaintenance

        return LifecycleMaintenance.from_services(self)

    @cached_property
    def readiness(self):
        """分层就绪探测与阻塞原因；只读并短缓存，不领取任务或调用模型。"""
        from knowledgeops_agent.app.readiness import Readiness

        return Readiness(self)

    @cached_property
    def backup_records(self):
        """备份与恢复记录的只读投影；网页不控制 Docker，也不下载 dump。"""
        from knowledgeops_agent.app.backup_records import BackupRecords

        return BackupRecords()

    @cached_property
    def vector(self):
        """pgvector 向量库状态、可插拔嵌入/重排与 RRF 混合检索服务。"""
        from knowledgeops_agent.retrieval.embeddings import (
            create_embedding_provider,
            create_reranker_provider,
        )
        from knowledgeops_agent.retrieval.vector import VectorRetrievalService

        return VectorRetrievalService(
            self.sessions,
            embedding_provider=create_embedding_provider(self.settings),
            reranker_provider=create_reranker_provider(self.settings),
        )

    def close(self) -> None:
        """只释放本进程连接池，不停止容器或删除数据。"""
        try:
            self.jobs.close_browser_sessions()
            self.jobs.close_mcp_sessions()
            self.engine.dispose()
            self.gateway.ledger.engine.dispose()
            if self.runtime_redis is not None:
                self.runtime_redis.close()
        finally:
            try:
                if self.maintenance is not None:
                    self.maintenance.close()
            finally:
                if self.maintenance_engine is not None:
                    self.maintenance_engine.dispose()

    def check_maintenance(self) -> None:
        if self.maintenance is not None:
            self.maintenance.check()


def create_services(settings: Settings) -> Services:
    """构造 API/worker 一致的业务边界；不创建业务表，部署须先执行迁移。"""
    if not settings.database_url:
        raise ValueError("DATABASE_URL is required")
    url = make_url(settings.database_url)
    options = url.query.get("options", "")
    if isinstance(options, tuple):
        options = " ".join(options)
        url = url.update_query_dict({"options": options})
    engine = create_engine(
        url, pool_pre_ping=True, pool_size=12, max_overflow=8,
        connect_args={
            "connect_timeout": 5,
            "options": f"{options} -c lock_timeout={settings.pg_lock_timeout_ms} "
                       f"-c idle_in_transaction_session_timeout={settings.pg_idle_in_tx_timeout_ms}",
        },
    )
    maintenance_engine = create_engine(url, poolclass=NullPool, connect_args={"connect_timeout": 5})
    # 网关会初始化回执表，FileStore会创建目录，因此保护必须先于依赖构造。
    maintenance = None
    try:
        maintenance = MaintenanceLease(maintenance_engine, workspace=settings.workspace_root).acquire()
        services = _create_services(settings, engine, maintenance)
        services.maintenance_engine = maintenance_engine
        return services
    except BaseException:
        if maintenance is not None:
            maintenance.close()
        engine.dispose()
        maintenance_engine.dispose()
        raise


def _create_services(settings: Settings, engine: Engine, maintenance: MaintenanceLease) -> Services:
    store = FileStore(settings.workspace_root) if settings.workspace_root else None
    reasoning = ReasoningService(settings)
    sessions = sessionmaker(
        engine,
        expire_on_commit=False,
        info={"file_store": store, "freeze_reasoning": reasoning.freeze_local},
    )
    client, bridge, cache = None, None, None
    if settings.runtime_redis_url:
        prefix = database_namespace(engine)
        client = redis_client(settings.runtime_redis_url)
        if settings.redis_events_enabled:
            bridge = RedisEventBridge(
                client,
                settings.runtime_redis_url,
                prefix,
                max_events=settings.redis_event_max_entries,
                ttl_seconds=settings.redis_event_ttl_seconds,
            )
            sessions.kw["info"]["conversation_event_bridge"] = bridge
        if settings.redis_checkpoint_cache_enabled:
            cache = RedisBlobCache(
                client,
                prefix,
                ttl_seconds=settings.redis_checkpoint_ttl_seconds,
                max_entries=settings.redis_checkpoint_max_entries,
                max_value_bytes=settings.redis_checkpoint_max_value_bytes,
            )
    jobs = RunService(
        sessions,
        event_bridge=bridge,
        max_active_roots=settings.max_active_roots,
        max_active_research=settings.max_active_research,
        mcp_session_options={
            "max_connections": settings.mcp_session_max_connections,
            "idle_seconds": settings.mcp_session_idle_seconds,
            "sweep_seconds": settings.mcp_session_sweep_seconds,
            "close_seconds": settings.mcp_session_close_seconds,
        },
    )
    services = Services(
        settings=settings,
        engine=engine,
        sessions=sessions,
        jobs=jobs,
        knowledge=KnowledgeService(sessions),
        sources=SourceService(sessions, settings.source_storage_root, jobs=jobs),
        gateway=create_gateway(settings),
        runtime_redis=client,
        event_bridge=bridge,
        checkpoint_cache=cache,
        reasoning=reasoning,
        maintenance=maintenance,
    )
    services.jobs.live_check = services.check_maintenance
    return services
