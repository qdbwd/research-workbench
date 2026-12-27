"""两个传输共用的作用域约束、白名单投影及分页前脱敏。"""

import ast
import json
import re

from sqlalchemy import select

from knowledgeops_agent.core.runtime_schema import log_chunk
from knowledgeops_agent.persistence import models as db
from knowledgeops_agent.research import experiment_assets, experiment_views

from .service import Denied

S, E = db.ResearchExperimentSeries, db.ResearchExperiment


def fields(row, names):
    return {key: getattr(row, key) for key in names.split()}


def shared(items):
    return [item for item in items if item.get("visibility", "shared") == "shared"]


def delegation(s, who, args):
    d = s.get(db.CodingDelegation, who.delegation_id)
    if (
        not d
        or d.status not in {"running", "awaiting_user_clarification", "awaiting_permission"}
        or not d.bridge_id
    ):
        raise Denied()
    bridge = s.get(db.CodingBridge, d.bridge_id)
    if not bridge or bridge.status != "online" or bridge.active_connection_id != who.connection_id:
        raise Denied()
    for key in ("task_id", "branch_id", "series_id"):
        if args.get(key) not in (None, getattr(d, key)):
            raise Denied("scope_denied", "只能查阅本次委派的任务、分支和系列。")
        args[key] = getattr(d, key)
    series = s.get(S, d.series_id)
    branch = s.get(db.ResearchBranch, d.branch_id)
    task = s.get(db.ResearchTask, d.task_id)
    if (
        not series
        or series.branch_id != d.branch_id
        or not branch
        or branch.task_id != d.task_id
        or not task
        or task.deleted_at
    ):
        raise Denied()
    if series.status != ("draft" if d.repo_role == "verifier" else "locked"):
        raise Denied()
    return series


def hidden_library_refs(s):
    """留出集以材料或文档为边界，换版本、切换集合都不能绕过。"""
    sources, documents = set(), set()
    for manifest in s.scalars(
        select(S.input_manifest).where(S.status.in_(("locked", "archived")), S.input_manifest != [])
    ):
        for item in manifest:
            ref = item.get("ref_id")
            if ref and item.get("visibility") == "verifier_only":
                kind = item.get("kind", "")
                if kind.startswith("source_"):
                    sources.add(ref)
                elif kind == "knowledge_body":
                    documents.add(ref)
    return sources, documents


def asset_scope(s, delegated):
    # 名称、预览和目录树同样可能暴露隐藏数据。目录与按 ID 读取必须共用此过滤。
    hidden = set()
    for entries in s.scalars(
        select(S.asset_mounts).where(S.status.in_(["locked", "archived"]), S.asset_mounts != [])
    ):
        hidden.update(
            item["asset_id"] for item in entries if item.get("visibility") == "verifier_only"
        )
    model = db.ComputeAsset
    q = select(model).where(
        model.status == "ready", model.deleted_at.is_(None), model.id.not_in(hidden)
    )
    if delegated:
        q = q.where(model.id.in_([a["asset_id"] for a in shared(delegated.asset_mounts)]))
    return q


def run(row):
    return fields(
        row,
        "id series_id iteration_no status verdict metrics failure_category duration_ms exit_code code_source coding_agent_label",
    )


def series(s, row, detail, args):
    data = fields(
        row,
        "id branch_id title status runtime_profile metric_spec target_node_id baseline_experiment_id",
    )
    best = s.get(E, row.baseline_experiment_id) if row.baseline_experiment_id else None
    data["best_summary"] = run(best) if best and best.series_id == row.id else None
    if detail:
        data.update(experiment_views.design_context(s, row))
        data["goal"] = row.goal
        data["input_manifest"] = [
            {k: v for k, v in i.items() if k in {"name", "kind", "visibility", "size", "bytes"}}
            for i in shared(row.input_manifest)
        ]
        data["asset_mounts"] = [
            {
                k: v
                for k, v in i.items()
                if k
                in {
                    "asset_id",
                    "alias",
                    "visibility",
                    "name",
                    "category",
                    "asset_name_snapshot",
                    "asset_category",
                    "storage_kind",
                }
            }
            for i in shared(row.asset_mounts)
        ]
        if args.get("include_verifier"):
            if row.status != "draft" or row.locked_at:
                raise Denied(
                    "verifier_locked_forbidden", "裁判已锁定，请只参考公开指标和候选运行。"
                )
            data["verifier_script"] = experiment_assets.script(s, row)
        score = E.metrics["primary_value"].as_float()
        order = (
            score.asc() if (row.metric_spec or {}).get("direction") == "minimize" else score.desc()
        )
        data["leaderboard"] = [
            run(r)
            for r in s.scalars(
                select(E)
                .where(E.series_id == row.id, E.branch_id == row.branch_id)
                .order_by(order.nulls_last(), E.iteration_no.desc())
                .limit(args["limit"])
                .offset(args.get("offset", 0))
            )
        ]
    return project(s, row, data)


def sensitive(s, row):
    """快照名与现名都可能出现在运行回显中。"""
    hidden = [
        item
        for item in (*row.input_manifest, *row.asset_mounts)
        if item.get("visibility") == "verifier_only"
    ]
    keys = {
        "name",
        "alias",
        "asset_id",
        "storage_key",
        "content_sha256",
        "sha256",
        "asset_name_snapshot",
        "asset_sha256",
        "ref_id",
        "version_id",
    }
    values = {
        v for item in hidden for k, v in item.items() if k in keys and isinstance(v, str) and v
    }
    ids = [item["asset_id"] for item in hidden if item.get("asset_id")]
    if ids:
        asset = db.ComputeAsset
        for name, path, kind in s.execute(
            select(asset.name, asset.storage_relpath, asset.storage_kind).where(asset.id.in_(ids))
        ):
            values.update(v for v in (name, path) if v)
            if kind == "file" and path:
                filename = path.rsplit("/", 1)[-1]
                if len(filename) >= 4:
                    values.add(filename)
    return values


PRIVATE_INPUT = re.compile(r"judge_input|verifier_only", re.I)
JUDGE_PATH = re.compile(
    r"""(?:^|[\s"'(/\\=:])(?:judge_input|judge[/\\]|verifier(?:_only|_script|\.py))""", re.I
)
TRACE = "Traceback (most recent call last)"
COMMON = {
    "encoding",
    "read_text",
    "write_text",
    "__main__",
    "primary_metric",
    "primary_value",
    "maximize",
    "minimize",
    "metrics.json",
    "utf-8-sig",
    "missing ",  # 常见的缺文件提示前缀，后面的路径和秘密仍独立检查。
}


def _metrics(row):
    spec = row.metric_spec or {}
    names = [spec.get("primary_metric")]
    names.extend(c.get("metric") for c in spec.get("constraints") or () if isinstance(c, dict))
    return {name for name in names if isinstance(name, str) and name}


def redactor(s, row):
    """候选输出只过滤私有资源，裁判输出另检查源码和嵌在长行中的短字面量。"""
    hidden = sensitive(s, row)
    script = experiment_assets.script(s, row)
    public = _metrics(row)
    paths = {item["name"] for item in shared(row.input_manifest) if item.get("name")}
    literals = set()
    for node in ast.walk(ast.parse(script)):
        if not isinstance(node, ast.Constant) or not isinstance(node.value, str):
            continue
        value = node.value
        if value.startswith(("work/", "input/")):
            paths.add(value)
        elif 8 <= len(value) < 16 and value not in public and value not in COMMON:
            literals.add(value)
    literals.difference_update(paths)
    fragments = {script[i : i + 16] for i in range(len(script) - 15)}
    # 长路径也会命中源码滑窗。只移除路径自身及其引号，仍逐行检查其余裁判信息。
    for path in paths:
        for quote in ("'", '"'):
            quoted = quote + path + quote
            fragments.difference_update(quoted[i : i + 16] for i in range(len(quoted) - 15))

    def unsafe(text, *, candidate=False):
        if PRIVATE_INPUT.search(text) or any(v in text for v in hidden):
            return True
        if candidate or text in public:
            return False
        return (
            JUDGE_PATH.search(text)
            or TRACE in text
            or any(v in text for v in literals)
            or any(text[i : i + 16] in fragments for i in range(len(text) - 15))
        )

    return unsafe


def _clean(item, unsafe):
    # 仅用于不可信自由字段，不递归改写公开结构的键。
    if isinstance(item, dict):
        return {k: _clean(v, unsafe) for k, v in item.items() if not unsafe(k)}
    if isinstance(item, list):
        return [_clean(v, unsafe) for v in item]
    if isinstance(item, str) and unsafe(item):
        return "[已隐藏]"
    return item


def _public_metrics(metrics, names, unsafe):
    if not isinstance(metrics, dict):
        return _clean(metrics, unsafe)
    data = {}
    for key, value in metrics.items():
        if key == "values" and isinstance(value, dict):
            data[key] = {
                k: _clean(v, unsafe) for k, v in value.items() if k in names or not unsafe(k)
            }
        elif (
            key in names
            or key
            in {"primary_value", "delta_vs_baseline", "constraints_passed", "failed_constraints"}
            or not unsafe(key)
        ):
            data[key] = _clean(value, unsafe)
    return data


def project(s, row, data):
    if row.status == "draft" and not row.locked_at:
        return data
    unsafe = redactor(s, row)
    names = _metrics(row)

    def private_context(text):
        # 公开规格与裁判可能描述同一个交换协议，内容相似本身不构成泄露。
        return unsafe(text, candidate=True) or JUDGE_PATH.search(text)

    def record(fields):
        result = {}
        for key, value in fields.items():
            if key in {"experiment_script", "unified_diff"}:
                result[key] = "[已隐藏]" if unsafe(value, candidate=True) else value
            elif key in {
                "title",
                "goal",
                "design_plan",
                "ruled_out",
                "brief",
                "research_rules_md",
                "handoff_md",
                "nodes",
            }:
                result[key] = _clean(value, private_context)
            elif key == "metrics":
                result[key] = _public_metrics(value, names, unsafe)
            elif key == "leaderboard":
                result[key] = [record(item) for item in value]
            elif key == "best_summary" and value:
                result[key] = record(value)
            elif key in {
                "id",
                "series_id",
                "branch_id",
                "target_node_id",
                "baseline_experiment_id",
                "revision_id",
                "status",
                "verdict",
                "code_source",
                "runtime_profile",
                "failure_category",
                "metric_spec",
                "asset_mounts",
                "input_manifest",
            }:
                # 仅接受前面按真实领域模型构造的公开结构，挂载与输入已过滤 shared。
                result[key] = value
            else:
                result[key] = _clean(value, unsafe)
        return result

    return record(data)


def _stage_text(text, stage, unsafe):
    lines = []
    for line in text.splitlines(keepends=True):
        if stage == "stage2" and TRACE in line:
            # 多重异常链的尾部也可能带出隐私，堆栈起点之后只给安全摘要。
            lines.append("[已隐藏]\n")
            break
        lines.append("[已隐藏]\n" if unsafe(line.strip(), candidate=stage == "stage1") else line)
    return "".join(lines)


def public_logs(s, svc, row, tid, eid, args):
    from knowledgeops_agent.research import runtime_logs

    # 两阶段必须分别过滤，再拼接和切页，防止偏移量绕过脱敏。
    stages = ("stage1", "stage2") if args["stage"] == "all" else (args["stage"],)
    unsafe = redactor(s, row) if row.status != "draft" or row.locked_at else None
    chunks = []
    truncated = False
    for stage in stages:
        result = runtime_logs.read(svc, tid, eid, stage, 0, 4 << 20)
        text = result.pop("text")
        chunks.append(_stage_text(text, stage, unsafe) if unsafe else text)
        truncated |= result["truncated"]
    result["stage"] = args["stage"]
    result.update(
        log_chunk(
            "".join(chunks).encode(),
            args["offset"],
            args["limit_bytes"],
            result["execution_stage"] == "done",
            truncated=truncated,
        )
    )
    return result


def encode(obj):
    return json.dumps(obj, ensure_ascii=False, separators=(",", ":"), allow_nan=False)


def bounded(data, *, delegated=False):
    """保留可解析 JSON，按 UTF-8 字节预算收缩长字段或列表。"""
    maximum = 48 << 10
    for _ in range(64):
        raw = encode(data)
        # WS 还要将 JSON 包进 text 字符串，按转义后字节预留 1 KiB 帧头。
        if len(raw.encode()) <= maximum and (
            not delegated or len(encode(raw).encode()) <= 63 << 10
        ):
            return raw
        data["truncated"] = True
        candidates = [k for k, v in data.items() if isinstance(v, (list, str, dict)) and v]
        if not candidates:
            break
        k = max(candidates, key=lambda n: len(encode(data[n]).encode()))
        value = data[k]
        half = len(value) // 2
        if isinstance(value, dict):
            data[k] = dict(list(value.items())[:half])
        else:
            data[k] = value[:half]
        if k in {"text", "body"}:
            data["has_more"] = True
            data["next_offset"] = data.get("offset", 0) + (
                len(data[k].encode()) if "stage" in data else len(data[k])
            )
            if "eof" in data:
                data["eof"] = False
    return encode({"truncated": True})
