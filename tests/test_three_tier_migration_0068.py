"""迁移 0068 非空往返与全局引用图归零静态守卫。"""

from pathlib import Path
from uuid import uuid4

from alembic import command
from alembic.config import Config
from sqlalchemy import inspect, text

from knowledgeops_agent.persistence import models as db


def test_migration_0068_round_trip_and_backfill(_test_database_admin):
    _, engine = _test_database_admin
    assert engine.url.database == "knowledgeops_test"
    schema = "storage_0068_" + uuid4().hex

    try:
        with engine.begin() as connection:
            connection.execute(text(f'CREATE SCHEMA "{schema}"'))
            connection.execute(text(f'SET LOCAL search_path TO "{schema}"'))
            config = Config("alembic.ini")
            config.attributes["connection"] = connection
            command.upgrade(config, "0067")

            # 准备 0067 非空业务与废弃引用图数据
            conv_normal = str(uuid4())
            conv_trial = str(uuid4())
            src_chat_only = str(uuid4())
            src_already_lib = str(uuid4())
            src_deleted = str(uuid4())
            src_trial = str(uuid4())
            run_id = str(uuid4())
            art_id = str(uuid4())

            connection.execute(
                text(
                    "INSERT INTO conversations (id, title, created_at) VALUES (:id, '普通会话', now())"
                ),
                {"id": conv_normal},
            )
            connection.execute(
                text(
                    "INSERT INTO conversations (id, title, trial_case, created_at) "
                    "VALUES (:id, '试用会话', 'case-1', now())"
                ),
                {"id": conv_trial},
            )
            connection.execute(
                text(
                    "INSERT INTO sources (id, identity_key, title, kind, ownership_known, created_at) "
                    "VALUES (:id, :key, '历史纯会话材料', 'text', true, now())"
                ),
                {"id": src_chat_only, "key": f"text:{src_chat_only}"},
            )
            connection.execute(
                text(
                    "INSERT INTO source_uses (source_id, owner_kind, owner_id, created_at) "
                    "VALUES (:sid, 'conversation', :cid, now())"
                ),
                {"sid": src_chat_only, "cid": conv_normal},
            )
            connection.execute(
                text(
                    "INSERT INTO sources (id, identity_key, title, kind, ownership_known, created_at) "
                    "VALUES (:id, :key, '已有库材料', 'text', true, now())"
                ),
                {"id": src_already_lib, "key": f"text:{src_already_lib}"},
            )
            connection.execute(
                text(
                    "INSERT INTO source_uses (source_id, owner_kind, owner_id, created_at) "
                    "VALUES (:sid, 'library', 'default', now())"
                ),
                {"sid": src_already_lib},
            )
            connection.execute(
                text(
                    "INSERT INTO sources (id, identity_key, title, kind, ownership_known, deleted_at, created_at) "
                    "VALUES (:id, :key, '已删材料', 'text', true, now(), now())"
                ),
                {"id": src_deleted, "key": f"deleted:{src_deleted}"},
            )
            connection.execute(
                text(
                    "INSERT INTO sources (id, identity_key, title, kind, ownership_known, trial_conversation_id, created_at) "
                    "VALUES (:id, :key, '试用材料', 'text', true, :tcid, now())"
                ),
                {"id": src_trial, "key": f"trial:{conv_trial}:text:{src_trial}", "tcid": conv_trial},
            )
            connection.execute(
                text(
                    "INSERT INTO source_uses (source_id, owner_kind, owner_id, created_at) "
                    "VALUES (:sid, 'conversation', :cid, now())"
                ),
                {"sid": src_trial, "cid": conv_trial},
            )
            connection.execute(
                text(
                    "INSERT INTO runs (id, root_id, checkpoint_id, conversation_id, kind, task, input_data, budgets, outcome, status, cancel_requested, tool_calls, searches, active_ms, event_sequence, created_at) "
                    "VALUES (:id, :id, :id, :cid, 'agent', '测试任务', '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, 'completed', false, 0, 0, 0, 0, now())"
                ),
                {"id": run_id, "cid": conv_normal},
            )
            connection.execute(
                text(
                    "INSERT INTO run_artifacts (id, run_id, kind, content_hash, content, created_at) "
                    "VALUES (:id, :rid, 'tool_result', :h, '内容', now())"
                ),
                {"id": art_id, "rid": run_id, "h": "a" * 64},
            )
            connection.execute(
                text(
                    "INSERT INTO asset_references (owner_kind, owner_id, target_node, origin_node) "
                    "VALUES ('message', 'm1', 'source:s1', 'message:m1')"
                )
            )
            connection.execute(
                text(
                    "INSERT INTO artifact_retention_references (artifact_id, owner_kind, owner_id, reason, created_at) "
                    "VALUES (:aid, 'run', :rid, 'content_reference', now())"
                ),
                {"aid": art_id, "rid": run_id},
            )
            connection.execute(
                text(
                    "INSERT INTO maintenance_state (name, cursor, next_scan_at, updated_at) "
                    "VALUES ('asset-references-v6', '{\"complete\": true}'::jsonb, now(), now()), "
                    "('lifecycle-scan-v1', '{\"phase\": \"workspace\", \"after\": \"x\"}'::jsonb, now(), now())"
                )
            )

            def verify_0068():
                assert connection.scalar(text("SELECT version_num FROM alembic_version")) == "0068"
                tables = set(inspect(connection).get_table_names(schema=schema))
                assert "asset_references" not in tables
                assert "artifact_retention_references" not in tables
                assert (
                    connection.scalar(
                        text("SELECT count(*) FROM maintenance_state WHERE name LIKE 'asset-references-v%'")
                    )
                    == 0
                )
                scan_phase = connection.scalar(
                    text("SELECT cursor->>'phase' FROM maintenance_state WHERE name = 'lifecycle-scan-v1'")
                )
                assert scan_phase == "adopt"
                lib_sources = set(
                    connection.scalars(
                        text(
                            "SELECT source_id FROM source_uses "
                            "WHERE owner_kind = 'library' AND owner_id = 'default'"
                        )
                    )
                )
                assert src_chat_only in lib_sources
                assert src_already_lib in lib_sources
                assert src_deleted not in lib_sources
                assert src_trial not in lib_sources

            # 0067 -> 0068
            command.upgrade(config, "0068")
            verify_0068()

            # 0068 -> 0067
            command.downgrade(config, "0067")
            assert connection.scalar(text("SELECT version_num FROM alembic_version")) == "0067"
            inspector = inspect(connection)
            tables = set(inspector.get_table_names(schema=schema))
            assert "asset_references" in tables
            assert "artifact_retention_references" in tables
            ar_indexes = {item["name"] for item in inspector.get_indexes("asset_references", schema=schema)}
            assert {"ix_asset_references_origin", "ix_asset_references_target"} <= ar_indexes
            arr_indexes = {
                item["name"] for item in inspector.get_indexes("artifact_retention_references", schema=schema)
            }
            assert "ix_artifact_retention_owner" in arr_indexes
            # 降级不删任何业务数据
            assert connection.scalar(text("SELECT count(*) FROM sources")) == 4

            # 再塞回旧状态测试第二次 0067 -> 0068 幂等
            connection.execute(
                text(
                    "UPDATE maintenance_state SET cursor = '{\"phase\": \"assets\"}'::jsonb "
                    "WHERE name = 'lifecycle-scan-v1'"
                )
            )
            command.upgrade(config, "0068")
            verify_0068()
    finally:
        with engine.begin() as connection:
            connection.execute(text(f'DROP SCHEMA IF EXISTS "{schema}" CASCADE'))


def test_reference_graph_modules_and_symbols_are_completely_removed():
    src_root = Path(__file__).resolve().parents[1] / "backend" / "src" / "knowledgeops_agent"
    removed_files = [
        src_root / "app" / "lifecycle" / "catalog.py",
        src_root / "app" / "lifecycle" / "asset_references.py",
        src_root / "app" / "lifecycle" / "references.py",
        src_root / "app" / "lifecycle" / "workspace.py",
        src_root / "app" / "lifecycle" / "promotion.py",
    ]
    for path in removed_files:
        assert not path.exists(), f"deprecated reference graph module still exists: {path}"

    assert not hasattr(db, "AssetReference")
    assert not hasattr(db, "ArtifactRetentionReference")
    assert "asset_references" not in db.Base.metadata.tables
    assert "artifact_retention_references" not in db.Base.metadata.tables

    forbidden = (
        "install_reference_tracking",
        "replace_references",
        "replace_asset_references",
        "ReferenceCatalog",
        "AssetReference",
        "ArtifactRetentionReference",
        "pin_checkpoint_artifacts",
        "promote_material",
        "scan_workspace_references",
        "refresh_workspace_references",
    )
    violations: list[str] = []
    for py_file in sorted(src_root.rglob("*.py")):
        content = py_file.read_text(encoding="utf-8")
        for line_no, line in enumerate(content.splitlines(), 1):
            for symbol in forbidden:
                if symbol in line:
                    violations.append(f"{py_file.relative_to(src_root)}:{line_no} -> {symbol}")
    assert violations == [], "forbidden reference graph symbols remain:\n" + "\n".join(violations)
