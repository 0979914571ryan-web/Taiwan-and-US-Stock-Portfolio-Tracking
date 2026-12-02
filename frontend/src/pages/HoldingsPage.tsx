import React, { useMemo, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { ArrowUpDown, ChevronRight, Lock, Search, Shield } from 'lucide-react'
import { api } from '../api/client'
import { LotBreakdownModal } from '../components/LotBreakdownModal'
import { type StockSuggestion, TransactionFormModal } from '../components/TransactionFormModal'
import { usePreferences } from '../context/PreferencesContext'
import type { HoldingItem, TransactionPayload, TxType } from '../types/api'
import { formatMoney, formatNumber, formatPct } from '../utils/format'
import { refreshAllPortfolioData } from '../utils/refreshAll'

type SortKey = 'mv_desc' | 'pnl_desc' | 'ret_desc' | 'day_desc'

export const HoldingsPage: React.FC = () => {
  const queryClient = useQueryClient()
  const { pnlText, pnlBadge, formatVal, maskText, displayCurrency, refetchIntervalMs } =
    usePreferences()
  const [marketFilter, setMarketFilter] = useState<string>('ALL')
  const [posFilter, setPosFilter] = useState<string>('ALL')
  const [sortBy, setSortBy] = useState<SortKey>('mv_desc')
  const [search, setSearch] = useState('')
  const [selectedHoldingKey, setSelectedHoldingKey] = useState<string | null>(null)

  const [quickModal, setQuickModal] = useState<{
    open: boolean
    prefill?: Partial<TransactionPayload>
  }>({ open: false })

  const { data: summary, isLoading, error } = useQuery({
    queryKey: ['portfolio-summary'],
    queryFn: () => api.getSummary(false),
    staleTime: 30 * 1000,
    refetchInterval: refetchIntervalMs,
    refetchOnWindowFocus: true,
  })

  const selectedHolding = useMemo(() => {
    if (!selectedHoldingKey || !summary?.holdings) return null
    return (
      summary.holdings.find(
        (h) => `${h.account_id}-${h.symbol}-${h.position_type}` === selectedHoldingKey
      ) || null
    )
  }, [summary, selectedHoldingKey])

  const { data: defaultAccount } = useQuery({
    queryKey: ['default-account'],
    queryFn: () => api.getDefaultAccount(),
  })

  const { data: accounts = [] } = useQuery({
    queryKey: ['accounts'],
    queryFn: () => api.listAccounts(),
  })

  const recentStocks: StockSuggestion[] = useMemo(() => {
    const seen = new Set<string>()
    const list: StockSuggestion[] = []
    for (const h of summary?.holdings || []) {
      const sym = h.symbol.toUpperCase()
      if (seen.has(sym)) continue
      seen.add(sym)
      list.push({ symbol: sym, name: h.name || sym, market: h.market })
    }
    return list
  }, [summary])

  const filtered = useMemo(() => {
    const list = (summary?.holdings || []).filter((h) => {
      if (marketFilter !== 'ALL' && h.market !== marketFilter) return false
      if (posFilter !== 'ALL' && h.position_type !== posFilter) return false
      if (search.trim()) {
        const q = search.trim().toLowerCase()
        if (!h.symbol.toLowerCase().includes(q) && !h.name.toLowerCase().includes(q)) return false
      }
      return true
    })
    return [...list].sort((a, b) => {
      if (sortBy === 'pnl_desc') return b.unrealized_pnl_twd - a.unrealized_pnl_twd
      if (sortBy === 'ret_desc') return b.unrealized_return_pct - a.unrealized_return_pct
      if (sortBy === 'day_desc') return b.day_change_pct - a.day_change_pct
      return b.market_value_twd - a.market_value_twd
    })
  }, [summary, marketFilter, posFilter, search, sortBy])

  const handleQuickAction = (action: TxType, h: HoldingItem) => {
    setSelectedHoldingKey(null)
    const isTrade = action === 'BUY' || action === 'SELL' || action === 'MARGIN_BUY' || action === 'MARGIN_SELL'
    setQuickModal({
      open: true,
      prefill: {
        account_id: h.account_id,
        tx_type: action,
        market: h.market,
        symbol: h.symbol,
        name: h.name,
        price: isTrade && h.current_price > 0 ? Number(h.current_price.toFixed(2)) : undefined,
        quantity:
          action === 'COLLATERAL_SET'
            ? h.available_qty
            : action === 'COLLATERAL_RELEASE'
              ? h.collateral_locked_qty
              : action === 'SELL' || action === 'MARGIN_SELL'
                ? h.available_qty
                : undefined,
        collateral_haircut: action === 'COLLATERAL_SET' ? 0.7 : undefined,
      },
    })
  }

  const handleSubmitTx = async (payload: TransactionPayload) => {
    await api.createTransaction(payload)
    void refreshAllPortfolioData(queryClient)
  }

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="page-title">持股明細</h1>
          <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
            點擊任一持股可展開底層 FIFO 買進批次，快速加碼、賣出、設定或解除現股抵繳
          </p>
        </div>
      </div>

      {/* Filters & Sort */}
      <div className="card p-4 flex flex-wrap gap-3">
        <div className="relative flex-1 min-w-[180px]">
          <Search className="h-4 w-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="搜尋代號或名稱..."
            className="w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 pl-9 pr-3 py-2 text-sm"
          />
        </div>
        <select
          value={marketFilter}
          onChange={(e) => setMarketFilter(e.target.value)}
          className="rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 px-3 py-2 text-sm text-slate-900 dark:text-slate-100"
        >
          <option className="bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100" value="ALL">台美股全部</option>
          <option className="bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100" value="TW">台股 (TW)</option>
          <option className="bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100" value="US">美股 (US)</option>
        </select>
        <select
          value={posFilter}
          onChange={(e) => setPosFilter(e.target.value)}
          className="rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 px-3 py-2 text-sm text-slate-900 dark:text-slate-100"
        >
          <option className="bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100" value="ALL">全部部位</option>
          <option className="bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100" value="CASH">現股</option>
          <option className="bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100" value="MARGIN">融資</option>
        </select>
        <div className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 px-3 py-2 text-sm">
          <ArrowUpDown className="h-3.5 w-3.5 text-slate-400 shrink-0" />
          <select
            value={sortBy}
            onChange={(e) => setSortBy(e.target.value as SortKey)}
            className="bg-transparent text-sm text-slate-900 dark:text-slate-100 focus:outline-none"
          >
            <option className="bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100" value="mv_desc">依市值高→低</option>
            <option className="bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100" value="pnl_desc">依損益高→低</option>
            <option className="bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100" value="ret_desc">依報酬率高→低</option>
            <option className="bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100" value="day_desc">依今日漲跌高→低</option>
          </select>
        </div>
      </div>

      {isLoading ? (
        <div className="h-64 rounded-2xl bg-slate-200 dark:bg-slate-800 animate-pulse" />
      ) : error ? (
        <div className="rounded-2xl border border-red-500/30 bg-red-500/10 p-6 text-sm text-red-500">
          載入持股明細失敗：{error instanceof Error ? error.message : '未知錯誤'}
        </div>
      ) : filtered.length === 0 ? (
        <div className="card p-12 text-center text-sm text-slate-400">
          目前無符合條件的持股部位
        </div>
      ) : (
        <>
          {/* Desktop Table */}
          <div className="hidden lg:block overflow-x-auto card">
            <table className="w-full text-sm">
              <thead className="bg-slate-50 dark:bg-slate-800/80 text-xs text-slate-500 dark:text-slate-400 border-b border-slate-200 dark:border-slate-800">
                <tr>
                  <th className="px-4 py-3 text-left font-medium">標的</th>
                  <th className="px-4 py-3 text-left font-medium">部位與擔保狀態</th>
                  <th className="px-4 py-3 text-right font-medium">總股數 / 可用</th>
                  <th className="px-4 py-3 text-right font-medium" title="不含買進手續費">
                    FIFO 均價 ({displayCurrency})
                  </th>
                  <th className="px-4 py-3 text-right font-medium">現價 (原幣)</th>
                  <th className="px-4 py-3 text-right font-medium">即時市值 ({displayCurrency})</th>
                  <th className="px-4 py-3 text-right font-medium">未實現損益</th>
                  <th className="px-4 py-3 text-right font-medium">融資/質押利息</th>
                  <th className="px-4 py-3 text-right font-medium">權重</th>
                  <th className="px-3 py-3" />
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200/80 dark:divide-slate-800 tabular-nums">
                {filtered.map((h) => (
                  <tr
                    key={`${h.account_id}-${h.symbol}-${h.position_type}`}
                    onClick={() => setSelectedHoldingKey(`${h.account_id}-${h.symbol}-${h.position_type}`)}
                    className="hover:bg-slate-50 dark:hover:bg-slate-800/50 cursor-pointer transition"
                  >
                    <td className="px-4 py-3.5">
                      <div className="flex items-center gap-2">
                        <span className="font-bold">{h.symbol}</span>
                        <span className="text-xs text-slate-500 dark:text-slate-400 truncate max-w-[120px]">
                          {h.name !== h.symbol ? h.name : ''}
                        </span>
                      </div>
                      <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">
                        {h.market === 'TW' ? '台股' : '美股'}
                      </div>
                    </td>
                    <td className="px-4 py-3.5">
                      <div className="flex flex-wrap gap-1.5">
                        <span
                          className={`rounded-md px-2 py-0.5 text-[11px] font-semibold ${
                            h.position_type === 'MARGIN'
                              ? 'bg-amber-500/15 text-amber-600 dark:text-amber-400'
                              : 'bg-blue-500/15 text-blue-600 dark:text-blue-400'
                          }`}
                        >
                          {h.position_type === 'MARGIN' ? '融資' : '現股'}
                        </span>
                        {h.collateral_locked_qty > 0 && (
                          <span className="inline-flex items-center gap-1 rounded-md bg-indigo-500/15 text-indigo-600 dark:text-indigo-400 px-2 py-0.5 text-[11px] font-semibold">
                            <Lock className="h-3 w-3" />
                            抵繳鎖定 {formatNumber(h.collateral_locked_qty, 0)} 股 ({(h.collateral_haircut * 100).toFixed(0)}%)
                          </span>
                        )}
                        {h.pledge_locked_qty > 0 && (
                          <span className="inline-flex items-center gap-1 rounded-md bg-purple-500/15 text-purple-600 dark:text-purple-400 px-2 py-0.5 text-[11px] font-semibold">
                            <Shield className="h-3 w-3" />
                            質押鎖定 {formatNumber(h.pledge_locked_qty, 0)} 股
                          </span>
                        )}
                      </div>
                    </td>
                    <td className="px-4 py-3.5 text-right">
                      <div className="font-medium">{formatNumber(h.quantity, 4)}</div>
                      {(h.collateral_locked_qty > 0 || h.pledge_locked_qty > 0) && (
                        <div className="text-[11px] text-slate-500">可用 {formatNumber(h.available_qty, 4)}</div>
                      )}
                    </td>
                    <td className="px-4 py-3.5 text-right">
                      <div>{formatVal(h.avg_cost_twd, summary?.usd_twd_rate, false, 4, true)}</div>
                      {h.currency !== displayCurrency && (
                        <div className="text-[11px] text-slate-400">
                          {maskText(formatMoney(h.avg_cost_orig, h.currency, 4, true))}
                        </div>
                      )}
                    </td>
                    <td className="px-4 py-3.5 text-right">
                      <div>{formatMoney(h.current_price, h.currency, 2)}</div>
                      <div className={`text-[11px] ${pnlText(h.day_change_pct)}`}>
                        {formatPct(h.day_change_pct)}
                      </div>
                    </td>
                    <td className="px-4 py-3.5 text-right font-semibold">
                      {formatVal(h.market_value_twd, summary?.usd_twd_rate)}
                    </td>
                    <td className="px-4 py-3.5 text-right">
                      <div className={`font-semibold ${pnlText(h.unrealized_pnl_twd)}`}>
                        {formatVal(h.unrealized_pnl_twd, summary?.usd_twd_rate, true)}
                      </div>
                      <div className={`text-[11px] ${pnlText(h.unrealized_return_pct)}`}>
                        {formatPct(h.unrealized_return_pct)}
                      </div>
                    </td>
                    <td className="px-4 py-3.5 text-right text-amber-500">
                      {h.accrued_interest_twd > 0 ? formatVal(h.accrued_interest_twd, summary?.usd_twd_rate) : '—'}
                    </td>
                    <td className="px-4 py-3.5 text-right text-slate-500">{h.weight_pct.toFixed(1)}%</td>
                    <td className="px-3 py-3.5 text-slate-400">
                      <ChevronRight className="h-4 w-4" />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {/* Mobile Card List */}
          <div className="lg:hidden space-y-3">
            {filtered.map((h) => (
              <div
                key={`${h.account_id}-${h.symbol}-${h.position_type}`}
                onClick={() => setSelectedHoldingKey(`${h.account_id}-${h.symbol}-${h.position_type}`)}
                className="card p-4 shadow-sm active:scale-[0.99] transition cursor-pointer"
              >
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <div className="flex items-center gap-2">
                      <span className="font-bold text-base">{h.symbol}</span>
                      <span className="text-xs text-slate-500 dark:text-slate-400">
                        {h.name !== h.symbol ? h.name : ''}
                      </span>
                      <span
                        className={`rounded px-1.5 py-0.5 text-[10px] font-semibold ${
                          h.position_type === 'MARGIN'
                            ? 'bg-amber-500/15 text-amber-600 dark:text-amber-400'
                            : 'bg-blue-500/15 text-blue-600 dark:text-blue-400'
                        }`}
                      >
                        {h.position_type === 'MARGIN' ? '融資' : '現股'}
                      </span>
                    </div>
                    <div className="text-xs text-slate-500 mt-0.5">{h.market === 'TW' ? '台股' : '美股'}</div>
                  </div>
                  <div className="text-right tabular-nums">
                    <div className="font-bold">{formatVal(h.market_value_twd, summary?.usd_twd_rate)}</div>
                    <span className={`inline-block mt-0.5 rounded px-1.5 py-0.5 text-[11px] font-semibold ${pnlBadge(h.unrealized_pnl_twd)}`}>
                      {formatVal(h.unrealized_pnl_twd, summary?.usd_twd_rate, true)} ({formatPct(h.unrealized_return_pct)})
                    </span>
                  </div>
                </div>

                {(h.collateral_locked_qty > 0 || h.pledge_locked_qty > 0) && (
                  <div className="mt-2.5 flex flex-wrap gap-1.5">
                    {h.collateral_locked_qty > 0 && (
                      <span className="inline-flex items-center gap-1 rounded-md bg-indigo-500/15 text-indigo-500 px-2 py-0.5 text-[11px] font-semibold">
                        <Lock className="h-3 w-3" />
                        抵繳鎖定 {formatNumber(h.collateral_locked_qty, 0)} 股 ({(h.collateral_haircut * 100).toFixed(0)}%)
                      </span>
                    )}
                    {h.pledge_locked_qty > 0 && (
                      <span className="inline-flex items-center gap-1 rounded-md bg-purple-500/15 text-purple-500 px-2 py-0.5 text-[11px] font-semibold">
                        <Shield className="h-3 w-3" />
                        質押鎖定 {formatNumber(h.pledge_locked_qty, 0)} 股
                      </span>
                    )}
                  </div>
                )}

                <div className="mt-3 pt-2.5 border-t border-slate-100 dark:border-slate-800 grid grid-cols-3 gap-2 text-xs tabular-nums">
                  <div>
                    <div className="text-slate-400 text-[11px]">股數</div>
                    <div className="font-medium">{formatNumber(h.quantity, 4)}</div>
                  </div>
                  <div>
                    <div className="text-slate-400 text-[11px]">現價 / 均價({displayCurrency})</div>
                    <div className="font-medium">
                      {formatMoney(h.current_price, h.currency, 2)} /{' '}
                      {formatVal(h.avg_cost_twd, summary?.usd_twd_rate, false, 4, true)}
                    </div>
                  </div>
                  <div className="text-right">
                    <div className="text-slate-400 text-[11px]">權重 / 利息</div>
                    <div className="font-medium">
                      {h.weight_pct.toFixed(1)}%
                      {h.accrued_interest_twd > 0
                        ? ` · ${formatVal(h.accrued_interest_twd, summary?.usd_twd_rate)}`
                        : ''}
                    </div>
                  </div>
                </div>
              </div>
            ))}
          </div>
        </>
      )}

      <LotBreakdownModal
        holding={selectedHolding}
        usdTwdRate={summary?.usd_twd_rate}
        onClose={() => setSelectedHoldingKey(null)}
        onQuickAction={handleQuickAction}
      />

      <TransactionFormModal
        open={quickModal.open}
        accounts={accounts}
        defaultAccount={defaultAccount}
        prefill={quickModal.prefill}
        recentStocks={recentStocks}
        onClose={() => setQuickModal({ ...quickModal, open: false })}
        onSubmitTransaction={handleSubmitTx}
      />
    </div>
  )
}
