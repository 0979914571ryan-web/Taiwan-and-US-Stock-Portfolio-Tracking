import type {
  Account,
  AccountPayload,
  AdminOverviewResponse,
  AdminUserDetail,
  AdminUserSummary,
  AIConvertedRow,
  AIParseResponse,
  AITestResponse,
  AppSettings,
  AuthStatus,
  BenchmarkResponse,
  Dividend,
  DividendPayload,
  HistoryResponse,
  ImportCommitResponse,
  ImportPreviewResponse,
  LiveQuoteResponse,
  PaperOrderCreate,
  PaperSummaryResponse,
  PortfolioSummary,
  RealizedStatsResponse,
  RestoreBackupResponse,
  StockSearchItem,
  Transaction,
  TransactionBulkUpdatePayload,
  TransactionBulkUpdateResponse,
  TransactionPayload,
} from '../types/api'

const API_BASE = (import.meta.env.VITE_API_BASE_URL || '').trim().replace(/\/+$/, '')
const TOKEN_KEY = 'portfolio_jwt_token'
const ACT_AS_KEY = 'portfolio_act_as_user_id'

export function getStoredToken(): string | null {
  try {
    return localStorage.getItem(TOKEN_KEY)
  } catch {
    return null
  }
}

export function setStoredToken(token: string | null): void {
  try {
    if (token) localStorage.setItem(TOKEN_KEY, token)
    else localStorage.removeItem(TOKEN_KEY)
  } catch {
    // ignore storage errors in private browsing / restricted tablet browsers
  }
}

export function getActAsUserId(): number | null {
  try {
    const raw = sessionStorage.getItem(ACT_AS_KEY)
    if (!raw) return null
    const parsed = parseInt(raw, 10)
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null
  } catch {
    return null
  }
}

export function setActAsUserId(userId: number | null): void {
  try {
    if (userId && userId > 0) sessionStorage.setItem(ACT_AS_KEY, String(userId))
    else sessionStorage.removeItem(ACT_AS_KEY)
  } catch {
    // ignore storage errors
  }
}

interface ExtendedRequestInit extends RequestInit {
  timeoutMs?: number
}

async function diagnoseFetchError(path: string, err: unknown, timeoutMs?: number): Promise<Error> {
  const isUploadOrAi =
    path.includes('/import') || path.includes('/ai-parse') || path.includes('/restore')

  if (err instanceof DOMException && err.name === 'AbortError') {
    const secs = timeoutMs ? Math.round(timeoutMs / 1000) : 90
    if (isUploadOrAi) {
      return new Error(
        `請求逾時（超過 ${secs} 秒未收到回應）：可能是 AI 模型解析較慢或圖片過大，建議減少單次上傳張數、裁切圖片，或改貼文字／CSV 後重試。`
      )
    }
    return new Error(`請求逾時（超過 ${secs} 秒未收到回應），後端可能正在喚醒或網路較慢，請稍後重試。`)
  }
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return new Error('目前裝置沒有網路連線，請檢查網路狀態後重試。')
  }
  // Probe /api/health briefly to distinguish "backend restarting/sleeping", "CORS/credential rejection", and "request dropped"
  if (path !== '/api/health') {
    try {
      const ctrl = new AbortController()
      const timer = window.setTimeout(() => ctrl.abort(), 5000)
      const probe = await fetch(`${API_BASE}/api/health`, { signal: ctrl.signal })
      window.clearTimeout(timer)
      if (probe.ok) {
        if (isUploadOrAi) {
          return new Error(
            '與伺服器連線在處理途中中斷（後端目前正常運作）：可能是上傳檔案過大、AI 解析超時，或網路／代理中斷了連線。建議縮小圖片、減少張數或稍後重試。'
          )
        }
        // Test with credentials: 'include' to detect CORS / credential mismatch specifically
        try {
          const ctrl2 = new AbortController()
          const timer2 = window.setTimeout(() => ctrl2.abort(), 5000)
          const credProbe = await fetch(`${API_BASE}/api/health`, {
            credentials: 'include',
            signal: ctrl2.signal,
          })
          window.clearTimeout(timer2)
          if (!credProbe.ok) {
            return new Error(`後端服務暫時異常（HTTP ${credProbe.status}），請稍後重試。`)
          }
        } catch {
          return new Error(
            '跨網域連線被瀏覽器阻擋（CORS 設定不符）：請確認 Render 後端的 CORS_ORIGINS 已包含目前網站網址，且未設為 *。'
          )
        }
        return new Error(
          '與伺服器連線在處理途中中斷（可能因資料庫喚醒逾時、伺服器重啟或行動網路切換），請稍等 5 秒後再試一次。'
        )
      }
      return new Error(`後端服務暫時異常（健康檢查回傳 HTTP ${probe.status}），請稍等 10～30 秒後重試。`)
    } catch {
      return new Error(
        '無法連線至後端伺服器（可能正在休眠喚醒、剛更新重啟中，或網路環境封鎖了後端網域），請稍等 15～30 秒後再重試。'
      )
    }
  }
  return new Error('無法連線至後端伺服器，請確認網路連線後稍後重試。')
}

async function request<T>(path: string, options: ExtendedRequestInit = {}): Promise<T> {
  const { timeoutMs, ...fetchOptions } = options
  const isPublicAuth =
    path.startsWith('/api/auth/login') ||
    path.startsWith('/api/auth/register') ||
    path.startsWith('/api/auth/setup')
  const token = isPublicAuth ? null : getStoredToken()
  const actAsId = isPublicAuth ? null : getActAsUserId()
  const headers = new Headers(fetchOptions.headers || {})
  if (token && !headers.has('Authorization')) {
    headers.set('Authorization', `Bearer ${token}`)
  }
  if (actAsId !== null && !headers.has('X-Act-As-User-Id')) {
    headers.set('X-Act-As-User-Id', String(actAsId))
  }
  if (!(fetchOptions.body instanceof FormData) && fetchOptions.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json')
  }

  let res: Response
  let timeoutId: number | undefined
  const controller = timeoutMs ? new AbortController() : undefined
  if (controller && timeoutMs) {
    timeoutId = window.setTimeout(() => controller.abort(), timeoutMs)
  }

  try {
    res = await fetch(`${API_BASE}${path}`, {
      ...fetchOptions,
      headers,
      credentials: 'include',
      signal: fetchOptions.signal ?? controller?.signal,
    })
  } catch (err) {
    throw await diagnoseFetchError(path, err, timeoutMs)
  } finally {
    if (timeoutId !== undefined) window.clearTimeout(timeoutId)
  }

  if (res.status === 204) {
    return undefined as T
  }

  if (!res.ok) {
    if (
      res.status === 401 &&
      !path.startsWith('/api/auth/login') &&
      !path.startsWith('/api/auth/register') &&
      !path.startsWith('/api/auth/setup') &&
      !path.startsWith('/api/auth/status')
    ) {
      window.dispatchEvent(new CustomEvent('portfolio:unauthorized'))
    }
    const statusHints: Record<number, string> = {
      413: '上傳檔案超過伺服器大小限制（HTTP 413），請縮小圖片或分批上傳',
      429: '請求過於頻繁或已達今日上限（HTTP 429），請稍後再試',
      502: '後端閘道暫時無回應（HTTP 502，伺服器可能正在重啟），請稍等 10 秒後重試',
      503: '後端服務暫時不可用（HTTP 503，可能正在喚醒中），請稍等 15 秒後重試',
      504: '後端處理逾時（HTTP 504），請減少單次上傳張數或縮小圖片後重試',
    }
    let message = statusHints[res.status] || `請求失敗 (HTTP ${res.status})`
    try {
      const errBody = await res.json()
      if (errBody?.detail) {
        message = typeof errBody.detail === 'string' ? errBody.detail : JSON.stringify(errBody.detail)
      }
    } catch {
      // ignore non-JSON body (e.g. HTML 502/504 page)
    }
    throw new Error(message)
  }

  return res.json() as Promise<T>
}

async function downloadFile(path: string, fallbackName: string): Promise<void> {
  const token = getStoredToken()
  const actAsId = getActAsUserId()
  const headers: Record<string, string> = {}
  if (token) headers['Authorization'] = `Bearer ${token}`
  if (actAsId !== null) headers['X-Act-As-User-Id'] = String(actAsId)
  const res = await fetch(`${API_BASE}${path}`, { headers, credentials: 'include' })
  if (!res.ok) {
    if (res.status === 401) {
      window.dispatchEvent(new CustomEvent('portfolio:unauthorized'))
    }
    throw new Error(`下載失敗 (${res.status})`)
  }
  const blob = await res.blob()
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  const disp = res.headers.get('content-disposition')
  const match = disp?.match(/filename="?([^"]+)"?/)
  a.href = url
  a.download = match?.[1] || fallbackName
  document.body.appendChild(a)
  a.click()
  a.remove()
  URL.revokeObjectURL(url)
}

export const api = {
  // Auth
  authStatus: () => request<AuthStatus>('/api/auth/status'),
  setup: (username: string, password: string) =>
    request<{ access_token: string; user_id: number; username: string; is_admin: boolean; is_viewer?: boolean }>('/api/auth/setup', {
      method: 'POST',
      body: JSON.stringify({ username, password }),
    }),
  register: (username: string, password: string) =>
    request<{ access_token: string; user_id: number; username: string; is_admin: boolean; is_viewer?: boolean }>('/api/auth/register', {
      method: 'POST',
      body: JSON.stringify({ username, password }),
    }),
  login: (username: string, password: string) =>
    request<{ access_token: string; user_id: number; username: string; is_admin: boolean; is_viewer?: boolean }>('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ username, password }),
    }),
  listUsers: () => request<AdminUserSummary[]>('/api/auth/users'),

  // Admin Console
  adminOverview: (forceRefresh = false) =>
    request<AdminOverviewResponse>(`/api/admin/overview?force_refresh=${forceRefresh}`),
  adminCreateUser: (payload: { username: string; password: string; is_admin: boolean; is_viewer?: boolean }) =>
    request<AdminUserDetail>('/api/admin/users', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  adminUpdateUserRole: (userId: number, payload: { is_admin: boolean; is_viewer: boolean }) =>
    request<{ id: number; username: string; is_admin: boolean; is_viewer: boolean; message: string }>(
      `/api/admin/users/${userId}/role`,
      {
        method: 'PUT',
        body: JSON.stringify(payload),
      }
    ),
  adminResetUserPassword: (userId: number, new_password: string) =>
    request<{ message: string }>(`/api/admin/users/${userId}/reset-password`, {
      method: 'POST',
      body: JSON.stringify({ new_password }),
    }),
  adminDeleteUser: (userId: number) =>
    request<{ message: string }>(`/api/admin/users/${userId}`, {
      method: 'DELETE',
    }),
  adminRefreshQuotes: () =>
    request<{ message: string; quotes_updated_at: string }>('/api/admin/actions/refresh-quotes', {
      method: 'POST',
    }),
  adminSyncDividends: () =>
    request<{ added: number; updated: number; skipped: number; message: string }>(
      '/api/admin/actions/sync-dividends',
      { method: 'POST' }
    ),
  adminTestAi: () => request<AITestResponse>('/api/admin/actions/test-ai', { method: 'POST' }),
  logout: () => request<{ message: string }>('/api/auth/logout', { method: 'POST' }),
  changePassword: (current_password: string, new_password: string) =>
    request<{ message: string }>('/api/auth/change-password', {
      method: 'POST',
      body: JSON.stringify({ current_password, new_password }),
    }),

  // Accounts (unified default + full CRUD)
  getDefaultAccount: () => request<Account | null>('/api/accounts/default'),
  updateDefaultAccount: (payload: Partial<AccountPayload>) =>
    request<Account>('/api/accounts/default', { method: 'PUT', body: JSON.stringify(payload) }),
  listAccounts: () => request<Account[]>('/api/accounts'),
  createAccount: (payload: AccountPayload) =>
    request<Account>('/api/accounts', { method: 'POST', body: JSON.stringify(payload) }),
  updateAccount: (id: number, payload: Partial<AccountPayload>) =>
    request<Account>(`/api/accounts/${id}`, { method: 'PUT', body: JSON.stringify(payload) }),
  deleteAccount: (id: number) => request<void>(`/api/accounts/${id}`, { method: 'DELETE' }),

  // Transactions
  listTransactions: (params?: Record<string, string | number | undefined>) => {
    const qs = new URLSearchParams()
    if (params) {
      Object.entries(params).forEach(([k, v]) => {
        if (v !== undefined && v !== '') qs.set(k, String(v))
      })
    }
    const query = qs.toString() ? `?${qs.toString()}` : ''
    return request<Transaction[]>(`/api/transactions${query}`)
  },
  createTransaction: (payload: TransactionPayload) =>
    request<Transaction>('/api/transactions', { method: 'POST', body: JSON.stringify(payload) }),
  updateTransaction: (id: number, payload: Partial<TransactionPayload>) =>
    request<Transaction>(`/api/transactions/${id}`, { method: 'PUT', body: JSON.stringify(payload) }),
  bulkUpdateTransactions: (payload: TransactionBulkUpdatePayload) =>
    request<TransactionBulkUpdateResponse>('/api/transactions/bulk', {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),
  deleteTransaction: (id: number) => request<void>(`/api/transactions/${id}`, { method: 'DELETE' }),
  deleteAllTransactions: () =>
    request<{ deleted_transactions: number; deleted_dividends: number; message: string }>(
      '/api/transactions/all',
      { method: 'DELETE' }
    ),

  // Dividends (auto-synced from market data)
  listDividends: () => request<Dividend[]>('/api/transactions/dividends'),
  syncDividends: () =>
    request<{ added: number; updated: number; skipped: number; message: string }>(
      '/api/transactions/dividends/sync',
      { method: 'POST' }
    ),
  createDividend: (payload: DividendPayload) =>
    request<Dividend>('/api/transactions/dividends', { method: 'POST', body: JSON.stringify(payload) }),
  updateDividend: (id: number, payload: Partial<DividendPayload>) =>
    request<Dividend>(`/api/transactions/dividends/${id}`, { method: 'PUT', body: JSON.stringify(payload) }),
  deleteDividend: (id: number) => request<void>(`/api/transactions/dividends/${id}`, { method: 'DELETE' }),

  // Import
  downloadTemplate: (format: 'csv' | 'xlsx') =>
    downloadFile(`/api/transactions/import/template?format=${format}`, `portfolio_template.${format}`),
  previewImport: (file: File) => {
    const fd = new FormData()
    fd.append('file', file)
    return request<ImportPreviewResponse>('/api/transactions/import/preview', { method: 'POST', body: fd })
  },
  commitImport: (file: File, autoCreateAccounts = true) => {
    const fd = new FormData()
    fd.append('file', file)
    return request<ImportCommitResponse>(
      `/api/transactions/import/commit?auto_create_accounts=${autoCreateAccounts}`,
      { method: 'POST', body: fd }
    )
  },
  aiParseTable: (params: {
    files?: File[]
    file?: File | null
    rawText?: string
    userHint?: string
    useAi?: boolean
    accountId?: number | null
  }) => {
    const fd = new FormData()
    if (params.files && params.files.length > 0) {
      params.files.forEach((f) => fd.append('files', f))
    } else if (params.file) {
      fd.append('files', params.file)
    }
    if (params.rawText) fd.append('raw_text', params.rawText)
    if (params.userHint) fd.append('user_hint', params.userHint)
    if (params.accountId !== undefined && params.accountId !== null) {
      fd.append('account_id', String(params.accountId))
    }
    fd.append('use_ai', String(params.useAi ?? true))
    return request<AIParseResponse>('/api/transactions/import/ai-parse', {
      method: 'POST',
      body: fd,
      timeoutMs: 95000,
    })
  },
  aiCommitRows: (rows: AIConvertedRow[], accountId?: number | null) =>
    request<ImportCommitResponse>('/api/transactions/import/ai-commit', {
      method: 'POST',
      body: JSON.stringify({ rows, account_id: accountId ?? null }),
    }),

  // Portfolio
  getSummary: (forceRefresh = false) =>
    request<PortfolioSummary>(`/api/portfolio/summary?force_refresh=${forceRefresh}`),
  refreshQuotes: () => request<PortfolioSummary>('/api/portfolio/refresh', { method: 'POST' }),
  getHistory: (range: string) => request<HistoryResponse>(`/api/portfolio/history?range=${range}`),
  getRealizedStats: (granularity: 'monthly' | 'yearly') =>
    request<RealizedStatsResponse>(`/api/portfolio/realized-stats?granularity=${granularity}`),
  getBenchmark: (symbol: string, range: string, includeDividends: boolean) =>
    request<BenchmarkResponse>(
      `/api/portfolio/benchmark?symbol=${encodeURIComponent(symbol)}&range=${range}&include_dividends=${includeDividends}`
    ),
  searchStocks: (q: string, limit = 12, includeUsers = false) =>
    request<StockSearchItem[]>(
      `/api/portfolio/stocks/search?q=${encodeURIComponent(q)}&limit=${limit}${includeUsers ? '&include_users=true' : ''}`
    ),
  getQuote: (symbol: string, market?: 'TW' | 'US') => {
    const qs = new URLSearchParams({ symbol })
    if (market) qs.set('market', market)
    return request<LiveQuoteResponse>(`/api/portfolio/quote?${qs.toString()}`)
  },

  // Paper Trading (模擬交易：基於目前持倉的模擬影響)
  getPaperSummary: (forceRefresh = false) =>
    request<PaperSummaryResponse>(`/api/paper/summary?force_refresh=${forceRefresh}`),
  placePaperOrder: (payload: PaperOrderCreate) =>
    request<PaperSummaryResponse>('/api/paper/orders', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  deletePaperOrder: (orderId: string) =>
    request<PaperSummaryResponse>(`/api/paper/orders/${encodeURIComponent(orderId)}`, {
      method: 'DELETE',
    }),
  resetPaperAccount: () =>
    request<PaperSummaryResponse>('/api/paper/reset', {
      method: 'POST',
    }),

  // Settings & Export
  getSettings: () => request<AppSettings>('/api/settings'),
  updateSettings: (
    payload: Partial<AppSettings> & {
      ai_api_key?: string
      gemini_api_key?: string
    }
  ) => request<AppSettings>('/api/settings', { method: 'PUT', body: JSON.stringify(payload) }),
  testAiConnection: () => request<AITestResponse>('/api/settings/test-ai', { method: 'POST' }),
  exportBackup: (format: 'json' | 'csv') =>
    downloadFile(`/api/settings/export?format=${format}`, `portfolio_backup.${format}`),
  exportHoldings: () =>
    downloadFile('/api/settings/export-holdings', 'current_holdings.csv'),
  restoreBackup: (file: File, replaceExisting = false) => {
    const fd = new FormData()
    fd.append('file', file)
    return request<RestoreBackupResponse>(
      `/api/settings/restore?replace_existing=${replaceExisting}`,
      { method: 'POST', body: fd }
    )
  },
}
