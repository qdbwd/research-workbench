"""管理员登录、会话查询与客户端退出。"""

from datetime import UTC, datetime

from fastapi import APIRouter, Request, Response
from pydantic import BaseModel, Field, SecretStr

from knowledgeops_agent.app.auth import COOKIE, AuthService

router = APIRouter(prefix="/api/auth")


class AuthLoginRequest(BaseModel):
    username: str = Field(max_length=128)
    password: SecretStr = Field(max_length=1024)


class AuthSessionResponse(BaseModel):
    auth_enabled: bool
    authenticated: bool
    username: str | None
    session_expires_at: str | None


class AuthLogoutResponse(BaseModel):
    ok: bool


def _session(auth: AuthService, expiry: int | None):
    return AuthSessionResponse(
        auth_enabled=auth.enabled,
        authenticated=not auth.enabled or expiry is not None,
        username=auth.username if expiry else None,
        session_expires_at=datetime.fromtimestamp(expiry, UTC).isoformat() if expiry else None,
    )


@router.get("/session", response_model=AuthSessionResponse)
def session(request: Request, response: Response):
    response.headers["Cache-Control"] = "no-store"
    auth = request.app.state.auth
    return _session(auth, auth.expires(request.cookies.get(COOKIE)))


@router.post("/login", response_model=AuthSessionResponse)
def login(body: AuthLoginRequest, request: Request, response: Response):
    auth = request.app.state.auth
    if not auth.enabled:
        return request.app.state.failure(
            request, 400, "未开启访问保护", "auth_disabled", "直接访问应用"
        )
    if not auth.verify(body.username, body.password.get_secret_value()):
        return request.app.state.failure(
            request, 401, "用户名或密码错误", "invalid_credentials", "请检查用户名和密码"
        )
    token, expiry = auth.issue()
    response.headers["Cache-Control"] = "no-store"
    response.set_cookie(
        COOKIE,
        token,
        max_age=auth.ttl,
        httponly=True,
        samesite="lax",
        path="/",
        secure=auth.secure_cookie(request.state.https),
    )
    return _session(auth, expiry)


@router.post("/logout", response_model=AuthLogoutResponse)
def logout(request: Request, response: Response):
    response.headers["Cache-Control"] = "no-store"
    response.delete_cookie(
        COOKIE,
        path="/",
        httponly=True,
        samesite="lax",
        secure=request.app.state.auth.secure_cookie(request.state.https),
    )
    return AuthLogoutResponse(ok=True)
