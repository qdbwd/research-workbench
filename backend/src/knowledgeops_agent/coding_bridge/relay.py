"""短效信令按随机连接实例分桶。只有顶层事务提交后，才通知宿主机或清理裸仓。"""

import hashlib
import json
import logging
import secrets
from functools import lru_cache

from redis.exceptions import RedisError
from sqlalchemy import event

from knowledgeops_agent.persistence.redis import redis_client

log = logging.getLogger(__name__)
PREFIX = "ko:coding:"


@lru_cache(maxsize=4)
def client(url):
    return redis_client(url)


def cache(svc):
    if svc.runtime_redis is not None:
        return svc.runtime_redis
    if not svc.settings.runtime_redis_url:
        raise RedisError("未配置连接器缓存")
    return client(svc.settings.runtime_redis_url)


def sha(value):
    return hashlib.sha256(value.encode()).hexdigest()


def after(s, fn):
    # 保存点释放只合并待提交动作；被回滚的保存点不能发命令。
    if "coding_callbacks" not in s.info:
        pending = s.info["coding_callbacks"] = {}

        @event.listens_for(s, "after_commit")
        def committed(current):
            tx = current.get_nested_transaction()
            if tx:
                pending.setdefault(tx.parent, []).extend(pending.pop(tx, []))
                return
            for callback in pending.pop(current.get_transaction(), []):
                try:
                    callback()
                except Exception as exc:
                    log.warning("编码提交后通知失败 %s", type(exc).__name__)

        @event.listens_for(s, "after_transaction_end")
        def ended(current, tx):
            pending.pop(tx, None)

    tx = s.get_nested_transaction() or s.get_transaction()
    s.info["coding_callbacks"].setdefault(tx, []).append(fn)


def send(s, cid, frame):
    svc = s.info["coding_services"]

    def publish():
        key = PREFIX + "cmd:" + cid
        cache(svc).pipeline().rpush(key, json.dumps(frame, ensure_ascii=False)).expire(
            key, 300
        ).execute()

    after(s, publish)


def next_frame(svc, cid):
    raw = cache(svc).lpop(PREFIX + "cmd:" + cid)
    return json.loads(raw) if raw else None


def lease(svc, cid, renew=False):
    if not cid:
        return False
    key = PREFIX + "online:" + cid
    try:
        if renew:
            return cache(svc).set(key, "1", ex=svc.settings.coding_bridge_heartbeat_ttl_seconds)
        return bool(cache(svc).exists(key))
    except RedisError:
        return False


def forget(svc, cid):
    cache(svc).delete(PREFIX + "online:" + cid, PREFIX + "cmd:" + cid)


def issue(svc, d, scope, cid):
    token = d.id + "." + secrets.token_urlsafe(32)
    cache(svc).set(
        PREFIX + "git:" + d.id,
        json.dumps([sha(token), d.series_id, d.repo_role, scope, cid]),
        ex=120,
    )
    return token


def invalidate(s, did):
    svc = s.info.get("coding_services")
    if svc:
        after(s, lambda: cache(svc).delete(PREFIX + "git:" + did, PREFIX + "progress:" + did))


def cleanup(s, sid):
    from knowledgeops_agent.research.git_code_source import CodingRepoStore

    store = s.info.get("file_store")
    if store:
        after(s, lambda: CodingRepoStore(store.root).remove(sid))
