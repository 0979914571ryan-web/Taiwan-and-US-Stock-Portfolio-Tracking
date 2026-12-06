import React, { useMemo } from 'react'
import { useQuery } from '@tanstack/react-query'
import {
  Area,
  AreaChart,
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  Legend,
  Pie,
  PieChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts'
import { Activity, AlertTriangle, Landmark, Loader2, ShieldAlert, TrendingUp, Wallet } from 'lucide-react'
import { api } from '../api/client'
import { AlertBanner } from '../components/AlertBanner'
import { DailyPnlChartCard } from '../components/DailyPnlChartCard'
import { MobileDashboardTerminal } from '../components/MobileDashboardTerminal'
import { useTheme } from '../context/ThemeContext'
import { usePreferences } from '../context/PreferencesContext'
import { useChartPreference } from '../hooks/useChartPreference'
import { formatPct } from '../utils/format'

const RANGES = ['1M', '3M', '6M', 'YTD', '1Y', 'ALL'] as const
type RangeKey = (typeof RANGES)[number]
const isRangeKey = (v: unknown): v is RangeKey =>
  typeof v === 'string' && (RANGES as readonly string[]).includes(v)
const isHistoryMetric = (v: unknown): v is 'mv' | 'net' => v === 'mv' || v === 'net'
const isAllocTab = (v: unknown): v is 'symbol' | 'market' | 'attribute' =>
  v === 'symbol' || v === 'market' || v === 'attribute'
const isStatsGranularity = (v: unknown): v is 'monthly' | 'yearly' =>
  v === 'monthly' || v === 'yearly'
const PIE_COLORS = ['#3B82F6', '#8B5CF6', '#EC4899', '#F59E0B', '#06B6D4', '#EF4444', '#10B981', '#6366F1', '#14B8A6', '#F97316', '#64748B']

const WEEKDAY_ZH = ['週日', '週一', '週二', '週三', '週四', '週五', '週六'] as const

function formatSessionDateBadge(dateStr: string): string {
  const parts = dateStr.split('-').map(Number)
  if (parts.length !== 3 || parts.some((n) => !Number.isFinite(n))) return dateStr
  const d = new Date(parts[0], parts[1] - 1, parts[2])
  const now = new Date()
  const isToday =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate()
  if (isToday) return dateStr
  return `${dateStr} (${WEEKDAY_ZH[d.getDay()]})`
}

export const DashboardPage: React.FC = () => {
  const { theme } = useTheme()
  const {
    displayCurrency,
    refetchIntervalMs,
    pnlText,
    pnlBadge,
    formatVal,
    convertVal,
    upColorHex,
    downColorHex,
  } = usePreferences()
  const [historyRange, setHistoryRange] = useChartPreference<RangeKey>(
    'dashboard_equity_range',
    'ALL',
    isRangeKey
  )
  const [historyMetric, setHistoryMetric] = useChartPreference<'mv' | 'net'>(
    'dashboard_equity_metric',
    'net',
    isHistoryMetric
  )
  const [allocTab, setAllocTab] = useChartPreference<'symbol' | 'market' | 'attribute'>(
    'dashboard_alloc_tab',
    'symbol',
    isAllocTab
  )
  const [statsGranularity, setStatsGranularity] = useChartPreference<'monthly' | 'yearly'>(
    'dashboard_realized_granularity',
    'monthly',
    isStatsGranularity
  )

  const {
    data: summary,
    isLoading,
    error,
  } = useQuery({
    queryKey: ['portfolio-summary'],
    queryFn: () => api.getSummary(false),
    staleTime: 10 * 1000,
    refetchInterval: refetchIntervalMs,
    refetchOnWindowFocus: true,
  })

  const {
    data: history,
    error: historyError,
    isLoading: historyLoading,
  } = useQuery({
    queryKey: ['portfolio-history', historyRange],
    queryFn: () => api.getHistory(historyRange),
    staleTime: 60 * 1000,
    refetchInterval: refetchIntervalMs,
    refetchOnWindowFocus: true,
  })

  const {
    data: realizedStats,
    error: realizedError,
    isLoading: realizedLoading,
  } = useQuery({
    queryKey: ['realized-stats', statsGranularity],
    queryFn: () => api.getRealizedStats(statsGranularity),
    staleTime: 60 * 1000,
    refetchInterval: refetchIntervalMs,
    refetchOnWindowFocus: true,
  })

  const isHistoryChartLoading = historyLoading
  const isRealizedChartLoading = realizedLoading
  const fx = summary?.usd_twd_rate ?? 32.0
  const historyChartData = useMemo(
    () =>
      (history?.points || []).map((pt) => ({
        date: pt.date,
        value: convertVal(
          historyMetric === 'mv' ? pt.total_market_value_twd : pt.net_assets_twd,
          fx
        ),
        debt: convertVal(pt.total_debt_twd, fx),
      })),
    [history, historyMetric, fx, convertVal]
  )

  const realizedChartData = useMemo(
    () =>
      (realizedStats?.buckets || []).map((b) => ({
        ...b,
        realized_display: convertVal(b.realized_pnl_twd, fx),
        dividend_display: convertVal(b.dividend_twd, fx),
      })),
    [realizedStats, fx, convertVal]
  )

  const gridColor = theme === 'dark' ? '#1E293B' : '#E2E8F0'
  const axisColor = theme === 'dark' ? '#94A3B8' : '#64748B'
  const tooltipTextColor = theme === 'dark' ? '#F1F5F9' : '#0F172A'
  const tooltipStyle = {
    backgroundColor: theme === 'dark' ? '#0F172A' : '#FFFFFF',
    borderColor: theme === 'dark' ? '#334155' : '#E2E8F0',
    borderRadius: '12px',
    fontSize: '12px',
    color: tooltipTextColor,
  }
  const tooltipItemStyle = { color: tooltipTextColor }
  const tooltipLabelStyle = { color: axisColor, fontWeight: 600 }

  if (isLoading) {
    return (
      <div className="space-y-6 animate-pulse">
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-6 2xl:grid-cols-5 gap-3 sm:gap-4">
          {[...Array(5)].map((_, i) => (
            <div key={i} className="h-28 rounded-2xl bg-slate-200 dark:bg-slate-800" />
          ))}
        </div>
        <div className="h-80 rounded-2xl bg-slate-200 dark:bg-slate-800" />
      </div>
    )
  }

  if (error || !summary) {
    return (
      <div className="rounded-2xl border border-red-500/30 bg-red-500/10 p-6 text-sm text-red-500">
        載入資產總覽失敗：{error instanceof Error ? error.message : '未知錯誤'}
      </div>
    )
  }

  const fmt = (v: number, showSign = false) => formatVal(v, fx, showSign)
  const holdingsNetInvested =
    summary.remaining_cost_twd - summary.total_margin_loan_twd - summary.total_pledge_loan_twd
  const unrealizedPnl = summary.unrealized_pnl_twd
  const unrealizedRet =
    summary.remaining_cost_twd > 0 ? (unrealizedPnl / summary.remaining_cost_twd) * 100 : 0
  const twDayChange = (summary.holdings || [])
    .filter((h) => h.market === 'TW')
    .reduce((acc, h) => acc + h.day_change_twd, 0)
  const usDayChange = (summary.holdings || [])
    .filter((h) => h.market === 'US')
    .reduce((acc, h) => acc + h.day_change_twd, 0)
  const risk = summary.risk
  const allocSlices = summary.allocations[allocTab] || []

  return (
    <div className="space-y-4 lg:space-y-6">
      {/* Red-light Risk Alert Banner */}
      <AlertBanner alerts={risk.alerts} />

      {/* Mobile Version A: High-Density Brokerage Terminal View */}
      <MobileDashboardTerminal
        summary={summary}
        history={history}
        historyLoading={isHistoryChartLoading}
        historyError={historyError}
        historyRange={historyRange}
        setHistoryRange={setHistoryRange}
        historyMetric={historyMetric}
        setHistoryMetric={setHistoryMetric}
        allocTab={allocTab}
        setAllocTab={setAllocTab}
        sessionDateBadge={
          summary.day_change_date ? formatSessionDateBadge(summary.day_change_date) : ''
        }
      />

      {/* Desktop Full Dashboard View */}
      <div className="hidden lg:block space-y-6">
      {/* Page Header */}
      <div className="flex flex-wrap items-end justify-between gap-2">
        <div>
          <h1 className="page-title">總覽儀表板</h1>
          <p className="page-subtitle">台股與美股資產、槓桿風險與損益一覽</p>
        </div>
        <span className="hidden lg:inline text-xs text-slate-500 dark:text-slate-400 tabular-nums">匯率 USD/TWD {fx.toFixed(2)}</span>
      </div>

      {/* 5 Core KPI Cards */}
      <div className="grid grid-cols-2 lg:grid-cols-6 2xl:grid-cols-5 gap-2.5 sm:gap-4">
        <div className="kpi-card lg:col-span-2 2xl:col-span-1">
          <div className="kpi-label">
            <span>總持倉市值</span>
            <Wallet className="h-4 w-4 text-blue-500" />
          </div>
          <div className="kpi-value">{fmt(summary.total_market_value_twd)}</div>
          <div className="kpi-sub">
            剩餘成本 {fmt(summary.remaining_cost_twd)}
          </div>
        </div>

        <div className="kpi-card lg:col-span-2 2xl:col-span-1">
          <div className="kpi-label">
            <span>淨資產 (Net Equity)</span>
            <Landmark className="h-4 w-4 text-indigo-500" />
          </div>
          <div className="kpi-value">{fmt(summary.net_assets_twd)}</div>
          <div className="kpi-sub" title="目前持倉剩餘成本扣除融資與質押借款本金">
            淨投入本金 {fmt(holdingsNetInvested)}
          </div>
        </div>

        <div className="kpi-card lg:col-span-2 2xl:col-span-1">
          <div className="kpi-label">
            <span>總負債（含累計利息）</span>
            <ShieldAlert className="h-4 w-4 text-amber-500" />
          </div>
          <div className="kpi-value text-amber-600 dark:text-amber-400">
            {fmt(summary.total_liabilities_twd)}
          </div>
          <div className="kpi-sub">
            借款 {fmt(summary.total_margin_loan_twd + summary.total_pledge_loan_twd)} · 利息{' '}
            {fmt(summary.total_accrued_interest_twd)}
          </div>
        </div>

        <div className="kpi-card lg:col-span-3 2xl:col-span-1">
          <div className="kpi-label">
            <span>未實現損益</span>
            <TrendingUp className="h-4 w-4 text-blue-500" />
          </div>
          <div className={`kpi-value ${pnlText(unrealizedPnl)}`}>
            {fmt(unrealizedPnl, true)}
          </div>
          <div className="mt-1.5 flex items-center gap-2 text-xs">
            <span className={`rounded-md px-1.5 py-0.5 font-semibold tabular-nums ${pnlBadge(unrealizedRet)}`}>
              {formatPct(unrealizedRet)}
            </span>
            <span
              className="text-slate-500 dark:text-slate-400 truncate"
              title={
                (summary.est_sell_cost_twd ?? 0) > 0 || risk.margin_accrued_interest_twd > 0
                  ? `已扣除預估賣出稅費 ${fmt(summary.est_sell_cost_twd ?? 0)}${
                      risk.margin_accrued_interest_twd > 0
                        ? ` 及融資累計利息 ${fmt(risk.margin_accrued_interest_twd)}`
                        : ''
                    }`
                  : '已扣除買進及預估賣出手續費與證交稅'
              }
            >
              {(summary.est_sell_cost_twd ?? 0) > 0 || risk.margin_accrued_interest_twd > 0
                ? risk.margin_accrued_interest_twd > 0
                  ? `已扣稅費 ${fmt(summary.est_sell_cost_twd ?? 0)} · 資息 ${fmt(risk.margin_accrued_interest_twd)}`
                  : `已扣預估稅費 ${fmt(summary.est_sell_cost_twd ?? 0)}`
                : '庫存淨報酬率（含稅費）'}
            </span>
          </div>
        </div>

        <div className="kpi-card col-span-2 lg:col-span-3 2xl:col-span-1">
          <div className="kpi-label">
            <div className="flex items-center gap-1.5 min-w-0">
              <span>今日損益</span>
              {summary.day_change_date && (
                <span className="rounded bg-slate-100 dark:bg-slate-800 px-1.5 py-0.5 text-[10px] font-medium text-slate-500 dark:text-slate-400 tabular-nums">
                  {formatSessionDateBadge(summary.day_change_date)}
                </span>
              )}
            </div>
            <Activity className="h-4 w-4 text-emerald-500 shrink-0" />
          </div>
          <div className={`kpi-value ${pnlText(summary.day_change_twd)}`}>
            {fmt(summary.day_change_twd, true)}
          </div>
          <div className="mt-1.5 text-xs">
            <span className={`rounded-md px-1.5 py-0.5 font-semibold tabular-nums ${pnlBadge(summary.day_change_pct)}`}>
              {formatPct(summary.day_change_pct)}
            </span>
          </div>
          <div className="mt-2 pt-2 border-t border-slate-100 dark:border-slate-800/80 flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-[11px] tabular-nums">
            <span className="text-slate-500 dark:text-slate-400">
              台股{' '}
              <span className={`font-semibold ${pnlText(twDayChange)}`}>
                {fmt(twDayChange, true)}
              </span>
            </span>
            <span className="text-slate-500 dark:text-slate-400">
              美股{' '}
              <span className={`font-semibold ${pnlText(usDayChange)}`}>
                {fmt(usDayChange, true)}
              </span>
            </span>
          </div>
        </div>
      </div>

      {/* Leverage Risk Panel */}
      <div
        className={`rounded-2xl border p-5 shadow-sm ${
          risk.alerts.length > 0
            ? 'border-red-500/50 bg-red-500/[0.04] dark:bg-red-950/20'
            : 'border-slate-200 dark:border-slate-800 bg-white dark:bg-[#131C31]'
        }`}
      >
        <div className="flex flex-wrap items-center justify-between gap-2 mb-4">
          <div className="flex items-center gap-2">
            <h2 className="section-title">槓桿風控面板</h2>
            {risk.alerts.length > 0 ? (
              <span className="inline-flex items-center gap-1 rounded-full bg-red-500 px-2.5 py-0.5 text-xs font-semibold text-white">
                <AlertTriangle className="h-3 w-3" /> 警戒紅燈
              </span>
            ) : (
              <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 px-2.5 py-0.5 text-xs font-semibold text-emerald-600 dark:text-emerald-400">
                維持率安全
              </span>
            )}
          </div>
          <div className="text-xs text-slate-500 dark:text-slate-400 tabular-nums">
            預估利息支出：日息 {fmt(risk.est_daily_interest_twd)} / 月息 {fmt(risk.est_monthly_interest_twd)}
          </div>
        </div>

        <div className="grid grid-cols-2 lg:grid-cols-5 gap-3">
          <div className="rounded-xl bg-slate-50 dark:bg-slate-800/60 p-3.5">
            <div className="text-xs text-slate-500 dark:text-slate-400">融資整戶維持率</div>
            <div
              className={`mt-1 text-xl font-bold tabular-nums ${
                risk.alerts.some((a) => a.metric === 'MARGIN_RATIO')
                  ? 'text-red-500'
                  : 'text-slate-900 dark:text-slate-100'
              }`}
            >
              {risk.margin_maintenance_ratio !== null ? `${risk.margin_maintenance_ratio.toFixed(2)}%` : '無融資'}
            </div>
            <div className="mt-1 text-[11px] text-slate-500 dark:text-slate-400 tabular-nums">
              含抵繳有效市值 {fmt(risk.collateral_effective_mv_twd)}
            </div>
          </div>

          <div className="rounded-xl bg-slate-50 dark:bg-slate-800/60 p-3.5">
            <div className="text-xs text-slate-500 dark:text-slate-400">質押維持率</div>
            <div
              className={`mt-1 text-xl font-bold tabular-nums ${
                risk.alerts.some((a) => a.metric === 'PLEDGE_RATIO')
                  ? 'text-red-500'
                  : 'text-slate-900 dark:text-slate-100'
              }`}
            >
              {risk.pledge_maintenance_ratio !== null ? `${risk.pledge_maintenance_ratio.toFixed(2)}%` : '無質押'}
            </div>
            <div className="mt-1 text-[11px] text-slate-500 dark:text-slate-400 tabular-nums">
              質押借款 {fmt(risk.total_pledge_loan_twd)}
            </div>
          </div>

          <div className="rounded-xl bg-slate-50 dark:bg-slate-800/60 p-3.5">
            <div className="text-xs text-slate-500 dark:text-slate-400">距 130% 追繳緩衝跌幅</div>
            <div className="mt-1 text-xl font-bold tabular-nums">
              {risk.margin_buffer_to_130_pct !== null
                ? `${risk.margin_buffer_to_130_pct.toFixed(1)}%`
                : risk.pledge_buffer_to_130_pct !== null
                  ? `${risk.pledge_buffer_to_130_pct.toFixed(1)}%`
                  : '—'}
            </div>
            <div className="mt-1 text-[11px] text-slate-500 dark:text-slate-400">
              {risk.pledge_buffer_to_130_pct !== null && risk.margin_buffer_to_130_pct !== null
                ? `質押緩衝 ${risk.pledge_buffer_to_130_pct.toFixed(1)}%`
                : '擔保品可承受跌幅'}
            </div>
          </div>

          <div className="rounded-xl bg-slate-50 dark:bg-slate-800/60 p-3.5">
            <div className="text-xs text-slate-500 dark:text-slate-400">實質槓桿倍數</div>
            <div className="mt-1 text-xl font-bold tabular-nums">
              {risk.effective_leverage !== null ? `${risk.effective_leverage.toFixed(2)}x` : '—'}
            </div>
            <div className="mt-1 text-[11px] text-slate-500 dark:text-slate-400">總持倉市值 / 淨資產</div>
          </div>

          <div className="rounded-xl bg-slate-50 dark:bg-slate-800/60 p-3.5 col-span-2 lg:col-span-1">
            <div className="text-xs text-slate-500 dark:text-slate-400">累計未實現利息</div>
            <div className="mt-1 text-xl font-bold tabular-nums text-amber-500">
              {fmt(risk.total_accrued_interest_twd)}
            </div>
            <div className="mt-1 text-[11px] text-slate-500 dark:text-slate-400 tabular-nums">
              融資 {fmt(risk.margin_accrued_interest_twd)} · 質押 {fmt(risk.pledge_accrued_interest_twd)}
            </div>
          </div>
        </div>
      </div>

      {/* Main Historical Equity Curve (No Benchmark Overlay per spec) */}
      <div className="card p-4 sm:p-5">
        <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="section-title mr-2">資產走勢</h2>
            <div className="seg">
              {[
                { key: 'net', label: '淨資產' },
                { key: 'mv', label: '總市值' },
              ].map((m) => (
                <button
                  key={m.key}
                  onClick={() => setHistoryMetric(m.key as 'mv' | 'net')}
                  className={`rounded-md px-2.5 py-1 font-medium transition ${
                    historyMetric === m.key
                      ? 'bg-blue-600 text-white'
                      : 'text-slate-600 dark:text-slate-300'
                  }`}
                >
                  {m.label}
                </button>
              ))}
            </div>
          </div>

          <div className="seg">
            {RANGES.map((r) => (
              <button
                key={r}
                onClick={() => setHistoryRange(r)}
                className={`rounded-md px-2.5 py-1 font-medium transition ${
                  historyRange === r
                    ? 'bg-white dark:bg-slate-700 text-blue-600 dark:text-blue-400 shadow-sm'
                    : 'text-slate-600 dark:text-slate-400'
                }`}
              >
                {r === 'ALL' ? '全部' : r}
              </button>
            ))}
          </div>
        </div>

        <div className="h-60 sm:h-80 w-full">
          {isHistoryChartLoading ? (
            <div className="h-full flex flex-col items-center justify-center gap-2 text-sm text-slate-400">
              <Loader2 className="h-5 w-5 animate-spin text-blue-500" />
              <span>載入中…</span>
            </div>
          ) : historyError ? (
            <div className="h-full flex items-center justify-center text-sm text-red-500">
              無法載入歷史資產走勢：{historyError instanceof Error ? historyError.message : '未知錯誤'}
            </div>
          ) : historyChartData.length > 0 ? (
            <ResponsiveContainer width="100%" height="100%">
              <AreaChart data={historyChartData} margin={{ top: 8, right: 12, left: 0, bottom: 0 }}>
                <defs>
                  <linearGradient id="equityGrad" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="5%" stopColor="#3B82F6" stopOpacity={0.35} />
                    <stop offset="95%" stopColor="#3B82F6" stopOpacity={0.0} />
                  </linearGradient>
                </defs>
                <CartesianGrid strokeDasharray="3 3" stroke={gridColor} vertical={false} />
                <XAxis dataKey="date" tick={{ fontSize: 11, fill: axisColor }} minTickGap={30} />
                <YAxis
                  tick={{ fontSize: 11, fill: axisColor }}
                  width={72}
                  tickFormatter={(v) =>
                    Math.abs(v) >= 1_000_000
                      ? `${(v / 1_000_000).toFixed(1)}M`
                      : Math.abs(v) >= 1000
                        ? `${(v / 1000).toFixed(0)}K`
                        : `${v}`
                  }
                />
                <Tooltip
                  contentStyle={tooltipStyle}
                  itemStyle={tooltipItemStyle}
                  labelStyle={tooltipLabelStyle}
                  formatter={(val: number) => [
                    displayCurrency === 'USD'
                      ? `$${val.toLocaleString('zh-TW', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
                      : `NT$ ${Math.round(val).toLocaleString('zh-TW')}`,
                    historyMetric === 'mv' ? '總市值' : '淨資產',
                  ]}
                />
                <Area
                  type="monotone"
                  dataKey="value"
                  stroke="#3B82F6"
                  strokeWidth={2.2}
                  fill="url(#equityGrad)"
                  dot={false}
                  isAnimationActive={false}
                />
              </AreaChart>
            </ResponsiveContainer>
          ) : (
            <div className="h-full flex items-center justify-center text-sm text-slate-400">
              尚無歷史交易資料，請至「交易與匯入」新增紀錄或匯入範例 CSV。
            </div>
          )}
        </div>
      </div>

      {/* Daily P&L Bar Chart */}
      <DailyPnlChartCard
        fxRate={fx}
        liveDayChangeTwd={summary.day_change_twd}
        liveDayChangePct={summary.day_change_pct}
        liveTotalMvTwd={summary.total_market_value_twd}
      />

      {/* Bottom 2-column charts: Multi-dim Allocation + Monthly/Yearly Realized & Dividends */}
      <div className="grid grid-cols-1 xl:grid-cols-2 gap-6">
        {/* Multi-dimensional Allocation */}
        <div className="card p-4 sm:p-5">
          <div className="flex flex-wrap items-center justify-between gap-2 mb-4">
            <h2 className="section-title">多維度資產配置</h2>
            <div className="seg flex-wrap">
              {[
                { key: 'symbol', label: '個股權重' },
                { key: 'market', label: '台股/美股' },
                { key: 'attribute', label: '部位屬性' },
              ].map((t) => (
                <button
                  key={t.key}
                  onClick={() => setAllocTab(t.key as typeof allocTab)}
                  className={`rounded-md px-2.5 py-1 font-medium transition ${
                    allocTab === t.key
                      ? 'bg-blue-600 text-white'
                      : 'text-slate-600 dark:text-slate-300'
                  }`}
                >
                  {t.label}
                </button>
              ))}
            </div>
          </div>

          {allocSlices.length > 0 ? (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 items-center">
              <div className="h-64">
                <ResponsiveContainer width="100%" height="100%">
                  <PieChart>
                    <Pie
                      data={allocSlices}
                      dataKey="value_twd"
                      nameKey="label"
                      cx="50%"
                      cy="50%"
                      innerRadius={44}
                      outerRadius={76}
                      paddingAngle={2}
                      isAnimationActive={false}
                      label={({ name, percent }) =>
                        percent >= 0.04 ? `${name} ${(percent * 100).toFixed(0)}%` : ''
                      }
                      labelLine={false}
                    >
                      {allocSlices.map((_, idx) => (
                        <Cell key={idx} fill={PIE_COLORS[idx % PIE_COLORS.length]} />
                      ))}
                    </Pie>
                    <Tooltip
                      contentStyle={tooltipStyle}
                      itemStyle={tooltipItemStyle}
                      labelStyle={tooltipLabelStyle}
                      formatter={(v: number, name: string) => [fmt(v), name]}
                    />
                  </PieChart>
                </ResponsiveContainer>
              </div>
              <div className="space-y-2 max-h-60 overflow-y-auto pr-1">
                {allocSlices.map((s, idx) => (
                  <div key={s.label} className="flex items-center justify-between text-xs gap-2">
                    <div className="flex items-center gap-2 min-w-0">
                      <span
                        className="h-2.5 w-2.5 rounded-full shrink-0"
                        style={{ backgroundColor: PIE_COLORS[idx % PIE_COLORS.length] }}
                      />
                      <span className="truncate font-medium">{s.label}</span>
                    </div>
                    <div className="text-right tabular-nums shrink-0">
                      <span className="font-semibold">{s.pct.toFixed(1)}%</span>
                      <span className="ml-2 text-slate-500 dark:text-slate-400">{fmt(s.value_twd)}</span>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          ) : (
            <div className="h-60 flex items-center justify-center text-sm text-slate-400">尚無持倉配置資料</div>
          )}
        </div>

        {/* Realized PnL + Dividends Bar Chart */}
        <div className="card p-4 sm:p-5">
          <div className="flex items-center justify-between gap-2 mb-4">
            <h2 className="section-title">已實現損益與股利現金流</h2>
            <div className="seg">
              <button
                onClick={() => setStatsGranularity('monthly')}
                className={`rounded-md px-2.5 py-1 font-medium transition ${
                  statsGranularity === 'monthly' ? 'bg-blue-600 text-white' : 'text-slate-600 dark:text-slate-300'
                }`}
              >
                按月
              </button>
              <button
                onClick={() => setStatsGranularity('yearly')}
                className={`rounded-md px-2.5 py-1 font-medium transition ${
                  statsGranularity === 'yearly' ? 'bg-blue-600 text-white' : 'text-slate-600 dark:text-slate-300'
                }`}
              >
                按年
              </button>
            </div>
          </div>

          <div className="h-60">
            {isRealizedChartLoading ? (
              <div className="h-full flex flex-col items-center justify-center gap-2 text-sm text-slate-400">
                <Loader2 className="h-5 w-5 animate-spin text-blue-500" />
                <span>載入中…</span>
              </div>
            ) : realizedError ? (
              <div className="h-full flex items-center justify-center text-sm text-red-500">
                無法載入已實現統計：{realizedError instanceof Error ? realizedError.message : '未知錯誤'}
              </div>
            ) : realizedChartData.length > 0 ? (
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={realizedChartData} margin={{ top: 8, right: 8, left: 0, bottom: 0 }}>
                  <CartesianGrid strokeDasharray="3 3" stroke={gridColor} vertical={false} />
                  <XAxis dataKey="period" tick={{ fontSize: 11, fill: axisColor }} />
                  <YAxis
                    tick={{ fontSize: 11, fill: axisColor }}
                    width={64}
                    tickFormatter={(v) =>
                      Math.abs(v) >= 1000
                        ? `${(v / 1000).toFixed(0)}K`
                        : `${v}`
                    }
                  />
                  <Tooltip
                    contentStyle={tooltipStyle}
                    itemStyle={tooltipItemStyle}
                    labelStyle={tooltipLabelStyle}
                    formatter={(val: number, name: string) => [
                      displayCurrency === 'USD'
                        ? `${val > 0 ? '+' : val < 0 ? '-' : ''}$${Math.abs(val).toLocaleString('zh-TW', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
                        : `${val > 0 ? '+' : val < 0 ? '-' : ''}NT$ ${Math.round(Math.abs(val)).toLocaleString('zh-TW')}`,
                      name === 'realized_display' ? '已實現損益' : '現金股利',
                    ]}
                  />
                  <Legend
                    formatter={(v) => (v === 'realized_display' ? '已實現損益' : '現金股利')}
                    wrapperStyle={{ fontSize: '12px', color: tooltipTextColor }}
                  />
                  <Bar
                    dataKey="realized_display"
                    fill={upColorHex}
                    radius={[4, 4, 0, 0]}
                    isAnimationActive={false}
                  >
                    {realizedChartData.map((b, idx) => (
                      <Cell key={idx} fill={b.realized_display >= 0 ? upColorHex : downColorHex} />
                    ))}
                  </Bar>
                  <Bar
                    dataKey="dividend_display"
                    fill="#F59E0B"
                    radius={[4, 4, 0, 0]}
                    isAnimationActive={false}
                  />
                </BarChart>
              </ResponsiveContainer>
            ) : (
              <div className="h-full flex items-center justify-center text-sm text-slate-400">
                尚無已實現損益或現金股利紀錄
              </div>
            )}
          </div>
        </div>
      </div>
      </div>
    </div>
  )
}
