from datetime import date, datetime
from typing import Dict, List, Literal, Optional
from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator


def _check_password_bytes(v: str) -> str:
    if len(v.encode("utf-8")) > 72:
        raise ValueError("密碼長度（UTF-8 編碼）不可超過 72 bytes")
    return v


# ===== Auth Schemas =====
class AuthStatusResponse(BaseModel):
    needs_setup: bool
    authenticated: bool
    user_id: Optional[int] = None
    username: Optional[str] = None
    is_admin: bool = False
    is_viewer: bool = False
    allow_public_registration: bool = True


class LoginRequest(BaseModel):
    username: str = Field(..., min_length=1, max_length=64)
    password: str = Field(..., min_length=4, max_length=72)

    @field_validator("password")
    @classmethod
    def _pw_len(cls, v: str) -> str:
        return _check_password_bytes(v)


class SetupRequest(BaseModel):
    username: str = Field(..., min_length=2, max_length=64)
    password: str = Field(..., min_length=6, max_length=72)

    @field_validator("password")
    @classmethod
    def _pw_len(cls, v: str) -> str:
        return _check_password_bytes(v)


class RegisterRequest(SetupRequest):
    pass


class ChangePasswordRequest(BaseModel):
    current_password: str = Field(..., min_length=1)
    new_password: str = Field(..., min_length=6, max_length=72)

    @field_validator("new_password")
    @classmethod
    def _pw_len(cls, v: str) -> str:
        return _check_password_bytes(v)


class TokenResponse(BaseModel):
    access_token: str
    token_type: str = "bearer"
    user_id: int = 0
    username: str
    is_admin: bool = False
    is_viewer: bool = False


class AdminUserSummary(BaseModel):
    id: int
    username: str
    is_admin: bool
    is_viewer: bool = False
    transaction_count: int = 0
    created_at: datetime


class AdminCreateUserRequest(BaseModel):
    username: str = Field(..., min_length=2, max_length=64)
    password: str = Field(..., min_length=6, max_length=72)
    is_admin: bool = False
    is_viewer: bool = False

    @field_validator("password")
    @classmethod
    def _pw_len(cls, v: str) -> str:
        return _check_password_bytes(v)


class AdminUpdateRoleRequest(BaseModel):
    is_admin: bool = False
    is_viewer: bool = False


class AdminResetPasswordRequest(BaseModel):
    new_password: str = Field(..., min_length=6, max_length=72)

    @field_validator("new_password")
    @classmethod
    def _pw_len(cls, v: str) -> str:
        return _check_password_bytes(v)


class AdminUserDetail(BaseModel):
    id: int
    username: str
    is_admin: bool
    is_viewer: bool = False
    created_at: datetime
    transaction_count: int = 0
    dividend_count: int = 0
    holdings_count: int = 0
    total_market_value_twd: float = 0.0
    net_assets_twd: float = 0.0
    total_liabilities_twd: float = 0.0
    unrealized_pnl_twd: float = 0.0
    unrealized_return_pct: float = 0.0
    margin_maintenance_ratio: Optional[float] = None
    has_risk_alert: bool = False
    last_trade_date: Optional[str] = None


class AdminOverviewResponse(BaseModel):
    generated_at: datetime
    total_users: int
    admin_count: int
    viewer_count: int = 0
    active_users_count: int
    total_transactions: int
    total_dividends: int
    total_aum_twd: float
    total_net_assets_twd: float
    total_liabilities_twd: float
    users_at_risk_count: int
    usd_twd_rate: float
    quotes_updated_at: datetime
    ai_provider: str
    ai_model: str
    ai_api_key_configured: bool
    auto_refresh_quotes_seconds: int
    auto_sync_dividends_seconds: int
    users: List[AdminUserDetail]


# ===== Account Schemas =====
AccountType = Literal["TW_BROKER", "TW_SUB_BROKER", "US_BROKER"]


class AccountBase(BaseModel):
    name: str = Field(..., min_length=1, max_length=100)
    account_type: AccountType
    currency: Literal["TWD", "USD"] = "TWD"
    note: Optional[str] = None

    tw_fee_rate: float = Field(default=0.001425, ge=0, le=0.1)
    tw_fee_discount: float = Field(default=0.28, ge=0, le=2.0)
    tw_min_fee: float = Field(default=20.0, ge=0)
    tw_odd_lot_min_fee: float = Field(default=1.0, ge=0)
    tw_tax_rate: float = Field(default=0.003, ge=0, le=0.1)
    tw_etf_tax_rate: float = Field(default=0.001, ge=0, le=0.1)

    us_fee_rate: float = Field(default=0.0015, ge=0, le=0.1)
    us_min_fee: float = Field(default=15.0, ge=0)
    us_fee_free: bool = False
    us_dividend_tax_rate: float = Field(default=0.30, ge=0, le=1.0)

    default_margin_rate: float = Field(default=0.0625, ge=0, le=1.0)
    default_pledge_rate: float = Field(default=0.025, ge=0, le=1.0)
    maintenance_alert_threshold: float = Field(default=150.0, ge=100.0, le=500.0)


class AccountCreate(AccountBase):
    pass


class AccountUpdate(BaseModel):
    name: Optional[str] = Field(default=None, min_length=1, max_length=100)
    account_type: Optional[AccountType] = None
    currency: Optional[Literal["TWD", "USD"]] = None
    note: Optional[str] = None

    tw_fee_rate: Optional[float] = Field(default=None, ge=0, le=0.1)
    tw_fee_discount: Optional[float] = Field(default=None, ge=0, le=2.0)
    tw_min_fee: Optional[float] = Field(default=None, ge=0)
    tw_odd_lot_min_fee: Optional[float] = Field(default=None, ge=0)
    tw_tax_rate: Optional[float] = Field(default=None, ge=0, le=0.1)
    tw_etf_tax_rate: Optional[float] = Field(default=None, ge=0, le=0.1)

    us_fee_rate: Optional[float] = Field(default=None, ge=0, le=0.1)
    us_min_fee: Optional[float] = Field(default=None, ge=0)
    us_fee_free: Optional[bool] = None
    us_dividend_tax_rate: Optional[float] = Field(default=None, ge=0, le=1.0)

    default_margin_rate: Optional[float] = Field(default=None, ge=0, le=1.0)
    default_pledge_rate: Optional[float] = Field(default=None, ge=0, le=1.0)
    maintenance_alert_threshold: Optional[float] = Field(default=None, ge=100.0, le=500.0)
    apply_to_existing: bool = False


class AccountRead(AccountBase):
    model_config = ConfigDict(from_attributes=True)
    id: int
    created_at: datetime


# ===== Transaction Schemas =====
TxType = Literal[
    "BUY",
    "SELL",
    "MARGIN_BUY",
    "MARGIN_SELL",
    "MARGIN_REPAY",
    "COLLATERAL_SET",
    "COLLATERAL_RELEASE",
    "PLEDGE_SET",
    "PLEDGE_RELEASE",
    "CAPITAL_REDUCTION",
    "MERGER_SWAP",
]


class TransactionBase(BaseModel):
    account_id: Optional[int] = None
    trade_date: date
    tx_type: TxType
    market: Literal["TW", "US"] = "TW"
    symbol: str = Field(..., min_length=1, max_length=32)
    name: Optional[str] = None
    is_etf: bool = False

    quantity: float = Field(..., ge=0)
    price: float = Field(default=0.0, ge=0)
    currency: Literal["TWD", "USD"] = "TWD"
    fx_rate: Optional[float] = Field(default=None, gt=0)

    fee: Optional[float] = Field(default=None, ge=0)
    tax: Optional[float] = Field(default=None, ge=0)
    actual_twd_amount: Optional[float] = Field(default=None, ge=0)

    margin_ratio: Optional[float] = Field(default=None, ge=0, le=1.0)
    self_funded_amount: Optional[float] = Field(default=None, ge=0)
    loan_amount: Optional[float] = Field(default=None, ge=0)
    interest_rate: Optional[float] = Field(default=None, ge=0, le=1.0)

    collateral_haircut: Optional[float] = Field(default=None, ge=0, le=1.0)
    target_symbol: Optional[str] = Field(default=None, max_length=32)
    target_name: Optional[str] = Field(default=None, max_length=128)
    note: Optional[str] = None

    @model_validator(mode="after")
    def _validate_quantity(self) -> "TransactionBase":
        if self.tx_type == "PLEDGE_RELEASE" and (self.loan_amount or 0.0) > 0:
            if self.quantity < 0:
                raise ValueError("解質股數不可為負數")
            return self
        if self.quantity <= 0:
            raise ValueError("股數必須大於 0")
        return self


class TransactionCreate(TransactionBase):
    pass


class TransactionUpdate(BaseModel):
    account_id: Optional[int] = None
    trade_date: Optional[date] = None
    tx_type: Optional[TxType] = None
    market: Optional[Literal["TW", "US"]] = None
    symbol: Optional[str] = Field(default=None, min_length=1, max_length=32)
    name: Optional[str] = None
    is_etf: Optional[bool] = None
    quantity: Optional[float] = Field(default=None, ge=0)
    price: Optional[float] = Field(default=None, ge=0)
    currency: Optional[Literal["TWD", "USD"]] = None
    fx_rate: Optional[float] = Field(default=None, gt=0)
    fee: Optional[float] = Field(default=None, ge=0)
    tax: Optional[float] = Field(default=None, ge=0)
    actual_twd_amount: Optional[float] = Field(default=None, ge=0)
    margin_ratio: Optional[float] = Field(default=None, ge=0, le=1.0)
    self_funded_amount: Optional[float] = Field(default=None, ge=0)
    loan_amount: Optional[float] = Field(default=None, ge=0)
    interest_rate: Optional[float] = Field(default=None, ge=0, le=1.0)
    collateral_haircut: Optional[float] = Field(default=None, ge=0, le=1.0)
    target_symbol: Optional[str] = Field(default=None, max_length=32)
    target_name: Optional[str] = Field(default=None, max_length=128)
    note: Optional[str] = None


class TransactionBulkUpdate(BaseModel):
    transaction_ids: List[int] = Field(..., min_length=1)
    account_id: Optional[int] = None
    recalculate_fee_tax: bool = False
    fee: Optional[float] = Field(default=None, ge=0)
    tax: Optional[float] = Field(default=None, ge=0)
    interest_rate: Optional[float] = Field(default=None, ge=0, le=1.0)
    collateral_haircut: Optional[float] = Field(default=None, ge=0, le=1.0)
    note: Optional[str] = None
    clear_note: bool = False


class TransactionBulkUpdateResponse(BaseModel):
    updated_count: int
    message: str


class TransactionRead(BaseModel):
    model_config = ConfigDict(from_attributes=True)
    id: int
    account_id: int
    account_name: Optional[str] = None
    trade_date: date
    tx_type: str
    market: str
    symbol: str
    name: Optional[str] = None
    is_etf: bool
    quantity: float
    price: float
    currency: str
    fx_rate: float
    fee: float
    tax: float
    actual_twd_amount: Optional[float] = None
    margin_ratio: Optional[float] = None
    self_funded_amount: Optional[float] = None
    loan_amount: Optional[float] = None
    interest_rate: Optional[float] = None
    collateral_haircut: Optional[float] = None
    target_symbol: Optional[str] = None
    target_name: Optional[str] = None
    note: Optional[str] = None
    created_at: datetime


# ===== Dividend Schemas =====
class DividendBase(BaseModel):
    account_id: Optional[int] = None
    pay_date: date
    dividend_type: Literal["CASH", "STOCK"] = "CASH"
    market: Literal["TW", "US"] = "TW"
    symbol: str = Field(..., min_length=1, max_length=32)
    name: Optional[str] = None
    currency: Literal["TWD", "USD"] = "TWD"
    gross_amount: float = Field(default=0.0, ge=0)
    tax_amount: Optional[float] = Field(default=None, ge=0)
    net_amount: Optional[float] = Field(default=None, ge=0)
    fx_rate: Optional[float] = Field(default=None, gt=0)
    net_amount_twd: Optional[float] = Field(default=None, ge=0)
    stock_shares: float = Field(default=0.0, ge=0)
    note: Optional[str] = None


class DividendCreate(DividendBase):
    pass


class DividendUpdate(BaseModel):
    account_id: Optional[int] = None
    pay_date: Optional[date] = None
    dividend_type: Optional[Literal["CASH", "STOCK"]] = None
    market: Optional[Literal["TW", "US"]] = None
    symbol: Optional[str] = None
    name: Optional[str] = None
    currency: Optional[Literal["TWD", "USD"]] = None
    gross_amount: Optional[float] = Field(default=None, ge=0)
    tax_amount: Optional[float] = Field(default=None, ge=0)
    net_amount: Optional[float] = Field(default=None, ge=0)
    fx_rate: Optional[float] = Field(default=None, gt=0)
    net_amount_twd: Optional[float] = Field(default=None, ge=0)
    stock_shares: Optional[float] = Field(default=None, ge=0)
    note: Optional[str] = None


class DividendRead(BaseModel):
    model_config = ConfigDict(from_attributes=True)
    id: int
    account_id: int
    account_name: Optional[str] = None
    pay_date: date
    dividend_type: str
    market: str
    symbol: str
    name: Optional[str] = None
    currency: str
    gross_amount: float
    tax_amount: float
    net_amount: float
    fx_rate: float
    net_amount_twd: float
    stock_shares: float
    note: Optional[str] = None
    created_at: datetime


# ===== Portfolio & Risk Schemas =====
class LotDetail(BaseModel):
    lot_id: str
    trade_date: date
    source: str  # BUY / MARGIN_BUY / MARGIN_REPAY / STOCK_DIVIDEND
    initial_qty: float
    remaining_qty: float
    unit_price_orig: float
    currency: str
    fx_rate: float
    remaining_cost_orig: float
    remaining_cost_twd: float
    avg_cost_twd: float
    remaining_loan_twd: float = 0.0
    interest_rate: float = 0.0
    accrued_interest_twd: float = 0.0
    holding_days: int = 0


class HoldingItem(BaseModel):
    account_id: int
    account_name: str
    account_type: str
    market: str
    symbol: str
    name: str
    position_type: Literal["CASH", "MARGIN"]
    currency: str

    quantity: float
    collateral_locked_qty: float = 0.0
    collateral_haircut: float = 0.0
    pledge_locked_qty: float = 0.0
    available_qty: float = 0.0

    avg_cost_orig: float
    avg_cost_twd: float
    total_cost_twd: float

    current_price: float
    prev_close: float
    fx_rate: float
    market_value_orig: float
    market_value_twd: float

    unrealized_pnl_twd: float
    unrealized_return_pct: float
    est_sell_fee_twd: float = 0.0
    est_sell_tax_twd: float = 0.0
    day_change_twd: float
    day_change_pct: float

    margin_loan_twd: float = 0.0
    pledge_loan_twd: float = 0.0
    accrued_interest_twd: float = 0.0
    weight_pct: float = 0.0

    lots: List[LotDetail] = []


class RiskAlert(BaseModel):
    scope: str  # OVERALL or account name
    account_id: Optional[int] = None
    metric: str  # MARGIN_RATIO or PLEDGE_RATIO
    current_ratio: float
    threshold: float
    message: str


class AccountRiskMetrics(BaseModel):
    account_id: int
    account_name: str
    alert_threshold: float

    margin_holdings_mv_twd: float
    collateral_effective_mv_twd: float
    margin_loan_twd: float
    margin_accrued_interest_twd: float
    margin_maintenance_ratio: Optional[float] = None
    margin_buffer_to_130_pct: Optional[float] = None

    pledge_collateral_mv_twd: float
    pledge_loan_twd: float
    pledge_accrued_interest_twd: float
    pledge_maintenance_ratio: Optional[float] = None
    pledge_buffer_to_130_pct: Optional[float] = None

    est_daily_interest_twd: float
    est_monthly_interest_twd: float
    is_alert: bool = False


class LeverageRiskSummary(BaseModel):
    margin_holdings_mv_twd: float
    collateral_effective_mv_twd: float
    total_margin_loan_twd: float
    margin_accrued_interest_twd: float
    margin_maintenance_ratio: Optional[float] = None
    margin_buffer_to_130_pct: Optional[float] = None

    pledge_collateral_mv_twd: float
    total_pledge_loan_twd: float
    pledge_accrued_interest_twd: float
    pledge_maintenance_ratio: Optional[float] = None
    pledge_buffer_to_130_pct: Optional[float] = None

    total_accrued_interest_twd: float
    total_liabilities_twd: float
    effective_leverage: Optional[float] = None
    est_daily_interest_twd: float
    est_monthly_interest_twd: float

    accounts: List[AccountRiskMetrics] = []
    alerts: List[RiskAlert] = []


class AllocationSlice(BaseModel):
    label: str
    value_twd: float
    pct: float


class PortfolioSummaryResponse(BaseModel):
    as_of: datetime
    usd_twd_rate: float
    quotes_updated_at: datetime

    total_market_value_twd: float
    total_liabilities_twd: float
    total_margin_loan_twd: float
    total_pledge_loan_twd: float
    total_accrued_interest_twd: float
    net_assets_twd: float

    remaining_cost_twd: float
    invested_capital_twd: float

    unrealized_pnl_twd: float
    est_sell_cost_twd: float = 0.0
    realized_pnl_twd: float
    total_dividends_twd: float

    total_pnl_excl_div_twd: float
    total_return_excl_div_pct: float
    total_pnl_incl_div_twd: float
    total_return_incl_div_pct: float

    day_change_twd: float
    day_change_pct: float
    day_change_date: Optional[date] = None

    risk: LeverageRiskSummary
    allocations: Dict[str, List[AllocationSlice]]
    holdings: List[HoldingItem]


class HistoryPoint(BaseModel):
    date: date
    total_market_value_twd: float
    total_debt_twd: float
    net_assets_twd: float
    invested_capital_twd: float
    return_excl_div_pct: float
    return_incl_div_pct: float
    nav_excl_div: float = 1.0
    nav_incl_div: float = 1.0
    daily_cash_flow_twd: float = 0.0
    cum_cash_dividends_twd: float = 0.0
    daily_pnl_twd: float = 0.0
    daily_pnl_incl_div_twd: float = 0.0
    daily_return_pct: float = 0.0
    daily_return_incl_div_pct: float = 0.0
    daily_paper_pnl_twd: float = 0.0
    daily_paper_return_pct: float = 0.0
    daily_mv_pnl_twd: float = 0.0
    daily_mv_return_pct: float = 0.0


class HistoryResponse(BaseModel):
    range_key: str
    starts_at_inception: bool = True
    points: List[HistoryPoint]


class RealizedStatsBucket(BaseModel):
    period: str  # YYYY-MM or YYYY
    realized_pnl_twd: float
    dividend_twd: float
    total_twd: float


class RealizedStatsResponse(BaseModel):
    granularity: Literal["monthly", "yearly"]
    buckets: List[RealizedStatsBucket]


class BenchmarkPoint(BaseModel):
    date: date
    portfolio_return_pct: float
    benchmark_return_pct: float
    portfolio_value_twd: float = 0.0
    shadow_value_twd: float = 0.0
    excess_value_twd: float = 0.0
    portfolio_drawdown_pct: float = 0.0
    benchmark_drawdown_pct: float = 0.0
    excess_return_pct: float = 0.0


class BenchmarkResponse(BaseModel):
    benchmark_symbol: str
    benchmark_name: str
    range_key: str
    include_dividends: bool
    methodology: str = "SHADOW_PORTFOLIO"
    start_date: Optional[date] = None
    end_date: Optional[date] = None
    trading_days: int = 0
    cash_flow_events_count: int = 0
    portfolio_period_return_pct: float
    benchmark_period_return_pct: float
    alpha_pct: float
    portfolio_final_value_twd: float = 0.0
    shadow_final_value_twd: float = 0.0
    excess_value_twd: float = 0.0
    net_invested_twd: float = 0.0
    portfolio_profit_twd: float = 0.0
    shadow_profit_twd: float = 0.0
    portfolio_xirr_pct: Optional[float] = None
    shadow_xirr_pct: Optional[float] = None
    portfolio_cagr_pct: Optional[float] = None
    benchmark_cagr_pct: Optional[float] = None
    portfolio_max_drawdown_pct: float = 0.0
    benchmark_max_drawdown_pct: float = 0.0
    portfolio_volatility_pct: Optional[float] = None
    benchmark_volatility_pct: Optional[float] = None
    portfolio_sharpe: Optional[float] = None
    benchmark_sharpe: Optional[float] = None
    beta: Optional[float] = None
    win_rate_pct: Optional[float] = None
    tracking_error_pct: Optional[float] = None
    information_ratio: Optional[float] = None
    points: List[BenchmarkPoint]


# ===== Batch Import Schemas =====
class ImportRowPreview(BaseModel):
    row_number: int
    record_kind: str  # TRANSACTION or DIVIDEND
    data: Dict[str, object]
    errors: List[str] = []


class ImportPreviewResponse(BaseModel):
    total_rows: int
    valid_rows: int
    invalid_rows: int
    rows: List[ImportRowPreview]


class ImportCommitResponse(BaseModel):
    imported_transactions: int
    imported_dividends: int
    errors: List[str] = []


# ===== AI Smart Import Schemas =====
class AIConvertedRow(BaseModel):
    trade_date: str
    tx_type: str
    market: Literal["TW", "US"] = "TW"
    symbol: str
    name: str = ""
    is_etf: bool = False
    quantity: float = 0.0
    price: float = 0.0
    currency: Literal["TWD", "USD"] = "TWD"
    fx_rate: float = 1.0
    fee: Optional[float] = None
    tax: Optional[float] = None
    actual_twd_amount: Optional[float] = None
    margin_ratio: Optional[float] = None
    self_funded_amount: Optional[float] = None
    loan_amount: Optional[float] = None
    interest_rate: Optional[float] = None
    collateral_haircut: Optional[float] = None
    note: str = ""
    errors: List[str] = []


class AIParseResponse(BaseModel):
    engine_used: str  # e.g. "gemini-4-hydrogen", "openai:gpt-4o-mini", or "smart_rules"
    summary: str
    detected_sources: List[str] = []
    warnings: List[str] = []
    total_rows: int
    valid_rows: int
    invalid_rows: int
    rows: List[AIConvertedRow]
    standard_csv: str = ""


class AICommitRequest(BaseModel):
    rows: List[AIConvertedRow]
    account_id: Optional[int] = None


# ===== Settings Schemas =====
class AppSettingsResponse(BaseModel):
    default_listed_haircut: float = 0.70
    default_otc_haircut: float = 0.60
    theme: str = "dark"
    color_scheme: Literal["tw", "us"] = "tw"
    display_currency: Literal["TWD", "USD", "NATIVE"] = "TWD"
    cost_basis_method: Literal["FIFO", "AVG"] = "FIFO"
    include_accrued_interest: bool = True
    quote_refresh_seconds: int = 15
    default_history_range: Literal["1M", "3M", "6M", "YTD", "1Y", "ALL"] = "ALL"
    default_allocation_tab: Literal["symbol", "market", "attribute"] = "symbol"
    default_benchmark_symbol: str = "^TWII"
    onboarding_broker_done: bool = False
    onboarding_completed: bool = False
    ai_provider: str = "gemini"
    ai_model: str = "gemini-4-hydrogen"
    ai_base_url: str = ""
    ai_api_key_configured: bool = False
    ai_api_key_masked: str = ""
    gemini_api_key_configured: bool = False


class AppSettingsUpdate(BaseModel):
    default_listed_haircut: Optional[float] = Field(default=None, ge=0.0, le=1.0)
    default_otc_haircut: Optional[float] = Field(default=None, ge=0.0, le=1.0)
    theme: Optional[Literal["dark", "light"]] = None
    color_scheme: Optional[Literal["tw", "us"]] = None
    display_currency: Optional[Literal["TWD", "USD", "NATIVE"]] = None
    cost_basis_method: Optional[Literal["FIFO", "AVG"]] = None
    include_accrued_interest: Optional[bool] = None
    quote_refresh_seconds: Optional[int] = Field(default=None, ge=0, le=3600)
    default_history_range: Optional[Literal["1M", "3M", "6M", "YTD", "1Y", "ALL"]] = None
    default_allocation_tab: Optional[Literal["symbol", "market", "attribute"]] = None
    default_benchmark_symbol: Optional[str] = Field(default=None, min_length=1, max_length=32)
    onboarding_broker_done: Optional[bool] = None
    onboarding_completed: Optional[bool] = None
    ai_provider: Optional[Literal["gemini", "openai_compatible"]] = None
    ai_model: Optional[str] = None
    ai_base_url: Optional[str] = None
    ai_api_key: Optional[str] = None
    gemini_api_key: Optional[str] = None


class RestoreBackupResponse(BaseModel):
    restored_accounts: int
    restored_transactions: int
    restored_dividends: int
    message: str


class AITestResponse(BaseModel):
    ok: bool
    provider: str
    model: str
    message: str


class StockSearchItem(BaseModel):
    symbol: str
    name: str
    market: Literal["TW", "US", "USER"]
    is_etf: bool = False
    exchange: Optional[str] = None


class LiveQuoteResponse(BaseModel):
    symbol: str
    name: str
    market: Literal["TW", "US"]
    currency: Literal["TWD", "USD"]
    price: float
    prev_close: float
    usd_twd_rate: float
    source: str
    updated_at: datetime


# ===== Paper Trading (模擬交易：基於目前持倉的模擬影響) Schemas =====
class PaperOrderCreate(BaseModel):
    side: Literal["BUY", "SELL"]
    symbol: str = Field(..., min_length=1, max_length=32)
    name: Optional[str] = Field(default=None, max_length=128)
    market: Optional[Literal["TW", "US"]] = None
    is_etf: Optional[bool] = None
    quantity: float = Field(..., gt=0)
    price: Optional[float] = Field(default=None, gt=0)
    fx_rate: Optional[float] = Field(default=None, gt=0)
    account_id: Optional[int] = None
    note: Optional[str] = Field(default=None, max_length=200)


class PaperResetRequest(BaseModel):
    pass


class PaperOrderRead(BaseModel):
    id: str
    executed_at: str
    side: Literal["BUY", "SELL"]
    market: Literal["TW", "US"]
    symbol: str
    name: str
    is_etf: bool
    quantity: float
    price: float
    currency: Literal["TWD", "USD"]
    fx_rate: float
    fee: float
    tax: float
    total_twd: float
    realized_pnl_twd: Optional[float] = None
    note: str = ""


class PaperPortfolioMetrics(BaseModel):
    total_market_value_twd: float
    total_cost_twd: float
    total_est_sell_cost_twd: float
    unrealized_pnl_twd: float
    unrealized_return_pct: float
    day_change_twd: float
    day_change_pct: float
    holdings_count: int
    tw_weight_pct: float
    us_weight_pct: float


class PaperHoldingRead(BaseModel):
    market: Literal["TW", "US"]
    symbol: str
    name: str
    is_etf: bool
    currency: Literal["TWD", "USD"]
    status: Literal["UNCHANGED", "ADDED", "REDUCED", "NEW", "CLOSED"]
    # Current real baseline
    baseline_quantity: float
    baseline_avg_cost_orig: float
    baseline_avg_cost_twd: float
    baseline_total_cost_twd: float
    baseline_market_value_twd: float
    baseline_unrealized_pnl_twd: float
    baseline_unrealized_return_pct: float
    baseline_weight_pct: float
    # After simulated trades
    quantity: float
    avg_cost_orig: float
    avg_cost_twd: float
    total_cost_twd: float
    current_price: float
    prev_close: float
    fx_rate: float
    market_value_orig: float
    market_value_twd: float
    est_sell_fee_twd: float
    est_sell_tax_twd: float
    unrealized_pnl_twd: float
    unrealized_return_pct: float
    day_change_twd: float
    day_change_pct: float
    weight_pct: float
    # Deltas (after - before)
    delta_quantity: float
    delta_avg_cost_orig: float
    delta_avg_cost_pct: float
    delta_cost_twd: float
    delta_market_value_twd: float
    delta_unrealized_pnl_twd: float
    delta_unrealized_return_pct: float
    delta_weight_pct: float
    simulated_realized_pnl_twd: float


class PaperSummaryResponse(BaseModel):
    usd_twd_rate: float
    quotes_updated_at: datetime
    baseline: PaperPortfolioMetrics
    simulated: PaperPortfolioMetrics
    delta_market_value_twd: float
    delta_market_value_pct: float
    delta_cost_twd: float
    delta_unrealized_pnl_twd: float
    delta_unrealized_return_pct: float
    delta_day_change_twd: float
    total_buy_amount_twd: float
    total_sell_proceeds_twd: float
    net_cash_flow_twd: float
    simulated_realized_pnl_twd: float
    total_pnl_impact_twd: float
    total_orders_count: int
    changed_holdings_count: int
    closed_trades_count: int
    win_trades_count: int
    loss_trades_count: int
    warnings: List[str] = []
    holdings: List[PaperHoldingRead]
    orders: List[PaperOrderRead]
