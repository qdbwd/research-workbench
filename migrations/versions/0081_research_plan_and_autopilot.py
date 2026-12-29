"""分支推进、验收审计与委派前提。历史快照及账本保持原样。"""

import sqlalchemy as sa
from alembic import op

revision = "0081"
down_revision = "0080"
branch_labels = depends_on = None


def _origin(choices):
    op.drop_constraint("ck_coding_delegations_origin", "coding_delegations", type_="check")
    op.create_check_constraint(
        "ck_coding_delegations_origin", "coding_delegations", f"origin IN ({choices})"
    )


def upgrade():
    op.execute("""CREATE TABLE research_execution_settings (
        id varchar(32) PRIMARY KEY CONSTRAINT ck_research_execution_settings_id CHECK (id = 'default'),
        checkpoint_profile varchar(16) NOT NULL DEFAULT 'standard' CONSTRAINT ck_research_execution_settings_checkpoint_profile CHECK (checkpoint_profile IN ('standard','extended','off')),
        max_eval_rejections integer NOT NULL DEFAULT '2' CONSTRAINT ck_research_execution_settings_max_eval_rejections CHECK (max_eval_rejections BETWEEN 1 AND 3),
        default_auto_external_coding boolean NOT NULL DEFAULT 'false',
        default_external_agent varchar(32) NOT NULL DEFAULT 'codex' CONSTRAINT ck_research_execution_settings_default_external_agent CHECK (default_external_agent IN ('codex','antigravity')),
        verifier_precheck_enabled boolean NOT NULL DEFAULT 'true',
        revision integer NOT NULL DEFAULT '1' CONSTRAINT ck_research_execution_settings_revision CHECK (revision >=1),
        updated_at timestamptz NOT NULL DEFAULT now()
    )""")
    op.execute("""CREATE TABLE research_autopilot_sessions (
        id varchar(36) PRIMARY KEY,
        task_id varchar(36) NOT NULL REFERENCES research_tasks(id) ON DELETE CASCADE,
        branch_id varchar(36) NOT NULL REFERENCES research_branches(id) ON DELETE CASCADE,
        conversation_id varchar(36) REFERENCES conversations(id) ON DELETE SET NULL,
        mode varchar(16) NOT NULL DEFAULT 'autopilot' CONSTRAINT ck_research_autopilot_sessions_mode CHECK (mode IN ('step','autopilot')),
        status varchar(24) NOT NULL DEFAULT 'running' CONSTRAINT ck_research_autopilot_sessions_status CHECK (status IN ('running','waiting_async','evaluating','checkpoint_paused','blocked_user','interrupted','completed','stopped')),
        grant_id varchar(36) NOT NULL,
        checkpoint_profile varchar(16) NOT NULL DEFAULT 'standard' CONSTRAINT ck_research_autopilot_sessions_checkpoint_profile CHECK (checkpoint_profile IN ('standard','extended','off')),
        auto_external_coding boolean NOT NULL DEFAULT 'false',
        external_agent varchar(32) NOT NULL DEFAULT 'codex' CONSTRAINT ck_research_autopilot_sessions_external_agent CHECK (external_agent IN ('codex','antigravity')),
        segment_index integer NOT NULL DEFAULT '0' CONSTRAINT ck_research_autopilot_sessions_segment_index CHECK (segment_index >=0),
        total_model_steps integer NOT NULL DEFAULT '0' CONSTRAINT ck_research_autopilot_sessions_total_model_steps CHECK (total_model_steps >=0),
        steps_since_checkpoint integer NOT NULL DEFAULT '0' CONSTRAINT ck_research_autopilot_sessions_steps_since_checkpoint CHECK (steps_since_checkpoint >=0),
        segment_exp_runs integer NOT NULL DEFAULT '0' CONSTRAINT ck_research_autopilot_sessions_segment_exp_runs CHECK (segment_exp_runs >=0),
        eval_rejection_count integer NOT NULL DEFAULT '0' CONSTRAINT ck_research_autopilot_sessions_eval_rejection_count CHECK (eval_rejection_count >=0),
        current_run_id varchar(36),
        waiting_async_refs jsonb NOT NULL DEFAULT '[]',
        pending_decisions jsonb NOT NULL DEFAULT '[]',
        async_ledger jsonb NOT NULL DEFAULT '[]',
        stuck_state jsonb NOT NULL DEFAULT '{}',
        stop_reason text,
        revision integer NOT NULL DEFAULT '1' CONSTRAINT ck_research_autopilot_sessions_revision CHECK (revision >=1),
        updated_at timestamptz NOT NULL DEFAULT now(),
        created_at timestamptz NOT NULL DEFAULT now(),
        ended_at timestamptz
    )""")
    op.execute(
        "CREATE UNIQUE INDEX uq_research_autopilot_active_branch ON research_autopilot_sessions (branch_id) WHERE status IN ('running','waiting_async','evaluating','checkpoint_paused','blocked_user','interrupted')"
    )
    op.execute(
        "CREATE INDEX ix_research_autopilot_branch_created ON research_autopilot_sessions (branch_id, created_at DESC)"
    )
    op.execute(
        "CREATE INDEX ix_research_autopilot_current_run ON research_autopilot_sessions (current_run_id) WHERE current_run_id IS NOT NULL"
    )
    op.execute(
        "CREATE INDEX ix_research_autopilot_waiting_async ON research_autopilot_sessions (branch_id) WHERE status = 'waiting_async'"
    )
    op.execute("""CREATE TABLE research_evaluation_runs (
        id varchar(36) PRIMARY KEY,
        task_id varchar(36) NOT NULL REFERENCES research_tasks(id) ON DELETE CASCADE,
        branch_id varchar(36) NOT NULL REFERENCES research_branches(id) ON DELETE CASCADE,
        autopilot_session_id varchar(36) REFERENCES research_autopilot_sessions(id) ON DELETE SET NULL,
        delivery_id varchar(36),
        parent_run_id varchar(36) NOT NULL,
        evaluator_run_id varchar(36),
        source_revision_id varchar(36) NOT NULL,
        plan_version integer NOT NULL DEFAULT '0' CONSTRAINT ck_research_evaluation_runs_plan_version CHECK (plan_version >=0),
        round_no integer NOT NULL DEFAULT '1' CONSTRAINT ck_research_evaluation_runs_round_no CHECK (round_no >=1),
        status varchar(24) NOT NULL DEFAULT 'running' CONSTRAINT ck_research_evaluation_runs_status CHECK (status IN ('running','passed','rejected','interrupted','failed')),
        verdict_json jsonb NOT NULL DEFAULT '{}',
        created_at timestamptz NOT NULL DEFAULT now(),
        completed_at timestamptz
    )""")
    op.execute(
        "CREATE INDEX ix_research_eval_branch_created ON research_evaluation_runs (branch_id, created_at DESC)"
    )
    op.execute(
        "CREATE INDEX ix_research_eval_delivery ON research_evaluation_runs (delivery_id) WHERE delivery_id IS NOT NULL"
    )
    op.execute("INSERT INTO research_execution_settings(id) VALUES ('default')")
    op.execute(
        "ALTER TABLE coding_delegations ADD COLUMN brief_digest varchar(64), ADD COLUMN ancestor_digest varchar(64)"
    )
    _origin("'manual','agent_proposed','auto_loop','autopilot'")
    op.execute("ALTER TABLE research_experiment_series ADD COLUMN verifier_precheck jsonb")


def downgrade():
    op.execute(
        "LOCK TABLE research_autopilot_sessions, research_evaluation_runs, coding_delegations, research_experiment_series IN ACCESS EXCLUSIVE MODE"
    )
    if op.get_bind().scalar(
        sa.text("""SELECT EXISTS(SELECT FROM research_autopilot_sessions)
          OR EXISTS(SELECT FROM research_evaluation_runs)
          OR EXISTS(SELECT FROM coding_delegations WHERE origin='autopilot')""")
    ):
        raise RuntimeError("0081 已产生推进、评审或自动委派记录，禁止无损降级。")
    op.drop_column("research_experiment_series", "verifier_precheck")
    _origin("'manual','agent_proposed','auto_loop'")
    op.drop_column("coding_delegations", "ancestor_digest")
    op.drop_column("coding_delegations", "brief_digest")
    op.drop_table("research_evaluation_runs")
    op.drop_table("research_autopilot_sessions")
    op.drop_table("research_execution_settings")
