"""公开网页发现、多源搜索、在线 PDF 纯文本直读、动态页原子降级与 L3 临时快照。

搜索结果只用于发现 URL；实际读取后才产生可引用证据/快照。DNS 结果验证后直接
连接该 IP，并保留 Host/TLS 域名校验，避免验证与连接之间再次解析被替换。
"""

from __future__ import annotations

import io
import ipaddress
import re
import socket
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from time import monotonic
from time import sleep as wait
from typing import Any
from urllib.parse import urljoin

import httpx
from ddgs import DDGS
from ddgs.exceptions import DDGSException, RatelimitException, TimeoutException
from pypdf import PdfReader

from knowledgeops_agent.core.config import Settings
from knowledgeops_agent.persistence.models import Run
from knowledgeops_agent.sources.html_extract import extract_html_to_markdown
from knowledgeops_agent.sources.html_extract import (
    normalize_trafilatura_markdown as normalize_trafilatura_markdown,
)
from knowledgeops_agent.sources.passages import extract_outline, locate_passages
from knowledgeops_agent.sources.providers import (
    ExternalSearchDisabled,
    build_providers,
    require_external_search_allowed,
)
from knowledgeops_agent.sources.ranking import (
    canonicalize_url,
    classify_authority,
    rank_and_filter_hits,
    select_providers,
)
from knowledgeops_agent.sources.search_config import (
    AnyWebSearchConfig,
    SearchFocus,
    SearchTimeRange,
    WebSearchConfigV2,
    load_web_search_config,
)
from knowledgeops_agent.sources.service import SourceService
from knowledgeops_agent.sources.snapshots import WebSnapshotService

SCANNED_PDF_UNSUPPORTED_MESSAGE = (
    "该在线 PDF 为扫描件或受加密保护，未启用同步 OCR；请下载后通过材料库上传走异步 OCR 解析"
)


def _strip_leading_yaml_frontmatter(text: str) -> tuple[str, str | None]:
    """仅检查 Markdown 开头的有限窗口；不加载 YAML，也不改动正文的缩进与换行。"""
    offset = 0
    opened = has_key = False
    title = None
    # 多读一字，避免恰好把超长行截成合法分隔符。
    for number, raw_line in enumerate(text[:8001].splitlines(keepends=True), 1):
        offset += len(raw_line)
        if number > 100 or offset > 8000:
            break
        line = raw_line.rstrip()
        if number == 1:
            line = line.removeprefix("\ufeff")
        if not line:
            continue
        if not opened:
            if line != "---":
                break
            opened = True
            continue
        if line in {"---", "..."}:
            if not has_key:
                break
            # 只移除分隔符后的完整空行，保留首行代码的缩进。
            while blank := _BLANK_MARKDOWN_LINE.match(text, offset):
                offset = blank.end()
            body = text[offset:]
            if len(body.strip()) >= 60:
                return body, title
            break
        stripped = line.lstrip()
        if (not has_key and stripped.startswith(("~~~", "```", "# "))) or line.startswith(("~~~", "```")):
            break
        key = re.match(r"([A-Za-z0-9_.-]+)[ \t]*:(?=[ \t]|$)", line)
        if key:
            has_key = True
            if key[1] == "title":
                value = line[key.end():].strip()
                if len(value) >= 2 and value[0] in "\"'" and value[-1] == value[0]:
                    value = value[1:-1].strip()
                if value and value not in {"|", ">", "|-", ">-", "|+", ">+"}:
                    title = value[:500]
    return text, None


_BLANK_MARKDOWN_LINE = re.compile(r"[ \t]*(?:\r\n?|\n)")


def _markdown_heading(text: str) -> str | None:
    """优先选正文首个一级标题，不把围栏中的注释当作文档标题。"""
    fence = ""
    for raw_line in text.removeprefix("\ufeff").splitlines():
        line = raw_line.lstrip(" ")
        if len(raw_line) - len(line) > 3:
            continue
        if fence:
            if line.startswith(fence) and not line.rstrip().strip(fence[0]):
                fence = ""
            continue
        if line.startswith(("```", "~~~")):
            marker = line[:len(line) - len(line.lstrip(line[0]))]
            if marker[0] != "`" or "`" not in line[len(marker):]:
                fence = marker
        elif line.startswith(("# ", "#\t")) and (heading := line[1:].strip()):
            return heading[:500]
    return None


def public_url(value: str) -> httpx.URL:
    """仅允许标准端口的公开 HTTP(S) 页面，不接受凭据、文件路径或本地协议。"""
    if len(value) > 4096:
        raise ValueError("web URL is too long")
    try:
        url = httpx.URL(value)
        if (
            url.scheme not in {"http", "https"}
            or not url.host
            or url.userinfo
            or url.port not in {None, 80, 443}
        ):
            raise ValueError("only public HTTP(S) URLs on ports 80/443 are allowed")
        return url.copy_with(fragment=None)
    except httpx.InvalidURL:
        raise ValueError("invalid public web URL") from None


def resolve_addresses(host: str, port: int) -> list[str]:
    """优先系统 DNS；代理返回合成地址时取得真实公网解析，显式 IP 不走回退。"""
    try:
        return [str(ipaddress.ip_address(host))]
    except ValueError:
        pass
    addresses = list(
        dict.fromkeys(
            str(item[4][0]) for item in socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
        )
    )
    synthetic = [ipaddress.ip_network("198.18.0.0/15"), ipaddress.ip_network("2001:2::/48")]
    if addresses and all(
        any(ipaddress.ip_address(ip) in block for block in synthetic) for ip in addresses
    ):
        if "." not in host or host.endswith((".local", ".internal", ".localhost")):
            raise ValueError("web target must be a public domain")
        return resolve_public_dns(host)
    return addresses


def resolve_public_dns(host: str) -> list[str]:
    """通过固定 Cloudflare DoH 解析，不使用用户可指定的 DNS 服务。"""
    addresses: list[str] = []
    with httpx.Client(trust_env=False, timeout=8) as client:
        for record_type in ("A", "AAAA"):
            response = client.get(
                "https://1.1.1.1/dns-query",
                params={"name": host, "type": record_type},
                headers={"Host": "cloudflare-dns.com", "Accept": "application/dns-json"},
                extensions={"sni_hostname": "cloudflare-dns.com"},
            )
            response.raise_for_status()
            payload = response.json()
            if payload.get("Status") != 0:
                raise ValueError("public DNS resolution failed")
            addresses.extend(
                str(row["data"]) for row in payload.get("Answer", []) if row.get("type") in {1, 28}
            )
    return list(dict.fromkeys(addresses))


def extract_pdf_text_in_memory(
    data: bytes,
    *,
    max_pages: int = 40,
    min_chars: int = 80,
    fallback_title: str = "",
) -> tuple[str, dict[str, Any]]:
    """纯内存 pypdf 文本层提取；严禁调用 _ocr_page / pypdfium2 / _PDFIUM_LOCK。"""
    if not data.startswith(b"%PDF-"):
        raise ValueError("invalid PDF magic header")
    try:
        reader = PdfReader(io.BytesIO(data), strict=False)
        is_encrypted = bool(reader.is_encrypted)
    except Exception:
        raise ValueError("unable to parse online PDF file") from None

    if is_encrypted:
        try:
            if not reader.decrypt(""):
                return "", {
                    "status": "scanned_pdf_unsupported",
                    "message": SCANNED_PDF_UNSUPPORTED_MESSAGE,
                }
        except Exception:
            return "", {
                "status": "scanned_pdf_unsupported",
                "message": SCANNED_PDF_UNSUPPORTED_MESSAGE,
            }

    try:
        total_pages = len(reader.pages)
    except Exception:
        raise ValueError("unable to parse online PDF file") from None
    pages_to_read = min(total_pages, max(1, max_pages))
    sections: list[str] = []
    extracted_chars = 0
    for idx in range(pages_to_read):
        try:
            text = (reader.pages[idx].extract_text() or "").replace("\x00", "").strip()
        except Exception:
            text = ""
        if text:
            extracted_chars += len(text)
            sections.append(f"## Page {idx + 1}\n\n{text}")

    if extracted_chars < min_chars:
        return "", {
            "status": "scanned_pdf_unsupported",
            "message": SCANNED_PDF_UNSUPPORTED_MESSAGE,
            "total_pages": total_pages,
            "pages_read": pages_to_read,
        }

    meta_title = ""
    try:
        raw_meta = reader.metadata
        if raw_meta and getattr(raw_meta, "title", None):
            meta_title = str(raw_meta.title).strip()
    except Exception:
        meta_title = ""

    body = "\n\n".join(sections)
    if total_pages > pages_to_read:
        body += f"\n\n（注：本在线 PDF 共 {total_pages} 页，已直读前 {pages_to_read} 页文本层。）"
    return body, {
        "status": "ok",
        "title": (meta_title or fallback_title)[:500],
        "total_pages": total_pages,
        "pages_read": pages_to_read,
        "truncated_pages": total_pages > pages_to_read,
    }


@dataclass(frozen=True)
class WebSnapshot:
    url: str
    data: bytes
    mime_type: str


class PublicWebReader:
    """有大小/超时/重定向上限的 GET 客户端；可注入传输以验证安全边界。

    每个跳转重新校验全部 DNS 地址，拒绝任一非公网地址；实际连接固定到
    已校验地址。禁用环境代理与自动重定向，不继承用户站点 Cookie 或凭据。
    放行 application/pdf 时强校验 %PDF- 魔数并使用独立 pdf_max_bytes 上限。
    """

    def __init__(
        self,
        *,
        resolver=resolve_addresses,
        transport=None,
        max_bytes: int = 2 * 1024 * 1024,
        pdf_max_bytes: int = 5 * 1024 * 1024,
        allow_pdf: bool = True,
        external_enabled: bool = True,
    ):
        self.resolver = resolver
        self.transport = transport
        self.max_bytes = max_bytes
        self.pdf_max_bytes = pdf_max_bytes
        self.allow_pdf = allow_pdf
        self.external_enabled = external_enabled

    def fetch(self, value: str) -> WebSnapshot:
        current = public_url(value)
        require_external_search_allowed(
            external_enabled=self.external_enabled,
            has_custom_transport=self.transport is not None,
        )
        deadline = monotonic() + 40
        try:
            with httpx.Client(
                trust_env=False, follow_redirects=False, transport=self.transport, timeout=12
            ) as client:
                for _ in range(5):
                    addresses = self.resolver(
                        current.host, current.port or (443 if current.scheme == "https" else 80)
                    )
                    if not addresses or any(
                        (not ipaddress.ip_address(ip).is_global)
                        or ipaddress.ip_address(ip).is_multicast
                        for ip in addresses
                    ):
                        raise ValueError("web target must resolve exclusively to public addresses")
                    address = sorted(addresses, key=lambda ip: ":" in ip)[0]
                    target = current.copy_with(host=address)
                    client.cookies.clear()
                    with client.stream(
                        "GET",
                        target,
                        headers={
                            "Host": current.netloc.decode("ascii"),
                            "User-Agent": "KnowledgeOps/0.1 (public research)",
                            "Accept-Encoding": "identity",
                            "Accept": "text/markdown, text/html;q=0.9, application/xhtml+xml;q=0.8, */*;q=0.5",
                        },
                        extensions={"sni_hostname": current.host},
                    ) as response:
                        if response.status_code in {301, 302, 303, 307, 308}:
                            location = response.headers.get("location")
                            if not location:
                                raise ValueError("redirect has no location")
                            current = public_url(urljoin(str(current), location))
                            continue
                        if response.status_code != 200:
                            raise ValueError(f"web read failed with HTTP {response.status_code}")
                        mime = (
                            response.headers.get("content-type", "text/plain")
                            .split(";", 1)[0]
                            .strip()
                            .lower()
                        )
                        is_pdf = mime == "application/pdf"
                        allowed_mimes = {
                            "text/html",
                            "application/xhtml+xml",
                            "text/plain",
                            "text/markdown",
                        }
                        if is_pdf:
                            if not self.allow_pdf:
                                raise ValueError(
                                    "unsupported web content type; upload PDF files through materials"
                                )
                            byte_limit = self.pdf_max_bytes
                        elif mime in allowed_mimes:
                            byte_limit = self.max_bytes
                        else:
                            raise ValueError(
                                "unsupported web content type; upload PDF files through materials"
                            )
                        content = bytearray()
                        checked_magic = not is_pdf
                        for piece in response.iter_bytes(chunk_size=16384):
                            if monotonic() > deadline:
                                raise ValueError("web read time limit exceeded")
                            if len(content) + len(piece) > byte_limit:
                                raise ValueError("web response size limit exceeded")
                            content.extend(piece)
                            if not checked_magic and len(content) >= 5:
                                if not bytes(content[:5]).startswith(b"%PDF-"):
                                    raise ValueError("invalid PDF magic header")
                                checked_magic = True
                        if is_pdf and not bytes(content[:5]).startswith(b"%PDF-"):
                            raise ValueError("invalid PDF magic header")
                        return WebSnapshot(str(current), bytes(content), mime)
                raise ValueError("web redirect limit exceeded")
        except (httpx.HTTPError, OSError) as exc:
            raise ValueError(f"web read failed ({type(exc).__name__})") from None


class WebResearchService:
    """多源搜索与受控直读：工具阅读默认落 L3 临时网页快照，显式导入才直进 L1 材料库。"""

    def __init__(
        self,
        sources: SourceService,
        *,
        reader: PublicWebReader | None = None,
        searcher=None,
        search_config: AnyWebSearchConfig | None = None,
        settings: Settings | None = None,
        sleep=wait,
        transports: dict[str, httpx.BaseTransport] | None = None,
        dynamic_fetcher: Callable[[str], dict[str, Any]] | None = None,
        snapshots: WebSnapshotService | None = None,
    ):
        self.sources = sources
        self.settings = settings
        self.search_config: AnyWebSearchConfig = (
            search_config if search_config is not None else load_web_search_config()
        )
        external_enabled = True if settings is None else bool(settings.web_search_external_enabled)
        self.reader = reader or PublicWebReader(
            pdf_max_bytes=self.search_config.pdf_max_bytes,
            allow_pdf=self.search_config.pdf_read_enabled,
            external_enabled=external_enabled,
        )
        self._custom_searcher = searcher
        self.searcher = searcher or self._search
        self.sleep = sleep
        self.transports = transports or {}
        self.dynamic_fetcher = dynamic_fetcher
        if snapshots is not None:
            self.snapshots: WebSnapshotService | None = snapshots
        elif getattr(sources, "sessions", None) is not None and callable(getattr(sources, "sessions", None)):
            self.snapshots = WebSnapshotService(sources.sessions)
        else:
            self.snapshots = None

    def _search(
        self, query: str, count: int, *, time_range: SearchTimeRange | None = None
    ) -> list[dict]:
        """兼容直调单源 DDGS；离线总闸在 DdgsProvider 内部执行。"""
        kwargs = self.search_config.search_kwargs(query, count=count, time_range=time_range)
        return DDGS(timeout=self.search_config.timeout_seconds).text(query, **kwargs)

    def _configured_extensions(self) -> dict[str, bool]:
        if self.settings is None:
            return {"searxng": False, "tavily": False, "brave_api": False}
        return {
            "searxng": bool(self.settings.searxng_base_url.strip()),
            "tavily": bool(self.settings.tavily_api_key.get_secret_value().strip()),
            "brave_api": bool(self.settings.brave_search_api_key.get_secret_value().strip()),
        }

    def _search_via_custom(
        self, query: str, *, count: int, time_range: SearchTimeRange | None
    ) -> list[dict]:
        for attempt in range(3):
            try:
                results = self.searcher(query, count, time_range=time_range)
                break
            except (RatelimitException, TimeoutException, DDGSException, httpx.HTTPError, OSError) as exc:
                if isinstance(exc, DDGSException) and "no results found" in str(exc).casefold():
                    return []
                if attempt == 2:
                    raise ValueError("网页搜索暂不可用。请缩短关键词，或用 read_web 直读官方链接。") from None
                self.sleep(0.25 * 2**attempt)
            except Exception:
                raise ValueError("网页搜索失败。请调整关键词，或用 read_web 直读官方链接。") from None
        valid: list[dict] = []
        for row in (results or [])[:count]:
            try:
                url = str(public_url(row.get("href") or row.get("url") or ""))
            except ValueError:
                continue
            valid.append(
                {
                    "title": str(row.get("title", ""))[:500],
                    "url": url,
                    "snippet": str(row.get("body", row.get("snippet", "")))[:700],
                    "provider": str(row.get("provider") or "ddgs"),
                    "status": "not_read",
                }
            )
        return valid

    def _search_single_query_providers(
        self,
        query: str,
        *,
        count: int,
        time_range: SearchTimeRange | None,
        focus: SearchFocus,
    ) -> tuple[list[dict], list[str]]:
        if self._custom_searcher is not None:
            return self._search_via_custom(query, count=count, time_range=time_range), ["ddgs"]

        providers = build_providers(
            self.search_config,
            self.settings,
            sleep=self.sleep,
            transports=self.transports,
        )
        selected_names = select_providers(
            focus,
            self.search_config,
            configured_extensions=self._configured_extensions(),
        )
        active = [providers[name] for name in selected_names if name in providers]
        if not active:
            raise ValueError("当前没有可用的在线搜索源，请检查搜索配置。")

        def _invoke(provider):
            return provider.name, [hit.to_dict() for hit in provider.search(query, count=count, time_range=time_range)]

        merged: list[dict] = []
        used: list[str] = []
        errors: list[Exception] = []
        if len(active) == 1:
            try:
                name, rows = _invoke(active[0])
                used.append(name)
                merged.extend(rows)
            except ExternalSearchDisabled:
                raise
            except Exception as exc:
                errors.append(exc)
        else:
            with ThreadPoolExecutor(max_workers=min(4, len(active))) as pool:
                futures = [pool.submit(_invoke, provider) for provider in active]
                for future in futures:
                    try:
                        name, rows = future.result()
                        used.append(name)
                        merged.extend(rows)
                    except ExternalSearchDisabled:
                        raise
                    except Exception as exc:
                        errors.append(exc)

        if not used and errors:
            first = errors[0]
            if isinstance(first, ValueError):
                raise first
            raise ValueError("网页搜索暂不可用。请缩短关键词，或用 read_web 直读官方链接。") from None
        return merged, used

    def search(
        self,
        query: str,
        *,
        count: int | None = None,
        time_range: SearchTimeRange | None = None,
        focus: SearchFocus | None = None,
    ) -> list[dict]:
        """返回经去重、过滤黑名单与权威分级后的发现摘要，不创建持久化 Source。"""
        if not query.strip() or len(query) > 500:
            raise ValueError("search query must contain 1-500 characters")
        effective_count = self.search_config.max_results if count is None else count
        if (
            isinstance(effective_count, bool)
            or not isinstance(effective_count, int)
            or not 1 <= effective_count <= 10
        ):
            raise ValueError("count must be an integer from 1 to 10")
        if time_range is not None and time_range not in {"day", "week", "month", "year"}:
            raise ValueError("time_range must be day, week, month or year")
        effective_focus: SearchFocus = focus or self.search_config.default_focus
        raw_hits, _ = self._search_single_query_providers(
            query, count=effective_count, time_range=time_range, focus=effective_focus
        )
        if not isinstance(self.search_config, WebSearchConfigV2) and not self.search_config.blocked_domains:
            # v1 历史快照保序兼容，同时附带规范化域与权威等级
            return [
                {
                    "title": item["title"],
                    "url": item["url"],
                    "canonical_url": canonicalize_url(item["url"]),
                    "snippet": item["snippet"],
                    "authority_tier": classify_authority(item["url"], provider=item.get("provider", "ddgs")),
                    "status": "not_read",
                }
                for item in raw_hits[:effective_count]
            ]
        return rank_and_filter_hits(
            [raw_hits],
            preferred_domains=self.search_config.preferred_domains,
            blocked_domains=self.search_config.blocked_domains,
            focus=effective_focus,
            limit=effective_count,
        )

    def batch_search(
        self,
        queries: list[str],
        *,
        focus: SearchFocus | None = None,
        count: int | None = None,
        time_range: SearchTimeRange | None = None,
    ) -> dict[str, Any]:
        """单批 2–5 条子查询并发扇出，跨查询去重、黑名单过滤、交叉命中加权排序。"""
        if not isinstance(queries, list) or not 2 <= len(queries) <= 5:
            raise ValueError("batch_search_web requires between 2 and 5 queries")
        cleaned = [item.strip() for item in queries]
        if any(not item or len(item) > 500 for item in cleaned):
            raise ValueError("each query in batch_search_web must contain 1-500 characters")
        effective_focus: SearchFocus = focus or self.search_config.default_focus
        per_query_count = self.search_config.max_results if count is None else count
        if isinstance(per_query_count, bool) or not isinstance(per_query_count, int) or not 1 <= per_query_count <= 10:
            raise ValueError("count must be an integer from 1 to 10")
        if time_range is not None and time_range not in {"day", "week", "month", "year"}:
            raise ValueError("time_range must be day, week, month or year")

        batches: list[list[dict]] = []
        providers_used: list[str] = []
        errors: list[Exception] = []

        def _run_one(q: str):
            return self._search_single_query_providers(
                q, count=per_query_count, time_range=time_range, focus=effective_focus
            )

        with ThreadPoolExecutor(max_workers=min(5, len(cleaned))) as pool:
            futures = [pool.submit(_run_one, q) for q in cleaned]
            for future in futures:
                try:
                    rows, used = future.result()
                    batches.append(rows)
                    for name in used:
                        if name not in providers_used:
                            providers_used.append(name)
                except ExternalSearchDisabled:
                    raise
                except Exception as exc:
                    errors.append(exc)

        if not batches and errors:
            first = errors[0]
            if isinstance(first, ValueError):
                raise first
            raise ValueError("多源并发搜索暂不可用，请调整关键词后重试。") from None

        merged_limit = min(20, max(per_query_count * 2, 10))
        hits = rank_and_filter_hits(
            batches,
            preferred_domains=self.search_config.preferred_domains,
            blocked_domains=self.search_config.blocked_domains,
            focus=effective_focus,
            limit=merged_limit,
        )
        return {
            "focus": effective_focus,
            "queries": cleaned,
            "providers_used": providers_used,
            "total_hits": len(hits),
            "hits": hits,
        }

    def _extract_snapshot_content(
        self,
        url: str,
        *,
        allow_dynamic_fallback: bool = False,
        fallback_budget_check: Callable[[], bool] | None = None,
        on_dynamic_fallback: Callable[[], None] | None = None,
    ) -> tuple[dict[str, Any] | None, dict[str, Any] | None]:
        """在 PG 事务外抓取并提取正文；返回 (extracted_payload, special_response)。"""
        snapshot = self.reader.fetch(url)
        if snapshot.mime_type == "application/pdf":
            body, meta = extract_pdf_text_in_memory(
                snapshot.data,
                max_pages=self.search_config.pdf_max_pages,
                fallback_title=snapshot.url,
            )
            if meta["status"] == "scanned_pdf_unsupported":
                return None, {
                    "status": "scanned_pdf_unsupported",
                    "url": snapshot.url,
                    "message": meta["message"],
                }
            return {
                "url": snapshot.url,
                "title": meta["title"] or snapshot.url,
                "body": body,
                "content_kind": "pdf",
                "mime_type": snapshot.mime_type,
                "parser": "pypdf-text-only-v1",
                "body_format": "markdown",
            }, None

        if snapshot.mime_type in {"text/plain", "text/markdown"}:
            title = snapshot.url
            body = snapshot.data.decode("utf-8", errors="replace").replace("\x00", "")
            if snapshot.mime_type == "text/plain":
                body = body.strip()
            else:
                body, frontmatter_title = _strip_leading_yaml_frontmatter(body)
                title = frontmatter_title or _markdown_heading(body) or snapshot.url
            body_format = "markdown" if snapshot.mime_type == "text/markdown" else "text"
            parser = "text-v1"
            content_kind = "html"
        else:
            extracted = extract_html_to_markdown(snapshot.data, url=snapshot.url)
            body, title, parser = extracted.body, extracted.title, extracted.parser
            body_format = "markdown"
            content_kind = "html"

            # 动态渲染页静态字数过短时，若全部安全与预算前提满足，先原子预占配额再执行单次无头降级
            if (
                len(body.strip()) < 200
                and allow_dynamic_fallback
                and self.dynamic_fetcher is not None
                and (fallback_budget_check is None or fallback_budget_check())
            ):
                if on_dynamic_fallback is not None:
                    on_dynamic_fallback()
                try:
                    rendered = self.dynamic_fetcher(snapshot.url)
                    final_url = str(rendered.get("url") or snapshot.url)
                    html = rendered.get("html")
                    rich = extract_html_to_markdown(html, url=final_url) if html else None
                    use_html = rich is not None and len(rich.body.strip()) >= 60
                    rendered_text = rich.body if use_html else str(rendered.get("text") or "").strip()
                    if len(rendered_text) >= 60:
                        body = rendered_text
                        title = str(rendered.get("title") or (rich.title if rich else title))[:500]
                        snapshot = WebSnapshot(final_url, body.encode("utf-8"), "text/markdown")
                        content_kind = "browser"
                        parser = "playwright-headless-markdown-v1" if use_html else "playwright-headless-fallback-v1"
                except Exception:
                    # 降级失败不掩盖原始提取逻辑（配额已在启动前预占，防无限重试与竞态超限）
                    pass

        if len(body.strip()) < 60:
            raise ValueError("could not extract enough readable page content")
        return {
            "url": snapshot.url,
            "title": title[:500],
            "body": body,
            "content_kind": content_kind,
            "mime_type": snapshot.mime_type,
            "parser": parser,
            "body_format": body_format,
        }, None

    def import_url(
        self,
        url: str,
        *,
        refresh: bool = False,
        conversation_id: str | None = None,
        root_id: str | None = None,
    ) -> tuple[dict, bool]:
        """用户显式「导入材料 → 抓取网页 URL」入口：直接保存进 L1 正式材料库。"""
        url = str(public_url(url))
        cached = (
            None
            if refresh
            else self.sources.cached_web(url, conversation_id=conversation_id, root_id=root_id)
        )
        if cached:
            self.sources.retain_source(
                cached["id"],
                conversation_id=conversation_id,
                root_id=root_id,
                record_run_capture=True,
            )
            return self.sources.get_version(cached["version_id"]), True

        extracted, special = self._extract_snapshot_content(url, allow_dynamic_fallback=False)
        if special is not None:
            raise ValueError(special["message"])
        assert extracted is not None
        source = self.sources.import_text(
            extracted["title"][:500],
            extracted["body"],
            kind="web",
            origin=extracted["url"],
            mime_type=extracted["mime_type"],
            parser=extracted["parser"],
            body_format=extracted["body_format"],
            conversation_id=conversation_id,
            root_id=root_id,
            record_run_capture=True,
        )
        return source, False

    def read_url(
        self,
        url: str,
        *,
        conversation_id: str,
        root_id: str | None = None,
        run_id: str | None = None,
        query: str | None = None,
        start: int = 0,
        length: int = 6000,
        refresh: bool = False,
        allow_dynamic_fallback: bool = False,
        fallback_budget_check: Callable[[], bool] | None = None,
        on_dynamic_fallback: Callable[[], None] | None = None,
    ) -> dict[str, Any]:
        """读取公开网页或在线 PDF 并落 L3 临时快照（24h 清理、绝不污染 L1 材料库）。"""
        if self.snapshots is None:
            raise RuntimeError("WebSnapshotService is required for read_url")
        safe_url = str(public_url(url))
        canonical = canonicalize_url(safe_url)
        cached_row = (
            None
            if refresh
            else self.snapshots.get_cached(conversation_id, canonical, sources=self.sources)
        )
        if cached_row is not None:
            snap_row = cached_row
            cached = True
        else:
            extracted, special = self._extract_snapshot_content(
                safe_url,
                allow_dynamic_fallback=allow_dynamic_fallback,
                fallback_budget_check=fallback_budget_check,
                on_dynamic_fallback=on_dynamic_fallback,
            )
            if special is not None:
                return special
            assert extracted is not None
            tier = classify_authority(
                extracted["url"],
                preferred_domains=self.search_config.preferred_domains,
            )
            snap_row = self.snapshots.save_snapshot(
                conversation_id=conversation_id,
                url=extracted["url"],
                title=extracted["title"],
                content_text=extracted["body"],
                authority_tier=tier,
                content_kind=extracted["content_kind"],
                ttl_hours=self.search_config.snapshot_ttl_hours,
                root_run_id=root_id,
                run_id=run_id or root_id,
            )
            cached = False

        body = snap_row["content_text"]
        snapshot_id = snap_row["id"]
        title = snap_row["title"]
        safe_label = re.sub(r"[\r\n]+", " ", title or "").replace("[", "（").replace("]", "）")
        safe_label = re.sub(r"[\s\\]+$", "", safe_label).strip() or "网页快照"
        link = f"[{safe_label}](/api/web-snapshots/{snapshot_id})"
        result: dict[str, Any] = {
            "snapshot_id": snapshot_id,
            "object_link": link,
            "citation": link,
            "url": snap_row["url"],
            "canonical_url": snap_row["canonical_url"],
            "title": title,
            "domain": snap_row["domain"],
            "authority_tier": snap_row["authority_tier"],
            "content_kind": snap_row["content_kind"],
            "expires_at": snap_row["expires_at"],
            "cached": cached,
            "total_chars": len(body),
            "outline": extract_outline(body, max_items=20),
        }
        if query and query.strip():
            located = locate_passages(body, query.strip(), top_k=4, max_total_chars=6000)
            result["query"] = query.strip()
            result["matched_passages"] = located["matched_passages"]
        else:
            safe_start = min(max(0, start), len(body))
            safe_end = min(safe_start + max(1, min(length, 12000)), len(body))
            result["content"] = body[safe_start:safe_end]
            result["start"] = safe_start
            result["end"] = safe_end
            result["remaining_chars"] = max(0, len(body) - safe_end)
            result["has_more"] = safe_end < len(body)
            result["next_start"] = safe_end if safe_end < len(body) else None
        return result

    def read(
        self,
        url: str,
        *,
        root_id: str,
        conversation_id: str | None = None,
        run_id: str | None = None,
        query: str | None = None,
        start: int = 0,
        length: int = 6000,
        refresh: bool = False,
        allow_dynamic_fallback: bool = False,
        fallback_budget_check: Callable[[], bool] | None = None,
        on_dynamic_fallback: Callable[[], None] | None = None,
    ) -> dict[str, Any]:
        """工具读页统一落 L3 临时网页快照（1A）；自动由 root_id 反查 conversation_id。"""
        cid = conversation_id
        if cid is None and getattr(self.sources, "sessions", None) is not None:
            with self.sources.sessions() as session:
                run = session.get(Run, root_id)
                if run is not None:
                    cid = run.conversation_id
        if not cid:
            raise ValueError("读取临时网页快照需要有效的会话上下文（conversation_id）。")
        return self.read_url(
            url,
            conversation_id=cid,
            root_id=root_id,
            run_id=run_id or root_id,
            query=query,
            start=start,
            length=length,
            refresh=refresh,
            allow_dynamic_fallback=allow_dynamic_fallback,
            fallback_budget_check=fallback_budget_check,
            on_dynamic_fallback=on_dynamic_fallback,
        )
