"""显式读取本项目配置；不扫描个人知识库或任意上级目录。

生产由 Compose、开发由 dev.py 在启动时注入配置，直接调用时可读取项目根 .env。进程环境和
构造参数优先于文件。测试使用 _env_file=None 与虚构凭据。
"""

import re
from functools import lru_cache
from ipaddress import ip_network
from pathlib import Path
from typing import Literal
from urllib.parse import unquote, urlsplit

from pydantic import Field, SecretStr, field_validator, model_validator
from pydantic_settings import BaseSettings, SettingsConfigDict

from knowledgeops_agent.core.resources import source_project_root

PROJECT_ROOT = source_project_root()


class Settings(BaseSettings):
    """基础设施配置不进入 AgentState；密钥和数据库 DSN 不出现在 repr。"""

    max_active_roots: int = Field(default=3, ge=1)
    max_active_research: int = Field(default=1, ge=1)
    worker_concurrency: int = Field(default=6, ge=1)
    pg_lock_timeout_ms: int = Field(default=8000, ge=1)
    pg_idle_in_tx_timeout_ms: int = Field(default=30000, ge=1)
    run_stall_timeout_seconds: float = Field(default=300, gt=0)

    model_config = SettingsConfigDict(
        env_file=PROJECT_ROOT / ".env" if PROJECT_ROOT is not None else None,
        env_file_encoding="utf-8",
        extra="ignore",
        hide_input_in_errors=True,
    )
    database_url: str = Field(default="", repr=False)
    accounting_database_url: str = Field(default="", repr=False)
    source_storage_root: Path = Path("/data/sources")
    compute_assets_root: Path = Path("/data/compute-assets")
    external_downloads_enabled: bool = True
    asset_max_upload_bytes: int = Field(default=4 * 1024**3, ge=1)
    asset_max_concurrent_downloads: int = Field(default=2, ge=1, le=32)
    hf_token: SecretStr = SecretStr("")
    modelscope_token: SecretStr = SecretStr("")

    def asset_secrets(self):
        return [v.get_secret_value() for v in (self.hf_token, self.modelscope_token) if v]

    # Compose 显式启用；库级测试/旧部署未设置时保留原存储合同。
    workspace_root: Path | None = None
    # 无有效共享凭据时实验不可执行，历史读取不受影响。
    sandbox_provisioner_enabled: bool = False
    sandbox_provisioner_url: str = Field(
        default="http://sandbox-provisioner:8095", repr=False, validate_default=True
    )
    sandbox_provisioner_token: SecretStr = SecretStr("")
    runtime_profiles_path: Path = (
        PROJECT_ROOT or Path("/workspace")
    ) / "config/runtime-profiles.json"
    research_autopilot_enabled: bool = True
    external_mcp_enabled: bool = False
    coding_bridge_enabled: bool = True
    coding_bridge_heartbeat_ttl_seconds: int = Field(default=45, ge=1)
    coding_bridge_git_max_pack_bytes: int = Field(default=10485760, ge=1, le=10485760)
    coding_bridge_default_clarify_rounds: int = Field(default=10, ge=3, le=20)
    experiment_max_concurrent: int = Field(default=2, ge=1, le=4)
    experiment_heavy_gpu_shared: bool = True
    experiment_max_helper_files: int = Field(default=64, ge=1)
    experiment_max_helper_total_bytes: int = Field(default=4194304, ge=1)
    experiment_export_staging_ttl_hours: int = Field(default=72, ge=1, le=8760)

    @model_validator(mode="after")
    def validate_runtimes(self):
        from knowledgeops_agent.core.runtime_schema import load_profiles

        load_profiles(self.runtime_profiles_path)
        token = self.sandbox_provisioner_token.get_secret_value()
        if self.sandbox_provisioner_enabled and (
            not token or not token.isascii() or not token.isprintable() or token.strip() != token
        ):
            raise ValueError("启用编排器须配置有效独立令牌")
        return self

    sandbox_enabled: bool = False
    sandbox_url: str = Field(default="http://sandbox:8090", repr=False, validate_default=True)
    sandbox_token: SecretStr = SecretStr("")
    sandbox_max_concurrency: int = Field(default=2, ge=1, le=2)
    sandbox_default_timeout_seconds: int = Field(default=30, ge=1, le=120)
    workspace_execute_timeout: int = Field(default=60, ge=1, le=300)
    workspace_output_limit_bytes: int = Field(default=10485760, ge=1024, le=104857600)
    celery_broker_url: str = Field(default="redis://redis:6379/0", repr=False)
    # DB 1 仅作可丢弃加速层；DB 0 继续承载 Celery。空 URL 可整体关闭加速。
    runtime_redis_url: str = Field(default="", repr=False)
    redis_events_enabled: bool = True
    redis_checkpoint_cache_enabled: bool = True
    redis_event_max_entries: int = Field(default=1024, ge=1, le=10000)
    redis_event_ttl_seconds: int = Field(default=3600, ge=60, le=86400)
    redis_checkpoint_ttl_seconds: int = Field(default=900, ge=60, le=86400)
    redis_checkpoint_max_entries: int = Field(default=128, ge=1, le=1024)
    redis_checkpoint_max_value_bytes: int = Field(default=2097152, ge=1024, le=8388608)
    # 只清理满足业务保护条件的数据；期限不授予删除独立资产的许可。
    lifecycle_cleanup_enabled: bool = True
    lifecycle_retention_days: int = Field(default=30, ge=1, le=3650)
    lifecycle_scan_interval_seconds: int = Field(default=86400, ge=60, le=604800)
    lifecycle_batch_size: int = Field(default=100, ge=1, le=1000)
    lifecycle_temporary_grace_seconds: int = Field(default=86400, ge=60, le=604800)
    lifecycle_job_retention_days: int = Field(default=30, ge=1, le=3650)
    lifecycle_job_lease_seconds: int = Field(default=60, ge=10, le=600)
    lifecycle_retry_seconds: int = Field(default=60, ge=1, le=3600)
    # worker 内 MCP 连接复用。未配置任何 MCP 时不创建连接，也不启动维护线程。
    mcp_session_max_connections: int = Field(default=32, ge=1, le=256)
    mcp_session_idle_seconds: float = Field(default=1800, ge=1, le=86400)
    mcp_session_sweep_seconds: float = Field(default=2, ge=0.1, le=60)
    mcp_session_close_seconds: float = Field(default=5, ge=0.1, le=30)
    # 动态浏览器默认关闭，CDP 端点仅由部署配置提供。
    browser_enabled: bool = False
    browser_local_attach_enabled: bool = False
    browser_local_cdp_endpoint: str = Field(default="", repr=False)
    browser_local_cdp_host_header: str = "localhost:9222"
    browser_mcp_command: str = "node"
    browser_mcp_entrypoint: str = ""
    browser_chromium_executable: str = ""
    browser_allowed_origins: str = ""
    browser_attach_allowed_origins: str = ""
    browser_action_timeout_seconds: float = Field(default=20.0, gt=0, le=120)
    browser_idle_seconds: float = Field(default=180.0, ge=10, le=3600)
    browser_max_actions_per_run: int = Field(default=25, ge=1, le=200)
    browser_max_concurrent_sessions: int = Field(default=2, ge=1, le=8)
    browser_max_capture_chars: int = Field(default=120000, ge=1000, le=500000)
    browser_max_screenshot_bytes: int = Field(default=4 * 1024 * 1024, ge=65536, le=20 * 1024 * 1024)
    # 在线搜索与深度搜索可选外部凭据与离线总闸；所有密钥仅由 .env 注入，绝不落库或明文回显。
    web_search_external_enabled: bool = True
    github_token: SecretStr = SecretStr("")
    searxng_base_url: str = Field(default="", repr=False)
    tavily_api_key: SecretStr = SecretStr("")
    brave_search_api_key: SecretStr = SecretStr("")
    model_calls_enabled: bool = False
    openai_api_key: SecretStr = SecretStr("")
    openai_base_url: str = Field(default="", repr=False)
    agent_model: str = "deepseek-flash"
    model_provider: Literal["deepseek", "openai-compatible"] = "deepseek"
    model_timeout_seconds: float = Field(default=45, gt=0, le=180)
    # 向量嵌入与可选重排配置；默认全部关闭，未配置时零外网请求、纯 BM25 运行。
    embedding_provider: Literal["disabled", "tei", "openai_compatible"] = "disabled"
    embedding_base_url: str = Field(default="", repr=False)
    embedding_api_key: SecretStr = SecretStr("")
    embedding_model: str = ""
    embedding_dimensions: int | None = Field(default=None, ge=1, le=8192)
    embedding_query_prefix: str = ""
    embedding_document_prefix: str = ""
    embedding_normalize: bool = True
    embedding_batch_size: int = Field(default=16, ge=1, le=256)
    embedding_timeout_seconds: float = Field(default=10.0, gt=0, le=120)
    reranker_provider: Literal["disabled", "tei", "openai_compatible"] = "disabled"
    reranker_base_url: str = Field(default="", repr=False)
    reranker_api_key: SecretStr = SecretStr("")
    reranker_model: str = ""
    reranker_timeout_seconds: float = Field(default=10.0, gt=0, le=120)
    api_allowed_hosts: str = "localhost,127.0.0.1,::1"
    auth_enabled: bool = False
    auth_allow_insecure_remote: bool = False
    auth_admin_username: str = "admin"
    auth_admin_password: SecretStr = SecretStr("")
    auth_admin_password_hash: SecretStr = SecretStr("")
    auth_session_secret: SecretStr = SecretStr("")
    auth_session_ttl_seconds: int = Field(604800, ge=300, le=2592000)
    auth_cookie_secure: Literal["auto", "true", "false"] = "auto"
    rate_limit_enabled: bool = True
    rate_limit_login_per_minute: int = Field(10, ge=1)
    rate_limit_write_per_minute: int = Field(30, ge=1)
    trusted_proxy_ips: str = "127.0.0.1,::1,172.16.0.0/12,10.0.0.0/8,192.168.0.0/16"
    model_max_retries: int = Field(2, ge=0, le=5)
    model_retry_base_delay_seconds: float = Field(1.0, ge=0.05, le=10)
    model_retry_max_delay_seconds: float = Field(8.0, ge=0.1, le=30)
    model_fallback_enabled: bool = False
    model_fallback_provider: Literal["deepseek", "openai-compatible"] = "openai-compatible"
    model_fallback_base_url: str = Field("", repr=False)
    model_fallback_api_key: SecretStr = SecretStr("")
    model_fallback_model: str = ""
    model_fallback_capacity_path: str = ""
    # 与 Uvicorn/Celery 共同支持的级别保持一致，避免仅 API 读取了应用日志配置。
    app_log_level: Literal["critical", "error", "warning", "info", "debug"] = "info"

    @field_validator("browser_local_cdp_endpoint")
    @classmethod
    def validate_cdp_endpoint(cls, value: str) -> str:
        if not value:
            return value
        try:
            url = urlsplit(value)
            if (
                re.search(r"[\x00-\x20\x7f\\?#@]", value)
                or url.scheme not in {"http", "https", "ws", "wss"}
                or not url.hostname
                or url.port == 0
            ):
                raise ValueError
        except ValueError:
            raise ValueError("BROWSER_LOCAL_CDP_ENDPOINT must be a credential-free HTTP(S)/WS(S) URL") from None
        return value

    @field_validator("browser_local_cdp_host_header")
    @classmethod
    def validate_cdp_host(cls, value: str) -> str:
        if value and not re.fullmatch(r"(?:[a-zA-Z0-9.-]+|\[[0-9a-fA-F:]+\])(?::[0-9]{1,5})?", value):
            raise ValueError("BROWSER_LOCAL_CDP_HOST_HEADER must contain a host and optional port")
        return value

    @field_validator("searxng_base_url")
    @classmethod
    def validate_searxng_base_url(cls, value: str) -> str:
        cleaned = value.strip()
        if not cleaned:
            return ""
        try:
            parsed = urlsplit(cleaned)
            if (
                re.search(r"[\x00-\x20\x7f\\]", cleaned)
                or parsed.scheme not in {"http", "https"}
                or not parsed.hostname
                or parsed.port == 0
                or parsed.query
                or parsed.fragment
            ):
                raise ValueError
        except ValueError:
            raise ValueError("SEARXNG_BASE_URL must be a valid HTTP(S) URL") from None
        return cleaned.rstrip("/")

    @field_validator("api_allowed_hosts")
    @classmethod
    def explicit_hosts(cls, value: str) -> str:
        """部署可增加明确主机名；通配符不能取消同源和 DNS 重绑定防护。"""
        hosts = [host.strip().lower() for host in value.split(",")]
        if not hosts or any(not host or any(char in host for char in "/*?#@") for host in hosts):
            raise ValueError("API_ALLOWED_HOSTS must contain explicit hostnames")
        return ",".join(dict.fromkeys(hosts))

    @field_validator("sandbox_url", "sandbox_provisioner_url")
    @classmethod
    def sandbox_endpoint(cls, value: str) -> str:
        try:
            url = urlsplit(value)
            if (url.scheme != "http" or not url.hostname or url.port is None
                    or url.username is not None or url.password is not None
                    or url.path not in ("", "/") or url.query or url.fragment
                    or any(char.isspace() for char in value)):
                raise ValueError
        except ValueError:
            raise ValueError("SANDBOX_URL must be a private HTTP origin with an explicit port") from None
        return value.rstrip("/")

    @property
    def sandbox_available(self) -> bool:
        token = self.sandbox_token.get_secret_value()
        return self.sandbox_enabled and bool(token) and token.isascii() and all(
            33 <= ord(char) <= 126 for char in token
        )

    @model_validator(mode="after")
    def check_access_and_retries(self):
        local = {"localhost", "127.0.0.1", "::1"}
        if not (self.auth_enabled or self.auth_allow_insecure_remote) and set(self.api_allowed_hosts.split(",")) - local:
            raise ValueError("API_ALLOWED_HOSTS 含非本机地址，须先开启 AUTH_ENABLED 并设置管理员密码")
        for network in self.trusted_proxy_ips.split(","):
            if network.strip():
                ip_network(network.strip(), strict=False)
        self.auth_admin_username = self.auth_admin_username.strip()
        secret = self.auth_session_secret.get_secret_value()
        if secret and len(secret.strip()) < 16:
            raise ValueError("AUTH_SESSION_SECRET 至少 16 字符")
        if self.auth_enabled:
            if not 1 <= len(self.auth_admin_username) <= 64:
                raise ValueError("管理员用户名须为 1 至 64 字符")
            hashed = self.auth_admin_password_hash.get_secret_value()
            password = self.auth_admin_password.get_secret_value().strip()
            if hashed:
                if not re.fullmatch(r"scrypt\$(?:[a-fA-F0-9]{2}){8,64}\$[a-fA-F0-9]{64}", hashed):
                    raise ValueError("AUTH_ADMIN_PASSWORD_HASH 格式无效")
            elif len(password) < 8 or password.casefold() in {
                "password", "changeme", "12345678", "admin123", "admin1234", "qwerty123",
                "password123", "123456789", "1234567890", "change_me", "change-me", "administrator",
            } or len(set(password)) == 1:
                raise ValueError("管理员密码至少 8 字符，不能使用弱口令或占位符")
        if self.model_retry_max_delay_seconds < self.model_retry_base_delay_seconds:
            raise ValueError("重试等待上限不得小于基准间隔")
        if self.model_calls_enabled and self.model_fallback_enabled:
            from pydantic import AnyHttpUrl

            try:
                url = AnyHttpUrl(self.model_fallback_base_url)
                if (url.username or url.password or not urlsplit(self.model_fallback_base_url).hostname
                        or any(char.isspace() for char in self.model_fallback_base_url)):
                    raise ValueError
            except ValueError:
                raise ValueError("MODEL_FALLBACK_BASE_URL 必须是无凭据的 HTTP(S) 地址") from None
            if not self.model_fallback_api_key.get_secret_value().strip() or not self.model_fallback_model.strip():
                raise ValueError("请配置 MODEL_FALLBACK_API_KEY 和 MODEL_FALLBACK_MODEL")
        return self

    @model_validator(mode="after")
    def require_online_credentials(self):
        """只在在线模式要求密钥；离线数据库/页面检查无需供应商凭据。"""
        if self.model_calls_enabled:
            if not self.openai_api_key.get_secret_value().strip():
                raise ValueError("OPENAI_API_KEY is required when model calls are enabled")
            url = urlsplit(self.openai_base_url)
            if url.scheme not in {"http", "https"} or not url.hostname:
                raise ValueError("OPENAI_BASE_URL must be an explicit HTTP(S) endpoint")
            if not self.agent_model.strip():
                raise ValueError("AGENT_MODEL must not be empty")
        return self


@lru_cache
def get_settings() -> Settings:
    """进程内共享不可含运行状态的配置；环境变更需要重启服务。"""
    return Settings()


def create_chat_client(settings: Settings, **transport_options):
    """保留供应商协议字段的客户端；依然只允许通过统一网关实际请求。"""
    from langchain_openai import ChatOpenAI

    from knowledgeops_agent.harness.models.deepseek import DeepSeekClient

    client_type = DeepSeekClient if settings.model_provider == "deepseek" else ChatOpenAI
    return client_type(
        model=settings.agent_model,
        api_key=settings.openai_api_key,
        base_url=settings.openai_base_url,
        timeout=settings.model_timeout_seconds,
        max_retries=0,
        use_responses_api=False,
        stream_usage=True,
        **transport_options,
    )


def create_gateway(settings: Settings):
    """构造统一网关；创建客户端本身不请求模型，SDK 自动重试明确为零。"""
    from sqlalchemy import create_engine

    from knowledgeops_agent.harness.context.capacity import load_model_capacity
    from knowledgeops_agent.harness.models.gateway import (
        ModelGateway,
        ModelLedger,
        prepare_accounting,
    )

    if not settings.accounting_database_url:
        raise ValueError("ACCOUNTING_DATABASE_URL is required")
    engine = create_engine(settings.accounting_database_url, pool_pre_ping=True)
    prepare_accounting(engine)
    client = None
    if settings.model_calls_enabled:
        client = create_chat_client(settings)
    fallback_client = fallback_capacity = None
    if settings.model_calls_enabled and settings.model_fallback_enabled:
        backup = settings.model_copy(update={
            "model_provider": settings.model_fallback_provider,
            "agent_model": settings.model_fallback_model,
            "openai_api_key": settings.model_fallback_api_key,
            "openai_base_url": settings.model_fallback_base_url,
        })
        fallback_capacity = load_model_capacity(
            backup.agent_model, backup.openai_base_url, fallback=True,
            fallback_path=settings.model_fallback_capacity_path,
        )
        fallback_client = create_chat_client(backup)
    sensitive = [
        settings.openai_api_key.get_secret_value(),
        settings.auth_admin_password.get_secret_value(),
        settings.auth_admin_password_hash.get_secret_value(),
        settings.auth_session_secret.get_secret_value(),
        settings.model_fallback_api_key.get_secret_value(),
        settings.github_token.get_secret_value(),
        *settings.asset_secrets(),
        settings.tavily_api_key.get_secret_value(),
        settings.brave_search_api_key.get_secret_value(),
        settings.sandbox_token.get_secret_value(),
        settings.sandbox_provisioner_token.get_secret_value(),
    ]
    if settings.searxng_base_url:
        parsed_searxng = urlsplit(settings.searxng_base_url)
        if parsed_searxng.password:
            sensitive.append(parsed_searxng.password)
            decoded_pw = unquote(parsed_searxng.password)
            if decoded_pw != parsed_searxng.password:
                sensitive.append(decoded_pw)
        if parsed_searxng.username or parsed_searxng.password:
            sensitive.append(settings.searxng_base_url)
    return ModelGateway(
        ModelLedger(engine),
        enabled=settings.model_calls_enabled,
        client=client,
        provider=settings.model_provider,
        max_retries=settings.model_max_retries,
        retry_base_delay_seconds=settings.model_retry_base_delay_seconds,
        retry_max_delay_seconds=settings.model_retry_max_delay_seconds,
        fallback_client=fallback_client,
        fallback_capacity=fallback_capacity,
        fallback_provider=settings.model_fallback_provider,
        fallback_model=settings.model_fallback_model or None,
        sensitive_values=[value for value in sensitive if value],
        capacity=load_model_capacity(settings.agent_model, settings.openai_base_url)
        if settings.model_calls_enabled
        else None,
    )
