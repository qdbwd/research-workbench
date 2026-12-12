"""退役模拟会话。降级仅恢复结构，不复活已清退的模拟资产。"""

import sqlalchemy as sa
from alembic import op

revision = "0071"
down_revision = "0070"
branch_labels = None
depends_on = None


def upgrade():
    # 锁定旧写入口，避免检查通过后并发创建新模拟会话或挂入新资产。
    op.execute("LOCK TABLE conversations, knowledge_documents, sources IN SHARE ROW EXCLUSIVE MODE")
    if op.get_bind().scalar(sa.text(
        "SELECT 1 FROM conversations WHERE trial_case IS NOT NULL AND deletion_state != 'deleted' LIMIT 1"
    )):
        raise RuntimeError("存在未删除的活跃试用会话，请先删除后再执行 0071 迁移。")

    docs = "SELECT id FROM knowledge_documents WHERE trial_conversation_id IS NOT NULL"
    versions = f"SELECT id FROM knowledge_versions WHERE document_id IN ({docs})"
    sources = "SELECT id FROM sources WHERE trial_conversation_id IS NOT NULL"
    # 材料索引以分段为键。版本、分段和 Evidence 外键链保持不动。
    segments = (f"SELECT s.id FROM source_segments s JOIN source_versions v ON v.id=s.source_version_id "
                f"WHERE v.source_id IN ({sources})")
    op.execute(f"DELETE FROM knowledge_chunk_embeddings WHERE version_id IN ({versions})")
    op.execute(f"DELETE FROM knowledge_search_chunks WHERE document_id IN ({docs}) OR version_id IN ({versions})")
    op.execute(f"DELETE FROM search_entries WHERE document_id IN ({docs})")
    op.execute(f"DELETE FROM source_chunk_embeddings WHERE segment_id IN ({segments})")
    op.execute(f"DELETE FROM source_search_chunks WHERE segment_id IN ({segments})")
    op.execute(f"DELETE FROM source_uses WHERE source_id IN ({sources})")
    for table, kind, ids in (("knowledge_documents", "knowledge", docs), ("sources", "source", sources)):
        for projection in ("rag_collection_items", "rag_index_jobs"):
            op.execute(f"DELETE FROM {projection} WHERE asset_kind='{kind}' AND asset_id IN ({ids})")
        op.execute(f"UPDATE {table} SET deleted_at=COALESCE(deleted_at, CURRENT_TIMESTAMP) "
                   "WHERE trial_conversation_id IS NOT NULL")
        op.drop_index(f"ix_{table}_trial_conversation_id", table_name=table)
        op.drop_constraint(f"fk_{table}_trial", table, type_="foreignkey")
        op.drop_column(table, "trial_conversation_id")
    op.drop_column("conversations", "trial_case")


def downgrade():
    op.add_column("conversations", sa.Column("trial_case", sa.String(80)))
    for table in ("sources", "knowledge_documents"):
        op.add_column(table, sa.Column("trial_conversation_id", sa.String(36)))
        op.create_foreign_key(f"fk_{table}_trial", table, "conversations", ["trial_conversation_id"], ["id"])
        op.create_index(f"ix_{table}_trial_conversation_id", table, ["trial_conversation_id"])
