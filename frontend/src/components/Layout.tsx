import React, { useState } from 'react'
import { NavLink, Outlet, useLocation, useNavigate } from 'react-router-dom'
import {
  ArrowLeft,
  BarChart3,
  Briefcase,
  Calculator,
  Check,
  Clock,
  Eye,
  Gauge,
  LayoutDashboard,
  ListOrdered,
  LogOut,
  Moon,
  RefreshCw,
  Settings,
  Shield,
  Sun,
  Users,
} from 'lucide-react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { BrandLogo } from './BrandLogo'
import { OnboardingGuide } from './OnboardingGuide'
import { useTheme } from '../context/ThemeContext'
import { useAuth } from '../context/AuthContext'
import { usePreferences } from '../context/PreferencesContext'
import { useUnsavedGuard } from '../context/UnsavedGuardContext'
import { api } from '../api/client'
import { formatDateTime } from '../utils/format'

const NAV_ITEMS = [
  { to: '/', label: '總覽儀表板', short: '總覽', icon: LayoutDashboard },
  { to: '/holdings', label: '持股明細', short: '持股', icon: Briefcase },
  { to: '/transactions', label: '交易與匯入', short: '交易', icon: ListOrdered },
  { to: '/simulator', label: '損益試算', short: '試算', icon: Calculator },
  { to: '/leverage', label: '槓桿管理', short: '槓桿', icon: Gauge },
  { to: '/benchmark', label: '績效對比', short: '績效', icon: BarChart3 },
  { to: '/settings', label: '系統設定', short: '設定', icon: Settings },
]

const ADMIN_NAV_ITEM = { to: '/admin', label: '管理員後台', short: '管理', icon: Shield }

export const Layout: React.FC = () => {
  const { theme, toggleTheme } = useTheme()
  const { status, actingUser, switchToUser, logout } = useAuth()
  const { refetchIntervalMs } = usePreferences()
  const { requestLeave } = useUnsavedGuard()
  const navigate = useNavigate()
  const location = useLocation()
  const queryClient = useQueryClient()

  const handleGuardedNavClick = (e: React.MouseEvent<HTMLAnchorElement>, to: string) => {
    if (location.pathname === to) return
    e.preventDefault()
    requestLeave(() => navigate(to))
  }

  const isAdmin = Boolean(status?.is_admin)
  const isViewer = Boolean(status?.is_viewer) && !isAdmin
  const canSwitchUser = isAdmin || isViewer
  const navItems = isAdmin ? [...NAV_ITEMS, ADMIN_NAV_ITEM] : NAV_ITEMS

  const { data: adminUsers = [] } = useQuery({
    queryKey: ['admin-users'],
    queryFn: () => api.listUsers(),
    enabled: canSwitchUser,
    staleTime: 30 * 1000,
    refetchInterval: 60 * 1000,
    refetchOnWindowFocus: true,
  })

  const { data: summary } = useQuery({
    queryKey: ['portfolio-summary'],
    queryFn: () => api.getSummary(false),
    staleTime: 30 * 1000,
    refetchInterval: refetchIntervalMs,
    refetchOnWindowFocus: true,
  })

  const [justRefreshed, setJustRefreshed] = useState(false)

  const refreshMutation = useMutation({
    mutationFn: async () => {
      // Cancel any stale in-flight background polls so they can never overwrite freshly refreshed quotes
      const keysToCancel = [
        ['portfolio-summary'],
        ['portfolio-history'],
        ['portfolio-benchmark'],
        ['realized-stats'],
        ['dividends'],
        ['transactions'],
        ['admin-overview'],
      ]
      await Promise.all(keysToCancel.map((queryKey) => queryClient.cancelQueries({ queryKey })))
      return api.refreshQuotes()
    },
    onSuccess: async (data) => {
      // 1. Immediately paint the freshly refreshed summary across Dashboard, Holdings, and Top Bar
      queryClient.setQueryData(['portfolio-summary'], data)
      // 2. Immediately refetch all derived charts, tables, dividends, and admin panels
      const keysToRefetch = [
        ['portfolio-history'],
        ['portfolio-benchmark'],
        ['realized-stats'],
        ['dividends'],
        ['transactions'],
        ['accounts'],
        ['default-account'],
        ['paper-summary'],
        ['admin-overview'],
        ['admin-users'],
      ]
      await Promise.all(
        keysToRefetch.map((queryKey) =>
          queryClient.invalidateQueries({ queryKey, refetchType: 'active' })
        )
      )
      setJustRefreshed(true)
      window.setTimeout(() => setJustRefreshed(false), 2000)
    },
  })

  const handleSwitchSelect = (val: string) => {
    if (!val || val === 'self') {
      switchToUser(null)
      return
    }
    const targetId = parseInt(val, 10)
    const found = adminUsers.find((u) => u.id === targetId)
    if (found) {
      switchToUser({ id: found.id, username: found.username })
    }
  }

  return (
    <div className="min-h-screen flex flex-col lg:flex-row bg-slate-50 dark:bg-[#0B1120] text-slate-900 dark:text-slate-100">
      {/* Desktop Sidebar */}
      <aside className="hidden lg:flex lg:w-64 lg:flex-col lg:fixed lg:inset-y-0 border-r border-slate-200 dark:border-slate-800/80 bg-white dark:bg-[#0F172A]">
        <div className="flex items-center gap-3 px-6 py-5 border-b border-slate-200 dark:border-slate-800/80">
          <BrandLogo size="md" />
          <div className="text-[15px] font-bold tracking-tight">台美股資產追蹤</div>
        </div>

        <nav className="flex-1 overflow-y-auto px-3 py-4 space-y-1">
          {navItems.map(({ to, label, icon: Icon }) => (
            <NavLink
              key={to}
              to={to}
              end={to === '/'}
              onClick={(e) => handleGuardedNavClick(e, to)}
              className={({ isActive }) =>
                `flex items-center gap-3 rounded-xl px-3.5 py-2.5 text-sm font-medium transition-all duration-150 ${
                  isActive
                    ? 'bg-blue-600 text-white shadow-sm shadow-blue-600/20'
                    : 'text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800/70 hover:translate-x-0.5'
                }`
              }
            >
              <Icon className="h-4 w-4 shrink-0" />
              <span>{label}</span>
            </NavLink>
          ))}
        </nav>

        <div className="border-t border-slate-200 dark:border-slate-800/80 p-4 space-y-3">
          {/* Admin / Viewer User Switcher */}
          {canSwitchUser && (
            <div className="rounded-xl border border-indigo-500/25 bg-indigo-500/5 p-2.5 space-y-1.5">
              <div className="flex items-center gap-1.5 text-[11px] font-semibold text-indigo-600 dark:text-indigo-400">
                <Users className="h-3.5 w-3.5" />
                <span>切換檢視用戶 ({adminUsers.length})</span>
              </div>
              <select
                value={actingUser ? String(actingUser.id) : 'self'}
                onChange={(e) => handleSwitchSelect(e.target.value)}
                aria-label="切換檢視用戶頁面"
                className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 py-1.5 text-xs font-medium text-slate-900 dark:text-slate-100 focus:border-indigo-500 focus:outline-none"
              >
                <option className="bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100" value="self">
                  {isAdmin ? `我的管理員頁面 (${status?.username})` : `我的檢視者頁面 (${status?.username})`}
                </option>
                {adminUsers
                  .filter((u) => u.id !== status?.user_id)
                  .map((u) => (
                    <option className="bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100" key={u.id} value={String(u.id)}>
                      {u.username}（{u.transaction_count} 筆交易）
                    </option>
                  ))}
              </select>
            </div>
          )}

          <div className="flex items-center justify-between pt-1">
            <div className="flex items-center gap-1.5 min-w-0">
              <span className="text-xs font-medium text-slate-700 dark:text-slate-200 truncate">
                {status?.username || '個人帳號'}
              </span>
              {isAdmin && (
                <span className="inline-flex items-center gap-0.5 rounded bg-indigo-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-indigo-600 dark:text-indigo-400 shrink-0">
                  <Shield className="h-2.5 w-2.5" />
                  管理員
                </span>
              )}
              {isViewer && (
                <span className="inline-flex items-center gap-0.5 rounded bg-sky-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-sky-600 dark:text-sky-400 shrink-0">
                  <Eye className="h-2.5 w-2.5" />
                  檢視者
                </span>
              )}
            </div>
            <button
              onClick={() => logout()}
              className="inline-flex items-center gap-1 rounded-lg px-2.5 py-1.5 text-xs font-medium text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 shrink-0"
              title="登出"
            >
              <LogOut className="h-3.5 w-3.5" />
              登出
            </button>
          </div>
        </div>
      </aside>

      {/* Main Column */}
      <div className="flex-1 min-w-0 lg:pl-64 flex flex-col min-h-screen pb-[calc(5.25rem+env(safe-area-inset-bottom))] lg:pb-0">
        {/* Top Bar */}
        <header className="sticky top-0 z-30 flex items-center justify-between gap-2 sm:gap-3 border-b border-slate-200 dark:border-slate-800/80 bg-white/85 dark:bg-[#0B1120]/85 backdrop-blur-md px-3 sm:px-4 md:px-6 lg:px-8 py-2.5 sm:py-3">
            <div className="flex items-center gap-2 min-w-0 lg:hidden">
              <BrandLogo size="sm" />
              <div className="min-w-0">
                <div className="text-sm font-bold leading-tight truncate">台美股資產追蹤</div>
                {summary && (
                  <div className="text-[10px] text-slate-500 dark:text-slate-400 tabular-nums truncate">
                    USD/TWD {summary.usd_twd_rate.toFixed(2)}
                    <span className="hidden sm:inline md:hidden"> · {formatDateTime(summary.quotes_updated_at)}</span>
                  </div>
                )}
              </div>
            </div>

          <div className="hidden lg:flex items-center gap-3 text-xs text-slate-500 dark:text-slate-400">
            {summary && (
              <span className="inline-flex items-center gap-1.5 rounded-full bg-slate-100 dark:bg-slate-800/80 px-3 py-1 text-slate-600 dark:text-slate-300 tabular-nums">
                <span>即時匯率 USD/TWD</span>
                <strong className="text-slate-900 dark:text-slate-100">
                  {summary.usd_twd_rate.toFixed(2)}
                </strong>
              </span>
            )}
          </div>

          <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
            {/* Mobile Admin / Viewer User Switcher */}
            {canSwitchUser && adminUsers.length > 1 && (
              <select
                value={actingUser ? String(actingUser.id) : 'self'}
                onChange={(e) => handleSwitchSelect(e.target.value)}
                aria-label="手機版切換用戶頁面"
                className="lg:hidden max-w-[88px] sm:max-w-[128px] rounded-lg border border-indigo-500/40 bg-indigo-500/10 px-1.5 sm:px-2 py-1.5 text-xs font-medium text-indigo-600 dark:text-indigo-300"
              >
                <option className="bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100" value="self">
                  {isAdmin ? '管理員' : '檢視者'}
                </option>
                {adminUsers
                  .filter((u) => u.id !== status?.user_id)
                  .map((u) => (
                    <option className="bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100" key={u.id} value={String(u.id)}>
                      {u.username}
                    </option>
                  ))}
              </select>
            )}

            {summary && (
              <span className="hidden md:inline-flex items-center gap-1.5 mr-1 text-xs text-slate-500 dark:text-slate-400 tabular-nums">
                <Clock className="h-3.5 w-3.5 text-blue-500 shrink-0" />
                <span>
                  上次報價刷新：
                  <strong className="text-slate-800 dark:text-slate-100 font-semibold">
                    {formatDateTime(summary.quotes_updated_at)}
                  </strong>
                </span>
              </span>
            )}

            <button
              onClick={() => refreshMutation.mutate()}
              disabled={refreshMutation.isPending}
              className={`inline-flex items-center gap-1 sm:gap-1.5 rounded-lg border px-2 sm:px-3 py-1.5 text-xs font-medium transition disabled:opacity-50 ${
                justRefreshed
                  ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400'
                  : 'border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-700'
              }`}
            >
              {justRefreshed ? (
                <Check className="h-3.5 w-3.5" />
              ) : (
                <RefreshCw className={`h-3.5 w-3.5 ${refreshMutation.isPending ? 'animate-spin' : ''}`} />
              )}
              <span className="hidden sm:inline">
                {refreshMutation.isPending ? '刷新中...' : justRefreshed ? '已更新' : '刷新報價'}
              </span>
              <span className="sm:hidden">
                {refreshMutation.isPending ? '中' : justRefreshed ? '已更新' : '刷新'}
              </span>
            </button>

            <button
              onClick={() => {
                const nextTheme = theme === 'dark' ? 'light' : 'dark'
                toggleTheme()
                api.updateSettings({ theme: nextTheme }).catch(() => {
                  // Local theme already persisted
                })
              }}
              className="flex h-9 w-9 sm:h-8 sm:w-8 items-center justify-center rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-700 active:scale-95 transition"
              title={theme === 'dark' ? '切換淺色模式' : '切換深色模式'}
            >
              {theme === 'dark' ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
            </button>

            <button
              onClick={() => logout()}
              className="lg:hidden flex h-9 w-9 sm:h-8 sm:w-8 items-center justify-center rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-700 dark:text-slate-200 active:scale-95 transition"
              title="登出"
            >
              <LogOut className="h-4 w-4" />
            </button>
          </div>
        </header>

        {/* Admin Impersonation / Viewer Read-Only Banner */}
        {(isAdmin && actingUser) || isViewer ? (
          <div
            className={`border-b px-4 lg:px-8 py-2.5 ${
              isViewer
                ? 'border-sky-500/30 bg-sky-600/10 dark:bg-sky-500/15'
                : 'border-indigo-500/30 bg-indigo-600/15 dark:bg-indigo-500/15'
            }`}
          >
            <div className="max-w-[1440px] mx-auto flex flex-wrap items-center justify-between gap-2 text-xs">
              <div
                className={`flex items-center gap-2 font-medium ${
                  isViewer
                    ? 'text-sky-700 dark:text-sky-300'
                    : 'text-indigo-700 dark:text-indigo-300'
                }`}
              >
                <Eye className="h-4 w-4 shrink-0" />
                {isViewer ? (
                  <span>
                    檢視者唯讀模式（不可修改）：
                    {actingUser ? (
                      <>
                        目前檢視用戶{' '}
                        <strong className="font-bold underline decoration-sky-400/60">
                          {actingUser.username}
                        </strong>
                      </>
                    ) : (
                      '請從側邊欄或上方選單選擇任一用戶檢視資料'
                    )}
                  </span>
                ) : (
                  <span>
                    管理員切換檢視中：目前頁面資料屬於用戶{' '}
                    <strong className="font-bold underline decoration-indigo-400/60">
                      {actingUser?.username}
                    </strong>
                  </span>
                )}
              </div>
              {actingUser && (
                <button
                  type="button"
                  onClick={() => switchToUser(null)}
                  className={`inline-flex items-center gap-1 rounded-lg px-3 py-1 text-xs font-semibold text-white transition shadow-sm ${
                    isViewer ? 'bg-sky-600 hover:bg-sky-700' : 'bg-indigo-600 hover:bg-indigo-700'
                  }`}
                >
                  <ArrowLeft className="h-3.5 w-3.5" />
                  {isViewer ? '返回檢視者頁面' : '返回管理員頁面'}
                </button>
              )}
            </div>
          </div>
        ) : null}

        {/* Page Content */}
        <main key={location.pathname} className="page-enter flex-1 min-w-0 px-3 sm:px-4 md:px-6 lg:px-8 py-4 sm:py-5 md:py-6 max-w-[1440px] w-full mx-auto">
          <Outlet />
        </main>

        {/* Subtle Disclaimer Footer */}
        <footer className="px-3 sm:px-4 md:px-6 lg:px-8 py-3 text-center text-[11px] text-slate-400 dark:text-slate-500 border-t border-slate-200/60 dark:border-slate-800/60">
          本系統僅供個人投資紀錄與試算參考，不構成投資建議；報價取自公開資料源，實際金額以券商對帳單為準。
        </footer>
      </div>

      {/* First-time user guide */}
      <OnboardingGuide />

      {/* Mobile & Tablet Bottom Navigation */}
      <nav className="lg:hidden fixed bottom-0 inset-x-0 z-40 border-t border-slate-200/90 dark:border-slate-800 bg-white/95 dark:bg-[#0F172A]/95 backdrop-blur-md shadow-[0_-4px_20px_rgba(15,23,42,0.08)] dark:shadow-[0_-4px_24px_rgba(0,0,0,0.35)]">
        <div className={`grid ${isAdmin ? 'grid-cols-8' : 'grid-cols-7'} max-w-2xl mx-auto h-16 md:h-[68px] safe-bottom box-content`}>
          {navItems.map(({ to, short, icon: Icon }) => (
            <NavLink
              key={to}
              to={to}
              end={to === '/'}
              onClick={(e) => handleGuardedNavClick(e, to)}
              className={({ isActive }) =>
                `relative flex flex-col items-center justify-center gap-0.5 min-w-0 px-0.5 text-[10px] sm:text-[11px] font-medium transition-all active:scale-95 ${
                  isActive
                    ? 'text-blue-600 dark:text-blue-400'
                    : 'text-slate-500 dark:text-slate-400'
                }`
              }
            >
              {({ isActive }) => (
                <>
                  {isActive && (
                    <span className="absolute top-0 inset-x-2 sm:inset-x-3 h-0.5 rounded-full bg-blue-600 dark:bg-blue-400" />
                  )}
                  <span
                    className={`flex items-center justify-center rounded-xl ${
                      isAdmin ? 'px-1.5 sm:px-2.5' : 'px-2 sm:px-2.5'
                    } py-1 transition-colors ${
                      isActive ? 'bg-blue-500/12 dark:bg-blue-500/15' : ''
                    }`}
                  >
                    <Icon className="h-[18px] w-[18px] shrink-0" />
                  </span>
                  <span className="truncate max-w-full leading-none">{short}</span>
                </>
              )}
            </NavLink>
          ))}
        </div>
      </nav>
    </div>
  )
}
