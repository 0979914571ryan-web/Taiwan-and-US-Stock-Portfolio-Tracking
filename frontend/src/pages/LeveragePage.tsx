import React, { useMemo, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import {
  AlertTriangle,
  BookOpen,
  CheckCircle2,
  Gauge,
  Landmark,
  Shield,
  ShieldAlert,
  X,
} from 'lucide-react'
import { api } from '../api/client'
import { AlertBanner } from '../components/AlertBanner'
import {
  LeveragePositionsSection,
  type SingleStockCallThreshold,
} from '../components/leverage/LeveragePositionsSection'
import {
  type IndexDefenseLevels,
  LeverageStressSimulator,
  type LeverageSymbolSummary,
  ratioStatus,
  TARGET_RATIOS,
} from '../components/leverage/LeverageStressSimulator'
import { type StockSuggestion, TransactionFormModal } from '../components/TransactionFormModal'
import { useAuth } from '../context/AuthContext'
import { usePreferences } from '../context/PreferencesContext'
import { useChartPreference } from '../hooks/useChartPreference'
import type { HoldingItem, TransactionPayload, TxType } from '../types/api'
import { formatNumber } from '../utils/format'
import { refreshAllPortfolioData } from '../utils/refreshAll'

const TAIEX_SYMBOL = '^TWII'
const TAIEX_FALLBACK_POINTS = 23000

const isSimMode = (v: unknown): v is 'market' | 'custom' => v === 'market' || v === 'custom'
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

export const LeveragePage: React.FC = () => {
  const queryClient = useQueryClient()
  const { status, actingUser } = useAuth()
  const isViewer = Boolean(status?.is_viewer) && !status?.is_admin && Boolean(actingUser)
  const { formatVal, refetchIntervalMs } = usePreferences()

  const [showGuide, setShowGuide] = useState(false)
  const [simMode, setSimMode] = useChartPreference<'market' | 'custom'>(
    'leverage_sim_mode',
    'market',
    isSimMode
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

  // Always use Taiwan Weighted Index (^TWII)
  const {
    data: indexQuote,
    isFetching: indexQuoteFetching,
    refetch: refetchIndexQuote,
  } = useQuery({
    queryKey: ['index-quote', TAIEX_SYMBOL],
    queryFn: () => api.getQuote(TAIEX_SYMBOL, 'TW'),
    staleTime: 60 * 1000,
    retry: 1,
  })

  const { data: benchmarkBetaData } = useQuery({
    queryKey: ['leverage-beta', TAIEX_SYMBOL],
    queryFn: () => api.getBenchmark(TAIEX_SYMBOL, '1Y', true),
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
    indexQuote?.price && indexQuote.price > 0 ? indexQuote.price : TAIEX_FALLBACK_POINTS
  const parsedCustomBase = Number(customBasePointsStr)
  const baseIndexPoints =
    customBasePointsStr.trim() !== '' && Number.isFinite(parsedCustomBase) && parsedCustomBase > 0
      ? parsedCustomBase
      : liveIndexPoints
  const isUsingLiveIndex =
    customBasePointsStr.trim() === '' && Boolean(indexQuote?.price && indexQuote.price > 0)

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

  const leverageSymbols: LeverageSymbolSummary[] = useMemo(() => {
    const map = new Map<string, LeverageSymbolSummary>()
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

  const alertThreshold = useMemo(() => {
    const acctThresholds = (summary?.risk.accounts || []).map((a) => a.alert_threshold)
    if (acctThresholds.length > 0) return Math.max(...acctThresholds)
    return defaultAccount?.maintenance_alert_threshold ?? 150
  }, [summary, defaultAccount])

  // Reverse TAIEX defense points (given current portfolioBeta)
  const indexDefenseLevels: IndexDefenseLevels | null = useMemo(() => {
    if (!summary || baseIndexPoints <= 0 || portfolioBeta <= 0) return null
    const risk = summary.risk
    const computeLevel = (bufferPct: number | null) => {
      if (bufferPct === null) return null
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

  // Single-stock 130% call threshold
  const singleStockCallThresholds = useMemo(() => {
    const out: Record<string, SingleStockCallThreshold> = {}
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
        out[s.symbol] = { triggerPrice: 0, dropPct: -100, limitDownDays: null }
      } else {
        const triggerPrice = s.currentPrice * (1 - requiredDropFrac)
        const dropPct = -(requiredDropFrac * 100)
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
      <div className="space-y-4 animate-pulse">
        <div className="h-24 rounded-2xl bg-slate-200 dark:bg-slate-800" />
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          {[...Array(3)].map((_, i) => (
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
        載入槓桿風控資料失敗：{error instanceof Error ? error.message : '未知錯誤'}
      </div>
    )
  }

  const risk = summary.risk
  const hasMargin = risk.total_margin_loan_twd > 0
  const hasPledge = risk.total_pledge_loan_twd > 0
  const hasAnyLeverage = hasMargin || hasPledge
  const estAnnualInterest = risk.est_daily_interest_twd * 365
  const breakevenReturnPct =
    summary.net_assets_twd > 0 ? (estAnnualInterest / summary.net_assets_twd) * 100 : 0

  const curMarginMeta = ratioStatus(risk.margin_maintenance_ratio, alertThreshold)
  const curPledgeMeta = ratioStatus(risk.pledge_maintenance_ratio, alertThreshold)

  const worstCurrentRatio =
    risk.margin_maintenance_ratio !== null && risk.pledge_maintenance_ratio !== null
      ? Math.min(risk.margin_maintenance_ratio, risk.pledge_maintenance_ratio)
      : risk.margin_maintenance_ratio !== null
        ? risk.margin_maintenance_ratio
        : risk.pledge_maintenance_ratio
  const overallMeta = ratioStatus(worstCurrentRatio, alertThreshold)

  const primaryDefense = indexDefenseLevels?.marginCall130 ?? indexDefenseLevels?.pledgeCall130

  return (
    <div className="space-y-4 lg:space-y-5">
      <AlertBanner alerts={risk.alerts} />

      {/* Clean Header + Beginner Guide Toggle */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="page-title flex items-center gap-2">
            <Gauge className="h-5 w-5 sm:h-6 sm:w-6 text-amber-500" />
            槓桿管理
          </h1>
          <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
            一眼掌握融資與質押安全水位，並以加權指數模擬下跌時的追繳防線與補繳金額
          </p>
        </div>

        <button
          type="button"
          onClick={() => setShowGuide((v) => !v)}
          className={`inline-flex items-center gap-1.5 rounded-xl border px-3 py-1.5 text-xs font-semibold transition ${
            showGuide
              ? 'border-blue-500 bg-blue-600 text-white'
              : 'border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-600 dark:text-slate-300 hover:border-blue-400'
          }`}
        >
          {showGuide ? <X className="h-3.5 w-3.5" /> : <BookOpen className="h-3.5 w-3.5 text-blue-500" />}
          {showGuide ? '收合說明' : '新手懶人包'}
        </button>
      </div>

      {/* Collapsible Beginner Cheat Sheet */}
      {showGuide && (
        <div className="card p-4 border-blue-500/30 bg-blue-500/[0.03] dark:bg-blue-500/[0.06]">
          <div className="grid grid-cols-1 md:grid-cols-3 gap-3 text-xs">
            <div className="rounded-xl bg-white dark:bg-slate-900/80 border border-slate-200/80 dark:border-slate-800 p-3 space-y-1">
              <div className="font-bold text-slate-800 dark:text-slate-100">
                1. 什麼是維持率與 130% 追繳線？
              </div>
              <p className="text-slate-500 dark:text-slate-400 leading-relaxed">
                維持率 = 擔保股票市值 ÷ 借款金額。新買融資約 166%；若股價下跌導致跌破{' '}
                <strong className="text-red-500">130%</strong>，券商會發出追繳通知，須於期限內補錢或賣股。
              </p>
            </div>
            <div className="rounded-xl bg-white dark:bg-slate-900/80 border border-slate-200/80 dark:border-slate-800 p-3 space-y-1">
              <div className="font-bold text-slate-800 dark:text-slate-100">
                2. 什麼是 Beta (β) 敏感度？
              </div>
              <p className="text-slate-500 dark:text-slate-400 leading-relaxed">
                代表持股相對於加權指數的波動倍數。β = 1.0 代表跟大盤同步；β = 1.5 表示大盤跌 10% 時，高波動持股可能跌約 15%。
              </p>
            </div>
            <div className="rounded-xl bg-white dark:bg-slate-900/80 border border-slate-200/80 dark:border-slate-800 p-3 space-y-1">
              <div className="font-bold text-slate-800 dark:text-slate-100">
                3. 補繳「現償」與「抵繳」差在哪？
              </div>
              <p className="text-slate-500 dark:text-slate-400 leading-relaxed">
                <strong>現償</strong>是直接還現金減少借款，拉升維持率最有效率；<strong>抵繳</strong>是拿現股當擔保品，但券商會打折計算（上市 7 折、上櫃 6 折）。
              </p>
            </div>
          </div>
        </div>
      )}

      {!hasAnyLeverage ? (
        /* Clean Calm Empty State */
        <div className="card p-8 text-center space-y-2.5">
          <div className="w-12 h-12 rounded-2xl bg-emerald-500/15 text-emerald-500 flex items-center justify-center mx-auto">
            <CheckCircle2 className="h-6 w-6" />
          </div>
          <h2 className="text-base font-bold text-slate-900 dark:text-slate-100">
            目前沒有融資或質押借款，帳戶零追繳風險
          </h2>
          <p className="text-xs text-slate-500 dark:text-slate-400 max-w-md mx-auto leading-relaxed">
            當您有「融資買進」或「股票質押」紀錄時，這裡會自動顯示即時維持率、加權指數追繳防線、壓力測試與補繳自救試算。
          </p>
        </div>
      ) : (
        <>
          {/* Plain-Language Health Status Banner */}
          <div
            className={`card p-4 border-l-4 flex flex-wrap items-center justify-between gap-3 ${
              worstCurrentRatio !== null && worstCurrentRatio < 130
                ? 'border-l-red-500 bg-red-500/[0.04]'
                : worstCurrentRatio !== null && worstCurrentRatio < alertThreshold
                  ? 'border-l-amber-500 bg-amber-500/[0.04]'
                  : 'border-l-emerald-500 bg-emerald-500/[0.04]'
            }`}
          >
            <div className="flex items-start gap-3 min-w-0">
              <div className="mt-0.5 shrink-0">
                {worstCurrentRatio !== null && worstCurrentRatio < 130 ? (
                  <ShieldAlert className="h-5 w-5 text-red-500" />
                ) : worstCurrentRatio !== null && worstCurrentRatio < alertThreshold ? (
                  <AlertTriangle className="h-5 w-5 text-amber-500" />
                ) : (
                  <CheckCircle2 className="h-5 w-5 text-emerald-500" />
                )}
              </div>
              <div className="space-y-0.5 text-xs sm:text-sm">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-bold text-slate-900 dark:text-slate-100">
                    {worstCurrentRatio !== null && worstCurrentRatio < 130
                      ? '注意：目前維持率已低於 130% 追繳線'
                      : worstCurrentRatio !== null && worstCurrentRatio < alertThreshold
                        ? `提醒：維持率進入警戒區（低於 ${alertThreshold}%）`
                        : '目前槓桿狀態安全'}
                  </span>
                  <span className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${overallMeta.badgeClass}`}>
                    {overallMeta.label}
                  </span>
                </div>
                <p className="text-xs text-slate-600 dark:text-slate-300 tabular-nums leading-relaxed">
                  {primaryDefense && !primaryDefense.alreadyTriggered ? (
                    <>
                      以目前加權約 <strong>{formatNumber(Math.round(baseIndexPoints), 0)} 點</strong>、β ={' '}
                      {portfolioBeta.toFixed(2)} 推算，大盤需再跌約{' '}
                      <strong className="text-red-600 dark:text-red-400">
                        {formatNumber(Math.abs(primaryDefense.deltaPoints), 0)} 點（跌至{' '}
                        {formatNumber(primaryDefense.triggerPoints, 0)} 點 /{' '}
                        {primaryDefense.indexDropPct.toFixed(1)}%）
                      </strong>{' '}
                      才會觸發 130% 追繳。
                    </>
                  ) : (
                    <>請立即檢視下方自救試算，確認需補繳現金或減碼部位。</>
                  )}
                </p>
              </div>
            </div>
          </div>

          {/* Adaptive Core KPI Cards (3 cards if only margin or pledge; 4 if both) */}
          <div
            className={`grid gap-2.5 sm:gap-3.5 ${
              hasMargin && hasPledge
                ? 'grid-cols-2 xl:grid-cols-4'
                : 'grid-cols-1 sm:grid-cols-3'
            }`}
          >
            {hasMargin && (
              <div className="card p-3.5 sm:p-4">
                <div className="flex items-center justify-between gap-1 text-xs text-slate-500 dark:text-slate-400">
                  <span>融資維持率</span>
                  <span className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${curMarginMeta.badgeClass}`}>
                    {curMarginMeta.label}
                  </span>
                </div>
                <div className={`mt-1.5 text-2xl font-bold tabular-nums ${curMarginMeta.textClass}`}>
                  {risk.margin_maintenance_ratio !== null
                    ? `${risk.margin_maintenance_ratio.toFixed(2)}%`
                    : '—'}
                </div>
                <div className="mt-1 text-[11px] text-slate-500 dark:text-slate-400 tabular-nums">
                  {risk.margin_buffer_to_130_pct !== null
                    ? `持股再跌 ${risk.margin_buffer_to_130_pct.toFixed(1)}% 才觸及 130%`
                    : '—'}
                </div>
              </div>
            )}

            {hasPledge && (
              <div className="card p-3.5 sm:p-4">
                <div className="flex items-center justify-between gap-1 text-xs text-slate-500 dark:text-slate-400">
                  <span>股票質押維持率</span>
                  <span className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${curPledgeMeta.badgeClass}`}>
                    {curPledgeMeta.label}
                  </span>
                </div>
                <div className={`mt-1.5 text-2xl font-bold tabular-nums ${curPledgeMeta.textClass}`}>
                  {risk.pledge_maintenance_ratio !== null
                    ? `${risk.pledge_maintenance_ratio.toFixed(2)}%`
                    : '—'}
                </div>
                <div className="mt-1 text-[11px] text-slate-500 dark:text-slate-400 tabular-nums">
                  {risk.pledge_buffer_to_130_pct !== null
                    ? `擔保股再跌 ${risk.pledge_buffer_to_130_pct.toFixed(1)}% 才觸及 130%`
                    : '—'}
                </div>
              </div>
            )}

            <div className="card p-3.5 sm:p-4">
              <div className="flex items-center justify-between gap-1 text-xs text-slate-500 dark:text-slate-400">
                <span>總借款金額（含息）</span>
                <Shield className="h-4 w-4 text-amber-500 shrink-0" />
              </div>
              <div className="mt-1.5 text-2xl font-bold tabular-nums text-amber-600 dark:text-amber-400 truncate">
                {fmt(risk.total_liabilities_twd)}
              </div>
              <div className="mt-1 text-[11px] text-slate-500 dark:text-slate-400 tabular-nums">
                {hasMargin && hasPledge
                  ? `融資 ${fmt(risk.total_margin_loan_twd)} · 質押 ${fmt(risk.total_pledge_loan_twd)}`
                  : hasMargin
                    ? `融資借款 ${fmt(risk.total_margin_loan_twd)} · 累計息 ${fmt(risk.total_accrued_interest_twd)}`
                    : `質押借款 ${fmt(risk.total_pledge_loan_twd)} · 累計息 ${fmt(risk.total_accrued_interest_twd)}`}
              </div>
            </div>

            <div className="card p-3.5 sm:p-4">
              <div className="flex items-center justify-between gap-1 text-xs text-slate-500 dark:text-slate-400">
                <span>實質槓桿與利息成本</span>
                <Landmark className="h-4 w-4 text-indigo-500 shrink-0" />
              </div>
              <div className="mt-1.5 text-2xl font-bold tabular-nums">
                {risk.effective_leverage !== null ? `${risk.effective_leverage.toFixed(2)}x` : '1.00x'}
              </div>
              <div className="mt-1 text-[11px] text-slate-500 dark:text-slate-400 tabular-nums">
                月息約 {fmt(risk.est_monthly_interest_twd)}（年息約 {fmt(estAnnualInterest)} / {breakevenReturnPct.toFixed(2)}%）
              </div>
            </div>
          </div>

          {/* Streamlined TAIEX Stress Simulator + Collapsible Scenario Matrix */}
          <LeverageStressSimulator
            summary={summary}
            alertThreshold={alertThreshold}
            simMode={simMode}
            setSimMode={setSimMode}
            marketShockPct={marketShockPct}
            setMarketShockPct={setMarketShockPct}
            portfolioBeta={portfolioBeta}
            setPortfolioBeta={setPortfolioBeta}
            historicalBeta={historicalBeta}
            liveIndexPoints={liveIndexPoints}
            baseIndexPoints={baseIndexPoints}
            customBasePointsStr={customBasePointsStr}
            setCustomBasePointsStr={setCustomBasePointsStr}
            isUsingLiveIndex={isUsingLiveIndex}
            indexQuoteFetching={indexQuoteFetching}
            onRefreshIndexQuote={() => void refetchIndexQuote()}
            customShocks={customShocks}
            setCustomShocks={setCustomShocks}
            targetRatio={targetRatio}
            setTargetRatio={setTargetRatio}
            leverageSymbols={leverageSymbols}
            indexDefenseLevels={indexDefenseLevels}
            fmt={fmt}
          />
        </>
      )}

      {/* Positions Detail (shown whenever there are any leverage/collateral holdings) */}
      {leverageHoldings.length > 0 && (
        <LeveragePositionsSection
          leverageHoldings={leverageHoldings}
          risk={risk}
          singleStockCallThresholds={singleStockCallThresholds}
          isViewer={isViewer}
          onQuickAction={handleOpenQuickAction}
          fmt={fmt}
        />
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
