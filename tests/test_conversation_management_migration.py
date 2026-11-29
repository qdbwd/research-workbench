"""0066 只管理会话列，升降级保留旧记录与消息。"""

from uuid import uuid4

from alembic import command
from alembic.config import Config
from sqlalchemy import inspect, text


def test_migration_0066_round_trip_preserves_0065_conversations(_test_database_admin):
    _, engine = _test_database_admin
    assert engine.url.database == "knowledgeops_test"
    schema = "conversation_0066_" + uuid4().hex
    fields = {
        "pinned", "archived_at", "manual_unread", "forked_from_conversation_id", "forked_from_message_id",
    }

    try:
        with engine.begin() as connection:
            connection.execute(text(f'CREATE SCHEMA "{schema}"'))
            connection.execute(text(f'SET LOCAL search_path TO "{schema}"'))
            config = Config("alembic.ini")
            config.attributes["connection"] = connection
            command.upgrade(config, "0065")
            connection.execute(text("INSERT INTO conversations (id,title,created_at) VALUES ('old','历史会话',now())"))
            before = dict(connection.execute(text("SELECT * FROM conversations")).mappings().one())
            assert not fields & before.keys()

            def check_0066():
                assert connection.scalar(text("SELECT version_num FROM alembic_version")) == "0066"
                row = dict(connection.execute(text("SELECT * FROM conversations")).mappings().one())
                assert row == {**before, "pinned": False, "manual_unread": False, "archived_at": None,
                               "forked_from_conversation_id": None, "forked_from_message_id": None}
                inspector = inspect(connection)
                indexes = {item["name"]: item["column_names"] for item in inspector.get_indexes("conversations")}
                assert indexes["ix_conversations_archived_at"] == ["archived_at"]
                assert indexes["ix_conversations_pinned_activity"] == ["pinned", "activity_at"]
                assert not any(fields.intersection(item["constrained_columns"])
                               for item in inspector.get_foreign_keys("conversations"))

            command.upgrade(config, "0066")
            check_0066()
            connection.execute(text("UPDATE conversations SET pinned=true, archived_at=now(), "
                                    "manual_unread=true, forked_from_conversation_id='gone', forked_from_message_id='gone'"))
            command.downgrade(config, "0065")
            assert connection.scalar(text("SELECT version_num FROM alembic_version")) == "0065"
            assert dict(connection.execute(text("SELECT * FROM conversations")).mappings().one()) == before
            assert not {"ix_conversations_archived_at", "ix_conversations_pinned_activity"} & {
                item["name"] for item in inspect(connection).get_indexes("conversations")
            }
            command.upgrade(config, "0066")
            check_0066()
    finally:
        with engine.begin() as connection:
            connection.execute(text(f'DROP SCHEMA IF EXISTS "{schema}" CASCADE'))

