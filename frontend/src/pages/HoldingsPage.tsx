import React, { useMemo, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { ArrowUpDown, ChevronRight, Lock, Search, Shield } from 'lucide-react'
import { api } from '../api/client'
import { LotBreakdownModal } from '../components/LotBreakdownModal'
import { usePreferences } from '../context/PreferencesContext'
import type { HoldingItem } from '../types/api'
import { formatMoney, formatNumber, formatPct, formatSignedMoney } from '../utils/format'
import {
  formatCompactCurrency,
  getNativeUnrealizedPnl,
  getNativeUnrealizedReturn,
  sortHoldingsByMarketSession,
  useActiveMarketSession,
} from '../utils/marketHours'

type SortKey = 'mv_desc' | 'pnl_desc' | 'ret_desc' | 'day_desc'

export const HoldingsPage: React.FC = () => {
  const { pnlText, formatVal, displayCurrency, refetchIntervalMs } =
    usePreferences()
  const activeSession = useActiveMarketSession()
  const [marketFilter, setMarketFilter] = useState<string>('ALL')
  const [posFilter, setPosFilter] = useState<string>('ALL')
  const [sortBy, setSortBy] = useState<SortKey>('mv_desc')
  const [search, setSearch] = useState('')
  const [selectedHoldingKey, setSelectedHoldingKey] = useState<string | null>(null)
  const nativeCurrency = displayCurrency === 'NATIVE'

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
    const sorted = [...list].sort((a, b) => {
      if (sortBy === 'pnl_desc') return b.unrealized_pnl_twd - a.unrealized_pnl_twd
      if (sortBy === 'ret_desc') return b.unrealized_return_pct - a.unrealized_return_pct
      if (sortBy === 'day_desc') return b.day_change_pct - a.day_change_pct
      return b.market_value_twd - a.market_value_twd
    })
    return marketFilter === 'ALL' && sortBy === 'mv_desc'
      ? sortHoldingsByMarketSession(sorted, activeSession)
      : sorted
  }, [summary, marketFilter, posFilter, search, sortBy, activeSession])

  const hasPinnedInFiltered = useMemo(
    () => activeSession !== 'NONE' && filtered.some((h) => h.market === activeSession),
    [filtered, activeSession]
  )

  return (
    <div className="space-y-4 lg:space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <div className="flex items-center gap-2">
            <h1 className="page-title">持股明細</h1>
            {marketFilter === 'ALL' && sortBy === 'mv_desc' && hasPinnedInFiltered && (
              <span
                className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-bold ${
                  activeSession === 'TW'
                    ? 'bg-red-500/15 text-red-600 dark:text-red-400'
                    : 'bg-indigo-500/15 text-indigo-600 dark:text-indigo-300'
                }`}
              >
                <span
                  className={`h-1.5 w-1.5 rounded-full animate-pulse ${
                    activeSession === 'TW' ? 'bg-red-500' : 'bg-indigo-500'
                  }`}
                />
                {activeSession === 'TW' ? '台股盤中置頂' : '美股盤中置頂'}
              </span>
            )}
          </div>
          <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
            點擊任一持股可展開底層 FIFO 買進批次明細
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
                    {nativeCurrency ? '均價' : `均價 (${displayCurrency})`}
                  </th>
                  <th className="px-4 py-3 text-right font-medium">現價 (原幣)</th>
                  <th className="px-4 py-3 text-right font-medium">
                    即時市值 ({nativeCurrency ? '原幣' : displayCurrency})
                  </th>
                  <th className="px-4 py-3 text-right font-medium">未實現損益（淨利潤）</th>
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
                    className={`cursor-pointer transition border-l-4 ${
                      h.market === 'US'
                        ? 'border-l-indigo-500 dark:border-l-indigo-400 bg-indigo-50/95 dark:bg-indigo-500/[0.14] hover:bg-indigo-100/80 dark:hover:bg-indigo-500/[0.22]'
                        : 'border-l-transparent hover:bg-slate-50 dark:hover:bg-slate-800/50'
                    }`}
                  >
                    <td className="px-4 py-3.5">
                      <div className="flex items-center gap-2">
                        <span
                          className={`font-bold ${
                            h.market === 'US' ? 'text-indigo-700 dark:text-indigo-300' : ''
                          }`}
                        >
                          {h.symbol}
                        </span>
                        <span className="text-xs text-slate-500 dark:text-slate-400 truncate max-w-[120px]">
                          {h.name !== h.symbol ? h.name : ''}
                        </span>
                      </div>
                      <div className="mt-1">
                        <span
                          className={`inline-flex rounded-full px-2 py-0.5 text-[10px] font-semibold ${
                            h.market === 'US'
                              ? 'bg-indigo-600 text-white dark:bg-indigo-500 dark:text-white shadow-sm shadow-indigo-500/25'
                              : 'bg-slate-100 text-slate-500 dark:bg-slate-800 dark:text-slate-400'
                          }`}
                        >
                          {h.market === 'TW' ? '台股 · TWD' : '美股 · USD'}
                        </span>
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
                      <div>
                        {nativeCurrency
                          ? formatMoney(h.avg_cost_orig, h.currency, 4, true)
                          : formatVal(h.avg_cost_twd, summary?.usd_twd_rate, false, 4, true)}
                      </div>
                      {!nativeCurrency && h.currency !== displayCurrency && (
                        <div className="text-[11px] text-slate-400">
                          {formatMoney(h.avg_cost_orig, h.currency, 4, true)}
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
                      {nativeCurrency
                        ? formatMoney(h.market_value_orig, h.currency, 2)
                        : formatVal(h.market_value_twd, summary?.usd_twd_rate)}
                    </td>
                    <td className="px-4 py-3.5 text-right">
                      <div
                        className={`font-semibold ${pnlText(
                          nativeCurrency ? getNativeUnrealizedPnl(h) : h.unrealized_pnl_twd
                        )}`}
                      >
                        {nativeCurrency
                          ? formatSignedMoney(getNativeUnrealizedPnl(h), h.currency)
                          : formatVal(h.unrealized_pnl_twd, summary?.usd_twd_rate, true)}
                      </div>
                      <div
                        className={`text-[11px] ${pnlText(
                          nativeCurrency
                            ? getNativeUnrealizedReturn(h, getNativeUnrealizedPnl(h))
                            : h.unrealized_return_pct
                        )}`}
                      >
                        {formatPct(
                          nativeCurrency
                            ? getNativeUnrealizedReturn(h, getNativeUnrealizedPnl(h))
                            : h.unrealized_return_pct
                        )}
                      </div>
                    </td>
                    <td className="px-4 py-3.5 text-right text-amber-500">
                      {h.accrued_interest_twd > 0
                        ? nativeCurrency
                          ? formatMoney(
                              h.accrued_interest_twd /
                                (h.currency === 'USD' && h.fx_rate > 0 ? h.fx_rate : 1),
                              h.currency,
                              2
                            )
                          : formatVal(h.accrued_interest_twd, summary?.usd_twd_rate)
                        : '—'}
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

          {/* Mobile Version A: Horizontally Scrollable Sticky-Left Watchlist */}
          <div className="lg:hidden -mx-3 sm:-mx-4 border-y border-slate-200 dark:border-slate-800 bg-white dark:bg-[#131C31]">
            <div className="overflow-x-auto">
              <table className="w-full min-w-[590px] border-separate border-spacing-0">
                <thead>
                  <tr className="bg-slate-50 dark:bg-[#0F172A] text-[9.5px] leading-tight font-semibold text-slate-500 dark:text-slate-400">
                    <th className="sticky left-0 z-20 w-[106px] min-w-[106px] max-w-[106px] bg-slate-50 dark:bg-[#0F172A] border-b border-slate-200 dark:border-slate-800 pl-2.5 pr-1 py-1.5 text-left whitespace-nowrap shadow-[4px_0_8px_-4px_rgba(0,0,0,0.22)]">
                      標的
                    </th>
                    <th className="border-b border-slate-200 dark:border-slate-800 px-1.5 py-1.5 text-right whitespace-nowrap">
                      今日損益
                    </th>
                    <th className="border-b border-slate-200 dark:border-slate-800 px-1.5 py-1.5 text-right whitespace-nowrap">
                      現價<br />漲跌幅
                    </th>
                    <th className="border-b border-slate-200 dark:border-slate-800 px-1.5 py-1.5 text-right whitespace-nowrap">
                      未實現<br />報酬率
                    </th>
                    <th className="border-b border-slate-200 dark:border-slate-800 px-1.5 py-1.5 text-right whitespace-nowrap">
                      股數
                    </th>
                    <th className="border-b border-slate-200 dark:border-slate-800 px-2 py-1.5 text-right whitespace-nowrap">
                      即時市值
                    </th>
                    <th className="border-b border-slate-200 dark:border-slate-800 px-2 py-1.5 text-right whitespace-nowrap">
                      買進均價
                    </th>
                    <th className="border-b border-slate-200 dark:border-slate-800 pl-1.5 pr-2.5 py-1.5 text-right whitespace-nowrap">
                      權重<br />狀態
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {filtered.map((h) => {
                    const rowKey = `${h.account_id}-${h.symbol}-${h.position_type}`
                    const displayUnrealizedPnl = nativeCurrency
                      ? getNativeUnrealizedPnl(h)
                      : h.unrealized_pnl_twd
                    const displayUnrealizedRet = nativeCurrency
                      ? getNativeUnrealizedReturn(h, displayUnrealizedPnl)
                      : h.unrealized_return_pct
                    const isTw = h.market === 'TW'
                    const primaryLabel = isTw && h.name && h.name !== h.symbol ? h.name : h.symbol
                    const secondaryLabel = isTw ? h.symbol : h.name !== h.symbol ? h.name : ''
                    const rowBgClass = isTw
                      ? 'bg-white dark:bg-[#131C31]'
                      : 'bg-indigo-50/95 dark:bg-[#171E38]'
                    return (
                      <tr
                        key={rowKey}
                        onClick={() => setSelectedHoldingKey(rowKey)}
                        className={`border-b border-slate-200/80 dark:border-slate-800 last:border-b-0 cursor-pointer active:opacity-80 ${rowBgClass}`}
                      >
                        <td
                          className={`sticky left-0 z-10 w-[106px] min-w-[106px] max-w-[106px] py-2 pr-1 text-left whitespace-nowrap shadow-[4px_0_8px_-4px_rgba(0,0,0,0.22)] ${rowBgClass} ${
                            !isTw
                              ? 'border-l-[3px] border-l-indigo-500 dark:border-l-indigo-400 pl-1.5'
                              : 'pl-2.5'
                          }`}
                        >
                          <div className="flex items-center gap-1 max-w-[94px]">
                            <span
                              className={`text-[11.5px] font-bold truncate ${
                                !isTw ? 'text-indigo-700 dark:text-indigo-300' : ''
                              }`}
                            >
                              {primaryLabel}
                            </span>
                            <span
                              className={`shrink-0 rounded px-1 py-0.5 text-[8.5px] font-bold leading-none ${
                                h.position_type === 'MARGIN'
                                  ? 'bg-amber-500/15 text-amber-600 dark:text-amber-400'
                                  : !isTw
                                    ? 'bg-indigo-500/15 text-indigo-600 dark:text-indigo-300'
                                    : 'bg-blue-500/10 text-blue-600 dark:text-blue-400'
                              }`}
                            >
                              {h.position_type === 'MARGIN' ? '資' : !isTw ? 'US' : '現'}
                            </span>
                          </div>
                          {secondaryLabel && (
                            <div className="mt-0.5 text-[9.5px] text-slate-500 dark:text-slate-400 truncate max-w-[94px] tabular-nums">
                              {secondaryLabel}
                            </div>
                          )}
                        </td>
                        <td className="px-1.5 py-2 text-right whitespace-nowrap tabular-nums">
                          <div className={`text-[11.5px] font-extrabold ${pnlText(h.day_change_twd)}`}>
                            {formatCompactCurrency(
                              h.day_change_twd,
                              displayCurrency,
                              summary?.usd_twd_rate ?? 32.0,
                              true
                            )}
                          </div>
                        </td>
                        <td className="px-1.5 py-2 text-right whitespace-nowrap tabular-nums">
                          <div className="text-[11.5px] font-semibold">
                            {formatMoney(h.current_price, h.currency, 2)}
                          </div>
                          <div className={`text-[10px] font-semibold ${pnlText(h.day_change_pct)}`}>
                            {formatPct(h.day_change_pct)}
                          </div>
                        </td>
                        <td className="px-1.5 py-2 text-right whitespace-nowrap tabular-nums">
                          <div className={`text-[11.5px] font-bold ${pnlText(displayUnrealizedPnl)}`}>
                            {nativeCurrency
                              ? formatSignedMoney(displayUnrealizedPnl, h.currency)
                              : formatCompactCurrency(
                                  h.unrealized_pnl_twd,
                                  displayCurrency,
                                  summary?.usd_twd_rate ?? 32.0,
                                  true
                                )}
                          </div>
                          <div className={`text-[10px] font-semibold ${pnlText(displayUnrealizedRet)}`}>
                            {formatPct(displayUnrealizedRet)}
                          </div>
                        </td>
                        <td className="px-1.5 py-2 text-right whitespace-nowrap tabular-nums">
                          <div className="text-[11px] font-semibold">{formatNumber(h.quantity, 4)}</div>
                        </td>
                        <td className="px-2 py-2 text-right whitespace-nowrap tabular-nums">
                          <div className="text-[11.5px] font-bold">
                            {nativeCurrency
                              ? formatMoney(h.market_value_orig, h.currency, 2)
                              : formatCompactCurrency(
                                  h.market_value_twd,
                                  displayCurrency,
                                  summary?.usd_twd_rate ?? 32.0
                                )}
                          </div>
                          <div className="text-[9.5px] text-slate-400 truncate max-w-[80px]">
                            {h.account_name}
                          </div>
                        </td>
                        <td className="px-2 py-2 text-right whitespace-nowrap tabular-nums">
                          <div className="text-[11px] font-semibold text-slate-600 dark:text-slate-300">
                            {nativeCurrency
                              ? formatMoney(h.avg_cost_orig, h.currency, 4, true)
                              : formatVal(h.avg_cost_twd, summary?.usd_twd_rate, false, 4, true)}
                          </div>
                        </td>
                        <td className="pl-1.5 pr-2.5 py-2 text-right whitespace-nowrap tabular-nums">
                          <div className="text-[11px] font-semibold">{h.weight_pct.toFixed(1)}%</div>
                          <div className="text-[9.5px] text-slate-500 dark:text-slate-400">
                            {h.accrued_interest_twd > 0 ? (
                              <span className="text-amber-500 font-medium">
                                息{' '}
                                {formatCompactCurrency(
                                  h.accrued_interest_twd,
                                  displayCurrency,
                                  summary?.usd_twd_rate ?? 32.0
                                )}
                              </span>
                            ) : h.collateral_locked_qty > 0 ? (
                              `抵繳 ${formatNumber(h.collateral_locked_qty, 0)}`
                            ) : h.pledge_locked_qty > 0 ? (
                              `質押 ${formatNumber(h.pledge_locked_qty, 0)}`
                            ) : (
                              '可用'
                            )}
                          </div>
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          </div>
        </>
      )}

      <LotBreakdownModal
        holding={selectedHolding}
        usdTwdRate={summary?.usd_twd_rate}
        onClose={() => setSelectedHoldingKey(null)}
      />
    </div>
  )
}
