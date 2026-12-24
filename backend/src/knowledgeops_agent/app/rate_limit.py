"""可信直连来源、原子分钟窗口与 Redis 失效时的登录保护。"""

import logging
import math
import re
from collections import OrderedDict
from ipaddress import IPv4Address, IPv6Address, ip_address, ip_network
from threading import Lock
from time import monotonic

from fastapi import Request
from redis.exceptions import RedisError

from knowledgeops_agent.persistence.redis import database_namespace

logger = logging.getLogger(__name__)
LOGIN = "/api/auth/login"
PUBLIC = {
    ("GET", "/api/health"),
    ("GET", "/api/auth/session"),
    ("POST", LOGIN),
    ("POST", "/api/auth/logout"),
}
WRITE = re.compile(
    r"/api/(?:conversations(?:/[^/]+/(?:messages|attachments|steer|research-task))?|runs/[^/]+/steer|"
    r"research-tasks|sources/(?:upload|url|web|web-search))"
)
EXPERIMENT = re.compile(
    r"/api/research-tasks/[^/]+/(?:experiments/[^/]+|experiment-series/[^/]+/auto-loop)"
)
WINDOW = """
local n = redis.call('INCR',KEYS[1])
if n == 1 or redis.call('TTL',KEYS[1]) < 0 then redis.call('EXPIRE',KEYS[1],60) end
return {n,redis.call('TTL',KEYS[1])}
"""


def _normalize_ip(value: str) -> IPv4Address | IPv6Address:
    """限流和代理信任使用同一地址身份，排除接口作用域标记。"""
    if "%" in value:
        raise ValueError("scoped address is not accepted")
    address = ip_address(value.strip())
    if isinstance(address, IPv6Address) and address.ipv4_mapped is not None:
        return address.ipv4_mapped
    return address


async def bucket(request: Request) -> str | None:
    path = request.scope["path"]
    if request.method in {"POST", "PATCH"} and (
        path.startswith("/api/coding-bridge/") or
        path.startswith("/api/research-tasks/") and "/coding-delegations" in path
    ):
        return "write"
    if request.method == "PUT" and re.fullmatch(r"/api/compute-assets/uploads/[^/]+/chunks/[0-9]+", path):
        return "asset_chunk"
    if request.method in {"POST", "DELETE", "PATCH", "PUT"} and re.fullmatch(
        r"/api/(?:downloads|compute-assets)(?:/.*)?", path
    ):
        return "write"
    if request.method != "POST":
        return None
    if path == LOGIN:
        return "login"
    if WRITE.fullmatch(path):
        return "write"
    if EXPERIMENT.fullmatch(path):
        # 同一路由承载启动和停止。只对启动、复现计数，审批及停止始终可用。
        try:
            body = await request.json()
        except ValueError:
            body = {}
        action = body.get("action") if isinstance(body, dict) else None
        if action in ("start", "reproduce", "run") or (
            not action and path.endswith("/experiments/run")
        ):
            return "write"
    return None


class RateLimiter:
    def __init__(self, services):
        self.settings = services.settings
        self.redis = services.runtime_redis
        self.networks = tuple(
            ip_network(s.strip(), strict=False)
            for s in self.settings.trusted_proxy_ips.split(",")
            if s.strip()
        )
        self.prefix = (
            database_namespace(services.engine)
            if self.redis is not None and self.settings.rate_limit_enabled
            else ""
        )
        self.local: OrderedDict[str, tuple[float, int]] = OrderedDict()
        self.lock = Lock()
        self.next_warning = 0.0

    def client(self, request: Request) -> tuple[str, bool]:
        host = request.client.host if request.client else "unknown"
        https = request.scope["scheme"] == "https"
        try:
            peer = _normalize_ip(host)
        except ValueError:
            return "unknown", https
        if any(peer in network for network in self.networks):
            https |= (
                request.headers.get("x-forwarded-proto", "").split(",", 1)[0].strip().lower()
                == "https"
            )
            for item in request.headers.get("x-real-ip", "").split(","):
                try:
                    return str(_normalize_ip(item)), https
                except ValueError:
                    continue
        return str(peer), https

    def _local_login(self, ip: str) -> tuple[int, int]:
        with self.lock:
            now = monotonic()
            for key in [k for k, (end, _) in self.local.items() if end <= now]:
                self.local.pop(key)
            expiry, n = self.local.pop(ip, (now + 60, 0))
            if len(self.local) >= 4096:
                self.local.popitem(last=False)
            self.local[ip] = (expiry, n + 1)
            return n + 1, math.ceil(expiry - now)

    def _limit(self, name: str) -> int:
        return (
            600 if name == "asset_chunk" else self.settings.rate_limit_login_per_minute
            if name == "login"
            else self.settings.rate_limit_write_per_minute
        )

    def blocked(self, name: str, ip: str) -> bool:
        """只读当前窗口，不让检查本身递增计数或延长冻结。"""
        try:
            if self.redis is None:
                raise RedisError()
            count = int(self.redis.get(f"{self.prefix}:ratelimit:v1:{name}:{ip}") or 0)
        except (RedisError, OSError):
            if name != "login":
                return False
            with self.lock:
                end, count = self.local.get(ip, (0, 0))
                if end <= monotonic():
                    return False
        return count >= self._limit(name)

    def check(self, name: str, ip: str) -> int:
        limit = self._limit(name)
        try:
            if self.redis is None:
                raise RedisError()
            count, ttl = self.redis.eval(WINDOW, 1, f"{self.prefix}:ratelimit:v1:{name}:{ip}")
        except (RedisError, OSError):
            if name in {"write", "asset_chunk"}:
                # 未配置或连续不可用时，每个实例每分钟最多一条，避免逐请求刷屏。
                with self.lock:
                    now = monotonic()
                    if now < self.next_warning:
                        return 0
                    self.next_warning = now + 60
                logger.warning("Redis 不可用，write 限流降级放行")
                return 0
            count, ttl = self._local_login(ip)
        return max(1, ttl) if count > limit else 0
