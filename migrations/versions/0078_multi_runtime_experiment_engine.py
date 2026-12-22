"""多环境实验、挂载快照与导出。0077 的匿名 CHECK 使用 PostgreSQL 自动名称。"""
from alembic import op

revision = "0078"
down_revision = "0077"


def upgrade():
    op.execute("""
ALTER TABLE research_experiment_series
 DROP CONSTRAINT ck_exp_series_runner, DROP CONSTRAINT ck_exp_series_timeout,
 ADD CONSTRAINT ck_exp_series_runner CHECK(runner_kind IN ('python-sandbox-v1','provisioner-v1')),
 ADD CONSTRAINT ck_exp_series_timeout CHECK(timeout_seconds BETWEEN 1 AND 3600);
ALTER TABLE compute_assets DROP CONSTRAINT compute_assets_origin_type_check,
 ADD CONSTRAINT ck_compute_assets_origin_type CHECK(origin_type IN ('upload','direct_url','huggingface','modelscope','experiment'));
ALTER TABLE research_experiment_series ADD COLUMN runtime_profile varchar(64) NOT NULL DEFAULT 'cpu-lite';
ALTER TABLE research_experiment_series ADD COLUMN verifier_mode varchar(24) NOT NULL DEFAULT 'cpu-lite';
ALTER TABLE research_experiment_series ADD COLUMN asset_mounts jsonb NOT NULL DEFAULT '[]';
ALTER TABLE research_experiment_series ADD CONSTRAINT ck_exp_series_runtime_profile CHECK (runtime_profile ~ '^[a-z0-9][a-z0-9_-]{1,63}$');
ALTER TABLE research_experiment_series ADD CONSTRAINT ck_exp_series_verifier_mode CHECK (verifier_mode IN ('cpu-lite','same-profile'));
ALTER TABLE research_experiments ADD COLUMN runtime_profile varchar(64) NOT NULL DEFAULT 'cpu-lite';
ALTER TABLE research_experiments ADD COLUMN runtime_image_digest varchar(128);
ALTER TABLE research_experiments ADD COLUMN helper_files jsonb NOT NULL DEFAULT '[]';
ALTER TABLE research_experiments ADD COLUMN external_job_id varchar(128);
ALTER TABLE research_experiments ADD COLUMN queue_pool varchar(32);
ALTER TABLE research_experiments ADD COLUMN approved_at timestamptz;
ALTER TABLE research_experiments ADD COLUMN failure_category varchar(32);
ALTER TABLE research_experiments ADD COLUMN log_relpath varchar(255);
ALTER TABLE research_experiments ADD COLUMN export_staging_relpath varchar(255);
ALTER TABLE research_experiments ADD COLUMN export_bytes bigint NOT NULL DEFAULT '0';
ALTER TABLE research_experiments ADD COLUMN export_expires_at timestamptz;
ALTER TABLE research_experiments ADD COLUMN exported_asset_id varchar(36);
ALTER TABLE research_experiments ADD CONSTRAINT ck_exp_queue_pool CHECK (queue_pool IN ('cpu_lite','cpu_heavy','gpu'));
ALTER TABLE research_experiments ADD CONSTRAINT ck_exp_failure_category CHECK (failure_category IN ('gpu_oom','ram_oom','disk_quota_exceeded','timeout','cancelled','runtime_error','infra_error'));
ALTER TABLE research_experiments ADD CONSTRAINT ck_exp_export_bytes_nonneg CHECK (export_bytes >= 0);
ALTER TABLE research_experiments ADD CONSTRAINT ck_exp_runtime_profile CHECK (runtime_profile ~ '^[a-z0-9][a-z0-9_-]{1,63}$');
CREATE INDEX ix_exp_queue_fifo ON research_experiments (queue_pool, approved_at, created_at, id) WHERE status = 'approved';
CREATE INDEX ix_exp_external_job_id ON research_experiments (external_job_id) WHERE external_job_id IS NOT NULL;
CREATE INDEX ix_exp_active_pool ON research_experiments (queue_pool, status) WHERE status IN ('dispatched','running','cancel_requested');
CREATE INDEX ix_exp_export_expires ON research_experiments (export_expires_at) WHERE export_staging_relpath IS NOT NULL;
CREATE TABLE research_experiment_asset_refs (
 id varchar(36) PRIMARY KEY,
 series_id varchar(36) NOT NULL REFERENCES research_experiment_series(id) ON DELETE CASCADE,
 asset_id varchar(36) NOT NULL, alias varchar(64) NOT NULL CHECK(alias ~ '^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$'),
 visibility varchar(16) NOT NULL CHECK(visibility IN ('shared','verifier_only')),
 asset_name_snapshot varchar(200) NOT NULL, asset_category varchar(16) NOT NULL,
 storage_kind varchar(16) NOT NULL, asset_sha256 varchar(64) NOT NULL, created_at timestamptz NOT NULL,
 CONSTRAINT uq_exp_asset_refs_series_alias UNIQUE(series_id,alias)
);
CREATE INDEX ix_exp_asset_refs_series_id ON research_experiment_asset_refs(series_id);
CREATE INDEX ix_exp_asset_refs_asset_id ON research_experiment_asset_refs(asset_id);
""")


def downgrade():
    op.execute("LOCK TABLE research_experiment_series, research_experiments, research_experiment_asset_refs, compute_assets IN ACCESS EXCLUSIVE MODE")
    if op.get_bind().exec_driver_sql("""
SELECT EXISTS(SELECT FROM research_experiment_series WHERE runtime_profile!='cpu-lite'
 OR runner_kind!='python-sandbox-v1' OR timeout_seconds>120 OR verifier_mode!='cpu-lite' OR asset_mounts!='[]')
 OR EXISTS(SELECT FROM compute_assets WHERE origin_type='experiment')
 OR EXISTS(SELECT FROM research_experiment_asset_refs)
 OR EXISTS(SELECT FROM research_experiments WHERE runtime_profile!='cpu-lite' OR helper_files!='[]'
 OR export_bytes<>0 OR num_nonnulls(runtime_image_digest, external_job_id, queue_pool, approved_at,
 failure_category, log_relpath, export_staging_relpath, export_expires_at, exported_asset_id)>0)
""").scalar_one():
        raise RuntimeError("存在 0078 实验、挂载或资产数据，拒绝有损降级")
    op.execute("""
DROP TABLE research_experiment_asset_refs;
ALTER TABLE research_experiments DROP COLUMN exported_asset_id;
ALTER TABLE research_experiments DROP COLUMN export_expires_at;
ALTER TABLE research_experiments DROP COLUMN export_bytes;
ALTER TABLE research_experiments DROP COLUMN export_staging_relpath;
ALTER TABLE research_experiments DROP COLUMN log_relpath;
ALTER TABLE research_experiments DROP COLUMN failure_category;
ALTER TABLE research_experiments DROP COLUMN approved_at;
ALTER TABLE research_experiments DROP COLUMN queue_pool;
ALTER TABLE research_experiments DROP COLUMN external_job_id;
ALTER TABLE research_experiments DROP COLUMN helper_files;
ALTER TABLE research_experiments DROP COLUMN runtime_image_digest;
ALTER TABLE research_experiments DROP COLUMN runtime_profile;
ALTER TABLE research_experiment_series DROP COLUMN asset_mounts;
ALTER TABLE research_experiment_series DROP COLUMN verifier_mode;
ALTER TABLE research_experiment_series DROP COLUMN runtime_profile;
ALTER TABLE research_experiment_series
 DROP CONSTRAINT ck_exp_series_runner, DROP CONSTRAINT ck_exp_series_timeout,
 ADD CONSTRAINT ck_exp_series_runner CHECK(runner_kind IN ('python-sandbox-v1')),
 ADD CONSTRAINT ck_exp_series_timeout CHECK(timeout_seconds BETWEEN 1 AND 120);
ALTER TABLE compute_assets DROP CONSTRAINT ck_compute_assets_origin_type,
 ADD CONSTRAINT compute_assets_origin_type_check CHECK(origin_type IN ('upload','direct_url','huggingface','modelscope'));
""")
