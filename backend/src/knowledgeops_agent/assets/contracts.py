"""下载和资产接口的公开字段；不把内部租约、磁盘临时路径和令牌序列化。"""

from datetime import datetime
from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, StringConstraints, model_validator

Category = Literal["dataset", "model", "package"]
Title = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=200)]
Tags = list[Annotated[str, StringConstraints(min_length=1, max_length=80)]]


class Input(BaseModel):
    model_config = ConfigDict(extra="forbid")

    @model_validator(mode="after")
    def no_null_character(self):
        if any(
            "\x00" in v
            for value in self.__dict__.values()
            for v in (value if isinstance(value, list) else [value])
            if isinstance(v, str)
        ):
            raise ValueError("不支持 NUL 字符")
        return self


class Operation(Input):
    operation_id: str | None = Field(None, min_length=1, max_length=128)


class Reject(Operation):
    reason: str | None = Field(None, max_length=2000)


class Update(Input):
    name: Title | None = None
    notes: str | None = Field(None, max_length=4000)
    tags: Tags | None = Field(None, max_length=50)


class Upload(Input):
    name: Title
    # 路径不能像展示标题一样自动去空格，否则会在安全校验前静默改名。
    filename: str = Field(min_length=1, max_length=200)
    category: Category
    notes: str = Field("", max_length=4000)
    tags: Tags = Field(default_factory=list, max_length=50)
    expected_bytes: int = Field(gt=0)


class Complete(Input):
    expected_sha256: str | None = Field(None, pattern="^[0-9a-fA-F]{64}$")


class UploadStarted(BaseModel):
    upload_id: str
    chunk_size: int
    total_chunks: int
    expires_at: datetime


class Chunk(BaseModel):
    upload_id: str
    index: int
    received_chunks_count: int
    received_bytes: int


class Cancelled(BaseModel):
    cancelled: Literal[True]


class SettingsPatch(Input):
    expected_revision: int = Field(ge=1)
    allowed_domains: list[Title] | None = Field(None, max_length=128)
    hf_mirror_url: str | None = Field(None, max_length=512)
    auto_approve_max_bytes: int | None = Field(None, ge=0, lt=2**63)
    vault_quota_bytes: int | None = Field(None, ge=104857600, lt=2**63)


class DownloadSettingsResponse(BaseModel):
    allowed_domains: list[str]
    hf_mirror_url: str | None
    auto_approve_max_bytes: int
    vault_quota_bytes: int
    downloads_enabled: bool
    revision: int


class Download(Operation):
    target_domain: Literal["compute_asset", "reading_source"]
    asset_category: Category | None = None
    provider: Literal["direct_url", "huggingface", "modelscope"]
    uri: str = Field(min_length=1, max_length=1500)
    display_name: Title
    revision: str | None = Field(None, max_length=150)
    allow_patterns: list[Title] = Field(default_factory=list, max_length=64)
    notes: str = Field("", max_length=4000)


class DownloadJobResponse(Download):
    model_config = ConfigDict(from_attributes=True)
    id: str
    requested_by: str
    status: str
    conversation_id: str | None
    research_task_id: str | None
    preflight_json: dict
    estimated_bytes: int | None
    downloaded_bytes: int
    speed_bps: int = 0
    result_source_id: str | None
    result_asset_id: str | None
    redownload_asset_id: str | None
    rejection_reason: str | None
    error_code: str | None
    error_message: str | None
    created_at: datetime
    digest_changed: bool


class Jobs(BaseModel):
    items: list[DownloadJobResponse]
    pending_approval_count: int
    active_count: int


class Summary(BaseModel):
    model_config = ConfigDict(from_attributes=True)
    id: str
    name: str
    content_sha256: str
    status: str


class ComputeAssetItem(Summary):
    category: Category
    storage_kind: str
    byte_size: int
    file_count: int
    tags: list[str]
    notes: str
    origin_type: str
    origin_uri: str | None
    origin_ref: str | None
    created_at: datetime
    evicted_at: datetime | None


class ComputeAssetDetail(ComputeAssetItem):
    storage_relpath: str | None
    manifest_relpath: str | None
    preview_json: dict
    can_redownload: bool = False
    history_reference_count: int = 0
    active_usages: list[dict] = []


class QuotaSummary(BaseModel):
    used_bytes: int
    reserved_bytes: int
    vault_quota_bytes: int
    available_bytes: int


class Assets(BaseModel):
    items: list[ComputeAssetItem]
    total: int
    quota: QuotaSummary


class Evicted(BaseModel):
    asset: ComputeAssetDetail
    freed_bytes: int


class Deleted(BaseModel):
    deleted: Literal[True]


class Removed(Deleted):
    freed_bytes: int
    mode: Literal["hard", "tombstone"]


class ClearedTerminalResponse(BaseModel):
    deleted: int
