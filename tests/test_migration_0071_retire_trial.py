"""0071 只在隔离库中退役模拟资产，保留历史证据。"""

from uuid import uuid4

import pytest
from alembic import command
from alembic.config import Config
from sqlalchemy import inspect, text
from sqlalchemy.orm import Session
from test_api_worker import client as api_client
from test_api_worker import services as api_services

from knowledgeops_agent.persistence import models as db

client = api_client
services = api_services


def test_removed_routes_and_input(client):
    cid = client.post("/api/conversations", json={}).json()["id"]
    for method, path in [
        ("GET", "research-trial"), ("GET", "research-trial/completed"),
        ("GET", f"conversations/{cid}/trial"), ("GET", "skills/proposals"),
        ("POST", "skills/proposals"), ("POST", "skills/proposals/x/review"),
    ]:
        assert client.request(method, "/api/" + path).status_code == 404
    assert not any("skills/proposals" in path for path in client.app.openapi()["paths"])
    assert client.post("/api/conversations", json={"trial_case": "operations-pilot-v1"}).status_code == 422


def test_0071_active_guard_cleanup_and_roundtrip(_test_database_admin):
    _, engine = _test_database_admin
    schema = "retire_" + uuid4().hex
    with engine.connect() as conn, conn.begin() as transaction:
        conn.execute(text(f'CREATE SCHEMA "{schema}"'))
        conn.execute(text(f'SET LOCAL search_path TO "{schema}"'))
        cfg = Config("alembic.ini")
        cfg.attributes["connection"] = conn
        command.upgrade(cfg, "0070")
        conn.execute(text("INSERT INTO conversations(id,title,trial_case,created_at) VALUES ('c','case','old',now())"))
        for state in ("active", "deleting"):
            conn.execute(text("UPDATE conversations SET deletion_state=:state"), {"state": state})
            with pytest.raises(RuntimeError, match="存在未删除的活跃试用会话"):
                command.upgrade(cfg, "0071")
        conn.execute(text("UPDATE conversations SET deletion_state='deleted'"))
        with Session(conn) as s:
            s.add(db.EmbeddingProfile(profile_id="p", provider="fake", model="offline", dimensions=3))
            s.add(db.RagCollection(id="group", name="测试集合"))
            for i in range(5):
                s.add(db.KnowledgeDocument(id=f"d{i}"))
                s.add(db.Source(id=f"s{i}", identity_key=f"k{i}", title="材料", kind="text"))
                s.flush()
                s.add(db.KnowledgeVersion(id=f"v{i}", document_id=f"d{i}", number=1,
                                          title="文档", body="内容", action="create", root_id="r"))
                s.add(db.SourceVersion(id=f"sv{i}", source_id=f"s{i}", number=1,
                                       content_hash="a" * 64, mime_type="text/plain"))
                s.add(db.SourceUse(source_id=f"s{i}", owner_kind="library", owner_id="default"))
                s.flush()
                s.add(db.SourceSegment(id=f"seg{i}", source_version_id=f"sv{i}", position=0, text="材料", end_offset=2))
                s.add(db.SearchEntry(document_id=f"d{i}", version_id=f"v{i}", vector="abc", normalized_text="abc"))
                s.flush()
                conn.execute(text(
                    "INSERT INTO evidence(id,root_id,knowledge_version_id,start_offset,end_offset,quote,created_at) "
                    "VALUES (:id,'r',:vid,0,2,'内容',now())"
                ), {"id": f"evk{i}", "vid": f"v{i}"})
                conn.execute(text(
                    "INSERT INTO evidence(id,root_id,source_segment_id,start_offset,end_offset,quote,created_at) "
                    "VALUES (:id,'r',:sid,0,2,'材料',now())"
                ), {"id": f"evs{i}", "sid": f"seg{i}"})
                s.add(db.KnowledgeSearchChunk(document_id=f"d{i}", version_id=f"v{i}", chunk_index=0, start=0,
                                               end=2, body_tokens="abc", title_tokens="abc", metadata_tokens=""))
                s.add(db.SourceSearchChunk(segment_id=f"seg{i}", chunk_index=0, start=0, end=2, body_tokens="abc"))
                for kind, asset, version in (("source", f"s{i}", f"sv{i}"), ("knowledge", f"d{i}", f"v{i}")):
                    s.add(db.RagCollectionItem(collection_id="group", asset_kind=kind, asset_id=asset))
                    s.add(db.RagIndexJob(asset_kind=kind, asset_id=asset, version_id=version, status="pending"))
                s.flush()
                vector = dict(chunk_index=0, profile_id="p", embedding=[1, 0, 0], dimensions=3, content_sha256="b" * 64)
                s.add(db.KnowledgeChunkEmbedding(document_id=f"d{i}", version_id=f"v{i}", **vector))
                s.add(db.SourceChunkEmbedding(segment_id=f"seg{i}", **vector))
            s.commit()
        for table in ("knowledge_documents", "sources"):
            conn.execute(text(f"UPDATE {table} SET trial_conversation_id='c' WHERE id NOT LIKE '%4'"))
        command.upgrade(cfg, "0071")
        for table in ("knowledge_documents", "sources"):
            assert conn.scalar(text(f"SELECT count(*) FROM {table} WHERE deleted_at IS NOT NULL")) == 4
            assert conn.scalar(text(f"SELECT count(*) FROM {table} WHERE deleted_at IS NULL AND id LIKE '%4'")) == 1
            assert "trial_conversation_id" not in {c["name"] for c in inspect(conn).get_columns(table)}
        assert conn.execute(text("SELECT document_id FROM search_entries")).scalars().all() == ["d4"]
        assert conn.execute(text("SELECT source_id FROM source_uses")).scalars().all() == ["s4"]
        assert conn.scalar(text("SELECT count(*) FROM evidence")) == 10
        for table in ("knowledge_search_chunks", "knowledge_chunk_embeddings"):
            assert conn.execute(text(f"SELECT document_id FROM {table}")).scalars().all() == ["d4"]
        for table in ("source_search_chunks", "source_chunk_embeddings"):
            assert conn.execute(text(f"SELECT segment_id FROM {table}")).scalars().all() == ["seg4"]
        for table in ("rag_collection_items", "rag_index_jobs"):
            assert sorted(conn.execute(text(f"SELECT asset_id FROM {table}")).scalars()) == ["d4", "s4"]
        command.downgrade(cfg, "0070")
        for table in ("knowledge_documents", "sources"):
            assert f"fk_{table}_trial" in {fk["name"] for fk in inspect(conn).get_foreign_keys(table)}
            assert f"ix_{table}_trial_conversation_id" in {i["name"] for i in inspect(conn).get_indexes(table)}
        command.upgrade(cfg, "0071")
        assert conn.scalar(text("SELECT version_num FROM alembic_version")) == "0071"
        transaction.rollback()
