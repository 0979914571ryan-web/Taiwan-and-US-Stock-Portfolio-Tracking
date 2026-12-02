# 個人台美股整合資產追蹤與槓桿風控系統

專為同時操作 **台股（現股、融資、現股抵繳、股票質押）** 與 **美股（台股複委託、海外券商）** 的個人投資者打造的全端 Web 應用程式。強調嚴謹的帳務計算引擎、含匯差台幣損益、按日計息、整戶維持率風控警示與深淺雙色 RWD 跨裝置體驗。

---

## 核心功能亮點

### 1. 嚴謹帳務與金融計算引擎（純邏輯模組 + 完整單元測試）
- **多帳戶與自訂費率**：支援台股券商（手續費基準率、折數、整股／零股低消、現股／ETF 證交稅）、台股複委託（美股手續費率／低消、股利預扣稅）、海外美股券商（免手續費設定）、以及各帳戶專屬融資／質押年利率與維持率警戒線。
- **嚴格 FIFO 核銷**：依「帳戶 + 股票代號 + 部位類型（現股／融資）」獨立追蹤買進批次（Lots），支援賣出核銷、融資現償成本無縫轉入現股、以及台股股票股利（零成本批次）。
- **美股含匯差台幣損益（TWD）**：完整記錄每筆買進之成交匯率與實際台幣成本，未實現與已實現損益皆以含匯差新台幣口徑精算。
- **現股抵繳與股票質押鎖定保護**：
  - 抵繳現股支援上市 70%、上櫃 60% 或自訂折數，並計入融資整戶維持率。
  - 持股明細清楚標記「抵繳鎖定」與「質押鎖定」，**賣出前自動檢核可用未鎖定股數，防止誤賣**。
- **按日計息與槓桿風控**：
  - 依 `借款本金 × 年利率 × 持有天數 / 365` 自動按日累計未實現利息並計入總負債。
  - 即時計算 **融資整戶維持率**、**質押維持率**、**距 130% 追繳線緩衝跌幅**、**實質槓桿倍數** 與 **預估日／月利息**。
  - 任一帳戶或整戶低於警戒線（預設 150%）時，儀表板頂部與風控面板即時顯示紅燈警示。

### 2. 報價快取與動態歷史曲線重算
- **盤中報價層（MarketDataProvider）**：台股優先查詢 **TWSE / TPEX 公開 API**，美股與備援使用 `yfinance`（自動辨識 `.TW` / `.TWO` / 含前導零與英數 ETF 如 `0050`、`00631L` / 美股 / `USDTWD=X`），內建 TTL 快取與手動強制刷新按鈕。
- **動態歷史回溯重算**：無需排程快照，結合交易紀錄、資料庫快取之歷史收盤價（含分割跳變自動偵測重抓）與歷史匯率動態重算每日資產曲線與「今日損益／每日損益」；**跨市場假日自動使用前值填補（Forward-fill）** 確保曲線平滑。
- **獨立大盤基準對比頁面（影子投組模擬法）**：內建 `^TWII`、`0050.TW`、`^GSPC`、`^SOX` 與自訂代號，**美股基準自動以歷史 `USD/TWD` 換算為新台幣口徑**，並依真實資金進出日期與金額模擬同步買賣大盤，精準計算超額報酬（Alpha）、XIRR、最大回撤、Sharpe 與 Beta。

### 3. 全 RWD 深淺色介面、批次匯入與多用戶管理
- **台股紅漲綠跌配色** + 深色／淺色主題持久化切換 + 隱私遮蔽模式。
- **7 大核心頁面**：總覽儀表板、持股明細與擔保管理（含底層 FIFO/AVG 批次展開）、交易紀錄與 AI/CSV/Excel 批次匯入精靈、槓桿管理與壓力測試、獨立績效對比、系統設定與 JSON/CSV 備份還原、管理員後台。
- **安全與權限控制**：JWT（Bearer Token + HttpOnly Cookie）、`bcrypt` 密碼雜湊、公開註冊開關（`ALLOW_PUBLIC_REGISTRATION`）、管理員權限分離與登入／AI 端點速率限制。

---

## 專案目錄結構

```text
個人股票資產追蹤/
├── backend/
│   ├── alembic/                 # Alembic 資料庫遷移
│   ├── app/
│   │   ├── main.py              # FastAPI 進入點
│   │   ├── config.py            # 環境變數設定
│   │   ├── database.py          # SQLAlchemy 2.0 (SQLite / PostgreSQL)
│   │   ├── models.py            # ORM 資料表定義
│   │   ├── schemas.py           # Pydantic v2 Schema
│   │   ├── auth.py              # JWT + bcrypt 驗證
│   │   ├── services/
│   │   │   ├── accounting.py    # FIFO、手續費稅金、抵繳/質押鎖定引擎
│   │   │   ├── margin.py        # 按日計息、維持率、130%緩衝、槓桿風控引擎
│   │   │   ├── history.py       # 跨市場假日對齊歷史曲線與大盤 Alpha 計算
│   │   │   ├── market_data.py   # MarketDataProvider (yfinance + TWSE/TPEX)
│   │   │   ├── portfolio_builder.py
│   │   │   └── importer.py      # CSV/Excel 範本與驗證匯入
│   │   └── routers/             # auth / accounts / transactions / portfolio / settings
│   ├── tests/                   # pytest 單元測試與 API 整合測試
│   ├── requirements.txt
│   └── Dockerfile
├── frontend/
│   ├── src/
│   │   ├── api/client.ts
│   │   ├── context/             # AuthContext, ThemeContext
│   │   ├── components/          # Layout, AlertBanner, Modals
│   │   └── pages/               # Dashboard, Holdings, Transactions, Benchmark, Settings, Login
│   ├── Dockerfile
│   └── nginx.conf
├── sample_data/
│   └── sample_portfolio_import.csv  # 內建台美股+融資+抵繳+質押+股利範例 CSV
├── .env.example
└── docker-compose.yml
```

---

## 本機開發啟動指南

### 1. 啟動後端（FastAPI + SQLite）
```bash
cd backend
python -m venv .venv

# Windows (PowerShell)
.\.venv\Scripts\Activate.ps1
# macOS / Linux
# source .venv/bin/activate

pip install -r requirements.txt
uvicorn app.main:app --reload --port 8008
```
API 文件位址：`http://localhost:8008/docs`

### 2. 執行後端單元與整合測試（pytest）
```bash
cd backend
.\.venv\Scripts\pytest -v
```

### 3. 啟動前端（React + Vite + Tailwind）
```bash
cd frontend
npm install
# Windows PowerShell 若後端在 8008：
$env:VITE_API_PROXY_TARGET="http://127.0.0.1:8008"
npm run dev
```
開啟瀏覽器前往：`http://localhost:5173`

### 4. 快速體驗範例資料
1. 首次開啟網頁時，依照畫面引導建立個人帳號與密碼並登入。
2. 前往左側選單「**交易與匯入**」→ 點擊「**CSV / Excel 批次匯入**」。
3. 上傳專案內建的 [`sample_data/sample_portfolio_import.csv`](sample_data/sample_portfolio_import.csv)（保持勾選「自動建立缺失帳戶」），即可一鍵體驗台股現股、融資、現股抵繳、股票質押、美股複委託、海外券商與股利完整功能！

---

## Docker 與雲端部署指南

### 使用 Docker Compose（含 PostgreSQL）
```bash
cp .env.example .env
# 請先修改 .env 中的 JWT_SECRET_KEY
docker compose up --build -d
```
啟動後前往 `http://localhost:3000`。

### 雲端平台部署（Render / Railway / Fly.io）
1. **資料庫**：於平台建立 PostgreSQL 資料庫，取得連線字串並設定後端環境變數：
   - `DATABASE_URL=postgresql+psycopg2://...`
   - `JWT_SECRET_KEY=<32字元以上高強度隨機密鑰>`
   - `CORS_ORIGINS=https://your-frontend-domain.com`
   - `COOKIE_SECURE=true`
2. **資料庫遷移**：部署指令可先執行 `alembic upgrade head`，再啟動 `uvicorn app.main:app --host 0.0.0.0 --port $PORT`。
3. **前端**：以 `frontend/Dockerfile` 或靜態託管（Vercel / Cloudflare Pages / Render Static Site）部署，並設定 `VITE_API_BASE_URL=https://your-backend-domain.com`。
