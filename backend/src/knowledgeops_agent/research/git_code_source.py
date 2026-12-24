"""每个系列两个无共享对象的裸仓。只从指定 commit 读对象，绝不在服务端 checkout。"""

import fcntl
import hashlib
import os
import re
import shutil
import subprocess
import tempfile
from contextlib import contextmanager
from pathlib import Path
from uuid import UUID

from . import code_bundle, experiment_assets

ENV = {
    "PATH": "/usr/bin:/bin",
    "GIT_CONFIG_NOSYSTEM": "1",
    "GIT_CONFIG_GLOBAL": "/dev/null",
    "LC_ALL": "C",
    "GIT_TERMINAL_PROMPT": "0",
}
SHA = re.compile("[0-9a-f]{40}")


def git(repo, *args, data=None, limit=512 * 1024):
    # 不使用管道无界缓存 ls-tree；大树只取上限以内，退出时回收子进程。
    with tempfile.TemporaryFile() as output:
        result = subprocess.run(
            ["git", "--git-dir", str(repo), *args],
            input=data,
            env=ENV,
            stdout=output,
            stderr=subprocess.DEVNULL,
            timeout=15,
        )
        if result.returncode or output.tell() > limit:
            raise ValueError("Git 对象无效或超过上限")
        output.seek(0)
        return output.read()


def directory(parent, name):
    path = parent / name
    path.mkdir(mode=0o700, exist_ok=True)
    if path.is_symlink() or not path.is_dir():
        raise ValueError("不安全的仓库路径")
    return path


class CodingRepoStore:
    def __init__(self, root):
        self.root = directory(Path(root), "experiment-repos")

    @contextmanager
    def lock(self, sid):
        if str(UUID(sid)) != sid:
            raise ValueError("系列路径无效")
        folder = directory(self.root, sid)
        with os.fdopen(
            os.open(folder / "repo.lock", os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600), "rb+"
        ) as f:
            fcntl.flock(f, fcntl.LOCK_EX)
            yield folder

    @staticmethod
    @contextmanager
    def before_lock(sessions, sid):
        # 若原委派在 receive-pack 期间被取消，先等它退出再锁定裁判。
        store = sessions.kw.get("info", {}).get("file_store")
        if (
            store
            and re.fullmatch("[0-9a-f-]{36}", sid)
            and (store.root / "experiment-repos" / sid / "repo.lock").is_file()
        ):
            with CodingRepoStore(store.root).lock(sid):
                yield
        else:
            yield

    def ensure(self, sid, role, script=None):
        if role not in ("candidate", "verifier"):
            raise ValueError("未知仓库")
        with self.lock(sid) as folder:
            repo = folder / (role + ".git")
            if repo.is_symlink():
                raise ValueError("不安全的仓库路径")
            if repo.is_dir():
                if role == "verifier" and script is not None:
                    parent = git(repo, "rev-parse", "refs/heads/main").decode().strip()
                    oid = git(repo, "hash-object", "-w", "--stdin", data=script.encode()).strip()
                    entry = b"100644 blob " + oid + b"\tverifier.py"
                    entries = git(repo, "ls-tree", "-z", parent).split(b"\0")[:-1]
                    if entry not in entries:
                        entries = [x for x in entries if x.partition(b"\t")[2] != b"verifier.py"]
                        tree = (
                            git(repo, "mktree", "-z", data=b"\0".join([*entries, entry, b""]))
                            .strip()
                            .decode()
                        )
                        head = (
                            git(
                                repo,
                                "-c",
                                "user.name=Workbench",
                                "-c",
                                "user.email=bridge@localhost",
                                "commit-tree",
                                tree,
                                "-p",
                                parent,
                                "-m",
                                "Sync verifier",
                            )
                            .decode()
                            .strip()
                        )
                        git(repo, "update-ref", "refs/heads/main", head, parent)
                return repo
            with tempfile.TemporaryDirectory(dir=folder) as tmp:
                stage = Path(tmp) / "repo"
                git(stage, "init", "--bare", "--initial-branch=main", "--template=")
                for k, v in {
                    "receive.denyNonFastForwards": "true",
                    "receive.denyDeletes": "true",
                    "receive.maxInputSize": "10485760",
                    "receive.fsckObjects": "true",
                    "http.receivepack": "true",
                    "gc.auto": "0",
                    "core.fsync": "committed",
                }.items():
                    git(stage, "config", k, v)
                data = b""
                if script:
                    oid = git(stage, "hash-object", "-w", "--stdin", data=script.encode()).strip()
                    name = b"experiment.py" if role == "candidate" else b"verifier.py"
                    data = b"100644 blob " + oid + b"\t" + name + b"\n"
                tree = git(stage, "mktree", data=data).strip().decode()
                sha = (
                    git(
                        stage,
                        "-c",
                        "user.name=Workbench",
                        "-c",
                        "user.email=bridge@localhost",
                        "commit-tree",
                        tree,
                        "-m",
                        "Initial",
                    )
                    .strip()
                    .decode()
                )
                git(stage, "update-ref", "refs/heads/main", sha)
                stage.rename(repo)
                fd = os.open(folder, os.O_DIRECTORY | os.O_NOFOLLOW)
                try:
                    os.fsync(fd)
                finally:
                    os.close(fd)
            return repo

    def remove(self, sid):
        with self.lock(sid) as folder:
            shutil.rmtree(folder)

    def head(self, sid, role):
        with self.lock(sid) as folder:
            return git(folder / (role + ".git"), "rev-parse", "refs/heads/main").decode().strip()

    def scan(self, sid, role, sha, *, latest=False):
        if role not in ("verifier", "candidate") or not SHA.fullmatch(sha or ""):
            raise ValueError("无效提交")
        with self.lock(sid) as folder:
            repo = folder / (role + ".git")
            if repo.is_symlink():
                raise ValueError("不安全的仓库路径")
            if latest and git(repo, "rev-parse", "refs/heads/main").decode().strip() != sha:
                raise ValueError("不是当前提交")
            records = git(repo, "ls-tree", "-rlz", sha).split(b"\0")[:-1]
            if len(records) > 64:
                raise ValueError("文件数超过 64")
            files = {}
            total = 0
            for entry in records:
                meta, path = entry.split(b"\t", 1)
                mode, kind, oid, size = meta.split()
                if mode not in (b"100644", b"100755") or kind != b"blob":
                    raise ValueError("不支持符号链接或子模块")
                total += int(size)
                if total > 4 << 20 or int(size) > 524288:
                    raise ValueError("代码包过大")
                raw = git(repo, "cat-file", "blob", oid.decode())
                if any(x < 32 and x not in (9, 10, 13) for x in raw):
                    raise ValueError("二进制文件")
                files[path.decode()] = raw.decode()
        verifier = role == "verifier"
        main = "verifier.py" if verifier else "experiment.py"
        script = files.pop(main, None)
        experiment_assets.preflight(script, verifier=verifier)
        if not verifier:
            code_bundle.check_python(script)
        if verifier and any(k.endswith(".py") for k in files):
            raise ValueError("裁判仅支持单个 verifier.py")
        helpers = code_bundle.freeze_helpers([dict(path=k, content=v) for k, v in files.items()])
        return [
            dict(
                path=main,
                content=script,
                size_bytes=len(script.encode()),
                sha256=hashlib.sha256(script.encode()).hexdigest(),
            ),
            *helpers,
        ]


class GitRepoCodeSource(code_bundle.CodeBundleSource):
    def __init__(self, root):
        self.store = CodingRepoStore(root)

    def list_files(self, attempt):
        files = self.store.scan(attempt.series_id, "candidate", attempt.code_commit_sha)
        manifest = [{k: v for k, v in f.items() if k != "content"} for f in files[1:]]
        if files[0]["sha256"] != attempt.script_sha256 or manifest != attempt.helper_files:
            raise ValueError("提交与批准摘要不符")
        return files

    def materialize_to_dir(self, attempt, target_dir):
        files = self.list_files(attempt)
        for f in files:
            code_bundle.install(target_dir, f["path"], f["content"].encode())
        return files[1:]
