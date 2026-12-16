"""无状态单管理员会话。签名随用户名、密码校验材料或独立密钥变化。"""

import base64
import hashlib
import hmac
import json
import time

from knowledgeops_agent.core.config import Settings

COOKIE = "ko_session"


def _derive(password: str, salt: bytes) -> bytes:
    return hashlib.scrypt(password.encode(), salt=salt, n=2**14, r=8, p=1, dklen=32)


def _encode(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


class AuthService:
    def __init__(self, settings: Settings):
        self.enabled = settings.auth_enabled
        self.username = settings.auth_admin_username
        self.ttl = settings.auth_session_ttl_seconds
        self.secure = settings.auth_cookie_secure
        if not self.enabled:
            return
        verifier = settings.auth_admin_password_hash.get_secret_value()
        secret = settings.auth_session_secret.get_secret_value().encode()
        if verifier:
            _, salt, digest = verifier.split("$")
            self.salt, self.digest = bytes.fromhex(salt), bytes.fromhex(digest)
        else:
            # 明文模式使用稳定、带用途标识的盐，重启后仍能验证同一 Cookie。
            password = settings.auth_admin_password.get_secret_value()
            self.salt = hmac.digest(
                secret or password.encode(), b"ko-password:" + self.username.encode(), "sha256"
            )[:16]
            self.digest = _derive(password, self.salt)
        fingerprint = hashlib.sha256(self.salt + self.digest).hexdigest()
        key = secret or hmac.digest(self.digest, b"ko-session-v1", "sha256")
        self.key = hmac.digest(key, f"{self.username}:{fingerprint}".encode(), "sha256")

    def verify(self, username: str, password: str) -> bool:
        if not self.enabled:
            return False
        valid = hmac.compare_digest(_derive(password, self.salt), self.digest)
        return hmac.compare_digest(username.encode(), self.username.encode()) and valid

    def _signature(self, payload: str) -> str:
        return _encode(hmac.digest(self.key, ("v1." + payload).encode(), "sha256"))

    def issue(self) -> tuple[str, int]:
        now = int(time.time())
        exp = now + self.ttl
        payload = _encode(json.dumps({"u": self.username, "iat": now, "exp": exp}).encode())
        return f"v1.{payload}.{self._signature(payload)}", exp

    def expires(self, token: str | None) -> int | None:
        if not self.enabled or not token or len(token) > 4096 or not token.isascii():
            return None
        try:
            version, payload, signature = token.split(".")
            if version != "v1" or not hmac.compare_digest(signature, self._signature(payload)):
                return None
            data = json.loads(base64.urlsafe_b64decode(payload + "=="))
            if data["u"] == self.username and data["iat"] <= time.time() < data["exp"]:
                return data["exp"]
        except (ValueError, TypeError, KeyError):
            pass
        return None

    def secure_cookie(self, https: bool) -> bool:
        return https if self.secure == "auto" else self.secure == "true"
