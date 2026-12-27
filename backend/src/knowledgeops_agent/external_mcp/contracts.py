"""管理面只出示前缀。签发响应单独定义，不进入通用回执。"""

from datetime import datetime
from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, StringConstraints, model_validator

Name = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=32)]
ReadRate = Annotated[int, Field(ge=10, le=600)]
WriteRate = Annotated[int, Field(ge=1, le=120)]


class Command(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    operation_id: str = Field(min_length=1, max_length=128)

    @model_validator(mode="after")
    def validate_fields(self):
        for name in self.model_fields_set:
            value = getattr(self, name)
            if value is None and not name.endswith("_override"):
                raise ValueError("字段不可置空")
            if isinstance(value, str) and not value.isprintable():
                raise ValueError("非法字符")
        return self


class Update(Command):
    expected_revision: int = Field(ge=1)


class ExternalMcpSettingsUpdate(Update):
    enabled: bool | None = None
    default_read_rpm: ReadRate | None = None
    default_write_rpm: WriteRate | None = None
    audit_retention_days: int | None = Field(None, ge=1, le=365)
    audit_max_entries: int | None = Field(None, ge=100, le=5000)


class ExternalMcpClientCreate(Command):
    name: Name
    allow_draft_write: bool = False
    allow_experiment_submit: bool = False
    require_experiment_approval: bool = False


class ExternalMcpClientUpdate(Update):
    name: Name | None = None
    status: Literal["active", "paused"] | None = None
    allow_draft_write: bool | None = None
    allow_experiment_submit: bool | None = None
    require_experiment_approval: bool | None = None
    read_rpm_override: ReadRate | None = None
    write_rpm_override: WriteRate | None = None


class ExternalMcpRevokeRequest(Update):
    confirm_name: Name


class ExternalMcpAuditClearRequest(Command):
    pass


class View(BaseModel):
    model_config = ConfigDict(from_attributes=True)


class ExternalMcpSettingsView(View):
    enabled: bool
    default_read_rpm: int
    default_write_rpm: int
    audit_retention_days: int
    audit_max_entries: int
    revision: int
    updated_at: datetime


class ExternalMcpClientView(View):
    id: str
    name: str
    status: Literal["active", "paused", "revoked"]
    token_prefix: str
    allow_draft_write: bool
    allow_experiment_submit: bool
    require_experiment_approval: bool
    read_rpm_override: int | None
    write_rpm_override: int | None
    total_calls: int
    blocked_calls: int
    last_used_at: datetime | None
    revoked_at: datetime | None
    revision: int
    created_at: datetime
    updated_at: datetime


class Snippets(BaseModel):
    agy_cli: str
    codex_cli: str
    mcp_config_json: str
    bridge_stdio_json: str


class ExternalMcpClientCreatedResponse(BaseModel):
    client: ExternalMcpClientView
    access_token: str
    snippets: Snippets


class Stats(BaseModel):
    total_calls: int
    blocked_calls: int
    active_clients: int


class ExternalMcpOverviewResponse(BaseModel):
    feature_enabled: bool
    settings: ExternalMcpSettingsView
    clients: list[ExternalMcpClientView]
    endpoint_url: str
    stats_24h: Stats


class ExternalMcpAuditItem(View):
    id: str
    mode: str
    client_id: str | None
    client_label: str
    delegation_id: str | None
    tool_name: str
    target_summary: str
    outcome: str
    reason_code: str | None
    duration_ms: int
    request_id: str
    created_at: datetime


class ExternalMcpAuditPageResponse(BaseModel):
    items: list[ExternalMcpAuditItem]
    next_cursor: str | None


class ExternalMcpAuditClearedResponse(BaseModel):
    deleted_count: int
