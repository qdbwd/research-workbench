"""多源公开搜索引擎抽象：4 个免费内置源 + 3 个 .env 可选扩展源 + 离线总闸护栏。

所有垂直源和商业源均走固定白名单域名与严格超时，禁用环境代理，凭据严禁进入异常或日志。
"""

from __future__ import annotations

import json
import xml.etree.ElementTree as ET
from dataclasses import dataclass
from time import sleep as wait
from typing import Any, Protocol
from urllib.parse import urlsplit

import httpx
from ddgs import DDGS as _REAL_DDGS
from ddgs.exceptions import DDGSException, RatelimitException, TimeoutException

from knowledgeops_agent.core.config import Settings
from knowledgeops_agent.sources.search_config import AnyWebSearchConfig, SearchTimeRange

_ARXIV_ENDPOINT = "https://export.arxiv.org/api/query"
_OPENALEX_ENDPOINT = "https://api.openalex.org/works"
_GITHUB_ENDPOINT = "https://api.github.com/search/repositories"
_TAVILY_ENDPOINT = "https://api.tavily.com/search"
_BRAVE_ENDPOINT = "https://api.search.brave.com/res/v1/web/search"
_ARXIV_NS = {"atom": "http://www.w3.org/2005/Atom"}
_PROVIDER_MAX_RESPONSE_BYTES = 2 * 1024 * 1024


def _read_bounded_bytes(
    client: httpx.Client,
    method: str,
    url: str,
    *,
    max_bytes: int = _PROVIDER_MAX_RESPONSE_BYTES,
    **kwargs: Any,
) -> bytes:
    """流式读取搜索引擎上游响应，强限制 2 MiB 防异常响应导致 OOM。"""
    with client.stream(method, url, **kwargs) as response:
        response.raise_for_status()
        buf = bytearray()
        for chunk in response.iter_bytes(65536):
            buf.extend(chunk)
            if len(buf) > max_bytes:
                raise ValueError("search provider response exceeded size limit")
        return bytes(buf)


class ExternalSearchDisabled(ValueError):
    """离线模式显式关闭外部联网搜索（WEB_SEARCH_EXTERNAL_ENABLED=false）。"""


@dataclass(frozen=True)
class SearchHit:
    title: str
    url: str
    snippet: str
    provider: str
    published_at: str | None = None

    def to_dict(self) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "title": self.title[:500],
            "url": self.url,
            "snippet": self.snippet[:700],
            "provider": self.provider,
        }
        if self.published_at:
            payload["published_at"] = self.published_at
        return payload


class SearchProvider(Protocol):
    name: str

    def search(
        self,
        query: str,
        *,
        count: int,
        time_range: SearchTimeRange | None = None,
    ) -> list[SearchHit]: ...


def require_external_search_allowed(*, external_enabled: bool, has_custom_transport: bool) -> None:
    """离线测试总闸：显式注入测试 transport 时允许本地夹具，其余真实外网请求一律硬阻断。"""
    if not external_enabled and not has_custom_transport:
        raise ExternalSearchDisabled(
            "当前运行处于离线模式（WEB_SEARCH_EXTERNAL_ENABLED=false），已禁止发出外部联网搜索请求。"
        )


def reconstruct_openalex_abstract(inverted_index: dict[str, list[int]] | None) -> str:
    """将 OpenAlex 的 abstract_inverted_index 还原为可读摘要文本。"""
    if not isinstance(inverted_index, dict) or not inverted_index:
        return ""
    positioned: list[tuple[int, str]] = []
    for word, positions in inverted_index.items():
        if not isinstance(word, str) or not isinstance(positions, list):
            continue
        for pos in positions:
            if isinstance(pos, int) and pos >= 0:
                positioned.append((pos, word))
    if not positioned:
        return ""
    positioned.sort(key=lambda item: item[0])
    return " ".join(word for _, word in positioned[:160])


class DdgsProvider:
    name = "ddgs"

    def __init__(
        self,
        config: AnyWebSearchConfig,
        *,
        external_enabled: bool = True,
        sleep=wait,
        ddgs_factory=None,
    ):
        self.config = config
        self.external_enabled = external_enabled
        self.sleep = sleep
        self.ddgs_factory = ddgs_factory

    def _resolve_factory(self):
        if self.ddgs_factory is not None:
            return self.ddgs_factory
        from knowledgeops_agent.sources import web as web_module

        return web_module.DDGS

    def search(
        self,
        query: str,
        *,
        count: int,
        time_range: SearchTimeRange | None = None,
    ) -> list[SearchHit]:
        factory = self._resolve_factory()
        # 仅当调用真实 DDGS 类且离线总闸关闭时阻断；单测 monkeypatch 替身放行。
        require_external_search_allowed(
            external_enabled=self.external_enabled,
            has_custom_transport=factory is not _REAL_DDGS,
        )
        kwargs = self.config.search_kwargs(query, count=count, time_range=time_range)
        rows: list[dict] = []
        for attempt in range(3):
            try:
                rows = list(factory(timeout=self.config.timeout_seconds).text(query, **kwargs) or [])
                break
            except (RatelimitException, TimeoutException, DDGSException, httpx.HTTPError, OSError) as exc:
                if isinstance(exc, DDGSException) and "no results found" in str(exc).casefold():
                    return []
                if attempt == 2:
                    raise ValueError("网页搜索暂不可用。请缩短关键词，或用 read_web 直读官方链接。") from None
                self.sleep(0.25 * 2**attempt)
            except Exception:
                raise ValueError("网页搜索失败。请调整关键词，或用 read_web 直读官方链接。") from None
        hits: list[SearchHit] = []
        for row in rows[: kwargs["max_results"]]:
            url = str(row.get("href") or row.get("url") or "").strip()
            if not url:
                continue
            hits.append(
                SearchHit(
                    title=str(row.get("title") or "").strip()[:500],
                    url=url,
                    snippet=str(row.get("body") or row.get("snippet") or "").strip()[:700],
                    provider=self.name,
                )
            )
        return hits


class ArxivProvider:
    """免费学术一手源：arXiv Atom XML API（固定白名单 export.arxiv.org）。"""

    name = "arxiv"

    def __init__(
        self,
        *,
        timeout_seconds: int = 15,
        external_enabled: bool = True,
        transport: httpx.BaseTransport | None = None,
    ):
        self.timeout_seconds = timeout_seconds
        self.external_enabled = external_enabled
        self.transport = transport

    def search(
        self,
        query: str,
        *,
        count: int,
        time_range: SearchTimeRange | None = None,
    ) -> list[SearchHit]:
        require_external_search_allowed(
            external_enabled=self.external_enabled,
            has_custom_transport=self.transport is not None,
        )
        params = {
            "search_query": f"all:{query}",
            "start": 0,
            "max_results": max(1, min(count, 10)),
            "sortBy": "submittedDate" if time_range else "relevance",
            "sortOrder": "descending",
        }
        try:
            with httpx.Client(
                trust_env=False, timeout=self.timeout_seconds, transport=self.transport
            ) as client:
                raw_bytes = _read_bounded_bytes(
                    client,
                    "GET",
                    _ARXIV_ENDPOINT,
                    params=params,
                    headers={"User-Agent": "ResearchWorkbench/1.0 (academic search)"},
                )
                root = ET.fromstring(raw_bytes)
        except (httpx.HTTPError, OSError, ET.ParseError, ValueError):
            raise ValueError("arXiv 学术检索暂不可用。") from None

        hits: list[SearchHit] = []
        for entry in root.findall("atom:entry", _ARXIV_NS)[:count]:
            title = " ".join((entry.findtext("atom:title", default="", namespaces=_ARXIV_NS)).split())
            summary = " ".join((entry.findtext("atom:summary", default="", namespaces=_ARXIV_NS)).split())
            published = (entry.findtext("atom:published", default="", namespaces=_ARXIV_NS) or "").strip() or None
            entry_url = (entry.findtext("atom:id", default="", namespaces=_ARXIV_NS) or "").strip()
            pdf_url = None
            for link in entry.findall("atom:link", _ARXIV_NS):
                if link.attrib.get("type") == "application/pdf" and link.attrib.get("href"):
                    pdf_url = link.attrib["href"].strip()
                    break
            target_url = pdf_url or entry_url
            if not target_url:
                continue
            if target_url.startswith("http://arxiv.org/"):
                target_url = "https://" + target_url[len("http://") :]
            hits.append(
                SearchHit(
                    title=title or target_url,
                    url=target_url,
                    snippet=summary[:700],
                    provider=self.name,
                    published_at=published,
                )
            )
        return hits


class OpenAlexProvider:
    """免费学术图谱一手源：OpenAlex Works API（固定白名单 api.openalex.org）。"""

    name = "openalex"

    def __init__(
        self,
        *,
        timeout_seconds: int = 15,
        external_enabled: bool = True,
        transport: httpx.BaseTransport | None = None,
    ):
        self.timeout_seconds = timeout_seconds
        self.external_enabled = external_enabled
        self.transport = transport

    def search(
        self,
        query: str,
        *,
        count: int,
        time_range: SearchTimeRange | None = None,
    ) -> list[SearchHit]:
        require_external_search_allowed(
            external_enabled=self.external_enabled,
            has_custom_transport=self.transport is not None,
        )
        params: dict[str, Any] = {
            "search": query,
            "per-page": max(1, min(count, 10)),
        }
        try:
            with httpx.Client(
                trust_env=False, timeout=self.timeout_seconds, transport=self.transport
            ) as client:
                raw_bytes = _read_bounded_bytes(
                    client,
                    "GET",
                    _OPENALEX_ENDPOINT,
                    params=params,
                    headers={"User-Agent": "ResearchWorkbench/1.0 (academic search)"},
                )
                payload = json.loads(raw_bytes)
        except (httpx.HTTPError, OSError, ValueError):
            raise ValueError("OpenAlex 学术检索暂不可用。") from None

        hits: list[SearchHit] = []
        for work in (payload.get("results") or [])[:count]:
            if not isinstance(work, dict):
                continue
            oa = work.get("open_access") if isinstance(work.get("open_access"), dict) else {}
            loc = work.get("primary_location") if isinstance(work.get("primary_location"), dict) else {}
            url = (
                oa.get("oa_url")
                or loc.get("landing_page_url")
                or work.get("doi")
                or work.get("id")
                or ""
            )
            url = str(url).strip()
            if not url:
                continue
            title = str(work.get("display_name") or work.get("title") or url).strip()
            abstract = reconstruct_openalex_abstract(work.get("abstract_inverted_index"))
            year = work.get("publication_year")
            cited = work.get("cited_by_count")
            meta_parts = []
            if year:
                meta_parts.append(f"Year: {year}")
            if isinstance(cited, int):
                meta_parts.append(f"Citations: {cited}")
            prefix = f"[{' · '.join(meta_parts)}] " if meta_parts else ""
            snippet = (prefix + abstract).strip()[:700]
            published = str(work.get("publication_date") or (f"{year}-01-01" if year else "")) or None
            hits.append(
                SearchHit(
                    title=title,
                    url=url,
                    snippet=snippet,
                    provider=self.name,
                    published_at=published,
                )
            )
        return hits


class GitHubSearchProvider:
    """免费开源一手源：GitHub Search Repositories REST API（可选 .env GITHUB_TOKEN 提额）。"""

    name = "github"

    def __init__(
        self,
        *,
        token: str = "",
        timeout_seconds: int = 15,
        external_enabled: bool = True,
        transport: httpx.BaseTransport | None = None,
    ):
        self._token = token.strip()
        self.timeout_seconds = timeout_seconds
        self.external_enabled = external_enabled
        self.transport = transport

    def search(
        self,
        query: str,
        *,
        count: int,
        time_range: SearchTimeRange | None = None,
    ) -> list[SearchHit]:
        require_external_search_allowed(
            external_enabled=self.external_enabled,
            has_custom_transport=self.transport is not None,
        )
        headers = {
            "Accept": "application/vnd.github+json",
            "User-Agent": "ResearchWorkbench/1.0",
        }
        if self._token:
            headers["Authorization"] = f"Bearer {self._token}"
        params = {
            "q": query,
            "per_page": max(1, min(count, 10)),
            "sort": "updated" if time_range else "stars",
            "order": "desc",
        }
        try:
            with httpx.Client(
                trust_env=False, timeout=self.timeout_seconds, transport=self.transport
            ) as client:
                raw_bytes = _read_bounded_bytes(
                    client, "GET", _GITHUB_ENDPOINT, params=params, headers=headers
                )
                payload = json.loads(raw_bytes)
        except (httpx.HTTPError, OSError, ValueError):
            raise ValueError("GitHub 开源检索暂不可用。") from None

        hits: list[SearchHit] = []
        for item in (payload.get("items") or [])[:count]:
            if not isinstance(item, dict):
                continue
            url = str(item.get("html_url") or "").strip()
            if not url:
                continue
            full_name = str(item.get("full_name") or url).strip()
            desc = str(item.get("description") or "").strip()
            stars = item.get("stargazers_count")
            lang = item.get("language")
            badges = []
            if isinstance(stars, int):
                badges.append(f"★ {stars}")
            if lang:
                badges.append(str(lang))
            prefix = f"[{' · '.join(badges)}] " if badges else ""
            hits.append(
                SearchHit(
                    title=full_name,
                    url=url,
                    snippet=(prefix + desc).strip()[:700],
                    provider=self.name,
                    published_at=str(item.get("updated_at") or "") or None,
                )
            )
        return hits


class SearxngProvider:
    """自建开源元搜索引擎 SearXNG（端点仅由管理员 .env 注入）。"""

    name = "searxng"

    def __init__(
        self,
        *,
        base_url: str,
        timeout_seconds: int = 15,
        external_enabled: bool = True,
        transport: httpx.BaseTransport | None = None,
    ):
        self._base_url = base_url.strip().rstrip("/")
        self.timeout_seconds = timeout_seconds
        self.external_enabled = external_enabled
        self.transport = transport

    def search(
        self,
        query: str,
        *,
        count: int,
        time_range: SearchTimeRange | None = None,
    ) -> list[SearchHit]:
        require_external_search_allowed(
            external_enabled=self.external_enabled,
            has_custom_transport=self.transport is not None,
        )
        if not self._base_url:
            raise ValueError("未配置 SearXNG 服务端点。")
        parsed = urlsplit(self._base_url)
        if parsed.scheme not in {"http", "https"} or not parsed.hostname:
            raise ValueError("SearXNG 服务端点配置无效。")
        params: dict[str, Any] = {"q": query, "format": "json"}
        if time_range in {"day", "week", "month", "year"}:
            params["time_range"] = time_range
        try:
            with httpx.Client(
                trust_env=False, timeout=self.timeout_seconds, transport=self.transport
            ) as client:
                raw_bytes = _read_bounded_bytes(
                    client,
                    "GET",
                    f"{self._base_url}/search",
                    params=params,
                    headers={"User-Agent": "ResearchWorkbench/1.0"},
                )
                payload = json.loads(raw_bytes)
        except (httpx.HTTPError, OSError, ValueError):
            # 严禁将 _base_url 中的潜在凭据透出到异常信息中
            raise ValueError("SearXNG 搜索暂不可用。") from None

        hits: list[SearchHit] = []
        for row in (payload.get("results") or [])[:count]:
            if not isinstance(row, dict):
                continue
            url = str(row.get("url") or "").strip()
            if not url:
                continue
            hits.append(
                SearchHit(
                    title=str(row.get("title") or url).strip(),
                    url=url,
                    snippet=str(row.get("content") or row.get("snippet") or "").strip(),
                    provider=self.name,
                    published_at=str(row.get("publishedDate") or "") or None,
                )
            )
        return hits


class TavilyProvider:
    """可选商业搜索源：Tavily Search API（API Key 仅由 .env 注入，绝不落库或回显）。"""

    name = "tavily"

    def __init__(
        self,
        *,
        api_key: str,
        timeout_seconds: int = 15,
        external_enabled: bool = True,
        transport: httpx.BaseTransport | None = None,
    ):
        self._api_key = api_key.strip()
        self.timeout_seconds = timeout_seconds
        self.external_enabled = external_enabled
        self.transport = transport

    def search(
        self,
        query: str,
        *,
        count: int,
        time_range: SearchTimeRange | None = None,
    ) -> list[SearchHit]:
        require_external_search_allowed(
            external_enabled=self.external_enabled,
            has_custom_transport=self.transport is not None,
        )
        if not self._api_key:
            raise ValueError("未配置 Tavily API 密钥。")
        body: dict[str, Any] = {
            "api_key": self._api_key,
            "query": query,
            "max_results": max(1, min(count, 10)),
            "search_depth": "basic",
        }
        if time_range == "day":
            body["days"] = 1
        elif time_range == "week":
            body["days"] = 7
        elif time_range == "month":
            body["days"] = 30
        elif time_range == "year":
            body["days"] = 365
        try:
            with httpx.Client(
                trust_env=False, timeout=self.timeout_seconds, transport=self.transport
            ) as client:
                raw_bytes = _read_bounded_bytes(client, "POST", _TAVILY_ENDPOINT, json=body)
                payload = json.loads(raw_bytes)
        except (httpx.HTTPError, OSError, ValueError):
            raise ValueError("Tavily 搜索暂不可用。") from None

        hits: list[SearchHit] = []
        for row in (payload.get("results") or [])[:count]:
            if not isinstance(row, dict):
                continue
            url = str(row.get("url") or "").strip()
            if not url:
                continue
            hits.append(
                SearchHit(
                    title=str(row.get("title") or url).strip(),
                    url=url,
                    snippet=str(row.get("content") or "").strip(),
                    provider=self.name,
                    published_at=str(row.get("published_date") or "") or None,
                )
            )
        return hits


class BraveApiProvider:
    """可选商业搜索源：Brave Search API（API Key 仅由 .env 注入，绝不落库或回显）。"""

    name = "brave_api"

    def __init__(
        self,
        *,
        api_key: str,
        timeout_seconds: int = 15,
        external_enabled: bool = True,
        transport: httpx.BaseTransport | None = None,
    ):
        self._api_key = api_key.strip()
        self.timeout_seconds = timeout_seconds
        self.external_enabled = external_enabled
        self.transport = transport

    def search(
        self,
        query: str,
        *,
        count: int,
        time_range: SearchTimeRange | None = None,
    ) -> list[SearchHit]:
        require_external_search_allowed(
            external_enabled=self.external_enabled,
            has_custom_transport=self.transport is not None,
        )
        if not self._api_key:
            raise ValueError("未配置 Brave Search API 密钥。")
        params: dict[str, Any] = {"q": query, "count": max(1, min(count, 10))}
        freshness = {"day": "pd", "week": "pw", "month": "pm", "year": "py"}
        if time_range in freshness:
            params["freshness"] = freshness[time_range]
        try:
            with httpx.Client(
                trust_env=False, timeout=self.timeout_seconds, transport=self.transport
            ) as client:
                raw_bytes = _read_bounded_bytes(
                    client,
                    "GET",
                    _BRAVE_ENDPOINT,
                    params=params,
                    headers={
                        "Accept": "application/json",
                        "X-Subscription-Token": self._api_key,
                    },
                )
                payload = json.loads(raw_bytes)
        except (httpx.HTTPError, OSError, ValueError):
            raise ValueError("Brave Search API 暂不可用。") from None

        web_section = payload.get("web") if isinstance(payload.get("web"), dict) else {}
        hits: list[SearchHit] = []
        for row in (web_section.get("results") or [])[:count]:
            if not isinstance(row, dict):
                continue
            url = str(row.get("url") or "").strip()
            if not url:
                continue
            hits.append(
                SearchHit(
                    title=str(row.get("title") or url).strip(),
                    url=url,
                    snippet=str(row.get("description") or "").strip(),
                    provider=self.name,
                    published_at=str(row.get("age") or "") or None,
                )
            )
        return hits


def build_providers(
    config: AnyWebSearchConfig,
    settings: Settings | None = None,
    *,
    sleep=wait,
    transports: dict[str, httpx.BaseTransport] | None = None,
) -> dict[str, SearchProvider]:
    """按运行冻结配置与进程部署凭据构造可用 Provider 注册表。"""
    ext_enabled = True if settings is None else bool(settings.web_search_external_enabled)
    trans = transports or {}
    timeout = config.timeout_seconds
    registry: dict[str, SearchProvider] = {}
    if config.ddgs_enabled:
        registry["ddgs"] = DdgsProvider(
            config, external_enabled=ext_enabled, sleep=sleep
        )
    if config.arxiv_enabled:
        registry["arxiv"] = ArxivProvider(
            timeout_seconds=timeout, external_enabled=ext_enabled, transport=trans.get("arxiv")
        )
    if config.openalex_enabled:
        registry["openalex"] = OpenAlexProvider(
            timeout_seconds=timeout, external_enabled=ext_enabled, transport=trans.get("openalex")
        )
    if config.github_enabled:
        token = settings.github_token.get_secret_value() if settings is not None else ""
        registry["github"] = GitHubSearchProvider(
            token=token, timeout_seconds=timeout, external_enabled=ext_enabled, transport=trans.get("github")
        )
    if config.searxng_enabled and settings is not None and settings.searxng_base_url.strip():
        registry["searxng"] = SearxngProvider(
            base_url=settings.searxng_base_url,
            timeout_seconds=timeout,
            external_enabled=ext_enabled,
            transport=trans.get("searxng"),
        )
    if config.tavily_enabled and settings is not None and settings.tavily_api_key.get_secret_value().strip():
        registry["tavily"] = TavilyProvider(
            api_key=settings.tavily_api_key.get_secret_value(),
            timeout_seconds=timeout,
            external_enabled=ext_enabled,
            transport=trans.get("tavily"),
        )
    if config.brave_api_enabled and settings is not None and settings.brave_search_api_key.get_secret_value().strip():
        registry["brave_api"] = BraveApiProvider(
            api_key=settings.brave_search_api_key.get_secret_value(),
            timeout_seconds=timeout,
            external_enabled=ext_enabled,
            transport=trans.get("brave_api"),
        )
    return registry
