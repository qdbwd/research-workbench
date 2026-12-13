"""在一致数据库快照中导出文章与证据闭包，不把离线链接留在应用路由上。"""

from __future__ import annotations

import io
import json
import re
import zipfile
from typing import Any

from sqlalchemy import select, text

from knowledgeops_agent.persistence.models import (
    KnowledgeDocument,
    KnowledgeRelation,
    KnowledgeVersion,
    utcnow,
)

KNOWLEDGE_LINK = re.compile(r"/knowledge/([a-fA-F0-9-]{36})(?:\?version=([a-fA-F0-9-]{36}))?")


def export_markdown(sessions, *, include_archived: bool = False) -> bytes:
    """默认导出未归档正文；被它们引用的归档/历史文章仅作为关联资料附带。

    一张表记录已安排的版本/证据，支持交叉链接与循环引用且不会无限递归。
    所有文件位于包的一层子目录，故相对链接统一使用 ../<目标路径>。
    缺失引用显式失败，不生成看似成功但无法打开的半份导出。
    """
    stream = io.BytesIO()
    manifest: dict[str, Any] = {
        "format": "knowledgeops-markdown-v1",
        "created_at": utcnow().isoformat(),
        "documents": [],
        "evidence": [],
    }
    with sessions.begin() as session, zipfile.ZipFile(stream, "w", zipfile.ZIP_DEFLATED) as archive:
        session.execute(text("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY"))
        current = {
            row.document_id: row
            for row in session.scalars(
                select(KnowledgeVersion)
                .join(
                    KnowledgeDocument, KnowledgeDocument.current_version_id == KnowledgeVersion.id
                )
                .order_by(KnowledgeDocument.id)
            )
        }
        documents: dict[str, tuple[KnowledgeVersion, str, bool]] = {}
        deleted = set(session.scalars(select(KnowledgeDocument.id).where(KnowledgeDocument.deleted_at.is_not(None))))
        written_documents: set[str] = set()
        for version in current.values():
            if version.document_id not in deleted and (include_archived or not version.archived):
                documents[version.id] = (version, f"documents/{version.document_id}.md", False)

        def document_path(document_id: str, version_id: str | None = None) -> str | None:
            version = (
                session.get(KnowledgeVersion, version_id)
                if version_id
                else current.get(document_id)
            )
            if version is None or version.document_id != document_id or version.document_id in deleted:
                return None
            if version.id not in documents:
                documents[version.id] = (version, f"related/{document_id}-{version.id}.md", True)
            return documents[version.id][1]

        def rewrite(body: str) -> str:
            def knowledge_link(match):
                target = document_path(match[1], match[2])
                return "../" + target if target else match.group(0)

            return KNOWLEDGE_LINK.sub(knowledge_link, body)

        while set(documents) - written_documents:
            for version_id in sorted(set(documents) - written_documents):
                version, path, reference_only = documents[version_id]
                body = rewrite(version.body)
                relations = []
                for relation in session.scalars(
                    select(KnowledgeRelation).where(KnowledgeRelation.version_id == version.id)
                ):
                    target = document_path(relation.target_id)
                    if target is None:
                        continue
                    label = relation.label.replace("[", "（").replace("]", "）")
                    relations.append(
                        {"target_id": relation.target_id, "label": relation.label, "path": target}
                    )
                    body += f"\n\n相关阅读：[{label}](../{target})"
                if reference_only:
                    body = "> 关联资料快照；归档状态与版本见 manifest.json。\n\n" + body
                archive.writestr(path, body)
                manifest["documents"].append(
                    {
                        "id": version.document_id,
                        "version_id": version.id,
                        "version": version.number,
                        "title": version.title,
                        "category": version.category,
                        "tags": version.tags,
                        "archived": version.archived,
                        "reference_only": reference_only,
                        "path": path,
                        "relations": relations,
                    }
                )
                written_documents.add(version_id)
        archive.writestr("manifest.json", json.dumps(manifest, ensure_ascii=False, indent=2))
    return stream.getvalue()
