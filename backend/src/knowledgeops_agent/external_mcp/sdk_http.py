"""官方 SDK 的唯一服务端适配点。路径由父应用精确匹配，使用父应用 Host 白名单。"""

import asyncio
import json
from contextlib import asynccontextmanager
from contextvars import ContextVar

from mcp.server import Server
from mcp.server.streamable_http_manager import StreamableHTTPSessionManager
from mcp.server.transport_security import TransportSecuritySettings
from starlette.requests import Request
from starlette.responses import JSONResponse

from mcp import types

from . import service, tools

PATH = "/api/workbench-mcp"
MAX = 5 << 20
current = ContextVar("external_mcp_request")


async def list_tools(ctx, params):
    _, who, _, _ = current.get()
    return types.ListToolsResult(tools=[types.Tool(**spec) for spec in tools.catalog(who)])


async def call_tool(ctx, params):
    svc, who, rid, expected = current.get()
    try:
        if params.name != expected:
            raise ValueError()
        result = await asyncio.to_thread(
            tools.invoke, svc, who, params.name, params.arguments or {}, rid
        )
        return types.CallToolResult(
            content=[types.TextContent(type="text", text=result["text"])],
            isError=result["is_error"],
        )
    except Exception:
        return types.CallToolResult(
            content=[
                types.TextContent(
                    type="text", text='{"error_code":"internal_error","message":"工具暂不可用。"}'
                )
            ],
            isError=True,
        )


@asynccontextmanager
async def session_manager_context(limiter, engine):
    server = Server(
        "research-workbench", version="1", on_list_tools=list_tools, on_call_tool=call_tool
    )
    manager = StreamableHTTPSessionManager(
        server,
        json_response=True,
        stateless=True,
        max_request_body_size=MAX,
        security_settings=TransportSecuritySettings(enable_dns_rebinding_protection=False),
    )
    async with manager.run():
        yield manager, await asyncio.to_thread(service.Limits, limiter, engine)


class Endpoint:
    async def __call__(self, scope, receive, send):
        request = Request(scope, receive)
        state = request.app.state
        manager, limits = state.external_mcp
        svc, rid = state.services, request.state.request_id

        async def fail(status, code, wait=0):
            headers = {"Retry-After": str(wait)} if wait else {}
            await JSONResponse({"code": code, "request_id": rid}, status, headers)(
                scope, receive, send
            )

        auth = request.headers.getlist("authorization")
        try:
            who = await asyncio.to_thread(
                service.authenticate, svc, auth[0] if len(auth) == 1 else ""
            )
        except service.Denied as exc:
            return await fail(exc.status, exc.code)
        except Exception:
            return await fail(503, "unavailable")
        try:
            if int(request.headers.get("content-length", "0")) > MAX:
                return await fail(413, "body_too_large")
            body = bytearray()
            async for chunk in request.stream():
                if len(body) + len(chunk) > MAX:
                    return await fail(413, "body_too_large")
                body.extend(chunk)
            message = json.loads(body.decode())
            if not isinstance(message, dict) or not isinstance(message.get("method"), str):
                raise ValueError()
            params = message.get("params") or {}
            if not isinstance(params, dict):
                raise ValueError()
            if message["method"] == "tools/call" and params.get("arguments") is None:
                params["arguments"] = {}
            # 用同一份规范 JSON 分桶和分派，防重复键导致两次解析结果不同。
            raw = json.dumps(
                message, ensure_ascii=False, separators=(",", ":"), allow_nan=False
            ).encode()
            name = params.get("name") if message["method"] == "tools/call" else None
            if message["method"] == "tools/call" and (
                not isinstance(name, str) or not isinstance(params.get("arguments", {}), dict)
            ):
                raise ValueError()
        except (ValueError, TypeError, RecursionError):
            return await fail(422, "invalid_request")
        wait = await asyncio.to_thread(limits.check, who, name in tools.writes.PERMISSIONS)
        if wait:
            await asyncio.to_thread(
                service.audit,
                svc,
                who,
                name if name in tools.TOOLS else "protocol",
                {},
                rid,
                "blocked",
                "rate_limited",
            )
            return await fail(429, "rate_limited", wait)

        async def replay():
            nonlocal raw
            if raw is None:
                return await receive()
            data, raw = raw, None
            return dict(type="http.request", body=data, more_body=False)

        token = current.set((svc, who, rid, name))
        try:
            await manager.handle_request(scope, replay, send)
        finally:
            current.reset(token)
