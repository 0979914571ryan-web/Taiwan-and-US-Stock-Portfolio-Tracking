import React, { useEffect, useMemo, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { AlertTriangle, CheckCircle2, CheckSquare, Edit2, Plus, Search, Sparkles, Trash2, X } from 'lucide-react'
import { api } from '../api/client'
import { BulkEditTransactionsModal } from '../components/BulkEditTransactionsModal'
import { ImportWizardModal } from '../components/ImportWizardModal'
import { ModalPortal } from '../components/ModalPortal'
import { type StockSuggestion, TransactionFormModal } from '../components/TransactionFormModal'
import { useAuth } from '../context/AuthContext'
import { usePreferences } from '../context/PreferencesContext'
import type { Transaction, TransactionBulkUpdatePayload, TransactionPayload } from '../types/api'
import { formatExactMoney, formatExactNumber, TX_TYPE_LABELS } from '../utils/format'
import { refreshAllPortfolioData } from '../utils/refreshAll'

function cleanDividendNote(note?: string | null): string {
  if (!note) return '—'
  const stripped = note.replace(/^自動抓取（(.+)）$/, '$1').replace(/，/g, ' · ')
  return stripped || '—'
}

export const TransactionsPage: React.FC = () => {
  const queryClient = useQueryClient()
  const { status, actingUser } = useAuth()
  const isViewer = Boolean(status?.is_viewer) && !status?.is_admin && Boolean(actingUser)
  const { pnlText, refetchIntervalMs } = usePreferences()
  const [subTab, setSubTab] = useState<'transactions' | 'dividends'>('transactions')
  const [typeFilter, setTypeFilter] = useState<string>('')
  const [accountFilter, setAccountFilter] = useState<string>('')
  const [searchQuery, setSearchQuery] = useState<string>('')
  const [formOpen, setFormOpen] = useState(false)
  const [editingTx, setEditingTx] = useState<Transaction | null>(null)
  const [importOpen, setImportOpen] = useState(false)
  const [bulkMode, setBulkMode] = useState(false)
  const [bulkEditOpen, setBulkEditOpen] = useState(false)
  const [selectedIds, setSelectedIds] = useState<Set<number>>(new Set())
  const [expandedTxId, setExpandedTxId] = useState<number | null>(null)
  const selectAllRef = useRef<HTMLInputElement | null>(null)
  const [statusNotice, setStatusNotice] = useState<string | null>(null)
  const [statusError, setStatusError] = useState<string | null>(null)
  const [confirmState, setConfirmState] = useState<{
    title: string
    message: string
    confirmLabel: string
    onConfirm: () => void
  } | null>(null)

  useEffect(() => {
    if (!statusNotice) return
    const timer = setTimeout(() => setStatusNotice(null), 4000)
    return () => clearTimeout(timer)
  }, [statusNotice])

  const { data: defaultAccount } = useQuery({
    queryKey: ['default-account'],
    queryFn: () => api.getDefaultAccount(),
  })

  const { data: accounts = [] } = useQuery({
    queryKey: ['accounts'],
    queryFn: () => api.listAccounts(),
  })

  const { data: transactions = [], isLoading: txLoading } = useQuery({
    queryKey: ['transactions', typeFilter, accountFilter],
    queryFn: () =>
      api.listTransactions({
        tx_type: typeFilter || undefined,
        account_id: accountFilter ? Number(accountFilter) : undefined,
      }),
    staleTime: 30 * 1000,
    refetchInterval: refetchIntervalMs,
    refetchOnWindowFocus: true,
  })

  const { data: dividends = [], isLoading: divLoading } = useQuery({
    queryKey: ['dividends'],
    queryFn: () => api.listDividends(),
    staleTime: 30 * 1000,
    refetchInterval: refetchIntervalMs,
    refetchOnWindowFocus: true,
  })

  // Derive user's recent stocks for 1-click chips inside TransactionFormModal
  const recentStocks: StockSuggestion[] = useMemo(() => {
    const seen = new Set<string>()
    const list: StockSuggestion[] = []
    for (const t of transactions) {
      const sym = t.symbol.toUpperCase()
      if (seen.has(sym)) continue
      seen.add(sym)
      list.push({
        symbol: sym,
        name: t.name || sym,
        market: t.market,
        is_etf: t.is_etf,
      })
    }
    return list
  }, [transactions])

  const filteredTransactions = useMemo(() => {
    const q = searchQuery.trim().toLowerCase()
    if (!q) return transactions
    return transactions.filter(
      (t) =>
        t.symbol.toLowerCase().includes(q) ||
        (t.name || '').toLowerCase().includes(q) ||
        (t.account_name || '').toLowerCase().includes(q) ||
        (t.note || '').toLowerCase().includes(q) ||
        t.trade_date.includes(q)
    )
  }, [transactions, searchQuery])

  const filteredDividends = useMemo(() => {
    const q = searchQuery.trim().toLowerCase()
    if (!q) return dividends
    return dividends.filter(
      (d) =>
        d.symbol.toLowerCase().includes(q) ||
        (d.name || '').toLowerCase().includes(q) ||
        (d.note || '').toLowerCase().includes(q) ||
        d.pay_date.includes(q)
    )
  }, [dividends, searchQuery])

  const invalidateAll = () => {
    void refreshAllPortfolioData(queryClient)
  }

  const deleteTxMut = useMutation({
    mutationFn: (id: number) => api.deleteTransaction(id),
    onSuccess: (_res, deletedId) => {
      setStatusError(null)
      setStatusNotice('已刪除交易紀錄，背景同步更新資產與股利資料中')
      queryClient.setQueriesData<Transaction[]>({ queryKey: ['transactions'] }, (old) =>
        old ? old.filter((t) => t.id !== deletedId) : old
      )
      void refreshAllPortfolioData(queryClient)
    },
    onError: (err) => {
      setStatusNotice(null)
      setStatusError(err instanceof Error ? err.message : '刪除交易紀錄失敗')
    },
  })

  const deleteDivMut = useMutation({
    mutationFn: (id: number) => api.deleteDividend(id),
    onSuccess: (_res, deletedId) => {
      setStatusError(null)
      setStatusNotice('已刪除股利紀錄')
      queryClient.setQueryData(['dividends'], (old: typeof dividends | undefined) =>
        old ? old.filter((d) => d.id !== deletedId) : old
      )
      void refreshAllPortfolioData(queryClient)
    },
    onError: (err) => {
      setStatusNotice(null)
      setStatusError(err instanceof Error ? err.message : '刪除股利紀錄失敗')
    },
  })

  const deleteAllMut = useMutation({
    mutationFn: () => api.deleteAllTransactions(),
    onSuccess: (res) => {
      setStatusError(null)
      setStatusNotice(res.message)
      queryClient.setQueriesData<Transaction[]>({ queryKey: ['transactions'] }, [])
      queryClient.setQueryData(['dividends'], [])
      void refreshAllPortfolioData(queryClient)
    },
    onError: (err) => {
      setStatusNotice(null)
      setStatusError(err instanceof Error ? err.message : '清空紀錄失敗')
    },
  })

  const handleSubmitTx = async (payload: TransactionPayload, editId?: number) => {
    if (editId) {
      const updated = await api.updateTransaction(editId, payload)
      queryClient.setQueriesData<Transaction[]>({ queryKey: ['transactions'] }, (old) =>
        old ? old.map((t) => (t.id === updated.id ? updated : t)) : [updated]
      )
      setStatusNotice(`已更新 ${payload.symbol} 交易紀錄`)
    } else {
      const created = await api.createTransaction(payload)
      queryClient.setQueriesData<Transaction[]>({ queryKey: ['transactions'] }, (old) =>
        old ? [created, ...old] : [created]
      )
      setStatusNotice(`已新增 ${payload.symbol} 交易紀錄`)
    }
    // Refresh derived summary/charts in background so the modal closes immediately
    void refreshAllPortfolioData(queryClient)
  }

  // Prune any selected IDs that no longer exist in the transactions list
  useEffect(() => {
    setSelectedIds((prev) => {
      if (prev.size === 0) return prev
      const validSet = new Set(transactions.map((t) => t.id))
      const next = new Set<number>()
      prev.forEach((id) => {
        if (validSet.has(id)) next.add(id)
      })
      return next.size === prev.size ? prev : next
    })
  }, [transactions])

  const filteredIds = useMemo(() => filteredTransactions.map((t) => t.id), [filteredTransactions])
  const selectedFilteredCount = useMemo(
    () => filteredIds.filter((id) => selectedIds.has(id)).length,
    [filteredIds, selectedIds]
  )
  const allFilteredSelected = filteredIds.length > 0 && selectedFilteredCount === filteredIds.length
  const someFilteredSelected = selectedFilteredCount > 0 && !allFilteredSelected

  useEffect(() => {
    if (selectAllRef.current) {
      selectAllRef.current.indeterminate = someFilteredSelected
    }
  }, [someFilteredSelected])

  const selectedTransactions = useMemo(
    () => transactions.filter((t) => selectedIds.has(t.id)),
    [transactions, selectedIds]
  )

  const toggleRowSelection = (id: number) => {
    setSelectedIds((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const toggleSelectAllFiltered = () => {
    setSelectedIds((prev) => {
      const next = new Set(prev)
      if (allFilteredSelected) {
        filteredIds.forEach((id) => next.delete(id))
      } else {
        filteredIds.forEach((id) => next.add(id))
      }
      return next
    })
  }

  const exitBulkMode = () => {
    setBulkMode(false)
    setSelectedIds(new Set())
  }

  const handleBulkSubmit = async (payload: TransactionBulkUpdatePayload) => {
    const res = await api.bulkUpdateTransactions(payload)
    exitBulkMode()
    setStatusNotice(res.message)
    void refreshAllPortfolioData(queryClient)
  }

  const totalCount = transactions.length + dividends.length

  return (
    <div className="space-y-5">
      <div className="flex flex-col sm:flex-row sm:flex-wrap sm:items-center justify-between gap-3">
        <div>
          <h1 className="page-title">交易紀錄與 AI 匯入</h1>
          <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
            新增或匯入交易後即時以 FIFO 重算持倉、歷史曲線與配息紀錄
          </p>
        </div>
        {!isViewer && (
        <div className="grid grid-cols-2 sm:flex sm:flex-wrap items-center gap-2 w-full sm:w-auto">
          {totalCount > 0 && (
            <button
              onClick={() =>
                setConfirmState({
                  title: '確定刪除全部紀錄？',
                  message: `將清空所有 ${transactions.length} 筆交易與 ${dividends.length} 筆股利紀錄，此操作無法復原。`,
                  confirmLabel: '確認清空',
                  onConfirm: () => deleteAllMut.mutate(),
                })
              }
              disabled={deleteAllMut.isPending}
              className="inline-flex items-center justify-center gap-1.5 rounded-xl border border-red-500/40 bg-red-500/10 text-red-600 dark:text-red-400 hover:bg-red-500/20 px-3 py-2 text-xs sm:text-sm font-medium transition disabled:opacity-50"
            >
              <Trash2 className="h-4 w-4" />
              全部刪除
            </button>
          )}
          {transactions.length > 0 && (
            <button
              type="button"
              onClick={() => {
                if (bulkMode) {
                  exitBulkMode()
                } else {
                  setSubTab('transactions')
                  setBulkMode(true)
                }
              }}
              className={`inline-flex items-center justify-center gap-1.5 rounded-xl border px-3.5 py-2 text-xs sm:text-sm font-semibold transition ${
                bulkMode
                  ? 'border-blue-500 bg-blue-600 text-white shadow-sm'
                  : 'border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200 hover:border-blue-500 hover:text-blue-600 dark:hover:text-blue-400'
              }`}
            >
              <CheckSquare className="h-4 w-4" />
              {bulkMode ? '結束批量修改' : '批量修改'}
            </button>
          )}
          <button
            onClick={() => setImportOpen(true)}
            className="inline-flex items-center justify-center gap-1.5 rounded-xl border border-purple-500/40 bg-purple-500/10 text-purple-600 dark:text-purple-300 hover:bg-purple-500/20 px-3.5 py-2 text-xs sm:text-sm font-semibold transition"
          >
            <Sparkles className="h-4 w-4" />
            AI 匯入
          </button>
          <button
            onClick={() => {
              setEditingTx(null)
              setFormOpen(true)
            }}
            className="inline-flex items-center justify-center gap-1.5 rounded-xl bg-blue-600 hover:bg-blue-700 px-4 py-2 text-xs sm:text-sm font-semibold text-white shadow-sm"
          >
            <Plus className="h-4 w-4" />
            新增交易
          </button>
        </div>
        )}
      </div>

      {statusNotice && (
        <div className="flex items-center justify-between gap-2 rounded-xl border border-emerald-500/30 bg-emerald-500/10 px-4 py-2.5 text-xs sm:text-sm text-emerald-600 dark:text-emerald-400">
          <div className="flex items-center gap-2">
            <CheckCircle2 className="h-4 w-4 shrink-0" />
            <span>{statusNotice}</span>
          </div>
          <button onClick={() => setStatusNotice(null)} className="text-xs opacity-70 hover:opacity-100">
            <X className="h-4 w-4" />
          </button>
        </div>
      )}

      {statusError && (
        <div className="flex items-center justify-between gap-2 rounded-xl border border-red-500/30 bg-red-500/10 px-4 py-2.5 text-xs sm:text-sm text-red-600 dark:text-red-400">
          <div className="flex items-center gap-2">
            <AlertTriangle className="h-4 w-4 shrink-0" />
            <span>{statusError}</span>
          </div>
          <button onClick={() => setStatusError(null)} className="text-xs opacity-70 hover:opacity-100">
            <X className="h-4 w-4" />
          </button>
        </div>
      )}

      {/* Sub-tabs, Search & Filter */}
      <div className="flex flex-col md:flex-row md:flex-wrap md:items-center justify-between gap-2.5 sm:gap-3">
        <div className="grid grid-cols-2 md:inline-flex rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 p-1 text-xs w-full md:w-auto">
          <button
            onClick={() => setSubTab('transactions')}
            className={`rounded-lg px-3.5 py-1.5 font-medium transition text-center ${
              subTab === 'transactions' ? 'bg-blue-600 text-white' : 'text-slate-600 dark:text-slate-300'
            }`}
          >
            交易紀錄 ({transactions.length})
          </button>
          <button
            onClick={() => {
              exitBulkMode()
              setSubTab('dividends')
            }}
            className={`rounded-lg px-3.5 py-1.5 font-medium transition text-center ${
              subTab === 'dividends' ? 'bg-blue-600 text-white' : 'text-slate-600 dark:text-slate-300'
            }`}
          >
            股利紀錄 ({dividends.length})
          </button>
        </div>

        <div className="flex flex-col sm:flex-row sm:flex-wrap sm:items-center gap-2 w-full md:w-auto">
          <div className="relative flex-1 sm:flex-initial">
            <Search className="h-3.5 w-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="搜尋代號、公司名稱、券商或日期..."
              className="w-full sm:w-60 md:w-64 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 pl-8 pr-7 py-2 sm:py-1.5 text-xs focus:border-blue-500 focus:outline-none"
            />
            {searchQuery && (
              <button
                onClick={() => setSearchQuery('')}
                className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600"
                title="清除搜尋"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            )}
          </div>

          {subTab === 'transactions' && (
            <div className={`grid ${accounts.length > 1 ? 'grid-cols-2' : 'grid-cols-1'} sm:flex gap-2 w-full sm:w-auto`}>
              {accounts.length > 1 && (
                <select
                  value={accountFilter}
                  onChange={(e) => setAccountFilter(e.target.value)}
                  className="w-full sm:w-auto rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2 sm:py-1.5 text-xs"
                >
                  <option value="">全部券商</option>
                  {accounts.map((a) => (
                    <option key={a.id} value={String(a.id)}>
                      {a.name}
                    </option>
                  ))}
                </select>
              )}

              <select
                value={typeFilter}
                onChange={(e) => setTypeFilter(e.target.value)}
                className="w-full sm:w-auto rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2 sm:py-1.5 text-xs"
              >
                <option value="">全部類型</option>
                {Object.entries(TX_TYPE_LABELS).map(([k, v]) => (
                  <option key={k} value={k}>
                    {v}
                  </option>
                ))}
              </select>
            </div>
          )}
        </div>
      </div>

      {/* Bulk Action Bar (appears only after clicking 批量修改) */}
      {subTab === 'transactions' && bulkMode && (
        <div className="flex flex-wrap items-center justify-between gap-2.5 rounded-2xl border border-blue-500/35 bg-blue-500/10 px-4 py-2.5 text-xs sm:text-sm">
          <div className="flex flex-wrap items-center gap-3">
            <span className="inline-flex items-center gap-1.5 font-semibold text-blue-600 dark:text-blue-400">
              <CheckSquare className="h-4 w-4" />
              {selectedIds.size > 0
                ? `已選取 ${selectedIds.size} 筆交易`
                : '批量修改模式：請勾選欲修改的交易紀錄'}
            </span>
            {filteredTransactions.length > 0 && (
              <button
                type="button"
                onClick={toggleSelectAllFiltered}
                className="text-xs font-medium text-blue-600 dark:text-blue-400 hover:underline"
              >
                {allFilteredSelected
                  ? '取消全選'
                  : `全選目前篩選 (${filteredTransactions.length} 筆)`}
              </button>
            )}
            {selectedIds.size > 0 && (
              <button
                type="button"
                onClick={() => setSelectedIds(new Set())}
                className="text-xs text-slate-500 dark:text-slate-400 hover:text-slate-800 dark:hover:text-slate-200"
              >
                清空勾選
              </button>
            )}
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={exitBulkMode}
              className="rounded-xl border border-slate-300 dark:border-slate-700 bg-white/80 dark:bg-slate-900/80 px-3 py-1.5 text-xs font-medium text-slate-600 dark:text-slate-300 hover:bg-white dark:hover:bg-slate-800 transition"
            >
              取消
            </button>
            <button
              type="button"
              disabled={selectedIds.size === 0}
              onClick={() => setBulkEditOpen(true)}
              className="inline-flex items-center gap-1.5 rounded-xl bg-blue-600 hover:bg-blue-700 px-3.5 py-1.5 text-xs font-semibold text-white shadow-sm transition disabled:opacity-45 disabled:cursor-not-allowed"
            >
              <Edit2 className="h-3.5 w-3.5" />
              修改已選項目 ({selectedIds.size} 筆)
            </button>
          </div>
        </div>
      )}

      {/* Transactions List */}
      {subTab === 'transactions' ? (
        txLoading ? (
          <div className="card p-8 text-center text-sm text-slate-400">載入中...</div>
        ) : filteredTransactions.length === 0 ? (
          <div className="card p-12 text-center text-sm text-slate-400">
            {transactions.length === 0
              ? '目前沒有任何交易紀錄，請點擊「新增交易」或使用「AI 匯入」開始記錄'
              : '找不到符合搜尋條件的交易紀錄'}
          </div>
        ) : (
          <>
            {/* Desktop Table */}
            <div className="hidden md:block overflow-x-auto card">
              <table className="w-full text-xs sm:text-sm">
                <thead className="bg-slate-50 dark:bg-slate-800/80 text-xs text-slate-500 dark:text-slate-400 border-b border-slate-200 dark:border-slate-800">
                  <tr>
                    {bulkMode && (
                      <th className="w-10 px-3 py-3 text-center">
                        <input
                          ref={selectAllRef}
                          type="checkbox"
                          checked={allFilteredSelected}
                          onChange={toggleSelectAllFiltered}
                          aria-label="全選目前篩選交易"
                          className="h-4 w-4 rounded border-slate-300 dark:border-slate-600 text-blue-600 cursor-pointer"
                        />
                      </th>
                    )}
                    <th className="px-3 py-3 text-left font-medium whitespace-nowrap">日期</th>
                    <th className="px-3 py-3 text-left font-medium whitespace-nowrap">類型</th>
                    <th className="px-3 py-3 text-left font-medium whitespace-nowrap">標的</th>
                    <th className="px-3 py-3 text-left font-medium whitespace-nowrap">公司名稱</th>
                    <th className="px-3 py-3 text-left font-medium whitespace-nowrap">交易券商</th>
                    <th className="px-3 py-3 text-right font-medium whitespace-nowrap">單價</th>
                    <th className="px-3 py-3 text-right font-medium whitespace-nowrap">股數</th>
                    <th className="px-3 py-3 text-right font-medium whitespace-nowrap">手續費</th>
                    <th className="hidden xl:table-cell px-3 py-3 text-right font-medium whitespace-nowrap">證交稅</th>
                    <th className="hidden xl:table-cell px-3 py-3 text-right font-medium whitespace-nowrap">當日匯率</th>
                    <th className="hidden xl:table-cell px-3 py-3 text-right font-medium whitespace-nowrap">借款/折數</th>
                    <th className="px-3 py-3 text-right font-medium whitespace-nowrap">操作</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200/70 dark:divide-slate-800 tabular-nums">
                  {filteredTransactions.map((t) => {
                    const isSelected = bulkMode && selectedIds.has(t.id)
                    return (
                    <tr
                      key={t.id}
                      onClick={
                        bulkMode
                          ? (e) => {
                              const target = e.target as HTMLElement
                              if (target.closest('button') || target.closest('input')) return
                              toggleRowSelection(t.id)
                            }
                          : undefined
                      }
                      className={`transition-colors ${bulkMode ? 'cursor-pointer' : ''} ${
                        isSelected
                          ? 'bg-blue-500/[0.08] dark:bg-blue-500/[0.12]'
                          : 'hover:bg-slate-50 dark:hover:bg-slate-800/40'
                      }`}
                    >
                      {bulkMode && (
                        <td className="px-3 py-3 text-center">
                          <input
                            type="checkbox"
                            checked={isSelected}
                            onChange={() => toggleRowSelection(t.id)}
                            aria-label={`選取 ${t.trade_date} ${t.symbol}`}
                            className="h-4 w-4 rounded border-slate-300 dark:border-slate-600 text-blue-600 cursor-pointer"
                          />
                        </td>
                      )}
                      <td className="px-3 py-3 whitespace-nowrap">{t.trade_date}</td>
                      <td className="px-3 py-3 whitespace-nowrap">
                        <span
                          className={`rounded-md px-2 py-0.5 text-xs font-semibold ${
                            t.tx_type.includes('BUY')
                              ? 'bg-red-500/10 text-red-600 dark:text-red-400'
                              : t.tx_type.includes('SELL')
                                ? 'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400'
                                : t.tx_type === 'CAPITAL_REDUCTION' || t.tx_type === 'MERGER_SWAP'
                                  ? 'bg-amber-500/15 text-amber-600 dark:text-amber-400'
                                  : 'bg-indigo-500/10 text-indigo-600 dark:text-indigo-400'
                          }`}
                        >
                          {TX_TYPE_LABELS[t.tx_type] || t.tx_type}
                        </span>
                      </td>
                      <td className="px-3 py-3 whitespace-nowrap font-semibold">
                        {t.tx_type === 'MERGER_SWAP' && t.target_symbol
                          ? `${t.symbol} → ${t.target_symbol}`
                          : t.symbol}
                      </td>
                      <td className="px-3 py-3 whitespace-nowrap text-slate-700 dark:text-slate-200">
                        {t.tx_type === 'MERGER_SWAP' && t.target_symbol
                          ? `${t.name || t.symbol} → ${t.target_name || t.target_symbol}`
                          : t.name && t.name.toUpperCase() !== t.symbol.toUpperCase()
                            ? t.name
                            : '—'}
                      </td>
                      <td className="px-3 py-3 whitespace-nowrap">
                        <span className="inline-flex items-center rounded-md bg-slate-100 dark:bg-slate-800 px-2 py-0.5 text-xs font-medium text-slate-700 dark:text-slate-300">
                          {t.account_name || '—'}
                        </span>
                      </td>
                      <td className="px-3 py-3 text-right whitespace-nowrap">
                        {t.tx_type === 'CAPITAL_REDUCTION'
                          ? t.price > 0
                            ? `退 ${formatExactMoney(t.price, t.currency)}`
                            : '虧損減資'
                          : t.tx_type === 'MERGER_SWAP'
                            ? t.price > 0
                              ? `另收 ${formatExactMoney(t.price, t.currency)}`
                              : '純換股'
                            : t.price > 0
                              ? formatExactMoney(t.price, t.currency)
                              : '—'}
                      </td>
                      <td className="px-3 py-3 text-right whitespace-nowrap">
                        {t.tx_type === 'CAPITAL_REDUCTION'
                          ? `-${formatExactNumber(t.quantity)}`
                          : formatExactNumber(t.quantity)}
                      </td>
                      <td className="px-3 py-3 text-right text-slate-500 whitespace-nowrap">
                        {t.fee > 0 ? formatExactMoney(t.fee, t.currency) : '—'}
                      </td>
                      <td className="hidden xl:table-cell px-3 py-3 text-right text-slate-500 whitespace-nowrap">
                        {t.tax > 0 ? formatExactMoney(t.tax, t.currency) : '—'}
                      </td>
                      <td className="hidden xl:table-cell px-3 py-3 text-right text-slate-500 whitespace-nowrap">
                        {t.currency === 'USD' ? formatExactNumber(t.fx_rate) : '—'}
                      </td>
                      <td className="hidden xl:table-cell px-3 py-3 text-right text-xs text-slate-500 whitespace-nowrap">
                        {t.loan_amount ? formatExactMoney(t.loan_amount, 'TWD') : ''}
                        {t.collateral_haircut ? `折數 ${formatExactNumber(t.collateral_haircut * 100)}%` : ''}
                        {!t.loan_amount && !t.collateral_haircut ? '—' : ''}
                      </td>
                      <td className="px-3 py-3 text-right whitespace-nowrap">
                        {!isViewer ? (
                          <>
                            <button
                              onClick={() => {
                                setEditingTx(t)
                                setFormOpen(true)
                              }}
                              className="p-1.5 rounded-lg text-slate-400 hover:text-blue-500 hover:bg-blue-500/10 transition"
                              title="編輯"
                            >
                              <Edit2 className="h-3.5 w-3.5" />
                            </button>
                            <button
                              onClick={() =>
                                setConfirmState({
                                  title: '刪除交易紀錄',
                                  message: `確定要刪除 ${t.trade_date} ${t.symbol}${t.name && t.name !== t.symbol ? ` ${t.name}` : ''} 的交易紀錄嗎？`,
                                  confirmLabel: '刪除',
                                  onConfirm: () => deleteTxMut.mutate(t.id),
                                })
                              }
                              className="p-1.5 rounded-lg text-slate-400 hover:text-red-500 hover:bg-red-500/10 ml-1 transition"
                              title="刪除"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          </>
                        ) : (
                          <span className="text-[11px] text-slate-400">唯讀</span>
                        )}
                      </td>
                    </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>

            {/* Mobile Version A: High-Density 3-Column Brokerage Ledger */}
            <div className="md:hidden -mx-3 sm:-mx-4 border-y border-slate-200 dark:border-slate-800 bg-white dark:bg-[#131C31]">
              <div className="grid grid-cols-[1.35fr_0.95fr_0.9fr] items-center px-3 py-1.5 bg-slate-100/90 dark:bg-slate-800/70 border-b border-slate-200 dark:border-slate-800 text-[10px] font-semibold text-slate-500 dark:text-slate-400">
                <span>日期 / 標的 ({filteredTransactions.length})</span>
                <span className="text-right">單價 × 股數</span>
                <span className="text-right">券商 / 費稅</span>
              </div>
              {filteredTransactions.map((t) => {
                const isSelected = bulkMode && selectedIds.has(t.id)
                const isExpanded = expandedTxId === t.id
                const priceLabel =
                  t.tx_type === 'CAPITAL_REDUCTION'
                    ? t.price > 0
                      ? `退 ${formatExactMoney(t.price, t.currency)}`
                      : '虧損減資'
                    : t.tx_type === 'MERGER_SWAP'
                      ? t.price > 0
                        ? `另收 ${formatExactMoney(t.price, t.currency)}`
                        : '純換股'
                      : t.price > 0
                        ? formatExactMoney(t.price, t.currency)
                        : '—'
                const qtyLabel =
                  t.tx_type === 'CAPITAL_REDUCTION'
                    ? `-${formatExactNumber(t.quantity)}`
                    : formatExactNumber(t.quantity)
                return (
                  <div
                    key={t.id}
                    className={`border-b border-slate-200/80 dark:border-slate-800 last:border-b-0 transition-colors ${
                      isSelected ? 'bg-blue-500/[0.08] dark:bg-blue-500/[0.14]' : ''
                    }`}
                  >
                    <div
                      role="button"
                      tabIndex={0}
                      onClick={(e) => {
                        const target = e.target as HTMLElement
                        if (target.closest('button') || target.closest('input')) return
                        if (bulkMode) {
                          toggleRowSelection(t.id)
                        } else {
                          setExpandedTxId(isExpanded ? null : t.id)
                        }
                      }}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault()
                          if (bulkMode) toggleRowSelection(t.id)
                          else setExpandedTxId(isExpanded ? null : t.id)
                        }
                      }}
                      className="grid grid-cols-[1.35fr_0.95fr_0.9fr] items-center gap-1 px-3 py-2.5 active:bg-slate-100/70 dark:active:bg-slate-800/60 cursor-pointer"
                    >
                      <div className="flex items-start gap-2 min-w-0">
                        {bulkMode && (
                          <input
                            type="checkbox"
                            checked={isSelected}
                            onChange={() => toggleRowSelection(t.id)}
                            aria-label={`選取 ${t.trade_date} ${t.symbol}`}
                            className="mt-0.5 h-4 w-4 rounded border-slate-300 dark:border-slate-600 text-blue-600 cursor-pointer shrink-0"
                          />
                        )}
                        <div className="min-w-0">
                          <div className="flex items-center gap-1">
                            <span
                              className={`shrink-0 rounded px-1.5 py-0.5 text-[9.5px] font-bold leading-none ${
                                t.tx_type.includes('BUY')
                                  ? 'bg-red-500/12 text-red-600 dark:text-red-400'
                                  : t.tx_type.includes('SELL')
                                    ? 'bg-emerald-500/12 text-emerald-600 dark:text-emerald-400'
                                    : t.tx_type === 'CAPITAL_REDUCTION' || t.tx_type === 'MERGER_SWAP'
                                      ? 'bg-amber-500/15 text-amber-600 dark:text-amber-400'
                                      : 'bg-indigo-500/12 text-indigo-600 dark:text-indigo-400'
                              }`}
                            >
                              {TX_TYPE_LABELS[t.tx_type] || t.tx_type}
                            </span>
                            <span className="font-bold text-[12.5px] truncate">
                              {t.tx_type === 'MERGER_SWAP' && t.target_symbol
                                ? `${t.symbol}→${t.target_symbol}`
                                : t.symbol}
                            </span>
                          </div>
                          <div className="mt-0.5 text-[10px] text-slate-500 dark:text-slate-400 truncate tabular-nums">
                            {t.trade_date.slice(5)}
                            {t.name && t.name.toUpperCase() !== t.symbol.toUpperCase()
                              ? ` · ${t.name}`
                              : ''}
                          </div>
                        </div>
                      </div>

                      <div className="text-right tabular-nums min-w-0">
                        <div className="text-[12px] font-bold truncate">{priceLabel}</div>
                        <div className="text-[10.5px] text-slate-500 dark:text-slate-400 truncate">
                          {qtyLabel} 股
                        </div>
                      </div>

                      <div className="text-right tabular-nums min-w-0">
                        <div className="text-[11px] font-semibold truncate text-slate-700 dark:text-slate-200">
                          {t.account_name || '—'}
                        </div>
                        <div className="text-[10px] text-slate-400 truncate">
                          {t.fee > 0 ? `費 ${formatExactMoney(t.fee, t.currency)}` : '無費'}
                          {t.tax > 0 ? ` · 稅` : ''}
                        </div>
                      </div>
                    </div>

                    {isExpanded && !bulkMode && (
                      <div className="px-3 py-2.5 bg-slate-50 dark:bg-slate-900/70 border-t border-dashed border-slate-200 dark:border-slate-800 space-y-2 text-[11px] tabular-nums">
                        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-slate-500 dark:text-slate-400">
                          <span>日期 {t.trade_date}</span>
                          {t.fee > 0 && <span>手續費 {formatExactMoney(t.fee, t.currency)}</span>}
                          {t.tax > 0 && <span>證交稅 {formatExactMoney(t.tax, t.currency)}</span>}
                          {t.currency === 'USD' && <span>匯率 {formatExactNumber(t.fx_rate)}</span>}
                          {t.loan_amount ? <span>借款 {formatExactMoney(t.loan_amount, 'TWD')}</span> : null}
                          {t.collateral_haircut ? (
                            <span>折數 {formatExactNumber(t.collateral_haircut * 100)}%</span>
                          ) : null}
                        </div>
                        {!isViewer && (
                          <div className="flex items-center justify-end gap-2 pt-1 border-t border-slate-200/70 dark:border-slate-800">
                            <button
                              type="button"
                              onClick={() => {
                                setEditingTx(t)
                                setFormOpen(true)
                              }}
                              className="inline-flex items-center gap-1 rounded-lg border border-blue-500/30 bg-blue-500/10 px-2.5 py-1 text-xs font-semibold text-blue-600 dark:text-blue-400"
                            >
                              <Edit2 className="h-3.5 w-3.5" />
                              編輯
                            </button>
                            <button
                              type="button"
                              onClick={() =>
                                setConfirmState({
                                  title: '刪除交易紀錄',
                                  message: `確定要刪除 ${t.trade_date} ${t.symbol}${t.name && t.name !== t.symbol ? ` ${t.name}` : ''} 的交易紀錄嗎？`,
                                  confirmLabel: '刪除',
                                  onConfirm: () => deleteTxMut.mutate(t.id),
                                })
                              }
                              className="inline-flex items-center gap-1 rounded-lg border border-red-500/30 bg-red-500/10 px-2.5 py-1 text-xs font-semibold text-red-600 dark:text-red-400"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                              刪除
                            </button>
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                )
              })}
            </div>
          </>
        )
      ) : divLoading ? (
        <div className="card p-8 text-center text-sm text-slate-400">載入中...</div>
      ) : filteredDividends.length === 0 ? (
        <div className="card p-12 text-center text-sm text-slate-400">
          {dividends.length === 0
            ? '尚無股利紀錄，新增或匯入交易後系統會依持股期間同步除息配息紀錄。'
            : '找不到符合搜尋條件的股利紀錄'}
        </div>
      ) : (
        <>
          {/* Desktop Dividends Table */}
          <div className="hidden md:block overflow-x-auto card">
            <table className="w-full text-xs sm:text-sm">
              <thead className="bg-slate-50 dark:bg-slate-800/80 text-xs text-slate-500 dark:text-slate-400 border-b border-slate-200 dark:border-slate-800">
                <tr>
                  <th className="px-4 py-3 text-left font-medium">除息 / 發放日</th>
                  <th className="px-4 py-3 text-left font-medium">類型</th>
                  <th className="px-4 py-3 text-left font-medium">標的</th>
                  <th className="px-4 py-3 text-right font-medium">稅前 / 預扣稅</th>
                  <th className="px-4 py-3 text-right font-medium">實領台幣 / 配股</th>
                  <th className="px-4 py-3 text-left font-medium">說明</th>
                  <th className="px-4 py-3 text-right font-medium">操作</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200/70 dark:divide-slate-800 tabular-nums">
                {filteredDividends.map((d) => (
                  <tr key={d.id} className="hover:bg-slate-50 dark:hover:bg-slate-800/40 transition-colors">
                    <td className="px-4 py-3 whitespace-nowrap">{d.pay_date}</td>
                    <td className="px-4 py-3 whitespace-nowrap">
                      <span className="rounded-md bg-amber-500/15 text-amber-600 dark:text-amber-400 px-2 py-0.5 text-xs font-semibold">
                        {d.dividend_type === 'CASH' ? '現金股利' : '股票股利'}
                      </span>
                    </td>
                    <td className="px-4 py-3 font-semibold whitespace-nowrap">
                      {d.symbol}{' '}
                      {d.name && d.name !== d.symbol && (
                        <span className="text-xs font-normal text-slate-500">{d.name}</span>
                      )}
                    </td>
                    <td className="px-4 py-3 text-right text-slate-500 whitespace-nowrap">
                      {d.dividend_type === 'CASH'
                        ? `${formatExactMoney(d.gross_amount, d.currency)} / ${formatExactMoney(d.tax_amount, d.currency)}`
                        : '—'}
                    </td>
                    <td className={`px-4 py-3 text-right font-semibold whitespace-nowrap ${pnlText(1)}`}>
                      {d.dividend_type === 'CASH'
                        ? formatExactMoney(Math.floor(d.net_amount_twd + 1e-9), 'TWD', 0)
                        : `+${formatExactNumber(d.stock_shares)} 股`}
                    </td>
                    <td className="px-4 py-3 text-xs text-slate-500 max-w-xs truncate">
                      {cleanDividendNote(d.note)}
                    </td>
                    <td className="px-4 py-3 text-right">
                      {!isViewer ? (
                        <button
                          onClick={() =>
                            setConfirmState({
                              title: '刪除股利紀錄',
                              message: `確定要刪除 ${d.pay_date} ${d.symbol} 的股利紀錄嗎？`,
                              confirmLabel: '刪除',
                              onConfirm: () => deleteDivMut.mutate(d.id),
                            })
                          }
                          className="p-1.5 rounded-lg text-slate-400 hover:text-red-500 hover:bg-red-500/10 transition"
                          title="刪除"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      ) : (
                        <span className="text-[11px] text-slate-400">唯讀</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {/* Mobile Dividends Card List */}
          <div className="md:hidden space-y-2.5">
            {filteredDividends.map((d) => (
              <div key={d.id} className="card p-3.5">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="rounded-md bg-amber-500/15 text-amber-600 dark:text-amber-400 px-2 py-0.5 text-[11px] font-semibold">
                        {d.dividend_type === 'CASH' ? '現金股利' : '股票股利'}
                      </span>
                      <span className="font-bold text-sm">{d.symbol}</span>
                      {d.name && d.name !== d.symbol && (
                        <span className="text-xs text-slate-500 dark:text-slate-400 truncate">{d.name}</span>
                      )}
                    </div>
                    <div className="mt-1 text-[11px] text-slate-500 dark:text-slate-400 tabular-nums">
                      {d.pay_date}
                    </div>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    <div className={`text-right font-bold text-sm tabular-nums ${pnlText(1)}`}>
                      {d.dividend_type === 'CASH'
                        ? formatExactMoney(Math.floor(d.net_amount_twd + 1e-9), 'TWD', 0)
                        : `+${formatExactNumber(d.stock_shares)} 股`}
                    </div>
                    {!isViewer && (
                      <button
                        type="button"
                        onClick={() =>
                          setConfirmState({
                            title: '刪除股利紀錄',
                            message: `確定要刪除 ${d.pay_date} ${d.symbol} 的股利紀錄嗎？`,
                            confirmLabel: '刪除',
                            onConfirm: () => deleteDivMut.mutate(d.id),
                          })
                        }
                        className="p-2 rounded-lg text-slate-400 hover:text-red-500 hover:bg-red-500/10 active:scale-95 transition"
                        title="刪除"
                      >
                        <Trash2 className="h-4 w-4" />
                      </button>
                    )}
                  </div>
                </div>
                {(d.dividend_type === 'CASH' || cleanDividendNote(d.note)) && (
                  <div className="mt-2 pt-2 border-t border-slate-100 dark:border-slate-800 flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-500 dark:text-slate-400 tabular-nums">
                    {d.dividend_type === 'CASH' && (
                      <span>
                        稅前 {formatExactMoney(d.gross_amount, d.currency)} · 扣稅{' '}
                        {formatExactMoney(d.tax_amount, d.currency)}
                      </span>
                    )}
                    {cleanDividendNote(d.note) && (
                      <span className="truncate max-w-full">{cleanDividendNote(d.note)}</span>
                    )}
                  </div>
                )}
              </div>
            ))}
          </div>
        </>
      )}

      {/* Friendly Confirmation Dialog */}
      {confirmState && (
        <ModalPortal>
          <div
            className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm p-4"
            onMouseDown={(e) => {
              if (e.target === e.currentTarget) setConfirmState(null)
            }}
          >
          <div className="w-full max-w-sm rounded-2xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#131C31] p-5 shadow-2xl space-y-4">
            <div className="flex items-start gap-3">
              <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-red-500/10 text-red-500">
                <AlertTriangle className="h-5 w-5" />
              </div>
              <div>
                <h3 className="text-sm font-bold">{confirmState.title}</h3>
                <p className="mt-1 text-xs text-slate-500 dark:text-slate-400 leading-relaxed">
                  {confirmState.message}
                </p>
              </div>
            </div>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setConfirmState(null)}
                className="rounded-xl border border-slate-300 dark:border-slate-700 px-3.5 py-1.5 text-xs font-medium hover:bg-slate-50 dark:hover:bg-slate-800"
              >
                取消
              </button>
              <button
                type="button"
                onClick={() => {
                  const fn = confirmState.onConfirm
                  setConfirmState(null)
                  fn()
                }}
                className="rounded-xl bg-red-600 hover:bg-red-700 px-4 py-1.5 text-xs font-semibold text-white"
              >
                {confirmState.confirmLabel}
              </button>
            </div>
          </div>
          </div>
        </ModalPortal>
      )}

      <TransactionFormModal
        open={formOpen}
        accounts={accounts}
        defaultAccount={defaultAccount}
        initialTx={editingTx}
        recentStocks={recentStocks}
        onClose={() => {
          setFormOpen(false)
          setEditingTx(null)
        }}
        onSubmitTransaction={handleSubmitTx}
      />

      <ImportWizardModal
        open={importOpen}
        accounts={accounts}
        onClose={() => setImportOpen(false)}
        onImported={invalidateAll}
      />

      <BulkEditTransactionsModal
        open={bulkEditOpen}
        selectedTransactions={selectedTransactions}
        accounts={accounts}
        onClose={() => setBulkEditOpen(false)}
        onSubmitBulk={handleBulkSubmit}
      />
    </div>
  )
}
