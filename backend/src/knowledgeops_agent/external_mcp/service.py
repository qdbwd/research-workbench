"""外部身份、独立限流与审计。权限不从客户端传入的参数推断。"""

import hashlib
import hmac
import logging
import math
import re
import secrets
from collections import OrderedDict, deque
from dataclasses import dataclass
from datetime import timedelta
from threading import Lock
from time import monotonic

from redis.exceptions import RedisError
from sqlalchemy import delete, select, update
from sqlalchemy.dialects.postgresql import insert

from knowledgeops_agent.persistence.models import ExternalMcpAuditLog as Log
from knowledgeops_agent.persistence.models import ExternalMcpClient as Client
from knowledgeops_agent.persistence.models import ExternalMcpSettings as Settings
from knowledgeops_agent.persistence.models import utcnow
from knowledgeops_agent.persistence.redis import database_namespace

logger = logging.getLogger(__name__)


@dataclass(frozen=True)
class Identity:
    label: str
    client_id: str | None = None
    delegation_id: str | None = None
    connection_id: str | None = None
    allow_draft_write: bool = False
    allow_experiment_submit: bool = False
    read_rpm: int = 60
    write_rpm: int = 15


class Denied(Exception):
    def __init__(
        self, code="permission_denied", message="当前身份无此权限，请联系工作台管理员。", status=403
    ):
        super().__init__(message)
        self.code, self.status = code, status


def settings(s):
    row = s.get(Settings, "default")
    if row is None:
        s.execute(insert(Settings).values(id="default").on_conflict_do_nothing())
        row = s.get(Settings, "default")
    return row


def authenticate(svc, header):
    closed = Denied("disabled", "外部接入服务未开启。", 503)
    invalid = Denied("invalid_token", "外部凭证无效。", 401)
    if not svc.settings.external_mcp_enabled:
        raise closed
    with svc.sessions.begin() as s:
        config = settings(s)
        if not config.enabled:
            raise closed
        if not re.fullmatch(r"(?i:Bearer) rwm_[0-9a-f]{64}", header):
            raise invalid
        digest = hashlib.sha256(header[7:].encode()).hexdigest()
        row = s.scalar(select(Client).where(Client.token_hash == digest))
        if not hmac.compare_digest(row.token_hash if row else "0" * 64, digest) or not row:
            raise invalid
        if row.status != "active":
            raise Denied("inactive", "客户端已暂停或撤销。")
        return Identity(
            row.name,
            client_id=row.id,
            allow_draft_write=row.allow_draft_write,
            allow_experiment_submit=row.allow_experiment_submit,
            read_rpm=row.read_rpm_override or config.default_read_rpm,
            write_rpm=row.write_rpm_override or config.default_write_rpm,
        )


def check_client(s, identity, write=None):
    row = s.get(Client, identity.client_id)
    if (
        not row
        or row.status != "active"
        or not settings(s).enabled
        or (write and not getattr(row, write))
    ):
        raise Denied()
    return row


# 用 Redis 服务端时钟移除过期样本，再原子检查并占用本次配额。
WINDOW = """
local t=redis.call('TIME')
local now=t[1]*1000+math.floor(t[2]/1000)
redis.call('ZREMRANGEBYSCORE',KEYS[1],'-inf',now-60000)
if redis.call('ZCARD',KEYS[1]) >= tonumber(ARGV[1]) then
  local first=redis.call('ZRANGE',KEYS[1],0,0,'WITHSCORES')
  return math.max(1,math.ceil((first[2]+60000-now)/1000))
end
redis.call('ZADD',KEYS[1],now,ARGV[2])
redis.call('EXPIRE',KEYS[1],60)
return 0
"""


class Limits:
    def __init__(self, limiter, engine):
        self.prefix = database_namespace(engine) if limiter.redis is not None else ""
        self.limiter = limiter
        self.lock = Lock()
        self.history = OrderedDict()

    def check(self, who, writing):
        key = f"{self.prefix}:ratelimit:ext_mcp:{who.client_id}:" + ("write" if writing else "read")
        maximum = who.write_rpm if writing else who.read_rpm
        if self.limiter.redis is not None:
            try:
                return int(self.limiter.redis.eval(WINDOW, 1, key, maximum, secrets.token_hex(16)))
            except (OSError, RedisError):
                pass
        with self.lock:
            now = monotonic()
            q = self.history.pop(key, deque())
            while q and q[0] <= now - 60:
                q.popleft()
            self.history[key] = q
            if len(self.history) > 4096:
                self.history.popitem(last=False)
            if len(q) >= maximum:
                return max(1, math.ceil(q[0] + 60 - now))
            q.append(now)
            return 0


def prune(s, config):
    stale = (
        select(Log.id)
        .order_by(Log.created_at.desc(), Log.id.desc())
        .offset(config.audit_max_entries)
    )
    # 先按保留阈值选出候选，再按相同锁序分批领取。被占用的记录留给下轮。
    victims = (
        select(Log.id)
        .where(
            (Log.created_at < utcnow() - timedelta(days=config.audit_retention_days))
            | Log.id.in_(stale)
        )
        .order_by(Log.created_at, Log.id)
        .limit(500)
        .with_for_update(skip_locked=True)
        .cte("audit_victims")
    )
    s.execute(
        delete(Log)
        .where(Log.id.in_(select(victims.c.id)))
        .execution_options(synchronize_session=False)
    )


def audit(svc, who, tool, args, rid, outcome, reason=None, started=None):
    # 只记录已知工具名和 UUID，不采纳正文、自由文本或异常原文。
    try:
        target = ""
        for key in ("attempt_id", "series_id", "task_id", "document_id", "source_id", "asset_id"):
            value = args.get(key) if isinstance(args, dict) else None
            if isinstance(value, str) and re.fullmatch("[a-f0-9-]{36}", value):
                target = key[:-3] + ":" + value[:8]
                break
        with svc.sessions.begin() as s:
            config = settings(s)
            s.add(
                Log(
                    mode="desktop" if who.client_id else "delegation",
                    client_id=who.client_id,
                    client_label=who.label,
                    delegation_id=who.delegation_id,
                    tool_name=tool,
                    target_summary=target,
                    outcome=outcome,
                    reason_code=reason,
                    duration_ms=int((monotonic() - started) * 1000) if started else 0,
                    request_id=(
                        rid[:32]
                        if re.fullmatch(r"[0-9a-fA-F_-]{8,36}", rid)
                        else hashlib.sha256(rid.encode()).hexdigest()[:32]
                    ),
                )
            )
            if who.client_id:
                s.execute(
                    update(Client)
                    .where(Client.id == who.client_id)
                    .values(
                        last_used_at=utcnow(),
                        total_calls=Client.total_calls + 1,
                        blocked_calls=Client.blocked_calls + int(outcome != "ok"),
                    )
                )
            s.flush()
            prune(s, config)
    except Exception as exc:
        logger.warning("外部调用审计失败 (%s)", type(exc).__name__)
