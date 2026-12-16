"""仅按供应商状态码及网络异常分类，业务异常默认不重试。"""

import math
from dataclasses import dataclass
from datetime import UTC, datetime
from email.utils import parsedate_to_datetime

import httpx
from openai import APIConnectionError, APITimeoutError


@dataclass(frozen=True)
class ModelError:
    category: str
    retryable: bool = False
    retry_after: float = 0


def classify_model_error(exc: Exception) -> ModelError:
    response = getattr(exc, "response", None)
    status = getattr(exc, "status_code", None) or getattr(response, "status_code", None)
    if status == 429:
        headers = getattr(response, "headers", None) or {}
        raw = headers.get("Retry-After") or headers.get("retry-after")
        try:
            seconds = float(raw)
        except (TypeError, ValueError):
            try:
                seconds = (parsedate_to_datetime(raw) - datetime.now(UTC)).total_seconds()
            except (TypeError, ValueError, OverflowError, AttributeError):
                seconds = 0
        return ModelError("rate_limit", True, max(0, seconds) if math.isfinite(seconds) else 0)
    if status in (500, 502, 503, 504):
        return ModelError("upstream_5xx", True)
    if status == 408 or isinstance(exc, (TimeoutError, httpx.TimeoutException, APITimeoutError)):
        return ModelError("timeout", True)
    if status is not None:
        return ModelError(
            "client_error" if isinstance(status, int) and 400 <= status < 500 else "unknown"
        )
    if isinstance(
        exc,
        (
            ConnectionError,
            httpx.NetworkError,  # 包括建立连接、读、写与关闭失败。
            httpx.RemoteProtocolError,
            APIConnectionError,
        ),
    ):
        return ModelError("connection", True)
    return ModelError("unknown")
