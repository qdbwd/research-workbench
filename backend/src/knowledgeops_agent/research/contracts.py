"""第一阶段可写简报字段及并发更新合同。"""

from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, StringConstraints, model_validator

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
    expected_revision_id: Identity
    branch_id: Identity | None = None
    research_rules_md: ResearchMarkdown | None = None
    handoff_md: ResearchMarkdown | None = None
    reason: Annotated[str, Field(max_length=500)] | None = None

    @model_validator(mode="after")
    def requires_document(self):
        if self.research_rules_md is None and self.handoff_md is None:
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


class ResearchBudget(Input):
    """授权表单必须明确提供每项上限，不从部署设置隐式补足。"""

    model_requests: Annotated[int, Field(strict=True, ge=1, le=600)]
    tool_calls: Annotated[int, Field(strict=True, ge=1, le=2000)]
    searches: Annotated[int, Field(strict=True, ge=0, le=200)]
    active_seconds: Annotated[int, Field(strict=True, ge=1, le=7200)]


class ControlAutonomy(ResearchCommand):
    expected_revision_id: Identity
    action: Literal["grant", "resume"]
    budgets: ResearchBudget | None = None

    @model_validator(mode="after")
    def explicit_new_limits(self):
        if (self.action == "grant") != (self.budgets is not None):
            raise ValueError("只在授权新一段研发时明确填写新的额度。")
        return self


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


ExperimentKey = Annotated[str, Field(pattern=r"^[A-Za-z0-9_-]+$", min_length=1, max_length=64)]
ExperimentText = Annotated[str, Field(min_length=1, max_length=6000)]


class RetrievalCase(Input):
    id: ExperimentKey
    question: ExperimentText
    gold_id: ExperimentKey
    candidate_ids: Annotated[list[ExperimentKey], Field(min_length=1, max_length=32)]
    observed_context: Annotated[list[ExperimentKey], Field(max_length=32)]
    observed_answer: Annotated[str, Field(max_length=4000)]
    expected_answer: ExperimentText


class RetrievalDataset(Input):
    context_limit: Annotated[int, Field(strict=True, ge=1, le=32)]
    documents: Annotated[dict[ExperimentKey, ExperimentText], Field(min_length=1, max_length=48)]
    cases: Annotated[list[RetrievalCase], Field(min_length=1, max_length=24)]

    @model_validator(mode="after")
    def fixed_references(self):
        if len({case.id for case in self.cases}) != len(self.cases):
            raise ValueError("Each question must have a distinct case ID")
        for case in self.cases:
            candidates = set(case.candidate_ids)
            if (len(candidates) != len(case.candidate_ids) or case.gold_id not in self.documents
                    or not candidates <= self.documents.keys()
                    or not set(case.observed_context) <= candidates
                    or len(case.observed_context) > self.context_limit):
                raise ValueError("候选、最终上下文和正确片段必须引用有效的固定材料。")
        return self


class ExperimentAction(ResearchCommand):
    expected_revision_id: Identity
    action: Literal["approve", "cancel", "reproduce", "acknowledge_stop"]
    reason: BriefText = ""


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
