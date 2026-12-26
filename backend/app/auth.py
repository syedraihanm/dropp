from __future__ import annotations

import base64
import hashlib
import hmac
import json
import secrets
import time
from collections import deque
from typing import Any, Mapping

from fastapi import HTTPException, Request, Response, status

from .config import Settings

COOKIE_NAME = "drop_channels"
COOKIE_MAX_AGE = 365 * 24 * 60 * 60  # 365 days

_SCRYPT_N = 16384
_SCRYPT_R = 8
_SCRYPT_P = 1
_SCRYPT_DKLEN = 32


def hash_pin(pin: str) -> str:
    """Hash a channel PIN/password using salted scrypt."""
    salt = secrets.token_bytes(16)
    derived = hashlib.scrypt(
        pin.encode("utf-8"),
        salt=salt,
        n=_SCRYPT_N,
        r=_SCRYPT_R,
        p=_SCRYPT_P,
        dklen=_SCRYPT_DKLEN,
    )
    return f"scrypt${_SCRYPT_N}${_SCRYPT_R}${_SCRYPT_P}${salt.hex()}${derived.hex()}"


def verify_pin(pin: str, stored_hash: str | None) -> bool:
    if not stored_hash:
        return False
    parts = stored_hash.split("$")
    if len(parts) != 6 or parts[0] != "scrypt":
        return False
    try:
        n = int(parts[1])
        r = int(parts[2])
        p = int(parts[3])
        salt = bytes.fromhex(parts[4])
        expected = bytes.fromhex(parts[5])
    except ValueError:
        return False
    derived = hashlib.scrypt(
        pin.encode("utf-8"),
        salt=salt,
        n=n,
        r=r,
        p=p,
        dklen=len(expected),
    )
    return hmac.compare_digest(derived, expected)


def pin_version_prefix(pin_hash: str) -> str:
    """Short digest tied to the current salted hash; changing a password invalidates old cookies."""
    return hashlib.sha256(pin_hash.encode("utf-8")).hexdigest()[:16]


def _b64url_encode(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")


def _b64url_decode(text: str) -> bytes:
    padding = "=" * (-len(text) % 4)
    return base64.urlsafe_b64decode(text + padding)


def encode_unlock_cookie(unlocked_map: dict[str, str], settings: Settings) -> str:
    payload_dict = {
        "u": unlocked_map,
        "iat": int(time.time()),
    }
    payload_b64 = _b64url_encode(json.dumps(payload_dict, separators=(",", ":")).encode("utf-8"))
    sig = hmac.new(
        settings.secret_key.encode("utf-8"),
        payload_b64.encode("ascii"),
        hashlib.sha256,
    ).hexdigest()
    return f"{payload_b64}.{sig}"


def decode_unlock_cookie(token: str | None, settings: Settings) -> dict[str, str]:
    if not token:
        return {}
    parts = token.split(".")
    if len(parts) != 2:
        return {}
    payload_b64, provided_sig = parts
    if not payload_b64 or len(provided_sig) != 64:
        return {}
    expected_sig = hmac.new(
        settings.secret_key.encode("utf-8"),
        payload_b64.encode("ascii"),
        hashlib.sha256,
    ).hexdigest()
    if not hmac.compare_digest(provided_sig, expected_sig):
        return {}
    try:
        data = json.loads(_b64url_decode(payload_b64).decode("utf-8"))
    except Exception:
        return {}
    if not isinstance(data, dict):
        return {}
    iat = data.get("iat")
    now = int(time.time())
    if not isinstance(iat, int) or iat > now + 300 or (now - iat) > COOKIE_MAX_AGE:
        return {}
    unlocked = data.get("u")
    if not isinstance(unlocked, dict):
        return {}
    return {
        str(k): str(v)
        for k, v in unlocked.items()
        if isinstance(k, str) and isinstance(v, str)
    }


def get_unlocked_map_from_cookies(cookies: Mapping[str, str], settings: Settings) -> dict[str, str]:
    return decode_unlock_cookie(cookies.get(COOKIE_NAME), settings)


def is_channel_unlocked(channel: dict[str, Any], unlocked_map: Mapping[str, str]) -> bool:
    pin_hash = channel.get("pin_hash")
    if not pin_hash:
        return True
    stored_prefix = unlocked_map.get(channel["id"], "")
    if not stored_prefix:
        return False
    return hmac.compare_digest(stored_prefix, pin_version_prefix(pin_hash))


def _cookie_is_secure(request: Request, settings: Settings) -> bool:
    if settings.cookie_secure == "true":
        return True
    if settings.cookie_secure == "false":
        return False
    forwarded_proto = request.headers.get("x-forwarded-proto", "").split(",")[0].strip().lower()
    if forwarded_proto == "https":
        return True
    return request.url.scheme == "https"


def write_unlock_cookie(
    response: Response,
    request: Request,
    settings: Settings,
    unlocked_map: dict[str, str],
) -> None:
    if not unlocked_map:
        response.delete_cookie(
            key=COOKIE_NAME,
            path="/",
            httponly=True,
            samesite="lax",
            secure=_cookie_is_secure(request, settings),
        )
        return
    token = encode_unlock_cookie(unlocked_map, settings)
    response.set_cookie(
        key=COOKIE_NAME,
        value=token,
        max_age=COOKIE_MAX_AGE,
        httponly=True,
        samesite="lax",
        secure=_cookie_is_secure(request, settings),
        path="/",
    )


async def require_channel_access(channel_id: str, request: Request) -> dict[str, Any]:
    db = request.app.state.db
    settings: Settings = request.app.state.settings
    channel = await db.get_channel(channel_id)
    if channel is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Channel not found",
        )
    unlocked_map = get_unlocked_map_from_cookies(request.cookies, settings)
    if not is_channel_unlocked(channel, unlocked_map):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Channel is locked",
        )
    return channel


def get_client_ip(request: Request) -> str:
    settings: Settings = request.app.state.settings
    if settings.trust_proxy_headers:
        forwarded = request.headers.get("x-forwarded-for", "").strip()
        if forwarded:
            return forwarded.split(",")[0].strip()
        real_ip = request.headers.get("x-real-ip", "").strip()
        if real_ip:
            return real_ip
    return request.client.host if request.client else "unknown"


class LoginRateLimiter:
    """In-memory per-IP sliding-window limiter for failed channel unlock attempts."""

    def __init__(self, max_attempts: int = 10, window_seconds: int = 60) -> None:
        self.max_attempts = max_attempts
        self.window_seconds = window_seconds
        self._failures: dict[str, deque[float]] = {}
        self._last_prune = time.monotonic()

    def _prune_ip(self, ip: str, now: float) -> deque[float]:
        dq = self._failures.get(ip)
        if dq is None:
            dq = deque()
            self._failures[ip] = dq
        cutoff = now - self.window_seconds
        while dq and dq[0] <= cutoff:
            dq.popleft()
        if not dq:
            self._failures.pop(ip, None)
            return deque()
        return dq

    def _prune_stale(self, now: float) -> None:
        if now - self._last_prune < self.window_seconds:
            return
        self._last_prune = now
        cutoff = now - self.window_seconds
        stale_ips = [ip for ip, dq in self._failures.items() if not dq or dq[-1] <= cutoff]
        for ip in stale_ips:
            self._failures.pop(ip, None)

    def check(self, ip: str) -> tuple[bool, int]:
        now = time.monotonic()
        self._prune_stale(now)
        dq = self._prune_ip(ip, now)
        if len(dq) >= self.max_attempts:
            retry_after = max(1, int(self.window_seconds - (now - dq[0])) + 1)
            return False, retry_after
        return True, 0

    def record_failure(self, ip: str) -> int:
        now = time.monotonic()
        dq = self._prune_ip(ip, now)
        dq.append(now)
        self._failures[ip] = dq
        return max(0, self.max_attempts - len(dq))

    def clear(self, ip: str) -> None:
        self._failures.pop(ip, None)
