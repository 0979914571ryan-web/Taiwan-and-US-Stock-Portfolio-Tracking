"""Sync schema with current ORM models (multi-user, corporate actions, dividend cache, indexes)

Revision ID: 002_sync_schema
Revises: 001_initial
Create Date: 2026-12-02
"""
from typing import Sequence, Union
from alembic import op
import sqlalchemy as sa

revision: str = "002_sync_schema"
down_revision: Union[str, None] = "001_initial"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def _has_index(insp, table: str, name: str) -> bool:
    return any(ix["name"] == name for ix in insp.get_indexes(table))


def upgrade() -> None:
    bind = op.get_bind()
    insp = sa.inspect(bind)
    tables = set(insp.get_table_names())

    if "users" in tables:
        user_cols = {c["name"] for c in insp.get_columns("users")}
        if "is_admin" not in user_cols:
            op.add_column(
                "users",
                sa.Column("is_admin", sa.Boolean(), nullable=False, server_default=sa.false()),
            )
            row = bind.execute(
                sa.text(
                    "SELECT id FROM users ORDER BY CASE WHEN lower(username)='admin' THEN 0 ELSE 1 END, id ASC LIMIT 1"
                )
            ).fetchone()
            if row:
                bind.execute(sa.text("UPDATE users SET is_admin = TRUE WHERE id = :uid"), {"uid": row[0]})

    if "accounts" in tables:
        acct_cols = {c["name"] for c in insp.get_columns("accounts")}
        if "user_id" not in acct_cols:
            with op.batch_alter_table("accounts", schema=None) as batch_op:
                batch_op.add_column(sa.Column("user_id", sa.Integer(), nullable=True))
                batch_op.create_foreign_key(
                    "fk_accounts_user_id_users",
                    "users",
                    ["user_id"],
                    ["id"],
                    ondelete="CASCADE",
                )
            admin_row = bind.execute(
                sa.text("SELECT id FROM users ORDER BY is_admin DESC, id ASC LIMIT 1")
            ).fetchone()
            if admin_row:
                bind.execute(
                    sa.text("UPDATE accounts SET user_id = :uid WHERE user_id IS NULL"),
                    {"uid": admin_row[0]},
                )
            with op.batch_alter_table("accounts", schema=None) as batch_op:
                if bind.dialect.name != "sqlite":
                    try:
                        batch_op.drop_constraint("accounts_name_key", type_="unique")
                    except Exception:
                        pass
                batch_op.create_unique_constraint("uq_account_user_name", ["user_id", "name"])
        if not _has_index(insp, "accounts", "ix_accounts_user_id"):
            op.create_index("ix_accounts_user_id", "accounts", ["user_id"])

    if "transactions" in tables:
        tx_cols = {c["name"] for c in insp.get_columns("transactions")}
        if "target_symbol" not in tx_cols:
            op.add_column("transactions", sa.Column("target_symbol", sa.String(32), nullable=True))
        if "target_name" not in tx_cols:
            op.add_column("transactions", sa.Column("target_name", sa.String(128), nullable=True))
        for ix_name, cols in (
            ("ix_transactions_account_id", ["account_id"]),
            ("ix_transactions_trade_date", ["trade_date"]),
            ("ix_transactions_tx_type", ["tx_type"]),
            ("ix_transactions_symbol", ["symbol"]),
        ):
            if not _has_index(insp, "transactions", ix_name):
                op.create_index(ix_name, "transactions", cols)

    if "dividends" in tables:
        for ix_name, cols in (
            ("ix_dividends_account_id", ["account_id"]),
            ("ix_dividends_pay_date", ["pay_date"]),
            ("ix_dividends_symbol", ["symbol"]),
            ("ix_dividends_acct_sym_date", ["account_id", "symbol", "pay_date"]),
        ):
            if not _has_index(insp, "dividends", ix_name):
                op.create_index(ix_name, "dividends", cols)

    if "market_dividend_cache" not in tables:
        op.create_table(
            "market_dividend_cache",
            sa.Column("id", sa.Integer(), primary_key=True),
            sa.Column("symbol", sa.String(32), nullable=False),
            sa.Column("ex_date", sa.Date(), nullable=False),
            sa.Column("per_share", sa.Float(), nullable=False),
            sa.Column("updated_at", sa.DateTime(), nullable=True),
            sa.UniqueConstraint("symbol", "ex_date", name="uq_market_div_symbol_date"),
        )
        op.create_index("ix_market_dividend_cache_symbol", "market_dividend_cache", ["symbol"])
        op.create_index("ix_market_dividend_cache_ex_date", "market_dividend_cache", ["ex_date"])


def downgrade() -> None:
    bind = op.get_bind()
    insp = sa.inspect(bind)
    tables = set(insp.get_table_names())

    if "market_dividend_cache" in tables:
        op.drop_table("market_dividend_cache")

    if "dividends" in tables:
        for ix_name in (
            "ix_dividends_acct_sym_date",
            "ix_dividends_symbol",
            "ix_dividends_pay_date",
            "ix_dividends_account_id",
        ):
            if _has_index(insp, "dividends", ix_name):
                op.drop_index(ix_name, table_name="dividends")

    if "transactions" in tables:
        for ix_name in (
            "ix_transactions_symbol",
            "ix_transactions_tx_type",
            "ix_transactions_trade_date",
            "ix_transactions_account_id",
        ):
            if _has_index(insp, "transactions", ix_name):
                op.drop_index(ix_name, table_name="transactions")
        tx_cols = {c["name"] for c in insp.get_columns("transactions")}
        with op.batch_alter_table("transactions", schema=None) as batch_op:
            if "target_name" in tx_cols:
                batch_op.drop_column("target_name")
            if "target_symbol" in tx_cols:
                batch_op.drop_column("target_symbol")

    if "accounts" in tables:
        if _has_index(insp, "accounts", "ix_accounts_user_id"):
            op.drop_index("ix_accounts_user_id", table_name="accounts")
        acct_cols = {c["name"] for c in insp.get_columns("accounts")}
        if "user_id" in acct_cols:
            with op.batch_alter_table("accounts", schema=None) as batch_op:
                try:
                    batch_op.drop_constraint("uq_account_user_name", type_="unique")
                except Exception:
                    pass
                try:
                    batch_op.drop_constraint("fk_accounts_user_id_users", type_="foreignkey")
                except Exception:
                    pass
                batch_op.drop_column("user_id")

    if "users" in tables:
        user_cols = {c["name"] for c in insp.get_columns("users")}
        if "is_admin" in user_cols:
            with op.batch_alter_table("users", schema=None) as batch_op:
                batch_op.drop_column("is_admin")
