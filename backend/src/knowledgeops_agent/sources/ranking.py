"""纯确定性候选过滤、URL 规范化去重、Focus 路由与 3 级权威分级管道。"""

from __future__ import annotations

from collections.abc import Sequence
from typing import Literal
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit

from knowledgeops_agent.sources.search_config import AnyWebSearchConfig, SearchFocus

AuthorityTier = Literal["primary", "secondary", "community"]

# 常见广告/渠道追踪参数，规范化去重前一律剥离
_TRACKING_PARAM_PREFIXES = ("utm_", "mc_", "_hs")
_TRACKING_PARAM_NAMES = frozenset(
    {
        "ref",
        "ref_src",
        "ref_url",
        "spm",
        "fbclid",
        "gclid",
        "yclid",
        "igshid",
        "mkt_tok",
        "sourceid",
        "share_source",
        "vd_source",
        "feature",
        "si",
    }
)

_BUILTIN_PRIMARY_DOMAINS = frozenset(
    {
        "arxiv.org",
        "openalex.org",
        "github.com",
        "gitlab.com",
        "rfc-editor.org",
        "ietf.org",
        "w3.org",
        "docs.python.org",
        "peps.python.org",
        "python.org",
        "developer.mozilla.org",
        "postgresql.org",
        "kubernetes.io",
        "docs.docker.com",
        "react.dev",
        "nodejs.org",
        "rust-lang.org",
        "doc.rust-lang.org",
        "go.dev",
        "pkg.go.dev",
        "pytorch.org",
        "huggingface.co",
        "langchain.com",
        "fastapi.tiangolo.com",
        "sqlalchemy.org",
        "learn.microsoft.com",
        "cloud.google.com",
        "aws.amazon.com",
        "docs.aws.amazon.com",
        "pypi.org",
        "crates.io",
        "npmjs.com",
        "openai.com",
        "platform.openai.com",
        "docs.anthropic.com",
        "anthropic.com",
        "claude.com",
        "platform.claude.com",
        "manus.im",
        "deepseek.com",
        "api-docs.deepseek.com",
        "vllm.ai",
        "sgl-project.github.io",
        "langchain-ai.github.io",
        "ai.google.dev",
    }
)

_BUILTIN_PRIMARY_SUFFIXES = (".gov", ".gov.cn", ".edu", ".edu.cn", ".ac.uk", ".ac.jp")
_BUILTIN_PRIMARY_SUBDOMAIN_PREFIXES = (
    "docs.",
    "doc.",
    "developer.",
    "developers.",
    "spec.",
    "specs.",
    "api.",
    "platform.",
)

_BUILTIN_SECONDARY_DOMAINS = frozenset(
    {
        "martinfowler.com",
        "cloudflare.com",
        "stripe.com",
        "infoq.com",
        "lwn.net",
        "arstechnica.com",
        "thenewstack.io",
        "netflixtechblog.com",
        "engineering.fb.com",
        "nature.com",
        "science.org",
        "acm.org",
        "ieee.org",
        "springer.com",
        "sciencedirect.com",
        "vercel.com",
        "supabase.com",
        "deepmind.google",
        "blog.google",
        "aws.amazon.com",
    }
)

_COMMUNITY_DOMAINS = frozenset(
    {
        "stackoverflow.com",
        "stackexchange.com",
        "reddit.com",
        "news.ycombinator.com",
        "medium.com",
        "dev.to",
        "zhihu.com",
        "v2ex.com",
        "juejin.cn",
        "segmentfault.com",
        "cnblogs.com",
        "quora.com",
    }
)


def canonicalize_url(raw_url: str) -> str:
    """规范化公开 HTTP(S) URL：统一协议/域名小写、去默认端口与 fragment、剔除追踪参数与冗余斜杠。"""
    parts = urlsplit(raw_url.strip())
    scheme = parts.scheme.lower()
    host = (parts.hostname or "").lower().rstrip(".")
    port = parts.port
    if (scheme == "http" and port == 80) or (scheme == "https" and port == 443):
        port = None
    netloc = f"[{host}]" if ":" in host else host
    if port is not None:
        netloc = f"{netloc}:{port}"
    path = parts.path or "/"
    if path != "/":
        path = path.rstrip("/") or "/"
    filtered_query = [
        (key, value)
        for key, value in parse_qsl(parts.query, keep_blank_values=False)
        if not key.lower().startswith(_TRACKING_PARAM_PREFIXES)
        and key.lower() not in _TRACKING_PARAM_NAMES
    ]
    filtered_query.sort()
    query = urlencode(filtered_query, doseq=True)
    return urlunsplit((scheme, netloc, path, query, ""))


def extract_domain(url: str) -> str:
    """提取规范化小写主机名。"""
    return (urlsplit(url).hostname or "").lower().rstrip(".")


def domain_matches(host: str, pattern: str) -> bool:
    """判断 host 是否精确匹配或属于 pattern 的子域名（如 m.csdn.net 匹配 csdn.net）。"""
    cleaned_host = host.lower().rstrip(".")
    cleaned_pattern = pattern.lower().strip().lstrip("*.").rstrip(".")
    if not cleaned_host or not cleaned_pattern:
        return False
    return cleaned_host == cleaned_pattern or cleaned_host.endswith("." + cleaned_pattern)


def is_blocked_domain(url_or_host: str, blocked_domains: Sequence[str]) -> bool:
    raw = url_or_host.strip()
    if not raw:
        return False
    host = extract_domain(raw if "://" in raw else f"https://{raw}")
    return any(domain_matches(host, pattern) for pattern in blocked_domains)


def classify_authority(
    url: str,
    *,
    provider: str = "",
    preferred_domains: Sequence[str] = (),
) -> AuthorityTier:
    """确定性 3 级权威标定：primary（一手官方/学术/开源）、secondary（权威媒体/工程博客）、community（社区/未知）。"""
    host = extract_domain(url)
    if provider in {"arxiv", "openalex", "github"}:
        return "primary"
    if any(domain_matches(host, pattern) for pattern in preferred_domains):
        return "primary"
    if any(domain_matches(host, pattern) for pattern in _BUILTIN_PRIMARY_DOMAINS):
        return "primary"
    if any(host.endswith(suffix) for suffix in _BUILTIN_PRIMARY_SUFFIXES):
        return "primary"
    if not any(domain_matches(host, pattern) for pattern in _COMMUNITY_DOMAINS):
        if host.startswith(_BUILTIN_PRIMARY_SUBDOMAIN_PREFIXES):
            return "primary"
        if any(domain_matches(host, pattern) for pattern in _BUILTIN_SECONDARY_DOMAINS):
            return "secondary"
        if host.startswith(("blog.", "engineering.", "research.")):
            return "secondary"
    return "community"


def select_providers(
    focus: SearchFocus,
    config: AnyWebSearchConfig,
    *,
    configured_extensions: dict[str, bool] | None = None,
) -> list[str]:
    """按 Focus 偏好与 provider_priority 确定本次参与检索的已启用源（仅选部署已配置的扩展源）。"""
    ext = configured_extensions or {}
    general_available: list[str] = []
    for name in config.provider_priority:
        if name == "tavily" and config.tavily_enabled and ext.get("tavily", False):
            general_available.append("tavily")
        elif name == "brave_api" and config.brave_api_enabled and ext.get("brave_api", False):
            general_available.append("brave_api")
        elif name == "searxng" and config.searxng_enabled and ext.get("searxng", False):
            general_available.append("searxng")
        elif name == "ddgs" and config.ddgs_enabled:
            general_available.append("ddgs")

    # 通用通道优先使用优先级最高的 1 个可用扩展源，未命中则回退 ddgs
    primary_general = general_available[:1]
    selected: list[str] = []
    if focus == "academic":
        if config.arxiv_enabled:
            selected.append("arxiv")
        if config.openalex_enabled:
            selected.append("openalex")
        selected.extend(primary_general)
    elif focus == "code":
        if config.github_enabled:
            selected.append("github")
        selected.extend(primary_general)
    elif focus == "docs":
        selected.extend(primary_general)
        if config.github_enabled:
            selected.append("github")
    else:
        selected.extend(primary_general)

    return list(dict.fromkeys(selected))


def rank_and_filter_hits(
    query_batches: Sequence[Sequence[dict]],
    *,
    preferred_domains: Sequence[str] = (),
    blocked_domains: Sequence[str] = (),
    focus: SearchFocus = "general",
    limit: int = 10,
) -> list[dict]:
    """跨查询规范化去重、彻底过滤黑名单、计算 RRF + 交叉命中 + 权威度加权排序。"""
    from knowledgeops_agent.sources.web import public_url

    aggregated: dict[str, dict] = {}
    tier_bonus = {"primary": 0.025, "secondary": 0.010, "community": 0.0}

    for batch_idx, hits in enumerate(query_batches):
        seen_in_batch: set[str] = set()
        for rank_idx, raw in enumerate(hits):
            raw_url = str(raw.get("url") or raw.get("href") or "").strip()
            if not raw_url:
                continue
            try:
                safe_url = str(public_url(raw_url))
            except ValueError:
                continue
            canonical = canonicalize_url(safe_url)
            domain = extract_domain(canonical)
            if is_blocked_domain(domain, blocked_domains):
                continue

            provider = str(raw.get("provider") or "ddgs")
            tier = classify_authority(canonical, provider=provider, preferred_domains=preferred_domains)
            rrf = 1.0 / (60.0 + rank_idx + 1.0)
            title = str(raw.get("title") or "").strip()[:500]
            snippet = str(raw.get("snippet") or raw.get("body") or "").strip()[:700]
            published_at = raw.get("published_at")

            entry = aggregated.get(canonical)
            if entry is None:
                entry = {
                    "title": title or canonical,
                    "url": safe_url,
                    "canonical_url": canonical,
                    "domain": domain,
                    "snippet": snippet,
                    "authority_tier": tier,
                    "provider": provider,
                    "providers": [provider],
                    "query_hits": 1,
                    "rrf_score": rrf,
                    "published_at": published_at,
                    "status": "not_read",
                    "_batches": {batch_idx},
                }
                aggregated[canonical] = entry
                seen_in_batch.add(canonical)
            else:
                if provider not in entry["providers"]:
                    entry["providers"].append(provider)
                # 权威级别只升不降（例如某页同时被 arxiv 和 ddgs 命中时保持 primary）
                order = {"primary": 3, "secondary": 2, "community": 1}
                if order[tier] > order[entry["authority_tier"]]:
                    entry["authority_tier"] = tier
                if len(snippet) > len(entry["snippet"]):
                    entry["snippet"] = snippet
                if len(title) > len(entry["title"]) and entry["title"] == canonical:
                    entry["title"] = title
                if published_at and not entry["published_at"]:
                    entry["published_at"] = published_at
                if batch_idx not in entry["_batches"]:
                    entry["_batches"].add(batch_idx)
                    entry["query_hits"] += 1
                    entry["rrf_score"] += rrf
                elif canonical not in seen_in_batch:
                    entry["rrf_score"] += rrf * 0.5
                seen_in_batch.add(canonical)

    ranked: list[dict] = []
    for entry in aggregated.values():
        bonus = tier_bonus[entry["authority_tier"]]
        if any(domain_matches(entry["domain"], pattern) for pattern in preferred_domains):
            bonus += 0.015
        if entry["query_hits"] > 1:
            bonus += (entry["query_hits"] - 1) * 0.02
        if focus == "docs" and entry["domain"].startswith(_BUILTIN_PRIMARY_SUBDOMAIN_PREFIXES):
            bonus += 0.01
        if focus == "academic" and any(p in {"arxiv", "openalex"} for p in entry["providers"]):
            bonus += 0.015
        if focus == "code" and "github" in entry["providers"]:
            bonus += 0.015

        score = round(entry["rrf_score"] + bonus, 6)
        item = {
            "title": entry["title"],
            "url": entry["url"],
            "canonical_url": entry["canonical_url"],
            "domain": entry["domain"],
            "snippet": entry["snippet"],
            "authority_tier": entry["authority_tier"],
            "provider": entry["provider"],
            "providers": entry["providers"],
            "query_hits": entry["query_hits"],
            "score": score,
            "status": "not_read",
        }
        if entry["published_at"]:
            item["published_at"] = entry["published_at"]
        ranked.append(item)

    ranked.sort(
        key=lambda row: (
            -row["score"],
            -row["query_hits"],
            {"primary": 0, "secondary": 1, "community": 2}[row["authority_tier"]],
            row["canonical_url"],
        )
    )
    return ranked[:limit]
