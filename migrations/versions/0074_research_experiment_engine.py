"""0074：实验系列与运行元数据。仅加表加列，历史 0052 记录不作回填。"""

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects.postgresql import JSONB

revision = "0074"
down_revision = "0073"
branch_labels = None
depends_on = None

_SERIES = "research_experiment_series"
_RUNS = "research_experiments"


def _run_columns():
    return (
        sa.Column("series_id", sa.String(36), sa.ForeignKey(f"{_SERIES}.id", name="fk_exp_series")),
        sa.Column("target_node_id", sa.String(64)),
        sa.Column("iteration_no", sa.Integer()),
        sa.Column("parent_experiment_id", sa.String(36), sa.ForeignKey(f"{_RUNS}.id", name="fk_exp_parent")),
        sa.Column("hypothesis_delta", sa.Text()),
        sa.Column("ancestor_digest", sa.String(64)),
        sa.Column("brief_digest", sa.String(64)),
        sa.Column("script_key", sa.String(255)),
        sa.Column("script_sha256", sa.String(64)),
        sa.Column("metrics", JSONB()),
        sa.Column("verdict", sa.String(24)),
        sa.Column("artifacts", JSONB(), nullable=False, server_default=sa.text("'[]'::jsonb")),
        sa.Column("exit_code", sa.Integer()),
        sa.Column("started_at", sa.DateTime(timezone=True)),
        sa.Column("finished_at", sa.DateTime(timezone=True)),
        sa.Column("duration_ms", sa.Integer()),
    )


def upgrade():
    op.create_table(
        _SERIES,
        sa.Column("id", sa.String(36), primary_key=True),
        sa.Column("branch_id", sa.String(36), sa.ForeignKey("research_branches.id"), nullable=False),
        sa.Column("target_node_id", sa.String(64), nullable=False),
        sa.Column("title", sa.String(200), nullable=False),
        sa.Column("goal", sa.Text(), nullable=False),
        sa.Column("runner_kind", sa.String(32), nullable=False),
        sa.Column("status", sa.String(24), nullable=False),
        sa.Column("verifier_key", sa.String(255), nullable=False),
        sa.Column("verifier_sha256", sa.String(64), nullable=False),
        sa.Column("input_manifest", JSONB(), nullable=False, server_default=sa.text("'[]'::jsonb")),
        sa.Column("metric_spec", JSONB(), nullable=False),
        sa.Column("timeout_seconds", sa.Integer(), nullable=False, server_default="30"),
        # 最佳运行是逻辑指针。反向建外键会使系列和运行循环依赖。
        sa.Column("baseline_experiment_id", sa.String(36)),
        sa.Column("auto_loop_config", JSONB(), nullable=False, server_default=sa.text("'{}'::jsonb")),
        sa.Column("locked_at", sa.DateTime(timezone=True)),
        sa.Column("created_by_run_id", sa.String(36)),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False),
        sa.CheckConstraint("runner_kind IN ('python-sandbox-v1')", name="ck_exp_series_runner"),
        sa.CheckConstraint("status IN ('draft','locked','archived')", name="ck_exp_series_status"),
        sa.CheckConstraint("timeout_seconds BETWEEN 1 AND 120", name="ck_exp_series_timeout"),
    )
    op.create_index("ix_research_experiment_series_branch_id", _SERIES, ["branch_id"])
    op.create_index("ix_exp_series_branch_node", _SERIES, ["branch_id", "target_node_id"])
    for column in _run_columns():
        op.add_column(_RUNS, column)
    op.create_check_constraint(
        "ck_exp_verdict", _RUNS,
        "verdict IS NULL OR verdict IN ('keep','discard','crash','needs_review')",
    )
    op.create_index("ix_exp_branch_node_created", _RUNS, ["branch_id", "target_node_id", "created_at"])
    op.create_index(
        "uq_exp_series_iteration", _RUNS, ["series_id", "iteration_no"],
        unique=True, postgresql_where=sa.text("series_id IS NOT NULL"),
    )


def downgrade():
    op.drop_index("uq_exp_series_iteration", table_name=_RUNS)
    op.drop_index("ix_exp_branch_node_created", table_name=_RUNS)
    op.drop_constraint("ck_exp_verdict", _RUNS, type_="check")
    op.drop_constraint("fk_exp_parent", _RUNS, type_="foreignkey")
    op.drop_constraint("fk_exp_series", _RUNS, type_="foreignkey")
    for column in reversed(_run_columns()):
        op.drop_column(_RUNS, column.name)
    op.drop_index("ix_exp_series_branch_node", table_name=_SERIES)
    op.drop_index("ix_research_experiment_series_branch_id", table_name=_SERIES)
    op.drop_table(_SERIES)
