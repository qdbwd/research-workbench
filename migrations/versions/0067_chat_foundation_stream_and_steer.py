"""为会话增补连续事件序以及直发引导回执。"""

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects.postgresql import JSONB

revision = "0067"
down_revision = "0066"
branch_labels = None
depends_on = None


def upgrade():
    op.create_table(
        "conversation_event_clocks",
        sa.Column("conversation_id", sa.String(36), sa.ForeignKey("conversations.id", ondelete="CASCADE"),
                  primary_key=True),
        sa.Column("last_sequence", sa.BigInteger(), nullable=False, server_default=sa.text("0")),
    )
    op.create_table(
        "conversation_events",
        sa.Column("conversation_id", sa.String(36), sa.ForeignKey("conversations.id", ondelete="CASCADE"),
                  primary_key=True),
        sa.Column("sequence", sa.BigInteger(), primary_key=True),
        sa.Column("run_id", sa.String(36), sa.ForeignKey("runs.id", ondelete="SET NULL")),
        sa.Column("run_sequence", sa.Integer()),
        sa.Column("kind", sa.String(80), nullable=False),
        sa.Column("data", JSONB(), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
    )
    op.create_index("ix_conv_events_conv_run_seq", "conversation_events", ["conversation_id", "run_id", "sequence"])
    op.alter_column("message_deliveries", "source_run_id", nullable=True)
    op.add_column("message_deliveries", sa.Column("request_key", sa.String(200)))
    op.create_index("uq_message_deliveries_target_request_key", "message_deliveries",
                    ["target_root_id", "request_key"], unique=True,
                    postgresql_where=sa.text("request_key IS NOT NULL"))


def downgrade():
    op.drop_table("conversation_events")
    op.drop_table("conversation_event_clocks")
    # 旧版不能表示直接投递。保留已应用的真人明文，删除未应用的副本，避免被 0066 当成已发送历史。
    op.execute("""
        CREATE TEMP TABLE chat_0067_unapplied ON COMMIT DROP AS
        SELECT message_id FROM message_deliveries WHERE source_run_id IS NULL AND status <> 'applied'
    """)
    for table in ("asset_references", "artifact_retention_references"):
        op.execute(f"DELETE FROM {table} WHERE owner_kind = 'message' "
                   "AND owner_id IN (SELECT message_id FROM chat_0067_unapplied)")
    # 未应用的原话不可进入旧版聊天历史。保留已经写入的记忆正文及证据，只解除消息指针。
    op.execute("DELETE FROM preference_extractions WHERE message_id IN (SELECT message_id FROM chat_0067_unapplied)")
    op.execute("UPDATE memory_evidence SET message_id = NULL "
               "WHERE message_id IN (SELECT message_id FROM chat_0067_unapplied)")
    op.execute("UPDATE preferences SET source_message_id = NULL "
               "WHERE source_message_id IN (SELECT message_id FROM chat_0067_unapplied)")
    op.execute("DELETE FROM message_deliveries WHERE source_run_id IS NULL")
    op.execute("DELETE FROM chat_messages WHERE id IN (SELECT message_id FROM chat_0067_unapplied)")
    op.execute("DROP TABLE chat_0067_unapplied")
    op.drop_index("uq_message_deliveries_target_request_key", table_name="message_deliveries")
    op.drop_column("message_deliveries", "request_key")
    op.alter_column("message_deliveries", "source_run_id", nullable=False)
