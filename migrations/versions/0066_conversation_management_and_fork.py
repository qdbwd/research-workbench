"""为会话追加可逆的目录状态与分支来源。"""

import sqlalchemy as sa
from alembic import op

revision = "0066"
down_revision = "0065"
branch_labels = None
depends_on = None


def upgrade():
    op.add_column("conversations", sa.Column("pinned", sa.Boolean(), nullable=False, server_default=sa.text("false")))
    op.add_column("conversations", sa.Column("archived_at", sa.DateTime(timezone=True), nullable=True))
    op.add_column("conversations", sa.Column("manual_unread", sa.Boolean(), nullable=False, server_default=sa.text("false")))
    # 来源仅供追溯，不限制任一会话或消息的独立清理。
    op.add_column("conversations", sa.Column("forked_from_conversation_id", sa.String(36), nullable=True))
    op.add_column("conversations", sa.Column("forked_from_message_id", sa.String(36), nullable=True))
    op.create_index("ix_conversations_archived_at", "conversations", ["archived_at"])
    op.create_index("ix_conversations_pinned_activity", "conversations", ["pinned", "activity_at"])


def downgrade():
    op.drop_index("ix_conversations_pinned_activity", table_name="conversations")
    op.drop_index("ix_conversations_archived_at", table_name="conversations")
    for name in ("forked_from_message_id", "forked_from_conversation_id", "manual_unread", "archived_at", "pinned"):
        op.drop_column("conversations", name)

