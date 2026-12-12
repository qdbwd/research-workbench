"""重建历史仅有 conversation 归属的材料，验证旧数据的读侧范围。"""

from sqlalchemy import delete

from knowledgeops_agent.persistence.models import RagIndexJob, SourceUse


def conversation_only(sessions, source, conversation_id):
    with sessions.begin() as session:
        session.execute(delete(SourceUse).where(SourceUse.source_id == source["id"]))
        session.add(SourceUse(source_id=source["id"], owner_kind="conversation", owner_id=conversation_id))
        session.execute(delete(RagIndexJob).where(RagIndexJob.asset_kind == "source", RagIndexJob.asset_id == source["id"]))
