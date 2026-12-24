"""受现有同源与 Cookie 保护的管理命令，另挂独立 Git 与 WS 协议。"""

from fastapi import APIRouter, Request, Response
from sqlalchemy import select

from knowledgeops_agent.app.dependencies import svc
from knowledgeops_agent.coding_bridge import (
    clarification,
    git_http,
    service,
    socket,
)
from knowledgeops_agent.coding_bridge import (
    contracts as api,
)
from knowledgeops_agent.coding_bridge.state import D
from knowledgeops_agent.research.experiment_views import series_for

router = APIRouter()
B = "/api/coding-bridge"
T = "/api/research-tasks/{task_id}"
S = T + "/experiment-series/{series_id}/coding-delegations"
D_PATH = T + "/coding-delegations/{delegation_id}"

router.websocket(B + "/ws")(socket.serve)
router.api_route(
    B + "/git/{series_id}/{role}/{git_path:path}",
    methods=["GET"],
    response_model=api.GitResponse,
    response_class=Response,
    responses={
        200: {
            "content": {
                "application/octet-stream": {"schema": {"type": "string", "format": "binary"}}
            }
        }
    },
)(git_http.git_http)
router.api_route(
    B + "/git/{series_id}/{role}/{git_path:path}",
    methods=["POST"],
    response_model=api.GitResponse,
    response_class=Response,
    responses={
        200: {
            "content": {
                "application/octet-stream": {"schema": {"type": "string", "format": "binary"}}
            }
        }
    },
)(git_http.git_http)


@router.get("/api/system/status", response_model=api.SystemStatusResponse)
def system_status(request: Request):
    return dict(coding_bridge=service.status(svc(request)))


@router.get(B, response_model=api.CodingBridgeStatusResponse)
def status(request: Request):
    return service.status(svc(request))


@router.post(B + "/pair", response_model=api.PairCodingBridgeResponse)
def pair(request: Request, body: api.PairCodingBridgeRequest, response: Response):
    response.headers["Cache-Control"] = "no-store"
    return service.manage(svc(request), "pair", body)


@router.patch(B + "/settings", response_model=api.CodingBridgeView)
def settings(request: Request, body: api.UpdateCodingBridgeSettingsRequest):
    return service.manage(svc(request), "settings", body)


@router.post(B + "/revoke", response_model=api.CodingBridgeStatusResponse)
def revoke(request: Request, body: api.RevokeCodingBridgeRequest):
    return service.manage(svc(request), "revoke", body)


@router.get(S, response_model=api.CodingDelegationListResponse)
def delegations(task_id: str, series_id: str, request: Request):
    services = svc(request)
    service.enabled(services)
    with services.sessions() as s:
        series_for(s, task_id, series_id)
        return dict(
            items=list(
                s.scalars(
                    select(D)
                    .where(D.task_id == task_id, D.series_id == series_id)
                    .order_by(D.created_at.desc())
                )
            )
        )


@router.get(D_PATH, response_model=api.CodingDelegationDetailResponse)
def detail(task_id: str, delegation_id: str, request: Request):
    services = svc(request)
    service.enabled(services)
    with services.sessions() as s:
        return service.detail(s, service.get(s, task_id, delegation_id))


@router.post(S, response_model=api.CodingDelegationDetailResponse)
def create(task_id: str, series_id: str, request: Request, body: api.CreateCodingDelegationRequest):
    return service.create(svc(request), task_id, series_id, body)


@router.post(D_PATH + "/action", response_model=api.CodingDelegationActionResponse)
def action(
    task_id: str, delegation_id: str, request: Request, body: api.CodingDelegationActionRequest
):
    return service.action(svc(request), task_id, delegation_id, body)


@router.post(
    D_PATH + "/clarifications/{clarification_id}/answer", response_model=api.CodingClarificationView
)
def answer(
    task_id: str,
    delegation_id: str,
    clarification_id: str,
    request: Request,
    body: api.AnswerClarificationRequest,
):
    return clarification.answer(svc(request), task_id, delegation_id, clarification_id, body)


@router.post(D_PATH + "/permission", response_model=api.CodingDelegationView)
def permission(
    task_id: str, delegation_id: str, request: Request, body: api.ResolvePermissionRequest
):
    return service.permission(svc(request), task_id, delegation_id, body)
