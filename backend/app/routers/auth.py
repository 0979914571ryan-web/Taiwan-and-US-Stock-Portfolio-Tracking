import time
from typing import Callable, List, Optional, TypeVar
from fastapi import APIRouter, Depends, HTTPException, Request, Response, status
from sqlalchemy import func
from sqlalchemy.exc import InterfaceError, OperationalError
from sqlalchemy.orm import Session

from app.auth import (
    check_rate_limit,
    clear_auth_cookie,
    create_access_token,
    get_current_user,
    get_optional_user,
    hash_password,
    require_admin_or_viewer,
    set_auth_cookie,
    verify_password,
)
from app.config import get_settings
from app.database import engine, get_db
from app.models import Account, Transaction, User
from app.schemas import (
    AdminUserSummary,
    AuthStatusResponse,
    ChangePasswordRequest,
    LoginRequest,
    RegisterRequest,
    SetupRequest,
    TokenResponse,
)

router = APIRouter(prefix="/api/auth", tags=["auth"])

_T = TypeVar("_T")


def _run_with_db_retry(db: Session, fn: Callable[[], _T], retries: int = 1, delay_sec: float = 0.6) -> _T:
    """Retry transient DB disconnects once (common on serverless Postgres cold-start wakeups)."""
    for attempt in range(retries + 1):
        try:
            return fn()
        except (OperationalError, InterfaceError) as exc:
            err_lower = str(exc).lower()
            if "exceeded the quota" in err_lower or "compute time quota" in err_lower or attempt >= retries:
                raise
            try:
                db.rollback()
                db.close()
                engine.dispose()
            except Exception:
                pass
            time.sleep(delay_sec)
    return fn()


@router.get("/status", response_model=AuthStatusResponse)
def auth_status(
    db: Session = Depends(get_db),
    current_user: Optional[User] = Depends(get_optional_user),
):
    user_count = _run_with_db_retry(db, lambda: db.query(User).count())
    return AuthStatusResponse(
        needs_setup=(user_count == 0),
        authenticated=(current_user is not None),
        user_id=current_user.id if current_user else None,
        username=current_user.username if current_user else None,
        is_admin=bool(current_user.is_admin) if current_user else False,
        is_viewer=bool(current_user.is_viewer) if current_user else False,
        allow_public_registration=bool(get_settings().allow_public_registration),
    )


@router.post("/setup", response_model=TokenResponse, status_code=status.HTTP_201_CREATED)
def initial_setup(
    payload: SetupRequest,
    response: Response,
    db: Session = Depends(get_db),
):
    if db.query(User).count() > 0:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="系統已完成初始管理員設定，請直接登入或註冊新帳號",
        )
    user = User(
        username=payload.username.strip(),
        password_hash=hash_password(payload.password),
        is_admin=True,
    )
    db.add(user)
    db.commit()
    db.refresh(user)

    token = create_access_token(user.username)
    set_auth_cookie(response, token)
    return TokenResponse(
        access_token=token,
        user_id=user.id,
        username=user.username,
        is_admin=user.is_admin,
        is_viewer=bool(user.is_viewer),
    )


@router.post("/register", response_model=TokenResponse, status_code=status.HTTP_201_CREATED)
def register_user(
    payload: RegisterRequest,
    request: Request,
    response: Response,
    db: Session = Depends(get_db),
):
    check_rate_limit(request, scope="auth_register", max_requests=10, window_seconds=60)
    is_first_user = db.query(User).count() == 0
    if not is_first_user and not get_settings().allow_public_registration:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="目前系統已關閉自助註冊，請洽管理員協助建立帳號",
        )
    username = payload.username.strip()
    if len(username) < 2:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="帳號名稱至少需要 2 個字元",
        )
    existing = db.query(User).filter(func.lower(User.username) == username.lower()).first()
    if existing:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"帳號「{username}」已被註冊，請改用其他名稱",
        )

    user = User(
        username=username,
        password_hash=hash_password(payload.password),
        is_admin=is_first_user,
    )
    db.add(user)
    db.commit()
    db.refresh(user)

    token = create_access_token(user.username)
    set_auth_cookie(response, token)
    return TokenResponse(
        access_token=token,
        user_id=user.id,
        username=user.username,
        is_admin=user.is_admin,
        is_viewer=bool(user.is_viewer),
    )


@router.post("/login", response_model=TokenResponse)
def login(
    payload: LoginRequest,
    request: Request,
    response: Response,
    db: Session = Depends(get_db),
):
    check_rate_limit(request, scope="auth_login", max_requests=20, window_seconds=60)
    username = payload.username.strip()
    user = _run_with_db_retry(db, lambda: db.query(User).filter(User.username == username).first())
    if not user or not verify_password(payload.password, user.password_hash):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="帳號或密碼錯誤",
        )
    token = create_access_token(user.username)
    set_auth_cookie(response, token)
    return TokenResponse(
        access_token=token,
        user_id=user.id,
        username=user.username,
        is_admin=user.is_admin,
        is_viewer=bool(user.is_viewer),
    )


@router.post("/logout")
def logout(response: Response):
    clear_auth_cookie(response)
    return {"message": "已登出"}


@router.post("/change-password")
def change_password(
    payload: ChangePasswordRequest,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    if not verify_password(payload.current_password, current_user.password_hash):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="目前密碼不正確",
        )
    current_user.password_hash = hash_password(payload.new_password)
    db.commit()
    return {"message": "密碼已更新"}


@router.get("/users", response_model=List[AdminUserSummary])
def list_users_for_admin(
    db: Session = Depends(get_db),
    _: User = Depends(require_admin_or_viewer),
):
    """Admin/Viewer endpoint listing all registered users and their transaction counts."""
    users = db.query(User).order_by(User.is_admin.desc(), User.is_viewer.desc(), User.id.asc()).all()
    tx_counts = dict(
        db.query(Account.user_id, func.count(Transaction.id))
        .join(Transaction, Transaction.account_id == Account.id)
        .group_by(Account.user_id)
        .all()
    )
    return [
        AdminUserSummary(
            id=u.id,
            username=u.username,
            is_admin=bool(u.is_admin),
            is_viewer=bool(u.is_viewer),
            transaction_count=int(tx_counts.get(u.id, 0)),
            created_at=u.created_at,
        )
        for u in users
    ]
