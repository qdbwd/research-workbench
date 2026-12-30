"""0074 的真迁移、旧提交可读、新提交瘦身及分支资产回收。"""

import hashlib
import json
from datetime import timedelta
from pathlib import Path
from uuid import uuid4

import pytest
from alembic import command
from alembic.config import Config
from sqlalchemy import MetaData, Table, inspect, select, text
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session, load_only
from test_api_worker import client as api_client
from test_api_worker import services as api_services
from test_research_commits import _save_snapshot, _start_snapshot_task

from knowledgeops_agent.app.lifecycle.installed_content import collect_installations
from knowledgeops_agent.app.runs.control import lock_control
from knowledgeops_agent.persistence import models as db
from knowledgeops_agent.persistence.files import FileStore
from knowledgeops_agent.persistence.installations import validate
from knowledgeops_agent.research import experiments

client = api_client
services = api_services

# 取自 9b800bd 的 analyze / _asset_snapshot / _save_snapshot 在隔离 0073 库实写的行，
# 使用原 tests/fixtures/research_retrieval_case.json；新代码只读，不生成期望快照。
_OLD = json.loads(
    (Path(__file__).parent / "fixtures/research_experiment_9b800bd.json").read_text(encoding="utf-8")
)
_EXECUTION = _OLD["research_experiments"]
_SERIES = "research_experiment_series"
_ASSET = "research_experiment_asset"


def _restore_0073(conn, *, upgraded=False):
    conn.execute(text("SET LOCAL TIME ZONE 'UTC'"))
    for table, row in _OLD.items():
        if upgraded and table == "research_experiments":
            row = {**row, "artifacts": []}
            columns = {c["name"] for c in inspect(conn).get_columns(table)}
            if "code_source" in columns:
                # jsonb_populate_record 会显式写 NULL，须补齐当前表的迁移默认值。
                row["code_source"] = "pg_inline"
            if "runtime_profile" in columns:
                row.update(runtime_profile="cpu-lite", helper_files=[], export_bytes=0)
        conn.execute(
            text(f"INSERT INTO {table} SELECT * FROM jsonb_populate_record(NULL::{table}, CAST(:obj AS jsonb))"),
            {"obj": json.dumps(row)},
        )
    conn.execute(text("SET CONSTRAINTS ALL IMMEDIATE"))


def _assert_old_rows(conn, *, upgraded):
    for table, row in _OLD.items():
        [result] = conn.scalars(text(f"SELECT to_jsonb(r) FROM {table} AS r")).all()
        if upgraded and table == "research_experiments":
            assert result["artifacts"] == []
            assert all(result[k] is None for k in result.keys() - row.keys() - {"artifacts"})
            result = {k: result[k] for k in row}
        assert result == row


def test_e01_nonempty_0073_0074_0073_0074_legacy_readback(_test_database_admin):
    _, engine = _test_database_admin
    assert engine.url.database == "knowledgeops_test"
    schema = "exp37_" + uuid4().hex
    with engine.connect() as conn, conn.begin() as tx:
        assert conn.scalar(text("SELECT current_database()")) == "knowledgeops_test"
        conn.execute(text(f'CREATE SCHEMA "{schema}"'))
        conn.execute(text(f'SET LOCAL search_path TO "{schema}"'))
        cfg = Config("alembic.ini")
        cfg.attributes["connection"] = conn
        command.upgrade(cfg, "0073")
        _restore_0073(conn)
        _assert_old_rows(conn, upgraded=False)

        for turn in range(2):
            command.upgrade(cfg, "0074")
            assert conn.scalar(text("SELECT version_num FROM alembic_version")) == "0074"
            _assert_old_rows(conn, upgraded=True)
            inspector = inspect(conn)
            assert not any("baseline_experiment_id" in fk["constrained_columns"]
                           for fk in inspector.get_foreign_keys(_SERIES, schema=schema))
            for table in (_SERIES, "research_experiments"):
                model = db.Base.metadata.tables[table]
                assert {c["name"] for c in inspector.get_columns(table, schema=schema)} == set(
                    model.columns.keys()
                ) - (
                    {"runtime_profile", "design_plan", "asset_mounts", "verifier_mode",
                     "verifier_commit_sha", "code_repo_initialized_at", "verifier_precheck"}
                    if table == _SERIES
                    else {
                        "code_source", "code_commit_sha", "coding_delegation_id", "coding_agent_label",
                        "export_bytes",
                        "runtime_image_digest",
                        "external_job_id",
                        "queue_pool",
                        "helper_files",
                        "export_staging_relpath",
                        "exported_asset_id",
                        "failure_category",
                        "export_expires_at",
                        "runtime_profile",
                        "approved_at",
                        "log_relpath",
                    }
                )
                assert {i["name"] for i in inspector.get_indexes(table, schema=schema)} == {i.name for i in model.indexes} - {'ix_exp_active_pool', 'ix_exp_export_expires', 'ix_exp_external_job_id', 'ix_exp_queue_fifo'}
            with Session(conn) as session:
                old = session.scalar(
                    select(db.ResearchExperiment).options(
                        load_only(
                            *[
                                getattr(db.ResearchExperiment, c["name"])
                                for c in inspector.get_columns(
                                    "research_experiments", schema=schema
                                )
                            ]
                        )
                    )
                )
                assert old.series_id is None and old.artifacts == []
                view = experiments.view(old)
                assert view["legacy"] is True and view["question"] == old.specification["question"]
                assert view["result"] == old.receipt["output"]
            if turn == 0:
                command.downgrade(cfg, "0073")
                assert conn.scalar(text("SELECT version_num FROM alembic_version")) == "0073"
                assert conn.scalar(text("SELECT to_regclass('research_experiment_series')")) is None
                _assert_old_rows(conn, upgraded=False)
        _assert_0074_checks(conn)
        tx.rollback()


def _assert_0074_checks(conn):
    """验证实际 Alembic 约束，而非仅以 create_all 代理验证。"""
    series = _series(_EXECUTION["branch_id"])
    with Session(conn) as session:
        # 在当前 0074 schema 上反射两张表，只按历史 DDL 写入；不运行当前 ORM 的列默认值。
        schema_0074 = MetaData()
        series_0074 = Table(_SERIES, schema_0074, autoload_with=conn, resolve_fks=False)
        attempts_0074 = Table("research_experiments", schema_0074, autoload_with=conn, resolve_fks=False)
        now = db.utcnow()

        def insert_fixture(table, row, **required):
            values = {key: value for key, value in vars(row).items() if key in table.c}
            session.execute(table.insert().values({**required, **values}))

        insert_fixture(series_0074, series, runner_kind="python-sandbox-v1", created_at=now, updated_at=now)
        session.flush()

        def insert_attempt(row):
            insert_fixture(attempts_0074, row, created_at=now)

        insert_attempt(_attempt(series, _EXECUTION["source_revision_id"], 1))
        session.flush()
        for key, value in (("timeout_seconds", 0), ("timeout_seconds", 121),
                           ("runner_kind", "other"), ("status", "running")):
            with pytest.raises(IntegrityError), session.begin_nested():
                session.execute(db.ResearchExperimentSeries.__table__.update().where(
                    db.ResearchExperimentSeries.id == series.id
                ).values(**{key: value}))
                session.flush()
        for number, verdict in ((1, "keep"), (2, "untrusted")):
            with pytest.raises(IntegrityError), session.begin_nested():
                row = _attempt(series, _EXECUTION["source_revision_id"], number)
                row.verdict = verdict
                insert_attempt(row)
                session.flush()


def test_e01_legacy_http_read_only_and_e09_old_fork_does_not_copy_script(client, services):
    with services.sessions.begin() as session:
        _restore_0073(session.connection(), upgraded=True)
    base = "/api/research-tasks/" + _OLD["research_tasks"]["id"]
    main = base + "/branches/" + _OLD["research_branches"]["id"]
    previous = _OLD["research_commits"]
    old_path = main + "/commits/" + previous["id"]
    old = client.get(old_path).json()
    assert old["snapshot_hash"] == previous["snapshot_hash"]
    assert old["snapshot"]["experiments"] == previous["snapshot"]["experiments"]
    assert not client.get(main + "/working-diff").json()["has_changes"]
    [item] = client.get(base + "/experiments").json()["items"]
    assert item["legacy"] is True and item["result"] == _EXECUTION["receipt"]["output"]
    path = base + "/experiments/" + item["id"]
    assert client.get(path).json()["legacy"] is True
    response = client.post(path, json={
        "operation_id": "no-legacy-execution", "action": "reproduce",
        "expected_control_version": 1, "expected_revision_id": _EXECUTION["source_revision_id"],
    })
    assert response.status_code == 409, response.text
    fork = _fork(client, base, previous)
    fresh = _save_snapshot(client, base + "/branches/" + fork["id"], "new-commit")
    [copy] = fresh["snapshot"]["experiments"]
    assert copy["specification"]["question"] == item["question"]
    assert copy["script_sha256"] == _EXECUTION["specification"]["script_sha256"]
    assert not {"input", "script"} & copy["specification"].keys()
    assert "query_token_overlap" not in json.dumps(copy)
    assert client.get(old_path).json() == old
    with services.sessions() as session:
        assert session.scalars(select(db.ResearchExperiment.id)).all() == [item["id"]]


def _fork(client, base, commit):
    result = client.post(base + "/branches", json={
        "operation_id": "fork", "source_commit_id": commit["id"], "name": "旁支",
        "conversation_mode": "none",
    })
    assert result.status_code == 201, result.text
    return result.json()


def _series(branch_id):
    identity = db.new_id()
    return db.ResearchExperimentSeries(
        id=identity, branch_id=branch_id, target_node_id="node", title="命中率", goal="验证策略",
        verifier_key=f"research/experiments/{identity}/verifier.py", verifier_sha256="a" * 64,
        metric_spec={"primary_metric": "hit", "direction": "maximize", "constraints": []},
        status="locked", locked_at=db.utcnow(),
    )


def _attempt(series, revision_id, number):
    identity = db.new_id()
    return db.ResearchExperiment(
        id=identity, branch_id=series.branch_id, source_revision_id=revision_id, source_control_version=1,
        propose_run_id=db.new_id(), series_id=series.id, target_node_id=series.target_node_id,
        iteration_no=number, status="completed", verdict="keep", hypothesis_delta="调整阈值",
        specification={"question": series.title, "evidence_ids": []},
        script_key=f"research/experiments/{series.id}/runs/{identity}/experiment.py",
        script_sha256="c" * 64, metrics={"primary_value": 0.95, "values": {"hit": 0.95}},
    )


def test_e09_new_snapshot_only_metadata_metrics_and_pointers(client, services):
    _, task, _, main = _start_snapshot_task(client)
    _save_snapshot(client, main, "before-series")
    series = _series(task["main_branch_id"])
    marker = "NEVER_COPY_" * 10000
    with services.sessions.begin() as session:
        branch = session.get(db.ResearchBranch, series.branch_id)
        series.input_manifest = [{"name": "sample.txt", "storage_key": "key", "sha256": "b" * 64,
                                  "content": marker}]
        series.auto_loop_config = {"enabled": True, "root": marker}
        session.add(series)
        session.flush()
        row = _attempt(series, branch.head_revision_id, 1)
        row.specification.update({"input": marker, "script": marker, "verifier_script": marker})
        row.receipt = {"stdout": marker, "stderr": marker}
        row.artifacts = [{"name": "stdout.log", "storage_key": "log", "sha256": "d" * 64, "body": marker}]
        series.baseline_experiment_id = row.id
        session.add(row)
    saved = _save_snapshot(client, main, "after-series")
    with services.sessions() as session:
        snapshot = session.get(db.ResearchCommit, saved["id"]).snapshot
        [frozen] = snapshot["experiment_series"]
        [attempt] = snapshot["experiments"]
        assert "NEVER_COPY_" not in json.dumps(snapshot)
        assert frozen["baseline_experiment_id"] == row.id and frozen["verifier_key"] == series.verifier_key
        assert frozen["verifier_sha256"] == series.verifier_sha256
        assert frozen["input_manifest"][0]["sha256"] == "b" * 64
        assert attempt["script_key"] == row.script_key and attempt["script_sha256"] == row.script_sha256
        assert attempt["metrics"] == row.metrics and attempt["verdict"] == "keep"
        assert attempt["artifacts"][0]["storage_key"] == "log"
    assert not client.get(main + "/working-diff").json()["has_changes"]
    with services.sessions.begin() as session:
        session.get(db.ResearchExperimentSeries, series.id).status = "archived"
    diff = client.get(main + "/working-diff").json()
    assert diff["has_changes"] and diff["difference"]["experiment_series"][0]["id"] == series.id


def test_e12_delete_branch_clears_series_parents_and_only_unreferenced_files(client, services, tmp_path):
    store = FileStore(tmp_path / "workspace")
    services.sessions.configure(info={**services.sessions.kw.get("info", {}), "file_store": store})
    _, _, base, main = _start_snapshot_task(client)
    fork = _fork(client, base, _save_snapshot(client, main, "root"))
    branch, head = fork["id"], fork["head"]["id"]
    series = _series(branch)
    first = _attempt(series, head, 1)
    second = _attempt(series, head, 2)
    second.script_key = first.script_key
    second.parent_experiment_id = second.reproduced_from = first.id
    second.status, second.verdict = "approved", None
    series.baseline_experiment_id = first.id
    prefix = f"research/experiments/{series.id}"

    def install(session, key, data):
        return store.put_bytes(key, data, session=session, purpose=_ASSET)

    def sweep():
        with services.sessions.begin() as session:
            lock_control(session)
            return collect_installations(session, store.root, now=db.utcnow() + timedelta(days=2))

    with services.sessions.begin() as session:
        series.verifier_sha256 = install(session, series.verifier_key, b"# verifier")
        data = b"frozen"
        input_key = prefix + "/inputs/" + hashlib.sha256(data).hexdigest()
        series.input_manifest = [{"storage_key": input_key, "sha256": install(session, input_key, data)}]
        session.add(series)
        session.flush()
        second.script_sha256 = first.script_sha256 = install(session, first.script_key, b"# experiment")
        log = f"{prefix}/runs/{first.id}/stdout.log"
        first.artifacts = [{"storage_key": log, "sha256": install(session, log, b"result")}]
        session.add(first)
        session.flush()
        session.add(second)
    orphan = f"{prefix}/runs/{second.id}/stderr.log"
    with services.sessions.begin() as session:
        install(session, orphan, b"not committed")
        session.rollback()
    result = sweep()
    assert result["registered"] == 4 and result["removed"] == 1 and not store.path(orphan).exists()
    url = f"{base}/branches/{branch}/delete"
    body = {"operation_id": "remove", "expected_revision_id": head}
    assert client.post(url, json=body).status_code == 409
    keys = (series.verifier_key, first.script_key, input_key, log)
    assert all(store.path(key).exists() for key in keys)
    with services.sessions.begin() as session:
        session.get(db.ResearchExperiment, second.id).status = "cancelled"
    result = client.post(url, json=body)
    assert result.status_code == 200, result.text
    assert client.post(url, json=body).json() == result.json()
    with services.sessions() as session:
        assert session.get(db.ResearchBranch, branch) is None
        assert session.get(db.ResearchExperimentSeries, series.id) is None
        assert session.get(db.ResearchExperiment, first.id) is None
        assert session.get(db.ResearchExperiment, second.id) is None
    assert sweep()["removed"] == 4
    assert not any(store.path(key).exists() for key in keys)


def test_experiment_installation_rejects_unknown_path_or_digest():
    prefix = f"research/experiments/{db.new_id()}"
    digest = "f" * 64
    run = f"{prefix}/runs/{db.new_id()}"
    validate(_ASSET, f"{run}/{digest}.png", digest)
    for key in (prefix + "/../verifier.py", prefix + "/inputs/" + "a" * 64,
                run + "/unapproved.py", run + "/" + "a" * 64 + ".csv"):
        with pytest.raises(ValueError):
            validate(_ASSET, key, digest)


def test_experiment_installation_is_immutable_and_does_not_follow_links(business_sessions, tmp_path):
    store = FileStore(tmp_path)
    sid = db.new_id()
    key = f"research/experiments/{sid}/verifier.py"
    with business_sessions.begin() as session:
        def put(payload):
            return store.put_bytes(key, payload, session=session, purpose=_ASSET)

        # 即使链接指向工作区内也不允许通过实验写入覆盖普通用户文件。
        private = tmp_path / "user-data"
        private.mkdir()
        parent = tmp_path / "research" / "experiments"
        parent.mkdir(parents=True)
        (parent / sid).symlink_to(private, target_is_directory=True)
        with pytest.raises(ValueError):
            put(b"verifier")
        assert not list(private.iterdir())
        (parent / sid).unlink()
        (parent / sid).mkdir()
        target = private / "user.py"
        target.write_bytes(b"verifier")
        (tmp_path / key).symlink_to(target)
        with pytest.raises(ValueError):
            put(b"verifier")
        assert target.read_bytes() == b"verifier"
        (tmp_path / key).unlink()
        digest = put(b"verifier")
        assert digest == put(b"verifier") == hashlib.sha256(b"verifier").hexdigest()
        with pytest.raises(ValueError):
            put(b"modified")
        assert (tmp_path / key).read_bytes() == b"verifier"
