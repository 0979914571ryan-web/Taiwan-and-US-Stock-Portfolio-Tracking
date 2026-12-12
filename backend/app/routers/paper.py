from fastapi import APIRouter, Depends, HTTPException, Query, status
from sqlalchemy.orm import Session

from app.auth import get_effective_user
from app.database import get_db
from app.models import User
from app.schemas import (
    PaperCashAdjustRequest,
    PaperOrderCreate,
    PaperResetRequest,
    PaperSummaryResponse,
)
from app.services.market_data import MarketDataProvider, get_market_data_provider
from app.services.paper_trading import (
    PaperTradingError,
    adjust_paper_cash,
    build_paper_summary,
    delete_paper_order,
    place_paper_order,
    reset_paper_account,
)

router = APIRouter(prefix="/api/paper", tags=["paper"])


@router.get("/summary", response_model=PaperSummaryResponse)
def get_paper_summary(
    force_refresh: bool = Query(default=False),
    db: Session = Depends(get_db),
    provider: MarketDataProvider = Depends(get_market_data_provider),
    effective_user: User = Depends(get_effective_user),
):
    return build_paper_summary(db, provider, effective_user.id, force_refresh=force_refresh)


@router.post("/orders", response_model=PaperSummaryResponse, status_code=status.HTTP_201_CREATED)
def create_paper_order(
    payload: PaperOrderCreate,
    db: Session = Depends(get_db),
    provider: MarketDataProvider = Depends(get_market_data_provider),
    effective_user: User = Depends(get_effective_user),
):
    try:
        return place_paper_order(db, provider, effective_user.id, payload)
    except PaperTradingError as exc:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc))


@router.delete("/orders/{order_id}", response_model=PaperSummaryResponse)
def remove_paper_order(
    order_id: str,
    db: Session = Depends(get_db),
    provider: MarketDataProvider = Depends(get_market_data_provider),
    effective_user: User = Depends(get_effective_user),
):
    try:
        return delete_paper_order(db, provider, effective_user.id, order_id)
    except PaperTradingError as exc:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc))


@router.post("/cash", response_model=PaperSummaryResponse)
def update_paper_cash(
    payload: PaperCashAdjustRequest,
    db: Session = Depends(get_db),
    provider: MarketDataProvider = Depends(get_market_data_provider),
    effective_user: User = Depends(get_effective_user),
):
    try:
        return adjust_paper_cash(db, provider, effective_user.id, payload.amount_twd)
    except PaperTradingError as exc:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc))


@router.post("/reset", response_model=PaperSummaryResponse)
def reset_paper(
    payload: PaperResetRequest,
    db: Session = Depends(get_db),
    provider: MarketDataProvider = Depends(get_market_data_provider),
    effective_user: User = Depends(get_effective_user),
):
    return reset_paper_account(db, provider, effective_user.id, payload.initial_cash_twd)
