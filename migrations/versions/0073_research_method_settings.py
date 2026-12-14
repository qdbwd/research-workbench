"""新增阶段默认模板，保留全部历史方法包。"""
import json

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects.postgresql import JSONB, insert

from knowledgeops_agent.core.resources import bundled_resource

revision = "0073"
down_revision = "0072"
branch_labels = None
depends_on = None


def upgrade():
    table = op.create_table(
        "research_method_settings",
        sa.Column("id", sa.String(16), primary_key=True),
        sa.Column("revision", sa.Integer(), nullable=False),
        sa.Column("methods", JSONB(), nullable=False),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False),
        sa.CheckConstraint("id = 'default'", name="ck_research_method_settings_singleton"),
        sa.CheckConstraint("revision >= 1", name="ck_research_method_settings_revision"),
    )
    methods = json.loads(bundled_resource("config/research-methods.json").read_text(encoding="utf-8"))["methods"]
    op.execute(insert(table).values(
        id="default", revision=1, methods=methods, updated_at=sa.func.now(),
    ).on_conflict_do_nothing())


def downgrade():
    op.drop_table("research_method_settings")
