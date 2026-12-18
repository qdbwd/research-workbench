"""L2 聊天附件与跨分支消息引用。降级丢弃新增域，不改历史消息。"""

import sqlalchemy as sa
from alembic import op

revision = "0076"
down_revision = "0075"
branch_labels = None
depends_on = None


def upgrade():
    op.create_table(
        "chat_attachments",
        sa.Column("id", sa.String(length=36), nullable=False, primary_key=True),
        sa.Column(
            "conversation_id",
            sa.String(length=36),
            sa.ForeignKey("conversations.id", ondelete="RESTRICT"),
            nullable=False,
        ),
        sa.Column("kind", sa.String(length=16), nullable=False, server_default="image"),
        sa.Column("storage_key", sa.String(length=256), nullable=False),
        sa.Column("sha256", sa.String(length=64), nullable=False),
        sa.Column("mime_type", sa.String(length=64), nullable=False),
        sa.Column("filename", sa.String(length=255), nullable=False),
        sa.Column("bytes_size", sa.Integer(), nullable=False),
        sa.Column("width", sa.Integer(), nullable=True),
        sa.Column("height", sa.Integer(), nullable=True),
        sa.Column("status", sa.String(length=16), nullable=False, server_default="staged"),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.CheckConstraint(
            "bytes_size > 0 AND bytes_size <= 10485760", name="ck_chat_attachments_bytes"
        ),
        sa.CheckConstraint(
            "kind != 'image' OR (width IS NOT NULL AND height IS NOT NULL AND width > 0 AND height > 0)",
            name="ck_chat_attachments_image_dims",
        ),
        sa.CheckConstraint("kind IN ('image', 'document')", name="ck_chat_attachments_kind"),
        sa.CheckConstraint("status IN ('staged', 'attached')", name="ck_chat_attachments_status"),
    )
    op.create_index(
        "ix_chat_attachments_conv_status", "chat_attachments", ["conversation_id", "status"]
    )
    op.create_index(
        "ix_chat_attachments_staged_created", "chat_attachments", ["status", "created_at"]
    )
    op.create_index("ix_chat_attachments_storage_key", "chat_attachments", ["storage_key"])
    op.create_table(
        "chat_message_attachments",
        sa.Column(
            "message_id",
            sa.String(length=36),
            sa.ForeignKey("chat_messages.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column(
            "attachment_id",
            sa.String(length=36),
            sa.ForeignKey("chat_attachments.id", ondelete="RESTRICT"),
            nullable=False,
        ),
        sa.Column(
            "conversation_id",
            sa.String(length=36),
            sa.ForeignKey("conversations.id", ondelete="RESTRICT"),
            nullable=False,
        ),
        sa.Column("position", sa.Integer(), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.CheckConstraint("position >= 0 AND position < 5", name="ck_chat_msg_att_position"),
        sa.PrimaryKeyConstraint("message_id", "attachment_id", name="pk_chat_message_attachments"),
        sa.UniqueConstraint("message_id", "position", name="uq_chat_msg_att_position"),
    )
    op.create_index("ix_chat_msg_att_attachment_id", "chat_message_attachments", ["attachment_id"])
    op.create_index("ix_chat_msg_att_conv_id", "chat_message_attachments", ["conversation_id"])


def downgrade():
    op.drop_table("chat_message_attachments")
    op.drop_table("chat_attachments")
