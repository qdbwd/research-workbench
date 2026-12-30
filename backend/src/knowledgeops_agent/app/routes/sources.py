"""sources HTTP 接口；业务处理委托给已有应用服务。"""

from __future__ import annotations

import asyncio
from pathlib import Path
from typing import Annotated
from unicodedata import category
from urllib.parse import quote

from fastapi import APIRouter, File, HTTPException, Request, UploadFile
from fastapi.responses import JSONResponse, Response

from knowledgeops_agent.app.dependencies import svc
from knowledgeops_agent.app.routes.assets import AssetDeletionInput, accept_deletion
from knowledgeops_agent.app.schemas import (
    DeletedVersion,
    SourceDetailView,
    SourceRenameInput,
    TextInput,
    UrlInput,
)
from knowledgeops_agent.sources.office import OFFICE_MIME_TYPES, extract_office_markdown
from knowledgeops_agent.sources.web import public_url

router = APIRouter()


@router.patch("/api/sources/{source_id}", response_model=SourceDetailView, response_model_exclude_unset=True)
def rename_source(source_id: str, body: SourceRenameInput, request: Request):
    return svc(request).sources.rename_source(source_id, body.title)


@router.get("/api/sources")
def sources(request: Request, conversation_id: str | None = None, include_library: bool = True):
    return svc(request).sources.list_sources(conversation_id=conversation_id, include_library=include_library)


@router.post("/api/sources/text", status_code=201)
def source_text(body: TextInput, request: Request):
    return svc(request).sources.import_text(body.title, body.content, conversation_id=body.conversation_id)


@router.post("/api/sources/url", status_code=202)
def source_url(body: UrlInput, request: Request):
    return svc(request).jobs.enqueue_material(
        {"type": "web", "url": str(public_url(body.url)), "refresh": body.refresh,
         **({"conversation_id": body.conversation_id} if body.conversation_id else {})},
        request_key=body.request_key,
    )


@router.post("/api/sources/upload", status_code=201)
async def upload(request: Request, file: Annotated[UploadFile, File()], conversation_id: str | None = None):
    data = await file.read(10 * 1024 * 1024 + 1)
    if len(data) > 10 * 1024 * 1024:
        raise HTTPException(413, "maximum upload size is 10 MiB")
    title = Path(file.filename or "材料.txt").name[:500]
    if Path(title).suffix.lower() == ".pdf":
        source = await asyncio.to_thread(svc(request).sources.register_pdf, title, data, conversation_id=conversation_id)
        run = await asyncio.to_thread(
            svc(request).jobs.enqueue_material,
            {"type": "pdf", "version_id": source["version_id"],
             **({"conversation_id": conversation_id} if conversation_id else {})},
            request_key="pdf:" + source["version_id"] + (":" + conversation_id if conversation_id else ""),
        )
        return JSONResponse({"source_id": source["id"], "job_id": run["id"]}, status_code=202)
    suffix = Path(title).suffix.lower()
    if suffix in OFFICE_MIME_TYPES:
        try:
            extracted = await asyncio.to_thread(extract_office_markdown, title, data)
        except ValueError as exc:
            raise HTTPException(422, str(exc)) from exc
        return await asyncio.to_thread(
            svc(request).sources.import_text,
            title,
            extracted.markdown,
            kind="file",
            raw_bytes=data,
            mime_type=extracted.mime_type,
            parser=extracted.parser,
            body_format="markdown",
            conversation_id=conversation_id,
        )
    if suffix in {".doc", ".ppt", ".xls"}:
        raise HTTPException(
            422, "暂不支持旧版 Office 格式（.doc / .ppt / .xls），请先另存为 .docx / .pptx / .xlsx 后再上传。"
        )
    if suffix not in {".md", ".txt"}:
        raise HTTPException(
            422, "支持上传 Markdown (.md)、TXT (.txt)、PDF (.pdf)、Word (.docx)、PowerPoint (.pptx)、Excel (.xlsx)。"
        )
    try:
        content = data.decode("utf-8-sig")
    except UnicodeDecodeError:
        raise HTTPException(422, "text file must use UTF-8 encoding") from None
    return await asyncio.to_thread(
        svc(request).sources.import_text, title, content, kind="file", raw_bytes=data, conversation_id=conversation_id
    )


@router.post("/api/sources/{source_id}/save")
def save_source(source_id: str, request: Request):
    return svc(request).sources.save_source(source_id)


@router.get("/api/sources/{source_id}", response_model=SourceDetailView, response_model_exclude_unset=True)
def source(source_id: str, request: Request, version_id: str | None = None):
    return svc(request).sources.get_source(source_id, version_id=version_id)


def _original_disposition(mime: str, title: str) -> str:
    media_type = mime.partition(";")[0].strip().lower()
    if media_type not in {"text/html", "application/xhtml+xml"} and not media_type.startswith(
        "application/vnd.openxmlformats-officedocument."
    ):
        return "inline"
    filename = "".join(
        char for char in title if char not in {'"', "/", "\\"} and category(char) not in {"Cc", "Cf"}
    ).strip()
    return f"attachment; filename*=UTF-8''{quote(filename or '原件', safe='')}"


@router.get("/api/source-versions/{version_id}/original")
def source_original(version_id: str, request: Request):
    source = svc(request).sources.get_version(version_id)
    if source["kind"] == "web":
        raise HTTPException(410, {
            "message": "网页提供已保存正文和原网址，不再提供 HTML 原件下载。",
            "content_url": f"/api/source-versions/{version_id}/content",
        })
    data, mime = svc(request).sources.original(version_id)
    return Response(
        data,
        media_type=mime,
        headers={
            "X-Content-Type-Options": "nosniff",
            "Content-Disposition": _original_disposition(mime, source["title"]),
            "Content-Security-Policy": "sandbox; default-src 'none'",
        },
    )


@router.get("/api/source-versions/{version_id}/content")
def source_content(version_id: str, request: Request):
    return svc(request).sources.full_content(version_id)


@router.delete("/api/sources/{source_id}", status_code=202)
def delete_source(source_id: str, body: AssetDeletionInput, request: Request, conversation_id: str | None = None):
    return accept_deletion(request, "source", source_id, body, conversation_id)


@router.get("/api/source-segments/{segment_id}")
def source_segment(segment_id: str, request: Request):
    return svc(request).sources.get_segment(segment_id)


@router.delete("/api/sources/{source_id}/versions/{version_id}", response_model=DeletedVersion)
def delete_version(source_id: str, version_id: str, request: Request):
    return svc(request).sources.delete_version(source_id, version_id)
