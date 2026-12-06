import React, { useEffect, useMemo, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import {
  Area,
  AreaChart,
  CartesianGrid,
  Legend,
  Line,
  LineChart,
  ReferenceLine,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts'
import {
  Activity,
  ArrowLeftRight,
  BarChart3,
  BookOpen,
  Calendar,
  Coins,
  Landmark,
  Loader2,
  Scale,
  Search,
  ShieldCheck,
  Wallet,
} from 'lucide-react'
import { api } from '../api/client'
import type { StockSearchItem } from '../types/api'
import { useTheme } from '../context/ThemeContext'
import { usePreferences } from '../context/PreferencesContext'
import { useChartPreference } from '../hooks/useChartPreference'
import { formatPct } from '../utils/format'
import { formatCompactCurrency } from '../utils/marketHours'

const PRESETS = [
  { symbol: '^TWII', label: '台灣加權指數 (^TWII)' },
  { symbol: '0050.TW', label: '元大台灣50 (0050.TW)' },
  { symbol: '^GSPC', label: 'S&P 500 (^GSPC)' },
  { symbol: '^SOX', label: '費城半導體 (^SOX)' },
]

const RANGES = ['1M', '3M', '6M', 'YTD', '1Y', 'ALL'] as const
type RangeKey = (typeof RANGES)[number]

type ChartMode = 'return' | 'value' | 'excess' | 'drawdown'

const isRangeKey = (v: unknown): v is RangeKey =>
  typeof v === 'string' && (RANGES as readonly string[]).includes(v)
const isChartMode = (v: unknown): v is ChartMode =>
  v === 'return' || v === 'value' || v === 'excess' || v === 'drawdown'
const isNonEmptyString = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0

function fmtOptPct(val: number | null | undefined, signed = false): string {
  if (val === null || val === undefined || Number.isNaN(val)) return '—'
  if (signed) return formatPct(val)
  return `${val.toFixed(2)}%`
}

function fmtOptNum(val: number | null | undefined, digits = 2): string {
  if (val === null || val === undefined || Number.isNaN(val)) return '—'
  return val.toFixed(digits)
}

export const BenchmarkPage: React.FC = () => {
  const { theme } = useTheme()
  const {
    displayCurrency,
    pnlText,
    formatVal,
    convertVal,
    upColorHex,
    downColorHex,
    refetchIntervalMs,
  } = usePreferences()
  const [symbol, setSymbol] = useChartPreference<string>(
    'benchmark_symbol',
    '^TWII',
    isNonEmptyString
  )
  const [customInput, setCustomInput] = useState('')
  const [benchSuggestions, setBenchSuggestions] = useState<StockSearchItem[]>([])
  const [showBenchSuggestions, setShowBenchSuggestions] = useState(false)
  const [range, setRange] = useChartPreference<RangeKey>('benchmark_range', 'ALL', isRangeKey)

  useEffect(() => {
    const q = customInput.trim()
    if (!q) {
      setBenchSuggestions([])
      return
    }
    let cancelled = false
    const timer = window.setTimeout(async () => {
      try {
        const items = await api.searchStocks(q, 8, true)
        if (!cancelled) setBenchSuggestions(items)
      } catch {
        if (!cancelled) setBenchSuggestions([])
      }
    }, 200)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [customInput])
  const [chartMode, setChartMode] = useChartPreference<ChartMode>(
    'benchmark_chart_mode',
    'return',
    isChartMode
  )

  const { data: summary } = useQuery({
    queryKey: ['portfolio-summary'],
    queryFn: () => api.getSummary(false),
    staleTime: 30 * 1000,
    refetchInterval: refetchIntervalMs,
  })

  const { data: rawData, isLoading, error } = useQuery({
    queryKey: ['portfolio-benchmark', symbol, range],
    queryFn: () => api.getBenchmark(symbol, range, false),
    staleTime: 60 * 1000,
    refetchInterval: refetchIntervalMs,
    refetchOnWindowFocus: true,
  })

  const isChartLoading = isLoading
  const data = rawData
  const benchmarkNotFound =
    error instanceof Error &&
    (error.message.startsWith('找不到此股票') || error.message.startsWith('找不到用戶')) &&
    customInput.trim().toUpperCase() === symbol.trim().toUpperCase()

  const fx = summary?.usd_twd_rate ?? 32.0
  const fmt = (v: number, showSign = false) => formatVal(v, fx, showSign)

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

  const applyCustom = (e: React.FormEvent) => {
    e.preventDefault()
    const trimmed = customInput.trim()
    if (trimmed) {
      setShowBenchSuggestions(false)
      setSymbol(trimmed)
    }
  }

  const valueChartData = useMemo(
    () =>
      (data?.points || []).map((pt) => ({
        date: pt.date,
        portfolio_val: convertVal(pt.portfolio_value_twd, fx),
        shadow_val: convertVal(pt.shadow_value_twd, fx),
      })),
    [data, fx, convertVal]
  )

  const betterMdd =
    data !== undefined && data.portfolio_max_drawdown_pct >= data.benchmark_max_drawdown_pct

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <div className="flex flex-wrap items-center gap-2.5">
            <h1 className="page-title flex items-center gap-2">
              <BarChart3 className="h-6 w-6 text-blue-500" />
              績效對比
            </h1>
            <span className="inline-flex items-center gap-1 rounded-full border border-indigo-500/30 bg-indigo-500/10 px-2.5 py-0.5 text-[11px] font-semibold text-indigo-600 dark:text-indigo-400">
              <ShieldCheck className="h-3.5 w-3.5" />
              影子投組模擬法 (Shadow Portfolio)
            </span>
          </div>
          <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
            將真實帳戶的每一筆自有資金進出，於完全相同的日期與台幣金額同步模擬買賣基準標的（雙邊一律採不含息口徑），真實對比「主動操作」與「同期改買大盤」的績效差距
          </p>
        </div>
      </div>

      {/* Benchmark Selector Bar */}
      <div className="card p-3.5 sm:p-4 flex flex-col sm:flex-row sm:flex-wrap sm:items-center justify-between gap-2.5 sm:gap-3">
        <div className="flex items-center gap-1.5 sm:gap-2 overflow-x-auto no-scrollbar sm:flex-wrap pb-0.5 sm:pb-0">
          {PRESETS.map((p) => (
            <button
              key={p.symbol}
              onClick={() => {
                setSymbol(p.symbol)
                setCustomInput('')
              }}
              className={`shrink-0 rounded-xl px-2.5 sm:px-3 py-1.5 text-[11px] sm:text-xs font-medium transition border ${
                symbol === p.symbol
                  ? 'bg-blue-600 text-white border-blue-600'
                  : 'border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800'
              }`}
            >
              {p.label}
            </button>
          ))}
        </div>

        <form onSubmit={applyCustom} className="flex items-center gap-2 w-full sm:w-auto">
          <div className="relative flex-1 sm:flex-initial">
            <Search className="h-3.5 w-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={customInput}
              onFocus={() => setShowBenchSuggestions(true)}
              onBlur={() => setTimeout(() => setShowBenchSuggestions(false), 150)}
              onChange={(e) => {
                setCustomInput(e.target.value)
                setShowBenchSuggestions(true)
              }}
              placeholder="自訂代號或名稱 (如 QQQ, 0050, 台積電)"
              className="w-full sm:w-60 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 pl-8 pr-3 py-1.5 text-xs"
            />
            {showBenchSuggestions && benchSuggestions.length > 0 && (
              <div className="absolute left-0 right-0 sm:left-auto sm:right-0 z-20 mt-1 sm:w-72 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 shadow-lg overflow-hidden">
                {benchSuggestions.map((s) => (
                  <button
                    key={`${s.symbol}-${s.market}`}
                    type="button"
                    onMouseDown={() => {
                      const nextSym = s.market === 'TW' && !s.symbol.startsWith('^') ? s.symbol : s.symbol
                      setCustomInput(s.name && s.name !== s.symbol ? `${s.symbol} ${s.name}` : s.symbol)
                      setSymbol(nextSym)
                      setShowBenchSuggestions(false)
                    }}
                    className="w-full flex items-center justify-between px-3 py-2.5 sm:py-2 text-xs hover:bg-slate-100 dark:hover:bg-slate-800 text-left"
                  >
                    <span className="truncate pr-2">
                      <strong className="font-semibold">{s.symbol}</strong>{' '}
                      <span className="text-slate-500 dark:text-slate-400">
                        {s.name !== s.symbol ? s.name : ''}
                      </span>
                    </span>
                    <span className="shrink-0 text-[10px] text-slate-400">
                      {s.market} {s.is_etf ? '· ETF' : ''}
                    </span>
                  </button>
                ))}
              </div>
            )}
          </div>
          <button
            type="submit"
            className="shrink-0 rounded-xl bg-slate-800 dark:bg-slate-700 text-white px-3.5 py-2 sm:py-1.5 text-xs font-medium hover:bg-slate-700 active:scale-95 transition"
          >
            套用
          </button>
        </form>
        {benchmarkNotFound && (
          <p role="alert" className="basis-full text-xs text-red-500">
            {error instanceof Error ? error.message : '找不到此股票，請確認代號後再試'}
          </p>
        )}
      </div>

      {/* Mobile Version A: 4-Column Dense KPI Strip (Phones Only) */}
      <div className="md:hidden -mx-3 sm:-mx-4 grid grid-cols-4 bg-white dark:bg-[#131C31] border-y border-slate-200 dark:border-slate-800 divide-x divide-slate-200 dark:divide-slate-800 tabular-nums">
        <div className="px-1.5 py-2.5 text-center">
          <div className="text-[9.5px] text-slate-400">我的報酬</div>
          <div className={`text-[12.5px] font-bold mt-0.5 truncate ${pnlText(data?.portfolio_period_return_pct ?? 0)}`}>
            {data ? formatPct(data.portfolio_period_return_pct) : '—'}
          </div>
        </div>
        <div className="px-1.5 py-2.5 text-center">
          <div className="text-[9.5px] text-slate-400 truncate">影子基準</div>
          <div className={`text-[12.5px] font-bold mt-0.5 truncate ${pnlText(data?.benchmark_period_return_pct ?? 0)}`}>
            {data ? formatPct(data.benchmark_period_return_pct) : '—'}
          </div>
        </div>
        <div className="px-1.5 py-2.5 text-center">
          <div className="text-[9.5px] text-slate-400">超額損益</div>
          <div className={`text-[12.5px] font-bold mt-0.5 truncate ${pnlText(data?.excess_value_twd ?? 0)}`}>
            {data ? formatCompactCurrency(data.excess_value_twd, displayCurrency, fx, true, true) : '—'}
          </div>
        </div>
        <div className="px-1.5 py-2.5 text-center">
          <div className="text-[9.5px] text-slate-400">最大回撤</div>
          <div className="text-[12.5px] font-bold mt-0.5 text-amber-500 truncate">
            {data ? `${data.portfolio_max_drawdown_pct.toFixed(1)}%` : '—'}
          </div>
        </div>
      </div>

      {/* Tablet & Desktop 4 Core KPI Comparison Cards */}
      <div className="hidden md:grid md:grid-cols-2 xl:grid-cols-4 gap-3.5 lg:gap-4">
        <div className="card p-3.5 sm:p-5 min-w-0">
          <div className="text-[11px] sm:text-xs text-slate-500 dark:text-slate-400 truncate">
            我的投資組合（不含息）
          </div>
          <div className={`mt-1.5 sm:mt-2 text-lg sm:text-2xl font-bold tabular-nums truncate ${pnlText(data?.portfolio_period_return_pct ?? 0)}`}>
            {data ? formatPct(data.portfolio_period_return_pct) : '—'}
          </div>
          <div className="mt-1 sm:mt-1.5 text-[10px] sm:text-[11px] text-slate-500 dark:text-slate-400 tabular-nums truncate">
            期末 {data ? fmt(data.portfolio_final_value_twd) : '—'} · XIRR{' '}
            {fmtOptPct(data?.portfolio_xirr_pct, true)}
          </div>
        </div>

        <div className="card p-3.5 sm:p-5 min-w-0">
          <div className="text-[11px] sm:text-xs text-slate-500 dark:text-slate-400 truncate">
            影子：{data?.benchmark_name || symbol}
          </div>
          <div className={`mt-1.5 sm:mt-2 text-lg sm:text-2xl font-bold tabular-nums truncate ${pnlText(data?.benchmark_period_return_pct ?? 0)}`}>
            {data ? formatPct(data.benchmark_period_return_pct) : '—'}
          </div>
          <div className="mt-1 sm:mt-1.5 text-[10px] sm:text-[11px] text-slate-500 dark:text-slate-400 tabular-nums truncate">
            模擬 {data ? fmt(data.shadow_final_value_twd) : '—'} · XIRR{' '}
            {fmtOptPct(data?.shadow_xirr_pct, true)}
          </div>
        </div>

        <div className="card p-3.5 sm:p-5 min-w-0">
          <div className="text-[11px] sm:text-xs text-slate-500 dark:text-slate-400 truncate">實質超額損益 & Alpha</div>
          <div className={`mt-1.5 sm:mt-2 text-lg sm:text-2xl font-bold tabular-nums truncate ${pnlText(data?.excess_value_twd ?? 0)}`}>
            {data ? fmt(data.excess_value_twd, true) : '—'}
          </div>
          <div className="mt-1 sm:mt-1.5 text-[10px] sm:text-[11px] text-slate-500 dark:text-slate-400 tabular-nums truncate">
            Alpha{' '}
            <strong className={pnlText(data?.alpha_pct ?? 0)}>
              {data ? formatPct(data.alpha_pct) : '—'}
            </strong>
            <span className="hidden sm:inline">
              {data ? (data.excess_value_twd >= 0 ? ' · 勝過同期買基準' : ' · 落後同期買基準') : ''}
            </span>
          </div>
        </div>

        <div className="card p-3.5 sm:p-5 min-w-0">
          <div className="text-[11px] sm:text-xs text-slate-500 dark:text-slate-400 truncate">最大回撤 (MDD)</div>
          <div className="mt-1.5 sm:mt-2 flex flex-wrap items-baseline gap-1.5 sm:gap-2 tabular-nums">
            <span className="text-lg sm:text-2xl font-bold text-amber-500">
              {data ? `${data.portfolio_max_drawdown_pct.toFixed(2)}%` : '—'}
            </span>
            <span className="text-[11px] sm:text-xs text-slate-400">
              vs {data ? `${data.benchmark_max_drawdown_pct.toFixed(2)}%` : '—'}
            </span>
          </div>
          <div className="mt-1 sm:mt-1.5 text-[10px] sm:text-[11px] text-slate-500 dark:text-slate-400 truncate">
            {data
              ? `${betterMdd ? '回撤優於基準' : '回撤大於基準'}${data.cash_flow_events_count > 0 ? ` · ${data.cash_flow_events_count} 筆資金流` : ''}`
              : '區間最大高點跌幅'}
          </div>
        </div>
      </div>

      {/* Main Chart Card */}
      <div className="card p-3.5 sm:p-5">
        <div className="flex flex-col sm:flex-row sm:flex-wrap sm:items-center justify-between gap-2.5 mb-2">
          <div className="inline-flex max-w-full overflow-x-auto no-scrollbar rounded-lg bg-slate-100 dark:bg-slate-800 p-0.5 text-[11px] sm:text-xs">
            {[
              { key: 'return' as const, label: '累計報酬率 (%)' },
              {
                key: 'value' as const,
                label: `資產價值 (${displayCurrency === 'USD' ? 'USD' : 'TWD'})`,
              },
              { key: 'excess' as const, label: '超額報酬 (Alpha)' },
              { key: 'drawdown' as const, label: '歷史回撤' },
            ].map((m) => (
              <button
                key={m.key}
                onClick={() => setChartMode(m.key)}
                className={`shrink-0 rounded-md px-2.5 py-1.5 sm:py-1 font-medium transition ${
                  chartMode === m.key
                    ? 'bg-blue-600 text-white shadow-sm'
                    : 'text-slate-600 dark:text-slate-300'
                }`}
              >
                {m.label}
              </button>
            ))}
          </div>

          <div className="sm:ml-auto shrink-0 grid grid-cols-6 sm:inline-flex rounded-lg bg-slate-100 dark:bg-slate-800 p-0.5 text-[11px] sm:text-xs">
            {RANGES.map((r) => (
              <button
                key={r}
                onClick={() => setRange(r)}
                className={`rounded-md px-2 sm:px-2.5 py-1 font-medium transition text-center ${
                  range === r
                    ? 'bg-white dark:bg-slate-700 text-blue-600 dark:text-blue-400 shadow-sm'
                    : 'text-slate-600 dark:text-slate-400'
                }`}
              >
                {r === 'ALL' ? '全部' : r}
              </button>
            ))}
          </div>
        </div>

        {data?.start_date && data?.end_date ? (
          <div className="mb-3 flex items-center gap-1 text-[11px] text-slate-500 dark:text-slate-400 tabular-nums">
            <Calendar className="h-3.5 w-3.5 shrink-0" />
            <span>
              {data.start_date} ~ {data.end_date}（{data.trading_days} 個交易日）
            </span>
          </div>
        ) : (
          <div className="mb-2" />
        )}

        <div className="h-64 sm:h-96">
          {isChartLoading ? (
            <div className="h-full flex flex-col items-center justify-center gap-2 text-sm text-slate-400">
              <Loader2 className="h-5 w-5 animate-spin text-blue-500" />
              <span>載入中…</span>
            </div>
          ) : error ? (
            <div className="h-full flex items-center justify-center text-sm text-red-500">
              無法取得基準資料：{error instanceof Error ? error.message : '未知錯誤'}
            </div>
          ) : data && data.points.length > 0 ? (
            <ResponsiveContainer width="100%" height="100%">
              {chartMode === 'return' ? (
                <LineChart data={data.points} margin={{ top: 10, right: 16, left: 0, bottom: 0 }}>
                  <CartesianGrid strokeDasharray="3 3" stroke={gridColor} vertical={false} />
                  <XAxis dataKey="date" tick={{ fontSize: 11, fill: axisColor }} minTickGap={30} />
                  <YAxis tick={{ fontSize: 11, fill: axisColor }} tickFormatter={(v) => `${v}%`} width={58} />
                  <ReferenceLine y={0} stroke={axisColor} strokeDasharray="4 4" />
                  <Tooltip
                    contentStyle={tooltipStyle}
                    itemStyle={tooltipItemStyle}
                    labelStyle={tooltipLabelStyle}
                    formatter={(v: number, name: string) => [
                      `${v > 0 ? '+' : ''}${v.toFixed(2)}%`,
                      name === 'portfolio_return_pct'
                        ? '我的投資組合'
                        : `影子投組 (${data.benchmark_name})`,
                    ]}
                  />
                  <Legend
                    formatter={(v) =>
                      v === 'portfolio_return_pct'
                        ? '我的投資組合'
                        : `影子投組 (${data.benchmark_name})`
                    }
                    wrapperStyle={{ fontSize: '12px', color: tooltipTextColor }}
                  />
                  <Line
                    type="monotone"
                    dataKey="portfolio_return_pct"
                    stroke={upColorHex}
                    strokeWidth={2.4}
                    dot={false}
                    isAnimationActive={false}
                  />
                  <Line
                    type="monotone"
                    dataKey="benchmark_return_pct"
                    stroke="#3B82F6"
                    strokeWidth={2}
                    strokeDasharray="5 3"
                    dot={false}
                    isAnimationActive={false}
                  />
                </LineChart>
              ) : chartMode === 'value' ? (
                <LineChart data={valueChartData} margin={{ top: 10, right: 16, left: 0, bottom: 0 }}>
                  <CartesianGrid strokeDasharray="3 3" stroke={gridColor} vertical={false} />
                  <XAxis dataKey="date" tick={{ fontSize: 11, fill: axisColor }} minTickGap={30} />
                  <YAxis
                    tick={{ fontSize: 11, fill: axisColor }}
                    width={68}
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
                    formatter={(val: number, name: string) => [
                      displayCurrency === 'USD'
                        ? `$${val.toLocaleString('zh-TW', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
                        : `NT$ ${Math.round(val).toLocaleString('zh-TW')}`,
                      name === 'portfolio_val'
                        ? '真實投組總價值'
                        : `影子投組模擬價值 (${data.benchmark_name})`,
                    ]}
                  />
                  <Legend
                    formatter={(v) =>
                      v === 'portfolio_val'
                        ? '真實投組總價值'
                        : `影子投組模擬價值 (${data.benchmark_name})`
                    }
                    wrapperStyle={{ fontSize: '12px', color: tooltipTextColor }}
                  />
                  <Line
                    type="monotone"
                    dataKey="portfolio_val"
                    stroke={upColorHex}
                    strokeWidth={2.4}
                    dot={false}
                    isAnimationActive={false}
                  />
                  <Line
                    type="monotone"
                    dataKey="shadow_val"
                    stroke="#3B82F6"
                    strokeWidth={2}
                    strokeDasharray="5 3"
                    dot={false}
                    isAnimationActive={false}
                  />
                </LineChart>
              ) : chartMode === 'excess' ? (
                <AreaChart data={data.points} margin={{ top: 10, right: 16, left: 0, bottom: 0 }}>
                  <defs>
                    <linearGradient id="alphaGrad" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="5%" stopColor="#6366F1" stopOpacity={0.35} />
                      <stop offset="95%" stopColor="#6366F1" stopOpacity={0.02} />
                    </linearGradient>
                  </defs>
                  <CartesianGrid strokeDasharray="3 3" stroke={gridColor} vertical={false} />
                  <XAxis dataKey="date" tick={{ fontSize: 11, fill: axisColor }} minTickGap={30} />
                  <YAxis tick={{ fontSize: 11, fill: axisColor }} tickFormatter={(v) => `${v}%`} width={58} />
                  <ReferenceLine y={0} stroke={axisColor} strokeDasharray="4 4" />
                  <Tooltip
                    contentStyle={tooltipStyle}
                    itemStyle={tooltipItemStyle}
                    labelStyle={tooltipLabelStyle}
                    formatter={(v: number) => [
                      `${v > 0 ? '+' : ''}${v.toFixed(2)}%`,
                      '超額報酬 (真實 − 影子投組)',
                    ]}
                  />
                  <Legend
                    formatter={() => '累計超額報酬 (Alpha)'}
                    wrapperStyle={{ fontSize: '12px', color: tooltipTextColor }}
                  />
                  <Area
                    type="monotone"
                    dataKey="excess_return_pct"
                    stroke="#6366F1"
                    strokeWidth={2.2}
                    fill="url(#alphaGrad)"
                    dot={false}
                    isAnimationActive={false}
                  />
                </AreaChart>
              ) : (
                <AreaChart data={data.points} margin={{ top: 10, right: 16, left: 0, bottom: 0 }}>
                  <defs>
                    <linearGradient id="portDdGrad" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="5%" stopColor={downColorHex} stopOpacity={0.28} />
                      <stop offset="95%" stopColor={downColorHex} stopOpacity={0.02} />
                    </linearGradient>
                  </defs>
                  <CartesianGrid strokeDasharray="3 3" stroke={gridColor} vertical={false} />
                  <XAxis dataKey="date" tick={{ fontSize: 11, fill: axisColor }} minTickGap={30} />
                  <YAxis tick={{ fontSize: 11, fill: axisColor }} tickFormatter={(v) => `${v}%`} width={58} />
                  <ReferenceLine y={0} stroke={axisColor} strokeDasharray="4 4" />
                  <Tooltip
                    contentStyle={tooltipStyle}
                    itemStyle={tooltipItemStyle}
                    labelStyle={tooltipLabelStyle}
                    formatter={(v: number, name: string) => [
                      `${v.toFixed(2)}%`,
                      name === 'portfolio_drawdown_pct' ? '我的投資組合回撤' : `${data.benchmark_name} 回撤`,
                    ]}
                  />
                  <Legend
                    formatter={(v) =>
                      v === 'portfolio_drawdown_pct' ? '我的投資組合回撤' : `${data.benchmark_name} 回撤`
                    }
                    wrapperStyle={{ fontSize: '12px', color: tooltipTextColor }}
                  />
                  <Area
                    type="monotone"
                    dataKey="portfolio_drawdown_pct"
                    stroke={downColorHex}
                    strokeWidth={2.2}
                    fill="url(#portDdGrad)"
                    dot={false}
                    isAnimationActive={false}
                  />
                  <Line
                    type="monotone"
                    dataKey="benchmark_drawdown_pct"
                    stroke="#3B82F6"
                    strokeWidth={1.8}
                    strokeDasharray="5 3"
                    dot={false}
                    isAnimationActive={false}
                  />
                </AreaChart>
              )}
            </ResponsiveContainer>
          ) : (
            <div className="h-full flex items-center justify-center text-sm text-slate-400">
              尚無足夠的歷史交易區間可供對比
            </div>
          )}
        </div>
      </div>

      {/* Quantitative Comparison Table & Relative Risk Card */}
      {data && data.points.length > 0 && (
        <div className="grid grid-cols-1 xl:grid-cols-3 gap-6">
          <div className="xl:col-span-2 card p-4 sm:p-5">
            <h2 className="text-base font-bold mb-3">真實投組 vs 影子投組 完整指標對比</h2>
            <div className="overflow-x-auto">
              <table className="w-full min-w-[320px] text-xs sm:text-sm">
                <thead className="border-b border-slate-200 dark:border-slate-800 text-[11px] sm:text-xs text-slate-500 dark:text-slate-400">
                  <tr>
                    <th className="py-2.5 pr-2 text-left font-medium whitespace-nowrap">指標項目</th>
                    <th className="py-2.5 px-2 text-right font-medium whitespace-nowrap">我的投組</th>
                    <th className="py-2.5 pl-2 text-right font-medium whitespace-nowrap">影子 ({data.benchmark_symbol})</th>
                    <th className="py-2.5 text-left pl-6 font-medium hidden md:table-cell">解讀說明</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200/70 dark:divide-slate-800 tabular-nums">
                  <tr>
                    <td className="py-2.5 font-medium">期末總價值（不含息）</td>
                    <td className="py-2.5 text-right font-semibold">
                      {fmt(data.portfolio_final_value_twd)}
                    </td>
                    <td className="py-2.5 text-right font-semibold">
                      {fmt(data.shadow_final_value_twd)}
                    </td>
                    <td className="py-2.5 pl-6 text-xs text-slate-500 dark:text-slate-400 hidden sm:table-cell">
                      同期淨投入 {fmt(data.net_invested_twd)}；差額即實質超額損益
                    </td>
                  </tr>
                  <tr>
                    <td className="py-2.5 font-medium">區間累計損益</td>
                    <td className={`py-2.5 text-right font-semibold ${pnlText(data.portfolio_profit_twd)}`}>
                      {fmt(data.portfolio_profit_twd, true)}
                    </td>
                    <td className={`py-2.5 text-right font-semibold ${pnlText(data.shadow_profit_twd)}`}>
                      {fmt(data.shadow_profit_twd, true)}
                    </td>
                    <td className="py-2.5 pl-6 text-xs text-slate-500 dark:text-slate-400 hidden sm:table-cell">
                      期末總價值扣除同期淨投入自有資金
                    </td>
                  </tr>
                  <tr>
                    <td className="py-2.5 font-medium">影子口徑報酬率 (Modified Dietz)</td>
                    <td className={`py-2.5 text-right font-semibold ${pnlText(data.portfolio_period_return_pct)}`}>
                      {formatPct(data.portfolio_period_return_pct)}
                    </td>
                    <td className={`py-2.5 text-right font-semibold ${pnlText(data.benchmark_period_return_pct)}`}>
                      {formatPct(data.benchmark_period_return_pct)}
                    </td>
                    <td className="py-2.5 pl-6 text-xs text-slate-500 dark:text-slate-400 hidden sm:table-cell">
                      以相同時間加權平均本金計算，消除加減碼灌水
                    </td>
                  </tr>
                  <tr>
                    <td className="py-2.5 font-medium">資金加權年化報酬率 (XIRR)</td>
                    <td className={`py-2.5 text-right font-semibold ${pnlText(data.portfolio_xirr_pct ?? 0)}`}>
                      {fmtOptPct(data.portfolio_xirr_pct, true)}
                    </td>
                    <td className={`py-2.5 text-right font-semibold ${pnlText(data.shadow_xirr_pct ?? 0)}`}>
                      {fmtOptPct(data.shadow_xirr_pct, true)}
                    </td>
                    <td className="py-2.5 pl-6 text-xs text-slate-500 dark:text-slate-400 hidden sm:table-cell">
                      計入每筆資金進出時間點之內部年化報酬率（滿 30 天）
                    </td>
                  </tr>
                  <tr>
                    <td className="py-2.5 font-medium">最大回撤 (Max Drawdown)</td>
                    <td className="py-2.5 text-right font-semibold text-amber-500">
                      {data.portfolio_max_drawdown_pct.toFixed(2)}%
                    </td>
                    <td className="py-2.5 text-right font-semibold text-slate-600 dark:text-slate-300">
                      {data.benchmark_max_drawdown_pct.toFixed(2)}%
                    </td>
                    <td className="py-2.5 pl-6 text-xs text-slate-500 dark:text-slate-400 hidden sm:table-cell">
                      從高點至後續低點的最大跌幅（越接近 0% 越抗跌）
                    </td>
                  </tr>
                  <tr>
                    <td className="py-2.5 font-medium">年化波動率 / 夏普比率</td>
                    <td className="py-2.5 text-right font-semibold">
                      {fmtOptPct(data.portfolio_volatility_pct)} / {fmtOptNum(data.portfolio_sharpe)}
                    </td>
                    <td className="py-2.5 text-right font-semibold">
                      {fmtOptPct(data.benchmark_volatility_pct)} / {fmtOptNum(data.benchmark_sharpe)}
                    </td>
                    <td className="py-2.5 pl-6 text-xs text-slate-500 dark:text-slate-400 hidden sm:table-cell">
                      淨值年化震盪幅度與風險調整報酬（Rf = 1.5%）
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
          </div>

          <div className="card p-4 sm:p-5 flex flex-col justify-between gap-4">
            <div className="space-y-3">
              <h2 className="text-base font-bold">相對基準風險指標</h2>
              <div className="grid grid-cols-2 gap-3 tabular-nums">
                <div className="rounded-xl bg-slate-50 dark:bg-slate-900/50 p-3">
                  <div className="text-[11px] text-slate-500 dark:text-slate-400">貝他係數 (Beta)</div>
                  <div className="mt-1 text-lg font-bold">{fmtOptNum(data.beta)}</div>
                  <div className="text-[10px] text-slate-400 mt-0.5">基準波動 1% 之敏感度</div>
                </div>
                <div className="rounded-xl bg-slate-50 dark:bg-slate-900/50 p-3">
                  <div className="text-[11px] text-slate-500 dark:text-slate-400">單日勝率</div>
                  <div className="mt-1 text-lg font-bold">
                    {data.win_rate_pct !== null && data.win_rate_pct !== undefined
                      ? `${data.win_rate_pct.toFixed(1)}%`
                      : '—'}
                  </div>
                  <div className="text-[10px] text-slate-400 mt-0.5">單日漲幅勝過基準比例</div>
                </div>
                <div className="rounded-xl bg-slate-50 dark:bg-slate-900/50 p-3">
                  <div className="text-[11px] text-slate-500 dark:text-slate-400">追蹤誤差 (TE)</div>
                  <div className="mt-1 text-lg font-bold">{fmtOptPct(data.tracking_error_pct)}</div>
                  <div className="text-[10px] text-slate-400 mt-0.5">超額報酬年化波動</div>
                </div>
                <div className="rounded-xl bg-slate-50 dark:bg-slate-900/50 p-3">
                  <div className="text-[11px] text-slate-500 dark:text-slate-400">資訊比率 (IR)</div>
                  <div className="mt-1 text-lg font-bold">{fmtOptNum(data.information_ratio)}</div>
                  <div className="text-[10px] text-slate-400 mt-0.5">主動選股穩定度指標</div>
                </div>
              </div>
            </div>

            <div className="rounded-xl bg-slate-50 dark:bg-slate-900/50 p-3.5 text-xs space-y-1.5">
              <div className="font-semibold text-slate-700 dark:text-slate-200">
                本區間同步資金流摘要
              </div>
              <div className="flex justify-between text-slate-500 dark:text-slate-400 tabular-nums">
                <span>同步鏡像資金流次數</span>
                <span className="font-semibold text-slate-800 dark:text-slate-100">
                  {data.cash_flow_events_count} 筆
                </span>
              </div>
              <div className="flex justify-between text-slate-500 dark:text-slate-400 tabular-nums">
                <span>區間淨投入自有資金</span>
                <span className="font-semibold text-slate-800 dark:text-slate-100">
                  {fmt(data.net_invested_twd)}
                </span>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Explicit Methodology Explanation Card for Users */}
      <div className="rounded-2xl border border-indigo-500/25 bg-indigo-500/[0.04] dark:bg-[#131C31] p-5 shadow-sm space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-base font-bold flex items-center gap-2">
            <BookOpen className="h-4 w-4 text-indigo-500" />
            影子投組模擬法（Shadow Portfolio）計算邏輯說明
          </h2>
          <span className="text-[11px] font-medium text-indigo-600 dark:text-indigo-400">
            回答核心問題：「如果我把每一筆投入的錢，同一天改買大盤，現在會多賺還是少賺？」
          </span>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-3.5 text-xs">
          <div className="rounded-xl border border-slate-200/80 dark:border-slate-800 bg-white/90 dark:bg-slate-900/60 p-3.5 space-y-1.5">
            <div className="flex items-center gap-1.5 font-semibold text-slate-800 dark:text-slate-100">
              <ArrowLeftRight className="h-4 w-4 text-blue-500 shrink-0" />
              <span>1. 同日同額資金鏡像 & 空倉處理</span>
            </div>
            <p className="text-slate-600 dark:text-slate-400 leading-relaxed">
              每當真實帳戶發生<strong>外部自有資金進出</strong>（現股買賣、融資自備款／賣出淨收回／現償、質押借還），系統於<strong>完全相同日期</strong>與<strong>相同台幣金額</strong>依當日基準收盤價同步買賣等值基準份額（同日換股相抵後僅鏡像淨差額）。切換子區間時，若期初已有持倉即以期初淨資產買入基準；若為<strong>空倉期間</strong>，圖表保留完整區間日期並呈 <code className="px-1 rounded bg-slate-100 dark:bg-slate-800">0%</code> 平線，影子不進場操作。
            </p>
          </div>

          <div className="rounded-xl border border-slate-200/80 dark:border-slate-800 bg-white/90 dark:bg-slate-900/60 p-3.5 space-y-1.5">
            <div className="flex items-center gap-1.5 font-semibold text-slate-800 dark:text-slate-100">
              <Landmark className="h-4 w-4 text-sky-500 shrink-0" />
              <span>2. 融資與槓桿交易處理方式</span>
            </div>
            <p className="text-slate-600 dark:text-slate-400 leading-relaxed">
              <strong>融資買入</strong>時，影子投組<strong>會同步買入</strong>，但僅鏡像您實際掏出的<strong>自備款（總成本 − 融資借款）</strong>，不含向券商借來的款項（例：自備 40 萬、6 成融資買進 100 萬個股，兩邊皆從 40 萬起算，影子以 40 萬買進無槓桿大盤）。<strong>融資現償</strong>視同新增自有資金投入、影子同步加碼；<strong>融資賣出</strong>扣除借款與稅費利息後之淨收回現金，影子亦同步賣出等額份額。
            </p>
          </div>

          <div className="rounded-xl border border-slate-200/80 dark:border-slate-800 bg-white/90 dark:bg-slate-900/60 p-3.5 space-y-1.5">
            <div className="flex items-center gap-1.5 font-semibold text-slate-800 dark:text-slate-100">
              <Scale className="h-4 w-4 text-indigo-500 shrink-0" />
              <span>3. 報酬率（Modified Dietz）& XIRR</span>
            </div>
            <p className="text-slate-600 dark:text-slate-400 leading-relaxed">
              真實與影子共用同一 <strong>Modified Dietz 時間加權平均本金</strong>計算累計報酬率：時間起點錨定於區間內<strong>第一筆實際資金進場日</strong>（不受開頭空倉稀釋），且當日新投入資金時間權重為 <code className="px-1 rounded bg-slate-100 dark:bg-slate-800">0</code>，杜絕加減碼灌水 Alpha。<strong>XIRR</strong> 則將每筆資金流與期末價值折現求解內部年化報酬率（持有跨度滿 <strong>30 天</strong>才顯示）。
            </p>
          </div>

          <div className="rounded-xl border border-slate-200/80 dark:border-slate-800 bg-white/90 dark:bg-slate-900/60 p-3.5 space-y-1.5">
            <div className="flex items-center gap-1.5 font-semibold text-slate-800 dark:text-slate-100">
              <Coins className="h-4 w-4 text-amber-500 shrink-0" />
              <span>4. 雙邊一致不含息 & 匯率統一</span>
            </div>
            <p className="text-slate-600 dark:text-slate-400 leading-relaxed">
              我的投資組合與影子投組<strong>一律採不含息口徑</strong>計算（雙方皆不計入現金股利），確保對比價格指數（如 <code className="px-1 rounded bg-slate-100 dark:bg-slate-800">^TWII</code>、<code className="px-1 rounded bg-slate-100 dark:bg-slate-800">^GSPC</code>、<code className="px-1 rounded bg-slate-100 dark:bg-slate-800">^SOX</code>）與 ETF（如 <code className="px-1 rounded bg-slate-100 dark:bg-slate-800">0050.TW</code>、<code className="px-1 rounded bg-slate-100 dark:bg-slate-800">QQQ</code>）基準完全一致；美股基準亦自動依當日歷史 <code className="px-1 rounded bg-slate-100 dark:bg-slate-800">USD/TWD</code> 換算為台幣。
            </p>
          </div>

          <div className="rounded-xl border border-slate-200/80 dark:border-slate-800 bg-white/90 dark:bg-slate-900/60 p-3.5 space-y-1.5">
            <div className="flex items-center gap-1.5 font-semibold text-slate-800 dark:text-slate-100">
              <Wallet className="h-4 w-4 text-emerald-500 shrink-0" />
              <span>5. 實質超額損益 & Alpha 判讀</span>
            </div>
            <p className="text-slate-600 dark:text-slate-400 leading-relaxed">
              <strong>實質超額損益 = 真實投組總價值 − 影子投組模擬價值</strong>；<strong>Alpha = 真實報酬率 − 影子報酬率</strong>。真實帳戶已納入實際手續費、證交稅與融資／質押利息，影子基準採無摩擦口徑；若全數無槓桿、零手續費只買 0050 對比 0050.TW，兩者績效與資產價值將完全一致。
            </p>
          </div>

          <div className="rounded-xl border border-slate-200/80 dark:border-slate-800 bg-white/90 dark:bg-slate-900/60 p-3.5 space-y-1.5">
            <div className="flex items-center gap-1.5 font-semibold text-slate-800 dark:text-slate-100">
              <Activity className="h-4 w-4 text-rose-500 shrink-0" />
              <span>6. 風險與相對指標（排除空倉日）</span>
            </div>
            <p className="text-slate-600 dark:text-slate-400 leading-relaxed">
              <strong>最大回撤（MDD）</strong>僅於進場後追蹤單位淨值相對高點之最大跌幅（開頭空倉日固定為 <code className="px-1 rounded bg-slate-100 dark:bg-slate-800">0%</code>）。年化波動率、夏普比率（<code className="px-1 rounded bg-slate-100 dark:bg-slate-800">Rf = 1.5%</code>）、Beta、單日勝率、追蹤誤差（TE）與資訊比率（IR）僅取<strong>前一日有持倉的在市交易日</strong>計算，避免空倉稀釋波動或扭曲勝率（波動率需滿 <strong>5</strong> 個、夏普／Beta／TE／IR 需滿 <strong>20</strong> 個有效交易日，不足則顯示 <code className="px-1 rounded bg-slate-100 dark:bg-slate-800">—</code>）。
            </p>
          </div>
        </div>
      </div>
    </div>
  )
}
