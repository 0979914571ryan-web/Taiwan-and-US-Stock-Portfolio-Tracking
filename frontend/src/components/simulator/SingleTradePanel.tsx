import React, { useEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowRight,
  ChevronDown,
  ChevronUp,
  HelpCircle,
  Loader2,
  RotateCcw,
  Search,
  SlidersHorizontal,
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
import { api } from '../../api/client'
import { usePreferences } from '../../context/PreferencesContext'
import { useTheme } from '../../context/ThemeContext'
import type { Account, HoldingItem, PaperHoldingRead, StockSearchItem } from '../../types/api'
import { formatMoney, formatNumber, formatPct, formatSignedMoney } from '../../utils/format'
import {
  type FeeConfig,
  buildFeeConfigFromAccount,
  buildPriceLadder,
  holdingRowKey,
  inferIsTwEtf,
  simulateSingleTrade,
  solveSellPriceForTargetPnlTwd,
} from '../../utils/pnlSimulator'

export interface SingleTradePreset {
  source: 'real' | 'paper'
  holding?: HoldingItem
  paperHolding?: PaperHoldingRead
  overrideSellPrice?: number
  nonce: number
}

interface SingleTradePanelProps {
  accounts: Account[]
  accountsById: Map<number, Account>
  defaultAccount: Account | null | undefined
  holdings: HoldingItem[]
  liveFx: number
  incomingPreset: SingleTradePreset | null
}

const SELL_PCT_PRESETS = [-15, -10, -5, 0, 5, 10, 20, 30]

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

export const SingleTradePanel: React.FC<SingleTradePanelProps> = ({
  accounts,
  accountsById,
  defaultAccount,
  holdings,
  liveFx,
  incomingPreset,
}) => {
  const { theme } = useTheme()
  const { pnlText, upColorHex, downColorHex } = usePreferences()

  // Core Form State
  const [selectedHoldingKey, setSelectedHoldingKey] = useState<string>('')
  const [tradeSymbol, setTradeSymbol] = useState<string>('')
  const [tradeName, setTradeName] = useState<string>('')
  const [market, setMarket] = useState<'TW' | 'US'>('TW')
  const [positionType, setPositionType] = useState<'CASH' | 'MARGIN'>('CASH')
  const [isEtf, setIsEtf] = useState<boolean>(false)
  const [isDayTrade, setIsDayTrade] = useState<boolean>(false)
  const [selectedAccountId, setSelectedAccountId] = useState<string>('default')
  const [includeBuyFee, setIncludeBuyFee] = useState<boolean>(true)
  const [feeOverrides, setFeeOverrides] = useState<Partial<FeeConfig>>({})

  const [quantityStr, setQuantityStr] = useState<string>('1000')
  const [buyPriceStr, setBuyPriceStr] = useState<string>('100')
  const [sellPriceStr, setSellPriceStr] = useState<string>('110')
  const [buyFxStr, setBuyFxStr] = useState<string>(() => liveFx.toFixed(2))
  const [sellFxStr, setSellFxStr] = useState<string>(() => liveFx.toFixed(2))
  const [marginLoanRatioStr, setMarginLoanRatioStr] = useState<string>('60')
  const [customMarginLoanStr, setCustomMarginLoanStr] = useState<string>('')
  const [marginAnnualRateStr, setMarginAnnualRateStr] = useState<string>('6.25')
  const [holdingDaysStr, setHoldingDaysStr] = useState<string>('30')

  // Progressive Disclosure Toggles
  const [showAdvanced, setShowAdvanced] = useState<boolean>(false)
  const [showCostDetails, setShowCostDetails] = useState<boolean>(true)
  const [showLadderTable, setShowLadderTable] = useState<boolean>(false)

  // Reverse Target Solver State
  const [targetType, setTargetType] = useState<'pct' | 'amount'>('pct')
  const [targetValueStr, setTargetValueStr] = useState<string>('15')

  // Stock Search State
  const [stockSearchQuery, setStockSearchQuery] = useState<string>('')
  const [searchResults, setSearchResults] = useState<StockSearchItem[]>([])
  const [searchOpen, setSearchOpen] = useState<boolean>(false)
  const [searchLoading, setSearchLoading] = useState<boolean>(false)
  const [quoteLoading, setQuoteLoading] = useState<boolean>(false)
  const [quoteNotice, setQuoteNotice] = useState<string | null>(null)
  const searchBoxRef = useRef<HTMLDivElement | null>(null)
  const fxInitRef = useRef(false)

  useEffect(() => {
    if (!fxInitRef.current && liveFx > 0) {
      fxInitRef.current = true
      setBuyFxStr(liveFx.toFixed(2))
      setSellFxStr(liveFx.toFixed(2))
    }
  }, [liveFx])

  useEffect(() => {
    if (defaultAccount?.default_margin_rate && !selectedHoldingKey) {
      setMarginAnnualRateStr((defaultAccount.default_margin_rate * 100).toFixed(2))
    }
  }, [defaultAccount?.default_margin_rate, selectedHoldingKey])

  useEffect(() => {
    const onDocClick = (e: MouseEvent) => {
      if (searchBoxRef.current && !searchBoxRef.current.contains(e.target as Node)) {
        setSearchOpen(false)
      }
    }
    document.addEventListener('mousedown', onDocClick)
    return () => document.removeEventListener('mousedown', onDocClick)
  }, [])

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
    setSelectedHoldingKey(holdingRowKey(h))
    setTradeSymbol(h.symbol)
    setTradeName(h.name !== h.symbol ? h.name : '')
    setMarket(h.market)
    const isMargin = h.market === 'TW' && h.position_type === 'MARGIN'
    setPositionType(isMargin ? 'MARGIN' : 'CASH')
    setIsEtf(inferIsTwEtf(h.symbol, h.market))
    setIsDayTrade(false)
    setSelectedAccountId(String(h.account_id))
    setFeeOverrides({})
    setIncludeBuyFee(true)
    setQuantityStr(String(Number(h.quantity.toFixed(h.market === 'US' ? 4 : 0))))
    const unitCost = h.market === 'US' ? h.avg_cost_orig : h.avg_cost_twd
    setBuyPriceStr(formatPriceInput(unitCost, h.market))
    setSellPriceStr(formatPriceInput(overrideSellPrice ?? h.current_price, h.market))

    if (h.market === 'US') {
      const impliedBuyFx = h.avg_cost_orig > 1e-8 ? h.avg_cost_twd / h.avg_cost_orig : liveFx
      setBuyFxStr((impliedBuyFx > 0 ? impliedBuyFx : liveFx).toFixed(2))
      setSellFxStr(liveFx.toFixed(2))
    }

    if (isMargin) {
      setShowAdvanced(true)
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
    setQuoteNotice(`已帶入您的持股：${h.symbol}${h.name !== h.symbol ? ` ${h.name}` : ''}`)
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
    setQuoteNotice(`已從模擬交易帶入：${h.symbol}${h.name !== h.symbol ? ` ${h.name}` : ''}`)
  }

  // React to incoming preset from other tabs
  useEffect(() => {
    if (!incomingPreset) return
    if (incomingPreset.source === 'real' && incomingPreset.holding) {
      loadHoldingIntoTrade(incomingPreset.holding, incomingPreset.overrideSellPrice)
    } else if (incomingPreset.source === 'paper' && incomingPreset.paperHolding) {
      loadPaperHoldingIntoTrade(incomingPreset.paperHolding)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [incomingPreset?.nonce])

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
        `已帶入 ${q.symbol} ${q.name} 即時市價 ${formatMoney(q.price, q.currency, 2, true)}（預設試算 +10% 賣出）`
      )
    } catch (err) {
      setQuoteNotice(err instanceof Error ? err.message : '查無即時市價，請手動輸入價格')
    } finally {
      setQuoteLoading(false)
    }
  }

  const resetAll = () => {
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
    return { solvedPrice, pctVsBuy, targetPnlTwd }
  }, [targetType, targetValueStr, singleTradeInput, tradeResult.capitalBaseTwd, market])

  const sliderBounds = useMemo(() => {
    const bp = singleTradeInput.buyPrice > 0 ? singleTradeInput.buyPrice : 100
    const sp = singleTradeInput.sellPrice
    const min = Math.max(0, Math.min(bp * 0.5, sp * 0.9))
    const max = Math.max(bp * 1.6, sp * 1.1, min + 1)
    const step = market === 'US' ? 0.1 : bp >= 500 ? 1 : bp >= 50 ? 0.5 : 0.1
    return { min, max, step }
  }, [singleTradeInput.buyPrice, singleTradeInput.sellPrice, market])

  const tradeCurrency = market === 'US' ? 'USD' : 'TWD'
  const gridColor = theme === 'dark' ? '#1E293B' : '#E2E8F0'
  const axisColor = theme === 'dark' ? '#94A3B8' : '#64748B'
  const zeroLineColor = theme === 'dark' ? '#475569' : '#94A3B8'

  const priceChangePct =
    singleTradeInput.buyPrice > 0
      ? ((singleTradeInput.sellPrice - singleTradeInput.buyPrice) / singleTradeInput.buyPrice) * 100
      : 0

  const isProfit = tradeResult.netPnlTwd >= 0
  const qtyNum = singleTradeInput.quantity
  const lotsText =
    market === 'TW' && qtyNum > 0
      ? qtyNum % 1000 === 0
        ? `= ${qtyNum / 1000} 張`
        : qtyNum > 1000
          ? `= ${Math.floor(qtyNum / 1000)} 張又 ${qtyNum % 1000} 股`
          : '零股交易'
      : null

  return (
    <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-start">
      {/* LEFT: Step-by-step Beginner-Friendly Input Panel */}
      <div className="lg:col-span-5 space-y-4">
        <div className="card p-4 sm:p-5 space-y-4">
          <div className="flex items-center justify-between gap-2">
            <div>
              <h2 className="text-sm font-bold text-slate-900 dark:text-slate-100">
                填寫買賣條件
              </h2>
              <p className="text-[11px] text-slate-400">
                可點選現有持股或搜尋股票自動帶入現價，也能直接手填數字
              </p>
            </div>
            <button
              type="button"
              onClick={resetAll}
              className="inline-flex items-center gap-1 rounded-lg border border-slate-200 dark:border-slate-700 px-2.5 py-1 text-[11px] text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800"
            >
              <RotateCcw className="w-3 h-3" />
              重設
            </button>
          </div>

          {/* Step 1: Optional Stock Picker */}
          <div className="space-y-2">
            <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-700 dark:text-slate-200">
              <span className="w-5 h-5 rounded-full bg-blue-500/15 text-blue-600 dark:text-blue-400 flex items-center justify-center text-[11px] font-bold">
                1
              </span>
              選擇股票（選填，自動帶入現價與稅率）
            </div>

            {holdings.length > 0 && (
              <div className="flex flex-wrap gap-1.5 max-h-20 overflow-y-auto">
                {holdings.slice(0, 10).map((h) => {
                  const key = holdingRowKey(h)
                  const active = selectedHoldingKey === key
                  return (
                    <button
                      key={key}
                      type="button"
                      onClick={() => loadHoldingIntoTrade(h)}
                      className={`rounded-lg border px-2 py-1 text-[11px] font-medium transition ${
                        active
                          ? 'border-blue-500 bg-blue-500/15 text-blue-700 dark:text-blue-300 font-semibold'
                          : 'border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/60 text-slate-700 dark:text-slate-300 hover:border-blue-400'
                      }`}
                    >
                      {h.symbol} {h.name !== h.symbol ? h.name.slice(0, 4) : ''}
                    </button>
                  )
                })}
              </div>
            )}

            <div ref={searchBoxRef} className="relative">
              <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={stockSearchQuery}
                onFocus={() => setSearchOpen(true)}
                onChange={(e) => {
                  setStockSearchQuery(e.target.value)
                  setSearchOpen(true)
                }}
                placeholder="搜尋任何台股或美股代號（如 2330、0050、NVDA）"
                className="w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 pl-8 pr-8 py-2 text-xs focus:border-blue-500 focus:outline-none"
              />
              {(searchLoading || quoteLoading) && (
                <Loader2 className="w-3.5 h-3.5 text-blue-500 animate-spin absolute right-3 top-1/2 -translate-y-1/2" />
              )}
              {searchOpen && searchResults.length > 0 && (
                <div className="absolute z-30 mt-1 w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 shadow-xl max-h-52 overflow-y-auto py-1">
                  {searchResults.map((item) => (
                    <button
                      key={`${item.market}-${item.symbol}`}
                      type="button"
                      onClick={() => void handlePickSearchedStock(item)}
                      className="w-full px-3 py-2 text-left text-xs hover:bg-slate-50 dark:hover:bg-slate-800 flex items-center justify-between"
                    >
                      <span className="font-semibold text-slate-800 dark:text-slate-100">
                        {item.symbol}{' '}
                        <span className="font-normal text-slate-500">{item.name}</span>
                      </span>
                      <span className="rounded bg-slate-100 dark:bg-slate-800 px-1.5 py-0.5 text-[10px] text-slate-500">
                        {item.market}
                      </span>
                    </button>
                  ))}
                </div>
              )}
            </div>

            {quoteNotice && (
              <div className="rounded-lg bg-blue-500/10 px-2.5 py-1.5 text-[11px] text-blue-700 dark:text-blue-300 font-medium">
                {quoteNotice}
              </div>
            )}
          </div>

          {/* Step 2: Core Numbers (Market + Qty + Buy/Sell Price) */}
          <div className="space-y-3 pt-1 border-t border-slate-200/70 dark:border-slate-800">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-700 dark:text-slate-200">
                <span className="w-5 h-5 rounded-full bg-blue-500/15 text-blue-600 dark:text-blue-400 flex items-center justify-center text-[11px] font-bold">
                  2
                </span>
                輸入股數與買賣價格
              </div>
              {/* Compact Market Switch */}
              <div className="inline-flex rounded-lg bg-slate-100 dark:bg-slate-800 p-0.5 text-[11px]">
                <button
                  type="button"
                  onClick={() => setMarket('TW')}
                  className={`rounded-md px-2.5 py-1 font-semibold transition ${
                    market === 'TW'
                      ? 'bg-white dark:bg-slate-700 text-slate-900 dark:text-white shadow-sm'
                      : 'text-slate-500'
                  }`}
                >
                  台股 TWD
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setMarket('US')
                    setPositionType('CASH')
                  }}
                  className={`rounded-md px-2.5 py-1 font-semibold transition ${
                    market === 'US'
                      ? 'bg-white dark:bg-slate-700 text-slate-900 dark:text-white shadow-sm'
                      : 'text-slate-500'
                  }`}
                >
                  美股 USD
                </button>
              </div>
            </div>

            {/* Quantity + Quick Pills */}
            <div className="space-y-1.5">
              <div className="flex items-center justify-between text-[11px]">
                <label className="font-medium text-slate-600 dark:text-slate-300">買進股數</label>
                {lotsText && (
                  <span className="text-blue-600 dark:text-blue-400 font-medium">{lotsText}</span>
                )}
              </div>
              <input
                type="number"
                step={market === 'US' ? 'any' : '1'}
                min="0"
                value={quantityStr}
                onChange={(e) => setQuantityStr(e.target.value)}
                className="w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2 text-sm font-bold tabular-nums focus:border-blue-500 focus:outline-none"
              />
              <div className="flex flex-wrap gap-1">
                {(market === 'US'
                  ? [
                      { label: '1股', v: '1' },
                      { label: '5股', v: '5' },
                      { label: '10股', v: '10' },
                      { label: '50股', v: '50' },
                      { label: '100股', v: '100' },
                    ]
                  : [
                      { label: '100股 (零股)', v: '100' },
                      { label: '500股', v: '500' },
                      { label: '1張', v: '1000' },
                      { label: '2張', v: '2000' },
                      { label: '5張', v: '5000' },
                    ]
                ).map((p) => (
                  <button
                    key={p.label}
                    type="button"
                    onClick={() => setQuantityStr(p.v)}
                    className={`rounded-md border px-2 py-0.5 text-[11px] transition ${
                      quantityStr === p.v
                        ? 'border-blue-500 bg-blue-500/10 text-blue-600 dark:text-blue-400 font-semibold'
                        : 'border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'
                    }`}
                  >
                    {p.label}
                  </button>
                ))}
              </div>
            </div>

            {/* Buy Price & Sell Price */}
            <div className="grid grid-cols-2 gap-2.5">
              <div>
                <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-300 mb-1">
                  買進價格 ({tradeCurrency})
                </label>
                <input
                  type="number"
                  step="any"
                  min="0"
                  value={buyPriceStr}
                  onChange={(e) => setBuyPriceStr(e.target.value)}
                  className="w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2 text-sm font-bold tabular-nums focus:border-blue-500 focus:outline-none"
                />
              </div>
              <div>
                <div className="flex items-center justify-between mb-1">
                  <label className="text-[11px] font-medium text-slate-600 dark:text-slate-300">
                    目標賣出價 ({tradeCurrency})
                  </label>
                  <span className={`text-[11px] font-bold tabular-nums ${pnlText(priceChangePct)}`}>
                    {priceChangePct >= 0 ? '+' : ''}
                    {priceChangePct.toFixed(1)}%
                  </span>
                </div>
                <input
                  type="number"
                  step="any"
                  min="0"
                  value={sellPriceStr}
                  onChange={(e) => setSellPriceStr(e.target.value)}
                  className="w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2 text-sm font-bold tabular-nums focus:border-blue-500 focus:outline-none"
                />
              </div>
            </div>

            {/* Interactive Sell Price Slider + Presets */}
            <div className="rounded-xl bg-slate-50 dark:bg-slate-800/50 p-3 space-y-2">
              <div className="flex items-center justify-between text-[11px]">
                <span className="text-slate-500 dark:text-slate-400">拖動試算不同賣出價</span>
                {tradeResult.breakevenPrice !== null && (
                  <button
                    type="button"
                    onClick={() =>
                      setSellPriceStr(formatPriceInput(tradeResult.breakevenPrice!, market))
                    }
                    className="text-blue-600 dark:text-blue-400 font-semibold hover:underline tabular-nums"
                  >
                    套用回本價 {formatMoney(tradeResult.breakevenPrice, tradeCurrency, 2, true)}
                  </button>
                )}
              </div>
              <input
                type="range"
                min={sliderBounds.min}
                max={sliderBounds.max}
                step={sliderBounds.step}
                value={Math.min(sliderBounds.max, Math.max(sliderBounds.min, singleTradeInput.sellPrice))}
                onChange={(e) => setSellPriceStr(formatPriceInput(Number(e.target.value), market))}
                className="w-full accent-blue-600 cursor-pointer"
              />
              <div className="flex flex-wrap gap-1">
                {SELL_PCT_PRESETS.map((pct) => (
                  <button
                    key={pct}
                    type="button"
                    onClick={() => {
                      if (singleTradeInput.buyPrice > 0) {
                        setSellPriceStr(
                          formatPriceInput(singleTradeInput.buyPrice * (1 + pct / 100), market)
                        )
                      }
                    }}
                    className="rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-2 py-0.5 text-[11px] tabular-nums text-slate-600 dark:text-slate-300 hover:border-blue-500"
                  >
                    {pct === 0 ? '平盤' : `${pct > 0 ? '+' : ''}${pct}%`}
                  </button>
                ))}
              </div>
            </div>

            {/* Collapsible Advanced Settings (Tax type, Day-trade, Margin, FX, Broker Fee) */}
            <div className="rounded-xl border border-slate-200/80 dark:border-slate-800 overflow-hidden">
              <button
                type="button"
                onClick={() => setShowAdvanced((v) => !v)}
                className="w-full px-3 py-2.5 bg-slate-50/70 dark:bg-slate-800/40 flex items-center justify-between text-xs font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-100/70 dark:hover:bg-slate-800/70 transition"
              >
                <span className="inline-flex items-center gap-1.5">
                  <SlidersHorizontal className="w-3.5 h-3.5 text-slate-500" />
                  進階交易與費率設定
                  <span className="text-[10px] font-normal text-slate-400">
                    （{market === 'TW' ? (isEtf ? 'ETF 0.1%稅' : isDayTrade ? '當沖 0.15%稅' : '個股 0.3%稅') : '美股匯率'}
                    {positionType === 'MARGIN' ? ' · 融資' : ''} · {activeAccount?.name ?? '預設券商'}）
                  </span>
                </span>
                {showAdvanced ? (
                  <ChevronUp className="w-4 h-4 text-slate-400" />
                ) : (
                  <ChevronDown className="w-4 h-4 text-slate-400" />
                )}
              </button>

              {showAdvanced && (
                <div className="p-3 space-y-3 text-xs border-t border-slate-200/80 dark:border-slate-800">
                  {market === 'TW' ? (
                    <div className="grid grid-cols-2 gap-2">
                      <div>
                        <label className="block text-[11px] text-slate-500 mb-1">標的類型（稅率）</label>
                        <div className="grid grid-cols-2 gap-1">
                          <button
                            type="button"
                            onClick={() => setIsEtf(false)}
                            className={`rounded-lg border py-1.5 text-[11px] font-semibold ${
                              !isEtf
                                ? 'border-blue-500 bg-blue-500/10 text-blue-600 dark:text-blue-400'
                                : 'border-slate-200 dark:border-slate-700 text-slate-500'
                            }`}
                          >
                            個股 0.3%
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              setIsEtf(true)
                              setIsDayTrade(false)
                            }}
                            className={`rounded-lg border py-1.5 text-[11px] font-semibold ${
                              isEtf
                                ? 'border-blue-500 bg-blue-500/10 text-blue-600 dark:text-blue-400'
                                : 'border-slate-200 dark:border-slate-700 text-slate-500'
                            }`}
                          >
                            ETF 0.1%
                          </button>
                        </div>
                      </div>
                      <div>
                        <label className="block text-[11px] text-slate-500 mb-1">交易方式</label>
                        <div className="grid grid-cols-3 gap-1">
                          <button
                            type="button"
                            onClick={() => {
                              setPositionType('CASH')
                              setIsDayTrade(false)
                            }}
                            className={`rounded-lg border py-1.5 text-[11px] font-semibold ${
                              positionType === 'CASH' && !isDayTrade
                                ? 'border-blue-500 bg-blue-500/10 text-blue-600 dark:text-blue-400'
                                : 'border-slate-200 dark:border-slate-700 text-slate-500'
                            }`}
                          >
                            現股
                          </button>
                          <button
                            type="button"
                            disabled={isEtf}
                            onClick={() => {
                              setPositionType('CASH')
                              setIsDayTrade(true)
                            }}
                            className={`rounded-lg border py-1.5 text-[11px] font-semibold disabled:opacity-40 ${
                              isDayTrade
                                ? 'border-blue-500 bg-blue-500/10 text-blue-600 dark:text-blue-400'
                                : 'border-slate-200 dark:border-slate-700 text-slate-500'
                            }`}
                          >
                            當沖
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              setPositionType('MARGIN')
                              setIsDayTrade(false)
                            }}
                            className={`rounded-lg border py-1.5 text-[11px] font-semibold ${
                              positionType === 'MARGIN'
                                ? 'border-amber-500 bg-amber-500/10 text-amber-600 dark:text-amber-400'
                                : 'border-slate-200 dark:border-slate-700 text-slate-500'
                            }`}
                          >
                            融資
                          </button>
                        </div>
                      </div>
                    </div>
                  ) : (
                    <div className="grid grid-cols-2 gap-2">
                      <div>
                        <label className="block text-[11px] text-slate-500 mb-1">買進匯率 (USD/TWD)</label>
                        <input
                          type="number"
                          step="0.01"
                          value={buyFxStr}
                          onChange={(e) => setBuyFxStr(e.target.value)}
                          className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 py-1.5 tabular-nums"
                        />
                      </div>
                      <div>
                        <label className="block text-[11px] text-slate-500 mb-1">賣出匯率 (USD/TWD)</label>
                        <input
                          type="number"
                          step="0.01"
                          value={sellFxStr}
                          onChange={(e) => setSellFxStr(e.target.value)}
                          className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 py-1.5 tabular-nums"
                        />
                      </div>
                    </div>
                  )}

                  {market === 'TW' && positionType === 'MARGIN' && (
                    <div className="grid grid-cols-3 gap-2 rounded-lg bg-amber-500/[0.06] border border-amber-500/20 p-2.5">
                      <div>
                        <label className="block text-[10px] text-slate-500 mb-1">融資成數 (%)</label>
                        <input
                          type="number"
                          value={marginLoanRatioStr}
                          onChange={(e) => setMarginLoanRatioStr(e.target.value)}
                          className="w-full rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-2 py-1 text-xs tabular-nums"
                        />
                      </div>
                      <div>
                        <label className="block text-[10px] text-slate-500 mb-1">年利率 (%)</label>
                        <input
                          type="number"
                          step="0.05"
                          value={marginAnnualRateStr}
                          onChange={(e) => setMarginAnnualRateStr(e.target.value)}
                          className="w-full rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-2 py-1 text-xs tabular-nums"
                        />
                      </div>
                      <div>
                        <label className="block text-[10px] text-slate-500 mb-1">持有天數</label>
                        <input
                          type="number"
                          value={holdingDaysStr}
                          onChange={(e) => setHoldingDaysStr(e.target.value)}
                          className="w-full rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-2 py-1 text-xs tabular-nums"
                        />
                      </div>
                    </div>
                  )}

                  <div className="grid grid-cols-2 gap-2 items-end">
                    <div>
                      <label className="block text-[11px] text-slate-500 mb-1">手續費率來源券商</label>
                      <select
                        value={selectedAccountId}
                        onChange={(e) => {
                          setSelectedAccountId(e.target.value)
                          setFeeOverrides({})
                        }}
                        className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 py-1.5 text-xs"
                      >
                        <option value="default">
                          預設（{defaultAccount?.name ?? accounts[0]?.name ?? '系統預設'}）
                        </option>
                        {accounts.map((a) => (
                          <option key={a.id} value={String(a.id)}>
                            {a.name}
                          </option>
                        ))}
                      </select>
                    </div>
                    {market === 'TW' && (
                      <div>
                        <label className="block text-[11px] text-slate-500 mb-1">
                          手續費折數（如 0.28 = 2.8折）
                        </label>
                        <input
                          type="number"
                          step="0.01"
                          min="0"
                          max="1"
                          value={effectiveFeeConfig.twFeeDiscount}
                          onChange={(e) =>
                            setFeeOverrides((prev) => ({
                              ...prev,
                              twFeeDiscount: parsePositiveFloat(e.target.value, 0.28),
                            }))
                          }
                          className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 py-1.5 tabular-nums"
                        />
                      </div>
                    )}
                  </div>

                  <label className="inline-flex items-center gap-2 text-[11px] text-slate-600 dark:text-slate-300 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={includeBuyFee}
                      onChange={(e) => setIncludeBuyFee(e.target.checked)}
                      className="rounded border-slate-300 accent-blue-600"
                    />
                    將買進手續費計入總成本（建議勾選以反映真實報酬）
                  </label>
                </div>
              )}
            </div>
          </div>
        </div>

        {/* Reverse Target Calculator Card (Beginner-Friendly Goal Solver) */}
        <div className="card p-4 space-y-3">
          <div className="flex items-center gap-2">
            <Target className="w-4 h-4 text-blue-600 dark:text-blue-400" />
            <div>
              <h3 className="text-xs font-bold text-slate-900 dark:text-slate-100">
                目標反推：想賺多少，該賣在幾元？
              </h3>
              <p className="text-[11px] text-slate-400">
                輸入您期望的報酬率或金額，自動反算精確賣出價（已含稅費）
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <div className="inline-flex rounded-lg bg-slate-100 dark:bg-slate-800 p-0.5 text-[11px] shrink-0">
              <button
                type="button"
                onClick={() => setTargetType('pct')}
                className={`rounded-md px-2.5 py-1 font-semibold ${
                  targetType === 'pct'
                    ? 'bg-white dark:bg-slate-700 text-slate-900 dark:text-white shadow-sm'
                    : 'text-slate-500'
                }`}
              >
                目標報酬 %
              </button>
              <button
                type="button"
                onClick={() => setTargetType('amount')}
                className={`rounded-md px-2.5 py-1 font-semibold ${
                  targetType === 'amount'
                    ? 'bg-white dark:bg-slate-700 text-slate-900 dark:text-white shadow-sm'
                    : 'text-slate-500'
                }`}
              >
                目標金額 ({tradeCurrency})
              </button>
            </div>
            <input
              type="number"
              step="any"
              value={targetValueStr}
              onChange={(e) => setTargetValueStr(e.target.value)}
              className="flex-1 min-w-0 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 py-1.5 text-xs font-bold tabular-nums focus:border-blue-500 focus:outline-none"
            />
          </div>

          {solvedTarget && (
            <div className="rounded-xl bg-blue-500/[0.06] border border-blue-500/20 px-3 py-2.5 flex items-center justify-between gap-2 text-xs">
              <div className="tabular-nums">
                <span className="text-slate-500 dark:text-slate-400">需要賣在 </span>
                <strong className="text-sm text-blue-600 dark:text-blue-400">
                  {formatMoney(solvedTarget.solvedPrice, tradeCurrency, 2, true)}
                </strong>
                <span className="ml-1.5 text-[11px] text-slate-500">
                  （較買價 {solvedTarget.pctVsBuy >= 0 ? '+' : ''}
                  {solvedTarget.pctVsBuy.toFixed(2)}%）
                </span>
              </div>
              <button
                type="button"
                onClick={() => setSellPriceStr(formatPriceInput(solvedTarget.solvedPrice, market))}
                className="shrink-0 rounded-lg bg-blue-600 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-blue-700 transition"
              >
                套用
              </button>
            </div>
          )}
        </div>
      </div>

      {/* RIGHT: Plain-Language Verdict + Key Numbers + Chart & Ladder */}
      <div className="lg:col-span-7 space-y-4">
        {/* Hero Plain-Language Verdict Card */}
        <div
          className={`card p-4 sm:p-5 border-l-4 ${
            isProfit ? 'border-l-red-500 dark:border-l-red-400' : 'border-l-emerald-500 dark:border-l-emerald-400'
          }`}
        >
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-500 dark:text-slate-400">
                {isProfit ? (
                  <TrendingUp className="w-4 h-4 text-red-500" />
                ) : (
                  <TrendingDown className="w-4 h-4 text-emerald-500" />
                )}
                {tradeSymbol ? `${tradeSymbol} ${tradeName}` : '單筆試算結果'} · 預估淨損益（已扣稅費）
              </div>
              <div
                className={`mt-1 text-2xl sm:text-3xl font-extrabold tabular-nums tracking-tight ${pnlText(
                  tradeResult.netPnlTwd
                )}`}
              >
                {formatSignedMoney(tradeResult.netPnlTwd, 'TWD', 0)}
                <span className="ml-2 text-base sm:text-lg font-bold">
                  ({formatPct(tradeResult.roiPct)})
                </span>
              </div>
            </div>

            {tradeResult.breakevenPrice !== null && (
              <div className="rounded-xl bg-slate-100/80 dark:bg-slate-800/70 px-3.5 py-2 text-right tabular-nums">
                <div className="text-[11px] text-slate-500 dark:text-slate-400 flex items-center justify-end gap-1">
                  <Sparkles className="w-3 h-3 text-amber-500" />
                  不賠錢最低賣價（回本價）
                </div>
                <div className="text-base font-bold text-slate-900 dark:text-slate-100">
                  {formatMoney(tradeResult.breakevenPrice, tradeCurrency, 2, true)}
                </div>
              </div>
            )}
          </div>

          {/* One-sentence Beginner Explanation */}
          <p className="mt-3 text-xs leading-relaxed text-slate-600 dark:text-slate-300 bg-slate-50 dark:bg-slate-800/50 rounded-xl px-3.5 py-2.5">
            買進{' '}
            <strong className="text-slate-900 dark:text-slate-100">
              {formatNumber(singleTradeInput.quantity, market === 'US' ? 4 : 0)} 股
            </strong>{' '}
            共需準備{' '}
            <strong className="text-slate-900 dark:text-slate-100">
              {formatMoney(tradeResult.capitalBaseTwd, 'TWD', 0)}
            </strong>
            {positionType === 'MARGIN' ? '（融資自備款）' : ''}，若以{' '}
            <strong className="text-slate-900 dark:text-slate-100">
              {formatMoney(singleTradeInput.sellPrice, tradeCurrency, 2, true)}
            </strong>{' '}
            賣出，扣除手續費與稅金共{' '}
            <strong className="text-slate-900 dark:text-slate-100">
              {formatMoney(tradeResult.totalFrictionTwd, 'TWD', 0)}
            </strong>{' '}
            後，實拿淨額為{' '}
            <strong className="text-slate-900 dark:text-slate-100">
              {formatMoney(tradeResult.sellNetTwd, 'TWD', 0)}
            </strong>
            。
            {tradeResult.breakevenPrice !== null && (
              <>
                {' '}
                只要股價超過{' '}
                <strong className="text-blue-600 dark:text-blue-400">
                  {formatMoney(tradeResult.breakevenPrice, tradeCurrency, 2, true)}
                </strong>{' '}
                就開始獲利！
              </>
            )}
          </p>

          {/* Expandable Cost Breakdown */}
          <div className="mt-3">
            <button
              type="button"
              onClick={() => setShowCostDetails((v) => !v)}
              className="inline-flex items-center gap-1 text-[11px] font-semibold text-slate-500 hover:text-slate-800 dark:hover:text-slate-200"
            >
              <HelpCircle className="w-3.5 h-3.5" />
              {showCostDetails ? '收合費用與成本明細' : '展開查看手續費、證交稅明細'}
              {showCostDetails ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
            </button>

            {showCostDetails && (
              <div className="mt-2.5 grid grid-cols-2 sm:grid-cols-4 gap-2 text-xs tabular-nums">
                <div className="rounded-lg bg-slate-50 dark:bg-slate-800/40 p-2.5">
                  <div className="text-[10px] text-slate-400">買進手續費</div>
                  <div className="font-bold text-slate-800 dark:text-slate-100 mt-0.5">
                    {formatMoney(tradeResult.buyFeeOrig * singleTradeInput.buyFxRate, 'TWD', 0)}
                  </div>
                </div>
                <div className="rounded-lg bg-slate-50 dark:bg-slate-800/40 p-2.5">
                  <div className="text-[10px] text-slate-400">賣出手續費</div>
                  <div className="font-bold text-slate-800 dark:text-slate-100 mt-0.5">
                    {formatMoney(tradeResult.sellFeeOrig * singleTradeInput.sellFxRate, 'TWD', 0)}
                  </div>
                </div>
                <div className="rounded-lg bg-slate-50 dark:bg-slate-800/40 p-2.5">
                  <div className="text-[10px] text-slate-400">證交稅</div>
                  <div className="font-bold text-slate-800 dark:text-slate-100 mt-0.5">
                    {formatMoney(tradeResult.sellTaxOrig * singleTradeInput.sellFxRate, 'TWD', 0)}
                  </div>
                </div>
                <div className="rounded-lg bg-slate-50 dark:bg-slate-800/40 p-2.5">
                  <div className="text-[10px] text-slate-400">
                    {positionType === 'MARGIN'
                      ? '預估融資利息'
                      : market === 'US'
                        ? '匯差損益貢獻'
                        : '總交易摩擦成本'}
                  </div>
                  <div
                    className={`font-bold mt-0.5 ${
                      market === 'US'
                        ? pnlText(tradeResult.fxPnlTwd)
                        : 'text-slate-800 dark:text-slate-100'
                    }`}
                  >
                    {positionType === 'MARGIN'
                      ? formatMoney(tradeResult.marginInterestTwd, 'TWD', 0)
                      : market === 'US'
                        ? formatSignedMoney(tradeResult.fxPnlTwd, 'TWD', 0)
                        : formatMoney(tradeResult.totalFrictionTwd, 'TWD', 0)}
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>

        {/* Visual Price Ladder Bar Chart */}
        {priceLadder.length > 0 && (
          <div className="card p-4">
            <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
              <div>
                <h3 className="text-sm font-bold text-slate-900 dark:text-slate-100">
                  不同漲跌幅的損益一覽圖
                </h3>
                <p className="text-[11px] text-slate-400">
                  快速看懂跌 -20% 到漲 +50% 時大約會賺或賠多少
                </p>
              </div>
              <button
                type="button"
                onClick={() => setShowLadderTable((v) => !v)}
                className="inline-flex items-center gap-1 rounded-lg border border-slate-200 dark:border-slate-700 px-2.5 py-1 text-[11px] font-medium text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800"
              >
                {showLadderTable ? '收合詳細價位表' : '查看詳細價位表'}
                <ArrowRight className="w-3 h-3" />
              </button>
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
                    tickFormatter={(v) =>
                      Math.abs(v) >= 10000 ? `${(v / 10000).toFixed(0)}萬` : String(v)
                    }
                  />
                  <ReferenceLine y={0} stroke={zeroLineColor} />
                  <Tooltip
                    contentStyle={{
                      backgroundColor: theme === 'dark' ? '#0f172a' : '#ffffff',
                      borderColor: theme === 'dark' ? '#334155' : '#e2e8f0',
                      borderRadius: '0.75rem',
                      fontSize: '12px',
                    }}
                    formatter={(value: number) => [formatSignedMoney(Number(value), 'TWD', 0), '預估淨損益']}
                    labelFormatter={(_label, payload) => {
                      const row = payload?.[0]?.payload
                      return row
                        ? `${row.label}（賣出價 ${formatMoney(row.sellPrice, tradeCurrency, 2, true)}）`
                        : String(_label)
                    }}
                  />
                  <Bar dataKey="netPnlTwd" radius={[4, 4, 0, 0]} maxBarSize={32}>
                    {priceLadder.map((entry) => (
                      <Cell
                        key={entry.pctFromBuy}
                        fill={entry.netPnlTwd >= 0 ? upColorHex : downColorHex}
                      />
                    ))}
                  </Bar>
                </BarChart>
              </ResponsiveContainer>
            </div>

            {showLadderTable && (
              <div className="mt-3 overflow-x-auto border-t border-slate-200/80 dark:border-slate-800 pt-2">
                <table className="w-full text-xs">
                  <thead className="text-[11px] text-slate-400 border-b border-slate-200 dark:border-slate-800">
                    <tr>
                      <th className="py-2 text-left font-medium">漲跌幅</th>
                      <th className="py-2 text-right font-medium">賣出價</th>
                      <th className="py-2 text-right font-medium">預估淨損益</th>
                      <th className="py-2 text-right font-medium">報酬率</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-200/60 dark:divide-slate-800 tabular-nums">
                    {priceLadder.map((row) => (
                      <tr
                        key={row.pctFromBuy}
                        onClick={() => setSellPriceStr(formatPriceInput(row.sellPrice, market))}
                        className="cursor-pointer hover:bg-slate-50 dark:hover:bg-slate-800/50"
                      >
                        <td className="py-2 font-semibold">
                          <span className={pnlText(row.pctFromBuy)}>{row.label}</span>
                          {row.isLimitUp && (
                            <span className="ml-1 rounded bg-red-500/15 px-1 py-0.5 text-[10px] text-red-600 dark:text-red-400">
                              漲停
                            </span>
                          )}
                          {row.isLimitDown && (
                            <span className="ml-1 rounded bg-emerald-500/15 px-1 py-0.5 text-[10px] text-emerald-600 dark:text-emerald-400">
                              跌停
                            </span>
                          )}
                        </td>
                        <td className="py-2 text-right">
                          {formatMoney(row.sellPrice, tradeCurrency, 2, true)}
                        </td>
                        <td className={`py-2 text-right font-bold ${pnlText(row.netPnlTwd)}`}>
                          {formatSignedMoney(row.netPnlTwd, 'TWD', 0)}
                        </td>
                        <td className={`py-2 text-right font-semibold ${pnlText(row.roiPct)}`}>
                          {formatPct(row.roiPct)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  )
}
