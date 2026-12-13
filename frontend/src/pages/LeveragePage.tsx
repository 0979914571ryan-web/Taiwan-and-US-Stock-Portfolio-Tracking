import React, { useEffect, useMemo, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  Flame,
  Gauge,
  Landmark,
  Lock,
  RefreshCw,
  RotateCcw,
  Shield,
  ShieldAlert,
  SlidersHorizontal,
  Target,
  TrendingDown,
} from 'lucide-react'
import { api } from '../api/client'
import { AlertBanner } from '../components/AlertBanner'
import { type StockSuggestion, TransactionFormModal } from '../components/TransactionFormModal'
import { useAuth } from '../context/AuthContext'
import { usePreferences } from '../context/PreferencesContext'
import { useChartPreference } from '../hooks/useChartPreference'
import type { HoldingItem, TransactionPayload, TxType } from '../types/api'
import { formatMoney, formatNumber } from '../utils/format'
import { refreshAllPortfolioData } from '../utils/refreshAll'

const MARKET_PRESETS = [
  { pct: 0, label: '目前 0%' },
  { pct: -5, label: '-5% 回檔' },
  { pct: -10, label: '-10% 修正' },
  { pct: -15, label: '-15% 急跌' },
  { pct: -20, label: '-20% 熊市' },
  { pct: -30, label: '-30% 股災' },
  { pct: -40, label: '-40% 極端' },
  { pct: -50, label: '-50% 腰斬' },
]

const SCENARIO_DROPS = [-5, -10, -15, -20, -25, -30, -40, -50]
const TARGET_RATIOS = [120, 130, 150, 160, 166]

type IndexSymbol = '^TWII' | '^GSPC' | '^SOX' | '^IXIC'

const INDEX_OPTIONS: Array<{
  symbol: IndexSymbol
  label: string
  shortLabel: string
  market: 'TW' | 'US'
  fallbackPoints: number
  pointDrops: number[]
}> = [
  {
    symbol: '^TWII',
    label: '台灣加權指數 (TAIEX)',
    shortLabel: '加權指數',
    market: 'TW',
    fallbackPoints: 23000,
    pointDrops: [-500, -1000, -2000, -3000, -5000],
  },
  {
    symbol: '^GSPC',
    label: 'S&P 500 指數',
    shortLabel: 'S&P 500',
    market: 'US',
    fallbackPoints: 6000,
    pointDrops: [-200, -500, -1000, -1500],
  },
  {
    symbol: '^SOX',
    label: '費城半導體指數',
    shortLabel: '費半',
    market: 'US',
    fallbackPoints: 5000,
    pointDrops: [-300, -500, -1000, -1500],
  },
  {
    symbol: '^IXIC',
    label: '那斯達克指數',
    shortLabel: 'NASDAQ',
    market: 'US',
    fallbackPoints: 19000,
    pointDrops: [-500, -1000, -2000, -4000],
  },
]

const BETA_PRESETS = [
  { value: 0.7, label: '0.7 防禦' },
  { value: 1.0, label: '1.0 大盤' },
  { value: 1.2, label: '1.2 積極' },
  { value: 1.5, label: '1.5 高波動' },
  { value: 2.0, label: '2.0 兩倍' },
]

const isSimMode = (v: unknown): v is 'market' | 'custom' => v === 'market' || v === 'custom'
const isIndexSymbol = (v: unknown): v is IndexSymbol =>
  v === '^TWII' || v === '^GSPC' || v === '^SOX' || v === '^IXIC'
const isMarketShockPct = (v: unknown): v is number =>
  typeof v === 'number' && Number.isFinite(v) && v >= -50 && v <= 0
const isPortfolioBeta = (v: unknown): v is number =>
  typeof v === 'number' && Number.isFinite(v) && v >= 0.2 && v <= 3.0
const isCustomShocks = (v: unknown): v is Record<string, number> => {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false
  return Object.entries(v as Record<string, unknown>).every(
    ([k, val]) =>
      typeof k === 'string' &&
      typeof val === 'number' &&
      Number.isFinite(val) &&
      val >= -50 &&
      val <= 20
  )
}
const isTargetRatio = (v: unknown): v is number =>
  typeof v === 'number' && TARGET_RATIOS.includes(v)

/** Taiwan brokerage rule: truncate maintenance ratio unconditionally to 2 decimal places. */
function floorPct2(val: number): number {
  return Math.floor(val * 100 + 1e-9) / 100
}

function ratioStatus(ratio: number | null, alertThreshold = 150) {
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
      label: '觸發追繳 (<130%)',
      textClass: 'text-red-500',
      badgeClass: 'bg-red-500 text-white',
      barClass: 'bg-red-500',
    }
  }
  if (ratio < alertThreshold) {
    return {
      label: `警戒區 (<${alertThreshold}%)`,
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

export const LeveragePage: React.FC = () => {
  const queryClient = useQueryClient()
  const { status } = useAuth()
  const isViewer = Boolean(status?.is_viewer) && !status?.is_admin
  const { formatVal, pnlText, refetchIntervalMs } = usePreferences()

  const [simMode, setSimMode] = useChartPreference<'market' | 'custom'>(
    'leverage_sim_mode',
    'market',
    isSimMode
  )
  const [indexSymbol, setIndexSymbol] = useChartPreference<IndexSymbol>(
    'leverage_index_symbol',
    '^TWII',
    isIndexSymbol
  )
  const [marketShockPct, setMarketShockPct] = useChartPreference<number>(
    'leverage_market_shock_pct',
    -15,
    isMarketShockPct
  )
  const [portfolioBeta, setPortfolioBeta] = useChartPreference<number>(
    'leverage_portfolio_beta',
    1.0,
    isPortfolioBeta
  )
  const [customBasePointsStr, setCustomBasePointsStr] = useState<string>('')
  const [targetPointsInput, setTargetPointsInput] = useState<string>('')
  const [editingTargetPoints, setEditingTargetPoints] = useState<boolean>(false)
  const [customShocks, setCustomShocks] = useChartPreference<Record<string, number>>(
    'leverage_custom_shocks',
    {},
    isCustomShocks
  )
  const [targetRatio, setTargetRatio] = useChartPreference<number>(
    'leverage_target_ratio',
    160,
    isTargetRatio
  )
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

  const { data: accounts = [] } = useQuery({
    queryKey: ['accounts'],
    queryFn: () => api.listAccounts(),
  })

  const { data: defaultAccount } = useQuery({
    queryKey: ['default-account'],
    queryFn: () => api.getDefaultAccount(),
  })

  const indexMeta = useMemo(
    () => INDEX_OPTIONS.find((opt) => opt.symbol === indexSymbol) ?? INDEX_OPTIONS[0],
    [indexSymbol]
  )

  const {
    data: indexQuote,
    isFetching: indexQuoteFetching,
    refetch: refetchIndexQuote,
  } = useQuery({
    queryKey: ['index-quote', indexSymbol],
    queryFn: () => api.getQuote(indexSymbol, indexMeta.market),
    staleTime: 60 * 1000,
    retry: 1,
  })

  const { data: benchmarkBetaData } = useQuery({
    queryKey: ['leverage-beta', indexSymbol],
    queryFn: () => api.getBenchmark(indexSymbol, '1Y', true),
    staleTime: 5 * 60 * 1000,
    retry: 0,
  })

  const historicalBeta = useMemo(() => {
    const b = benchmarkBetaData?.beta
    if (typeof b === 'number' && Number.isFinite(b) && b >= 0.2 && b <= 3.0) {
      return Number(b.toFixed(2))
    }
    return null
  }, [benchmarkBetaData?.beta])

  const liveIndexPoints =
    indexQuote?.price && indexQuote.price > 0 ? indexQuote.price : indexMeta.fallbackPoints
  const parsedCustomBase = Number(customBasePointsStr)
  const baseIndexPoints =
    customBasePointsStr.trim() !== '' && Number.isFinite(parsedCustomBase) && parsedCustomBase > 0
      ? parsedCustomBase
      : liveIndexPoints
  const isUsingLiveIndex =
    customBasePointsStr.trim() === '' && Boolean(indexQuote?.price && indexQuote.price > 0)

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

  const fx = summary?.usd_twd_rate ?? 32.0
  const fmt = (v: number, showSign = false) => formatVal(v, fx, showSign)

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

  // Extract all holdings participating in margin, collateral, or pledge
  const leverageHoldings = useMemo(() => {
    return (summary?.holdings || []).filter(
      (h) =>
        h.position_type === 'MARGIN' ||
        h.collateral_locked_qty > 0 ||
        h.pledge_locked_qty > 0 ||
        h.margin_loan_twd > 0 ||
        h.pledge_loan_twd > 0
    )
  }, [summary])

  // Distinct symbols involved in leverage for per-symbol custom shock controls
  const leverageSymbols = useMemo(() => {
    const map = new Map<
      string,
      {
        symbol: string
        name: string
        market: 'TW' | 'US'
        currency: string
        currentPrice: number
        marginMvTwd: number
        collateralEffMvTwd: number
        pledgeMvTwd: number
      }
    >()
    for (const h of leverageHoldings) {
      const cur = map.get(h.symbol) || {
        symbol: h.symbol,
        name: h.name || h.symbol,
        market: h.market,
        currency: h.currency,
        currentPrice: h.current_price,
        marginMvTwd: 0,
        collateralEffMvTwd: 0,
        pledgeMvTwd: 0,
      }
      if (h.position_type === 'MARGIN') {
        cur.marginMvTwd += h.market_value_twd
      }
      if (h.collateral_locked_qty > 0) {
        cur.collateralEffMvTwd += h.collateral_locked_qty * h.current_price * h.fx_rate * h.collateral_haircut
      }
      if (h.pledge_locked_qty > 0) {
        cur.pledgeMvTwd += h.pledge_locked_qty * h.current_price * h.fx_rate
      }
      map.set(h.symbol, cur)
    }
    return Array.from(map.values())
  }, [leverageHoldings])

  const getShockForSymbol = (sym: string): number => {
    if (simMode === 'market') return effectiveStockShockPct
    return customShocks[sym] ?? 0
  }

  const alertThreshold = useMemo(() => {
    const acctThresholds = (summary?.risk.accounts || []).map((a) => a.alert_threshold)
    if (acctThresholds.length > 0) return Math.max(...acctThresholds)
    return defaultAccount?.maintenance_alert_threshold ?? 150
  }, [summary, defaultAccount])

  // Core Stress Test Simulation
  const simulation = useMemo(() => {
    if (!summary) return null
    const risk = summary.risk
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

    // Rescue calculations to reach targetRatio (e.g. 130% / 150% / 160% / 166%)
    const targetDec = targetRatio / 100
    const marginCashNeeded =
      marginLoan > 0 ? Math.max(0, marginLoan - simMarginNumerator / targetDec) : 0
    const marginCollEffNeeded =
      marginLoan > 0 ? Math.max(0, marginLoan * targetDec - simMarginNumerator) : 0

    const pledgeCashNeeded =
      pledgeLoan > 0 ? Math.max(0, pledgeLoan - simPledgeMv / targetDec) : 0
    const pledgeCollNeeded =
      pledgeLoan > 0 ? Math.max(0, pledgeLoan * targetDec - simPledgeMv) : 0

    return {
      simTotalMv,
      simNetAssets,
      simLossTwd,
      simMarginNumerator,
      simMarginRatio,
      simPledgeMv,
      simPledgeRatio,
      marginCashNeeded,
      marginCollEffNeeded,
      pledgeCashNeeded,
      pledgeCollNeeded,
    }
  }, [summary, simMode, effectiveStockShockPct, customShocks, targetRatio])

  // Reverse Index Point Thresholds: at what index points (given current Beta) does margin/pledge hit 130% or alertThreshold?
  const indexDefenseLevels = useMemo(() => {
    if (!summary || baseIndexPoints <= 0 || portfolioBeta <= 0) return null
    const risk = summary.risk
    const computeLevel = (bufferPct: number | null) => {
      if (bufferPct === null) return null
      // Holdings can drop bufferPct% before hitting threshold; with Beta, index drop = -bufferPct / beta
      const indexDropPct = -(bufferPct / portfolioBeta)
      const triggerPoints = Math.max(0, Math.round(baseIndexPoints * (1 + indexDropPct / 100)))
      const deltaPoints = triggerPoints - Math.round(baseIndexPoints)
      return {
        indexDropPct,
        triggerPoints,
        deltaPoints,
        alreadyTriggered: bufferPct <= 0,
      }
    }

    // Buffer to alertThreshold (e.g. 150%) for margin
    const marginAlertBufferPct =
      risk.total_margin_loan_twd > 0 &&
      risk.margin_holdings_mv_twd + risk.collateral_effective_mv_twd > 0
        ? (1 -
            (risk.total_margin_loan_twd * (alertThreshold / 100)) /
              (risk.margin_holdings_mv_twd + risk.collateral_effective_mv_twd)) *
          100
        : null

    return {
      marginCall130: computeLevel(risk.margin_buffer_to_130_pct),
      marginAlert: computeLevel(marginAlertBufferPct),
      pledgeCall130: computeLevel(risk.pledge_buffer_to_130_pct),
    }
  }, [summary, baseIndexPoints, portfolioBeta, alertThreshold])

  // Scenario Matrix (-5% to -50% index drop, scaled by portfolioBeta)
  const scenarioRows = useMemo(() => {
    if (!summary) return []
    const risk = summary.risk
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
  }, [summary, portfolioBeta, baseIndexPoints])

  // Single-stock stress threshold: if ONLY this stock drops, at what price does overall margin ratio hit 130%?
  const singleStockCallThresholds = useMemo(() => {
    const out: Record<string, { triggerPrice: number | null; dropPct: number | null; limitDownDays: number | null }> = {}
    if (!summary || summary.risk.total_margin_loan_twd <= 0) return out
    const totalNum = summary.risk.margin_holdings_mv_twd + summary.risk.collateral_effective_mv_twd
    const loan = summary.risk.total_margin_loan_twd
    const marginHeadroom = totalNum - loan * 1.3

    for (const s of leverageSymbols) {
      const symContribution = s.marginMvTwd + s.collateralEffMvTwd
      if (symContribution <= 0 || s.currentPrice <= 0) {
        out[s.symbol] = { triggerPrice: null, dropPct: null, limitDownDays: null }
        continue
      }
      if (marginHeadroom <= 0) {
        out[s.symbol] = { triggerPrice: s.currentPrice, dropPct: 0, limitDownDays: 0 }
        continue
      }
      const requiredDropFrac = marginHeadroom / symContribution
      if (requiredDropFrac >= 1) {
        // Even if this stock goes to 0, other holdings still keep ratio >= 130%
        out[s.symbol] = { triggerPrice: 0, dropPct: -100, limitDownDays: null }
      } else {
        const triggerPrice = s.currentPrice * (1 - requiredDropFrac)
        const dropPct = -(requiredDropFrac * 100)
        // Number of -10% Taiwan limit-down sessions: 0.9^n = 1 - requiredDropFrac
        const limitDownDays = Math.log(1 - requiredDropFrac) / Math.log(0.9)
        out[s.symbol] = { triggerPrice, dropPct, limitDownDays }
      }
    }
    return out
  }, [summary, leverageSymbols])

  const handleOpenQuickAction = (h: HoldingItem, txType: TxType) => {
    setQuickModal({
      open: true,
      prefill: {
        account_id: h.account_id,
        tx_type: txType,
        market: h.market,
        symbol: h.symbol,
        name: h.name,
        quantity:
          txType === 'COLLATERAL_RELEASE'
            ? h.collateral_locked_qty
            : txType === 'PLEDGE_RELEASE'
              ? h.pledge_locked_qty
              : h.quantity,
        price: txType === 'MARGIN_SELL' ? h.current_price : 0,
      },
    })
  }

  const handleSubmitTx = async (payload: TransactionPayload) => {
    await api.createTransaction(payload)
    void refreshAllPortfolioData(queryClient)
  }

  if (isLoading) {
    return (
      <div className="space-y-6 animate-pulse">
        <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
          {[...Array(4)].map((_, i) => (
            <div key={i} className="h-28 rounded-2xl bg-slate-200 dark:bg-slate-800" />
          ))}
        </div>
        <div className="h-96 rounded-2xl bg-slate-200 dark:bg-slate-800" />
      </div>
    )
  }

  if (error || !summary) {
    return (
      <div className="rounded-2xl border border-red-500/30 bg-red-500/10 p-6 text-sm text-red-500">
        載入槓桿風控資料失敗：{error instanceof Error ? error.message : '未知錯誤'}
      </div>
    )
  }

  const risk = summary.risk
  const hasAnyLeverage = risk.total_margin_loan_twd > 0 || risk.total_pledge_loan_twd > 0
  const estAnnualInterest = risk.est_daily_interest_twd * 365
  const breakevenReturnPct =
    summary.net_assets_twd > 0 ? (estAnnualInterest / summary.net_assets_twd) * 100 : 0

  const curMarginMeta = ratioStatus(risk.margin_maintenance_ratio, alertThreshold)
  const curPledgeMeta = ratioStatus(risk.pledge_maintenance_ratio, alertThreshold)
  const simMarginMeta = ratioStatus(simulation?.simMarginRatio ?? null, alertThreshold)
  const simPledgeMeta = ratioStatus(simulation?.simPledgeRatio ?? null, alertThreshold)

  // Gauge helper (maps 80%..260% onto 0%..100%)
  const gaugePos = (r: number | null) => {
    if (r === null) return 0
    return Math.max(0, Math.min(100, ((r - 80) / (260 - 80)) * 100))
  }

  return (
    <div className="space-y-6">
      <AlertBanner alerts={risk.alerts} />

      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="page-title flex items-center gap-2">
            <Gauge className="h-6 w-6 text-amber-500" />
            槓桿管理與壓力測試
          </h1>
          <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
            即時監控融資／質押維持率與計息成本，並模擬大盤或單一重倉股下跌時的追繳風險與自救試算
          </p>
        </div>
      </div>

      {/* 4 Core Leverage KPI Cards */}
      <div className="grid grid-cols-2 xl:grid-cols-4 gap-2.5 sm:gap-4">
        <div className="card p-3.5 sm:p-5">
          <div className="flex items-center justify-between gap-1 text-[11px] sm:text-xs text-slate-500 dark:text-slate-400">
            <span className="truncate">融資整戶維持率</span>
            <span className={`shrink-0 rounded-full px-1.5 sm:px-2 py-0.5 text-[10px] font-semibold ${curMarginMeta.badgeClass}`}>
              {curMarginMeta.label}
            </span>
          </div>
          <div className={`mt-1.5 sm:mt-2 text-lg sm:text-2xl font-bold tabular-nums ${curMarginMeta.textClass}`}>
            {risk.margin_maintenance_ratio !== null ? `${risk.margin_maintenance_ratio.toFixed(2)}%` : '無融資'}
          </div>
          <div className="mt-1 sm:mt-1.5 text-[11px] sm:text-xs text-slate-500 dark:text-slate-400 tabular-nums">
            {risk.margin_buffer_to_130_pct !== null
              ? `距 130% 追繳尚可承受跌 ${risk.margin_buffer_to_130_pct.toFixed(1)}%`
              : '目前無融資借款部位'}
          </div>
        </div>

        <div className="card p-3.5 sm:p-5">
          <div className="flex items-center justify-between gap-1 text-[11px] sm:text-xs text-slate-500 dark:text-slate-400">
            <span className="truncate">股票質押維持率</span>
            {risk.pledge_maintenance_ratio !== null ? (
              <span className={`shrink-0 rounded-full px-1.5 sm:px-2 py-0.5 text-[10px] font-semibold ${curPledgeMeta.badgeClass}`}>
                {curPledgeMeta.label}
              </span>
            ) : (
              <Shield className="h-4 w-4 text-purple-500 shrink-0" />
            )}
          </div>
          <div
            className={`mt-1.5 sm:mt-2 text-lg sm:text-2xl font-bold tabular-nums ${
              risk.pledge_maintenance_ratio !== null ? curPledgeMeta.textClass : ''
            }`}
          >
            {risk.pledge_maintenance_ratio !== null ? `${risk.pledge_maintenance_ratio.toFixed(2)}%` : '無質押'}
          </div>
          <div className="mt-1 sm:mt-1.5 text-[11px] sm:text-xs text-slate-500 dark:text-slate-400 tabular-nums">
            {risk.pledge_buffer_to_130_pct !== null
              ? `質押借款 ${fmt(risk.total_pledge_loan_twd)} · 緩衝 ${risk.pledge_buffer_to_130_pct.toFixed(1)}%`
              : '目前無股票質押部位'}
          </div>
        </div>

        <div className="card p-3.5 sm:p-5">
          <div className="flex items-center justify-between gap-1 text-[11px] sm:text-xs text-slate-500 dark:text-slate-400">
            <span className="truncate">總槓桿負債（含息）</span>
            <ShieldAlert className="h-4 w-4 text-amber-500 shrink-0" />
          </div>
          <div className="mt-1.5 sm:mt-2 text-lg sm:text-2xl font-bold tabular-nums text-amber-600 dark:text-amber-400 truncate">
            {fmt(risk.total_liabilities_twd)}
          </div>
          <div className="mt-1 sm:mt-1.5 text-[11px] sm:text-xs text-slate-500 dark:text-slate-400 tabular-nums">
            融資 {fmt(risk.total_margin_loan_twd)} · 質押 {fmt(risk.total_pledge_loan_twd)} · 息{' '}
            {fmt(risk.total_accrued_interest_twd)}
          </div>
        </div>

        <div className="card p-3.5 sm:p-5">
          <div className="flex items-center justify-between gap-1 text-[11px] sm:text-xs text-slate-500 dark:text-slate-400">
            <span className="truncate">實質槓桿與利息拖累</span>
            <Landmark className="h-4 w-4 text-indigo-500 shrink-0" />
          </div>
          <div className="mt-1.5 sm:mt-2 text-lg sm:text-2xl font-bold tabular-nums">
            {risk.effective_leverage !== null ? `${risk.effective_leverage.toFixed(2)}x` : '1.00x'}
          </div>
          <div className="mt-1 sm:mt-1.5 text-[11px] sm:text-xs text-slate-500 dark:text-slate-400 tabular-nums">
            月息 {fmt(risk.est_monthly_interest_twd)} · 年息約 {fmt(estAnnualInterest)}（{breakevenReturnPct.toFixed(2)}%）
          </div>
        </div>
      </div>

      {/* Interactive Stress Test Simulator */}
      <div className="card p-4 sm:p-5 space-y-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-base font-bold flex items-center gap-2">
              <Flame className="h-4 w-4 text-red-500" />
              槓桿壓力測試模擬器（Stress Test）
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
              即時試算股價下跌對整戶維持率與淨資產的衝擊，並自動算出免追繳所需補繳現金或抵繳現股
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <div className="inline-flex rounded-lg bg-slate-100 dark:bg-slate-800 p-0.5 text-xs">
              <button
                type="button"
                onClick={() => setSimMode('market')}
                className={`rounded-md px-3 py-1.5 font-medium transition ${
                  simMode === 'market' ? 'bg-blue-600 text-white' : 'text-slate-600 dark:text-slate-300'
                }`}
              >
                大盤點數 × Beta 模擬
              </button>
              <button
                type="button"
                onClick={() => setSimMode('custom')}
                className={`rounded-md px-3 py-1.5 font-medium transition ${
                  simMode === 'custom' ? 'bg-blue-600 text-white' : 'text-slate-600 dark:text-slate-300'
                }`}
              >
                個別標的跌幅自訂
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
              className="inline-flex items-center gap-1 rounded-lg border border-slate-300 dark:border-slate-700 px-2.5 py-1.5 text-xs hover:bg-slate-50 dark:hover:bg-slate-800"
              title="重設模擬跌幅與 Beta"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              重設
            </button>
          </div>
        </div>

        {!hasAnyLeverage ? (
          <div className="rounded-xl border border-dashed border-slate-300 dark:border-slate-700 p-8 text-center space-y-2">
            <CheckCircle2 className="h-8 w-8 text-emerald-500 mx-auto" />
            <div className="text-sm font-semibold">目前帳戶沒有進行中的融資或質押負債</div>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              當您新增「融資買進」或「股票質押」紀錄後，壓力測試模擬器、維持率水位條與追繳自救試算會自動啟用。
            </p>
          </div>
        ) : (
          <div className="space-y-5">
            {/* Controls: Market Index Points + Beta OR Per-symbol custom sliders */}
            {simMode === 'market' ? (
              <div className="rounded-xl bg-slate-50 dark:bg-slate-900/50 p-4 space-y-4">
                {/* Top bar: Index selector + live base index points */}
                <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-slate-200/80 dark:border-slate-800">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-xs font-semibold text-slate-600 dark:text-slate-300 mr-1">
                      參考大盤：
                    </span>
                    {INDEX_OPTIONS.map((opt) => (
                      <button
                        key={opt.symbol}
                        type="button"
                        onClick={() => {
                          setIndexSymbol(opt.symbol)
                          setCustomBasePointsStr('')
                        }}
                        className={`rounded-lg border px-2.5 py-1 text-xs font-medium transition ${
                          indexSymbol === opt.symbol
                            ? 'border-blue-500 bg-blue-600 text-white'
                            : 'border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-600 dark:text-slate-300 hover:border-blue-400'
                        }`}
                      >
                        {opt.shortLabel}
                      </button>
                    ))}
                  </div>

                  <div className="flex items-center gap-2 text-xs tabular-nums">
                    <span className="text-slate-500 dark:text-slate-400">基準點數：</span>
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
                      aria-label="目前大盤基準點數"
                      className="w-24 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-2 py-1 text-right font-bold focus:border-blue-500 focus:outline-none"
                    />
                    <span className="text-[11px] text-slate-400">
                      {isUsingLiveIndex ? '即時' : customBasePointsStr !== '' ? '自訂' : '預估'}
                    </span>
                    <button
                      type="button"
                      onClick={() => {
                        setCustomBasePointsStr('')
                        void refetchIndexQuote()
                      }}
                      title="刷新即時大盤點數"
                      className="rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 p-1.5 text-slate-500 hover:text-blue-600 hover:border-blue-400 transition"
                    >
                      <RefreshCw className={`h-3.5 w-3.5 ${indexQuoteFetching ? 'animate-spin' : ''}`} />
                    </button>
                  </div>
                </div>

                {/* Two-Column Controls: Left Index Points & Drop % | Right Portfolio Beta */}
                <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
                  {/* Index Points & Drop % */}
                  <div className="lg:col-span-7 space-y-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-xs font-semibold text-slate-700 dark:text-slate-200 flex items-center gap-1.5">
                        <TrendingDown className="h-4 w-4 text-red-500" />
                        模擬{indexMeta.shortLabel}跌至
                      </span>
                      <div className="flex items-center gap-2 tabular-nums">
                        <div className="flex items-center gap-1">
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
                            aria-label="模擬目標大盤點數"
                            className="w-28 rounded-lg border border-red-400/60 bg-white dark:bg-slate-900 px-2.5 py-1 text-right text-sm font-extrabold text-slate-900 dark:text-slate-100 focus:border-red-500 focus:outline-none"
                          />
                          <span className="text-xs font-semibold text-slate-500">點</span>
                        </div>
                        <span
                          className={`text-sm font-bold ${
                            marketShockPct < 0 ? pnlText(marketShockPct) : 'text-slate-400'
                          }`}
                        >
                          ({simIndexDeltaPts === 0 ? '0 點' : `${formatNumber(simIndexDeltaPts, 0)} 點`} /{' '}
                          {marketShockPct === 0 ? '0%' : `${marketShockPct.toFixed(1)}%`})
                        </span>
                      </div>
                    </div>

                    <input
                      type="range"
                      min={-50}
                      max={0}
                      step={0.5}
                      value={marketShockPct}
                      onChange={(e) => setMarketShockPct(Number(e.target.value))}
                      aria-label="模擬大盤下跌幅度"
                      className="w-full accent-red-500 cursor-pointer"
                    />

                    {/* Point-drop quick pills + % presets */}
                    <div className="space-y-1.5">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-[11px] text-slate-400">快選點數：</span>
                        {indexMeta.pointDrops.map((pts) => {
                          const target = Math.max(0, Math.round(baseIndexPoints + pts))
                          const isActive = Math.abs(simIndexPoints - target) <= 5
                          return (
                            <button
                              key={pts}
                              type="button"
                              onClick={() => applyTargetIndexPoints(target)}
                              className={`rounded-lg border px-2 py-0.5 text-[11px] font-medium tabular-nums transition ${
                                isActive
                                  ? 'border-red-500 bg-red-500 text-white'
                                  : 'border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-600 dark:text-slate-300 hover:border-red-400'
                              }`}
                            >
                              {formatNumber(pts, 0)}點 ({formatNumber(target, 0)})
                            </button>
                          )
                        })}
                      </div>
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-[11px] text-slate-400">快選跌幅：</span>
                        {MARKET_PRESETS.map((p) => (
                          <button
                            key={p.pct}
                            type="button"
                            onClick={() => setMarketShockPct(p.pct)}
                            className={`rounded-lg border px-2 py-0.5 text-[11px] font-medium transition ${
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
                  </div>

                  {/* Portfolio Beta Control */}
                  <div className="lg:col-span-5 rounded-xl border border-indigo-500/20 bg-white dark:bg-[#131C31] p-3.5 space-y-2.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-bold text-slate-800 dark:text-slate-100 flex items-center gap-1.5">
                        <Activity className="h-4 w-4 text-indigo-500" />
                        投組 Beta (β) 敏感度
                      </span>
                      <div className="flex items-center gap-1 tabular-nums">
                        <span className="text-xs text-slate-400">β =</span>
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
                          title="依您近一年投組績效與此大盤計算的實際歷史 Beta 值"
                        >
                          套用我的 1Y 歷史 β ({historicalBeta.toFixed(2)})
                        </button>
                      )}
                    </div>

                    <div className="rounded-lg bg-indigo-500/[0.06] dark:bg-indigo-500/10 px-2.5 py-2 text-[11px] text-slate-600 dark:text-slate-300 tabular-nums">
                      大盤{' '}
                      <strong className={pnlText(marketShockPct)}>
                        {marketShockPct.toFixed(1)}%
                      </strong>{' '}
                      × β{' '}
                      <strong className="text-indigo-600 dark:text-indigo-400">
                        {portfolioBeta.toFixed(2)}
                      </strong>{' '}
                      ＝ 持股預估跌幅{' '}
                      <strong className={`text-xs ${pnlText(effectiveStockShockPct)}`}>
                        {effectiveStockShockPct.toFixed(2)}%
                      </strong>
                      {marketShockPct * portfolioBeta < -95 && (
                        <span className="ml-1 text-[10px] text-amber-600 dark:text-amber-400">
                          (已封頂 -95%)
                        </span>
                      )}
                    </div>
                  </div>
                </div>

                {/* Reverse Index Call Thresholds (大盤追繳防線點位) */}
                {indexDefenseLevels &&
                  (indexDefenseLevels.marginCall130 || indexDefenseLevels.pledgeCall130) && (
                    <div className="rounded-xl border border-amber-500/25 bg-amber-500/[0.05] dark:bg-amber-500/[0.08] px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs">
                      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 tabular-nums">
                        <span className="font-bold text-amber-700 dark:text-amber-300 inline-flex items-center gap-1">
                          <Target className="h-3.5 w-3.5" />
                          依 β = {portfolioBeta.toFixed(2)} 推算大盤防線：
                        </span>
                        {indexDefenseLevels.marginCall130 && (
                          <span className="text-slate-700 dark:text-slate-200">
                            融資 130% 追繳線約{' '}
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
                            質押 130% 追繳線約{' '}
                            <strong className="text-purple-600 dark:text-purple-400">
                              {formatNumber(indexDefenseLevels.pledgeCall130.triggerPoints, 0)} 點
                            </strong>{' '}
                            <span className="text-[11px] text-slate-500">
                              ({formatNumber(indexDefenseLevels.pledgeCall130.deltaPoints, 0)} 點 /{' '}
                              {indexDefenseLevels.pledgeCall130.indexDropPct.toFixed(1)}%)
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
                            一鍵模擬追繳點位
                          </button>
                        )}
                    </div>
                  )}
              </div>
            ) : (
              <div className="rounded-xl bg-slate-50 dark:bg-slate-900/50 p-4 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-slate-700 dark:text-slate-200 flex items-center gap-1.5">
                    <SlidersHorizontal className="h-4 w-4 text-blue-500" />
                    針對各槓桿相關標的個別調整模擬漲跌幅（例如模擬單一重倉股連續跌停）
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
                    套用目前大盤 × β ({effectiveStockShockPct.toFixed(1)}%) 到全部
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
                          <div>
                            <span className="font-bold">{s.symbol}</span>{' '}
                            <span className="text-slate-500 dark:text-slate-400">
                              {s.name !== s.symbol ? s.name : ''}
                            </span>
                          </div>
                          <div className="tabular-nums text-right">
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

            {/* Simulated Live Results + Gauge */}
            {simulation && (
              <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
                {/* Left: Gauge & Simulated Ratios */}
                <div className="lg:col-span-2 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-900/50 p-4 space-y-4">
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                    <div>
                      <div className="text-[11px] text-slate-500 dark:text-slate-400">模擬融資維持率</div>
                      <div className={`mt-0.5 text-xl font-bold tabular-nums ${simMarginMeta.textClass}`}>
                        {simulation.simMarginRatio !== null
                          ? `${simulation.simMarginRatio.toFixed(2)}%`
                          : '無融資'}
                      </div>
                      {simulation.simMarginRatio !== null && (
                        <span
                          className={`mt-1 inline-block rounded-full px-2 py-0.5 text-[10px] font-semibold ${simMarginMeta.badgeClass}`}
                        >
                          {simMarginMeta.label}
                        </span>
                      )}
                    </div>

                    <div>
                      <div className="text-[11px] text-slate-500 dark:text-slate-400">模擬質押維持率</div>
                      <div className={`mt-0.5 text-xl font-bold tabular-nums ${simPledgeMeta.textClass}`}>
                        {simulation.simPledgeRatio !== null
                          ? `${simulation.simPledgeRatio.toFixed(2)}%`
                          : '無質押'}
                      </div>
                    </div>

                    <div>
                      <div className="text-[11px] text-slate-500 dark:text-slate-400">模擬帳面變化</div>
                      <div className={`mt-0.5 text-xl font-bold tabular-nums ${pnlText(simulation.simLossTwd)}`}>
                        {fmt(simulation.simLossTwd, true)}
                      </div>
                    </div>

                    <div>
                      <div className="text-[11px] text-slate-500 dark:text-slate-400">模擬後淨資產</div>
                      <div className="mt-0.5 text-xl font-bold tabular-nums">
                        {fmt(simulation.simNetAssets)}
                      </div>
                    </div>
                  </div>

                  {/* Visual Margin Ratio Gauge Bar */}
                  {risk.margin_maintenance_ratio !== null && simulation.simMarginRatio !== null && (
                    <div className="space-y-2 pt-2 border-t border-slate-200 dark:border-slate-800">
                      <div className="flex items-center justify-between text-[11px] text-slate-500 dark:text-slate-400">
                        <span>融資維持率安全水位尺（80% ～ 260%）</span>
                        <span className="tabular-nums">
                          目前 {risk.margin_maintenance_ratio.toFixed(2)}% → 模擬{' '}
                          <strong className={simMarginMeta.textClass}>
                            {simulation.simMarginRatio.toFixed(2)}%
                          </strong>
                        </span>
                      </div>
                      <div className="relative h-4 rounded-full bg-slate-200 dark:bg-slate-800 overflow-hidden">
                        {/* Danger zone < 130% */}
                        <div
                          className="absolute inset-y-0 left-0 bg-red-500/20"
                          style={{ width: `${gaugePos(130)}%` }}
                        />
                        {/* Warning zone 130% - alertThreshold */}
                        <div
                          className="absolute inset-y-0 bg-amber-500/20"
                          style={{
                            left: `${gaugePos(130)}%`,
                            width: `${Math.max(0, gaugePos(alertThreshold) - gaugePos(130))}%`,
                          }}
                        />
                        {/* Simulated level fill */}
                        <div
                          className={`absolute inset-y-0 left-0 rounded-full transition-all duration-200 ${simMarginMeta.barClass}`}
                          style={{ width: `${gaugePos(simulation.simMarginRatio)}%` }}
                        />
                        {/* 130% Call line marker */}
                        <div
                          className="absolute inset-y-0 w-0.5 bg-red-600 z-10"
                          style={{ left: `${gaugePos(130)}%` }}
                          title="130% 追繳線"
                        />
                        {/* Alert threshold marker */}
                        <div
                          className="absolute inset-y-0 w-0.5 bg-amber-500 z-10"
                          style={{ left: `${gaugePos(alertThreshold)}%` }}
                          title={`${alertThreshold}% 警戒線`}
                        />
                      </div>
                      <div className="relative h-5 text-[10px] text-slate-400 tabular-nums">
                        <span
                          className="absolute -translate-x-1/2 whitespace-nowrap text-red-500 font-semibold"
                          style={{ left: `${gaugePos(130)}%` }}
                        >
                          130%<span className="hidden sm:inline"> 追繳</span>
                        </span>
                        {Math.abs(alertThreshold - 130) >= 12 && (
                          <span
                            className="absolute -translate-x-1/2 whitespace-nowrap text-amber-500 font-semibold"
                            style={{ left: `${gaugePos(alertThreshold)}%` }}
                          >
                            {alertThreshold}%<span className="hidden sm:inline"> 警戒</span>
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

                {/* Right: Call Margin Rescue Calculator */}
                <div className="rounded-xl border border-blue-500/25 bg-blue-500/[0.04] dark:bg-slate-900/60 p-4 space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-xs font-bold text-slate-800 dark:text-slate-100">
                      追繳自救試算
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
                    <div className="rounded-xl bg-emerald-500/10 border border-emerald-500/25 p-3 text-xs text-emerald-600 dark:text-emerald-400 flex items-center gap-2">
                      <CheckCircle2 className="h-4 w-4 shrink-0" />
                      <span>
                        在此模擬情境下，維持率仍高於目標水位 <strong>{targetRatio}%</strong>，無需補繳。
                      </span>
                    </div>
                  ) : (
                    <div className="space-y-2.5 text-xs">
                      {simulation.marginCashNeeded > 0 && (
                        <>
                          <div className="rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-2.5">
                            <div className="text-[11px] text-slate-500 dark:text-slate-400">
                              方案 A：融資補繳現金（現償）拉回 {targetRatio}%
                            </div>
                            <div className="mt-0.5 text-base font-bold text-red-500 tabular-nums">
                              {fmt(simulation.marginCashNeeded)}
                            </div>
                          </div>
                          <div className="rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-2.5 space-y-1">
                            <div className="text-[11px] text-slate-500 dark:text-slate-400">
                              方案 B：補抵繳現股市值拉回 {targetRatio}%
                            </div>
                            <div className="flex justify-between tabular-nums">
                              <span className="text-slate-500">100% 折數</span>
                              <span className="font-semibold">{fmt(simulation.marginCollEffNeeded)}</span>
                            </div>
                            <div className="flex justify-between tabular-nums">
                              <span className="text-slate-500">上市 70% 折數</span>
                              <span className="font-semibold">
                                {fmt(simulation.marginCollEffNeeded / 0.7)}
                              </span>
                            </div>
                            <div className="flex justify-between tabular-nums">
                              <span className="text-slate-500">上櫃 60% 折數</span>
                              <span className="font-semibold">
                                {fmt(simulation.marginCollEffNeeded / 0.6)}
                              </span>
                            </div>
                          </div>
                        </>
                      )}
                      {simulation.pledgeCashNeeded > 0 && (
                        <div className="rounded-lg bg-white dark:bg-slate-900 border border-purple-500/25 p-2.5">
                          <div className="text-[11px] text-slate-500 dark:text-slate-400">
                            質押需補繳還款／補擔保品拉回 {targetRatio}%
                          </div>
                          <div className="mt-0.5 flex justify-between tabular-nums">
                            <span>還款：{fmt(simulation.pledgeCashNeeded)}</span>
                            <span>補股：{fmt(simulation.pledgeCollNeeded)}</span>
                          </div>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              </div>
            )}
          </div>
        )}
      </div>

      {/* Scenario Matrix Table */}
      {hasAnyLeverage && (
        <div className="card p-3.5 sm:p-5 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="text-base font-bold">
                {indexMeta.shortLabel}點數與 Beta 跌幅情境速查表
              </h2>
              <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5 tabular-nums">
                以基準 {formatNumber(Math.round(baseIndexPoints), 0)} 點、投組 β = {portfolioBeta.toFixed(2)} 換算（點擊任一列即可帶入上方模擬）
              </p>
            </div>
          </div>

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
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                      <span className={`text-sm font-extrabold ${pnlText(r.drop)}`}>
                        {formatNumber(r.indexPts, 0)} 點 ({r.drop}%)
                      </span>
                      <span className="text-[11px] text-indigo-600 dark:text-indigo-400 font-semibold">
                        持股 {r.effectiveDrop.toFixed(1)}%
                      </span>
                      <span className={`text-xs font-semibold ${pnlText(r.lossTwd)}`}>
                        {fmt(r.lossTwd, true)}
                      </span>
                    </div>
                    <span className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${st.badgeClass}`}>
                      {st.label}
                    </span>
                  </div>
                  <div className="mt-2 grid grid-cols-2 gap-2 text-[11px]">
                    <div className="flex justify-between">
                      <span className="text-slate-400">融資維持率</span>
                      <strong className={ratioStatus(r.mRatio, alertThreshold).textClass}>
                        {r.mRatio !== null ? `${r.mRatio.toFixed(1)}%` : '—'}
                      </strong>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-slate-400">質押維持率</span>
                      <strong className={ratioStatus(r.pRatio, alertThreshold).textClass}>
                        {r.pRatio !== null ? `${r.pRatio.toFixed(1)}%` : '—'}
                      </strong>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-slate-400">130% 需補</span>
                      <strong className="text-slate-700 dark:text-slate-200">
                        {r.cashTo130 > 0 ? fmt(r.cashTo130) : '—'}
                      </strong>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-slate-400">160% 需補</span>
                      <strong className="text-slate-600 dark:text-slate-300">
                        {r.cashTo160 > 0 ? fmt(r.cashTo160) : '—'}
                      </strong>
                    </div>
                  </div>
                </button>
              )
            })}
          </div>

          {/* Tablet & Desktop Table */}
          <div className="hidden md:block overflow-x-auto">
            <table className="w-full text-xs sm:text-sm">
              <thead className="bg-slate-50 dark:bg-slate-800/80 text-xs text-slate-500 dark:text-slate-400 border-b border-slate-200 dark:border-slate-800">
                <tr>
                  <th className="px-3 py-2.5 text-left font-medium">{indexMeta.shortLabel}模擬點數</th>
                  <th className="px-3 py-2.5 text-right font-medium">持股預估 (×β)</th>
                  <th className="px-3 py-2.5 text-right font-medium">模擬融資維持率</th>
                  <th className="px-3 py-2.5 text-right font-medium">模擬質押維持率</th>
                  <th className="px-3 py-2.5 text-right font-medium">預估帳面虧損</th>
                  <th className="px-3 py-2.5 text-right font-medium">免追繳 (130%) 需補現金</th>
                  <th className="px-3 py-2.5 text-right font-medium">安全線 (160%) 需補現金</th>
                  <th className="px-3 py-2.5 text-center font-medium">風險燈號</th>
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
                      <td className={`px-3 py-2.5 text-right font-bold ${ratioStatus(r.mRatio, alertThreshold).textClass}`}>
                        {r.mRatio !== null ? `${r.mRatio.toFixed(2)}%` : '—'}
                      </td>
                      <td className={`px-3 py-2.5 text-right font-bold ${ratioStatus(r.pRatio, alertThreshold).textClass}`}>
                        {r.pRatio !== null ? `${r.pRatio.toFixed(2)}%` : '—'}
                      </td>
                      <td className={`px-3 py-2.5 text-right ${pnlText(r.lossTwd)}`}>
                        {fmt(r.lossTwd, true)}
                      </td>
                      <td className="px-3 py-2.5 text-right font-semibold">
                        {r.cashTo130 > 0 ? fmt(r.cashTo130) : '—'}
                      </td>
                      <td className="px-3 py-2.5 text-right text-slate-600 dark:text-slate-300">
                        {r.cashTo160 > 0 ? fmt(r.cashTo160) : '—'}
                      </td>
                      <td className="px-3 py-2.5 text-center">
                        <span className={`inline-block rounded-full px-2.5 py-0.5 text-[11px] font-semibold ${st.badgeClass}`}>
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

      {/* Leverage Positions Detail Table & Per-Stock 130% Call Threshold */}
      <div className="card p-4 sm:p-5 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-base font-bold">融資、抵繳與質押部位明細</h2>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
              檢視各筆槓桿借款、累計利息與單股觸及整戶 130% 追繳之臨界股價，並支援一鍵還款／解除抵繳
            </p>
          </div>
        </div>

        {leverageHoldings.length === 0 ? (
          <div className="py-10 text-center text-sm text-slate-400">
            目前沒有任何融資、現股抵繳或股票質押部位。
          </div>
        ) : (
          <>
            {/* Mobile Leverage Position Cards */}
            <div className="md:hidden space-y-2.5 tabular-nums">
              {leverageHoldings.map((h) => {
                const isMargin = h.position_type === 'MARGIN'
                const effMv = isMargin
                  ? h.market_value_twd
                  : h.collateral_locked_qty > 0
                    ? h.collateral_locked_qty * h.current_price * h.fx_rate * h.collateral_haircut
                    : h.pledge_locked_qty * h.current_price * h.fx_rate
                const loan = h.margin_loan_twd + h.pledge_loan_twd
                const callInfo = singleStockCallThresholds[h.symbol]
                return (
                  <div
                    key={`${h.account_id}-${h.symbol}-${h.position_type}`}
                    className="rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-900/50 p-3 space-y-2.5"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5 flex-wrap">
                          <span className="text-sm font-bold">
                            {h.market === 'TW' && h.name && h.name !== h.symbol ? h.name : h.symbol}
                          </span>
                          <span className="text-[11px] text-slate-400">
                            {h.market === 'TW' ? h.symbol : h.name !== h.symbol ? h.name : ''}
                          </span>
                          {isMargin && (
                            <span className="rounded bg-amber-500/15 text-amber-600 dark:text-amber-400 px-1.5 py-0.5 text-[10px] font-semibold">
                              融資
                            </span>
                          )}
                          {h.collateral_locked_qty > 0 && (
                            <span className="inline-flex items-center gap-0.5 rounded bg-indigo-500/15 text-indigo-500 px-1.5 py-0.5 text-[10px] font-semibold">
                              <Lock className="h-2.5 w-2.5" />
                              抵繳 {formatNumber(h.collateral_locked_qty, 0)}
                            </span>
                          )}
                          {h.pledge_locked_qty > 0 && (
                            <span className="inline-flex items-center gap-0.5 rounded bg-purple-500/15 text-purple-500 px-1.5 py-0.5 text-[10px] font-semibold">
                              <Shield className="h-2.5 w-2.5" />
                              質押 {formatNumber(h.pledge_locked_qty, 0)}
                            </span>
                          )}
                        </div>
                        <div className="text-[10.5px] text-slate-400 mt-0.5">
                          {h.account_name} · {formatNumber(h.quantity, 0)} 股 @ {formatMoney(h.current_price, h.currency, 2)}
                        </div>
                      </div>
                    </div>

                    <div className="grid grid-cols-2 gap-2 text-[11px] bg-white dark:bg-[#131C31] rounded-lg p-2.5 border border-slate-200/70 dark:border-slate-800">
                      <div>
                        <div className="text-[10px] text-slate-400">有效擔保市值</div>
                        <div className="font-semibold mt-0.5">{fmt(effMv)}</div>
                      </div>
                      <div className="text-right">
                        <div className="text-[10px] text-slate-400">借款金額 / 利息</div>
                        <div className="font-semibold text-amber-600 dark:text-amber-400 mt-0.5">
                          {loan > 0 ? fmt(loan) : '—'}
                          {h.accrued_interest_twd > 0 && (
                            <span className="text-[10px] text-slate-400 font-normal">
                              {' '}· 息 {fmt(h.accrued_interest_twd)}
                            </span>
                          )}
                        </div>
                      </div>
                      <div className="col-span-2 flex items-center justify-between pt-1.5 border-t border-slate-100 dark:border-slate-800">
                        <span className="text-[10px] text-slate-400">單股拖累 130% 追繳價</span>
                        <span className="font-semibold text-xs">
                          {callInfo && callInfo.triggerPrice !== null ? (
                            callInfo.triggerPrice === 0 ? (
                              <span className="text-emerald-500">單股歸零仍安全</span>
                            ) : (
                              <span className="text-red-500">
                                {formatMoney(callInfo.triggerPrice, h.currency, 2)}{' '}
                                <span className="text-[10px] text-slate-400 font-normal">
                                  ({callInfo.dropPct?.toFixed(1)}%
                                  {h.market === 'TW' && callInfo.limitDownDays !== null
                                    ? ` · ${callInfo.limitDownDays.toFixed(1)}根跌停`
                                    : ''})
                                </span>
                              </span>
                            )
                          ) : (
                            '—'
                          )}
                        </span>
                      </div>
                    </div>

                    {!isViewer && (
                    <div className="flex flex-wrap gap-1.5">
                      {isMargin && (
                        <>
                          <button
                            type="button"
                            onClick={() => handleOpenQuickAction(h, 'MARGIN_REPAY')}
                            className="flex-1 rounded-lg border border-blue-500/35 bg-blue-500/10 text-blue-600 dark:text-blue-400 py-1.5 text-xs font-semibold text-center"
                          >
                            現償
                          </button>
                          <button
                            type="button"
                            onClick={() => handleOpenQuickAction(h, 'MARGIN_SELL')}
                            className="flex-1 rounded-lg border border-emerald-500/35 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 py-1.5 text-xs font-semibold text-center"
                          >
                            資賣
                          </button>
                        </>
                      )}
                      {h.collateral_locked_qty > 0 && (
                        <button
                          type="button"
                          onClick={() => handleOpenQuickAction(h, 'COLLATERAL_RELEASE')}
                          className="flex-1 rounded-lg border border-indigo-500/35 bg-indigo-500/10 text-indigo-600 dark:text-indigo-400 py-1.5 text-xs font-semibold text-center"
                        >
                          解除抵繳
                        </button>
                      )}
                      {h.pledge_locked_qty > 0 && (
                        <button
                          type="button"
                          onClick={() => handleOpenQuickAction(h, 'PLEDGE_RELEASE')}
                          className="flex-1 rounded-lg border border-purple-500/35 bg-purple-500/10 text-purple-600 dark:text-purple-400 py-1.5 text-xs font-semibold text-center"
                        >
                          解質
                        </button>
                      )}
                    </div>
                    )}
                  </div>
                )
              })}
            </div>

            {/* Tablet & Desktop Table */}
            <div className="hidden md:block overflow-x-auto">
            <table className="w-full text-xs sm:text-sm">
              <thead className="bg-slate-50 dark:bg-slate-800/80 text-xs text-slate-500 dark:text-slate-400 border-b border-slate-200 dark:border-slate-800">
                <tr>
                  <th className="px-3 py-2.5 text-left font-medium">標的 / 券商</th>
                  <th className="px-3 py-2.5 text-left font-medium">槓桿屬性</th>
                  <th className="px-3 py-2.5 text-right font-medium">股數 / 現價</th>
                  <th className="px-3 py-2.5 text-right font-medium">有效擔保市值</th>
                  <th className="px-3 py-2.5 text-right font-medium">借款金額</th>
                  <th className="px-3 py-2.5 text-right font-medium">累計利息</th>
                  <th className="px-3 py-2.5 text-right font-medium">單股拖累 130% 價位</th>
                  <th className="px-3 py-2.5 text-right font-medium">快捷操作</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200/70 dark:divide-slate-800 tabular-nums">
                {leverageHoldings.map((h) => {
                  const isMargin = h.position_type === 'MARGIN'
                  const effMv = isMargin
                    ? h.market_value_twd
                    : h.collateral_locked_qty > 0
                      ? h.collateral_locked_qty * h.current_price * h.fx_rate * h.collateral_haircut
                      : h.pledge_locked_qty * h.current_price * h.fx_rate
                  const loan = h.margin_loan_twd + h.pledge_loan_twd
                  const callInfo = singleStockCallThresholds[h.symbol]

                  return (
                    <tr
                      key={`${h.account_id}-${h.symbol}-${h.position_type}`}
                      className="hover:bg-slate-50 dark:hover:bg-slate-800/40"
                    >
                      <td className="px-3 py-3 whitespace-nowrap">
                        <div className="font-semibold">
                          {h.symbol}{' '}
                          <span className="font-normal text-slate-500 dark:text-slate-400">
                            {h.name !== h.symbol ? h.name : ''}
                          </span>
                        </div>
                        <div className="text-[11px] text-slate-400">{h.account_name}</div>
                      </td>
                      <td className="px-3 py-3 whitespace-nowrap">
                        <div className="flex flex-wrap gap-1">
                          {isMargin && (
                            <span className="rounded-md bg-amber-500/15 text-amber-600 dark:text-amber-400 px-2 py-0.5 text-[11px] font-semibold">
                              融資
                            </span>
                          )}
                          {h.collateral_locked_qty > 0 && (
                            <span className="inline-flex items-center gap-1 rounded-md bg-indigo-500/15 text-indigo-500 px-2 py-0.5 text-[11px] font-semibold">
                              <Lock className="h-3 w-3" />
                              抵繳 {formatNumber(h.collateral_locked_qty, 0)} 股 ({(h.collateral_haircut * 100).toFixed(0)}%)
                            </span>
                          )}
                          {h.pledge_locked_qty > 0 && (
                            <span className="inline-flex items-center gap-1 rounded-md bg-purple-500/15 text-purple-500 px-2 py-0.5 text-[11px] font-semibold">
                              <Shield className="h-3 w-3" />
                              質押 {formatNumber(h.pledge_locked_qty, 0)} 股
                            </span>
                          )}
                        </div>
                      </td>
                      <td className="px-3 py-3 text-right whitespace-nowrap">
                        <div>{formatNumber(h.quantity, 0)} 股</div>
                        <div className="text-[11px] text-slate-400">
                          {formatMoney(h.current_price, h.currency, 2)}
                        </div>
                      </td>
                      <td className="px-3 py-3 text-right whitespace-nowrap font-medium">
                        {fmt(effMv)}
                      </td>
                      <td className="px-3 py-3 text-right whitespace-nowrap font-semibold text-amber-600 dark:text-amber-400">
                        {loan > 0 ? fmt(loan) : '—'}
                      </td>
                      <td className="px-3 py-3 text-right whitespace-nowrap text-slate-500">
                        {h.accrued_interest_twd > 0 ? fmt(h.accrued_interest_twd) : '—'}
                      </td>
                      <td className="px-3 py-3 text-right whitespace-nowrap text-xs">
                        {callInfo && callInfo.triggerPrice !== null ? (
                          callInfo.triggerPrice === 0 ? (
                            <span className="text-emerald-500 font-medium">單股歸零仍安全</span>
                          ) : (
                            <div>
                              <div className="font-semibold text-red-500">
                                {formatMoney(callInfo.triggerPrice, h.currency, 2)}
                              </div>
                              <div className="text-[11px] text-slate-400">
                                {callInfo.dropPct?.toFixed(1)}%
                                {h.market === 'TW' && callInfo.limitDownDays !== null
                                  ? ` (約 ${callInfo.limitDownDays.toFixed(1)} 根跌停)`
                                  : ''}
                              </div>
                            </div>
                          )
                        ) : (
                          '—'
                        )}
                      </td>
                      <td className="px-3 py-3 text-right whitespace-nowrap">
                        {isViewer ? (
                          <span className="text-[11px] text-slate-400">唯讀</span>
                        ) : (
                        <div className="inline-flex flex-wrap justify-end gap-1">
                          {isMargin && (
                            <>
                              <button
                                type="button"
                                onClick={() => handleOpenQuickAction(h, 'MARGIN_REPAY')}
                                className="rounded-lg border border-blue-500/35 bg-blue-500/10 text-blue-600 dark:text-blue-400 hover:bg-blue-500/20 px-2 py-1 text-[11px] font-semibold"
                              >
                                現償
                              </button>
                              <button
                                type="button"
                                onClick={() => handleOpenQuickAction(h, 'MARGIN_SELL')}
                                className="rounded-lg border border-emerald-500/35 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 hover:bg-emerald-500/20 px-2 py-1 text-[11px] font-semibold"
                              >
                                資賣
                              </button>
                            </>
                          )}
                          {h.collateral_locked_qty > 0 && (
                            <button
                              type="button"
                              onClick={() => handleOpenQuickAction(h, 'COLLATERAL_RELEASE')}
                              className="rounded-lg border border-indigo-500/35 bg-indigo-500/10 text-indigo-600 dark:text-indigo-400 hover:bg-indigo-500/20 px-2 py-1 text-[11px] font-semibold"
                            >
                              解除抵繳
                            </button>
                          )}
                          {h.pledge_locked_qty > 0 && (
                            <button
                              type="button"
                              onClick={() => handleOpenQuickAction(h, 'PLEDGE_RELEASE')}
                              className="rounded-lg border border-purple-500/35 bg-purple-500/10 text-purple-600 dark:text-purple-400 hover:bg-purple-500/20 px-2 py-1 text-[11px] font-semibold"
                            >
                              解質
                            </button>
                          )}
                        </div>
                        )}
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
          </>
        )}
      </div>

      {/* Per-Broker Risk Breakdown (shown when multiple accounts carry leverage) */}
      {risk.accounts.length > 0 && (
        <div className="card p-4 sm:p-5 space-y-3">
          <h2 className="text-base font-bold">分券商維持率與日息監控</h2>
          <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-3.5">
            {risk.accounts.map((a) => (
              <div
                key={a.account_id}
                className={`rounded-xl border p-4 space-y-2 ${
                  a.is_alert
                    ? 'border-red-500/45 bg-red-500/[0.04]'
                    : 'border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-900/50'
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-sm font-bold">{a.account_name}</span>
                  {a.is_alert ? (
                    <span className="inline-flex items-center gap-1 rounded-full bg-red-500 px-2 py-0.5 text-[10px] font-semibold text-white">
                      <AlertTriangle className="h-3 w-3" /> 低於 {a.alert_threshold}%
                    </span>
                  ) : (
                    <span className="rounded-full bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 px-2 py-0.5 text-[10px] font-semibold">
                      安全
                    </span>
                  )}
                </div>
                <div className="grid grid-cols-2 gap-2 text-xs tabular-nums">
                  <div>
                    <div className="text-[11px] text-slate-400">融資維持率</div>
                    <div className="font-bold">
                      {a.margin_maintenance_ratio !== null ? `${a.margin_maintenance_ratio.toFixed(2)}%` : '無融資'}
                    </div>
                  </div>
                  <div>
                    <div className="text-[11px] text-slate-400">質押維持率</div>
                    <div className="font-bold">
                      {a.pledge_maintenance_ratio !== null ? `${a.pledge_maintenance_ratio.toFixed(2)}%` : '無質押'}
                    </div>
                  </div>
                  <div>
                    <div className="text-[11px] text-slate-400">融資／質押借款</div>
                    <div className="font-semibold text-amber-600 dark:text-amber-400">
                      {fmt(a.margin_loan_twd + a.pledge_loan_twd)}
                    </div>
                  </div>
                  <div>
                    <div className="text-[11px] text-slate-400">預估日息 / 月息</div>
                    <div className="font-medium">
                      {fmt(a.est_daily_interest_twd)} / {fmt(a.est_monthly_interest_twd)}
                    </div>
                  </div>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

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
