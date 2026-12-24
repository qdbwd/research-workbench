"""实验输入、脚本和产物均由受管 FileStore 安装；读取时只接受清单内的摘要与安全相对键。"""

import hashlib
import json
import os
import re
import stat
import unicodedata
from contextlib import ExitStack

from sqlalchemy import select

from knowledgeops_agent.persistence.models import (
    KnowledgeDocument,
    KnowledgeVersion,
    Source,
    SourceSegment,
    SourceVersion,
)
from knowledgeops_agent.research.runners import RunnerRequest
from knowledgeops_agent.sources.ownership import scope_predicate

MIB = 1 << 20
SCRIPT_LIMIT = 256 << 10
PNG = b"\x89PNG\r\n\x1a\n"
MIME = {"png": "image/png", "csv": "text/csv", "json": "application/json",
        "txt": "text/plain", "log": "text/plain"}
STANDARD = {"stdout.log": "stdout", "stderr.log": "stderr", "metrics.json": "metrics"}


def canonical(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False, allow_nan=False).encode()


def sha(data):
    return hashlib.sha256(data).hexdigest()


def _store(session):
    store = session.info.get("file_store")
    if not store:
        raise ValueError("当前部署没有可用的实验文件存储。")
    return store


def read_verified(store, key, digest, limit):
    """不跟随目录或文件符号链接，先限长再复核摘要。"""
    if not key or not digest or not store or "\\" in key or any(p in ("", ".", "..") for p in key.split("/")):
        raise ValueError("无效的实验材料指针。")
    parts = key.split("/")
    with ExitStack() as stack:
        directory = os.open(store.root, os.O_DIRECTORY | os.O_RDONLY | os.O_NOFOLLOW)
        stack.callback(os.close, directory)
        for part in parts[:-1]:
            directory = os.open(part, os.O_DIRECTORY | os.O_RDONLY | os.O_NOFOLLOW, dir_fd=directory)
            stack.callback(os.close, directory)
        descriptor = os.open(parts[-1], os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW, dir_fd=directory)
        stream = stack.enter_context(os.fdopen(descriptor, "rb"))
        if not stat.S_ISREG(os.fstat(descriptor).st_mode):
            raise ValueError("只能读取普通文件。")
        raw = stream.read(limit + 1)
    if len(raw) > limit or sha(raw) != digest:
        raise ValueError("实验文件超过限制或摘要校验失败。")
    return raw


def put(session, series_id, relative, data):
    store = _store(session)
    key = f"research/experiments/{series_id}/{relative}"
    digest = store.put_bytes(key, data, session=session, purpose="research_experiment_asset")
    return key, digest


def preflight(script, *, verifier):
    """仅检查语法和明确的跨阶段依赖，运行时隔离仍由内核执行。"""
    import ast

    if not isinstance(script, str) or not script.strip() or "\x00" in script or len(script.encode()) > SCRIPT_LIMIT:
        raise ValueError("实验脚本不能为空且不能超过 256 KiB。")
    try:
        tree = ast.parse(script)
    except SyntaxError as exc:
        raise ValueError(f"脚本第 {exc.lineno} 行语法错误：{exc.msg}") from None
    except RecursionError:
        raise ValueError("脚本嵌套层次太深。") from None
    check_stage_imports(tree, verifier=verifier)


def check_stage_imports(tree, *, verifier):
    """入口与辅助脚本共用预检，路径的每一段都要检查。"""
    import ast

    forbidden = "experiment" if verifier else "verifier"
    scope = "code" if verifier else "judge"
    for node in ast.walk(tree):
        names = []
        if isinstance(node, ast.Import):
            names = [item.name for item in node.names]
        elif isinstance(node, ast.ImportFrom):
            names = [node.module or ""]
            if not node.module or node.module.split(".")[-1] == scope:
                names.extend(item.name for item in node.names)
        elif isinstance(node, ast.Call):
            fn = node.func
            if ((isinstance(fn, ast.Name) and fn.id in {"__import__", "import_module"})
                    or (isinstance(fn, ast.Attribute) and fn.attr in {"__import__", "import_module"})):
                arg = node.args[0] if node.args else next((k.value for k in node.keywords if k.arg == "name"), None)
                if isinstance(arg, ast.Constant) and isinstance(arg.value, str):
                    names = [arg.value]
        if any(forbidden in name.split(".") for name in names):
            raise ValueError(f"脚本第 {node.lineno} 行禁止跨阶段导入 {forbidden}，请通过 work/ 交换数据。")


def put_script(session, sid, script, attempt_id=None):
    if not isinstance(script, str) or not script.strip() or "\x00" in script or len(script.encode()) > SCRIPT_LIMIT:
        raise ValueError("实验脚本不能为空且不能超过 256 KiB。")
    relative = f"runs/{attempt_id}/experiment.py" if attempt_id else f"judges/{sha(script.encode())}.py"
    return put(session, sid, relative, script.encode())


def script(session, entry):
    if hasattr(entry, "verifier_key"):
        key, digest = entry.verifier_key, entry.verifier_sha256
    else:
        key, digest = entry.script_key, entry.script_sha256
    return read_verified(_store(session), key, digest, SCRIPT_LIMIT).decode()


def _safe_name(name):
    if (not isinstance(name, str) or not name or name != name.strip() or len(name.encode()) > 200
            or name in {".", ".."} or ".." in name or re.search(r'[/\\:"<>|?*\x00-\x1f\x7f]', name)
            or any(unicodedata.category(char).startswith("C") for char in name)):
        raise ValueError("文件名须为安全的单层相对文件名。")
    return name


def _reference(session, item, root):
    """在安装前和控制事务提交前分别校验存活性及来源范围，避免读删竞争。"""
    kind = item["kind"]
    vid = item.get("version_id")
    if kind in ("inline_text", "inline_json"):
        if vid:
            raise ValueError("内联数据不接受版本指针。")
        return None, None
    if kind in ("source_body", "source_original"):
        version = session.get(SourceVersion, vid) if vid else None
        if not version or version.status not in ("ready", "partial") or not session.scalar(
            select(Source.id).where(
                Source.id == version.source_id, Source.deleted_at.is_(None),
                scope_predicate(session, root_id=root.id),
            )
        ):
            raise ValueError("材料版本不存在、不可用或超出当前权限。")
        return version.source_id, version
    if kind == "knowledge_body":
        version = session.get(KnowledgeVersion, vid) if vid else None
        doc = session.get(KnowledgeDocument, version.document_id) if version else None
        current = session.get(KnowledgeVersion, doc.current_version_id) if doc and doc.current_version_id else None
        if not current or doc.deleted_at or current.archived or version.archived:
            raise ValueError("知识文章已移除、归档或版本不可用。")
        return doc.id, version
    raise ValueError("不支持的输入材料类型。")


def _input_bytes(session, item, version, remaining):
    kind = item["kind"]
    if kind == "source_original":
        return read_verified(session.info.get("source_store"), version.storage_key,
                             version.original_hash or version.content_hash, remaining)
    if kind == "source_body":
        # PDF 重试页可能最后写入，须和材料库封存正文摘要时的页序一致。
        segments = session.scalars(select(SourceSegment.text).where(
            SourceSegment.source_version_id == version.id, SourceSegment.status == "ready",
        ).order_by(SourceSegment.page.asc().nulls_first(), SourceSegment.position).execution_options(yield_per=64))
        data = bytearray()
        for segment in segments:
            data.extend(segment.encode())
            if len(data) > remaining:
                raise ValueError("实验输入总量不得超过 8 MiB。")
        if not data or (version.body_hash and sha(data) != version.body_hash):
            raise ValueError("材料正文为空或校验失败。")
        return bytes(data)
    if kind == "knowledge_body":
        if version.body_storage_key:
            return read_verified(_store(session), version.body_storage_key, version.body_sha256, remaining)
        return version.body.encode()
    if kind == "inline_json" and "content" in item:
        return canonical(item["content"])
    if kind == "inline_text" and isinstance(item.get("content"), str):
        return item["content"].encode()
    raise ValueError("内联数据格式无效。")


def freeze_inputs(session, sid, inputs, root):
    if not isinstance(inputs, list) or len(inputs) > 20:
        raise ValueError("实验输入不能超过 20 份。")
    remaining = 8 * MIB
    manifest = []
    names = {"manifest.json"}
    for item in inputs:
        if not isinstance(item, dict) or not isinstance(item.get("name"), str) or "kind" not in item:
            raise ValueError("输入材料缺少文件名或类型。")
        name = _safe_name(unicodedata.normalize("NFKC", item["name"]))
        if name.casefold() in names:
            raise ValueError("实验输入文件名重复或与系统清单冲突。")
        names.add(name.casefold())
        visibility = item.get("visibility", "shared")
        if visibility not in ("shared", "verifier_only"):
            raise ValueError("输入可见性无效。")
        owner, version = _reference(session, item, root)
        data = _input_bytes(session, item, version, remaining)
        remaining -= len(data)
        if remaining < 0:
            raise ValueError("实验输入总量不得超过 8 MiB。")
        key, digest = put(session, sid, f"inputs/{sha(data)}", data)
        manifest.append({
            "name": name, "kind": item["kind"], "visibility": visibility, "ref_id": owner, "version_id": version.id if version else None,
            "storage_key": key, "sha256": digest, "bytes": len(data),
        })
    return manifest


def recheck_inputs(session, manifest, root):
    for item in manifest:
        if _reference(session, item, root)[0] != item["ref_id"]:
            raise ValueError("材料引用已失效，请重新确认。")


def request_for(session, series, row):
    if (row.specification["input_sha256"] != sha(canonical(series.input_manifest))
            or row.specification["verifier_sha256"] != series.verifier_sha256
            or row.specification["metric_sha256"] != sha(canonical(series.metric_spec))
            or row.specification["script_sha256"] != row.script_sha256):
        raise ValueError("已批准的实验规格摘要不匹配。")
    files = {}
    remaining = 8 * MIB
    for item in series.input_manifest:
        data = read_verified(_store(session), item["storage_key"], item["sha256"], remaining)
        remaining -= len(data)
        files[_safe_name(item["name"])] = data
    from knowledgeops_agent.assets.storage import mounts
    main = script(session, row)
    return RunnerRequest(
        asset_mounts=mounts(session, series), helper_files=row.helper_files,
        attempt_id=row.id, verifier_script=script(session, series), verifier_sha256=series.verifier_sha256,
        experiment_script=main, experiment_sha256=row.script_sha256, inputs=files,
        visibility={item["name"]: item.get("visibility", "shared") for item in series.input_manifest},
        timeout_seconds=series.timeout_seconds, seed=series.metric_spec["seed"],
    )


def resolve_git_request(request, root, row, large):
    """仅在读事务结束后进入仓库；按已批准的不可变提交读取。"""
    from dataclasses import replace
    from functools import partial

    from .git_code_source import GitRepoCodeSource

    source = GitRepoCodeSource(root)
    if large:
        return replace(request, materialize_code=partial(source.materialize_to_dir, row))
    bundle = source.list_files(row)
    return replace(request, experiment_script=bundle[0]["content"], helper_files=bundle[1:])


def _mime(name, data):
    _safe_name(name)
    suffix = name.rpartition(".")[2]
    if suffix not in MIME or (suffix == "log" and name not in STANDARD):
        raise ValueError("不支持的实验产物类型。")
    if suffix == "png" and (len(data) > 2 * MIB or not data.startswith(PNG)):
        raise ValueError("PNG 图表格式或体积不合法。")
    if len(data) > 4 * MIB or (suffix == "log" and len(data) > SCRIPT_LIMIT):
        raise ValueError("实验产物超过单文件限制。")
    if suffix not in ("png", "log"):
        data.decode("utf-8")
    return MIME[suffix]


def publish(session, sid, eid, result):
    """先写受管资产再取得控制锁，输出展示名不参与拼接路径。"""
    outputs = {"stdout.log": result.stdout, "stderr.log": result.stderr}
    if len(result.artifacts) > 128 or outputs.keys() & result.artifacts.keys():
        raise ValueError("产物清单越界或覆盖日志。")
    outputs.update(result.artifacts)
    if sum(len(data) for data in outputs.values()) > 10 * MIB:
        raise ValueError("实验总产物超过 10 MiB。")
    manifest = []
    for name, data in outputs.items():
        mime = _mime(name, data)
        suffix = name.rpartition(".")[2]
        basename = name if name in STANDARD else f"{sha(data)}.{suffix}"
        key, digest = put(session, sid, f"runs/{eid}/{basename}", data)
        manifest.append({
            "name": name, "kind": STANDARD.get(name, "chart" if suffix == "png" else "table"),
            "mime_type": mime, "storage_key": key, "sha256": digest, "bytes": len(data),
        })
    return manifest


def artifact(session, row, name):
    _safe_name(name)
    entry = next((a for a in row.artifacts if a["name"] == name), None)
    if entry is None:
        raise KeyError("没有找到该实验产物。")
    key = entry["storage_key"]
    if not key.startswith(f"research/experiments/{row.series_id}/runs/{row.id}/"):
        raise ValueError("产物指针超出当前实验范围。")
    data = read_verified(_store(session), key, entry["sha256"], 4 * MIB)
    mime = _mime(name, data)
    if entry.get("mime_type") != mime or entry["bytes"] != len(data):
        raise ValueError("产物类型或摘要不匹配。")
    return data, mime
