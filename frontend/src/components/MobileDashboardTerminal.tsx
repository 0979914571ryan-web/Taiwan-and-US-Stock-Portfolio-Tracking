import React, { useMemo, useState } from 'react'
import {
  Area,
  AreaChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts'
import { Loader2, ChevronDown, ChevronUp } from 'lucide-react'
import { useTheme } from '../context/ThemeContext'
import { usePreferences } from '../context/PreferencesContext'
import { useChartPreference } from '../hooks/useChartPreference'
import { LotBreakdownModal } from './LotBreakdownModal'
import type { HistoryResponse, HoldingItem, PortfolioSummary } from '../types/api'
import { formatMoney, formatNumber, formatPct, formatTWD } from '../utils/format'
import {
  formatCompactCurrency,
  sortHoldingsByMarketSession,
  useActiveMarketSession,
} from '../utils/marketHours'

const RANGES = ['1M', '3M', '6M', 'YTD', '1Y', 'ALL'] as const
export type MobileRangeKey = (typeof RANGES)[number]
type AllocTab = 'symbol' | 'market' | 'attribute'

const isBoolean = (v: unknown): v is boolean => typeof v === 'boolean'

interface MobileDashboardTerminalProps {
  summary: PortfolioSummary
  history?: HistoryResponse
  historyLoading: boolean
  historyError: unknown
  historyRange: MobileRangeKey
  setHistoryRange: (r: MobileRangeKey) => void
  historyMetric: 'mv' | 'net'
  setHistoryMetric: (m: 'mv' | 'net') => void
  allocTab: AllocTab
  setAllocTab: (t: AllocTab) => void
  sessionDateBadge: string
}

export const MobileDashboardTerminal: React.FC<MobileDashboardTerminalProps> = ({
  summary,
  history,
  historyLoading,
  historyError,
  historyRange,
  setHistoryRange,
  historyMetric,
  setHistoryMetric,
  sessionDateBadge,
}) => {
  const { theme } = useTheme()
  const {
    displayCurrency,
    pnlText,
    formatVal,
    convertVal,
  } = usePreferences()
  const nativeCurrency = displayCurrency === 'NATIVE'
  const activeSession = useActiveMarketSession()

  const [chartCollapsed, setChartCollapsed] = useChartPreference<boolean>(
    'mobile_dashboard_chart_collapsed',
    false,
    isBoolean
  )
  const [selectedHoldingKey, setSelectedHoldingKey] = useState<string | null>(null)

  const fx = summary.usd_twd_rate || 32.0
  const fmt = (v: number, showSign = false) => formatVal(v, fx, showSign)
  const fmtCompact = (v: number, showSign = false) =>
    formatCompactCurrency(v, displayCurrency, fx, showSign)
  const fmtHoldingTwd = (v: number, showSign = false) =>
    formatTWD(v, showSign).replace(/^(\+?)(NT\$\s*)/, '$1')
  const fmtHoldingCompactTwd = (v: number, showSign = false) =>
    formatCompactCurrency(v, 'TWD', fx, showSign, true)
  const fmtNoNtd = (v: number, showSign = false) =>
    formatVal(v, fx, showSign).replace(/NT\$\s?/g, '')
  const fmtHoldingAvgCost = (h: HoldingItem) => formatNumber(h.avg_cost_twd, 2)

  const risk = summary.risk
  const twDayChange = (summary.holdings || [])
    .filter((h) => h.market === 'TW')
    .reduce((acc, h) => acc + h.day_change_twd, 0)
  const usDayChange = (summary.holdings || [])
    .filter((h) => h.market === 'US')
    .reduce((acc, h) => acc + h.day_change_twd, 0)

  const orderedHoldings = useMemo(
    () => sortHoldingsByMarketSession(summary.holdings || [], activeSession),
    [summary.holdings, activeSession]
  )

  const selectedHolding = useMemo(() => {
    if (!selectedHoldingKey) return null
    return (
      orderedHoldings.find(
        (h) => `${h.account_id}-${h.symbol}-${h.position_type}` === selectedHoldingKey
      ) || null
    )
  }, [orderedHoldings, selectedHoldingKey])

  const hasPinnedMarketHolding = useMemo(() => {
    if (activeSession === 'NONE') return false
    return (summary.holdings || []).some((h) => h.market === activeSession)
  }, [summary.holdings, activeSession])

  const equityChartData = useMemo(
    () =>
      (history?.points || []).map((pt) => ({
        date: pt.date,
        value: convertVal(
          historyMetric === 'mv' ? pt.total_market_value_twd : pt.net_assets_twd,
          fx
        ),
      })),
    [history, historyMetric, fx, convertVal]
  )

  const gridColor = theme === 'dark' ? '#1E293B' : '#E2E8F0'
  const axisColor = theme === 'dark' ? '#94A3B8' : '#64748B'
  const tooltipTextColor = theme === 'dark' ? '#F1F5F9' : '#0F172A'
  const tooltipStyle = {
    backgroundColor: theme === 'dark' ? '#0F172A' : '#FFFFFF',
    borderColor: theme === 'dark' ? '#334155' : '#E2E8F0',
    borderRadius: '10px',
    fontSize: '11px',
    padding: '6px 10px',
    color: tooltipTextColor,
  }

  const primaryMaintRatio = risk.margin_maintenance_ratio ?? risk.pledge_maintenance_ratio
  const maintColorClass =
    primaryMaintRatio === null
      ? 'text-slate-500 dark:text-slate-400'
      : primaryMaintRatio < 140
        ? 'text-red-500'
        : primaryMaintRatio < 165
          ? 'text-amber-500'
          : 'text-emerald-500'
  const riskStatusLabel =
    risk.alerts.length > 0
      ? '風控警示'
      : primaryMaintRatio !== null && primaryMaintRatio < 165
        ? '留意水位'
        : '風控安全'
  const riskStatusDotClass =
    risk.alerts.length > 0
      ? 'text-red-500'
      : primaryMaintRatio !== null && primaryMaintRatio < 165
        ? 'text-amber-500'
        : 'text-emerald-500'

  const chartStroke = historyMetric === 'mv' ? '#6366F1' : '#3B82F6'

  const renderHoldingRow = (h: HoldingItem) => {
    const rowKey = `${h.account_id}-${h.symbol}-${h.position_type}`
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
        {/* Col 1 (Sticky): Symbol / Name */}
        <td
          className={`sticky left-0 z-10 w-[96px] min-w-[96px] max-w-[104px] md:w-[144px] md:min-w-[144px] md:max-w-[164px] py-2 md:py-2.5 pr-1 md:pr-2 text-left whitespace-nowrap shadow-[4px_0_8px_-4px_rgba(0,0,0,0.22)] md:shadow-none ${rowBgClass} ${
            !isTw
              ? 'border-l-[3px] border-l-indigo-500 dark:border-l-indigo-400 pl-1.5 md:pl-2.5'
              : 'pl-2.5 md:pl-3.5'
          }`}
        >
          <div className="flex items-center gap-1 max-w-[90px] md:max-w-[136px]">
            <span
              className={`text-[11.5px] md:text-[13px] font-bold truncate ${
                !isTw ? 'text-indigo-700 dark:text-indigo-300' : ''
              }`}
            >
              {primaryLabel}
            </span>
            <span
              className={`shrink-0 rounded px-1 py-0.5 text-[8.5px] font-bold leading-none ${
                h.position_type === 'MARGIN'
                  ? 'bg-amber-500/15 text-amber-600 dark:text-amber-400'
                  : 'bg-slate-100 dark:bg-slate-800 text-slate-500 dark:text-slate-400'
              }`}
            >
              {h.position_type === 'MARGIN' ? '資' : '現'}
            </span>
          </div>
          {secondaryLabel && (
            <div className="mt-0.5 text-[9.5px] text-slate-500 dark:text-slate-400 truncate tabular-nums">
              {secondaryLabel}
            </div>
          )}
        </td>

        {/* Col 2: Today's P&L (TWD without NT$) */}
        <td className="px-1.5 py-2 text-right whitespace-nowrap tabular-nums">
          <div className={`text-[11.5px] font-extrabold ${pnlText(h.day_change_twd)}`}>
            {fmtHoldingTwd(h.day_change_twd, true)}
          </div>
        </td>

        {/* Col 3: Current Price (native currency without US/NT$ prefix) / Day Change % */}
        <td className="px-1.5 py-2 text-right whitespace-nowrap tabular-nums">
          <div className="text-[11.5px] font-semibold">
            {formatMoney(h.current_price, h.currency, 2, false, true)}
          </div>
          <div className={`text-[10px] font-semibold ${pnlText(h.day_change_pct)}`}>
            {formatPct(h.day_change_pct)}
          </div>
        </td>

        {/* Col 4: Net Profit (TWD without NT$) / Return % */}
        <td className="px-1.5 py-2 text-right whitespace-nowrap tabular-nums">
          <div className={`text-[11.5px] font-bold ${pnlText(h.unrealized_pnl_twd)}`}>
            {fmtHoldingCompactTwd(h.unrealized_pnl_twd, true)}
          </div>
          <div className={`text-[10px] font-semibold ${pnlText(h.unrealized_return_pct)}`}>
            {formatPct(h.unrealized_return_pct)}
          </div>
        </td>

        {/* Col 5: Quantity */}
        <td className="px-1.5 py-2 text-right whitespace-nowrap tabular-nums">
          <div className="text-[11px] font-semibold">{formatNumber(h.quantity, 4)}</div>
        </td>

        {/* Col 6 (Swipe right): Market Value (TWD without NT$) */}
        <td className="px-2 py-2 text-right whitespace-nowrap tabular-nums">
          <div className="text-[11.5px] font-bold">
            {fmtHoldingCompactTwd(h.market_value_twd)}
          </div>
          <div className="text-[9.5px] text-slate-400 truncate max-w-[84px]">
            {h.account_name}
          </div>
        </td>

        {/* Col 7 (Swipe right): Avg Cost (TWD without NT$) */}
        <td className="px-2 py-2 text-right whitespace-nowrap tabular-nums">
          <div className="text-[11px] font-semibold">{fmtHoldingAvgCost(h)}</div>
        </td>

        {/* Col 8 (Swipe right): Weight & Interest / Lock */}
        <td className="pl-1.5 pr-3 py-2 text-right whitespace-nowrap tabular-nums">
          <div className="text-[11px] font-semibold">{h.weight_pct.toFixed(1)}%</div>
          <div className="text-[9.5px] text-slate-500 dark:text-slate-400">
            {h.accrued_interest_twd > 0 ? (
              <span className="text-amber-500 font-medium">
                息 {fmtHoldingCompactTwd(h.accrued_interest_twd)}
              </span>
            ) : h.collateral_locked_qty > 0 ? (
              <span className="text-indigo-500">抵繳 {formatNumber(h.collateral_locked_qty, 0)}</span>
            ) : h.pledge_locked_qty > 0 ? (
              <span className="text-purple-500">質押 {formatNumber(h.pledge_locked_qty, 0)}</span>
            ) : (
              '可用'
            )}
          </div>
        </td>
      </tr>
    )
  }

  return (
    <div className="lg:hidden -mx-3 sm:-mx-4 -mt-4 sm:-mt-5 md:mx-0 md:mt-0 md:space-y-4">
      {/* 1 & 2. Top Asset Header + 4-Column KPI Strip (Edge-to-edge on mobile, rounded card on tablet) */}
      <div className="md:rounded-2xl md:border md:border-slate-200 md:dark:border-slate-800 md:overflow-hidden md:shadow-sm">
        <div className="px-3.5 py-3.5 md:px-5 md:py-4 bg-white dark:bg-[#131C31] border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-2.5">
          <div className="min-w-0">
            <div className="text-[10.5px] md:text-xs text-slate-500 dark:text-slate-400">
              淨資產 (Net Equity)
            </div>
            <div className="text-[22px] md:text-[26px] font-extrabold tracking-tight tabular-nums leading-tight mt-1 truncate">
              {fmt(summary.net_assets_twd)}
            </div>
          </div>
          <div className="text-right shrink-0 tabular-nums">
            <div className="text-[10.5px] md:text-xs text-slate-500 dark:text-slate-400">
              今日損益 {sessionDateBadge}
            </div>
            <div className={`text-[15px] md:text-lg font-extrabold leading-tight mt-1 ${pnlText(summary.day_change_twd)}`}>
              {fmtNoNtd(summary.day_change_twd, true)}{' '}
              <span className="text-[11.5px] md:text-xs font-bold">{formatPct(summary.day_change_pct)}</span>
            </div>
            <div className="text-[10.5px] md:text-xs text-slate-500 dark:text-slate-400 mt-1">
              台 <span className={`font-semibold ${pnlText(twDayChange)}`}>{fmtCompact(twDayChange, true)}</span>
              {' · '}美 <span className={`font-semibold ${pnlText(usDayChange)}`}>{fmtCompact(usDayChange, true)}</span>
            </div>
          </div>
        </div>

        {/* 2. Relaxed 4-Column KPI Strip (Full Numerical Values) */}
        <div className="grid grid-cols-4 bg-white dark:bg-[#131C31] border-b md:border-b-0 border-slate-200 dark:border-slate-800 divide-x divide-slate-200 dark:divide-slate-800 tabular-nums">
          <div className="px-1 py-2.5 md:px-3 md:py-3.5 text-center min-w-0">
            <div className="text-[9.5px] md:text-[11px] text-slate-400 truncate">總持倉市值</div>
            <div className="text-[11px] md:text-sm font-bold mt-1 leading-tight break-all">
              {fmtNoNtd(summary.total_market_value_twd)}
            </div>
          </div>
          <div className="px-1 py-2.5 md:px-3 md:py-3.5 text-center min-w-0">
            <div className="text-[9.5px] md:text-[11px] text-slate-400 truncate">未實現淨利</div>
            <div className={`text-[11px] md:text-sm font-bold mt-1 leading-tight break-all ${pnlText(summary.unrealized_pnl_twd)}`}>
              {fmtNoNtd(summary.unrealized_pnl_twd, true)}
            </div>
          </div>
          <div className="px-1 py-2.5 md:px-3 md:py-3.5 text-center min-w-0">
            <div className="text-[9.5px] md:text-[11px] text-slate-400 truncate">總負債含息</div>
            <div className="text-[11px] md:text-sm font-bold mt-1 leading-tight text-amber-600 dark:text-amber-400 break-all">
              {fmtNoNtd(summary.total_liabilities_twd)}
            </div>
          </div>
          <div className="px-1 py-2.5 md:px-3 md:py-3.5 text-center min-w-0">
            <div className="text-[9.5px] md:text-[11px] text-slate-400 truncate">整戶維持率</div>
            <div className={`text-[12px] md:text-sm font-bold mt-1 truncate ${maintColorClass}`}>
              {primaryMaintRatio !== null ? `${primaryMaintRatio.toFixed(1)}%` : '無槓桿'}
            </div>
          </div>
        </div>
      </div>

      {/* 3. Chart: Net Equity vs Total Market Value + Range Dropdown + Collapsible Toggle */}
      <div className="px-3 py-2 md:px-5 md:py-3.5 bg-white dark:bg-[#131C31] border-b border-slate-200 dark:border-slate-800 md:rounded-2xl md:border md:shadow-sm">
        <div className="flex items-center justify-between gap-2">
          {!chartCollapsed ? (
            <div className="flex items-center gap-1.5 min-w-0">
              <div className="inline-flex rounded-lg bg-slate-100 dark:bg-slate-800 p-0.5 text-[11px]">
                {[
                  { key: 'net' as const, label: '淨資產' },
                  { key: 'mv' as const, label: '總市值' },
                ].map((m) => (
                  <button
                    key={m.key}
                    type="button"
                    onClick={() => setHistoryMetric(m.key)}
                    className={`rounded-md px-2.5 py-1 font-semibold transition ${
                      historyMetric === m.key
                        ? 'bg-blue-600 text-white shadow-sm'
                        : 'text-slate-600 dark:text-slate-300'
                    }`}
                  >
                    {m.label}
                  </button>
                ))}
              </div>

              <select
                value={historyRange}
                onChange={(e) => setHistoryRange(e.target.value as MobileRangeKey)}
                aria-label="選擇圖表時間段"
                className="rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-100 dark:bg-slate-800 px-2 py-1 text-[11px] font-bold text-slate-800 dark:text-slate-100 focus:outline-none focus:border-blue-500"
              >
                {RANGES.map((r) => (
                  <option
                    key={r}
                    value={r}
                    className="bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100"
                  >
                    {r === 'ALL' ? '全部' : r}
                  </option>
                ))}
              </select>
            </div>
          ) : (
            <span className="text-[11px] font-semibold text-slate-500 dark:text-slate-400">
              走勢圖表已收起
            </span>
          )}

          <button
            type="button"
            onClick={() => setChartCollapsed((c) => !c)}
            aria-expanded={!chartCollapsed}
            className="inline-flex items-center gap-0.5 rounded-lg px-2 py-1 text-[10.5px] font-semibold text-blue-600 dark:text-blue-400 hover:bg-blue-500/10 transition shrink-0 ml-auto"
          >
            <span>{chartCollapsed ? '展開圖表' : '收起'}</span>
            {chartCollapsed ? (
              <ChevronDown className="h-3.5 w-3.5" />
            ) : (
              <ChevronUp className="h-3.5 w-3.5" />
            )}
          </button>
        </div>

        {!chartCollapsed && (
          <>
            {equityChartData.length >= 2 && (
              <div className="flex items-center justify-end text-[9.5px] text-slate-400 mt-1.5 mb-1 tabular-nums">
                <span>
                  {equityChartData[0].date} ~ {equityChartData[equityChartData.length - 1].date}
                </span>
              </div>
            )}

            <div className="h-44 md:h-60 w-full">
              {historyLoading ? (
                <div className="h-full flex flex-col items-center justify-center gap-1.5 text-xs text-slate-400">
                  <Loader2 className="h-4 w-4 animate-spin text-blue-500" />
                  <span>載入中…</span>
                </div>
              ) : historyError ? (
                <div className="h-full flex items-center justify-center text-xs text-red-500">
                  載入圖表失敗
                </div>
              ) : equityChartData.length > 0 ? (
                <ResponsiveContainer width="100%" height="100%">
                  <AreaChart data={equityChartData} margin={{ top: 4, right: 8, left: -8, bottom: 0 }}>
                    <defs>
                      <linearGradient id="mobileEquityGrad" x1="0" y1="0" x2="0" y2="1">
                        <stop offset="5%" stopColor={chartStroke} stopOpacity={0.32} />
                        <stop offset="95%" stopColor={chartStroke} stopOpacity={0.0} />
                      </linearGradient>
                    </defs>
                    <CartesianGrid strokeDasharray="3 3" stroke={gridColor} vertical={false} />
                    <XAxis
                      dataKey="date"
                      tick={{ fontSize: 10, fill: axisColor }}
                      minTickGap={34}
                      tickFormatter={(d: string) =>
                        historyRange === '1M' || historyRange === '3M' ? d.slice(5) : d.slice(2, 7)
                      }
                    />
                    <YAxis
                      tick={{ fontSize: 10, fill: axisColor }}
                      width={56}
                      tickFormatter={(v) => {
                        if (displayCurrency === 'USD') {
                          if (Math.abs(v) >= 1_000_000) return `$${(v / 1_000_000).toFixed(1)}M`
                          if (Math.abs(v) >= 1000) return `$${(v / 1000).toFixed(0)}K`
                          return `$${Math.round(v)}`
                        }
                        if (Math.abs(v) >= 10_000) return `${(v / 10_000).toFixed(0)}萬`
                        if (Math.abs(v) >= 1000) return `${(v / 1000).toFixed(0)}K`
                        return `${Math.round(v)}`
                      }}
                    />
                    <Tooltip
                      contentStyle={tooltipStyle}
                      formatter={(val: number) => [
                        displayCurrency === 'USD'
                          ? `$${val.toLocaleString('zh-TW', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
                          : `NT$ ${Math.round(val).toLocaleString('zh-TW')}`,
                        historyMetric === 'mv' ? '總持倉市值' : '淨資產',
                      ]}
                    />
                    <Area
                      type="monotone"
                      dataKey="value"
                      stroke={chartStroke}
                      strokeWidth={2}
                      fill="url(#mobileEquityGrad)"
                      dot={false}
                      isAnimationActive={false}
                    />
                  </AreaChart>
                </ResponsiveContainer>
              ) : (
                <div className="h-full flex items-center justify-center text-xs text-slate-400">
                  尚無歷史交易資料
                </div>
              )}
            </div>
          </>
        )}
      </div>

      {/* 5. Horizontally Scrollable Sticky-Left Live Holdings Watchlist */}
      <div className="md:rounded-2xl md:border md:border-slate-200 md:dark:border-slate-800 md:overflow-hidden md:shadow-sm">
        <div className="px-3 md:px-4 py-1.5 md:py-2.5 bg-slate-100/90 dark:bg-slate-800/70 border-b border-slate-200 dark:border-slate-800 flex items-center gap-1.5 text-[10px] md:text-xs text-slate-500 dark:text-slate-400">
          <strong className="text-[11px] md:text-xs text-slate-800 dark:text-slate-100 shrink-0">
            即時持股 ({orderedHoldings.length})
          </strong>
          {hasPinnedMarketHolding && activeSession === 'TW' && (
            <span className="inline-flex items-center gap-1 rounded-full bg-red-500/15 text-red-600 dark:text-red-400 px-1.5 py-0.5 text-[9px] font-bold shrink-0">
              <span className="h-1.5 w-1.5 rounded-full bg-red-500 animate-pulse" />
              台股盤中置頂
            </span>
          )}
          {hasPinnedMarketHolding && activeSession === 'US' && (
            <span className="inline-flex items-center gap-1 rounded-full bg-indigo-500/15 text-indigo-600 dark:text-indigo-300 px-1.5 py-0.5 text-[9px] font-bold shrink-0">
              <span className="h-1.5 w-1.5 rounded-full bg-indigo-500 animate-pulse" />
              美股盤中置頂
            </span>
          )}
        </div>

        {orderedHoldings.length === 0 ? (
          <div className="px-4 py-10 text-center text-xs text-slate-400 bg-white dark:bg-[#131C31]">
            目前尚無持股部位，請至「交易」新增紀錄。
          </div>
        ) : (
          <div className="overflow-x-auto bg-white dark:bg-[#131C31]">
            <table className="w-full min-w-[580px] md:min-w-full border-separate border-spacing-0">
              <thead>
                <tr className="bg-slate-50 dark:bg-[#0F172A] text-[9.5px] md:text-[11px] font-semibold text-slate-500 dark:text-slate-400 leading-tight">
                  <th className="sticky left-0 z-20 bg-slate-50 dark:bg-[#0F172A] border-b border-slate-200 dark:border-slate-800 pl-2.5 md:pl-3.5 pr-1 py-1.5 md:py-2 text-left whitespace-nowrap shadow-[4px_0_8px_-4px_rgba(0,0,0,0.22)] md:shadow-none">
                    公司
                  </th>
                  <th className="border-b border-slate-200 dark:border-slate-800 px-1.5 py-1.5 text-right whitespace-nowrap">
                    今日損益
                  </th>
                  <th className="border-b border-slate-200 dark:border-slate-800 px-1.5 py-1.5 text-right whitespace-nowrap">
                    現價 /<br />漲跌幅
                  </th>
                  <th className="border-b border-slate-200 dark:border-slate-800 px-1.5 py-1.5 text-right whitespace-nowrap">
                    凈利潤 /<br />報酬率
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
                  <th className="border-b border-slate-200 dark:border-slate-800 pl-1.5 pr-3 py-1.5 text-right whitespace-nowrap">
                    權重 / 利息
                  </th>
                </tr>
              </thead>
              <tbody>{orderedHoldings.map(renderHoldingRow)}</tbody>
            </table>
          </div>
        )}
      </div>

      <LotBreakdownModal
        holding={selectedHolding}
        usdTwdRate={summary.usd_twd_rate}
        onClose={() => setSelectedHoldingKey(null)}
      />
    </div>
  )
}
