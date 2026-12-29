"""第一阶段可写简报字段及并发更新合同。"""

from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, RootModel, StringConstraints, model_validator

Identity = Annotated[str, Field(min_length=1, max_length=36)]
OperationId = Annotated[str, Field(min_length=1, max_length=200)]
GoalText = Annotated[str, Field(min_length=1, max_length=2000)]
BriefText = Annotated[str, Field(max_length=4000)]
ResearchMarkdown = Annotated[str, Field(max_length=8000)]
MaterialCategory = Literal["raw", "note", "experiment", "reference"]
ResearchPhase = Literal["exploration", "investigation", "validation", "synthesis"]
ResearchCapability = Literal["product_design", "technical_research", "experiment_analysis"]


class Input(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)


class BriefPatch(Input):
    goal: GoalText = ""
    scope: BriefText = ""
    constraints: BriefText = ""
    acceptance_criteria: BriefText = ""
    key_decisions: BriefText = ""
    blockers: BriefText = ""
    next_action: BriefText = ""
    dead_ends: BriefText = ""


class BriefChange(Input):
    brief: BriefPatch

    @model_validator(mode="after")
    def requires_change(self):
        if not self.brief.model_fields_set:
            raise ValueError("至少提供一项简报字段。")
        return self


class ReviseResearch(Input):
    operation_id: OperationId
    expected_revision_id: Identity
    expected_control_version: Annotated[int, Field(strict=True, ge=1)]
    changes: BriefChange
    reason: Annotated[str, Field(min_length=1, max_length=1000)]


class StartResearch(Input):
    plan_mode: Literal["plan", "skip"] | None = None
    operation_id: OperationId
    goal: GoalText
    source_ids: list[Identity] = Field(default_factory=list, max_length=30)
    auto_run: bool = True
    rag_scope: Literal["auto", "all", "collections"] = "auto"
    collection_ids: list[Identity] = Field(default_factory=list, max_length=10)
    knowledge_mode: bool = False
    publication_mode: Literal["ask", "preview", "direct"] = "ask"
    knowledge_only: bool = False
    delegation: bool = True
    browser_mode: Literal["launch", "attach"] | None = None
    reasoning_effort: Annotated[str, Field(min_length=1, max_length=32)] | None = None
    expected_runtime_revision: Annotated[int, Field(ge=0)] | None = None
    budgets: dict | None = None


class ResearchCommand(Input):
    operation_id: OperationId
    expected_control_version: Annotated[int, Field(strict=True, ge=1)]


class ControlResearch(ResearchCommand):
    action: Literal["pause", "resume", "cancel", "reopen", "complete"]


class DeleteResearchBranch(Input):
    operation_id: OperationId
    expected_revision_id: Identity


class DeleteResearchBranchResponse(BaseModel):
    id: str
    deleted: bool
    task_id: str


class SaveResearchCommit(Input):
    operation_id: OperationId
    message: Annotated[str, Field(max_length=1000)] = ""
    preview_hash: Annotated[str, Field(pattern=r"^[a-f0-9]{64}$")]


class RestoreResearchCommit(ResearchCommand):
    expected_revision_id: Identity
    commit_id: Identity | None = None


class BindResearchConversation(ResearchCommand):
    mode: Literal["new", "existing"]
    conversation_id: Identity | None = None
    branch_id: Identity | None = None
    title: Annotated[str, Field(max_length=300)] | None = None

    @model_validator(mode="after")
    def require_matching_conversation(self):
        if (self.mode == "existing") != (self.conversation_id is not None):
            raise ValueError("关联已有会话时必须提供会话编号。")
        return self


class ForkResearchCommit(Input):
    operation_id: OperationId
    source_commit_id: Identity
    name: Annotated[str, Field(min_length=1, max_length=100)]
    conversation_mode: Literal["none", "clean", "fork_current"] = "none"


class SwitchResearchWriteBranch(Input):
    operation_id: OperationId
    branch_id: Identity
    expected_write_version: Annotated[int, Field(strict=True, ge=1)]
    conversation_mode: Literal["use_existing", "new_clean"] = "use_existing"
    conversation_id: Identity | None = None
    title: Annotated[str, Field(max_length=300)] | None = None

    @model_validator(mode="after")
    def matching_mode(self):
        if self.conversation_mode == "new_clean" and self.conversation_id is not None:
            raise ValueError("新开会话不能指定已有会话编号。")
        if self.conversation_mode == "use_existing" and self.title is not None:
            raise ValueError("使用已有会话不能指定新标题。")
        return self


class ActivateBranchConversation(ResearchCommand):
    branch_id: Identity
    conversation_id: Identity


class UpdateResearchDocs(ResearchCommand):
    plan_md: Annotated[str, Field(min_length=1, max_length=12000)] | None = None
    expected_revision_id: Identity
    branch_id: Identity | None = None
    research_rules_md: ResearchMarkdown | None = None
    handoff_md: ResearchMarkdown | None = None
    reason: Annotated[str, Field(max_length=500)] | None = None

    @model_validator(mode="after")
    def requires_document(self):
        if self.research_rules_md is None and self.handoff_md is None and self.plan_md is None:
            raise ValueError("至少提供一份固定文档。")
        return self


class UpdateResearchMaterial(ResearchCommand):
    expected_revision_id: Identity
    branch_id: Identity | None = None
    source_version_id: Identity
    category: MaterialCategory = "raw"
    note: Annotated[str, Field(max_length=500)] = ""


class ArchiveResearchBranch(Input):
    operation_id: OperationId
    expected_revision_id: Identity


class RenameResearchBranch(Input):
    operation_id: OperationId
    name: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=100)]


PromptKey = Literal["common", "exploration", "investigation", "validation", "synthesis"]
PromptText = Annotated[str, Field(min_length=1, max_length=10000, pattern=r"\S")]


class UpdateMethods(Input):
    expected_revision: int = Field(ge=1, strict=True)
    methods: dict[PromptKey, PromptText]

    @model_validator(mode="after")
    def require_stages(self):
        if not {"exploration", "investigation", "validation", "synthesis"} <= self.methods.keys():
            raise ValueError("请提供全部四个阶段的提示词。")
        return self


class MethodSettingsView(BaseModel):
    revision: int
    methods: dict[PromptKey, str]
    defaults: dict[PromptKey, str]
    updated_at: str | None


class ResearchCommandView(BaseModel):
    id: str
    title: str
    status: str
    created_at: str
    home_conversation_id: str | None
    main_branch_id: str
    write_branch_id: str
    write_branch_name: str
    viewed_branch_id: str
    viewed_branch_name: str
    viewed_branch_archived: bool
    write_version: int
    control_version: int
    initial_goal: str
    current_topic: dict | None
    head: dict


class SetResearchFocus(ResearchCommand):
    stage_prompts: Annotated[dict[PromptKey, PromptText], Field(min_length=1)] | None = None
    expected_revision_id: Identity
    branch_id: Identity | None = None
    phase: ResearchPhase
    capabilities: list[ResearchCapability] = Field(default_factory=list, max_length=3)
    pinned: bool = False
    custom_instructions: Annotated[str, Field(max_length=2000)] = ""
    skill_names: list[Annotated[str, Field(min_length=1, max_length=100)]] = Field(default_factory=list, max_length=5)
    reason: Annotated[str, Field(max_length=1000)] = ""


class DeliveryContent(Input):
    title: Annotated[str, Field(min_length=1, max_length=200)]
    diagnosis: Annotated[str, Field(min_length=1, max_length=12000)]
    recommendations: Annotated[str, Field(min_length=1, max_length=12000)]
    limitations: BriefText = ""
    source_version_ids: list[Identity] = Field(default_factory=list, max_length=30)
    evidence_ids: list[Identity] = Field(default_factory=list, max_length=30)
    web_snapshot_ids: list[Annotated[str, Field(min_length=1, max_length=64)]] = Field(
        default_factory=list, max_length=30
    )


class ReviewDelivery(ResearchCommand):
    source_revision_id: Identity
    action: Literal["accept", "request_changes"]
    reason: Annotated[str, Field(max_length=1000)] = ""

    @model_validator(mode="after")
    def require_revision_reason(self):
        if self.action == "request_changes" and not self.reason:
            raise ValueError("要求修订时请填写理由。")
        return self


class DeliveryToKnowledgeDraft(Input):
    operation_id: OperationId
    title: Annotated[str, Field(min_length=1, max_length=500)] | None = None
    category: Annotated[str, Field(max_length=200)] = ""
    tags: list[str] = Field(default_factory=list, max_length=30)


# 实验工具不得接收任务、分支、批准人或路径；文件输入只有稳定版本号与内联数据。
ExperimentNodeId = Annotated[str, Field(min_length=1, max_length=64)]
MetricName = Annotated[str, Field(min_length=1, max_length=100)]


class ExperimentConstraint(Input):
    metric: MetricName
    op: Literal["<=", ">=", "<", ">", "=="]
    value: Annotated[float, Field(strict=True, allow_inf_nan=False)]


class ExperimentMetricSpec(Input):
    primary_metric: MetricName
    direction: Literal["maximize", "minimize"]
    constraints: list[ExperimentConstraint] = Field(default_factory=list, max_length=64)
    seed: Annotated[int, Field(strict=True, ge=0, le=4294967295)] = 0


DesignText = Annotated[str, StringConstraints(strip_whitespace=True, min_length=10, max_length=1500)]


class ExperimentDesignPlan(Input):
    hypothesis: DesignText
    baseline_plan: DesignText
    controlled_variables: DesignText
    data_validity: DesignText
    verifier_checks: DesignText


class ExperimentAssetMountInput(Input):
    asset_id: Identity
    alias: str = Field(pattern=r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$")
    visibility: Literal["shared", "verifier_only"] = "shared"


class ExperimentAssetMountView(ExperimentAssetMountInput):
    asset_name_snapshot: str
    asset_category: str
    storage_kind: str
    asset_sha256: str
    current_status: Literal["ready", "evicted", "deleted", "missing"]
    current_size_bytes: int | None


class ExperimentHelperFileInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    path: str
    content: str


class HelperMetadata(BaseModel):
    path: str
    sha256: str
    size_bytes: int


class ExperimentHelperFileView(HelperMetadata):
    content: str


class ExperimentExportSummaryView(BaseModel):
    bytes: int
    file_count: int
    sample_paths: list[str]
    expires_at: str | None
    exported_asset_id: str | None
    can_promote: bool
    promoted_by: Literal["user", "agent"] | None


class PromoteExperimentExportRequest(Input):
    name: str = Field(min_length=1, max_length=160)
    category: Literal["dataset", "model", "artifact"]
    notes: str = Field(default="", max_length=4000)
    tags: list[Annotated[str, Field(min_length=1, max_length=80)]] = Field(
        default_factory=list, max_length=32
    )
    operation_id: str | None = Field(default=None, min_length=1, max_length=128)


class ExperimentLogChunkView(BaseModel):
    experiment_id: str
    stage: Literal["stage1", "stage2", "all"]
    offset: int
    next_offset: int
    total_bytes: int
    eof: bool
    truncated: bool
    execution_stage: str | None
    text: str


class UpdateExperimentSeriesInput(ResearchCommand):
    runtime_profile: str | None = None
    verifier_mode: Literal["cpu-lite", "same-profile"] | None = None
    asset_mounts: list[ExperimentAssetMountInput] | None = Field(default=None, max_length=16)
    # 保留脚本首行缩进，避免在预检前改变用户代码。
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=False)
    title: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=200)] | None = None
    goal: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=6000)] | None = None
    design_plan: ExperimentDesignPlan | None = None
    metric_spec: ExperimentMetricSpec | None = None
    timeout_seconds: Annotated[int, Field(strict=True, ge=1, le=3600)] | None = None
    verifier_script: Annotated[str, Field(min_length=1, max_length=262144)] | None = None
    input_visibilities: dict[str, Literal["shared", "verifier_only"]] | None = None

    @model_validator(mode="after")
    def require_edits(self):
        fields = self.model_fields_set - {"operation_id", "expected_control_version"}
        if not self.operation_id.strip() or not fields or any(getattr(self, k) is None for k in fields):
            raise ValueError("请提供操作编号和至少一项非空修订。")
        return self


class DeleteExperimentSeriesView(BaseModel):
    deleted: Literal[True]
    series_id: str


class ExperimentInputFile(BaseModel):
    # 内联数据须逐字保留：不能沿用一般输入的 str_strip_whitespace。
    model_config = ConfigDict(extra="forbid")

    name: Annotated[str, Field(min_length=1, max_length=200)]
    visibility: Literal["shared", "verifier_only"] = "shared"
    kind: Literal["source_body", "source_original", "knowledge_body", "inline_text", "inline_json"]
    version_id: Identity | None = None
    content: str | list | dict | int | float | bool | None = None


class LockExperimentSeriesInput(ResearchCommand):
    """仅人工可按控制版本锁定；不接收任何改写裁判、输入或指标的参数。"""


class AutoLoopControlInput(Input):
    allow_external_coding: bool = Field(False, strict=True)
    external_agent: Literal["antigravity", "codex"] | None = None
    external_model: str | None = Field(None, min_length=1, max_length=128)
    operation_id: OperationId
    action: Literal["start", "stop"]
    max_valid_runs: int = Field(3, strict=True, ge=1, le=5)
    max_total_executions: int = Field(8, strict=True, ge=1, le=8)
    max_crash_retries_per_step: int = Field(2, strict=True, ge=0, le=2)
    early_stop_no_improve: int = Field(2, strict=True, ge=1, le=3)


class ExperimentAction(Input):
    operation_id: OperationId
    action: Literal[
        "approve", "reject", "cancel", "reproduce", "review_verdict", "record_ruled_out", "acknowledge_stop",
    ]
    reason: BriefText = ""
    verdict_choice: Literal["keep", "discard"] | None = None
    # 旧 Tab 3 仍传这两个版本；一旦提供就必须由服务核对，不能静默忽略。
    expected_revision_id: Identity | None = None
    expected_control_version: Annotated[int, Field(strict=True, ge=1)] | None = None

    @model_validator(mode="after")
    def matching_verdict(self):
        if (self.action == "review_verdict") != (self.verdict_choice is not None):
            raise ValueError("仅在人工复核时选择采纳或舍弃。")
        return self


class AutoLoopUsageView(BaseModel):
    model_requests: int | None
    tool_calls: int
    active_seconds: int


class ExperimentSeriesView(BaseModel):
    verifier_commit_sha: str | None = None
    auto_loop_usage: AutoLoopUsageView | None = None
    design_plan: ExperimentDesignPlan | None = None
    id: str
    branch_id: str
    target_node_id: str
    title: str
    goal: str
    runner_kind: Literal["python-sandbox-v1", "provisioner-v1"]
    runtime_profile: str
    verifier_mode: Literal["cpu-lite", "same-profile"]
    asset_mounts: list[ExperimentAssetMountView]
    status: Literal["draft", "locked", "archived"]
    verifier_sha256: str
    input_manifest: list[dict]
    metric_spec: dict
    timeout_seconds: int
    baseline_experiment_id: str | None
    auto_loop_config: dict
    run_counts: dict[str, int]
    best_summary: dict | None
    locked_at: str | None
    created_at: str


class ExperimentRunView(BaseModel):
    code_source: Literal["pg_inline", "git_commit"] = "pg_inline"
    code_commit_sha: str | None = None
    coding_delegation_id: str | None = None
    coding_agent_label: str | None = None
    runtime_profile: str
    runtime_image_digest: str | None
    verifier_mode: str
    helper_files: list[HelperMetadata]
    queue_pool: str | None
    queue_position: int | None
    execution_stage: Literal["queued", "stage1", "stage2", "settling", "done"] | None
    failure_category: str | None
    failure_hint: str | None
    export_summary: ExperimentExportSummaryView | None
    id: str
    branch_id: str
    legacy: bool
    series_id: str | None
    target_node_id: str | None
    iteration_no: int | None
    parent_experiment_id: str | None
    hypothesis_delta: str | None
    status: str
    verdict: Literal["keep", "discard", "crash", "needs_review"] | None
    metrics: dict | None
    artifacts: list[dict]
    duration_ms: int | None
    exit_code: int | None
    started_at: str | None
    finished_at: str | None
    reason: str | None
    evidence_id: str | None
    created_at: str
    script_key: str | None
    ancestor_digest: str | None
    brief_digest: str | None
    # 保留既有展示/复现字段；新指标不冒充旧版问答 result.cases。
    source_revision_id: str
    reproduced_from: str | None
    question: str
    hypothesis: str
    evidence_ids: list[str]
    image: str
    script_sha256: str
    input_sha256: str
    timeout_seconds: int
    case_count: int
    result: dict | None


class ExperimentRunListView(BaseModel):
    """既有前端按 enabled/items 读取；实际列表及每个元素仍有完整类型。"""

    enabled: bool
    items: list[ExperimentRunView]


class StrictInput(Input):
    model_config = ConfigDict(strict=True, extra="forbid")


class VerifierPrecheckView(StrictInput):
    status: Literal["completed", "skipped_offline", "disabled", "failed"]
    verifier_sha256: str
    risk_level: Literal["low", "medium", "high", "unknown"] = "unknown"
    summary: str
    findings: list[str]
    checked_at: str
    model_step_id: str | None = None


class ExperimentSeriesDetailView(ExperimentSeriesView):
    verifier_precheck: VerifierPrecheckView | None = None
    ruled_out: str = ""
    verifier_script: str
    leaderboard: list[ExperimentRunView]


class ExperimentRunDetailView(ExperimentRunView):
    helper_files: list[ExperimentHelperFileView]
    dataset: dict
    experiment_script: str | None
    diff_against_id: str | None
    unified_diff: str | None
    stdout_preview: str | None
    stderr_preview: str | None


class ExperimentArtifactView(RootModel[bytes]):
    """原始文件字节，不把 PNG 或日志编码成 JSON。"""

    model_config = ConfigDict(strict=True, json_schema_extra={"format": "binary"})


class ExperimentSummaryView(BaseModel):
    series_count: int
    total_runs: int
    active_runs: int
    best_metric: str | None
    best_value: float | None
    best_delta: float | None
    best_verdict: str | None


class ResearchMapNodeView(BaseModel):
    # 旧修订的可选字段原样输出，不用输入模型裁剪、清洗或补写历史正文。
    model_config = ConfigDict(extra="allow")

    id: str
    parent_id: str | None = None
    required: bool = True
    question: str
    status: str
    criteria: str
    ruled_out: str
    reason: str = ""
    conclusion: str = ""
    details: str = ""
    evidence_ids: list[str]
    related: list[dict] = Field(default_factory=list)
    evidence: list[dict]
    linked_experiments: list[dict]
    linked_deliveries: list[dict]
    diff_vs_baseline: Literal["added", "modified", "unchanged"]
    experiment_summary: ExperimentSummaryView


class ResearchMapView(BaseModel):
    revision_id: str
    branch_id: str
    number: int
    node_adoptions: dict
    nodes: list[ResearchMapNodeView]
    baseline_commit: dict | None
    baseline_kind: Literal["commit", "first_revision", "none"]


NodeStatus = Literal["open", "investigating", "blocked", "resolved", "deferred", "needs_review"]


class ResearchRelation(Input):
    target_id: Identity
    description: Annotated[str, Field(min_length=1, max_length=300)]


class ResearchNode(Input):
    id: Identity | None = None
    parent_id: Identity | None = None
    required: bool = True
    question: Annotated[str, Field(min_length=3, max_length=300)]
    status: NodeStatus = "open"
    criteria: Annotated[str, Field(max_length=1200)] = ""
    ruled_out: Annotated[str, Field(max_length=2000)] = ""
    reason: Annotated[str, Field(max_length=1200)] = ""
    conclusion: Annotated[str, Field(max_length=4000)] = ""
    details: BriefText = ""
    evidence_ids: list[Identity] = Field(default_factory=list, max_length=12)
    related: list[ResearchRelation] = Field(default_factory=list, max_length=12)


class SaveResearchNode(Input):
    action: Literal["save"]
    node: ResearchNode


class RemoveResearchNode(Input):
    action: Literal["remove"]
    node_id: Identity


MapOperation = Annotated[SaveResearchNode | RemoveResearchNode, Field(discriminator="action")]


class EditResearchMap(ResearchCommand):
    expected_revision_id: Identity
    branch_id: Identity | None = None
    reason: Annotated[str, Field(max_length=1000)] = ""
    operation: MapOperation


class NodeAdoptionTarget(Input):
    node_id: Identity
    expected_revision_id: Identity
    expected_control_version: Annotated[int, Field(strict=True, ge=1)]


class MapAdoptionPreview(NodeAdoptionTarget):
    source_revision_id: Identity
    branch_id: Identity | None = None


class AdoptResearchConclusion(MapAdoptionPreview):
    operation_id: OperationId
    preview_hash: Annotated[str, Field(pattern="^[0-9a-f]{64}$")]
    reason: Annotated[str, Field(min_length=1, max_length=1000)]


class CommitAdoptionPreview(NodeAdoptionTarget):
    source_commit_id: Identity
    target_branch_id: Identity
    target_parent_id: Identity | None = None
    mode: Literal["replace", "clone_as_new"] = "replace"
    parent_strategy: Literal["common_ancestor", "explicit"] = "common_ancestor"


class AdoptFromResearchCommit(CommitAdoptionPreview):
    operation_id: OperationId
    preview_hash: Annotated[str, Field(pattern="^[a-f0-9]{64}$")]
    reason: Annotated[str, Field(min_length=1, max_length=1000)]


Profile = Literal["standard", "extended", "off"]
Agent = Literal["codex", "antigravity"]


class StartResearchView(ResearchCommandView):
    plan_status: str = "legacy"
    initial_run_id: str | None = None
    initial_run: dict | None = None


class ResearchExecutionSettingsView(StrictInput):
    revision: int
    checkpoint_profile: Profile
    checkpoint_steps_map: dict[str, int | None]
    hard_step_cap: int
    max_eval_rejections: int
    default_auto_external_coding: bool
    default_external_agent: Agent
    verifier_precheck_enabled: bool
    updated_at: str


class UpdateResearchExecutionSettings(StrictInput):
    expected_revision: int = Field(ge=1)
    operation_id: OperationId
    checkpoint_profile: Profile | None = None
    max_eval_rejections: int | None = Field(None, ge=1, le=3)
    default_auto_external_coding: bool | None = None
    default_external_agent: Agent | None = None
    verifier_precheck_enabled: bool | None = None

    @model_validator(mode="after")
    def valid_patch(self):
        if not self.model_fields_set - {"expected_revision", "operation_id"} or any(
            getattr(self, k) is None for k in self.model_fields_set
        ):
            raise ValueError("请指定有效的偏好设置")
        return self


class ControlResearchAutopilot(StrictInput):
    operation_id: OperationId
    expected_control_version: int = Field(ge=1)
    branch_id: Identity | None = None
    action: Literal[
        "start", "resume", "pause", "stop", "switch_step", "skip_plan", "takeover_auto_loop"
    ]
    checkpoint_profile: Profile | None = None
    auto_external_coding: bool | None = None
    external_agent: Agent | None = None
    guidance: str | None = Field(None, max_length=2000)


class ResolveAutopilotDecision(StrictInput):
    operation_id: OperationId
    expected_revision: int = Field(ge=1)
    resolution: Literal["resolved", "defer_optional", "mark_external_limit", "dismiss"]
    note: str | None = Field(None, max_length=1000)


class PrecheckVerifierRequest(StrictInput):
    operation_id: OperationId
    force: bool = False


class ResearchEvaluationView(StrictInput):
    id: str
    round_no: int
    status: str
    plan_version: int
    evaluator_run_id: str | None
    delivery_id: str | None
    verdict_json: dict
    created_at: str
    completed_at: str | None


class AutopilotSessionView(StrictInput):
    id: str
    mode: str
    status: str
    segment_index: int
    current_run_id: str | None
    total_model_steps: int
    steps_since_checkpoint: int
    checkpoint_profile: Profile
    auto_external_coding: bool
    external_agent: Agent
    pending_decisions: list[dict]
    waiting_async_refs: list[dict]
    async_ledger: list[dict]
    stop_reason: str | None
    eval_rejection_count: int
    revision: int


class ResearchAutopilotView(StrictInput):
    plan_status: str
    plan_version: int
    plan_md_present: bool
    plan_meta: dict
    active_session: AutopilotSessionView | None
    required_progress: dict[str, int]
    recent_evaluations: list[ResearchEvaluationView]
    feature_enabled: bool


class ProposalNode(StrictInput):
    question: str = Field(min_length=3, max_length=300)
    criteria: str = Field(min_length=1, max_length=1200)
    parent_index: int | None = Field(None, ge=0)


class PlanProposal(StrictInput):
    plan_md: str = Field(min_length=200, max_length=12000)
    goal: GoalText
    scope: BriefText
    constraints: BriefText
    acceptance_criteria: BriefText
    required_nodes: list[ProposalNode] = Field(min_length=2, max_length=6)
    optional_nodes: list[ProposalNode] = Field(default_factory=list, max_length=6)
    human_redlines: list[Annotated[str, Field(max_length=500)]] = Field(
        default_factory=list, max_length=12
    )
    expected_capabilities: list[Annotated[str, Field(max_length=100)]] = Field(
        default_factory=list, max_length=12
    )
    is_revision: bool = False
    revision_reason: str = Field("", max_length=1000)

    @model_validator(mode="after")
    def validate_nodes(self):
        nodes = self.required_nodes + self.optional_nodes
        if len({n.question for n in nodes}) != len(nodes) or any(
            n.parent_index is not None and n.parent_index >= i for i, n in enumerate(nodes)
        ):
            raise ValueError("议题不可重复，父节点须引用前序议题")
        return self


class PlanAnswer(StrictInput):
    expected_revision: int = Field(ge=1)
    operation_id: OperationId | None = None
    choice: Literal["approve_autopilot", "approve_step", "revise", "skip_plan"]
    feedback: str = Field("", max_length=2000)
    auto_external_coding: bool | None = None
    external_agent: Agent | None = None
    checkpoint_profile: Profile | None = None
