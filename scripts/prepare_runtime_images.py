"""离线预览参考构建命令。仅显式执行时访问 Docker，绝不从服务或单测自动运行。"""

import argparse
import json
import shlex
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def main():
    parser = argparse.ArgumentParser()
    templates = {f.stem: f for f in (ROOT / "infra/runtimes").glob("*.Dockerfile")}
    parser.add_argument("--profile", required=True, choices=sorted(templates))
    parser.add_argument("--dry-run", action="store_true")
    parser.add_argument("--arch", default="12.0")
    args = parser.parse_args()
    profiles = json.loads((ROOT / "config/runtime-profiles.json").read_text(encoding="utf8"))[
        "profiles"
    ]
    profile = next((p for p in profiles if p["id"] == args.profile), None)
    if not profile or not profile.get("image"):
        parser.error("未注册参考镜像")
    image = profile["image"]
    commands = [
        [
            "docker",
            "build",
            "-f",
            str(templates[args.profile]),
            *(["--build-arg", "TORCH_CUDA_ARCH_LIST=" + args.arch] if profile["gpu"] else []),
            "-t",
            image,
            str(ROOT / "infra/runtimes"),
        ]
    ]
    if profile["gpu"]:
        smoke = "import torch;print(torch.cuda.get_device_capability());a=torch.ones((16,16),device='cuda');assert (a@a).sum().item()==4096;torch.cuda.synchronize()"
        if args.profile == "gpu-vllm":
            smoke = "import vllm;" + smoke
        commands.append(
            [
                "docker",
                "run",
                "--rm",
                "--init",
                "--network=none",
                "--read-only",
                "--user=65534:65534",
                "--tmpfs=/tmp:rw,noexec,nosuid,nodev,uid=65534,gid=65534,mode=0700",
                "--gpus=1",
                "--entrypoint=python3",
                image,
                "-P",
                "-B",
                "-c",
                smoke,
            ]
        )
    for cmd in commands:
        print(shlex.join(cmd), flush=True)
        if not args.dry_run:
            subprocess.run(cmd, check=True)


if __name__ == "__main__":
    main()
