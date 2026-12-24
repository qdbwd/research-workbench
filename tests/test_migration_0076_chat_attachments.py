"""0075 实表非空往返，降级只删除附件域。"""

from uuid import uuid4

import pytest
from alembic import command
from alembic.config import Config
from alembic.script import ScriptDirectory
from sqlalchemy import inspect, text
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from knowledgeops_agent.app.lifecycle.installed_content import _registered
from knowledgeops_agent.persistence import models as db
from knowledgeops_agent.persistence.files import FileStore
from knowledgeops_agent.persistence.installations import validate


def test_m01_roundtrip(_test_database_admin, tmp_path):
    _, engine = _test_database_admin
    assert engine.url.database == "knowledgeops_test"
    cfg = Config("alembic.ini")
    assert ScriptDirectory.from_config(cfg).get_current_head() == "0079"
    schema = "exec45_" + uuid4().hex
    with engine.connect() as conn, conn.begin() as tx:
        conn.execute(text(f'CREATE SCHEMA "{schema}"'))
        conn.execute(text(f'SET LOCAL search_path TO "{schema}"'))
        cfg.attributes["connection"] = conn
        command.upgrade(cfg, "0075")
        store = FileStore(tmp_path)
        with Session(conn, info={"file_store": store}) as s:
            s.add(db.Conversation(id="c"))
            s.flush()
            s.add(
                db.Run(
                    id="r",
                    root_id="r",
                    checkpoint_id="r",
                    conversation_id="c",
                    kind="chat",
                    task="old",
                    status="completed",
                    budgets={},
                )
            )
            s.flush()
            s.add(
                db.ChatMessage(id="m", conversation_id="c", run_id="r", role="user", content="old")
            )
            s.commit()
        digest = "a" * 64
        key = f"attachments/aa/{digest}.png"
        for step in range(2):
            command.upgrade(cfg, "0076")
            assert conn.scalar(text("select content from chat_messages")) == "old"
            with Session(conn, info={"file_store": store}) as s:
                assert not _registered(s, store.root, "chat_attachment", key)
                s.add(
                    db.ChatAttachment(
                        id="a",
                        conversation_id="c",
                        storage_key=key,
                        sha256=digest,
                        filename="a.png",
                        mime_type="image/png",
                        bytes_size=42,
                        width=1,
                        height=1,
                        status="attached",
                    )
                )
                s.flush()
                s.add(
                    db.ChatMessageAttachment(
                        message_id="m", attachment_id="a", conversation_id="c", position=0
                    )
                )
                s.flush()
                assert _registered(s, store.root, "chat_attachment", key)
                s.commit()
            for change in [
                "kind='other'",
                "width=null",
                "height=0",
                "bytes_size=10485761",
                "status='lost'",
                "position=5",
                "position=-1",
            ]:
                table = (
                    "chat_message_attachments"
                    if change.startswith("position")
                    else "chat_attachments"
                )
                with pytest.raises(IntegrityError), conn.begin_nested():
                    conn.execute(text(f"update {table} set {change}"))
            conn.execute(text("update chat_attachments set kind='document',width=null,height=null"))
            if not step:
                command.downgrade(cfg, "0075")
                assert not {"chat_attachments", "chat_message_attachments"} & set(
                    inspect(conn).get_table_names(schema=schema)
                )
        tx.rollback()


def test_m01_path():
    digest = "ab" * 32
    key = f"attachments/ab/{digest}.png"
    validate("chat_attachment", key, digest)
    for bad in [
        key.replace("/ab/", "/aa/"),
        key.replace(digest, "0" * 64),
        "../" + key,
        key + ".txt",
    ]:
        with pytest.raises(ValueError):
            validate("chat_attachment", bad, digest)
