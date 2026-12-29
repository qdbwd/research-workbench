"""业务数据模型。与费用账本分库，版本和证据不可原地覆盖。

current_version_id 只是当前指针；历史回答、引用和操作回执始终指向稳定 ID。
正文、索引、关系和回执由 KnowledgeService 在同一个事务里提交。
"""

import math
from datetime import UTC, datetime
from uuid import uuid4

from sqlalchemy import (
    BigInteger,
    Boolean,
    CheckConstraint,
    DateTime,
    Float,
    ForeignKey,
    ForeignKeyConstraint,
    Index,
    Integer,
    PrimaryKeyConstraint,
    String,
    Text,
    UniqueConstraint,
    create_engine,
    text,
)
from sqlalchemy.dialects.postgresql import ARRAY, JSONB, TSVECTOR
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column, relationship, sessionmaker
from sqlalchemy.types import UserDefinedType


def format_pgvector(values: list[float] | tuple[float, ...]) -> str:
    """将浮点向量格式化为 pgvector 文本字面量，拒绝 NaN/Inf 或空向量。"""
    if not values:
        raise ValueError("embedding vector must not be empty")
    formatted: list[str] = []
    for v in values:
        fv = float(v)
        if not math.isfinite(fv):
            raise ValueError("embedding vector must contain only finite floats")
        formatted.append(f"{fv:.8g}")
    return "[" + ",".join(formatted) + "]"


class PgVector(UserDefinedType):
    """pgvector 的轻量 SQLAlchemy 适配器，不锁死维度以支持多模型平滑切换。"""

    cache_ok = True

    def __init__(self, dimensions: int | None = None):
        self.dimensions = dimensions

    def get_col_spec(self, **kw) -> str:
        return f"public.vector({int(self.dimensions)})" if self.dimensions else "public.vector"

    def bind_processor(self, dialect):
        def process(value):
            if value is None or isinstance(value, str):
                return value
            return format_pgvector(value)

        return process

    def result_processor(self, dialect, coltype):
        def process(value):
            if value is None or isinstance(value, list):
                return value
            stripped = str(value).strip()
            if stripped.startswith("[") and stripped.endswith("]"):
                inner = stripped[1:-1].strip()
                return [float(part) for part in inner.split(",")] if inner else []
            return value

        return process


def new_id() -> str:
    return str(uuid4())


def utcnow() -> datetime:
    return datetime.now(UTC)


class Base(DeclarativeBase):
    pass


class Source(Base):
    __tablename__ = "sources"
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    identity_key: Mapped[str] = mapped_column(Text, unique=True)
    title: Mapped[str] = mapped_column(String(500))
    kind: Mapped[str] = mapped_column(String(30))
    origin: Mapped[str | None] = mapped_column(Text)
    # 旧来源没有保存意图，不能从文件名或运行日志推断后自动回收。
    ownership_known: Mapped[bool] = mapped_column(Boolean, default=False, server_default="false")
    deleted_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)


class SourceUse(Base):
    """一份去重材料可以独立保存，也可以同时属于多个会话。"""

    __tablename__ = "source_uses"
    __table_args__ = (
        CheckConstraint("owner_kind IN ('library', 'conversation', 'run')"),
        Index("ix_source_uses_owner", "owner_kind", "owner_id"),
    )
    source_id: Mapped[str] = mapped_column(ForeignKey("sources.id", ondelete="CASCADE"), primary_key=True)
    owner_kind: Mapped[str] = mapped_column(String(20), primary_key=True)
    owner_id: Mapped[str] = mapped_column(String(120), primary_key=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)


class SourceVersion(Base):
    __tablename__ = "source_versions"
    __table_args__ = (UniqueConstraint("source_id", "content_hash"),)
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    source_id: Mapped[str] = mapped_column(ForeignKey("sources.id"), index=True)
    number: Mapped[int] = mapped_column(Integer)
    # content_hash 保留旧原件摘要语义；新网页用正文+解析器指纹去重，不改旧身份。
    content_hash: Mapped[str] = mapped_column(String(64))
    content_hash_kind: Mapped[str] = mapped_column(String(30), default="original", server_default="original")
    body_hash: Mapped[str | None] = mapped_column(String(64))
    body_format: Mapped[str | None] = mapped_column(String(30))
    original_hash: Mapped[str | None] = mapped_column(String(64))
    storage_key: Mapped[str | None] = mapped_column(Text)
    mime_type: Mapped[str] = mapped_column(String(120))
    status: Mapped[str] = mapped_column(String(30), default="ready")
    parser: Mapped[str] = mapped_column(String(80), default="text-v1")
    error: Mapped[str | None] = mapped_column(Text)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)


class SourceSegment(Base):
    __tablename__ = "source_segments"
    __table_args__ = (
        UniqueConstraint("source_version_id", "position"),
        CheckConstraint("start_offset >= 0 AND end_offset >= start_offset"),
    )
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    source_version_id: Mapped[str] = mapped_column(ForeignKey("source_versions.id"), index=True)
    position: Mapped[int] = mapped_column(Integer)
    page: Mapped[int | None] = mapped_column(Integer)
    section: Mapped[str | None] = mapped_column(Text)
    start_offset: Mapped[int] = mapped_column(Integer, default=0)
    end_offset: Mapped[int] = mapped_column(Integer)
    text: Mapped[str] = mapped_column(Text)
    method: Mapped[str] = mapped_column(String(30), default="text")
    status: Mapped[str] = mapped_column(String(30), default="ready")
    error: Mapped[str | None] = mapped_column(Text)


class SourceSearchChunk(Base):
    """可重建的材料片段索引，偏移相对于不可变的来源片段。"""

    __tablename__ = "source_search_chunks"
    enabled: Mapped[bool] = mapped_column(Boolean, server_default=text("true"))
    segment_id: Mapped[str] = mapped_column(
        ForeignKey("source_segments.id", ondelete="CASCADE"), primary_key=True
    )
    chunk_index: Mapped[int] = mapped_column(Integer, primary_key=True)
    start: Mapped[int] = mapped_column(Integer)
    end: Mapped[int] = mapped_column(Integer)
    body_tokens: Mapped[str] = mapped_column(Text)
    __table_args__ = (
        Index(
            "ix_source_chunks_bm25", "segment_id", "chunk_index",
            text("(body_tokens::pdb.whitespace)"), postgresql_using="paradedb",
        ),
    )


class DeliveredFile(Base):
    """用户已收到的独立文件资产；来源Run仅用于追溯，不授予级联删除权。"""

    __tablename__ = "delivered_files"
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    run_id: Mapped[str] = mapped_column(String(36), index=True)
    root_id: Mapped[str] = mapped_column(String(36), index=True)
    name: Mapped[str] = mapped_column(Text)
    source_path: Mapped[str] = mapped_column(Text)
    storage_key: Mapped[str] = mapped_column(Text)
    sha256: Mapped[str] = mapped_column(String(64))
    size_bytes: Mapped[int] = mapped_column(Integer)
    mime_type: Mapped[str] = mapped_column(String(120))
    deleted_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)


class KnowledgeDocument(Base):
    __tablename__ = "knowledge_documents"
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    workspace_path: Mapped[str | None] = mapped_column(Text, unique=True)
    deleted_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    # use_alter 明确循环外键的建表顺序；新建文档可在同一事务先插入空指针再设置。
    current_version_id: Mapped[str | None] = mapped_column(
        ForeignKey("knowledge_versions.id", use_alter=True, name="fk_current_knowledge_version")
    )
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)


class KnowledgeVersion(Base):
    __tablename__ = "knowledge_versions"
    __table_args__ = (UniqueConstraint("document_id", "number"),)
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    document_id: Mapped[str] = mapped_column(ForeignKey("knowledge_documents.id"), index=True)
    number: Mapped[int] = mapped_column(Integer)
    title: Mapped[str] = mapped_column(String(500))
    _body: Mapped[str] = mapped_column("body", Text)
    body_storage_key: Mapped[str | None] = mapped_column(Text)
    body_sha256: Mapped[str | None] = mapped_column(String(64))

    @property
    def body(self) -> str:
        """新版本从工作目录读取；旧内联数据仅用于无损迁移兼容。"""
        from knowledgeops_agent.persistence.files import stored_text

        return stored_text(self, self.body_storage_key, self.body_sha256, self._body)

    @body.setter
    def body(self, value: str) -> None:
        self._body = value

    summary: Mapped[str] = mapped_column(Text, default="")
    category: Mapped[str] = mapped_column(String(200), default="")
    tags: Mapped[list] = mapped_column(JSONB, default=list)
    archived: Mapped[bool] = mapped_column(Boolean, default=False)
    action: Mapped[str] = mapped_column(String(30))
    root_id: Mapped[str] = mapped_column(String(120))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)


class KnowledgeRelation(Base):
    __tablename__ = "knowledge_relations"
    version_id: Mapped[str] = mapped_column(ForeignKey("knowledge_versions.id"), primary_key=True)
    target_id: Mapped[str] = mapped_column(ForeignKey("knowledge_documents.id"), primary_key=True)
    label: Mapped[str] = mapped_column(String(300), default="相关阅读")


class SearchEntry(Base):
    __tablename__ = "search_entries"
    document_id: Mapped[str] = mapped_column(ForeignKey("knowledge_documents.id"), primary_key=True)
    version_id: Mapped[str] = mapped_column(ForeignKey("knowledge_versions.id"), unique=True)
    vector: Mapped[str] = mapped_column(TSVECTOR)
    normalized_text: Mapped[str] = mapped_column(Text)
    __table_args__ = (Index("ix_search_entries_vector", "vector", postgresql_using="gin"),)


class KnowledgeSearchChunk(Base):
    """当前正文的可重建段落索引；删除旧索引时级联，原版本始终保留。"""

    __tablename__ = "knowledge_search_chunks"
    enabled: Mapped[bool] = mapped_column(Boolean, server_default=text("true"))
    document_id: Mapped[str] = mapped_column(
        ForeignKey("search_entries.document_id", ondelete="CASCADE"), primary_key=True
    )
    chunk_index: Mapped[int] = mapped_column(Integer, primary_key=True)
    version_id: Mapped[str] = mapped_column(ForeignKey("knowledge_versions.id"), index=True)
    start: Mapped[int] = mapped_column(Integer)
    end: Mapped[int] = mapped_column(Integer)
    body_tokens: Mapped[str] = mapped_column(Text)
    title_tokens: Mapped[str] = mapped_column(Text)
    metadata_tokens: Mapped[str] = mapped_column(Text)
    __table_args__ = (
        Index(
            "ix_knowledge_chunks_bm25",
            "document_id",
            "version_id",
            "chunk_index",
            text("(body_tokens::pdb.whitespace)"),
            text("(title_tokens::pdb.whitespace)"),
            text("(metadata_tokens::pdb.whitespace)"),
            postgresql_using="paradedb",
        ),
    )


class TaskGrant(Base):
    """可信用户选择，与模型可编辑的 State/摘要分开保存。"""

    __tablename__ = "task_grants"
    root_id: Mapped[str] = mapped_column(String(120), primary_key=True)
    mode: Mapped[str] = mapped_column(String(20))
    actor: Mapped[str] = mapped_column(String(40), default="user")
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)


class ChangeSet(Base):
    external_source_label: Mapped[str | None] = mapped_column(String(64))
    __tablename__ = "changesets"
    workspace_paths: Mapped[dict] = mapped_column(JSONB, default=dict)
    __table_args__ = (UniqueConstraint("operation_key", name="uq_changesets_operation_key"),)
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    learning_unit_id: Mapped[str | None] = mapped_column(
        ForeignKey("learning_units.id", use_alter=True, name="fk_changeset_learning_unit"),
        index=True,
    )
    root_id: Mapped[str] = mapped_column(String(120), index=True)
    operations: Mapped[list] = mapped_column(JSONB)
    # 草稿归属不变，自动发布许可随当前编辑任务更新；不能继承旧任务的direct。
    publication_root_id: Mapped[str | None] = mapped_column(
        String(120), default=lambda context: context.get_current_parameters().get("root_id")
    )
    # 旧草稿已丢失“未提供/明确清空”的差别；不能在升级后猜测原用户意图。
    operation_format: Mapped[int] = mapped_column(Integer, default=2, server_default="1")
    revision: Mapped[int] = mapped_column(Integer, default=1, server_default="1")
    operation_key: Mapped[str | None] = mapped_column(String(200))
    request_fingerprint: Mapped[str | None] = mapped_column(String(64))
    status: Mapped[str] = mapped_column(String(30), default="draft")
    # 三层存储下草稿统一归 L1 持久化资产，默认 saved，历史 legacy/temporary 同样按 L1 保护。
    retention_intent: Mapped[str] = mapped_column(String(20), default="saved", server_default="legacy")
    proactive: Mapped[bool] = mapped_column(Boolean, default=False)
    requires_impact_confirmation: Mapped[bool] = mapped_column(Boolean, default=False)
    impact_confirmed: Mapped[bool] = mapped_column(Boolean, default=False)
    approved_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)


class ChangeSetRevision(Base):
    """正文修订快照不可变，供历史审查和固定材料引用。"""

    __tablename__ = "changeset_revisions"
    changeset_id: Mapped[str] = mapped_column(ForeignKey("changesets.id"), primary_key=True)
    revision: Mapped[int] = mapped_column(Integer, primary_key=True)
    operation_format: Mapped[int] = mapped_column(Integer)
    operations: Mapped[list] = mapped_column(JSONB)
    content_hash: Mapped[str] = mapped_column(String(64))
    actor_run_id: Mapped[str | None] = mapped_column(String(120))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)


class OperationReceipt(Base):
    """非发布业务动作的幂等回执；与实际修订/拒绝同事务，保存原返回。"""

    __tablename__ = "operation_receipts"
    operation_key: Mapped[str] = mapped_column(String(200), primary_key=True)
    request_hash: Mapped[str] = mapped_column(String(64))
    result: Mapped[dict] = mapped_column(JSONB)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)


class PublishReceipt(Base):
    """和正文同事务提交，工具重放可读取回执而不重复创建版本。"""

    __tablename__ = "publish_receipts"
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    changeset_id: Mapped[str] = mapped_column(ForeignKey("changesets.id"), unique=True)
    idempotency_key: Mapped[str] = mapped_column(String(200), unique=True)
    result: Mapped[dict] = mapped_column(JSONB)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)


class ConversationProject(Base):
    """个人会话目录中的分组。"""

    __tablename__ = "conversation_projects"
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    name: Mapped[str] = mapped_column(String(100))
    pinned: Mapped[bool] = mapped_column(Boolean, default=False, server_default="false")
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)


class Conversation(Base):
    """用户可见会话；不把模型内部工具历史直接当作用户聊天。"""

    __tablename__ = "conversations"
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    title: Mapped[str] = mapped_column(String(300), default="新对话")
    project_id: Mapped[str | None] = mapped_column(ForeignKey("conversation_projects.id"), index=True)
    project_revision: Mapped[int] = mapped_column(Integer, default=0, server_default="0")
    pinned: Mapped[bool] = mapped_column(Boolean, default=False, server_default=text("false"))
    archived_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), index=True)
    manual_unread: Mapped[bool] = mapped_column(Boolean, default=False, server_default=text("false"))
    # 仅保留来源身份，删除任一侧会话不受分支关系约束。
    forked_from_conversation_id: Mapped[str | None] = mapped_column(String(36))
    forked_from_message_id: Mapped[str | None] = mapped_column(String(36))
    creation_key: Mapped[str | None] = mapped_column(String(200), unique=True)
    creation_fingerprint: Mapped[str | None] = mapped_column(String(64))
    activity_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), index=True)
    messages_revision: Mapped[int] = mapped_column(BigInteger, default=0, server_default="0")
    # 先封闭读写再跨存储清理；墓碑不保存已删除聊天正文。
    deletion_state: Mapped[str] = mapped_column(String(20), default="active", server_default="active")
    deletion_requested_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    deleted_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    runtime_settings: Mapped[dict] = mapped_column(JSONB, default=dict, server_default="{}")
    runtime_revision: Mapped[int] = mapped_column(Integer, default=0, server_default="0")
    user_sequence: Mapped[int] = mapped_column(Integer, default=0, server_default="0")
    execution_sequence: Mapped[int] = mapped_column(Integer, default=0, server_default="0")
    latest_execution_sequence: Mapped[int] = mapped_column(Integer, default=0, server_default="0")
    selected_learning_task_id: Mapped[str | None] = mapped_column(
        ForeignKey("learning_tasks.id", use_alter=True, name="fk_selected_learning_task")
    )
    latest_root_sequence: Mapped[int] = mapped_column(Integer, default=0, server_default="0")
    latest_snapshot_id: Mapped[str | None] = mapped_column(
        ForeignKey("continuation_snapshots.id", use_alter=True, name="fk_latest_continuation")
    )
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)


Index("ix_conversations_pinned_activity", Conversation.pinned, Conversation.activity_at)


class ResearchMethodSettings(Base):
    """新任务的默认模板，历史任务使用固定方法包。"""
    __tablename__ = "research_method_settings"
    __table_args__ = (
        CheckConstraint("id = 'default'", name="ck_research_method_settings_singleton"),
        CheckConstraint("revision >= 1", name="ck_research_method_settings_revision"),
    )
    id: Mapped[str] = mapped_column(String(16), primary_key=True, default="default")
    revision: Mapped[int] = mapped_column(Integer, default=1)
    methods: Mapped[dict] = mapped_column(JSONB)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)


class ResearchMethodBundle(Base):
    """按内容摘要标识已用于实际研发的专业方法正文。"""

    __tablename__ = "research_method_bundles"
    id: Mapped[str] = mapped_column(String(64), primary_key=True)
    content: Mapped[dict] = mapped_column(JSONB)


class ResearchTask(Base):
    """任务身份、默认分支及会话后续写入分支。"""

    __tablename__ = "research_tasks"
    __table_args__ = (
        ForeignKeyConstraint(
            ["main_branch_id", "id"], ["research_branches.id", "research_branches.task_id"],
            name="fk_research_task_main_branch", use_alter=True, deferrable=True, initially="DEFERRED",
        ),
        ForeignKeyConstraint(
            ["write_branch_id", "id"], ["research_branches.id", "research_branches.task_id"],
            name="fk_research_task_write_branch", use_alter=True,
        ),
        CheckConstraint("control_version >= 1", name="ck_research_task_control_version"),
        CheckConstraint("write_version >= 1", name="ck_research_task_write_version"),
        CheckConstraint(
            "status IN ('open','paused','awaiting_acceptance','completed','closed')",
            name="ck_research_task_status",
        ),
    )
    id: Mapped[str] = mapped_column(String(36), primary_key=True)
    title: Mapped[str] = mapped_column(String(300))
    home_conversation_id: Mapped[str | None] = mapped_column(
        ForeignKey("conversations.id", ondelete="SET NULL"), unique=True,
    )
    main_branch_id: Mapped[str] = mapped_column(String(36))
    write_branch_id: Mapped[str | None] = mapped_column(String(36))
    write_version: Mapped[int] = mapped_column(Integer, server_default="1")
    status: Mapped[str] = mapped_column(String(24))
    control_version: Mapped[int] = mapped_column(Integer)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)
    deleted_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))

    @property
    def writing_branch_id(self) -> str:
        return self.write_branch_id or self.main_branch_id


class ResearchBranch(Base):
    """head 指向当前研究，pending_delivery_id 阻止尚未完成的交付收尾被越过。"""

    __tablename__ = "research_branches"
    __table_args__ = (
        UniqueConstraint("id", "task_id", name="uq_research_branch_task"),
        ForeignKeyConstraint(
            ["head_revision_id", "id"], ["research_revisions.id", "research_revisions.branch_id"],
            name="fk_research_branch_head", use_alter=True, deferrable=True, initially="DEFERRED",
        ),
    )
    id: Mapped[str] = mapped_column(String(36), primary_key=True)
    task_id: Mapped[str] = mapped_column(ForeignKey("research_tasks.id"), index=True)
    name: Mapped[str] = mapped_column(String(100))
    head_revision_id: Mapped[str] = mapped_column(String(36))
    pending_delivery_id: Mapped[str | None] = mapped_column(
        ForeignKey("research_deliveries.id", use_alter=True, name="fk_research_branch_pending_delivery"),
    )
    fork_commit_id: Mapped[str | None] = mapped_column(
        ForeignKey("research_commits.id", use_alter=True, name="fk_research_branch_fork_commit"),
    )
    archived_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))


class ResearchBranchConversation(Base):
    """会话只能归属一条研发分支，每条分支保留一个活跃窗口。"""

    __tablename__ = "research_branch_conversations"
    __table_args__ = (
        UniqueConstraint("conversation_id", name="uq_research_branch_conversations_conv"),
        CheckConstraint("status IN ('active', 'history')", name="ck_research_branch_conversations_status"),
        Index("uq_research_branch_active_conv", "branch_id", unique=True, postgresql_where=text("status = 'active'")),
        Index("ix_research_branch_conversations_branch_status", "branch_id", "status", "created_at"),
    )
    id: Mapped[str] = mapped_column(String(64), primary_key=True, default=new_id)
    research_task_id: Mapped[str] = mapped_column(String(64), ForeignKey("research_tasks.id", ondelete="CASCADE"))
    branch_id: Mapped[str] = mapped_column(String(64), ForeignKey("research_branches.id", ondelete="CASCADE"))
    conversation_id: Mapped[str] = mapped_column(String(64), ForeignKey("conversations.id", ondelete="CASCADE"))
    status: Mapped[str] = mapped_column(String(16), default="active", server_default="active")
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)
    superseded_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))


class ResearchRevision(Base):
    """保留完整快照和父版本；编辑只允许追加新行。"""

    __tablename__ = "research_revisions"
    __table_args__ = (
        UniqueConstraint("id", "branch_id", name="uq_research_revision_branch"),
        UniqueConstraint("branch_id", "number", name="uq_research_revision_number"),
        ForeignKeyConstraint(
            ["parent_revision_id", "branch_id"], ["research_revisions.id", "research_revisions.branch_id"],
            name="fk_research_revision_parent",
        ),
        CheckConstraint(
            "(number = 1 AND parent_revision_id IS NULL) OR (number > 1 AND parent_revision_id IS NOT NULL)",
            name="ck_research_revision_parent",
        ),
        CheckConstraint("schema_version >= 1", name="ck_research_revision_schema_version"),
    )
    id: Mapped[str] = mapped_column(String(36), primary_key=True)
    branch_id: Mapped[str] = mapped_column(ForeignKey("research_branches.id"))
    number: Mapped[int] = mapped_column(Integer)
    parent_revision_id: Mapped[str | None] = mapped_column(String(36))
    schema_version: Mapped[int] = mapped_column(Integer)
    state: Mapped[dict] = mapped_column(JSONB)
    content_hash: Mapped[str] = mapped_column(String(64))
    actor: Mapped[str] = mapped_column(String(20))
    origin: Mapped[str] = mapped_column(String(40))
    reason: Mapped[str] = mapped_column(Text)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)


class ResearchCommit(Base):
    """用户确认的正式提交。原研究修订及实验和成果容量独立于活跃状态。"""

    __tablename__ = "research_commits"
    __table_args__ = (
        UniqueConstraint("branch_id", "number", name="uq_research_commit_number"),
        ForeignKeyConstraint(
            ["revision_id", "branch_id"], ["research_revisions.id", "research_revisions.branch_id"],
            name="fk_research_commit_revision",
        ),
    )
    id: Mapped[str] = mapped_column(String(36), primary_key=True)
    branch_id: Mapped[str] = mapped_column(ForeignKey("research_branches.id"))
    revision_id: Mapped[str] = mapped_column(String(36))
    parent_commit_id: Mapped[str | None] = mapped_column(ForeignKey("research_commits.id"))
    number: Mapped[int] = mapped_column(Integer)
    message: Mapped[str] = mapped_column(Text)
    snapshot: Mapped[dict] = mapped_column(JSONB)
    snapshot_hash: Mapped[str] = mapped_column(String(64))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)


class ResearchMap(Base):
    """带内容摘要的固定地图清单，可由多个研究修订共同引用。"""

    __tablename__ = "research_maps"
    id: Mapped[str] = mapped_column(String(64), primary_key=True)
    content: Mapped[dict] = mapped_column(JSONB)


class ResearchDelivery(Base):
    """冻结成果正文和提交依据；验收决定单独记录，原交付内容保持原样。"""

    __tablename__ = "research_deliveries"
    __table_args__ = (
        ForeignKeyConstraint(
            ["source_revision_id", "branch_id"], ["research_revisions.id", "research_revisions.branch_id"],
            name="fk_research_delivery_source",
        ),
        CheckConstraint(
            "status IN ('finalizing','blocked','submitted','accepted','changes_requested','superseded')",
            name="ck_research_delivery_status",
        ),
        CheckConstraint("drain_state IN ('pending','blocked','settled')", name="ck_research_delivery_drain"),
    )
    id: Mapped[str] = mapped_column(String(36), primary_key=True)
    branch_id: Mapped[str] = mapped_column(ForeignKey("research_branches.id"), index=True)
    source_revision_id: Mapped[str] = mapped_column(String(36))
    submit_run_id: Mapped[str] = mapped_column(String(36))
    status: Mapped[str] = mapped_column(String(24), default="finalizing")
    drain_state: Mapped[str] = mapped_column(String(16), default="pending")
    content: Mapped[dict] = mapped_column(JSONB)
    blockers: Mapped[list] = mapped_column(JSONB, default=list)
    review_reason: Mapped[str | None] = mapped_column(Text)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)
    reviewed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))


class ResearchExperimentSeries(Base):
    """同一分支、同一地图节点上按固定裁判和输入进行对比的实验系列。"""

    __tablename__ = "research_experiment_series"
    verifier_precheck: Mapped[dict | None] = mapped_column(JSONB(none_as_null=True), deferred=True)
    verifier_commit_sha: Mapped[str | None] = mapped_column(String(40))
    code_repo_initialized_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    __table_args__ = (
        CheckConstraint(
            "verifier_commit_sha ~ '^[0-9a-f]{40}$'",
            name="ck_research_experiment_series_verifier_commit_sha",
        ),
        CheckConstraint(
            "runtime_profile ~ '^[a-z0-9][a-z0-9_-]{1,63}$'", name="ck_exp_series_runtime_profile"
        ),
        CheckConstraint(
            "verifier_mode IN ('cpu-lite','same-profile')", name="ck_exp_series_verifier_mode"
        ),
        CheckConstraint(
            "runner_kind IN ('python-sandbox-v1','provisioner-v1')", name="ck_exp_series_runner"
        ),
        CheckConstraint("status IN ('draft','locked','archived')", name="ck_exp_series_status"),
        CheckConstraint("timeout_seconds BETWEEN 1 AND 3600", name="ck_exp_series_timeout"),
        Index("ix_exp_series_branch_node", "branch_id", "target_node_id"),
    )
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    branch_id: Mapped[str] = mapped_column(ForeignKey("research_branches.id"), index=True)
    target_node_id: Mapped[str] = mapped_column(String(64))
    title: Mapped[str] = mapped_column(String(200))
    goal: Mapped[str] = mapped_column(Text)
    design_plan: Mapped[dict | None] = mapped_column(JSONB(none_as_null=True))
    runner_kind: Mapped[str] = mapped_column(String(32), default="python-sandbox-v1")
    status: Mapped[str] = mapped_column(String(24), default="draft")
    verifier_key: Mapped[str] = mapped_column(String(255))
    verifier_sha256: Mapped[str] = mapped_column(String(64))
    input_manifest: Mapped[list] = mapped_column(JSONB, default=list, server_default=text("'[]'::jsonb"))
    metric_spec: Mapped[dict] = mapped_column(JSONB)
    timeout_seconds: Mapped[int] = mapped_column(Integer, default=30, server_default="30")
    # 同系列内的最佳运行逻辑指针；不建立与运行表的双向外键。
    baseline_experiment_id: Mapped[str | None] = mapped_column(String(36))
    auto_loop_config: Mapped[dict] = mapped_column(JSONB, default=dict, server_default=text("'{}'::jsonb"))
    locked_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    created_by_run_id: Mapped[str | None] = mapped_column(String(36))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, onupdate=utcnow)

    runtime_profile: Mapped[str] = mapped_column(String(64), default="cpu-lite", server_default="cpu-lite")
    verifier_mode: Mapped[str] = mapped_column(String(24), default="cpu-lite", server_default="cpu-lite")
    asset_mounts: Mapped[list] = mapped_column(JSONB, default=list, server_default="[]")


class ResearchExperiment(Base):
    """每次执行独立记录；series_id 为空的 0052 历史尝试仅作兼容读取。"""

    __tablename__ = "research_experiments"
    code_source: Mapped[str] = mapped_column(
        String(16), server_default="pg_inline", default="pg_inline"
    )
    code_commit_sha: Mapped[str | None] = mapped_column(String(40))
    coding_delegation_id: Mapped[str | None] = mapped_column(String(36))
    coding_agent_label: Mapped[str | None] = mapped_column(String(32))
    __table_args__ = (
        CheckConstraint(
            "(code_source = 'pg_inline' AND code_commit_sha IS NULL) OR (code_source = 'git_commit' AND code_commit_sha IS NOT NULL AND code_commit_sha ~ '^[0-9a-f]{40}$')",
            name="ck_exp_code_source_sha",
        ),
        CheckConstraint("queue_pool IN ('cpu_lite','cpu_heavy','gpu')", name="ck_exp_queue_pool"),
        CheckConstraint(
            "failure_category IN ('gpu_oom','ram_oom','disk_quota_exceeded','timeout','cancelled','runtime_error','infra_error')",
            name="ck_exp_failure_category",
        ),
        CheckConstraint("export_bytes >= 0", name="ck_exp_export_bytes_nonneg"),
        CheckConstraint(
            "runtime_profile ~ '^[a-z0-9][a-z0-9_-]{1,63}$'", name="ck_exp_runtime_profile"
        ),
        Index(
            "ix_exp_queue_fifo",
            "queue_pool",
            "approved_at",
            "created_at",
            "id",
            postgresql_where=text("status = 'approved'"),
        ),
        Index(
            "ix_exp_external_job_id",
            "external_job_id",
            postgresql_where=text("external_job_id IS NOT NULL"),
        ),
        Index(
            "ix_exp_active_pool",
            "queue_pool",
            "status",
            postgresql_where=text("status IN ('dispatched','running','cancel_requested')"),
        ),
        Index(
            "ix_exp_export_expires",
            "export_expires_at",
            postgresql_where=text("export_staging_relpath IS NOT NULL"),
        ),
        ForeignKeyConstraint(
            ["source_revision_id", "branch_id"],
            ["research_revisions.id", "research_revisions.branch_id"],
            name="fk_research_experiment_source",
        ),
        CheckConstraint(
            "status IN ('awaiting_approval','approved','dispatched','running','cancel_requested',"
            "'completed','cancelled','failed','timed_out','unknown','stale')",
            name="ck_research_experiment_status",
        ),
        CheckConstraint(
            "verdict IS NULL OR verdict IN ('keep','discard','crash','needs_review')",
            name="ck_exp_verdict",
        ),
        Index("ix_exp_branch_node_created", "branch_id", "target_node_id", "created_at"),
        Index(
            "uq_exp_series_iteration",
            "series_id",
            "iteration_no",
            unique=True,
            postgresql_where=text("series_id IS NOT NULL"),
        ),
    )
    id: Mapped[str] = mapped_column(String(36), primary_key=True)
    branch_id: Mapped[str] = mapped_column(ForeignKey("research_branches.id"), index=True)
    source_revision_id: Mapped[str] = mapped_column(String(36))
    source_control_version: Mapped[int] = mapped_column(Integer)
    propose_run_id: Mapped[str] = mapped_column(String(36))
    reproduced_from: Mapped[str | None] = mapped_column(ForeignKey("research_experiments.id"))
    series_id: Mapped[str | None] = mapped_column(ForeignKey("research_experiment_series.id", name="fk_exp_series"))
    target_node_id: Mapped[str | None] = mapped_column(String(64))
    iteration_no: Mapped[int | None] = mapped_column(Integer)
    parent_experiment_id: Mapped[str | None] = mapped_column(ForeignKey("research_experiments.id", name="fk_exp_parent"))
    hypothesis_delta: Mapped[str | None] = mapped_column(Text)
    ancestor_digest: Mapped[str | None] = mapped_column(String(64))
    brief_digest: Mapped[str | None] = mapped_column(String(64))
    script_key: Mapped[str | None] = mapped_column(String(255))
    script_sha256: Mapped[str | None] = mapped_column(String(64))
    metrics: Mapped[dict | None] = mapped_column(JSONB(none_as_null=True))
    verdict: Mapped[str | None] = mapped_column(String(24))
    artifacts: Mapped[list] = mapped_column(JSONB, default=list, server_default=text("'[]'::jsonb"))
    exit_code: Mapped[int | None] = mapped_column(Integer)
    started_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    finished_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    duration_ms: Mapped[int | None] = mapped_column(Integer)
    specification: Mapped[dict] = mapped_column(JSONB)
    status: Mapped[str] = mapped_column(String(24), default="awaiting_approval")
    reason: Mapped[str | None] = mapped_column(Text)
    evidence_id: Mapped[str | None] = mapped_column(String(36))
    receipt: Mapped[dict | None] = mapped_column(JSONB)
    dispatched_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)

    runtime_profile: Mapped[str] = mapped_column(String(64), default="cpu-lite", server_default="cpu-lite")
    runtime_image_digest: Mapped[str | None] = mapped_column(String(128))
    helper_files: Mapped[list] = mapped_column(JSONB, default=list, server_default="[]")
    external_job_id: Mapped[str | None] = mapped_column(String(128))
    queue_pool: Mapped[str | None] = mapped_column(String(32))
    approved_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    failure_category: Mapped[str | None] = mapped_column(String(32))
    log_relpath: Mapped[str | None] = mapped_column(String(255))
    export_staging_relpath: Mapped[str | None] = mapped_column(String(255))
    export_bytes: Mapped[int] = mapped_column(BigInteger, default=0, server_default="0")
    export_expires_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    exported_asset_id: Mapped[str | None] = mapped_column(String(36))


class ConversationIndexState(Base):
    """会话目录的展示修订；只使旧游标失效，不成为聊天内容的保留依赖。"""

    __tablename__ = "conversation_index_state"
    __table_args__ = (CheckConstraint("id = 1"),)
    id: Mapped[int] = mapped_column(Integer, primary_key=True, default=1)
    revision: Mapped[int] = mapped_column(BigInteger, default=0, server_default="0")


class ExecutionRule(Base):
    """可信用户配置的命令规则；软删除保留审批时使用的规则身份。"""

    __tablename__ = "execution_rules"
    __table_args__ = (
        CheckConstraint("effect IN ('allow','ask','deny')"),
        CheckConstraint("match IN ('exact','prefix')"),
    )
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    workspace: Mapped[str] = mapped_column(Text)
    conversation_id: Mapped[str | None] = mapped_column(ForeignKey("conversations.id"), index=True)
    cwd: Mapped[str] = mapped_column(Text)
    argv: Mapped[list] = mapped_column(JSONB)
    match: Mapped[str] = mapped_column(String(20))
    effect: Mapped[str] = mapped_column(String(20))
    enabled: Mapped[bool] = mapped_column(Boolean, default=True)
    deleted: Mapped[bool] = mapped_column(Boolean, default=False)
    revision: Mapped[int] = mapped_column(Integer, default=1)
    source_action_id: Mapped[str | None] = mapped_column(String(36))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)


class ExecutionAction(Base):
    """具体工具调用的真人审批；批次/顺序固定，恢复时不重新按新策略排序。"""

    __tablename__ = "execution_actions"
    __table_args__ = (UniqueConstraint("run_id", "tool_call_id"),)
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    root_id: Mapped[str] = mapped_column(ForeignKey("runs.id"), index=True)
    run_id: Mapped[str] = mapped_column(ForeignKey("runs.id"), index=True)
    tool_call_id: Mapped[str] = mapped_column(String(200))
    tool_name: Mapped[str] = mapped_column(String(200))
    arguments: Mapped[dict] = mapped_column(JSONB)
    fingerprint: Mapped[str] = mapped_column(String(64))
    workspace: Mapped[str] = mapped_column(Text)
    cwd: Mapped[str] = mapped_column(Text)
    authority_epoch: Mapped[int] = mapped_column(Integer)
    batch_key: Mapped[str] = mapped_column(String(64))
    position: Mapped[int] = mapped_column(Integer)
    origin: Mapped[str] = mapped_column(String(20))
    interrupt_id: Mapped[str | None] = mapped_column(String(200))
    status: Mapped[str] = mapped_column(String(20), default="pending")
    decision: Mapped[dict] = mapped_column(JSONB, default=dict)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)
    resolved_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))


class CommandExecution(Base):
    """副作用边界的回执。running 无结果只能等待核对，不能假定命令没发生。"""

    __tablename__ = "command_executions"
    __table_args__ = (UniqueConstraint("run_id", "tool_call_id"),)
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    root_id: Mapped[str] = mapped_column(ForeignKey("runs.id"), index=True)
    run_id: Mapped[str] = mapped_column(ForeignKey("runs.id"), index=True)
    tool_call_id: Mapped[str] = mapped_column(String(200))
    fingerprint: Mapped[str] = mapped_column(String(64))
    request: Mapped[dict] = mapped_column(JSONB)
    authority_epoch: Mapped[int] = mapped_column(Integer)
    status: Mapped[str] = mapped_column(String(20))
    attempt: Mapped[int] = mapped_column(Integer, default=1)
    revision: Mapped[int] = mapped_column(Integer, default=1)
    result: Mapped[dict | None] = mapped_column(JSONB)
    history: Mapped[list] = mapped_column(JSONB, default=list)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)


class ToolBudgetReservation(Base):
    """只记录实际启动尝试的扣额身份；等待/恢复不会再扣相同一次尝试。"""

    __tablename__ = "tool_budget_reservations"
    run_id: Mapped[str] = mapped_column(ForeignKey("runs.id"), primary_key=True)
    call_key: Mapped[str] = mapped_column(String(240), primary_key=True)
    tool_name: Mapped[str] = mapped_column(String(200))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)


class Run(Base):
    """持久任务兼运行记录；根任务入队，子任务由已领取的主运行创建。

    状态和预算属于程序控制数据，不接受模型工具直接改写。恢复保留 ID、
    已消费计数及 checkpoint_id；worker 身份防止旧执行者写回新一轮结果。
    """

    __tablename__ = "runs"
    __table_args__ = (
        CheckConstraint(
            "status IN ('queued','running','interrupted','completed','cancelled','failed','budget_exhausted','paused','waiting_input','waiting_children')"
        ),
        CheckConstraint("tool_calls >= 0 AND searches >= 0 AND active_ms >= 0"),
        Index("ix_runs_claim", "status", "created_at"),
        UniqueConstraint(
            "conversation_id", "conversation_sequence", name="uq_conversation_run_sequence"
        ),
    )
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    root_id: Mapped[str] = mapped_column(String(36), index=True)
    parent_id: Mapped[str | None] = mapped_column(ForeignKey("runs.id"))
    conversation_id: Mapped[str | None] = mapped_column(ForeignKey("conversations.id"), index=True)
    learning_task_id: Mapped[str | None] = mapped_column(
        ForeignKey("learning_tasks.id"), index=True
    )
    learning_unit_id: Mapped[str | None] = mapped_column(
        ForeignKey("learning_units.id"), index=True
    )
    origin: Mapped[str] = mapped_column(String(30), default="human", server_default="human")
    checkpoint_id: Mapped[str] = mapped_column(String(36), unique=True)
    # 旧运行没有可证明的资源清单；升级保留1，新运行显式使用2。
    format_version: Mapped[int] = mapped_column(Integer, default=2, server_default="1")
    conversation_sequence: Mapped[int | None] = mapped_column(Integer)
    execution_sequence: Mapped[int | None] = mapped_column(Integer)
    learning_accounted_ms: Mapped[int] = mapped_column(Integer, default=0, server_default="0")
    continuation_bound: Mapped[bool] = mapped_column(Boolean, default=False, server_default="false")
    continuation_snapshot_id: Mapped[str | None] = mapped_column(
        ForeignKey("continuation_snapshots.id", use_alter=True, name="fk_run_continuation")
    )
    authority_epoch: Mapped[int] = mapped_column(Integer, default=0, server_default="0")
    applied_authority_epoch: Mapped[int] = mapped_column(Integer, default=0, server_default="0")
    generation: Mapped[int] = mapped_column(Integer, default=1, server_default="1")
    request_key: Mapped[str | None] = mapped_column(String(200), unique=True)
    # HTTP原始请求的规范摘要；先查已接受身份，再读取可能已变化的设置/材料。
    submission_fingerprint: Mapped[str | None] = mapped_column(String(64))
    kind: Mapped[str] = mapped_column(String(30), default="agent")
    task: Mapped[str] = mapped_column(Text)
    input_data: Mapped[dict] = mapped_column(JSONB, default=dict)
    budgets: Mapped[dict] = mapped_column(JSONB)
    status: Mapped[str] = mapped_column(String(30), default="queued")
    outcome: Mapped[dict] = mapped_column(JSONB, default=dict)
    stop_reason: Mapped[str | None] = mapped_column(Text)
    worker_id: Mapped[str | None] = mapped_column(String(120))
    cancel_requested: Mapped[bool] = mapped_column(Boolean, default=False)
    tool_calls: Mapped[int] = mapped_column(Integer, default=0)
    searches: Mapped[int] = mapped_column(Integer, default=0)
    active_ms: Mapped[int] = mapped_column(Integer, default=0)
    active_since: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    heartbeat_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    event_sequence: Mapped[int] = mapped_column(Integer, default=0)
    # 展示结果的单调版本与诊断事件序号分开；已读不会修改执行或恢复状态。
    result_version: Mapped[int] = mapped_column(BigInteger, default=0, server_default="0")
    result_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)
    finished_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    # 独立于执行 status；过期不伪造任务成功，也不能再次恢复已清理的位置。
    lifecycle_state: Mapped[str] = mapped_column(String(20), default="active", server_default="active")
    user_deleted_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    retention_adopted_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    retention_eligible_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    details_expires_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), index=True)
    details_summary: Mapped[dict] = mapped_column(JSONB, default=dict, server_default="{}")
    input_fingerprint: Mapped[str | None] = mapped_column(String(64))


class ApplicationActivityState(Base):
    """跨页面观察时钟；事件和已读推进同事务提交，不依赖本机时间。"""

    __tablename__ = "application_activity_state"
    id: Mapped[int] = mapped_column(Integer, primary_key=True, default=1)
    revision: Mapped[int] = mapped_column(BigInteger, default=0, server_default="0")
    __table_args__ = (CheckConstraint("id = 1"),)


class RunReadReceipt(Base):
    """当前单用户应用的独立已读位置；不持有正文，不是生命周期保留根。"""

    __tablename__ = "run_read_receipts"
    run_id: Mapped[str] = mapped_column(ForeignKey("runs.id", ondelete="CASCADE"), primary_key=True)
    version: Mapped[int] = mapped_column(BigInteger, default=0)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)
    __table_args__ = (CheckConstraint("version >= 0"),)


class RunControl(Base):
    """可接续控制事实与普通取消分开；旧运行没有记录时按未暂停处理。"""

    __tablename__ = "run_controls"
    run_id: Mapped[str] = mapped_column(ForeignKey("runs.id"), primary_key=True)
    pause_requested: Mapped[bool] = mapped_column(Boolean, default=False)
    revision: Mapped[int] = mapped_column(Integer, default=1)
    wait_spec: Mapped[dict] = mapped_column(JSONB, default=dict)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)


class FileOperation(Base):
    """通用文件修改的执行意图；正文在工作区不可变文件中，PG仅存引用。"""

    __tablename__ = "file_operations"
    __table_args__ = (UniqueConstraint("run_id", "tool_call_id"),)
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    root_id: Mapped[str] = mapped_column(ForeignKey("runs.id"), index=True)
    run_id: Mapped[str] = mapped_column(ForeignKey("runs.id"), index=True)
    tool_call_id: Mapped[str] = mapped_column(String(200))
    fingerprint: Mapped[str] = mapped_column(String(64))
    workspace: Mapped[str] = mapped_column(Text)
    path: Mapped[str] = mapped_column(Text)
    operation: Mapped[str] = mapped_column(String(30))
    authority_epoch: Mapped[int] = mapped_column(Integer)
    before_hash: Mapped[str | None] = mapped_column(String(64))
    after_hash: Mapped[str | None] = mapped_column(String(64))
    content_key: Mapped[str | None] = mapped_column(Text)
    status: Mapped[str] = mapped_column(String(30))
    result: Mapped[dict | None] = mapped_column(JSONB)
    revision: Mapped[int] = mapped_column(Integer, default=1)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)


class RunQuestion(Base):
    """需要真人回答的信息，不作为权限批准；问题身份跨恢复保持不变。"""

    __tablename__ = "run_questions"
    __table_args__ = (UniqueConstraint("run_id", "tool_call_id", "round"),)
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    root_id: Mapped[str] = mapped_column(ForeignKey("runs.id"), index=True)
    run_id: Mapped[str] = mapped_column(ForeignKey("runs.id"), index=True)
    tool_call_id: Mapped[str] = mapped_column(String(200))
    round: Mapped[int] = mapped_column(Integer, default=0)
    kind: Mapped[str] = mapped_column(String(30))
    authority_epoch: Mapped[int] = mapped_column(Integer)
    revision: Mapped[int] = mapped_column(Integer, default=1)
    request: Mapped[dict] = mapped_column(JSONB)
    answer: Mapped[dict | None] = mapped_column(JSONB)
    status: Mapped[str] = mapped_column(String(30), default="pending")
    interrupt_id: Mapped[str | None] = mapped_column(String(200))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)


class MCPContinuation(Base):
    """不透明的协议续接状态仅供客户端读取，不进入模型背景或普通事件。"""

    __tablename__ = "mcp_continuations"
    __table_args__ = (UniqueConstraint("mcp_call_id", "round"),)
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    mcp_call_id: Mapped[str] = mapped_column(ForeignKey("mcp_calls.id"), index=True)
    question_id: Mapped[str] = mapped_column(ForeignKey("run_questions.id"))
    round: Mapped[int] = mapped_column(Integer)
    request_state: Mapped[dict] = mapped_column(JSONB)
    input_responses: Mapped[dict | None] = mapped_column(JSONB)
    status: Mapped[str] = mapped_column(String(30), default="waiting")
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)


class ChildInstruction(Base):
    """主 Agent 与真人追加指令保留来源，在子图安全点应用。"""

    __tablename__ = "child_instructions"
    __table_args__ = (UniqueConstraint("run_id", "request_key"),)
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    root_id: Mapped[str] = mapped_column(ForeignKey("runs.id"), index=True)
    run_id: Mapped[str] = mapped_column(ForeignKey("runs.id"), index=True)
    request_key: Mapped[str] = mapped_column(String(240))
    origin: Mapped[str] = mapped_column(String(20))
    content: Mapped[str] = mapped_column(Text)
    authority_epoch: Mapped[int] = mapped_column(Integer)
    status: Mapped[str] = mapped_column(String(30), default="pending")
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)


class ChildNotification(Base):
    """子结果通知去重，消费位置进入父图检查点而不提前丢弃通知。"""

    __tablename__ = "child_notifications"
    __table_args__ = (UniqueConstraint("run_id", "generation", "event_key"),)
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    root_id: Mapped[str] = mapped_column(ForeignKey("runs.id"), index=True)
    run_id: Mapped[str] = mapped_column(ForeignKey("runs.id"), index=True)
    generation: Mapped[int] = mapped_column(Integer)
    event_key: Mapped[str] = mapped_column(String(80))
    payload: Mapped[dict] = mapped_column(JSONB)
    # 仅在父图消费位置已持久化后确认；收到网络通知并不等于已消费。
    consumed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)


class ModelStep(Base):
    """图步骤与网关回执的稳定关联；请求快照用于提交窗口中的准确重放。"""

    __tablename__ = "model_steps"
    __table_args__ = (UniqueConstraint("run_id", "step_key"),)
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    run_id: Mapped[str] = mapped_column(ForeignKey("runs.id"), index=True)
    step_key: Mapped[str] = mapped_column(String(200))
    call_id: Mapped[str] = mapped_column(String(36), unique=True)
    authority_epoch: Mapped[int] = mapped_column(Integer)
    request_hash: Mapped[str] = mapped_column(String(64))
    request_snapshot: Mapped[dict] = mapped_column(JSONB)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)


class ChatAttachment(Base):
    """L2 不可变文件的逻辑所有者。跨分支共享通过消息关联维持。"""

    __tablename__ = "chat_attachments"
    __table_args__ = (
        CheckConstraint("kind IN ('image', 'document')", name="ck_chat_attachments_kind"),
        CheckConstraint(
            "bytes_size > 0 AND bytes_size <= 10485760", name="ck_chat_attachments_bytes"
        ),
        CheckConstraint(
            "kind != 'image' OR (width IS NOT NULL AND height IS NOT NULL AND width > 0 AND height > 0)",
            name="ck_chat_attachments_image_dims",
        ),
        CheckConstraint("status IN ('staged', 'attached')", name="ck_chat_attachments_status"),
        Index("ix_chat_attachments_conv_status", "conversation_id", "status"),
        Index("ix_chat_attachments_storage_key", "storage_key"),
        Index("ix_chat_attachments_staged_created", "status", "created_at"),
    )
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    conversation_id: Mapped[str] = mapped_column(
        ForeignKey("conversations.id", ondelete="RESTRICT")
    )
    kind: Mapped[str] = mapped_column(String(16), default="image", server_default="image")
    storage_key: Mapped[str] = mapped_column(String(256))
    sha256: Mapped[str] = mapped_column(String(64))
    mime_type: Mapped[str] = mapped_column(String(64))
    filename: Mapped[str] = mapped_column(String(255))
    bytes_size: Mapped[int] = mapped_column(Integer)
    width: Mapped[int | None] = mapped_column(Integer)
    height: Mapped[int | None] = mapped_column(Integer)
    status: Mapped[str] = mapped_column(String(16), default="staged", server_default="staged")
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)


class ChatMessageAttachment(Base):
    __tablename__ = "chat_message_attachments"
    __table_args__ = (
        PrimaryKeyConstraint("message_id", "attachment_id", name="pk_chat_message_attachments"),
        UniqueConstraint("message_id", "position", name="uq_chat_msg_att_position"),
        CheckConstraint("position >= 0 AND position < 5", name="ck_chat_msg_att_position"),
        Index("ix_chat_msg_att_attachment_id", "attachment_id"),
        Index("ix_chat_msg_att_conv_id", "conversation_id"),
    )
    message_id: Mapped[str] = mapped_column(ForeignKey("chat_messages.id", ondelete="CASCADE"))
    attachment_id: Mapped[str] = mapped_column(
        ForeignKey("chat_attachments.id", ondelete="RESTRICT")
    )
    conversation_id: Mapped[str] = mapped_column(
        ForeignKey("conversations.id", ondelete="RESTRICT")
    )
    position: Mapped[int] = mapped_column(Integer)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)


class ChatMessage(Base):
    attachments: Mapped[list[ChatAttachment]] = relationship(
        secondary="chat_message_attachments", order_by=ChatMessageAttachment.position, viewonly=True,
    )
    __tablename__ = "chat_messages"
    __table_args__ = (CheckConstraint("role IN ('user','assistant')"),)
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    conversation_id: Mapped[str] = mapped_column(ForeignKey("conversations.id"), index=True)
    run_id: Mapped[str] = mapped_column(ForeignKey("runs.id"), index=True)
    role: Mapped[str] = mapped_column(String(20))
    content: Mapped[str] = mapped_column(Text)
    # 供应商协议的原消息，仅供下一轮模型重放；不得进入 UI 或全文索引。
    protocol_payload: Mapped[dict | None] = mapped_column(JSONB)
    user_sequence: Mapped[int] = mapped_column(Integer, default=0, server_default="0")
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)


class MessageDelivery(Base):
    """明确选择的引导投递；消息原件保留，不能同时又作为独立排队任务执行。"""

    __tablename__ = "message_deliveries"
    __table_args__ = (Index("uq_message_deliveries_target_request_key", "target_root_id", "request_key",
                            unique=True, postgresql_where=text("request_key IS NOT NULL")),)
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    message_id: Mapped[str] = mapped_column(ForeignKey("chat_messages.id"), unique=True)
    source_run_id: Mapped[str | None] = mapped_column(ForeignKey("runs.id"), unique=True)
    request_key: Mapped[str | None] = mapped_column(String(200))
    target_root_id: Mapped[str] = mapped_column(ForeignKey("runs.id"), index=True)
    target_generation: Mapped[int] = mapped_column(Integer)
    authority_epoch: Mapped[int] = mapped_column(Integer)
    user_sequence: Mapped[int] = mapped_column(Integer)
    status: Mapped[str] = mapped_column(String(20), default="pending")
    result: Mapped[dict] = mapped_column(JSONB, default=dict)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)


class RunEvent(Base):
    """事务内分配递增序号；SSE 断线重连按序号补读，事件不只留在内存。"""

    __tablename__ = "run_events"
    run_id: Mapped[str] = mapped_column(ForeignKey("runs.id"), primary_key=True)
    sequence: Mapped[int] = mapped_column(Integer, primary_key=True)
    kind: Mapped[str] = mapped_column(String(80))
    data: Mapped[dict] = mapped_column(JSONB)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)


class ConversationEventClock(Base):
    """同会话连续序号的末端叶子锁。"""

    __tablename__ = "conversation_event_clocks"
    conversation_id: Mapped[str] = mapped_column(ForeignKey("conversations.id", ondelete="CASCADE"), primary_key=True)
    last_sequence: Mapped[int] = mapped_column(BigInteger, server_default="0")


class ConversationEvent(Base):
    """聊天界面的可重放投影，与诊断日志和正式模型历史物理分离。"""

    __tablename__ = "conversation_events"
    __table_args__ = (Index("ix_conv_events_conv_run_seq", "conversation_id", "run_id", "sequence"),)
    conversation_id: Mapped[str] = mapped_column(ForeignKey("conversations.id", ondelete="CASCADE"), primary_key=True)
    sequence: Mapped[int] = mapped_column(BigInteger, primary_key=True)
    run_id: Mapped[str | None] = mapped_column(ForeignKey("runs.id", ondelete="SET NULL"))
    run_sequence: Mapped[int | None] = mapped_column(Integer)
    kind: Mapped[str] = mapped_column(String(80))
    data: Mapped[dict] = mapped_column(JSONB)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))


class RunDispatch(Base):
    """事务外盒：与任务同时提交，网络投递失败不会遗失待执行的任务。

    同一次恢复有唯一代次；反复发送只是在通知 worker，不等于重复获得
    执行授权。消费时还要检查对应运行的状态和当前代次。
    """

    __tablename__ = "run_dispatches"
    __table_args__ = (UniqueConstraint("run_id", "generation", name="uq_dispatch_generation"),)
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    run_id: Mapped[str] = mapped_column(ForeignKey("runs.id"), index=True)
    generation: Mapped[int] = mapped_column(Integer)
    attempts: Mapped[int] = mapped_column(Integer, default=0)
    published_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    next_attempt_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=utcnow, index=True
    )
    last_error: Mapped[str | None] = mapped_column(String(200))


class RunArtifact(Base):
    """不可变运行材料：完整工具输出和被压缩的上下文，不进入知识库检索。"""

    __tablename__ = "run_artifacts"
    __table_args__ = (
        UniqueConstraint("run_id", "kind", "content_hash", name="uq_run_artifact_content"),
    )
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    run_id: Mapped[str] = mapped_column(ForeignKey("runs.id"), index=True)
    kind: Mapped[str] = mapped_column(String(40))
    content_hash: Mapped[str] = mapped_column(String(64))
    _content: Mapped[str] = mapped_column("content", Text)
    content_storage_key: Mapped[str | None] = mapped_column(Text)
    # 正式引用已转成固定来源后，旧产物身份只保留别名，不再次成为保留根。
    promoted_version_id: Mapped[str | None] = mapped_column(ForeignKey("source_versions.id", ondelete="SET NULL"), index=True)
    expired_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)

    @property
    def content(self) -> str:
        if self.promoted_version_id:
            from sqlalchemy.orm import object_session

            from knowledgeops_agent.sources.service import SourceService

            session = object_session(self)
            version = session.get(SourceVersion, self.promoted_version_id) if session is not None else None
            source = session.get(Source, version.source_id) if (session is not None and version is not None) else None
            if version is not None and source is not None and source.deleted_at is None:
                return SourceService._verified_body(session, version)[1]
            if self.expired_at is not None:
                raise ValueError("promoted material source is unavailable")
        from knowledgeops_agent.persistence.files import stored_text

        if self.kind == "browser_screenshot":
            return self._content
        return stored_text(self, self.content_storage_key, self.content_hash, self._content)

    @content.setter
    def content(self, value: str) -> None:
        self._content = value


class TaskHistoryRecord(Base):
    """可见历史的不可变检索副本；scope及来源ID共同定位，隐藏推理不进入索引。"""

    __tablename__ = "task_history_records"
    scope: Mapped[str] = mapped_column(String(64), primary_key=True)
    source_id: Mapped[str] = mapped_column(String(33), primary_key=True)
    payload: Mapped[dict] = mapped_column(JSONB)
    search_terms: Mapped[list[str]] = mapped_column(ARRAY(Text))
    __table_args__ = (Index("ix_task_history_terms", "search_terms", postgresql_using="gin"),)


class TaskHistoryChunk(Base):
    """历史消息的派生片段；可读性仍取决于检查点批次而非该表是否存在。"""

    __tablename__ = "task_history_chunks"
    scope: Mapped[str] = mapped_column(String(64), primary_key=True)
    source_id: Mapped[str] = mapped_column(String(33), primary_key=True)
    chunk_index: Mapped[int] = mapped_column(Integer, primary_key=True)
    start: Mapped[int] = mapped_column(Integer)
    end: Mapped[int] = mapped_column(Integer)
    body_tokens: Mapped[str] = mapped_column(Text)
    __table_args__ = (
        ForeignKeyConstraint(
            ["scope", "source_id"],
            ["task_history_records.scope", "task_history_records.source_id"],
            ondelete="CASCADE",
        ),
        Index(
            "ix_history_chunks_bm25",
            "scope",
            "source_id",
            "chunk_index",
            text("(body_tokens::pdb.whitespace)"),
            postgresql_using="paradedb",
        ),
    )


class TaskHistoryBatch(Base):
    """可读性由检查点中的批次ID决定；数据库里存在不等于任何运行都能读取。"""

    __tablename__ = "task_history_batches"
    scope: Mapped[str] = mapped_column(String(64), primary_key=True)
    id: Mapped[str] = mapped_column(String(64), primary_key=True)
    run_id: Mapped[str] = mapped_column(ForeignKey("runs.id"))
    source_ids: Mapped[list[str]] = mapped_column(JSONB)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)


class ContinuationSnapshot(Base):
    """新run继承的背景快照，与恢复执行位置的LangGraph checkpoint分开。"""

    __tablename__ = "continuation_snapshots"
    __table_args__ = (UniqueConstraint("run_id", "generation", name="uq_continuation_generation"),)
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    conversation_id: Mapped[str] = mapped_column(ForeignKey("conversations.id"), index=True)
    run_id: Mapped[str] = mapped_column(ForeignKey("runs.id"), index=True)
    generation: Mapped[int] = mapped_column(Integer)
    parent_snapshot_id: Mapped[str | None] = mapped_column(ForeignKey("continuation_snapshots.id"))
    covered_sequence: Mapped[int] = mapped_column(Integer)
    format_version: Mapped[int] = mapped_column(Integer, default=2)
    content: Mapped[dict] = mapped_column(JSONB)
    content_hash: Mapped[str] = mapped_column(String(64))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)


class RunResourceSnapshot(Base):
    """首次执行冻结的可序列化资源；仅保存正文/身份，不含连接对象和密钥。"""

    __tablename__ = "run_resource_snapshots"
    root_id: Mapped[str] = mapped_column(ForeignKey("runs.id"), primary_key=True)
    content: Mapped[dict] = mapped_column(JSONB)
    content_hash: Mapped[str] = mapped_column(String(64))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)


class RunSkillUse(Base):
    """实际文件读取的最小事实；与可到期清理的事件分开，随运行详情回收。"""

    __tablename__ = "run_skill_uses"
    run_id: Mapped[str] = mapped_column(ForeignKey("runs.id", ondelete="CASCADE"), primary_key=True)
    resource: Mapped[str] = mapped_column(Text, primary_key=True)
    content_hash: Mapped[str] = mapped_column(String(64))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)


class SkillPackageState(Base):
    """当前包身份及移除标记；正文在项目目录，历史任务自持完整冻结字节。"""

    __tablename__ = "skill_packages"
    __table_args__ = (
        CheckConstraint("protection_level IN ('normal', 'pinned', 'locked')", name="ck_skill_packages_protection_level"),
    )
    protection_level: Mapped[str] = mapped_column(String(20), default="normal", server_default="normal")
    archived_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    name: Mapped[str] = mapped_column(String(64), primary_key=True)
    revision: Mapped[int] = mapped_column(Integer, default=1)
    content_hash: Mapped[str] = mapped_column(String(64))
    removed: Mapped[bool] = mapped_column(Boolean, default=False)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)


class SkillRevision(Base):
    """完整包快照和不可变修订身份。"""

    __tablename__ = "skill_revisions"
    __table_args__ = (CheckConstraint("source_kind IN ('manual_import','method_proposal','evolution_patch','rollback','bootstrap','curator')", name="ck_skill_revisions_source_kind"),)
    skill_name: Mapped[str] = mapped_column(String(64), ForeignKey("skill_packages.name", ondelete="CASCADE"), primary_key=True)
    revision: Mapped[int] = mapped_column(Integer, primary_key=True)
    content_hash: Mapped[str] = mapped_column(String(64))
    snapshot_path: Mapped[str] = mapped_column(Text)
    snapshot_sha256: Mapped[str] = mapped_column(String(64))
    source_kind: Mapped[str] = mapped_column(String(32))
    change_id: Mapped[str | None] = mapped_column(String(36), ForeignKey("evolution_changes.id", ondelete="SET NULL"))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=text("now()"))


class SkillUsageTelemetry(Base):
    """从实际技能读取结算的长期遥测。"""

    __tablename__ = "skill_usage_telemetry"
    __table_args__ = (
        CheckConstraint("load_count >= 0", name="ck_skill_telemetry_load_count"),
        CheckConstraint("success_run_count >= 0", name="ck_skill_telemetry_success_run_count"),
        CheckConstraint("failed_run_count >= 0", name="ck_skill_telemetry_failed_run_count"),
        CheckConstraint("correction_count >= 0", name="ck_skill_telemetry_correction_count"),
    )
    skill_name: Mapped[str] = mapped_column(String(64), ForeignKey("skill_packages.name", ondelete="CASCADE"), primary_key=True)
    load_count: Mapped[int] = mapped_column(Integer, default=0, server_default="0")
    success_run_count: Mapped[int] = mapped_column(Integer, default=0, server_default="0")
    failed_run_count: Mapped[int] = mapped_column(Integer, default=0, server_default="0")
    correction_count: Mapped[int] = mapped_column(Integer, default=0, server_default="0")
    last_used_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    last_updated_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=text("now()"))



class ExtensionOperation(Base):
    """扩展管理操作事实；不保存包文件或明文密钥，后台租约不等于执行许可。"""

    __tablename__ = "extension_operations"
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    kind: Mapped[str] = mapped_column(String(30), index=True)
    target: Mapped[str] = mapped_column(String(128), default="")
    status: Mapped[str] = mapped_column(String(30), default="pending", index=True)
    expected_revision: Mapped[int | None] = mapped_column(Integer, nullable=True)
    parameters: Mapped[dict] = mapped_column(JSONB, default=dict)
    result: Mapped[dict] = mapped_column(JSONB, default=dict)
    error_code: Mapped[str | None] = mapped_column(String(64), nullable=True)
    attempts: Mapped[int] = mapped_column(Integer, default=0)
    lease_owner: Mapped[str | None] = mapped_column(String(64), nullable=True)
    lease_until: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    cancel_requested: Mapped[bool] = mapped_column(Boolean, default=False)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)
    expires_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True, index=True)


class ResourceRevocation(Base):
    """撤回特定版本不篡改历史快照；每次相关调用检查，而非只在装配时判断。"""

    __tablename__ = "resource_revocations"
    kind: Mapped[str] = mapped_column(String(30), primary_key=True)
    resource: Mapped[str] = mapped_column(Text, primary_key=True)
    content_hash: Mapped[str] = mapped_column(String(64), primary_key=True)
    reason: Mapped[str] = mapped_column(Text)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)


class MemoryCategoryDefinition(Base):
    """用户可维护的展示类别；与记忆内部 category 语义及权限完全分开。"""

    __tablename__ = "memory_categories"
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    name: Mapped[str] = mapped_column(String(100))
    name_key: Mapped[str] = mapped_column(String(200))
    revision: Mapped[int] = mapped_column(Integer, default=1)
    deleted: Mapped[bool] = mapped_column(Boolean, default=False)
    origin: Mapped[str] = mapped_column(String(20), default="user")
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)
    __table_args__ = (
        Index("uq_memory_category_active_name", "name_key", unique=True,
              postgresql_where=text("NOT deleted")),
    )


class Preference(Base):
    """通用长期记忆的当前指针；沿用表名和ID，旧偏好属于preference类别。"""

    __tablename__ = "preferences"
    __table_args__ = (
        CheckConstraint("memory_slot IN ('user', 'system')", name="ck_preferences_memory_slot"),
        CheckConstraint("protection_level IN ('normal', 'pinned', 'locked')", name="ck_preferences_protection_level"),
    )
    memory_slot: Mapped[str] = mapped_column(String(20), default="user", server_default="user")
    protection_level: Mapped[str] = mapped_column(String(20), default="normal", server_default="normal")
    last_used_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    revision: Mapped[int] = mapped_column(Integer, default=1)
    content: Mapped[str] = mapped_column(Text)
    scope: Mapped[str] = mapped_column(String(20))
    topic: Mapped[str] = mapped_column(String(200), default="")
    status: Mapped[str] = mapped_column(String(20), default="active")
    category: Mapped[str] = mapped_column(
        String(30), default="preference", server_default="preference"
    )
    display_category_id: Mapped[str | None] = mapped_column(ForeignKey("memory_categories.id"))
    # 只保存分类进度/来源与短错误码；任务正文、请求和恢复事实沿用 Run。
    classification: Mapped[dict] = mapped_column(JSONB, default=dict, server_default="{}")
    confidence: Mapped[float] = mapped_column(Float, default=1.0, server_default="1")
    revocation_epoch: Mapped[int] = mapped_column(Integer, default=0, server_default="0")
    confirmed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    review_after: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    source_message_id: Mapped[str | None] = mapped_column(ForeignKey("chat_messages.id"))
    source: Mapped[dict] = mapped_column(JSONB, default=dict)
    supersedes_id: Mapped[str | None] = mapped_column(ForeignKey("preferences.id"))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)


class MemoryEvidence(Base):
    """真实用户证据关联；重复提取不增加证据，人工修订不虚构message_id。"""

    __tablename__ = "memory_evidence"
    __table_args__ = (
        UniqueConstraint("preference_id", "message_id", name="uq_memory_evidence_message"),
    )
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    preference_id: Mapped[str] = mapped_column(ForeignKey("preferences.id"), index=True)
    message_id: Mapped[str | None] = mapped_column(ForeignKey("chat_messages.id"))
    kind: Mapped[str] = mapped_column(String(30))
    quote: Mapped[str] = mapped_column(Text, default="")
    context_key: Mapped[str | None] = mapped_column(String(80))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)


class MemorySearchChunk(Base):
    """每修订的可重建索引；旧Run仍可查冻结版本，撤回由当前指针拦截。"""

    __tablename__ = "memory_search_chunks"
    preference_id: Mapped[str] = mapped_column(String(36), primary_key=True)
    revision: Mapped[int] = mapped_column(Integer, primary_key=True)
    chunk_index: Mapped[int] = mapped_column(Integer, primary_key=True)
    body_tokens: Mapped[str] = mapped_column(Text)
    __table_args__ = (
        ForeignKeyConstraint(
            ["preference_id", "revision"],
            ["preference_revisions.preference_id", "preference_revisions.revision"],
        ),
        Index(
            "ix_memory_chunks_bm25",
            "preference_id",
            "revision",
            "chunk_index",
            text("(body_tokens::pdb.whitespace)"),
            postgresql_using="paradedb",
        ),
    )


class PreferenceRevision(Base):
    """内容、状态和来源共同版本化，支持用户审查每次自动或手动变更。"""

    __tablename__ = "preference_revisions"
    preference_id: Mapped[str] = mapped_column(ForeignKey("preferences.id"), primary_key=True)
    revision: Mapped[int] = mapped_column(Integer, primary_key=True)
    content: Mapped[dict] = mapped_column(JSONB)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)


class PreferenceExtraction(Base):
    """逐真人消息的解释回执；撤回之后重复解释不能复活旧偏好。"""

    __tablename__ = "preference_extractions"
    message_id: Mapped[str] = mapped_column(ForeignKey("chat_messages.id"), primary_key=True)
    extractor_version: Mapped[str] = mapped_column(String(40), primary_key=True)
    result: Mapped[dict] = mapped_column(JSONB)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)


class MCPInstallation(Base):
    """应用拥有的本地安装身份；程序/锁文件在项目内，删除只依据登记及使用锁。"""

    __tablename__ = "mcp_installations"
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    connection_id: Mapped[str] = mapped_column(String(36), index=True)
    operation_id: Mapped[str] = mapped_column(ForeignKey("extension_operations.id"), index=True)
    status: Mapped[str] = mapped_column(String(30), default="preparing", index=True)
    request: Mapped[dict] = mapped_column(JSONB)
    manifest: Mapped[dict] = mapped_column(JSONB, default=dict)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)
    removed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)


class MCPConnection(Base):
    """连接当前指针；授权代次单调增加，禁用再启用不复活旧工具绑定。"""

    __tablename__ = "mcp_connections"
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    name: Mapped[str] = mapped_column(String(200))
    revision: Mapped[int] = mapped_column(Integer, default=1)
    authorization_epoch: Mapped[int] = mapped_column(Integer, default=0)
    enabled: Mapped[bool] = mapped_column(Boolean, default=False)
    deleted: Mapped[bool] = mapped_column(Boolean, default=False)
    config: Mapped[dict] = mapped_column(JSONB)
    tools: Mapped[list] = mapped_column(JSONB, default=list)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)


class MCPConnectionRevision(Base):
    """每次配置、发现及许可变更保留原版，恢复不读取可变的最新配置冒充旧版。"""

    __tablename__ = "mcp_connection_revisions"
    connection_id: Mapped[str] = mapped_column(ForeignKey("mcp_connections.id"), primary_key=True)
    revision: Mapped[int] = mapped_column(Integer, primary_key=True)
    content: Mapped[dict] = mapped_column(JSONB)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)


class MCPCall(Base):
    """调用准备、用户决定、外部结果与材料回执；未知结果没有自动重发路径。"""

    __tablename__ = "mcp_calls"
    __table_args__ = (UniqueConstraint("run_id", "tool_call_id", name="uq_mcp_run_call"),)
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    run_id: Mapped[str] = mapped_column(ForeignKey("runs.id"), index=True)
    connection_id: Mapped[str] = mapped_column(ForeignKey("mcp_connections.id"))
    connection_revision: Mapped[int] = mapped_column(Integer)
    tool_call_id: Mapped[str] = mapped_column(String(200))
    tool_name: Mapped[str] = mapped_column(String(200))
    input_hash: Mapped[str] = mapped_column(String(64))
    request: Mapped[dict] = mapped_column(JSONB)
    status: Mapped[str] = mapped_column(String(30))
    authority_epoch: Mapped[int] = mapped_column(Integer)
    decision: Mapped[dict | None] = mapped_column(JSONB)
    response: Mapped[dict | None] = mapped_column(JSONB)
    result: Mapped[dict | None] = mapped_column(JSONB)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)


class EvaluationReport(Base):
    """一次固定评估的配置；完成评估不代表应用验收通过。"""

    __tablename__ = "evaluation_reports"
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    configuration: Mapped[dict] = mapped_column(JSONB)
    status: Mapped[str] = mapped_column(String(30), default="running")
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)


class EvaluationResult(Base):
    """单次案例的不可覆盖证据；审读意见单独保存，不能改写失败事实。"""

    __tablename__ = "evaluation_results"
    report_id: Mapped[str] = mapped_column(ForeignKey("evaluation_reports.id"), primary_key=True)
    key: Mapped[str] = mapped_column(String(120), primary_key=True)
    data: Mapped[dict] = mapped_column(JSONB)
    review: Mapped[dict | None] = mapped_column(JSONB)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)


def make_sessions(database_url: str, *, workspace_root=None):
    """每个业务操作自行持有事务；客户端连接池不写入 Agent 检查点。"""
    if not database_url:
        raise ValueError("DATABASE_URL is required")
    engine = create_engine(database_url, pool_pre_ping=True)
    from knowledgeops_agent.persistence.files import FileStore

    store = FileStore(workspace_root) if workspace_root else None
    return sessionmaker(engine, expire_on_commit=False, info={"file_store": store})


class SubagentDefinition(Base):
    """用户角色当前指针；稳定名称与墓碑保留历史，撤销代次不会回退。"""

    __tablename__ = "subagent_definitions"
    __table_args__ = (UniqueConstraint("name", name="uq_subagent_definition_name"),)
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    name: Mapped[str] = mapped_column(String(64))
    display_name: Mapped[str] = mapped_column(String(100))
    description: Mapped[str] = mapped_column(String(500))
    system_prompt: Mapped[str] = mapped_column(Text)
    tools: Mapped[list] = mapped_column(JSONB, default=list)
    # null表示0014旧行，读取时保持原修订形状；新配置保存明确的展开结果。
    tool_groups: Mapped[list | None] = mapped_column(JSONB, nullable=True)
    resolved_tools: Mapped[list | None] = mapped_column(JSONB, nullable=True)
    skills: Mapped[list] = mapped_column(JSONB, default=list)
    revision: Mapped[int] = mapped_column(Integer, default=1)
    authorization_epoch: Mapped[int] = mapped_column(Integer, default=0)
    enabled: Mapped[bool] = mapped_column(Boolean, default=False)
    deleted: Mapped[bool] = mapped_column(Boolean, default=False)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)


class SubagentDefinitionRevision(Base):
    """配置的不可变修订；冻结绑定必须与这份完整内容匹配。"""

    __tablename__ = "subagent_definition_revisions"
    definition_id: Mapped[str] = mapped_column(
        ForeignKey("subagent_definitions.id"), primary_key=True
    )
    revision: Mapped[int] = mapped_column(Integer, primary_key=True)
    content: Mapped[dict] = mapped_column(JSONB)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)


class ToolGroup(Base):
    """可编辑本地工具组；稳定身份与删除墓碑不能因默认目录回退而复活。"""

    __tablename__ = "tool_groups"
    id: Mapped[str] = mapped_column(String(100), primary_key=True, default=new_id)
    name: Mapped[str] = mapped_column(String(100))
    description: Mapped[str] = mapped_column(String(500), default="")
    tool_ids: Mapped[list] = mapped_column(JSONB, default=list)
    revision: Mapped[int] = mapped_column(Integer, default=1)
    deleted: Mapped[bool] = mapped_column(Boolean, default=False)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)


class ToolGroupRevision(Base):
    """工具组历史用于核对配置变更；执行许可使用原策略和角色的冻结展开结果。"""

    __tablename__ = "tool_group_revisions"
    group_id: Mapped[str] = mapped_column(ForeignKey("tool_groups.id"), primary_key=True)
    revision: Mapped[int] = mapped_column(Integer, primary_key=True)
    content: Mapped[dict] = mapped_column(JSONB)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)


class ToolPolicy(Base):
    """本地/中间件工具策略的当前指针；MCP与角色状态仍由原表管理。"""

    __tablename__ = "tool_policies"
    id: Mapped[str] = mapped_column(String(30), primary_key=True)
    revision: Mapped[int] = mapped_column(Integer)
    content: Mapped[dict] = mapped_column(JSONB)


class ToolPolicyRevision(Base):
    """完整不可变策略与逐工具撤回代次，供恢复核对而非重新推算旧许可。"""

    __tablename__ = "tool_policy_revisions"
    policy_id: Mapped[str] = mapped_column(ForeignKey("tool_policies.id"), primary_key=True)
    revision: Mapped[int] = mapped_column(Integer, primary_key=True)
    content: Mapped[dict] = mapped_column(JSONB)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)


class LearningTask(Base):
    """业务目标独立持久化；不拥有另一套聊天历史或LangGraph检查点。"""

    __tablename__ = "learning_tasks"
    advance_sequence: Mapped[int] = mapped_column(Integer, default=0, server_default="0")
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    conversation_id: Mapped[str | None] = mapped_column(ForeignKey("conversations.id"), index=True)
    request_key: Mapped[str] = mapped_column(String(200), unique=True)
    creation_input: Mapped[dict] = mapped_column(JSONB)
    revision: Mapped[int] = mapped_column(Integer, default=1)
    requirements_revision: Mapped[int] = mapped_column(Integer, default=1)
    title: Mapped[str] = mapped_column(String(300))
    goal: Mapped[str] = mapped_column(Text)
    scope: Mapped[str] = mapped_column(Text, default="")
    topic: Mapped[str] = mapped_column(String(200), default="")
    configuration: Mapped[dict] = mapped_column(JSONB, default=dict)
    mode: Mapped[str] = mapped_column(String(30), default="interactive")
    status: Mapped[str] = mapped_column(String(30), default="draft")
    confirmed_requirements_revision: Mapped[int | None] = mapped_column(Integer)
    auto_publish: Mapped[bool] = mapped_column(Boolean, default=False)
    authority_epoch: Mapped[int] = mapped_column(Integer, default=0)
    stop_reason: Mapped[str | None] = mapped_column(Text)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)
    __table_args__ = (
        CheckConstraint("mode IN ('interactive','delegated')"),
        CheckConstraint(
            "status IN ('draft','active','paused','waiting','completed','partial','cancelled')"
        ),
    )


class LearningTaskRevision(Base):
    __tablename__ = "learning_task_revisions"
    task_id: Mapped[str] = mapped_column(ForeignKey("learning_tasks.id"), primary_key=True)
    revision: Mapped[int] = mapped_column(Integer, primary_key=True)
    content: Mapped[dict] = mapped_column(JSONB)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)


class LearningUnit(Base):
    """有限内容单元及其累计进度；新建Run不能清零这些计数。"""

    __tablename__ = "learning_units"
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    task_id: Mapped[str] = mapped_column(ForeignKey("learning_tasks.id"), index=True)
    key: Mapped[str] = mapped_column(String(80))
    position: Mapped[int] = mapped_column(Integer)
    title: Mapped[str] = mapped_column(String(300))
    goal: Mapped[str] = mapped_column(Text)
    dependencies: Mapped[list] = mapped_column(JSONB, default=list)
    status: Mapped[str] = mapped_column(String(30), default="pending")
    budgets: Mapped[dict] = mapped_column(JSONB)
    model_calls: Mapped[int] = mapped_column(Integer, default=0)
    tool_calls: Mapped[int] = mapped_column(Integer, default=0)
    searches: Mapped[int] = mapped_column(Integer, default=0)
    active_ms: Mapped[int] = mapped_column(Integer, default=0)
    reader_rounds: Mapped[int] = mapped_column(Integer, default=0)
    review_rounds: Mapped[int] = mapped_column(Integer, default=0)
    draft_id: Mapped[str | None] = mapped_column(ForeignKey("changesets.id"))
    result_version_id: Mapped[str | None] = mapped_column(ForeignKey("knowledge_versions.id"))
    stop_reason: Mapped[str | None] = mapped_column(Text)
    __table_args__ = (
        UniqueConstraint("task_id", "key"),
        CheckConstraint(
            "model_calls >= 0 AND tool_calls >= 0 AND searches >= 0 AND active_ms >= 0"
        ),
    )


class LearningCollaboration(Base):
    """固定草稿的真实子运行与完整阅读证据；主模型不能提交通过结论。"""

    __tablename__ = "learning_collaborations"
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    task_id: Mapped[str] = mapped_column(ForeignKey("learning_tasks.id"), index=True)
    unit_id: Mapped[str] = mapped_column(ForeignKey("learning_units.id"), index=True)
    root_id: Mapped[str] = mapped_column(ForeignKey("runs.id"), index=True)
    child_run_id: Mapped[str | None] = mapped_column(ForeignKey("runs.id"), unique=True)
    role: Mapped[str] = mapped_column(String(20))
    operation_key: Mapped[str] = mapped_column(String(200), unique=True)
    requirements_revision: Mapped[int] = mapped_column(Integer)
    draft_id: Mapped[str] = mapped_column(ForeignKey("changesets.id"))
    draft_revision: Mapped[int] = mapped_column(Integer)
    draft_hash: Mapped[str] = mapped_column(String(64))
    configuration_hash: Mapped[str] = mapped_column(String(64))
    input_manifest: Mapped[dict] = mapped_column(JSONB)
    storage_key: Mapped[str] = mapped_column(Text)
    material_hash: Mapped[str] = mapped_column(String(64))
    material_length: Mapped[int] = mapped_column(Integer)
    read_ranges: Mapped[list] = mapped_column(JSONB, default=list)
    report: Mapped[dict] = mapped_column(JSONB, default=dict)
    status: Mapped[str] = mapped_column(String(20), default="pending")
    round: Mapped[int] = mapped_column(Integer)
    error: Mapped[str | None] = mapped_column(Text)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)
    __table_args__ = (
        CheckConstraint("role IN ('reader','reviewer')"),
        CheckConstraint("status IN ('pending','completed','invalid','failed')"),
    )


class LearningAdvance(Base):
    """事务化推进回执；重复完成通知不能安排另一份相同工作。"""

    __tablename__ = "learning_advances"
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    task_id: Mapped[str] = mapped_column(ForeignKey("learning_tasks.id"), index=True)
    unit_id: Mapped[str] = mapped_column(ForeignKey("learning_units.id"), index=True)
    run_id: Mapped[str] = mapped_column(ForeignKey("runs.id"), unique=True)
    sequence: Mapped[int] = mapped_column(Integer)
    requirements_revision: Mapped[int] = mapped_column(Integer)
    before_state: Mapped[str] = mapped_column(String(64))
    status: Mapped[str] = mapped_column(String(30), default="queued")
    reason: Mapped[str | None] = mapped_column(Text)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)
    __table_args__ = (UniqueConstraint("task_id", "sequence"),)


class LearningProfile(Base):
    """全局或单个任务的人工配置指针；自动部分由有效记忆确定性装配。"""

    __tablename__ = "learning_profiles"
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    identity_key: Mapped[str] = mapped_column(String(80), unique=True)
    task_id: Mapped[str | None] = mapped_column(ForeignKey("learning_tasks.id"), unique=True)
    revision: Mapped[int] = mapped_column(Integer, default=1)
    enabled: Mapped[bool] = mapped_column(Boolean, default=True)
    revocation_epoch: Mapped[int] = mapped_column(Integer, default=0)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)


class LearningProfileRevision(Base):
    __tablename__ = "learning_profile_revisions"
    profile_id: Mapped[str] = mapped_column(ForeignKey("learning_profiles.id"), primary_key=True)
    revision: Mapped[int] = mapped_column(Integer, primary_key=True)
    storage_key: Mapped[str] = mapped_column(Text)
    sha256: Mapped[str] = mapped_column(String(64))
    source: Mapped[dict] = mapped_column(JSONB)
    enabled: Mapped[bool] = mapped_column(Boolean)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)


class LearningProfileImport(Base):
    """导入预览是固定文件版本；应用校验哈希和原修订，不能偷偷换内容。"""

    __tablename__ = "learning_profile_imports"
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    profile_id: Mapped[str] = mapped_column(ForeignKey("learning_profiles.id"), index=True)
    expected_revision: Mapped[int] = mapped_column(Integer)
    filename: Mapped[str] = mapped_column(String(200))
    storage_key: Mapped[str] = mapped_column(Text)
    sha256: Mapped[str] = mapped_column(String(64))
    applied_revision: Mapped[int | None] = mapped_column(Integer)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)


class CleanupJob(Base):
    """跨数据库/文件系统的可续跑删除意图；游标只有身份，不复制待删除正文。"""

    __tablename__ = "cleanup_jobs"
    __table_args__ = (
        UniqueConstraint("target_kind", "target_id", name="uq_cleanup_target"),
        CheckConstraint("status IN ('pending','running','failed','completed')"),
        Index("ix_cleanup_due", "status", "next_attempt_at"),
    )
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    target_kind: Mapped[str] = mapped_column(String(30))
    target_id: Mapped[str] = mapped_column(String(120))
    status: Mapped[str] = mapped_column(String(20), default="pending")
    phase: Mapped[str] = mapped_column(String(40), default="prepare")
    cursor: Mapped[dict] = mapped_column(JSONB, default=dict)
    summary: Mapped[dict] = mapped_column(JSONB, default=dict)
    attempts: Mapped[int] = mapped_column(Integer, default=0)
    claim_token: Mapped[str | None] = mapped_column(String(36))
    claim_until: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    next_attempt_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)
    last_error: Mapped[str | None] = mapped_column(String(500))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)
    finished_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))


class MaintenanceState(Base):
    """周期扫描的租约和键集位置，避免多 API 进程重复从头扫描。"""

    __tablename__ = "maintenance_state"
    name: Mapped[str] = mapped_column(String(40), primary_key=True)
    cursor: Mapped[dict] = mapped_column(JSONB, default=dict)
    claim_token: Mapped[str | None] = mapped_column(String(36))
    claim_until: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    next_scan_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)


class EmbeddingProfile(Base):
    """派生向量索引的模型配置档案；支持多模型并存、零停机回填与平滑切换。"""

    __tablename__ = "embedding_profiles"
    __table_args__ = (
        CheckConstraint("status IN ('building','ready','stale')", name="ck_embedding_profile_status"),
        CheckConstraint("dimensions > 0", name="ck_embedding_profile_dimensions"),
    )
    profile_id: Mapped[str] = mapped_column(String(160), primary_key=True)
    provider: Mapped[str] = mapped_column(String(32))
    model: Mapped[str] = mapped_column(String(160))
    dimensions: Mapped[int] = mapped_column(Integer)
    query_prefix: Mapped[str] = mapped_column(Text, default="", server_default="")
    document_prefix: Mapped[str] = mapped_column(Text, default="", server_default="")
    normalize: Mapped[bool] = mapped_column(Boolean, default=True, server_default=text("true"))
    contextual: Mapped[bool] = mapped_column(Boolean, default=True, server_default=text("true"))
    status: Mapped[str] = mapped_column(String(24), default="building", server_default="building")
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)


class BrowserSettings(Base):
    """当前浏览器偏好。RunResourceSnapshot 保存历史运行实际策略。"""

    __tablename__ = "browser_settings"
    __table_args__ = (
        CheckConstraint("id = 'default'", name="ck_browser_settings_singleton"),
        CheckConstraint("default_mode IN ('launch', 'attach')", name="ck_browser_settings_mode"),
        CheckConstraint("revision >= 1", name="ck_browser_settings_revision"),
        CheckConstraint(
            "default_mode <> 'attach' OR local_attach_enabled = true", name="ck_browser_settings_attach"
        ),
    )

    id: Mapped[str] = mapped_column(String(32), primary_key=True, server_default="default")
    local_attach_enabled: Mapped[bool] = mapped_column(Boolean, server_default="false")
    default_mode: Mapped[str] = mapped_column(String(16), server_default="launch")
    revision: Mapped[int] = mapped_column(Integer, server_default="1")
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=text("now()"))


class RagSettings(Base):
    """RAG 运行时开关配置（单行指针 + 乐观并发修订）；凭据与端点仍仅由环境变量注入。"""

    __tablename__ = "rag_settings"
    auto_index_enabled: Mapped[bool] = mapped_column(Boolean, server_default=text("true"))
    __table_args__ = (
        CheckConstraint("rrf_k >= 1 AND rrf_k <= 1000", name="ck_rag_settings_rrf_k"),
        CheckConstraint("rerank_top_k >= 1 AND rerank_top_k <= 100", name="ck_rag_settings_rerank_top_k"),
    )
    id: Mapped[str] = mapped_column(String(32), primary_key=True, default="default")
    hybrid_enabled: Mapped[bool] = mapped_column(Boolean, default=False, server_default=text("false"))
    rerank_enabled: Mapped[bool] = mapped_column(Boolean, default=False, server_default=text("false"))
    contextual_embedding_enabled: Mapped[bool] = mapped_column(
        Boolean, default=True, server_default=text("true")
    )
    rrf_k: Mapped[int] = mapped_column(Integer, default=60, server_default="60")
    rerank_top_k: Mapped[int] = mapped_column(Integer, default=20, server_default="20")
    active_profile_id: Mapped[str | None] = mapped_column(
        String(160), ForeignKey("embedding_profiles.profile_id", ondelete="SET NULL"), nullable=True
    )
    revision: Mapped[int] = mapped_column(Integer, default=0, server_default="0")
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)


class RagCollection(Base):
    __tablename__ = "rag_collections"
    __table_args__ = (
        CheckConstraint("revision >= 1", name="ck_rag_collections_revision"),
    )

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    name: Mapped[str] = mapped_column(String(120), unique=True)
    description: Mapped[str] = mapped_column(String(500), server_default="")
    revision: Mapped[int] = mapped_column(Integer, server_default="1")
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=text("now()"))
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=text("now()"))


class RagCollectionItem(Base):
    __tablename__ = "rag_collection_items"
    __table_args__ = (
        CheckConstraint("asset_kind IN ('knowledge', 'source')", name="ck_rag_collection_items_kind"),
        Index("ix_rag_collection_items_asset", "asset_kind", "asset_id"),
    )

    collection_id: Mapped[str] = mapped_column(String(36), ForeignKey("rag_collections.id", ondelete="CASCADE"), primary_key=True)
    asset_kind: Mapped[str] = mapped_column(String(20), primary_key=True)
    asset_id: Mapped[str] = mapped_column(String(36), primary_key=True)
    added_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=text("now()"))


class RagIndexJob(Base):
    __tablename__ = "rag_index_jobs"
    __table_args__ = (
        CheckConstraint("asset_kind IN ('knowledge', 'source')", name="ck_rag_index_jobs_kind"),
        CheckConstraint("status IN ('pending', 'indexing', 'ready', 'failed')", name="ck_rag_index_jobs_status"),
        CheckConstraint("generation >= 1", name="ck_rag_index_jobs_generation"),
        CheckConstraint("attempts >= 0", name="ck_rag_index_jobs_attempts"),
        CheckConstraint("max_attempts >= 1", name="ck_rag_index_jobs_max_attempts"),
        UniqueConstraint("asset_kind", "asset_id", name="uq_rag_index_jobs_asset"),
        Index("ix_rag_index_jobs_due", "status", "next_attempt_at"),
    )

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    asset_kind: Mapped[str] = mapped_column(String(20))
    asset_id: Mapped[str] = mapped_column(String(36))
    version_id: Mapped[str] = mapped_column(String(36))
    profile_id: Mapped[str | None] = mapped_column(String(160))
    status: Mapped[str] = mapped_column(String(20))
    generation: Mapped[int] = mapped_column(Integer, server_default="1")
    attempts: Mapped[int] = mapped_column(Integer, server_default="0")
    max_attempts: Mapped[int] = mapped_column(Integer, server_default="3")
    next_attempt_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=text("now()"))
    lease_until: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    chunks_total: Mapped[int] = mapped_column(Integer, server_default="0")
    chunks_embedded: Mapped[int] = mapped_column(Integer, server_default="0")
    last_error: Mapped[str | None] = mapped_column(Text)
    started_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    finished_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=text("now()"))


class EvolutionSettings(Base):
    __tablename__ = "evolution_settings"
    __table_args__ = (
        CheckConstraint("curator_stale_days BETWEEN 7 AND 365", name="ck_evolution_settings_curator_stale_days"),
        CheckConstraint("id = 'default'", name="ck_evolution_settings_singleton"),
        CheckConstraint("user_slot_char_limit BETWEEN 200 AND 20000", name="ck_evolution_settings_user_slot_char_limit"),
        CheckConstraint("system_slot_char_limit BETWEEN 200 AND 30000", name="ck_evolution_settings_system_slot_char_limit"),
        CheckConstraint("review_turn_threshold BETWEEN 1 AND 100", name="ck_evolution_settings_review_turn_threshold"),
        CheckConstraint("skill_tool_threshold BETWEEN 1 AND 100", name="ck_evolution_settings_skill_tool_threshold"),
        CheckConstraint("daily_budget_requests BETWEEN 0 AND 500", name="ck_evolution_settings_daily_budget_requests"),
    )
    id: Mapped[str] = mapped_column(String(32), primary_key=True, default="default", server_default="default")
    auto_review_enabled: Mapped[bool] = mapped_column(Boolean, default=True, server_default="true")
    memory_auto_write: Mapped[bool] = mapped_column(Boolean, default=True, server_default="true")
    skill_auto_write: Mapped[bool] = mapped_column(Boolean, default=True, server_default="true")
    user_slot_char_limit: Mapped[int] = mapped_column(Integer, default=2400, server_default="2400")
    system_slot_char_limit: Mapped[int] = mapped_column(Integer, default=3600, server_default="3600")
    review_turn_threshold: Mapped[int] = mapped_column(Integer, default=6, server_default="6")
    skill_tool_threshold: Mapped[int] = mapped_column(Integer, default=8, server_default="8")
    daily_budget_requests: Mapped[int] = mapped_column(Integer, default=20, server_default="20")
    curator_stale_days: Mapped[int] = mapped_column(Integer, default=30, server_default="30")
    curator_last_run_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    revision: Mapped[int] = mapped_column(Integer, default=1, server_default="1")
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, server_default=text("now()"))


class EvolutionJob(Base):
    __tablename__ = "evolution_jobs"
    __table_args__ = (
        CheckConstraint("job_type IN ('memory_review', 'skill_review', 'combined_review', 'curator')", name="ck_evolution_jobs_job_type"),
        CheckConstraint("trigger_kind IN ('auto_threshold', 'high_signal', 'manual', 'curator_schedule')", name="ck_evolution_jobs_trigger_kind"),
        CheckConstraint("status IN ('pending', 'running', 'completed', 'failed', 'cancelled', 'interrupted')", name="ck_evolution_jobs_status"),
    )
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    run_id: Mapped[str] = mapped_column(String(36), ForeignKey("runs.id", ondelete="CASCADE"), unique=True)
    job_type: Mapped[str] = mapped_column(String(32))
    trigger_kind: Mapped[str] = mapped_column(String(32))
    conversation_id: Mapped[str | None] = mapped_column(String(36), ForeignKey("conversations.id", ondelete="SET NULL"), index=True)
    focus_hint: Mapped[str] = mapped_column(Text, default="", server_default="")
    status: Mapped[str] = mapped_column(String(30), default="pending", server_default="pending")
    cursor_from: Mapped[dict] = mapped_column(JSONB, default=dict, server_default="{}")
    cursor_to: Mapped[dict] = mapped_column(JSONB, default=dict, server_default="{}")
    result_summary: Mapped[dict] = mapped_column(JSONB, default=dict, server_default="{}")
    error_message: Mapped[str | None] = mapped_column(Text)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, server_default=text("now()"))
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, server_default=text("now()"))
    finished_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))


class EvolutionCursor(Base):
    __tablename__ = "evolution_cursors"
    __table_args__ = (
        CheckConstraint("pending_human_turns >= 0", name="ck_evolution_cursors_pending_human_turns"),
        CheckConstraint("pending_tool_calls >= 0", name="ck_evolution_cursors_pending_tool_calls"),
        CheckConstraint("pending_high_signal_events >= 0", name="ck_evolution_cursors_pending_high_signal_events"),
    )
    conversation_id: Mapped[str] = mapped_column(String(36), ForeignKey("conversations.id", ondelete="CASCADE"), primary_key=True)
    last_reviewed_message_id: Mapped[str | None] = mapped_column(String(36))
    last_reviewed_run_id: Mapped[str | None] = mapped_column(String(36))
    last_reviewed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    pending_human_turns: Mapped[int] = mapped_column(Integer, default=0, server_default="0")
    pending_tool_calls: Mapped[int] = mapped_column(Integer, default=0, server_default="0")
    pending_high_signal_events: Mapped[int] = mapped_column(Integer, default=0, server_default="0")
    active_job_id: Mapped[str | None] = mapped_column(String(36), ForeignKey("evolution_jobs.id", ondelete="SET NULL"))
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, server_default=text("now()"))


class EvolutionChange(Base):
    __tablename__ = "evolution_changes"
    __table_args__ = (
        CheckConstraint("target_kind IN ('memory', 'skill')", name="ck_evolution_changes_target_kind"),
        CheckConstraint("action IN ('create', 'update', 'patch', 'deprecate', 'merge', 'archive', 'rollback')", name="ck_evolution_changes_action"),
        CheckConstraint("review_state IN ('applied', 'pending_review', 'approved', 'rejected', 'superseded', 'rolled_back', 'skipped_conflict')", name="ck_evolution_changes_review_state"),
    )
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    job_id: Mapped[str | None] = mapped_column(String(36), ForeignKey("evolution_jobs.id", ondelete="SET NULL"), index=True)
    conversation_id: Mapped[str | None] = mapped_column(String(36), ForeignKey("conversations.id", ondelete="SET NULL"), index=True)
    target_kind: Mapped[str] = mapped_column(String(20))
    target_id: Mapped[str | None] = mapped_column(String(128))
    action: Mapped[str] = mapped_column(String(24))
    review_state: Mapped[str] = mapped_column(String(24))
    base_revision: Mapped[int | None] = mapped_column(Integer)
    applied_revision: Mapped[int | None] = mapped_column(Integer)
    proposal_payload: Mapped[dict] = mapped_column(JSONB, default=dict, server_default="{}")
    diff_summary: Mapped[dict] = mapped_column(JSONB, default=dict, server_default="{}")
    diff_artifact_path: Mapped[str | None] = mapped_column(Text)
    diff_artifact_sha256: Mapped[str | None] = mapped_column(String(64))
    evidence_refs: Mapped[dict] = mapped_column(JSONB, default=dict, server_default="{}")
    security_scan_result: Mapped[dict] = mapped_column(JSONB, default=dict, server_default="{}")
    idempotency_key: Mapped[str] = mapped_column(String(160), unique=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, server_default=text("now()"))
    resolved_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))


class ConversationMemorySnapshot(Base):
    __tablename__ = "conversation_memory_snapshots"
    conversation_id: Mapped[str] = mapped_column(String(36), ForeignKey("conversations.id", ondelete="CASCADE"), primary_key=True)
    snapshot_hash: Mapped[str] = mapped_column(String(64))
    frozen_entries: Mapped[list[dict]] = mapped_column(JSONB, default=list, server_default="[]")
    frozen_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, server_default=text("now()"))


class KnowledgeChunkEmbedding(Base):
    """知识正文片段的派生向量投影；随 BM25 片段级联删除，绝不作为正文真相源。"""

    __tablename__ = "knowledge_chunk_embeddings"
    document_id: Mapped[str] = mapped_column(String(36), primary_key=True)
    chunk_index: Mapped[int] = mapped_column(Integer, primary_key=True)
    profile_id: Mapped[str] = mapped_column(
        String(160), ForeignKey("embedding_profiles.profile_id", ondelete="CASCADE"), primary_key=True
    )
    version_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("knowledge_versions.id", ondelete="CASCADE"), index=True
    )
    embedding: Mapped[list[float]] = mapped_column(PgVector())
    dimensions: Mapped[int] = mapped_column(Integer)
    content_sha256: Mapped[str] = mapped_column(String(64))
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)
    __table_args__ = (
        ForeignKeyConstraint(
            ["document_id", "chunk_index"],
            ["knowledge_search_chunks.document_id", "knowledge_search_chunks.chunk_index"],
            ondelete="CASCADE",
            name="fk_knowledge_chunk_embeddings_chunk",
        ),
        Index("ix_knowledge_chunk_embeddings_profile_version", "profile_id", "version_id"),
    )


class SourceChunkEmbedding(Base):
    """外部材料片段的派生向量投影；随材料 BM25 片段级联删除，绝不扩大读取权限。"""

    __tablename__ = "source_chunk_embeddings"
    segment_id: Mapped[str] = mapped_column(String(36), primary_key=True)
    chunk_index: Mapped[int] = mapped_column(Integer, primary_key=True)
    profile_id: Mapped[str] = mapped_column(
        String(160), ForeignKey("embedding_profiles.profile_id", ondelete="CASCADE"), primary_key=True
    )
    embedding: Mapped[list[float]] = mapped_column(PgVector())
    dimensions: Mapped[int] = mapped_column(Integer)
    content_sha256: Mapped[str] = mapped_column(String(64))
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)
    __table_args__ = (
        ForeignKeyConstraint(
            ["segment_id", "chunk_index"],
            ["source_search_chunks.segment_id", "source_search_chunks.chunk_index"],
            ondelete="CASCADE",
            name="fk_source_chunk_embeddings_chunk",
        ),
        Index("ix_source_chunk_embeddings_profile_segment", "profile_id", "segment_id"),
    )


class WebSearchSettings(Base):
    """单行在线搜索与深度搜索全局配置（对称 browser_settings / rag_settings）。

    所有外部搜索引擎 API Key 与部署端点仅由 .env 注入，绝不落入本表。
    """

    __tablename__ = "web_search_settings"
    __table_args__ = (
        CheckConstraint("id = 'default'", name="ck_web_search_settings_singleton"),
        CheckConstraint("revision >= 1", name="ck_web_search_settings_revision"),
        CheckConstraint("safesearch IN ('on', 'moderate', 'off')", name="ck_web_search_settings_safesearch"),
        CheckConstraint("default_focus IN ('general', 'docs', 'academic', 'code')", name="ck_web_search_settings_focus"),
        CheckConstraint("plan_confirmation_mode IN ('confirm', 'skip')", name="ck_web_search_settings_plan_mode"),
        CheckConstraint("pdf_max_bytes BETWEEN 262144 AND 20971520", name="ck_web_search_settings_pdf_max_bytes"),
        CheckConstraint("pdf_max_pages BETWEEN 1 AND 200", name="ck_web_search_settings_pdf_max_pages"),
        CheckConstraint("dynamic_fallback_max_pages BETWEEN 0 AND 10", name="ck_web_search_settings_fallback_pages"),
        CheckConstraint("max_read_pages BETWEEN 4 AND 30", name="ck_web_search_settings_max_read_pages"),
        CheckConstraint("max_reflection_rounds BETWEEN 0 AND 3", name="ck_web_search_settings_reflection"),
        CheckConstraint("snapshot_ttl_hours BETWEEN 6 AND 72", name="ck_web_search_settings_ttl_hours"),
        CheckConstraint("max_results BETWEEN 1 AND 10", name="ck_web_search_settings_max_results"),
        CheckConstraint("timeout_seconds BETWEEN 5 AND 30", name="ck_web_search_settings_timeout"),
    )
    id: Mapped[str] = mapped_column(String(32), primary_key=True, default="default", server_default="default")
    revision: Mapped[int] = mapped_column(Integer, default=1, server_default="1")
    ddgs_enabled: Mapped[bool] = mapped_column(Boolean, default=True, server_default="true")
    ddgs_backends: Mapped[list] = mapped_column(JSONB, default=lambda: ["brave", "duckduckgo", "startpage", "yahoo"])
    region: Mapped[str] = mapped_column(String(16), default="auto", server_default="auto")
    safesearch: Mapped[str] = mapped_column(String(16), default="moderate", server_default="moderate")
    arxiv_enabled: Mapped[bool] = mapped_column(Boolean, default=True, server_default="true")
    openalex_enabled: Mapped[bool] = mapped_column(Boolean, default=True, server_default="true")
    github_enabled: Mapped[bool] = mapped_column(Boolean, default=True, server_default="true")
    searxng_enabled: Mapped[bool] = mapped_column(Boolean, default=False, server_default="false")
    tavily_enabled: Mapped[bool] = mapped_column(Boolean, default=False, server_default="false")
    brave_api_enabled: Mapped[bool] = mapped_column(Boolean, default=False, server_default="false")
    provider_priority: Mapped[list] = mapped_column(
        JSONB, default=lambda: ["tavily", "brave_api", "searxng", "ddgs"]
    )
    default_focus: Mapped[str] = mapped_column(String(16), default="general", server_default="general")
    preferred_domains: Mapped[list] = mapped_column(JSONB, default=list)
    blocked_domains: Mapped[list] = mapped_column(JSONB, default=list)
    pdf_read_enabled: Mapped[bool] = mapped_column(Boolean, default=True, server_default="true")
    pdf_max_bytes: Mapped[int] = mapped_column(Integer, default=5242880, server_default="5242880")
    pdf_max_pages: Mapped[int] = mapped_column(Integer, default=40, server_default="40")
    dynamic_fallback_enabled: Mapped[bool] = mapped_column(Boolean, default=True, server_default="true")
    dynamic_fallback_max_pages: Mapped[int] = mapped_column(Integer, default=3, server_default="3")
    plan_confirmation_mode: Mapped[str] = mapped_column(String(16), default="confirm", server_default="confirm")
    allow_business_auto_deep_search: Mapped[bool] = mapped_column(Boolean, default=True, server_default="true")
    max_read_pages: Mapped[int] = mapped_column(Integer, default=12, server_default="12")
    max_reflection_rounds: Mapped[int] = mapped_column(Integer, default=2, server_default="2")
    subagent_fanout_enabled: Mapped[bool] = mapped_column(Boolean, default=True, server_default="true")
    snapshot_ttl_hours: Mapped[int] = mapped_column(Integer, default=24, server_default="24")
    max_results: Mapped[int] = mapped_column(Integer, default=6, server_default="6")
    timeout_seconds: Mapped[int] = mapped_column(Integer, default=15, server_default="15")
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, server_default=text("now()"))


class WebSearchSnapshot(Base):
    """L3 临时网页快照（24h TTL 自动清空正文，绝不污染 L1 材料库）。"""

    __tablename__ = "web_search_snapshots"
    __table_args__ = (
        CheckConstraint("authority_tier IN ('primary', 'secondary', 'community')", name="ck_web_search_snapshots_tier"),
        CheckConstraint("content_kind IN ('html', 'pdf', 'browser')", name="ck_web_search_snapshots_kind"),
        CheckConstraint("status IN ('active', 'promoted', 'expired')", name="ck_web_search_snapshots_status"),
        Index("ix_web_search_snapshots_conv_canonical", "conversation_id", "canonical_url_sha256"),
        Index("ix_web_search_snapshots_status_expires", "status", "expires_at"),
    )
    id: Mapped[str] = mapped_column(String(64), primary_key=True, default=new_id)
    conversation_id: Mapped[str] = mapped_column(
        String(64), ForeignKey("conversations.id", ondelete="CASCADE"), index=True
    )
    root_run_id: Mapped[str | None] = mapped_column(String(64), nullable=True, index=True)
    run_id: Mapped[str | None] = mapped_column(String(64), nullable=True, index=True)
    canonical_url: Mapped[str] = mapped_column(Text)
    canonical_url_sha256: Mapped[str] = mapped_column(String(64))
    url: Mapped[str] = mapped_column(Text)
    title: Mapped[str] = mapped_column(String(500))
    domain: Mapped[str] = mapped_column(String(255))
    authority_tier: Mapped[str] = mapped_column(String(16))
    content_kind: Mapped[str] = mapped_column(String(16))
    excerpt: Mapped[str] = mapped_column(Text, default="", server_default="")
    content_text: Mapped[str] = mapped_column(Text, default="", server_default="")
    char_count: Mapped[int] = mapped_column(Integer, default=0, server_default="0")
    content_sha256: Mapped[str] = mapped_column(String(64))
    status: Mapped[str] = mapped_column(String(16), default="active", server_default="active")
    promoted_source_id: Mapped[str | None] = mapped_column(
        String(64), ForeignKey("sources.id", ondelete="SET NULL"), nullable=True
    )
    promoted_version_id: Mapped[str | None] = mapped_column(
        String(64), ForeignKey("source_versions.id", ondelete="SET NULL"), nullable=True
    )
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, server_default=text("now()"))
    expired_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)


class ComputeAsset(Base):
    __tablename__ = "compute_assets"
    __table_args__ = (
        CheckConstraint("category IN ('dataset','model','package')"),
        CheckConstraint("storage_kind IN ('file','bundle')"),
        CheckConstraint("status IN ('ready','evicted','deleted')"),
        CheckConstraint("byte_size >= 0 AND file_count >= 1"),
        CheckConstraint("origin_type IN ('upload','direct_url','huggingface','modelscope','experiment')", name="ck_compute_assets_origin_type"),
        Index("ix_compute_assets_status_cat_created", "status", "category", text("created_at DESC")),
        Index("ix_compute_assets_sha256", "content_sha256"),
        Index("ix_compute_assets_origin_lookup", "origin_type", "origin_uri", "origin_ref"),
    )
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)
    name: Mapped[str] = mapped_column(Text)
    category: Mapped[str] = mapped_column(Text)
    notes: Mapped[str] = mapped_column(Text, default="")
    tags: Mapped[list] = mapped_column(JSONB, default=list)
    storage_kind: Mapped[str] = mapped_column(Text)
    status: Mapped[str] = mapped_column(Text, default="ready")
    byte_size: Mapped[int] = mapped_column(BigInteger)
    file_count: Mapped[int] = mapped_column(Integer)
    content_sha256: Mapped[str] = mapped_column(String(64))
    storage_relpath: Mapped[str | None] = mapped_column(Text)
    manifest_relpath: Mapped[str | None] = mapped_column(Text)
    origin_type: Mapped[str] = mapped_column(Text)
    origin_uri: Mapped[str | None] = mapped_column(Text)
    origin_ref: Mapped[str | None] = mapped_column(Text)
    allow_patterns: Mapped[list] = mapped_column(JSONB, default=list)
    preview_json: Mapped[dict] = mapped_column(JSONB, default=dict)
    evicted_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    deleted_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))


class AssetUploadSession(Base):
    __tablename__ = "asset_upload_sessions"
    __table_args__ = (
        CheckConstraint("category IN ('dataset','model','package')"),
        CheckConstraint("expected_bytes > 0 AND chunk_size > 0 AND received_bytes BETWEEN 0 AND expected_bytes"),
        CheckConstraint("status IN ('uploading','completing','completed','cancelled','expired')"),
        Index("ix_asset_upload_sessions_status_exp", "status", "expires_at"),
    )
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)
    name: Mapped[str] = mapped_column(Text)
    category: Mapped[str] = mapped_column(Text)
    notes: Mapped[str] = mapped_column(Text, default="")
    tags: Mapped[list] = mapped_column(JSONB, default=list)
    filename: Mapped[str] = mapped_column(Text)
    expected_bytes: Mapped[int] = mapped_column(BigInteger)
    chunk_size: Mapped[int] = mapped_column(Integer)
    received_bytes: Mapped[int] = mapped_column(BigInteger, default=0)
    received_chunks: Mapped[list] = mapped_column(JSONB, default=list)
    temp_relpath: Mapped[str] = mapped_column(Text)
    status: Mapped[str] = mapped_column(Text, default="uploading")
    asset_id: Mapped[str | None] = mapped_column(String(36), ForeignKey("compute_assets.id", ondelete="SET NULL"))
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))


class ExternalDownloadJob(Base):
    __tablename__ = "external_download_jobs"
    __table_args__ = (
        CheckConstraint("target_domain IN ('reading_source','compute_asset')"),
        CheckConstraint("provider IN ('direct_url','huggingface','modelscope')"),
        CheckConstraint("status IN ('awaiting_approval','queued','downloading','verifying','completed','failed','cancelled','rejected')"),
        CheckConstraint("requested_by IN ('user','agent')"),
        CheckConstraint("reserved_bytes >= 0 AND downloaded_bytes >= 0 AND estimated_bytes >= 0"),
        CheckConstraint("asset_category IN ('dataset','model','package')"),
        Index("ix_ext_dl_jobs_status_created", "status", text("created_at DESC")),
        Index("ix_ext_dl_jobs_conv", "conversation_id"),
        Index("uq_ext_dl_jobs_op_id", "operation_id", unique=True, postgresql_where=text("operation_id IS NOT NULL")),
    )
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)
    target_domain: Mapped[str] = mapped_column(Text)
    provider: Mapped[str] = mapped_column(Text)
    asset_category: Mapped[str | None] = mapped_column(Text)
    uri: Mapped[str] = mapped_column(Text)
    display_name: Mapped[str] = mapped_column(Text)
    revision: Mapped[str | None] = mapped_column(Text)
    allow_patterns: Mapped[list] = mapped_column(JSONB, default=list)
    notes: Mapped[str] = mapped_column(Text, default="")
    operation_id: Mapped[str | None] = mapped_column(String(128))
    requested_by: Mapped[str] = mapped_column(Text)
    conversation_id: Mapped[str | None] = mapped_column(String(36))
    research_task_id: Mapped[str | None] = mapped_column(String(36))
    status: Mapped[str] = mapped_column(Text)
    preflight_json: Mapped[dict] = mapped_column(JSONB, default=dict)
    estimated_bytes: Mapped[int | None] = mapped_column(BigInteger)
    reserved_bytes: Mapped[int] = mapped_column(BigInteger, default=0)
    downloaded_bytes: Mapped[int] = mapped_column(BigInteger, default=0)
    generation: Mapped[int] = mapped_column(Integer, default=1)
    result_source_id: Mapped[str | None] = mapped_column(String(36))
    result_asset_id: Mapped[str | None] = mapped_column(String(36))
    redownload_asset_id: Mapped[str | None] = mapped_column(String(36))
    error_code: Mapped[str | None] = mapped_column(Text)
    error_message: Mapped[str | None] = mapped_column(Text)
    rejection_reason: Mapped[str | None] = mapped_column(Text)
    digest_changed: Mapped[bool] = mapped_column(Boolean, default=False)


class ExternalDownloadSettings(Base):
    __tablename__ = "external_download_settings"
    __table_args__ = (
        CheckConstraint("id = 1"),
        CheckConstraint("auto_approve_max_bytes >= 0 AND vault_quota_bytes >= 104857600 AND revision >= 1"),
    )
    id: Mapped[int] = mapped_column(Integer, primary_key=True, default=1)
    allowed_domains: Mapped[list] = mapped_column(JSONB)
    hf_mirror_url: Mapped[str | None] = mapped_column(Text)
    auto_approve_max_bytes: Mapped[int] = mapped_column(BigInteger, default=0)
    vault_quota_bytes: Mapped[int] = mapped_column(BigInteger, default=53687091200)
    revision: Mapped[int] = mapped_column(Integer, default=1)


class ResearchExperimentAssetRef(Base):
    __tablename__ = "research_experiment_asset_refs"
    __table_args__ = (
        CheckConstraint("alias ~ '^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$'"),
        CheckConstraint("visibility IN ('shared','verifier_only')"),
        UniqueConstraint("series_id", "alias", name="uq_exp_asset_refs_series_alias"),
        Index("ix_exp_asset_refs_series_id", "series_id"),
        Index("ix_exp_asset_refs_asset_id", "asset_id"),
    )
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    series_id: Mapped[str] = mapped_column(
        ForeignKey("research_experiment_series.id", ondelete="CASCADE")
    )
    asset_id: Mapped[str] = mapped_column(String(36))
    alias: Mapped[str] = mapped_column(String(64))
    visibility: Mapped[str] = mapped_column(String(16))
    asset_name_snapshot: Mapped[str] = mapped_column(String(200))
    asset_category: Mapped[str] = mapped_column(String(16))
    storage_kind: Mapped[str] = mapped_column(String(16))
    asset_sha256: Mapped[str] = mapped_column(String(64))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)


class CodingBridge(Base):
    __tablename__ = "coding_bridges"
    __table_args__ = (
        CheckConstraint(
            "status IN ('pairing','online','offline','revoked')", name="ck_coding_bridges_status"
        ),
        CheckConstraint(
            "default_agent IN ('antigravity','codex')", name="ck_coding_bridges_default_agent"
        ),
        CheckConstraint(
            "default_timeout_seconds BETWEEN 60 AND 3600",
            name="ck_coding_bridges_default_timeout_seconds",
        ),
        CheckConstraint(
            "max_auto_clarify_rounds BETWEEN 3 AND 20",
            name="ck_coding_bridges_max_auto_clarify_rounds",
        ),
        CheckConstraint(
            "max_concurrent_acp BETWEEN 1 AND 3", name="ck_coding_bridges_max_concurrent_acp"
        ),
        CheckConstraint("revision >= 1", name="ck_coding_bridges_revision"),
        Index(
            "uq_coding_bridges_single_active",
            text("(1)"),
            unique=True,
            postgresql_where=text("status IN ('pairing','online','offline')"),
        ),
    )
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    label: Mapped[str] = mapped_column(String(100))
    status: Mapped[str] = mapped_column(String(24), server_default="pairing", default="pairing")
    token_hash: Mapped[str] = mapped_column(String(64), unique=True)
    token_prefix: Mapped[str] = mapped_column(String(16))
    default_agent: Mapped[str] = mapped_column(
        String(32), server_default="antigravity", default="antigravity"
    )
    default_timeout_seconds: Mapped[int] = mapped_column(Integer, server_default="900", default=900)
    max_auto_clarify_rounds: Mapped[int] = mapped_column(Integer, server_default="10", default=10)
    max_concurrent_acp: Mapped[int] = mapped_column(Integer, server_default="1", default=1)
    host_name: Mapped[str | None] = mapped_column(String(128))
    workspace_root_hint: Mapped[str | None] = mapped_column(String(512))
    capabilities: Mapped[dict] = mapped_column(
        JSONB(none_as_null=True), server_default="{}", default=dict
    )
    active_connection_id: Mapped[str | None] = mapped_column(String(36))
    revision: Mapped[int] = mapped_column(Integer, server_default="1", default=1)
    last_seen_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    revoked_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)


class CodingDelegation(Base):
    __tablename__ = "coding_delegations"
    brief_digest: Mapped[str | None] = mapped_column(String(64), deferred=True)
    ancestor_digest: Mapped[str | None] = mapped_column(String(64), deferred=True)
    __table_args__ = (
        CheckConstraint(
            "repo_role IN ('verifier','candidate')", name="ck_coding_delegations_repo_role"
        ),
        CheckConstraint(
            "agent_kind IN ('antigravity','codex')", name="ck_coding_delegations_agent_kind"
        ),
        CheckConstraint(
            "origin IN ('manual','agent_proposed','auto_loop','autopilot')",
            name="ck_coding_delegations_origin",
        ),
        CheckConstraint(
            "base_commit_sha ~ '^[0-9a-f]{40}$'", name="ck_coding_delegations_base_commit_sha"
        ),
        CheckConstraint(
            "result_commit_sha ~ '^[0-9a-f]{40}$'", name="ck_coding_delegations_result_commit_sha"
        ),
        CheckConstraint(
            "char_length(result_summary) <= 1000", name="ck_coding_delegations_result_summary"
        ),
        CheckConstraint(
            "preflight_status IN ('passed','rejected')",
            name="ck_coding_delegations_preflight_status",
        ),
        CheckConstraint("char_length(goal) BETWEEN 1 AND 6000", name="ck_coding_delegations_goal"),
        CheckConstraint(
            "timeout_seconds BETWEEN 60 AND 3600", name="ck_coding_delegations_timeout_seconds"
        ),
        CheckConstraint(
            "max_auto_clarify_rounds BETWEEN 3 AND 20",
            name="ck_coding_delegations_max_auto_clarify_rounds",
        ),
        CheckConstraint(
            "used_auto_clarify_rounds >= 0", name="ck_coding_delegations_used_auto_clarify_rounds"
        ),
        CheckConstraint(
            "status IN ('awaiting_approval','preparing','running','awaiting_user_clarification','awaiting_permission','collecting','completed','discarded','cancelled','failed','timed_out','interrupted')",
            name="ck_coding_delegations_status",
        ),
        Index(
            "uq_coding_delegations_active_per_series",
            "series_id",
            unique=True,
            postgresql_where=text(
                "status IN ('preparing','running','awaiting_user_clarification','awaiting_permission','collecting')"
            ),
        ),
        Index("ix_coding_delegations_series_created", "series_id", text("created_at DESC")),
        Index("ix_coding_delegations_branch_status", "branch_id", "status"),
        Index("ix_coding_delegations_task_status", "task_id", "status"),
    )
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    task_id: Mapped[str] = mapped_column(String(36))
    branch_id: Mapped[str] = mapped_column(String(36), ForeignKey("research_branches.id"))
    series_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("research_experiment_series.id", ondelete="CASCADE")
    )
    bridge_id: Mapped[str | None] = mapped_column(
        String(36), ForeignKey("coding_bridges.id", ondelete="SET NULL")
    )
    repo_role: Mapped[str] = mapped_column(String(16))
    agent_kind: Mapped[str] = mapped_column(String(32))
    agent_model: Mapped[str | None] = mapped_column(String(128))
    origin: Mapped[str] = mapped_column(String(16), server_default="manual", default="manual")
    propose_run_id: Mapped[str | None] = mapped_column(String(36))
    source_revision_id: Mapped[str] = mapped_column(String(36))
    source_control_version: Mapped[int] = mapped_column(Integer)
    parent_experiment_id: Mapped[str | None] = mapped_column(String(36))
    base_commit_sha: Mapped[str | None] = mapped_column(String(40))
    result_commit_sha: Mapped[str | None] = mapped_column(String(40))
    result_summary: Mapped[str | None] = mapped_column(Text)
    result_files_manifest: Mapped[list] = mapped_column(JSONB, server_default="[]", default=list)
    preflight_status: Mapped[str | None] = mapped_column(String(16))
    preflight_error: Mapped[str | None] = mapped_column(Text)
    applied_experiment_id: Mapped[str | None] = mapped_column(String(36))
    goal: Mapped[str] = mapped_column(Text)
    timeout_seconds: Mapped[int] = mapped_column(Integer, server_default="900", default=900)
    max_auto_clarify_rounds: Mapped[int] = mapped_column(Integer, server_default="10", default=10)
    used_auto_clarify_rounds: Mapped[int] = mapped_column(Integer, server_default="0", default=0)
    status: Mapped[str] = mapped_column(String(32))
    acp_session_id: Mapped[str | None] = mapped_column(String(128))
    workspace_path_hint: Mapped[str | None] = mapped_column(String(512))
    pending_permission: Mapped[dict | None] = mapped_column(JSONB(none_as_null=True))
    stop_reason: Mapped[str | None] = mapped_column(Text)
    started_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    finished_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)


class CodingClarification(Base):
    __tablename__ = "coding_clarifications"
    __table_args__ = (
        CheckConstraint("round_no >= 1", name="ck_coding_clarifications_round_no"),
        CheckConstraint(
            "char_length(question) BETWEEN 1 AND 4000", name="ck_coding_clarifications_question"
        ),
        CheckConstraint(
            "char_length(context_hint) <= 2000", name="ck_coding_clarifications_context_hint"
        ),
        CheckConstraint("char_length(answer) <= 8000", name="ck_coding_clarifications_answer"),
        CheckConstraint(
            "routing IN ('auto_attempted','escalated_policy','escalated_uncertain','escalated_limit','user_override')",
            name="ck_coding_clarifications_routing",
        ),
        CheckConstraint(
            "status IN ('pending_auto','awaiting_user','answered','cancelled')",
            name="ck_coding_clarifications_status",
        ),
        CheckConstraint(
            "responder IN ('research_agent','user')", name="ck_coding_clarifications_responder"
        ),
        UniqueConstraint(
            "delegation_id", "round_no", name="uq_coding_clarifications_delegation_round"
        ),
        Index(
            "uq_coding_clarifications_active_one",
            "delegation_id",
            unique=True,
            postgresql_where=text("status IN ('pending_auto','awaiting_user')"),
        ),
    )
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    delegation_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("coding_delegations.id", ondelete="CASCADE")
    )
    round_no: Mapped[int] = mapped_column(Integer)
    question: Mapped[str] = mapped_column(Text)
    context_hint: Mapped[str | None] = mapped_column(Text)
    routing: Mapped[str] = mapped_column(String(24))
    status: Mapped[str] = mapped_column(String(24))
    responder: Mapped[str | None] = mapped_column(String(16))
    answer: Mapped[str | None] = mapped_column(Text)
    answer_evidence: Mapped[list] = mapped_column(JSONB, server_default="[]", default=list)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)
    answered_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))


class ExternalMcpSettings(Base):
    __tablename__ = "external_mcp_settings"
    __table_args__ = (
        CheckConstraint("id = 'default'", name="ck_ext_settings_id"),
        CheckConstraint("default_read_rpm BETWEEN 10 AND 600", name="ck_ext_settings_default_read_rpm"),
        CheckConstraint("default_write_rpm BETWEEN 1 AND 120", name="ck_ext_settings_default_write_rpm"),
        CheckConstraint("audit_retention_days BETWEEN 1 AND 365", name="ck_ext_settings_audit_retention_days"),
        CheckConstraint("audit_max_entries BETWEEN 100 AND 5000", name="ck_ext_settings_audit_max_entries"),
        CheckConstraint("revision >= 1", name="ck_ext_settings_revision"),
    )
    id: Mapped[str] = mapped_column(String(32), primary_key=True, server_default=text("'default'"))
    enabled: Mapped[bool] = mapped_column(Boolean, server_default=text("false"))
    default_read_rpm: Mapped[int] = mapped_column(Integer, server_default=text("60"))
    default_write_rpm: Mapped[int] = mapped_column(Integer, server_default=text("15"))
    audit_retention_days: Mapped[int] = mapped_column(Integer, server_default=text("30"))
    audit_max_entries: Mapped[int] = mapped_column(Integer, server_default=text("500"))
    revision: Mapped[int] = mapped_column(Integer, server_default=text("1"))
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=text("now()"))


class ExternalMcpClient(Base):
    __tablename__ = "external_mcp_clients"
    __table_args__ = (
        CheckConstraint("char_length(btrim(name)) BETWEEN 1 AND 32", name="ck_ext_client_name"),
        CheckConstraint("status IN ('active','paused','revoked')", name="ck_ext_client_status"),
        CheckConstraint("read_rpm_override BETWEEN 10 AND 600", name="ck_ext_client_read_rpm_override"),
        CheckConstraint("write_rpm_override BETWEEN 1 AND 120", name="ck_ext_client_write_rpm_override"),
        CheckConstraint("total_calls >= 0", name="ck_ext_client_total_calls"),
        CheckConstraint("blocked_calls >= 0", name="ck_ext_client_blocked_calls"),
        CheckConstraint("revision >= 1", name="ck_ext_client_revision"),
        Index("uq_ext_mcp_clients_active_name", text("lower(btrim(name))"), unique=True, postgresql_where=text("status IN ('active','paused')")),
        Index("ix_ext_mcp_clients_status_created", "status", text("created_at DESC")),
    )
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    name: Mapped[str] = mapped_column(String(32))
    status: Mapped[str] = mapped_column(String(16), server_default=text("'active'"))
    token_hash: Mapped[str] = mapped_column(String(64), unique=True)
    token_prefix: Mapped[str] = mapped_column(String(16))
    allow_draft_write: Mapped[bool] = mapped_column(Boolean, server_default=text("false"))
    allow_experiment_submit: Mapped[bool] = mapped_column(Boolean, server_default=text("false"))
    require_experiment_approval: Mapped[bool] = mapped_column(Boolean, server_default=text("false"))
    read_rpm_override: Mapped[int | None] = mapped_column(Integer)
    write_rpm_override: Mapped[int | None] = mapped_column(Integer)
    total_calls: Mapped[int] = mapped_column(Integer, server_default=text("0"))
    blocked_calls: Mapped[int] = mapped_column(Integer, server_default=text("0"))
    last_used_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    revoked_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    revision: Mapped[int] = mapped_column(Integer, server_default=text("1"))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=text("now()"))
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=text("now()"))


class ExternalMcpAuditLog(Base):
    __tablename__ = "external_mcp_audit_logs"
    __table_args__ = (
        CheckConstraint("mode IN ('delegation','desktop')", name="ck_ext_auditlog_mode"),
        CheckConstraint("outcome IN ('ok','blocked','error')", name="ck_ext_auditlog_outcome"),
        CheckConstraint("duration_ms >= 0", name="ck_ext_auditlog_duration_ms"),
        Index("ix_ext_mcp_audit_created", text("created_at DESC"), text("id DESC")),
        Index("ix_ext_mcp_audit_client_created", "client_id", text("created_at DESC")),
        Index("ix_ext_mcp_audit_outcome_created", "outcome", text("created_at DESC")),
    )
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    mode: Mapped[str] = mapped_column(String(16))
    client_id: Mapped[str | None] = mapped_column(String(36))
    client_label: Mapped[str] = mapped_column(String(64))
    delegation_id: Mapped[str | None] = mapped_column(String(36))
    tool_name: Mapped[str] = mapped_column(String(64))
    target_summary: Mapped[str] = mapped_column(String(200), server_default=text("''"))
    outcome: Mapped[str] = mapped_column(String(16))
    reason_code: Mapped[str | None] = mapped_column(String(64))
    duration_ms: Mapped[int] = mapped_column(Integer, server_default=text("0"))
    request_id: Mapped[str] = mapped_column(String(32), server_default=text("''"))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=text("now()"))


class ResearchExecutionSettings(Base):
    __tablename__ = "research_execution_settings"
    __table_args__ = (
        CheckConstraint("id = 'default'", name="ck_research_execution_settings_id"),
        CheckConstraint(
            "checkpoint_profile IN ('standard','extended','off')",
            name="ck_research_execution_settings_checkpoint_profile",
        ),
        CheckConstraint(
            "max_eval_rejections BETWEEN 1 AND 3",
            name="ck_research_execution_settings_max_eval_rejections",
        ),
        CheckConstraint(
            "default_external_agent IN ('codex','antigravity')",
            name="ck_research_execution_settings_default_external_agent",
        ),
        CheckConstraint("revision >=1", name="ck_research_execution_settings_revision"),
    )
    id: Mapped[str] = mapped_column(String(32), primary_key=True, default="default")
    checkpoint_profile: Mapped[str] = mapped_column(String(16), server_default="standard")
    max_eval_rejections: Mapped[int] = mapped_column(Integer, server_default="2")
    default_auto_external_coding: Mapped[bool] = mapped_column(Boolean, server_default="false")
    default_external_agent: Mapped[str] = mapped_column(String(32), server_default="codex")
    verifier_precheck_enabled: Mapped[bool] = mapped_column(Boolean, server_default="true")
    revision: Mapped[int] = mapped_column(Integer, server_default="1")
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=text("now()")
    )


class ResearchAutopilotSession(Base):
    __tablename__ = "research_autopilot_sessions"
    __table_args__ = (
        CheckConstraint("mode IN ('step','autopilot')", name="ck_research_autopilot_sessions_mode"),
        CheckConstraint(
            "status IN ('running','waiting_async','evaluating','checkpoint_paused','blocked_user','interrupted','completed','stopped')",
            name="ck_research_autopilot_sessions_status",
        ),
        CheckConstraint(
            "checkpoint_profile IN ('standard','extended','off')",
            name="ck_research_autopilot_sessions_checkpoint_profile",
        ),
        CheckConstraint(
            "external_agent IN ('codex','antigravity')",
            name="ck_research_autopilot_sessions_external_agent",
        ),
        CheckConstraint("segment_index >=0", name="ck_research_autopilot_sessions_segment_index"),
        CheckConstraint(
            "total_model_steps >=0", name="ck_research_autopilot_sessions_total_model_steps"
        ),
        CheckConstraint(
            "steps_since_checkpoint >=0",
            name="ck_research_autopilot_sessions_steps_since_checkpoint",
        ),
        CheckConstraint(
            "segment_exp_runs >=0", name="ck_research_autopilot_sessions_segment_exp_runs"
        ),
        CheckConstraint(
            "eval_rejection_count >=0", name="ck_research_autopilot_sessions_eval_rejection_count"
        ),
        CheckConstraint("revision >=1", name="ck_research_autopilot_sessions_revision"),
        Index(
            "uq_research_autopilot_active_branch",
            "branch_id",
            unique=True,
            postgresql_where=text(
                "status IN ('running','waiting_async','evaluating','checkpoint_paused','blocked_user','interrupted')"
            ),
        ),
        Index("ix_research_autopilot_branch_created", "branch_id", text("created_at DESC")),
        Index(
            "ix_research_autopilot_current_run",
            "current_run_id",
            postgresql_where=text("current_run_id IS NOT NULL"),
        ),
        Index(
            "ix_research_autopilot_waiting_async",
            "branch_id",
            postgresql_where=text("status = 'waiting_async'"),
        ),
    )
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    task_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("research_tasks.id", ondelete="CASCADE")
    )
    branch_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("research_branches.id", ondelete="CASCADE")
    )
    conversation_id: Mapped[str | None] = mapped_column(
        String(36), ForeignKey("conversations.id", ondelete="SET NULL")
    )
    mode: Mapped[str] = mapped_column(String(16), server_default="autopilot")
    status: Mapped[str] = mapped_column(String(24), server_default="running")
    grant_id: Mapped[str] = mapped_column(String(36), default=new_id)
    checkpoint_profile: Mapped[str] = mapped_column(String(16), server_default="standard")
    auto_external_coding: Mapped[bool] = mapped_column(Boolean, server_default="false")
    external_agent: Mapped[str] = mapped_column(String(32), server_default="codex")
    segment_index: Mapped[int] = mapped_column(Integer, server_default="0")
    total_model_steps: Mapped[int] = mapped_column(Integer, server_default="0")
    steps_since_checkpoint: Mapped[int] = mapped_column(Integer, server_default="0")
    segment_exp_runs: Mapped[int] = mapped_column(Integer, server_default="0")
    eval_rejection_count: Mapped[int] = mapped_column(Integer, server_default="0")
    current_run_id: Mapped[str | None] = mapped_column(String(36))
    waiting_async_refs: Mapped[list] = mapped_column(JSONB, server_default="[]")
    pending_decisions: Mapped[list] = mapped_column(JSONB, server_default="[]")
    async_ledger: Mapped[list] = mapped_column(JSONB, server_default="[]")
    stuck_state: Mapped[dict] = mapped_column(JSONB, server_default="{}")
    stop_reason: Mapped[str | None] = mapped_column(Text)
    revision: Mapped[int] = mapped_column(Integer, server_default="1")
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=text("now()")
    )
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=text("now()")
    )
    ended_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))


class ResearchEvaluationRun(Base):
    __tablename__ = "research_evaluation_runs"
    __table_args__ = (
        CheckConstraint("plan_version >=0", name="ck_research_evaluation_runs_plan_version"),
        CheckConstraint("round_no >=1", name="ck_research_evaluation_runs_round_no"),
        CheckConstraint(
            "status IN ('running','passed','rejected','interrupted','failed')",
            name="ck_research_evaluation_runs_status",
        ),
        Index("ix_research_eval_branch_created", "branch_id", text("created_at DESC")),
        Index(
            "ix_research_eval_delivery",
            "delivery_id",
            postgresql_where=text("delivery_id IS NOT NULL"),
        ),
    )
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    task_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("research_tasks.id", ondelete="CASCADE")
    )
    branch_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("research_branches.id", ondelete="CASCADE")
    )
    autopilot_session_id: Mapped[str | None] = mapped_column(
        String(36), ForeignKey("research_autopilot_sessions.id", ondelete="SET NULL")
    )
    delivery_id: Mapped[str | None] = mapped_column(String(36))
    parent_run_id: Mapped[str] = mapped_column(String(36))
    evaluator_run_id: Mapped[str | None] = mapped_column(String(36))
    source_revision_id: Mapped[str] = mapped_column(String(36))
    plan_version: Mapped[int] = mapped_column(Integer, server_default="0")
    round_no: Mapped[int] = mapped_column(Integer, server_default="1")
    status: Mapped[str] = mapped_column(String(24), server_default="running")
    verdict_json: Mapped[dict] = mapped_column(JSONB, server_default="{}")
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=text("now()")
    )
    completed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
