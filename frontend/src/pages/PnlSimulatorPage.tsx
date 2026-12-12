import React, { useEffect, useMemo, useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import {
  AlertTriangle,
  ArrowRight,
  Calculator,
  CandlestickChart,
  ChevronDown,
  ChevronUp,
  Layers,
  Loader2,
  PieChart as PieChartIcon,
  RotateCcw,
  Scale,
  Search,
  Sparkles,
  Target,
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
import { api } from '../api/client'
import { PaperTradingPanel } from '../components/PaperTradingPanel'
import { usePreferences } from '../context/PreferencesContext'
import { useTheme } from '../context/ThemeContext'
import { useChartPreference } from '../hooks/useChartPreference'
import type { Account, HoldingItem, PaperHoldingRead, StockSearchItem } from '../types/api'
import { formatMoney, formatNumber, formatPct, formatSignedMoney } from '../utils/format'
import {
  type FeeConfig,
  buildFeeConfigFromAccount,
  buildPriceLadder,
  holdingRowKey,
  inferIsTwEtf,
  simulateAveraging,
  simulatePartialSell,
  simulatePortfolio,
  simulateSingleTrade,
  solveSellPriceForTargetPnlTwd,
} from '../utils/pnlSimulator'

type SimulatorTab = 'trade' | 'paper' | 'portfolio' | 'averaging'
type PortfolioSimMode = 'market' | 'custom'
type AveragingSubMode = 'dca' | 'partial_sell'

const isSimTab = (v: unknown): v is SimulatorTab =>
  v === 'trade' || v === 'paper' || v === 'portfolio' || v === 'averaging'

const SELL_PCT_PRESETS = [-20, -10, -5, 0, 5, 10, 20, 50]
const PORTFOLIO_SCENARIOS = [
  { label: '+20% 牛市', tw: 20, us: 20 },
  { label: '+10% 上漲', tw: 10, us: 10 },
  { label: '0% 現價', tw: 0, us: 0 },
  { label: '-5% 回檔', tw: -5, us: -5 },
  { label: '-10% 修正', tw: -10, us: -10 },
  { label: '-20% 熊市', tw: -20, us: -20 },
  { label: '-30% 股災', tw: -30, us: -30 },
]

function parsePositiveFloat(raw: string, fallback = 0): number {
  const n = Number(raw)
  return Number.isFinite(n) && n >= 0 ? n : fallback
}

function parseSignedFloat(raw: string, fallback = 0): number {
  const n = Number(raw)
  return Number.isFinite(n) ? n : fallback
}

function formatPriceInput(val: number, market: 'TW' | 'US'): string {
  if (!Number.isFinite(val) || val <= 0) return ''
  const decimals = market === 'US' ? 2 : val >= 100 ? 1 : 2
  return String(Number(val.toFixed(decimals)))
}

export const PnlSimulatorPage: React.FC = () => {
  const { theme } = useTheme()
  const { pnlText, pnlBadge, upColorHex, downColorHex, refetchIntervalMs } = usePreferences()

  const [activeTab, setActiveTab] = useChartPreference<SimulatorTab>(
    'pnl_simulator_tab',
    'trade',
    isSimTab
  )

  const { data: summary, isLoading: summaryLoading } = useQuery({
    queryKey: ['portfolio-summary'],
    queryFn: () => api.getSummary(false),
    staleTime: 10 * 1000,
    refetchInterval: refetchIntervalMs,
    refetchOnWindowFocus: true,
  })

  const { data: accounts = [] } = useQuery({
    queryKey: ['accounts'],
    queryFn: () => api.listAccounts(),
    staleTime: 60 * 1000,
  })

  const { data: defaultAccount } = useQuery({
    queryKey: ['default-account'],
    queryFn: () => api.getDefaultAccount(),
    staleTime: 60 * 1000,
  })

  const accountsById = useMemo(() => {
    const map = new Map<number, Account>()
    for (const a of accounts) map.set(a.id, a)
    return map
  }, [accounts])

  const liveFx = summary?.usd_twd_rate && summary.usd_twd_rate > 0 ? summary.usd_twd_rate : 32.0
  const holdings = summary?.holdings ?? []

  // ===== Tab 1: Single Trade Simulator State =====
  const [selectedHoldingKey, setSelectedHoldingKey] = useState<string>('')
  const [tradeSymbol, setTradeSymbol] = useState<string>('')
  const [tradeName, setTradeName] = useState<string>('')
  const [market, setMarket] = useState<'TW' | 'US'>('TW')
  const [positionType, setPositionType] = useState<'CASH' | 'MARGIN'>('CASH')
  const [isEtf, setIsEtf] = useState<boolean>(false)
  const [isDayTrade, setIsDayTrade] = useState<boolean>(false)
  const [selectedAccountId, setSelectedAccountId] = useState<string>('default')
  const [showFeeSettings, setShowFeeSettings] = useState<boolean>(false)
  const [includeBuyFee, setIncludeBuyFee] = useState<boolean>(true)
  const [feeOverrides, setFeeOverrides] = useState<Partial<FeeConfig>>({})

  const [quantityStr, setQuantityStr] = useState<string>('1000')
  const [buyPriceStr, setBuyPriceStr] = useState<string>('100')
  const [sellPriceStr, setSellPriceStr] = useState<string>('110')
  const [buyFxStr, setBuyFxStr] = useState<string>('32.00')
  const [sellFxStr, setSellFxStr] = useState<string>('32.00')
  const [marginLoanRatioStr, setMarginLoanRatioStr] = useState<string>('60')
  const [customMarginLoanStr, setCustomMarginLoanStr] = useState<string>('')
  const [marginAnnualRateStr, setMarginAnnualRateStr] = useState<string>('6.25')
  const [holdingDaysStr, setHoldingDaysStr] = useState<string>('30')

  // Reverse Target Calculator State
  const [targetType, setTargetType] = useState<'pct' | 'amount'>('pct')
  const [targetValueStr, setTargetValueStr] = useState<string>('15')

  // Stock Search & Live Quote Lookup
  const [stockSearchQuery, setStockSearchQuery] = useState<string>('')
  const [searchResults, setSearchResults] = useState<StockSearchItem[]>([])
  const [searchOpen, setSearchOpen] = useState<boolean>(false)
  const [searchLoading, setSearchLoading] = useState<boolean>(false)
  const [quoteLoading, setQuoteLoading] = useState<boolean>(false)
  const [quoteNotice, setQuoteNotice] = useState<string | null>(null)
  const searchBoxRef = useRef<HTMLDivElement | null>(null)
  const fxInitializedRef = useRef(false)

  // Initialize FX inputs once live FX loads
  useEffect(() => {
    if (!fxInitializedRef.current && summary?.usd_twd_rate && summary.usd_twd_rate > 0) {
      fxInitializedRef.current = true
      const fxText = summary.usd_twd_rate.toFixed(2)
      setBuyFxStr(fxText)
      setSellFxStr(fxText)
      setPortfolioFx(Number(summary.usd_twd_rate.toFixed(2)))
      setAvgFxStr(fxText)
    }
  }, [summary?.usd_twd_rate])

  // Sync margin default rate from defaultAccount if untouched
  useEffect(() => {
    if (defaultAccount?.default_margin_rate && !selectedHoldingKey) {
      setMarginAnnualRateStr((defaultAccount.default_margin_rate * 100).toFixed(2))
    }
  }, [defaultAccount?.default_margin_rate, selectedHoldingKey])

  // Close stock search dropdown on outside click
  useEffect(() => {
    const onDocClick = (e: MouseEvent) => {
      if (searchBoxRef.current && !searchBoxRef.current.contains(e.target as Node)) {
        setSearchOpen(false)
      }
    }
    document.addEventListener('mousedown', onDocClick)
    return () => document.removeEventListener('mousedown', onDocClick)
  }, [])

  // Debounced stock search
  useEffect(() => {
    const q = stockSearchQuery.trim()
    if (!q) {
      setSearchResults([])
      return
    }
    let cancelled = false
    const timer = window.setTimeout(async () => {
      setSearchLoading(true)
      try {
        const res = await api.searchStocks(q, 8, false)
        if (!cancelled) setSearchResults(res.filter((r) => r.market === 'TW' || r.market === 'US'))
      } catch {
        if (!cancelled) setSearchResults([])
      } finally {
        if (!cancelled) setSearchLoading(false)
      }
    }, 220)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [stockSearchQuery])

  const activeAccount = useMemo<Account | null>(() => {
    if (selectedAccountId !== 'default') {
      const id = Number(selectedAccountId)
      if (accountsById.has(id)) return accountsById.get(id) ?? null
    }
    return defaultAccount ?? accounts[0] ?? null
  }, [selectedAccountId, accountsById, defaultAccount, accounts])

  const effectiveFeeConfig = useMemo<FeeConfig>(() => {
    const base = buildFeeConfigFromAccount(activeAccount, market, isEtf, isDayTrade)
    return {
      ...base,
      ...feeOverrides,
      market,
      isEtf,
      isDayTrade: market === 'TW' && positionType === 'CASH' ? isDayTrade : false,
    }
  }, [activeAccount, market, isEtf, isDayTrade, positionType, feeOverrides])

  const loadHoldingIntoTrade = (h: HoldingItem, overrideSellPrice?: number) => {
    const key = holdingRowKey(h)
    setSelectedHoldingKey(key)
    setTradeSymbol(h.symbol)
    setTradeName(h.name !== h.symbol ? h.name : '')
    setMarket(h.market)
    setPositionType(h.market === 'TW' ? h.position_type : 'CASH')
    setIsEtf(inferIsTwEtf(h.symbol, h.market))
    setIsDayTrade(false)
    setSelectedAccountId(String(h.account_id))
    setFeeOverrides({})
    setIncludeBuyFee(true)
    setQuantityStr(String(Number(h.quantity.toFixed(h.market === 'US' ? 4 : 0))))
    const unitCost = h.market === 'US' ? h.avg_cost_orig : h.avg_cost_twd
    setBuyPriceStr(formatPriceInput(unitCost, h.market))
    const targetSell = overrideSellPrice ?? h.current_price
    setSellPriceStr(formatPriceInput(targetSell, h.market))

    if (h.market === 'US') {
      const impliedBuyFx = h.avg_cost_orig > 1e-8 ? h.avg_cost_twd / h.avg_cost_orig : liveFx
      setBuyFxStr((impliedBuyFx > 0 ? impliedBuyFx : liveFx).toFixed(2))
      setSellFxStr(liveFx.toFixed(2))
    }

    if (h.market === 'TW' && h.position_type === 'MARGIN') {
      setCustomMarginLoanStr(h.margin_loan_twd > 0 ? String(Math.round(h.margin_loan_twd)) : '')
      const weightedRate =
        h.lots.length > 0 && h.margin_loan_twd > 0
          ? h.lots.reduce((acc, l) => acc + l.remaining_loan_twd * l.interest_rate, 0) /
            h.margin_loan_twd
          : activeAccount?.default_margin_rate ?? 0.0625
      setMarginAnnualRateStr((weightedRate * 100).toFixed(2))
      const maxDays = h.lots.reduce((m, l) => Math.max(m, l.holding_days || 0), 0)
      setHoldingDaysStr(String(maxDays > 0 ? maxDays : 30))
    } else {
      setCustomMarginLoanStr('')
    }
    setQuoteNotice(`已帶入持股 ${h.symbol}${h.name !== h.symbol ? ` ${h.name}` : ''}（${h.account_name}）`)
  }

  const loadPaperHoldingIntoTrade = (h: PaperHoldingRead) => {
    setSelectedHoldingKey('')
    setTradeSymbol(h.symbol)
    setTradeName(h.name !== h.symbol ? h.name : '')
    setMarket(h.market)
    setPositionType('CASH')
    setIsEtf(h.is_etf)
    setIsDayTrade(false)
    setSelectedAccountId('default')
    setFeeOverrides({})
    setIncludeBuyFee(true)
    setQuantityStr(String(Number(h.quantity.toFixed(h.market === 'US' ? 4 : 0))))
    const unitCost = h.market === 'US' ? h.avg_cost_orig : h.avg_cost_twd
    setBuyPriceStr(formatPriceInput(unitCost, h.market))
    setSellPriceStr(formatPriceInput(h.current_price, h.market))
    if (h.market === 'US') {
      const impliedBuyFx = h.avg_cost_orig > 1e-8 ? h.avg_cost_twd / h.avg_cost_orig : liveFx
      setBuyFxStr((impliedBuyFx > 0 ? impliedBuyFx : liveFx).toFixed(2))
      setSellFxStr(liveFx.toFixed(2))
    }
    setCustomMarginLoanStr('')
    setQuoteNotice(`已帶入模擬持倉 ${h.symbol}${h.name !== h.symbol ? ` ${h.name}` : ''}`)
    setActiveTab('trade')
  }

  const handlePickSearchedStock = async (item: StockSearchItem) => {
    if (item.market === 'USER') return
    setSearchOpen(false)
    setStockSearchQuery('')
    setSelectedHoldingKey('')
    setTradeSymbol(item.symbol)
    setTradeName(item.name)
    setMarket(item.market)
    if (item.market === 'US') setPositionType('CASH')
    setIsEtf(item.is_etf || inferIsTwEtf(item.symbol, item.market))
    setIsDayTrade(false)
    setCustomMarginLoanStr('')
    if (item.market === 'US' && parsePositiveFloat(quantityStr) >= 1000) {
      setQuantityStr('10')
    } else if (item.market === 'TW' && parsePositiveFloat(quantityStr) < 100) {
      setQuantityStr('1000')
    }

    setQuoteLoading(true)
    setQuoteNotice(null)
    try {
      const q = await api.getQuote(item.symbol, item.market)
      const px = formatPriceInput(q.price, q.market)
      setBuyPriceStr(px)
      setSellPriceStr(formatPriceInput(q.price * 1.1, q.market))
      if (q.market === 'US' && q.usd_twd_rate > 0) {
        setBuyFxStr(q.usd_twd_rate.toFixed(2))
        setSellFxStr(q.usd_twd_rate.toFixed(2))
      }
      setQuoteNotice(
        `已帶入 ${q.symbol} ${q.name} 即時市價 ${formatMoney(q.price, q.currency, q.currency === 'USD' ? 2 : 2, true)}`
      )
    } catch (err) {
      setQuoteNotice(err instanceof Error ? err.message : '查無即時市價，請手動輸入價格')
    } finally {
      setQuoteLoading(false)
    }
  }

  const resetSingleTrade = () => {
    setSelectedHoldingKey('')
    setTradeSymbol('')
    setTradeName('')
    setMarket('TW')
    setPositionType('CASH')
    setIsEtf(false)
    setIsDayTrade(false)
    setSelectedAccountId('default')
    setFeeOverrides({})
    setIncludeBuyFee(true)
    setQuantityStr('1000')
    setBuyPriceStr('100')
    setSellPriceStr('110')
    setBuyFxStr(liveFx.toFixed(2))
    setSellFxStr(liveFx.toFixed(2))
    setMarginLoanRatioStr('60')
    setCustomMarginLoanStr('')
    setMarginAnnualRateStr(((defaultAccount?.default_margin_rate ?? 0.0625) * 100).toFixed(2))
    setHoldingDaysStr('30')
    setQuoteNotice(null)
  }

  const singleTradeInput = useMemo(() => {
    const qty = parsePositiveFloat(quantityStr, 0)
    const buyPrice = parsePositiveFloat(buyPriceStr, 0)
    const sellPrice = parsePositiveFloat(sellPriceStr, 0)
    const buyFx = market === 'US' ? parsePositiveFloat(buyFxStr, liveFx) || liveFx : 1
    const sellFx = market === 'US' ? parsePositiveFloat(sellFxStr, liveFx) || liveFx : 1
    const loanRatio = Math.max(0, Math.min(90, parsePositiveFloat(marginLoanRatioStr, 60))) / 100
    const customLoan =
      customMarginLoanStr.trim() !== '' ? parsePositiveFloat(customMarginLoanStr, 0) : null
    const annualRate = parsePositiveFloat(marginAnnualRateStr, 6.25) / 100
    const days = parsePositiveFloat(holdingDaysStr, 0)

    return {
      market,
      positionType: market === 'TW' ? positionType : ('CASH' as const),
      quantity: qty,
      buyPrice,
      sellPrice,
      buyFxRate: buyFx,
      sellFxRate: sellFx,
      feeConfig: effectiveFeeConfig,
      includeBuyFee,
      marginLoanRatio: loanRatio,
      customMarginLoanTwd: customLoan,
      marginAnnualRate: annualRate,
      holdingDays: days,
    }
  }, [
    quantityStr,
    buyPriceStr,
    sellPriceStr,
    market,
    positionType,
    buyFxStr,
    sellFxStr,
    liveFx,
    effectiveFeeConfig,
    includeBuyFee,
    marginLoanRatioStr,
    customMarginLoanStr,
    marginAnnualRateStr,
    holdingDaysStr,
  ])

  const tradeResult = useMemo(() => simulateSingleTrade(singleTradeInput), [singleTradeInput])
  const priceLadder = useMemo(() => buildPriceLadder(singleTradeInput), [singleTradeInput])

  // Reverse Target Sell Price Solver
  const solvedTarget = useMemo(() => {
    const rawTarget = parseSignedFloat(targetValueStr, NaN)
    if (!Number.isFinite(rawTarget) || singleTradeInput.buyPrice <= 0 || singleTradeInput.quantity <= 0) {
      return null
    }
    const targetPnlTwd =
      targetType === 'pct'
        ? (tradeResult.capitalBaseTwd * rawTarget) / 100
        : market === 'US'
          ? rawTarget * singleTradeInput.sellFxRate
          : rawTarget
    const solvedPrice = solveSellPriceForTargetPnlTwd(singleTradeInput, targetPnlTwd)
    if (solvedPrice === null) return null
    const pctVsBuy =
      singleTradeInput.buyPrice > 0
        ? ((solvedPrice - singleTradeInput.buyPrice) / singleTradeInput.buyPrice) * 100
        : 0
    return {
      solvedPrice,
      pctVsBuy,
      targetPnlTwd,
    }
  }, [targetType, targetValueStr, singleTradeInput, tradeResult.capitalBaseTwd, market])

  // Slider bounds around buyPrice
  const sliderBounds = useMemo(() => {
    const bp = singleTradeInput.buyPrice > 0 ? singleTradeInput.buyPrice : 100
    const sp = singleTradeInput.sellPrice
    const min = Math.max(0, Math.min(bp * 0.5, sp * 0.9))
    const max = Math.max(bp * 1.6, sp * 1.1, min + 1)
    const step = market === 'US' ? 0.1 : bp >= 500 ? 1 : bp >= 50 ? 0.5 : 0.1
    return { min, max, step }
  }, [singleTradeInput.buyPrice, singleTradeInput.sellPrice, market])

  // ===== Tab 2: Portfolio What-If Simulator State =====
  const [portfolioMode, setPortfolioMode] = useState<PortfolioSimMode>('market')
  const [twShockPct, setTwShockPct] = useState<number>(0)
  const [usShockPct, setUsShockPct] = useState<number>(0)
  const [portfolioFx, setPortfolioFx] = useState<number>(() => Number(liveFx.toFixed(2)))
  const [customTargetPrices, setCustomTargetPrices] = useState<Record<string, number>>({})
  const [portfolioSearch, setPortfolioSearch] = useState<string>('')

  const portfolioSim = useMemo(() => {
    if (!summary) return null
    return simulatePortfolio({
      summary,
      accountsById,
      mode: portfolioMode,
      twShockPct,
      usShockPct,
      simUsdTwdRate: portfolioFx,
      customTargetPrices,
    })
  }, [summary, accountsById, portfolioMode, twShockPct, usShockPct, portfolioFx, customTargetPrices])

  const filteredPortfolioRows = useMemo(() => {
    if (!portfolioSim) return []
    const q = portfolioSearch.trim().toLowerCase()
    const list = q
      ? portfolioSim.rows.filter(
          (r) =>
            r.holding.symbol.toLowerCase().includes(q) ||
            r.holding.name.toLowerCase().includes(q)
        )
      : portfolioSim.rows
    return [...list].sort((a, b) => Math.abs(b.pnlDeltaTwd) - Math.abs(a.pnlDeltaTwd))
  }, [portfolioSim, portfolioSearch])

  const portfolioChartData = useMemo(() => {
    if (!portfolioSim) return []
    const bySym = new Map<string, { symbol: string; name: string; deltaTwd: number; simPnlTwd: number }>()
    for (const r of portfolioSim.rows) {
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
      .sort((a, b) => Math.abs(b.simPnlTwd) - Math.abs(a.simPnlTwd))
      .slice(0, 10)
  }, [portfolioSim])

  const resetPortfolioSim = () => {
    setTwShockPct(0)
    setUsShockPct(0)
    setPortfolioFx(Number(liveFx.toFixed(2)))
    setCustomTargetPrices({})
  }

  const applyBulkCustomShock = (pct: number) => {
    const next: Record<string, number> = {}
    for (const h of holdings) {
      const key = holdingRowKey(h)
      next[key] = Number((h.current_price * (1 + pct / 100)).toFixed(h.market === 'US' ? 2 : 2))
    }
    setCustomTargetPrices(next)
  }

  // ===== Tab 3: Averaging (DCA) & Partial Sell State =====
  const [avgSubMode, setAvgSubMode] = useState<AveragingSubMode>('dca')
  const [avgHoldingKey, setAvgHoldingKey] = useState<string>('')
  const [avgMarket, setAvgMarket] = useState<'TW' | 'US'>('TW')
  const [avgIsEtf, setAvgIsEtf] = useState<boolean>(false)
  const [avgAccountId, setAvgAccountId] = useState<string>('default')
  const [avgExistingQtyStr, setAvgExistingQtyStr] = useState<string>('1000')
  const [avgExistingPriceStr, setAvgExistingPriceStr] = useState<string>('120')
  const [avgActionPriceStr, setAvgActionPriceStr] = useState<string>('100')
  const [avgAddInputMode, setAvgAddInputMode] = useState<'qty' | 'budget'>('qty')
  const [avgAddQtyStr, setAvgAddQtyStr] = useState<string>('1000')
  const [avgAddBudgetStr, setAvgAddBudgetStr] = useState<string>('100000')
  const [avgDesiredTargetStr, setAvgDesiredTargetStr] = useState<string>('')
  const [partialSellQtyStr, setPartialSellQtyStr] = useState<string>('500')
  const [avgFxStr, setAvgFxStr] = useState<string>('32.00')

  const avgAccount = useMemo<Account | null>(() => {
    if (avgAccountId !== 'default') {
      const id = Number(avgAccountId)
      if (accountsById.has(id)) return accountsById.get(id) ?? null
    }
    return defaultAccount ?? accounts[0] ?? null
  }, [avgAccountId, accountsById, defaultAccount, accounts])

  const avgFeeConfig = useMemo(
    () => buildFeeConfigFromAccount(avgAccount, avgMarket, avgIsEtf, false),
    [avgAccount, avgMarket, avgIsEtf]
  )

  const loadHoldingIntoAveraging = (h: HoldingItem) => {
    setAvgHoldingKey(holdingRowKey(h))
    setAvgMarket(h.market)
    setAvgIsEtf(inferIsTwEtf(h.symbol, h.market))
    setAvgAccountId(String(h.account_id))
    const unitCost = h.market === 'US' ? h.avg_cost_orig : h.avg_cost_twd
    setAvgExistingQtyStr(String(Number(h.quantity.toFixed(h.market === 'US' ? 4 : 0))))
    setAvgExistingPriceStr(formatPriceInput(unitCost, h.market))
    setAvgActionPriceStr(formatPriceInput(h.current_price, h.market))
    setAvgAddQtyStr(h.market === 'TW' ? '1000' : String(Number((h.quantity * 0.5).toFixed(2))))
    setPartialSellQtyStr(
      String(Number((h.quantity * 0.5).toFixed(h.market === 'US' ? 4 : 0)))
    )
    setAvgDesiredTargetStr('')
    setAvgFxStr(liveFx.toFixed(2))
  }

  const effectiveAddQty = useMemo(() => {
    if (avgAddInputMode === 'qty') return parsePositiveFloat(avgAddQtyStr, 0)
    const budget = parsePositiveFloat(avgAddBudgetStr, 0)
    const px = parsePositiveFloat(avgActionPriceStr, 0)
    if (budget <= 0 || px <= 0) return 0
    return avgMarket === 'TW' ? Math.floor(budget / px) : Number((budget / px).toFixed(4))
  }, [avgAddInputMode, avgAddQtyStr, avgAddBudgetStr, avgActionPriceStr, avgMarket])

  const averagingResult = useMemo(
    () =>
      simulateAveraging({
        market: avgMarket,
        existingQty: parsePositiveFloat(avgExistingQtyStr, 0),
        existingAvgPrice: parsePositiveFloat(avgExistingPriceStr, 0),
        addQty: effectiveAddQty,
        addPrice: parsePositiveFloat(avgActionPriceStr, 0),
        feeConfig: avgFeeConfig,
        fxRate: parsePositiveFloat(avgFxStr, liveFx) || liveFx,
        desiredTargetAvgPrice:
          avgDesiredTargetStr.trim() !== '' ? parsePositiveFloat(avgDesiredTargetStr, 0) : null,
      }),
    [
      avgMarket,
      avgExistingQtyStr,
      avgExistingPriceStr,
      effectiveAddQty,
      avgActionPriceStr,
      avgFeeConfig,
      avgFxStr,
      liveFx,
      avgDesiredTargetStr,
    ]
  )

  const partialSellResult = useMemo(
    () =>
      simulatePartialSell({
        market: avgMarket,
        existingQty: parsePositiveFloat(avgExistingQtyStr, 0),
        existingAvgPrice: parsePositiveFloat(avgExistingPriceStr, 0),
        sellQty: parsePositiveFloat(partialSellQtyStr, 0),
        sellPrice: parsePositiveFloat(avgActionPriceStr, 0),
        feeConfig: avgFeeConfig,
        fxRate: parsePositiveFloat(avgFxStr, liveFx) || liveFx,
      }),
    [
      avgMarket,
      avgExistingQtyStr,
      avgExistingPriceStr,
      partialSellQtyStr,
      avgActionPriceStr,
      avgFeeConfig,
      avgFxStr,
      liveFx,
    ]
  )

  const gridColor = theme === 'dark' ? '#1E293B' : '#E2E8F0'
  const axisColor = theme === 'dark' ? '#94A3B8' : '#64748B'
  const zeroLineColor = theme === 'dark' ? '#475569' : '#94A3B8'

  const tradeCurrency = market === 'US' ? 'USD' : 'TWD'
  const avgCurrency = avgMarket === 'US' ? 'USD' : 'TWD'
  const priceDecimals = market === 'US' ? 2 : 2

  return (
    <div className="space-y-4 lg:space-y-5">
      {/* Header & Mode Switcher */}
      <div className="flex flex-col md:flex-row md:items-center md:justify-between gap-3">
        <div>
          <div className="flex items-center gap-2">
            <Calculator className="h-5 w-5 sm:h-6 sm:w-6 text-blue-600 dark:text-blue-400 shrink-0" />
            <h1 className="page-title">損益試算</h1>
          </div>
          <p className="page-subtitle">
            依您的券商手續費折數與法定證交稅規則，進行單筆損益試算、虛擬資金模擬交易、全投組情境與加碼攤平試算
          </p>
        </div>

        <div className="seg self-start md:self-auto">
          <button
            type="button"
            onClick={() => setActiveTab('trade')}
            className={`seg-btn inline-flex items-center gap-1.5 ${
              activeTab === 'trade' ? 'seg-btn-active' : ''
            }`}
          >
            <Calculator className="h-3.5 w-3.5" />
            <span>單筆買賣</span>
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('paper')}
            className={`seg-btn inline-flex items-center gap-1.5 ${
              activeTab === 'paper' ? 'seg-btn-active' : ''
            }`}
          >
            <CandlestickChart className="h-3.5 w-3.5" />
            <span>模擬交易</span>
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('portfolio')}
            className={`seg-btn inline-flex items-center gap-1.5 ${
              activeTab === 'portfolio' ? 'seg-btn-active' : ''
            }`}
          >
            <PieChartIcon className="h-3.5 w-3.5" />
            <span>全投組情境</span>
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('averaging')}
            className={`seg-btn inline-flex items-center gap-1.5 ${
              activeTab === 'averaging' ? 'seg-btn-active' : ''
            }`}
          >
            <Layers className="h-3.5 w-3.5" />
            <span>攤平 / 減碼</span>
          </button>
        </div>
      </div>

      {/* ===================================================================== */}
      {/* TAB 1B: PAPER TRADING SANDBOX (模擬交易)                               */}
      {/* ===================================================================== */}
      {activeTab === 'paper' && (
        <PaperTradingPanel
          accounts={accounts}
          defaultAccount={defaultAccount}
          realHoldings={holdings}
          onInspectHoldingInCalc={loadPaperHoldingIntoTrade}
        />
      )}

      {/* ===================================================================== */}
      {/* TAB 1: SINGLE TRADE P&L CALCULATOR                                    */}
      {/* ===================================================================== */}
      {activeTab === 'trade' && (
        <div className="space-y-4 lg:space-y-5">
          {/* Quick Fill Bar: Current Holdings & Live Quote Search */}
          <div className="card p-3.5 sm:p-4 space-y-3">
            <div className="flex flex-col md:flex-row gap-2.5 md:items-center">
              {/* Holding quick selector */}
              <div className="flex-1 min-w-0">
                <label className="block text-[11px] font-semibold text-slate-500 dark:text-slate-400 mb-1">
                  一鍵帶入目前持股（自動填入均價、股數、帳戶費率與融資資訊）
                </label>
                <select
                  value={selectedHoldingKey}
                  onChange={(e) => {
                    const key = e.target.value
                    if (!key) {
                      setSelectedHoldingKey('')
                      return
                    }
                    const found = holdings.find((h) => holdingRowKey(h) === key)
                    if (found) loadHoldingIntoTrade(found)
                  }}
                  className="w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 px-3 py-2 text-xs sm:text-sm text-slate-900 dark:text-slate-100"
                >
                  <option className="bg-white dark:bg-slate-900" value="">
                    {holdings.length > 0
                      ? '— 選擇目前持股快速帶入，或下方自由輸入 —'
                      : '— 目前無持股，請直接輸入或右側搜尋查價 —'}
                  </option>
                  {holdings.map((h) => {
                    const key = holdingRowKey(h)
                    return (
                      <option className="bg-white dark:bg-slate-900" key={key} value={key}>
                        {h.symbol} {h.name !== h.symbol ? h.name : ''} ·{' '}
                        {h.market === 'TW' ? '台股' : '美股'} ·{' '}
                        {h.position_type === 'MARGIN' ? '融資' : '現股'} ·{' '}
                        {formatNumber(h.quantity, h.market === 'US' ? 2 : 0)} 股（均價{' '}
                        {formatMoney(
                          h.market === 'US' ? h.avg_cost_orig : h.avg_cost_twd,
                          h.currency,
                          2,
                          true
                        )}
                        ）
                      </option>
                    )
                  })}
                </select>
              </div>

              {/* Search any ticker for live price */}
              <div className="flex-1 min-w-0 relative" ref={searchBoxRef}>
                <label className="block text-[11px] font-semibold text-slate-500 dark:text-slate-400 mb-1">
                  搜尋台美股代號 / 名稱自動抓即時市價
                </label>
                <div className="relative">
                  <Search className="h-4 w-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                  <input
                    type="text"
                    value={stockSearchQuery}
                    onFocus={() => setSearchOpen(true)}
                    onChange={(e) => {
                      setStockSearchQuery(e.target.value)
                      setSearchOpen(true)
                    }}
                    placeholder="輸入 2330、0050、NVDA、台積電..."
                    className="w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 pl-9 pr-9 py-2 text-xs sm:text-sm"
                  />
                  {(searchLoading || quoteLoading) && (
                    <Loader2 className="h-4 w-4 text-blue-500 animate-spin absolute right-3 top-1/2 -translate-y-1/2" />
                  )}
                </div>

                {searchOpen && stockSearchQuery.trim() && (
                  <div className="absolute left-0 right-0 mt-1 z-30 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 shadow-lg max-h-60 overflow-y-auto divide-y divide-slate-100 dark:divide-slate-800">
                    {searchResults.length === 0 ? (
                      <div className="px-3 py-3 text-xs text-slate-400">
                        {searchLoading ? '搜尋中...' : '查無相符標的，可直接於下方手動輸入'}
                      </div>
                    ) : (
                      searchResults.map((item) => (
                        <button
                          key={`${item.market}-${item.symbol}`}
                          type="button"
                          onClick={() => handlePickSearchedStock(item)}
                          className="w-full flex items-center justify-between gap-2 px-3 py-2 text-left text-xs hover:bg-slate-50 dark:hover:bg-slate-800 transition"
                        >
                          <div className="flex items-center gap-2 min-w-0">
                            <span className="font-bold text-slate-900 dark:text-slate-100">
                              {item.symbol}
                            </span>
                            <span className="text-slate-500 dark:text-slate-400 truncate">
                              {item.name}
                            </span>
                          </div>
                          <div className="flex items-center gap-1 shrink-0">
                            {item.is_etf && (
                              <span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-amber-600 dark:text-amber-400">
                                ETF
                              </span>
                            )}
                            <span
                              className={`rounded px-1.5 py-0.5 text-[10px] font-semibold ${
                                item.market === 'US'
                                  ? 'bg-indigo-500/15 text-indigo-600 dark:text-indigo-300'
                                  : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300'
                              }`}
                            >
                              {item.market}
                            </span>
                          </div>
                        </button>
                      ))
                    )}
                  </div>
                )}
              </div>

              <button
                type="button"
                onClick={resetSingleTrade}
                className="self-end inline-flex items-center justify-center gap-1.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 px-3 py-2 text-xs font-medium text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-700 shrink-0"
              >
                <RotateCcw className="h-3.5 w-3.5" />
                重設
              </button>
            </div>

            {quoteNotice && (
              <div className="flex items-center gap-1.5 text-xs text-blue-600 dark:text-blue-400 bg-blue-500/8 dark:bg-blue-500/10 rounded-lg px-2.5 py-1.5">
                <Sparkles className="h-3.5 w-3.5 shrink-0" />
                <span className="truncate">{quoteNotice}</span>
              </div>
            )}
          </div>

          {/* Main 2-column grid */}
          <div className="grid grid-cols-1 xl:grid-cols-12 gap-4 lg:gap-5 items-start">
            {/* Left Column: Inputs + Reverse Target Solver */}
            <div className="xl:col-span-5 space-y-4">
              <div className="card p-4 sm:p-5 space-y-4">
                <div className="flex items-center justify-between gap-2">
                  <h2 className="section-title">
                    交易參數
                    {tradeSymbol && (
                      <span className="ml-2 text-xs font-semibold text-blue-600 dark:text-blue-400">
                        {tradeSymbol} {tradeName}
                      </span>
                    )}
                  </h2>
                  <div className="seg">
                    <button
                      type="button"
                      onClick={() => {
                        setMarket('TW')
                        setIsDayTrade(false)
                      }}
                      className={`seg-btn ${market === 'TW' ? 'seg-btn-active' : ''}`}
                    >
                      台股 TWD
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setMarket('US')
                        setPositionType('CASH')
                        setIsDayTrade(false)
                      }}
                      className={`seg-btn ${market === 'US' ? 'seg-btn-active' : ''}`}
                    >
                      美股 USD
                    </button>
                  </div>
                </div>

                {/* TW Position & Tax Options */}
                {market === 'TW' && (
                  <div className="grid grid-cols-2 gap-2.5">
                    <div>
                      <label className="block text-xs font-medium text-slate-500 dark:text-slate-400 mb-1">
                        交易方式
                      </label>
                      <div className="seg w-full grid grid-cols-2">
                        <button
                          type="button"
                          onClick={() => setPositionType('CASH')}
                          className={`seg-btn text-center ${
                            positionType === 'CASH' ? 'seg-btn-active' : ''
                          }`}
                        >
                          現股
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setPositionType('MARGIN')
                            setIsDayTrade(false)
                          }}
                          className={`seg-btn text-center ${
                            positionType === 'MARGIN' ? 'seg-btn-active' : ''
                          }`}
                        >
                          融資
                        </button>
                      </div>
                    </div>

                    <div>
                      <label className="block text-xs font-medium text-slate-500 dark:text-slate-400 mb-1">
                        證交稅別
                      </label>
                      <div className="seg w-full grid grid-cols-3">
                        <button
                          type="button"
                          onClick={() => {
                            setIsEtf(false)
                            setIsDayTrade(false)
                          }}
                          className={`seg-btn text-center px-1.5 ${
                            !isEtf && !isDayTrade ? 'seg-btn-active' : ''
                          }`}
                        >
                          個股
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setIsEtf(true)
                            setIsDayTrade(false)
                          }}
                          className={`seg-btn text-center px-1.5 ${
                            isEtf ? 'seg-btn-active' : ''
                          }`}
                        >
                          ETF
                        </button>
                        <button
                          type="button"
                          disabled={positionType === 'MARGIN'}
                          onClick={() => {
                            setIsEtf(false)
                            setIsDayTrade(true)
                          }}
                          className={`seg-btn text-center px-1.5 disabled:opacity-40 ${
                            !isEtf && isDayTrade ? 'seg-btn-active' : ''
                          }`}
                          title="台股現股當沖證交稅減半 (0.15%)"
                        >
                          當沖
                        </button>
                      </div>
                    </div>
                  </div>
                )}

                {/* Quantity & Buy Price */}
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <div className="flex items-center justify-between mb-1">
                      <label className="text-xs font-medium text-slate-500 dark:text-slate-400">
                        股數
                      </label>
                      {market === 'TW' && (
                        <span className="text-[11px] text-slate-400 tabular-nums">
                          {formatNumber(parsePositiveFloat(quantityStr, 0) / 1000, 3)} 張
                        </span>
                      )}
                    </div>
                    <input
                      type="number"
                      min="0"
                      step={market === 'US' ? '0.01' : '1'}
                      value={quantityStr}
                      onChange={(e) => setQuantityStr(e.target.value)}
                      className="w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 px-3 py-2 text-sm font-semibold tabular-nums"
                    />
                    {market === 'TW' && (
                      <div className="flex flex-wrap gap-1 mt-1.5">
                        {[
                          { label: '100股', val: 100 },
                          { label: '1張', val: 1000 },
                          { label: '5張', val: 5000 },
                          { label: '10張', val: 10000 },
                        ].map((p) => (
                          <button
                            key={p.val}
                            type="button"
                            onClick={() => setQuantityStr(String(p.val))}
                            className="rounded-md bg-slate-100 dark:bg-slate-800 px-2 py-0.5 text-[11px] font-medium text-slate-600 dark:text-slate-300 hover:bg-blue-500/15 hover:text-blue-600 dark:hover:text-blue-400 transition"
                          >
                            {p.label}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>

                  <div>
                    <label className="block text-xs font-medium text-slate-500 dark:text-slate-400 mb-1">
                      買進價格 ({tradeCurrency})
                    </label>
                    <input
                      type="number"
                      min="0"
                      step="any"
                      value={buyPriceStr}
                      onChange={(e) => setBuyPriceStr(e.target.value)}
                      className="w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 px-3 py-2 text-sm font-semibold tabular-nums"
                    />
                    <div className="mt-1.5 text-[11px] text-slate-400 tabular-nums">
                      成交額{' '}
                      {formatMoney(
                        tradeResult.buyNotionalOrig,
                        tradeCurrency,
                        market === 'US' ? 2 : 0
                      )}
                    </div>
                  </div>
                </div>

                {/* Sell Price + Slider + Quick % Buttons */}
                <div className="rounded-xl border border-slate-200/80 dark:border-slate-700/70 bg-slate-50/70 dark:bg-slate-900/40 p-3 space-y-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <label className="text-xs font-semibold text-slate-700 dark:text-slate-200">
                      目標賣出價格 ({tradeCurrency})
                    </label>
                    <span
                      className={`text-xs font-bold tabular-nums ${pnlText(
                        tradeResult.priceChangePct
                      )}`}
                    >
                      較買價 {formatPct(tradeResult.priceChangePct)}
                    </span>
                  </div>

                  <input
                    type="number"
                    min="0"
                    step="any"
                    value={sellPriceStr}
                    onChange={(e) => setSellPriceStr(e.target.value)}
                    className="w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2 text-base font-bold tabular-nums"
                  />

                  <input
                    type="range"
                    min={sliderBounds.min}
                    max={sliderBounds.max}
                    step={sliderBounds.step}
                    value={Math.min(
                      sliderBounds.max,
                      Math.max(sliderBounds.min, singleTradeInput.sellPrice)
                    )}
                    onChange={(e) => setSellPriceStr(formatPriceInput(Number(e.target.value), market))}
                    className="w-full accent-blue-600 cursor-pointer"
                  />

                  <div className="flex flex-wrap gap-1.5">
                    {SELL_PCT_PRESETS.map((pct) => (
                      <button
                        key={pct}
                        type="button"
                        onClick={() => {
                          if (singleTradeInput.buyPrice <= 0) return
                          const next = singleTradeInput.buyPrice * (1 + pct / 100)
                          setSellPriceStr(formatPriceInput(next, market))
                        }}
                        className="rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 px-2 py-1 text-[11px] font-semibold tabular-nums text-slate-700 dark:text-slate-200 hover:border-blue-500 hover:text-blue-600 dark:hover:text-blue-400 transition"
                      >
                        {pct === 0 ? '原價' : `${pct > 0 ? '+' : ''}${pct}%`}
                      </button>
                    ))}
                    {tradeResult.breakevenPrice > 0 && (
                      <button
                        type="button"
                        onClick={() =>
                          setSellPriceStr(formatPriceInput(tradeResult.breakevenPrice, market))
                        }
                        className="rounded-lg border border-amber-500/40 bg-amber-500/10 px-2 py-1 text-[11px] font-semibold text-amber-700 dark:text-amber-300 hover:bg-amber-500/20 transition"
                      >
                        打平價
                      </button>
                    )}
                  </div>
                </div>

                {/* US FX Inputs */}
                {market === 'US' && (
                  <div className="grid grid-cols-2 gap-3 rounded-xl border border-indigo-500/25 bg-indigo-500/5 p-3">
                    <div>
                      <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-300 mb-1">
                        買進匯率 (USD/TWD)
                      </label>
                      <input
                        type="number"
                        min="1"
                        step="0.05"
                        value={buyFxStr}
                        onChange={(e) => setBuyFxStr(e.target.value)}
                        className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 py-1.5 text-sm font-semibold tabular-nums"
                      />
                    </div>
                    <div>
                      <div className="flex items-center justify-between mb-1">
                        <label className="text-[11px] font-medium text-slate-600 dark:text-slate-300">
                          賣出匯率
                        </label>
                        <button
                          type="button"
                          onClick={() => setSellFxStr(liveFx.toFixed(2))}
                          className="text-[10px] font-semibold text-indigo-600 dark:text-indigo-400 hover:underline"
                        >
                          現匯 {liveFx.toFixed(2)}
                        </button>
                      </div>
                      <input
                        type="number"
                        min="1"
                        step="0.05"
                        value={sellFxStr}
                        onChange={(e) => setSellFxStr(e.target.value)}
                        className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 py-1.5 text-sm font-semibold tabular-nums"
                      />
                    </div>
                  </div>
                )}

                {/* TW Margin Inputs */}
                {market === 'TW' && positionType === 'MARGIN' && (
                  <div className="rounded-xl border border-amber-500/30 bg-amber-500/5 p-3 space-y-2.5">
                    <div className="text-xs font-semibold text-amber-700 dark:text-amber-300">
                      台股融資參數
                    </div>
                    <div className="grid grid-cols-3 gap-2">
                      <div>
                        <label className="block text-[11px] text-slate-500 dark:text-slate-400 mb-1">
                          融資成數 (%)
                        </label>
                        <input
                          type="number"
                          min="0"
                          max="90"
                          step="10"
                          value={marginLoanRatioStr}
                          onChange={(e) => {
                            setMarginLoanRatioStr(e.target.value)
                            setCustomMarginLoanStr('')
                          }}
                          className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-2 py-1.5 text-xs font-semibold tabular-nums"
                        />
                      </div>
                      <div>
                        <label className="block text-[11px] text-slate-500 dark:text-slate-400 mb-1">
                          年利率 (%)
                        </label>
                        <input
                          type="number"
                          min="0"
                          max="20"
                          step="0.05"
                          value={marginAnnualRateStr}
                          onChange={(e) => setMarginAnnualRateStr(e.target.value)}
                          className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-2 py-1.5 text-xs font-semibold tabular-nums"
                        />
                      </div>
                      <div>
                        <label className="block text-[11px] text-slate-500 dark:text-slate-400 mb-1">
                          持有天數
                        </label>
                        <input
                          type="number"
                          min="0"
                          step="1"
                          value={holdingDaysStr}
                          onChange={(e) => setHoldingDaysStr(e.target.value)}
                          className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-2 py-1.5 text-xs font-semibold tabular-nums"
                        />
                      </div>
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      {[7, 30, 60, 90, 180].map((d) => (
                        <button
                          key={d}
                          type="button"
                          onClick={() => setHoldingDaysStr(String(d))}
                          className="rounded-md bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 px-2 py-0.5 text-[11px] text-slate-600 dark:text-slate-300 hover:border-amber-500"
                        >
                          {d}天
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                {/* Collapsible Broker Fee & Tax Overrides */}
                <div className="border-t border-slate-200/80 dark:border-slate-800 pt-3">
                  <button
                    type="button"
                    onClick={() => setShowFeeSettings((v) => !v)}
                    className="w-full flex items-center justify-between text-xs font-medium text-slate-600 dark:text-slate-300 hover:text-blue-600 dark:hover:text-blue-400 transition"
                  >
                    <span>
                      券商費率設定（
                      {market === 'TW'
                        ? `${(effectiveFeeConfig.twFeeDiscount * 10).toFixed(1)}折 · 稅 ${(
                            (effectiveFeeConfig.isEtf
                              ? effectiveFeeConfig.twEtfTaxRate
                              : effectiveFeeConfig.isDayTrade
                                ? effectiveFeeConfig.twTaxRate / 2
                                : effectiveFeeConfig.twTaxRate) * 100
                          ).toFixed(2)}%`
                        : effectiveFeeConfig.usFeeFree
                          ? '美股免佣'
                          : `美股 ${(effectiveFeeConfig.usFeeRate * 100).toFixed(2)}% · 低消 $${effectiveFeeConfig.usMinFee}`}
                      ）
                    </span>
                    {showFeeSettings ? (
                      <ChevronUp className="h-4 w-4" />
                    ) : (
                      <ChevronDown className="h-4 w-4" />
                    )}
                  </button>

                  {showFeeSettings && (
                    <div className="mt-3 space-y-2.5 rounded-xl bg-slate-50 dark:bg-slate-900/60 p-3 text-xs">
                      {accounts.length > 0 && (
                        <div>
                          <label className="block text-[11px] text-slate-500 mb-1">
                            套用券商帳戶費率
                          </label>
                          <select
                            value={selectedAccountId}
                            onChange={(e) => {
                              setSelectedAccountId(e.target.value)
                              setFeeOverrides({})
                            }}
                            className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 py-1.5 text-xs"
                          >
                            <option value="default">預設帳戶 ({activeAccount?.name || '系統預設'})</option>
                            {accounts.map((a) => (
                              <option key={a.id} value={String(a.id)}>
                                {a.name}
                              </option>
                            ))}
                          </select>
                        </div>
                      )}

                      {market === 'TW' ? (
                        <div className="grid grid-cols-3 gap-2">
                          <div>
                            <label className="block text-[11px] text-slate-500 mb-1">
                              手續費折數
                            </label>
                            <input
                              type="number"
                              min="0"
                              max="1"
                              step="0.01"
                              value={effectiveFeeConfig.twFeeDiscount}
                              onChange={(e) =>
                                setFeeOverrides((prev) => ({
                                  ...prev,
                                  twFeeDiscount: parsePositiveFloat(e.target.value, 0),
                                }))
                              }
                              className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-2 py-1.5 tabular-nums"
                            />
                          </div>
                          <div>
                            <label className="block text-[11px] text-slate-500 mb-1">
                              整股低消
                            </label>
                            <input
                              type="number"
                              min="0"
                              step="1"
                              value={effectiveFeeConfig.twMinFee}
                              onChange={(e) =>
                                setFeeOverrides((prev) => ({
                                  ...prev,
                                  twMinFee: parsePositiveFloat(e.target.value, 0),
                                }))
                              }
                              className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-2 py-1.5 tabular-nums"
                            />
                          </div>
                          <div>
                            <label className="block text-[11px] text-slate-500 mb-1">
                              零股低消
                            </label>
                            <input
                              type="number"
                              min="0"
                              step="1"
                              value={effectiveFeeConfig.twOddLotMinFee}
                              onChange={(e) =>
                                setFeeOverrides((prev) => ({
                                  ...prev,
                                  twOddLotMinFee: parsePositiveFloat(e.target.value, 0),
                                }))
                              }
                              className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-2 py-1.5 tabular-nums"
                            />
                          </div>
                        </div>
                      ) : (
                        <div className="space-y-2">
                          <label className="inline-flex items-center gap-2 cursor-pointer">
                            <input
                              type="checkbox"
                              checked={effectiveFeeConfig.usFeeFree}
                              onChange={(e) =>
                                setFeeOverrides((prev) => ({
                                  ...prev,
                                  usFeeFree: e.target.checked,
                                }))
                              }
                              className="rounded border-slate-300 text-blue-600"
                            />
                            <span>美股免手續費（如海外免佣券商）</span>
                          </label>
                          {!effectiveFeeConfig.usFeeFree && (
                            <div className="grid grid-cols-2 gap-2">
                              <div>
                                <label className="block text-[11px] text-slate-500 mb-1">
                                  手續費率 (%)
                                </label>
                                <input
                                  type="number"
                                  min="0"
                                  step="0.01"
                                  value={Number((effectiveFeeConfig.usFeeRate * 100).toFixed(4))}
                                  onChange={(e) =>
                                    setFeeOverrides((prev) => ({
                                      ...prev,
                                      usFeeRate: parsePositiveFloat(e.target.value, 0) / 100,
                                    }))
                                  }
                                  className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-2 py-1.5 tabular-nums"
                                />
                              </div>
                              <div>
                                <label className="block text-[11px] text-slate-500 mb-1">
                                  最低收費 (USD)
                                </label>
                                <input
                                  type="number"
                                  min="0"
                                  step="1"
                                  value={effectiveFeeConfig.usMinFee}
                                  onChange={(e) =>
                                    setFeeOverrides((prev) => ({
                                      ...prev,
                                      usMinFee: parsePositiveFloat(e.target.value, 0),
                                    }))
                                  }
                                  className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-2 py-1.5 tabular-nums"
                                />
                              </div>
                            </div>
                          )}
                        </div>
                      )}

                      <label className="inline-flex items-center gap-2 cursor-pointer pt-1">
                        <input
                          type="checkbox"
                          checked={includeBuyFee}
                          onChange={(e) => setIncludeBuyFee(e.target.checked)}
                          className="rounded border-slate-300 text-blue-600"
                        />
                        <span>計入買進手續費（取消可試算已含費成本或配股）</span>
                      </label>
                    </div>
                  )}
                </div>
              </div>

              {/* Reverse Target Stop-Profit / Stop-Loss Calculator */}
              <div className="card p-4 sm:p-5 space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5">
                    <Target className="h-4 w-4 text-blue-600 dark:text-blue-400" />
                    <h3 className="text-sm font-bold">目標停利 / 停損反推價</h3>
                  </div>
                  <div className="seg">
                    <button
                      type="button"
                      onClick={() => {
                        setTargetType('pct')
                        setTargetValueStr('15')
                      }}
                      className={`seg-btn ${targetType === 'pct' ? 'seg-btn-active' : ''}`}
                    >
                      目標報酬 %
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setTargetType('amount')
                        setTargetValueStr(market === 'US' ? '500' : '10000')
                      }}
                      className={`seg-btn ${targetType === 'amount' ? 'seg-btn-active' : ''}`}
                    >
                      目標損益 ({tradeCurrency})
                    </button>
                  </div>
                </div>

                <div className="flex items-center gap-2">
                  <input
                    type="number"
                    step="any"
                    value={targetValueStr}
                    onChange={(e) => setTargetValueStr(e.target.value)}
                    placeholder={targetType === 'pct' ? '例如 15 或 -8' : '例如 50000 或 -10000'}
                    className="flex-1 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 px-3 py-2 text-sm font-semibold tabular-nums"
                  />
                  <span className="text-xs font-semibold text-slate-500 shrink-0">
                    {targetType === 'pct' ? '%' : tradeCurrency}
                  </span>
                </div>

                <div className="flex flex-wrap gap-1.5">
                  {(targetType === 'pct'
                    ? [-15, -10, -5, 5, 10, 20, 30]
                    : market === 'US'
                      ? [-500, -200, 200, 500, 1000]
                      : [-20000, -10000, 10000, 30000, 50000]
                  ).map((v) => (
                    <button
                      key={v}
                      type="button"
                      onClick={() => setTargetValueStr(String(v))}
                      className="rounded-md bg-slate-100 dark:bg-slate-800 px-2 py-0.5 text-[11px] font-medium tabular-nums text-slate-600 dark:text-slate-300 hover:bg-blue-500/15 hover:text-blue-600 dark:hover:text-blue-400"
                    >
                      {v > 0 ? `+${v.toLocaleString()}` : v.toLocaleString()}
                      {targetType === 'pct' ? '%' : ''}
                    </button>
                  ))}
                </div>

                {solvedTarget && (
                  <div className="flex items-center justify-between gap-3 rounded-xl bg-slate-50 dark:bg-slate-900/70 border border-slate-200/80 dark:border-slate-800 px-3.5 py-2.5">
                    <div>
                      <div className="text-[11px] text-slate-500 dark:text-slate-400">
                        需賣在（已含手續費{market === 'TW' ? '、證交稅' : ''}
                        {positionType === 'MARGIN' ? '與利息' : ''}）
                      </div>
                      <div className="mt-0.5 flex items-baseline gap-2">
                        <span className="text-lg font-bold tabular-nums text-slate-900 dark:text-white">
                          {formatMoney(solvedTarget.solvedPrice, tradeCurrency, priceDecimals, true)}
                        </span>
                        <span
                          className={`text-xs font-semibold tabular-nums ${pnlText(
                            solvedTarget.pctVsBuy
                          )}`}
                        >
                          ({formatPct(solvedTarget.pctVsBuy)})
                        </span>
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() =>
                        setSellPriceStr(formatPriceInput(solvedTarget.solvedPrice, market))
                      }
                      className="inline-flex items-center gap-1 rounded-lg bg-blue-600 hover:bg-blue-700 px-3 py-1.5 text-xs font-semibold text-white transition shrink-0"
                    >
                      套用
                      <ArrowRight className="h-3.5 w-3.5" />
                    </button>
                  </div>
                )}
              </div>
            </div>

            {/* Right Column: KPIs, Fee Breakdown, Chart & Price Ladder */}
            <div className="xl:col-span-7 space-y-4">
              {/* Hero KPI Row */}
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div className="kpi-card">
                  <div className="kpi-label">
                    <span>預估淨損益（含費稅）</span>
                    <span
                      className={`rounded-full px-2 py-0.5 text-[10px] font-bold ${pnlBadge(
                        tradeResult.netPnlTwd
                      )}`}
                    >
                      {tradeResult.netPnlTwd > 0
                        ? '獲利'
                        : tradeResult.netPnlTwd < 0
                          ? '虧損'
                          : '打平'}
                    </span>
                  </div>
                  <div className={`kpi-value ${pnlText(tradeResult.netPnlTwd)}`}>
                    {formatSignedMoney(
                      market === 'US' ? tradeResult.netPnlTwd : tradeResult.netPnlOrig,
                      'TWD',
                      0
                    )}
                  </div>
                  <div className="kpi-sub">
                    {market === 'US'
                      ? `原幣 ${formatSignedMoney(tradeResult.netPnlOrig, 'USD', 2)}`
                      : `摩擦成本 ${formatMoney(tradeResult.totalFrictionTwd, 'TWD', 0)}`}
                  </div>
                </div>

                <div className="kpi-card">
                  <div className="kpi-label">
                    <span>
                      {market === 'TW' && positionType === 'MARGIN'
                        ? '自備款報酬率 (ROE)'
                        : '預估淨報酬率 (ROI)'}
                    </span>
                    {tradeResult.roiPct >= 0 ? (
                      <TrendingUp className="h-4 w-4 text-slate-400" />
                    ) : (
                      <TrendingDown className="h-4 w-4 text-slate-400" />
                    )}
                  </div>
                  <div className={`kpi-value ${pnlText(tradeResult.roiPct)}`}>
                    {formatPct(tradeResult.roiPct)}
                  </div>
                  <div className="kpi-sub">
                    {market === 'TW' && positionType === 'MARGIN'
                      ? `總價報酬 ${formatPct(tradeResult.grossRoiPct)} · 股價 ${formatPct(
                          tradeResult.priceChangePct
                        )}`
                      : `股價漲跌 ${formatPct(tradeResult.priceChangePct)}`}
                  </div>
                </div>

                <div className="kpi-card">
                  <div className="kpi-label">
                    <span>損益兩平價（打平賣價）</span>
                    <Scale className="h-4 w-4 text-amber-500" />
                  </div>
                  <div className="kpi-value text-slate-900 dark:text-white">
                    {tradeResult.breakevenPrice > 0
                      ? formatMoney(tradeResult.breakevenPrice, tradeCurrency, priceDecimals, true)
                      : '—'}
                  </div>
                  <div className="kpi-sub">
                    {tradeResult.breakevenPrice > 0
                      ? `距買價 ${formatPct(tradeResult.breakevenGapPct)}`
                      : '請輸入有效買價與股數'}
                  </div>
                </div>
              </div>

              {/* Cost & Fee Breakdown Card */}
              <div className="card p-4 sm:p-5 space-y-3.5">
                <div className="flex items-center justify-between gap-2">
                  <h3 className="text-sm font-bold">收支與交易成本明細</h3>
                  <span className="text-xs text-slate-500 dark:text-slate-400 tabular-nums">
                    總交易成本佔本金 {tradeResult.frictionPctOfBuy.toFixed(2)}%
                  </span>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs tabular-nums">
                  {/* Buy Side */}
                  <div className="rounded-xl bg-slate-50 dark:bg-slate-900/60 p-3 space-y-2">
                    <div className="font-semibold text-slate-700 dark:text-slate-200 border-b border-slate-200/80 dark:border-slate-800 pb-1.5">
                      買進投入
                    </div>
                    <div className="flex justify-between">
                      <span className="text-slate-500">買進成交金額</span>
                      <span className="font-medium">
                        {formatMoney(
                          tradeResult.buyNotionalOrig,
                          tradeCurrency,
                          market === 'US' ? 2 : 0
                        )}
                      </span>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-slate-500">買進手續費</span>
                      <span className="font-medium">
                        +{formatMoney(
                          tradeResult.buyFeeOrig,
                          tradeCurrency,
                          market === 'US' ? 2 : 0
                        )}
                      </span>
                    </div>
                    <div className="flex justify-between border-t border-slate-200/80 dark:border-slate-800 pt-1.5 font-bold text-slate-900 dark:text-white">
                      <span>買進總成本</span>
                      <span>
                        {formatMoney(
                          tradeResult.buyTotalOrig,
                          tradeCurrency,
                          market === 'US' ? 2 : 0
                        )}
                      </span>
                    </div>
                    {market === 'US' && (
                      <div className="flex justify-between text-[11px] text-slate-500">
                        <span>折合台幣（@{singleTradeInput.buyFxRate.toFixed(2)}）</span>
                        <span>{formatMoney(tradeResult.buyTotalTwd, 'TWD', 0)}</span>
                      </div>
                    )}
                    {market === 'TW' && positionType === 'MARGIN' && (
                      <>
                        <div className="flex justify-between text-amber-600 dark:text-amber-400">
                          <span>融資借款金額</span>
                          <span>{formatMoney(tradeResult.loanTwd, 'TWD', 0)}</span>
                        </div>
                        <div className="flex justify-between font-semibold text-blue-600 dark:text-blue-400">
                          <span>實際自備款</span>
                          <span>{formatMoney(tradeResult.selfFundedTwd, 'TWD', 0)}</span>
                        </div>
                      </>
                    )}
                  </div>

                  {/* Sell Side */}
                  <div className="rounded-xl bg-slate-50 dark:bg-slate-900/60 p-3 space-y-2">
                    <div className="font-semibold text-slate-700 dark:text-slate-200 border-b border-slate-200/80 dark:border-slate-800 pb-1.5">
                      賣出收回
                    </div>
                    <div className="flex justify-between">
                      <span className="text-slate-500">賣出成交金額</span>
                      <span className="font-medium">
                        {formatMoney(
                          tradeResult.sellNotionalOrig,
                          tradeCurrency,
                          market === 'US' ? 2 : 0
                        )}
                      </span>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-slate-500">賣出手續費</span>
                      <span className="font-medium">
                        -{formatMoney(
                          tradeResult.sellFeeOrig,
                          tradeCurrency,
                          market === 'US' ? 2 : 0
                        )}
                      </span>
                    </div>
                    {market === 'TW' && (
                      <div className="flex justify-between">
                        <span className="text-slate-500">
                          證券交易稅（
                          {effectiveFeeConfig.isEtf
                            ? 'ETF 0.1%'
                            : effectiveFeeConfig.isDayTrade
                              ? '當沖 0.15%'
                              : '0.3%'}
                          ）
                        </span>
                        <span className="font-medium">
                          -{formatMoney(tradeResult.sellTaxOrig, 'TWD', 0)}
                        </span>
                      </div>
                    )}
                    {market === 'TW' && positionType === 'MARGIN' && (
                      <div className="flex justify-between text-amber-600 dark:text-amber-400">
                        <span>預估融資利息（{singleTradeInput.holdingDays}天）</span>
                        <span>-{formatMoney(tradeResult.marginInterestTwd, 'TWD', 0)}</span>
                      </div>
                    )}
                    <div className="flex justify-between border-t border-slate-200/80 dark:border-slate-800 pt-1.5 font-bold text-slate-900 dark:text-white">
                      <span>賣出淨額</span>
                      <span>
                        {formatMoney(
                          market === 'TW' ? tradeResult.sellNetTwd : tradeResult.sellNetOrig,
                          tradeCurrency,
                          market === 'US' ? 2 : 0
                        )}
                      </span>
                    </div>
                    {market === 'US' && (
                      <div className="flex justify-between text-[11px] text-slate-500">
                        <span>折合台幣（@{singleTradeInput.sellFxRate.toFixed(2)}）</span>
                        <span>{formatMoney(tradeResult.sellNetTwd, 'TWD', 0)}</span>
                      </div>
                    )}
                  </div>
                </div>

                {/* US FX Impact Split */}
                {market === 'US' && (
                  <div className="grid grid-cols-3 gap-2 rounded-xl border border-indigo-500/20 bg-indigo-500/5 p-3 text-xs tabular-nums">
                    <div>
                      <div className="text-[11px] text-slate-500 dark:text-slate-400">純股價損益 (TWD)</div>
                      <div className={`font-bold mt-0.5 ${pnlText(tradeResult.priceOnlyPnlTwd)}`}>
                        {formatSignedMoney(tradeResult.priceOnlyPnlTwd, 'TWD', 0)}
                      </div>
                    </div>
                    <div>
                      <div className="text-[11px] text-slate-500 dark:text-slate-400">匯兌損益 (TWD)</div>
                      <div className={`font-bold mt-0.5 ${pnlText(tradeResult.fxPnlTwd)}`}>
                        {formatSignedMoney(tradeResult.fxPnlTwd, 'TWD', 0)}
                      </div>
                    </div>
                    <div>
                      <div className="text-[11px] text-slate-500 dark:text-slate-400">合計淨損益 (TWD)</div>
                      <div className={`font-bold mt-0.5 ${pnlText(tradeResult.netPnlTwd)}`}>
                        {formatSignedMoney(tradeResult.netPnlTwd, 'TWD', 0)}
                      </div>
                    </div>
                  </div>
                )}
              </div>

              {/* P&L Sensitivity Bar Chart */}
              {priceLadder.length > 0 && (
                <div className="card p-4 sm:p-5 space-y-3">
                  <div className="flex items-center justify-between gap-2">
                    <h3 className="text-sm font-bold">漲跌幅損益曲線 (-30% ~ +50%)</h3>
                    <span className="text-[11px] text-slate-400">單位：台幣淨損益 (TWD)</span>
                  </div>
                  <div className="h-52 w-full">
                    <ResponsiveContainer width="100%" height="100%">
                      <BarChart data={priceLadder} margin={{ top: 8, right: 8, left: 0, bottom: 0 }}>
                        <CartesianGrid strokeDasharray="3 3" stroke={gridColor} vertical={false} />
                        <XAxis
                          dataKey="label"
                          tick={{ fill: axisColor, fontSize: 11 }}
                          axisLine={{ stroke: gridColor }}
                          tickLine={false}
                        />
                        <YAxis
                          tick={{ fill: axisColor, fontSize: 11 }}
                          axisLine={false}
                          tickLine={false}
                          width={58}
                          tickFormatter={(v: number) =>
                            Math.abs(v) >= 10000
                              ? `${(v / 10000).toFixed(1)}萬`
                              : v.toLocaleString('zh-TW')
                          }
                        />
                        <Tooltip
                          cursor={{ fill: theme === 'dark' ? 'rgba(148,163,184,0.08)' : 'rgba(15,23,42,0.04)' }}
                          content={({ active, payload }) => {
                            if (!active || !payload || !payload.length) return null
                            const row = payload[0].payload as (typeof priceLadder)[number]
                            return (
                              <div className="rounded-xl border border-slate-200 dark:border-slate-700 bg-white/95 dark:bg-slate-900/95 px-3 py-2 text-xs shadow-lg tabular-nums space-y-1">
                                <div className="font-bold text-slate-900 dark:text-white">
                                  {row.label}（賣價{' '}
                                  {formatMoney(row.sellPrice, tradeCurrency, priceDecimals, true)}）
                                </div>
                                <div className={`font-semibold ${pnlText(row.netPnlTwd)}`}>
                                  淨損益：{formatSignedMoney(row.netPnlTwd, 'TWD', 0)}
                                </div>
                                <div className="text-slate-500 dark:text-slate-400">
                                  報酬率：{formatPct(row.roiPct)}
                                </div>
                              </div>
                            )
                          }}
                        />
                        <ReferenceLine y={0} stroke={zeroLineColor} strokeWidth={1.2} />
                        <Bar dataKey="netPnlTwd" radius={[4, 4, 0, 0]}>
                          {priceLadder.map((entry) => (
                            <Cell
                              key={entry.pctFromBuy}
                              fill={entry.netPnlTwd >= 0 ? upColorHex : downColorHex}
                              fillOpacity={
                                Math.abs(entry.sellPrice - singleTradeInput.sellPrice) <=
                                Math.max(0.05, singleTradeInput.buyPrice * 0.005)
                                  ? 1
                                  : 0.78
                              }
                            />
                          ))}
                        </Bar>
                      </BarChart>
                    </ResponsiveContainer>
                  </div>
                </div>
              )}

              {/* Price Ladder Matrix */}
              {priceLadder.length > 0 && (
                <div className="card overflow-hidden">
                  <div className="px-4 py-3 border-b border-slate-200/80 dark:border-slate-800 flex items-center justify-between gap-2">
                    <h3 className="text-sm font-bold">目標價位損益階梯表</h3>
                    <span className="text-[11px] text-slate-400">點擊任一列可套用為賣出價</span>
                  </div>
                  <div className="overflow-x-auto">
                    <table className="w-full text-xs sm:text-sm">
                      <thead className="bg-slate-50 dark:bg-slate-800/70 text-[11px] text-slate-500 dark:text-slate-400 border-b border-slate-200 dark:border-slate-800">
                        <tr>
                          <th className="px-3 sm:px-4 py-2.5 text-left font-medium">漲跌幅</th>
                          <th className="px-3 sm:px-4 py-2.5 text-right font-medium">賣出價</th>
                          <th className="px-3 sm:px-4 py-2.5 text-right font-medium hidden sm:table-cell">
                            賣出淨額 (TWD)
                          </th>
                          <th className="px-3 sm:px-4 py-2.5 text-right font-medium">
                            預估淨損益 (TWD)
                          </th>
                          <th className="px-3 sm:px-4 py-2.5 text-right font-medium">報酬率</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-200/70 dark:divide-slate-800 tabular-nums">
                        {priceLadder.map((row) => {
                          const isCurrent =
                            Math.abs(row.sellPrice - singleTradeInput.sellPrice) <=
                            Math.max(0.05, singleTradeInput.buyPrice * 0.003)
                          return (
                            <tr
                              key={row.pctFromBuy}
                              onClick={() =>
                                setSellPriceStr(formatPriceInput(row.sellPrice, market))
                              }
                              className={`cursor-pointer transition ${
                                isCurrent
                                  ? 'bg-blue-500/10 dark:bg-blue-500/15'
                                  : 'hover:bg-slate-50 dark:hover:bg-slate-800/50'
                              }`}
                            >
                              <td className="px-3 sm:px-4 py-2.5 font-semibold whitespace-nowrap">
                                <span className={pnlText(row.pctFromBuy)}>{row.label}</span>
                                {row.isLimitUp && (
                                  <span className="ml-1.5 rounded bg-red-500/15 px-1.5 py-0.5 text-[10px] font-bold text-red-600 dark:text-red-400">
                                    漲停
                                  </span>
                                )}
                                {row.isLimitDown && (
                                  <span className="ml-1.5 rounded bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-bold text-emerald-600 dark:text-emerald-400">
                                    跌停
                                  </span>
                                )}
                              </td>
                              <td className="px-3 sm:px-4 py-2.5 text-right font-medium">
                                {formatMoney(row.sellPrice, tradeCurrency, priceDecimals, true)}
                              </td>
                              <td className="px-3 sm:px-4 py-2.5 text-right text-slate-600 dark:text-slate-300 hidden sm:table-cell">
                                {formatMoney(row.sellNetTwd, 'TWD', 0)}
                              </td>
                              <td
                                className={`px-3 sm:px-4 py-2.5 text-right font-bold ${pnlText(
                                  row.netPnlTwd
                                )}`}
                              >
                                {formatSignedMoney(row.netPnlTwd, 'TWD', 0)}
                              </td>
                              <td
                                className={`px-3 sm:px-4 py-2.5 text-right font-semibold ${pnlText(
                                  row.roiPct
                                )}`}
                              >
                                {formatPct(row.roiPct)}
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
        </div>
      )}

      {/* ===================================================================== */}
      {/* TAB 2: PORTFOLIO WHAT-IF SCENARIO SIMULATOR                           */}
      {/* ===================================================================== */}
      {activeTab === 'portfolio' && (
        <div className="space-y-4 lg:space-y-5">
          {summaryLoading ? (
            <div className="h-64 rounded-2xl bg-slate-200 dark:bg-slate-800 animate-pulse" />
          ) : !summary || holdings.length === 0 ? (
            <div className="card p-10 text-center space-y-2">
              <div className="text-sm font-semibold text-slate-700 dark:text-slate-200">
                目前尚無持倉部位可進行全投組模擬
              </div>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                請先至「交易與匯入」建立持股，或切回「單筆買賣」進行自由假設試算。
              </p>
            </div>
          ) : (
            portfolioSim && (
              <>
                {/* Control Card */}
                <div className="card p-4 sm:p-5 space-y-4">
                  <div className="flex flex-wrap items-center justify-between gap-2.5">
                    <div className="seg">
                      <button
                        type="button"
                        onClick={() => setPortfolioMode('market')}
                        className={`seg-btn ${portfolioMode === 'market' ? 'seg-btn-active' : ''}`}
                      >
                        大盤與匯率統一模擬
                      </button>
                      <button
                        type="button"
                        onClick={() => setPortfolioMode('custom')}
                        className={`seg-btn ${portfolioMode === 'custom' ? 'seg-btn-active' : ''}`}
                      >
                        逐檔自訂目標價
                      </button>
                    </div>

                    <button
                      type="button"
                      onClick={resetPortfolioSim}
                      className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-700"
                    >
                      <RotateCcw className="h-3.5 w-3.5" />
                      還原目前市價
                    </button>
                  </div>

                  {portfolioMode === 'market' ? (
                    <div className="space-y-4">
                      {/* Presets */}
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
                              className={`rounded-lg border px-2.5 py-1 text-xs font-semibold transition ${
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

                      {/* 3 Sliders: TW, US, USD/TWD */}
                      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                        <div className="rounded-xl bg-slate-50 dark:bg-slate-900/60 p-3 space-y-2">
                          <div className="flex items-center justify-between text-xs">
                            <span className="font-semibold text-slate-700 dark:text-slate-200">
                              台股部位漲跌幅
                            </span>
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

                        <div className="rounded-xl bg-slate-50 dark:bg-slate-900/60 p-3 space-y-2">
                          <div className="flex items-center justify-between text-xs">
                            <span className="font-semibold text-slate-700 dark:text-slate-200">
                              美股部位漲跌幅
                            </span>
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
                            className="w-full accent-indigo-600 cursor-pointer"
                          />
                          <div className="flex justify-between text-[10px] text-slate-400">
                            <span>-50%</span>
                            <span>0%</span>
                            <span>+100%</span>
                          </div>
                        </div>

                        <div className="rounded-xl bg-slate-50 dark:bg-slate-900/60 p-3 space-y-2">
                          <div className="flex items-center justify-between text-xs">
                            <span className="font-semibold text-slate-700 dark:text-slate-200">
                              模擬匯率 USD/TWD
                            </span>
                            <span className="font-bold tabular-nums text-slate-900 dark:text-white">
                              {portfolioFx.toFixed(2)}{' '}
                              <span className="text-[11px] font-normal text-slate-400">
                                ({formatPct(((portfolioFx - liveFx) / liveFx) * 100)})
                              </span>
                            </span>
                          </div>
                          <input
                            type="range"
                            min={26}
                            max={38}
                            step={0.1}
                            value={portfolioFx}
                            onChange={(e) => setPortfolioFx(Number(e.target.value))}
                            className="w-full accent-sky-600 cursor-pointer"
                          />
                          <div className="flex justify-between text-[10px] text-slate-400">
                            <span>26.0</span>
                            <button
                              type="button"
                              onClick={() => setPortfolioFx(Number(liveFx.toFixed(2)))}
                              className="text-blue-600 dark:text-blue-400 hover:underline"
                            >
                              現匯 {liveFx.toFixed(2)}
                            </button>
                            <span>38.0</span>
                          </div>
                        </div>
                      </div>
                    </div>
                  ) : (
                    <div className="flex flex-wrap items-center justify-between gap-2.5">
                      <div className="relative flex-1 min-w-[180px] max-w-xs">
                        <Search className="h-3.5 w-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                        <input
                          type="text"
                          value={portfolioSearch}
                          onChange={(e) => setPortfolioSearch(e.target.value)}
                          placeholder="篩選持股代號或名稱..."
                          className="w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 pl-8 pr-3 py-1.5 text-xs"
                        />
                      </div>
                      <div className="flex flex-wrap items-center gap-2 text-xs">
                        <span className="text-slate-500">模擬匯率：</span>
                        <input
                          type="number"
                          step="0.1"
                          min="1"
                          value={portfolioFx}
                          onChange={(e) =>
                            setPortfolioFx(parsePositiveFloat(e.target.value, liveFx) || liveFx)
                          }
                          className="w-20 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 px-2 py-1 text-xs font-semibold tabular-nums"
                        />
                        {[-10, 10, 20].map((pct) => (
                          <button
                            key={pct}
                            type="button"
                            onClick={() => applyBulkCustomShock(pct)}
                            className="rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 px-2.5 py-1 text-xs font-semibold hover:border-blue-500"
                          >
                            全部 {pct > 0 ? `+${pct}%` : `${pct}%`}
                          </button>
                        ))}
                      </div>
                    </div>
                  )}
                </div>

                {/* Margin Call Warning if simulated drop breaches 130% */}
                {((portfolioSim.simMarginRatio !== null && portfolioSim.simMarginRatio < 130) ||
                  (portfolioSim.simPledgeRatio !== null && portfolioSim.simPledgeRatio < 130)) && (
                  <div className="rounded-2xl border border-red-500/40 bg-red-500/10 px-4 py-3 flex items-start gap-2.5 text-xs text-red-600 dark:text-red-400">
                    <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" />
                    <div>
                      <strong>模擬情境觸發維持率警戒（&lt;130%）：</strong>
                      {portfolioSim.simMarginRatio !== null &&
                        portfolioSim.simMarginRatio < 130 && (
                          <span className="mr-3">
                            融資維持率將降至 <strong>{portfolioSim.simMarginRatio.toFixed(2)}%</strong>
                          </span>
                        )}
                      {portfolioSim.simPledgeRatio !== null &&
                        portfolioSim.simPledgeRatio < 130 && (
                          <span>
                            質押維持率將降至 <strong>{portfolioSim.simPledgeRatio.toFixed(2)}%</strong>
                          </span>
                        )}
                      ，建議前往「槓桿管理」檢視詳細補繳試算。
                    </div>
                  </div>
                )}

                {/* Portfolio KPI Strip */}
                <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
                  <div className="kpi-card">
                    <div className="kpi-label">
                      <span>模擬總市值 (TWD)</span>
                    </div>
                    <div className="kpi-value">
                      {formatMoney(portfolioSim.simTotalMvTwd, 'TWD', 0)}
                    </div>
                    <div className={`kpi-sub font-semibold ${pnlText(portfolioSim.totalMvDeltaTwd)}`}>
                      較目前 {formatSignedMoney(portfolioSim.totalMvDeltaTwd, 'TWD', 0)} (
                      {formatPct(portfolioSim.totalMvDeltaPct)})
                    </div>
                  </div>

                  <div className="kpi-card">
                    <div className="kpi-label">
                      <span>模擬未實現淨損益</span>
                    </div>
                    <div className={`kpi-value ${pnlText(portfolioSim.simUnrealizedPnlTwd)}`}>
                      {formatSignedMoney(portfolioSim.simUnrealizedPnlTwd, 'TWD', 0)}
                    </div>
                    <div
                      className={`kpi-sub font-semibold ${pnlText(
                        portfolioSim.unrealizedPnlDeltaTwd
                      )}`}
                    >
                      較目前變動 {formatSignedMoney(portfolioSim.unrealizedPnlDeltaTwd, 'TWD', 0)}
                    </div>
                  </div>

                  <div className="kpi-card">
                    <div className="kpi-label">
                      <span>模擬淨資產 (扣負債)</span>
                    </div>
                    <div className="kpi-value">
                      {formatMoney(portfolioSim.simNetAssetsTwd, 'TWD', 0)}
                    </div>
                    <div className="kpi-sub">
                      目前淨資產 {formatMoney(portfolioSim.currentNetAssetsTwd, 'TWD', 0)}
                    </div>
                  </div>

                  <div className="kpi-card">
                    <div className="kpi-label">
                      <span>
                        {portfolioSim.simMarginRatio !== null
                          ? '模擬融資維持率'
                          : '模擬累計報酬 (不含息)'}
                      </span>
                    </div>
                    {portfolioSim.simMarginRatio !== null ? (
                      <>
                        <div
                          className={`kpi-value ${
                            portfolioSim.simMarginRatio < 130
                              ? 'text-red-500'
                              : portfolioSim.simMarginRatio < 150
                                ? 'text-amber-500'
                                : 'text-emerald-500'
                          }`}
                        >
                          {portfolioSim.simMarginRatio.toFixed(2)}%
                        </div>
                        <div className="kpi-sub">
                          累計報酬 {formatPct(portfolioSim.simTotalReturnExclDivPct)}
                        </div>
                      </>
                    ) : (
                      <>
                        <div
                          className={`kpi-value ${pnlText(portfolioSim.simTotalReturnExclDivPct)}`}
                        >
                          {formatPct(portfolioSim.simTotalReturnExclDivPct)}
                        </div>
                        <div className="kpi-sub">
                          已實現+未實現{' '}
                          {formatSignedMoney(portfolioSim.simTotalPnlExclDivTwd, 'TWD', 0)}
                        </div>
                      </>
                    )}
                  </div>
                </div>

                {/* Holdings P&L Contribution Chart */}
                {portfolioChartData.length > 0 && (
                  <div className="card p-4 sm:p-5 space-y-3">
                    <div className="flex items-center justify-between gap-2">
                      <h3 className="text-sm font-bold">
                        各持股模擬未實現淨損益分佈（前 {portfolioChartData.length} 大）
                      </h3>
                      <span className="text-[11px] text-slate-400">TWD（含預估賣出費稅）</span>
                    </div>
                    <div className="h-56 w-full">
                      <ResponsiveContainer width="100%" height="100%">
                        <BarChart
                          data={portfolioChartData}
                          margin={{ top: 8, right: 8, left: 0, bottom: 0 }}
                        >
                          <CartesianGrid strokeDasharray="3 3" stroke={gridColor} vertical={false} />
                          <XAxis
                            dataKey="symbol"
                            tick={{ fill: axisColor, fontSize: 11 }}
                            axisLine={{ stroke: gridColor }}
                            tickLine={false}
                          />
                          <YAxis
                            tick={{ fill: axisColor, fontSize: 11 }}
                            axisLine={false}
                            tickLine={false}
                            width={58}
                            tickFormatter={(v: number) =>
                              Math.abs(v) >= 10000
                                ? `${(v / 10000).toFixed(1)}萬`
                                : v.toLocaleString('zh-TW')
                            }
                          />
                          <Tooltip
                            cursor={{
                              fill:
                                theme === 'dark'
                                  ? 'rgba(148,163,184,0.08)'
                                  : 'rgba(15,23,42,0.04)',
                            }}
                            content={({ active, payload }) => {
                              if (!active || !payload || !payload.length) return null
                              const d = payload[0].payload as (typeof portfolioChartData)[number]
                              return (
                                <div className="rounded-xl border border-slate-200 dark:border-slate-700 bg-white/95 dark:bg-slate-900/95 px-3 py-2 text-xs shadow-lg tabular-nums space-y-1">
                                  <div className="font-bold">
                                    {d.symbol} {d.name !== d.symbol ? d.name : ''}
                                  </div>
                                  <div className={`font-semibold ${pnlText(d.simPnlTwd)}`}>
                                    模擬未實現：{formatSignedMoney(d.simPnlTwd, 'TWD', 0)}
                                  </div>
                                  <div className={`text-[11px] ${pnlText(d.deltaTwd)}`}>
                                    較目前變動：{formatSignedMoney(d.deltaTwd, 'TWD', 0)}
                                  </div>
                                </div>
                              )
                            }}
                          />
                          <ReferenceLine y={0} stroke={zeroLineColor} strokeWidth={1.2} />
                          <Bar dataKey="simPnlTwd" radius={[4, 4, 0, 0]}>
                            {portfolioChartData.map((entry) => (
                              <Cell
                                key={entry.symbol}
                                fill={entry.simPnlTwd >= 0 ? upColorHex : downColorHex}
                              />
                            ))}
                          </Bar>
                        </BarChart>
                      </ResponsiveContainer>
                    </div>
                  </div>
                )}

                {/* Desktop Holdings Simulation Table */}
                <div className="hidden lg:block card overflow-x-auto">
                  <table className="w-full text-sm">
                    <thead className="bg-slate-50 dark:bg-slate-800/80 text-xs text-slate-500 dark:text-slate-400 border-b border-slate-200 dark:border-slate-800">
                      <tr>
                        <th className="px-4 py-3 text-left font-medium">標的</th>
                        <th className="px-4 py-3 text-right font-medium">股數</th>
                        <th className="px-4 py-3 text-right font-medium">現價 → 模擬目標價</th>
                        <th className="px-4 py-3 text-right font-medium">模擬市值 (TWD)</th>
                        <th className="px-4 py-3 text-right font-medium">模擬未實現損益</th>
                        <th className="px-4 py-3 text-right font-medium">較目前損益變動</th>
                        <th className="px-4 py-3 text-right font-medium">單筆試算</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-200/80 dark:divide-slate-800 tabular-nums">
                      {filteredPortfolioRows.map((row) => {
                        const h = row.holding
                        return (
                          <tr
                            key={row.key}
                            className="hover:bg-slate-50 dark:hover:bg-slate-800/40 transition"
                          >
                            <td className="px-4 py-3">
                              <div className="flex items-center gap-2">
                                <span className="font-bold">{h.symbol}</span>
                                <span className="text-xs text-slate-500 truncate max-w-[120px]">
                                  {h.name !== h.symbol ? h.name : ''}
                                </span>
                              </div>
                              <div className="mt-0.5 flex items-center gap-1.5 text-[10px]">
                                <span className="rounded bg-slate-100 dark:bg-slate-800 px-1.5 py-0.5 font-semibold text-slate-600 dark:text-slate-300">
                                  {h.market}
                                </span>
                                {h.position_type === 'MARGIN' && (
                                  <span className="rounded bg-amber-500/15 px-1.5 py-0.5 font-semibold text-amber-600 dark:text-amber-400">
                                    融資
                                  </span>
                                )}
                              </div>
                            </td>
                            <td className="px-4 py-3 text-right font-medium">
                              {formatNumber(h.quantity, h.market === 'US' ? 4 : 0)}
                            </td>
                            <td className="px-4 py-3 text-right">
                              {portfolioMode === 'custom' ? (
                                <div className="inline-flex items-center gap-1.5 justify-end">
                                  <span className="text-xs text-slate-400">
                                    {formatMoney(h.current_price, h.currency, 2, true)} →
                                  </span>
                                  <input
                                    type="number"
                                    min="0"
                                    step="any"
                                    value={
                                      customTargetPrices[row.key] ??
                                      Number(h.current_price.toFixed(2))
                                    }
                                    onChange={(e) => {
                                      const val = parsePositiveFloat(e.target.value, 0)
                                      setCustomTargetPrices((prev) => ({
                                        ...prev,
                                        [row.key]: val,
                                      }))
                                    }}
                                    className="w-24 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-2 py-1 text-right text-xs font-bold tabular-nums"
                                  />
                                  <span
                                    className={`text-[11px] font-semibold w-14 text-right ${pnlText(
                                      row.shockPct
                                    )}`}
                                  >
                                    {formatPct(row.shockPct)}
                                  </span>
                                </div>
                              ) : (
                                <div>
                                  <span className="text-slate-400 text-xs">
                                    {formatMoney(h.current_price, h.currency, 2, true)} →{' '}
                                  </span>
                                  <span className="font-bold">
                                    {formatMoney(row.simPrice, h.currency, 2, true)}
                                  </span>
                                  <div className={`text-[11px] font-semibold ${pnlText(row.shockPct)}`}>
                                    {formatPct(row.shockPct)}
                                  </div>
                                </div>
                              )}
                            </td>
                            <td className="px-4 py-3 text-right font-medium">
                              {formatMoney(row.simMvTwd, 'TWD', 0)}
                            </td>
                            <td className="px-4 py-3 text-right">
                              <div className={`font-bold ${pnlText(row.simUnrealizedPnlTwd)}`}>
                                {formatSignedMoney(row.simUnrealizedPnlTwd, 'TWD', 0)}
                              </div>
                              <div className={`text-[11px] ${pnlText(row.simReturnPct)}`}>
                                {formatPct(row.simReturnPct)}
                              </div>
                            </td>
                            <td
                              className={`px-4 py-3 text-right font-bold ${pnlText(
                                row.pnlDeltaTwd
                              )}`}
                            >
                              {formatSignedMoney(row.pnlDeltaTwd, 'TWD', 0)}
                            </td>
                            <td className="px-4 py-3 text-right">
                              <button
                                type="button"
                                onClick={() => {
                                  loadHoldingIntoTrade(h, row.simPrice)
                                  setActiveTab('trade')
                                }}
                                className="inline-flex items-center gap-1 rounded-lg border border-slate-200 dark:border-slate-700 px-2.5 py-1 text-xs font-medium text-blue-600 dark:text-blue-400 hover:bg-blue-500/10 transition"
                              >
                                細算
                                <ArrowRight className="h-3 w-3" />
                              </button>
                            </td>
                          </tr>
                        )
                      })}
                    </tbody>
                  </table>
                </div>

                {/* Mobile & Tablet Cards */}
                <div className="lg:hidden space-y-2.5">
                  {filteredPortfolioRows.map((row) => {
                    const h = row.holding
                    return (
                      <div key={row.key} className="card p-3.5 space-y-2.5 tabular-nums">
                        <div className="flex items-start justify-between gap-2">
                          <div>
                            <div className="flex items-center gap-1.5">
                              <span className="font-bold text-sm">{h.symbol}</span>
                              <span className="text-xs text-slate-500 truncate max-w-[140px]">
                                {h.name !== h.symbol ? h.name : ''}
                              </span>
                            </div>
                            <div className="text-[11px] text-slate-400 mt-0.5">
                              {formatNumber(h.quantity, h.market === 'US' ? 4 : 0)} 股 · 現價{' '}
                              {formatMoney(h.current_price, h.currency, 2, true)}
                            </div>
                          </div>
                          <button
                            type="button"
                            onClick={() => {
                              loadHoldingIntoTrade(h, row.simPrice)
                              setActiveTab('trade')
                            }}
                            className="rounded-lg border border-slate-200 dark:border-slate-700 px-2 py-1 text-[11px] font-semibold text-blue-600 dark:text-blue-400"
                          >
                            單筆細算
                          </button>
                        </div>

                        {portfolioMode === 'custom' && (
                          <div className="flex items-center justify-between gap-2 rounded-lg bg-slate-50 dark:bg-slate-900/60 px-2.5 py-2">
                            <span className="text-xs text-slate-500">目標價 ({h.currency})</span>
                            <div className="flex items-center gap-2">
                              <input
                                type="number"
                                min="0"
                                step="any"
                                value={
                                  customTargetPrices[row.key] ?? Number(h.current_price.toFixed(2))
                                }
                                onChange={(e) => {
                                  const val = parsePositiveFloat(e.target.value, 0)
                                  setCustomTargetPrices((prev) => ({
                                    ...prev,
                                    [row.key]: val,
                                  }))
                                }}
                                className="w-24 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-2 py-1 text-right text-xs font-bold"
                              />
                              <span className={`text-xs font-semibold ${pnlText(row.shockPct)}`}>
                                {formatPct(row.shockPct)}
                              </span>
                            </div>
                          </div>
                        )}

                        <div className="grid grid-cols-3 gap-2 pt-1 border-t border-slate-200/70 dark:border-slate-800 text-xs">
                          <div>
                            <div className="text-[10px] text-slate-400">模擬價</div>
                            <div className="font-semibold">
                              {formatMoney(row.simPrice, h.currency, 2, true)}
                            </div>
                          </div>
                          <div>
                            <div className="text-[10px] text-slate-400">模擬未實現</div>
                            <div className={`font-bold ${pnlText(row.simUnrealizedPnlTwd)}`}>
                              {formatSignedMoney(row.simUnrealizedPnlTwd, 'TWD', 0)}
                            </div>
                          </div>
                          <div className="text-right">
                            <div className="text-[10px] text-slate-400">損益變動</div>
                            <div className={`font-bold ${pnlText(row.pnlDeltaTwd)}`}>
                              {formatSignedMoney(row.pnlDeltaTwd, 'TWD', 0)}
                            </div>
                          </div>
                        </div>
                      </div>
                    )
                  })}
                </div>
              </>
            )
          )}
        </div>
      )}

      {/* ===================================================================== */}
      {/* TAB 3: AVERAGING (DCA / 攤平) & PARTIAL SELL (減碼鎖利)               */}
      {/* ===================================================================== */}
      {activeTab === 'averaging' && (
        <div className="space-y-4 lg:space-y-5">
          {/* Top Bar: Sub-mode + Holding Quick Load */}
          <div className="card p-3.5 sm:p-4 flex flex-col md:flex-row md:items-center justify-between gap-3">
            <div className="seg self-start">
              <button
                type="button"
                onClick={() => setAvgSubMode('dca')}
                className={`seg-btn ${avgSubMode === 'dca' ? 'seg-btn-active' : ''}`}
              >
                加碼攤平試算 (DCA)
              </button>
              <button
                type="button"
                onClick={() => setAvgSubMode('partial_sell')}
                className={`seg-btn ${avgSubMode === 'partial_sell' ? 'seg-btn-active' : ''}`}
              >
                分批減碼 / 鎖利試算
              </button>
            </div>

            <div className="flex-1 md:max-w-md">
              <select
                value={avgHoldingKey}
                onChange={(e) => {
                  const key = e.target.value
                  if (!key) {
                    setAvgHoldingKey('')
                    return
                  }
                  const found = holdings.find((h) => holdingRowKey(h) === key)
                  if (found) loadHoldingIntoAveraging(found)
                }}
                className="w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 px-3 py-2 text-xs sm:text-sm"
              >
                <option className="bg-white dark:bg-slate-900" value="">
                  — 一鍵帶入目前持股，或下方手動輸入 —
                </option>
                {holdings.map((h) => {
                  const key = holdingRowKey(h)
                  return (
                    <option className="bg-white dark:bg-slate-900" key={key} value={key}>
                      {h.symbol} {h.name !== h.symbol ? h.name : ''} · 持有{' '}
                      {formatNumber(h.quantity, h.market === 'US' ? 2 : 0)} 股 · 均價{' '}
                      {formatMoney(
                        h.market === 'US' ? h.avg_cost_orig : h.avg_cost_twd,
                        h.currency,
                        2,
                        true
                      )}{' '}
                      / 現價 {formatMoney(h.current_price, h.currency, 2, true)}
                    </option>
                  )
                })}
              </select>
            </div>
          </div>

          <div className="grid grid-cols-1 xl:grid-cols-12 gap-4 lg:gap-5 items-start">
            {/* Left Inputs */}
            <div className="xl:col-span-5 card p-4 sm:p-5 space-y-4">
              <div className="flex items-center justify-between gap-2">
                <h2 className="section-title">
                  {avgSubMode === 'dca' ? '現有持倉與加碼條件' : '現有持倉與減碼條件'}
                </h2>
                <div className="seg">
                  <button
                    type="button"
                    onClick={() => setAvgMarket('TW')}
                    className={`seg-btn ${avgMarket === 'TW' ? 'seg-btn-active' : ''}`}
                  >
                    台股
                  </button>
                  <button
                    type="button"
                    onClick={() => setAvgMarket('US')}
                    className={`seg-btn ${avgMarket === 'US' ? 'seg-btn-active' : ''}`}
                  >
                    美股
                  </button>
                </div>
              </div>

              {avgMarket === 'TW' && (
                <div className="flex items-center gap-3 text-xs">
                  <span className="text-slate-500">稅率別：</span>
                  <label className="inline-flex items-center gap-1.5 cursor-pointer">
                    <input
                      type="radio"
                      checked={!avgIsEtf}
                      onChange={() => setAvgIsEtf(false)}
                    />
                    <span>一般股票 (0.3%)</span>
                  </label>
                  <label className="inline-flex items-center gap-1.5 cursor-pointer">
                    <input type="radio" checked={avgIsEtf} onChange={() => setAvgIsEtf(true)} />
                    <span>ETF (0.1%)</span>
                  </label>
                </div>
              )}

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-medium text-slate-500 dark:text-slate-400 mb-1">
                    原持有股數
                  </label>
                  <input
                    type="number"
                    min="0"
                    step="any"
                    value={avgExistingQtyStr}
                    onChange={(e) => setAvgExistingQtyStr(e.target.value)}
                    className="w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 px-3 py-2 text-sm font-semibold tabular-nums"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-500 dark:text-slate-400 mb-1">
                    原平均成本 ({avgCurrency})
                  </label>
                  <input
                    type="number"
                    min="0"
                    step="any"
                    value={avgExistingPriceStr}
                    onChange={(e) => setAvgExistingPriceStr(e.target.value)}
                    className="w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 px-3 py-2 text-sm font-semibold tabular-nums"
                  />
                </div>
              </div>

              {avgSubMode === 'dca' ? (
                <>
                  <div className="rounded-xl border border-slate-200/80 dark:border-slate-700/70 bg-slate-50/70 dark:bg-slate-900/40 p-3 space-y-3">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-semibold">加碼參數</span>
                      <div className="seg">
                        <button
                          type="button"
                          onClick={() => setAvgAddInputMode('qty')}
                          className={`seg-btn ${avgAddInputMode === 'qty' ? 'seg-btn-active' : ''}`}
                        >
                          輸入股數
                        </button>
                        <button
                          type="button"
                          onClick={() => setAvgAddInputMode('budget')}
                          className={`seg-btn ${
                            avgAddInputMode === 'budget' ? 'seg-btn-active' : ''
                          }`}
                        >
                          輸入預算金額
                        </button>
                      </div>
                    </div>

                    <div className="grid grid-cols-2 gap-3">
                      <div>
                        <label className="block text-xs text-slate-500 mb-1">
                          預計加碼價 ({avgCurrency})
                        </label>
                        <input
                          type="number"
                          min="0"
                          step="any"
                          value={avgActionPriceStr}
                          onChange={(e) => setAvgActionPriceStr(e.target.value)}
                          className="w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2 text-sm font-semibold tabular-nums"
                        />
                      </div>

                      {avgAddInputMode === 'qty' ? (
                        <div>
                          <label className="block text-xs text-slate-500 mb-1">預計加碼股數</label>
                          <input
                            type="number"
                            min="0"
                            step="any"
                            value={avgAddQtyStr}
                            onChange={(e) => setAvgAddQtyStr(e.target.value)}
                            className="w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2 text-sm font-semibold tabular-nums"
                          />
                        </div>
                      ) : (
                        <div>
                          <label className="block text-xs text-slate-500 mb-1">
                            預計加碼預算 ({avgCurrency})
                          </label>
                          <input
                            type="number"
                            min="0"
                            step="any"
                            value={avgAddBudgetStr}
                            onChange={(e) => setAvgAddBudgetStr(e.target.value)}
                            className="w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2 text-sm font-semibold tabular-nums"
                          />
                        </div>
                      )}
                    </div>

                    {avgAddInputMode === 'budget' && (
                      <div className="text-[11px] text-slate-500 tabular-nums">
                        約可買進 <strong>{formatNumber(effectiveAddQty, avgMarket === 'US' ? 4 : 0)}</strong> 股
                      </div>
                    )}
                  </div>

                  {/* Reverse Target Average Price Solver */}
                  <div className="rounded-xl border border-blue-500/25 bg-blue-500/5 p-3 space-y-2">
                    <label className="block text-xs font-semibold text-blue-700 dark:text-blue-300">
                      反推試算：想把均價攤到多少？ ({avgCurrency}，選填)
                    </label>
                    <input
                      type="number"
                      min="0"
                      step="any"
                      value={avgDesiredTargetStr}
                      onChange={(e) => setAvgDesiredTargetStr(e.target.value)}
                      placeholder="例如輸入 108，自動算出需補買幾股"
                      className="w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2 text-sm font-semibold tabular-nums"
                    />
                    {avgDesiredTargetStr.trim() !== '' && (
                      <div className="text-xs">
                        {averagingResult.reversePossible && averagingResult.reverseNeededQty !== null ? (
                          <div className="flex items-center justify-between gap-2 pt-1">
                            <div className="space-y-0.5 tabular-nums">
                              <div>
                                需加碼{' '}
                                <strong className="text-blue-700 dark:text-blue-300">
                                  {formatNumber(
                                    averagingResult.reverseNeededQty,
                                    avgMarket === 'US' ? 4 : 0
                                  )}{' '}
                                  股
                                </strong>
                                {avgMarket === 'TW' && (
                                  <span className="text-slate-500">
                                    （約 {(averagingResult.reverseNeededQty / 1000).toFixed(2)} 張）
                                  </span>
                                )}
                              </div>
                              <div className="text-[11px] text-slate-500">
                                需準備資金（含買進手續費）：
                                {formatMoney(
                                  averagingResult.reverseNeededCashOrig ?? 0,
                                  avgCurrency,
                                  avgMarket === 'US' ? 2 : 0
                                )}
                              </div>
                            </div>
                            <button
                              type="button"
                              onClick={() => {
                                setAvgAddInputMode('qty')
                                setAvgAddQtyStr(String(averagingResult.reverseNeededQty))
                              }}
                              className="rounded-lg bg-blue-600 hover:bg-blue-700 px-2.5 py-1.5 text-xs font-semibold text-white shrink-0"
                            >
                              套用股數
                            </button>
                          </div>
                        ) : (
                          <div className="text-amber-600 dark:text-amber-400">
                            {averagingResult.reverseReason}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                </>
              ) : (
                <div className="rounded-xl border border-slate-200/80 dark:border-slate-700/70 bg-slate-50/70 dark:bg-slate-900/40 p-3 space-y-3">
                  <div className="grid grid-cols-2 gap-3">
                    <div>
                      <label className="block text-xs text-slate-500 mb-1">
                        預計賣出價 ({avgCurrency})
                      </label>
                      <input
                        type="number"
                        min="0"
                        step="any"
                        value={avgActionPriceStr}
                        onChange={(e) => setAvgActionPriceStr(e.target.value)}
                        className="w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2 text-sm font-semibold tabular-nums"
                      />
                    </div>
                    <div>
                      <label className="block text-xs text-slate-500 mb-1">預計賣出股數</label>
                      <input
                        type="number"
                        min="0"
                        step="any"
                        value={partialSellQtyStr}
                        onChange={(e) => setPartialSellQtyStr(e.target.value)}
                        className="w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2 text-sm font-semibold tabular-nums"
                      />
                    </div>
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {[
                      { label: '賣 25%', ratio: 0.25 },
                      { label: '賣 1/3', ratio: 1 / 3 },
                      { label: '賣 50%', ratio: 0.5 },
                      { label: '賣 75%', ratio: 0.75 },
                      { label: '全部出清', ratio: 1 },
                    ].map((opt) => (
                      <button
                        key={opt.label}
                        type="button"
                        onClick={() => {
                          const base = parsePositiveFloat(avgExistingQtyStr, 0)
                          const q =
                            avgMarket === 'TW'
                              ? Math.round(base * opt.ratio)
                              : Number((base * opt.ratio).toFixed(4))
                          setPartialSellQtyStr(String(q))
                        }}
                        className="rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 px-2.5 py-1 text-[11px] font-semibold text-slate-700 dark:text-slate-200 hover:border-blue-500"
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {avgMarket === 'US' && (
                <div>
                  <label className="block text-xs text-slate-500 mb-1">換算匯率 (USD/TWD)</label>
                  <input
                    type="number"
                    min="1"
                    step="0.05"
                    value={avgFxStr}
                    onChange={(e) => setAvgFxStr(e.target.value)}
                    className="w-36 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 px-3 py-1.5 text-sm font-semibold tabular-nums"
                  />
                </div>
              )}

              <div className="text-[11px] text-slate-400 pt-1 border-t border-slate-200/70 dark:border-slate-800">
                套用費率：{avgAccount?.name || '系統預設'}（
                {avgMarket === 'TW'
                  ? `${(avgFeeConfig.twFeeDiscount * 10).toFixed(1)}折 · 稅 ${(
                      (avgIsEtf ? avgFeeConfig.twEtfTaxRate : avgFeeConfig.twTaxRate) * 100
                    ).toFixed(1)}%`
                  : avgFeeConfig.usFeeFree
                    ? '美股免手續費'
                    : `美股 ${(avgFeeConfig.usFeeRate * 100).toFixed(2)}% / 低消 $${avgFeeConfig.usMinFee}`}
                ）
              </div>
            </div>

            {/* Right Outputs */}
            <div className="xl:col-span-7 space-y-4">
              {avgSubMode === 'dca' ? (
                <>
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                    <div className="kpi-card">
                      <div className="kpi-label">
                        <span>加碼後新均價</span>
                      </div>
                      <div className="kpi-value text-blue-600 dark:text-blue-400">
                        {formatMoney(averagingResult.newAvgPrice, avgCurrency, 2, true)}
                      </div>
                      <div className="kpi-sub">
                        較原均價 {averagingResult.avgPriceDelta >= 0 ? '+' : ''}
                        {averagingResult.avgPriceDelta.toFixed(2)} (
                        {formatPct(averagingResult.avgPriceChangePct)})
                      </div>
                    </div>

                    <div className="kpi-card">
                      <div className="kpi-label">
                        <span>新損益兩平賣價</span>
                      </div>
                      <div className="kpi-value">
                        {formatMoney(averagingResult.breakevenSellPrice, avgCurrency, 2, true)}
                      </div>
                      <div className="kpi-sub">
                        從加碼價起算需漲 {formatPct(averagingResult.neededGainFromAddPricePct)}
                      </div>
                    </div>

                    <div className="kpi-card">
                      <div className="kpi-label">
                        <span>本次加碼需投入資金</span>
                      </div>
                      <div className="kpi-value">
                        {formatMoney(
                          averagingResult.addTotalCashOrig,
                          avgCurrency,
                          avgMarket === 'US' ? 2 : 0
                        )}
                      </div>
                      <div className="kpi-sub">
                        含手續費{' '}
                        {formatMoney(
                          averagingResult.addBuyFeeOrig,
                          avgCurrency,
                          avgMarket === 'US' ? 2 : 0
                        )}
                        {avgMarket === 'US'
                          ? ` · 約 ${formatMoney(averagingResult.addTotalCashTwd, 'TWD', 0)}`
                          : ''}
                      </div>
                    </div>
                  </div>

                  <div className="card p-4 sm:p-5 space-y-3 text-xs sm:text-sm tabular-nums">
                    <h3 className="text-sm font-bold">加碼前後持倉對比</h3>
                    <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                      <div className="rounded-xl bg-slate-50 dark:bg-slate-900/60 p-3">
                        <div className="text-[11px] text-slate-400">新總持股數</div>
                        <div className="font-bold text-base mt-0.5">
                          {formatNumber(averagingResult.newTotalQty, avgMarket === 'US' ? 4 : 0)} 股
                        </div>
                      </div>
                      <div className="rounded-xl bg-slate-50 dark:bg-slate-900/60 p-3">
                        <div className="text-[11px] text-slate-400">含買進費單位成本</div>
                        <div className="font-bold text-base mt-0.5">
                          {formatMoney(averagingResult.newAvgCostInclFee, avgCurrency, 2, true)}
                        </div>
                      </div>
                      <div className="rounded-xl bg-slate-50 dark:bg-slate-900/60 p-3">
                        <div className="text-[11px] text-slate-400">原持倉市值成本</div>
                        <div className="font-bold text-base mt-0.5">
                          {formatMoney(
                            averagingResult.existingCostOrig,
                            avgCurrency,
                            avgMarket === 'US' ? 2 : 0
                          )}
                        </div>
                      </div>
                      <div className="rounded-xl bg-slate-50 dark:bg-slate-900/60 p-3">
                        <div className="text-[11px] text-slate-400">加碼後總投入</div>
                        <div className="font-bold text-base mt-0.5">
                          {formatMoney(
                            averagingResult.existingCostOrig + averagingResult.addTotalCashOrig,
                            avgCurrency,
                            avgMarket === 'US' ? 2 : 0
                          )}
                        </div>
                      </div>
                    </div>
                  </div>
                </>
              ) : (
                <>
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                    <div className="kpi-card">
                      <div className="kpi-label">
                        <span>本次已實現淨損益</span>
                        <span
                          className={`rounded-full px-2 py-0.5 text-[10px] font-bold ${pnlBadge(
                            partialSellResult.realizedPnlTwd
                          )}`}
                        >
                          {formatPct(partialSellResult.realizedRoiPct)}
                        </span>
                      </div>
                      <div className={`kpi-value ${pnlText(partialSellResult.realizedPnlTwd)}`}>
                        {formatSignedMoney(partialSellResult.realizedPnlTwd, 'TWD', 0)}
                      </div>
                      <div className="kpi-sub">
                        {avgMarket === 'US'
                          ? `原幣 ${formatSignedMoney(partialSellResult.realizedPnlOrig, 'USD', 2)}`
                          : `費稅合計 ${formatMoney(
                              partialSellResult.sellFeeOrig + partialSellResult.sellTaxOrig,
                              'TWD',
                              0
                            )}`}
                      </div>
                    </div>

                    <div className="kpi-card">
                      <div className="kpi-label">
                        <span>本次實拿現金（淨入帳）</span>
                      </div>
                      <div className="kpi-value">
                        {formatMoney(
                          partialSellResult.sellNetProceedsOrig,
                          avgCurrency,
                          avgMarket === 'US' ? 2 : 0
                        )}
                      </div>
                      <div className="kpi-sub">
                        {avgMarket === 'US'
                          ? `折合 ${formatMoney(partialSellResult.sellNetProceedsTwd, 'TWD', 0)}`
                          : `已收回原始本金 ${partialSellResult.costRecoveryPct.toFixed(1)}%`}
                      </div>
                    </div>

                    <div className="kpi-card">
                      <div className="kpi-label">
                        <span>剩餘股數實質單位成本</span>
                        {partialSellResult.effectiveRemainingUnitCost !== null &&
                          partialSellResult.effectiveRemainingUnitCost <= 0 && (
                            <span className="rounded-full bg-emerald-500/15 px-2 py-0.5 text-[10px] font-bold text-emerald-600 dark:text-emerald-400">
                              零成本!
                            </span>
                          )}
                      </div>
                      <div className="kpi-value">
                        {partialSellResult.effectiveRemainingUnitCost === null
                          ? '已全部出清'
                          : partialSellResult.effectiveRemainingUnitCost < 0
                            ? `-${formatMoney(
                                Math.abs(partialSellResult.effectiveRemainingUnitCost),
                                avgCurrency,
                                2,
                                true
                              )}`
                            : formatMoney(
                                partialSellResult.effectiveRemainingUnitCost,
                                avgCurrency,
                                2,
                                true
                              )}
                      </div>
                      <div className="kpi-sub">
                        剩餘{' '}
                        {formatNumber(
                          partialSellResult.remainingQty,
                          avgMarket === 'US' ? 4 : 0
                        )}{' '}
                        股
                        {partialSellResult.effectiveRemainingUnitCost !== null &&
                        partialSellResult.effectiveRemainingUnitCost <= 0
                          ? ' · 已全額收回本金'
                          : '（已計入本次實現損益）'}
                      </div>
                    </div>
                  </div>

                  {/* Cost Recovery Progress & Ledger */}
                  <div className="card p-4 sm:p-5 space-y-4 tabular-nums">
                    <div className="space-y-1.5">
                      <div className="flex items-center justify-between text-xs">
                        <span className="font-semibold text-slate-700 dark:text-slate-200">
                          原始投入本金回收進度
                        </span>
                        <span className="font-bold text-blue-600 dark:text-blue-400">
                          {partialSellResult.costRecoveryPct.toFixed(1)}%
                        </span>
                      </div>
                      <div className="h-2.5 w-full rounded-full bg-slate-100 dark:bg-slate-800 overflow-hidden">
                        <div
                          className={`h-full rounded-full transition-all duration-300 ${
                            partialSellResult.costRecoveryPct >= 100
                              ? 'bg-emerald-500'
                              : 'bg-blue-600'
                          }`}
                          style={{
                            width: `${Math.min(100, Math.max(0, partialSellResult.costRecoveryPct))}%`,
                          }}
                        />
                      </div>
                    </div>

                    <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs">
                      <div className="rounded-xl bg-slate-50 dark:bg-slate-900/60 p-3">
                        <div className="text-[11px] text-slate-400">賣出成交額</div>
                        <div className="font-bold mt-0.5">
                          {formatMoney(
                            partialSellResult.sellNotionalOrig,
                            avgCurrency,
                            avgMarket === 'US' ? 2 : 0
                          )}
                        </div>
                      </div>
                      <div className="rounded-xl bg-slate-50 dark:bg-slate-900/60 p-3">
                        <div className="text-[11px] text-slate-400">賣出手續費 / 稅</div>
                        <div className="font-bold mt-0.5">
                          {formatMoney(
                            partialSellResult.sellFeeOrig,
                            avgCurrency,
                            avgMarket === 'US' ? 2 : 0
                          )}{' '}
                          /{' '}
                          {formatMoney(
                            partialSellResult.sellTaxOrig,
                            avgCurrency,
                            avgMarket === 'US' ? 2 : 0
                          )}
                        </div>
                      </div>
                      <div className="rounded-xl bg-slate-50 dark:bg-slate-900/60 p-3">
                        <div className="text-[11px] text-slate-400">賣出部位帳面成本</div>
                        <div className="font-bold mt-0.5">
                          {formatMoney(
                            partialSellResult.soldCostBasisOrig,
                            avgCurrency,
                            avgMarket === 'US' ? 2 : 0
                          )}
                        </div>
                      </div>
                      <div className="rounded-xl bg-slate-50 dark:bg-slate-900/60 p-3">
                        <div className="text-[11px] text-slate-400">剩餘部位帳面成本</div>
                        <div className="font-bold mt-0.5">
                          {formatMoney(
                            partialSellResult.remainingBookCostOrig,
                            avgCurrency,
                            avgMarket === 'US' ? 2 : 0
                          )}
                        </div>
                      </div>
                    </div>
                  </div>
                </>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
