import os
import threading
import time
from collections import defaultdict, deque
from datetime import datetime, timedelta, timezone
from typing import Deque, Dict, Optional, Tuple

import bcrypt
from fastapi import Cookie, Depends, Header, HTTPException, Query, Request, Response, status
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from jose import JWTError, jwt
from sqlalchemy.orm import Session

from app.config import get_settings
from app.database import get_db
from app.models import User

COOKIE_NAME = "access_token"
bearer_scheme = HTTPBearer(auto_error=False)

_RATE_LIMIT_LOCK = threading.Lock()
_RATE_LIMIT_BUCKETS: Dict[Tuple[str, str], Deque[float]] = defaultdict(deque)


def reset_rate_limit_buckets() -> None:
    with _RATE_LIMIT_LOCK:
        _RATE_LIMIT_BUCKETS.clear()


def check_rate_limit(
    request: Request,
    scope: str,
    max_requests: int = 20,
    window_seconds: int = 60,
    force: bool = False,
) -> None:
    """Simple per-IP sliding-window rate limiter for auth & AI endpoints."""
    cfg = get_settings()
    if not force and (not cfg.rate_limit_enabled or os.environ.get("PYTEST_CURRENT_TEST")):
        return
    client_ip = (
        (request.headers.get("x-forwarded-for") or "").split(",")[0].strip()
        or (request.client.host if request.client else "unknown")
    )
    now = time.monotonic()
    key = (scope, client_ip)
    with _RATE_LIMIT_LOCK:
        bucket = _RATE_LIMIT_BUCKETS[key]
        cutoff = now - window_seconds
        while bucket and bucket[0] < cutoff:
            bucket.popleft()
        if len(bucket) >= max_requests:
            raise HTTPException(
                status_code=status.HTTP_429_TOO_MANY_REQUESTS,
                detail="請求過於頻繁，請稍後再試",
            )
        bucket.append(now)


def hash_password(password: str) -> str:
    pw_bytes = password.encode("utf-8")
    if len(pw_bytes) > 72:
        raise ValueError("密碼長度（UTF-8 編碼）不可超過 72 bytes")
    salt = bcrypt.gensalt()
    return bcrypt.hashpw(pw_bytes, salt).decode("utf-8")


def verify_password(plain_password: str, hashed_password: str) -> bool:
    try:
        pw_bytes = plain_password.encode("utf-8")
        if len(pw_bytes) > 72:
            return False
        return bcrypt.checkpw(pw_bytes, hashed_password.encode("utf-8"))
    except Exception:
        return False


def create_access_token(subject: str, expires_delta: Optional[timedelta] = None) -> str:
    settings = get_settings()
    expire = datetime.now(timezone.utc) + (expires_delta or timedelta(minutes=settings.jwt_expire_minutes))
    payload = {"sub": subject, "exp": expire}
    return jwt.encode(payload, settings.jwt_secret_key, algorithm=settings.jwt_algorithm)


def decode_access_token(token: str) -> Optional[str]:
    settings = get_settings()
    try:
        payload = jwt.decode(token, settings.jwt_secret_key, algorithms=[settings.jwt_algorithm])
        return payload.get("sub")
    except JWTError:
        return None


def _effective_cookie_samesite() -> str:
    settings = get_settings()
    val = (settings.cookie_samesite or "lax").strip().lower()
    if val not in ("lax", "strict", "none"):
        val = "lax"
    # Browsers reject SameSite=None without Secure=True
    if val == "none" and not settings.cookie_secure:
        return "lax"
    return val


def set_auth_cookie(response: Response, token: str) -> None:
    settings = get_settings()
    response.set_cookie(
        key=COOKIE_NAME,
        value=token,
        httponly=True,
        secure=settings.cookie_secure,
        samesite=_effective_cookie_samesite(),
        max_age=settings.jwt_expire_minutes * 60,
        path="/",
    )


def clear_auth_cookie(response: Response) -> None:
    settings = get_settings()
    response.delete_cookie(
        key=COOKIE_NAME,
        path="/",
        httponly=True,
        secure=settings.cookie_secure,
        samesite=_effective_cookie_samesite(),
    )


def extract_token(
    credentials: Optional[HTTPAuthorizationCredentials] = Depends(bearer_scheme),
    access_token: Optional[str] = Cookie(default=None),
) -> Optional[str]:
    if credentials and credentials.credentials:
        return credentials.credentials
    return access_token


def get_optional_user(
    token: Optional[str] = Depends(extract_token),
    db: Session = Depends(get_db),
) -> Optional[User]:
    if not token:
        return None
    username = decode_access_token(token)
    if not username:
        return None
    return db.query(User).filter(User.username == username).first()


def get_current_user(
    user: Optional[User] = Depends(get_optional_user),
) -> User:
    if user is None:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="尚未登入或登入憑證已過期",
            headers={"WWW-Authenticate": "Bearer"},
        )
    return user


def require_admin(
    current_user: User = Depends(get_current_user),
) -> User:
    if not current_user.is_admin:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="僅管理員可存取此功能",
        )
    return current_user


def require_admin_or_viewer(
    current_user: User = Depends(get_current_user),
) -> User:
    if not (current_user.is_admin or current_user.is_viewer):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="僅管理員或檢視者可存取此功能",
        )
    return current_user


def get_effective_user(
    request: Request,
    x_act_as_user_id: Optional[int] = Header(default=None, alias="X-Act-As-User-Id"),
    act_as_user_id: Optional[int] = Query(default=None),
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> User:
    """
    Resolve the target user whose portfolio data is being accessed.
    Admins and Viewers can pass X-Act-As-User-Id header (or act_as_user_id query param for file downloads)
    to switch to any registered user's page while preserving their session.
    Viewers can freely read and edit their own account, but are strictly read-only when inspecting
    another user's account (blocked from all mutating endpoints except live quote refresh).
    """
    target_id = x_act_as_user_id if x_act_as_user_id is not None else act_as_user_id
    if target_id is None or target_id == current_user.id:
        return current_user
    if not (current_user.is_admin or current_user.is_viewer):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="僅管理員或檢視者可切換檢視其他用戶頁面",
        )
    if current_user.is_viewer and not current_user.is_admin:
        if request.method.upper() not in ("GET", "HEAD", "OPTIONS") and not request.url.path.endswith(
            "/api/portfolio/refresh"
        ):
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="檢視者角色檢視其他用戶時僅供唯讀，無法進行新增、修改或刪除操作",
            )
    target = db.query(User).filter(User.id == target_id).first()
    if target is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="找不到指定用戶",
        )
    return target
