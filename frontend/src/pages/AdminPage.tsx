import React, { useEffect, useMemo, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  Cpu,
  Clock3,
  Eye,
  KeyRound,
  Landmark,
  Search,
  Shield,
  ShieldAlert,
  Sparkles,
  Trash2,
  UserPlus,
  Users,
  Wallet,
  X,
} from 'lucide-react'
import { api } from '../api/client'
import { ModalPortal } from '../components/ModalPortal'
import { useAuth } from '../context/AuthContext'
import { usePreferences } from '../context/PreferencesContext'
import type { AdminUserDetail } from '../types/api'
import { formatDateTime, formatPct } from '../utils/format'

type RoleFilter = 'ALL' | 'ADMIN' | 'VIEWER' | 'USER' | 'RISK'
type AssignableRole = 'USER' | 'VIEWER' | 'ADMIN'

function formatBuildTime(iso: string): string {
  try {
    const d = new Date(iso)
    if (Number.isNaN(d.getTime())) return iso
    return d.toLocaleString('zh-TW', {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    })
  } catch {
    return iso
  }
}

export const AdminPage: React.FC = () => {
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const { status, actingUser, switchToUser } = useAuth()
  const { pnlText, pnlBadge, formatVal, refetchIntervalMs } = usePreferences()

  const [search, setSearch] = useState('')
  const [roleFilter, setRoleFilter] = useState<RoleFilter>('ALL')
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null)

  // Modals
  const [createOpen, setCreateOpen] = useState(false)
  const [newUsername, setNewUsername] = useState('')
  const [newPassword, setNewPassword] = useState('')
  const [newConfirmPw, setNewConfirmPw] = useState('')
  const [newRole, setNewRole] = useState<AssignableRole>('USER')
  const [createErr, setCreateErr] = useState<string | null>(null)

  const [resetTarget, setResetTarget] = useState<AdminUserDetail | null>(null)
  const [resetPw, setResetPw] = useState('')
  const [resetErr, setResetErr] = useState<string | null>(null)

  const [deleteTarget, setDeleteTarget] = useState<AdminUserDetail | null>(null)

  useEffect(() => {
    if (!notice) return
    const timer = setTimeout(() => setNotice(null), 4500)
    return () => clearTimeout(timer)
  }, [notice])

  const { data: overview, isLoading, error } = useQuery({
    queryKey: ['admin-overview'],
    queryFn: () => api.adminOverview(false),
    staleTime: 60 * 1000,
    refetchInterval: refetchIntervalMs ? Math.max(60 * 1000, refetchIntervalMs) : false,
    refetchOnWindowFocus: true,
  })

  const refreshAllAdminQueries = () => {
    queryClient.invalidateQueries({ queryKey: ['admin-overview'] })
    queryClient.invalidateQueries({ queryKey: ['admin-users'] })
  }

  const createMut = useMutation({
    mutationFn: () =>
      api.adminCreateUser({
        username: newUsername.trim(),
        password: newPassword,
        is_admin: newRole === 'ADMIN',
        is_viewer: newRole === 'VIEWER',
      }),
    onSuccess: (u) => {
      setCreateOpen(false)
      setNewUsername('')
      setNewPassword('')
      setNewConfirmPw('')
      setNewRole('USER')
      setCreateErr(null)
      setNotice({ ok: true, text: `已成功建立用戶「${u.username}」` })
      refreshAllAdminQueries()
    },
    onError: (err) => {
      setCreateErr(err instanceof Error ? err.message : '建立失敗')
    },
  })

  const roleMut = useMutation({
    mutationFn: ({ userId, role }: { userId: number; role: AssignableRole }) =>
      api.adminUpdateUserRole(userId, {
        is_admin: role === 'ADMIN',
        is_viewer: role === 'VIEWER',
      }),
    onSuccess: (res) => {
      setNotice({ ok: true, text: res.message })
      refreshAllAdminQueries()
    },
    onError: (err) => {
      setNotice({ ok: false, text: err instanceof Error ? err.message : '更新權限失敗' })
    },
  })

  const resetPwMut = useMutation({
    mutationFn: () => {
      if (!resetTarget) throw new Error('未選擇用戶')
      return api.adminResetUserPassword(resetTarget.id, resetPw)
    },
    onSuccess: (res) => {
      setResetTarget(null)
      setResetPw('')
      setResetErr(null)
      setNotice({ ok: true, text: res.message })
    },
    onError: (err) => {
      setResetErr(err instanceof Error ? err.message : '重設密碼失敗')
    },
  })

  const deleteMut = useMutation({
    mutationFn: (userId: number) => api.adminDeleteUser(userId),
    onSuccess: (res, deletedId) => {
      if (actingUser?.id === deletedId) {
        switchToUser(null)
      }
      setDeleteTarget(null)
      setNotice({ ok: true, text: res.message })
      refreshAllAdminQueries()
    },
    onError: (err) => {
      setDeleteTarget(null)
      setNotice({ ok: false, text: err instanceof Error ? err.message : '刪除用戶失敗' })
    },
  })

  const testAiMut = useMutation({
    mutationFn: () => api.adminTestAi(),
    onSuccess: (res) => {
      setNotice({ ok: res.ok, text: `AI 測試（${res.model}）：${res.message}` })
    },
    onError: (err) => {
      setNotice({ ok: false, text: err instanceof Error ? err.message : 'AI 測試失敗' })
    },
  })

  const filteredUsers = useMemo(() => {
    const list = overview?.users || []
    return list.filter((u) => {
      if (roleFilter === 'ADMIN' && !u.is_admin) return false
      if (roleFilter === 'VIEWER' && (!u.is_viewer || u.is_admin)) return false
      if (roleFilter === 'USER' && (u.is_admin || u.is_viewer)) return false
      if (roleFilter === 'RISK' && !u.has_risk_alert) return false
      if (search.trim()) {
        const q = search.trim().toLowerCase()
        if (!u.username.toLowerCase().includes(q)) return false
      }
      return true
    })
  }, [overview, roleFilter, search])

  const handleEnterUserPage = (u: AdminUserDetail) => {
    if (u.id === status?.user_id) {
      switchToUser(null)
    } else {
      switchToUser({ id: u.id, username: u.username })
    }
    navigate('/')
  }

  const handleSubmitCreate = (e: React.FormEvent) => {
    e.preventDefault()
    setCreateErr(null)
    if (newPassword !== newConfirmPw) {
      setCreateErr('兩次輸入的密碼不一致')
      return
    }
    createMut.mutate()
  }

  const handleSubmitReset = (e: React.FormEvent) => {
    e.preventDefault()
    setResetErr(null)
    if (resetPw.length < 6) {
      setResetErr('新密碼至少需要 6 個字元')
      return
    }
    resetPwMut.mutate()
  }

  if (isLoading) {
    return (
      <div className="space-y-6 animate-pulse">
        <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-5 gap-4">
          {[...Array(5)].map((_, i) => (
            <div key={i} className="h-28 rounded-2xl bg-slate-200 dark:bg-slate-800" />
          ))}
        </div>
        <div className="h-80 rounded-2xl bg-slate-200 dark:bg-slate-800" />
      </div>
    )
  }

  if (error || !overview) {
    return (
      <div className="rounded-2xl border border-red-500/30 bg-red-500/10 p-6 text-sm text-red-500">
        載入管理員後台失敗：{error instanceof Error ? error.message : '權限不足或伺服器錯誤'}
      </div>
    )
  }

  return (
    <div className="space-y-6">
      {/* Header & Global Admin Actions */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="page-title flex items-center gap-2">
            <Shield className="h-6 w-6 text-indigo-500" />
            管理員後台
          </h1>
          <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
            全站用戶資產總覽、帳號與權限管理、一鍵切換用戶檢視與系統服務維護
          </p>
          <p className="mt-1 flex items-center gap-1 text-[11px] text-slate-500 dark:text-slate-400">
            <Clock3 className="h-3 w-3" />
            上次更新網頁版本時間：{formatBuildTime(__APP_BUILD_TIME__)}
          </p>
        </div>

        <button
          type="button"
          onClick={() => {
            setCreateErr(null)
            setCreateOpen(true)
          }}
          className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 hover:bg-indigo-700 px-4 py-2 text-xs sm:text-sm font-semibold text-white shadow-sm transition"
        >
          <UserPlus className="h-4 w-4" />
          新增用戶
        </button>
      </div>

      {/* Feedback Banner */}
      {notice && (
        <div
          className={`flex items-center justify-between gap-2 rounded-xl border px-4 py-2.5 text-xs sm:text-sm ${
            notice.ok
              ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400'
              : 'border-red-500/30 bg-red-500/10 text-red-600 dark:text-red-400'
          }`}
        >
          <div className="flex items-center gap-2">
            {notice.ok ? (
              <CheckCircle2 className="h-4 w-4 shrink-0" />
            ) : (
              <AlertTriangle className="h-4 w-4 shrink-0" />
            )}
            <span>{notice.text}</span>
          </div>
          <button onClick={() => setNotice(null)} className="opacity-70 hover:opacity-100">
            <X className="h-4 w-4" />
          </button>
        </div>
      )}

      {/* 5 System-Wide KPI Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-5 gap-4">
        <div className="card p-4 sm:p-5">
          <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400">
            <span>註冊用戶總數</span>
            <Users className="h-4 w-4 text-indigo-500" />
          </div>
          <div className="mt-2 text-2xl font-bold tabular-nums">{overview.total_users} 位</div>
          <div className="mt-1.5 text-xs text-slate-500 dark:text-slate-400 tabular-nums">
            管理員 {overview.admin_count} 位
            {(overview.viewer_count ?? 0) > 0 ? ` · 檢視者 ${overview.viewer_count} 位` : ''} · 有交易{' '}
            {overview.active_users_count} 位
          </div>
        </div>

        <div className="card p-4 sm:p-5">
          <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400">
            <span>全站追蹤總市值</span>
            <Wallet className="h-4 w-4 text-blue-500" />
          </div>
          <div className="mt-2 text-2xl font-bold tabular-nums">
            {formatVal(overview.total_aum_twd, overview.usd_twd_rate)}
          </div>
          <div className="mt-1.5 text-xs text-slate-500 dark:text-slate-400 tabular-nums">
            全站淨資產 {formatVal(overview.total_net_assets_twd, overview.usd_twd_rate)}
          </div>
        </div>

        <div className="card p-4 sm:p-5">
          <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400">
            <span>全站總負債（含息）</span>
            <Landmark className="h-4 w-4 text-amber-500" />
          </div>
          <div className="mt-2 text-2xl font-bold tabular-nums text-amber-600 dark:text-amber-400">
            {formatVal(overview.total_liabilities_twd, overview.usd_twd_rate)}
          </div>
          <div className="mt-1.5 text-xs text-slate-500 dark:text-slate-400">融資與股票質押彙總</div>
        </div>

        <div
          className={`rounded-2xl border p-5 shadow-sm ${
            overview.users_at_risk_count > 0
              ? 'border-red-500/50 bg-red-500/5 dark:bg-red-950/20'
              : 'border-slate-200 dark:border-slate-800 bg-white dark:bg-[#131C31]'
          }`}
        >
          <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400">
            <span>維持率警戒用戶</span>
            <ShieldAlert
              className={`h-4 w-4 ${overview.users_at_risk_count > 0 ? 'text-red-500' : 'text-emerald-500'}`}
            />
          </div>
          <div
            className={`mt-2 text-2xl font-bold tabular-nums ${
              overview.users_at_risk_count > 0 ? 'text-red-500' : 'text-emerald-500'
            }`}
          >
            {overview.users_at_risk_count} 位
          </div>
          <div className="mt-1.5 text-xs text-slate-500 dark:text-slate-400">
            {overview.users_at_risk_count > 0 ? '建議切換頁面檢視風險' : '全站維持率均在安全水位'}
          </div>
        </div>

        <div className="card p-4 sm:p-5">
          <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400">
            <span>全站交易與股利</span>
            <Activity className="h-4 w-4 text-emerald-500" />
          </div>
          <div className="mt-2 text-2xl font-bold tabular-nums">{overview.total_transactions} 筆</div>
          <div className="mt-1.5 text-xs text-slate-500 dark:text-slate-400 tabular-nums">
            股利紀錄 {overview.total_dividends} 筆
          </div>
        </div>
      </div>

      {/* User Management Table */}
      <div className="card overflow-hidden">
        <div className="p-4 sm:p-5 border-b border-slate-200 dark:border-slate-800 flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-base font-bold">用戶管理與資產總覽</h2>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
              可一鍵切換進入任意用戶的資產頁面檢視或協助記帳，亦可管理角色權限與重設密碼
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <div className="relative">
              <Search className="h-3.5 w-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="搜尋帳號..."
                className="w-40 sm:w-48 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 pl-8 pr-3 py-1.5 text-xs focus:border-indigo-500 focus:outline-none"
              />
            </div>

            <div className="inline-flex rounded-xl bg-slate-100 dark:bg-slate-800 p-0.5 text-xs">
              {(
                [
                  { key: 'ALL', label: '全部' },
                  { key: 'ADMIN', label: '管理員' },
                  { key: 'VIEWER', label: '檢視者' },
                  { key: 'USER', label: '一般用戶' },
                  { key: 'RISK', label: '警戒中' },
                ] as const
              ).map((f) => (
                <button
                  key={f.key}
                  type="button"
                  onClick={() => setRoleFilter(f.key)}
                  className={`rounded-lg px-2.5 py-1 font-medium transition ${
                    roleFilter === f.key
                      ? 'bg-indigo-600 text-white'
                      : 'text-slate-600 dark:text-slate-300'
                  }`}
                >
                  {f.label}
                </button>
              ))}
            </div>
          </div>
        </div>

        <div className="overflow-x-auto">
          {filteredUsers.length === 0 ? (
            <div className="p-10 text-center text-sm text-slate-400">沒有符合條件的用戶</div>
          ) : (
            <table className="w-full text-xs sm:text-sm">
              <thead className="bg-slate-50 dark:bg-slate-800/80 text-xs text-slate-500 dark:text-slate-400 border-b border-slate-200 dark:border-slate-800">
                <tr>
                  <th className="px-4 py-3 text-left font-medium">用戶帳號</th>
                  <th className="px-4 py-3 text-right font-medium">交易 / 持股</th>
                  <th className="px-4 py-3 text-right font-medium">總持倉市值</th>
                  <th className="px-4 py-3 text-right font-medium">淨資產</th>
                  <th className="px-4 py-3 text-right font-medium">未實現損益</th>
                  <th className="px-4 py-3 text-right font-medium">融資維持率</th>
                  <th className="px-4 py-3 text-right font-medium">管理操作</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200/70 dark:divide-slate-800 tabular-nums">
                {filteredUsers.map((u) => {
                  const isSelf = u.id === status?.user_id
                  const isCurrentlyViewing =
                    (actingUser && actingUser.id === u.id) || (!actingUser && isSelf)
                  return (
                    <tr
                      key={u.id}
                      className="hover:bg-slate-50 dark:hover:bg-slate-800/40 transition-colors"
                    >
                      <td className="px-4 py-3.5 whitespace-nowrap">
                        <div className="flex items-center gap-2">
                          <span className="font-bold">{u.username}</span>
                          {u.is_admin ? (
                            <span className="inline-flex items-center gap-0.5 rounded-md bg-indigo-500/15 text-indigo-600 dark:text-indigo-400 px-1.5 py-0.5 text-[10px] font-semibold">
                              <Shield className="h-2.5 w-2.5" />
                              管理員
                            </span>
                          ) : u.is_viewer ? (
                            <span className="inline-flex items-center gap-0.5 rounded-md bg-sky-500/15 text-sky-600 dark:text-sky-400 px-1.5 py-0.5 text-[10px] font-semibold">
                              <Eye className="h-2.5 w-2.5" />
                              檢視者
                            </span>
                          ) : (
                            <span className="rounded-md bg-slate-200/80 dark:bg-slate-800 text-slate-600 dark:text-slate-400 px-1.5 py-0.5 text-[10px] font-medium">
                              一般用戶
                            </span>
                          )}
                          {isSelf && (
                            <span className="rounded-md bg-blue-500/15 text-blue-600 dark:text-blue-400 px-1.5 py-0.5 text-[10px] font-medium">
                              目前登入
                            </span>
                          )}
                        </div>
                        <div className="text-[11px] text-slate-400 mt-0.5">
                          建立於 {u.created_at.slice(0, 10)}
                          {u.last_trade_date ? ` · 最近交易 ${u.last_trade_date}` : ' · 尚無交易'}
                        </div>
                      </td>

                      <td className="px-4 py-3.5 text-right whitespace-nowrap">
                        <div className="font-medium">{u.transaction_count} 筆</div>
                        <div className="text-[11px] text-slate-400">{u.holdings_count} 檔持股</div>
                      </td>

                      <td className="px-4 py-3.5 text-right font-semibold whitespace-nowrap">
                        {formatVal(u.total_market_value_twd, overview.usd_twd_rate)}
                      </td>

                      <td className="px-4 py-3.5 text-right whitespace-nowrap">
                        <div>{formatVal(u.net_assets_twd, overview.usd_twd_rate)}</div>
                        {u.total_liabilities_twd > 0 && (
                          <div className="text-[11px] text-amber-500">
                            負債 {formatVal(u.total_liabilities_twd, overview.usd_twd_rate)}
                          </div>
                        )}
                      </td>

                      <td className="px-4 py-3.5 text-right whitespace-nowrap">
                        <div className={`font-semibold ${pnlText(u.unrealized_pnl_twd)}`}>
                          {formatVal(u.unrealized_pnl_twd, overview.usd_twd_rate, true)}
                        </div>
                        <span
                          className={`inline-block mt-0.5 rounded px-1.5 py-0.5 text-[10px] font-semibold ${pnlBadge(
                            u.unrealized_return_pct
                          )}`}
                        >
                          {formatPct(u.unrealized_return_pct)}
                        </span>
                      </td>

                      <td className="px-4 py-3.5 text-right whitespace-nowrap">
                        {u.margin_maintenance_ratio !== null ? (
                          <span
                            className={`font-bold ${
                              u.has_risk_alert
                                ? 'text-red-500'
                                : 'text-slate-700 dark:text-slate-200'
                            }`}
                          >
                            {u.margin_maintenance_ratio.toFixed(2)}%
                          </span>
                        ) : (
                          <span className="text-slate-400 text-xs">無融資</span>
                        )}
                      </td>

                      <td className="px-4 py-3.5 text-right whitespace-nowrap">
                        <div className="inline-flex items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => handleEnterUserPage(u)}
                            className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1.5 text-xs font-semibold transition ${
                              isCurrentlyViewing
                                ? 'bg-indigo-600/15 text-indigo-600 dark:text-indigo-300 border border-indigo-500/30'
                                : 'bg-indigo-600 hover:bg-indigo-700 text-white'
                            }`}
                            title={isSelf ? '前往我的儀表板' : `切換檢視 ${u.username} 的頁面`}
                          >
                            <Eye className="h-3.5 w-3.5" />
                            {isSelf ? '我的頁面' : '切換頁面'}
                          </button>

                          <button
                            type="button"
                            onClick={() => {
                              setResetTarget(u)
                              setResetPw('')
                              setResetErr(null)
                            }}
                            className="p-1.5 rounded-lg border border-slate-200 dark:border-slate-700 text-slate-500 hover:text-blue-500 hover:border-blue-500/40 transition"
                            title="重設密碼"
                          >
                            <KeyRound className="h-3.5 w-3.5" />
                          </button>

                          {!isSelf && (
                            <>
                              <select
                                value={u.is_admin ? 'ADMIN' : u.is_viewer ? 'VIEWER' : 'USER'}
                                onChange={(e) =>
                                  roleMut.mutate({
                                    userId: u.id,
                                    role: e.target.value as AssignableRole,
                                  })
                                }
                                disabled={roleMut.isPending}
                                aria-label={`切換 ${u.username} 角色`}
                                className="rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-2 py-1 text-[11px] font-medium text-slate-700 dark:text-slate-200 focus:border-indigo-500 focus:outline-none disabled:opacity-50"
                              >
                                <option value="USER">一般用戶</option>
                                <option value="VIEWER">檢視者</option>
                                <option value="ADMIN">管理員</option>
                              </select>

                              <button
                                type="button"
                                onClick={() => setDeleteTarget(u)}
                                className="p-1.5 rounded-lg border border-slate-200 dark:border-slate-700 text-slate-500 hover:text-red-500 hover:border-red-500/40 transition"
                                title="刪除用戶"
                              >
                                <Trash2 className="h-3.5 w-3.5" />
                              </button>
                            </>
                          )}
                        </div>
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          )}
        </div>
      </div>

      {/* System Service & AI Engine Health Card */}
      <div className="card p-4 sm:p-5">
        <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
          <h2 className="text-base font-bold flex items-center gap-2">
            <Cpu className="h-4 w-4 text-purple-500" />
            系統服務與 AI 引擎狀態
          </h2>
          <button
            type="button"
            onClick={() => testAiMut.mutate()}
            disabled={testAiMut.isPending}
            className="inline-flex items-center gap-1.5 rounded-xl border border-purple-500/40 bg-purple-500/10 text-purple-600 dark:text-purple-300 hover:bg-purple-500/20 px-3.5 py-1.5 text-xs font-semibold transition disabled:opacity-50"
          >
            <Sparkles className={`h-3.5 w-3.5 ${testAiMut.isPending ? 'animate-spin' : ''}`} />
            {testAiMut.isPending ? '測試連線中...' : '測試 AI 連線'}
          </button>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 text-xs">
          <div className="rounded-xl bg-slate-50 dark:bg-slate-900/50 p-3.5">
            <div className="text-slate-500 dark:text-slate-400">後台統一供應 AI 模型</div>
            <div className="mt-1 text-sm font-bold">{overview.ai_model || '未設定'}</div>
            <div className="mt-1 text-[11px]">
              {overview.ai_api_key_configured ? (
                <span className="text-emerald-500 font-medium">API Key 已就緒（全站共用）</span>
              ) : (
                <span className="text-amber-500 font-medium">未設定 AI_API_KEY</span>
              )}
            </div>
          </div>

          <div className="rounded-xl bg-slate-50 dark:bg-slate-900/50 p-3.5">
            <div className="text-slate-500 dark:text-slate-400">報價自動排程</div>
            <div className="mt-1 text-sm font-bold tabular-nums">
              每 {overview.auto_refresh_quotes_seconds} 秒
            </div>
            <div className="mt-1 text-[11px] text-slate-400">台股證交所即時 + 美股 fast_info</div>
          </div>

          <div className="rounded-xl bg-slate-50 dark:bg-slate-900/50 p-3.5">
            <div className="text-slate-500 dark:text-slate-400">股利自動排程</div>
            <div className="mt-1 text-sm font-bold tabular-nums">
              每 {Math.round(overview.auto_sync_dividends_seconds / 60)} 分鐘
            </div>
            <div className="mt-1 text-[11px] text-slate-400">依每位用戶持股期間自動同步</div>
          </div>

          <div className="rounded-xl bg-slate-50 dark:bg-slate-900/50 p-3.5">
            <div className="text-slate-500 dark:text-slate-400">即時 USD/TWD 匯率</div>
            <div className="mt-1 text-sm font-bold tabular-nums">{overview.usd_twd_rate.toFixed(4)}</div>
            <div className="mt-1 text-[11px] text-slate-400">
              更新於 {formatDateTime(overview.quotes_updated_at)}
            </div>
          </div>
        </div>
      </div>

      {/* Create User Modal */}
      {createOpen && (
        <ModalPortal>
          <div
            className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm p-4"
            onMouseDown={(e) => {
              if (e.target === e.currentTarget) setCreateOpen(false)
            }}
          >
            <div className="w-full max-w-md rounded-2xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#131C31] shadow-2xl max-h-[90dvh] flex flex-col overflow-hidden">
            <div className="flex items-center justify-between border-b border-slate-200 dark:border-slate-800 px-5 py-4">
              <h3 className="text-base font-bold flex items-center gap-2">
                <UserPlus className="h-4 w-4 text-indigo-500" />
                新增用戶帳號
              </h3>
              <button
                onClick={() => setCreateOpen(false)}
                className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <form onSubmit={handleSubmitCreate} className="p-5 space-y-4">
              {createErr && (
                <div className="rounded-xl border border-red-500/30 bg-red-500/10 px-3.5 py-2 text-xs text-red-500">
                  {createErr}
                </div>
              )}
              <div>
                <label className="block text-xs font-medium text-slate-500 dark:text-slate-400 mb-1">
                  帳號名稱
                </label>
                <input
                  type="text"
                  value={newUsername}
                  onChange={(e) => setNewUsername(e.target.value)}
                  placeholder="輸入 2~64 字元帳號"
                  minLength={2}
                  required
                  className="w-full rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2 text-sm"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-500 dark:text-slate-400 mb-1">
                  初始密碼（至少 6 碼）
                </label>
                <input
                  type="password"
                  value={newPassword}
                  onChange={(e) => setNewPassword(e.target.value)}
                  minLength={6}
                  required
                  className="w-full rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2 text-sm"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-500 dark:text-slate-400 mb-1">
                  確認密碼
                </label>
                <input
                  type="password"
                  value={newConfirmPw}
                  onChange={(e) => setNewConfirmPw(e.target.value)}
                  minLength={6}
                  required
                  className="w-full rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2 text-sm"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-500 dark:text-slate-400 mb-1">
                  帳號角色權限
                </label>
                <select
                  value={newRole}
                  onChange={(e) => setNewRole(e.target.value as AssignableRole)}
                  className="w-full rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2 text-sm"
                >
                  <option value="USER">一般用戶（僅管理自己的資料）</option>
                  <option value="VIEWER">檢視者（可編輯自己資料，檢視他人唯讀）</option>
                  <option value="ADMIN">管理員（完整管理員後台與切換編輯權限）</option>
                </select>
              </div>
              <div className="flex justify-end gap-2 pt-2 border-t border-slate-200 dark:border-slate-800">
                <button
                  type="button"
                  onClick={() => setCreateOpen(false)}
                  className="rounded-xl border border-slate-300 dark:border-slate-700 px-4 py-2 text-xs font-medium"
                >
                  取消
                </button>
                <button
                  type="submit"
                  disabled={createMut.isPending}
                  className="rounded-xl bg-indigo-600 hover:bg-indigo-700 px-4 py-2 text-xs font-semibold text-white disabled:opacity-50"
                >
                  {createMut.isPending ? '建立中...' : '建立帳號'}
                </button>
              </div>
            </form>
          </div>
        </div>
        </ModalPortal>
      )}

      {/* Reset Password Modal */}
      {resetTarget && (
        <ModalPortal>
          <div
            className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm p-4"
            onMouseDown={(e) => {
              if (e.target === e.currentTarget) setResetTarget(null)
            }}
          >
          <div className="w-full max-w-sm rounded-2xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#131C31] shadow-2xl">
            <div className="flex items-center justify-between border-b border-slate-200 dark:border-slate-800 px-5 py-4">
              <h3 className="text-sm font-bold flex items-center gap-2">
                <KeyRound className="h-4 w-4 text-blue-500" />
                重設密碼：{resetTarget.username}
              </h3>
              <button
                onClick={() => setResetTarget(null)}
                className="rounded-lg p-1 text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <form onSubmit={handleSubmitReset} className="p-5 space-y-4">
              {resetErr && (
                <div className="rounded-xl border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-500">
                  {resetErr}
                </div>
              )}
              <div>
                <label className="block text-xs text-slate-500 dark:text-slate-400 mb-1">
                  新密碼（至少 6 碼）
                </label>
                <input
                  type="password"
                  value={resetPw}
                  onChange={(e) => setResetPw(e.target.value)}
                  minLength={6}
                  required
                  autoFocus
                  className="w-full rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2 text-sm"
                />
              </div>
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setResetTarget(null)}
                  className="rounded-xl border border-slate-300 dark:border-slate-700 px-3.5 py-1.5 text-xs font-medium"
                >
                  取消
                </button>
                <button
                  type="submit"
                  disabled={resetPwMut.isPending}
                  className="rounded-xl bg-blue-600 hover:bg-blue-700 px-4 py-1.5 text-xs font-semibold text-white disabled:opacity-50"
                >
                  {resetPwMut.isPending ? '更新中...' : '確認重設'}
                </button>
              </div>
            </form>
          </div>
        </div>
        </ModalPortal>
      )}

      {/* Delete User Confirmation Modal */}
      {deleteTarget && (
        <ModalPortal>
          <div
            className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm p-4"
            onMouseDown={(e) => {
              if (e.target === e.currentTarget) setDeleteTarget(null)
            }}
          >
          <div className="w-full max-w-sm rounded-2xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#131C31] p-5 shadow-2xl space-y-4">
            <div className="flex items-start gap-3">
              <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-red-500/10 text-red-500">
                <AlertTriangle className="h-5 w-5" />
              </div>
              <div>
                <h3 className="text-sm font-bold">確定刪除用戶「{deleteTarget.username}」？</h3>
                <p className="mt-1 text-xs text-slate-500 dark:text-slate-400 leading-relaxed">
                  此操作將永久刪除該用戶帳號及其所有 {deleteTarget.transaction_count} 筆交易與{' '}
                  {deleteTarget.dividend_count} 筆股利紀錄，無法復原。
                </p>
              </div>
            </div>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setDeleteTarget(null)}
                className="rounded-xl border border-slate-300 dark:border-slate-700 px-3.5 py-1.5 text-xs font-medium"
              >
                取消
              </button>
              <button
                type="button"
                disabled={deleteMut.isPending}
                onClick={() => deleteMut.mutate(deleteTarget.id)}
                className="rounded-xl bg-red-600 hover:bg-red-700 px-4 py-1.5 text-xs font-semibold text-white disabled:opacity-50"
              >
                {deleteMut.isPending ? '刪除中...' : '確認刪除'}
              </button>
            </div>
          </div>
        </div>
        </ModalPortal>
      )}
    </div>
  )
}
