"""独立的应用级 MCP 客户端与审计。保留既有业务资产。"""

import sqlalchemy as sa
from alembic import op

revision = "0080"
down_revision = "0079"
branch_labels = None
depends_on = None


def upgrade():
    op.add_column("changesets", sa.Column("external_source_label", sa.String(64)))
    op.create_table(
        "external_mcp_settings",
        sa.Column("id", sa.String(32), primary_key=True, server_default=sa.text("'default'")),
        sa.Column("enabled", sa.Boolean, server_default=sa.text("false"), nullable=False),
        sa.Column("default_read_rpm", sa.Integer, server_default=sa.text("60"), nullable=False),
        sa.Column("default_write_rpm", sa.Integer, server_default=sa.text("15"), nullable=False),
        sa.Column("audit_retention_days", sa.Integer, server_default=sa.text("30"), nullable=False),
        sa.Column("audit_max_entries", sa.Integer, server_default=sa.text("500"), nullable=False),
        sa.Column("revision", sa.Integer, server_default=sa.text("1"), nullable=False),
        sa.Column(
            "updated_at",
            sa.DateTime(timezone=True),
            server_default=sa.text("now()"),
            nullable=False,
        ),
        sa.CheckConstraint("id = 'default'", name="ck_ext_settings_id"),
        sa.CheckConstraint(
            "default_read_rpm BETWEEN 10 AND 600", name="ck_ext_settings_default_read_rpm"
        ),
        sa.CheckConstraint(
            "default_write_rpm BETWEEN 1 AND 120", name="ck_ext_settings_default_write_rpm"
        ),
        sa.CheckConstraint(
            "audit_retention_days BETWEEN 1 AND 365", name="ck_ext_settings_audit_retention_days"
        ),
        sa.CheckConstraint(
            "audit_max_entries BETWEEN 100 AND 5000", name="ck_ext_settings_audit_max_entries"
        ),
        sa.CheckConstraint("revision >= 1", name="ck_ext_settings_revision"),
    )
    op.create_table(
        "external_mcp_clients",
        sa.Column("id", sa.String(36), primary_key=True),
        sa.Column("name", sa.String(32), nullable=False),
        sa.Column("status", sa.String(16), server_default=sa.text("'active'"), nullable=False),
        sa.Column("token_hash", sa.String(64), unique=True, nullable=False),
        sa.Column("token_prefix", sa.String(16), nullable=False),
        sa.Column("allow_draft_write", sa.Boolean, server_default=sa.text("false"), nullable=False),
        sa.Column(
            "allow_experiment_submit", sa.Boolean, server_default=sa.text("false"), nullable=False
        ),
        sa.Column(
            "require_experiment_approval",
            sa.Boolean,
            server_default=sa.text("false"),
            nullable=False,
        ),
        sa.Column("read_rpm_override", sa.Integer),
        sa.Column("write_rpm_override", sa.Integer),
        sa.Column("total_calls", sa.Integer, server_default=sa.text("0"), nullable=False),
        sa.Column("blocked_calls", sa.Integer, server_default=sa.text("0"), nullable=False),
        sa.Column("last_used_at", sa.DateTime(timezone=True)),
        sa.Column("revoked_at", sa.DateTime(timezone=True)),
        sa.Column("revision", sa.Integer, server_default=sa.text("1"), nullable=False),
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            server_default=sa.text("now()"),
            nullable=False,
        ),
        sa.Column(
            "updated_at",
            sa.DateTime(timezone=True),
            server_default=sa.text("now()"),
            nullable=False,
        ),
        sa.CheckConstraint("char_length(btrim(name)) BETWEEN 1 AND 32", name="ck_ext_client_name"),
        sa.CheckConstraint("status IN ('active','paused','revoked')", name="ck_ext_client_status"),
        sa.CheckConstraint(
            "read_rpm_override BETWEEN 10 AND 600", name="ck_ext_client_read_rpm_override"
        ),
        sa.CheckConstraint(
            "write_rpm_override BETWEEN 1 AND 120", name="ck_ext_client_write_rpm_override"
        ),
        sa.CheckConstraint("total_calls >= 0", name="ck_ext_client_total_calls"),
        sa.CheckConstraint("blocked_calls >= 0", name="ck_ext_client_blocked_calls"),
        sa.CheckConstraint("revision >= 1", name="ck_ext_client_revision"),
    )
    op.create_index(
        "uq_ext_mcp_clients_active_name",
        "external_mcp_clients",
        [sa.text("lower(btrim(name))")],
        unique=True,
        postgresql_where=sa.text("status IN ('active','paused')"),
    )
    op.create_index(
        "ix_ext_mcp_clients_status_created",
        "external_mcp_clients",
        ["status", sa.text("created_at DESC")],
    )
    op.create_table(
        "external_mcp_audit_logs",
        sa.Column("id", sa.String(36), primary_key=True),
        sa.Column("mode", sa.String(16), nullable=False),
        sa.Column("client_id", sa.String(36)),
        sa.Column("client_label", sa.String(64), nullable=False),
        sa.Column("delegation_id", sa.String(36)),
        sa.Column("tool_name", sa.String(64), nullable=False),
        sa.Column("target_summary", sa.String(200), server_default=sa.text("''"), nullable=False),
        sa.Column("outcome", sa.String(16), nullable=False),
        sa.Column("reason_code", sa.String(64)),
        sa.Column("duration_ms", sa.Integer, server_default=sa.text("0"), nullable=False),
        sa.Column("request_id", sa.String(32), server_default=sa.text("''"), nullable=False),
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            server_default=sa.text("now()"),
            nullable=False,
        ),
        sa.CheckConstraint("mode IN ('delegation','desktop')", name="ck_ext_auditlog_mode"),
        sa.CheckConstraint("outcome IN ('ok','blocked','error')", name="ck_ext_auditlog_outcome"),
        sa.CheckConstraint("duration_ms >= 0", name="ck_ext_auditlog_duration_ms"),
    )
    op.create_index(
        "ix_ext_mcp_audit_created",
        "external_mcp_audit_logs",
        [sa.text("created_at DESC"), sa.text("id DESC")],
    )
    op.create_index(
        "ix_ext_mcp_audit_client_created",
        "external_mcp_audit_logs",
        ["client_id", sa.text("created_at DESC")],
    )
    op.create_index(
        "ix_ext_mcp_audit_outcome_created",
        "external_mcp_audit_logs",
        ["outcome", sa.text("created_at DESC")],
    )
    op.execute("INSERT INTO external_mcp_settings (id) VALUES ('default')")


def downgrade():
    op.drop_table("external_mcp_audit_logs")
    op.drop_table("external_mcp_clients")
    op.drop_table("external_mcp_settings")
    op.drop_column("changesets", "external_source_label")
