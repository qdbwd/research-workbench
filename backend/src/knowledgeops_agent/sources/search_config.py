"""可校验、可冻结的在线搜索与深度搜索设置；绝不落库密钥，也不修改工具权限。

保留 WebSearchConfigV1（别名 WebSearchConfig）以 100% 兼容历史冻结的 RunResourceSnapshot，
并新增 WebSearchConfigV2 与单行数据库配置服务 WebSearchSettingsService。
"""

from __future__ import annotations

import ipaddress
import re
from pathlib import Path
from typing import Any, Literal
from urllib.parse import urlsplit

import yaml
from pydantic import BaseModel, ConfigDict, Field, field_validator

from knowledgeops_agent.core.config import Settings
from knowledgeops_agent.core.resources import bundled_resource, resource_path
from knowledgeops_agent.persistence.models import BrowserSettings, WebSearchSettings, utcnow
from knowledgeops_agent.vendor.deerflow.ddg_search_options import (
    _normalize_backend,
    _resolve_ddgs_region,
)

SEARCH_CONFIG_PATH = bundled_resource("config/web-search.yaml")
SearchTimeRange = Literal["day", "week", "month", "year"]
SearchFocus = Literal["general", "docs", "academic", "code"]
PlanConfirmationMode = Literal["confirm", "skip"]
GeneralProviderName = Literal["tavily", "brave_api", "searxng", "ddgs"]
DDGS_TIMELIMIT = {"day": "d", "week": "w", "month": "m", "year": "y"}

# 与 uv.lock 中 DDGS 9.16.0 实际引擎源码核对。升级库时一起复查，不能根据名字猜能力。
TEXT_BACKENDS = {
    "brave",
    "duckduckgo",
    "google",
    "grokipedia",
    "mojeek",
    "startpage",
    "wikipedia",
    "yahoo",
}
TIME_RANGE_BACKENDS = ("brave", "duckduckgo", "google", "startpage", "yahoo")
GENERAL_PROVIDERS = ("tavily", "brave_api", "searxng", "ddgs")

DEFAULT_DDGS_BACKENDS: tuple[str, ...] = ("brave", "duckduckgo", "startpage", "yahoo")
DEFAULT_PROVIDER_PRIORITY: tuple[GeneralProviderName, ...] = ("tavily", "brave_api", "searxng", "ddgs")
DEFAULT_PREFERRED_DOMAINS: tuple[str, ...] = (
    "arxiv.org",
    "openalex.org",
    "github.com",
    "rfc-editor.org",
    "w3.org",
    "ietf.org",
    "docs.python.org",
    "developer.mozilla.org",
    "postgresql.org",
    "kubernetes.io",
    "docs.docker.com",
    "react.dev",
    "nodejs.org",
    "rust-lang.org",
    "go.dev",
    "pytorch.org",
    "huggingface.co",
    "langchain.com",
    "fastapi.tiangolo.com",
    "sqlalchemy.org",
)
DEFAULT_BLOCKED_DOMAINS: tuple[str, ...] = (
    "csdn.net",
    "jb51.net",
    "51cto.com",
    "w3cschool.cn",
    "runoob.com",
    "jianshu.com",
    "baike.baidu.com",
    "wenku.baidu.com",
    "jingyan.baidu.com",
    "sohu.com",
    "163.com",
    "sina.com.cn",
    "chegg.com",
    "coursehero.com",
    "pinterest.com",
    "quora.com",
    "geeksforgeeks.org",
)

_HOST_RE = re.compile(r"^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$")


class WebSearchSettingsValidationError(ValueError):
    """设置参数或前置部署凭据校验失败（对应 HTTP 422）。"""


def normalize_domain(value: str) -> str:
    """将用户输入清洗为规范小写域名：去协议、路径、端口、前导通配符，拒绝 IP 地址并校验 host 合法性。"""
    if not isinstance(value, str):
        raise WebSearchSettingsValidationError("域名项必须为字符串")
    raw = value.strip()
    if not raw:
        raise WebSearchSettingsValidationError("域名项不能为空白")
    candidate = raw
    try:
        if "://" in candidate:
            parsed = urlsplit(candidate)
        else:
            # 兼容带路径或端口的裸域输入（如 docs.python.org:443/3/）
            parsed = urlsplit("https://" + candidate)
        candidate = parsed.hostname or ""
    except ValueError:
        raise WebSearchSettingsValidationError(f"无效的域名格式：{raw}") from None
    candidate = candidate.strip().lower().rstrip(".")
    while candidate.startswith("*."):
        candidate = candidate[2:]
    candidate = candidate.lstrip(".")
    if not candidate or len(candidate) > 253 or not _HOST_RE.fullmatch(candidate):
        raise WebSearchSettingsValidationError(f"无效的域名格式：{raw}")
    try:
        ipaddress.ip_address(candidate)
    except ValueError:
        pass
    else:
        raise WebSearchSettingsValidationError(f"仅支持域名，不支持 IP 地址：{raw}")
    return candidate


def normalize_domain_list(values: Any) -> list[str]:
    """清洗域名列表并保序去重。"""
    if not isinstance(values, (list, tuple)):
        raise WebSearchSettingsValidationError("域名列表必须为数组")
    if len(values) > 200:
        raise WebSearchSettingsValidationError("域名列表最多支持 200 条")
    cleaned: list[str] = []
    for item in values:
        cleaned.append(normalize_domain(item))
    return list(dict.fromkeys(cleaned))


def _validate_ddgs_backends_list(value: Any) -> list[str]:
    if not isinstance(value, (str, list, tuple)) or not value:
        raise ValueError("ddgs_backends must be a nonempty name or list")
    entries = [value] if isinstance(value, str) else list(value)
    if any(not isinstance(item, str) or not item.strip() for item in entries):
        raise ValueError("ddgs_backends entries must be nonempty strings")
    parts = [part.strip().lower() for part in _normalize_backend(entries).split(",")]
    if any(part not in TEXT_BACKENDS | {"auto", "all"} for part in parts):
        raise ValueError("ddgs_backends contains an unsupported DDGS 9.16 text engine")
    if len(parts) > 1 and {"auto", "all"} & set(parts):
        raise ValueError("auto/all cannot be combined with explicit backends")
    return list(dict.fromkeys(parts))


def _validate_region(value: str) -> str:
    cleaned = value.strip().lower()
    if cleaned != "auto" and not re.fullmatch(r"[a-z]{2,3}-[a-z]{2,3}", cleaned):
        raise ValueError("region must be auto or a DDGS locale such as cn-zh/us-en/wt-wt")
    return cleaned


def _ddgs_search_kwargs(
    *,
    backend: str,
    region: str,
    safesearch: str,
    default_max_results: int,
    max_allowed_count: int,
    query: str,
    count: int | None = None,
    time_range: SearchTimeRange | None = None,
) -> dict[str, Any]:
    effective_count = default_max_results if count is None else count
    if (
        isinstance(effective_count, bool)
        or not isinstance(effective_count, int)
        or not 1 <= effective_count <= max_allowed_count
    ):
        raise ValueError(f"count must be an integer from 1 to {max_allowed_count}")
    effective_backend = backend
    if time_range is not None:
        if time_range not in DDGS_TIMELIMIT:
            raise ValueError("time_range must be day, week, month or year")
        selected = effective_backend.split(",")
        capable = (
            list(TIME_RANGE_BACKENDS)
            if effective_backend in {"auto", "all"}
            else [name for name in selected if name in TIME_RANGE_BACKENDS]
        )
        if not capable:
            raise ValueError(
                "configured backends do not support time_range; omit it or change configuration"
            )
        effective_backend = ",".join(capable)
    effective_region = region
    if effective_region == "auto":
        effective_region = "cn-zh" if any("\u4e00" <= letter <= "\u9fff" for letter in query) else "wt-wt"
    kwargs: dict[str, Any] = {
        "backend": effective_backend,
        "region": _resolve_ddgs_region(query, effective_region, effective_backend),
        "safesearch": safesearch,
        "max_results": effective_count,
    }
    if time_range is not None:
        kwargs["timelimit"] = DDGS_TIMELIMIT[time_range]
    return kwargs


class WebSearchConfigV1(BaseModel):
    """历史 v1 冻结配置契约：不改写旧快照，也不修改历史任务的行为。"""

    model_config = ConfigDict(frozen=True, extra="forbid", hide_input_in_errors=True)
    version: Literal[1] = 1
    backend: str = "brave,duckduckgo,startpage,yahoo"
    region: str = "auto"
    safesearch: Literal["on", "moderate", "off"] = "moderate"
    max_results: int = Field(default=5, ge=1, le=8, strict=True)
    timeout_seconds: int = Field(default=15, ge=1, le=60, strict=True)

    @field_validator("backend", mode="before")
    @classmethod
    def valid_backend(cls, value: Any) -> str:
        """允许YAML列表或逗号字符串；拒绝拼错引擎，避免DDGS静默退回auto。"""
        return ",".join(_validate_ddgs_backends_list(value))

    @field_validator("region")
    @classmethod
    def valid_region(cls, value: str) -> str:
        return _validate_region(value)

    # 为统一多源管道提供只读兼容视图，历史 v1 快照严守原单源行为，不悄悄扩大外部源。
    @property
    def ddgs_enabled(self) -> bool:
        return True

    @property
    def ddgs_backends(self) -> tuple[str, ...]:
        return tuple(self.backend.split(","))

    @property
    def arxiv_enabled(self) -> bool:
        return False

    @property
    def openalex_enabled(self) -> bool:
        return False

    @property
    def github_enabled(self) -> bool:
        return False

    @property
    def searxng_enabled(self) -> bool:
        return False

    @property
    def tavily_enabled(self) -> bool:
        return False

    @property
    def brave_api_enabled(self) -> bool:
        return False

    @property
    def provider_priority(self) -> tuple[str, ...]:
        return ("ddgs",)

    @property
    def default_focus(self) -> SearchFocus:
        return "general"

    @property
    def preferred_domains(self) -> tuple[str, ...]:
        return ()

    @property
    def blocked_domains(self) -> tuple[str, ...]:
        return ()

    @property
    def pdf_read_enabled(self) -> bool:
        return False

    @property
    def pdf_max_bytes(self) -> int:
        return 5 * 1024 * 1024

    @property
    def pdf_max_pages(self) -> int:
        return 40

    @property
    def dynamic_fallback_enabled(self) -> bool:
        return False

    @property
    def dynamic_fallback_max_pages(self) -> int:
        return 0

    @property
    def plan_confirmation_mode(self) -> PlanConfirmationMode:
        return "confirm"

    @property
    def allow_business_auto_deep_search(self) -> bool:
        return False

    @property
    def max_read_pages(self) -> int:
        return 12

    @property
    def max_reflection_rounds(self) -> int:
        return 2

    @property
    def subagent_fanout_enabled(self) -> bool:
        return False

    @property
    def snapshot_ttl_hours(self) -> int:
        return 24

    @classmethod
    def from_snapshot(cls, value: dict | None) -> WebSearchConfigV1 | WebSearchConfigV2:
        """老快照沿用当时写死的配置，同时无缝识别 v2 新快照，绝不回写历史。"""
        if value is None:
            return cls(
                backend="brave,duckduckgo,startpage,yahoo",
                region="auto",
                safesearch="moderate",
                max_results=5,
                timeout_seconds=15,
            )
        if isinstance(value, dict) and value.get("version") == 2:
            return WebSearchConfigV2.model_validate(value)
        return cls.model_validate(value)

    def search_kwargs(
        self, query: str, *, count: int | None = None, time_range: SearchTimeRange | None = None
    ) -> dict[str, Any]:
        return _ddgs_search_kwargs(
            backend=self.backend,
            region=self.region,
            safesearch=self.safesearch,
            default_max_results=self.max_results,
            max_allowed_count=8,
            query=query,
            count=count,
            time_range=time_range,
        )


class WebSearchConfigV2(BaseModel):
    """v2 冻结快照配置：涵盖多源、过滤、直读增强与深搜策略，绝不含任何密钥或明文凭据。"""

    model_config = ConfigDict(frozen=True, extra="forbid", hide_input_in_errors=True)
    version: Literal[2] = 2
    ddgs_enabled: bool = True
    ddgs_backends: tuple[str, ...] = DEFAULT_DDGS_BACKENDS
    region: str = "auto"
    safesearch: Literal["on", "moderate", "off"] = "moderate"
    arxiv_enabled: bool = True
    openalex_enabled: bool = True
    github_enabled: bool = True
    searxng_enabled: bool = False
    tavily_enabled: bool = False
    brave_api_enabled: bool = False
    provider_priority: tuple[GeneralProviderName, ...] = DEFAULT_PROVIDER_PRIORITY
    default_focus: SearchFocus = "general"
    preferred_domains: tuple[str, ...] = DEFAULT_PREFERRED_DOMAINS
    blocked_domains: tuple[str, ...] = DEFAULT_BLOCKED_DOMAINS
    pdf_read_enabled: bool = True
    pdf_max_bytes: int = Field(default=5242880, ge=262144, le=20971520, strict=True)
    pdf_max_pages: int = Field(default=40, ge=1, le=200, strict=True)
    dynamic_fallback_enabled: bool = True
    dynamic_fallback_max_pages: int = Field(default=3, ge=0, le=10, strict=True)
    plan_confirmation_mode: PlanConfirmationMode = "confirm"
    allow_business_auto_deep_search: bool = True
    max_read_pages: int = Field(default=12, ge=4, le=30, strict=True)
    max_reflection_rounds: int = Field(default=2, ge=0, le=3, strict=True)
    subagent_fanout_enabled: bool = True
    snapshot_ttl_hours: int = Field(default=24, ge=6, le=72, strict=True)
    max_results: int = Field(default=6, ge=1, le=10, strict=True)
    timeout_seconds: int = Field(default=15, ge=5, le=30, strict=True)

    @field_validator("ddgs_backends", mode="before")
    @classmethod
    def valid_ddgs_backends(cls, value: Any) -> tuple[str, ...]:
        return tuple(_validate_ddgs_backends_list(value))

    @field_validator("region")
    @classmethod
    def valid_region(cls, value: str) -> str:
        return _validate_region(value)

    @field_validator("provider_priority", mode="before")
    @classmethod
    def valid_provider_priority(cls, value: Any) -> tuple[str, ...]:
        if not isinstance(value, (list, tuple)) or not value:
            raise ValueError("provider_priority must be a nonempty list")
        cleaned = [str(item).strip().lower() for item in value]
        if any(item not in GENERAL_PROVIDERS for item in cleaned):
            raise ValueError("provider_priority contains an unsupported provider")
        return tuple(dict.fromkeys(cleaned))

    @field_validator("preferred_domains", "blocked_domains", mode="before")
    @classmethod
    def valid_domains(cls, value: Any) -> tuple[str, ...]:
        return tuple(normalize_domain_list(list(value) if value is not None else []))

    @property
    def backend(self) -> str:
        return ",".join(self.ddgs_backends)

    @classmethod
    def from_snapshot(cls, value: dict | None) -> WebSearchConfigV1 | WebSearchConfigV2:
        return WebSearchConfigV1.from_snapshot(value)

    def search_kwargs(
        self, query: str, *, count: int | None = None, time_range: SearchTimeRange | None = None
    ) -> dict[str, Any]:
        return _ddgs_search_kwargs(
            backend=self.backend,
            region=self.region,
            safesearch=self.safesearch,
            default_max_results=self.max_results,
            max_allowed_count=10,
            query=query,
            count=count,
            time_range=time_range,
        )


# 保持旧名称向后兼容（支持既有 WebSearchConfig(...) 与 WebSearchConfig.from_snapshot(...)）
WebSearchConfig = WebSearchConfigV1
AnyWebSearchConfig = WebSearchConfigV1 | WebSearchConfigV2


def load_web_search_config(path: Path | None = None) -> WebSearchConfigV1:
    """读取静态 YAML 默认配置；文件损坏或未知字段明确失败。"""
    path = path or resource_path("WEB_SEARCH_CONFIG_PATH", SEARCH_CONFIG_PATH)
    try:
        return WebSearchConfigV1.model_validate(yaml.safe_load(path.read_text(encoding="utf-8")))
    except (OSError, ValueError, yaml.YAMLError) as exc:
        raise ValueError(f"invalid web_search configuration: {exc}") from exc


def default_web_search_settings_dict() -> dict[str, Any]:
    """内置默认参数与推荐黑白名单，供设置响应 defaults 与恢复默认使用。"""
    return {
        "ddgs_enabled": True,
        "ddgs_backends": list(DEFAULT_DDGS_BACKENDS),
        "region": "auto",
        "safesearch": "moderate",
        "arxiv_enabled": True,
        "openalex_enabled": True,
        "github_enabled": True,
        "searxng_enabled": False,
        "tavily_enabled": False,
        "brave_api_enabled": False,
        "provider_priority": list(DEFAULT_PROVIDER_PRIORITY),
        "default_focus": "general",
        "preferred_domains": list(DEFAULT_PREFERRED_DOMAINS),
        "blocked_domains": list(DEFAULT_BLOCKED_DOMAINS),
        "pdf_read_enabled": True,
        "pdf_max_bytes": 5242880,
        "pdf_max_pages": 40,
        "dynamic_fallback_enabled": True,
        "dynamic_fallback_max_pages": 3,
        "plan_confirmation_mode": "confirm",
        "allow_business_auto_deep_search": True,
        "max_read_pages": 12,
        "max_reflection_rounds": 2,
        "subagent_fanout_enabled": True,
        "snapshot_ttl_hours": 24,
        "max_results": 6,
        "timeout_seconds": 15,
    }


def config_from_row(row: WebSearchSettings | None) -> WebSearchConfigV2:
    """将数据库单行设置转换为不可变冻结的 WebSearchConfigV2（零密钥）。"""
    if row is None:
        return WebSearchConfigV2()
    return WebSearchConfigV2(
        ddgs_enabled=row.ddgs_enabled,
        ddgs_backends=tuple(row.ddgs_backends or DEFAULT_DDGS_BACKENDS),
        region=row.region,
        safesearch=row.safesearch,  # type: ignore[arg-type]
        arxiv_enabled=row.arxiv_enabled,
        openalex_enabled=row.openalex_enabled,
        github_enabled=row.github_enabled,
        searxng_enabled=row.searxng_enabled,
        tavily_enabled=row.tavily_enabled,
        brave_api_enabled=row.brave_api_enabled,
        provider_priority=tuple(row.provider_priority or DEFAULT_PROVIDER_PRIORITY),  # type: ignore[arg-type]
        default_focus=row.default_focus,  # type: ignore[arg-type]
        preferred_domains=tuple(row.preferred_domains or ()),
        blocked_domains=tuple(row.blocked_domains or ()),
        pdf_read_enabled=row.pdf_read_enabled,
        pdf_max_bytes=row.pdf_max_bytes,
        pdf_max_pages=row.pdf_max_pages,
        dynamic_fallback_enabled=row.dynamic_fallback_enabled,
        dynamic_fallback_max_pages=row.dynamic_fallback_max_pages,
        plan_confirmation_mode=row.plan_confirmation_mode,  # type: ignore[arg-type]
        allow_business_auto_deep_search=row.allow_business_auto_deep_search,
        max_read_pages=row.max_read_pages,
        max_reflection_rounds=row.max_reflection_rounds,
        subagent_fanout_enabled=row.subagent_fanout_enabled,
        snapshot_ttl_hours=row.snapshot_ttl_hours,
        max_results=row.max_results,
        timeout_seconds=row.timeout_seconds,
    )


def freeze_web_search_config(session) -> WebSearchConfigV2:
    """在根任务首次冻结事务中读取单行配置，无行时使用 v2 默认值。"""
    row = session.get(WebSearchSettings, "default")
    return config_from_row(row)


class WebSearchSettingsPatch(BaseModel):
    """PATCH /api/web-search/settings 请求模型，严格禁止未知字段并要求乐观锁 revision。"""

    model_config = ConfigDict(extra="forbid", hide_input_in_errors=True)
    expected_revision: int = Field(ge=1)
    ddgs_enabled: bool | None = None
    ddgs_backends: list[str] | None = None
    region: str | None = None
    safesearch: Literal["on", "moderate", "off"] | None = None
    arxiv_enabled: bool | None = None
    openalex_enabled: bool | None = None
    github_enabled: bool | None = None
    searxng_enabled: bool | None = None
    tavily_enabled: bool | None = None
    brave_api_enabled: bool | None = None
    provider_priority: list[GeneralProviderName] | None = None
    default_focus: SearchFocus | None = None
    preferred_domains: list[str] | None = None
    blocked_domains: list[str] | None = None
    pdf_read_enabled: bool | None = None
    pdf_max_bytes: int | None = Field(default=None, ge=262144, le=20971520, strict=True)
    pdf_max_pages: int | None = Field(default=None, ge=1, le=200, strict=True)
    dynamic_fallback_enabled: bool | None = None
    dynamic_fallback_max_pages: int | None = Field(default=None, ge=0, le=10, strict=True)
    plan_confirmation_mode: PlanConfirmationMode | None = None
    allow_business_auto_deep_search: bool | None = None
    max_read_pages: int | None = Field(default=None, ge=4, le=30, strict=True)
    max_reflection_rounds: int | None = Field(default=None, ge=0, le=3, strict=True)
    subagent_fanout_enabled: bool | None = None
    snapshot_ttl_hours: int | None = Field(default=None, ge=6, le=72, strict=True)
    max_results: int | None = Field(default=None, ge=1, le=10, strict=True)
    timeout_seconds: int | None = Field(default=None, ge=5, le=30, strict=True)


class WebSearchSettingsService:
    """控制锁下读写 web_search_settings 单行记录；绝不回显任何 .env 密钥与凭据端点。"""

    def __init__(self, sessions, settings: Settings):
        self.sessions = sessions
        self.settings = settings

    def deployment_status(self, session) -> dict[str, bool]:
        from knowledgeops_agent.harness.browser.settings import chromium, entrypoint

        browser_row = session.get(BrowserSettings, "default")
        browser_env_enabled = bool(self.settings.browser_enabled)
        browser_runtime_available = bool(
            browser_env_enabled
            and entrypoint(self.settings) is not None
            and chromium(self.settings) is not None
        )
        return {
            "external_enabled": bool(self.settings.web_search_external_enabled),
            "github_token_configured": bool(self.settings.github_token.get_secret_value().strip()),
            "searxng_configured": bool(self.settings.searxng_base_url.strip()),
            "tavily_configured": bool(self.settings.tavily_api_key.get_secret_value().strip()),
            "brave_api_configured": bool(self.settings.brave_search_api_key.get_secret_value().strip()),
            "browser_env_enabled": browser_env_enabled,
            "browser_settings_enabled": bool(browser_env_enabled and browser_row is not None),
            "browser_runtime_available": browser_runtime_available,
        }

    def view(self, session) -> dict[str, Any]:
        row = session.get(WebSearchSettings, "default")
        defaults = default_web_search_settings_dict()
        if row is None:
            data = {
                "revision": 1,
                **defaults,
                "updated_at": None,
            }
        else:
            data = {
                "revision": row.revision,
                "ddgs_enabled": row.ddgs_enabled,
                "ddgs_backends": list(row.ddgs_backends or DEFAULT_DDGS_BACKENDS),
                "region": row.region,
                "safesearch": row.safesearch,
                "arxiv_enabled": row.arxiv_enabled,
                "openalex_enabled": row.openalex_enabled,
                "github_enabled": row.github_enabled,
                "searxng_enabled": row.searxng_enabled,
                "tavily_enabled": row.tavily_enabled,
                "brave_api_enabled": row.brave_api_enabled,
                "provider_priority": list(row.provider_priority or DEFAULT_PROVIDER_PRIORITY),
                "default_focus": row.default_focus,
                "preferred_domains": list(row.preferred_domains or []),
                "blocked_domains": list(row.blocked_domains or []),
                "pdf_read_enabled": row.pdf_read_enabled,
                "pdf_max_bytes": row.pdf_max_bytes,
                "pdf_max_pages": row.pdf_max_pages,
                "dynamic_fallback_enabled": row.dynamic_fallback_enabled,
                "dynamic_fallback_max_pages": row.dynamic_fallback_max_pages,
                "plan_confirmation_mode": row.plan_confirmation_mode,
                "allow_business_auto_deep_search": row.allow_business_auto_deep_search,
                "max_read_pages": row.max_read_pages,
                "max_reflection_rounds": row.max_reflection_rounds,
                "subagent_fanout_enabled": row.subagent_fanout_enabled,
                "snapshot_ttl_hours": row.snapshot_ttl_hours,
                "max_results": row.max_results,
                "timeout_seconds": row.timeout_seconds,
                "updated_at": row.updated_at.isoformat() if row.updated_at else None,
            }
        data["defaults"] = defaults
        data["deployment"] = self.deployment_status(session)
        return data

    def get(self) -> dict[str, Any]:
        with self.sessions() as session:
            return self.view(session)

    def update(self, patch: WebSearchSettingsPatch) -> dict[str, Any]:
        from knowledgeops_agent.app.runs.control import lock_control

        updates = patch.model_dump(exclude_unset=True)
        expected_revision = updates.pop("expected_revision")
        if any(value is None for value in updates.values()):
            raise WebSearchSettingsValidationError("设置项不能传入 null；不修改请省略该字段")

        if "ddgs_backends" in updates:
            try:
                updates["ddgs_backends"] = _validate_ddgs_backends_list(updates["ddgs_backends"])
            except ValueError as exc:
                raise WebSearchSettingsValidationError(str(exc)) from None
        if "region" in updates:
            try:
                updates["region"] = _validate_region(updates["region"])
            except ValueError as exc:
                raise WebSearchSettingsValidationError(str(exc)) from None
        if "provider_priority" in updates:
            priority = list(dict.fromkeys(updates["provider_priority"]))
            if not priority or not set(priority) <= set(GENERAL_PROVIDERS):
                raise WebSearchSettingsValidationError("provider_priority 必须包含有效的搜索引擎名称")
            updates["provider_priority"] = priority
        if "preferred_domains" in updates:
            updates["preferred_domains"] = normalize_domain_list(updates["preferred_domains"])
        if "blocked_domains" in updates:
            updates["blocked_domains"] = normalize_domain_list(updates["blocked_domains"])

        # 强校验 .env 凭据/端点存在性，未配置禁止开启对应扩展引擎
        if updates.get("searxng_enabled") is True and not self.settings.searxng_base_url.strip():
            raise WebSearchSettingsValidationError(
                "未在 .env 中配置 SEARXNG_BASE_URL，无法开启 SearXNG 扩展搜索源。"
            )
        if updates.get("tavily_enabled") is True and not self.settings.tavily_api_key.get_secret_value().strip():
            raise WebSearchSettingsValidationError(
                "未在 .env 中配置 TAVILY_API_KEY，无法开启 Tavily 扩展搜索源。"
            )
        if updates.get("brave_api_enabled") is True and not self.settings.brave_search_api_key.get_secret_value().strip():
            raise WebSearchSettingsValidationError(
                "未在 .env 中配置 BRAVE_SEARCH_API_KEY，无法开启 Brave Search API 扩展搜索源。"
            )

        with self.sessions.begin() as session:
            lock_control(session)
            row = session.get(WebSearchSettings, "default")
            if row is None:
                defaults = default_web_search_settings_dict()
                row = WebSearchSettings(id="default", revision=1, **defaults)
                session.add(row)
                session.flush()
            if row.revision != expected_revision:
                raise ValueError("在线搜索设置修订已变化，请刷新最新版本后再保存。")
            changed = False
            for field_name, new_value in updates.items():
                if getattr(row, field_name) != new_value:
                    setattr(row, field_name, new_value)
                    changed = True
            if changed:
                row.revision += 1
                row.updated_at = utcnow()
            session.flush()
            return self.view(session)
