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
  PortfolioSummary,
  RealizedStatsResponse,
  RestoreBackupResponse,
  Transaction,
  TransactionBulkUpdatePayload,
  TransactionBulkUpdateResponse,
  TransactionPayload,
} from '../types/api'

const API_BASE = (import.meta.env.VITE_API_BASE_URL || '').trim().replace(/\/+$/, '')
const TOKEN_KEY = 'portfolio_jwt_token'
const ACT_AS_KEY = 'portfolio_act_as_user_id'

export function getStoredToken(): string | null {
  return localStorage.getItem(TOKEN_KEY)
}

export function setStoredToken(token: string | null): void {
  if (token) localStorage.setItem(TOKEN_KEY, token)
  else localStorage.removeItem(TOKEN_KEY)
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

async function request<T>(path: string, options: RequestInit = {}): Promise<T> {
  const token = getStoredToken()
  const actAsId = getActAsUserId()
  const headers = new Headers(options.headers || {})
  if (token && !headers.has('Authorization')) {
    headers.set('Authorization', `Bearer ${token}`)
  }
  if (actAsId !== null && !headers.has('X-Act-As-User-Id')) {
    headers.set('X-Act-As-User-Id', String(actAsId))
  }
  if (!(options.body instanceof FormData) && options.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json')
  }

  const res = await fetch(`${API_BASE}${path}`, {
    ...options,
    headers,
    credentials: 'include',
  })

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
    let message = `請求失敗 (${res.status})`
    try {
      const errBody = await res.json()
      if (errBody?.detail) {
        message = typeof errBody.detail === 'string' ? errBody.detail : JSON.stringify(errBody.detail)
      }
    } catch {
      // ignore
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
    request<{ access_token: string; user_id: number; username: string; is_admin: boolean }>('/api/auth/setup', {
      method: 'POST',
      body: JSON.stringify({ username, password }),
    }),
  register: (username: string, password: string) =>
    request<{ access_token: string; user_id: number; username: string; is_admin: boolean }>('/api/auth/register', {
      method: 'POST',
      body: JSON.stringify({ username, password }),
    }),
  login: (username: string, password: string) =>
    request<{ access_token: string; user_id: number; username: string; is_admin: boolean }>('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ username, password }),
    }),
  listUsers: () => request<AdminUserSummary[]>('/api/auth/users'),

  // Admin Console
  adminOverview: (forceRefresh = false) =>
    request<AdminOverviewResponse>(`/api/admin/overview?force_refresh=${forceRefresh}`),
  adminCreateUser: (payload: { username: string; password: string; is_admin: boolean }) =>
    request<AdminUserDetail>('/api/admin/users', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  adminUpdateUserRole: (userId: number, is_admin: boolean) =>
    request<{ id: number; username: string; is_admin: boolean; message: string }>(
      `/api/admin/users/${userId}/role`,
      {
        method: 'PUT',
        body: JSON.stringify({ is_admin }),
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
    return request<AIParseResponse>('/api/transactions/import/ai-parse', { method: 'POST', body: fd })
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
  restoreBackup: (file: File, replaceExisting = false) => {
    const fd = new FormData()
    fd.append('file', file)
    return request<RestoreBackupResponse>(
      `/api/settings/restore?replace_existing=${replaceExisting}`,
      { method: 'POST', body: fd }
    )
  },
}
