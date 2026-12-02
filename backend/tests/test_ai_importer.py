import pytest
from app.services.accounting import AccountConfig
from app.services.ai_importer import parse_arbitrary_table


def _default_acct() -> AccountConfig:
    return AccountConfig(
        id=1,
        name="主要投資帳戶",
        account_type="TW_BROKER",
        currency="TWD",
        tw_fee_rate=0.001425,
        tw_fee_discount=0.28,
        tw_min_fee=20.0,
        tw_odd_lot_min_fee=1.0,
        tw_tax_rate=0.003,
        tw_etf_tax_rate=0.001,
        us_fee_rate=0.0015,
        us_min_fee=15.0,
        us_fee_free=False,
        us_dividend_tax_rate=0.30,
    )


def test_ai_importer_smart_rules_handles_messy_tw_and_us_broker_table():
    # Simulated messy broker table with title banner, ROC dates, combined symbol+name, lots(張數), US stock, dividend, and total row
    messy_csv = """某券商歷史對帳單匯出報表,,,,,
產生日期：114/05/01,,,,,
成交日期,買賣別,標的,成交股數,成交單價,備註
114/01/15,現股買進,2330 台積電,"2,000","1,050",核心持股
114/02/10,資買,鴻海(2317),"3,000",180,融資佈局
114/03/05,Buy,NVDA NVIDIA,20,130.5,美股AI
114/04/10,現金股利,0050 元大台灣50,1,"12,000",配息
合計,,,5021,,
"""
    res = parse_arbitrary_table(
        default_account=_default_acct(),
        raw_text=messy_csv,
        use_ai=False,
    )
    assert res.engine_used == "smart_rules"
    assert res.total_rows == 4
    assert res.valid_rows == 4
    assert res.invalid_rows == 0

    r0, r1, r2, r3 = res.rows
    # ROC 114/01/15 -> 2025-01-15, split 2330 + 台積電
    assert r0.trade_date == "2025-01-15"
    assert r0.tx_type == "BUY"
    assert r0.symbol == "2330"
    assert r0.name == "台積電"
    assert r0.market == "TW"
    assert r0.quantity == 2000.0
    assert r0.price == 1050.0
    assert r0.fee == 837.0  # floor(2,100,000 * 0.001425 * 0.28)

    # 資買 -> MARGIN_BUY, 鴻海(2317) -> 2317 + 鴻海
    assert r1.trade_date == "2025-02-10"
    assert r1.tx_type == "MARGIN_BUY"
    assert r1.symbol == "2317"
    assert r1.name == "鴻海"

    # US stock auto-inferred
    assert r2.trade_date == "2025-03-05"
    assert r2.tx_type == "BUY"
    assert r2.symbol == "NVDA"
    assert r2.market == "US"
    assert r2.currency == "USD"

    # Cash dividend + ETF auto-inferred
    assert r3.tx_type == "CASH_DIVIDEND"
    assert r3.symbol == "0050"
    assert r3.is_etf is True
    assert r3.price == 12000.0
    assert "2330" in res.standard_csv


def test_ai_importer_handles_tw_lots_column():
    pasted_tsv = "交易日\t動作\t股票\t張數\t價格\n2025/05/01\t買進\t006208 富邦台50\t2\t110.5\n"
    res = parse_arbitrary_table(default_account=_default_acct(), raw_text=pasted_tsv, use_ai=False)
    assert res.valid_rows == 1
    assert res.rows[0].quantity == 2000.0
    assert res.rows[0].symbol == "006208"
    assert res.rows[0].is_etf is True


def test_ai_importer_supports_multisheet_excel_html_xls_json_and_multifile():
    import io
    import json
    import pandas as pd
    from app.services.ai_importer import UploadItem

    # 1. Multi-sheet Excel (.xlsx with 2 sheets)
    xlsx_buf = io.BytesIO()
    with pd.ExcelWriter(xlsx_buf, engine="openpyxl") as writer:
        pd.DataFrame([{"成交日期": "114/01/10", "買賣別": "現買", "標的": "2330 台積電", "股數": 1000, "成交價": 1080}]).to_excel(
            writer, sheet_name="台股現股", index=False
        )
        pd.DataFrame([{"Date": "2025-02-01", "Action": "Buy", "Symbol": "NVDA", "Qty": 10, "Price": 125}]).to_excel(
            writer, sheet_name="美股部位", index=False
        )

    # 2. Taiwan broker HTML-disguised .xls export
    html_xls = """<html><body><table>
        <tr><th>交易日期</th><th>類別</th><th>股名</th><th>股數</th><th>單價</th></tr>
        <tr><td>114/03/05</td><td>融資買進</td><td>鴻海(2317)</td><td>2,000</td><td>175</td></tr>
    </table></body></html>""".encode("utf-8")

    # 3. JSON backup/array file
    json_bytes = json.dumps(
        {
            "transactions": [
                {"trade_date": "2025-04-01", "tx_type": "BUY", "symbol": "QQQ", "quantity": 5, "price": 500}
            ]
        }
    ).encode("utf-8")

    # 4. Pasted Markdown table
    md_text = "| 日期 | 動作 | 標的 | 股數 | 價格 |\n|---|---|---|---|---|\n| 2025-05-01 | 買進 | 2454 聯發科 | 500 | 1350 |"

    res = parse_arbitrary_table(
        default_account=_default_acct(),
        files=[
            UploadItem(filename="broker_multi.xlsx", content=xlsx_buf.getvalue()),
            UploadItem(filename="yuanta_export.xls", content=html_xls),
            UploadItem(filename="backup.json", content=json_bytes),
        ],
        raw_text=md_text,
        use_ai=False,
    )

    assert res.total_rows == 5
    assert res.valid_rows == 5
    symbols = {r.symbol for r in res.rows}
    assert symbols == {"2330", "NVDA", "2317", "QQQ", "2454"}
    assert len(res.detected_sources) == 4


def test_ai_importer_image_without_key_gives_clear_guidance():
    from app.services.ai_importer import UploadItem

    fake_png = b"\x89PNG\r\n\x1a\n" + b"\x00" * 32
    res = parse_arbitrary_table(
        default_account=_default_acct(),
        files=[UploadItem(filename="screenshot.png", content=fake_png, content_type="image/png")],
        use_ai=True,
        ai_api_key="",
    )
    assert res.engine_used == "smart_rules"
    assert any("圖片截圖" in s for s in res.detected_sources)
    assert any("AI API Key" in w for w in res.warnings)


def test_ai_importer_distinguishes_buy_and_sell_across_tricky_formats():
    # Case 1: Taiwan broker two-column format (交易別=現股/融資 + 買賣別=買進/賣出/B/S)
    two_col_csv = """成交日期,交易別,買賣別,股票,股數,成交價,證交稅
114/01/10,現股,買進,2330 台積電,2000,1050,0
114/02/15,現股,賣出,2330 台積電,1000,1120,3360
114/03/01,融資,買進,2317 鴻海,3000,175,0
114/03/20,融資,賣出,2317 鴻海,1000,190,570
114/04/01,美股,B,NVDA,10,120,0
114/04/15,美股,S,NVDA,5,140,0
"""
    res1 = parse_arbitrary_table(default_account=_default_acct(), raw_text=two_col_csv, use_ai=False)
    assert [r.tx_type for r in res1.rows] == ["BUY", "SELL", "MARGIN_BUY", "MARGIN_SELL", "BUY", "SELL"]

    # Case 2: Separate buy_qty / sell_qty columns
    split_qty_csv = """交易日,標的,買進股數,賣出股數,單價
2025-05-01,0050 元大台灣50,3000,0,190
2025-06-01,0050 元大台灣50,0,1000,205
"""
    res2 = parse_arbitrary_table(default_account=_default_acct(), raw_text=split_qty_csv, use_ai=False)
    assert [r.tx_type for r in res2.rows] == ["BUY", "SELL"]
    assert [r.quantity for r in res2.rows] == [3000.0, 1000.0]

    # Case 3: Ambiguous side column resolved by TW securities tax (證交稅 > 0 => SELL) & signed net settlement
    tax_clue_csv = """日期,交易別,代號,股數,單價,證交稅,淨收付
2025-05-10,現股,2330,1000,1000,0,-1000399
2025-05-20,現股,2330,1000,1100,3300,+1096261
"""
    res3 = parse_arbitrary_table(default_account=_default_acct(), raw_text=tax_clue_csv, use_ai=False)
    assert [r.tx_type for r in res3.rows] == ["BUY", "SELL"]

    # Case 4: Headerless natural-language pasted lines (no column headers at all!)
    freeform_text = """114/03/10 買進 2330 台積電 2張 1050元
114/03/25 賣出 2330 台積電 1張 1120元
2025/04/01 融資買進 2317 鴻海 3000股 175
2025/04/18 融資賣出 2317 鴻海 1000股 190
2025-05-01 Buy NVDA 10 shares @ $120 FX 32.5
2025-05-15 Sell NVDA 5 shares @ $138 FX 32.2
"""
    res4 = parse_arbitrary_table(default_account=_default_acct(), raw_text=freeform_text, use_ai=False)
    assert len(res4.rows) == 6
    assert [r.tx_type for r in res4.rows] == ["BUY", "SELL", "MARGIN_BUY", "MARGIN_SELL", "BUY", "SELL"]
    assert res4.rows[0].quantity == 2000.0
    assert res4.rows[1].quantity == 1000.0
    assert res4.rows[4].symbol == "NVDA" and res4.rows[4].fx_rate == 32.5
    assert res4.rows[5].symbol == "NVDA" and res4.rows[5].price == 138.0


def test_ai_importer_margin_buy_auto_calculates_fee_when_missing_or_zero():
    from app.schemas import AIConvertedRow
    from app.services.ai_importer import _finalize_and_validate_row

    acct = _default_acct()
    # Expected TW fee for 3000 shares @ 175 = 525,000 * 0.001425 * 0.28 = 209.475 -> floor 209
    expected_fee = 209.0

    # Case A: LLM outputs fee=0 (common when margin screenshot omits fee column)
    row_zero = AIConvertedRow(
        trade_date="2025-03-01",
        symbol="2317",
        market="TW",
        tx_type="MARGIN_BUY",
        quantity=3000.0,
        price=175.0,
        fee=0.0,
        tax=0.0,
        margin_ratio=0.6,
    )
    out_zero = _finalize_and_validate_row(row_zero, acct)
    assert out_zero.fee == expected_fee
    assert out_zero.tax == 0.0
    assert out_zero.interest_rate == acct.default_margin_rate

    # Case B: LLM outputs fee=None
    row_none = AIConvertedRow(
        trade_date="2025-03-01",
        symbol="2317",
        market="TW",
        tx_type="MARGIN_BUY",
        quantity=3000.0,
        price=175.0,
        fee=None,
        tax=None,
        margin_ratio=0.6,
    )
    out_none = _finalize_and_validate_row(row_none, acct)
    assert out_none.fee == expected_fee
    assert out_none.interest_rate == acct.default_margin_rate

    # Case C: CSV with explicit fee=0 column for MARGIN_BUY still calculates broker fee
    csv_zero_fee = """日期,交易別,代號,股數,單價,手續費
2025-03-01,融資買進,2317,3000,175,0
"""
    parsed = parse_arbitrary_table(default_account=acct, raw_text=csv_zero_fee, use_ai=False)
    assert len(parsed.rows) == 1
    assert parsed.rows[0].tx_type == "MARGIN_BUY"
    assert parsed.rows[0].fee == expected_fee
    assert parsed.rows[0].interest_rate == acct.default_margin_rate



