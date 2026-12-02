# 免費對外上架部署指南（Cloudflare Pages + Render + Neon）

這套組合全程 **$0 免費、免信用卡、自動 HTTPS、資料庫永久保留不自動刪除**：

| 層級 | 平台 | 免費額度 | 角色 |
| :--- | :--- | :--- | :--- |
| **前端網站** | **Cloudflare Pages** | 無限流量、全球 CDN、自動 HTTPS | 託管 React / Vite 靜態檔案（已內建 `_redirects` 與 `_headers`） |
| **後端 API** | **Render Free Web Service** | 每月 750 小時、新加坡節點、Docker 執行 | 執行 FastAPI（已內建 `render.yaml` Blueprint 一鍵建立） |
| **資料庫** | **Neon Free PostgreSQL** | 免費 PostgreSQL（不限 30 天到期） | 永久保存所有用戶、券商與交易資料 |

---

## 步驟一：將專案推上 GitHub
將此專案資料夾上傳到你的 GitHub 儲存庫（可設為 Private 私人庫）。
> `.gitignore` 已排除本機 `.env` 與 `portfolio.db`，不會把本機密碼或測試資料傳上去。

---

## 步驟二：建立免費 PostgreSQL 資料庫（Neon）
1. 前往 [neon.tech](https://neon.tech) 用 GitHub 登入（免信用卡）。
2. 建立一個新 Project（Region 選 **Singapore (AWS ap-southeast-1)**，台灣連線最快）。
3. 複製頁面上的 **Connection string**（格式如 `postgresql://neondb_owner:...@ep-xxx.aws.neon.tech/neondb?sslmode=require`），先記下來作為 `DATABASE_URL`。

---

## 步驟三：一鍵部署後端 API（Render）
1. 前往 [render.com](https://render.com) 用 GitHub 登入（免信用卡）。
2. 點右上角 **New + → Blueprint**，選擇你的 GitHub 儲存庫（Render 會自動讀取根目錄的 `render.yaml`）。
3. 依畫面提示填入 3 個環境變數：
   - `DATABASE_URL`：貼上步驟二從 Neon 複製的連線字串。
   - `CORS_ORIGINS`：先暫填 `https://temp.pages.dev`（步驟四拿到 Cloudflare 網址後回來改成正式網址）。
   - `AI_API_KEY`：選填，若要開放 AI 對帳單匯入請填入你的 Gemini API Key（不填仍可正常手動記帳與 CSV 匯入）。
   - `JWT_SECRET_KEY` 已設定由 Render 自動產生高強度隨機密鑰，不需手填。
4. 等待建置完成，取得後端網址（例如 `https://stock-portfolio-api-xxxx.onrender.com`），打開 `https://你的後端網址/api/health` 看到 `{"status":"ok"}` 即完成。

---

## 步驟四：部署前端網站（Cloudflare Pages）
1. 前往 [dash.cloudflare.com](https://dash.cloudflare.com) → **Workers & Pages → Create → Pages → Connect to Git**。
2. 選擇你的 GitHub 儲存庫，建置設定如下：
   - **Root directory（根目錄）**：`frontend`
   - **Build command（建置指令）**：`npm run build`
   - **Build output directory（輸出目錄）**：`dist`
3. 在 **Environment variables（環境變數）** 新增一筆：
   - `VITE_API_BASE_URL` = 步驟三的 Render 後端網址（例如 `https://stock-portfolio-api-xxxx.onrender.com`，結尾不要加斜線）。
4. 點擊 **Save and Deploy**，部署完成後會取得免費 HTTPS 網址（例如 `https://your-stock-app.pages.dev`，也可免費綁定自己的網域）。

---

## 步驟五：回填 CORS 並建立管理員帳號
1. 回到 Render 的 `stock-portfolio-api` → **Environment**，把 `CORS_ORIGINS` 改成步驟四的 Cloudflare Pages 網址（例如 `https://your-stock-app.pages.dev`；若日後有綁自訂網域，用逗號隔開 `https://your-stock-app.pages.dev,https://stock.yourdomain.com`），儲存後 Render 會自動重啟。
2. 打開你的 Cloudflare Pages 網址，**立刻建立第一個帳號**（第一個註冊的帳號自動成為網站管理員）。

---

## 選用：減少 Render 免費方案休眠延遲（免費）
Render 免費方案閒置 15 分鐘會自動休眠，首次喚醒需約 30～50 秒。若希望隨時秒開：
- 可至免費監控服務（如 [cron-job.org](https://cron-job.org) 或 [UptimeRobot](https://uptimerobot.com)）建立一個每 **14 分鐘** GET 一次 `https://你的後端網址/api/health` 的排程即可保持常駐喚醒。
