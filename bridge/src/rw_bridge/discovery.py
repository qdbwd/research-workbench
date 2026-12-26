"""只探测本机可执行文件，不自动安装、不提交模型请求。"""

import os
import shutil
import subprocess
from pathlib import Path


def discover():
    agy = shutil.which("agy")
    adapter = shutil.which("codex-acp")
    codex = shutil.which("codex")
    if os.name == "nt":
        local = os.environ.get("LOCALAPPDATA")
        if local and (binary := Path(local) / "agy/bin/agy.exe").is_file():
            agy = str(binary)
        try:
            folder = subprocess.check_output(
                [
                    "powershell.exe",
                    "-NoProfile",
                    "-NonInteractive",
                    "-Command",
                    "(Get-AppxPackage -Name OpenAI.Codex).InstallLocation",
                ],
                text=True,
                timeout=6,
                stderr=subprocess.DEVNULL,
            ).strip()
            for location in filter(None, (line.strip() for line in folder.splitlines())):
                binary = next(
                    (
                        p
                        for suffix in ("app/resources/codex.exe", "resources/codex.exe")
                        if (p := Path(location) / suffix).is_file()
                    ),
                    None,
                )
                if binary:
                    codex = str(binary)
                    break
        except (OSError, subprocess.SubprocessError):
            pass
    return dict(git=shutil.which("git"), agy=agy, codex=codex, codex_acp=adapter)


def version(path):
    if path:
        try:
            return (
                subprocess.check_output(
                    [path, "--version"],
                    stderr=subprocess.DEVNULL,
                    timeout=6,
                    encoding="utf-8",
                    errors="replace",
                )
                .strip()
                .splitlines()[0][:128]
            )
        except (OSError, subprocess.SubprocessError, IndexError, UnicodeError):
            pass
    return None


def commands(paths, *, auto_approve=False):
    result = {}
    if paths["agy"]:
        result["antigravity"] = [paths["agy"], "acp", "--stdio"]
        if auto_approve:
            result["antigravity"].append("--dangerously-skip-permissions")
    if paths["codex"] and paths["codex_acp"]:
        result["codex"] = [paths["codex_acp"], "-c", 'forced_login_method="chatgpt"']
    return result
