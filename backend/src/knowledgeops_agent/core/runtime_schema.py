"""控制面与独立侧车共享的纯数据合同，无应用依赖。"""

import codecs
from pathlib import Path
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, model_validator


class Profile(BaseModel):
    model_config = ConfigDict(
        extra="forbid", strict=True, hide_input_in_errors=True, allow_inf_nan=False
    )
    id: str = Field(pattern=r"^[a-z0-9][a-z0-9_-]{1,63}$")
    display_name: str
    description: str
    runner_kind: Literal["python-sandbox-v1", "provisioner-v1"]
    pool: Literal["cpu_lite", "cpu_heavy", "gpu"]
    image: str | None = Field(
        pattern=r"^[a-zA-Z0-9][a-zA-Z0-9_./:-]{0,239}(@sha256:[a-f0-9]{64})?$"
    )
    gpu: bool
    memory_mb: int = Field(gt=0)
    shm_size_mb: int = Field(gt=0)
    cpu_cores: float = Field(gt=0)
    pids_limit: int = Field(gt=0)
    default_timeout_seconds: int
    min_timeout_seconds: int
    max_timeout_seconds: int
    max_output_mb: int = Field(ge=1)
    supports_export: bool
    cache_tmpfs_mb: int = Field(ge=0)
    use_triton_cache_env: bool
    recommended_min_free_vram_mib: int = Field(ge=0)
    env: dict[str, str]
    installed_packages: list[str]
    prompt_hints: str

    @model_validator(mode="after")
    def validate_policy(self):
        lite = self.id == "cpu-lite"
        if (
            not 1
            <= self.min_timeout_seconds
            <= self.default_timeout_seconds
            <= self.max_timeout_seconds
            <= 3600
        ):
            raise ValueError("档位超时范围非法")
        if (
            lite != (self.runner_kind == "python-sandbox-v1")
            or lite != (self.pool == "cpu_lite")
            or self.gpu != (self.pool == "gpu")
        ):
            raise ValueError("档位执行池不匹配")
        if (
            lite
            and (self.image or self.supports_export or self.max_timeout_seconds > 120)
            or not lite
            and (not self.image or ".." in self.image)
        ):
            raise ValueError("非法镜像或轻量档位限制")
        if any(
            not k.isidentifier()
            or k in {"TRITON_CACHE_DIR", "PYTHONPATH", "PYTHONHOME"}
            or "\0" in v
            for k, v in self.env.items()
        ):
            raise ValueError("非法环境变量")
        return self


class Registry(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    schema_version: Literal[1]
    profiles: list[Profile]


def load_profiles(path):
    rows = Registry.model_validate_json(Path(path).read_bytes()).profiles
    result = {p.id: p for p in rows}
    if "cpu-lite" not in result or len(result) != len(rows):
        raise ValueError("缺少轻量档位或 ID 重复")
    return result


def log_chunk(raw, offset, limit, done, *, truncated=False):
    # 按消费的原始字节推进游标，跨块的半个字符留给下一次请求。
    data = raw[offset : offset + limit]
    decoder = codecs.getincrementaldecoder("utf-8")("replace")
    text = decoder.decode(data, final=done and offset + len(data) >= len(raw))
    end = offset + len(data) - len(decoder.getstate()[0])
    return dict(
        offset=offset,
        next_offset=end,
        total_bytes=len(raw),
        eof=done and end >= len(raw),
        truncated=truncated,
        text=text,
    )
