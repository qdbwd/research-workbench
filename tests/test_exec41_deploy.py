"""仅解析配置及用离线维护连接验证建库，不连接正式库。"""

from pathlib import Path

import yaml
from test_exec37r1_compose import ComposeLoader

ROOT = Path(__file__).resolve().parents[1]


def test_s17_mounts():
    prod = yaml.load((ROOT / "compose.yaml").read_text(), Loader=ComposeLoader)
    dev = (ROOT / "compose.dev.yaml").read_text()
    for name in ("api", "worker", "init"):
        assert set(prod["services"][name]["volumes"]) >= {
            "agent-workspace:/data/agent-workspace",
            "agent-skills:/workspace/skills",
            "agent-mcp:/workspace/mcp",
        }
        assert all("/workspace/config" not in item for item in prod["services"][name]["volumes"])
    assert "postgres-init.sql" not in str(prod["services"]["postgres"])
    assert "KNOWLEDGEOPS_BIND_HOST" in str(prod["services"]["web"]["ports"])
    for name in ("api", "worker", "web", "redis", "postgres"):
        assert prod["services"][name]["restart"] == "unless-stopped"
    assert "volumes: !override" in dev
    mounts = yaml.load(dev, Loader=ComposeLoader)["services"]["dev"]["volumes"]
    assert len(mounts) == 10
    assert set(mounts) == {
        ".:/workspace",
        "sandbox-exchange:/data/sandbox-exchange",
        "${AGENT_WORKSPACE_HOST:-./data/agent-workspace}:/data/agent-workspace",
        "${SKILLS_HOST_DIRECTORY:-./skills}:/workspace/skills",
        "./mcp:/workspace/mcp",
        "uv-cache:/root/.cache/uv",
        "python-venv:/workspace/.venv",
        "node-modules:/workspace/frontend/node_modules",
        "browser-cache:/root/.cache/ms-playwright",
        "compute-assets:/data/compute-assets",
    }
    for name in ("api", "worker"):
        assert "compute-assets:/data/compute-assets" in prod["services"][name]["volumes"]


def test_s18_existing_test_catalog(monkeypatch):
    """用真实隔离连接复核查询分支。禁止维护连接、正式库访问及任何 DDL。"""
    import os

    import psycopg
    from sqlalchemy.engine import make_url

    from scripts import ensure_databases as db

    url = make_url(os.environ["TEST_DATABASE_URL"])
    assert url.database == "knowledgeops_test"
    original = psycopg.connect

    def isolated(**kw):
        assert kw["dbname"] == "postgres"
        return original(
            **url.translate_connect_args(database="dbname", username="user"),
            options="-c default_transaction_read_only=on",
            autocommit=True,
        )

    monkeypatch.setattr(db.psycopg, "connect", isolated)
    for _ in range(2):
        db.ensure_databases(include_test=True)


def test_s18_bootstrap(monkeypatch):
    from contextlib import nullcontext
    from types import SimpleNamespace

    from scripts import ensure_databases as db

    seen = []
    existing = set()

    def execute(query, args=None):
        if args:
            return SimpleNamespace(fetchone=lambda: (1,) if args[0] in existing else None)
        name = query.as_string().split('"')[1]
        assert name not in existing
        seen.append(name)
        existing.add(name)

    def connect(**params):
        assert params["dbname"] == "postgres" and params["autocommit"]
        assert params["host"] == "db" and params["port"] == 5433 and params["user"] == "tester"
        assert params["password"] == "test@pw"
        assert params.get("connect_timeout") == 10
        return nullcontext(SimpleNamespace(execute=execute))

    monkeypatch.setattr(db.psycopg, "connect", connect)
    monkeypatch.delenv("POSTGRES_PASSWORD", raising=False)
    monkeypatch.setenv(
        "DATABASE_URL", "postgresql+psycopg://tester:test%40pw@db:5433/knowledgeops_test"
    )
    for include in (False, False, True, True):
        db.ensure_databases(include_test=include)
        assert seen == ["knowledgeops_accounting"] + (["knowledgeops_test"] if include else [])
    script = (ROOT / "scripts/bootstrap.sh").read_text()
    assert script.index("ensure_databases.py") < script.index("alembic upgrade head")
    assert "--include-test" in script


def test_s18_https_proxy():
    nginx = (ROOT / "frontend/nginx.conf").read_text()
    assert (
        "map $http_x_forwarded_proto $forwarded_proto { ~*^https$ https; default $scheme; }"
        in " ".join(nginx.split())
    )
    assert nginx.index("map ") < nginx.index("server {")
    for item in (
        "X-Real-IP $remote_addr",
        "X-Forwarded-For $proxy_add_x_forwarded_for",
        "X-Forwarded-Proto $forwarded_proto",
        "proxy_buffering off",
        "proxy_read_timeout 180s",
    ):
        assert item + ";" in nginx
