"""B01 使用 e0f458c 的 create_task、create_series 和 authorize 在隔离 PG 实写的旧行。"""

import json
from pathlib import Path
from uuid import uuid4

from alembic import command
from alembic.config import Config
from sqlalchemy import inspect, text
from sqlalchemy.orm import sessionmaker

from knowledgeops_agent.app.runs.service import RunService
from knowledgeops_agent.persistence.files import FileStore
from knowledgeops_agent.persistence.models import ResearchExperiment, ResearchExperimentSeries
from knowledgeops_agent.research import experiment_assets as assets
from knowledgeops_agent.research import experiments
from knowledgeops_agent.research.runners import _payload


def test_b01_nonempty_roundtrip_and_recovery(_test_database_admin, tmp_path):
    _, engine = _test_database_admin
    assert engine.url.database == "knowledgeops_test"
    sample = json.loads(
        (Path(__file__).parent / "fixtures/research_e0f458c_0074.json").read_text(encoding="utf8")
    )
    sid = sample["research_experiment_series"][0]["id"]
    rid = sample["runs"][0]["id"]
    schema = "exec38_" + uuid4().hex
    with engine.connect() as conn, conn.begin() as tx:
        conn.execute(text(f'CREATE SCHEMA "{schema}"'))
        conn.execute(text(f'SET LOCAL search_path TO "{schema}"'))
        cfg = Config("alembic.ini")
        cfg.attributes["connection"] = conn
        command.upgrade(cfg, "0074")
        for table in (
            "conversations",
            "research_tasks",
            "research_branches",
            "research_revisions",
            "research_maps",
            "research_branch_conversations",
            "research_experiment_series",
            "research_permits",
            "runs",
        ):
            for row in sample[table]:
                # 未复制无关会话续接表，仅解除会话到该表的外键。旧 Run 与系列 JSON 原样装载。
                if table == "conversations":
                    row = {**row, "latest_snapshot_id": None}
                conn.execute(
                    text(
                        f"INSERT INTO {table} SELECT * FROM jsonb_populate_record(NULL::{table},CAST(:row AS jsonb))"
                    ),
                    {"row": json.dumps(row)},
                )
        conn.execute(text("SET CONSTRAINTS ALL IMMEDIATE"))
        assert conn.scalar(text("select count(*) from research_permits")) == 1

        def structure():
            meta = inspect(conn)
            return [
                fn("research_permits", schema=schema)
                for fn in (
                    meta.get_pk_constraint,
                    meta.get_foreign_keys,
                    meta.get_check_constraints,
                    meta.get_indexes,
                )
            ]

        before = structure()
        for step in range(2):
            command.upgrade(cfg, "0075")
            assert conn.scalar(text("select version_num from alembic_version")) == "0075"
            meta = inspect(conn)
            assert not meta.has_table("research_permits", schema=schema)
            assert "research_accounted_ms" not in {
                c["name"] for c in meta.get_columns("runs", schema=schema)
            }
            assert (
                conn.scalar(text("select input_data from runs")) == sample["runs"][0]["input_data"]
            )
            assert (
                conn.scalar(
                    text(
                        "select count(*) from research_experiment_series where design_plan is null"
                    )
                )
                == 1
            )
            if step == 0:
                command.downgrade(cfg, "0074")
                assert structure() == before
                assert conn.scalar(text("select count(*) from research_permits")) == 0
                assert conn.scalar(text("select research_accounted_ms from runs")) == 0
                assert "design_plan" not in {
                    c["name"]
                    for c in inspect(conn).get_columns("research_experiment_series", schema=schema)
                }
        # 历史 DDL 断言完成后再使用当前 ORM 读取真实旧行。
        command.upgrade(cfg, "0079")
        store = FileStore(tmp_path / "files")
        sessions = sessionmaker(
            conn,
            expire_on_commit=False,
            join_transaction_mode="create_savepoint",
            info={"file_store": store},
        )
        jobs = RunService(sessions)
        assert (
            jobs.get_run(rid)["input"]["research"]["permit_id"]
            == sample["research_permits"][0]["id"]
        )
        assert jobs.recover_on_startup() == 1
        assert jobs.resume(rid)["status"] == "queued"
        assert jobs.claim("restored", run_id=rid, generation=2)
        jobs.cancel(rid)
        with sessions.begin() as session:
            series = session.get(ResearchExperimentSeries, sid)
            view = experiments.series_view(session, series)
            assert (
                view["design_plan"] is None and view["input_manifest"][0]["visibility"] == "shared"
            )
            assert "visibility" not in series.input_manifest[0]
            for key, content in [
                (series.verifier_key, sample["verifier"].encode()),
                (series.input_manifest[0]["storage_key"], b"[]"),
            ]:
                store.put_bytes(key, content, session=session, purpose="research_experiment_asset")
            key, digest = assets.put_script(session, sid, "print(1)", str(uuid4()))
            row = ResearchExperiment(
                id=str(uuid4()),
                script_key=key,
                script_sha256=digest,
                specification={
                    "input_sha256": assets.sha(assets.canonical(series.input_manifest)),
                    "metric_sha256": assets.sha(assets.canonical(series.metric_spec)),
                    "verifier_sha256": series.verifier_sha256,
                    "script_sha256": digest,
                },
            )
            packet = json.loads(_payload(assets.request_for(session, series, row)))
            assert (
                packet["inputs"][0]["visibility"] == "shared"
                and packet["inputs"][0]["name"] == "sample.json"
            )
        tx.rollback()
