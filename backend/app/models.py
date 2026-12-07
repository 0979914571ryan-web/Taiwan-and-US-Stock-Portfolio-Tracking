from datetime import date, datetime, timezone
from typing import Optional
from sqlalchemy import (
    Boolean,
    Date,
    DateTime,
    Float,
    ForeignKey,
    Index,
    Integer,
    String,
    Text,
    UniqueConstraint,
)
from sqlalchemy.orm import Mapped, mapped_column, relationship
from app.database import Base


def _utcnow() -> datetime:
    return datetime.now(timezone.utc).replace(tzinfo=None)


class User(Base):
    __tablename__ = "users"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, index=True)
    username: Mapped[str] = mapped_column(String(64), unique=True, nullable=False, index=True)
    password_hash: Mapped[str] = mapped_column(String(255), nullable=False)
    is_admin: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)
    is_viewer: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=_utcnow)

    accounts: Mapped[list["Account"]] = relationship(
        "Account", back_populates="user", cascade="all, delete-orphan"
    )


class AppSetting(Base):
    __tablename__ = "app_settings"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    key: Mapped[str] = mapped_column(String(64), unique=True, nullable=False, index=True)
    value: Mapped[str] = mapped_column(Text, nullable=False)
    updated_at: Mapped[datetime] = mapped_column(
        DateTime, default=_utcnow, onupdate=_utcnow
    )


class Account(Base):
    """
    投資帳戶：
    - TW_BROKER: 台股券商
    - TW_SUB_BROKER: 台股複委託（美股）
    - US_BROKER: 海外美股券商
    """

    __tablename__ = "accounts"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, index=True)
    user_id: Mapped[Optional[int]] = mapped_column(
        Integer, ForeignKey("users.id", ondelete="CASCADE"), nullable=True, index=True
    )
    name: Mapped[str] = mapped_column(String(100), nullable=False)
    account_type: Mapped[str] = mapped_column(String(32), nullable=False)  # TW_BROKER / TW_SUB_BROKER / US_BROKER
    currency: Mapped[str] = mapped_column(String(8), nullable=False, default="TWD")  # TWD / USD
    note: Mapped[Optional[str]] = mapped_column(Text, nullable=True)

    # 台股參數
    tw_fee_rate: Mapped[float] = mapped_column(Float, nullable=False, default=0.001425)
    tw_fee_discount: Mapped[float] = mapped_column(Float, nullable=False, default=0.28)  # 2.8折 = 0.28
    tw_min_fee: Mapped[float] = mapped_column(Float, nullable=False, default=20.0)
    tw_odd_lot_min_fee: Mapped[float] = mapped_column(Float, nullable=False, default=1.0)
    tw_tax_rate: Mapped[float] = mapped_column(Float, nullable=False, default=0.003)
    tw_etf_tax_rate: Mapped[float] = mapped_column(Float, nullable=False, default=0.001)

    # 美股參數（複委託 / 海外券商）
    us_fee_rate: Mapped[float] = mapped_column(Float, nullable=False, default=0.0015)
    us_min_fee: Mapped[float] = mapped_column(Float, nullable=False, default=15.0)
    us_fee_free: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)
    us_dividend_tax_rate: Mapped[float] = mapped_column(Float, nullable=False, default=0.30)

    # 融資與質押參數
    default_margin_rate: Mapped[float] = mapped_column(Float, nullable=False, default=0.0625)  # 年利率 6.25%
    default_pledge_rate: Mapped[float] = mapped_column(Float, nullable=False, default=0.025)   # 年利率 2.5%
    maintenance_alert_threshold: Mapped[float] = mapped_column(Float, nullable=False, default=150.0)  # 150%

    created_at: Mapped[datetime] = mapped_column(DateTime, default=_utcnow)

    user: Mapped[Optional["User"]] = relationship("User", back_populates="accounts")
    transactions: Mapped[list["Transaction"]] = relationship(
        "Transaction", back_populates="account", cascade="all, delete-orphan"
    )
    dividends: Mapped[list["Dividend"]] = relationship(
        "Dividend", back_populates="account", cascade="all, delete-orphan"
    )

    __table_args__ = (
        UniqueConstraint("user_id", "name", name="uq_account_user_name"),
    )


class Transaction(Base):
    """
    交易與部位事件：
    tx_type:
      - BUY: 現股買進
      - SELL: 現股賣出
      - MARGIN_BUY: 融資買進
      - MARGIN_SELL: 融資賣出
      - MARGIN_REPAY: 融資現償
      - COLLATERAL_SET: 現股抵繳設定
      - COLLATERAL_RELEASE: 現股抵繳解除
      - PLEDGE_SET: 股票質押
      - PLEDGE_RELEASE: 股票解質
      - CAPITAL_REDUCTION: 現金減資（減少股數並退還免稅本金，保留原始持有日）
      - MERGER_SWAP: 併購換股／更名換代號（保留原始成本與持有日轉入新標的）
    """

    __tablename__ = "transactions"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, index=True)
    account_id: Mapped[int] = mapped_column(Integer, ForeignKey("accounts.id", ondelete="CASCADE"), nullable=False, index=True)
    trade_date: Mapped[date] = mapped_column(Date, nullable=False, index=True)
    tx_type: Mapped[str] = mapped_column(String(32), nullable=False, index=True)
    market: Mapped[str] = mapped_column(String(8), nullable=False, default="TW")  # TW / US
    symbol: Mapped[str] = mapped_column(String(32), nullable=False, index=True)
    name: Mapped[Optional[str]] = mapped_column(String(128), nullable=True)
    is_etf: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)

    quantity: Mapped[float] = mapped_column(Float, nullable=False, default=0.0)
    price: Mapped[float] = mapped_column(Float, nullable=False, default=0.0)  # 原幣單價
    currency: Mapped[str] = mapped_column(String(8), nullable=False, default="TWD")  # TWD / USD
    fx_rate: Mapped[float] = mapped_column(Float, nullable=False, default=1.0)  # 成交匯率 USD/TWD (台幣為 1.0)

    fee: Mapped[float] = mapped_column(Float, nullable=False, default=0.0)  # 原幣手續費
    tax: Mapped[float] = mapped_column(Float, nullable=False, default=0.0)  # 原幣證交稅
    actual_twd_amount: Mapped[Optional[float]] = mapped_column(Float, nullable=True)  # 選填：實際台幣扣款/入帳金額（含手續費稅金）

    # 融資專用欄位
    margin_ratio: Mapped[Optional[float]] = mapped_column(Float, nullable=True)       # 融資成數 e.g. 0.6
    self_funded_amount: Mapped[Optional[float]] = mapped_column(Float, nullable=True) # 自備款 (TWD)
    loan_amount: Mapped[Optional[float]] = mapped_column(Float, nullable=True)        # 融資/質押借款金額 (TWD)
    interest_rate: Mapped[Optional[float]] = mapped_column(Float, nullable=True)      # 單筆年利率 e.g. 0.0625

    # 現股抵繳專用欄位
    collateral_haircut: Mapped[Optional[float]] = mapped_column(Float, nullable=True)  # 抵繳折數/擔保比率 e.g. 0.70 / 0.60

    # 企業行動（併購換股／更名換代號）目標標的欄位
    target_symbol: Mapped[Optional[str]] = mapped_column(String(32), nullable=True)
    target_name: Mapped[Optional[str]] = mapped_column(String(128), nullable=True)

    note: Mapped[Optional[str]] = mapped_column(Text, nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=_utcnow)

    account: Mapped["Account"] = relationship("Account", back_populates="transactions")

    __table_args__ = (
        Index("ix_transactions_acct_sym_date", "account_id", "symbol", "trade_date"),
    )


class Dividend(Base):
    """
    股利紀錄：
    - CASH: 現金股利（含幣別、稅前、預扣稅、實領、匯率）
    - STOCK: 台股股票股利（配股，增加零成本 FIFO 批次）
    """

    __tablename__ = "dividends"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, index=True)
    account_id: Mapped[int] = mapped_column(Integer, ForeignKey("accounts.id", ondelete="CASCADE"), nullable=False, index=True)
    pay_date: Mapped[date] = mapped_column(Date, nullable=False, index=True)
    dividend_type: Mapped[str] = mapped_column(String(16), nullable=False, default="CASH")  # CASH / STOCK
    market: Mapped[str] = mapped_column(String(8), nullable=False, default="TW")  # TW / US
    symbol: Mapped[str] = mapped_column(String(32), nullable=False, index=True)
    name: Mapped[Optional[str]] = mapped_column(String(128), nullable=True)

    currency: Mapped[str] = mapped_column(String(8), nullable=False, default="TWD")
    gross_amount: Mapped[float] = mapped_column(Float, nullable=False, default=0.0)
    tax_amount: Mapped[float] = mapped_column(Float, nullable=False, default=0.0)
    net_amount: Mapped[float] = mapped_column(Float, nullable=False, default=0.0)
    fx_rate: Mapped[float] = mapped_column(Float, nullable=False, default=1.0)
    net_amount_twd: Mapped[float] = mapped_column(Float, nullable=False, default=0.0)

    # 股票股利股數
    stock_shares: Mapped[float] = mapped_column(Float, nullable=False, default=0.0)

    note: Mapped[Optional[str]] = mapped_column(Text, nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=_utcnow)

    account: Mapped["Account"] = relationship("Account", back_populates="dividends")

    __table_args__ = (
        Index("ix_dividends_acct_sym_date", "account_id", "symbol", "pay_date"),
    )


class MarketPriceCache(Base):
    """歷史每日收盤價與匯率快取表，避免重複向外部 API 下載"""

    __tablename__ = "market_price_cache"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    symbol: Mapped[str] = mapped_column(String(32), nullable=False, index=True)
    price_date: Mapped[date] = mapped_column(Date, nullable=False, index=True)
    close_price: Mapped[float] = mapped_column(Float, nullable=False)
    updated_at: Mapped[datetime] = mapped_column(
        DateTime, default=_utcnow, onupdate=_utcnow
    )

    __table_args__ = (
        UniqueConstraint("symbol", "price_date", name="uq_market_price_symbol_date"),
    )


class MarketDividendCache(Base):
    """歷史除息每股現金股利快取表，防止外部 API 瞬斷造成股利同步遺漏"""

    __tablename__ = "market_dividend_cache"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    symbol: Mapped[str] = mapped_column(String(32), nullable=False, index=True)
    ex_date: Mapped[date] = mapped_column(Date, nullable=False, index=True)
    per_share: Mapped[float] = mapped_column(Float, nullable=False)
    updated_at: Mapped[datetime] = mapped_column(
        DateTime, default=_utcnow, onupdate=_utcnow
    )

    __table_args__ = (
        UniqueConstraint("symbol", "ex_date", name="uq_market_div_symbol_date"),
    )
