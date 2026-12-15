"""清退旧许可，降级仅恢复空结构，不恢复失效授权或已删除的设计内容。"""

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects.postgresql import JSONB

revision = "0075"
down_revision = "0074"
branch_labels = None
depends_on = None


def upgrade():
    op.drop_table("research_permits")
    op.drop_column("runs", "research_accounted_ms")
    op.add_column("research_experiment_series", sa.Column("design_plan", JSONB, nullable=True))


def downgrade():
    op.drop_column("research_experiment_series", "design_plan")
    op.add_column("runs", sa.Column("research_accounted_ms", sa.Integer(), nullable=False, server_default="0"))
    op.create_table(
        "research_permits",
        sa.Column("id", sa.String(36), primary_key=True),
        sa.Column("task_id", sa.String(36), nullable=False),
        sa.Column("branch_id", sa.String(36), nullable=False),
        sa.Column("scope_revision_id", sa.String(36), nullable=False),
        sa.Column("status", sa.String(24), nullable=False),
        sa.Column("budgets", JSONB, nullable=False),
        sa.Column("usage", JSONB, nullable=False),
        sa.Column("latest_run_id", sa.String(36)),
        sa.Column("reason", sa.Text()),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.ForeignKeyConstraint(
            ["branch_id", "task_id"], ["research_branches.id", "research_branches.task_id"],
            name="fk_research_permit_branch",
        ),
        sa.ForeignKeyConstraint(
            ["scope_revision_id", "branch_id"], ["research_revisions.id", "research_revisions.branch_id"],
            name="fk_research_permit_scope",
        ),
        sa.CheckConstraint(
            "status IN ('active','paused','recovery_required','exhausted','revoked')",
            name="ck_research_permit_status",
        ),
    )
    op.create_index("ix_research_permits_task_id", "research_permits", ["task_id"])
