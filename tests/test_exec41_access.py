"""隔离 PG、Redis 与真实 FastAPI 请求验证门锁和分类限流。"""

import hashlib
import os
import time
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager

import pytest
from fastapi.testclient import TestClient
from redis.exceptions import ConnectionError as RedisUnavailable
from test_api_worker import services as _services

from knowledgeops_agent.app.application import create_app
from knowledgeops_agent.core.config import Settings
from knowledgeops_agent.persistence.redis import database_namespace, redis_client

services = _services
LOGIN = "/api/auth/login"
SESSION = "/api/auth/session"
WRITE = "/api/conversations"
PASSWORD = "offline-example-only"
VALID = {"username": "admin", "password": PASSWORD}


def test_s01_startup():
    def config(**kw):
        return Settings(_env_file=None, **kw)

    assert not config(api_allowed_hosts="localhost,127.0.0.1,::1").auth_enabled
    assert config(
        api_allowed_hosts="localhost,192.168.1.10", auth_enabled=True, auth_admin_password=PASSWORD
    ).auth_enabled
    for host in ("testserver", "192.168.1.10", "app.internal"):
        with pytest.raises(ValueError, match="AUTH_ENABLED"):
            config(api_allowed_hosts=host)
        assert config(api_allowed_hosts=host, auth_allow_insecure_remote=True)
    for password in ("", "short", "Changeme", "12345678", "admin123", "PASSWORD", "qwerty123"):
        with pytest.raises(ValueError):
            config(auth_enabled=True, auth_admin_password=password)
    for invalid in (
        dict(auth_enabled=True, auth_admin_password_hash="scrypt$ab$ff"),
        dict(auth_enabled=True, auth_admin_username=" ", auth_admin_password=PASSWORD),
        dict(auth_session_secret="short"),
        dict(auth_session_ttl_seconds=299),
        dict(model_max_retries=6),
        dict(model_retry_base_delay_seconds=0.04),
        dict(model_retry_max_delay_seconds=0.5),
        dict(trusted_proxy_ips="invalid"),
    ):
        with pytest.raises(ValueError):
            config(**invalid)
    online = dict(
        model_calls_enabled=True,
        openai_base_url="https://example.invalid",
        openai_api_key="fictional",
        model_fallback_enabled=True,
    )
    for url in ("", "ftp://example.invalid", "http://test:bad"):
        with pytest.raises(ValueError):
            config(
                **online,
                model_fallback_api_key="fictional",
                model_fallback_model="m",
                model_fallback_base_url=url,
            )
    with pytest.raises(ValueError):
        config(**online, model_fallback_base_url="http://test")


@contextmanager
def browser(svc, host="203.0.113.7", **kw):
    params = {"auth_enabled": True, "auth_admin_password": PASSWORD, "rate_limit_enabled": False}
    svc.settings = Settings(_env_file=None, **(params | kw))
    with TestClient(create_app(services=svc, publish_jobs=False), client=(host, 3333)) as client:
        yield client


@pytest.mark.parametrize("size", [7, 8, 64, 65])
def test_s01_salt_bytes(size):
    data = "scrypt$" + "ab" * size + "$" + "cd" * 32

    def configure():
        return Settings(_env_file=None, auth_enabled=True, auth_admin_password_hash=data)

    if 8 <= size <= 64:
        assert configure().auth_enabled
    else:
        with pytest.raises(ValueError, match="AUTH_ADMIN_PASSWORD_HASH"):
            configure()


@pytest.mark.parametrize("path", ["/openapi.json", "/docs", "/redoc", "/unknown"])
def test_s02_public_paths_only(services, path):
    with browser(services) as c:
        response = c.get(path)
        assert response.status_code == 401
        assert response.json()["code"] == "auth_required"
        assert c.post(LOGIN, json=VALID).status_code == 200
        assert c.get(path).status_code == (404 if path == "/unknown" else 200)


def test_s02_minimal_exemptions(services):
    with browser(services) as c:
        for path in (
            WRITE,
            "/api/settings",
            "/api/workspace/download",
            "/api/source-versions/x/original",
            WRITE + "/x/events",
            "/api/runs/x/events",
            "/api/system/model-health",
            "/api/readiness",
        ):
            r = c.get(path)
            assert r.status_code == 401
            assert r.json() == dict(
                code="auth_required",
                detail="请先登录管理员账号",
                action="前往登录页完成验证",
                request_id=r.headers["x-request-id"],
            )
        assert c.post(WRITE).status_code == 401
        assert c.post(WRITE, headers={"Sec-Fetch-Site": "cross-site"}).status_code == 403
        assert c.get("/api/health").json() == {"status": "ok"}
        assert c.get(SESSION).json() == dict(
            auth_enabled=True, authenticated=False, username=None, session_expires_at=None
        )


@pytest.mark.parametrize("hashed", [False, True])
def test_s03_login_logout_sse(services, monkeypatch, hashed):
    salt = b"example-salt-123"
    dk = hashlib.scrypt(PASSWORD.encode(), salt=salt, n=2**14, r=8, p=1, dklen=32)
    params = (
        dict(auth_admin_password="", auth_admin_password_hash=f"scrypt${salt.hex()}${dk.hex()}")
        if hashed
        else {}
    )

    async def events(*args):
        yield "data: ok\n\n"

    monkeypatch.setattr(
        "knowledgeops_agent.app.runs.conversation_events.iter_conversation_events", events
    )
    with browser(services, **params) as c:
        for bad in ({"username": "wrong"}, {"password": "wrong"}):
            r = c.post(LOGIN, json=VALID | bad)
            assert r.status_code == 401 and r.json()["code"] == "invalid_credentials"
            assert r.json()["detail"] == "用户名或密码错误"
        assert PASSWORD not in c.post(LOGIN, json={"password": PASSWORD}).text
        login = c.post(LOGIN, json=VALID)
        assert login.status_code == 200 and login.json() == c.get(SESSION).json()
        assert login.json()["username"] == "admin" and login.json()["session_expires_at"]
        cookie = login.headers["set-cookie"].lower()
        assert all(
            k in cookie
            for k in ("ko_session=v1.", "httponly", "samesite=lax", "path=/", "max-age=604800")
        )
        conv = c.post(WRITE, json={"title": "offline"}).json()
        r = c.get(f"{WRITE}/{conv['id']}/events")
        assert r.status_code == 200 and r.headers["content-type"].startswith("text/event-stream")
        assert c.post("/api/auth/logout").json() == {"ok": True}
        assert c.get(WRITE).status_code == 401


@pytest.mark.parametrize(("field", "limit"), [("username", 128), ("password", 1024)])
def test_s03_login_bounds(services, field, limit):
    with browser(services) as c:
        assert c.post(LOGIN, json=VALID | {field: "x" * limit}).status_code == 401
        response = c.post(LOGIN, json=VALID | {field: "x" * (limit + 1)})
        assert response.status_code == 422
        assert "x" * 20 not in response.text


def test_s03_logout_cache(services):
    with browser(services) as c:
        assert c.post("/api/auth/logout").headers.get("cache-control") == "no-store"


def test_s04_session_integrity(services, monkeypatch):
    with browser(services) as c:
        token = c.post(LOGIN, json=VALID).cookies["ko_session"]
    with browser(services) as c:

        def check(value):
            return c.get(WRITE, headers={"cookie": "ko_session=" + value}).status_code

        assert check(token) == 200
        for i in (3, -1):
            parts = list(token)
            parts[i] = "A" if parts[i] != "A" else "B"
            assert check("".join(parts)) == 401
        with monkeypatch.context() as m:
            m.setattr(time, "time", lambda: 4102444800)
            assert check(token) == 401
    with browser(services, auth_admin_password=PASSWORD + "changed") as c:
        assert c.get(WRITE, headers={"cookie": "ko_session=" + token}).status_code == 401


def test_s05_secure(services):
    for host, mode, proto, expected in (
        ("10.1.2.3", "auto", "http", False),
        ("10.1.2.3", "auto", "https", True),
        ("203.0.113.7", "auto", "https", False),
        ("203.0.113.7", "true", "http", True),
    ):
        with browser(services, host, auth_cookie_secure=mode) as c:
            r = c.post(LOGIN, json=VALID, headers={"X-Forwarded-Proto": proto})
            assert ("; secure" in r.headers["set-cookie"].lower()) is expected


def test_s06_open(services):
    with browser(services, auth_enabled=False) as c:
        assert c.get(SESSION).json() == dict(
            auth_enabled=False, authenticated=True, username=None, session_expires_at=None
        )
        assert c.post(LOGIN, json=VALID).json()["code"] == "auth_disabled"
        assert c.get(WRITE).status_code == 200


@pytest.fixture
def buckets(services):
    url = os.environ["TEST_REDIS_URL"]
    assert url in {
        "redis://redis:6379/15",
        "redis://localhost:6379/15",
        "redis://127.0.0.1:6379/15",
    }
    r = services.runtime_redis = redis_client(url)
    prefix = database_namespace(services.engine) + ":ratelimit:v1:"
    try:
        yield r, prefix
    finally:
        for key in r.scan_iter(match=prefix + "*"):
            r.delete(key)
        r.close()


def test_s07_login_window(services, buckets):
    r, prefix = buckets
    with browser(services, rate_limit_enabled=True, rate_limit_login_per_minute=1) as c:
        assert c.post(LOGIN, json={}).status_code == 422
        limited = c.post(LOGIN, json=VALID)
        assert limited.status_code == 429 and limited.json()["code"] == "rate_limited"
        ttl = int(limited.headers["Retry-After"])
        assert 1 <= ttl <= 60 and limited.json()["meta"] == dict(
            bucket="login", retry_after_seconds=ttl
        )
        key = prefix + "login:203.0.113.7"
        assert int(r.get(key)) == 2 and r.ttl(key) > 0
        r.pexpire(key, 10)
        time.sleep(0.04)
        assert c.post(LOGIN, json=VALID).status_code == 200


def test_s07_repair_ttl(services, buckets):
    r, prefix = buckets
    key = prefix + "login:203.0.113.7"
    r.set(key, 10)
    with browser(services, rate_limit_enabled=True, rate_limit_login_per_minute=1) as c:
        assert c.post(LOGIN, json=VALID).status_code == 429
        assert 1 <= r.ttl(key) <= 60
        assert int(r.get(key)) == 11


def test_s08_writes(services, buckets):
    with browser(services, rate_limit_enabled=True, rate_limit_write_per_minute=1) as c:
        assert c.post(WRITE).status_code == 401
        assert c.post(LOGIN, json=VALID).status_code == 200
        assert c.post(WRITE, json={"title": "one"}).status_code == 201
        for path in (
            WRITE,
            WRITE + "/a/messages",
            WRITE + "/a/steer",
            WRITE + "/a/research-task",
            "/api/runs/r/steer",
            "/api/sources/url",
            "/api/sources/upload",
            "/api/sources/web",
            "/api/sources/web-search",
            "/api/research-tasks",
            "/api/research-tasks/t/experiments/run",
            "/api/research-tasks/t/experiments/x",
            "/api/research-tasks/t/experiment-series/s/auto-loop",
        ):
            res = c.post(path, json={"action": "start" if "auto-loop" in path else "reproduce"})
            assert res.status_code == 429 and res.json()["meta"]["bucket"] == "write", path
        with ThreadPoolExecutor(4) as pool:
            assert all(r.status_code == 200 for r in pool.map(c.get, [WRITE, "/api/health"] * 8))
        for op in ("cancel", "control", "approve", "answer"):
            assert c.post("/api/runs/x/" + op).status_code != 429
        assert (
            c.post(
                "/api/research-tasks/t/experiment-series/s/auto-loop", json={"action": "stop"}
            ).status_code
            != 429
        )
        assert (
            c.post("/api/research-tasks/t/experiments/x", json={"action": "cancel"}).status_code
            != 429
        )


def test_s09_proxy(services, buckets):
    for host, expected in (("10.1.1.1", 200), ("203.0.113.8", 429)):
        with browser(services, host, rate_limit_enabled=True, rate_limit_login_per_minute=1) as c:
            for ip, code in (("192.0.2.1", 200), ("192.0.2.1", 429), ("192.0.2.2", expected)):
                headers = {"X-Real-IP": "bad, " + ip, "X-Forwarded-For": ip}
                assert c.post(LOGIN, json=VALID, headers=headers).status_code == code


@pytest.mark.parametrize("host", ["10.1.1.1", "::ffff:10.1.1.1"])
def test_s09_mapped_ips(services, buckets, host):
    r, prefix = buckets
    with browser(services, host, rate_limit_enabled=True, rate_limit_login_per_minute=1) as c:
        headers = {"X-Real-IP": "fe80::1%eth0, ::ffff:192.0.2.3"}
        assert c.post(LOGIN, json=VALID, headers=headers).status_code == 200
        assert r.get(prefix + "login:192.0.2.3") == b"1"
        assert c.post(LOGIN, json=VALID, headers={"X-Real-IP": "192.0.2.3"}).status_code == 429
        assert c.post(LOGIN, json=VALID, headers={"X-Real-IP": "192.0.2.4"}).status_code == 200


@pytest.mark.parametrize(("proto", "secure"), [(" HtTpS , http", True), ("http, https", False)])
def test_s09_proto_chain(services, proto, secure):
    with browser(services, "10.1.1.1") as c:
        response = c.post(LOGIN, json=VALID, headers={"X-Forwarded-Proto": proto})
        assert ("; secure" in response.headers["set-cookie"].lower()) is secure


def test_s10_disabled_redis_warning(services, caplog, monkeypatch):
    now = [10.0]
    monkeypatch.setattr("knowledgeops_agent.app.rate_limit.monotonic", lambda: now[0])
    with browser(services, rate_limit_enabled=True, runtime_redis_url="") as c:
        assert c.post(LOGIN, json=VALID).status_code == 200
        for _ in range(3):
            assert c.post(WRITE, json={"title": "ok"}).status_code == 201
        assert sum("write" in r.message for r in caplog.records) == 1
        now[0] += 61
        assert c.post(WRITE, json={"title": "ok"}).status_code == 201
        assert sum("write" in r.message for r in caplog.records) == 2


def test_s10_degraded(services, buckets, monkeypatch, caplog):
    def unavailable(*args):
        raise RedisUnavailable()

    monkeypatch.setattr(buckets[0], "eval", unavailable)
    with browser(
        services,
        rate_limit_enabled=True,
        rate_limit_login_per_minute=1,
        rate_limit_write_per_minute=1,
    ) as c:
        assert c.post(LOGIN, json=VALID).status_code == 200
        assert c.post(LOGIN, json=VALID).status_code == 429
        for _ in range(2):
            assert c.post(WRITE, json={"title": "ok"}).status_code == 201
        assert "WARNING" in caplog.text and "write" in caplog.text
