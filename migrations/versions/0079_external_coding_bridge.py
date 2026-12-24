"""外部编码委派、双向澄清与不可变 Git 版本。"""

from alembic import op
from sqlalchemy import (
    CheckConstraint,
    Column,
    DateTime,
    ForeignKey,
    Integer,
    String,
    Text,
    UniqueConstraint,
    text,
)
from sqlalchemy.dialects.postgresql import JSONB

revision = "0079"
down_revision = "0078"
branch_labels = None
depends_on = None


def upgrade():
    op.create_table(
        "coding_bridges",
        Column("id", String(36), primary_key=True, nullable=False),
        Column("label", String(100), nullable=False),
        Column("status", String(24), server_default="pairing", nullable=False),
        Column("token_hash", String(64), unique=True, nullable=False),
        Column("token_prefix", String(16), nullable=False),
        Column("default_agent", String(32), server_default="antigravity", nullable=False),
        Column("default_timeout_seconds", Integer, server_default="900", nullable=False),
        Column("max_auto_clarify_rounds", Integer, server_default="10", nullable=False),
        Column("max_concurrent_acp", Integer, server_default="1", nullable=False),
        Column("host_name", String(128), nullable=True),
        Column("workspace_root_hint", String(512), nullable=True),
        Column("capabilities", JSONB(none_as_null=True), server_default="{}", nullable=False),
        Column("active_connection_id", String(36), nullable=True),
        Column("revision", Integer, server_default="1", nullable=False),
        Column("last_seen_at", DateTime(timezone=True), nullable=True),
        Column("revoked_at", DateTime(timezone=True), nullable=True),
        Column("created_at", DateTime(timezone=True), nullable=False),
        Column("updated_at", DateTime(timezone=True), nullable=False),
        CheckConstraint(
            "status IN ('pairing','online','offline','revoked')", name="ck_coding_bridges_status"
        ),
        CheckConstraint(
            "default_agent IN ('antigravity','codex')", name="ck_coding_bridges_default_agent"
        ),
        CheckConstraint(
            "default_timeout_seconds BETWEEN 60 AND 3600",
            name="ck_coding_bridges_default_timeout_seconds",
        ),
        CheckConstraint(
            "max_auto_clarify_rounds BETWEEN 3 AND 20",
            name="ck_coding_bridges_max_auto_clarify_rounds",
        ),
        CheckConstraint(
            "max_concurrent_acp BETWEEN 1 AND 3", name="ck_coding_bridges_max_concurrent_acp"
        ),
        CheckConstraint("revision >= 1", name="ck_coding_bridges_revision"),
    )
    op.create_index(
        "uq_coding_bridges_single_active",
        "coding_bridges",
        [text("(1)")],
        unique=True,
        postgresql_where=text("status IN ('pairing','online','offline')"),
    )
    op.create_table(
        "coding_delegations",
        Column("id", String(36), primary_key=True, nullable=False),
        Column("task_id", String(36), nullable=False),
        Column("branch_id", String(36), ForeignKey("research_branches.id"), nullable=False),
        Column(
            "series_id",
            String(36),
            ForeignKey("research_experiment_series.id", ondelete="CASCADE"),
            nullable=False,
        ),
        Column(
            "bridge_id",
            String(36),
            ForeignKey("coding_bridges.id", ondelete="SET NULL"),
            nullable=True,
        ),
        Column("repo_role", String(16), nullable=False),
        Column("agent_kind", String(32), nullable=False),
        Column("agent_model", String(128), nullable=True),
        Column("origin", String(16), server_default="manual", nullable=False),
        Column("propose_run_id", String(36), nullable=True),
        Column("source_revision_id", String(36), nullable=False),
        Column("source_control_version", Integer, nullable=False),
        Column("parent_experiment_id", String(36), nullable=True),
        Column("base_commit_sha", String(40), nullable=True),
        Column("result_commit_sha", String(40), nullable=True),
        Column("result_summary", Text, nullable=True),
        Column("result_files_manifest", JSONB, server_default="[]", nullable=False),
        Column("preflight_status", String(16), nullable=True),
        Column("preflight_error", Text, nullable=True),
        Column("applied_experiment_id", String(36), nullable=True),
        Column("goal", Text, nullable=False),
        Column("timeout_seconds", Integer, server_default="900", nullable=False),
        Column("max_auto_clarify_rounds", Integer, server_default="10", nullable=False),
        Column("used_auto_clarify_rounds", Integer, server_default="0", nullable=False),
        Column("status", String(32), nullable=False),
        Column("acp_session_id", String(128), nullable=True),
        Column("workspace_path_hint", String(512), nullable=True),
        Column("pending_permission", JSONB(none_as_null=True), nullable=True),
        Column("stop_reason", Text, nullable=True),
        Column("started_at", DateTime(timezone=True), nullable=True),
        Column("finished_at", DateTime(timezone=True), nullable=True),
        Column("created_at", DateTime(timezone=True), nullable=False),
        Column("updated_at", DateTime(timezone=True), nullable=False),
        CheckConstraint(
            "repo_role IN ('verifier','candidate')", name="ck_coding_delegations_repo_role"
        ),
        CheckConstraint(
            "agent_kind IN ('antigravity','codex')", name="ck_coding_delegations_agent_kind"
        ),
        CheckConstraint(
            "origin IN ('manual','agent_proposed','auto_loop')", name="ck_coding_delegations_origin"
        ),
        CheckConstraint(
            "base_commit_sha ~ '^[0-9a-f]{40}$'", name="ck_coding_delegations_base_commit_sha"
        ),
        CheckConstraint(
            "result_commit_sha ~ '^[0-9a-f]{40}$'", name="ck_coding_delegations_result_commit_sha"
        ),
        CheckConstraint(
            "char_length(result_summary) <= 1000", name="ck_coding_delegations_result_summary"
        ),
        CheckConstraint(
            "preflight_status IN ('passed','rejected')",
            name="ck_coding_delegations_preflight_status",
        ),
        CheckConstraint("char_length(goal) BETWEEN 1 AND 6000", name="ck_coding_delegations_goal"),
        CheckConstraint(
            "timeout_seconds BETWEEN 60 AND 3600", name="ck_coding_delegations_timeout_seconds"
        ),
        CheckConstraint(
            "max_auto_clarify_rounds BETWEEN 3 AND 20",
            name="ck_coding_delegations_max_auto_clarify_rounds",
        ),
        CheckConstraint(
            "used_auto_clarify_rounds >= 0", name="ck_coding_delegations_used_auto_clarify_rounds"
        ),
        CheckConstraint(
            "status IN ('awaiting_approval','preparing','running','awaiting_user_clarification','awaiting_permission','collecting','completed','discarded','cancelled','failed','timed_out','interrupted')",
            name="ck_coding_delegations_status",
        ),
    )
    op.create_index(
        "uq_coding_delegations_active_per_series",
        "coding_delegations",
        ["series_id"],
        unique=True,
        postgresql_where=text(
            "status IN ('preparing','running','awaiting_user_clarification','awaiting_permission','collecting')"
        ),
    )
    op.create_index(
        "ix_coding_delegations_series_created",
        "coding_delegations",
        ["series_id", text("created_at DESC")],
    )
    op.create_index(
        "ix_coding_delegations_branch_status", "coding_delegations", ["branch_id", "status"]
    )
    op.create_index(
        "ix_coding_delegations_task_status", "coding_delegations", ["task_id", "status"]
    )
    op.create_table(
        "coding_clarifications",
        Column("id", String(36), primary_key=True, nullable=False),
        Column(
            "delegation_id",
            String(36),
            ForeignKey("coding_delegations.id", ondelete="CASCADE"),
            nullable=False,
        ),
        Column("round_no", Integer, nullable=False),
        Column("question", Text, nullable=False),
        Column("context_hint", Text, nullable=True),
        Column("routing", String(24), nullable=False),
        Column("status", String(24), nullable=False),
        Column("responder", String(16), nullable=True),
        Column("answer", Text, nullable=True),
        Column("answer_evidence", JSONB, server_default="[]", nullable=False),
        Column("created_at", DateTime(timezone=True), nullable=False),
        Column("answered_at", DateTime(timezone=True), nullable=True),
        CheckConstraint("round_no >= 1", name="ck_coding_clarifications_round_no"),
        CheckConstraint(
            "char_length(question) BETWEEN 1 AND 4000", name="ck_coding_clarifications_question"
        ),
        CheckConstraint(
            "char_length(context_hint) <= 2000", name="ck_coding_clarifications_context_hint"
        ),
        CheckConstraint("char_length(answer) <= 8000", name="ck_coding_clarifications_answer"),
        CheckConstraint(
            "routing IN ('auto_attempted','escalated_policy','escalated_uncertain','escalated_limit','user_override')",
            name="ck_coding_clarifications_routing",
        ),
        CheckConstraint(
            "status IN ('pending_auto','awaiting_user','answered','cancelled')",
            name="ck_coding_clarifications_status",
        ),
        CheckConstraint(
            "responder IN ('research_agent','user')", name="ck_coding_clarifications_responder"
        ),
        UniqueConstraint(
            "delegation_id", "round_no", name="uq_coding_clarifications_delegation_round"
        ),
    )
    op.create_index(
        "uq_coding_clarifications_active_one",
        "coding_clarifications",
        ["delegation_id"],
        unique=True,
        postgresql_where=text("status IN ('pending_auto','awaiting_user')"),
    )
    op.add_column(
        "research_experiment_series", Column("verifier_commit_sha", String(40), nullable=True)
    )
    op.add_column(
        "research_experiment_series",
        Column("code_repo_initialized_at", DateTime(timezone=True), nullable=True),
    )
    op.create_check_constraint(
        "ck_research_experiment_series_verifier_commit_sha",
        "research_experiment_series",
        "verifier_commit_sha ~ '^[0-9a-f]{40}$'",
    )
    op.add_column(
        "research_experiments",
        Column("code_source", String(16), server_default="pg_inline", nullable=False),
    )
    op.add_column("research_experiments", Column("code_commit_sha", String(40), nullable=True))
    op.add_column("research_experiments", Column("coding_delegation_id", String(36), nullable=True))
    op.add_column("research_experiments", Column("coding_agent_label", String(32), nullable=True))
    op.create_check_constraint(
        "ck_exp_code_source_sha",
        "research_experiments",
        "(code_source = 'pg_inline' AND code_commit_sha IS NULL) OR (code_source = 'git_commit' AND code_commit_sha IS NOT NULL AND code_commit_sha ~ '^[0-9a-f]{40}$')",
    )


def downgrade():
    op.execute(
        "LOCK TABLE coding_bridges, coding_delegations, coding_clarifications, research_experiment_series, research_experiments IN ACCESS EXCLUSIVE MODE"
    )
    if op.get_bind().scalar(
        text("""
    SELECT EXISTS(SELECT FROM coding_bridges)
        OR EXISTS(SELECT FROM coding_delegations)
        OR EXISTS(SELECT FROM coding_clarifications)
        OR EXISTS(SELECT FROM research_experiment_series WHERE verifier_commit_sha IS NOT NULL OR code_repo_initialized_at IS NOT NULL)
        OR EXISTS(SELECT FROM research_experiments WHERE code_source <> 'pg_inline' OR code_commit_sha IS NOT NULL OR coding_delegation_id IS NOT NULL OR coding_agent_label IS NOT NULL)
    """)
    ):
        raise RuntimeError("存在 0079 外部编码桥接或 Git 实验数据，拒绝有损降级")
    op.drop_constraint("ck_exp_code_source_sha", "research_experiments")
    op.drop_column("research_experiments", "coding_agent_label")
    op.drop_column("research_experiments", "coding_delegation_id")
    op.drop_column("research_experiments", "code_commit_sha")
    op.drop_column("research_experiments", "code_source")
    op.drop_constraint(
        "ck_research_experiment_series_verifier_commit_sha", "research_experiment_series"
    )
    op.drop_column("research_experiment_series", "code_repo_initialized_at")
    op.drop_column("research_experiment_series", "verifier_commit_sha")
    op.drop_table("coding_clarifications")
    op.drop_table("coding_delegations")
    op.drop_table("coding_bridges")
