"""工具描述与校验共用 Pydantic 模型。两种入口只传服务端解析的身份。"""

from time import monotonic
from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, create_model
from sqlalchemy import func, select

from knowledgeops_agent.assets import AssetError
from knowledgeops_agent.core import runtime_profiles
from knowledgeops_agent.knowledge.service import DocumentChange
from knowledgeops_agent.persistence import models as db
from knowledgeops_agent.research import experiment_views, maps
from knowledgeops_agent.research.service import ResearchConflict

from . import anti_cheat as wall
from . import writes
from .service import Denied, audit, check_client

ID = Annotated[str, Field(min_length=1, max_length=64)]
QUERY = Annotated[str, Field(min_length=1, max_length=500)]
KEY = Annotated[str, Field(pattern=r"^[ -~]{1,128}$")]
TOOLS = {}
DESKTOP_ONLY = {"list_rag_collections", "list_research_tasks", *writes.PERMISSIONS}


class Change(DocumentChange):
    model_config = ConfigDict(extra="forbid", strict=True)
    action: Literal["create", "update"]


class Helper(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    path: str = Field(max_length=1536)
    content: str = Field(max_length=524288)


def register(name, description, **fields):
    TOOLS[name] = (
        description,
        create_model(
            name,
            __config__=ConfigDict(extra="forbid", strict=True),
            **{k: v if isinstance(v, tuple) else (v, ...) for k, v in fields.items()},
        ),
    )


def limit(n):
    return int, Field(default=n, ge=1, le=n)


OFFSET = (int, Field(default=0, ge=0, le=2147483647))
OPTIONAL = (ID, None)
SCOPE = dict(task_id=OPTIONAL, branch_id=OPTIONAL)
register(
    "search_knowledge",
    "检索已发布知识与材料库正文",
    query=QUERY,
    collection_id=OPTIONAL,
    limit=limit(20),
)
register(
    "read_knowledge_document",
    "按字符分页阅读已发布文档",
    document_id=ID,
    offset=OFFSET,
    limit_chars=limit(16000),
)
register(
    "read_source_material",
    "按字符分页阅读已保存材料",
    source_id=ID,
    offset=OFFSET,
    limit_chars=limit(16000),
)
register("list_rag_collections", "列出向量知识库分组", offset=OFFSET, limit=limit(50))
register(
    "list_compute_assets",
    "检索可用数据与模型",
    kind=(Literal["dataset", "model", "other"], None),
    query=(QUERY, None),
    offset=OFFSET,
    limit=limit(30),
)
register("inspect_compute_asset", "查看资产元数据、目录与有界样本", asset_id=ID)
register(
    "list_research_tasks", "列出研发任务和活跃分支", status=OPTIONAL, offset=OFFSET, limit=limit(30)
)
register(
    "get_research_context",
    "查阅分支简报、交接文档和研究地图",
    **SCOPE,
    offset=OFFSET,
    limit=limit(30),
)
register(
    "list_experiment_series",
    "列出分支实验系列与最佳成绩",
    **SCOPE,
    series_id=OPTIONAL,
    offset=OFFSET,
    limit=limit(30),
)
register(
    "get_experiment_series",
    "查阅实验设计、公开输入及榜单",
    task_id=OPTIONAL,
    series_id=ID,
    limit=limit(30),
    offset=OFFSET,
    include_verifier=(bool, False),
)
register(
    "get_experiment_run",
    "查阅评测结果，可选择候选脚本或同系列差异",
    task_id=OPTIONAL,
    attempt_id=ID,
    include_script=(bool, False),
    diff_against=OPTIONAL,
)
register(
    "read_experiment_logs",
    "按字节游标阅读公开运行日志",
    task_id=OPTIONAL,
    attempt_id=ID,
    stage=(Literal["all", "stage1", "stage2"], "all"),
    offset=OFFSET,
    limit_bytes=limit(32768),
)
register("list_runtime_profiles", "查看运行档位与实时可用性")
register(
    writes.CREATE,
    "提交待人工审阅的知识草稿，不会发布。note 仅用于提交摘要，不直接进入审阅页。",
    idempotency_key=KEY,
    operations=Annotated[list[Change], Field(min_length=1, max_length=5)],
    note=(Annotated[str, Field(max_length=1500)], None),
)
register(
    writes.NOTE,
    "追加研究节点的结论或踩坑记录",
    idempotency_key=KEY,
    task_id=ID,
    branch_id=OPTIONAL,
    node_id=ID,
    note_kind=Literal["ruled_out", "conclusion"],
    content=Annotated[str, Field(min_length=1, max_length=1500, pattern=r"\S")],
)
register(
    writes.SUBMIT,
    "向锁定系列提交断网评测候选程序",
    idempotency_key=KEY,
    task_id=ID,
    series_id=ID,
    hypothesis_delta=Annotated[str, Field(min_length=1, max_length=6000, pattern=r"\S")],
    experiment_script=Annotated[str, Field(min_length=1, max_length=262144)],
    helper_files=(Annotated[list[Helper], Field(max_length=64)], []),
    parent_experiment_id=OPTIONAL,
)


def allowed(who, name):
    if who.delegation_id:
        return name in TOOLS and name not in DESKTOP_ONLY
    return name in TOOLS and (
        name not in writes.PERMISSIONS or getattr(who, writes.PERMISSIONS[name])
    )


def catalog(who):
    return [
        dict(
            name=k,
            description=d,
            inputSchema=m.model_json_schema(),
            annotations=dict(
                readOnlyHint=k not in writes.PERMISSIONS,
                destructiveHint=False,
                idempotentHint=True,
                openWorldHint=False,
            ),
        )
        for k, (d, m) in TOOLS.items()
        if allowed(who, k)
    ]


def page(s, q, a):
    return s.scalars(q.offset(a["offset"]).limit(a["limit"]))


def library(s, svc, name, a):
    use = db.SourceUse
    public = select(use.source_id).where(use.owner_kind == "library", use.owner_id == "default")
    member = db.RagCollectionItem
    if name == "list_rag_collections":
        col = db.RagCollection
        rows = page(s, select(col).order_by(col.name), a)
        return dict(
            items=[
                dict(
                    id=r.id,
                    name=r.name,
                    enabled=True,
                    member_count=s.scalar(
                        select(func.count()).select_from(member).where(member.collection_id == r.id)
                    ),
                )
                for r in rows
            ]
        )
    hidden_sources, hidden_docs = wall.hidden_library_refs(s)
    public = public.where(use.source_id.not_in(hidden_sources))
    if name == "search_knowledge":
        docs = None
        if cid := a.get("collection_id"):
            q = select(member.asset_id).where(member.collection_id == cid)
            docs = list(
                s.scalars(
                    q.where(member.asset_kind == "knowledge", member.asset_id.not_in(hidden_docs))
                )
            )
            public = public.where(use.source_id.in_(q.where(member.asset_kind == "source")))
        elif hidden_docs:
            docs = select(db.KnowledgeDocument.id).where(
                db.KnowledgeDocument.id.not_in(hidden_docs)
            )
        source_ids = list(s.scalars(public)) if cid or hidden_sources else None
        results = svc.knowledge.search(a["query"], document_ids=docs, limit=a["limit"])
        results = [r for r in results if r["document_id"] not in hidden_docs]
        sources = svc.sources.search(a["query"], source_ids=source_ids, limit=a["limit"])
        ids = set(s.scalars(public.where(use.source_id.in_([r["source_id"] for r in sources]))))
        results.extend(r for r in sources if r["source_id"] in ids)
        return dict(items=sorted(results, key=lambda r: -r["score"])[: a["limit"]])
    if name == "read_knowledge_document":
        if a["document_id"] in hidden_docs:
            raise Denied()
        doc = svc.knowledge.get_document(a["document_id"])
        if doc["archived"]:
            raise Denied()
        data = {
            k: doc[k] for k in ("document_id", "version", "version_id", "title", "summary", "tags")
        }
        body = doc["body"]
    else:
        sid = a["source_id"]
        if not s.scalar(public.where(use.source_id == sid)):
            raise Denied()
        src = svc.sources.get_source(sid)
        if src["status"] not in {"ready", "partial"}:
            raise Denied()
        data = dict(
            source_id=sid, title=src["title"], kind=src["kind"], version_id=src["version_id"]
        )
        body = svc.sources.full_content(src["version_id"])["text"]
    offset = a["offset"]
    chunk = body[offset : offset + a["limit_chars"]]
    end = offset + len(chunk)
    return dict(
        **data,
        body=chunk,
        offset=offset,
        next_offset=end,
        has_more=end < len(body),
        truncated=end < len(body),
    )


def assets(s, name, a, scope):
    q = wall.asset_scope(s, scope)
    model = db.ComputeAsset

    def view(row):
        return wall.fields(row, "id name category storage_kind status byte_size file_count")

    if name == "inspect_compute_asset":
        row = s.scalar(q.where(model.id == a["asset_id"]))
        if not row:
            raise Denied()
        return dict(**view(row), preview_json=row.preview_json)
    if kind := a.get("kind"):
        q = q.where(model.category == ("package" if kind == "other" else kind))
    if query := a.get("query"):
        q = q.where(model.name.icontains(query, autoescape=True))
    return dict(items=[view(r) for r in page(s, q.order_by(model.created_at.desc(), model.id), a)])


def research(s, svc, name, a):
    task, branch, series, attempt = (
        db.ResearchTask,
        db.ResearchBranch,
        db.ResearchExperimentSeries,
        db.ResearchExperiment,
    )
    if name == "list_research_tasks":
        q = select(task).where(task.deleted_at.is_(None))
        if a.get("status"):
            q = q.where(task.status == a["status"])
        items = []
        for row in page(s, q.order_by(task.created_at.desc(), task.id), a):
            branches = s.scalars(
                select(branch).where(branch.task_id == row.id, branch.archived_at.is_(None))
            )
            items.append(
                dict(
                    id=row.id,
                    title=row.title,
                    status=row.status,
                    updated_at=(
                        s.scalar(
                            select(func.max(db.ResearchRevision.created_at))
                            .join(branch, branch.id == db.ResearchRevision.branch_id)
                            .where(branch.task_id == row.id)
                        )
                        or row.created_at
                    ).isoformat(),
                    branches=[wall.fields(b, "id name") for b in branches],
                )
            )
        return dict(items=items)
    tid = a.get("task_id")
    if name in {"get_research_context", "list_experiment_series"}:
        if not tid and a.get("branch_id"):
            tid = s.scalar(select(branch.task_id).where(branch.id == a["branch_id"]))
        if not tid:
            raise ValueError()
        _, b = maps.for_task(s, tid, a.get("branch_id"))
        if name == "list_experiment_series":
            q = select(series).where(series.branch_id == b.id)
            if a.get("series_id"):
                q = q.where(series.id == a["series_id"])
            return dict(
                items=[
                    wall.series(s, r, False, a)
                    for r in page(s, q.order_by(series.updated_at.desc(), series.id), a)
                ]
            )
        head = s.get(db.ResearchRevision, b.head_revision_id)
        nodes = list(maps.load(s, head).values())
        return dict(
            branch_id=b.id,
            revision_id=head.id,
            brief=head.state.get("brief"),
            research_rules_md=head.state.get("research_rules_md", "")[:3000],
            handoff_md=head.state.get("handoff_md", "")[:3000],
            nodes=[
                {
                    k: v
                    for k, v in node.items()
                    if k
                    in {
                        "id",
                        "parent_id",
                        "question",
                        "criteria",
                        "conclusion",
                        "ruled_out",
                        "status",
                    }
                }
                for node in nodes[a["offset"] : a["offset"] + a["limit"]]
            ],
        )
    eid = a.get("attempt_id")
    row = s.get(attempt, eid) if eid else None
    if eid and (not row or not row.series_id or a.get("series_id", row.series_id) != row.series_id):
        raise Denied()
    sr = s.get(series, row.series_id if row else a["series_id"])
    if not sr or (row and row.branch_id != sr.branch_id):
        raise Denied()
    b = s.get(branch, sr.branch_id)
    tid = tid or b.task_id
    maps.for_task(s, tid, b.id)
    if not row:
        return wall.series(s, sr, True, a)
    if name == "read_experiment_logs":
        return wall.public_logs(s, svc, sr, tid, eid, a)
    data = wall.run(row)
    data["helper_files"] = [
        {k: h[k] for k in ("path", "size_bytes", "sha256") if k in h} for h in row.helper_files
    ]
    diff = a.get("diff_against")
    if diff:
        other = s.get(attempt, diff)
        if not other or other.series_id != sr.id or other.branch_id != b.id:
            raise Denied()
    if a["include_script"] or diff:
        detail = experiment_views.get_attempt(svc.sessions, tid, eid, diff_against=diff)
        for k in (["experiment_script"] if a["include_script"] else []) + (
            ["unified_diff"] if diff else []
        ):
            raw = (detail.get(k) or "").encode()
            data[k] = raw[:32768].decode(errors="ignore")
            data["truncated"] = data.get("truncated", False) or len(raw) > 32768
    return wall.project(s, sr, data)


def read(svc, who, name, args):
    with svc.sessions() as s:
        scope = None
        if who.delegation_id:
            scope = wall.delegation(s, who, args)
        else:
            check_client(s, who)
        if name == "list_runtime_profiles":
            return runtime_profiles.catalog(svc).model_dump(mode="json")
        if name in {
            "search_knowledge",
            "read_knowledge_document",
            "read_source_material",
            "list_rag_collections",
        }:
            return library(s, svc, name, args)
        if name in {"list_compute_assets", "inspect_compute_asset"}:
            return assets(s, name, args, scope)
        data = research(s, svc, name, args)
        if scope and name == "get_research_context":
            return wall.project(s, scope, data)
        return data


def validate(value):
    if isinstance(value, str):
        if "\0" in value:
            raise ValueError()
        value.encode()
    elif isinstance(value, dict):
        for k, v in value.items():
            validate(k)
            validate(v)
    elif isinstance(value, list):
        for v in value:
            validate(v)


def invoke(svc, who, name, args, rid):
    started = monotonic()
    outcome = "blocked"
    try:
        if not isinstance(name, str) or name not in TOOLS or not allowed(who, name):
            raise Denied()
        validate(args)
        obj = TOOLS[name][1].model_validate(args)
        values = obj.model_dump(exclude_none=True)
        if name == writes.CREATE:
            values["operations"] = [item.model_dump(exclude_unset=True) for item in obj.operations]
        if name in writes.PERMISSIONS:
            data = writes.execute(svc, who, name, values)
        else:
            data = read(svc, who, name, values)
        content = wall.bounded(data, delegated=bool(who.delegation_id))
        outcome, code = "ok", None
    except Denied as exc:
        code, message = exc.code, str(exc)
    except (ResearchConflict, AssetError) as exc:
        code, message = (
            exc.code,
            str(exc)
            if exc.code == "draft_deleted"
            else "操作被阻止，请核对工作台状态、实验条件或代码包。",
        )
    except (TypeError, ValueError, KeyError, RecursionError):
        code, message = "invalid_arguments", "请检查工具参数、对象归属与内容格式。"
    except Exception:
        outcome, code, message = "error", "internal_error", "暂时无法完成，请凭请求编号联系管理员。"
    if code:
        content = wall.encode(dict(error_code=code, message=message))
    audit(
        svc,
        who,
        name if isinstance(name, str) and name in TOOLS else "unknown",
        args,
        rid,
        outcome,
        code,
        started,
    )
    return dict(text=content, is_error=bool(code))
