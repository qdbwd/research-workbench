"""仅允许三种副作用。安装文件、获取实时档位在控制锁前，队列投递在提交后。"""

from sqlalchemy import select

from knowledgeops_agent.app.conversations import fingerprint
from knowledgeops_agent.app.runs.control import lock_control
from knowledgeops_agent.assets import AssetError
from knowledgeops_agent.assets import storage as asset_storage
from knowledgeops_agent.coding_bridge.state import ACTIVE
from knowledgeops_agent.persistence import models as db
from knowledgeops_agent.research import experiments as exp
from knowledgeops_agent.research import maps
from knowledgeops_agent.research.code_bundle import freeze_helpers
from knowledgeops_agent.research.contracts import SaveResearchNode
from knowledgeops_agent.research.experiment_views import series_for
from knowledgeops_agent.research.service import ResearchConflict, _read_receipt, _save_receipt

from .service import Denied, check_client

CREATE = "create_knowledge_draft"
NOTE = "append_research_note"
SUBMIT = "submit_experiment_candidate"
PERMISSIONS = {
    CREATE: "allow_draft_write",
    NOTE: "allow_draft_write",
    SUBMIT: "allow_experiment_submit",
}


def note(s, client, args):
    task, branch = maps.for_task(s, args["task_id"], args.get("branch_id"))
    exp._writable(task, branch)
    head = s.get(db.ResearchRevision, branch.head_revision_id)
    nodes = maps.load(s, head)
    node = nodes[args["node_id"]]
    # 外部笔记比内部编辑更严格，前提链上连结论也禁写。
    maps._guard_experiment_premises(s, branch.id, nodes, node["id"], None)
    kind = args["note_kind"]
    combined = "\n".join(filter(None, [node.get(kind), args["content"]]))
    op = SaveResearchNode(action="save", node={**node, kind: combined})
    result = maps.apply(
        s,
        task,
        branch,
        op,
        f"外部笔记 · {client.name}",
        actor="external_mcp",
        origin="external_mcp_note",
    )
    return dict(revision_id=result["map"]["revision_id"])


def check_series(s, svc, args):
    """写盘前排除常态拒单，锁内使用独立会话重新核对并发状态。"""
    task, branch, series = series_for(s, args["task_id"], args["series_id"])
    exp._enabled(svc.jobs)
    exp._writable(task, branch)
    if series.status != "locked":
        raise Denied("series_not_locked", "请先在工作台锁定裁判。")
    d, e = db.CodingDelegation, db.ResearchExperiment
    if (
        series.auto_loop_config.get("enabled")
        or series.auto_loop_config.get("status") == "running"
        or s.scalar(
            select(d.id)
            .where(d.series_id == series.id, d.status.in_((*ACTIVE, "awaiting_approval")))
            .limit(1)
        )
        or s.scalar(
            select(e.id)
            .where(
                e.series_id == series.id,
                e.status.in_(
                    (
                        "awaiting_approval",
                        "approved",
                        "dispatched",
                        "running",
                        "cancel_requested",
                        "unknown",
                    )
                ),
            )
            .limit(1)
        )
    ):
        raise Denied("experiment_busy", "同系列已有委派、自动迭代或未结算的实验。")
    return task, branch, series


def preflight(s, svc, client, args, catalog):
    _, branch, series = check_series(s, svc, args)
    if parent := args.get("parent_experiment_id"):
        original = s.get(db.ResearchExperiment, parent)
        if not original or original.series_id != series.id or original.branch_id != branch.id:
            exp._conflict("父运行必须属于同一实验系列。")
    exp._scope(s, branch, series.target_node_id)
    if not client.require_experiment_approval:
        profiles, ready = catalog
        p = exp.runtime.validate(
            profiles, series.runtime_profile, series.verifier_mode, series.timeout_seconds
        )
        if p.runner_kind != series.runner_kind or (
            p.pool != "cpu_lite" and ready.get(p.id) != "ready"
        ):
            raise AssetError(409, "runtime_profile_unavailable")
        asset_storage.mounts(s, series)


def candidate(s, svc, client, args, prepared):
    eid, storage, digest, helpers, catalog = prepared
    # _attempt 复查父运行和前提，approve 复查档位、可用性与挂载。
    task, branch, series = check_series(s, svc, args)
    owner = "mcp:" + client.id.replace("-", "")
    row = exp._attempt(
        s,
        task,
        branch,
        series,
        owner,
        args["hypothesis_delta"],
        eid,
        storage,
        digest,
        args.get("parent_experiment_id"),
    )
    row.helper_files = helpers
    row.coding_agent_label = client.name
    if not client.require_experiment_approval:
        exp.runtime.approve(s, series, row, *catalog)
    s.flush()
    return dict(attempt_id=eid, status=row.status), (task, branch, series, row)


def execute(svc, who, name, args):
    if not svc.settings.external_mcp_enabled or not who.client_id:
        raise Denied()
    idem = args["idempotency_key"]
    key = "ext_mcp:" + fingerprint([who.client_id, name, idem])
    digest = fingerprint(args)
    prepared = event = None
    if name == SUBMIT:
        catalog = exp.runtime.catalog(svc.jobs, True)
        with svc.sessions() as s:
            client = check_client(s, who, PERMISSIONS[name])
            if (prior := _read_receipt(s, key, digest)) is not None:
                return prior
            preflight(s, svc, client, args, catalog)
        exp.assets.preflight(args["experiment_script"], verifier=False)
        helpers = freeze_helpers(args.get("helper_files", []), svc.settings)
    with svc.sessions.begin() as s:
        if name == SUBMIT:
            eid = db.new_id()
            storage, sha = exp.assets.put_script(
                s, args["series_id"], args["experiment_script"], eid
            )
            prepared = (eid, storage, sha, helpers, catalog)
        lock_control(s)
        client = check_client(s, who, PERMISSIONS[name])
        if (prior := _read_receipt(s, key, digest)) is not None:
            if name == CREATE and s.get(db.ChangeSet, prior["changeset_id"]) is None:
                raise ResearchConflict(
                    "draft_deleted", "原审阅记录已删除，请使用新的 idempotency_key 重新提交。"
                )
            return prior
        if name == CREATE:
            root = "ext-mcp:" + client.id
            draft = svc.knowledge.create_draft(
                root,
                args["operations"],
                operation_key=root + ":" + idem,
                independently_saved=True,
                external_source_label=client.name,
                session=s,
            )
            result = dict(
                changeset_id=draft["id"],
                status=draft["status"],
                review_url="/knowledge/reviews/" + draft["id"],
            )
        elif name == NOTE:
            result = note(s, client, args)
        else:
            result, event = candidate(s, svc, client, args, prepared)
        _save_receipt(s, key, digest, result)
        if event:
            s.flush()
            exp._emit(s, *event)
    if event:
        exp._dispatch(svc.jobs, dict(id=result["attempt_id"], status=result["status"]))
    return result
