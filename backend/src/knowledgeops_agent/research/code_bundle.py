"""候选程序快照。裁判不复用此目录，也不加载候选辅助模块。"""

import ast
import hashlib
import os
import sys
from pathlib import Path
from typing import Protocol, TypedDict

from knowledgeops_agent.assets import AssetError

from .experiment_assets import check_stage_imports


class HelperError(AssetError, ValueError):
    """兼容旧工具输入检查，并向调用方返回明确的 422。"""

    def __init__(self, code):
        super().__init__(422, code)


class CodeFileEntry(TypedDict):
    path: str
    content: str
    sha256: str
    size_bytes: int


CodeBundleManifest = list[CodeFileEntry]


class CodeBundleSource(Protocol):
    def materialize_to_dir(self, attempt, target_dir: Path) -> CodeBundleManifest: ...
    def list_files(self, attempt) -> list[CodeFileEntry]: ...


def check_python(source):
    try:
        node = ast.parse(source)
    except (SyntaxError, RecursionError, ValueError):
        raise HelperError("invalid_helper_syntax") from None
    try:
        check_stage_imports(node, verifier=False)
    except ValueError:
        raise HelperError("forbidden_cross_stage_import") from None


def freeze_helpers(items, settings=None):
    if len(items) > getattr(settings, "experiment_max_helper_files", 64):
        raise HelperError("too_many_helpers")
    result = []
    total = 0
    paths = set()
    for item in items:
        data = item if isinstance(item, dict) else item.model_dump()
        path, source = data.get("path"), data.get("content")
        if not isinstance(path, str) or not isinstance(source, str):
            raise HelperError("invalid_helper_file")
        parts = path.split("/")
        key = path.casefold()
        if (
            not path.isprintable()
            or "\\" in path
            or ":" in path
            or len(parts) > 6
            or any(not x or x.startswith(".") or len(x.encode()) > 255 for x in parts)
            or Path(path).suffix not in {".py", ".yaml", ".yml", ".json", ".toml", ".txt", ".md"}
            or any(p.casefold() in {"experiment.py", "verifier.py"} for p in parts)
            or any(x == key or x.startswith(key + "/") or key.startswith(x + "/") for x in paths)
        ):
            raise HelperError("invalid_helper_path")
        paths.add(key)
        raw = source.encode()
        total += len(raw)
        if (
            "\0" in source
            or len(raw) > 524288
            or total > getattr(settings, "experiment_max_helper_total_bytes", 4194304)
        ):
            raise HelperError("helper_size")
        if path.endswith(".py"):
            if parts[0].split(".")[0] in (
                sys.stdlib_module_names | {"builtins", "sitecustomize", "usercustomize", "verifier"}
            ):
                raise HelperError("stdlib_shadowing")
            check_python(source)
        result.append(
            dict(
                path=path,
                content=source,
                size_bytes=len(raw),
                sha256=hashlib.sha256(raw).hexdigest(),
            )
        )
    return result


def install(root, path, data):
    fd = os.open(root, os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        *parts, name = path.split("/")
        if any(not x or x in {".", ".."} for x in [*parts, name]):
            raise ValueError("unsafe_path")
        for part in parts:
            try:
                os.mkdir(part, 0o755, dir_fd=fd)
            except FileExistsError:
                pass
            child = os.open(part, os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
            os.fsync(fd)
            os.close(fd)
            fd = child
        with os.fdopen(
            os.open(name, os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_WRONLY, 0o644, dir_fd=fd),
            "wb",
        ) as f:
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
        os.fsync(fd)
    finally:
        os.close(fd)


class PgImmutableCodeSource:
    def __init__(self, settings=None):
        self.settings = settings

    def list_files(self, attempt):
        result = freeze_helpers(attempt.helper_files, self.settings)
        if result != attempt.helper_files:
            raise HelperError("helper_digest")
        return result

    def materialize_to_dir(self, attempt, target_dir):
        files = self.list_files(attempt)
        install(target_dir, "experiment.py", attempt.experiment_script.encode())
        for f in files:
            install(target_dir, f["path"], f["content"].encode())
        return files
