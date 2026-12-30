"""资产删除预览、明确确认与持久进度；不在HTTP请求中执行文件回收。"""

from typing import Literal

from fastapi import APIRouter, HTTPException, Query, Request
from pydantic import BaseModel, ConfigDict, Field

from knowledgeops_agent.app.dependencies import svc
from knowledgeops_agent.app.lifecycle.asset_cleanup import public_job
from knowledgeops_agent.assets import contracts as api

router = APIRouter()
AssetKind = Literal["source", "delivery", "knowledge", "run"]


class AssetDeletionInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    expected_version: str = Field(pattern=r"^[0-9a-f]{64}$")


def accept_deletion(request, kind, identity, body, conversation_id=None):
    try:
        if kind in {"knowledge", "run"}:
            if conversation_id:
                raise ValueError("此删除操作不接受会话材料作用域")
            lifecycle = svc(request).lifecycle
            cleaner = lifecycle.knowledge if kind == "knowledge" else lifecycle.details
            action = cleaner.admit if kind == "knowledge" else cleaner.remove
            return public_job(action(identity, expected_version=body.expected_version))
        return public_job(svc(request).lifecycle.assets.admit(kind, identity,
            expected_version=body.expected_version, conversation_id=conversation_id))
    except ValueError as error:
        raise HTTPException(409, str(error)) from None


@router.get("/api/assets/{kind}/{identity}/deletion-preview")
def asset_deletion_preview(kind: AssetKind, identity: str, request: Request, conversation_id: str | None = None):
    if kind == "knowledge":
        return svc(request).lifecycle.knowledge.preview(identity)
    if kind == "run":
        return svc(request).lifecycle.details.removal_preview(identity)
    return svc(request).lifecycle.assets.preview(kind, identity, conversation_id=conversation_id)


@router.post("/api/assets/{kind}/{identity}/deletion", status_code=202)
def asset_deletion(kind: AssetKind, identity: str, body: AssetDeletionInput, request: Request,
                   conversation_id: str | None = None):
    return accept_deletion(request, kind, identity, body, conversation_id)


@router.get("/api/asset-deletions")
def asset_deletions(request: Request, limit: int = Query(default=20, ge=1, le=100), kind: AssetKind | None = None):
    return svc(request).lifecycle.assets.list_jobs(limit=limit, kind=kind)


@router.get("/api/asset-deletions/{identity}")
def asset_deletion_status(identity: str, request: Request):
    return svc(request).lifecycle.assets.get_job(identity)


@router.post("/api/asset-deletions/{identity}/retry", status_code=202)
def retry_asset_deletion(identity: str, request: Request):
    return svc(request).lifecycle.assets.retry(identity)


@router.get("/api/compute-assets", response_model=api.Assets)
def compute_assets(request: Request, category: api.Category | None = None,
                   status: Literal["ready", "evicted"] | None = None, q: str | None = None,
                   limit: int = Query(50, ge=1, le=100), offset: int = Query(0, ge=0)):
    return svc(request).assets.listing(category, status, q, limit, offset)


@router.post("/api/compute-assets/uploads", response_model=api.UploadStarted)
def begin_upload(body: api.Upload, request: Request):
    return svc(request).uploads.start(body)


@router.put("/api/compute-assets/uploads/{id}/chunks/{index}", response_model=api.Chunk)
async def upload_chunk(id: str, index: int, request: Request):
    return await svc(request).uploads.receive(id, index, request)


@router.post("/api/compute-assets/uploads/{id}/complete", response_model=api.ComputeAssetDetail)
def finish_upload(id: str, request: Request, body: api.Complete | None = None):
    return svc(request).uploads.complete(id, body.expected_sha256 if body else None)


@router.delete("/api/compute-assets/uploads/{id}", response_model=api.Cancelled)
def cancel_upload(id: str, request: Request):
    return svc(request).uploads.cancel(id)


@router.get("/api/compute-assets/{id}", response_model=api.ComputeAssetDetail)
def compute_asset(id: str, request: Request):
    return svc(request).assets.detail(id)


@router.get("/api/compute-assets/{id}/summary", response_model=api.Summary)
def compute_summary(id: str, request: Request):
    return svc(request).assets.summary(id)


@router.patch("/api/compute-assets/{id}", response_model=api.ComputeAssetDetail)
def edit_asset(id: str, body: api.Update, request: Request):
    return svc(request).assets.detail(id, body.model_dump(exclude_none=True))


@router.post("/api/compute-assets/{id}/evict", response_model=api.Evicted)
def evict(id: str, request: Request, body: api.Operation | None = None):
    return svc(request).assets.remove(id, evict=True, operation=body.operation_id if body else None)


@router.post("/api/compute-assets/{id}/redownload", response_model=api.DownloadJobResponse)
def restore_asset(id: str, request: Request, body: api.Operation | None = None):
    return svc(request).downloads.redownload(id, body.operation_id if body else None)


@router.delete("/api/compute-assets/{id}", response_model=api.Removed)
def delete_asset(id: str, request: Request, confirm_with_references: bool = False, operation_id: str | None = Query(None, min_length=1, max_length=128)):
    return svc(request).assets.remove(id, confirm=confirm_with_references, operation=operation_id)


@router.get("/api/downloads/settings", response_model=api.DownloadSettingsResponse)
def download_settings(request: Request):
    return svc(request).download_settings.read()


@router.patch("/api/downloads/settings", response_model=api.DownloadSettingsResponse)
def edit_download_settings(request: Request, body: api.SettingsPatch):
    return svc(request).download_settings.read(body)


@router.get("/api/downloads", response_model=api.Jobs)
def downloads(request: Request, status: str | None = None, target_domain: str | None = None,
              limit: int = Query(50, ge=1, le=100)):
    return svc(request).downloads.listing(status, target_domain, limit)


@router.post("/api/downloads", response_model=api.DownloadJobResponse)
def create_download(request: Request, body: api.Download):
    return svc(request).downloads.create(body)


@router.post("/api/downloads/clear-terminal", response_model=api.ClearedTerminalResponse)
def clear_terminal_downloads(request: Request):
    return svc(request).downloads.clear_terminal()


@router.post("/api/downloads/{id}/approve", response_model=api.DownloadJobResponse)
def approve_download(id: str, request: Request, body: api.Operation | None = None):
    return svc(request).downloads.transition(id, "approve", body.operation_id if body else None)


@router.post("/api/downloads/{id}/reject", response_model=api.DownloadJobResponse)
def reject_download(id: str, request: Request, body: api.Reject | None = None):
    return svc(request).downloads.transition(id, "reject", body.operation_id if body else None, body.reason if body else None)


@router.post("/api/downloads/{id}/retry", response_model=api.DownloadJobResponse)
def retry_download(id: str, request: Request, body: api.Operation | None = None):
    return svc(request).downloads.transition(id, "retry", body.operation_id if body else None)


@router.post("/api/downloads/{id}/cancel", response_model=api.DownloadJobResponse)
def cancel_download(id: str, request: Request):
    return svc(request).downloads.transition(id, "cancel")


@router.delete("/api/downloads/{id}", response_model=api.Deleted)
def delete_download(id: str, request: Request):
    return svc(request).downloads.transition(id, "delete")
