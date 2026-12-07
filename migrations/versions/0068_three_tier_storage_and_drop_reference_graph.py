"""三层物理隔离存储：裁撤全局引用图两张派生表，历史非试用材料补挂材料库。"""

import sqlalchemy as sa
from alembic import op

revision = "0068"
down_revision = "0067"
branch_labels = None
depends_on = None


def upgrade():
    op.execute("DROP TABLE IF EXISTS artifact_retention_references")
    op.execute("DROP TABLE IF EXISTS asset_references")
    op.execute("DELETE FROM maintenance_state WHERE name LIKE 'asset-references-v%'")
    op.execute(
        """
        UPDATE maintenance_state
        SET cursor = '{"phase": "adopt"}'::jsonb,
            updated_at = NOW()
        WHERE name = 'lifecycle-scan-v1'
          AND (
              cursor->>'phase' IS NULL
              OR cursor->>'phase' NOT IN (
                  'adopt', 'expire', 'reconcile', 'content', 'configuration', 'temporary'
              )
          )
        """
    )
    # 历史非试用活跃材料统一归入 L1 材料库；试用会话材料严格隔离不入主库。
    op.execute(
        """
        INSERT INTO source_uses (source_id, owner_kind, owner_id, created_at)
        SELECT s.id, 'library', 'default', COALESCE(s.created_at, NOW())
        FROM sources s
        WHERE s.trial_conversation_id IS NULL
          AND s.deleted_at IS NULL
          AND NOT EXISTS (
              SELECT 1
              FROM source_uses u
              WHERE u.source_id = s.id
                AND u.owner_kind = 'library'
                AND u.owner_id = 'default'
          )
        ON CONFLICT DO NOTHING
        """
    )


def downgrade():
    op.create_table(
        "asset_references",
        sa.Column("owner_kind", sa.String(30), primary_key=True),
        sa.Column("owner_id", sa.String(200), primary_key=True),
        sa.Column("target_node", sa.String(200), primary_key=True),
        sa.Column("origin_node", sa.String(200), nullable=False),
    )
    op.create_index("ix_asset_references_origin", "asset_references", ["origin_node"])
    op.create_index("ix_asset_references_target", "asset_references", ["target_node"])
    op.create_table(
        "artifact_retention_references",
        sa.Column("artifact_id", sa.String(36), sa.ForeignKey("run_artifacts.id"), primary_key=True),
        sa.Column("owner_kind", sa.String(40), primary_key=True),
        sa.Column("owner_id", sa.String(120), primary_key=True),
        sa.Column("reason", sa.String(80), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
    )
    op.create_index(
        "ix_artifact_retention_owner",
        "artifact_retention_references",
        ["owner_kind", "owner_id"],
    )
