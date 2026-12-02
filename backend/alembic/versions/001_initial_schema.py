"""Initial schema

Revision ID: 001_initial
Revises:
Create Date: 2026-11-29
"""
from typing import Sequence, Union
from alembic import op
import sqlalchemy as sa

revision: str = "001_initial"
down_revision: Union[str, None] = None
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.create_table(
        "users",
        sa.Column("id", sa.Integer(), primary_key=True),
        sa.Column("username", sa.String(64), nullable=False, unique=True),
        sa.Column("password_hash", sa.String(255), nullable=False),
        sa.Column("created_at", sa.DateTime(), nullable=True),
    )
    op.create_index("ix_users_username", "users", ["username"], unique=True)

    op.create_table(
        "app_settings",
        sa.Column("id", sa.Integer(), primary_key=True),
        sa.Column("key", sa.String(64), nullable=False, unique=True),
        sa.Column("value", sa.Text(), nullable=False),
        sa.Column("updated_at", sa.DateTime(), nullable=True),
    )
    op.create_index("ix_app_settings_key", "app_settings", ["key"], unique=True)

    op.create_table(
        "accounts",
        sa.Column("id", sa.Integer(), primary_key=True),
        sa.Column("name", sa.String(100), nullable=False, unique=True),
        sa.Column("account_type", sa.String(32), nullable=False),
        sa.Column("currency", sa.String(8), nullable=False, server_default="TWD"),
        sa.Column("note", sa.Text(), nullable=True),
        sa.Column("tw_fee_rate", sa.Float(), nullable=False, server_default="0.001425"),
        sa.Column("tw_fee_discount", sa.Float(), nullable=False, server_default="0.28"),
        sa.Column("tw_min_fee", sa.Float(), nullable=False, server_default="20.0"),
        sa.Column("tw_odd_lot_min_fee", sa.Float(), nullable=False, server_default="1.0"),
        sa.Column("tw_tax_rate", sa.Float(), nullable=False, server_default="0.003"),
        sa.Column("tw_etf_tax_rate", sa.Float(), nullable=False, server_default="0.001"),
        sa.Column("us_fee_rate", sa.Float(), nullable=False, server_default="0.0015"),
        sa.Column("us_min_fee", sa.Float(), nullable=False, server_default="15.0"),
        sa.Column("us_fee_free", sa.Boolean(), nullable=False, server_default=sa.false()),
        sa.Column("us_dividend_tax_rate", sa.Float(), nullable=False, server_default="0.30"),
        sa.Column("default_margin_rate", sa.Float(), nullable=False, server_default="0.0625"),
        sa.Column("default_pledge_rate", sa.Float(), nullable=False, server_default="0.025"),
        sa.Column("maintenance_alert_threshold", sa.Float(), nullable=False, server_default="150.0"),
        sa.Column("created_at", sa.DateTime(), nullable=True),
    )

    op.create_table(
        "transactions",
        sa.Column("id", sa.Integer(), primary_key=True),
        sa.Column("account_id", sa.Integer(), sa.ForeignKey("accounts.id", ondelete="CASCADE"), nullable=False),
        sa.Column("trade_date", sa.Date(), nullable=False),
        sa.Column("tx_type", sa.String(32), nullable=False),
        sa.Column("market", sa.String(8), nullable=False, server_default="TW"),
        sa.Column("symbol", sa.String(32), nullable=False),
        sa.Column("name", sa.String(128), nullable=True),
        sa.Column("is_etf", sa.Boolean(), nullable=False, server_default=sa.false()),
        sa.Column("quantity", sa.Float(), nullable=False, server_default="0"),
        sa.Column("price", sa.Float(), nullable=False, server_default="0"),
        sa.Column("currency", sa.String(8), nullable=False, server_default="TWD"),
        sa.Column("fx_rate", sa.Float(), nullable=False, server_default="1.0"),
        sa.Column("fee", sa.Float(), nullable=False, server_default="0"),
        sa.Column("tax", sa.Float(), nullable=False, server_default="0"),
        sa.Column("actual_twd_amount", sa.Float(), nullable=True),
        sa.Column("margin_ratio", sa.Float(), nullable=True),
        sa.Column("self_funded_amount", sa.Float(), nullable=True),
        sa.Column("loan_amount", sa.Float(), nullable=True),
        sa.Column("interest_rate", sa.Float(), nullable=True),
        sa.Column("collateral_haircut", sa.Float(), nullable=True),
        sa.Column("note", sa.Text(), nullable=True),
        sa.Column("created_at", sa.DateTime(), nullable=True),
    )
    op.create_index("ix_transactions_acct_sym_date", "transactions", ["account_id", "symbol", "trade_date"])

    op.create_table(
        "dividends",
        sa.Column("id", sa.Integer(), primary_key=True),
        sa.Column("account_id", sa.Integer(), sa.ForeignKey("accounts.id", ondelete="CASCADE"), nullable=False),
        sa.Column("pay_date", sa.Date(), nullable=False),
        sa.Column("dividend_type", sa.String(16), nullable=False, server_default="CASH"),
        sa.Column("market", sa.String(8), nullable=False, server_default="TW"),
        sa.Column("symbol", sa.String(32), nullable=False),
        sa.Column("name", sa.String(128), nullable=True),
        sa.Column("currency", sa.String(8), nullable=False, server_default="TWD"),
        sa.Column("gross_amount", sa.Float(), nullable=False, server_default="0"),
        sa.Column("tax_amount", sa.Float(), nullable=False, server_default="0"),
        sa.Column("net_amount", sa.Float(), nullable=False, server_default="0"),
        sa.Column("fx_rate", sa.Float(), nullable=False, server_default="1.0"),
        sa.Column("net_amount_twd", sa.Float(), nullable=False, server_default="0"),
        sa.Column("stock_shares", sa.Float(), nullable=False, server_default="0"),
        sa.Column("note", sa.Text(), nullable=True),
        sa.Column("created_at", sa.DateTime(), nullable=True),
    )

    op.create_table(
        "market_price_cache",
        sa.Column("id", sa.Integer(), primary_key=True),
        sa.Column("symbol", sa.String(32), nullable=False),
        sa.Column("price_date", sa.Date(), nullable=False),
        sa.Column("close_price", sa.Float(), nullable=False),
        sa.Column("updated_at", sa.DateTime(), nullable=True),
        sa.UniqueConstraint("symbol", "price_date", name="uq_market_price_symbol_date"),
    )
    op.create_index("ix_market_price_cache_symbol", "market_price_cache", ["symbol"])
    op.create_index("ix_market_price_cache_date", "market_price_cache", ["price_date"])


def downgrade() -> None:
    op.drop_table("market_price_cache")
    op.drop_table("dividends")
    op.drop_table("transactions")
    op.drop_table("accounts")
    op.drop_table("app_settings")
    op.drop_table("users")
