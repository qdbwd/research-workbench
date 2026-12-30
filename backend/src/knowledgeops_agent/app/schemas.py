"""HTTP 输入合同；保持已有校验、字段及 OpenAPI 名称。"""

from __future__ import annotations

from datetime import datetime
from typing import Annotated, Literal

from pydantic import (
    AliasChoices,
    BaseModel,
    ConfigDict,
    Field,
    StringConstraints,
    field_validator,
    model_validator,
)

from knowledgeops_agent.app.runs.service import Budgets
from knowledgeops_agent.memory.service import MemoryCategory, MemorySlot, ProtectionLevel
from knowledgeops_agent.research.contracts import OperationId


class InputModel(BaseModel):
    model_config = ConfigDict(extra="forbid", hide_input_in_errors=True)


class CreateDocumentInput(InputModel):
    request_key: str = Field(min_length=1, max_length=160)
    title: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=500)]
    body: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=200000)]
    summary: str = Field(default="", max_length=3000)
    category: str = Field(default="", max_length=200)
    tags: list[str] = Field(default_factory=list, max_length=30)
    relations: list[dict[str, str]] = Field(default_factory=list, max_length=50)


class PublishedDocumentResult(BaseModel):
    changeset_id: str
    document_ids: list[str]
    version_ids: list[str]
    outcome: Literal["published"]


class SourceRenameInput(InputModel):
    title: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=500)]


class ConversationInput(InputModel):
    title: str = Field(default="新对话", max_length=300)
    request_key: str | None = Field(default=None, min_length=1, max_length=200)
    project_id: str | None = Field(default=None, min_length=1, max_length=36)


ConversationTitle = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=300)]


class ConversationUpdateInput(InputModel):
    title: ConversationTitle | None = None
    pinned: bool | None = None
    archived: bool | None = None
    manual_unread: bool | None = None

    @model_validator(mode="after")
    def validate_changes(self):
        if not self.model_fields_set or any(getattr(self, field) is None for field in self.model_fields_set):
            raise ValueError("请至少提供一项有效的会话更新。")
        return self


class ConversationForkInput(InputModel):
    up_to_message_id: str | None = Field(default=None, min_length=1, max_length=36)
    before_message_id: str | None = Field(default=None, min_length=1, max_length=36)
    title: ConversationTitle | None = None
    request_key: str = Field(min_length=1, max_length=200)


class GuidanceInput(InputModel):
    target_root_id: str = Field(min_length=1, max_length=120)
    target_generation: int = Field(ge=1)


class GuideAndResumeInput(InputModel):
    request_key: OperationId
    expected_generation: int = Field(strict=True, ge=1)
    message: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=20000)]


class SteerInput(InputModel):
    request_key: str = Field(min_length=1, max_length=200)
    expected_generation: int = Field(strict=True, ge=1)
    content: str = Field(min_length=1, max_length=20000)
    resume: bool = False


class ChatAttachmentView(BaseModel):
    id: str
    kind: Literal["image"]
    filename: str
    mime_type: str
    bytes_size: int
    width: int
    height: int
    url: str


class ChatAttachmentResponse(ChatAttachmentView):
    conversation_id: str
    status: Literal["staged", "attached"]
    created_at: datetime


class AttachmentDeleteResponse(BaseModel):
    deleted: bool
    attachment_id: str


class MessageView(BaseModel):
    id: str
    run_id: str
    role: str
    content: str
    user_sequence: int
    created_at: str
    attachments: list[ChatAttachmentView] = Field(default_factory=list)


class ChatTextInput(InputModel):
    @field_validator("content", check_fields=False)
    @classmethod
    def no_inline_images(cls, value):
        from knowledgeops_agent.harness.models.vision import INLINE_IMAGE

        if value and INLINE_IMAGE.search(value):
            raise ValueError("请通过附件上传图片")
        return value


class QueuedMessageInput(ChatTextInput):
    content: str | None = Field(default=None, max_length=100000)
    attachment_ids: list[str] | None = Field(default=None, max_length=5)


class PromoteArtifactInput(InputModel):
    target: Literal["library", "workspace"] = "library"
    title: str | None = Field(default=None, max_length=200)


class PreferenceInput(InputModel):
    content: str = Field(min_length=1, max_length=2000)
    scope: Literal["global", "topic"] = "global"
    topic: str = Field(default="", max_length=200)


class PreferenceUpdate(InputModel):
    expected_revision: int = Field(ge=1)
    content: str | None = Field(default=None, min_length=1, max_length=2000)
    scope: Literal["global", "topic"] | None = None
    topic: str | None = Field(default=None, max_length=200)
    status: Literal["active", "pending", "inactive", "deleted"] | None = None
    supersedes_id: str | None = Field(default=None, max_length=36)


class MemoryInput(PreferenceInput):
    memory_slot: MemorySlot = "user"
    protection_level: ProtectionLevel = "normal"
    # 旧客户端的内部类别参数仍兼容；新UI只管理展示类别。
    category: MemoryCategory | None = None
    display_category_id: str | None = Field(default=None, max_length=36)


class MemoryUpdate(PreferenceUpdate):
    memory_slot: MemorySlot | None = None
    protection_level: ProtectionLevel | None = None
    category: MemoryCategory | None = None
    display_category_id: str | None = Field(default=None, max_length=36)


class EvolutionReviewInput(InputModel):
    job_type: Literal["memory_review", "skill_review", "combined_review"] = "memory_review"
    conversation_id: str = Field(min_length=1, max_length=36)
    focus_hint: str = Field(default="", max_length=500)
    request_key: str = Field(min_length=1, max_length=200)


class EvolutionSettingsUpdate(InputModel):
    expected_revision: int = Field(ge=1)
    auto_review_enabled: bool | None = None
    memory_auto_write: bool | None = None
    skill_auto_write: bool | None = None
    user_slot_char_limit: int | None = Field(default=None, ge=200, le=20000)
    system_slot_char_limit: int | None = Field(default=None, ge=200, le=30000)
    review_turn_threshold: int | None = Field(default=None, ge=1, le=100)
    skill_tool_threshold: int | None = Field(default=None, ge=1, le=100)
    curator_stale_days: int | None = Field(default=None, ge=7, le=365)
    daily_budget_requests: int | None = Field(default=None, ge=0, le=500)


class MemoryCategoryInput(InputModel):
    name: str = Field(min_length=1, max_length=100)


class MemoryCategoryUpdate(MemoryCategoryInput):
    expected_revision: int = Field(ge=1)


class MemoryRollback(InputModel):
    expected_revision: int = Field(ge=1)
    target_revision: int = Field(ge=1)


class MemoryMerge(InputModel):
    revisions: dict[str, int] = Field(min_length=2, max_length=10)
    content: str = Field(min_length=1, max_length=2000)


class MemoryExpectedRevision(InputModel):
    expected_revision: int = Field(ge=1)


class MemoryTrashEmptyInput(InputModel):
    dry_run: bool = False


class MemoryClassificationInput(MemoryExpectedRevision):
    request_key: str = Field(min_length=1, max_length=200)


class MessageInput(ChatTextInput):
    content: str = Field(default="", max_length=100000)
    request_key: str = Field(
        min_length=1,
        max_length=200,
        validation_alias=AliasChoices("request_key", "client_request_id"),
    )
    attachment_ids: list[Annotated[str, StringConstraints(min_length=1, max_length=36)]] = Field(
        default_factory=list, max_length=5
    )

    @field_validator("attachment_ids", mode="before")
    @classmethod
    def unique_images(cls, value):
        if isinstance(value, list) and all(isinstance(v, str) for v in value):
            return list(dict.fromkeys(value))
        return value

    publication_mode: Literal["ask", "preview", "direct"] = "ask"
    knowledge_only: bool = False
    knowledge_mode: bool = False
    browser_mode: Literal["launch", "attach"] | None = None
    delegation: bool = True
    reasoning_effort: str | None = Field(default=None, min_length=1, max_length=32)
    source_ids: list[str] = Field(default_factory=list, max_length=30)
    rag_scope: Literal["auto", "all", "collections"] = "auto"
    collection_ids: list[Annotated[str, StringConstraints(min_length=1, max_length=36)]] = Field(
        default_factory=list, max_length=10,
    )
    budgets: Budgets = Field(default_factory=Budgets)
    learning_task_id: str | None = Field(default=None, min_length=1, max_length=36)
    deep_search: bool = False
    search_focus: Literal["general", "docs", "academic", "code"] | None = None
    replace_paused_run_id: str | None = Field(default=None, min_length=1, max_length=36)
    replace_paused_generation: int | None = Field(default=None, strict=True, ge=1)

    @model_validator(mode="after")
    def normalize_rag_scope(self):
        if not self.content.strip() and not self.attachment_ids:
            raise ValueError("请填写消息或添加图片")
        if (self.replace_paused_run_id is None) != (self.replace_paused_generation is None):
            raise ValueError("替换暂停运行需要同时指定运行和代次")
        if self.deep_search and self.knowledge_only:
            raise ValueError("仅使用知识库模式下禁止开启深度搜索")
        if self.rag_scope == "auto" and self.collection_ids:
            self.rag_scope = "collections"
        if self.rag_scope == "collections" and not self.collection_ids:
            raise ValueError("按知识集检索至少需要选择一个知识集")
        self.collection_ids = list(dict.fromkeys(self.collection_ids))
        return self


class MCPInput(InputModel):
    name: str = Field(min_length=1, max_length=200)
    config: dict


class MCPUpdate(InputModel):
    expected_revision: int = Field(ge=1)
    name: str | None = Field(default=None, min_length=1, max_length=200)
    config: dict | None = None
    enabled: bool | None = None
    permissions: dict[str, Literal["deny", "read", "confirm"]] | None = None
    deleted: bool = False


class MCPDecision(InputModel):
    expected_hash: str = Field(min_length=1, max_length=64)
    approve: bool


class MCPImportInput(InputModel):
    value: dict
    connection_id: str | None = Field(default=None, max_length=36)
    expected_revision: int | None = Field(default=None, ge=1)


class MCPActivationInput(InputModel):
    permissions: dict[str, Literal['deny', 'read', 'confirm']]
    enabled: bool = False


class MCPCredentialsInput(InputModel):
    values: dict[str, str] = Field(max_length=64)
    expected_revision: int | None = Field(default=None, ge=1)


class TextInput(InputModel):
    title: str = Field(min_length=1, max_length=500)
    content: str = Field(min_length=1, max_length=2000000)
    conversation_id: str | None = Field(default=None, min_length=1, max_length=36)


class UrlInput(InputModel):
    url: str = Field(min_length=1, max_length=4096)
    request_key: str = Field(min_length=1, max_length=160)
    refresh: bool = False
    conversation_id: str | None = Field(default=None, min_length=1, max_length=36)


class RevisionInput(InputModel):
    expected_revision: int = Field(ge=1)


class PublishInput(RevisionInput):
    confirm_impact: bool = False


class DraftInput(RevisionInput):
    operations: list[dict] = Field(min_length=1, max_length=20)


class ResumeInput(InputModel):
    budgets: dict[str, int] = Field(default_factory=dict)


class EditInput(InputModel):
    request_key: str = Field(min_length=1, max_length=160)
    base_version_id: str
    title: str = Field(min_length=1, max_length=500)
    body: str = Field(min_length=1, max_length=200000)
    summary: str = Field(default="", max_length=3000)
    category: str = Field(default="", max_length=200)
    tags: list[str] = Field(default_factory=list, max_length=30)
    relations: list[dict[str, str]] = Field(default_factory=list, max_length=50)


class DocumentActionInput(InputModel):
    action: Literal["archive", "restore"]
    request_key: str = Field(min_length=1, max_length=160)
    base_version_id: str
    restore_version_id: str | None = None


class RunViewResponse(BaseModel):
    """POST /api/conversations/{id}/messages 响应契约。"""

    model_config = ConfigDict(extra="forbid")
    id: str
    root_id: str
    parent_id: str | None
    conversation_id: str | None
    learning_task_id: str | None
    learning_unit_id: str | None
    origin: str
    checkpoint_id: str
    generation: int
    format_version: int
    conversation_sequence: int | None
    execution_sequence: int | None
    continuation_snapshot_id: str | None
    authority_epoch: int
    applied_authority_epoch: int
    kind: str
    task: str
    input: dict
    budgets: dict
    status: str
    lifecycle_state: str
    user_deleted_at: str | None
    details_available: bool
    details_expires_at: str | None
    details_summary: dict
    resumable: bool
    outcome: dict
    stop_reason: str | None
    cancel_requested: bool
    pause_requested: bool
    question_count: int
    child_count: int
    tool_calls: int
    searches: int
    active_ms: int
    created_at: str
    finished_at: str | None
    last_event: int


class LastRunPreferencesResponse(BaseModel):
    model_config = ConfigDict(extra="forbid")
    rag_scope: Literal["auto", "all", "collections"]
    collection_ids: list[str]
    stale_collection_ids: list[str]
    knowledge_mode: bool
    publication_mode: Literal["ask", "preview", "direct"]
    knowledge_only: bool
    delegation: bool
    browser_mode: Literal["launch", "attach"] | None
    search_focus: Literal["general", "docs", "academic", "code"] | None


class ThreadSnapshotResponse(BaseModel):
    """GET /api/conversations/{id}/snapshot 响应契约。"""

    model_config = ConfigDict(extra="forbid")
    conversation: dict
    last_run_preferences: LastRunPreferencesResponse | None
    event_cursor: int
    active_turn_id: str | None
    waiting_turn_ids: list[str]
    turns: list[dict]
    older_cursor: str | None
    newer_cursor: str | None
    queue: dict
    active_question: dict | None
    active_approval: dict | None


class RunSummaryResponse(BaseModel):
    """GET /api/runs/{run_id}/summary 响应契约。"""

    model_config = ConfigDict(extra="forbid")
    run_id: str
    details_available: bool
    tools: list[dict]
    tools_truncated: bool
    drafts: list[dict]
    drafts_truncated: bool
    deliveries: list[dict]
    deliveries_truncated: bool
    captured_sources: list[dict]
    web_snapshots: list[dict]
    screenshots: list[dict]
    published_documents: list[dict]
    evolution_review: dict | None
    research_changes: dict | None


class DeletedReview(BaseModel):
    id: str
    deleted: bool


class DeletedVersion(DeletedReview):
    version_id: str
    remaining_versions: int


class VersionIdentity(BaseModel):
    version_id: str
    version: int


class VersionDetail(VersionIdentity):
    id: str
    title: str
    requested_version_missing: bool
    requested_version_id: str | None = None


class DocumentDetail(VersionDetail):
    document_id: str
    body: str
    summary: str
    category: str
    tags: list[str]
    archived: bool
    action: str
    deleted_at: str | None
    relations: list[dict]


class SourceDetailView(VersionDetail):
    kind: str
    origin: str | None
    ownership_known: bool
    independently_saved: bool
    deleted: bool
    status: str
    error: str | None
    content_hash: str
    content_hash_kind: str
    body_hash: str | None
    body_format: str
    original_available: bool
    mime_type: str
    parser: str
    captured_at: str
    segments: list[dict]
    versions: list[VersionIdentity]


class QueuedMessageResponse(RunViewResponse):
    attachments: list[ChatAttachmentView]
