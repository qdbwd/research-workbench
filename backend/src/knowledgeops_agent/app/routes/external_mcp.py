"""管理员管理面。所有写请求共用控制锁和脱敏幂等回执。"""

import hashlib
import json
import secrets
from datetime import timedelta
from typing import Literal

from fastapi import APIRouter, Query, Request, Response
from sqlalchemy import delete, func, select

from knowledgeops_agent.app.conversations import fingerprint
from knowledgeops_agent.app.dependencies import svc
from knowledgeops_agent.app.runs.control import lock_control
from knowledgeops_agent.core.pagination import page_rows
from knowledgeops_agent.external_mcp import contracts as dt
from knowledgeops_agent.external_mcp.service import Client, Log, prune, settings
from knowledgeops_agent.persistence.models import utcnow
from knowledgeops_agent.research.service import ResearchConflict, _read_receipt, _save_receipt

router = APIRouter(prefix="/api/external-mcp")


def origin(request):
    return ("https://" if request.state.https else "http://") + request.headers["host"]


def snippets(url, token):
    endpoint = url + "/api/workbench-mcp"
    auth = "Bearer " + token

    def config(**values):
        return json.dumps({"mcpServers": {"research-workbench": values}}, indent=2)

    return dict(
        agy_cli=f'agy mcp add --header "Authorization: {auth}" research-workbench "{endpoint}"',
        codex_cli=f'$env:RW_MCP_TOKEN="{token}"\ncodex mcp add research-workbench --url "{endpoint}" --bearer-token-env-var RW_MCP_TOKEN',
        mcp_config_json=config(serverUrl=endpoint, headers={"Authorization": auth}),
        bridge_stdio_json=config(
            command="rw-bridge", args=["mcp", "--url", url], env={"RW_MCP_TOKEN": token}
        ),
    )


@router.get("/overview", response_model=dt.ExternalMcpOverviewResponse)
def overview(request: Request):
    app = svc(request)
    with app.sessions.begin() as s:
        cfg = settings(s)
        rows = s.scalars(
            select(Client).where(Client.status != "revoked").order_by(Client.created_at.desc())
        ).all()
        total, blocked, active = s.execute(
            select(
                func.count(),
                func.count().filter(Log.outcome != "ok"),
                func.count(func.distinct(Log.client_id)),
            ).where(Log.created_at >= utcnow() - timedelta(days=1))
        ).one()
        return dt.ExternalMcpOverviewResponse(
            feature_enabled=app.settings.external_mcp_enabled,
            settings=cfg,
            clients=rows,
            endpoint_url=origin(request) + "/api/workbench-mcp",
            stats_24h=dt.Stats(total_calls=total, blocked_calls=blocked, active_clients=active),
        )


def write(request, cmd, action, client_id=None):
    key = "ext_mcp:" + fingerprint([action, client_id, cmd.operation_id])
    digest = fingerprint(cmd.model_dump())
    with svc(request).sessions.begin() as s:
        lock_control(s)
        prior = _read_receipt(s, key, digest)
        if prior is not None:
            if action == "issue":
                raise ResearchConflict(
                    "token_already_issued", "凭证仅显示一次。如已遗失，请撤销后重新签发。"
                )
            return prior
        fields = cmd.model_dump(exclude_unset=True, exclude={"operation_id", "expected_revision"})
        if action == "clear":
            return _save_receipt(
                s, key, digest, dict(deleted_count=s.execute(delete(Log)).rowcount)
            )
        if action == "issue":
            if (
                s.scalar(select(func.count()).select_from(Client).where(Client.status != "revoked"))
                >= 20
            ):
                raise ResearchConflict("client_limit", "最多可保留 20 个未撤销客户端。")
            token = "rwm_" + secrets.token_hex(32)
            row = Client(
                **fields,
                token_prefix=token[:12],
                token_hash=hashlib.sha256(token.encode()).hexdigest(),
            )
            s.add(row)
        else:
            row = settings(s) if action == "settings" else s.get(Client, client_id)
            if not row or getattr(row, "status", None) == "revoked":
                raise ResearchConflict("inactive", "客户端不存在或已撤销。")
            if cmd.expected_revision != row.revision:
                raise ResearchConflict("revision_conflict", "配置已更新，请刷新。")
            if action == "revoke":
                if cmd.confirm_name != row.name:
                    raise ResearchConflict("name_mismatch", "请核对客户端名称。")
                fields = dict(status="revoked", revoked_at=utcnow())
            for name, value in fields.items():
                setattr(row, name, value)
            row.updated_at = utcnow()
            row.revision += 1
        s.flush()
        if action == "settings":
            prune(s, row)
        view = dt.ExternalMcpSettingsView if action == "settings" else dt.ExternalMcpClientView
        data = view.model_validate(row).model_dump(mode="json")
        _save_receipt(s, key, digest, data)
        if action == "issue":
            return dict(client=data, access_token=token, snippets=snippets(origin(request), token))
        return data


@router.patch("/settings", response_model=dt.ExternalMcpSettingsView)
def configure(request: Request, body: dt.ExternalMcpSettingsUpdate):
    return write(request, body, "settings")


@router.post("/clients", response_model=dt.ExternalMcpClientCreatedResponse)
def issue(request: Request, response: Response, body: dt.ExternalMcpClientCreate):
    response.headers["Cache-Control"] = "no-store"
    return write(request, body, "issue")


@router.patch("/clients/{client_id}", response_model=dt.ExternalMcpClientView)
def change(request: Request, client_id: str, body: dt.ExternalMcpClientUpdate):
    return write(request, body, "change", client_id)


@router.post("/clients/{client_id}/revoke", response_model=dt.ExternalMcpClientView)
def revoke(request: Request, client_id: str, body: dt.ExternalMcpRevokeRequest):
    return write(request, body, "revoke", client_id)


@router.get("/audit", response_model=dt.ExternalMcpAuditPageResponse)
def audit(
    request: Request,
    client_id: str | None = None,
    mode: Literal["desktop", "delegation"] | None = None,
    only_abnormal: bool = False,
    cursor: str | None = None,
    limit: int = Query(30, ge=1, le=100),
):
    query = select(Log)
    if client_id:
        query = query.where(Log.client_id == client_id)
    if mode:
        query = query.where(Log.mode == mode)
    if only_abnormal:
        query = query.where(Log.outcome != "ok")
    with svc(request).sessions() as s:
        rows, after = page_rows(s, query, Log, cursor=cursor, limit=limit)
        return dt.ExternalMcpAuditPageResponse(items=rows, next_cursor=after)


@router.post("/audit/clear", response_model=dt.ExternalMcpAuditClearedResponse)
def clear(request: Request, body: dt.ExternalMcpAuditClearRequest):
    return write(request, body, "clear")
