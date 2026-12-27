"""本机 Web 应用 HTTP 边界：短请求入队、持久结果读取、可信用户操作。

模型和工具不能调用内部授权方法。用户发布/编辑通过本模块进入同一知识
事务服务；SSE 只是事件传输，刷新、断线后都能从 PostgreSQL 重建页面。
"""

from __future__ import annotations

import asyncio
import logging
from contextlib import AsyncExitStack, asynccontextmanager
from urllib.parse import urlsplit
from uuid import uuid4

from fastapi import FastAPI, Request
from fastapi.exception_handlers import request_validation_exception_handler
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from sqlalchemy.exc import IntegrityError

from knowledgeops_agent.app.auth import COOKIE, AuthService
from knowledgeops_agent.app.dependencies import svc
from knowledgeops_agent.app.mcp_operations import MCPPreparationPublisher
from knowledgeops_agent.app.rate_limit import PUBLIC, RateLimiter, bucket
from knowledgeops_agent.app.routes.activity import router as activity_router
from knowledgeops_agent.app.routes.assets import router as assets_router
from knowledgeops_agent.app.routes.auth import router as auth_router
from knowledgeops_agent.app.routes.changesets import router as changesets_router
from knowledgeops_agent.app.routes.conversations import router as conversations_router
from knowledgeops_agent.app.routes.evolution import router as evolution_router
from knowledgeops_agent.app.routes.execution import execution_router
from knowledgeops_agent.app.routes.external_mcp import router as external_mcp_router
from knowledgeops_agent.app.routes.knowledge import router as knowledge_router
from knowledgeops_agent.app.routes.learning import learning_router
from knowledgeops_agent.app.routes.mcp import router as mcp_router
from knowledgeops_agent.app.routes.memory import router as memory_router
from knowledgeops_agent.app.routes.retrieval import router as retrieval_router
from knowledgeops_agent.app.routes.runs import router as runs_router
from knowledgeops_agent.app.routes.skills import router as skills_router
from knowledgeops_agent.app.routes.sources import router as sources_router
from knowledgeops_agent.app.routes.subagents import router as subagents_router
from knowledgeops_agent.app.routes.system import router as system_router
from knowledgeops_agent.app.routes.tools import router as tools_router
from knowledgeops_agent.app.routes.workspace import router as workspace_router
from knowledgeops_agent.app.runs.queue import OutboxPublisher, create_queue
from knowledgeops_agent.app.services import Services, create_services
from knowledgeops_agent.core.config import get_settings
from knowledgeops_agent.external_mcp import sdk_http
from knowledgeops_agent.persistence.maintenance import MaintenanceLease, MaintenanceLost
from knowledgeops_agent.retrieval.indexing import RagIndexPublisher

logger = logging.getLogger(__name__)


def create_app(*, services: Services | None = None, publish_jobs: bool = True) -> FastAPI:
    """应用工厂支持隔离测试注入；导入模块不连接数据库或请求模型。"""

    @asynccontextmanager
    async def application_lifespan(app: FastAPI, dependencies: Services):
        app.state.services = dependencies
        app.state.auth = AuthService(dependencies.settings)
        app.state.limiter = RateLimiter(dependencies)
        if dependencies.settings.workspace_root and dependencies.sessions.kw.get("info", {}).get(
            "file_store"
        ):
            from knowledgeops_agent.persistence.workspace import sync_knowledge_projection

            try:
                await asyncio.to_thread(sync_knowledge_projection, dependencies.sessions)
            except (OSError, ValueError) as error:
                logger.warning("knowledge file view needs repair (%s)", type(error).__name__)
        if publish_jobs:
            from knowledgeops_agent.app.runs.control import lock_control
            from knowledgeops_agent.coding_bridge.state import recover

            def recover_connections():
                with dependencies.sessions.begin() as session:
                    lock_control(session)
                    recover(session)

            await asyncio.to_thread(recover_connections)
        stop = asyncio.Event()

        async def publish_loop():
            queue = create_queue(dependencies.settings.celery_broker_url)
            publisher = OutboxPublisher(dependencies.sessions, queue)
            mcp_publisher = MCPPreparationPublisher(dependencies.sessions, queue)
            rag_publisher = RagIndexPublisher(dependencies.sessions, queue)
            while not stop.is_set():
                try:
                    await asyncio.to_thread(dependencies.check_maintenance)
                except MaintenanceLost:
                    logger.error("maintenance protection lost; background writes stopped")
                    return
                try:
                    await asyncio.to_thread(publisher.publish_due)
                except Exception as exc:
                    logger.warning("job publisher unavailable (%s)", type(exc).__name__)
                try:
                    await asyncio.to_thread(mcp_publisher.publish_due)
                except Exception as exc:
                    logger.warning("MCP preparation publisher unavailable (%s)", type(exc).__name__)
                try:
                    await asyncio.to_thread(rag_publisher.publish_due)
                except Exception as exc:
                    logger.warning("RAG index publisher unavailable (%s)", type(exc).__name__)
                try:
                    result = await asyncio.to_thread(dependencies.lifecycle.tick)
                    if (result.get("scan") or {}).get("error"):
                        logger.warning("lifecycle scan needs retry (%s)", result["scan"]["error"])
                    if (result.get("skills") or {}).get("error"):
                        logger.warning("skill operation recovery needs retry (%s)", result["skills"]["error"])
                    if (result.get("evolution_jobs") or {}).get("error"):
                        logger.warning("evolution job retention needs retry (%s)", result["evolution_jobs"]["error"])
                except Exception as exc:
                    logger.warning("lifecycle maintenance unavailable (%s)", type(exc).__name__)
                try:
                    await asyncio.wait_for(stop.wait(), timeout=1)
                except TimeoutError:
                    pass

        task = asyncio.create_task(publish_loop()) if publish_jobs else None
        try:
            async with AsyncExitStack() as stack:
                app.state.external_mcp = await stack.enter_async_context(
                    sdk_http.session_manager_context(app.state.limiter, dependencies.engine)
                )
                yield
        finally:
            stop.set()
            if task is not None:
                await task

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        owned = services is None
        dependencies = services or create_services(get_settings())
        # 注入测试服务也保护启动时的文件投影；异常启动必须释放锁与依赖。
        temporary_guard = None
        try:
            if dependencies.maintenance is None:
                temporary_guard = MaintenanceLease(
                    dependencies.engine, workspace=dependencies.settings.workspace_root
                ).acquire()
                dependencies.maintenance = temporary_guard
            async with application_lifespan(app, dependencies):
                yield
        finally:
            if owned:
                dependencies.close()
            elif temporary_guard is not None:
                temporary_guard.close()
                dependencies.maintenance = None

    app = FastAPI(title="KnowledgeOps", version="0.1.0", lifespan=lifespan)

    def failure(request: Request, status: int, detail: str, code: str, action: str, *, meta=None) -> JSONResponse:
        """统一错误分类：稳定 code、可引用的 request_id 和恢复动作。

        只增加分类字段，不改变各业务原本的 detail、状态码或是否允许重试；
        客户端据此说明"发生了什么、可以做什么"，未知副作用仍走原人工恢复。
        """
        return JSONResponse(
            {
                "detail": detail,
                "code": code,
                "action": action,
                **({"meta": meta} if meta else {}),
                "request_id": getattr(request.state, "request_id", ""),
            },
            status_code=status,
            headers={"X-Request-Id": request.state.request_id},
        )

    app.state.failure = failure
    app.include_router(auth_router)
    app.include_router(external_mcp_router)
    app.router.add_route(sdk_http.PATH, sdk_http.Endpoint(), methods=["POST"])
    app.include_router(learning_router())
    app.include_router(execution_router)

    @app.exception_handler(RequestValidationError)
    async def validation_error(request: Request, error: RequestValidationError):
        if request.url.path.endswith(("/messages", "/queued-message")) and any(
            e["loc"] == ("body", "content") for e in error.errors()
        ):
            return failure(request, 422, "消息内容无效", "invalid_request", "请检查内容长度，图片请通过附件上传")
        if request.url.path.endswith("/messages") and any(
            e["loc"] == ("body", "attachment_ids") and e["type"] == "too_long" for e in error.errors()
        ):
            return failure(request, 400, "单条消息最多 5 张图片", "too_many_images", "请移除多余图片")
        if request.scope["path"] == "/api/auth/login":
            return failure(request, 422, "登录参数无效", "invalid_request", "请检查用户名和密码")
        # 新MCP导入/密钥表单会短暂携带原值，验证响应不能回显input/context。
        if request.url.path.startswith(('/api/mcp/', '/api/external-mcp/')) or request.scope['path'] == sdk_http.PATH:
            return failure(request, 422, 'MCP请求格式无效，请检查字段和参数类型',
                           'invalid_request', '按提示修正字段后重新提交')
        # 实验控制参数非法（含额度越界）是 400；状态冲突仍交给 ResearchConflict 映射为 409。
        if request.scope.get("endpoint") in (
            research_routes.control_experiment_auto_loop, research_routes.control_experiment,
        ):
            return failure(request, 400, "实验控制参数无效，请核对操作与额度范围。",
                           "invalid_request", "按提示修正字段后重新提交")
        return await request_validation_exception_handler(request, error)

    @app.middleware("http")
    async def same_origin_writes(request: Request, call_next):
        # 每个请求一个可引用的编号：错误响应与响应头一致，便于对照日志。
        request.state.request_id = uuid4().hex[:12]
        try:
            await asyncio.to_thread(svc(request).check_maintenance)
        except MaintenanceLost:
            return failure(request, 503, "维护保护已失效，请停止应用并检查数据库连接后重新启动",
                           "maintenance_lost", "停止应用并检查数据库连接后重新启动")
        # 本机单用户不是任意Host都可信。先拒绝DNS重绑定，再校验浏览器来源。
        host = request.headers.get("host", "")
        allowed = set(svc(request).settings.api_allowed_hosts.split(","))
        if services is not None:
            # 仅显式注入隔离测试服务的应用可使用TestClient默认主机。
            allowed.add("testserver")
        try:
            target = urlsplit("http://" + host)
            valid = (
                target.hostname in allowed
                and not target.username
                and not target.password
                and not target.path
                and not target.query
                and not target.fragment
            )
            _ = target.port  # 无效端口必须变成400，而不是在后续URL处理中抛500。
        except ValueError:
            valid = False
        if not valid or len(request.headers.getlist("host")) != 1:
            return failure(request, 400, "untrusted request host", "untrusted_host",
                           "用允许的宿主地址打开应用后再试")
        limiter = app.state.limiter
        ip, request.state.https = limiter.client(request)
        origin = request.headers.get("origin")
        if origin:
            try:
                parsed = urlsplit(origin)
                _ = parsed.port
            except ValueError:
                return failure(request, 403, "cross-origin request is not allowed",
                               "cross_origin", "从应用自身的页面发起请求")
            if (
                parsed.netloc.lower() != host.lower()
                or parsed.scheme != ("https" if request.state.https else "http")
                or parsed.path not in {"", "/"}
                or parsed.username
                or parsed.password
                or parsed.query
                or parsed.fragment
            ):
                return failure(request, 403, "cross-origin request is not allowed",
                               "cross_origin", "从应用自身的页面发起请求")
        if request.headers.get("sec-fetch-site") == "cross-site":
            return failure(request, 403, "cross-site request is not allowed",
                           "cross_origin", "从应用自身的页面发起请求")
        path = request.scope["path"]
        external = path == sdk_http.PATH
        if external and ("origin" in request.headers or any(
            value.strip().lower() == "cross-site" for value in request.headers.getlist("sec-fetch-site")
        )):
            return failure(request, 403, "禁止浏览器请求此端点", "cross_origin", "使用桌面客户端")
        git = path.startswith("/api/coding-bridge/git/")
        if git and ("origin" in request.headers or any(
            value.lower() == "cross-site" for value in request.headers.getlist("sec-fetch-site")
        )):
            return failure(request, 403, "禁止浏览器跨站 Git 请求", "cross_origin", "请使用连接器")
        auth = app.state.auth
        # 默认保护所有入口，包括框架自带文档和将来新增的非 API 路径。
        if (
            auth.enabled and not git and not external
            and (request.method, path) not in PUBLIC
            and auth.expires(request.cookies.get(COOKIE)) is None
        ):
            return failure(request, 401, "请先登录管理员账号", "auth_required", "前往登录页完成验证")
        if limiter.settings.rate_limit_enabled and (name := await bucket(request)):
            wait = await asyncio.to_thread(limiter.check, name, ip)
            if wait:
                response = failure(request, 429, "操作过于频繁，请稍后再试", "rate_limited",
                                   f"请等待 {wait} 秒后重试", meta={"retry_after_seconds": wait, "bucket": name})
                response.headers["Retry-After"] = str(wait)
                return response
        response = await call_next(request)
        response.headers["X-Request-Id"] = request.state.request_id
        return response

    from knowledgeops_agent.app.attachments import AttachmentConflict
    from knowledgeops_agent.assets import AssetError

    @app.exception_handler(AssetError)
    async def asset_failure(request, error):
        return JSONResponse(status_code=error.status, content={
            "code": error.code, "error_code": error.code, **error.details,
            "request_id": getattr(request.state, "request_id", ""),
        })

    @app.exception_handler(AttachmentConflict)
    async def attachment_conflict(request, error):
        return JSONResponse(status_code=409, content={
            "error_code": str(error), "code": str(error),
            "detail": "模型不支持查看图片" if str(error) == "vision_not_supported" else "图片已绑定消息",
            "request_id": getattr(request.state, "request_id", ""),
        })

    @app.exception_handler(KeyError)
    async def missing(request: Request, exc: KeyError):
        return failure(request, 404, str(exc).strip("'"), "not_found",
                       "刷新列表或确认身份后再试")

    from knowledgeops_agent.app.lifecycle.access import DetailsExpired

    @app.exception_handler(DetailsExpired)
    async def expired_details(request: Request, exc: DetailsExpired):
        return failure(request, 410, str(exc), "details_expired",
                       "打开独立交付或重新生成结果")

    @app.exception_handler(ValueError)
    async def conflict(request: Request, exc: ValueError):
        return failure(request, 409, str(exc), "conflict", "刷新后核对最新版本")

    from knowledgeops_agent.app.conversations import CursorStale

    @app.exception_handler(CursorStale)
    async def stale_cursor(request: Request, exc: CursorStale):
        return failure(request, 409, str(exc), "cursor_stale", "刷新列表后重新定位")

    from knowledgeops_agent.harness.tools.configuration import GroupSelectionError

    @app.exception_handler(GroupSelectionError)
    async def invalid_group_selection(request: Request, exc: GroupSelectionError):
        return failure(request, 422, str(exc), "invalid_request", "按提示修正选择后重试")

    @app.exception_handler(PermissionError)
    async def forbidden(request: Request, exc: PermissionError):
        return failure(request, 403, str(exc), "forbidden", "检查权限或改由人工执行")

    @app.exception_handler(IntegrityError)
    async def data_conflict(request: Request, exc: IntegrityError):
        # 不回传 SQL 参数和连接信息。保留冲突语义，客户端刷新后选择重试。
        return failure(request, 409, "data conflict; refresh the current version",
                       "data_conflict", "刷新后重试")

    from knowledgeops_agent.app.routes.browser import router as browser_router
    from knowledgeops_agent.app.routes.web_search import router as web_search_router

    app.include_router(browser_router)
    app.include_router(web_search_router)
    from knowledgeops_agent.app.routes.coding_bridge import router as coding_router

    app.include_router(coding_router)
    app.include_router(system_router)
    app.include_router(retrieval_router)
    app.include_router(activity_router)
    from knowledgeops_agent.app.routes import research as research_routes
    from knowledgeops_agent.research.service import ResearchConflict

    @app.exception_handler(ResearchConflict)
    async def research_conflict(request: Request, exc: ResearchConflict):
        return JSONResponse(
            status_code=409,
            content={"detail": str(exc), "code": exc.code, "request_id": request.state.request_id, **exc.latest},
        )

    app.include_router(research_routes.router)
    app.include_router(conversations_router)
    app.include_router(tools_router)
    app.include_router(skills_router)
    app.include_router(subagents_router)
    app.include_router(mcp_router)
    app.include_router(runs_router)
    app.include_router(memory_router)
    app.include_router(evolution_router)
    app.include_router(sources_router)
    app.include_router(assets_router)
    app.include_router(workspace_router)
    app.include_router(knowledge_router)
    app.include_router(changesets_router)
    return app
