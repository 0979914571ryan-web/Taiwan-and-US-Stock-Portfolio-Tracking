from datetime import date, datetime, timezone
from typing import Dict, List, Tuple

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.orm import Session, sessionmaker
from sqlalchemy.pool import StaticPool

from app.database import Base, get_db
from app.main import app
from app.services.market_data import MarketDataProvider, QuoteData, get_market_data_provider


class MockMarketDataProvider(MarketDataProvider):
    def get_quotes(
        self,
        symbols_with_market: List[Tuple[str, str]],
        force_refresh: bool = False,
    ) -> Tuple[Dict[str, QuoteData], float, datetime]:
        now = datetime.now(timezone.utc).replace(tzinfo=None)
        mock_prices = {
            "2330": (1100.0, 1080.0, "TWD"),
            "2317": (200.0, 195.0, "TWD"),
            "NVDA": (140.0, 135.0, "USD"),
        }
        res = {}
        for sym, mkt in symbols_with_market:
            p, prev, cur = mock_prices.get(sym, (100.0, 100.0, "USD" if mkt == "US" else "TWD"))
            res[sym] = QuoteData(symbol=sym, price=p, prev_close=prev, currency=cur, updated_at=now, source="mock")
        return res, 32.0, now

    def get_historical_closes(
        self,
        db: Session,
        symbols_with_market: List[Tuple[str, str]],
        start_date: date,
        end_date: date,
    ) -> Tuple[Dict[str, Dict[date, float]], Dict[date, float]]:
        prices = {
            "2330": {start_date: 1000.0, end_date: 1100.0},
            "2317": {start_date: 180.0, end_date: 200.0},
            "NVDA": {start_date: 120.0, end_date: 140.0},
        }
        fx = {start_date: 31.5, end_date: 31.85}
        return prices, fx

    def get_benchmark_history(
        self,
        db: Session,
        benchmark_symbol: str,
        start_date: date,
        end_date: date,
    ) -> Dict[date, float]:
        return {start_date: 20000.0, end_date: 21000.0}

    def get_dividend_history(
        self,
        symbol: str,
        market: str,
        start_date: date,
        end_date: date,
    ) -> Dict[date, float]:
        if symbol == "2330":
            return {d: v for d, v in {date(2025, 6, 12): 4.5}.items() if start_date <= d <= end_date}
        if symbol == "NVDA":
            return {date(2025, 6, 15): 0.01}
        return {}


@pytest.fixture()
def client():
    engine = create_engine(
        "sqlite://",
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
    )
    TestingSessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)
    Base.metadata.create_all(bind=engine)

    def override_get_db():
        db = TestingSessionLocal()
        try:
            yield db
        finally:
            db.close()

    app.dependency_overrides[get_db] = override_get_db
    app.dependency_overrides[get_market_data_provider] = lambda: MockMarketDataProvider()

    with TestClient(app) as c:
        yield c

    app.dependency_overrides.clear()


def _create_broker(client: TestClient, headers: Dict[str, str], name: str = "國泰證券", **overrides) -> dict:
    payload = {
        "name": name,
        "account_type": "TW_BROKER",
        "currency": "TWD",
        "tw_fee_rate": 0.001425,
        "tw_fee_discount": 0.28,
        "tw_min_fee": 20.0,
        "tw_odd_lot_min_fee": 1.0,
        "tw_tax_rate": 0.003,
        "tw_etf_tax_rate": 0.001,
        "us_fee_free": True,
        "us_fee_rate": 0.0,
        "us_min_fee": 0.0,
        "us_dividend_tax_rate": 0.30,
        "default_margin_rate": 0.0625,
        "default_pledge_rate": 0.025,
        "maintenance_alert_threshold": 150.0,
        **overrides,
    }
    r = client.post("/api/accounts", json=payload, headers=headers)
    assert r.status_code == 201, r.text
    return r.json()


def test_full_api_workflow_auth_accounts_tx_import_and_portfolio(client: TestClient):
    # 1. Auth status -> needs_setup
    r = client.get("/api/auth/status")
    assert r.status_code == 200
    assert r.json()["needs_setup"] is True

    # 2. Setup initial account
    r = client.post("/api/auth/setup", json={"username": "admin", "password": "securepassword"})
    assert r.status_code == 201
    token = r.json()["access_token"]
    headers = {"Authorization": f"Bearer {token}"}

    # 3. Create TW & US accounts
    r = client.post(
        "/api/accounts",
        json={"name": "元大台股", "account_type": "TW_BROKER", "currency": "TWD", "tw_fee_discount": 0.28},
        headers=headers,
    )
    assert r.status_code == 201
    tw_id = r.json()["id"]

    r = client.post(
        "/api/accounts",
        json={"name": "Firstrade", "account_type": "US_BROKER", "currency": "USD", "us_fee_free": True},
        headers=headers,
    )
    assert r.status_code == 201
    us_id = r.json()["id"]

    # 4. Buy TW cash + set collateral + verify lock blocks oversell
    r = client.post(
        "/api/transactions",
        json={
            "account_id": tw_id,
            "trade_date": "2025-01-10",
            "tx_type": "BUY",
            "market": "TW",
            "symbol": "2330",
            "name": "台積電",
            "quantity": 2000,
            "price": 1000,
            "currency": "TWD",
            "fx_rate": 1.0,
        },
        headers=headers,
    )
    assert r.status_code == 201
    # Auto TW fee: floor(2,000,000 * 0.001425 * 0.28) = 798
    assert r.json()["fee"] == 798.0
    assert r.json()["tax"] == 0.0

    r = client.post(
        "/api/transactions",
        json={
            "account_id": tw_id,
            "trade_date": "2025-01-12",
            "tx_type": "COLLATERAL_SET",
            "market": "TW",
            "symbol": "2330",
            "quantity": 1000,
            "price": 0,
            "collateral_haircut": 0.70,
        },
        headers=headers,
    )
    assert r.status_code == 201

    # Selling 1500 when 1000 locked -> 400
    r = client.post(
        "/api/transactions",
        json={
            "account_id": tw_id,
            "trade_date": "2025-01-15",
            "tx_type": "SELL",
            "market": "TW",
            "symbol": "2330",
            "quantity": 1500,
            "price": 1050,
        },
        headers=headers,
    )
    assert r.status_code == 400
    assert "鎖定" in r.json()["detail"]

    # Buy US stock
    r = client.post(
        "/api/transactions",
        json={
            "account_id": us_id,
            "trade_date": "2025-01-15",
            "tx_type": "BUY",
            "market": "US",
            "symbol": "NVDA",
            "name": "NVIDIA",
            "quantity": 10,
            "price": 120.0,
            "currency": "USD",
            "fx_rate": 31.5,
        },
        headers=headers,
    )
    assert r.status_code == 201

    # 5. Portfolio summary, history, benchmark, stats, and export
    r = client.get("/api/portfolio/summary", headers=headers)
    assert r.status_code == 200
    summary = r.json()
    assert summary["total_market_value_twd"] == pytest.approx(2000 * 1100.0 + 10 * 140.0 * 32.0)
    assert len(summary["holdings"]) == 2

    r = client.get("/api/portfolio/history?range=ALL", headers=headers)
    assert r.status_code == 200
    assert len(r.json()["points"]) > 0

    r = client.get("/api/portfolio/benchmark?symbol=^TWII&range=ALL&include_dividends=true", headers=headers)
    assert r.status_code == 200
    assert r.json()["benchmark_symbol"] == "^TWII"

    r = client.get("/api/transactions/import/template?format=csv", headers=headers)
    assert r.status_code == 200
    assert b"account_name" in r.content

    r = client.get("/api/settings/export?format=json", headers=headers)
    assert r.status_code == 200
    assert b"transactions" in r.content


def test_unknown_benchmark_returns_not_found_when_portfolio_is_empty(client: TestClient, monkeypatch):
    setup = client.post("/api/auth/setup", json={"username": "benchmark_lookup", "password": "password123"})
    assert setup.status_code == 201
    headers = {"Authorization": f"Bearer {setup.json()['access_token']}"}

    def no_prices_for_unknown(self, db, benchmark_symbol, start_date, end_date):
        return {} if benchmark_symbol == "NOTASTOCK" else {"2026-01-01": 100.0}

    monkeypatch.setattr(MockMarketDataProvider, "get_benchmark_history", no_prices_for_unknown)

    response = client.get("/api/portfolio/benchmark?symbol=NOTASTOCK&range=6M", headers=headers)

    assert response.status_code == 404
    assert response.json()["detail"].startswith("找不到此股票")


def test_stock_search_and_benchmark_name_resolution(client: TestClient):
    setup = client.post("/api/auth/setup", json={"username": "search_tester", "password": "password123"})
    assert setup.status_code == 201
    headers = {"Authorization": f"Bearer {setup.json()['access_token']}"}

    # Search by Chinese name & ticker
    r_tw = client.get("/api/portfolio/stocks/search?q=台積電", headers=headers)
    assert r_tw.status_code == 200
    items_tw = r_tw.json()
    assert any(it["symbol"] == "2330" and it["market"] == "TW" for it in items_tw)

    r_us = client.get("/api/portfolio/stocks/search?q=NVDA", headers=headers)
    assert r_us.status_code == 200
    items_us = r_us.json()
    assert any(it["symbol"] == "NVDA" and it["market"] == "US" for it in items_us)

    # Benchmark accepts Chinese name, alias, and "symbol name" format
    r_bench_name = client.get("/api/portfolio/benchmark?symbol=台積電&range=6M", headers=headers)
    assert r_bench_name.status_code == 200

    r_bench_pair = client.get("/api/portfolio/benchmark?symbol=2330%20台積電&range=6M", headers=headers)
    assert r_bench_pair.status_code == 200

    r_bench_alias = client.get("/api/portfolio/benchmark?symbol=費城半導體&range=6M", headers=headers)
    assert r_bench_alias.status_code == 200


def test_sample_csv_batch_import_end_to_end(client: TestClient):
    from pathlib import Path

    # Setup user
    r = client.post("/api/auth/setup", json={"username": "tester", "password": "password123"})
    assert r.status_code == 201
    headers = {"Authorization": f"Bearer {r.json()['access_token']}"}

    csv_path = Path(__file__).resolve().parents[2] / "sample_data" / "sample_portfolio_import.csv"
    assert csv_path.exists()
    csv_bytes = csv_path.read_bytes()

    # Commit import with auto_create_accounts=True
    r = client.post(
        "/api/transactions/import/commit?auto_create_accounts=true",
        files={"file": ("sample_portfolio_import.csv", csv_bytes, "text/csv")},
        headers=headers,
    )
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["imported_transactions"] == 14
    assert body["imported_dividends"] == 5

    # Verify summary includes margin, collateral, pledge, TW and US holdings
    r = client.get("/api/portfolio/summary", headers=headers)
    assert r.status_code == 200
    summary = r.json()
    assert summary["total_margin_loan_twd"] > 0
    assert summary["total_pledge_loan_twd"] == 500000.0
    assert summary["risk"]["collateral_effective_mv_twd"] > 0
    assert summary["risk"]["margin_maintenance_ratio"] is not None
    assert summary["risk"]["pledge_maintenance_ratio"] is not None
    assert summary["total_dividends_twd"] > 0


def test_unified_account_and_ai_table_parse_commit(client: TestClient):
    r = client.post("/api/auth/setup", json={"username": "u1", "password": "password123"})
    assert r.status_code == 201
    headers = {"Authorization": f"Bearer {r.json()['access_token']}"}
    _create_broker(client, headers)

    # Create TW transaction without account_id or name -> auto-uses unified default account (0 fee/tax) + resolves company name + auto-syncs dividends
    r = client.post(
        "/api/transactions",
        json={
            "trade_date": "2025-01-10",
            "tx_type": "BUY",
            "market": "TW",
            "symbol": "2330",
            "quantity": 1000,
            "price": 1000,
        },
        headers=headers,
    )
    assert r.status_code == 201, r.text
    assert r.json()["account_id"] >= 1
    assert r.json()["fee"] == 399.0
    assert r.json()["tax"] == 0.0
    assert r.json()["name"] == "台積電"

    # Create US transaction WITHOUT fx_rate -> auto-fetches historical USD/TWD rate for trade_date!
    r = client.post(
        "/api/transactions",
        json={
            "trade_date": "2025-01-15",
            "tx_type": "BUY",
            "market": "US",
            "symbol": "NVDA",
            "quantity": 10,
            "price": 120.0,
            "currency": "USD",
            "fx_rate": None,
        },
        headers=headers,
    )
    assert r.status_code == 201, r.text
    assert r.json()["fx_rate"] == pytest.approx(31.85)  # auto-fetched historical trade-date FX (distinct from live 32.0)
    assert r.json()["name"] == "NVIDIA"
    assert r.json()["fee"] == 0.0

    # Dividends were auto-synced on transaction creation WITHOUT calling /dividends/sync manually!
    divs = client.get("/api/transactions/dividends", headers=headers).json()
    assert any(d["symbol"] == "2330" and d["net_amount_twd"] == pytest.approx(4500.0) for d in divs)

    # Stock weight pie chart labels display company names ("台積電", "NVIDIA")
    summary = client.get("/api/portfolio/summary", headers=headers).json()
    pie_labels = {s["label"] for s in summary["allocations"]["symbol"]}
    assert "台積電" in pie_labels
    assert "NVIDIA" in pie_labels

    # AI parse messy broker pasted table (ROC dates, combined symbol+name, lots)
    messy = "交易日\t動作\t標的\t張數\t成交價\n114/02/15\t現股買進\t0050 元大台灣50\t2\t190\n"
    r = client.post(
        "/api/transactions/import/ai-parse",
        data={"raw_text": messy, "use_ai": "false"},
        headers=headers,
    )
    assert r.status_code == 200, r.text
    parsed = r.json()
    assert parsed["valid_rows"] == 1
    assert parsed["rows"][0]["symbol"] == "0050"
    assert parsed["rows"][0]["quantity"] == 2000.0

    # AI commit converted rows
    r = client.post(
        "/api/transactions/import/ai-commit",
        json={"rows": parsed["rows"]},
        headers=headers,
    )
    assert r.status_code == 200, r.text
    assert r.json()["imported_transactions"] == 1

    # Re-running sync should not duplicate
    r = client.post("/api/transactions/dividends/sync", headers=headers)
    assert r.json()["added"] == 0

    # Delete all transactions & dividends in one click
    r = client.delete("/api/transactions/all", headers=headers)
    assert r.status_code == 200, r.text
    assert r.json()["deleted_transactions"] == 3
    assert r.json()["deleted_dividends"] >= 1
    assert client.get("/api/transactions", headers=headers).json() == []
    assert client.get("/api/transactions/dividends", headers=headers).json() == []


def test_user_registration_isolation_and_admin_switch(client: TestClient):
    # 1. First user via /setup becomes admin
    r = client.post("/api/auth/setup", json={"username": "admin", "password": "password123"})
    assert r.status_code == 201, r.text
    admin_body = r.json()
    assert admin_body["is_admin"] is True
    admin_headers = {"Authorization": f"Bearer {admin_body['access_token']}"}
    _create_broker(client, admin_headers)

    # Admin adds a TW buy
    r = client.post(
        "/api/transactions",
        json={
            "trade_date": "2025-01-10",
            "tx_type": "BUY",
            "market": "TW",
            "symbol": "2330",
            "quantity": 1000,
            "price": 1000,
        },
        headers=admin_headers,
    )
    assert r.status_code == 201

    # 2. Regular user registers via /register
    r = client.post("/api/auth/register", json={"username": "alice", "password": "password123"})
    assert r.status_code == 201, r.text
    alice_body = r.json()
    assert alice_body["is_admin"] is False
    alice_id = alice_body["user_id"]
    alice_headers = {"Authorization": f"Bearer {alice_body['access_token']}"}

    # Duplicate registration (case-insensitive) rejected
    r_dup = client.post("/api/auth/register", json={"username": "Alice", "password": "password123"})
    assert r_dup.status_code == 400

    # 3. Strict data isolation: alice starts with 0 transactions and cannot see admin's 2330
    assert client.get("/api/transactions", headers=alice_headers).json() == []
    alice_summary = client.get("/api/portfolio/summary", headers=alice_headers).json()
    assert alice_summary["total_market_value_twd"] == 0.0

    # Alice adds her own NVDA trade (after creating her broker)
    _create_broker(client, alice_headers)
    r = client.post(
        "/api/transactions",
        json={
            "trade_date": "2025-02-01",
            "tx_type": "BUY",
            "market": "US",
            "symbol": "NVDA",
            "quantity": 5,
            "price": 120.0,
            "currency": "USD",
        },
        headers=alice_headers,
    )
    assert r.status_code == 201, r.text

    # 4. Non-admin cannot list users or impersonate admin
    assert client.get("/api/auth/users", headers=alice_headers).status_code == 403
    assert (
        client.get(
            "/api/transactions",
            headers={**alice_headers, "X-Act-As-User-Id": str(admin_body["user_id"])},
        ).status_code
        == 403
    )

    # 5. Admin lists all users with accurate transaction counts
    users_res = client.get("/api/auth/users", headers=admin_headers)
    assert users_res.status_code == 200
    users_list = users_res.json()
    assert len(users_list) == 2
    by_name = {u["username"]: u for u in users_list}
    assert by_name["admin"]["is_admin"] is True and by_name["admin"]["transaction_count"] == 1
    assert by_name["alice"]["is_admin"] is False and by_name["alice"]["transaction_count"] == 1

    # 6. Admin switches view to alice's page via X-Act-As-User-Id header
    act_as_alice = {**admin_headers, "X-Act-As-User-Id": str(alice_id)}
    alice_txs_as_admin = client.get("/api/transactions", headers=act_as_alice).json()
    assert len(alice_txs_as_admin) == 1
    assert alice_txs_as_admin[0]["symbol"] == "NVDA"

    alice_summary_as_admin = client.get("/api/portfolio/summary", headers=act_as_alice).json()
    assert len(alice_summary_as_admin["holdings"]) == 1
    assert alice_summary_as_admin["holdings"][0]["symbol"] == "NVDA"

    # Admin's own view remains untouched (only 2330)
    admin_txs = client.get("/api/transactions", headers=admin_headers).json()
    assert len(admin_txs) == 1
    assert admin_txs[0]["symbol"] == "2330"


def test_admin_console_endpoints_and_security_guards(client: TestClient):
    # Setup admin
    r = client.post("/api/auth/setup", json={"username": "boss", "password": "password123"})
    assert r.status_code == 201
    boss_id = r.json()["user_id"]
    boss_headers = {"Authorization": f"Bearer {r.json()['access_token']}"}

    # Admin creates a regular user via /api/admin/users
    r = client.post(
        "/api/admin/users",
        json={"username": "bob", "password": "password123", "is_admin": False},
        headers=boss_headers,
    )
    assert r.status_code == 201, r.text
    bob_id = r.json()["id"]
    assert r.json()["is_admin"] is False

    # Login as bob and verify bob is blocked (403) from all /api/admin/* endpoints
    bob_token = client.post("/api/auth/login", json={"username": "bob", "password": "password123"}).json()["access_token"]
    bob_headers = {"Authorization": f"Bearer {bob_token}"}
    assert client.get("/api/admin/overview", headers=bob_headers).status_code == 403
    assert client.delete(f"/api/admin/users/{boss_id}", headers=bob_headers).status_code == 403

    # Bob adds a trade (after creating his broker)
    _create_broker(client, bob_headers)
    r = client.post(
        "/api/transactions",
        json={
            "trade_date": "2025-01-10",
            "tx_type": "BUY",
            "market": "TW",
            "symbol": "2330",
            "quantity": 1000,
            "price": 1000,
        },
        headers=bob_headers,
    )
    assert r.status_code == 201

    # Admin fetches full overview -> sees 2 users, total AUM = 1000 * 1100 = 1,100,000
    ov = client.get("/api/admin/overview", headers=boss_headers)
    assert ov.status_code == 200, ov.text
    ov_data = ov.json()
    assert datetime.fromisoformat(ov_data["generated_at"].replace("Z", "+00:00"))
    assert ov_data["total_users"] == 2
    assert ov_data["admin_count"] == 1
    assert ov_data["active_users_count"] == 1
    assert ov_data["total_aum_twd"] == pytest.approx(1100000.0)
    bob_row = next(u for u in ov_data["users"] if u["username"] == "bob")
    assert bob_row["transaction_count"] == 1
    assert bob_row["total_market_value_twd"] == pytest.approx(1100000.0)

    # Admin promotes bob -> demotes bob -> cannot demote self
    assert client.put(f"/api/admin/users/{bob_id}/role", json={"is_admin": True}, headers=boss_headers).status_code == 200
    assert client.put(f"/api/admin/users/{bob_id}/role", json={"is_admin": False}, headers=boss_headers).status_code == 200
    assert client.put(f"/api/admin/users/{boss_id}/role", json={"is_admin": False}, headers=boss_headers).status_code == 400

    # Admin resets bob's password and bob logs in with new password
    assert client.post(
        f"/api/admin/users/{bob_id}/reset-password",
        json={"new_password": "newpassword456"},
        headers=boss_headers,
    ).status_code == 200
    assert client.post("/api/auth/login", json={"username": "bob", "password": "password123"}).status_code == 401
    assert client.post("/api/auth/login", json={"username": "bob", "password": "newpassword456"}).status_code == 200

    # Admin global actions
    assert client.post("/api/admin/actions/refresh-quotes", headers=boss_headers).status_code == 200
    assert client.post("/api/admin/actions/sync-dividends", headers=boss_headers).status_code == 200

    # Admin cannot delete self, can delete bob (cascades bob's transactions)
    assert client.delete(f"/api/admin/users/{boss_id}", headers=boss_headers).status_code == 400
    assert client.delete(f"/api/admin/users/{bob_id}", headers=boss_headers).status_code == 200
    ov2 = client.get("/api/admin/overview", headers=boss_headers).json()
    assert ov2["total_users"] == 1
    assert ov2["total_transactions"] == 0


def test_user_preferences_fifo_vs_avg_and_accrued_interest_toggle(client: TestClient):
    r = client.post("/api/auth/setup", json={"username": "u_pref", "password": "password123"})
    assert r.status_code == 201
    headers = {"Authorization": f"Bearer {r.json()['access_token']}"}
    _create_broker(client, headers)

    # Buy 1000 @ 100, Buy 1000 @ 200, Sell 1000 @ 150 (0 fee/tax for clean math)
    client.post(
        "/api/transactions",
        json={"trade_date": "2025-01-02", "tx_type": "BUY", "market": "TW", "symbol": "2330", "quantity": 1000, "price": 100, "fee": 0, "tax": 0},
        headers=headers,
    )
    client.post(
        "/api/transactions",
        json={"trade_date": "2025-01-03", "tx_type": "BUY", "market": "TW", "symbol": "2330", "quantity": 1000, "price": 200, "fee": 0, "tax": 0},
        headers=headers,
    )
    client.post(
        "/api/transactions",
        json={"trade_date": "2025-01-04", "tx_type": "SELL", "market": "TW", "symbol": "2330", "quantity": 1000, "price": 150, "fee": 0, "tax": 0},
        headers=headers,
    )

    # Default FIFO: sold first lot (cost 100k) for 150k -> realized = +50,000, remaining cost = 200,000
    s_fifo = client.get("/api/portfolio/summary", headers=headers).json()
    assert s_fifo["realized_pnl_twd"] == pytest.approx(50000.0)
    assert s_fifo["remaining_cost_twd"] == pytest.approx(200000.0)

    # Attempt to switch cost_basis_method to AVG -> system strictly enforces FIFO, while other preferences update
    r_upd = client.put(
        "/api/settings",
        json={
            "color_scheme": "us",
            "display_currency": "USD",
            "cost_basis_method": "AVG",
            "include_accrued_interest": False,
        },
        headers=headers,
    )
    assert r_upd.status_code == 200
    body = r_upd.json()
    assert body["color_scheme"] == "us"
    assert body["display_currency"] == "USD"
    assert body["cost_basis_method"] == "FIFO"
    assert body["include_accrued_interest"] is False

    # Cost basis remains FIFO: realized = +50,000, remaining cost = 200,000
    s_after = client.get("/api/portfolio/summary", headers=headers).json()
    assert s_after["realized_pnl_twd"] == pytest.approx(50000.0)
    assert s_after["remaining_cost_twd"] == pytest.approx(200000.0)


def test_extended_user_settings_and_json_backup_restore(client: TestClient):
    r = client.post("/api/auth/setup", json={"username": "u_backup", "password": "password123"})
    assert r.status_code == 201
    headers = {"Authorization": f"Bearer {r.json()['access_token']}"}
    _create_broker(client, headers)

    assert client.get("/api/settings", headers=headers).json()["quote_refresh_seconds"] == 15

    # Update extended user preferences and verify persistence
    r_set = client.put(
        "/api/settings",
        json={
            "display_currency": "NATIVE",
            "quote_refresh_seconds": 180,
            "default_history_range": "6M",
            "default_allocation_tab": "market",
            "default_benchmark_symbol": "^GSPC",
        },
        headers=headers,
    )
    assert r_set.status_code == 200, r_set.text
    s = r_set.json()
    assert "privacy_mode" not in s
    assert s["display_currency"] == "NATIVE"
    assert s["quote_refresh_seconds"] == 180
    assert s["default_history_range"] == "6M"
    assert s["default_allocation_tab"] == "market"
    assert s["default_benchmark_symbol"] == "^GSPC"

    legacy_interval = client.put(
        "/api/settings",
        json={"quote_refresh_seconds": 60},
        headers=headers,
    )
    assert legacy_interval.status_code == 200
    assert legacy_interval.json()["quote_refresh_seconds"] == 15

    # Seed 1 transaction & 1 dividend
    r_tx = client.post(
        "/api/transactions",
        json={
            "trade_date": "2025-02-01",
            "tx_type": "BUY",
            "market": "TW",
            "symbol": "2330",
            "name": "台積電",
            "quantity": 1000,
            "price": 900,
            "fee": 359,
            "tax": 0,
        },
        headers=headers,
    )
    assert r_tx.status_code == 201
    r_div = client.post(
        "/api/transactions/dividends",
        json={
            "pay_date": "2025-03-15",
            "dividend_type": "CASH",
            "market": "TW",
            "symbol": "2330",
            "name": "台積電",
            "currency": "TWD",
            "gross_amount": 4500,
            "tax_amount": 0,
            "net_amount": 4500,
            "fx_rate": 1.0,
            "net_amount_twd": 4500,
        },
        headers=headers,
    )
    assert r_div.status_code == 201

    # Export JSON backup
    exp = client.get("/api/settings/export?format=json", headers=headers)
    assert exp.status_code == 200
    backup_bytes = exp.content
    exported_payload = exp.json()
    expected_tx_count = len(exported_payload["transactions"])
    expected_div_count = len(exported_payload["dividends"])
    assert expected_tx_count == 1
    assert expected_div_count >= 1

    # Clear all personal data
    clr = client.delete("/api/transactions/all", headers=headers)
    assert clr.status_code == 200
    assert len(client.get("/api/transactions", headers=headers).json()) == 0
    assert len(client.get("/api/transactions/dividends", headers=headers).json()) == 0

    # Restore from exported JSON backup
    rest = client.post(
        "/api/settings/restore?replace_existing=true",
        files={"file": ("backup.json", backup_bytes, "application/json")},
        headers=headers,
    )
    assert rest.status_code == 200, rest.text
    rest_data = rest.json()
    assert rest_data["restored_transactions"] == expected_tx_count
    assert rest_data["restored_dividends"] == expected_div_count

    # Verify transactions and dividends are back
    txs_after = client.get("/api/transactions", headers=headers).json()
    divs_after = client.get("/api/transactions/dividends", headers=headers).json()
    assert len(txs_after) == expected_tx_count
    assert txs_after[0]["symbol"] == "2330"
    assert txs_after[0]["quantity"] == 1000
    assert len(divs_after) == expected_div_count
    assert any(abs(d["net_amount_twd"] - 4500.0) < 0.01 for d in divs_after)


def test_dividends_automatically_reconcile_on_transaction_edit_and_delete(client: TestClient):
    r = client.post("/api/auth/setup", json={"username": "u_divsync", "password": "password123"})
    assert r.status_code == 201
    headers = {"Authorization": f"Bearer {r.json()['access_token']}"}
    _create_broker(client, headers)

    # 1. Buy 1,000 shares of 2330 before 2025-06-12 ex-div (4.5/sh) -> auto dividend = 4,500
    r_tx = client.post(
        "/api/transactions",
        json={
            "trade_date": "2025-05-01",
            "tx_type": "BUY",
            "market": "TW",
            "symbol": "2330",
            "quantity": 1000,
            "price": 1000,
        },
        headers=headers,
    )
    assert r_tx.status_code == 201
    tx_id = r_tx.json()["id"]
    divs = client.get("/api/transactions/dividends", headers=headers).json()
    assert len(divs) == 1
    assert divs[0]["net_amount_twd"] == pytest.approx(4500.0)

    # 2. Edit quantity 1,000 -> 2,000 -> auto dividend immediately updates to 9,000!
    r_upd = client.put(f"/api/transactions/{tx_id}", json={"quantity": 2000}, headers=headers)
    assert r_upd.status_code == 200
    divs = client.get("/api/transactions/dividends", headers=headers).json()
    assert len(divs) == 1
    assert divs[0]["net_amount_twd"] == pytest.approx(9000.0)
    assert "2000 股" in (divs[0]["note"] or "")

    # 3. Edit trade date past ex-dividend date (2025-07-01 > 2025-06-12) -> auto dividend immediately removed!
    r_move = client.put(f"/api/transactions/{tx_id}", json={"trade_date": "2025-07-01"}, headers=headers)
    assert r_move.status_code == 200
    divs = client.get("/api/transactions/dividends", headers=headers).json()
    assert len(divs) == 0

    # 4. Move trade date back before ex-div (2025-05-15) -> auto dividend immediately restored!
    r_back = client.put(f"/api/transactions/{tx_id}", json={"trade_date": "2025-05-15"}, headers=headers)
    assert r_back.status_code == 200
    divs = client.get("/api/transactions/dividends", headers=headers).json()
    assert len(divs) == 1
    assert divs[0]["net_amount_twd"] == pytest.approx(9000.0)

    # 5. Add a SELL before ex-div (1,000 of 2,000 sold on 2025-06-05) -> dividend immediately drops to 4,500!
    r_sell = client.post(
        "/api/transactions",
        json={
            "trade_date": "2025-06-05",
            "tx_type": "SELL",
            "market": "TW",
            "symbol": "2330",
            "quantity": 1000,
            "price": 1050,
        },
        headers=headers,
    )
    assert r_sell.status_code == 201
    sell_id = r_sell.json()["id"]
    divs = client.get("/api/transactions/dividends", headers=headers).json()
    assert len(divs) == 1
    assert divs[0]["net_amount_twd"] == pytest.approx(4500.0)

    # 6. Edit SELL date to AFTER ex-div (2025-06-20) -> dividend immediately restores to 9,000!
    assert client.put(f"/api/transactions/{sell_id}", json={"trade_date": "2025-06-20"}, headers=headers).status_code == 200
    divs = client.get("/api/transactions/dividends", headers=headers).json()
    assert len(divs) == 1
    assert divs[0]["net_amount_twd"] == pytest.approx(9000.0)

    # 7. Edit SELL back to 2025-06-05 and increase SELL quantity to 2,000 (sold all) -> dividend immediately removed!
    assert (
        client.put(
            f"/api/transactions/{sell_id}",
            json={"trade_date": "2025-06-05", "quantity": 2000},
            headers=headers,
        ).status_code
        == 200
    )
    divs = client.get("/api/transactions/dividends", headers=headers).json()
    assert len(divs) == 0

    # 8. Delete SELL -> full 2,000-share dividend (9,000) immediately restored; then delete BUY -> removed!
    assert client.delete(f"/api/transactions/{sell_id}", headers=headers).status_code == 204
    divs = client.get("/api/transactions/dividends", headers=headers).json()
    assert len(divs) == 1
    assert divs[0]["net_amount_twd"] == pytest.approx(9000.0)

    r_del = client.delete(f"/api/transactions/{tx_id}", headers=headers)
    assert r_del.status_code == 204
    divs = client.get("/api/transactions/dividends", headers=headers).json()
    assert len(divs) == 0


def test_multi_broker_profiles_crud_and_fee_application(client: TestClient):
    r = client.post("/api/auth/setup", json={"username": "u_brokers", "password": "password123"})
    assert r.status_code == 201
    headers = {"Authorization": f"Bearer {r.json()['access_token']}"}

    # Brand-new user starts with 0 broker accounts (no default account auto-created)
    accts = client.get("/api/accounts", headers=headers).json()
    assert len(accts) == 0
    assert client.get("/api/accounts/default", headers=headers).json() is None

    # Create first broker
    first_broker = _create_broker(client, headers, name="元大證券")
    assert first_broker["id"] >= 1

    # Create a second broker with 2.0-fold discount (0.20) and 6.33% margin rate
    r_b2 = client.post(
        "/api/accounts",
        json={
            "name": "國泰證券",
            "account_type": "TW_BROKER",
            "currency": "TWD",
            "tw_fee_rate": 0.001425,
            "tw_fee_discount": 0.20,
            "tw_min_fee": 20.0,
            "tw_odd_lot_min_fee": 1.0,
            "tw_tax_rate": 0.003,
            "tw_etf_tax_rate": 0.001,
            "us_fee_free": True,
            "us_fee_rate": 0.0,
            "us_min_fee": 0.0,
            "us_dividend_tax_rate": 0.30,
            "default_margin_rate": 0.0633,
            "default_pledge_rate": 0.024,
            "maintenance_alert_threshold": 150.0,
        },
        headers=headers,
    )
    assert r_b2.status_code == 201
    b2_id = r_b2.json()["id"]

    # Buy 1,000 @ 1,000 on broker 2 -> auto fee = floor(1,000,000 * 0.001425 * 0.20) = 285
    r_tx = client.post(
        "/api/transactions",
        json={
            "account_id": b2_id,
            "trade_date": "2025-05-02",
            "tx_type": "BUY",
            "market": "TW",
            "symbol": "2330",
            "quantity": 1000,
            "price": 1000,
        },
        headers=headers,
    )
    assert r_tx.status_code == 201
    tx_body = r_tx.json()
    assert tx_body["account_id"] == b2_id
    assert tx_body["account_name"] == "國泰證券"
    assert tx_body["fee"] == 285.0
    assert tx_body["tax"] == 0.0

    # Updating broker 2's discount from 0.20 to 0.60 WITHOUT apply_to_existing MUST preserve historical fee (285.0)
    r_upd_keep = client.put(
        f"/api/accounts/{b2_id}",
        json={"tw_fee_discount": 0.60},
        headers=headers,
    )
    assert r_upd_keep.status_code == 200
    tx_list_keep = client.get("/api/transactions", headers=headers).json()
    kept = next(t for t in tx_list_keep if t["id"] == tx_body["id"])
    assert kept["fee"] == 285.0

    # Explicitly opting in with apply_to_existing=True recalculates existing tx fee -> 855.0
    r_upd_apply = client.put(
        f"/api/accounts/{b2_id}",
        json={"tw_fee_discount": 0.60, "apply_to_existing": True},
        headers=headers,
    )
    assert r_upd_apply.status_code == 200
    # Need discount change to trigger recalc: test changing 0.60 -> 0.50 -> 0.60 with apply_to_existing=True
    r_upd_apply2 = client.put(
        f"/api/accounts/{b2_id}",
        json={"tw_fee_discount": 0.50, "apply_to_existing": True},
        headers=headers,
    )
    assert r_upd_apply2.status_code == 200
    tx_list = client.get("/api/transactions", headers=headers).json()
    recalced = next(t for t in tx_list if t["id"] == tx_body["id"])
    # floor(1,000,000 * 0.001425 * 0.50) = 712
    assert recalced["fee"] == 712.0

    # Cannot delete broker 2 while it still has transactions
    assert client.delete(f"/api/accounts/{b2_id}", headers=headers).status_code == 400

    # Delete the transaction -> now broker 2 can be deleted cleanly
    assert client.delete(f"/api/transactions/{tx_body['id']}", headers=headers).status_code == 204
    assert client.delete(f"/api/accounts/{b2_id}", headers=headers).status_code == 204
    assert len(client.get("/api/accounts", headers=headers).json()) == 1


def test_apply_to_existing_overwrites_manual_fee_settlement_and_interest(client: TestClient):
    setup = client.post("/api/auth/setup", json={"username": "u_recalc_manual", "password": "password123"})
    assert setup.status_code == 201
    headers = {"Authorization": f"Bearer {setup.json()['access_token']}"}
    account = _create_broker(
        client,
        headers,
        name="重算測試券商",
        tw_fee_discount=0.20,
        default_margin_rate=0.0625,
        default_pledge_rate=0.025,
    )

    def create_tx(**overrides):
        payload = {
            "account_id": account["id"],
            "trade_date": "2025-05-02",
            "market": "TW",
            "symbol": "2330",
            "quantity": 1000,
            "price": 100,
            **overrides,
        }
        response = client.post("/api/transactions", json=payload, headers=headers)
        assert response.status_code == 201, response.text
        return response.json()

    cash_buy = create_tx(
        tx_type="BUY",
        fee=900,
        actual_twd_amount=150000,
    )
    margin_buy = create_tx(
        tx_type="MARGIN_BUY",
        fee=800,
        actual_twd_amount=90000,
        margin_ratio=0.6,
        self_funded_amount=90000,
        loan_amount=60000,
        interest_rate=0.12,
    )
    pledge = create_tx(
        tx_type="PLEDGE_SET",
        quantity=500,
        price=0,
        loan_amount=50000,
        interest_rate=0.11,
    )

    response = client.put(
        f"/api/accounts/{account['id']}",
        json={
            "tw_fee_discount": 0.60,
            "default_margin_rate": 0.05,
            "default_pledge_rate": 0.03,
            "apply_to_existing": True,
        },
        headers=headers,
    )
    assert response.status_code == 200, response.text
    txs = {tx["id"]: tx for tx in client.get("/api/transactions", headers=headers).json()}

    assert txs[cash_buy["id"]]["fee"] == 85.0
    assert txs[cash_buy["id"]]["actual_twd_amount"] is None
    assert txs[margin_buy["id"]]["fee"] == 85.0
    assert txs[margin_buy["id"]]["actual_twd_amount"] is None
    assert txs[margin_buy["id"]]["self_funded_amount"] is None
    assert txs[margin_buy["id"]]["interest_rate"] == 0.05
    assert txs[pledge["id"]]["interest_rate"] == 0.03


def test_bulk_update_transactions_broker_recalc_and_notes(client: TestClient):
    r = client.post("/api/auth/setup", json={"username": "u_bulk", "password": "password123"})
    assert r.status_code == 201
    headers = {"Authorization": f"Bearer {r.json()['access_token']}"}
    _create_broker(client, headers, name="元大證券")

    # Create a second broker (2.0-fold discount, 1 TWD odd-lot min fee)
    r_b2 = client.post(
        "/api/accounts",
        json={
            "name": "永豐金證券",
            "account_type": "TW_BROKER",
            "currency": "TWD",
            "tw_fee_rate": 0.001425,
            "tw_fee_discount": 0.20,
            "tw_min_fee": 20.0,
            "tw_odd_lot_min_fee": 1.0,
            "default_margin_rate": 0.061,
        },
        headers=headers,
    )
    assert r_b2.status_code == 201
    b2_id = r_b2.json()["id"]

    # Seed 2 transactions with 0 fee/tax initially (BUY 1000 @ 1000, SELL 500 @ 1100)
    r1 = client.post(
        "/api/transactions",
        json={
            "trade_date": "2025-05-02",
            "tx_type": "BUY",
            "market": "TW",
            "symbol": "2330",
            "quantity": 1000,
            "price": 1000,
            "fee": 0,
            "tax": 0,
        },
        headers=headers,
    )
    assert r1.status_code == 201
    id1 = r1.json()["id"]

    r2 = client.post(
        "/api/transactions",
        json={
            "trade_date": "2025-05-10",
            "tx_type": "SELL",
            "market": "TW",
            "symbol": "2330",
            "quantity": 500,
            "price": 1100,
            "fee": 0,
            "tax": 0,
        },
        headers=headers,
    )
    assert r2.status_code == 201
    id2 = r2.json()["id"]

    # Moving ONLY the SELL to broker 2 without the BUY must fail FIFO integrity (400)
    r_bad = client.put(
        "/api/transactions/bulk",
        json={"transaction_ids": [id2], "account_id": b2_id},
        headers=headers,
    )
    assert r_bad.status_code == 400

    # Moving BOTH to broker 2 + recalculating fee & statutory tax + updating note succeeds atomically
    r_ok = client.put(
        "/api/transactions/bulk",
        json={
            "transaction_ids": [id1, id2],
            "account_id": b2_id,
            "recalculate_fee_tax": True,
            "note": "批量轉移至永豐",
        },
        headers=headers,
    )
    assert r_ok.status_code == 200, r_ok.text
    assert r_ok.json()["updated_count"] == 2

    txs = {t["id"]: t for t in client.get("/api/transactions", headers=headers).json()}
    assert txs[id1]["account_id"] == b2_id
    assert txs[id1]["account_name"] == "永豐金證券"
    # BUY 1,000,000 * 0.001425 * 0.20 = 285
    assert txs[id1]["fee"] == 285.0
    assert txs[id1]["tax"] == 0.0
    assert txs[id1]["note"] == "批量轉移至永豐"

    # SELL 550,000 * 0.001425 * 0.20 = 156.75 -> floor 156; statutory tax 0.3% = 1650
    assert txs[id2]["account_id"] == b2_id
    assert txs[id2]["fee"] == 156.0
    assert txs[id2]["tax"] == 1650.0
    assert txs[id2]["note"] == "批量轉移至永豐"

    # Also verify changing broker on a MARGIN_BUY automatically applies ALL broker settings
    # (fee, tax, default_margin_rate) even without setting recalculate_fee_tax=True!
    r_m = client.post(
        "/api/transactions",
        json={
            "trade_date": "2025-05-12",
            "tx_type": "MARGIN_BUY",
            "market": "TW",
            "symbol": "2317",
            "quantity": 1000,
            "price": 200,
            "fee": 0,
            "tax": 0,
            "interest_rate": 0.065,
        },
        headers=headers,
    )
    assert r_m.status_code == 201
    m_id = r_m.json()["id"]

    r_mbulk = client.put(
        "/api/transactions/bulk",
        json={"transaction_ids": [m_id], "account_id": b2_id},
        headers=headers,
    )
    assert r_mbulk.status_code == 200, r_mbulk.text
    m_after = {t["id"]: t for t in client.get("/api/transactions", headers=headers).json()}[m_id]
    assert m_after["account_id"] == b2_id
    # 200,000 * 0.001425 * 0.20 = 57
    assert m_after["fee"] == 57.0
    assert m_after["tax"] == 0.0
    # Automatically inherited 永豐金證券's default_margin_rate (0.061)
    assert m_after["interest_rate"] == pytest.approx(0.061)


def test_delete_integrity_idor_and_privilege_guards(client: TestClient, monkeypatch):
    """Verify delete FIFO integrity, dividend IDOR block, settings admin guard, and 72-byte password 422."""
    # Setup admin + normal user
    r_admin = client.post("/api/auth/setup", json={"username": "sec_admin", "password": "password123"})
    assert r_admin.status_code == 201
    admin_headers = {"Authorization": f"Bearer {r_admin.json()['access_token']}"}
    admin_acct_id = _create_broker(client, admin_headers, name="管理員券商")["id"]

    # Password > 72 UTF-8 bytes returns clean 422 (never 500)
    r_long_pw = client.post(
        "/api/auth/register",
        json={"username": "long_pw_user", "password": "A" * 73},
    )
    assert r_long_pw.status_code == 422

    r_user = client.post("/api/auth/register", json={"username": "sec_user", "password": "password123"})
    assert r_user.status_code == 201
    user_headers = {"Authorization": f"Bearer {r_user.json()['access_token']}"}
    _create_broker(client, user_headers, name="一般用戶券商")

    # Non-admin cannot modify global settings (403) or call test-ai (403)
    assert client.put("/api/settings", json={"default_listed_haircut": 0.99}, headers=user_headers).status_code == 403
    assert client.post("/api/settings/test-ai", headers=user_headers).status_code == 403
    # Non-admin GET /api/settings hides ai_api_key_masked
    assert client.get("/api/settings", headers=user_headers).json()["ai_api_key_masked"] == ""
    # Non-admin CAN update their own user-scoped preference
    assert client.put("/api/settings", json={"color_scheme": "us"}, headers=user_headers).status_code == 200

    # Cross-tenant IDOR on PUT /api/transactions/dividends/{id}
    r_div = client.post(
        "/api/transactions/dividends",
        json={
            "pay_date": "2025-07-01",
            "dividend_type": "CASH",
            "market": "TW",
            "symbol": "2330",
            "currency": "TWD",
            "gross_amount": 5000,
        },
        headers=user_headers,
    )
    assert r_div.status_code == 201
    div_id = r_div.json()["id"]
    r_idor = client.put(
        f"/api/transactions/dividends/{div_id}",
        json={"account_id": admin_acct_id},
        headers=user_headers,
    )
    assert r_idor.status_code == 404

    # DELETE /api/transactions/{tx_id} must block deleting BUY when subsequent SELL depends on it
    r_buy = client.post(
        "/api/transactions",
        json={"trade_date": "2025-05-02", "tx_type": "BUY", "market": "TW", "symbol": "2330", "quantity": 1000, "price": 1000},
        headers=user_headers,
    )
    assert r_buy.status_code == 201
    buy_id = r_buy.json()["id"]
    r_sell = client.post(
        "/api/transactions",
        json={"trade_date": "2025-05-05", "tx_type": "SELL", "market": "TW", "symbol": "2330", "quantity": 1000, "price": 1050},
        headers=user_headers,
    )
    assert r_sell.status_code == 201
    assert client.delete(f"/api/transactions/{buy_id}", headers=user_headers).status_code == 400

    # DELETE /api/transactions/dividends/{div_id} blocks deleting STOCK dividend needed by later SELL
    r_sdiv = client.post(
        "/api/transactions/dividends",
        json={
            "pay_date": "2025-06-01",
            "dividend_type": "STOCK",
            "market": "TW",
            "symbol": "2884",
            "currency": "TWD",
            "stock_shares": 500,
        },
        headers=user_headers,
    )
    assert r_sdiv.status_code == 201
    sdiv_id = r_sdiv.json()["id"]
    assert (
        client.post(
            "/api/transactions",
            json={"trade_date": "2025-06-10", "tx_type": "SELL", "market": "TW", "symbol": "2884", "quantity": 500, "price": 30},
            headers=user_headers,
        ).status_code
        == 201
    )
    assert client.delete(f"/api/transactions/dividends/{sdiv_id}", headers=user_headers).status_code == 400

    # ALLOW_PUBLIC_REGISTRATION=false blocks public registration with 403
    from app.config import get_settings

    monkeypatch.setattr(get_settings(), "allow_public_registration", False)
    r_closed = client.post("/api/auth/register", json={"username": "blocked_user", "password": "password123"})
    assert r_closed.status_code == 403


def test_us_benchmark_fx_conversion_and_import_safety(client: TestClient):
    """Verify US benchmarks convert to TWD via historical FX, leading-zero CSV import, ai-commit atomicity, and CSV export escaping."""
    r = client.post("/api/auth/setup", json={"username": "fx_bench_user", "password": "password123"})
    assert r.status_code == 201
    headers = {"Authorization": f"Bearer {r.json()['access_token']}"}
    _create_broker(client, headers)

    # Import CSV with leading-zero TW ETF "0050" and percentage interest_rate "6.25"
    csv_body = (
        "trade_date,tx_type,market,symbol,name,is_etf,quantity,price,currency,fx_rate,interest_rate,note\n"
        "2025-05-02,BUY,TW,0050,元大台灣50,true,1000,180,TWD,1,,=SUM(A1:A2)\n"
        "2025-05-02,MARGIN_BUY,TW,2330,台積電,false,1000,1000,TWD,1,6.25,融資測試\n"
    ).encode("utf-8-sig")
    r_imp = client.post(
        "/api/transactions/import/commit",
        files={"file": ("test.csv", csv_body, "text/csv")},
        headers=headers,
    )
    assert r_imp.status_code == 200, r_imp.text
    txs = client.get("/api/transactions", headers=headers).json()
    etf_tx = next(t for t in txs if t["symbol"] == "0050")
    assert etf_tx["symbol"] == "0050"
    margin_tx = next(t for t in txs if t["symbol"] == "2330")
    assert margin_tx["interest_rate"] == pytest.approx(0.0625)

    # CSV export neutralizes leading '=' formula injection
    r_exp = client.get("/api/settings/export?format=csv", headers=headers)
    assert r_exp.status_code == 200
    assert "'=SUM(A1:A2)" in r_exp.text

    # AI commit with one invalid row rolls back atomically (zero new rows written)
    before_count = len(txs)
    r_ai_bad = client.post(
        "/api/transactions/import/ai-commit",
        json={
            "rows": [
                {"trade_date": "2025-05-05", "tx_type": "BUY", "market": "TW", "symbol": "2317", "quantity": 1000, "price": 180, "currency": "TWD", "fx_rate": 1.0},
                {"trade_date": "2025-05-06", "tx_type": "BOGUS_TYPE", "market": "TW", "symbol": "2317", "quantity": 1000, "price": 180, "currency": "TWD", "fx_rate": 1.0},
            ]
        },
        headers=headers,
    )
    assert r_ai_bad.status_code == 400
    assert len(client.get("/api/transactions", headers=headers).json()) == before_count

    # US benchmark (^GSPC) returns reflect USD/TWD FX movement (MockMarketDataProvider: start fx 31.5 -> end fx 32.0, bench 100 -> 105)
    # Raw USD return = +5.0%; FX-converted TWD return = (105*32.0 / (100*31.5) - 1) * 100 = +6.67%
    # Endpoint strictly enforces price-only (include_dividends=False) even if caller passes include_dividends=true
    r_bench = client.get("/api/portfolio/benchmark?symbol=%5EGSPC&range=ALL&include_dividends=true", headers=headers)
    assert r_bench.status_code == 200, r_bench.text
    assert r_bench.json()["include_dividends"] is False
    bench_ret = r_bench.json()["benchmark_period_return_pct"]
    assert bench_ret > 6.0  # Strictly greater than raw 5.0% USD return due to TWD depreciation (31.5 -> 32.0)












def test_onboarding_state_new_user_and_existing_user_with_transactions(client: TestClient):
    r = client.post("/api/auth/setup", json={"username": "onb_user", "password": "password123"})
    assert r.status_code == 201
    headers = {"Authorization": f"Bearer {r.json()['access_token']}"}

    # Brand-new user: 0 brokers, cannot create transaction before creating a broker
    assert client.get("/api/accounts", headers=headers).json() == []
    assert client.get("/api/accounts/default", headers=headers).json() is None
    r_blocked_tx = client.post(
        "/api/transactions",
        json={"trade_date": "2025-01-02", "tx_type": "BUY", "symbol": "2330", "quantity": 1000, "price": 900},
        headers=headers,
    )
    assert r_blocked_tx.status_code == 400

    # Onboarding required, broker params not configured yet
    s = client.get("/api/settings", headers=headers).json()
    assert s["onboarding_broker_done"] is False
    assert s["onboarding_completed"] is False

    # Step 1 done: create first broker and mark broker setup done
    acct = _create_broker(client, headers, name="國泰證券")
    s = client.put("/api/settings", json={"onboarding_broker_done": True}, headers=headers).json()
    assert s["onboarding_broker_done"] is True
    assert s["onboarding_completed"] is False

    # Deleting the last unused broker resets onboarding_broker_done back to False
    assert client.delete(f"/api/accounts/{acct['id']}", headers=headers).status_code == 204
    s = client.get("/api/settings", headers=headers).json()
    assert s["onboarding_broker_done"] is False
    assert s["onboarding_completed"] is False

    # Re-create broker and finish onboarding
    _create_broker(client, headers, name="元大證券")
    s = client.put("/api/settings", json={"onboarding_completed": True}, headers=headers).json()
    assert s["onboarding_broker_done"] is True
    assert s["onboarding_completed"] is True


def test_onboarding_skipped_for_user_with_existing_transactions(client: TestClient):
    r = client.post("/api/auth/setup", json={"username": "onb_old", "password": "password123"})
    headers = {"Authorization": f"Bearer {r.json()['access_token']}"}
    acct = _create_broker(client, headers, name="既有用戶券商")
    r_tx = client.post(
        "/api/transactions",
        json={
            "account_id": acct["id"],
            "trade_date": "2025-01-02",
            "tx_type": "BUY",
            "symbol": "2330",
            "quantity": 1000,
            "price": 900,
        },
        headers=headers,
    )
    assert r_tx.status_code in (200, 201), r_tx.text
    s = client.get("/api/settings", headers=headers).json()
    assert s["onboarding_completed"] is True
    assert s["onboarding_broker_done"] is True


def test_public_launch_security_headers_and_ai_daily_quota(client: TestClient, monkeypatch):
    # Security headers present on API responses & auth status exposes allow_public_registration
    r_status = client.get("/api/auth/status")
    assert r_status.status_code == 200
    assert r_status.headers.get("x-content-type-options") == "nosniff"
    assert r_status.headers.get("x-frame-options") == "DENY"
    assert r_status.json()["allow_public_registration"] is True

    # Setup admin + register regular user
    r_admin = client.post("/api/auth/setup", json={"username": "quota_admin", "password": "password123"})
    admin_headers = {"Authorization": f"Bearer {r_admin.json()['access_token']}"}
    _create_broker(client, admin_headers, name="管理員券商")

    r_user = client.post("/api/auth/register", json={"username": "quota_user", "password": "password123"})
    user_headers = {"Authorization": f"Bearer {r_user.json()['access_token']}"}
    _create_broker(client, user_headers, name="用戶券商")

    # Enforce daily AI limit of 1 for regular users; 2nd request gets 429, admin remains exempt
    from app.config import get_settings

    monkeypatch.setattr(get_settings(), "ai_daily_limit_per_user", 1)
    sample_text = "日期,動作,代號,股數,價格\n2025-01-02,買進,2330,1000,900"

    r1 = client.post("/api/transactions/import/ai-parse", data={"raw_text": sample_text, "use_ai": "true"}, headers=user_headers)
    assert r1.status_code == 200, r1.text
    r2 = client.post("/api/transactions/import/ai-parse", data={"raw_text": sample_text, "use_ai": "true"}, headers=user_headers)
    assert r2.status_code == 429

    # Admin is exempt from daily quota
    r_a1 = client.post("/api/transactions/import/ai-parse", data={"raw_text": sample_text, "use_ai": "true"}, headers=admin_headers)
    r_a2 = client.post("/api/transactions/import/ai-parse", data={"raw_text": sample_text, "use_ai": "true"}, headers=admin_headers)
    assert r_a1.status_code == 200
    assert r_a2.status_code == 200


def test_weekend_summary_displays_friday_session_day_change_with_db_fallback(client: TestClient, monkeypatch):
    """On weekends/holidays when live quotes have price == prev_close, /summary backfills Friday vs Thursday close from DB cache."""
    from zoneinfo import ZoneInfo
    import app.routers.portfolio as portfolio_router
    from app.models import MarketPriceCache
    from app.services.portfolio_builder import resolve_effective_tw_session_date

    r_setup = client.post("/api/auth/setup", json={"username": "weekend_user", "password": "password123"})
    assert r_setup.status_code == 201
    headers = {"Authorization": f"Bearer {r_setup.json()['access_token']}"}
    acct = _create_broker(client, headers, name="假日測試券商")

    r_tx = client.post(
        "/api/transactions",
        json={
            "account_id": acct["id"],
            "trade_date": "2026-12-01",
            "tx_type": "BUY",
            "symbol": "2330",
            "quantity": 1000,
            "price": 2200,
        },
        headers=headers,
    )
    assert r_tx.status_code == 201

    # Seed Thursday (2026-12-03: 2315) and Friday (2026-12-04: 2260) closes in MarketPriceCache
    db_gen = app.dependency_overrides[get_db]()
    db = next(db_gen)
    try:
        db.add_all(
            [
                MarketPriceCache(symbol="^TWII", price_date=date(2026, 12, 3), close_price=23000.0),
                MarketPriceCache(symbol="^TWII", price_date=date(2026, 12, 4), close_price=22800.0),
                MarketPriceCache(symbol="2330", price_date=date(2026, 12, 3), close_price=2315.0),
                MarketPriceCache(symbol="2330", price_date=date(2026, 12, 4), close_price=2260.0),
            ]
        )
        db.commit()
    finally:
        db.close()

    monkeypatch.setattr(
        MockMarketDataProvider,
        "get_benchmark_history",
        lambda self, db, sym, s, e: {date(2026, 12, 3): 23000.0, date(2026, 12, 4): 22800.0},
    )

    # Simulate Saturday 2026-12-05 15:00 Taipei time
    sat_tw = datetime(2026, 12, 5, 15, 0, tzinfo=ZoneInfo("Asia/Taipei"))
    monkeypatch.setattr(portfolio_router, "today_taipei", lambda: date(2026, 12, 5))
    monkeypatch.setattr(
        portfolio_router,
        "resolve_effective_tw_session_date",
        lambda tw_non_trading_dates=None: resolve_effective_tw_session_date(sat_tw, tw_non_trading_dates),
    )

    # Simulate flat weekend quote (price == prev_close == 2260.0)
    def flat_weekend_quotes(self, symbols_with_market, force_refresh=False):
        now = datetime.now(timezone.utc).replace(tzinfo=None)
        res = {}
        for sym, mkt in symbols_with_market:
            res[sym] = QuoteData(
                symbol=sym,
                price=2260.0,
                prev_close=2260.0,
                currency="TWD" if mkt == "TW" else "USD",
                updated_at=now,
                source="twse_tpex",
            )
        return res, 32.0, now

    monkeypatch.setattr(MockMarketDataProvider, "get_quotes", flat_weekend_quotes)

    r_sum = client.get("/api/portfolio/summary", headers=headers)
    assert r_sum.status_code == 200, r_sum.text
    body = r_sum.json()
    assert body["day_change_date"] == "2026-12-04"
    assert body["day_change_twd"] == pytest.approx(-55000.0)
    assert body["holdings"][0]["day_change_twd"] == pytest.approx(-55000.0)


def test_benchmark_endpoint_renders_full_timeline_with_or_without_prior_trades(client: TestClient, monkeypatch):
    """Benchmark API must return points across the full selected range even when no trades existed earlier."""
    import app.routers.portfolio as portfolio_router

    r_setup = client.post("/api/auth/setup", json={"username": "timeline_user", "password": "password123"})
    assert r_setup.status_code == 201
    headers = {"Authorization": f"Bearer {r_setup.json()['access_token']}"}

    from zoneinfo import ZoneInfo

    monkeypatch.setattr(portfolio_router, "now_taipei", lambda: datetime(2026, 12, 4, 15, 0, tzinfo=ZoneInfo("Asia/Taipei")))
    monkeypatch.setattr(portfolio_router, "today_taipei", lambda: date(2026, 12, 4))
    monkeypatch.setattr(portfolio_router, "resolve_effective_tw_session_date", lambda tw_non_trading_dates=None: date(2026, 12, 4))

    # 1. Zero transactions at all -> still returns full 6M timeline (2026-06-07 .. 2026-12-04) at 0%
    r_empty = client.get("/api/portfolio/benchmark?symbol=^TWII&range=6M", headers=headers)
    assert r_empty.status_code == 200, r_empty.text
    empty_body = r_empty.json()
    assert empty_body["start_date"] == "2026-06-07"
    assert empty_body["end_date"] == "2026-12-04"
    assert len(empty_body["points"]) > 100
    assert empty_body["points"][0]["portfolio_return_pct"] == 0.0
    assert empty_body["points"][-1]["portfolio_return_pct"] == 0.0

    # 2. First transaction on 2026-11-20 -> 6M timeline still starts at 2026-06-07
    acct = _create_broker(client, headers, name="時間線券商")
    r_tx = client.post(
        "/api/transactions",
        json={
            "account_id": acct["id"],
            "trade_date": "2026-11-20",
            "tx_type": "BUY",
            "symbol": "2330",
            "quantity": 1000,
            "price": 1000,
        },
        headers=headers,
    )
    assert r_tx.status_code == 201

    r_6m = client.get("/api/portfolio/benchmark?symbol=^TWII&range=6M", headers=headers)
    assert r_6m.status_code == 200, r_6m.text
    body_6m = r_6m.json()
    assert body_6m["start_date"] == "2026-06-07"
    assert body_6m["end_date"] == "2026-12-04"
    assert body_6m["points"][0]["date"] == "2026-06-07"
    assert body_6m["points"][0]["portfolio_return_pct"] == 0.0
    assert body_6m["cash_flow_events_count"] == 1


def test_single_quote_endpoint(client: TestClient):
    r_setup = client.post("/api/auth/setup", json={"username": "quote_user", "password": "securepassword"})
    assert r_setup.status_code == 201, r_setup.text
    headers = {"Authorization": f"Bearer {r_setup.json()['access_token']}"}

    r_tw = client.get("/api/portfolio/quote?symbol=2330.TW", headers=headers)
    assert r_tw.status_code == 200, r_tw.text
    tw_body = r_tw.json()
    assert tw_body["symbol"] == "2330"
    assert tw_body["market"] == "TW"
    assert tw_body["currency"] == "TWD"
    assert tw_body["price"] == 1100.0
    assert tw_body["prev_close"] == 1080.0
    assert tw_body["name"] == "台積電"

    r_us = client.get("/api/portfolio/quote?symbol=nvda", headers=headers)
    assert r_us.status_code == 200, r_us.text
    us_body = r_us.json()
    assert us_body["symbol"] == "NVDA"
    assert us_body["market"] == "US"
    assert us_body["currency"] == "USD"
    assert us_body["price"] == 140.0
    assert us_body["usd_twd_rate"] == 32.0


def test_paper_trading_full_lifecycle_and_isolation(client: TestClient):
    r_setup = client.post("/api/auth/setup", json={"username": "paper_trader", "password": "securepassword"})
    assert r_setup.status_code == 201, r_setup.text
    headers = {"Authorization": f"Bearer {r_setup.json()['access_token']}"}
    _create_broker(client, headers, name="模擬費率券商")

    # Seed a real holding: 1000 shares of 2330 @ 1000 TWD (mock live price is 1100)
    r_real_buy = client.post(
        "/api/transactions",
        json={
            "trade_date": "2025-05-02",
            "tx_type": "BUY",
            "market": "TW",
            "symbol": "2330",
            "quantity": 1000,
            "price": 1000,
        },
        headers=headers,
    )
    assert r_real_buy.status_code == 201, r_real_buy.text

    # 1. Default summary starts from the user's real holding (1000 shares of 2330, UNCHANGED)
    r0 = client.get("/api/paper/summary", headers=headers)
    assert r0.status_code == 200, r0.text
    s0 = r0.json()
    assert s0["baseline"]["holdings_count"] == 1
    assert s0["simulated"]["holdings_count"] == 1
    assert s0["delta_market_value_twd"] == 0.0
    assert s0["net_cash_flow_twd"] == 0.0
    assert len(s0["holdings"]) == 1
    assert s0["holdings"][0]["symbol"] == "2330"
    assert s0["holdings"][0]["status"] == "UNCHANGED"
    assert s0["holdings"][0]["baseline_quantity"] == 1000.0
    assert s0["holdings"][0]["quantity"] == 1000.0

    # 2. Simulate averaging down: buy 1000 more 2330 @ 900 -> avg drops from 1000 to 950, status ADDED
    r_add = client.post(
        "/api/paper/orders",
        json={"side": "BUY", "symbol": "2330.TW", "quantity": 1000, "price": 900, "note": "逢低加碼"},
        headers=headers,
    )
    assert r_add.status_code == 201, r_add.text
    s1 = r_add.json()
    assert s1["changed_holdings_count"] == 1
    assert s1["net_cash_flow_twd"] < -900_000.0
    h_2330 = s1["holdings"][0]
    assert h_2330["status"] == "ADDED"
    assert h_2330["baseline_quantity"] == 1000.0
    assert h_2330["quantity"] == 2000.0
    assert h_2330["delta_quantity"] == 1000.0
    assert h_2330["baseline_avg_cost_orig"] == 1000.0
    assert h_2330["avg_cost_orig"] == 950.0
    assert h_2330["delta_avg_cost_pct"] == -5.0
    add_order_id = s1["orders"][0]["id"]

    # Ensure real portfolio remains completely untouched (still 1000 shares)
    r_real = client.get("/api/portfolio/summary", headers=headers)
    assert r_real.status_code == 200
    assert len(r_real.json()["holdings"]) == 1
    assert r_real.json()["holdings"][0]["quantity"] == 1000.0

    # 3. Simulate buying a brand-new US stock (10 shares NVDA @ live 140 USD) -> status NEW, TW/US weights shift
    r_new_us = client.post(
        "/api/paper/orders",
        json={"side": "BUY", "symbol": "NVDA", "quantity": 10},
        headers=headers,
    )
    assert r_new_us.status_code == 201, r_new_us.text
    s2 = r_new_us.json()
    assert s2["baseline"]["holdings_count"] == 1
    assert s2["simulated"]["holdings_count"] == 2
    assert s2["baseline"]["us_weight_pct"] == 0.0
    assert s2["simulated"]["us_weight_pct"] > 0.0
    nvda_h = next(h for h in s2["holdings"] if h["symbol"] == "NVDA")
    assert nvda_h["status"] == "NEW"
    assert nvda_h["baseline_quantity"] == 0.0
    assert nvda_h["quantity"] == 10.0

    # 4. Reject oversell beyond real + simulated shares (2330 has 2000, selling 2500 fails)
    r_oversell = client.post(
        "/api/paper/orders",
        json={"side": "SELL", "symbol": "2330", "quantity": 2500, "price": 1150},
        headers=headers,
    )
    assert r_oversell.status_code == 400

    # 5. Simulate selling 1500 shares of 2330 @ 1200 -> FIFO consumes real 1000@1000 + sim 500@900
    r_sell = client.post(
        "/api/paper/orders",
        json={"side": "SELL", "symbol": "2330", "quantity": 1500, "price": 1200, "note": "分批停利"},
        headers=headers,
    )
    assert r_sell.status_code == 201, r_sell.text
    s3 = r_sell.json()
    assert s3["simulated_realized_pnl_twd"] > 340_000.0
    assert s3["closed_trades_count"] == 1
    assert s3["win_trades_count"] == 1
    h_2330_after = next(h for h in s3["holdings"] if h["symbol"] == "2330")
    assert h_2330_after["status"] == "REDUCED"
    assert h_2330_after["quantity"] == 500.0
    assert h_2330_after["delta_quantity"] == -500.0
    assert h_2330_after["simulated_realized_pnl_twd"] > 340_000.0
    sell_order_id = s3["orders"][0]["id"]

    # 6. Deleting earlier 2330 BUY while 1500-share SELL exists must fail (only 1000 real shares); deleting SELL succeeds
    r_del_add = client.delete(f"/api/paper/orders/{add_order_id}", headers=headers)
    assert r_del_add.status_code == 400

    r_del_sell = client.delete(f"/api/paper/orders/{sell_order_id}", headers=headers)
    assert r_del_sell.status_code == 200, r_del_sell.text
    assert r_del_sell.json()["simulated_realized_pnl_twd"] == 0.0

    # 7. Reset clears all simulated orders and restores pure real holdings baseline
    r_reset = client.post("/api/paper/reset", headers=headers)
    assert r_reset.status_code == 200, r_reset.text
    sr = r_reset.json()
    assert sr["total_orders_count"] == 0
    assert sr["changed_holdings_count"] == 0
    assert sr["delta_market_value_twd"] == 0.0
    assert len(sr["holdings"]) == 1
    assert sr["holdings"][0]["symbol"] == "2330"
    assert sr["holdings"][0]["status"] == "UNCHANGED"
    assert sr["holdings"][0]["quantity"] == 1000.0


def test_viewer_can_edit_own_account_but_readonly_for_others(client: TestClient):
    # 1. Setup admin user
    r_admin = client.post("/api/auth/setup", json={"username": "admin_vtest", "password": "password123"})
    assert r_admin.status_code == 201
    admin_id = r_admin.json()["user_id"]
    admin_headers = {"Authorization": f"Bearer {r_admin.json()['access_token']}"}

    # 2. Admin creates a viewer user
    r_create = client.post(
        "/api/admin/users",
        json={"username": "viewer_self_edit", "password": "password123", "is_admin": False, "is_viewer": True},
        headers=admin_headers,
    )
    assert r_create.status_code == 201, r_create.text
    viewer_id = r_create.json()["id"]

    # 3. Viewer logs in
    r_login = client.post("/api/auth/login", json={"username": "viewer_self_edit", "password": "password123"})
    assert r_login.status_code == 200
    assert r_login.json()["is_viewer"] is True
    viewer_headers = {"Authorization": f"Bearer {r_login.json()['access_token']}"}

    # 4. Viewer CAN create/edit/delete on their OWN account (both without header and with X-Act-As-User-Id == self)
    r_own_acct = client.post(
        "/api/accounts",
        json={"name": "檢視者自己的證券戶", "account_type": "TW_BROKER"},
        headers=viewer_headers,
    )
    assert r_own_acct.status_code == 201, r_own_acct.text
    own_acct_id = r_own_acct.json()["id"]

    r_own_upd = client.put(
        f"/api/accounts/{own_acct_id}",
        json={"name": "檢視者修改後證券戶"},
        headers={**viewer_headers, "X-Act-As-User-Id": str(viewer_id)},
    )
    assert r_own_upd.status_code == 200, r_own_upd.text
    assert r_own_upd.json()["name"] == "檢視者修改後證券戶"

    r_own_tx = client.post(
        "/api/transactions",
        json={
            "account_id": own_acct_id,
            "trade_date": "2025-05-02",
            "tx_type": "BUY",
            "market": "TW",
            "symbol": "2330",
            "quantity": 100,
            "price": 900,
        },
        headers=viewer_headers,
    )
    assert r_own_tx.status_code == 201, r_own_tx.text

    # 5. Viewer CAN read another user's data via X-Act-As-User-Id
    act_as_admin = {**viewer_headers, "X-Act-As-User-Id": str(admin_id)}
    r_other_get = client.get("/api/accounts", headers=act_as_admin)
    assert r_other_get.status_code == 200

    # 6. Viewer is BLOCKED (403) from mutating another user's data
    r_other_post = client.post(
        "/api/accounts",
        json={"name": "嘗試修改管理員帳戶", "account_type": "TW_BROKER"},
        headers=act_as_admin,
    )
    assert r_other_post.status_code == 403

    # 7. Viewer still cannot access admin-only endpoints
    assert client.get("/api/admin/overview", headers=viewer_headers).status_code == 403


def test_error_responses_preserve_cors_headers_on_500_and_503(client: TestClient, monkeypatch):
    from sqlalchemy.exc import OperationalError
    import app.main as main_mod
    import app.routers.auth as auth_router_mod

    allowed_origin = main_mod._cors_origins[0] if main_mod._cors_origins else "http://localhost:5173"

    # 1. Database OperationalError -> 503 JSON with CORS headers preserved
    def _raise_db_err(*args, **kwargs):
        raise OperationalError("SELECT 1", {}, Exception("connection closed by peer"))

    monkeypatch.setattr(auth_router_mod, "_run_with_db_retry", _raise_db_err)
    r_503 = client.post(
        "/api/auth/login",
        json={"username": "any_user", "password": "password123"},
        headers={"Origin": allowed_origin},
    )
    assert r_503.status_code == 503
    assert r_503.headers.get("access-control-allow-origin") == allowed_origin
    assert r_503.headers.get("access-control-allow-credentials") == "true"
    assert "資料庫連線" in r_503.json()["detail"]

    # 2. Unhandled Exception -> 500 JSON caught inside CORSMiddleware with CORS headers preserved
    def _raise_unhandled(*args, **kwargs):
        raise RuntimeError("unexpected internal failure")

    monkeypatch.setattr(auth_router_mod, "_run_with_db_retry", _raise_unhandled)
    r_500 = client.post(
        "/api/auth/login",
        json={"username": "any_user", "password": "password123"},
        headers={"Origin": allowed_origin},
    )
    assert r_500.status_code == 500
    assert r_500.headers.get("access-control-allow-origin") == allowed_origin
    assert r_500.headers.get("access-control-allow-credentials") == "true"
    assert "暫時性錯誤" in r_500.json()["detail"]


def test_login_retries_transient_db_disconnect(client: TestClient, monkeypatch):
    from sqlalchemy.exc import OperationalError
    import app.main as main_mod
    import app.routers.auth as auth_router_mod

    r_setup = client.post("/api/auth/setup", json={"username": "retry_user", "password": "password123"})
    assert r_setup.status_code == 201

    sleep_calls: List[float] = []
    dispose_calls: List[bool] = []
    monkeypatch.setattr(auth_router_mod.time, "sleep", lambda sec: sleep_calls.append(sec))
    monkeypatch.setattr(auth_router_mod.engine, "dispose", lambda: dispose_calls.append(True))

    orig_query = Session.query
    fail_budget = {"remaining": 1}

    def flaky_query(self, *entities, **kwargs):
        if fail_budget["remaining"] > 0:
            fail_budget["remaining"] -= 1
            raise OperationalError("SELECT users", {}, Exception("SSL connection has been closed unexpectedly"))
        return orig_query(self, *entities, **kwargs)

    monkeypatch.setattr(Session, "query", flaky_query)

    # First DB query fails transiently, retry succeeds and logs in cleanly
    r_ok = client.post("/api/auth/login", json={"username": "retry_user", "password": "password123"})
    assert r_ok.status_code == 200, r_ok.text
    assert r_ok.json()["username"] == "retry_user"
    assert len(sleep_calls) == 1
    assert len(dispose_calls) == 1

    # If DB keeps failing beyond retry limit, returns 503 with CORS headers
    allowed_origin = main_mod._cors_origins[0] if main_mod._cors_origins else "http://localhost:5173"
    fail_budget["remaining"] = 5
    r_fail = client.post(
        "/api/auth/login",
        json={"username": "retry_user", "password": "password123"},
        headers={"Origin": allowed_origin},
    )
    assert r_fail.status_code == 503
    assert r_fail.headers.get("access-control-allow-origin") == allowed_origin
    assert len(sleep_calls) == 2
    assert len(dispose_calls) == 2


def test_neon_quota_error_fails_fast_with_clear_message_and_health_does_not_mark_activity(
    client: TestClient, monkeypatch
):
    from sqlalchemy.exc import OperationalError
    import app.main as main_mod
    import app.routers.auth as auth_router_mod

    # 1. /api/health and non-API 404 bot probes must NOT mark user activity (so keepalive/bots never wake Neon DB)
    monkeypatch.setattr(main_mod, "_LAST_API_ACTIVITY_TS", 0.0)
    r_health = client.get("/api/health")
    assert r_health.status_code == 200
    assert r_health.json()["status"] == "ok"
    assert main_mod._has_recent_user_activity() is False

    r_bot = client.get("/wp-login.php")
    assert r_bot.status_code == 404
    assert main_mod._has_recent_user_activity() is False

    r_unauth = client.get("/api/portfolio/summary")
    assert r_unauth.status_code == 401
    assert main_mod._has_recent_user_activity() is False

    # 2. Genuine successful /api/* response DOES mark user activity
    r_status = client.get("/api/auth/status")
    assert r_status.status_code == 200
    assert main_mod._has_recent_user_activity() is True

    # 3. Neon quota exceeded fails fast (no retry sleep), returns explicit 503 + CORS headers, and does NOT mark activity
    monkeypatch.setattr(main_mod, "_LAST_API_ACTIVITY_TS", 0.0)
    sleep_calls: List[float] = []
    monkeypatch.setattr(auth_router_mod.time, "sleep", lambda sec: sleep_calls.append(sec))

    def _raise_quota(self, *entities, **kwargs):
        raise OperationalError(
            "SELECT users",
            {},
            Exception("ERROR:  Your account or project has exceeded the quota. Upgrade your plan to increase limits."),
        )

    monkeypatch.setattr(Session, "query", _raise_quota)
    allowed_origin = main_mod._cors_origins[0] if main_mod._cors_origins else "http://localhost:5173"
    r_quota = client.post(
        "/api/auth/login",
        json={"username": "Ryan", "password": "password123"},
        headers={"Origin": allowed_origin},
    )
    assert r_quota.status_code == 503
    assert r_quota.headers.get("access-control-allow-origin") == allowed_origin
    assert "Neon" in r_quota.json()["detail"]
    assert "額度上限" in r_quota.json()["detail"]
    assert len(sleep_calls) == 0
    assert main_mod._has_recent_user_activity() is False







