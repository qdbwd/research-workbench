"""新增在线搜索全局配置表 web_search_settings 与 L3 临时网页快照表 web_search_snapshots。"""

from __future__ import annotations

import json
import re
from pathlib import Path

import sqlalchemy as sa
import yaml
from alembic import op
from sqlalchemy.dialects import postgresql

revision = "0070"
down_revision = "0069"
branch_labels = None
depends_on = None

DEFAULT_DDGS_BACKENDS = ["brave", "duckduckgo", "startpage", "yahoo"]
DEFAULT_PROVIDER_PRIORITY = ["tavily", "brave_api", "searxng", "ddgs"]
DEFAULT_PREFERRED_DOMAINS = [
    "arxiv.org",
    "openalex.org",
    "github.com",
    "rfc-editor.org",
    "w3.org",
    "ietf.org",
    "docs.python.org",
    "developer.mozilla.org",
    "postgresql.org",
    "kubernetes.io",
    "docs.docker.com",
    "react.dev",
    "nodejs.org",
    "rust-lang.org",
    "go.dev",
    "pytorch.org",
    "huggingface.co",
    "langchain.com",
    "fastapi.tiangolo.com",
    "sqlalchemy.org",
]
DEFAULT_BLOCKED_DOMAINS = [
    "csdn.net",
    "jb51.net",
    "51cto.com",
    "w3cschool.cn",
    "runoob.com",
    "jianshu.com",
    "baike.baidu.com",
    "wenku.baidu.com",
    "jingyan.baidu.com",
    "sohu.com",
    "163.com",
    "sina.com.cn",
    "chegg.com",
    "coursehero.com",
    "pinterest.com",
    "quora.com",
    "geeksforgeeks.org",
]
_VALID_DDGS_BACKENDS = {
    "brave",
    "duckduckgo",
    "google",
    "grokipedia",
    "mojeek",
    "startpage",
    "wikipedia",
    "yahoo",
    "auto",
    "all",
}


def _load_initial_yaml_defaults() -> dict:
    """若项目根 config/web-search.yaml 存在且合法，承接其基础参数；否则回退默认值。"""
    defaults = {
        "ddgs_backends": list(DEFAULT_DDGS_BACKENDS),
        "region": "auto",
        "safesearch": "moderate",
        "max_results": 6,
        "timeout_seconds": 15,
    }
    candidates = [
        Path(__file__).resolve().parents[2] / "config" / "web-search.yaml",
        Path("/workspace/config/web-search.yaml"),
    ]
    yaml_path = next((path for path in candidates if path.is_file()), None)
    if yaml_path is None:
        return defaults
    try:
        raw = yaml.safe_load(yaml_path.read_text(encoding="utf-8"))
    except (OSError, UnicodeDecodeError, yaml.YAMLError):
        return defaults
    if not isinstance(raw, dict):
        return defaults
    backend = raw.get("backend")
    if isinstance(backend, str):
        parts = [item.strip().lower() for item in backend.split(",") if item.strip()]
    elif isinstance(backend, list):
        parts = [str(item).strip().lower() for item in backend if isinstance(item, str) and item.strip()]
    else:
        parts = []
    if parts and all(part in _VALID_DDGS_BACKENDS for part in parts):
        if len(parts) == 1 or not ({"auto", "all"} & set(parts)):
            defaults["ddgs_backends"] = list(dict.fromkeys(parts))
    region = raw.get("region")
    if isinstance(region, str):
        cleaned_region = region.strip().lower()
        if cleaned_region == "auto" or re.fullmatch(r"[a-z]{2,3}-[a-z]{2,3}", cleaned_region):
            defaults["region"] = cleaned_region
    safesearch = raw.get("safesearch")
    if safesearch in {"on", "moderate", "off"}:
        defaults["safesearch"] = safesearch
    max_results = raw.get("max_results")
    if type(max_results) is int and 1 <= max_results <= 10:
        defaults["max_results"] = max_results
    timeout_seconds = raw.get("timeout_seconds")
    if type(timeout_seconds) is int and 5 <= timeout_seconds <= 30:
        defaults["timeout_seconds"] = timeout_seconds
    return defaults


def upgrade():
    op.create_table(
        "web_search_settings",
        sa.Column("id", sa.String(32), primary_key=True, server_default="default"),
        sa.Column("revision", sa.Integer(), nullable=False, server_default="1"),
        sa.Column("ddgs_enabled", sa.Boolean(), nullable=False, server_default=sa.true()),
        sa.Column(
            "ddgs_backends",
            postgresql.JSONB(astext_type=sa.Text()),
            nullable=False,
            server_default=sa.text(f"'{json.dumps(DEFAULT_DDGS_BACKENDS)}'::jsonb"),
        ),
        sa.Column("region", sa.String(16), nullable=False, server_default="auto"),
        sa.Column("safesearch", sa.String(16), nullable=False, server_default="moderate"),
        sa.Column("arxiv_enabled", sa.Boolean(), nullable=False, server_default=sa.true()),
        sa.Column("openalex_enabled", sa.Boolean(), nullable=False, server_default=sa.true()),
        sa.Column("github_enabled", sa.Boolean(), nullable=False, server_default=sa.true()),
        sa.Column("searxng_enabled", sa.Boolean(), nullable=False, server_default=sa.false()),
        sa.Column("tavily_enabled", sa.Boolean(), nullable=False, server_default=sa.false()),
        sa.Column("brave_api_enabled", sa.Boolean(), nullable=False, server_default=sa.false()),
        sa.Column(
            "provider_priority",
            postgresql.JSONB(astext_type=sa.Text()),
            nullable=False,
            server_default=sa.text(f"'{json.dumps(DEFAULT_PROVIDER_PRIORITY)}'::jsonb"),
        ),
        sa.Column("default_focus", sa.String(16), nullable=False, server_default="general"),
        sa.Column(
            "preferred_domains",
            postgresql.JSONB(astext_type=sa.Text()),
            nullable=False,
            server_default=sa.text(f"'{json.dumps(DEFAULT_PREFERRED_DOMAINS)}'::jsonb"),
        ),
        sa.Column(
            "blocked_domains",
            postgresql.JSONB(astext_type=sa.Text()),
            nullable=False,
            server_default=sa.text(f"'{json.dumps(DEFAULT_BLOCKED_DOMAINS)}'::jsonb"),
        ),
        sa.Column("pdf_read_enabled", sa.Boolean(), nullable=False, server_default=sa.true()),
        sa.Column("pdf_max_bytes", sa.Integer(), nullable=False, server_default="5242880"),
        sa.Column("pdf_max_pages", sa.Integer(), nullable=False, server_default="40"),
        sa.Column("dynamic_fallback_enabled", sa.Boolean(), nullable=False, server_default=sa.true()),
        sa.Column("dynamic_fallback_max_pages", sa.Integer(), nullable=False, server_default="3"),
        sa.Column("plan_confirmation_mode", sa.String(16), nullable=False, server_default="confirm"),
        sa.Column("allow_business_auto_deep_search", sa.Boolean(), nullable=False, server_default=sa.true()),
        sa.Column("max_read_pages", sa.Integer(), nullable=False, server_default="12"),
        sa.Column("max_reflection_rounds", sa.Integer(), nullable=False, server_default="2"),
        sa.Column("subagent_fanout_enabled", sa.Boolean(), nullable=False, server_default=sa.true()),
        sa.Column("snapshot_ttl_hours", sa.Integer(), nullable=False, server_default="24"),
        sa.Column("max_results", sa.Integer(), nullable=False, server_default="6"),
        sa.Column("timeout_seconds", sa.Integer(), nullable=False, server_default="15"),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
        sa.CheckConstraint("id = 'default'", name="ck_web_search_settings_singleton"),
        sa.CheckConstraint("revision >= 1", name="ck_web_search_settings_revision"),
        sa.CheckConstraint("safesearch IN ('on', 'moderate', 'off')", name="ck_web_search_settings_safesearch"),
        sa.CheckConstraint("default_focus IN ('general', 'docs', 'academic', 'code')", name="ck_web_search_settings_focus"),
        sa.CheckConstraint("plan_confirmation_mode IN ('confirm', 'skip')", name="ck_web_search_settings_plan_mode"),
        sa.CheckConstraint("pdf_max_bytes BETWEEN 262144 AND 20971520", name="ck_web_search_settings_pdf_max_bytes"),
        sa.CheckConstraint("pdf_max_pages BETWEEN 1 AND 200", name="ck_web_search_settings_pdf_max_pages"),
        sa.CheckConstraint("dynamic_fallback_max_pages BETWEEN 0 AND 10", name="ck_web_search_settings_fallback_pages"),
        sa.CheckConstraint("max_read_pages BETWEEN 4 AND 30", name="ck_web_search_settings_max_read_pages"),
        sa.CheckConstraint("max_reflection_rounds BETWEEN 0 AND 3", name="ck_web_search_settings_reflection"),
        sa.CheckConstraint("snapshot_ttl_hours BETWEEN 6 AND 72", name="ck_web_search_settings_ttl_hours"),
        sa.CheckConstraint("max_results BETWEEN 1 AND 10", name="ck_web_search_settings_max_results"),
        sa.CheckConstraint("timeout_seconds BETWEEN 5 AND 30", name="ck_web_search_settings_timeout"),
    )

    initial = _load_initial_yaml_defaults()
    bind = op.get_bind()
    bind.execute(
        sa.text(
            """
            INSERT INTO web_search_settings (
                id, ddgs_backends, region, safesearch, max_results, timeout_seconds,
                provider_priority, preferred_domains, blocked_domains
            ) VALUES (
                'default',
                CAST(:ddgs_backends AS jsonb),
                :region,
                :safesearch,
                :max_results,
                :timeout_seconds,
                CAST(:provider_priority AS jsonb),
                CAST(:preferred_domains AS jsonb),
                CAST(:blocked_domains AS jsonb)
            )
            ON CONFLICT (id) DO NOTHING
            """
        ),
        {
            "ddgs_backends": json.dumps(initial["ddgs_backends"]),
            "region": initial["region"],
            "safesearch": initial["safesearch"],
            "max_results": initial["max_results"],
            "timeout_seconds": initial["timeout_seconds"],
            "provider_priority": json.dumps(DEFAULT_PROVIDER_PRIORITY),
            "preferred_domains": json.dumps(DEFAULT_PREFERRED_DOMAINS),
            "blocked_domains": json.dumps(DEFAULT_BLOCKED_DOMAINS),
        },
    )

    op.create_table(
        "web_search_snapshots",
        sa.Column("id", sa.String(64), primary_key=True),
        sa.Column(
            "conversation_id",
            sa.String(64),
            sa.ForeignKey("conversations.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column("root_run_id", sa.String(64), nullable=True),
        sa.Column("run_id", sa.String(64), nullable=True),
        sa.Column("canonical_url", sa.Text(), nullable=False),
        sa.Column("canonical_url_sha256", sa.String(64), nullable=False),
        sa.Column("url", sa.Text(), nullable=False),
        sa.Column("title", sa.String(500), nullable=False),
        sa.Column("domain", sa.String(255), nullable=False),
        sa.Column("authority_tier", sa.String(16), nullable=False),
        sa.Column("content_kind", sa.String(16), nullable=False),
        sa.Column("excerpt", sa.Text(), nullable=False, server_default=""),
        sa.Column("content_text", sa.Text(), nullable=False, server_default=""),
        sa.Column("char_count", sa.Integer(), nullable=False, server_default="0"),
        sa.Column("content_sha256", sa.String(64), nullable=False),
        sa.Column("status", sa.String(16), nullable=False, server_default="active"),
        sa.Column(
            "promoted_source_id",
            sa.String(64),
            sa.ForeignKey("sources.id", ondelete="SET NULL"),
            nullable=True,
        ),
        sa.Column(
            "promoted_version_id",
            sa.String(64),
            sa.ForeignKey("source_versions.id", ondelete="SET NULL"),
            nullable=True,
        ),
        sa.Column("expires_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
        sa.Column("expired_at", sa.DateTime(timezone=True), nullable=True),
        sa.CheckConstraint(
            "authority_tier IN ('primary', 'secondary', 'community')", name="ck_web_search_snapshots_tier"
        ),
        sa.CheckConstraint(
            "content_kind IN ('html', 'pdf', 'browser')", name="ck_web_search_snapshots_kind"
        ),
        sa.CheckConstraint(
            "status IN ('active', 'promoted', 'expired')", name="ck_web_search_snapshots_status"
        ),
    )
    op.create_index("ix_web_search_snapshots_conversation_id", "web_search_snapshots", ["conversation_id"])
    op.create_index("ix_web_search_snapshots_root_run_id", "web_search_snapshots", ["root_run_id"])
    op.create_index("ix_web_search_snapshots_run_id", "web_search_snapshots", ["run_id"])
    op.create_index(
        "ix_web_search_snapshots_conv_canonical",
        "web_search_snapshots",
        ["conversation_id", "canonical_url_sha256"],
    )
    op.create_index(
        "ix_web_search_snapshots_status_expires", "web_search_snapshots", ["status", "expires_at"]
    )


def downgrade():
    op.drop_index("ix_web_search_snapshots_status_expires", table_name="web_search_snapshots")
    op.drop_index("ix_web_search_snapshots_conv_canonical", table_name="web_search_snapshots")
    op.drop_index("ix_web_search_snapshots_run_id", table_name="web_search_snapshots")
    op.drop_index("ix_web_search_snapshots_root_run_id", table_name="web_search_snapshots")
    op.drop_index("ix_web_search_snapshots_conversation_id", table_name="web_search_snapshots")
    op.drop_table("web_search_snapshots")
    op.drop_table("web_search_settings")
