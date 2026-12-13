import React, { useEffect, useMemo, useState } from 'react'
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Flame,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  SlidersHorizontal,
  Table2,
  Target,
  TrendingDown,
} from 'lucide-react'
import { usePreferences } from '../../context/PreferencesContext'
import type { PortfolioSummary } from '../../types/api'
import { formatMoney, formatNumber } from '../../utils/format'

export const MARKET_PRESETS = [
  { pct: 0, label: '目前' },
  { pct: -5, label: '-5%' },
  { pct: -10, label: '-10% 修正' },
  { pct: -15, label: '-15%' },
  { pct: -20, label: '-20% 熊市' },
  { pct: -30, label: '-30% 股災' },
  { pct: -50, label: '-50% 腰斬' },
]

export const SCENARIO_DROPS = [-5, -10, -15, -20, -25, -30, -40, -50]
export const TARGET_RATIOS = [130, 150, 160, 166]

const BETA_PRESETS = [
  { value: 0.8, label: '0.8 保守' },
  { value: 1.0, label: '1.0 同步' },
  { value: 1.2, label: '1.2 積極' },
  { value: 1.5, label: '1.5 高波動' },
  { value: 2.0, label: '2.0 兩倍' },
]

/** Taiwan brokerage rule: truncate maintenance ratio unconditionally to 2 decimal places. */
export function floorPct2(val: number): number {
  return Math.floor(val * 100 + 1e-9) / 100
}

export function ratioStatus(ratio: number | null, alertThreshold = 150) {
  if (ratio === null) {
    return {
      label: '無槓桿',
      textClass: 'text-slate-400',
      badgeClass: 'bg-slate-500/15 text-slate-500 dark:text-slate-400',
      barClass: 'bg-slate-400',
    }
  }
  if (ratio < 130) {
    return {
      label: '觸發追繳',
      textClass: 'text-red-500',
      badgeClass: 'bg-red-500 text-white',
      barClass: 'bg-red-500',
    }
  }
  if (ratio < alertThreshold) {
    return {
      label: '注意警戒',
      textClass: 'text-amber-500',
      badgeClass: 'bg-amber-500/20 text-amber-600 dark:text-amber-400',
      barClass: 'bg-amber-500',
    }
  }
  return {
    label: '安全水位',
    textClass: 'text-emerald-500',
    badgeClass: 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400',
    barClass: 'bg-emerald-500',
  }
}

export interface LeverageSymbolSummary {
  symbol: string
  name: string
  market: 'TW' | 'US'
  currency: string
  currentPrice: number
  marginMvTwd: number
  collateralEffMvTwd: number
  pledgeMvTwd: number
}

export interface IndexDefenseLevel {
  indexDropPct: number
  triggerPoints: number
  deltaPoints: number
  alreadyTriggered: boolean
}

export interface IndexDefenseLevels {
  marginCall130: IndexDefenseLevel | null
  marginAlert: IndexDefenseLevel | null
  pledgeCall130: IndexDefenseLevel | null
}

interface Props {
  summary: PortfolioSummary
  alertThreshold: number
  simMode: 'market' | 'custom'
  setSimMode: (mode: 'market' | 'custom') => void
  marketShockPct: number
  setMarketShockPct: (pct: number) => void
  portfolioBeta: number
  setPortfolioBeta: (beta: number) => void
  historicalBeta: number | null
  liveIndexPoints: number
  baseIndexPoints: number
  customBasePointsStr: string
  setCustomBasePointsStr: (val: string) => void
  isUsingLiveIndex: boolean
  indexQuoteFetching: boolean
  onRefreshIndexQuote: () => void
  customShocks: Record<string, number>
  setCustomShocks: React.Dispatch<React.SetStateAction<Record<string, number>>>
  targetRatio: number
  setTargetRatio: (tr: number) => void
  leverageSymbols: LeverageSymbolSummary[]
  indexDefenseLevels: IndexDefenseLevels | null
  fmt: (v: number, showSign?: boolean) => string
}

export const LeverageStressSimulator: React.FC<Props> = ({
  summary,
  alertThreshold,
  simMode,
  setSimMode,
  marketShockPct,
  setMarketShockPct,
  portfolioBeta,
  setPortfolioBeta,
  historicalBeta,
  liveIndexPoints,
  baseIndexPoints,
  customBasePointsStr,
  setCustomBasePointsStr,
  isUsingLiveIndex,
  indexQuoteFetching,
  onRefreshIndexQuote,
  customShocks,
  setCustomShocks,
  targetRatio,
  setTargetRatio,
  leverageSymbols,
  indexDefenseLevels,
  fmt,
}) => {
  const { pnlText } = usePreferences()
  const [targetPointsInput, setTargetPointsInput] = useState<string>('')
  const [editingTargetPoints, setEditingTargetPoints] = useState<boolean>(false)
  const [showMatrix, setShowMatrix] = useState<boolean>(false)
  const [showCollateralDetail, setShowCollateralDetail] = useState<boolean>(false)

  const risk = summary.risk
  const hasMargin = risk.total_margin_loan_twd > 0
  const hasPledge = risk.total_pledge_loan_twd > 0

  const simIndexPoints = Math.max(0, Math.round(baseIndexPoints * (1 + marketShockPct / 100)))
  const simIndexDeltaPts = simIndexPoints - Math.round(baseIndexPoints)
  const effectiveStockShockPct = Math.max(-95, Number((marketShockPct * portfolioBeta).toFixed(2)))

  useEffect(() => {
    if (!editingTargetPoints) {
      setTargetPointsInput(String(simIndexPoints))
    }
  }, [simIndexPoints, editingTargetPoints])

  const applyTargetIndexPoints = (rawPts: number) => {
    if (!Number.isFinite(rawPts) || baseIndexPoints <= 0) return
    const clampedPts = Math.max(0, Math.min(baseIndexPoints, rawPts))
    const pct = ((clampedPts - baseIndexPoints) / baseIndexPoints) * 100
    const clampedPct = Math.max(-50, Math.min(0, pct))
    setMarketShockPct(Math.round(clampedPct * 100) / 100)
  }

  const getShockForSymbol = (sym: string): number => {
    if (simMode === 'market') return effectiveStockShockPct
    return customShocks[sym] ?? 0
  }

  // Core Stress Test Simulation
  const simulation = useMemo(() => {
    let simTotalMv = 0
    let simMarginMv = 0
    let simCollEffMv = 0
    let simPledgeMv = 0

    for (const h of summary.holdings) {
      const shock = getShockForSymbol(h.symbol)
      const factor = Math.max(0, 1 + shock / 100)
      simTotalMv += h.market_value_twd * factor
      if (h.position_type === 'MARGIN') {
        simMarginMv += h.market_value_twd * factor
      }
      if (h.collateral_locked_qty > 0) {
        simCollEffMv += h.collateral_locked_qty * h.current_price * h.fx_rate * h.collateral_haircut * factor
      }
      if (h.pledge_locked_qty > 0) {
        simPledgeMv += h.pledge_locked_qty * h.current_price * h.fx_rate * factor
      }
    }

    const marginLoan = risk.total_margin_loan_twd
    const pledgeLoan = risk.total_pledge_loan_twd
    const simMarginNumerator = simMarginMv + simCollEffMv
    const simMarginRatio = marginLoan > 0 ? floorPct2((simMarginNumerator / marginLoan) * 100) : null
    const simPledgeRatio = pledgeLoan > 0 ? floorPct2((simPledgeMv / pledgeLoan) * 100) : null

    const simNetAssets = simTotalMv - summary.total_liabilities_twd
    const simLossTwd = simTotalMv - summary.total_market_value_twd

    const targetDec = targetRatio / 100
    const marginCashNeeded =
      marginLoan > 0 ? Math.max(0, marginLoan - simMarginNumerator / targetDec) : 0
    const marginCollEffNeeded =
      marginLoan > 0 ? Math.max(0, marginLoan * targetDec - simMarginNumerator) : 0
    const marginCashTo130 =
      marginLoan > 0 ? Math.max(0, marginLoan - simMarginNumerator / 1.3) : 0

    const pledgeCashNeeded =
      pledgeLoan > 0 ? Math.max(0, pledgeLoan - simPledgeMv / targetDec) : 0
    const pledgeCollNeeded =
      pledgeLoan > 0 ? Math.max(0, pledgeLoan * targetDec - simPledgeMv) : 0
    const pledgeCashTo130 =
      pledgeLoan > 0 ? Math.max(0, pledgeLoan - simPledgeMv / 1.3) : 0

    const worstSimRatio =
      simMarginRatio !== null && simPledgeRatio !== null
        ? Math.min(simMarginRatio, simPledgeRatio)
        : simMarginRatio !== null
          ? simMarginRatio
          : simPledgeRatio

    return {
      simTotalMv,
      simNetAssets,
      simLossTwd,
      simMarginNumerator,
      simMarginRatio,
      simPledgeMv,
      simPledgeRatio,
      worstSimRatio,
      marginCashNeeded,
      marginCollEffNeeded,
      marginCashTo130,
      pledgeCashNeeded,
      pledgeCollNeeded,
      pledgeCashTo130,
    }
  }, [summary, risk, simMode, effectiveStockShockPct, customShocks, targetRatio])

  // Scenario Matrix (-5% to -50% TAIEX drop, scaled by portfolioBeta)
  const scenarioRows = useMemo(() => {
    const baseMarginNum = risk.margin_holdings_mv_twd + risk.collateral_effective_mv_twd
    const marginLoan = risk.total_margin_loan_twd
    const basePledgeNum = risk.pledge_collateral_mv_twd
    const pledgeLoan = risk.total_pledge_loan_twd

    return SCENARIO_DROPS.map((drop) => {
      const effectiveDrop = Math.max(-95, drop * portfolioBeta)
      const factor = Math.max(0, 1 + effectiveDrop / 100)
      const indexPts = Math.max(0, Math.round(baseIndexPoints * (1 + drop / 100)))
      const indexDeltaPts = indexPts - Math.round(baseIndexPoints)
      const mNum = baseMarginNum * factor
      const pNum = basePledgeNum * factor
      const mRatio = marginLoan > 0 ? floorPct2((mNum / marginLoan) * 100) : null
      const pRatio = pledgeLoan > 0 ? floorPct2((pNum / pledgeLoan) * 100) : null
      const lossTwd = summary.total_market_value_twd * (effectiveDrop / 100)
      const cashTo130 =
        (marginLoan > 0 ? Math.max(0, marginLoan - mNum / 1.3) : 0) +
        (pledgeLoan > 0 ? Math.max(0, pledgeLoan - pNum / 1.3) : 0)
      const cashTo160 =
        (marginLoan > 0 ? Math.max(0, marginLoan - mNum / 1.6) : 0) +
        (pledgeLoan > 0 ? Math.max(0, pledgeLoan - pNum / 1.6) : 0)
      const worstRatio =
        mRatio !== null && pRatio !== null
          ? Math.min(mRatio, pRatio)
          : mRatio !== null
            ? mRatio
            : pRatio
      return {
        drop,
        effectiveDrop,
        indexPts,
        indexDeltaPts,
        mRatio,
        pRatio,
        lossTwd,
        cashTo130,
        cashTo160,
        worstRatio,
      }
    })
  }, [summary, risk, portfolioBeta, baseIndexPoints])

  const simMarginMeta = ratioStatus(simulation.simMarginRatio, alertThreshold)
  const simPledgeMeta = ratioStatus(simulation.simPledgeRatio, alertThreshold)
  const totalCashTo130 = simulation.marginCashTo130 + simulation.pledgeCashTo130

  // Gauge helper (maps 80%..260% onto 0%..100%)
  const gaugePos = (r: number | null) => {
    if (r === null) return 0
    return Math.max(0, Math.min(100, ((r - 80) / (260 - 80)) * 100))
  }

  // Primary ratio to visualize on the gauge bar
  const gaugeRatio = hasMargin ? simulation.simMarginRatio : simulation.simPledgeRatio
  const gaugeBaseRatio = hasMargin ? risk.margin_maintenance_ratio : risk.pledge_maintenance_ratio
  const gaugeMeta = hasMargin ? simMarginMeta : simPledgeMeta
  const gaugeTitle = hasMargin ? '融資維持率水位尺' : '質押維持率水位尺'

  return (
    <div className="space-y-4">
      <div className="card p-4 sm:p-5 space-y-4">
        {/* Header */}
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-base font-bold flex items-center gap-2">
              <Flame className="h-4 w-4 text-red-500" />
              壓力測試模擬器
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
              假設加權指數下跌，提早看維持率變化與需要準備多少救命金
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <div className="inline-flex rounded-lg bg-slate-100 dark:bg-slate-800 p-0.5 text-xs">
              <button
                type="button"
                onClick={() => setSimMode('market')}
                className={`rounded-md px-3 py-1.5 font-medium transition ${
                  simMode === 'market'
                    ? 'bg-blue-600 text-white shadow-sm'
                    : 'text-slate-600 dark:text-slate-300'
                }`}
              >
                加權 × β 模擬
              </button>
              <button
                type="button"
                onClick={() => setSimMode('custom')}
                className={`rounded-md px-3 py-1.5 font-medium transition ${
                  simMode === 'custom'
                    ? 'bg-blue-600 text-white shadow-sm'
                    : 'text-slate-600 dark:text-slate-300'
                }`}
              >
                個股自訂跌幅
              </button>
            </div>
            <button
              type="button"
              onClick={() => {
                setMarketShockPct(0)
                setPortfolioBeta(1.0)
                setCustomBasePointsStr('')
                setCustomShocks({})
              }}
              className="inline-flex items-center gap-1 rounded-lg border border-slate-300 dark:border-slate-700 px-2.5 py-1.5 text-xs hover:bg-slate-50 dark:hover:bg-slate-800 transition"
              title="重設模擬條件"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              重設
            </button>
          </div>
        </div>

        {/* Controls: TAIEX Points & Beta OR Custom Per-Stock */}
        {simMode === 'market' ? (
          <div className="rounded-xl bg-slate-50 dark:bg-slate-900/50 p-3.5 sm:p-4 space-y-3.5">
            <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
              {/* Left: TAIEX Points & Drop % */}
              <div className="lg:col-span-7 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <span className="text-xs font-bold text-slate-800 dark:text-slate-100 flex items-center gap-1.5">
                      <TrendingDown className="h-4 w-4 text-red-500" />
                      加權指數跌至
                    </span>
                    <div className="flex items-center gap-1 tabular-nums">
                      <input
                        type="number"
                        step="10"
                        min="0"
                        max={Math.round(baseIndexPoints)}
                        value={targetPointsInput}
                        onFocus={() => setEditingTargetPoints(true)}
                        onBlur={() => {
                          setEditingTargetPoints(false)
                          const n = Number(targetPointsInput)
                          if (Number.isFinite(n) && n >= 0) {
                            applyTargetIndexPoints(n)
                          } else {
                            setTargetPointsInput(String(simIndexPoints))
                          }
                        }}
                        onChange={(e) => {
                          setTargetPointsInput(e.target.value)
                          const n = Number(e.target.value)
                          if (e.target.value.trim() !== '' && Number.isFinite(n) && n >= 0) {
                            applyTargetIndexPoints(n)
                          }
                        }}
                        aria-label="模擬加權目標點數"
                        className="w-24 rounded-lg border border-red-400/60 bg-white dark:bg-slate-900 px-2 py-1 text-right text-sm font-extrabold text-slate-900 dark:text-slate-100 focus:border-red-500 focus:outline-none"
                      />
                      <span className="text-xs font-semibold text-slate-500">點</span>
                    </div>
                    <span
                      className={`text-xs font-bold tabular-nums ${
                        marketShockPct < 0 ? pnlText(marketShockPct) : 'text-slate-400'
                      }`}
                    >
                      ({simIndexDeltaPts === 0 ? '0 點' : `${formatNumber(simIndexDeltaPts, 0)} 點`} /{' '}
                      {marketShockPct === 0 ? '0%' : `${marketShockPct.toFixed(1)}%`})
                    </span>
                  </div>

                  {/* Compact Base Points inline editor */}
                  <div className="flex items-center gap-1.5 text-[11px] text-slate-500 dark:text-slate-400 tabular-nums">
                    <span>基準</span>
                    <input
                      type="number"
                      step="1"
                      min="1"
                      value={
                        customBasePointsStr !== ''
                          ? customBasePointsStr
                          : String(Math.round(liveIndexPoints))
                      }
                      onChange={(e) => setCustomBasePointsStr(e.target.value)}
                      aria-label="加權基準點數"
                      className="w-20 rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-1.5 py-0.5 text-right font-semibold text-slate-700 dark:text-slate-200 focus:border-blue-500 focus:outline-none"
                    />
                    <span className="text-[10px] text-slate-400">
                      {isUsingLiveIndex ? '即時' : customBasePointsStr !== '' ? '自訂' : '預估'}
                    </span>
                    <button
                      type="button"
                      onClick={() => {
                        setCustomBasePointsStr('')
                        onRefreshIndexQuote()
                      }}
                      title="刷新即時加權點數"
                      className="rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 p-1 text-slate-500 hover:text-blue-600 hover:border-blue-400 transition"
                    >
                      <RefreshCw className={`h-3 w-3 ${indexQuoteFetching ? 'animate-spin' : ''}`} />
                    </button>
                  </div>
                </div>

                <input
                  type="range"
                  min={-50}
                  max={0}
                  step={0.5}
                  value={marketShockPct}
                  onChange={(e) => setMarketShockPct(Number(e.target.value))}
                  aria-label="模擬加權下跌幅度"
                  className="w-full accent-red-500 cursor-pointer"
                />

                {/* Drop-% quick pills only (no point-drop pills) */}
                <div className="flex flex-wrap items-center gap-1.5">
                  {MARKET_PRESETS.map((p) => (
                    <button
                      key={p.pct}
                      type="button"
                      onClick={() => setMarketShockPct(p.pct)}
                      className={`rounded-lg border px-2.5 py-1 text-[11px] font-medium transition ${
                        Math.abs(marketShockPct - p.pct) < 0.05
                          ? 'border-red-500 bg-red-500 text-white'
                          : 'border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-600 dark:text-slate-300 hover:border-red-400'
                      }`}
                    >
                      {p.label}
                    </button>
                  ))}
                </div>
              </div>

              {/* Right: Portfolio Beta Control */}
              <div className="lg:col-span-5 rounded-xl border border-indigo-500/20 bg-white dark:bg-[#131C31] p-3.5 space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <div className="text-xs font-bold text-slate-800 dark:text-slate-100 flex items-center gap-1.5">
                      <Activity className="h-3.5 w-3.5 text-indigo-500" />
                      持股波動倍數 (Beta)
                    </div>
                    <div className="text-[10.5px] text-slate-400">
                      大盤跌 1%，你的持股大約跌 β%
                    </div>
                  </div>
                  <div className="flex items-center gap-1 tabular-nums">
                    <span className="text-xs text-slate-400">β</span>
                    <input
                      type="number"
                      step="0.05"
                      min="0.2"
                      max="3.0"
                      value={portfolioBeta}
                      onChange={(e) => {
                        const v = Number(e.target.value)
                        if (Number.isFinite(v) && v >= 0.2 && v <= 3.0) {
                          setPortfolioBeta(Number(v.toFixed(2)))
                        }
                      }}
                      aria-label="投組 Beta 值"
                      className="w-16 rounded-lg border border-indigo-400/50 bg-slate-50 dark:bg-slate-900 px-2 py-0.5 text-right text-sm font-extrabold text-indigo-600 dark:text-indigo-400 focus:border-indigo-500 focus:outline-none"
                    />
                  </div>
                </div>

                <input
                  type="range"
                  min={0.2}
                  max={3.0}
                  step={0.05}
                  value={portfolioBeta}
                  onChange={(e) => setPortfolioBeta(Number(e.target.value))}
                  aria-label="調整投組 Beta 值"
                  className="w-full accent-indigo-500 cursor-pointer"
                />

                <div className="flex flex-wrap gap-1">
                  {BETA_PRESETS.map((bp) => (
                    <button
                      key={bp.value}
                      type="button"
                      onClick={() => setPortfolioBeta(bp.value)}
                      className={`rounded-md border px-2 py-0.5 text-[11px] font-medium transition ${
                        Math.abs(portfolioBeta - bp.value) < 0.01
                          ? 'border-indigo-500 bg-indigo-600 text-white'
                          : 'border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:border-indigo-400'
                      }`}
                    >
                      {bp.label}
                    </button>
                  ))}
                  {historicalBeta !== null && (
                    <button
                      type="button"
                      onClick={() => setPortfolioBeta(historicalBeta)}
                      className={`rounded-md border px-2 py-0.5 text-[11px] font-semibold transition ${
                        Math.abs(portfolioBeta - historicalBeta) < 0.01
                          ? 'border-emerald-500 bg-emerald-600 text-white'
                          : 'border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 hover:bg-emerald-500/20'
                      }`}
                      title="依您近一年投組績效與加權指數計算的實際歷史 Beta 值"
                    >
                      我的 1Y β ({historicalBeta.toFixed(2)})
                    </button>
                  )}
                </div>

                <div className="rounded-lg bg-indigo-500/[0.06] dark:bg-indigo-500/10 px-2.5 py-1.5 text-[11px] text-slate-600 dark:text-slate-300 tabular-nums">
                  加權{' '}
                  <strong className={pnlText(marketShockPct)}>
                    {marketShockPct.toFixed(1)}%
                  </strong>{' '}
                  × β{' '}
                  <strong className="text-indigo-600 dark:text-indigo-400">
                    {portfolioBeta.toFixed(2)}
                  </strong>{' '}
                  ＝ 持股預估{' '}
                  <strong className={pnlText(effectiveStockShockPct)}>
                    {effectiveStockShockPct.toFixed(1)}%
                  </strong>
                  {marketShockPct * portfolioBeta < -95 && (
                    <span className="ml-1 text-[10px] text-amber-600 dark:text-amber-400">
                      (封頂 -95%)
                    </span>
                  )}
                </div>
              </div>
            </div>

            {/* Defense Point Strip */}
            {indexDefenseLevels &&
              (indexDefenseLevels.marginCall130 || indexDefenseLevels.pledgeCall130) && (
                <div className="rounded-xl border border-amber-500/25 bg-amber-500/[0.06] dark:bg-amber-500/[0.09] px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs">
                  <div className="flex flex-wrap items-center gap-x-4 gap-y-1 tabular-nums">
                    <span className="font-bold text-amber-700 dark:text-amber-300 inline-flex items-center gap-1">
                      <Target className="h-3.5 w-3.5" />
                      130% 追繳防線：
                    </span>
                    {indexDefenseLevels.marginCall130 && (
                      <span className="text-slate-700 dark:text-slate-200">
                        融資約在加權{' '}
                        <strong className="text-red-600 dark:text-red-400">
                          {formatNumber(indexDefenseLevels.marginCall130.triggerPoints, 0)} 點
                        </strong>{' '}
                        <span className="text-[11px] text-slate-500">
                          ({formatNumber(indexDefenseLevels.marginCall130.deltaPoints, 0)} 點 /{' '}
                          {indexDefenseLevels.marginCall130.indexDropPct.toFixed(1)}%)
                        </span>
                      </span>
                    )}
                    {indexDefenseLevels.pledgeCall130 && (
                      <span className="text-slate-700 dark:text-slate-200">
                        質押約在{' '}
                        <strong className="text-purple-600 dark:text-purple-400">
                          {formatNumber(indexDefenseLevels.pledgeCall130.triggerPoints, 0)} 點
                        </strong>{' '}
                        <span className="text-[11px] text-slate-500">
                          ({indexDefenseLevels.pledgeCall130.indexDropPct.toFixed(1)}%)
                        </span>
                      </span>
                    )}
                  </div>
                  {indexDefenseLevels.marginCall130 &&
                    !indexDefenseLevels.marginCall130.alreadyTriggered && (
                      <button
                        type="button"
                        onClick={() =>
                          applyTargetIndexPoints(indexDefenseLevels.marginCall130!.triggerPoints)
                        }
                        className="shrink-0 rounded-lg border border-red-500/40 bg-red-500/10 px-2.5 py-1 text-[11px] font-semibold text-red-600 dark:text-red-400 hover:bg-red-500/20 transition"
                      >
                        試算追繳點位
                      </button>
                    )}
                </div>
              )}
          </div>
        ) : (
          <div className="rounded-xl bg-slate-50 dark:bg-slate-900/50 p-3.5 sm:p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs font-semibold text-slate-700 dark:text-slate-200 flex items-center gap-1.5">
                <SlidersHorizontal className="h-4 w-4 text-blue-500" />
                個別設定各持股漲跌幅（例如模擬單一重倉股連續跌停）
              </span>
              <button
                type="button"
                onClick={() => {
                  const shockVal = Math.max(-50, Math.min(20, Math.round(effectiveStockShockPct)))
                  const next: Record<string, number> = {}
                  for (const s of leverageSymbols) next[s.symbol] = shockVal
                  setCustomShocks(next)
                }}
                className="rounded-lg border border-indigo-500/35 bg-indigo-500/10 px-2.5 py-1 text-[11px] font-semibold text-indigo-600 dark:text-indigo-300 hover:bg-indigo-500/20 transition"
              >
                全部套用 {effectiveStockShockPct.toFixed(1)}%
              </button>
            </div>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              {leverageSymbols.map((s) => {
                const shock = customShocks[s.symbol] ?? 0
                const simPrice = s.currentPrice * (1 + shock / 100)
                return (
                  <div
                    key={s.symbol}
                    className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#131C31] p-3 space-y-2"
                  >
                    <div className="flex items-center justify-between gap-2 text-xs">
                      <div className="truncate">
                        <span className="font-bold">{s.symbol}</span>{' '}
                        <span className="text-slate-500 dark:text-slate-400">
                          {s.name !== s.symbol ? s.name : ''}
                        </span>
                      </div>
                      <div className="tabular-nums text-right shrink-0">
                        <span className="font-semibold">
                          {formatMoney(simPrice, s.currency, 2)}
                        </span>
                        <span
                          className={`ml-1.5 font-bold ${
                            shock === 0 ? 'text-slate-400' : pnlText(shock)
                          }`}
                        >
                          ({shock > 0 ? '+' : ''}
                          {shock}%)
                        </span>
                      </div>
                    </div>
                    <input
                      type="range"
                      min={-50}
                      max={20}
                      step={1}
                      value={shock}
                      onChange={(e) =>
                        setCustomShocks((prev) => ({
                          ...prev,
                          [s.symbol]: Number(e.target.value),
                        }))
                      }
                      className="w-full accent-blue-500 cursor-pointer"
                    />
                    <div className="flex items-center justify-between gap-1 text-[11px]">
                      <div className="flex gap-1">
                        {[-10, -20, -30, -50, 0].map((v) => (
                          <button
                            key={v}
                            type="button"
                            onClick={() =>
                              setCustomShocks((prev) => ({ ...prev, [s.symbol]: v }))
                            }
                            className={`rounded px-1.5 py-0.5 border transition ${
                              shock === v
                                ? 'border-blue-500 bg-blue-600 text-white'
                                : 'border-slate-200 dark:border-slate-700 text-slate-500 hover:border-blue-400'
                            }`}
                          >
                            {v === 0 ? '原價' : `${v}%`}
                          </button>
                        ))}
                      </div>
                      <span className="text-slate-400 tabular-nums">
                        現價 {formatMoney(s.currentPrice, s.currency, 2)}
                      </span>
                    </div>
                  </div>
                )
              })}
            </div>
          </div>
        )}

        {/* Simulated Live Results + Rescue Calculator */}
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
          {/* Left: Plain-Language Verdict + Key Simulated Metrics + Gauge */}
          <div className="lg:col-span-7 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-900/50 p-4 space-y-4">
            {/* Plain-language Verdict Banner */}
            <div
              className={`rounded-xl px-3.5 py-2.5 flex items-start gap-2.5 text-xs ${
                simulation.worstSimRatio !== null && simulation.worstSimRatio < 130
                  ? 'bg-red-500/10 border border-red-500/30 text-red-700 dark:text-red-300'
                  : simulation.worstSimRatio !== null && simulation.worstSimRatio < alertThreshold
                    ? 'bg-amber-500/10 border border-amber-500/30 text-amber-800 dark:text-amber-300'
                    : 'bg-emerald-500/10 border border-emerald-500/25 text-emerald-800 dark:text-emerald-300'
              }`}
            >
              {simulation.worstSimRatio !== null && simulation.worstSimRatio < 130 ? (
                <ShieldAlert className="h-4 w-4 shrink-0 mt-0.5 text-red-500" />
              ) : simulation.worstSimRatio !== null && simulation.worstSimRatio < alertThreshold ? (
                <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5 text-amber-500" />
              ) : (
                <CheckCircle2 className="h-4 w-4 shrink-0 mt-0.5 text-emerald-500" />
              )}
              <div className="leading-relaxed">
                {simulation.worstSimRatio !== null && simulation.worstSimRatio < 130 ? (
                  <>
                    <strong>會觸發 130% 追繳！</strong>
                    建議至少準備 <strong className="tabular-nums">{fmt(totalCashTo130)}</strong> 現金還款，才能避免斷頭。
                  </>
                ) : simulation.worstSimRatio !== null && simulation.worstSimRatio < alertThreshold ? (
                  <>
                    <strong>已進入警戒區（低於 {alertThreshold}%）。</strong>
                    雖尚未追繳，但再跌一點就會觸發，建議提前預留資金。
                  </>
                ) : (
                  <>
                    <strong>此情境維持率仍處於安全水位，無需補繳。</strong>
                  </>
                )}
              </div>
            </div>

            {/* Key Simulated Metrics (adaptive columns) */}
            <div
              className={`grid gap-3 ${
                hasMargin && hasPledge ? 'grid-cols-2 sm:grid-cols-4' : 'grid-cols-3'
              }`}
            >
              {hasMargin && (
                <div>
                  <div className="text-[11px] text-slate-500 dark:text-slate-400">模擬融資維持率</div>
                  <div className={`mt-0.5 text-lg sm:text-xl font-bold tabular-nums ${simMarginMeta.textClass}`}>
                    {simulation.simMarginRatio !== null ? `${simulation.simMarginRatio.toFixed(1)}%` : '—'}
                  </div>
                </div>
              )}
              {hasPledge && (
                <div>
                  <div className="text-[11px] text-slate-500 dark:text-slate-400">模擬質押維持率</div>
                  <div className={`mt-0.5 text-lg sm:text-xl font-bold tabular-nums ${simPledgeMeta.textClass}`}>
                    {simulation.simPledgeRatio !== null ? `${simulation.simPledgeRatio.toFixed(1)}%` : '—'}
                  </div>
                </div>
              )}
              <div>
                <div className="text-[11px] text-slate-500 dark:text-slate-400">模擬帳面變化</div>
                <div className={`mt-0.5 text-lg sm:text-xl font-bold tabular-nums ${pnlText(simulation.simLossTwd)}`}>
                  {fmt(simulation.simLossTwd, true)}
                </div>
              </div>
              <div>
                <div className="text-[11px] text-slate-500 dark:text-slate-400">模擬後淨資產</div>
                <div className="mt-0.5 text-lg sm:text-xl font-bold tabular-nums">
                  {fmt(simulation.simNetAssets)}
                </div>
              </div>
            </div>

            {/* Visual Maintenance Ratio Gauge Bar */}
            {gaugeBaseRatio !== null && gaugeRatio !== null && (
              <div className="space-y-1.5 pt-2 border-t border-slate-200 dark:border-slate-800">
                <div className="flex items-center justify-between text-[11px] text-slate-500 dark:text-slate-400">
                  <span>{gaugeTitle}</span>
                  <span className="tabular-nums">
                    目前 {gaugeBaseRatio.toFixed(1)}% → 模擬{' '}
                    <strong className={gaugeMeta.textClass}>{gaugeRatio.toFixed(1)}%</strong>
                  </span>
                </div>
                <div className="relative h-3.5 rounded-full bg-slate-200 dark:bg-slate-800 overflow-hidden">
                  <div
                    className="absolute inset-y-0 left-0 bg-red-500/20"
                    style={{ width: `${gaugePos(130)}%` }}
                  />
                  <div
                    className="absolute inset-y-0 bg-amber-500/20"
                    style={{
                      left: `${gaugePos(130)}%`,
                      width: `${Math.max(0, gaugePos(alertThreshold) - gaugePos(130))}%`,
                    }}
                  />
                  <div
                    className={`absolute inset-y-0 left-0 rounded-full transition-all duration-200 ${gaugeMeta.barClass}`}
                    style={{ width: `${gaugePos(gaugeRatio)}%` }}
                  />
                  <div
                    className="absolute inset-y-0 w-0.5 bg-red-600 z-10"
                    style={{ left: `${gaugePos(130)}%` }}
                    title="130% 追繳線"
                  />
                  <div
                    className="absolute inset-y-0 w-0.5 bg-amber-500 z-10"
                    style={{ left: `${gaugePos(alertThreshold)}%` }}
                    title={`${alertThreshold}% 警戒線`}
                  />
                </div>
                <div className="relative h-4 text-[10px] text-slate-400 tabular-nums">
                  <span
                    className="absolute -translate-x-1/2 whitespace-nowrap text-red-500 font-semibold"
                    style={{ left: `${gaugePos(130)}%` }}
                  >
                    130% 追繳
                  </span>
                  {Math.abs(alertThreshold - 130) >= 12 && (
                    <span
                      className="absolute -translate-x-1/2 whitespace-nowrap text-amber-500 font-semibold"
                      style={{ left: `${gaugePos(alertThreshold)}%` }}
                    >
                      {alertThreshold}% 警戒
                    </span>
                  )}
                  {Math.abs(alertThreshold - 166) >= 12 && (
                    <span
                      className="hidden sm:inline absolute -translate-x-1/2 whitespace-nowrap"
                      style={{ left: `${gaugePos(166)}%` }}
                    >
                      166%
                    </span>
                  )}
                </div>
              </div>
            )}
          </div>

          {/* Right: Simplified Rescue Calculator */}
          <div className="lg:col-span-5 rounded-xl border border-blue-500/25 bg-blue-500/[0.04] dark:bg-slate-900/60 p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs font-bold text-slate-800 dark:text-slate-100">
                補繳自救試算（目標水位）
              </span>
              <div className="inline-flex rounded-lg bg-slate-200/70 dark:bg-slate-800 p-0.5 text-[11px]">
                {TARGET_RATIOS.map((tr) => (
                  <button
                    key={tr}
                    type="button"
                    onClick={() => setTargetRatio(tr)}
                    className={`rounded px-2 py-0.5 font-semibold transition ${
                      targetRatio === tr
                        ? 'bg-blue-600 text-white'
                        : 'text-slate-600 dark:text-slate-300'
                    }`}
                  >
                    {tr}%
                  </button>
                ))}
              </div>
            </div>

            {simulation.marginCashNeeded <= 0 && simulation.pledgeCashNeeded <= 0 ? (
              <div className="rounded-xl bg-emerald-500/10 border border-emerald-500/25 p-3.5 text-xs text-emerald-700 dark:text-emerald-300 flex items-center gap-2">
                <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-500" />
                <span>
                  維持率仍高於目標 <strong>{targetRatio}%</strong>，目前不需補錢或補股。
                </span>
              </div>
            ) : (
              <div className="space-y-2.5 text-xs">
                {simulation.marginCashNeeded > 0 && (
                  <>
                    <div className="rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-3">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
                          推薦：補現金還款（現償）拉回 {targetRatio}%
                        </span>
                      </div>
                      <div className="mt-1 text-lg font-extrabold text-red-500 tabular-nums">
                        {fmt(simulation.marginCashNeeded)}
                      </div>
                      <div className="text-[10.5px] text-slate-400 mt-0.5">
                        直接減少借款金額，拉升維持率最省錢
                      </div>
                    </div>

                    <div className="rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-2.5">
                      <button
                        type="button"
                        onClick={() => setShowCollateralDetail((v) => !v)}
                        className="w-full flex items-center justify-between text-[11px] font-medium text-slate-600 dark:text-slate-300"
                      >
                        <span>
                          或改補「現股擔保」（上市約{' '}
                          <strong className="tabular-nums text-slate-800 dark:text-slate-100">
                            {fmt(simulation.marginCollEffNeeded / 0.7)}
                          </strong>
                          ）
                        </span>
                        {showCollateralDetail ? (
                          <ChevronUp className="h-3.5 w-3.5 text-slate-400 shrink-0" />
                        ) : (
                          <ChevronDown className="h-3.5 w-3.5 text-slate-400 shrink-0" />
                        )}
                      </button>
                      {showCollateralDetail && (
                        <div className="mt-2 pt-2 border-t border-slate-100 dark:border-slate-800 space-y-1 text-[11px] tabular-nums">
                          <div className="flex justify-between">
                            <span className="text-slate-500">上市現股（7 折計）</span>
                            <span className="font-semibold">
                              {fmt(simulation.marginCollEffNeeded / 0.7)}
                            </span>
                          </div>
                          <div className="flex justify-between">
                            <span className="text-slate-500">上櫃現股（6 折計）</span>
                            <span className="font-semibold">
                              {fmt(simulation.marginCollEffNeeded / 0.6)}
                            </span>
                          </div>
                          <div className="flex justify-between">
                            <span className="text-slate-500">100% 折數擔保</span>
                            <span className="font-semibold">{fmt(simulation.marginCollEffNeeded)}</span>
                          </div>
                        </div>
                      )}
                    </div>
                  </>
                )}

                {simulation.pledgeCashNeeded > 0 && (
                  <div className="rounded-lg bg-white dark:bg-slate-900 border border-purple-500/25 p-3">
                    <div className="text-[11px] text-slate-500 dark:text-slate-400">
                      質押拉回 {targetRatio}% 需補金額
                    </div>
                    <div className="mt-1 flex justify-between font-bold tabular-nums">
                      <span className="text-purple-600 dark:text-purple-400">
                        還款 {fmt(simulation.pledgeCashNeeded)}
                      </span>
                      <span className="text-slate-600 dark:text-slate-300">
                        或補股 {fmt(simulation.pledgeCollNeeded)}
                      </span>
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Collapsible Scenario Matrix (keeps main view clean!) */}
      <div className="card overflow-hidden">
        <button
          type="button"
          onClick={() => setShowMatrix((v) => !v)}
          className="w-full px-4 sm:px-5 py-3.5 flex items-center justify-between gap-2 text-left hover:bg-slate-50/80 dark:hover:bg-slate-800/40 transition"
        >
          <div className="flex items-center gap-2 min-w-0">
            <Table2 className="h-4 w-4 text-blue-500 shrink-0" />
            <div className="min-w-0">
              <div className="text-sm font-bold text-slate-800 dark:text-slate-100">
                加權 -5% ～ -50% 跌幅情境速查表
              </div>
              <div className="text-[11px] text-slate-500 dark:text-slate-400 truncate tabular-nums">
                以基準 {formatNumber(Math.round(baseIndexPoints), 0)} 點、β = {portfolioBeta.toFixed(2)} 一次對照 8 種大跌情境
              </div>
            </div>
          </div>
          <span className="inline-flex items-center gap-1 shrink-0 rounded-lg border border-slate-200 dark:border-slate-700 px-2.5 py-1 text-xs font-medium text-slate-600 dark:text-slate-300">
            {showMatrix ? '收合' : '展開'}
            {showMatrix ? <ChevronUp className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
          </span>
        </button>

        {showMatrix && (
          <div className="px-3.5 sm:px-5 pb-4 pt-1 border-t border-slate-200/70 dark:border-slate-800">
            <p className="text-[11px] text-slate-400 mb-2.5">
              點擊任一列即可直接套用到上方壓力測試模擬器
            </p>

            {/* Mobile Card List */}
            <div className="md:hidden space-y-2 tabular-nums">
              {scenarioRows.map((r) => {
                const st = ratioStatus(r.worstRatio, alertThreshold)
                const active = simMode === 'market' && Math.abs(marketShockPct - r.drop) < 0.05
                return (
                  <button
                    key={r.drop}
                    type="button"
                    onClick={() => {
                      setSimMode('market')
                      setMarketShockPct(r.drop)
                    }}
                    className={`w-full text-left rounded-xl border p-3 transition ${
                      active
                        ? 'border-blue-500 bg-blue-500/[0.08]'
                        : 'border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-900/50'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-x-2">
                        <span className={`text-sm font-extrabold ${pnlText(r.drop)}`}>
                          {formatNumber(r.indexPts, 0)} 點 ({r.drop}%)
                        </span>
                        <span className="text-[11px] text-indigo-600 dark:text-indigo-400 font-semibold">
                          持股 {r.effectiveDrop.toFixed(1)}%
                        </span>
                      </div>
                      <span className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${st.badgeClass}`}>
                        {st.label}
                      </span>
                    </div>
                    <div className="mt-2 grid grid-cols-2 gap-2 text-[11px]">
                      {hasMargin && (
                        <div className="flex justify-between">
                          <span className="text-slate-400">融資維持率</span>
                          <strong className={ratioStatus(r.mRatio, alertThreshold).textClass}>
                            {r.mRatio !== null ? `${r.mRatio.toFixed(1)}%` : '—'}
                          </strong>
                        </div>
                      )}
                      {hasPledge && (
                        <div className="flex justify-between">
                          <span className="text-slate-400">質押維持率</span>
                          <strong className={ratioStatus(r.pRatio, alertThreshold).textClass}>
                            {r.pRatio !== null ? `${r.pRatio.toFixed(1)}%` : '—'}
                          </strong>
                        </div>
                      )}
                      <div className="flex justify-between">
                        <span className="text-slate-400">130% 需補</span>
                        <strong className="text-slate-700 dark:text-slate-200">
                          {r.cashTo130 > 0 ? fmt(r.cashTo130) : '無需補繳'}
                        </strong>
                      </div>
                      <div className="flex justify-between">
                        <span className="text-slate-400">預估虧損</span>
                        <strong className={pnlText(r.lossTwd)}>{fmt(r.lossTwd, true)}</strong>
                      </div>
                    </div>
                  </button>
                )
              })}
            </div>

            {/* Desktop Table */}
            <div className="hidden md:block overflow-x-auto">
              <table className="w-full text-xs sm:text-sm">
                <thead className="bg-slate-50 dark:bg-slate-800/80 text-xs text-slate-500 dark:text-slate-400 border-b border-slate-200 dark:border-slate-800">
                  <tr>
                    <th className="px-3 py-2 text-left font-medium">加權模擬點數</th>
                    <th className="px-3 py-2 text-right font-medium">持股預估 (×β)</th>
                    {hasMargin && <th className="px-3 py-2 text-right font-medium">融資維持率</th>}
                    {hasPledge && <th className="px-3 py-2 text-right font-medium">質押維持率</th>}
                    <th className="px-3 py-2 text-right font-medium">預估帳面損益</th>
                    <th className="px-3 py-2 text-right font-medium">130% 免追繳需補</th>
                    <th className="px-3 py-2 text-right font-medium">160% 安心需補</th>
                    <th className="px-3 py-2 text-center font-medium">狀態</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200/70 dark:divide-slate-800 tabular-nums">
                  {scenarioRows.map((r) => {
                    const st = ratioStatus(r.worstRatio, alertThreshold)
                    return (
                      <tr
                        key={r.drop}
                        onClick={() => {
                          setSimMode('market')
                          setMarketShockPct(r.drop)
                        }}
                        className={`cursor-pointer transition-colors ${
                          simMode === 'market' && Math.abs(marketShockPct - r.drop) < 0.05
                            ? 'bg-blue-500/[0.08]'
                            : 'hover:bg-slate-50 dark:hover:bg-slate-800/40'
                        }`}
                      >
                        <td className="px-3 py-2.5">
                          <span className="font-bold text-slate-900 dark:text-slate-100">
                            {formatNumber(r.indexPts, 0)} 點
                          </span>
                          <span className={`ml-1.5 text-xs font-semibold ${pnlText(r.drop)}`}>
                            ({r.drop}% / {formatNumber(r.indexDeltaPts, 0)})
                          </span>
                        </td>
                        <td className={`px-3 py-2.5 text-right font-semibold ${pnlText(r.effectiveDrop)}`}>
                          {r.effectiveDrop.toFixed(1)}%
                        </td>
                        {hasMargin && (
                          <td className={`px-3 py-2.5 text-right font-bold ${ratioStatus(r.mRatio, alertThreshold).textClass}`}>
                            {r.mRatio !== null ? `${r.mRatio.toFixed(1)}%` : '—'}
                          </td>
                        )}
                        {hasPledge && (
                          <td className={`px-3 py-2.5 text-right font-bold ${ratioStatus(r.pRatio, alertThreshold).textClass}`}>
                            {r.pRatio !== null ? `${r.pRatio.toFixed(1)}%` : '—'}
                          </td>
                        )}
                        <td className={`px-3 py-2.5 text-right ${pnlText(r.lossTwd)}`}>
                          {fmt(r.lossTwd, true)}
                        </td>
                        <td className="px-3 py-2.5 text-right font-semibold">
                          {r.cashTo130 > 0 ? fmt(r.cashTo130) : '—'}
                        </td>
                        <td className="px-3 py-2.5 text-right text-slate-500 dark:text-slate-400">
                          {r.cashTo160 > 0 ? fmt(r.cashTo160) : '—'}
                        </td>
                        <td className="px-3 py-2.5 text-center">
                          <span className={`inline-block rounded-full px-2 py-0.5 text-[11px] font-semibold ${st.badgeClass}`}>
                            {st.label}
                          </span>
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
