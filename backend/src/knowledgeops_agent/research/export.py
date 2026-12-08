"""从单个只读 PostgreSQL 快照生成有界 Markdown 压缩包。"""

import re
from io import BytesIO
from zipfile import ZIP_DEFLATED, ZipFile

from sqlalchemy import text

from knowledgeops_agent.persistence.models import (
    Evidence,
    KnowledgeDocument,
    KnowledgeVersion,
    RunArtifact,
    Source,
    SourceSegment,
    SourceVersion,
)
from knowledgeops_agent.research import commits, maps
from knowledgeops_agent.research.docs import document_view, materials_view

MAX_BYTES = 20 * 1024 * 1024
CATEGORIES = {"raw": "原始资料", "note": "调研笔记", "experiment": "实验数据", "reference": "参考文档"}


def _slug(value, fallback):
    return re.sub(r"[^a-zA-Z0-9_\-\u3400-\u9fff]+", "-", str(value)).strip("-_")[:60] or fallback


def _material_status(session, item):
    if not item["available"]:
        return "材料已删除或不可用"
    version = session.get(SourceVersion, item["source_version_id"])
    if version is None or version.source_id != item["source_id"] or version.status != "ready":
        return "固定版本不可用"
    if version.storage_key:
        try:
            store = session.info.get("source_store")
            if not store or not store.path(version.storage_key).is_file():
                return "原件文件缺失"
        except (OSError, ValueError):
            return "原件文件不可用"
    return "可用"


def _evidence_notes(session, references):
    for reference in references:
        identifier = reference.get("evidence_id") or reference["artifact_id"]
        item = session.get(Evidence, identifier)
        unavailable = None
        if item is None:
            artifact = session.get(RunArtifact, identifier)
            if not artifact or artifact.expired_at is not None:
                unavailable = "运行产物已过期或不可用"
            elif artifact.content_storage_key:
                try:
                    store = session.info.get("file_store")
                    if not store or not store.path(artifact.content_storage_key).is_file():
                        unavailable = "运行产物文件缺失"
                except (OSError, ValueError):
                    unavailable = "运行产物文件不可用"
        elif item.source_segment_id:
            segment = session.get(SourceSegment, item.source_segment_id)
            version = session.get(SourceVersion, segment.source_version_id) if segment else None
            source = session.get(Source, version.source_id) if version else None
            status = _material_status(session, {
                "available": source and source.deleted_at is None,
                "source_id": source.id if source else None,
                "source_version_id": version.id if version else None,
            })
            if status != "可用":
                unavailable = status
        elif item.knowledge_version_id:
            version = session.get(KnowledgeVersion, item.knowledge_version_id)
            document = session.get(KnowledgeDocument, version.document_id) if version else None
            if version is None or document is None or document.deleted_at is not None:
                unavailable = "知识版本已删除或不可用"
            elif version.body_storage_key:
                try:
                    store = session.info.get("file_store")
                    if not store or not store.path(version.body_storage_key).is_file():
                        unavailable = "知识正文文件缺失"
                except (OSError, ValueError):
                    unavailable = "知识正文文件不可用"
        yield f"- `{identifier}`" + (f"（{unavailable}）" if unavailable else "")


def _brief(brief):
    return "\n".join(["# 研发简报", *(
        f"\n## {label}\n\n{brief.get(field) or '暂无记录'}"
        for field, label in commits._BRIEF_LABELS.items()
    )])


def _map_markdown(nodes):
    return "\n".join(["# 研究地图", *(
        f"\n## {node['question']}\n\n节点 `{node['id']}` · 状态 `{node['status']}`"
        f" · 上级 `{node.get('parent_id') or '顶层'}`"
        f"\n\n### 结论\n\n{node.get('conclusion') or '暂无结论'}"
        f"\n\n### 解决标准\n\n{node.get('criteria') or '暂无记录'}"
        f"\n\n### 已排除方向 / 踩坑记录\n\n{node.get('ruled_out') or '暂无记录'}"
        f"\n\n{node.get('details', '')}\n\n{node.get('reason', '')}"
        for node in nodes.values()
    )])


def _deliveries(session, items):
    if not items:
        yield "deliveries/README.md", "# 研发成果\n\n该固定视图暂无成果。"
    for index, item in enumerate(items, 1):
        content = item["content"]
        title = content["title"]
        sections = [
            f"# {title}", f"状态：{item['status']}", f"## 诊断\n\n{content.get('diagnosis', '')}",
            f"## 建议\n\n{content.get('recommendations', '')}",
            f"## 限制\n\n{content.get('limitations', '')}",
            "## 固定证据", *_evidence_notes(session, item.get("evidence", [])),
        ]
        yield f"deliveries/{index:02d}-{_slug(item['id'][:8], 'id')}-{_slug(title, 'delivery')}.md", "\n\n".join(sections)


def _experiments(session, items):
    if not items:
        yield "experiments/README.md", "# 独立实验\n\n该固定视图暂无实验。"
    for index, item in enumerate(items, 1):
        title = item["specification"]["question"]
        evidence = list(item.get("evidence", []))
        if item.get("evidence_id"):
            evidence.append({"evidence_id": item["evidence_id"]})
        receipt = item.get("receipt") or {}
        metrics = receipt.get("metrics")
        sections = [f"# {title}", f"状态：{item['status']}", item.get("reason") or ""]
        if isinstance(metrics, dict):
            sections.extend(f"- {key}：{value}" for key, value in metrics.items()
                            if isinstance(value, (float, int, bool)))
        sections.extend(["## 固定证据", *_evidence_notes(session, evidence)])
        yield f"experiments/{index:02d}-{_slug(item['id'][:8], 'id')}-{_slug(title, 'experiment')}.md", "\n\n".join(sections)


def _pack(entries):
    buffer = BytesIO()
    expanded = 0
    with ZipFile(buffer, "w", compression=ZIP_DEFLATED) as archive:
        for name, value in entries:
            data = value.encode("utf-8")
            expanded += len(data)
            if expanded > MAX_BYTES:
                raise ValueError("研发导出正文超过 20 MiB。")
            archive.writestr(name, data)
    return buffer.getvalue()


def _entries(session, revision, assets):
    state = revision.state
    documents = document_view(state)
    yield "RESEARCH_RULES.md", documents["research_rules_md"]
    yield "HANDOFF.md", documents["handoff_md"]
    yield "BRIEF.md", _brief(state.get("brief", {}))
    nodes = maps.load(session, revision)
    references = [{"evidence_id": identity} for identity in dict.fromkeys(
        identifier for node in nodes.values() for identifier in node.get("evidence_ids", [])
    )]
    yield "MAP.md", "\n".join([_map_markdown(nodes), "\n## 固定证据", *_evidence_notes(session, references)])
    material_lines = ["# 锚定资料"]
    for item in materials_view(session, assets.get("material_refs", [])):
        material_lines.append(
            f"\n## {item.get('title', item['source_id'])}\n\n"
            f"- 分类：{CATEGORIES.get(item['category'], CATEGORIES['raw'])}\n"
            f"- 固定版本：`{item['source_version_id']}`\n"
            f"- 状态：{_material_status(session, item)}\n"
            f"- 备注：{item['note'] or '无'}"
        )
    yield "materials/INDEX.md", "\n".join(material_lines)
    yield from _deliveries(session, assets.get("deliveries", []))
    yield from _experiments(session, assets.get("experiments", []))


def branch_zip(sessions, task_id, branch_id, *, revision_id=None, commit_id=None):
    with sessions.begin() as session:
        session.execute(text("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY"))
        task = commits._task(session, task_id)
        branch = commits._branch(session, task, branch_id)
        if commit_id:
            commit = commits._commit(session, task, commit_id, branch.id)
            revision = maps._fixed(session, branch, commit.revision_id)
            assets = commit.snapshot
        else:
            revision = maps._fixed(session, branch, revision_id or branch.head_revision_id)
            assets = commits._asset_snapshot(session, task, branch, revision)
            if revision_id:
                # 指定修订时不混入此修订以后才产生的交付或实验。
                cutoff = revision.created_at.isoformat()
                assets = {**assets, **{
                    key: [item for item in assets[key] if item["created_at"] <= cutoff]
                    for key in ("deliveries", "experiments")
                }}
        return _pack(_entries(session, revision, assets)), _slug(branch.name, "branch") + ".zip"
