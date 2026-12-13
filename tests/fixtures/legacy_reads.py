"""显式构造升级前的阅读记录，仅供历史兼容测试。"""

from knowledgeops_agent.persistence.models import Evidence


def legacy_read(service, identity, *, root_id, **kwargs):
    document = hasattr(service, "read_document")
    read = service.read_document if document else service.read_segment
    if not document and "version_id" in kwargs:
        read = service.read_search_hit
    data = read(identity, root_id=root_id, **kwargs)
    with service.sessions.begin() as session:
        row = Evidence(root_id=root_id, source_segment_id=data.get("segment_id"),
                       knowledge_version_id=data.get("knowledge_version_id"),
                       start_offset=data["start"], end_offset=data["end"], quote=data["text"])
        session.add(row)
        session.flush()
        if not document:
            return service.get_evidence(row.id, session=session)
        return {**data, "id": row.id, "evidence_id": row.id,
                "citation": data["object_link"].split("](")[0] + f"](/api/evidence/{row.id})"}
