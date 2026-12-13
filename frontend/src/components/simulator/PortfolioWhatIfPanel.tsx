import React, { useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle,
  ArrowUpRight,
  RotateCcw,
  Search,
  TrendingDown,
  TrendingUp,
} from 'lucide-react'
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
import { usePreferences } from '../../context/PreferencesContext'
import { useTheme } from '../../context/ThemeContext'
import type { Account, HoldingItem, PortfolioSummary } from '../../types/api'
import { formatMoney, formatNumber, formatPct, formatSignedMoney } from '../../utils/format'
import { holdingRowKey, simulatePortfolio } from '../../utils/pnlSimulator'

interface PortfolioWhatIfPanelProps {
  summary: PortfolioSummary | undefined
  accountsById: Map<number, Account>
  liveFx: number
  onInspectHoldingInTrade: (holding: HoldingItem, simPrice: number) => void
}

const PORTFOLIO_SCENARIOS = [
  { label: '大漲 +20%', tw: 20, us: 20 },
  { label: '溫和上漲 +10%', tw: 10, us: 10 },
  { label: '目前現價 0%', tw: 0, us: 0 },
  { label: '小幅回檔 -5%', tw: -5, us: -5 },
  { label: '修正 -10%', tw: -10, us: -10 },
  { label: '熊市 -20%', tw: -20, us: -20 },
  { label: '股災 -30%', tw: -30, us: -30 },
]

export const PortfolioWhatIfPanel: React.FC<PortfolioWhatIfPanelProps> = ({
  summary,
  accountsById,
  liveFx,
  onInspectHoldingInTrade,
}) => {
  const { theme } = useTheme()
  const { pnlText, upColorHex, downColorHex } = usePreferences()

  const [mode, setMode] = useState<'market' | 'custom'>('market')
  const [twShockPct, setTwShockPct] = useState<number>(0)
  const [usShockPct, setUsShockPct] = useState<number>(0)
  const [portfolioFx, setPortfolioFx] = useState<number>(() => Number(liveFx.toFixed(2)))
  const [customTargetPrices, setCustomTargetPrices] = useState<Record<string, number>>({})
  const [search, setSearch] = useState<string>('')
  const fxInitRef = useRef(false)

  useEffect(() => {
    if (!fxInitRef.current && liveFx > 0) {
      fxInitRef.current = true
      setPortfolioFx(Number(liveFx.toFixed(2)))
    }
  }, [liveFx])

  const holdings = summary?.holdings ?? []

  const sim = useMemo(() => {
    if (!summary) return null
    return simulatePortfolio({
      summary,
      accountsById,
      mode,
      twShockPct,
      usShockPct,
      simUsdTwdRate: portfolioFx,
      customTargetPrices,
    })
  }, [summary, accountsById, mode, twShockPct, usShockPct, portfolioFx, customTargetPrices])

  const filteredRows = useMemo(() => {
    if (!sim) return []
    const q = search.trim().toLowerCase()
    const list = q
      ? sim.rows.filter(
          (r) =>
            r.holding.symbol.toLowerCase().includes(q) ||
            r.holding.name.toLowerCase().includes(q)
        )
      : sim.rows
    return [...list].sort((a, b) => Math.abs(b.pnlDeltaTwd) - Math.abs(a.pnlDeltaTwd))
  }, [sim, search])

  const chartData = useMemo(() => {
    if (!sim) return []
    const bySym = new Map<string, { symbol: string; name: string; deltaTwd: number; simPnlTwd: number }>()
    for (const r of sim.rows) {
      const prev = bySym.get(r.holding.symbol) || {
        symbol: r.holding.symbol,
        name: r.holding.name,
        deltaTwd: 0,
        simPnlTwd: 0,
      }
      prev.deltaTwd += r.pnlDeltaTwd
      prev.simPnlTwd += r.simUnrealizedPnlTwd
      bySym.set(r.holding.symbol, prev)
    }
    return Array.from(bySym.values())
      .sort((a, b) => Math.abs(b.deltaTwd) - Math.abs(a.deltaTwd))
      .slice(0, 10)
  }, [sim])

  const resetSim = () => {
    setTwShockPct(0)
    setUsShockPct(0)
    setPortfolioFx(Number(liveFx.toFixed(2)))
    setCustomTargetPrices({})
  }

  const applyBulkCustomShock = (pct: number) => {
    const next: Record<string, number> = {}
    for (const h of holdings) {
      const key = holdingRowKey(h)
      next[key] = Number((h.current_price * (1 + pct / 100)).toFixed(2))
    }
    setCustomTargetPrices(next)
  }

  if (!summary || !sim || holdings.length === 0) {
    return (
      <div className="card p-8 text-center space-y-2">
        <div className="text-sm font-bold text-slate-700 dark:text-slate-200">
          目前尚無實際持倉可進行壓力測試
        </div>
        <p className="text-xs text-slate-400">
          請先在「交易紀錄」新增持股，或使用「單筆買賣試算」直接試算個股損益。
        </p>
      </div>
    )
  }

  const gridColor = theme === 'dark' ? '#1E293B' : '#E2E8F0'
  const axisColor = theme === 'dark' ? '#94A3B8' : '#64748B'
  const isPositiveDelta = sim.unrealizedPnlDeltaTwd >= 0
  const hasLeverage = summary.total_liabilities_twd > 0
  const simReturnPct =
    summary.remaining_cost_twd > 0
      ? (sim.simUnrealizedPnlTwd / summary.remaining_cost_twd) * 100
      : 0

  return (
    <div className="space-y-4">
      {/* Controls Card */}
      <div className="card p-4 sm:p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="seg">
            <button
              type="button"
              onClick={() => setMode('market')}
              className={`seg-btn ${mode === 'market' ? 'seg-btn-active' : ''}`}
            >
              一鍵模擬大盤與匯率
            </button>
            <button
              type="button"
              onClick={() => setMode('custom')}
              className={`seg-btn ${mode === 'custom' ? 'seg-btn-active' : ''}`}
            >
              逐檔自訂目標價
            </button>
          </div>
          <button
            type="button"
            onClick={resetSim}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 dark:border-slate-700 px-3 py-1.5 text-xs font-medium text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800"
          >
            <RotateCcw className="w-3.5 h-3.5" />
            還原目前市價
          </button>
        </div>

        {mode === 'market' ? (
          <div className="space-y-4">
            {/* Beginner-Friendly Scenario Presets */}
            <div className="space-y-1.5">
              <div className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
                點選常見市場情境快速測試：
              </div>
              <div className="flex flex-wrap gap-1.5">
                {PORTFOLIO_SCENARIOS.map((sc) => {
                  const active = twShockPct === sc.tw && usShockPct === sc.us
                  return (
                    <button
                      key={sc.label}
                      type="button"
                      onClick={() => {
                        setTwShockPct(sc.tw)
                        setUsShockPct(sc.us)
                      }}
                      className={`rounded-lg border px-2.5 py-1.5 text-xs font-semibold transition ${
                        active
                          ? 'border-blue-600 bg-blue-600 text-white shadow-sm'
                          : 'border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 text-slate-700 dark:text-slate-200 hover:border-blue-500'
                      }`}
                    >
                      {sc.label}
                    </button>
                  )
                })}
              </div>
            </div>

            {/* 3 Intuitive Sliders */}
            <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
              <div className="rounded-xl bg-slate-50 dark:bg-slate-800/50 p-3 space-y-2">
                <div className="flex items-center justify-between text-xs">
                  <span className="font-semibold text-slate-700 dark:text-slate-200">台股漲跌幅</span>
                  <span className={`font-bold tabular-nums ${pnlText(twShockPct)}`}>
                    {twShockPct > 0 ? `+${twShockPct}%` : `${twShockPct}%`}
                  </span>
                </div>
                <input
                  type="range"
                  min={-50}
                  max={100}
                  step={1}
                  value={twShockPct}
                  onChange={(e) => setTwShockPct(Number(e.target.value))}
                  className="w-full accent-blue-600 cursor-pointer"
                />
                <div className="flex justify-between text-[10px] text-slate-400">
                  <span>-50%</span>
                  <span>0%</span>
                  <span>+100%</span>
                </div>
              </div>

              <div className="rounded-xl bg-slate-50 dark:bg-slate-800/50 p-3 space-y-2">
                <div className="flex items-center justify-between text-xs">
                  <span className="font-semibold text-slate-700 dark:text-slate-200">美股漲跌幅</span>
                  <span className={`font-bold tabular-nums ${pnlText(usShockPct)}`}>
                    {usShockPct > 0 ? `+${usShockPct}%` : `${usShockPct}%`}
                  </span>
                </div>
                <input
                  type="range"
                  min={-50}
                  max={100}
                  step={1}
                  value={usShockPct}
                  onChange={(e) => setUsShockPct(Number(e.target.value))}
                  className="w-full accent-blue-600 cursor-pointer"
                />
                <div className="flex justify-between text-[10px] text-slate-400">
                  <span>-50%</span>
                  <span>0%</span>
                  <span>+100%</span>
                </div>
              </div>

              <div className="rounded-xl bg-slate-50 dark:bg-slate-800/50 p-3 space-y-2">
                <div className="flex items-center justify-between text-xs">
                  <span className="font-semibold text-slate-700 dark:text-slate-200">美元匯率 (USD/TWD)</span>
                  <span className="font-bold tabular-nums text-blue-600 dark:text-blue-400">
                    {portfolioFx.toFixed(2)}
                  </span>
                </div>
                <input
                  type="range"
                  min={26}
                  max={36}
                  step={0.1}
                  value={portfolioFx}
                  onChange={(e) => setPortfolioFx(Number(e.target.value))}
                  className="w-full accent-blue-600 cursor-pointer"
                />
                <div className="flex justify-between text-[10px] text-slate-400">
                  <span>26.0</span>
                  <span>現匯 {liveFx.toFixed(2)}</span>
                  <span>36.0</span>
                </div>
              </div>
            </div>
          </div>
        ) : (
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <span className="text-slate-500 dark:text-slate-400">
              可在下方表格直接修改每一檔的假設目標價，或一鍵全體套用漲跌幅：
            </span>
            <div className="flex flex-wrap gap-1">
              {[-20, -10, 0, 10, 20].map((pct) => (
                <button
                  key={pct}
                  type="button"
                  onClick={() => applyBulkCustomShock(pct)}
                  className="rounded-md border border-slate-200 dark:border-slate-700 px-2.5 py-1 text-[11px] font-semibold hover:border-blue-500"
                >
                  全部 {pct > 0 ? `+${pct}%` : `${pct}%`}
                </button>
              ))}
            </div>
          </div>
        )}
      </div>

      {/* Plain-Language Verdict Banner */}
      <div
        className={`card p-4 border-l-4 ${
          isPositiveDelta ? 'border-l-red-500 dark:border-l-red-400' : 'border-l-emerald-500 dark:border-l-emerald-400'
        }`}
      >
        <div className="flex items-start gap-2.5">
          {isPositiveDelta ? (
            <TrendingUp className="w-5 h-5 text-red-500 shrink-0 mt-0.5" />
          ) : (
            <TrendingDown className="w-5 h-5 text-emerald-500 shrink-0 mt-0.5" />
          )}
          <div className="text-xs leading-relaxed text-slate-600 dark:text-slate-300">
            <span className="font-bold text-slate-900 dark:text-slate-100">情境白話結論：</span>
            在此假設下，您的總市值將從 {formatMoney(summary.total_market_value_twd, 'TWD', 0)} 變為{' '}
            <strong className="text-slate-900 dark:text-slate-100">
              {formatMoney(sim.simTotalMvTwd, 'TWD', 0)}
            </strong>
            ，整體帳面損益將變動{' '}
            <strong className={pnlText(sim.unrealizedPnlDeltaTwd)}>
              {formatSignedMoney(sim.unrealizedPnlDeltaTwd, 'TWD', 0)}
            </strong>
            ，模擬後未實現報酬率為{' '}
            <strong className={pnlText(simReturnPct)}>{formatPct(simReturnPct)}</strong>。
            {hasLeverage && sim.simMarginRatio !== null && sim.simMarginRatio < 140 && (
              <span className="ml-1.5 inline-flex items-center gap-1 rounded bg-red-500/15 px-1.5 py-0.5 text-[11px] font-bold text-red-600 dark:text-red-400">
                <AlertTriangle className="w-3 h-3" />
                注意：預估融資維持率降至 {sim.simMarginRatio.toFixed(1)}%，接近追繳警戒！
              </span>
            )}
          </div>
        </div>
      </div>

      {/* 4 KPI Cards */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <div className="kpi-card">
          <div className="kpi-label">模擬總市值</div>
          <div className="kpi-value tabular-nums">{formatMoney(sim.simTotalMvTwd, 'TWD', 0)}</div>
          <div className={`kpi-sub font-semibold tabular-nums ${pnlText(sim.totalMvDeltaTwd)}`}>
            {formatSignedMoney(sim.totalMvDeltaTwd, 'TWD', 0)}（原 {formatMoney(summary.total_market_value_twd, 'TWD', 0)}）
          </div>
        </div>
        <div className="kpi-card">
          <div className="kpi-label">模擬淨資產</div>
          <div className="kpi-value tabular-nums">{formatMoney(sim.simNetAssetsTwd, 'TWD', 0)}</div>
          <div className="kpi-sub tabular-nums">
            已扣除負債 {formatMoney(summary.total_liabilities_twd, 'TWD', 0)}
          </div>
        </div>
        <div className="kpi-card">
          <div className="kpi-label">模擬後未實現損益</div>
          <div className={`kpi-value tabular-nums ${pnlText(sim.simUnrealizedPnlTwd)}`}>
            {formatSignedMoney(sim.simUnrealizedPnlTwd, 'TWD', 0)}
          </div>
          <div className={`kpi-sub font-semibold tabular-nums ${pnlText(simReturnPct)}`}>
            報酬率 {formatPct(simReturnPct)}
          </div>
        </div>
        <div className="kpi-card">
          <div className="kpi-label">與目前損益差額</div>
          <div className={`kpi-value tabular-nums ${pnlText(sim.unrealizedPnlDeltaTwd)}`}>
            {formatSignedMoney(sim.unrealizedPnlDeltaTwd, 'TWD', 0)}
          </div>
          <div className="kpi-sub tabular-nums">
            {sim.simMarginRatio !== null
              ? `預估維持率 ${sim.simMarginRatio.toFixed(1)}%`
              : `共 ${holdings.length} 檔持股參與試算`}
          </div>
        </div>
      </div>

      {/* Impact Chart */}
      {chartData.length > 0 && (
        <div className="card p-4">
          <h3 className="text-sm font-bold text-slate-900 dark:text-slate-100 mb-1">
            受影響最大的前 {chartData.length} 檔個股（損益變動 TWD）
          </h3>
          <p className="text-[11px] text-slate-400 mb-3">一眼看出這波漲跌中哪幾檔對總資產影響最大</p>
          <div className="h-52 w-full">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={chartData} margin={{ top: 8, right: 8, left: 0, bottom: 0 }}>
                <CartesianGrid strokeDasharray="3 3" stroke={gridColor} vertical={false} />
                <XAxis dataKey="symbol" tick={{ fill: axisColor, fontSize: 11 }} tickLine={false} />
                <YAxis
                  tick={{ fill: axisColor, fontSize: 11 }}
                  axisLine={false}
                  tickLine={false}
                  tickFormatter={(v) =>
                    Math.abs(v) >= 10000 ? `${(v / 10000).toFixed(0)}萬` : String(v)
                  }
                />
                <ReferenceLine y={0} stroke={axisColor} strokeOpacity={0.5} />
                <Tooltip
                  contentStyle={{
                    backgroundColor: theme === 'dark' ? '#0f172a' : '#ffffff',
                    borderColor: theme === 'dark' ? '#334155' : '#e2e8f0',
                    borderRadius: '0.75rem',
                    fontSize: '12px',
                  }}
                  formatter={(value: number) => [formatSignedMoney(Number(value), 'TWD', 0), '損益變動']}
                  labelFormatter={(_label, payload) =>
                    payload?.[0]?.payload
                      ? `${payload[0].payload.symbol} ${payload[0].payload.name}`
                      : String(_label)
                  }
                />
                <Bar dataKey="deltaTwd" radius={[4, 4, 0, 0]} maxBarSize={32}>
                  {chartData.map((entry) => (
                    <Cell
                      key={entry.symbol}
                      fill={entry.deltaTwd >= 0 ? upColorHex : downColorHex}
                    />
                  ))}
                </Bar>
              </BarChart>
            </ResponsiveContainer>
          </div>
        </div>
      )}

      {/* Holdings Simulation Table */}
      <div className="card overflow-hidden">
        <div className="px-4 py-3 border-b border-slate-200/80 dark:border-slate-800 flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-bold text-slate-900 dark:text-slate-100">
            各股模擬明細 ({filteredRows.length})
          </h3>
          <div className="relative w-full sm:w-56">
            <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="篩選股票代號或名稱..."
              className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 pl-8 pr-2.5 py-1.5 text-xs focus:border-blue-500 focus:outline-none"
            />
          </div>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-xs">
            <thead className="bg-slate-50 dark:bg-slate-800/70 text-[11px] text-slate-500 border-b border-slate-200 dark:border-slate-800">
              <tr>
                <th className="px-3.5 py-2.5 text-left font-medium">標的</th>
                <th className="px-3 py-2.5 text-right font-medium">現價</th>
                <th className="px-3 py-2.5 text-right font-medium">模擬價</th>
                <th className="px-3 py-2.5 text-right font-medium">模擬未實現損益</th>
                <th className="px-3 py-2.5 text-right font-medium">損益變化</th>
                <th className="px-3.5 py-2.5 text-right font-medium">細算</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-200/70 dark:divide-slate-800 tabular-nums">
              {filteredRows.map((row) => {
                const h = row.holding
                const key = holdingRowKey(h)
                return (
                  <tr key={key} className="hover:bg-slate-50 dark:hover:bg-slate-800/40">
                    <td className="px-3.5 py-2.5">
                      <div className="font-bold text-slate-900 dark:text-slate-100">{h.symbol}</div>
                      <div className="text-[11px] text-slate-400">
                        {h.name} · {formatNumber(h.quantity, h.market === 'US' ? 4 : 0)} 股
                      </div>
                    </td>
                    <td className="px-3 py-2.5 text-right text-slate-500">
                      {formatMoney(h.current_price, h.currency, 2, true)}
                    </td>
                    <td className="px-3 py-2.5 text-right">
                      {mode === 'custom' ? (
                        <input
                          type="number"
                          step="any"
                          min="0"
                          value={customTargetPrices[key] ?? Number(row.simPrice.toFixed(2))}
                          onChange={(e) =>
                            setCustomTargetPrices((prev) => ({
                              ...prev,
                              [key]: Math.max(0, Number(e.target.value) || 0),
                            }))
                          }
                          className="w-24 rounded-md border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-900 px-2 py-1 text-right font-semibold focus:border-blue-500 focus:outline-none"
                        />
                      ) : (
                        <span className="font-semibold text-slate-900 dark:text-slate-100">
                          {formatMoney(row.simPrice, h.currency, 2, true)}
                        </span>
                      )}
                    </td>
                    <td className={`px-3 py-2.5 text-right font-bold ${pnlText(row.simUnrealizedPnlTwd)}`}>
                      {formatSignedMoney(row.simUnrealizedPnlTwd, 'TWD', 0)}
                    </td>
                    <td className={`px-3 py-2.5 text-right font-semibold ${pnlText(row.pnlDeltaTwd)}`}>
                      {formatSignedMoney(row.pnlDeltaTwd, 'TWD', 0)}
                    </td>
                    <td className="px-3.5 py-2.5 text-right">
                      <button
                        type="button"
                        onClick={() => onInspectHoldingInTrade(h, row.simPrice)}
                        className="inline-flex items-center gap-0.5 rounded-md border border-slate-200 dark:border-slate-700 px-2 py-1 text-[11px] text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800"
                      >
                        細算
                        <ArrowUpRight className="w-3 h-3" />
                      </button>
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  )
}
