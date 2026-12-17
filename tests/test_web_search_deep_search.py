"""在线搜索升级与深度搜索（EXEC-26）全离线专项回归套件。

覆盖技术设计文档 Plan 前置四审的 7 大类正向与逆向断言：
1. 迁移 0070 非空库往返与历史 v1 RunResourceSnapshot 兼容、旧 MessageInput 幂等指纹兼容；
2. 设置 API Pydantic 键集契约、乐观锁 409、未配 .env 强开扩展源 422、域名规范化、密钥零泄漏与离线总闸；
3. 多源搜索（arXiv / OpenAlex / GitHub / SearXNG / Tavily / Brave API）+ URL 规范化去重 + 黑名单 + 权威分级 + 批量扣减搜索预算；
4. 在线纯文本 PDF 零 OCR 与扫描件提示 / 魔数 / 体积 / SSRF 校验 + 动态页原子无头降级隔离 + 中英双语片段定位；
5. 程序化计划门控（未批拦截、confirm 批准 / steer 微调 / fallback_light 降级、skip 零中断、普通聊天禁擅自升级、研发自动开关、重启不误杀）；
6. 内置只读搜索子 Agent（不写用户表、白名单不含写/浏览器工具、单根 2 并发硬上限、共享根预算）；
7. L3 临时网页快照零污染 L1、批量幂等保留 + 知识集入队 + 研发锚定、24h 清理与活跃 Run 保护、410 带外链、删会话不删 L1、研发交付不自动入库，过期后回退原外链。
"""

from __future__ import annotations

import json
import os
from contextlib import asynccontextmanager
from datetime import timedelta
from pathlib import Path
from unittest.mock import Mock
from uuid import uuid4

import httpx
import pytest
from alembic import command
from alembic.config import Config
from fastapi.testclient import TestClient
from langchain_core.messages import AIMessageChunk, HumanMessage, ToolMessage
from langgraph.checkpoint.memory import InMemorySaver
from pypdf import PdfWriter
from sqlalchemy import create_engine, inspect, select, text
from test_api_worker import client as _client
from test_api_worker import services as _services
from test_research_execution import create_task
from test_runtime import runtime_services as _runtime_services
from test_runtime import setup_run

from knowledgeops_agent.app.application import create_app
from knowledgeops_agent.app.conversations import fingerprint
from knowledgeops_agent.app.lifecycle.maintenance import LifecycleMaintenance
from knowledgeops_agent.app.routes.web_search import (
    RunWebSnapshotsResponse,
    WebSearchSettingsResponse,
    WebSnapshotReadResponse,
    WebSnapshotRetainResponse,
)
from knowledgeops_agent.app.runs.guidance import steer
from knowledgeops_agent.app.runs.questions import QuestionAnswer, RunQuestions
from knowledgeops_agent.app.runs.worker import execute_run
from knowledgeops_agent.app.schemas import (
    RunSummaryResponse,
    RunViewResponse,
    ThreadSnapshotResponse,
)
from knowledgeops_agent.core.config import Settings, create_gateway
from knowledgeops_agent.harness.browser.fallback import fetch_dynamic_page_atomic
from knowledgeops_agent.harness.runtime.agent import build_agent
from knowledgeops_agent.harness.runtime.resources import ResourceService, content_hash
from knowledgeops_agent.harness.subagents.registry import (
    DEEP_SEARCH_BUILTIN_ID,
    SubagentRegistry,
)
from knowledgeops_agent.persistence.models import (
    RagIndexJob,
    RagSettings,
    ResearchBranch,
    ResearchDelivery,
    ResearchRevision,
    Run,
    RunQuestion,
    RunResourceSnapshot,
    Source,
    SourceUse,
    SourceVersion,
    SubagentDefinition,
    WebSearchSnapshot,
    utcnow,
)
from knowledgeops_agent.research import deliveries as research_deliveries
from knowledgeops_agent.research.contracts import DeliveryToKnowledgeDraft, ReviewDelivery
from knowledgeops_agent.retrieval.collections import RagCollections
from knowledgeops_agent.sources.passages import locate_passages
from knowledgeops_agent.sources.providers import (
    ArxivProvider,
    BraveApiProvider,
    DdgsProvider,
    ExternalSearchDisabled,
    GitHubSearchProvider,
    OpenAlexProvider,
    SearxngProvider,
    TavilyProvider,
)
from knowledgeops_agent.sources.ranking import canonicalize_url, classify_authority
from knowledgeops_agent.sources.search_config import (
    WebSearchConfig,
    WebSearchConfigV1,
    WebSearchConfigV2,
)
from knowledgeops_agent.sources.service import SourceService
from knowledgeops_agent.sources.snapshots import WebSnapshotService
from knowledgeops_agent.sources.web import PublicWebReader, WebResearchService

client = _client
services = _services
runtime_services = _runtime_services


def _build_minimal_pdf_bytes(text_lines: list[str] | None = None) -> bytes:
    """不依赖外部库，纯内存生成合法单页 PDF（含真实可提取文本流或空白扫描占位页）。"""
    if not text_lines:
        import io

        writer = PdfWriter()
        writer.add_blank_page(width=612, height=792)
        buf = io.BytesIO()
        writer.write(buf)
        return buf.getvalue()

    def _escape(value: str) -> str:
        return value.replace("\\", "\\\\").replace("(", "\\(").replace(")", "\\)")

    commands = ["BT", "/F1 12 Tf", "50 750 Td", "16 TL"]
    for idx, line in enumerate(text_lines):
        if idx == 0:
            commands.append(f"({_escape(line)}) Tj")
        else:
            commands.append(f"T* ({_escape(line)}) Tj")
    commands.append("ET")
    stream = "\n".join(commands).encode("latin-1")

    objects = [
        b"1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n",
        b"2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n",
        (
            b"3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] "
            b"/Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >> endobj\n"
        ),
        b"4 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj\n",
        (
            f"5 0 obj << /Length {len(stream)} >> stream\n".encode("ascii")
            + stream
            + b"\nendstream endobj\n"
        ),
    ]
    out = bytearray(b"%PDF-1.4\n")
    offsets = [0]
    for obj in objects:
        offsets.append(len(out))
        out.extend(obj)
    xref_pos = len(out)
    out.extend(f"xref\n0 {len(offsets)}\n".encode("ascii"))
    out.extend(b"0000000000 65535 f \n")
    for off in offsets[1:]:
        out.extend(f"{off:010d} 00000 n \n".encode("ascii"))
    out.extend(
        f"trailer << /Size {len(offsets)} /Root 1 0 R >>\nstartxref\n{xref_pos}\n%%EOF\n".encode(
            "ascii"
        )
    )
    return bytes(out)


def _alembic_config(database_url: str, schema: str) -> Config:
    root = Path(__file__).resolve().parents[1]
    cfg = Config(str(root / "alembic.ini"))
    cfg.set_main_option("sqlalchemy.url", database_url.replace("%", "%%"))
    cfg.attributes["schema"] = schema
    return cfg


# ---------------------------------------------------------------------------
# 1. 迁移 0070 往返与历史快照 / 旧指纹兼容
# ---------------------------------------------------------------------------


def test_migration_0070_nonempty_roundtrip():
    """在隔离测试 schema 上验证 0069 -> 0070 -> 0069 -> 0070 非空库可逆往返与 YAML 承接。"""
    from sqlalchemy import MetaData, Table

    engine = create_engine(os.environ["TEST_DATABASE_URL"])
    assert engine.url.database == "knowledgeops_test"
    schema = f"test_mig0070_{uuid4().hex[:10]}"
    try:
        with engine.begin() as conn:
            conn.execute(text(f'CREATE SCHEMA "{schema}"'))
            conn.execute(text(f'SET LOCAL search_path TO "{schema}", public'))
            cfg = Config(str(Path(__file__).resolve().parents[1] / "alembic.ini"))
            cfg.attributes["connection"] = conn
            command.upgrade(cfg, "0069")

            meta = MetaData()
            conversations = Table("conversations", meta, autoload_with=conn)
            runs = Table("runs", meta, autoload_with=conn)
            now = utcnow()
            conn.execute(
                conversations.insert().values(id="conv-0069", title="迁移前已有会话", created_at=now)
            )
            conn.execute(
                runs.insert().values(
                    id="run-0069",
                    root_id="run-0069",
                    checkpoint_id="run-0069",
                    conversation_id="conv-0069",
                    task="迁移前已有任务",
                    status="completed",
                    format_version=2,
                    kind="agent",
                    input_data={},
                    outcome={"answer": "原答复"},
                    cancel_requested=False,
                    searches=0,
                    active_ms=0,
                    event_sequence=0,
                    created_at=now,
                    budgets={},
                    tool_calls=0,
                )
            )

            command.upgrade(cfg, "0070")
            tables = set(inspect(conn).get_table_names(schema=schema))
            assert {"web_search_settings", "web_search_snapshots"} <= tables
            row = conn.execute(
                text(
                    "SELECT id, revision, ddgs_backends, region, safesearch, max_results, "
                    "timeout_seconds, plan_confirmation_mode, allow_business_auto_deep_search "
                    "FROM web_search_settings WHERE id = 'default'"
                )
            ).mappings().one()
            assert row["id"] == "default"
            assert row["revision"] == 1
            assert row["ddgs_backends"] == ["brave", "duckduckgo", "startpage", "yahoo"]
            assert row["region"] == "auto"
            assert row["safesearch"] == "moderate"
            assert row["max_results"] == 5  # 承接 config/web-search.yaml
            assert row["timeout_seconds"] == 15
            assert row["plan_confirmation_mode"] == "confirm"
            assert row["allow_business_auto_deep_search"] is True
            assert conn.scalar(text("SELECT title FROM conversations WHERE id = 'conv-0069'")) == "迁移前已有会话"
            assert conn.scalar(text("SELECT task FROM runs WHERE id = 'run-0069'")) == "迁移前已有任务"

            command.downgrade(cfg, "0069")
            tables_after_down = set(inspect(conn).get_table_names(schema=schema))
            assert "web_search_settings" not in tables_after_down
            assert "web_search_snapshots" not in tables_after_down
            assert conn.scalar(text("SELECT title FROM conversations WHERE id = 'conv-0069'")) == "迁移前已有会话"

            command.upgrade(cfg, "0070")
            assert conn.scalar(text("SELECT revision FROM web_search_settings WHERE id = 'default'")) == 1
            assert conn.scalar(text("SELECT task FROM runs WHERE id = 'run-0069'")) == "迁移前已有任务"
    finally:
        with engine.begin() as conn:
            conn.execute(text(f'DROP SCHEMA IF EXISTS "{schema}" CASCADE'))
        engine.dispose()


def test_legacy_v1_and_missing_web_search_snapshot_compatibility(runtime_services):
    """拿真实历史 v1 RunResourceSnapshot 样本与缺失 web_search 快照验证读取与 content_hash 100% 兼容。"""
    legacy_v1 = {
        "version": 1,
        "backend": "duckduckgo,brave",
        "region": "cn-zh",
        "safesearch": "moderate",
        "max_results": 4,
        "timeout_seconds": 12,
    }
    parsed_v1 = WebSearchConfig.from_snapshot(legacy_v1)
    assert isinstance(parsed_v1, WebSearchConfigV1)
    assert parsed_v1.backend == "duckduckgo,brave"
    assert parsed_v1.arxiv_enabled is False
    assert parsed_v1.pdf_read_enabled is False

    parsed_none = WebSearchConfig.from_snapshot(None)
    assert isinstance(parsed_none, WebSearchConfigV1)
    assert parsed_none.backend == "brave,duckduckgo,startpage,yahoo"

    v2_sample = WebSearchConfigV2(max_results=8, plan_confirmation_mode="skip").model_dump(mode="json")
    parsed_v2 = WebSearchConfig.from_snapshot(v2_sample)
    assert isinstance(parsed_v2, WebSearchConfigV2)
    assert parsed_v2.max_results == 8
    assert parsed_v2.plan_confirmation_mode == "skip"

    # 真实落库历史 v1 RunResourceSnapshot 样本：再次 ensure 不改写内容且 content_hash 保持一致
    _, context, _ = setup_run(runtime_services, mode="ask", task="验证历史快照")
    service = ResourceService(context.jobs.sessions)
    frozen = service.ensure(context)
    legacy_manifest = {**frozen, "web_search": legacy_v1}
    legacy_hash = content_hash(legacy_manifest)
    with context.jobs.sessions.begin() as session:
        snap = session.get(RunResourceSnapshot, context.root_id)
        snap.content = legacy_manifest
        snap.content_hash = legacy_hash
    reloaded = service.ensure(context)
    assert reloaded["web_search"] == legacy_v1
    assert content_hash(reloaded) == legacy_hash


def test_message_input_idempotency_conflict_and_preferences(client, services):
    """验证旧请求指纹兼容、knowledge_only+deep_search=422、默认预算抬升至40与 search_focus 水合。"""
    conv = client.post("/api/conversations", json={"title": "深搜入队测试"}).json()
    cid = conv["id"]

    # 1. knowledge_only=True + deep_search=True 直接返回 422
    conflict_res = client.post(
        f"/api/conversations/{cid}/messages",
        json={
            "content": "测试冲突",
            "request_key": "ds-conflict-1",
            "knowledge_only": True,
            "deep_search": True,
        },
    )
    assert conflict_res.status_code == 422

    # 2. 老客户端不传新字段时的 submission_fingerprint 与原公式逐字节一致
    legacy_body = {"content": "普通提问", "request_key": "legacy-fp-1"}
    legacy_res = client.post(f"/api/conversations/{cid}/messages", json=legacy_body)
    assert legacy_res.status_code == 202
    legacy_data = legacy_res.json()
    assert set(legacy_data.keys()) == set(RunViewResponse.model_fields.keys())
    with services.sessions() as session:
        run_row = session.get(Run, legacy_data["id"])
        expected_legacy_payload = {
            "content": "普通提问",
            "request_key": "legacy-fp-1",
            "publication_mode": "ask",
            "knowledge_only": False,
            "delegation": True,
            "reasoning_effort": None,
            "source_ids": [],
            "budgets": {"model_requests": 40, "tool_calls": 80, "searches": 20, "active_seconds": 1200},
            "learning_task_id": None,
        }
        assert run_row.submission_fingerprint == fingerprint([cid, expected_legacy_payload])

    # 同 request_key 重放返回原运行
    replay_res = client.post(f"/api/conversations/{cid}/messages", json=legacy_body)
    assert replay_res.status_code == 202 and replay_res.json()["id"] == legacy_data["id"]

    # 3. deep_search=True 自动将默认 searches 从 20 提升至 40，不粘性存 deep_search，但持久水合 search_focus
    ds_res = client.post(
        f"/api/conversations/{cid}/messages",
        json={
            "content": "深挖 PostgreSQL 17 索引",
            "request_key": "ds-ok-1",
            "deep_search": True,
            "search_focus": "docs",
        },
    )
    assert ds_res.status_code == 202
    ds_run = ds_res.json()
    assert ds_run["budgets"]["searches"] == 40
    assert ds_run["input"]["deep_search"] is True
    assert ds_run["input"]["search_focus"] == "docs"

    snap_res = client.get(f"/api/conversations/{cid}/snapshot")
    assert snap_res.status_code == 200
    snap_data = snap_res.json()
    assert set(snap_data.keys()) == set(ThreadSnapshotResponse.model_fields.keys())
    prefs = snap_data["last_run_preferences"]
    assert prefs["search_focus"] == "docs"
    assert "deep_search" not in prefs


# ---------------------------------------------------------------------------
# 2. 设置 API、乐观锁 409、未配 .env 强开 422、密钥零泄漏与离线总闸
# ---------------------------------------------------------------------------


def test_web_search_settings_api_and_security(services):
    """验证 GET/PATCH /api/web-search/settings 契约、409/422、域名规范化及零密钥泄漏。"""
    # 构造注入假凭据的 Settings，验证零明文回显
    secret_tavily = "tvly-secret-test-999"
    secret_brave = "bsa-secret-test-888"
    secret_gh = "ghp_secret_test_777"
    secret_searx = "https://admin:searxpass123@searx.example.com"

    services.settings = Settings(
        _env_file=None,
        database_url=services.settings.database_url,
        accounting_database_url=services.settings.accounting_database_url,
        source_storage_root=services.settings.source_storage_root,
        workspace_root=services.settings.workspace_root,
        model_calls_enabled=False,
        browser_enabled=False,
        web_search_external_enabled=False,
        tavily_api_key=secret_tavily,
        brave_search_api_key="",
        github_token=secret_gh,
        searxng_base_url=secret_searx,
    )
    app = create_app(services=services, publish_jobs=False)
    with TestClient(app) as tc:
        res = tc.get("/api/web-search/settings")
        assert res.status_code == 200
        body = res.json()
        assert set(body.keys()) == set(WebSearchSettingsResponse.model_fields.keys())
        assert body["deployment"]["tavily_configured"] is True
        assert body["deployment"]["brave_api_configured"] is False
        assert body["deployment"]["github_token_configured"] is True
        assert body["deployment"]["searxng_configured"] is True
        assert body["deployment"]["external_enabled"] is False

        raw_text = json.dumps(body, ensure_ascii=False)
        for secret in (secret_tavily, secret_brave, secret_gh, "searxpass123", secret_searx):
            assert secret not in raw_text

        # 未在 .env 配置 BRAVE_SEARCH_API_KEY 时强开 brave_api_enabled -> 422
        r_422 = tc.patch(
            "/api/web-search/settings",
            json={"expected_revision": body["revision"], "brave_api_enabled": True},
        )
        assert r_422.status_code == 422

        # 正常更新 + 域名自动规范化去重
        r_ok = tc.patch(
            "/api/web-search/settings",
            json={
                "expected_revision": body["revision"],
                "tavily_enabled": True,
                "plan_confirmation_mode": "skip",
                "max_read_pages": 16,
                "preferred_domains": [
                    "HTTPS://Docs.Python.org:443/3/library/",
                    "docs.python.org",
                    "*.postgresql.org",
                ],
                "blocked_domains": ["https://blog.csdn.net/foo", "CSDN.NET"],
            },
        )
        assert r_ok.status_code == 200
        updated = r_ok.json()
        assert updated["revision"] == body["revision"] + 1
        assert updated["tavily_enabled"] is True
        assert updated["plan_confirmation_mode"] == "skip"
        assert updated["max_read_pages"] == 16
        assert updated["preferred_domains"] == ["docs.python.org", "postgresql.org"]
        assert updated["blocked_domains"] == ["blog.csdn.net", "csdn.net"]
        assert secret_tavily not in json.dumps(updated, ensure_ascii=False)

        # 过时 expected_revision -> 409
        r_409 = tc.patch(
            "/api/web-search/settings",
            json={"expected_revision": body["revision"], "max_read_pages": 10},
        )
        assert r_409.status_code == 409

    # 校验 create_gateway 将全部搜索密钥加入 sensitive_values 脱敏
    gw = create_gateway(services.settings)
    try:
        leaked = f"err {secret_tavily} {secret_gh} {secret_searx}"
        redacted = gw._redact(leaked)
        assert secret_tavily not in redacted
        assert secret_gh not in redacted
        assert "searxpass123" not in redacted
    finally:
        gw.ledger.engine.dispose()

    # 校验 RunResourceSnapshot 冻结后绝不含任何密钥
    conv = services.jobs.create_conversation("冻结零密钥")
    run = services.jobs.enqueue(conv["id"], "测试冻结", request_key="freeze-no-secret")
    from knowledgeops_agent.harness.runtime.state import RunContext

    ctx = RunContext(
        run_id=run["id"],
        root_id=run["id"],
        worker_id="w-secret",
        jobs=services.jobs,
        knowledge=services.knowledge,
        sources=services.sources,
        gateway=services.gateway,
    )
    manifest = ResourceService(services.sessions).ensure(ctx)
    manifest_text = json.dumps(manifest, ensure_ascii=False)
    for secret in (secret_tavily, secret_gh, "searxpass123", secret_searx):
        assert secret not in manifest_text
    assert manifest["web_search"]["version"] == 2
    assert manifest["web_search"]["tavily_enabled"] is True


def test_external_disabled_kill_switch_blocks_all_real_network():
    """WEB_SEARCH_EXTERNAL_ENABLED=false 时所有未注入测试 transport 的真实 Provider 与 Reader 必须硬拒绝。"""
    cfg = WebSearchConfigV2()
    with pytest.raises(ExternalSearchDisabled):
        DdgsProvider(cfg, external_enabled=False).search("postgres", count=3)
    with pytest.raises(ExternalSearchDisabled):
        ArxivProvider(external_enabled=False).search("transformer", count=3)
    with pytest.raises(ExternalSearchDisabled):
        OpenAlexProvider(external_enabled=False).search("transformer", count=3)
    with pytest.raises(ExternalSearchDisabled):
        GitHubSearchProvider(external_enabled=False).search("langgraph", count=3)
    with pytest.raises(ExternalSearchDisabled):
        SearxngProvider(base_url="https://searx.example.com", external_enabled=False).search("pg", count=3)
    with pytest.raises(ExternalSearchDisabled):
        TavilyProvider(api_key="tvly-secret", external_enabled=False).search("pg", count=3)
    with pytest.raises(ExternalSearchDisabled):
        BraveApiProvider(api_key="bsa-secret", external_enabled=False).search("pg", count=3)
    with pytest.raises(ExternalSearchDisabled):
        PublicWebReader(external_enabled=False).fetch("https://docs.python.org/3/")


# ---------------------------------------------------------------------------
# 3. 多源搜索、去重、黑名单、权威分级与批量预算扣减
# ---------------------------------------------------------------------------


def test_multi_provider_academic_code_extensions_and_ranking(business_sessions, tmp_path):
    """离线 mock transport 验证 arXiv/OpenAlex/GitHub/扩展源解析、URL 规范化去重、黑名单剔除与权威打标。"""
    arxiv_xml = """<?xml version="1.0" encoding="UTF-8"?>
    <feed xmlns="http://www.w3.org/2005/Atom">
      <entry>
        <id>http://arxiv.org/abs/2401.12345v1</id>
        <title>Parallel B-Tree Indexing in PG17</title>
        <summary>Evaluates parallel index builds and memory overhead.</summary>
        <published>2024-01-20T00:00:00Z</published>
        <link rel="related" type="application/pdf" href="https://arxiv.org/pdf/2401.12345v1.pdf"/>
      </entry>
    </feed>"""
    openalex_json = {
        "results": [
            {
                "display_name": "PostgreSQL Parallel Query Architecture",
                "publication_year": 2024,
                "cited_by_count": 42,
                "open_access": {"oa_url": "https://arxiv.org/pdf/2401.12345v1.pdf?utm_source=oa#page=1"},
                "abstract_inverted_index": {"Parallel": [0], "index": [1], "speedup": [2]},
            }
        ]
    }
    github_json = {
        "items": [
            {
                "full_name": "postgres/postgres",
                "html_url": "https://github.com/postgres/postgres",
                "description": "Mirror of the official PostgreSQL GIT repository.",
                "stargazers_count": 16000,
                "language": "C",
                "updated_at": "2026-11-01T00:00:00Z",
            }
        ]
    }
    searx_json = {
        "results": [
            {
                "title": "PG 17 Official Docs",
                "url": "https://www.postgresql.org/docs/17/release-17.html?utm_medium=social&ref=abc#top",
                "content": "Official PostgreSQL 17 release notes.",
            },
            {
                "title": "Blocked SEO Farm",
                "url": "https://m.csdn.net/article/12345",
                "content": "Copied SEO content.",
            },
            {
                "title": "Community Forum Post",
                "url": "https://stackoverflow.com/questions/999",
                "content": "Some user opinion.",
            },
        ]
    }
    tavily_json = {
        "results": [
            {
                "title": "PG 17 Official Docs",
                "url": "https://www.postgresql.org/docs/17/release-17.html/",
                "content": "Detailed official PostgreSQL 17 release notes with benchmarks.",
            }
        ]
    }
    brave_json = {
        "web": {
            "results": [
                {
                    "title": "Cloudflare Engineering PG",
                    "url": "https://blog.cloudflare.com/pg-tuning",
                    "description": "Engineering post on PG tuning.",
                }
            ]
        }
    }

    transports = {
        "arxiv": httpx.MockTransport(lambda req: httpx.Response(200, text=arxiv_xml)),
        "openalex": httpx.MockTransport(lambda req: httpx.Response(200, json=openalex_json)),
        "github": httpx.MockTransport(lambda req: httpx.Response(200, json=github_json)),
        "searxng": httpx.MockTransport(lambda req: httpx.Response(200, json=searx_json)),
        "tavily": httpx.MockTransport(lambda req: httpx.Response(200, json=tavily_json)),
        "brave_api": httpx.MockTransport(lambda req: httpx.Response(200, json=brave_json)),
    }

    # 验证单个扩展 Provider 解析与密钥零泄漏
    assert TavilyProvider(api_key="tvly-secret", transport=transports["tavily"]).search("pg17", count=3)[0].provider == "tavily"
    assert BraveApiProvider(api_key="bsa-secret", transport=transports["brave_api"]).search("pg17", count=3)[0].provider == "brave_api"
    # 扩展源网络异常时不泄露 API Key
    bad_tavily = TavilyProvider(
        api_key="tvly-super-secret",
        transport=httpx.MockTransport(lambda req: httpx.Response(500, text="error tvly-super-secret")),
    )
    with pytest.raises(ValueError) as exc_info:
        bad_tavily.search("pg17", count=3)
    assert "tvly-super-secret" not in str(exc_info.value)

    settings = Settings(
        _env_file=None,
        web_search_external_enabled=False,
        searxng_base_url="https://searx.example.com",
    )
    cfg = WebSearchConfigV2(
        ddgs_enabled=False,
        searxng_enabled=True,
        arxiv_enabled=True,
        openalex_enabled=True,
        github_enabled=True,
        provider_priority=("searxng",),
        blocked_domains=("csdn.net",),
    )
    svc = WebResearchService(
        SourceService(business_sessions, tmp_path),
        search_config=cfg,
        settings=settings,
        transports=transports,
    )

    # Academic focus -> arXiv + OpenAlex 去重合并（相同 PDF URL 去追踪参数与 fragment 后合为 1 条）
    academic_hits = svc.search("parallel index", focus="academic", count=6)
    urls = [item["canonical_url"] for item in academic_hits]
    assert "https://arxiv.org/pdf/2401.12345v1.pdf" in urls
    assert urls.count("https://arxiv.org/pdf/2401.12345v1.pdf") == 1
    assert all("csdn.net" not in item["domain"] for item in academic_hits)
    arxiv_item = next(item for item in academic_hits if "arxiv.org" in item["domain"])
    assert arxiv_item["authority_tier"] == "primary"

    # Code focus -> GitHub
    code_hits = svc.search("postgres", focus="code", count=6)
    assert any(item["provider"] == "github" and item["authority_tier"] == "primary" for item in code_hits)

    # 多查询并发 batch_search：黑名单彻底剔除 + 规范化去重 + 交叉命中加权 + 三级权威分级
    assert canonicalize_url("HTTPS://www.PostgreSQL.org:443/docs/17/?utm_source=x&a=1#h") == (
        "https://www.postgresql.org/docs/17?a=1"
    )
    assert classify_authority("https://blog.cloudflare.com/pg") == "secondary"
    assert classify_authority("https://stackoverflow.com/questions/1") == "community"

    batch = svc.batch_search(["pg17 release notes", "postgresql 17 parallel index"], focus="general")
    assert batch["total_hits"] >= 1
    assert all("csdn.net" not in h["domain"] for h in batch["hits"])
    top = batch["hits"][0]
    assert top["domain"] == "www.postgresql.org"
    assert top["authority_tier"] == "primary"
    assert top["query_hits"] == 2


def test_batch_search_consumes_exact_query_count_and_triggers_budget_exhaustion(
    runtime_services, monkeypatch
):
    """batch_search_web 按实际执行子查询数扣减 root.searches，并在余额不足时触发熔断。"""
    from knowledgeops_agent.sources import deep_search as ds_mod
    from knowledgeops_agent.sources import tools as source_tools

    module, context, _ = setup_run(
        runtime_services,
        mode="ask",
        task="深度测试搜索预算",
        budgets={"model_requests": 20, "tool_calls": 40, "searches": 4, "active_seconds": 600},
    )
    with context.jobs.sessions.begin() as session:
        run_row = session.get(Run, context.root_id)
        run_row.input_data = {**run_row.input_data, "deep_search": True}
        ds_mod.update_deep_search_state(session, context.root_id, allowed=True, state="approved")

    fake_svc = Mock()
    fake_svc.batch_search.return_value = {"focus": "general", "queries": [], "providers_used": ["ddgs"], "total_hits": 0, "hits": []}
    monkeypatch.setattr(source_tools, "_web_service", lambda _ctx: fake_svc)

    class BatchBudgetProvider:
        def __init__(self):
            self.step = 0

        def bind_tools(self, tools):
            return self

        def stream(self, messages, **kwargs):
            self.step += 1
            if self.step == 1:
                # 第 1 次批查 3 条 -> 扣减 3，余 1
                yield AIMessageChunk(
                    content="",
                    tool_call_chunks=[
                        {
                            "name": "batch_search_web",
                            "args": json.dumps({"queries": ["q1", "q2", "q3"]}),
                            "id": "batch-call-1",
                            "index": 0,
                        }
                    ],
                )
            elif self.step == 2:
                # 第 2 次批查 2 条 -> 3 + 2 = 5 > 4，必须触发 search budget exhausted 停止
                yield AIMessageChunk(
                    content="",
                    tool_call_chunks=[
                        {
                            "name": "batch_search_web",
                            "args": json.dumps({"queries": ["q4", "q5"]}),
                            "id": "batch-call-2",
                            "index": 0,
                        }
                    ],
                )

    context.gateway.client = BatchBudgetProvider()
    graph = build_agent(context, checkpointer=InMemorySaver())
    from knowledgeops_agent.app.runs.service import RunStopped

    with pytest.raises(RunStopped, match="search budget exhausted"):
        graph.invoke(
            {"messages": [HumanMessage("开始深搜")]},
            {"configurable": {"thread_id": context.run_id}},
            context=context,
        )
    assert context.jobs.get_run(context.root_id)["searches"] == 3


# ---------------------------------------------------------------------------
# 4. 在线 PDF 纯文本直读 + 动态页原子降级隔离 + 中英双语片段定位
# ---------------------------------------------------------------------------


def test_online_pdf_text_only_scanned_hint_and_ssrf_guards(business_sessions, tmp_path, monkeypatch):
    """在线纯文本 PDF 直读落 L3、严禁调 _ocr_page；扫描 PDF 给结构化提示；魔数/超限/SSRF 硬拒。"""
    import knowledgeops_agent.sources.pdf as pdf_mod

    monkeypatch.setattr(
        pdf_mod,
        "_ocr_page",
        lambda *_a, **_kw: pytest.fail("在线 PDF 直读严禁调用 _ocr_page 阻塞 Worker"),
    )

    from knowledgeops_agent.app.runs.service import RunService

    sources = SourceService(business_sessions, tmp_path)
    conv_id = RunService(business_sessions).create_conversation("PDF 直读测试")["id"]

    text_pdf = _build_minimal_pdf_bytes(
        [
            "PostgreSQL 17 Parallel Vacuum and Indexing Technical Whitepaper",
            "Section 1: Memory layout uses TidStore radix tree reducing RAM by 60 percent.",
            "Section 2: Streaming IO improves sequential scan throughput across large tables.",
        ]
    )
    blank_pdf = _build_minimal_pdf_bytes([])

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/whitepaper.pdf":
            return httpx.Response(200, content=text_pdf, headers={"content-type": "application/pdf"})
        if request.url.path == "/scanned.pdf":
            return httpx.Response(200, content=blank_pdf, headers={"content-type": "application/pdf"})
        if request.url.path == "/fake.pdf":
            return httpx.Response(200, content=b"NOT_A_PDF_HEADER" * 20, headers={"content-type": "application/pdf"})
        if request.url.path == "/huge.pdf":
            return httpx.Response(200, content=b"%PDF-1.4\n" + b"x" * 2048, headers={"content-type": "application/pdf"})
        return httpx.Response(404)

    reader = PublicWebReader(
        resolver=lambda *_: ["93.184.215.14"],
        transport=httpx.MockTransport(handler),
        pdf_max_bytes=1024 * 1024,
        allow_pdf=True,
    )
    svc = WebResearchService(sources, reader=reader, search_config=WebSearchConfigV2())

    # 1. 纯文本 PDF 成功直读 + 精准定位 + 落 L3 零污染 L1
    res = svc.read_url(
        "https://docs.postgresql.org/whitepaper.pdf",
        conversation_id=conv_id,
        root_id="r-pdf",
        query="TidStore radix tree",
    )
    assert res["content_kind"] == "pdf"
    assert res["snapshot_id"]
    assert res["object_link"] == res["citation"]
    assert res["citation"].endswith(f"(/api/web-snapshots/{res['snapshot_id']})")
    assert any("TidStore" in p["text"] for p in res["matched_passages"])
    assert sources.list_sources() == []

    # 标题含换行、方括号与尾随反斜杠时，read_url 返回的 object_link/citation 与全站清洗规则一致
    dirty_snap = svc.snapshots.save_snapshot(
        conversation_id=conv_id,
        url="https://docs.postgresql.org/dirty-title",
        title="第一行\r\n第二行 [草稿] \\\n",
        content_text="网页正文内容",
        authority_tier="primary",
        content_kind="html",
        ttl_hours=24,
        root_run_id="r-pdf",
        run_id="r-pdf",
    )
    dirty_res = svc.read_url("https://docs.postgresql.org/dirty-title", conversation_id=conv_id, root_id="r-pdf")
    expected_link = f"[第一行 第二行 （草稿）](/api/web-snapshots/{dirty_snap['id']})"
    assert dirty_res["object_link"] == expected_link
    assert dirty_res["citation"] == expected_link

    # 2. 扫描件/无文本 PDF -> 结构化提示
    scanned = svc.read_url(
        "https://docs.postgresql.org/scanned.pdf",
        conversation_id=conv_id,
        root_id="r-pdf",
    )
    assert scanned["status"] == "scanned_pdf_unsupported"
    assert "异步 OCR" in scanned["message"]

    # 3. 假魔数硬拒绝
    with pytest.raises(ValueError, match="PDF magic"):
        svc.read_url("https://docs.postgresql.org/fake.pdf", conversation_id=conv_id)

    # 4. 超体积硬拒绝
    small_reader = PublicWebReader(
        resolver=lambda *_: ["93.184.215.14"],
        transport=httpx.MockTransport(handler),
        pdf_max_bytes=512,
        allow_pdf=True,
    )
    with pytest.raises(ValueError, match="size"):
        small_reader.fetch("https://docs.postgresql.org/huge.pdf")

    # 5. 内网 IP SSRF 硬拒绝
    with pytest.raises(ValueError, match="public"):
        PublicWebReader(resolver=lambda *_: ["10.0.0.8"], transport=httpx.MockTransport(handler)).fetch(
            "https://internal.example.org/whitepaper.pdf"
        )


def test_dynamic_page_atomic_fallback_isolation_and_limits(services):
    """验证动态页原子无头降级：强制 launch、不碰 BrowserSessionManager._entries、单根超 3 次停降、仅知识模式禁用。"""
    conv = services.jobs.create_conversation("动态降级测试")
    short_html = b"<html><head><title>SPA App</title></head><body><div id='root'>Loading...</div></body></html>"
    reader = PublicWebReader(
        resolver=lambda *_: ["93.184.215.14"],
        transport=httpx.MockTransport(
            lambda _req: httpx.Response(200, content=short_html, headers={"content-type": "text/html"})
        ),
    )

    connector_modes: list[str] = []

    @asynccontextmanager
    async def fake_connector(settings, mode, tmpdir, policy):
        connector_modes.append(mode)

        class FakeAdapter:
            async def call(self, name, args):
                return {}

            async def page(self, limit=0):
                return {
                    "url": "https://docs.example.org/spa-page",
                    "title": "Rendered SPA Docs",
                    "text": "Full dynamically rendered documentation content " * 10,
                    "html": '<main><h2>Rendered</h2><pre data-lang="py"><code>print("dynamic documentation example")</code></pre><img src="/chart.png"></main>',
                }

        yield FakeAdapter()

    # 直接测 fetch_dynamic_page_atomic 隔离性：强制 launch、不碰 BrowserSessionManager._entries
    settings_enabled = Settings(
        _env_file=None,
        browser_enabled=True,
        web_search_external_enabled=True,
        browser_max_concurrent_sessions=2,
    )
    from knowledgeops_agent.harness.browser import policy as browser_policy_mod

    orig_resolve = browser_policy_mod.resolve_addresses
    browser_policy_mod.resolve_addresses = lambda *_: ["93.184.215.14"]
    try:
        rendered = fetch_dynamic_page_atomic(
            "https://docs.example.org/spa-page",
            sessions=services.sessions,
            settings=settings_enabled,
            timeout_seconds=10.0,
            connector=fake_connector,
        )
    finally:
        browser_policy_mod.resolve_addresses = orig_resolve

    assert connector_modes == ["launch"]
    assert rendered["title"] == "Rendered SPA Docs"
    service = WebResearchService(services.sources, reader=reader, dynamic_fetcher=lambda _: rendered)
    payload, _ = service._extract_snapshot_content("https://example.org/start", allow_dynamic_fallback=True)
    assert payload["parser"] == "playwright-headless-markdown-v1"
    assert "## Rendered" in payload["body"] and '```py\nprint("dynamic documentation example")' in payload["body"]
    assert "https://docs.example.org/chart.png" in payload["body"]
    assert services.jobs._browser_sessions is None  # 绝未实例化或污染主 BrowserSessionManager

    # 结合 WebResearchService 验证单根降级次数硬上限 = 3
    fallback_count = 0

    def counting_fetcher(url: str) -> dict:
        return {
            "url": url,
            "title": "SPA Rendered",
            "text": "Dynamically rendered technical specification paragraph. " * 6,
        }

    def on_fallback() -> None:
        nonlocal fallback_count
        fallback_count += 1

    svc = WebResearchService(
        services.sources,
        reader=reader,
        search_config=WebSearchConfigV2(dynamic_fallback_enabled=True, dynamic_fallback_max_pages=3),
        dynamic_fetcher=counting_fetcher,
    )
    for i in range(3):
        out = svc.read_url(
            f"https://docs.example.org/spa/{i}",
            conversation_id=conv["id"],
            allow_dynamic_fallback=True,
            fallback_budget_check=lambda: fallback_count < 3,
            on_dynamic_fallback=on_fallback,
        )
        assert out["content_kind"] == "browser"
    assert fallback_count == 3

    # 第 4 页超限停止降级 -> 因静态内容过短失败，绝不再调用 dynamic_fetcher
    with pytest.raises(ValueError, match="extract"):
        svc.read_url(
            "https://docs.example.org/spa/3",
            conversation_id=conv["id"],
            allow_dynamic_fallback=True,
            fallback_budget_check=lambda: fallback_count < 3,
            on_dynamic_fallback=on_fallback,
        )
    assert fallback_count == 3

    # browser_enabled=False 或 knowledge_only -> _dynamic_fallback_allowed 返回 False
    from knowledgeops_agent.harness.runtime.state import RunContext
    from knowledgeops_agent.sources.tools import _dynamic_fallback_allowed

    ctx_dummy = RunContext(
        run_id="r1",
        root_id="r1",
        worker_id="w1",
        jobs=services.jobs,
        knowledge=services.knowledge,
        sources=services.sources,
        gateway=services.gateway,
        resources={"browser": {"enabled": True}},
    )
    services.jobs.browser_config = Settings(_env_file=None, browser_enabled=False)
    assert _dynamic_fallback_allowed(ctx_dummy, {}, WebSearchConfigV2()) is False
    services.jobs.browser_config = Settings(_env_file=None, browser_enabled=True)
    assert _dynamic_fallback_allowed(ctx_dummy, {"knowledge_only": True}, WebSearchConfigV2()) is False


def test_bilingual_passage_locator_outline_and_offsets():
    """验证中英双语长页定位返回准确骨架 outline 与按相关性排序的 matched_passages 及偏移。"""
    doc = (
        "# 架构概览\n\n"
        "本文介绍分布式数据库的核心模块与运行机制。\n\n"
        "# 逻辑复制与故障切换\n\n"
        "PostgreSQL 17 支持在主备切换时自动同步逻辑复制槽（logical replication slot failover），"
        "避免备库提升后订阅端需要重新全量同步数据。\n\n"
        "# 并行索引构建\n\n"
        "Parallel B-Tree index builds use shared memory tuplesort workers to accelerate indexing.\n\n"
        "# 附录\n\n"
        "其他常规配置参数说明。\n"
    )
    zh = locate_passages(doc, "逻辑复制槽主备切换 failover")
    assert len(zh["outline"]) == 4
    assert zh["matched_passages"][0]["heading"] == "逻辑复制与故障切换"
    top_zh = zh["matched_passages"][0]
    assert doc[top_zh["start"] : top_zh["end"]].strip() == top_zh["text"]

    en = locate_passages(doc, "Parallel B-Tree tuplesort")
    assert en["matched_passages"][0]["heading"] == "并行索引构建"


# ---------------------------------------------------------------------------
# 5. 程序化计划门控 5 条路径 + 分层触发边界 + 重启不误杀
# ---------------------------------------------------------------------------


def test_plan_gating_all_paths_and_restart_safety(client, services, monkeypatch):
    """覆盖未确认硬拦截、confirm 批准/steer微调/fallback_light降级、skip直通、普通聊天禁升级与研发自动深搜。"""
    from knowledgeops_agent.sources import tools as source_tools

    fake_web = Mock()
    fake_web.batch_search.return_value = {
        "focus": "docs",
        "queries": ["a", "b"],
        "providers_used": ["ddgs"],
        "total_hits": 1,
        "hits": [{"title": "Doc", "url": "https://docs.python.org/", "status": "not_read"}],
    }
    monkeypatch.setattr(source_tools, "_web_service", lambda _ctx: fake_web)

    # A. 普通聊天未开 deep_search -> submit_search_plan / batch_search_web 均被确定性拦截
    conv_plain = services.jobs.create_conversation("普通聊天禁深搜")["id"]
    run_plain = services.jobs.enqueue(conv_plain, "随便聊聊", request_key="plain-no-ds")

    class PlainTryDeepSearch:
        def __init__(self):
            self.step = 0

        def bind_tools(self, tools):
            return self

        def stream(self, messages, **kwargs):
            self.step += 1
            if self.step == 1:
                yield AIMessageChunk(
                    content="",
                    tool_call_chunks=[
                        {
                            "name": "submit_search_plan",
                            "args": json.dumps({"dimensions": ["维度1"]}),
                            "id": "plain-plan-1",
                            "index": 0,
                        }
                    ],
                )
            elif self.step == 2:
                tool_msgs = [m for m in messages if isinstance(m, ToolMessage)]
                assert tool_msgs[-1].status == "error"
                yield AIMessageChunk(
                    content="",
                    tool_call_chunks=[
                        {
                            "name": "batch_search_web",
                            "args": json.dumps({"queries": ["q1", "q2"]}),
                            "id": "plain-batch-1",
                            "index": 0,
                        }
                    ],
                )
            else:
                tool_msgs = [m for m in messages if isinstance(m, ToolMessage)]
                assert tool_msgs[-1].status == "error"
                yield AIMessageChunk(content="普通聊天已回退轻回答。")

    services.gateway.client = PlainTryDeepSearch()
    services.gateway.enabled = True
    saver = InMemorySaver()
    finished = execute_run(run_plain["id"], run_plain["generation"], services=services, checkpointer=saver)
    assert finished["status"] == "completed"
    assert fake_web.batch_search.call_count == 0

    # B. 普通聊天开启 deep_search=True + confirm 模式：
    #    1) 未确认前调用 batch_search_web 和 task(deep-search-worker) 均被硬拒；
    #    2) submit_search_plan 落 waiting_input；
    #    3) 模拟服务重启 recover() 不误杀 waiting_input；
    #    4) answer(approve) 唤醒同一 Run 解锁 batch_search_web 成功执行。
    conv_confirm = services.jobs.create_conversation("确认深搜")["id"]
    run_confirm = services.jobs.enqueue(
        conv_confirm, "对比 PG 17 和 18", request_key="ds-confirm-1", deep_search=True, search_focus="docs"
    )

    class ConfirmApproveProvider:
        def __init__(self):
            self.step = 0

        def bind_tools(self, tools):
            return self

        def stream(self, messages, **kwargs):
            self.step += 1
            if self.step == 1:
                # 试图跳过计划直接调用 batch_search_web
                yield AIMessageChunk(
                    content="",
                    tool_call_chunks=[
                        {
                            "name": "batch_search_web",
                            "args": json.dumps({"queries": ["pg17", "pg18"]}),
                            "id": "early-batch",
                            "index": 0,
                        }
                    ],
                )
            elif self.step == 2:
                tool_msgs = [m for m in messages if isinstance(m, ToolMessage)]
                assert tool_msgs[-1].status == "error"
                # 试图跳过计划直接委派 deep-search-worker
                yield AIMessageChunk(
                    content="",
                    tool_call_chunks=[
                        {
                            "name": "start_async_task",
                            "args": json.dumps({"description": "查PG17", "subagent_type": "deep-search-worker"}),
                            "id": "early-sub",
                            "index": 0,
                        }
                    ],
                )
            elif self.step == 3:
                tool_msgs = [m for m in messages if isinstance(m, ToolMessage)]
                assert tool_msgs[-1].status == "error"
                yield AIMessageChunk(
                    content="## 检索计划\n1. PG17 官方变更\n2. PG18 路线图",
                    tool_call_chunks=[
                        {
                            "name": "submit_search_plan",
                            "args": json.dumps({"dimensions": ["PG17 官方变更", "PG18 路线图"], "focus": "docs"}),
                            "id": "plan-call-1",
                            "index": 0,
                        }
                    ],
                )
            elif self.step == 4:
                # 获批唤醒后正式调用 batch_search_web
                yield AIMessageChunk(
                    content="",
                    tool_call_chunks=[
                        {
                            "name": "batch_search_web",
                            "args": json.dumps({"queries": ["pg17 release", "pg18 roadmap"]}),
                            "id": "approved-batch",
                            "index": 0,
                        }
                    ],
                )
            else:
                yield AIMessageChunk(content="已完成 PG17 与 PG18 对比。")

    services.gateway.client = ConfirmApproveProvider()
    saver_confirm = InMemorySaver()
    waiting = execute_run(run_confirm["id"], run_confirm["generation"], services=services, checkpointer=saver_confirm)
    assert waiting["status"] == "waiting_input"
    questions = RunQuestions(services.jobs).list(run_confirm["id"])
    assert len(questions) == 1 and questions[0]["kind"] == "search_plan"
    assert questions[0]["status"] == "pending"

    # 模拟服务重启 recover_on_startup()：waiting_input 不被误杀为 interrupted，不自动重跑
    services.jobs.recover_on_startup()
    assert services.jobs.get_run(run_confirm["id"])["status"] == "waiting_input"

    # 点击「确认并开始搜索」唤醒同一 Run
    RunQuestions(services.jobs).answer(
        run_confirm["id"],
        questions[0]["id"],
        QuestionAnswer(expected_revision=questions[0]["revision"], kind="option", value="approve"),
    )
    queued_after = services.jobs.get_run(run_confirm["id"])
    assert queued_after["status"] == "queued"
    done = execute_run(queued_after["id"], queued_after["generation"], services=services, checkpointer=saver_confirm)
    assert done["status"] == "completed"
    assert fake_web.batch_search.call_count == 1

    # C. confirm 模式下用户在 waiting_input 直接发 steer 微调意见 -> 旧 question 标 stale，plan_state=approved_with_revision 解锁
    conv_steer = services.jobs.create_conversation("Steer微调深搜")["id"]
    run_steer = services.jobs.enqueue(
        conv_steer, "对比向量数据库", request_key="ds-steer-1", deep_search=True
    )

    class SteerPlanProvider:
        def __init__(self):
            self.step = 0
            self.saw_revision = False

        def bind_tools(self, tools):
            return self

        def stream(self, messages, **kwargs):
            self.step += 1
            if self.step == 1:
                yield AIMessageChunk(
                    content="## 计划\n1. pgvector\n2. Qdrant\n3. Milvus",
                    tool_call_chunks=[
                        {
                            "name": "submit_search_plan",
                            "args": json.dumps({"dimensions": ["pgvector", "Qdrant", "Milvus"]}),
                            "id": "steer-plan-1",
                            "index": 0,
                        }
                    ],
                )
            elif self.step == 2:
                if any("去掉 Milvus" in str(m.content) for m in messages if isinstance(m, HumanMessage)):
                    self.saw_revision = True
                yield AIMessageChunk(
                    content="",
                    tool_call_chunks=[
                        {
                            "name": "batch_search_web",
                            "args": json.dumps({"queries": ["pgvector benchmark", "qdrant benchmark"]}),
                            "id": "steer-batch-1",
                            "index": 0,
                        }
                    ],
                )
            else:
                yield AIMessageChunk(content="已按微调意见对比 pgvector 与 Qdrant。")

    steer_provider = SteerPlanProvider()
    services.gateway.client = steer_provider
    saver_steer = InMemorySaver()
    waiting_steer = execute_run(run_steer["id"], run_steer["generation"], services=services, checkpointer=saver_steer)
    assert waiting_steer["status"] == "waiting_input"
    q_steer = RunQuestions(services.jobs).list(run_steer["id"])[0]

    steer_res = steer(
        services.jobs,
        services.gateway.ledger,
        run_steer["id"],
        request_key="steer-revise-1",
        expected_generation=waiting_steer["generation"],
        content="去掉 Milvus，只重点对比 pgvector 和 Qdrant",
    )
    assert steer_res["status"] == "queued"
    with services.sessions() as session:
        assert session.get(RunQuestion, q_steer["id"]).status == "stale"

    done_steer = execute_run(run_steer["id"], steer_res["generation"], services=services, checkpointer=saver_steer)
    assert done_steer["status"] == "completed"
    assert steer_provider.saw_revision is True
    assert fake_web.batch_search.call_count == 2

    # D. confirm 模式下选择 fallback_light -> 唤醒但保持深搜锁定
    conv_fb = services.jobs.create_conversation("降级轻搜索")["id"]
    run_fb = services.jobs.enqueue(conv_fb, "查一下 Redis 7.4", request_key="ds-fb-1", deep_search=True)

    class FallbackLightProvider:
        def __init__(self):
            self.step = 0
            self.batch_denied = False

        def bind_tools(self, tools):
            return self

        def stream(self, messages, **kwargs):
            self.step += 1
            if self.step == 1:
                yield AIMessageChunk(
                    content="## 计划\n1. Redis 7.4",
                    tool_call_chunks=[
                        {
                            "name": "submit_search_plan",
                            "args": json.dumps({"dimensions": ["Redis 7.4"]}),
                            "id": "fb-plan-1",
                            "index": 0,
                        }
                    ],
                )
            elif self.step == 2:
                yield AIMessageChunk(
                    content="",
                    tool_call_chunks=[
                        {
                            "name": "batch_search_web",
                            "args": json.dumps({"queries": ["redis 7.4", "redis changelog"]}),
                            "id": "fb-batch-denied",
                            "index": 0,
                        }
                    ],
                )
            else:
                tool_msgs = [m for m in messages if isinstance(m, ToolMessage)]
                if tool_msgs and tool_msgs[-1].status == "error":
                    self.batch_denied = True
                yield AIMessageChunk(content="已按普通轻搜索完成回答。")

    fb_provider = FallbackLightProvider()
    services.gateway.client = fb_provider
    saver_fb = InMemorySaver()
    waiting_fb = execute_run(run_fb["id"], run_fb["generation"], services=services, checkpointer=saver_fb)
    assert waiting_fb["status"] == "waiting_input"
    q_fb = RunQuestions(services.jobs).list(run_fb["id"])[0]
    RunQuestions(services.jobs).answer(
        run_fb["id"],
        q_fb["id"],
        QuestionAnswer(expected_revision=q_fb["revision"], kind="option", value="fallback_light"),
    )
    queued_fb = services.jobs.get_run(run_fb["id"])
    done_fb = execute_run(queued_fb["id"], queued_fb["generation"], services=services, checkpointer=saver_fb)
    assert done_fb["status"] == "completed"
    assert fb_provider.batch_denied is True

    # E. skip 模式 -> 0 中断直接解锁；研发工作台在 allow_business_auto_deep_search=True 时无需手开开关即可深搜，关闭后被拦截
    ws_cur = client.get("/api/web-search/settings").json()
    ws_skip = client.patch(
        "/api/web-search/settings",
        json={
            "expected_revision": ws_cur["revision"],
            "plan_confirmation_mode": "skip",
            "allow_business_auto_deep_search": True,
        },
    )
    assert ws_skip.status_code == 200
    ws_skip_rev = ws_skip.json()["revision"]

    research_conv, _task = create_task(client)
    run_res_auto = services.jobs.enqueue(research_conv, "自主深挖外部标准", request_key="res-auto-ds")

    class SkipModeProvider:
        def __init__(self):
            self.step = 0

        def bind_tools(self, tools):
            return self

        def stream(self, messages, **kwargs):
            self.step += 1
            if self.step == 1:
                yield AIMessageChunk(
                    content="## 自动确认计划",
                    tool_call_chunks=[
                        {
                            "name": "submit_search_plan",
                            "args": json.dumps({"dimensions": ["外部RFC规范"]}),
                            "id": "skip-plan-1",
                            "index": 0,
                        }
                    ],
                )
            elif self.step == 2:
                yield AIMessageChunk(
                    content="",
                    tool_call_chunks=[
                        {
                            "name": "batch_search_web",
                            "args": json.dumps({"queries": ["rfc 9110", "http semantics"]}),
                            "id": "skip-batch-1",
                            "index": 0,
                        }
                    ],
                )
            else:
                yield AIMessageChunk(content="研发自主深搜零中断完成。")

    services.gateway.client = SkipModeProvider()
    done_skip = execute_run(run_res_auto["id"], run_res_auto["generation"], services=services, checkpointer=InMemorySaver())
    assert done_skip["status"] == "completed"
    assert RunQuestions(services.jobs).list(run_res_auto["id"]) == []
    assert fake_web.batch_search.call_count == 3

    # 关闭 allow_business_auto_deep_search 后，研发会话不手开 deep_search 时 submit_search_plan 被拦截
    ws_off = client.patch(
        "/api/web-search/settings",
        json={
            "expected_revision": ws_skip_rev,
            "allow_business_auto_deep_search": False,
        },
    )
    assert ws_off.status_code == 200
    run_res_blocked = services.jobs.enqueue(research_conv, "未手开深搜", request_key="res-blocked-ds")
    services.gateway.client = PlainTryDeepSearch()
    done_res_blocked = execute_run(
        run_res_blocked["id"], run_res_blocked["generation"], services=services, checkpointer=InMemorySaver()
    )
    assert done_res_blocked["status"] == "completed"
    assert fake_web.batch_search.call_count == 3


# ---------------------------------------------------------------------------
# 6. 内置只读搜索子 Agent：零用户表依赖、白名单隔离、2 并发上限、共享根预算
# ---------------------------------------------------------------------------


def test_builtin_deep_search_worker_manifest_limits_and_budget(services):
    """不依赖 SubagentDefinition 表即可冻结与委派内置搜索子 Agent，白名单无写/浏览器工具，单根限 2 并发。"""
    with services.sessions() as session:
        assert list(session.scalars(select(SubagentDefinition))) == []

    conv = services.jobs.create_conversation("内置子Agent测试")["id"]
    run = services.jobs.enqueue(conv, "多维度深搜", request_key="subagent-ds-1", deep_search=True)
    claimed = services.jobs.claim("w-sub", run_id=run["id"], generation=run["generation"])
    from knowledgeops_agent.harness.runtime.state import RunContext

    ctx = RunContext(
        run_id=claimed["id"],
        root_id=claimed["id"],
        worker_id="w-sub",
        jobs=services.jobs,
        knowledge=services.knowledge,
        sources=services.sources,
        gateway=services.gateway,
    )
    manifest = ResourceService(services.sessions).ensure(ctx)
    worker_def = next(
        (item for item in manifest["subagents"] if item["id"] == DEEP_SEARCH_BUILTIN_ID),
        None,
    )
    assert worker_def is not None
    assert worker_def["name"] == "deep-search-worker"
    assert set(worker_def["tools"]) == {"search_web", "batch_search_web", "read_web", "task_note"}
    assert not {"write_file", "edit_file", "execute", "publish_changes", "browser_navigate"} & set(worker_def["tools"])

    # 用户 SubagentDefinition 表保持为空，且 validate_binding 放行
    with services.sessions() as session:
        assert list(session.scalars(select(SubagentDefinition))) == []
    assert SubagentRegistry(services.sessions).validate_binding(worker_def)["id"] == DEEP_SEARCH_BUILTIN_ID

    # 单根最多 2 路并发，第 3 个被硬拦截
    c1 = services.jobs.start_child(claimed["id"], "维度1", operation_key="ds-c1", subagent=worker_def)
    c2 = services.jobs.start_child(claimed["id"], "维度2", operation_key="ds-c2", subagent=worker_def)
    with pytest.raises(ValueError, match="at most two"):
        services.jobs.start_child(claimed["id"], "维度3", operation_key="ds-c3", subagent=worker_def)

    # 子任务领取后扣减搜索预算直接计入根任务
    c1_live = services.jobs.claim("w-sub-c1", run_id=c1["id"], generation=c1["generation"])
    c2_live = services.jobs.claim("w-sub-c2", run_id=c2["id"], generation=c2["generation"])
    services.jobs.reserve_tool(c1_live["id"], "batch_search_web", is_search=True, search_cost=2, call_key="sub-s1")
    services.jobs.reserve_tool(c2_live["id"], "search_web", is_search=True, search_cost=1, call_key="sub-s2")
    assert services.jobs.get_run(claimed["id"])["searches"] == 3


# ---------------------------------------------------------------------------
# 7. L3 快照零污染 L1、批量幂等保留、24h 清理、410、删会话方案 B 与研发交付仅手动保留（ADR 0044）
# ---------------------------------------------------------------------------


def test_l3_snapshot_lifecycle_retain_expire_and_conversation_deletion(client, services):
    """完整闭环：1A 零污染 L1 -> 批量幂等保留+知识集+研发锚定 -> 24h 清理与活跃保护 -> 410 -> 删会话保 L1。"""
    now_box = [utcnow()]
    snap_svc = WebSnapshotService(services.sessions, now=lambda: now_box[0])

    conv_id = client.post("/api/conversations", json={"title": "L3生命周期测试"}).json()["id"]
    run_done = services.jobs.enqueue(conv_id, "查资料", request_key="l3-run-1")
    claimed = services.jobs.claim("w-l3", run_id=run_done["id"], generation=run_done["generation"])
    services.jobs.finish(claimed["id"], "w-l3", status="completed", outcome={"kind": "answered", "answer": "ok"})

    # 另建一个仍在运行中的 Run（验证 24h 清理必须跳过活跃 Run 的快照）
    run_active = services.jobs.enqueue(conv_id, "进行中任务", request_key="l3-run-active")
    services.jobs.claim("w-l3-live", run_id=run_active["id"], generation=run_active["generation"])

    # 写入 3 条 L3 快照：s1（待保留）、s2（过期清理）、s3（属于活跃 Run，过期时须受保护）
    s1 = snap_svc.save_snapshot(
        conversation_id=conv_id,
        url="https://docs.python.org/3/whatsnew/3.12.html",
        title="Python 3.12 Official Notes",
        content_text="# Python 3.12\n\nOfficial release documentation with performance benchmarks. " * 5,
        authority_tier="primary",
        content_kind="html",
        ttl_hours=24,
        root_run_id=run_done["id"],
        run_id=run_done["id"],
    )
    s2 = snap_svc.save_snapshot(
        conversation_id=conv_id,
        url="https://reddit.com/r/python/post123",
        title="Community Discussion",
        content_text="Community thread discussing various Python tips and opinions. " * 5,
        authority_tier="community",
        content_kind="html",
        ttl_hours=24,
        root_run_id=run_done["id"],
        run_id=run_done["id"],
    )
    s3 = snap_svc.save_snapshot(
        conversation_id=conv_id,
        url="https://github.com/python/cpython",
        title="CPython Repo",
        content_text="CPython source code repository overview and build instructions. " * 5,
        authority_tier="primary",
        content_kind="html",
        ttl_hours=24,
        root_run_id=run_active["id"],
        run_id=run_active["id"],
    )

    # 1A 核验：L1 sources 与 rag_index_jobs 均为 0 新增
    assert services.sources.list_sources() == []
    with services.sessions() as session:
        assert list(session.scalars(select(RagIndexJob))) == []

    # 核验 GET /api/runs/{run_id}/web-snapshots、GET /api/runs/{run_id}/summary、GET /api/web-snapshots/{id} Pydantic 键集
    list_res = client.get(f"/api/runs/{run_done['id']}/web-snapshots")
    assert list_res.status_code == 200
    list_body = list_res.json()
    assert set(list_body.keys()) == set(RunWebSnapshotsResponse.model_fields.keys())
    assert list_body["total"] == 2
    by_id = {item["id"]: item for item in list_body["items"]}
    assert by_id[s1["id"]]["recommended"] is True
    assert by_id[s2["id"]]["recommended"] is False

    summary_res = client.get(f"/api/runs/{run_done['id']}/summary")
    assert summary_res.status_code == 200
    summary_body = summary_res.json()
    assert set(summary_body.keys()) == set(RunSummaryResponse.model_fields.keys())
    assert len(summary_body["web_snapshots"]) == 2
    assert summary_body["captured_sources"] == []

    read_res = client.get(f"/api/web-snapshots/{s1['id']}")
    assert read_res.status_code == 200
    assert set(read_res.json().keys()) == set(WebSnapshotReadResponse.model_fields.keys())
    assert read_res.json()["can_retain"] is True

    # 创建知识集并开启混合+自动索引，同时创建研发任务
    collection = RagCollections(services.sessions).create("外网精选集", "测试知识集")
    with services.sessions.begin() as session:
        rag_row = session.get(RagSettings, "default")
        if rag_row is None:
            rag_row = RagSettings(id="default", hybrid_enabled=True, auto_index_enabled=True)
            session.add(rag_row)
        else:
            rag_row.hybrid_enabled = True
            rag_row.auto_index_enabled = True
    _rc, task = create_task(client)

    # 批量保留 s1 -> 入 L1、挂入知识集并入队 rag_index_jobs、锚定研发分支
    retain_res = client.post(
        "/api/web-snapshots/retain",
        json={
            "snapshot_ids": [s1["id"]],
            "collection_ids": [collection["id"]],
            "research_task_id": task["id"],
        },
    )
    assert retain_res.status_code == 200
    retain_body = retain_res.json()
    assert set(retain_body.keys()) == set(WebSnapshotRetainResponse.model_fields.keys())
    assert len(retain_body["retained"]) == 1
    assert retain_body["anchored_to_research"] is True
    promoted_source_id = retain_body["retained"][0]["source_id"]

    with services.sessions() as session:
        jobs_rows = list(session.scalars(select(RagIndexJob).where(RagIndexJob.asset_id == promoted_source_id)))
        assert len(jobs_rows) == 1
        branch = session.get(ResearchBranch, task["write_branch_id"])
        head = session.get(ResearchRevision, branch.head_revision_id)
        assert any(ref["source_id"] == promoted_source_id for ref in head.state.get("material_refs", []))

    # 重复保留完全幂等：进 already_retained，不产生重复 Source
    retain_again = client.post(
        "/api/web-snapshots/retain",
        json={"snapshot_ids": [s1["id"]]},
    )
    assert retain_again.status_code == 200
    assert len(retain_again.json()["already_retained"]) == 1
    assert len(services.sources.list_sources()) == 1

    # 推进时间超过 24 小时，执行 LifecycleMaintenance._expire_web_snapshots()
    now_box[0] = now_box[0] + timedelta(hours=25)
    maintenance = LifecycleMaintenance.from_services(services)
    maintenance.now = lambda: now_box[0]
    exp_res = maintenance._expire_web_snapshots()
    assert exp_res["expired"] >= 1
    assert exp_res["skipped_active_runs"] == 1  # s3 所属活跃 Run 受保护

    # s2 已过期未保留 -> 410 Gone 且包含原外链 meta.url
    r_410 = client.get(f"/api/web-snapshots/{s2['id']}")
    assert r_410.status_code == 410
    body_410 = r_410.json()
    assert body_410["meta"]["url"] == "https://reddit.com/r/python/post123"
    assert body_410["meta"]["snapshot_id"] == s2["id"]

    # s1 已保留 -> 即使超过 24h 仍返回 200 并提供 promoted_source_id 与正文
    r_200 = client.get(f"/api/web-snapshots/{s1['id']}")
    assert r_200.status_code == 200
    assert r_200.json()["promoted_source_id"] == promoted_source_id
    assert "Python 3.12" in r_200.json()["content"]

    # s3 仍为 active（未受 24h 误清理）
    with services.sessions() as session:
        assert session.get(WebSearchSnapshot, s3["id"]).status == "active"

    # 结束活跃 Run 后测试删会话方案 B：预览计数准确、删后清理会话临时快照，且 L1 Source 100% 保留
    services.jobs.finish(run_active["id"], "w-l3-live", status="completed", outcome={"kind": "answered", "answer": "done"})
    preview = client.get(f"/api/conversations/{conv_id}/deletion-preview").json()
    assert preview["counts"]["exclusive_temp_sources"] == 1  # 仅 s3 为 active
    del_res = client.request(
        "DELETE",
        f"/api/conversations/{conv_id}",
        json={"expected_version": preview["version"]},
    )
    assert del_res.status_code == 202
    del_job_id = del_res.json()["id"]
    for _ in range(240):
        cur_job = services.lifecycle.conversations.jobs.get(del_job_id)
        if cur_job["status"] in {"completed", "failed"}:
            break
        stepped = services.lifecycle.advance()
        if stepped is None:
            break
    final_job = services.lifecycle.conversations.jobs.get(del_job_id)
    assert final_job["status"] == "completed", f"conversation deletion did not complete: {final_job}"
    with services.sessions() as session:
        assert session.get(WebSearchSnapshot, s3["id"]) is None
        kept_src = session.get(Source, promoted_source_id)
        assert kept_src is not None and kept_src.deleted_at is None


@pytest.mark.parametrize("reference", ["explicit", "internal", "external"])
def test_research_delivery_snapshots_stay_temporary_until_manual_retention(client, services, reference):
    """C1/C2/C4：仅凭本分支快照可交付，引用不入库；过期后可验收和转知识草稿。"""
    now_box = [utcnow()]
    snap_svc = WebSnapshotService(services.sessions, now=lambda: now_box[0])

    conv_id, task = create_task(client)
    run = services.jobs.enqueue(conv_id, "执行研发调研并交付", request_key="delivery-2a-run")
    claimed = services.jobs.claim("w-deliv-2a", run_id=run["id"], generation=run["generation"])

    # 创建 2 条 L3 快照：cited（交付正文引用）与 unused（探路未引用）
    cited = snap_svc.save_snapshot(
        conversation_id=conv_id,
        url="https://www.postgresql.org/docs/17/logical-replication.html",
        title="PG 17 Logical Replication",
        content_text="PostgreSQL 17 logical replication failover documentation details. " * 6,
        authority_tier="primary",
        content_kind="html",
        ttl_hours=24,
        root_run_id=claimed["id"],
        run_id=claimed["id"],
    )
    unused = snap_svc.save_snapshot(
        conversation_id=conv_id,
        url="https://example.org/exploratory-deadend",
        title="Unused Exploratory Page",
        content_text="Exploratory web page not referenced in final delivery. " * 6,
        authority_tier="community",
        content_kind="html",
        ttl_hours=24,
        root_run_id=claimed["id"],
        run_id=claimed["id"],
    )

    # 无源材料和其他依据，分别仅用显式 ID、站内链接或外链提交。
    target = f"/api/web-snapshots/{cited['id']}"
    diagnosis = {
        "explicit": "主备切换可自动同步槽位。",
        "internal": f"依据 [PG 17 Logical Replication]({target}) 判断。",
        "external": f"依据 [PG 17 Logical Replication]({cited['url']}?utm_source=trial#slot \"文档\") 判断。",
    }[reference]
    assert services.sources.list_sources() == []
    submit_res = research_deliveries.submit(
        services.jobs,
        claimed["id"],
        "w-deliv-2a",
        "call-delivery-2a",
        {
            "title": "PostgreSQL 17 逻辑复制高可用调研报告",
            "diagnosis": diagnosis,
            "recommendations": "升级至 PG 17 并开启 sync_replication_slots。",
            "limitations": "",
            "source_version_ids": [],
            "evidence_ids": [],
            "web_snapshot_ids": [cited["id"]] if reference == "explicit" else [],
        },
    )
    assert "auto_promoted_web_sources" not in submit_res
    assert submit_res["web_snapshots"] == [{
        "snapshot_id": cited["id"], "title": cited["title"], "url": cited["url"],
        "target_url": target, "status": "active", "promoted_source_id": None, "promoted_version_id": None,
    }]
    with services.sessions() as session:
        for model in (Source, SourceVersion, SourceUse, RagIndexJob):
            assert session.scalar(select(model).limit(1)) is None
        assert session.get(WebSearchSnapshot, cited["id"]).status == "active"
        assert session.get(WebSearchSnapshot, unused["id"]).status == "active"
        branch = session.get(ResearchBranch, task["write_branch_id"])
        head = session.get(ResearchRevision, branch.head_revision_id)
        assert not head.state.get("material_refs")
        delivery = session.get(ResearchDelivery, submit_res["delivery_id"])
        assert delivery.content["web_snapshots"] == submit_res["web_snapshots"]
        assert delivery.content["auto_promoted_web_sources"] == []
        assert delivery.content["source_version_ids"] == []
        if reference == "external":
            assert delivery.content["diagnosis"] == f'依据 [PG 17 Logical Replication]({target} "文档") 判断。'
        else:
            assert delivery.content["diagnosis"] == diagnosis
    assert client.get(target).status_code == 200

    # 完成主运行推进交付进入 submitted
    services.jobs.finish(claimed["id"], "w-deliv-2a", status="completed", outcome={"kind": "answered", "answer": "done"})

    # 推进超过 24 小时：已引用和未引用的临时快照一视同仁，旧引用可回到原网页。
    now_box[0] = now_box[0] + timedelta(hours=25)
    WebSnapshotService(services.sessions, now=lambda: now_box[0]).expire_due(limit=50)
    with services.sessions() as session:
        assert session.get(WebSearchSnapshot, unused["id"]).status == "expired"
        assert session.get(WebSearchSnapshot, cited["id"]).status == "expired"
        delivery = session.get(ResearchDelivery, submit_res["delivery_id"])
        assert delivery.status == "submitted"
        task_row = session.get(ResearchBranch, delivery.branch_id)
        assert task_row is not None

    expired = client.get(target)
    assert expired.status_code == 410 and expired.json()["meta"]["url"] == cited["url"]
    # 已有过期弱引用不阻塞成果验收与转知识库草稿。
    with services.sessions() as session:
        from knowledgeops_agent.persistence.models import ResearchTask

        current_task = session.get(ResearchTask, task["id"])
        cv = current_task.control_version
        delivery = session.get(ResearchDelivery, submit_res["delivery_id"])
        src_rev = delivery.source_revision_id

    reviewed = research_deliveries.review(
        services.sessions,
        task["id"],
        submit_res["delivery_id"],
        ReviewDelivery(
            operation_id="accept-2a-1",
            expected_control_version=cv,
            source_revision_id=src_rev,
            action="accept",
            reason="外部引用已核对，验收通过",
        ),
    )
    assert reviewed["delivery"]["status"] == "accepted"

    draft_res = research_deliveries.knowledge_draft(
        services.knowledge,
        task["id"],
        submit_res["delivery_id"],
        DeliveryToKnowledgeDraft(operation_id="draft-2a-1", category="database", tags=["pg17"]),
    )
    assert draft_res["draft"]["id"]
    body = draft_res["draft"]["operations"][0]["body"]
    assert "## 外部参考网页" in body and "已固化" not in body and "已保留" not in body
    assert f"- [{cited['title']}]({target})（原链接：{cited['url']}）" in body
    assert services.sources.list_sources() == []


def test_delivery_invalid_version_has_no_uncommitted_candidates(client, services):
    """C3：校验失败不应在候选 ID 中留下事务回滚后不存在的版本。"""
    conv, task = create_task(client)
    run = services.jobs.enqueue(conv, "核查候选版本", request_key="delivery-ghost")
    claimed = services.jobs.claim("w-ghost", run_id=run["id"], generation=run["generation"])
    source = services.sources.import_text("已读", "唯一真实已读版本", conversation_id=conv)
    services.sources.read_segment(source["segments"][0]["id"], root_id=claimed["id"])
    snap = WebSnapshotService(services.sessions).save_snapshot(
        conversation_id=conv, url="https://example.org/docs", title="交付依据",
        content_text="临时网页研究材料", authority_tier="primary", content_kind="html",
    )
    with services.sessions() as session:
        old_head = session.get(ResearchBranch, task["write_branch_id"]).head_revision_id
    with pytest.raises(ValueError, match="材料主 ID") as error:
        research_deliveries.submit(services.jobs, claimed["id"], "w-ghost", "invalid-version", {
            "title": "候选校验", "diagnosis": "正文", "recommendations": "建议", "limitations": "",
            "source_version_ids": [source["id"]], "web_snapshot_ids": [snap["id"]],
        })
    assert str(error.value).endswith(f"当前分支可用的 source_version_ids：{source['version_id']}。")
    with services.sessions() as session:
        assert list(session.scalars(select(SourceVersion.id))) == [source["version_id"]]
        assert session.get(WebSearchSnapshot, snap["id"]).status == "active"
        branch = session.get(ResearchBranch, task["write_branch_id"])
        assert branch.head_revision_id == old_head and branch.pending_delivery_id is None
        assert session.scalar(select(ResearchDelivery)) is None


# ---------------------------------------------------------------------------
# Round 1 审查红→绿专项回归用例（2 P0 + 7 P1 + P2 边界）
# ---------------------------------------------------------------------------


def test_r1_p0_1_delivery_2a_rewrite_cross_branch_expired(client, services):
    """P0-1/C2：仅手动保留的永久材料可跨会话存续；跨分支、过期、已删 L1 必须拒绝。"""
    from knowledgeops_agent.persistence.models import (
        ChangeSet,
        Conversation,
        ResearchBranchConversation,
        ResearchTask,
    )

    now_box = [utcnow()]
    snap_svc = WebSnapshotService(services.sessions, now=lambda: now_box[0])

    conv_id, task = create_task(client)
    run = services.jobs.enqueue(conv_id, "执行研发调研并交付", request_key="r1-p0-1-run")
    claimed = services.jobs.claim("w-p0-1", run_id=run["id"], generation=run["generation"])

    cited = snap_svc.save_snapshot(
        conversation_id=conv_id,
        url="https://www.postgresql.org/docs/17/wal-intro.html",
        title="PG 17 WAL Intro",
        content_text="PostgreSQL 17 Write-Ahead Logging durability guarantees and checkpoints. " * 6,
        authority_tier="primary",
        content_kind="html",
        ttl_hours=24,
        root_run_id=claimed["id"],
        run_id=claimed["id"],
    )
    expired_snap = snap_svc.save_snapshot(
        conversation_id=conv_id,
        url="https://example.org/expired-doc",
        title="Expired Doc",
        content_text="Temporary content that will expire before submit. " * 5,
        authority_tier="community",
        content_kind="html",
        ttl_hours=6,
    )
    with services.sessions.begin() as session:
        exp_row = session.get(WebSearchSnapshot, expired_snap["id"])
        exp_row.status = "expired"
        exp_row.content_text = ""
        exp_row.expired_at = now_box[0]

    # 1. 过期快照必须被 submit 拒绝
    with pytest.raises(ValueError, match="过期"):
        research_deliveries.submit(
            services.jobs,
            claimed["id"],
            "w-p0-1",
            "call-p0-1-expired",
            {
                "title": "包含过期快照",
                "diagnosis": f"参考 [Expired](/api/web-snapshots/{expired_snap['id']})",
                "recommendations": "无",
                "limitations": "",
                "source_version_ids": [],
                "evidence_ids": [],
            },
        )

    # 2. 跨分支快照必须被拒绝：在另一个分支会话中写入的快照不得被当前分支交付引用
    with services.sessions.begin() as session:
        other_branch_conv = Conversation(title="另一分支会话")
        session.add(other_branch_conv)
        session.flush()
        other_conv_id = other_branch_conv.id
        from knowledgeops_agent.persistence.models import new_id

        other_branch_id = new_id()
        other_rev_id = new_id()
        other_branch = ResearchBranch(
            id=other_branch_id,
            task_id=task["id"],
            name="side-exp",
            head_revision_id=other_rev_id,
        )
        session.add(other_branch)
        session.flush()
        session.add(
            ResearchRevision(
                id=other_rev_id,
                branch_id=other_branch_id,
                number=1,
                schema_version=1,
                state={"brief": {"goal": "side"}, "material_refs": []},
                content_hash="b" * 64,
                actor="user",
                origin="fork",
                reason="side branch",
            )
        )
        session.flush()
        session.add(
            ResearchBranchConversation(
                research_task_id=task["id"],
                branch_id=other_branch_id,
                conversation_id=other_conv_id,
            )
        )
    cross_branch_snap = snap_svc.save_snapshot(
        conversation_id=other_conv_id,
        url="https://docs.python.org/3/library/asyncio.html",
        title="Cross Branch Doc",
        content_text="Cross branch content should not be reusable across research branches. " * 5,
        authority_tier="primary",
        content_kind="html",
        ttl_hours=24,
    )
    with pytest.raises(ValueError, match="不属于当前"):
        research_deliveries.submit(
            services.jobs,
            claimed["id"],
            "w-p0-1",
            "call-p0-1-cross",
            {
                "title": "跨分支串用",
                "diagnosis": f"参考 [Cross](/api/web-snapshots/{cross_branch_snap['id']})",
                "recommendations": "无",
                "limitations": "",
                "source_version_ids": [],
                "evidence_ids": [],
            },
        )

    # 已手动保留的 L1 若被删除，旧快照绝不允许借交付复活。
    dead = snap_svc.save_snapshot(
        conversation_id=conv_id, url="https://example.org/deleted", title="已删除资料",
        content_text="删除后不复活", authority_tier="primary", content_kind="html",
    )
    retained = client.post("/api/web-snapshots/retain", json={"snapshot_ids": [dead["id"]]})
    dead_source_id = retained.json()["retained"][0]["source_id"]
    with services.sessions.begin() as session:
        session.get(Source, dead_source_id).deleted_at = now_box[0]
    with pytest.raises(ValueError, match="过期"):
        research_deliveries.submit(services.jobs, claimed["id"], "w-p0-1", "dead-version", {
            "title": "旧保留", "diagnosis": "不可复活", "recommendations": "另选",
            "limitations": "", "web_snapshot_ids": [dead["id"]],
        })
    with services.sessions() as session:
        assert session.get(Source, dead_source_id).deleted_at is not None

    # 3. 唯有用户显式保留后，交付中使用固定材料预览路径，删原会话不受影响。
    retained = client.post("/api/web-snapshots/retain", json={"snapshot_ids": [cited["id"]]})
    assert retained.status_code == 200
    promoted = retained.json()["retained"][0]
    perm_link = f"/sources/{promoted['source_id']}?version={promoted['version_id']}"
    internal = f"/api/web-snapshots/{cited['id']}"
    external = f"[PG 17 WAL Intro]({cited['url']})"
    untouched = (
        f"`{external}`\n```text\n[例](/api/web-snapshots/missing)\n```\n"
        f"~~~\n{external}\n~~~\n[无关](https://example.org/unmatched)"
    )
    submit_res = research_deliveries.submit(
        services.jobs,
        claimed["id"],
        "w-p0-1",
        "call-p0-1-ok",
        {
            "title": "PG 17 WAL 调研",
            "diagnosis": f"依据 [PG 17 WAL Intro]({internal}) 分析结论。",
            "recommendations": f"详情见 {external} 配置项。",
            "limitations": untouched,
            "source_version_ids": [],
            "evidence_ids": [],
        },
    )
    assert len(submit_res["web_snapshots"]) == 1
    assert submit_res["web_snapshots"][0]["target_url"] == perm_link
    assert submit_res["web_snapshots"][0]["promoted_version_id"] == promoted["version_id"]
    with services.sessions() as session:
        deliv = session.get(ResearchDelivery, submit_res["delivery_id"])
        assert "/api/web-snapshots/" not in deliv.content["diagnosis"]
        assert "/api/web-snapshots/" not in deliv.content["recommendations"]
        assert perm_link in deliv.content["diagnosis"]
        assert perm_link in deliv.content["recommendations"]
        assert deliv.content["limitations"] == untouched

    # 完成运行、验收、转知识草稿
    services.jobs.finish(claimed["id"], "w-p0-1", status="completed", outcome={"kind": "answered", "answer": "ok"})
    with services.sessions() as session:
        t_row = session.get(ResearchTask, task["id"])
        cv = t_row.control_version
        deliv = session.get(ResearchDelivery, submit_res["delivery_id"])
        src_rev = deliv.source_revision_id
    research_deliveries.review(
        services.sessions,
        task["id"],
        submit_res["delivery_id"],
        ReviewDelivery(
            operation_id="r1-p0-1-acc",
            expected_control_version=cv,
            source_revision_id=src_rev,
            action="accept",
            reason="ok",
        ),
    )
    draft_res = research_deliveries.knowledge_draft(
        services.knowledge,
        task["id"],
        submit_res["delivery_id"],
        DeliveryToKnowledgeDraft(operation_id="r1-p0-1-draft", category="db", tags=["pg"]),
    )
    draft_id = draft_res["draft"]["id"]
    with services.sessions() as session:
        cs = session.get(ChangeSet, draft_id)
        draft_body = cs.operations[0]["body"]
        assert internal not in draft_body
        assert untouched in draft_body
        assert "已保留" in draft_body and "已固化" not in draft_body
        assert perm_link in draft_body
        assert "PG 17 WAL Intro" in draft_body

    # C4：真实历史 2A 字段可能已把诊断改成旧内容 API，仍须转成可在侧栏预览的永久链接。
    legacy = f"/api/source-versions/{promoted['version_id']}/content"
    with services.sessions.begin() as session:
        row = session.get(ResearchDelivery, submit_res["delivery_id"])
        original = row.content
        row.content = {
            **row.content, "diagnosis": f"[旧内容]({legacy})", "recommendations": f"[旧快照]({internal})",
            "web_snapshots": [],
            "auto_promoted_web_sources": [{
                "snapshot_id": cited["id"], "title": cited["title"], "url": cited["url"],
                "source_id": promoted["source_id"], "source_version_id": promoted["version_id"],
                "permanent_url": legacy, "already_promoted": False,
            }],
        }
    old_draft = research_deliveries.knowledge_draft(
        services.knowledge, task["id"], submit_res["delivery_id"],
        DeliveryToKnowledgeDraft(operation_id="pre-0044-draft", title="旧版成果", category="db", tags=["pg"]),
    )
    old_body = old_draft["draft"]["operations"][0]["body"]
    assert f"[旧内容]({perm_link})" in old_body and f"[旧快照]({perm_link})" in old_body
    assert legacy not in old_body and "已固化" in old_body

    with services.sessions.begin() as session:
        session.get(ResearchDelivery, submit_res["delivery_id"]).content = original

    # 4. 删除原研发会话 -> 永久 L1 材料、交付与知识草稿 100% 正常可读无 404 死链
    preview = client.get(f"/api/conversations/{conv_id}/deletion-preview").json()
    del_res = client.request("DELETE", f"/api/conversations/{conv_id}", json={"expected_version": preview["version"]})
    assert del_res.status_code == 202
    del_job_id = del_res.json()["id"]
    for _ in range(240):
        cur_job = services.lifecycle.conversations.jobs.get(del_job_id)
        if cur_job["status"] in {"completed", "failed"}:
            break
        if services.lifecycle.advance() is None:
            break
    assert services.lifecycle.conversations.jobs.get(del_job_id)["status"] == "completed"
    # L1 永久内容接口 200 可读
    perm_res = client.get(f"/api/source-versions/{promoted['version_id']}/content")
    assert perm_res.status_code == 200
    assert "Write-Ahead Logging" in perm_res.json()["text"]


def test_r1_p0_2_plan_gating_steer_reentry_double_submit_and_fallback_bypass(client, services, monkeypatch):
    """P0-2：steer 唤醒重入不得被 SteeringPending 截断、已批准重提不二次 interrupt、fallback_light 后禁复活与防 steer 绕过。"""
    from unittest.mock import MagicMock

    from langchain_core.messages import AIMessageChunk, ToolMessage
    from langgraph.checkpoint.memory import InMemorySaver

    from knowledgeops_agent.app.runs.guidance import request_guidance
    from knowledgeops_agent.app.runs.questions import QuestionAnswer, RunQuestions
    from knowledgeops_agent.app.runs.worker import execute_run

    fake_web = MagicMock()
    fake_web.search_config = WebSearchConfigV2()
    fake_web.snapshots = WebSnapshotService(services.sessions)
    fake_web.batch_search.return_value = {
        "focus": "docs",
        "queries": ["q1", "q2"],
        "providers_used": ["ddgs"],
        "total_hits": 1,
        "hits": [{"title": "Official", "url": "https://docs.python.org/3/", "snippet": "ok", "authority_tier": "primary"}],
    }
    monkeypatch.setattr("knowledgeops_agent.sources.tools._web_service", lambda ctx: fake_web)

    conv_id = client.post("/api/conversations", json={"title": "P0-2门控测试"}).json()["id"]

    # A. steer 唤醒重入 submit_search_plan 必须收到 approved_with_revision 正常回执（非 SteeringPending error）
    #    且在 approved_with_revision 后再次调 submit_search_plan 短路不二次 interrupt
    run_s = services.jobs.enqueue(conv_id, "深度对比队列方案", request_key="r1-p0-2-steer", deep_search=True)

    class SteerAndDoubleSubmitProvider:
        def __init__(self):
            self.step = 0
            self.reentry_tool_msg = None
            self.second_submit_tool_msg = None

        def bind_tools(self, tools):
            return self

        def stream(self, messages, **kwargs):
            self.step += 1
            if self.step == 1:
                yield AIMessageChunk(
                    content="## 初始计划",
                    tool_call_chunks=[
                        {
                            "name": "submit_search_plan",
                            "args": json.dumps({"dimensions": ["Kafka vs RabbitMQ"]}),
                            "id": "p02-plan-1",
                            "index": 0,
                        }
                    ],
                )
            elif self.step == 2:
                tool_msgs = [m for m in messages if isinstance(m, ToolMessage) and m.tool_call_id == "p02-plan-1"]
                self.reentry_tool_msg = tool_msgs[-1] if tool_msgs else None
                # 故意在已批准态再次调用 submit_search_plan，验证短路且不二次 interrupt
                yield AIMessageChunk(
                    content="",
                    tool_call_chunks=[
                        {
                            "name": "submit_search_plan",
                            "args": json.dumps({"dimensions": ["重复提交计划"]}),
                            "id": "p02-plan-dup",
                            "index": 0,
                        }
                    ],
                )
            elif self.step == 3:
                tool_msgs = [m for m in messages if isinstance(m, ToolMessage) and m.tool_call_id == "p02-plan-dup"]
                self.second_submit_tool_msg = tool_msgs[-1] if tool_msgs else None
                yield AIMessageChunk(content="微调解锁并短路二次提交成功。")

    p_steer = SteerAndDoubleSubmitProvider()
    services.gateway.client = p_steer
    services.gateway.enabled = True
    saver_s = InMemorySaver()
    waiting_s = execute_run(run_s["id"], run_s["generation"], services=services, checkpointer=saver_s)
    assert waiting_s["status"] == "waiting_input"
    assert len(RunQuestions(services.jobs).list(run_s["id"])) == 1

    queued_msg = services.jobs.enqueue(conv_id, "顺便加上延迟指标对比", request_key="r1-p0-2-steer-msg")
    request_guidance(services.jobs, queued_msg["id"], target_id=run_s["id"], target_generation=run_s["generation"])
    woken_s = services.jobs.get_run(run_s["id"])
    done_s = execute_run(woken_s["id"], woken_s["generation"], services=services, checkpointer=saver_s)
    assert done_s["status"] == "completed"
    # 关键断言 1：重入 ToolMessage 不是 SteeringPending 错误，而是 approved_with_revision 正常解锁回执
    assert p_steer.reentry_tool_msg is not None
    assert p_steer.reentry_tool_msg.status != "error"
    assert "SteeringPending" not in str(p_steer.reentry_tool_msg.content)
    assert "追加要求已改变任务" not in str(p_steer.reentry_tool_msg.content)
    assert "approved_with_revision" in str(p_steer.reentry_tool_msg.content)
    # 关键断言 2：二次 submit_search_plan 直接短路返回已批准，未创建第 2 个 RunQuestion
    assert p_steer.second_submit_tool_msg is not None
    assert p_steer.second_submit_tool_msg.status != "error"
    assert len(RunQuestions(services.jobs).list(run_s["id"])) == 1

    # B. fallback_light（downgraded_light）后：再调 submit_search_plan 必须被拒，且发 steer 无法解锁 batch_search_web
    run_fb = services.jobs.enqueue(conv_id, "查框架对比", request_key="r1-p0-2-fb", deep_search=True)

    class FallbackBypassProvider:
        def __init__(self):
            self.step = 0
            self.resubmit_error = None
            self.batch_error = None

        def bind_tools(self, tools):
            return self

        def stream(self, messages, **kwargs):
            self.step += 1
            if self.step == 1:
                yield AIMessageChunk(
                    content="## 计划",
                    tool_call_chunks=[
                        {
                            "name": "submit_search_plan",
                            "args": json.dumps({"dimensions": ["基础对比"]}),
                            "id": "p02-fb-plan-1",
                            "index": 0,
                        }
                    ],
                )
            elif self.step == 2:
                # 降级后试图再次 submit_search_plan 复活深搜
                yield AIMessageChunk(
                    content="",
                    tool_call_chunks=[
                        {
                            "name": "submit_search_plan",
                            "args": json.dumps({"dimensions": ["尝试复活"]}),
                            "id": "p02-fb-plan-2",
                            "index": 0,
                        }
                    ],
                )
            elif self.step == 3:
                tool_msgs = [m for m in messages if isinstance(m, ToolMessage) and m.tool_call_id == "p02-fb-plan-2"]
                self.resubmit_error = tool_msgs[-1] if tool_msgs else None
                # 紧接着尝试发 batch_search_web
                yield AIMessageChunk(
                    content="",
                    tool_call_chunks=[
                        {
                            "name": "batch_search_web",
                            "args": json.dumps({"queries": ["a", "b"]}),
                            "id": "p02-fb-batch",
                            "index": 0,
                        }
                    ],
                )
            else:
                tool_msgs = [m for m in messages if isinstance(m, ToolMessage) and m.tool_call_id == "p02-fb-batch"]
                self.batch_error = tool_msgs[-1] if tool_msgs else None
                yield AIMessageChunk(content="降级锁定未被绕过。")

    p_fb = FallbackBypassProvider()
    services.gateway.client = p_fb
    saver_fb = InMemorySaver()
    waiting_fb = execute_run(run_fb["id"], run_fb["generation"], services=services, checkpointer=saver_fb)
    assert waiting_fb["status"] == "waiting_input"
    q_fb = RunQuestions(services.jobs).list(run_fb["id"])[0]
    RunQuestions(services.jobs).answer(
        run_fb["id"],
        q_fb["id"],
        QuestionAnswer(expected_revision=q_fb["revision"], kind="option", value="fallback_light"),
    )
    # 即使在 downgraded_light 下收到 steer 引导或直接调用 mark_plan_revised_by_steer，也绝不允许覆写为 approved_with_revision
    from knowledgeops_agent.sources.deep_search import (
        get_deep_search_state,
        mark_plan_revised_by_steer,
    )

    with services.sessions.begin() as session:
        mark_plan_revised_by_steer(session, run_fb["id"], "企图通过 steer 覆写降级")
        after_mark = get_deep_search_state(
            session, run_fb["id"], services.jobs.get_run(run_fb["id"])["input"], WebSearchConfigV2()
        )
        assert after_mark["state"] == "downgraded_light"
    woken_fb = services.jobs.get_run(run_fb["id"])
    done_fb = execute_run(woken_fb["id"], woken_fb["generation"], services=services, checkpointer=saver_fb)
    assert done_fb["status"] == "completed"
    assert p_fb.resubmit_error is not None and p_fb.resubmit_error.status == "error"
    assert p_fb.batch_error is not None and p_fb.batch_error.status == "error"
    assert fake_web.batch_search.call_count == 0


def test_r1_p1_1_retain_research_locks_orphan_branch_and_dedup(client, services):
    """P1-1：retain 孤立 branch_id 422、pending_delivery/submitted/在途运行 409、同批双快照去重。"""
    from knowledgeops_agent.persistence.models import ResearchTask

    snap_svc = WebSnapshotService(services.sessions)
    conv_id = client.post("/api/conversations", json={"title": "P1-1保留锁测试"}).json()["id"]
    same_text = "Identical official specification text used to test batch dedup. " * 6
    s1 = snap_svc.save_snapshot(
        conversation_id=conv_id,
        url="https://docs.python.org/3/library/json.html",
        title="Python JSON Docs",
        content_text=same_text,
        authority_tier="primary",
        content_kind="html",
    )
    s2 = snap_svc.save_snapshot(
        conversation_id=conv_id,
        url="https://docs.python.org/3/library/json.html",
        title="Python JSON Docs Copy",
        content_text=same_text,
        authority_tier="primary",
        content_kind="html",
    )

    # 1. 仅传 branch_id 不传 research_task_id -> 422
    r_orphan = client.post("/api/web-snapshots/retain", json={"snapshot_ids": [s1["id"]], "branch_id": "some-branch"})
    assert r_orphan.status_code == 422

    # 创建正常研发任务
    r_conv, task = create_task(client)

    # 3. 存在在途运行 -> 409
    in_flight = services.jobs.enqueue(r_conv, "在途研发", request_key="r1-p1-1-inflight")
    r_busy = client.post(
        "/api/web-snapshots/retain",
        json={"snapshot_ids": [s1["id"]], "research_task_id": task["id"]},
    )
    assert r_busy.status_code == 409
    claimed = services.jobs.claim("w-p1-1", run_id=in_flight["id"], generation=in_flight["generation"])

    # 4. 存在 pending_delivery_id -> 409
    deliv = research_deliveries.submit(
        services.jobs,
        claimed["id"],
        "w-p1-1",
        "call-p1-1-deliv",
        {
            "title": "待收尾交付",
            "diagnosis": "测试",
            "recommendations": "测试",
            "limitations": "仅限验证锁",
            "source_version_ids": [],
            "evidence_ids": [],
        },
    )
    r_pending = client.post(
        "/api/web-snapshots/retain",
        json={"snapshot_ids": [s1["id"]], "research_task_id": task["id"]},
    )
    assert r_pending.status_code == 409

    # 5. 交付进入 submitted 待验收 -> 409
    services.jobs.finish(claimed["id"], "w-p1-1", status="completed", outcome={"kind": "answered", "answer": "ok"})
    r_submitted = client.post(
        "/api/web-snapshots/retain",
        json={"snapshot_ids": [s1["id"]], "research_task_id": task["id"]},
    )
    assert r_submitted.status_code == 409

    # 6. 退回修改（解除 submitted 锁）后，同批传入 2 条同内容/同 URL 快照 -> 锚定不产生重复 material_refs
    with services.sessions() as session:
        t_row = session.get(ResearchTask, task["id"])
        d_row = session.get(ResearchDelivery, deliv["delivery_id"])
        cv, src_rev = t_row.control_version, d_row.source_revision_id
    research_deliveries.review(
        services.sessions,
        task["id"],
        deliv["delivery_id"],
        ReviewDelivery(
            operation_id="r1-p1-1-rej",
            expected_control_version=cv,
            source_revision_id=src_rev,
            action="request_changes",
            reason="退回以便测试去重锚定",
        ),
    )
    r_ok = client.post(
        "/api/web-snapshots/retain",
        json={"snapshot_ids": [s1["id"], s2["id"]], "research_task_id": task["id"]},
    )
    assert r_ok.status_code == 200
    assert r_ok.json()["anchored_to_research"] is True
    with services.sessions() as session:
        branch = session.get(ResearchBranch, task["write_branch_id"])
        head = session.get(ResearchRevision, branch.head_revision_id)
        ver_ids = [ref["source_version_id"] for ref in head.state.get("material_refs", [])]
        assert len(ver_ids) == len(set(ver_ids))


def test_r1_p1_2_deletion_window_guard_and_deleted_l1_tombstone_no_resurrect(client, services):
    """P1-2：删会话窗口期读阻断（DEV-156）、升格即清 L3 正文、删 L1 后快照返 410 且不可复活。"""
    from knowledgeops_agent.persistence.models import Conversation

    snap_svc = WebSnapshotService(services.sessions)
    conv_id = client.post("/api/conversations", json={"title": "P1-2删除窗口测试"}).json()["id"]
    run = services.jobs.enqueue(conv_id, "读取网页", request_key="r1-p1-2-run")
    claimed = services.jobs.claim("w-p1-2", run_id=run["id"], generation=run["generation"])
    services.jobs.finish(claimed["id"], "w-p1-2", status="completed", outcome={"kind": "answered", "answer": "ok"})
    s1 = snap_svc.save_snapshot(
        conversation_id=conv_id,
        url="https://docs.python.org/3/library/pathlib.html",
        title="Pathlib Docs",
        content_text="Pathlib object-oriented filesystem paths documentation. " * 6,
        authority_tier="primary",
        content_kind="html",
        root_run_id=claimed["id"],
        run_id=claimed["id"],
    )

    # 1. 保留到 L1 -> L3 content_text 立即清空，但 read_page 仍通过 L1 正常 200 可读
    ret = client.post("/api/web-snapshots/retain", json={"snapshot_ids": [s1["id"]]})
    assert ret.status_code == 200
    src_id = ret.json()["retained"][0]["source_id"]
    with services.sessions() as session:
        assert session.get(WebSearchSnapshot, s1["id"]).content_text == ""
    read_ok = client.get(f"/api/web-snapshots/{s1['id']}")
    assert read_ok.status_code == 200
    assert "filesystem paths" in read_ok.json()["content"]

    # 2. 软删除 L1 Source -> 原快照 read 返 410 Gone，且再次 retain 严禁复活
    with services.sessions.begin() as session:
        session.get(Source, src_id).deleted_at = utcnow()
    read_410 = client.get(f"/api/web-snapshots/{s1['id']}")
    assert read_410.status_code == 410
    assert read_410.json()["meta"]["url"] == "https://docs.python.org/3/library/pathlib.html"
    retain_resurrect = client.post("/api/web-snapshots/retain", json={"snapshot_ids": [s1["id"]]})
    assert retain_resurrect.status_code == 200
    assert retain_resurrect.json()["retained"] == []
    assert retain_resurrect.json()["already_retained"] == []
    assert len(retain_resurrect.json()["failed"]) == 1

    # 3. 会话处于 deleting 窗口期 -> 快照预览与运行快照列表均被拦截（DEV-156）
    s2 = snap_svc.save_snapshot(
        conversation_id=conv_id,
        url="https://docs.python.org/3/library/re.html",
        title="Regex Docs",
        content_text="Regular expression operations in Python standard library. " * 6,
        authority_tier="primary",
        content_kind="html",
        root_run_id=claimed["id"],
        run_id=claimed["id"],
    )
    with services.sessions.begin() as session:
        session.get(Conversation, conv_id).deletion_state = "deleting"
    assert client.get(f"/api/web-snapshots/{s2['id']}").status_code == 404
    assert client.get(f"/api/runs/{claimed['id']}/web-snapshots").status_code == 404


def test_r1_p1_3_expiry_paused_waiting_approval_protection_and_no_hol_starvation(client, services):
    """P1-3：paused 与 interrupted(waiting_approval) 超 24h 受保护且读写一致，105 条队头活跃快照不饿死后续清理。"""
    now_box = [utcnow()]
    snap_svc = WebSnapshotService(services.sessions, now=lambda: now_box[0])
    conv_id = client.post("/api/conversations", json={"title": "P1-3清理测试"}).json()["id"]

    # 1. 先创建并完成 r_done，再入队 paused 与 waiting_approval（同会话串行领取规则）
    r_done = services.jobs.enqueue(conv_id, "已完成任务", request_key="r1-p1-3-done")
    claimed_done = services.jobs.claim("w-p1-3", run_id=r_done["id"], generation=r_done["generation"])
    services.jobs.finish(claimed_done["id"], "w-p1-3", status="completed", outcome={"kind": "answered", "answer": "ok"})
    r_paused = services.jobs.enqueue(conv_id, "暂停任务", request_key="r1-p1-3-paused")
    r_wait_app = services.jobs.enqueue(conv_id, "等待审批任务", request_key="r1-p1-3-waitapp")
    with services.sessions.begin() as session:
        row_p = session.get(Run, r_paused["id"])
        row_p.status = "paused"
        row_w = session.get(Run, r_wait_app["id"])
        row_w.status = "interrupted"
        row_w.outcome = {"kind": "waiting_approval"}

    s_paused = snap_svc.save_snapshot(
        conversation_id=conv_id,
        url="https://docs.python.org/3/paused",
        title="Paused Snap",
        content_text="Content owned by paused run must stay readable after 24h. " * 4,
        authority_tier="primary",
        content_kind="html",
        ttl_hours=24,
        root_run_id=r_paused["id"],
        run_id=r_paused["id"],
    )
    s_wait_app = snap_svc.save_snapshot(
        conversation_id=conv_id,
        url="https://docs.python.org/3/waitapp",
        title="Wait Approval Snap",
        content_text="Content owned by waiting_approval run must stay readable after 24h. " * 4,
        authority_tier="primary",
        content_kind="html",
        ttl_hours=24,
        root_run_id=r_wait_app["id"],
        run_id=r_wait_app["id"],
    )

    # 2. 在队头写入 105 条更早过期的活跃 Run 快照，再写 3 条较晚过期的已完成 Run 快照
    import hashlib

    base_old = now_box[0] - timedelta(hours=40)
    with services.sessions.begin() as session:
        for i in range(105):
            url_i = f"https://docs.python.org/3/active/{i}"
            session.add(
                WebSearchSnapshot(
                    conversation_id=conv_id,
                    root_run_id=r_paused["id"],
                    run_id=r_paused["id"],
                    canonical_url=url_i,
                    canonical_url_sha256=hashlib.sha256(url_i.encode("utf-8")).hexdigest(),
                    url=url_i,
                    title=f"Active {i}",
                    domain="docs.python.org",
                    authority_tier="primary",
                    content_kind="html",
                    excerpt="active",
                    content_text="active content " * 5,
                    char_count=75,
                    content_sha256="a" * 64,
                    status="active",
                    expires_at=base_old + timedelta(seconds=i),
                    created_at=base_old,
                )
            )
    done_snaps = []
    for i in range(3):
        done_snaps.append(
            snap_svc.save_snapshot(
                conversation_id=conv_id,
                url=f"https://example.org/done/{i}",
                title=f"Done {i}",
                content_text="Completed run temporary snapshot should be expired cleanly. " * 4,
                authority_tier="community",
                content_kind="html",
                ttl_hours=6,
                root_run_id=r_done["id"],
                run_id=r_done["id"],
            )
        )

    # 推进时间超过 24h 后调用 expire_due(limit=20)
    now_box[0] = now_box[0] + timedelta(hours=26)
    res = snap_svc.expire_due(limit=20)
    assert res["expired"] == 3  # 排在 105 条活跃快照之后的 3 条已完成快照未被队头饿死
    with services.sessions() as session:
        assert session.get(WebSearchSnapshot, s_paused["id"]).status == "active"
        assert session.get(WebSearchSnapshot, s_wait_app["id"]).status == "active"
        for ds in done_snaps:
            assert session.get(WebSearchSnapshot, ds["id"]).status == "expired"

    # 活跃/等待 Run 的超 24h 快照读写口径一致：read_page 依然返回 200
    assert snap_svc.read_page(s_paused["id"])["status"] == "active"
    assert snap_svc.read_page(s_wait_app["id"])["status"] == "active"


def test_r1_p1_4_offline_kill_switch_worker_material_and_dynamic_fallback(services):
    """P1-4：WEB_SEARCH_EXTERNAL_ENABLED=false 必须阻断 worker.execute_material(type='web') 与 fetch_dynamic_page_atomic。"""
    from knowledgeops_agent.app.runs.worker import execute_material

    services.settings.web_search_external_enabled = False
    conv = services.jobs.create_conversation("P1-4离线总闸")["id"]
    mat_run = services.jobs.enqueue_material(
        {"type": "web", "url": "https://example.com/public-doc", "conversation_id": conv},
        request_key="r1-p1-4-mat",
    )
    claimed = services.jobs.claim("w-p1-4", run_id=mat_run["id"], generation=mat_run["generation"])
    with pytest.raises(ExternalSearchDisabled):
        execute_material(services, claimed, "w-p1-4")

    # 动态页无头降级即使 browser_enabled=True，在 web_search_external_enabled=False 时也必须硬拒绝
    offline_settings = Settings(
        database_url="postgresql+psycopg://u:p@localhost:5432/db",
        accounting_database_url="postgresql+psycopg://u:p@localhost:5432/acc",
        model_calls_enabled=False,
        browser_enabled=True,
        web_search_external_enabled=False,
    )
    with pytest.raises(ExternalSearchDisabled):
        fetch_dynamic_page_atomic(
            "https://example.com/spa",
            sessions=services.sessions,
            settings=offline_settings,
        )


def test_r1_p1_5_builtin_deep_search_worker_no_mcp_inheritance(services):
    """P1-5：内置只读搜索子 Agent 严禁继承根任务的只读 MCP 工具。"""
    from dataclasses import replace

    from langgraph.checkpoint.memory import InMemorySaver
    from test_mcp_session_business import register

    from knowledgeops_agent.harness.runtime.agent import build_agent
    from knowledgeops_agent.harness.runtime.resources import prepare_resources
    from knowledgeops_agent.harness.runtime.state import RunContext
    from knowledgeops_agent.harness.subagents.registry import (
        deep_search_builtin_definition,
        role_inherits_mcp,
    )

    # 1. 静态契约：role_inherits_mcp 必须为 False
    assert role_inherits_mcp(deep_search_builtin_definition()) is False

    # 2. 真实装配：在库内注册已启用只读 MCP 后构建内置子 Agent 图
    conv = services.jobs.create_conversation("P1-5子Agent隔离")["id"]
    root_run = services.jobs.enqueue(conv, "深度检索", request_key="r1-p1-5-root", deep_search=True)
    root_claimed = services.jobs.claim("w-p1-5", run_id=root_run["id"], generation=root_run["generation"])
    root_ctx = RunContext(
        run_id=root_claimed["id"],
        root_id=root_claimed["id"],
        worker_id="w-p1-5",
        jobs=services.jobs,
        knowledge=services.knowledge,
        sources=services.sources,
        gateway=services.gateway,
    )
    from knowledgeops_agent.harness.tools.catalog import mcp_tool_name
    from knowledgeops_agent.harness.tools.policy import ToolPolicyService

    # 启用 builtin:task_note 以验证全部 4 个内置白名单工具装配且严格不含任何 MCP 工具
    pol = ToolPolicyService(services.sessions)
    pol.update(expected_revision=pol.get()["revision"], enabled={"builtin:task_note": True})
    binding = register(root_ctx)
    prepare_resources(root_ctx)
    ds_role = next(item for item in root_ctx.resources["subagents"] if item["id"] == DEEP_SEARCH_BUILTIN_ID)

    child = services.jobs.start_child(
        root_claimed["id"],
        "只读搜索测试维度",
        operation_key="r1-p1-5-child",
        subagent=ds_role,
    )
    services.jobs.claim("w-p1-5-c", run_id=child["id"], generation=child["generation"])
    child_ctx = replace(root_ctx, run_id=child["id"], worker_id="w-p1-5-c")
    graph = build_agent(child_ctx, checkpointer=InMemorySaver())
    actual_tools = set(graph.nodes["tools"].bound.tools_by_name)
    assert actual_tools == {"search_web", "batch_search_web", "read_web", "task_note"}
    assert mcp_tool_name(binding["id"], "counter") not in actual_tools


def test_r1_p1_6_dynamic_fallback_running_loop_pre_reserve_and_mode_guards(services):
    """P1-6：运行中 event loop 下降级不报 RuntimeError、超时/短文本失败同样扣次、knowledge_only/review_only 禁降级。"""
    import asyncio
    from contextlib import asynccontextmanager

    from knowledgeops_agent.harness.runtime.state import RunContext
    from knowledgeops_agent.sources.deep_search import get_deep_search_state
    from knowledgeops_agent.sources.tools import _dynamic_fallback_allowed, read_web

    enabled_settings = Settings(
        database_url="postgresql+psycopg://u:p@localhost:5432/db",
        accounting_database_url="postgresql+psycopg://u:p@localhost:5432/acc",
        model_calls_enabled=False,
        browser_enabled=True,
        web_search_external_enabled=True,
    )

    @asynccontextmanager
    async def fake_connector(settings, mode, tmpdir, policy):
        assert mode == "launch"

        class _Adapter:
            async def call(self, name, args):
                return {}

            async def page(self, max_chars):
                return {
                    "url": "https://spa.example.com/app",
                    "title": "Async Loop SPA",
                    "text": "Rendered safely inside a running asyncio event loop! " * 6,
                }

        yield _Adapter()

    # 1. 在运行中 asyncio event loop 内调用同步 fetch_dynamic_page_atomic 不报 RuntimeError
    async def _invoke_in_running_loop():
        return fetch_dynamic_page_atomic(
            "https://spa.example.com/app",
            sessions=services.sessions,
            settings=enabled_settings,
            connector=fake_connector,
        )

    with pytest.MonkeyPatch.context() as mp:
        mp.setattr(
            "knowledgeops_agent.harness.browser.policy.BrowserPolicy.check",
            lambda self, u: u,
        )
        rendered = asyncio.run(_invoke_in_running_loop())
        assert "Rendered safely" in rendered["text"]

    # 2. 超时/短文本失败同样预占扣次，达到 dynamic_fallback_max_pages=1 后不再发起第 2 次降级
    conv = services.jobs.create_conversation("P1-6扣次测试")["id"]
    run = services.jobs.enqueue(conv, "动态降级扣次", request_key="r1-p1-6-run", deep_search=True)
    claimed = services.jobs.claim("w-p1-6", run_id=run["id"], generation=run["generation"])
    cfg = WebSearchConfigV2(dynamic_fallback_enabled=True, dynamic_fallback_max_pages=1)

    short_html = b"<html><body><div id='root'></div></body></html>"
    transport = httpx.MockTransport(
        lambda req: httpx.Response(200, headers={"content-type": "text/html"}, content=short_html)
    )
    fallback_calls = {"count": 0}

    def failing_fallback(target_url: str) -> dict:
        fallback_calls["count"] += 1
        raise TimeoutError("simulated timeout")

    reader = PublicWebReader(resolver=lambda h, p: ["93.184.216.34"], transport=transport, external_enabled=True)
    web_svc = WebResearchService(
        services.sources,
        reader=reader,
        search_config=cfg,
        snapshots=WebSnapshotService(services.sessions),
        dynamic_fetcher=failing_fallback,
    )
    ctx = RunContext(
        run_id=claimed["id"],
        root_id=claimed["id"],
        worker_id="w-p1-6",
        jobs=services.jobs,
        knowledge=services.knowledge,
        sources=services.sources,
        gateway=services.gateway,
        resources={"web_search": cfg.model_dump(mode="json"), "browser": {"enabled": True}},
    )
    services.jobs.browser_config = enabled_settings

    # 校验 knowledge_only 与 review_only 均禁用降级
    assert _dynamic_fallback_allowed(ctx, {"knowledge_only": True}, cfg) is False
    assert _dynamic_fallback_allowed(ctx, {"knowledge_only": False, "research": {"review_only": True}}, cfg) is False

    class _FakeRuntime:
        context = ctx
        tool_call_id = "tc-p1-6"

    with pytest.MonkeyPatch.context() as mp:
        mp.setattr("knowledgeops_agent.sources.tools._web_service", lambda c: web_svc)
        # 第 1 次：触发降级且超时 -> 抛出提取不足 ValueError，但计数已原子预占为 1
        with pytest.raises(ValueError, match="enough readable"):
            read_web.func(url="https://spa.example.com/fail1", runtime=_FakeRuntime())
        assert fallback_calls["count"] == 1
        with services.sessions() as session:
            ds = get_deep_search_state(session, claimed["id"], claimed["input"], cfg)
            assert ds["dynamic_fallback_pages"] == 1
        # 第 2 次：已达上限 1 -> 不再调用 failing_fallback
        with pytest.raises(ValueError, match="enough readable"):
            read_web.func(url="https://spa.example.com/fail2", runtime=_FakeRuntime())
        assert fallback_calls["count"] == 1


def test_r1_p1_7_online_pdf_corrupt_encrypted_truncated_and_ssrf_redirect():
    """P1-7：损坏 PDF 受控 ValueError、AES 加密 PDF 温和提示、超 40 页截断、PDF 跳转内网 IP 被 SSRF 拦下。"""
    import io

    from pypdf import PdfReader

    from knowledgeops_agent.sources.web import extract_pdf_text_in_memory

    # 1. 损坏 PDF（含 reader.is_encrypted / len(reader.pages) 抛异常的场景）-> 受控 ValueError
    with pytest.raises(ValueError):
        extract_pdf_text_in_memory(b"%PDF-1.4\n%%corrupted binary payload without xref or trailer\n")

    class _ExplodingPagesReader:
        @property
        def is_encrypted(self):
            raise RuntimeError("broken encrypt dict")

    with pytest.MonkeyPatch.context() as mp:
        mp.setattr("knowledgeops_agent.sources.web.PdfReader", lambda *a, **kw: _ExplodingPagesReader())
        with pytest.raises(ValueError, match="online PDF"):
            extract_pdf_text_in_memory(b"%PDF-1.4\n1 0 obj\nendobj\n")

    # 2. AES 加密 PDF -> 返回 scanned_pdf_unsupported 结构化提示而不崩
    writer = PdfWriter()
    writer.add_blank_page(width=612, height=792)
    writer.encrypt(user_password="secret-password", algorithm="AES-256")
    enc_buf = io.BytesIO()
    writer.write(enc_buf)
    body, meta = extract_pdf_text_in_memory(enc_buf.getvalue())
    assert body == ""
    assert meta["status"] == "scanned_pdf_unsupported"

    # 3. 45 页 PDF（传入 max_pages=40） -> 正确截断到前 40 页并标记 truncated_pages=True
    long_pdf = _build_minimal_pdf_bytes(["Line " + ("X" * 90) for _ in range(3)])
    base_reader = PdfReader(io.BytesIO(long_pdf))
    w45 = PdfWriter()
    for _ in range(45):
        w45.add_page(base_reader.pages[0])
    buf45 = io.BytesIO()
    w45.write(buf45)
    body45, meta45 = extract_pdf_text_in_memory(buf45.getvalue(), max_pages=40)
    assert meta45["status"] == "ok"
    assert meta45["total_pages"] == 45
    assert meta45["pages_read"] == 40
    assert meta45["truncated_pages"] is True
    assert "前 40 页" in body45

    # 4. PDF URL 重定向至内网 IP -> SSRF 硬阻断
    def redirect_to_loopback(request: httpx.Request) -> httpx.Response:
        return httpx.Response(302, headers={"location": "http://127.0.0.1/internal.pdf"})

    ssrf_reader = PublicWebReader(
        resolver=lambda host, port: ["127.0.0.1"] if host == "127.0.0.1" else ["93.184.216.34"],
        transport=httpx.MockTransport(redirect_to_loopback),
        external_enabled=True,
    )
    with pytest.raises(ValueError):
        ssrf_reader.fetch("https://docs.example.com/paper.pdf")


def test_r1_p2_bundle_edge_cases(client, services):
    """P2 综合回归：超长 URL 哈希索引、IPv4/畸形域名 422、子 Run 计数一致、passages 边界、2MiB 上限、multicast、SearXNG 校验与保留角色名、预算与 review_only。"""
    from knowledgeops_agent.app.runs.outputs import output_counts
    from knowledgeops_agent.core.config import create_gateway
    from knowledgeops_agent.harness.subagents.registry import SubagentRegistry
    from knowledgeops_agent.sources.deep_search import resolve_deep_search_eligibility
    from knowledgeops_agent.sources.passages import locate_passages, split_passages
    from knowledgeops_agent.sources.ranking import is_blocked_domain

    # P2-1: 超长 URL (>3000 字节) 写入与缓存复用不触发 PG B-tree 索引长度报错
    conv_id = client.post("/api/conversations", json={"title": "P2边界测试"}).json()["id"]
    long_url = "https://docs.python.org/3/search?" + "&".join(f"k{i}={'v'*40}" for i in range(80))
    assert len(long_url.encode("utf-8")) > 3000
    snap_svc = WebSnapshotService(services.sessions)
    long_snap = snap_svc.save_snapshot(
        conversation_id=conv_id,
        url=long_url,
        title="Long URL Page",
        content_text="Content fetched from a very long canonical URL without btree index blowup. " * 4,
        authority_tier="primary",
        content_kind="html",
    )
    cached_long = snap_svc.get_cached(conv_id, long_snap["canonical_url"])
    assert cached_long is not None and cached_long["id"] == long_snap["id"]

    # P2-2: 畸形 URL（如非法 IPv6 端口）与纯 IPv4 伪装域名均返 422（非 409）
    rev = client.get("/api/web-search/settings").json()["revision"]
    assert (
        client.patch("/api/web-search/settings", json={"expected_revision": rev, "blocked_domains": ["1.2.3.4"]}).status_code
        == 422
    )
    assert (
        client.patch(
            "/api/web-search/settings", json={"expected_revision": rev, "blocked_domains": ["http://[::1"]}
        ).status_code
        == 422
    )

    # P2-4: 子 Run 的 list_for_run 与 task_details 仅返回该子 Run 自身快照，与 output_counts 一致
    root_run = services.jobs.enqueue(conv_id, "父任务", request_key="r1-p2-parent", deep_search=True)
    root_c = services.jobs.claim("w-p2-p", run_id=root_run["id"], generation=root_run["generation"])
    child_run = services.jobs.start_child(root_c["id"], "子任务", operation_key="r1-p2-child")
    snap_svc.save_snapshot(
        conversation_id=conv_id,
        url="https://docs.python.org/3/root-only",
        title="Root Snap",
        content_text="Root only page content. " * 6,
        authority_tier="primary",
        content_kind="html",
        root_run_id=root_c["id"],
        run_id=root_c["id"],
    )
    snap_svc.save_snapshot(
        conversation_id=conv_id,
        url="https://docs.python.org/3/child-only",
        title="Child Snap",
        content_text="Child only page content. " * 6,
        authority_tier="primary",
        content_kind="html",
        root_run_id=root_c["id"],
        run_id=child_run["id"],
    )
    child_list = client.get(f"/api/runs/{child_run['id']}/web-snapshots").json()
    child_summary = client.get(f"/api/runs/{child_run['id']}/summary").json()
    with services.sessions() as session:
        counts = output_counts(session, [session.get(Run, root_c["id"]), session.get(Run, child_run["id"])])
    assert counts[root_c["id"]]["web_snapshots"] == 2
    assert counts[child_run["id"]]["web_snapshots"] == 1
    assert child_list["total"] == 1
    assert len(child_summary["web_snapshots"]) == 1

    # P2-6: passages 边界（空文本、超长单段 >1500 字硬切、max_total_chars 截断同步 end、单字查询兜底）
    assert locate_passages("", "任意")["matched_passages"] == []
    huge_line = ("A" * 4000) + "\n\n" + ("B" * 300)
    chunks = split_passages(huge_line, max_chunk_chars=1500)
    assert all(len(c["text"]) <= 1500 for c in chunks)
    trunc_res = locate_passages("# Title\n\n" + ("word " * 1000), "word", top_k=2, max_total_chars=300)
    for mp_item in trunc_res["matched_passages"]:
        assert mp_item["end"] - mp_item["start"] >= len(mp_item["text"])
        assert mp_item["end"] <= mp_item["start"] + len(mp_item["text"]) + 20
    single_char = locate_passages("# 指标\n\n本系统吞吐量达到 10 万 QPS。\n\n# 其他\n\n无关段落。", "万")
    assert single_char["matched_passages"][0]["score"] > 0

    # P2-7: Provider 流式 2 MiB 上限防 OOM
    oversized = b"x" * (2 * 1024 * 1024 + 1024)
    big_transport = httpx.MockTransport(lambda req: httpx.Response(200, content=oversized))
    with pytest.raises(ValueError):
        ArxivProvider(transport=big_transport).search("test", count=3)

    # P2-8: is_blocked_domain 剥离裸主机端口 + multicast IP 拦截
    assert is_blocked_domain("csdn.net:443", ["csdn.net"]) is True
    multicast_reader = PublicWebReader(
        resolver=lambda h, p: ["224.0.0.1"],
        transport=httpx.MockTransport(lambda req: httpx.Response(200, text="hi")),
        external_enabled=True,
    )
    with pytest.raises(ValueError):
        multicast_reader.fetch("https://multicast.example.com/")

    # P2-9: SearXNG 拒绝 ?query 与 #fragment，并把 unquote(password) 注入脱敏
    with pytest.raises(ValueError):
        Settings(
            database_url="postgresql+psycopg://u:p@localhost:5432/db",
            accounting_database_url="postgresql+psycopg://u:p@localhost:5432/acc",
            model_calls_enabled=False,
            searxng_base_url="https://searx.local/search?q=1",
        )
    with pytest.raises(ValueError):
        Settings(
            database_url="postgresql+psycopg://u:p@localhost:5432/db",
            accounting_database_url="postgresql+psycopg://u:p@localhost:5432/acc",
            model_calls_enabled=False,
            searxng_base_url="https://searx.local/#frag",
        )
    sx_settings = Settings(
        database_url=services.settings.database_url,
        accounting_database_url=services.settings.accounting_database_url,
        model_calls_enabled=False,
        searxng_base_url="https://user:p%40ss%2Fword@searx.local",
    )
    gw = create_gateway(sx_settings)
    assert "p@ss/word" not in gw._redact("error with p@ss/word leaked")

    # P2-10: SubagentRegistry.create 禁止占用保留内置名 deep-search-worker
    with pytest.raises(ValueError, match="内置"):
        SubagentRegistry(services.sessions).create(
            name="deep-search-worker",
            display_name="假冒搜索子助手",
            description="尝试覆盖内置名",
            system_prompt="test",
            tools=["search_web"],
        )

    # P2-11: 非 DDGS 路由传 time_range 不误报 DDGS 校验错误
    gh_transport = httpx.MockTransport(
        lambda req: httpx.Response(
            200,
            json={"items": [{"full_name": "org/repo", "html_url": "https://github.com/org/repo", "description": "ok"}]},
        )
    )
    non_ddgs_cfg = WebSearchConfigV2(ddgs_enabled=False, github_enabled=True, arxiv_enabled=False, openalex_enabled=False)
    gh_svc = WebResearchService(
        services.sources,
        search_config=non_ddgs_cfg,
        transports={"github": gh_transport},
    )
    gh_hits = gh_svc.search("fastapi", focus="code", time_range="week")
    assert len(gh_hits) == 1

    # P2-12: deep_search=True 自定义 budgets.searches=15 / 80 不被 40 覆盖，且 review_only=True 拦截深搜
    r_low = client.post(
        f"/api/conversations/{conv_id}/messages",
        json={"content": "自定义低预算", "request_key": "r1-p2-low", "deep_search": True, "budgets": {"searches": 15}},
    )
    assert r_low.status_code == 202
    assert r_low.json()["budgets"]["searches"] == 15
    r_high = client.post(
        f"/api/conversations/{conv_id}/messages",
        json={"content": "自定义高预算", "request_key": "r1-p2-high", "deep_search": True, "budgets": {"searches": 80}},
    )
    assert r_high.status_code == 202
    assert r_high.json()["budgets"]["searches"] == 80
    allowed_ro, state_ro = resolve_deep_search_eligibility(
        {"deep_search": True, "knowledge_only": False, "research": {"review_only": True}},
        WebSearchConfigV2(),
    )
    assert allowed_ro is False and state_ro == "not_needed"


def test_exec36_r1_p1_1_inline_triple_backticks_do_not_bypass_validation_or_blank_excerpt(client, services):
    """EXEC-36 R1 P1-1：行首行内三反引号（info string 含反引号）不是围栏，不得吞噬后文绕过快照校验或截空摘要。"""
    from knowledgeops_agent.persistence.models import (
        Conversation,
        ResearchBranchConversation,
        new_id,
    )

    now_box = [utcnow()]
    snap_svc = WebSnapshotService(services.sessions, now=lambda: now_box[0])
    conv_id, task = create_task(client)
    run = services.jobs.enqueue(conv_id, "执行研发交付围栏校验", request_key="exec36-p1-1-run")
    claimed = services.jobs.claim("w-e36-p1-1", run_id=run["id"], generation=run["generation"])

    # 构造过期快照与跨分支快照
    expired_snap = snap_svc.save_snapshot(
        conversation_id=conv_id,
        url="https://example.org/e36-expired",
        title="Expired Snap",
        content_text="Temporary expired page content for fence bypass check. " * 4,
        authority_tier="community",
        content_kind="html",
    )
    with services.sessions.begin() as session:
        exp_row = session.get(WebSearchSnapshot, expired_snap["id"])
        exp_row.status = "expired"
        exp_row.content_text = ""
        exp_row.expired_at = now_box[0]

    with services.sessions.begin() as session:
        other_conv = Conversation(title="P1-1另一分支会话")
        session.add(other_conv)
        session.flush()
        other_branch_id, other_rev_id = new_id(), new_id()
        session.add(ResearchBranch(id=other_branch_id, task_id=task["id"], name="side-p1-1", head_revision_id=other_rev_id))
        session.flush()
        session.add(
            ResearchRevision(
                id=other_rev_id, branch_id=other_branch_id, number=1, schema_version=1,
                state={"brief": {"goal": "side"}, "material_refs": []}, content_hash="c" * 64,
                actor="user", origin="fork", reason="side",
            )
        )
        session.flush()
        session.add(ResearchBranchConversation(research_task_id=task["id"], branch_id=other_branch_id, conversation_id=other_conv.id))
        other_conv_id = other_conv.id
    cross_snap = snap_svc.save_snapshot(
        conversation_id=other_conv_id,
        url="https://example.org/e36-cross",
        title="Cross Branch Snap",
        content_text="Cross branch content must not bypass validation via inline triple backticks. " * 4,
        authority_tier="primary",
        content_kind="html",
    )

    # 行首行内三反引号后的过期/跨分支快照必须被拦截（即使填写了局限说明也不得绕过）
    with pytest.raises(ValueError, match="过期"):
        research_deliveries.submit(
            services.jobs, claimed["id"], "w-e36-p1-1", "e36-p1-1-exp",
            {
                "title": "行首行内三反引号过期校验",
                "diagnosis": f"```foo``` 是命令，参考 [Expired](/api/web-snapshots/{expired_snap['id']})",
                "recommendations": "无", "limitations": "已有局限说明", "source_version_ids": [], "evidence_ids": [],
            },
        )
    with pytest.raises(ValueError, match="不属于当前"):
        research_deliveries.submit(
            services.jobs, claimed["id"], "w-e36-p1-1", "e36-p1-1-cross",
            {
                "title": "行首行内三反引号跨分支校验",
                "diagnosis": f"```foo``` 是命令，参考 [Cross](/api/web-snapshots/{cross_snap['id']})",
                "recommendations": "无", "limitations": "已有局限说明", "source_version_ids": [], "evidence_ids": [],
            },
        )

    # _chat_excerpt 不得把行首行内三反引号当成未闭合围栏而截空成 "…"
    sample = "```foo``` 是命令，参考 [文档](https://example.com) 的详细说明。"
    excerpt = research_deliveries._chat_excerpt(sample, 1200)
    assert excerpt == sample and excerpt != "…"


def test_exec36_r1_p1_2_stray_backticks_across_paragraphs_do_not_mask_links(client, services):
    """EXEC-36 R1 P1-2：跨空行的孤立反引号不得遮蔽中间段落的跨分支快照或合法外链改写。"""
    from knowledgeops_agent.persistence.models import (
        Conversation,
        ResearchBranchConversation,
        new_id,
    )

    snap_svc = WebSnapshotService(services.sessions)
    conv_id, task = create_task(client)
    run = services.jobs.enqueue(conv_id, "执行跨段孤立反引号测试", request_key="exec36-p1-2-run")
    claimed = services.jobs.claim("w-e36-p1-2", run_id=run["id"], generation=run["generation"])

    valid_snap = snap_svc.save_snapshot(
        conversation_id=conv_id,
        url="https://docs.python.org/3/library/itertools.html",
        title="Itertools Docs",
        content_text="Functions creating iterators for efficient looping. " * 6,
        authority_tier="primary",
        content_kind="html",
        root_run_id=claimed["id"],
        run_id=claimed["id"],
    )
    with services.sessions.begin() as session:
        other_conv = Conversation(title="P1-2另一分支会话")
        session.add(other_conv)
        session.flush()
        other_branch_id, other_rev_id = new_id(), new_id()
        session.add(ResearchBranch(id=other_branch_id, task_id=task["id"], name="side-p1-2", head_revision_id=other_rev_id))
        session.flush()
        session.add(
            ResearchRevision(
                id=other_rev_id, branch_id=other_branch_id, number=1, schema_version=1,
                state={"brief": {"goal": "side"}, "material_refs": []}, content_hash="d" * 64,
                actor="user", origin="fork", reason="side",
            )
        )
        session.flush()
        session.add(ResearchBranchConversation(research_task_id=task["id"], branch_id=other_branch_id, conversation_id=other_conv.id))
        other_conv_id = other_conv.id
    cross_snap = snap_svc.save_snapshot(
        conversation_id=other_conv_id,
        url="https://docs.python.org/3/library/functools.html",
        title="Functools Docs",
        content_text="Higher-order functions and operations on callable objects. " * 6,
        authority_tier="primary",
        content_kind="html",
    )

    # 1. 跨空行孤立反引号夹着跨分支快照 -> 必须拦截（即使填写了局限说明也不得绕过）
    with pytest.raises(ValueError, match="不属于当前"):
        research_deliveries.submit(
            services.jobs, claimed["id"], "w-e36-p1-2", "e36-p1-2-cross",
            {
                "title": "跨段反引号跨分支校验",
                "diagnosis": f"首段误留孤立反引号 `\n\n中间段引用 [Cross](/api/web-snapshots/{cross_snap['id']})\n\n尾段再出现反引号 `",
                "recommendations": "无", "limitations": "已有局限说明", "source_version_ids": [], "evidence_ids": [],
            },
        )

    # 2. 跨空行孤立反引号夹着合法外链 -> 必须正常改写为站内快照链接
    res = research_deliveries.submit(
        services.jobs, claimed["id"], "w-e36-p1-2", "e36-p1-2-ok",
        {
            "title": "跨段反引号合法外链改写",
            "diagnosis": f"首段孤立反引号 `\n\n请参考 [Itertools]({valid_snap['url']})\n\n尾段孤立反引号 `",
            "recommendations": "保持段落边界校验。",
            "limitations": "", "source_version_ids": [], "evidence_ids": [],
        },
    )
    with services.sessions() as session:
        deliv = session.get(ResearchDelivery, res["delivery_id"])
        assert f"[Itertools](/api/web-snapshots/{valid_snap['id']})" in deliv.content["diagnosis"]


def test_exec36_r1_p2_2_retained_snapshot_query_fragment_and_bare_path_rewrite(client, services):
    """EXEC-36 R1 P2-2：已手动保留快照带 ?query/#fragment 的 Markdown 链接与正文裸路径均改写为永久 L1 链接。"""
    snap_svc = WebSnapshotService(services.sessions)
    conv_id, _ = create_task(client)
    run = services.jobs.enqueue(conv_id, "执行已保留快照多形态改写", request_key="exec36-p2-2-run")
    claimed = services.jobs.claim("w-e36-p2-2", run_id=run["id"], generation=run["generation"])

    snap = snap_svc.save_snapshot(
        conversation_id=conv_id,
        url="https://docs.python.org/3/library/collections.html",
        title="Collections Docs",
        content_text="Container datatypes providing alternatives to Python general purpose built-in containers. " * 6,
        authority_tier="primary",
        content_kind="html",
        root_run_id=claimed["id"],
        run_id=claimed["id"],
    )
    retained = client.post("/api/web-snapshots/retain", json={"snapshot_ids": [snap["id"]]}).json()["retained"][0]
    perm_link = f"/sources/{retained['source_id']}?version={retained['version_id']}"
    code_sample = f"`/api/web-snapshots/{snap['id']}`"

    res = research_deliveries.submit(
        services.jobs, claimed["id"], "w-e36-p2-2", "e36-p2-2-ok",
        {
            "title": "多形态已保留链接改写",
            "diagnosis": (
                f"见 [Collections](/api/web-snapshots/{snap['id']}?start=0#sec-1) "
                f"以及直接粘贴的 /api/web-snapshots/{snap['id']}。"
            ),
            "recommendations": f"带参裸路径 /api/web-snapshots/{snap['id']}?start=10，示例 {code_sample} 保持原样。",
            "limitations": "", "source_version_ids": [], "evidence_ids": [],
        },
    )
    with services.sessions() as session:
        deliv = session.get(ResearchDelivery, res["delivery_id"])
        assert f"[Collections]({perm_link})" in deliv.content["diagnosis"]
        assert f"直接粘贴的 {perm_link}。" in deliv.content["diagnosis"]
        assert "/api/web-snapshots/" not in deliv.content["diagnosis"]
        assert f"带参裸路径 {perm_link}，示例 {code_sample} 保持原样。" == deliv.content["recommendations"]


def test_exec36_r1_p2_3_knowledge_draft_upgrades_post_submit_retained_snapshots(client, services):
    """EXEC-36 R1 P2-3：提交时为 active、提交后手动保留的快照转知识草稿时同步升级为永久链接；已过期或已删 L1 静默沿用冻结元数据。"""
    from knowledgeops_agent.persistence.models import ChangeSet, ResearchTask

    now_box = [utcnow()]
    snap_svc = WebSnapshotService(services.sessions, now=lambda: now_box[0])
    conv_id, task = create_task(client)
    run = services.jobs.enqueue(conv_id, "执行交付后保留再转草稿", request_key="exec36-p2-3-run")
    claimed = services.jobs.claim("w-e36-p2-3", run_id=run["id"], generation=run["generation"])

    snap_later_retained = snap_svc.save_snapshot(
        conversation_id=conv_id,
        url="https://docs.python.org/3/library/sqlite3.html",
        title="SQLite3 Docs",
        content_text="DB-API 2.0 interface for SQLite databases in Python standard library. " * 6,
        authority_tier="primary",
        content_kind="html",
        root_run_id=claimed["id"],
        run_id=claimed["id"],
    )
    snap_later_expired = snap_svc.save_snapshot(
        conversation_id=conv_id,
        url="https://example.org/ephemeral-note",
        title="Ephemeral Note",
        content_text="Temporary web note that expires before drafting knowledge. " * 6,
        authority_tier="community",
        content_kind="html",
        root_run_id=claimed["id"],
        run_id=claimed["id"],
    )
    snap_retained_then_deleted = snap_svc.save_snapshot(
        conversation_id=conv_id,
        url="https://example.org/deleted-after-retain",
        title="Deleted Retained Note",
        content_text="Web note retained then soft-deleted before drafting knowledge. " * 6,
        authority_tier="community",
        content_kind="html",
        root_run_id=claimed["id"],
        run_id=claimed["id"],
    )

    submit_res = research_deliveries.submit(
        services.jobs, claimed["id"], "w-e36-p2-3", "e36-p2-3-submit",
        {
            "title": "交付后保留同步测试",
            "diagnosis": (
                f"依据 [SQLite3](/api/web-snapshots/{snap_later_retained['id']}?start=0) "
                f"与裸路径 /api/web-snapshots/{snap_later_retained['id']}。"
            ),
            "recommendations": (
                f"另见 [Ephemeral](/api/web-snapshots/{snap_later_expired['id']}) "
                f"和 [Deleted](/api/web-snapshots/{snap_retained_then_deleted['id']})。"
            ),
            "limitations": "", "source_version_ids": [], "evidence_ids": [],
        },
    )
    services.jobs.finish(claimed["id"], "w-e36-p2-3", status="completed", outcome={"kind": "answered", "answer": "ok"})
    with services.sessions() as session:
        t_row = session.get(ResearchTask, task["id"])
        d_row = session.get(ResearchDelivery, submit_res["delivery_id"])
        cv, src_rev = t_row.control_version, d_row.source_revision_id
    research_deliveries.review(
        services.sessions, task["id"], submit_res["delivery_id"],
        ReviewDelivery(
            operation_id="e36-p2-3-acc", expected_control_version=cv, source_revision_id=src_rev,
            action="accept", reason="验收通过",
        ),
    )

    # 验收之后：手动保留第 1 条与第 3 条，软删第 3 条 L1，并将第 2 条标过期
    ret_ok = client.post("/api/web-snapshots/retain", json={"snapshot_ids": [snap_later_retained["id"]]}).json()["retained"][0]
    perm_link = f"/sources/{ret_ok['source_id']}?version={ret_ok['version_id']}"
    ret_del = client.post("/api/web-snapshots/retain", json={"snapshot_ids": [snap_retained_then_deleted["id"]]}).json()["retained"][0]
    with services.sessions.begin() as session:
        session.get(Source, ret_del["source_id"]).deleted_at = now_box[0]
        exp_row = session.get(WebSearchSnapshot, snap_later_expired["id"])
        exp_row.status = "expired"
        exp_row.content_text = ""
        exp_row.expired_at = now_box[0]

    # 转知识草稿：不阻塞，第 1 条正文与参考列表同步升级为永久链接并标已保留，第 2/3 条沿用冻结快照链接
    draft_res = research_deliveries.knowledge_draft(
        services.knowledge, task["id"], submit_res["delivery_id"],
        DeliveryToKnowledgeDraft(operation_id="e36-p2-3-draft", category="db", tags=["sqlite"]),
    )
    with services.sessions() as session:
        draft_body = session.get(ChangeSet, draft_res["draft"]["id"]).operations[0]["body"]
        assert f"[SQLite3]({perm_link})" in draft_body
        assert f"裸路径 {perm_link}。" in draft_body
        assert f"/api/web-snapshots/{snap_later_retained['id']}" not in draft_body
        assert f"[SQLite3 Docs]({perm_link})（原链接：{snap_later_retained['url']}）（已保留）" in draft_body
        assert f"[Ephemeral Note](/api/web-snapshots/{snap_later_expired['id']})（原链接：{snap_later_expired['url']}）\n" in draft_body or (
            f"[Ephemeral Note](/api/web-snapshots/{snap_later_expired['id']})（原链接：{snap_later_expired['url']}）" in draft_body
            and f"[Ephemeral Note](/api/web-snapshots/{snap_later_expired['id']})（原链接：{snap_later_expired['url']}）（已保留）" not in draft_body
        )
        assert f"[Deleted Retained Note](/api/web-snapshots/{snap_retained_then_deleted['id']})（原链接：{snap_retained_then_deleted['url']}）" in draft_body
        assert f"/sources/{ret_del['source_id']}" not in draft_body


def test_classify_authority_extended_official_ai_domains_and_community_guard():
    """扩展的一线官方 AI/工程域名与 platform.* 子域归为 primary，且社区站不被 platform.* 误升。"""
    for url in (
        "https://claude.com/docs/overview",
        "https://platform.claude.com/docs/en/home",
        "https://manus.im/blog/context-engineering",
        "https://deepseek.com/news",
        "https://api-docs.deepseek.com/guides/reasoning_model",
        "https://vllm.ai/blog/v1",
        "https://sgl-project.github.io/backend/attention_backend.html",
        "https://langchain-ai.github.io/langgraph/",
        "https://platform.example-vendor.com/reference",
    ):
        assert classify_authority(url) == "primary", f"expected primary for {url}"

    for community_url in (
        "https://platform.reddit.com/r/MachineLearning",
        "https://platform.medium.com/some-post",
        "https://platform.zhihu.com/question/1",
        "https://platform.stackoverflow.com/questions/1",
        "https://platform.juejin.cn/post/1",
    ):
        assert classify_authority(community_url) == "community", f"community must not upgrade: {community_url}"


def test_search_plan_question_context_surfaces_dimensions_and_preserves_gaps(services):
    """search_plan interrupt 载荷将待确认检索维度拼入 context（保结构兼容、保留缺口且不超 2000 字）。"""
    conv = services.jobs.create_conversation("深搜计划摘要展示")["id"]
    run = services.jobs.enqueue(
        conv, "调研 PG17 与 DeepSeek 缓存机制", request_key="ds-plan-ctx-1", deep_search=True
    )

    class PlanContextProvider:
        def bind_tools(self, tools):
            return self

        def stream(self, messages, **kwargs):
            yield AIMessageChunk(
                content="## 检索计划\n准备按两个维度并发检索。",
                tool_call_chunks=[
                    {
                        "name": "submit_search_plan",
                        "args": json.dumps(
                            {
                                "dimensions": [
                                    "Claude Prompt Caching 官方文档与 TTL 规则",
                                    "DeepSeek Context Caching 计费与命中策略",
                                ],
                                "focus": "docs",
                                "time_range": "year",
                                "internal_gaps": "本地材料缺少 2026 年新版缓存失效边界说明。",
                            }
                        ),
                        "id": "plan-ctx-call-1",
                        "index": 0,
                    }
                ],
            )

    services.gateway.client = PlanContextProvider()
    services.gateway.enabled = True
    waiting = execute_run(run["id"], run["generation"], services=services, checkpointer=InMemorySaver())
    assert waiting["status"] == "waiting_input"
    [question] = RunQuestions(services.jobs).list(run["id"])
    assert question["kind"] == "search_plan"
    req = question["request"]
    assert req["dimensions"] == [
        "Claude Prompt Caching 官方文档与 TTL 规则",
        "DeepSeek Context Caching 计费与命中策略",
    ]
    assert req["time_range"] == "year"
    ctx = req["context"]
    assert "1. Claude Prompt Caching 官方文档与 TTL 规则" in ctx
    assert "2. DeepSeek Context Caching 计费与命中策略" in ctx
    assert "本地材料缺少 2026 年新版缓存失效边界说明。" in ctx
    assert len(ctx) <= 2000

    # 空 internal_gaps 与超长内容同样保持要点清晰且不超过 2000 字符上限
    conv2 = services.jobs.create_conversation("深搜计划空缺口与超长裁剪")["id"]
    run2 = services.jobs.enqueue(conv2, "极长检索维度测试", request_key="ds-plan-ctx-2", deep_search=True)

    class LongPlanProvider:
        def bind_tools(self, tools):
            return self

        def stream(self, messages, **kwargs):
            yield AIMessageChunk(
                content="",
                tool_call_chunks=[
                    {
                        "name": "submit_search_plan",
                        "args": json.dumps(
                            {
                                "dimensions": [f"维度{i}-" + ("长" * 280) for i in range(1, 7)],
                                "focus": "general",
                                "internal_gaps": "缺口说明-" + ("补" * 1900),
                            }
                        ),
                        "id": "plan-ctx-call-2",
                        "index": 0,
                    }
                ],
            )

    services.gateway.client = LongPlanProvider()
    waiting2 = execute_run(run2["id"], run2["generation"], services=services, checkpointer=InMemorySaver())
    assert waiting2["status"] == "waiting_input"
    [q2] = RunQuestions(services.jobs).list(run2["id"])
    assert "1. 维度1-" in q2["request"]["context"]
    assert len(q2["request"]["context"]) <= 2000

    # 空 internal_gaps 仍直接展示计划检索要点，且不渲染多余的「补充说明」标题
    conv3 = services.jobs.create_conversation("深搜计划空缺口展示")["id"]
    run3 = services.jobs.enqueue(conv3, "仅维度计划测试", request_key="ds-plan-ctx-3", deep_search=True)

    class EmptyGapPlanProvider:
        def bind_tools(self, tools):
            return self

        def stream(self, messages, **kwargs):
            yield AIMessageChunk(
                content="",
                tool_call_chunks=[
                    {
                        "name": "submit_search_plan",
                        "args": json.dumps({"dimensions": ["对比 vLLM 与 SGLang 调度机制"], "focus": "code"}),
                        "id": "plan-ctx-call-3",
                        "index": 0,
                    }
                ],
            )

    services.gateway.client = EmptyGapPlanProvider()
    waiting3 = execute_run(run3["id"], run3["generation"], services=services, checkpointer=InMemorySaver())
    assert waiting3["status"] == "waiting_input"
    [q3] = RunQuestions(services.jobs).list(run3["id"])
    assert "1. 对比 vLLM 与 SGLang 调度机制" in q3["request"]["context"]
    assert "补充说明" not in q3["request"]["context"]


def test_legacy_pending_search_plan_reentry_preserves_raw_gaps_and_blocks_drift(services):
    """升级前落库的旧 pending search_plan（context 仅存 raw_gaps）同 tool_call_id 重入兼容，改实质字段仍报错。"""
    from types import SimpleNamespace

    from knowledgeops_agent.harness.runtime.state import RunContext
    from knowledgeops_agent.sources.tools import submit_search_plan

    conv = services.jobs.create_conversation("旧版深搜计划重入兼容")["id"]
    run = services.jobs.enqueue(
        conv,
        "恢复升级前待确认的深度搜索计划",
        request_key="ds-legacy-reentry-1",
        deep_search=True,
        search_focus="docs",
    )
    raw_gaps = "本地知识库尚缺 2026 年官方文档对比与基准数据。"
    dimensions = ["PG17 官方变更说明", "PG18 路线图与社区提案"]
    legacy_tool_call_id = "legacy-plan-call-1"
    default_cfg = WebSearchConfigV2()

    # 预置真实升级前旧格式 RunQuestion：context 仅为原始 internal_gaps，无新版「计划检索要点：」拼接
    with services.sessions.begin() as session:
        legacy_row = RunQuestion(
            root_id=run["id"],
            run_id=run["id"],
            tool_call_id=legacy_tool_call_id,
            round=0,
            kind="search_plan",
            status="pending",
            authority_epoch=0,
            request={
                "question": "请确认上方深度搜索计划，或直接在聊天输入框发送微调意见。",
                "options": ["approve", "fallback_light"],
                "context": raw_gaps,
                "plan_id": "legacy-plan-id-001",
                "dimensions": dimensions,
                "focus": "docs",
                "time_range": "year",
                "max_read_pages": default_cfg.max_read_pages,
                "ttl_hours": default_cfg.snapshot_ttl_hours,
            },
        )
        session.add(legacy_row)
        session.flush()
        legacy_question_id = legacy_row.id

    # 1. 同一 tool_call_id + 相同参数重入 submit_search_plan -> 通过 RunQuestions.ensure() 并不抛 ValueError，保留原 raw_gaps
    class LegacyReentryProvider:
        def bind_tools(self, tools):
            return self

        def stream(self, messages, **kwargs):
            yield AIMessageChunk(
                content="",
                tool_call_chunks=[
                    {
                        "name": "submit_search_plan",
                        "args": json.dumps(
                            {
                                "dimensions": dimensions,
                                "focus": "docs",
                                "time_range": "year",
                                "internal_gaps": raw_gaps,
                            }
                        ),
                        "id": legacy_tool_call_id,
                        "index": 0,
                    }
                ],
            )

    services.gateway.client = LegacyReentryProvider()
    services.gateway.enabled = True
    waiting = execute_run(run["id"], run["generation"], services=services, checkpointer=InMemorySaver())
    assert waiting["status"] == "waiting_input"
    questions = RunQuestions(services.jobs).list(run["id"])
    assert len(questions) == 1
    assert questions[0]["id"] == legacy_question_id
    assert questions[0]["status"] == "pending"
    assert questions[0]["request"]["context"] == raw_gaps
    assert "计划检索要点：" not in questions[0]["request"]["context"]

    # 2. 同一 tool_call_id 重入但篡改实质字段（dimensions / focus / internal_gaps）仍被 RunQuestions.ensure() 拦截
    conv_drift = services.jobs.create_conversation("旧版深搜计划漂移拦截")["id"]
    run_drift = services.jobs.enqueue(
        conv_drift,
        "验证旧格式重入篡改字段报错",
        request_key="ds-legacy-reentry-drift",
        deep_search=True,
        search_focus="docs",
    )
    claimed = services.jobs.claim("w-legacy-drift", run_id=run_drift["id"], generation=run_drift["generation"])
    ctx = RunContext(
        run_id=claimed["id"],
        root_id=claimed["id"],
        worker_id="w-legacy-drift",
        jobs=services.jobs,
        knowledge=services.knowledge,
        sources=services.sources,
        gateway=services.gateway,
    )
    ctx.resources = ResourceService(services.sessions).ensure(ctx)
    with services.sessions.begin() as session:
        session.add(
            RunQuestion(
                root_id=claimed["id"],
                run_id=claimed["id"],
                tool_call_id=legacy_tool_call_id,
                round=0,
                kind="search_plan",
                status="pending",
                authority_epoch=0,
                request={
                    "question": "请确认上方深度搜索计划，或直接在聊天输入框发送微调意见。",
                    "options": ["approve", "fallback_light"],
                    "context": raw_gaps,
                    "plan_id": "legacy-plan-id-002",
                    "dimensions": dimensions,
                    "focus": "docs",
                    "time_range": "year",
                    "max_read_pages": default_cfg.max_read_pages,
                    "ttl_hours": default_cfg.snapshot_ttl_hours,
                },
            )
        )

    runtime = SimpleNamespace(context=ctx, tool_call_id=legacy_tool_call_id)
    with pytest.raises(ValueError, match="原问题身份不能替换为另一份内容"):
        submit_search_plan.func(
            dimensions=["篡改后的检索维度"],
            runtime=runtime,
            focus="docs",
            time_range="year",
            internal_gaps=raw_gaps,
        )
    with pytest.raises(ValueError, match="原问题身份不能替换为另一份内容"):
        submit_search_plan.func(
            dimensions=dimensions,
            runtime=runtime,
            focus="academic",
            time_range="year",
            internal_gaps=raw_gaps,
        )
    with pytest.raises(ValueError, match="原问题身份不能替换为另一份内容"):
        submit_search_plan.func(
            dimensions=dimensions,
            runtime=runtime,
            focus="docs",
            time_range="year",
            internal_gaps="篡改后的缺口说明",
        )
