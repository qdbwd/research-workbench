"""对外投影按字段白名单定义，不公开令牌摘要与连接实例。"""

from datetime import datetime
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, RootModel

from knowledgeops_agent.research.contracts import (
    ExperimentRunView,
    ExperimentSeriesView,
    OperationId,
)

Agent = Literal["antigravity", "codex"]


class View(BaseModel):
    model_config = ConfigDict(from_attributes=True)


class CodingBridgeView(View):
    id: str
    label: str
    status: str
    token_prefix: str
    default_agent: str
    default_timeout_seconds: int
    max_auto_clarify_rounds: int
    max_concurrent_acp: int
    host_name: str | None
    workspace_root_hint: str | None
    capabilities: dict
    revision: int
    last_seen_at: datetime | None
    revoked_at: datetime | None
    created_at: datetime
    updated_at: datetime
    online: bool = False


class CodingDelegationView(View):
    id: str
    task_id: str
    branch_id: str
    series_id: str
    bridge_id: str | None
    repo_role: str
    agent_kind: str
    agent_model: str | None
    origin: str
    propose_run_id: str | None
    source_revision_id: str
    source_control_version: int
    parent_experiment_id: str | None
    base_commit_sha: str | None
    result_commit_sha: str | None
    result_summary: str | None
    result_files_manifest: list
    preflight_status: str | None
    preflight_error: str | None
    applied_experiment_id: str | None
    goal: str
    timeout_seconds: int
    max_auto_clarify_rounds: int
    used_auto_clarify_rounds: int
    status: str
    acp_session_id: str | None
    workspace_path_hint: str | None
    pending_permission: dict | None
    stop_reason: str | None
    started_at: datetime | None
    finished_at: datetime | None
    created_at: datetime
    updated_at: datetime


class CodingClarificationView(View):
    id: str
    delegation_id: str
    round_no: int
    question: str
    context_hint: str | None
    routing: str
    status: str
    responder: str | None
    answer: str | None
    answer_evidence: list
    created_at: datetime
    answered_at: datetime | None


class CodingDelegationBrief(View):
    id: str
    task_id: str
    series_id: str
    branch_id: str
    repo_role: str
    agent_kind: str
    status: str


class CodingBridgeStatusResponse(View):
    configured: bool
    bridge: CodingBridgeView | None
    active_delegations: list[CodingDelegationBrief]
    active_acp_count: int
    feature_enabled: bool


class SystemStatusResponse(View):
    coding_bridge: CodingBridgeStatusResponse


class Write(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    operation_id: OperationId


class PairCodingBridgeRequest(Write):
    label: str = Field(min_length=1, max_length=100)


class PairCodingBridgeResponse(View):
    bridge: CodingBridgeView
    pairing_token: str
    bridge_command_hint: str


class RevokeCodingBridgeRequest(Write):
    expected_revision: int = Field(ge=1, strict=True)


class UpdateCodingBridgeSettingsRequest(RevokeCodingBridgeRequest):
    label: str | None = Field(None, min_length=1, max_length=100)
    default_agent: Agent | None = None
    default_timeout_seconds: int | None = Field(None, ge=60, le=3600, strict=True)
    max_auto_clarify_rounds: int | None = Field(None, ge=3, le=20, strict=True)
    max_concurrent_acp: int | None = Field(None, ge=1, le=3, strict=True)


class CodingDelegationListResponse(View):
    items: list[CodingDelegationView]


class CodingDelegationDetailResponse(View):
    delegation: CodingDelegationView
    clarifications: list[CodingClarificationView]


class CreateCodingDelegationRequest(Write):
    repo_role: Literal["verifier", "candidate"]
    agent_kind: Agent
    agent_model: str | None = Field(None, max_length=128, min_length=1)
    goal: str = Field(min_length=1, max_length=6000)
    parent_experiment_id: str | None = Field(None, max_length=36)
    timeout_seconds: int | None = Field(None, ge=60, le=3600, strict=True)
    max_auto_clarify_rounds: int | None = Field(None, ge=3, le=20, strict=True)
    expected_control_version: int = Field(ge=1, strict=True)


class CodingDelegationActionRequest(Write):
    action: Literal[
        "approve", "reject", "cancel", "steer", "apply_verifier", "submit_experiment", "discard"
    ]
    message: str | None = Field(None, max_length=6000, min_length=1)
    hypothesis_delta: str | None = Field(None, max_length=6000, min_length=1)
    expected_control_version: int | None = Field(None, ge=1, strict=True)


class ExperimentAttemptView(ExperimentRunView):
    """编码委派送评后沿用实验运行的完整字段。"""


class CodingDelegationActionResponse(View):
    delegation: CodingDelegationView
    experiment: ExperimentAttemptView | None = None
    series: ExperimentSeriesView | None = None


class AnswerClarificationRequest(Write):
    answer: str = Field(min_length=1, max_length=8000)


class ResolvePermissionRequest(Write):
    decision: Literal["allow", "deny"]
    option_id: str | None = Field(None, max_length=128)


class GitResponse(RootModel[bytes]):
    """原始 Git Smart HTTP 二进制响应。"""
