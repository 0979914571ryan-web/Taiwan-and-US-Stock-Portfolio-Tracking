import React, { useMemo } from 'react'
import { keepPreviousData, useQuery } from '@tanstack/react-query'
import {
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  ReferenceLine,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts'
import { BarChart3, Loader2 } from 'lucide-react'
import { api } from '../api/client'
import { useTheme } from '../context/ThemeContext'
import { usePreferences } from '../context/PreferencesContext'
import { useChartPreference } from '../hooks/useChartPreference'
import { formatPct } from '../utils/format'

const RANGES = ['1M', '3M', '6M', 'YTD', '1Y', 'ALL'] as const
type RangeKey = (typeof RANGES)[number]
const isRangeKey = (v: unknown): v is RangeKey =>
  typeof v === 'string' && (RANGES as readonly string[]).includes(v)
const isBasis = (v: unknown): v is 'mv' | 'equity' => v === 'mv' || v === 'equity'
const isMetric = (v: unknown): v is 'amount' | 'pct' => v === 'amount' || v === 'pct'

interface DailyPnlChartCardProps {
  fxRate: number
  liveDayChangeTwd?: number
  liveDayChangePct?: number
  liveTotalMvTwd?: number
}

interface DailyBarDatum {
  date: string
  shortDate: string
  pnlTwd: number
  pnlDisplay: number
  returnPct: number
  cumPnlTwd: number
  totalMvTwd: number
  netAssetsTwd: number
  metricValue: number
}

export const DailyPnlChartCard: React.FC<DailyPnlChartCardProps> = ({
  fxRate,
  liveDayChangeTwd,
  liveDayChangePct,
  liveTotalMvTwd,
}) => {
  const { theme } = useTheme()
  const {
    displayCurrency,
    refetchIntervalMs,
    pnlText,
    formatVal,
    convertVal,
    upColorHex,
    downColorHex,
  } = usePreferences()

  const [range, setRange] = useChartPreference<RangeKey>('daily_pnl_range', '6M', isRangeKey)
  const [basis, setBasis] = useChartPreference<'mv' | 'equity'>('daily_pnl_basis', 'mv', isBasis)
  const [metric, setMetric] = useChartPreference<'amount' | 'pct'>(
    'daily_pnl_metric',
    'amount',
    isMetric
  )

  const { data: history, isLoading, error } = useQuery({
    queryKey: ['portfolio-history', range],
    queryFn: () => api.getHistory(range),
    staleTime: 60 * 1000,
    placeholderData: keepPreviousData,
    refetchInterval: refetchIntervalMs,
    refetchOnWindowFocus: true,
  })

  const isChartLoading = isLoading && !history

  const gridColor = theme === 'dark' ? '#1E293B' : '#E2E8F0'
  const axisColor = theme === 'dark' ? '#94A3B8' : '#64748B'
  const zeroLineColor = theme === 'dark' ? '#475569' : '#94A3B8'

  const fmt = (v: number, showSign = false) => formatVal(v, fxRate, showSign)

  const { chartData, totalPnlTwd } = useMemo(() => {
    const pts = history?.points || []
    let runningCum = 0

    const rows: DailyBarDatum[] = pts.map((pt, idx) => {
      const isLast = idx === pts.length - 1
      const pnlTwd =
        basis === 'mv'
          ? isLast && liveDayChangeTwd !== undefined
            ? liveDayChangeTwd
            : (pt.daily_mv_pnl_twd ?? pt.daily_paper_pnl_twd ?? pt.daily_pnl_twd ?? 0)
          : (pt.daily_pnl_twd ?? 0)
      const returnPct =
        basis === 'mv'
          ? isLast && liveDayChangePct !== undefined
            ? liveDayChangePct
            : (pt.daily_mv_return_pct ?? pt.daily_paper_return_pct ?? pt.daily_return_pct ?? 0)
          : (pt.daily_return_pct ?? 0)
      const totalMvTwd =
        isLast && liveTotalMvTwd !== undefined ? liveTotalMvTwd : pt.total_market_value_twd

      runningCum += pnlTwd
      const pnlDisplay = convertVal(pnlTwd, fxRate)
      return {
        date: pt.date,
        shortDate: pt.date.slice(5),
        pnlTwd,
        pnlDisplay,
        returnPct,
        cumPnlTwd: runningCum,
        totalMvTwd,
        netAssetsTwd: pt.net_assets_twd,
        metricValue: metric === 'amount' ? pnlDisplay : returnPct,
      }
    })

    return {
      chartData: rows,
      totalPnlTwd: runningCum,
    }
  }, [history, basis, metric, fxRate, convertVal, liveDayChangeTwd, liveDayChangePct, liveTotalMvTwd])

  return (
    <div className="card p-4 sm:p-5">
      {/* Header Row */}
      <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
        <div className="flex flex-wrap items-center gap-2.5">
          <div className="flex items-center gap-2 mr-1">
            <BarChart3 className="h-4 w-4 text-blue-500" />
            <h2 className="text-base font-bold">每日損益</h2>
          </div>

          <div className="inline-flex rounded-lg bg-slate-100 dark:bg-slate-800 p-0.5 text-xs">
            {[
              { key: 'mv', label: '帳面市值' },
              { key: 'equity', label: '淨資產' },
            ].map((b) => (
              <button
                key={b.key}
                type="button"
                onClick={() => setBasis(b.key as 'mv' | 'equity')}
                className={`rounded-md px-2.5 py-1 font-medium transition ${
                  basis === b.key
                    ? 'bg-indigo-600 text-white'
                    : 'text-slate-600 dark:text-slate-300'
                }`}
              >
                {b.label}
              </button>
            ))}
          </div>

          <div className="inline-flex rounded-lg bg-slate-100 dark:bg-slate-800 p-0.5 text-xs">
            {[
              { key: 'amount', label: '損益金額' },
              { key: 'pct', label: '漲跌幅 %' },
            ].map((m) => (
              <button
                key={m.key}
                type="button"
                onClick={() => setMetric(m.key as 'amount' | 'pct')}
                className={`rounded-md px-2.5 py-1 font-medium transition ${
                  metric === m.key
                    ? 'bg-blue-600 text-white'
                    : 'text-slate-600 dark:text-slate-300'
                }`}
              >
                {m.label}
              </button>
            ))}
          </div>

          {!isChartLoading && chartData.length > 0 && (
            <div className="inline-flex items-center gap-1.5 rounded-lg bg-slate-100/80 dark:bg-slate-800/70 px-2.5 py-1 text-xs">
              <span className="text-slate-500 dark:text-slate-400">區間累計損益</span>
              <span className={`font-bold tabular-nums ${pnlText(totalPnlTwd)}`}>
                {fmt(totalPnlTwd, true)}
              </span>
            </div>
          )}
        </div>

        <div className="ml-auto shrink-0 inline-flex rounded-lg bg-slate-100 dark:bg-slate-800 p-0.5 text-xs">
          {RANGES.map((r) => (
            <button
              key={r}
              type="button"
              onClick={() => setRange(r)}
              className={`rounded-md px-2.5 py-1 font-medium transition ${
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

      {/* Daily P&L Bar Chart */}
      <div className="h-64 sm:h-72 w-full">
        {isChartLoading ? (
          <div className="h-full flex flex-col items-center justify-center gap-2 text-sm text-slate-400">
            <Loader2 className="h-5 w-5 animate-spin text-blue-500" />
            <span>載入中…</span>
          </div>
        ) : error ? (
          <div className="h-full flex items-center justify-center text-sm text-red-500">
            載入每日損益失敗：{error instanceof Error ? error.message : '未知錯誤'}
          </div>
        ) : chartData.length > 0 ? (
          <ResponsiveContainer width="100%" height="100%">
            <BarChart data={chartData} margin={{ top: 10, right: 12, left: 0, bottom: 0 }}>
              <CartesianGrid strokeDasharray="3 3" stroke={gridColor} vertical={false} />
              <XAxis
                dataKey="date"
                tick={{ fontSize: 11, fill: axisColor }}
                minTickGap={28}
                tickFormatter={(d: string) => (range === '1M' || range === '3M' ? d.slice(5) : d.slice(2))}
              />
              <YAxis
                tick={{ fontSize: 11, fill: axisColor }}
                width={72}
                tickFormatter={(v: number) => {
                  if (metric === 'pct') {
                    return `${v > 0 ? '+' : ''}${v.toFixed(1)}%`
                  }
                  const sign = v > 0 ? '+' : v < 0 ? '-' : ''
                  const abs = Math.abs(v)
                  if (abs >= 1_000_000) return `${sign}${(abs / 1_000_000).toFixed(1)}M`
                  if (abs >= 1000) return `${sign}${(abs / 1000).toFixed(0)}K`
                  return `${sign}${Math.round(abs)}`
                }}
              />
              <ReferenceLine y={0} stroke={zeroLineColor} strokeWidth={1.2} />
              <Tooltip
                cursor={{ fill: theme === 'dark' ? 'rgba(148,163,184,0.08)' : 'rgba(15,23,42,0.05)' }}
                content={({ active, payload }) => {
                  if (!active || !payload || !payload.length) return null
                  const row = payload[0].payload as DailyBarDatum
                  return (
                    <div className="rounded-xl border border-slate-200 dark:border-slate-700 bg-white/95 dark:bg-slate-900/95 backdrop-blur px-3.5 py-2.5 shadow-lg text-xs space-y-1">
                      <div className="font-semibold text-slate-900 dark:text-slate-100 tabular-nums">
                        {row.date}
                      </div>
                      <div className="flex items-center justify-between gap-4">
                        <span className="text-slate-500 dark:text-slate-400">
                          {basis === 'mv' ? '當日帳面漲跌' : '當日淨值損益'}
                        </span>
                        <span className={`font-bold tabular-nums ${pnlText(row.pnlTwd)}`}>
                          {fmt(row.pnlTwd, true)}
                        </span>
                      </div>
                      <div className="flex items-center justify-between gap-4">
                        <span className="text-slate-500 dark:text-slate-400">
                          {basis === 'mv' ? '當日漲跌幅（市值）' : '當日漲跌幅（淨資產）'}
                        </span>
                        <span className={`font-semibold tabular-nums ${pnlText(row.returnPct)}`}>
                          {formatPct(row.returnPct)}
                        </span>
                      </div>
                      <div className="flex items-center justify-between gap-4 pt-1 border-t border-slate-200/70 dark:border-slate-800">
                        <span className="text-slate-500 dark:text-slate-400">區間累計損益</span>
                        <span className={`font-semibold tabular-nums ${pnlText(row.cumPnlTwd)}`}>
                          {fmt(row.cumPnlTwd, true)}
                        </span>
                      </div>
                      <div className="flex items-center justify-between gap-4">
                        <span className="text-slate-500 dark:text-slate-400">
                          {basis === 'mv' ? '當日持倉市值' : '當日淨資產'}
                        </span>
                        <span className="font-medium tabular-nums text-slate-700 dark:text-slate-200">
                          {fmt(basis === 'mv' ? row.totalMvTwd : row.netAssetsTwd)}
                        </span>
                      </div>
                    </div>
                  )
                }}
              />
              <Bar
                dataKey="metricValue"
                maxBarSize={28}
                radius={[3, 3, 3, 3]}
                isAnimationActive={false}
              >
                {chartData.map((entry) => (
                  <Cell
                    key={entry.date}
                    fill={entry.metricValue >= 0 ? upColorHex : downColorHex}
                    fillOpacity={Math.abs(entry.metricValue) < 1e-6 ? 0.35 : 0.9}
                  />
                ))}
              </Bar>
            </BarChart>
          </ResponsiveContainer>
        ) : (
          <div className="h-full flex items-center justify-center text-sm text-slate-400">
            尚無每日損益資料，請至「交易與匯入」新增紀錄。
          </div>
        )}
      </div>

      <p className="mt-2.5 text-[11px] text-slate-400">
        {basis === 'mv'
          ? '依收盤持倉市值計算每日帳面漲跌損益（與「今日損益」計算方式相同）'
          : '依每日真實淨資產變動計算（已扣當日本金淨進出、手續費、證交稅與每日融資／質押利息，含槓桿放大效果與美股匯差）'}
        {displayCurrency === 'USD' ? '，以最新匯率換算為 USD 顯示' : ''}。
      </p>
    </div>
  )
}
