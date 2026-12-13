"""彻底清退旧 evidence / citations 表与 changesets.validated_evidence_ids 列。

删表前在同事务内无损转链 PG 存量文本与 JSONB 中的可解析 /api/evidence/<uuid>
至 L1 持久对象链接，幂等补齐历史研发成果的锚定材料，并参照 0057 范式清洗
活跃工具组/工具策略/子角色定义中的 builtin:list_evidence（严禁改写不可变历史修订，
亦严禁修改磁盘上不可变 knowledge_versions 文件）。
"""

import json
import re
from copy import deepcopy
from typing import Any

import sqlalchemy as sa
from alembic import op
from sqlalchemy import select
from sqlalchemy.dialects import postgresql
from sqlalchemy.orm import Session

from knowledgeops_agent.harness.tools.groups import group_view
from knowledgeops_agent.harness.tools.policy import read_policy, save_policy
from knowledgeops_agent.persistence.models import (
    SubagentDefinition,
    SubagentDefinitionRevision,
    ToolGroup,
    ToolGroupRevision,
)

revision = "0072"
down_revision = "0071"
branch_labels = None
depends_on = None

RETIRED_TOOL_ID = "builtin:list_evidence"
RETIRED_TOOL_NAME = "list_evidence"
_EVIDENCE_URL = re.compile(r"/api/evidence/([^\s)\]<>#?`\"'，。；：！？（）]+)")


def _rewrite_text(text: str, ev_map: dict[str, dict[str, str]]) -> tuple[str, bool]:
    if "/api/evidence/" not in text:
        return text, False

    def _replace(match: re.Match[str]) -> str:
        entry = ev_map.get(match.group(1))
        return entry["url"] if entry else match.group(0)

    updated = _EVIDENCE_URL.sub(_replace, text)
    return updated, updated != text


def _rewrite_json(value: Any, ev_map: dict[str, dict[str, str]]) -> tuple[Any, bool]:
    if isinstance(value, str):
        return _rewrite_text(value, ev_map)
    if isinstance(value, list):
        changed = False
        items = []
        for item in value:
            new_item, item_changed = _rewrite_json(item, ev_map)
            items.append(new_item)
            if item_changed:
                changed = True
        return (items, True) if changed else (value, False)
    if isinstance(value, dict):
        changed = False
        result = {}
        for key, item in value.items():
            new_item, item_changed = _rewrite_json(item, ev_map)
            result[key] = new_item
            if item_changed:
                changed = True
        return (result, True) if changed else (value, False)
    return value, False


def _load_evidence_map(conn) -> tuple[dict[str, dict[str, str]], set[str]]:
    rows = conn.execute(
        sa.text(
            """
            SELECT e.id,
                   sv.source_id,
                   sv.id AS source_version_id,
                   s.title AS source_title,
                   kv.document_id AS knowledge_document_id
            FROM evidence e
            LEFT JOIN source_segments ss ON ss.id = e.source_segment_id
            LEFT JOIN source_versions sv ON sv.id = ss.source_version_id
            LEFT JOIN sources s ON s.id = sv.source_id
            LEFT JOIN knowledge_versions kv ON kv.id = e.knowledge_version_id
            """
        )
    ).mappings()
    ev_map: dict[str, dict[str, str]] = {}
    retired_ids: set[str] = set()
    for row in rows:
        retired_ids.add(row["id"])
        source_id = row["source_id"]
        source_version_id = row["source_version_id"]
        knowledge_document_id = row["knowledge_document_id"]
        if source_id and source_version_id:
            ev_map[row["id"]] = {
                "url": f"/sources/{source_id}?version={source_version_id}",
                "source_id": source_id,
                "source_version_id": source_version_id,
                "source_title": row["source_title"] or "",
            }
        elif knowledge_document_id:
            ev_map[row["id"]] = {
                "url": f"/knowledge/{knowledge_document_id}",
            }
    return ev_map, retired_ids


def _rewrite_persisted_references(
    conn,
    ev_map: dict[str, dict[str, str]],
    retired_ids: set[str],
) -> None:
    if not ev_map and not retired_ids:
        return

    # 1. chat_messages.content
    if ev_map:
        for row in conn.execute(
            sa.text("SELECT id, content FROM chat_messages WHERE content LIKE '%/api/evidence/%'")
        ).mappings():
            updated, changed = _rewrite_text(row["content"], ev_map)
            if changed:
                conn.execute(
                    sa.text("UPDATE chat_messages SET content = :content WHERE id = :id"),
                    {"id": row["id"], "content": updated},
                )

    # 2. research_deliveries.content（递归转链 + 幂等补齐 content.materials / source_version_ids + 清除退场旧 evidence ID）
    for row in conn.execute(
        sa.text("SELECT id, content FROM research_deliveries ORDER BY id")
    ).mappings():
        content = row["content"]
        if not isinstance(content, dict):
            continue
        new_content, changed = _rewrite_json(content, ev_map) if ev_map else (content, False)
        if not isinstance(new_content, dict):
            continue
        ev_ids = new_content.get("evidence_ids")
        if isinstance(ev_ids, list) and ev_ids:
            raw_materials = new_content.get("materials")
            materials = list(raw_materials) if isinstance(raw_materials, list) else []
            existing_versions = {
                item.get("source_version_id")
                for item in materials
                if isinstance(item, dict) and item.get("source_version_id")
            }
            raw_sv_ids = new_content.get("source_version_ids")
            sv_ids = (
                [sv for sv in raw_sv_ids if isinstance(sv, str)]
                if isinstance(raw_sv_ids, list)
                else []
            )
            existing_sv_ids = set(sv_ids)
            materials_changed = False
            sv_ids_changed = False
            for eid in ev_ids:
                entry = ev_map.get(eid) if isinstance(eid, str) else None
                if not entry or not entry.get("source_version_id"):
                    continue
                vid = entry["source_version_id"]
                if vid not in existing_versions:
                    existing_versions.add(vid)
                    materials.append(
                        {
                            "source_id": entry["source_id"],
                            "source_version_id": vid,
                            "title": entry["source_title"],
                        }
                    )
                    materials_changed = True
                if vid not in existing_sv_ids:
                    existing_sv_ids.add(vid)
                    sv_ids.append(vid)
                    sv_ids_changed = True
            filtered_ev_ids = [
                eid for eid in ev_ids if not (isinstance(eid, str) and eid in retired_ids)
            ]
            if materials_changed:
                new_content = {**new_content, "materials": materials}
                changed = True
            if sv_ids_changed:
                new_content = {**new_content, "source_version_ids": sv_ids}
                changed = True
            if filtered_ev_ids != ev_ids:
                new_content = {**new_content, "evidence_ids": filtered_ev_ids}
                changed = True
        if changed:
            conn.execute(
                sa.text(
                    "UPDATE research_deliveries SET content = CAST(:content AS jsonb) WHERE id = :id"
                ),
                {"id": row["id"], "content": json.dumps(new_content, ensure_ascii=False)},
            )

    if not ev_map:
        return

    # 3. research_revisions.state
    for row in conn.execute(
        sa.text(
            "SELECT id, state FROM research_revisions WHERE state::text LIKE '%/api/evidence/%'"
        )
    ).mappings():
        new_state, changed = _rewrite_json(row["state"], ev_map)
        if changed:
            conn.execute(
                sa.text(
                    "UPDATE research_revisions SET state = CAST(:state AS jsonb) WHERE id = :id"
                ),
                {"id": row["id"], "state": json.dumps(new_state, ensure_ascii=False)},
            )

    # 4. changeset_revisions.operations 与 changesets.operations
    for row in conn.execute(
        sa.text(
            "SELECT changeset_id, revision, operations "
            "FROM changeset_revisions WHERE operations::text LIKE '%/api/evidence/%'"
        )
    ).mappings():
        new_ops, changed = _rewrite_json(row["operations"], ev_map)
        if changed:
            conn.execute(
                sa.text(
                    "UPDATE changeset_revisions SET operations = CAST(:operations AS jsonb) "
                    "WHERE changeset_id = :changeset_id AND revision = :revision"
                ),
                {
                    "changeset_id": row["changeset_id"],
                    "revision": row["revision"],
                    "operations": json.dumps(new_ops, ensure_ascii=False),
                },
            )

    for row in conn.execute(
        sa.text(
            "SELECT id, operations FROM changesets WHERE operations::text LIKE '%/api/evidence/%'"
        )
    ).mappings():
        new_ops, changed = _rewrite_json(row["operations"], ev_map)
        if changed:
            conn.execute(
                sa.text(
                    "UPDATE changesets SET operations = CAST(:operations AS jsonb) WHERE id = :id"
                ),
                {"id": row["id"], "operations": json.dumps(new_ops, ensure_ascii=False)},
            )


def _retire_list_evidence_config(conn) -> None:
    """参照 0057 范式清洗活跃工具组/工具策略/子角色中的 builtin:list_evidence，保留历史修订。"""
    with Session(bind=conn) as session:
        # 1. 活跃工具组
        for group in session.scalars(select(ToolGroup).order_by(ToolGroup.id)):
            if group.deleted:
                continue
            cleaned_ids = [item for item in group.tool_ids if item != RETIRED_TOOL_ID]
            if cleaned_ids != list(group.tool_ids):
                group.tool_ids = cleaned_ids
                group.revision += 1
                session.add(
                    ToolGroupRevision(
                        group_id=group.id,
                        revision=group.revision,
                        content=group_view(group),
                    )
                )

        # 2. 当前工具策略
        current = read_policy(session)
        updated = deepcopy(current)
        policy_changed = False
        tool_epochs = updated.setdefault("tool_epochs", {})
        main_epochs = updated.setdefault("main_epochs", {})
        if RETIRED_TOOL_ID in updated["enabled"]:
            if updated["enabled"].get(RETIRED_TOOL_ID) is True:
                tool_epochs[RETIRED_TOOL_ID] = tool_epochs.get(RETIRED_TOOL_ID, 0) + 1
            updated["enabled"].pop(RETIRED_TOOL_ID, None)
            policy_changed = True
        if updated.get("main_tools") is not None and RETIRED_TOOL_ID in updated["main_tools"]:
            updated["main_tools"] = [
                item for item in updated["main_tools"] if item != RETIRED_TOOL_ID
            ]
            policy_changed = True
        if (
            updated.get("resolved_main_tools") is not None
            and RETIRED_TOOL_ID in updated["resolved_main_tools"]
        ):
            updated["resolved_main_tools"] = [
                item for item in updated["resolved_main_tools"] if item != RETIRED_TOOL_ID
            ]
            main_epochs[RETIRED_TOOL_ID] = main_epochs.get(RETIRED_TOOL_ID, 0) + 1
            policy_changed = True
        if policy_changed:
            save_policy(session, current, updated)

        # 3. 活跃子角色定义
        for role in session.scalars(select(SubagentDefinition).order_by(SubagentDefinition.id)):
            if role.deleted:
                continue
            new_tools = [item for item in role.tools if item != RETIRED_TOOL_NAME]
            new_resolved = (
                [item for item in role.resolved_tools if item != RETIRED_TOOL_NAME]
                if role.resolved_tools is not None
                else None
            )
            if new_tools != list(role.tools) or new_resolved != role.resolved_tools:
                role.tools = new_tools
                role.resolved_tools = new_resolved
                role.revision += 1
                role.authorization_epoch += 1
                content = {
                    "id": role.id,
                    "name": role.name,
                    "display_name": role.display_name,
                    "description": role.description,
                    "system_prompt": role.system_prompt,
                    "tools": role.tools,
                    "skills": role.skills,
                    "enabled": role.enabled,
                    "deleted": role.deleted,
                    "revision": role.revision,
                    "authorization_epoch": role.authorization_epoch,
                    "builtin": False,
                }
                if role.resolved_tools is not None:
                    content.update(tool_groups=role.tool_groups, resolved_tools=role.resolved_tools)
                session.add(
                    SubagentDefinitionRevision(
                        definition_id=role.id,
                        revision=role.revision,
                        content=content,
                    )
                )

        session.flush()


def upgrade():
    conn = op.get_bind()
    ev_map, retired_ids = _load_evidence_map(conn)
    _rewrite_persisted_references(conn, ev_map, retired_ids)
    _retire_list_evidence_config(conn)

    op.drop_table("citations")
    op.drop_index(op.f("ix_evidence_root_id"), table_name="evidence")
    op.drop_table("evidence")
    op.drop_column("changesets", "validated_evidence_ids")


def downgrade():
    """精确恢复 0071 表结构与列，不复活已清理数据，保留不可变配置修订历史。"""
    op.add_column(
        "changesets",
        sa.Column(
            "validated_evidence_ids",
            postgresql.JSONB(astext_type=sa.Text()),
            nullable=False,
            server_default=sa.text("'[]'::jsonb"),
        ),
    )
    op.create_table(
        "evidence",
        sa.Column("id", sa.String(length=36), nullable=False),
        sa.Column("root_id", sa.String(length=120), nullable=False),
        sa.Column("source_segment_id", sa.String(length=36), nullable=True),
        sa.Column("knowledge_version_id", sa.String(length=36), nullable=True),
        sa.Column("start_offset", sa.Integer(), nullable=False),
        sa.Column("end_offset", sa.Integer(), nullable=False),
        sa.Column("quote", sa.Text(), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.CheckConstraint(
            "(source_segment_id IS NOT NULL)::int + (knowledge_version_id IS NOT NULL)::int = 1"
        ),
        sa.CheckConstraint("start_offset >= 0 AND end_offset >= start_offset"),
        sa.ForeignKeyConstraint(
            ["knowledge_version_id"],
            ["knowledge_versions.id"],
        ),
        sa.ForeignKeyConstraint(
            ["source_segment_id"],
            ["source_segments.id"],
        ),
        sa.PrimaryKeyConstraint("id"),
    )
    op.create_index(op.f("ix_evidence_root_id"), "evidence", ["root_id"], unique=False)
    op.create_table(
        "citations",
        sa.Column("version_id", sa.String(length=36), nullable=False),
        sa.Column("evidence_id", sa.String(length=36), nullable=False),
        sa.ForeignKeyConstraint(
            ["evidence_id"],
            ["evidence.id"],
        ),
        sa.ForeignKeyConstraint(
            ["version_id"],
            ["knowledge_versions.id"],
        ),
        sa.PrimaryKeyConstraint("version_id", "evidence_id"),
    )
