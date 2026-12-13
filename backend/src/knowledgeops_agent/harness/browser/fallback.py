"""动态页单次原子化纯无头抓取降级器。

严格隔离设计：
- 强制仅使用 mode="launch"，绝不触碰 attach 模式与 ATTACH_LOCK；
- 绝不接触或修改主会话的 BrowserSessionManager._entries[root_id]；
- 每次调用独立申请 SESSION_LOCK 与临时目录，抓完立即关闭释放全部锁与进程；
- 一律在 PostgreSQL 写事务之外执行，单页受严格超时上限保护；
- 支持从同步线程或已有运行中 asyncio event loop 的线程安全调用。
"""

from __future__ import annotations

import asyncio
import tempfile
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any

from knowledgeops_agent.core.config import Settings
from knowledgeops_agent.harness.browser.errors import BrowserToolError
from knowledgeops_agent.harness.browser.policy import BrowserPolicy
from knowledgeops_agent.harness.browser.session import browser_lease
from knowledgeops_agent.harness.browser.transport import open_browser
from knowledgeops_agent.sources.providers import ExternalSearchDisabled


async def _fetch_once(
    url: str,
    *,
    sessions,
    settings: Settings,
    timeout_seconds: float,
    connector,
) -> dict[str, str]:
    policy = BrowserPolicy(settings, "launch")
    checked_url = await asyncio.to_thread(policy.check, url)
    max_chars = min(getattr(settings, "browser_max_capture_chars", 120_000), 120_000)

    async with asyncio.timeout(timeout_seconds):
        with (
            browser_lease(sessions, "launch", settings.browser_max_concurrent_sessions),
            tempfile.TemporaryDirectory(prefix="knowledgeops-browser-fallback-", dir="/tmp") as tmpdir,
        ):
            async with connector(settings, "launch", Path(tmpdir), policy) as adapter:
                await adapter.call("browser_navigate", {"url": str(checked_url)})
                raw = await adapter.page(max_chars)
                final_url = await asyncio.to_thread(policy.check, raw["url"])
                title = str(raw.get("title") or final_url).strip()[:500]
                text = str(raw.get("text") or "").strip()
                return {
                    "url": str(final_url),
                    "title": title,
                    "text": text,
                    "html": str(raw.get("html") or ""),
                }


def _run_coro_safely(factory) -> dict[str, Any]:
    """若当前线程已有运行中 event loop，借短生命周期单线程安全隔离运行 asyncio.run。"""
    has_running_loop = False
    try:
        asyncio.get_running_loop()
        has_running_loop = True
    except RuntimeError:
        has_running_loop = False
    if not has_running_loop:
        return asyncio.run(factory())
    with ThreadPoolExecutor(max_workers=1) as pool:
        return pool.submit(lambda: asyncio.run(factory())).result()


def fetch_dynamic_page_atomic(
    url: str,
    *,
    sessions,
    settings: Settings,
    timeout_seconds: float = 15.0,
    connector=open_browser,
) -> dict[str, Any]:
    """同步包装器：在独立事件循环内执行单次无头抓取并立即销毁进程与锁。"""
    if not settings.web_search_external_enabled:
        raise ExternalSearchDisabled(
            "当前运行处于离线模式（WEB_SEARCH_EXTERNAL_ENABLED=false），已禁止启动无头浏览器抓取外部网页。"
        )
    if not settings.browser_enabled:
        raise BrowserToolError("browser_unavailable")
    bounded_timeout = max(1.0, min(float(timeout_seconds), 15.0))
    try:
        return _run_coro_safely(
            lambda: _fetch_once(
                url,
                sessions=sessions,
                settings=settings,
                timeout_seconds=bounded_timeout,
                connector=connector,
            )
        )
    except TimeoutError:
        raise BrowserToolError("browser_timeout") from None
