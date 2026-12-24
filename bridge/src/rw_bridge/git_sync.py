"""只访问配对源的固定路径。ACP 启动前结束带认证头的 Git，并保留独立的推送配置。"""

import base64
import os
import re
import shutil
import subprocess
import tempfile
from pathlib import Path
from uuid import UUID, uuid4

IGNORE = (
    ".research-context/\n__pycache__/\n.venv/\n*.pt\n*.safetensors\n*.bin\n*.ckpt\n.gitignore\n"
    ".pytest_cache/\n.ruff_cache/\n.mypy_cache/\n*.pyc\n.gemini/\n.codex/\n"
)


def git(args, cwd, token=None):
    env = {
        k: v
        for k, v in os.environ.items()
        if k.upper() in {"PATH", "SYSTEMROOT", "WINDIR", "TEMP", "TMP", "LANG", "LC_ALL"}
    }
    env.update(
        GIT_CONFIG_NOSYSTEM="1",
        GIT_CONFIG_GLOBAL=os.devnull,
        GIT_TERMINAL_PROMPT="0",
        GIT_ALLOW_PROTOCOL="http:https",
    )
    if token:
        env.update(
            GIT_CONFIG_COUNT="1",
            GIT_CONFIG_KEY_0="http.extraHeader",
            GIT_CONFIG_VALUE_0="Authorization: Basic "
            + base64.b64encode(("git:" + token).encode()).decode(),
        )
    try:
        cmd = [
            "git",
            "-c",
            "core.autocrlf=false",
            "-c",
            "core.quotepath=false",
            *(["-c", "http.sslBackend=schannel"] if os.name == "nt" and token else []),
            "-c",
            "credential.helper=",
            "-c",
            "http.followRedirects=false",
            "-c",
            "core.hooksPath=" + os.devnull,
            "-c",
            "core.symlinks=false",
            "-c",
            "user.name=Workbench",
            "-c",
            "user.email=bridge@localhost",
            *args,
        ]
        return (
            subprocess.check_output(cmd, cwd=cwd, env=env, stderr=subprocess.DEVNULL, timeout=60)
            .decode()
            .strip()
        )
    finally:
        env.clear()


class Workspace:
    def __init__(self, root, url, f):
        self.root = Path(root).resolve()
        sid = f["series_id"]
        role = f["repo_role"]
        if str(UUID(sid)) != sid or role not in ("candidate", "verifier"):
            raise ValueError()
        self.path = self.root / sid / role
        self.relative = f"/api/coding-bridge/git/{sid}/{role}"
        if f["git_url"] != self.relative:
            raise ValueError()
        self.url = url + self.relative
        self.temp = None

    def check(self):
        if self.path.resolve() != self.path or not self.path.resolve().is_relative_to(self.root):
            raise ValueError("工作区路径越界")

    def prepare(self, frame):
        self.check()
        self.path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        self.check()
        if self.path.exists():
            # 仅替换连接器创建的目录，保留上一次本地工作副本供人工核对。
            if not (self.path / ".research-context/TASK.md").is_file():
                raise ValueError("拒绝覆盖现有目录")
            self.path.rename(self.path.with_name(self.path.name + ".previous-" + uuid4().hex))
        self.temp = tempfile.TemporaryDirectory(prefix="rw-sync-")
        trusted = Path(self.temp.name)
        git(
            ["clone", "--single-branch", "--no-tags", "--no-checkout", self.url, "."],
            trusted,
            frame.pop("git_token"),
        )
        sha = frame["base_commit_sha"]
        if not re.fullmatch("[0-9a-f]{40}", sha):
            raise ValueError()
        self.head = git(["rev-parse", "HEAD"], trusted)
        self.base = sha
        git(["read-tree", sha], trusted)
        names = git(["ls-files", "--stage", "-z"], trusted).split("\0")
        for line in filter(None, names):
            mode, path = line.split("\t", 1)
            if (
                not mode.startswith(("100644 ", "100755 "))
                or "\\" in path
                or ":" in path
                or any(part.startswith(".") for part in path.split("/"))
            ):
                raise ValueError("不安全的工作树")
        self.path.mkdir(mode=0o700)
        self.check()
        git(["--work-tree=" + str(self.path), "checkout-index", "--all"], trusted)
        shutil.copytree(trusted / ".git", self.path / ".git")
        (self.path / ".gitignore").write_text(IGNORE, encoding="utf8")
        ctx = self.path / ".research-context"
        ctx.mkdir()
        (ctx / "TASK.md").write_text(frame["task_markdown"], encoding="utf8")
        return sha

    def collect(self, frame):
        self.check()
        if frame["git_url"] != self.relative:
            raise ValueError()
        trusted = Path(self.temp.name)
        # ACP 可能改写工作目录 .git/config、hooks 乃至远端；推送完全绕开它。
        args = ["--git-dir=" + str(trusted / ".git"), "--work-tree=" + str(self.path)]
        (trusted / ".git/info").mkdir(exist_ok=True)
        (trusted / ".git/info/exclude").write_text(IGNORE, encoding="utf8")
        git([*args, "add", "-A", "--", "."], self.path)
        if git([*args, "ls-files", "--", ".research-context", ".gitignore"], self.path):
            raise ValueError("任务说明不得提交")
        tree = git([*args, "write-tree"], self.path)
        if tree in (
            git(["rev-parse", "HEAD^{tree}"], trusted),
            git(["rev-parse", self.base + "^{tree}"], trusted),
        ):
            raise ValueError("无新提交")
        sha = git(
            ["commit-tree", tree, "-p", self.head, "-m", "Workbench " + frame["delegation_id"]],
            trusted,
        )
        git(["push", self.url, sha + ":refs/heads/main"], trusted, frame.pop("git_token"))
        return sha, len(git(["diff", "--name-only", self.head, sha], trusted).splitlines())

    def close(self):
        if self.temp:
            self.temp.cleanup()
