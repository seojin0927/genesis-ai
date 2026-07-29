"""API authentication helpers for Genesis AI.

Local-first: if GENESIS_API_KEY is unset, only loopback clients are accepted.
When GENESIS_API_KEY is set, Bearer token is required for all non-health routes.
"""

from __future__ import annotations

import os
import secrets
from pathlib import Path
from typing import Optional

from fastapi import Header, HTTPException, Request, status


def get_api_key() -> Optional[str]:
    key = os.environ.get("GENESIS_API_KEY", "").strip()
    return key or None


def is_loopback(host: Optional[str]) -> bool:
    if not host:
        return False
    h = host.split("%")[0].lower()
    if h in ("127.0.0.1", "::1", "localhost"):
        return True
    # Full IPv4 loopback 127.0.0.0/8
    if h.startswith("127."):
        return True
    return False


async def require_auth(
    request: Request,
    authorization: Optional[str] = Header(default=None),
) -> None:
    """Dependency: enforce Bearer auth or loopback-only when no key configured."""
    # Public health probe
    path = request.url.path.rstrip("/")
    if path.endswith("/health") or path == "/health":
        return

    expected = get_api_key()
    client_host = request.client.host if request.client else None

    if expected:
        if not authorization or not authorization.startswith("Bearer "):
            raise HTTPException(
                status_code=status.HTTP_401_UNAUTHORIZED,
                detail="Missing Bearer token. Set Authorization: Bearer <GENESIS_API_KEY>",
            )
        token = authorization[7:].strip()
        if len(token) != len(expected) or not secrets.compare_digest(token, expected):
            raise HTTPException(
                status_code=status.HTTP_401_UNAUTHORIZED,
                detail="Invalid API key",
            )
        return

    # No API key configured — restrict to localhost
    if not is_loopback(client_host):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Remote access requires GENESIS_API_KEY. Bind to 127.0.0.1 or set a key.",
        )


def assert_path_in_jail(user_path: str, jail_root: Path) -> Path:
    """Resolve user_path and ensure it stays under jail_root."""
    jail = jail_root.resolve()
    candidate = Path(user_path).expanduser()
    if not candidate.is_absolute():
        candidate = (jail / candidate).resolve()
    else:
        candidate = candidate.resolve()
    try:
        candidate.relative_to(jail)
    except ValueError as exc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"Path escapes jail ({jail}): {user_path}",
        ) from exc
    return candidate


def default_data_jail() -> Path:
    env = os.environ.get("GENESIS_DATA_JAIL", "").strip()
    if env:
        return Path(env).expanduser().resolve()
    # Default: cwd/genesis_data
    root = Path.cwd() / "genesis_data"
    root.mkdir(parents=True, exist_ok=True)
    return root.resolve()


def default_model_jail() -> Path:
    env = os.environ.get("GENESIS_MODEL_JAIL", "").strip()
    if env:
        return Path(env).expanduser().resolve()
    root = Path.cwd() / "genesis_models"
    root.mkdir(parents=True, exist_ok=True)
    return root.resolve()


def assert_safe_model_id(model_id: str) -> str:
    """Allow HuggingFace-style repo ids, or local paths under GENESIS_MODEL_JAIL."""
    mid = (model_id or "").strip()
    if not mid:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="model_id is required",
        )
    # HF hub style: org/name or plain name (no path separators beyond one slash)
    if "/" in mid and not mid.startswith((".", "/", "~")) and "\\" not in mid:
        parts = mid.split("/")
        if len(parts) == 2 and all(p and ".." not in p for p in parts):
            return mid
    # Local path — must stay under model jail
    if mid.startswith(("/", ".", "~")) or "\\" in mid or mid.count("/") > 1 or ".." in mid:
        jail = default_model_jail()
        safe = assert_path_in_jail(mid, jail)
        return str(safe)
    # Single-segment HF model id
    if ".." in mid or mid.startswith("."):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"Invalid model_id: {model_id}",
        )
    return mid


def resolve_trust_remote_code(requested: bool) -> bool:
    """Only honor trust_remote_code=True when GENESIS_ALLOW_TRUST_REMOTE_CODE=1."""
    if not requested:
        return False
    allow = os.environ.get("GENESIS_ALLOW_TRUST_REMOTE_CODE", "").strip().lower()
    if allow in ("1", "true", "yes"):
        return True
    raise HTTPException(
        status_code=status.HTTP_403_FORBIDDEN,
        detail="trust_remote_code=True requires GENESIS_ALLOW_TRUST_REMOTE_CODE=1",
    )
