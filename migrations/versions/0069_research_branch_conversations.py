"""固定研发会话的分支归属与当前入口，保留原任务指针。"""

import sqlalchemy as sa
from alembic import op

revision = "0069"
down_revision = "0068"
branch_labels = None
depends_on = None


def upgrade():
    op.create_table(
        "research_branch_conversations",
        sa.Column("id", sa.String(64), primary_key=True),
        sa.Column("research_task_id", sa.String(64), sa.ForeignKey("research_tasks.id", ondelete="CASCADE"), nullable=False),
        sa.Column("branch_id", sa.String(64), sa.ForeignKey("research_branches.id", ondelete="CASCADE"), nullable=False),
        sa.Column("conversation_id", sa.String(64), sa.ForeignKey("conversations.id", ondelete="CASCADE"), nullable=False),
        sa.Column("status", sa.String(16), nullable=False, server_default="active"),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("superseded_at", sa.DateTime(timezone=True)),
        sa.UniqueConstraint("conversation_id", name="uq_research_branch_conversations_conv"),
        sa.CheckConstraint("status IN ('active', 'history')", name="ck_research_branch_conversations_status"),
    )
    op.create_index("uq_research_branch_active_conv", "research_branch_conversations", ["branch_id"],
                    unique=True, postgresql_where=sa.text("status = 'active'"))
    op.create_index("ix_research_branch_conversations_branch_status", "research_branch_conversations",
                    ["branch_id", "status", "created_at"])
    # 0068 的任务表只有 created_at，任务 ID 可作为回填映射的稳定唯一键。
    op.execute("""
        INSERT INTO research_branch_conversations (id, research_task_id, branch_id, conversation_id, created_at)
        SELECT t.id, t.id, b.id, c.id, t.created_at
        FROM research_tasks t
        JOIN conversations c ON c.id = t.home_conversation_id
        JOIN research_branches b ON b.id = COALESCE(t.write_branch_id, t.main_branch_id)
        WHERE c.deletion_state = 'active' AND t.deleted_at IS NULL
    """)


def downgrade():
    op.drop_index("ix_research_branch_conversations_branch_status", table_name="research_branch_conversations")
    op.drop_index("uq_research_branch_active_conv", table_name="research_branch_conversations")
    op.drop_table("research_branch_conversations")
