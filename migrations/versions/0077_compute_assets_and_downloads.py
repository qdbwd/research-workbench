"""独立计算资产及受控下载队列，仅增加四张表。"""

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects.postgresql import JSONB

revision = "0077"
down_revision = "0076"


def upgrade():
    op.create_table(
        "compute_assets",
        sa.Column("id", sa.String(36), primary_key=True, nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("name", sa.Text, nullable=False),
        sa.Column("category", sa.Text, nullable=False),
        sa.Column("notes", sa.Text, nullable=False),
        sa.Column("tags", JSONB, nullable=False),
        sa.Column("storage_kind", sa.Text, nullable=False),
        sa.Column("status", sa.Text, nullable=False),
        sa.Column("byte_size", sa.BigInteger, nullable=False),
        sa.Column("file_count", sa.Integer, nullable=False),
        sa.Column("content_sha256", sa.String(64), nullable=False),
        sa.Column("storage_relpath", sa.Text, nullable=True),
        sa.Column("manifest_relpath", sa.Text, nullable=True),
        sa.Column("origin_type", sa.Text, nullable=False),
        sa.Column("origin_uri", sa.Text, nullable=True),
        sa.Column("origin_ref", sa.Text, nullable=True),
        sa.Column("allow_patterns", JSONB, nullable=False),
        sa.Column("preview_json", JSONB, nullable=False),
        sa.Column("evicted_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("deleted_at", sa.DateTime(timezone=True), nullable=True),
        sa.CheckConstraint("category IN ('dataset','model','package')"),
        sa.CheckConstraint("storage_kind IN ('file','bundle')"),
        sa.CheckConstraint("status IN ('ready','evicted','deleted')"),
        sa.CheckConstraint("byte_size >= 0 AND file_count >= 1"),
        sa.CheckConstraint("origin_type IN ('upload','direct_url','huggingface','modelscope')"),
    )
    op.create_index(
        "ix_compute_assets_status_cat_created",
        "compute_assets",
        ["status", "category", sa.text("created_at DESC")],
    )
    op.create_index("ix_compute_assets_sha256", "compute_assets", ["content_sha256"])
    op.create_index(
        "ix_compute_assets_origin_lookup",
        "compute_assets",
        ["origin_type", "origin_uri", "origin_ref"],
    )
    op.create_table(
        "asset_upload_sessions",
        sa.Column("id", sa.String(36), primary_key=True, nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("name", sa.Text, nullable=False),
        sa.Column("category", sa.Text, nullable=False),
        sa.Column("notes", sa.Text, nullable=False),
        sa.Column("tags", JSONB, nullable=False),
        sa.Column("filename", sa.Text, nullable=False),
        sa.Column("expected_bytes", sa.BigInteger, nullable=False),
        sa.Column("chunk_size", sa.Integer, nullable=False),
        sa.Column("received_bytes", sa.BigInteger, nullable=False),
        sa.Column("received_chunks", JSONB, nullable=False),
        sa.Column("temp_relpath", sa.Text, nullable=False),
        sa.Column("status", sa.Text, nullable=False),
        sa.Column(
            "asset_id",
            sa.String(36),
            sa.ForeignKey("compute_assets.id", ondelete="SET NULL"),
            nullable=True,
        ),
        sa.Column("expires_at", sa.DateTime(timezone=True), nullable=False),
        sa.CheckConstraint("category IN ('dataset','model','package')"),
        sa.CheckConstraint(
            "expected_bytes > 0 AND chunk_size > 0 AND received_bytes BETWEEN 0 AND expected_bytes"
        ),
        sa.CheckConstraint(
            "status IN ('uploading','completing','completed','cancelled','expired')"
        ),
    )
    op.create_index(
        "ix_asset_upload_sessions_status_exp", "asset_upload_sessions", ["status", "expires_at"]
    )
    op.create_table(
        "external_download_jobs",
        sa.Column("id", sa.String(36), primary_key=True, nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("target_domain", sa.Text, nullable=False),
        sa.Column("provider", sa.Text, nullable=False),
        sa.Column("asset_category", sa.Text, nullable=True),
        sa.Column("uri", sa.Text, nullable=False),
        sa.Column("display_name", sa.Text, nullable=False),
        sa.Column("revision", sa.Text, nullable=True),
        sa.Column("allow_patterns", JSONB, nullable=False),
        sa.Column("notes", sa.Text, nullable=False),
        sa.Column("operation_id", sa.String(128), nullable=True),
        sa.Column("requested_by", sa.Text, nullable=False),
        sa.Column("conversation_id", sa.String(36), nullable=True),
        sa.Column("research_task_id", sa.String(36), nullable=True),
        sa.Column("status", sa.Text, nullable=False),
        sa.Column("preflight_json", JSONB, nullable=False),
        sa.Column("estimated_bytes", sa.BigInteger, nullable=True),
        sa.Column("reserved_bytes", sa.BigInteger, nullable=False),
        sa.Column("downloaded_bytes", sa.BigInteger, nullable=False),
        sa.Column("generation", sa.Integer, nullable=False),
        sa.Column("result_source_id", sa.String(36), nullable=True),
        sa.Column("result_asset_id", sa.String(36), nullable=True),
        sa.Column("redownload_asset_id", sa.String(36), nullable=True),
        sa.Column("error_code", sa.Text, nullable=True),
        sa.Column("error_message", sa.Text, nullable=True),
        sa.Column("rejection_reason", sa.Text, nullable=True),
        sa.Column("digest_changed", sa.Boolean, nullable=False),
        sa.CheckConstraint("target_domain IN ('reading_source','compute_asset')"),
        sa.CheckConstraint("provider IN ('direct_url','huggingface','modelscope')"),
        sa.CheckConstraint(
            "status IN ('awaiting_approval','queued','downloading','verifying','completed','failed','cancelled','rejected')"
        ),
        sa.CheckConstraint("requested_by IN ('user','agent')"),
        sa.CheckConstraint(
            "reserved_bytes >= 0 AND downloaded_bytes >= 0 AND estimated_bytes >= 0"
        ),
        sa.CheckConstraint("asset_category IN ('dataset','model','package')"),
    )
    op.create_index(
        "ix_ext_dl_jobs_status_created",
        "external_download_jobs",
        ["status", sa.text("created_at DESC")],
    )
    op.create_index("ix_ext_dl_jobs_conv", "external_download_jobs", ["conversation_id"])
    op.create_index(
        "uq_ext_dl_jobs_op_id",
        "external_download_jobs",
        ["operation_id"],
        unique=True,
        postgresql_where=sa.text("operation_id IS NOT NULL"),
    )
    op.create_table(
        "external_download_settings",
        sa.Column("id", sa.Integer, primary_key=True, nullable=False),
        sa.Column("allowed_domains", JSONB, nullable=False),
        sa.Column("hf_mirror_url", sa.Text, nullable=True),
        sa.Column("auto_approve_max_bytes", sa.BigInteger, nullable=False),
        sa.Column("vault_quota_bytes", sa.BigInteger, nullable=False),
        sa.Column("revision", sa.Integer, nullable=False),
        sa.CheckConstraint("id = 1"),
        sa.CheckConstraint(
            "auto_approve_max_bytes >= 0 AND vault_quota_bytes >= 104857600 AND revision >= 1"
        ),
    )
    op.execute("""INSERT INTO external_download_settings
        (id, allowed_domains, auto_approve_max_bytes, vault_quota_bytes, revision)
        VALUES (1, '["huggingface.co","hf.co","hf-mirror.com","modelscope.cn","github.com","githubusercontent.com","arxiv.org"]', 0, 53687091200, 1)
        ON CONFLICT (id) DO NOTHING""")


def downgrade():
    op.drop_table("asset_upload_sessions")
    op.drop_table("external_download_jobs")
    op.drop_table("external_download_settings")
    op.drop_table("compute_assets")
