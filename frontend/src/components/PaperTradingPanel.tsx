import React, { useEffect, useMemo, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  AlertCircle,
  ArrowRight,
  CandlestickChart,
  CheckCircle2,
  Coins,
  Loader2,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Trash2,
  TrendingDown,
  TrendingUp,
  Wallet,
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
import { useAuth } from '../context/AuthContext'
import { usePreferences } from '../context/PreferencesContext'
import { useTheme } from '../context/ThemeContext'
import type {
  Account,
  HoldingItem,
  PaperHoldingRead,
  PaperOrderCreate,
  StockSearchItem,
} from '../types/api'
import {
  formatDateTime,
  formatMoney,
  formatNumber,
  formatPct,
  formatSignedMoney,
} from '../utils/format'
import {
  buildFeeConfigFromAccount,
  calculateTradeFeeAndTax,
  inferIsTwEtf,
} from '../utils/pnlSimulator'

interface PaperTradingPanelProps {
  accounts: Account[]
  defaultAccount: Account | null | undefined
  realHoldings: HoldingItem[]
  onInspectHoldingInCalc: (holding: PaperHoldingRead) => void
}

const RESET_CASH_PRESETS = [
  { label: '50 萬', value: 500_000 },
  { label: '100 萬', value: 1_000_000 },
  { label: '300 萬', value: 3_000_000 },
  { label: '500 萬', value: 5_000_000 },
  { label: '1,000 萬', value: 10_000_000 },
]

const QUICK_POPULAR_STOCKS: Array<{
  symbol: string
  name: string
  market: 'TW' | 'US'
  is_etf: boolean
}> = [
  { symbol: '2330', name: '台積電', market: 'TW', is_etf: false },
  { symbol: '0050', name: '元大台灣50', market: 'TW', is_etf: true },
  { symbol: '2317', name: '鴻海', market: 'TW', is_etf: false },
  { symbol: 'NVDA', name: 'NVIDIA', market: 'US', is_etf: false },
  { symbol: 'AAPL', name: 'Apple', market: 'US', is_etf: false },
]

function parsePositive(raw: string, fallback = 0): number {
  const n = Number(raw)
  return Number.isFinite(n) && n >= 0 ? n : fallback
}

function formatPriceStr(val: number, market: 'TW' | 'US'): string {
  if (!Number.isFinite(val) || val <= 0) return ''
  const decimals = market === 'US' ? 2 : val >= 100 ? 1 : 2
  return String(Number(val.toFixed(decimals)))
}

export const PaperTradingPanel: React.FC<PaperTradingPanelProps> = ({
  accounts,
  defaultAccount,
  realHoldings,
  onInspectHoldingInCalc,
}) => {
  const queryClient = useQueryClient()
  const { status } = useAuth()
  const isViewer = Boolean(status?.is_viewer) && !status?.is_admin
  const { theme } = useTheme()
  const { pnlText, pnlBadge, upColorHex, downColorHex, refetchIntervalMs } = usePreferences()

  const {
    data: paper,
    isLoading,
    error,
  } = useQuery({
    queryKey: ['paper-summary'],
    queryFn: () => api.getPaperSummary(false),
    staleTime: 10 * 1000,
    refetchInterval: refetchIntervalMs,
    refetchOnWindowFocus: true,
  })

  // Order Form State
  const [side, setSide] = useState<'BUY' | 'SELL'>('BUY')
  const [symbol, setSymbol] = useState<string>('2330')
  const [stockName, setStockName] = useState<string>('台積電')
  const [market, setMarket] = useState<'TW' | 'US'>('TW')
  const [isEtf, setIsEtf] = useState<boolean>(false)
  const [quantityStr, setQuantityStr] = useState<string>('1000')
  const [priceStr, setPriceStr] = useState<string>('')
  const [liveQuotedPrice, setLiveQuotedPrice] = useState<number | null>(null)
  const [livePrevClose, setLivePrevClose] = useState<number | null>(null)
  const [fxStr, setFxStr] = useState<string>('')
  const [selectedAccountId, setSelectedAccountId] = useState<string>('default')
  const [note, setNote] = useState<string>('')

  // Search Dropdown State
  const [searchQuery, setSearchQuery] = useState<string>('')
  const [searchResults, setSearchResults] = useState<StockSearchItem[]>([])
  const [searchOpen, setSearchOpen] = useState<boolean>(false)
  const [searchLoading, setSearchLoading] = useState<boolean>(false)
  const [quoteLoading, setQuoteLoading] = useState<boolean>(false)
  const searchRef = useRef<HTMLDivElement | null>(null)

  // Cash Management / Reset Drawer
  const [showCapitalPanel, setShowCapitalPanel] = useState<boolean>(false)
  const [cashAdjustStr, setCashAdjustStr] = useState<string>('500000')
  const [resetCashStr, setResetCashStr] = useState<string>('1000000')
  const [confirmReset, setConfirmReset] = useState<boolean>(false)
  const [showAllOrders, setShowAllOrders] = useState<boolean>(false)

  // Feedback banner
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; text: string } | null>(null)

  const liveFx = paper?.usd_twd_rate && paper.usd_twd_rate > 0 ? paper.usd_twd_rate : 32.0

  useEffect(() => {
    if (!fxStr && liveFx > 0) {
      setFxStr(liveFx.toFixed(2))
    }
  }, [liveFx, fxStr])

  useEffect(() => {
    const onDocClick = (e: MouseEvent) => {
      if (searchRef.current && !searchRef.current.contains(e.target as Node)) {
        setSearchOpen(false)
      }
    }
    document.addEventListener('mousedown', onDocClick)
    return () => document.removeEventListener('mousedown', onDocClick)
  }, [])

  useEffect(() => {
    const q = searchQuery.trim()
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
  }, [searchQuery])

  const fetchLiveQuote = async (targetSym: string, targetMkt?: 'TW' | 'US') => {
    const cleaned = targetSym.trim().toUpperCase()
    if (!cleaned) return
    setQuoteLoading(true)
    try {
      const q = await api.getQuote(cleaned, targetMkt)
      setSymbol(q.symbol)
      setStockName(q.name)
      setMarket(q.market)
      setIsEtf(inferIsTwEtf(q.symbol, q.market))
      setLiveQuotedPrice(q.price)
      setLivePrevClose(q.prev_close)
      setPriceStr(formatPriceStr(q.price, q.market))
      if (q.usd_twd_rate > 0) setFxStr(q.usd_twd_rate.toFixed(2))
      setFeedback(null)
    } catch (err) {
      setLiveQuotedPrice(null)
      setLivePrevClose(null)
      setFeedback({
        type: 'error',
        text: err instanceof Error ? err.message : '查無即時市價，請手動輸入價格',
      })
    } finally {
      setQuoteLoading(false)
    }
  }

  // Initial auto-quote for default ticker once mounted if price is empty
  const initQuotedRef = useRef(false)
  useEffect(() => {
    if (!initQuotedRef.current && !priceStr && symbol) {
      initQuotedRef.current = true
      void fetchLiveQuote(symbol, market)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const accountsById = useMemo(() => {
    const m = new Map<number, Account>()
    for (const a of accounts) m.set(a.id, a)
    return m
  }, [accounts])

  const activeAccount = useMemo<Account | null>(() => {
    if (selectedAccountId !== 'default') {
      const id = Number(selectedAccountId)
      if (accountsById.has(id)) return accountsById.get(id) ?? null
    }
    return defaultAccount ?? accounts[0] ?? null
  }, [selectedAccountId, accountsById, defaultAccount, accounts])

  const activePaperHolding = useMemo<PaperHoldingRead | null>(() => {
    const clean = symbol.trim().toUpperCase().replace(/\.TWO?$/, '')
    return (
      paper?.holdings.find((h) => h.symbol.toUpperCase() === clean && h.market === market) ?? null
    )
  }, [paper?.holdings, symbol, market])

  // Mutations
  const refreshMutation = useMutation({
    mutationFn: () => api.getPaperSummary(true),
    onSuccess: (data) => {
      queryClient.setQueryData(['paper-summary'], data)
      setFeedback({ type: 'success', text: '已刷新模擬持倉即時報價' })
    },
    onError: (err) => {
      setFeedback({
        type: 'error',
        text: err instanceof Error ? err.message : '刷新報價失敗',
      })
    },
  })

  const orderMutation = useMutation({
    mutationFn: (payload: PaperOrderCreate) => api.placePaperOrder(payload),
    onSuccess: (data, vars) => {
      queryClient.setQueryData(['paper-summary'], data)
      const latest = data.orders[0]
      setNote('')
      setFeedback({
        type: 'success',
        text: latest
          ? `模擬${vars.side === 'BUY' ? '買進' : '賣出'}成交：${latest.symbol} ${formatNumber(
              latest.quantity,
              latest.market === 'US' ? 4 : 0
            )} 股 @ ${formatMoney(latest.price, latest.currency, 2, true)}${
              latest.realized_pnl_twd !== null
                ? `（已實現 ${formatSignedMoney(latest.realized_pnl_twd, 'TWD', 0)}）`
                : ''
            }`
          : '模擬下單已完成',
      })
    },
    onError: (err) => {
      setFeedback({
        type: 'error',
        text: err instanceof Error ? err.message : '模擬下單失敗',
      })
    },
  })

  const deleteOrderMutation = useMutation({
    mutationFn: (orderId: string) => api.deletePaperOrder(orderId),
    onSuccess: (data) => {
      queryClient.setQueryData(['paper-summary'], data)
      setFeedback({ type: 'success', text: '已撤銷該筆模擬成交紀錄' })
    },
    onError: (err) => {
      setFeedback({
        type: 'error',
        text: err instanceof Error ? err.message : '撤銷失敗',
      })
    },
  })

  const cashAdjustMutation = useMutation({
    mutationFn: (amountTwd: number) => api.adjustPaperCash(amountTwd),
    onSuccess: (data, amountTwd) => {
      queryClient.setQueryData(['paper-summary'], data)
      setFeedback({
        type: 'success',
        text:
          amountTwd >= 0
            ? `已追加模擬資金 ${formatMoney(amountTwd, 'TWD', 0)}`
            : `已提領模擬資金 ${formatMoney(Math.abs(amountTwd), 'TWD', 0)}`,
      })
    },
    onError: (err) => {
      setFeedback({
        type: 'error',
        text: err instanceof Error ? err.message : '調整資金失敗',
      })
    },
  })

  const resetMutation = useMutation({
    mutationFn: (initialCash: number) => api.resetPaperAccount(initialCash),
    onSuccess: (data) => {
      queryClient.setQueryData(['paper-summary'], data)
      setConfirmReset(false)
      setShowCapitalPanel(false)
      setFeedback({
        type: 'success',
        text: `已重置模擬帳戶，初始資金 ${formatMoney(data.initial_cash_twd, 'TWD', 0)}`,
      })
    },
    onError: (err) => {
      setFeedback({
        type: 'error',
        text: err instanceof Error ? err.message : '重置失敗',
      })
    },
  })

  // Order Preview Calculation (mirrors backend rules)
  const orderPreview = useMemo(() => {
    const qty = parsePositive(quantityStr, 0)
    const px = parsePositive(priceStr, 0)
    const fx = market === 'US' ? parsePositive(fxStr, liveFx) || liveFx : 1
    const cfg = buildFeeConfigFromAccount(activeAccount, market, isEtf, false)
    const { fee, tax } = calculateTradeFeeAndTax(side, qty, px, cfg)
    const notionalOrig = qty * px
    const netOrig = side === 'BUY' ? notionalOrig + fee : Math.max(0, notionalOrig - fee - tax)
    const totalTwd = netOrig * fx
    const currentCash = paper?.cash_twd ?? 0
    const afterCashTwd = side === 'BUY' ? currentCash - totalTwd : currentCash + totalTwd
    const heldQty = activePaperHolding?.quantity ?? 0

    let validationError: string | null = null
    if (!symbol.trim()) {
      validationError = '請輸入股票代號'
    } else if (qty <= 0) {
      validationError = '請輸入大於 0 的股數'
    } else if (px <= 0) {
      validationError = '請輸入成交價或點擊「抓即時價」'
    } else if (side === 'BUY' && paper && totalTwd > currentCash + 0.01) {
      validationError = `可用現金不足（短缺 ${formatMoney(totalTwd - currentCash, 'TWD', 0)}）`
    } else if (side === 'SELL' && qty > heldQty + 1e-6) {
      validationError =
        heldQty > 0
          ? `模擬持倉僅有 ${formatNumber(heldQty, market === 'US' ? 4 : 0)} 股，無法超賣`
          : `目前模擬帳戶未持有 ${symbol.trim().toUpperCase()}`
    }

    return {
      qty,
      px,
      fx,
      fee,
      tax,
      notionalOrig,
      netOrig,
      totalTwd,
      afterCashTwd,
      heldQty,
      validationError,
    }
  }, [
    quantityStr,
    priceStr,
    market,
    fxStr,
    liveFx,
    activeAccount,
    isEtf,
    side,
    paper,
    activePaperHolding,
    symbol,
  ])

  const handleSetMaxBuyQty = () => {
    const cash = paper?.cash_twd ?? 0
    const px = parsePositive(priceStr, 0)
    const fx = market === 'US' ? parsePositive(fxStr, liveFx) || liveFx : 1
    if (cash <= 0 || px <= 0 || fx <= 0) return

    const cfg = buildFeeConfigFromAccount(activeAccount, market, isEtf, false)
    // Approximate upper bound then step down if fee causes slight overflow
    const approxFeeRate =
      market === 'TW' ? cfg.twFeeRate * cfg.twFeeDiscount : cfg.usFeeFree ? 0 : cfg.usFeeRate
    const rawQty = cash / (px * fx * (1 + approxFeeRate))
    if (market === 'TW') {
      let q = Math.floor(rawQty)
      while (q > 0) {
        const { fee } = calculateTradeFeeAndTax('BUY', q, px, cfg)
        if (q * px + fee <= cash + 1e-4) break
        q -= 1
      }
      setQuantityStr(String(Math.max(0, q)))
    } else {
      let q = Math.floor(rawQty * 100) / 100
      for (let i = 0; i < 20 && q > 0; i += 1) {
        const { fee } = calculateTradeFeeAndTax('BUY', q, px, cfg)
        if ((q * px + fee) * fx <= cash + 1e-2) break
        q = Math.max(0, Number((q - Math.max(0.01, q * 0.01)).toFixed(2)))
      }
      setQuantityStr(String(Math.max(0, q)))
    }
  }

  const handlePickSearchItem = (item: StockSearchItem) => {
    if (item.market === 'USER') return
    setSearchOpen(false)
    setSearchQuery('')
    setSymbol(item.symbol)
    setStockName(item.name)
    setMarket(item.market)
    setIsEtf(item.is_etf || inferIsTwEtf(item.symbol, item.market))
    if (item.market === 'US' && parsePositive(quantityStr) >= 100) {
      setQuantityStr('10')
    } else if (item.market === 'TW' && parsePositive(quantityStr) < 100) {
      setQuantityStr('1000')
    }
    void fetchLiveQuote(item.symbol, item.market)
  }

  const prefillFromPaperHolding = (h: PaperHoldingRead, nextSide: 'BUY' | 'SELL') => {
    setSide(nextSide)
    setSymbol(h.symbol)
    setStockName(h.name)
    setMarket(h.market)
    setIsEtf(h.is_etf)
    setLiveQuotedPrice(h.current_price)
    setLivePrevClose(h.prev_close)
    setPriceStr(formatPriceStr(h.current_price, h.market))
    if (h.market === 'US') setFxStr(h.fx_rate.toFixed(2))
    if (nextSide === 'SELL') {
      setQuantityStr(String(Number(h.quantity.toFixed(h.market === 'US' ? 4 : 0))))
    } else {
      setQuantityStr(h.market === 'TW' ? '1000' : '5')
    }
    setFeedback(null)
  }

  const handleSubmitOrder = (e: React.FormEvent) => {
    e.preventDefault()
    if (isViewer || orderPreview.validationError) return
    const payload: PaperOrderCreate = {
      side,
      symbol: symbol.trim().toUpperCase(),
      name: stockName.trim() || undefined,
      market,
      is_etf: isEtf,
      quantity: orderPreview.qty,
      price: orderPreview.px,
      fx_rate: market === 'US' ? orderPreview.fx : 1,
      account_id: selectedAccountId !== 'default' ? Number(selectedAccountId) : undefined,
      note: note.trim() || undefined,
    }
    orderMutation.mutate(payload)
  }

  const holdingsChartData = useMemo(() => {
    if (!paper?.holdings?.length) return []
    return paper.holdings.slice(0, 10).map((h) => ({
      symbol: h.symbol,
      name: h.name,
      pnlTwd: h.unrealized_pnl_twd,
      retPct: h.unrealized_return_pct,
    }))
  }, [paper?.holdings])

  const visibleOrders = useMemo(() => {
    const all = paper?.orders ?? []
    return showAllOrders ? all : all.slice(0, 10)
  }, [paper?.orders, showAllOrders])

  const currency = market === 'US' ? 'USD' : 'TWD'
  const gridColor = theme === 'dark' ? '#1E293B' : '#E2E8F0'
  const axisColor = theme === 'dark' ? '#94A3B8' : '#64748B'
  const zeroLineColor = theme === 'dark' ? '#475569' : '#94A3B8'

  if (isLoading) {
    return (
      <div className="space-y-4 animate-pulse">
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
          {[0, 1, 2, 3].map((i) => (
            <div key={i} className="h-24 rounded-2xl bg-slate-200 dark:bg-slate-800" />
          ))}
        </div>
        <div className="h-80 rounded-2xl bg-slate-200 dark:bg-slate-800" />
      </div>
    )
  }

  if (error || !paper) {
    return (
      <div className="rounded-2xl border border-red-500/30 bg-red-500/10 p-6 text-sm text-red-500">
        載入模擬交易帳戶失敗：{error instanceof Error ? error.message : '未知錯誤'}
      </div>
    )
  }

  const cashRatioPct =
    paper.total_equity_twd > 0 ? (paper.cash_twd / paper.total_equity_twd) * 100 : 100
  const investedRatioPct = Math.max(0, 100 - cashRatioPct)

  return (
    <div className="space-y-4 lg:space-y-5">
      {/* Sandbox Banner & Quick Controls */}
      <div className="card p-3.5 sm:p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2.5">
          <div className="flex items-center gap-2 min-w-0">
            <span className="inline-flex items-center gap-1.5 rounded-full bg-indigo-500/15 px-2.5 py-1 text-xs font-bold text-indigo-600 dark:text-indigo-300 shrink-0">
              <CandlestickChart className="h-3.5 w-3.5" />
              模擬交易沙盒
            </span>
            <span className="text-xs text-slate-500 dark:text-slate-400 truncate">
              獨立虛擬資金帳戶（不影響真實帳本），使用即時報價與您的券商費率結算
            </span>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => refreshMutation.mutate()}
              disabled={refreshMutation.isPending}
              className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-700 disabled:opacity-50 transition"
            >
              <RefreshCw
                className={`h-3.5 w-3.5 ${refreshMutation.isPending ? 'animate-spin' : ''}`}
              />
              刷新模擬報價
            </button>
            {!isViewer && (
              <button
                type="button"
                onClick={() => {
                  setShowCapitalPanel((v) => !v)
                  setConfirmReset(false)
                }}
                className={`inline-flex items-center gap-1.5 rounded-xl border px-3 py-1.5 text-xs font-medium transition ${
                  showCapitalPanel
                    ? 'border-blue-500 bg-blue-600 text-white'
                    : 'border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-700'
                }`}
              >
                <Coins className="h-3.5 w-3.5" />
                資金 / 重置
              </button>
            )}
          </div>
        </div>

        {/* Expandable Capital Management & Reset Panel */}
        {showCapitalPanel && !isViewer && (
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3 pt-2 border-t border-slate-200/80 dark:border-slate-800">
            {/* Deposit / Withdraw */}
            <div className="rounded-xl bg-slate-50 dark:bg-slate-900/60 p-3 space-y-2.5">
              <div className="text-xs font-bold text-slate-700 dark:text-slate-200">
                追加 / 提領模擬資金（不影響損益計算）
              </div>
              <div className="flex flex-wrap gap-1.5">
                {[100_000, 500_000, 1_000_000, -100_000].map((amt) => (
                  <button
                    key={amt}
                    type="button"
                    disabled={cashAdjustMutation.isPending}
                    onClick={() => cashAdjustMutation.mutate(amt)}
                    className="rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 px-2.5 py-1 text-xs font-semibold tabular-nums hover:border-blue-500 transition"
                  >
                    {amt > 0 ? `+${amt / 10000}萬` : `${amt / 10000}萬`}
                  </button>
                ))}
              </div>
              <div className="flex items-center gap-2">
                <input
                  type="number"
                  step="10000"
                  value={cashAdjustStr}
                  onChange={(e) => setCashAdjustStr(e.target.value)}
                  placeholder="正數入金、負數出金 (TWD)"
                  className="flex-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 py-1.5 text-xs font-semibold tabular-nums"
                />
                <button
                  type="button"
                  disabled={cashAdjustMutation.isPending}
                  onClick={() => {
                    const val = Number(cashAdjustStr)
                    if (Number.isFinite(val) && val !== 0) cashAdjustMutation.mutate(val)
                  }}
                  className="rounded-lg bg-blue-600 hover:bg-blue-700 px-3 py-1.5 text-xs font-semibold text-white disabled:opacity-50"
                >
                  調整資金
                </button>
              </div>
            </div>

            {/* Reset Account */}
            <div className="rounded-xl border border-amber-500/30 bg-amber-500/5 p-3 space-y-2.5">
              <div className="text-xs font-bold text-amber-700 dark:text-amber-300">
                重置模擬帳戶（清空所有模擬持倉與紀錄）
              </div>
              <div className="flex flex-wrap gap-1.5">
                {RESET_CASH_PRESETS.map((p) => (
                  <button
                    key={p.value}
                    type="button"
                    onClick={() => setResetCashStr(String(p.value))}
                    className={`rounded-lg border px-2 py-1 text-xs font-semibold tabular-nums transition ${
                      Number(resetCashStr) === p.value
                        ? 'border-amber-500 bg-amber-500/20 text-amber-700 dark:text-amber-300'
                        : 'border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-600 dark:text-slate-300'
                    }`}
                  >
                    {p.label}
                  </button>
                ))}
              </div>
              <div className="flex items-center gap-2">
                <input
                  type="number"
                  min="10000"
                  step="100000"
                  value={resetCashStr}
                  onChange={(e) => setResetCashStr(e.target.value)}
                  className="flex-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 py-1.5 text-xs font-semibold tabular-nums"
                />
                {!confirmReset ? (
                  <button
                    type="button"
                    onClick={() => setConfirmReset(true)}
                    className="inline-flex items-center gap-1 rounded-lg border border-red-500/40 bg-red-500/10 px-3 py-1.5 text-xs font-semibold text-red-600 dark:text-red-400 hover:bg-red-500/20"
                  >
                    <RotateCcw className="h-3.5 w-3.5" />
                    重置帳戶
                  </button>
                ) : (
                  <button
                    type="button"
                    disabled={resetMutation.isPending}
                    onClick={() => {
                      const val = parsePositive(resetCashStr, 1_000_000)
                      resetMutation.mutate(Math.max(10_000, val))
                    }}
                    className="rounded-lg bg-red-600 hover:bg-red-700 px-3 py-1.5 text-xs font-semibold text-white"
                  >
                    {resetMutation.isPending ? '重置中...' : '確認清空重置'}
                  </button>
                )}
              </div>
            </div>
          </div>
        )}

        {/* Toast Feedback */}
        {feedback && (
          <div
            className={`flex items-center justify-between gap-2 rounded-xl px-3 py-2 text-xs font-medium ${
              feedback.type === 'success'
                ? 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 border border-emerald-500/25'
                : 'bg-red-500/10 text-red-600 dark:text-red-400 border border-red-500/25'
            }`}
          >
            <div className="flex items-center gap-2 min-w-0">
              {feedback.type === 'success' ? (
                <CheckCircle2 className="h-4 w-4 shrink-0" />
              ) : (
                <AlertCircle className="h-4 w-4 shrink-0" />
              )}
              <span className="truncate">{feedback.text}</span>
            </div>
            <button
              type="button"
              onClick={() => setFeedback(null)}
              className="text-[11px] opacity-70 hover:opacity-100 shrink-0"
            >
              關閉
            </button>
          </div>
        )}
      </div>

      {/* 4 Hero KPI Cards */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <div className="kpi-card">
          <div className="kpi-label">
            <span>模擬總資產 (TWD)</span>
            <Wallet className="h-4 w-4 text-blue-500" />
          </div>
          <div className="kpi-value">{formatMoney(paper.total_equity_twd, 'TWD', 0)}</div>
          <div className="kpi-sub">
            持股 {investedRatioPct.toFixed(0)}% · 現金 {cashRatioPct.toFixed(0)}%
          </div>
          <div className="mt-1.5 h-1.5 w-full rounded-full bg-slate-100 dark:bg-slate-800 overflow-hidden">
            <div
              className="h-full bg-blue-600 rounded-full transition-all"
              style={{ width: `${Math.min(100, investedRatioPct)}%` }}
            />
          </div>
        </div>

        <div className="kpi-card">
          <div className="kpi-label">
            <span>模擬總損益（含費稅）</span>
            <span className={`rounded-full px-2 py-0.5 text-[10px] font-bold ${pnlBadge(paper.total_return_pct)}`}>
              {formatPct(paper.total_return_pct)}
            </span>
          </div>
          <div className={`kpi-value ${pnlText(paper.total_pnl_twd)}`}>
            {formatSignedMoney(paper.total_pnl_twd, 'TWD', 0)}
          </div>
          <div className="kpi-sub">
            投入本金 {formatMoney(paper.initial_cash_twd, 'TWD', 0)}
          </div>
        </div>

        <div className="kpi-card">
          <div className="kpi-label">
            <span>未實現 / 已實現損益</span>
            {paper.win_rate_pct !== null && (
              <span className="text-[10px] font-semibold text-indigo-600 dark:text-indigo-400">
                勝率 {paper.win_rate_pct.toFixed(0)}%
              </span>
            )}
          </div>
          <div className={`kpi-value ${pnlText(paper.unrealized_pnl_twd)}`}>
            {formatSignedMoney(paper.unrealized_pnl_twd, 'TWD', 0)}
          </div>
          <div className="kpi-sub">
            已實現{' '}
            <span className={`font-semibold ${pnlText(paper.realized_pnl_twd)}`}>
              {formatSignedMoney(paper.realized_pnl_twd, 'TWD', 0)}
            </span>
            {paper.closed_trades_count > 0 && (
              <span>
                {' '}
                · {paper.win_trades_count}勝{paper.loss_trades_count}負
              </span>
            )}
          </div>
        </div>

        <div className="kpi-card">
          <div className="kpi-label">
            <span>可用虛擬現金 (TWD)</span>
            {paper.day_change_twd >= 0 ? (
              <TrendingUp className="h-4 w-4 text-slate-400" />
            ) : (
              <TrendingDown className="h-4 w-4 text-slate-400" />
            )}
          </div>
          <div className="kpi-value">{formatMoney(paper.cash_twd, 'TWD', 0)}</div>
          <div className="kpi-sub">
            今日{' '}
            <span className={`font-semibold ${pnlText(paper.day_change_twd)}`}>
              {formatSignedMoney(paper.day_change_twd, 'TWD', 0)} ({formatPct(paper.day_change_pct)})
            </span>
          </div>
        </div>
      </div>

      {/* Main 2-Column Workspace */}
      <div className="grid grid-cols-1 xl:grid-cols-12 gap-4 lg:gap-5 items-start">
        {/* Left: Order Ticket */}
        <form onSubmit={handleSubmitOrder} className="xl:col-span-5 card p-4 sm:p-5 space-y-4">
          <div className="flex items-center justify-between gap-2">
            <h2 className="section-title">模擬下單委託</h2>
            <span className="text-[11px] text-slate-400 tabular-nums">
              USD/TWD {liveFx.toFixed(2)}
            </span>
          </div>

          {/* Buy / Sell Segmented Toggle */}
          <div className="grid grid-cols-2 gap-2 p-1 rounded-xl bg-slate-100 dark:bg-slate-800/80">
            <button
              type="button"
              onClick={() => setSide('BUY')}
              className={`rounded-lg py-2 text-xs sm:text-sm font-bold transition ${
                side === 'BUY'
                  ? 'bg-red-600 text-white shadow-sm'
                  : 'text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white'
              }`}
            >
              買進 (BUY)
            </button>
            <button
              type="button"
              onClick={() => setSide('SELL')}
              className={`rounded-lg py-2 text-xs sm:text-sm font-bold transition ${
                side === 'SELL'
                  ? 'bg-emerald-600 text-white shadow-sm'
                  : 'text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white'
              }`}
            >
              賣出 (SELL)
            </button>
          </div>

          {/* Stock Search Box */}
          <div className="relative" ref={searchRef}>
            <label className="block text-xs font-medium text-slate-500 dark:text-slate-400 mb-1">
              搜尋台美股代號 / 名稱
            </label>
            <div className="relative">
              <Search className="h-4 w-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={searchQuery}
                onFocus={() => setSearchOpen(true)}
                onChange={(e) => {
                  setSearchQuery(e.target.value)
                  setSearchOpen(true)
                }}
                placeholder="輸入 2330、0050、NVDA、TSLA、台積電..."
                className="w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 pl-9 pr-9 py-2 text-xs sm:text-sm"
              />
              {(searchLoading || quoteLoading) && (
                <Loader2 className="h-4 w-4 text-blue-500 animate-spin absolute right-3 top-1/2 -translate-y-1/2" />
              )}
            </div>

            {searchOpen && searchQuery.trim() && (
              <div className="absolute left-0 right-0 mt-1 z-30 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 shadow-lg max-h-56 overflow-y-auto divide-y divide-slate-100 dark:divide-slate-800">
                {searchResults.length === 0 ? (
                  <div className="px-3 py-2.5 text-xs text-slate-400">
                    {searchLoading ? '搜尋中...' : '查無相符標的，可直接在下方輸入代號'}
                  </div>
                ) : (
                  searchResults.map((item) => (
                    <button
                      key={`${item.market}-${item.symbol}`}
                      type="button"
                      onClick={() => handlePickSearchItem(item)}
                      className="w-full flex items-center justify-between gap-2 px-3 py-2 text-left text-xs hover:bg-slate-50 dark:hover:bg-slate-800"
                    >
                      <div className="flex items-center gap-2 min-w-0">
                        <span className="font-bold">{item.symbol}</span>
                        <span className="text-slate-500 truncate">{item.name}</span>
                      </div>
                      <span className="rounded bg-slate-100 dark:bg-slate-800 px-1.5 py-0.5 text-[10px] font-semibold text-slate-500 shrink-0">
                        {item.market}
                      </span>
                    </button>
                  ))
                )}
              </div>
            )}
          </div>

          {/* Quick Pick Pills (Paper Holdings in SELL mode, Popular / Real Holdings in BUY mode) */}
          <div className="flex flex-wrap gap-1.5">
            {side === 'SELL' ? (
              paper.holdings.length > 0 ? (
                paper.holdings.map((h) => (
                  <button
                    key={`${h.market}-${h.symbol}`}
                    type="button"
                    onClick={() => prefillFromPaperHolding(h, 'SELL')}
                    className={`rounded-lg border px-2 py-1 text-[11px] font-semibold transition ${
                      symbol === h.symbol && market === h.market
                        ? 'border-emerald-500 bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                        : 'border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 text-slate-600 dark:text-slate-300 hover:border-emerald-500'
                    }`}
                  >
                    {h.symbol} ({formatNumber(h.quantity, h.market === 'US' ? 2 : 0)}股)
                  </button>
                ))
              ) : (
                <span className="text-[11px] text-slate-400">目前尚無模擬持倉可賣出</span>
              )
            ) : (
              <>
                {QUICK_POPULAR_STOCKS.map((s) => (
                  <button
                    key={s.symbol}
                    type="button"
                    onClick={() => {
                      setSymbol(s.symbol)
                      setStockName(s.name)
                      setMarket(s.market)
                      setIsEtf(s.is_etf)
                      setQuantityStr(s.market === 'TW' ? '1000' : '10')
                      void fetchLiveQuote(s.symbol, s.market)
                    }}
                    className={`rounded-lg border px-2 py-1 text-[11px] font-semibold transition ${
                      symbol === s.symbol
                        ? 'border-blue-500 bg-blue-500/15 text-blue-700 dark:text-blue-300'
                        : 'border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 text-slate-600 dark:text-slate-300 hover:border-blue-500'
                    }`}
                  >
                    {s.symbol} {s.name}
                  </button>
                ))}
                {realHoldings
                  .filter(
                    (rh) => !QUICK_POPULAR_STOCKS.some((q) => q.symbol === rh.symbol.toUpperCase())
                  )
                  .slice(0, 3)
                  .map((rh) => (
                    <button
                      key={`real-${rh.account_id}-${rh.symbol}`}
                      type="button"
                      onClick={() => {
                        setSymbol(rh.symbol)
                        setStockName(rh.name)
                        setMarket(rh.market)
                        setIsEtf(inferIsTwEtf(rh.symbol, rh.market))
                        setLiveQuotedPrice(rh.current_price)
                        setLivePrevClose(rh.prev_close)
                        setPriceStr(formatPriceStr(rh.current_price, rh.market))
                        setQuantityStr(rh.market === 'TW' ? '1000' : '10')
                      }}
                      className="rounded-lg border border-indigo-500/30 bg-indigo-500/10 px-2 py-1 text-[11px] font-semibold text-indigo-700 dark:text-indigo-300 hover:bg-indigo-500/20"
                    >
                      {rh.symbol}
                    </button>
                  ))}
              </>
            )}
          </div>

          {/* Selected Symbol + Market + Live Quote Action */}
          <div className="grid grid-cols-12 gap-2.5 items-end">
            <div className="col-span-5">
              <label className="block text-xs font-medium text-slate-500 dark:text-slate-400 mb-1">
                標的代號
              </label>
              <input
                type="text"
                value={symbol}
                onChange={(e) => {
                  const val = e.target.value.toUpperCase()
                  setSymbol(val)
                  setStockName('')
                  const inferredMkt = /^\d{4,6}[A-Z]?$/.test(val.trim()) ? 'TW' : 'US'
                  if (val.trim()) {
                    setMarket(inferredMkt)
                    setIsEtf(inferIsTwEtf(val, inferredMkt))
                  }
                }}
                placeholder="2330 / NVDA"
                className="w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 px-3 py-2 text-sm font-bold uppercase"
              />
            </div>

            <div className="col-span-4">
              <label className="block text-xs font-medium text-slate-500 dark:text-slate-400 mb-1">
                市場
              </label>
              <div className="seg w-full grid grid-cols-2">
                <button
                  type="button"
                  onClick={() => {
                    setMarket('TW')
                    setIsEtf(inferIsTwEtf(symbol, 'TW'))
                  }}
                  className={`seg-btn text-center ${market === 'TW' ? 'seg-btn-active' : ''}`}
                >
                  台股
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setMarket('US')
                    setIsEtf(false)
                  }}
                  className={`seg-btn text-center ${market === 'US' ? 'seg-btn-active' : ''}`}
                >
                  美股
                </button>
              </div>
            </div>

            <div className="col-span-3">
              <button
                type="button"
                disabled={quoteLoading || !symbol.trim()}
                onClick={() => void fetchLiveQuote(symbol, market)}
                className="w-full rounded-xl border border-blue-500/40 bg-blue-500/10 hover:bg-blue-500/20 px-2 py-2 text-xs font-semibold text-blue-600 dark:text-blue-400 disabled:opacity-50 transition"
              >
                {quoteLoading ? '查詢中' : '抓即時價'}
              </button>
            </div>
          </div>

          {/* Active Ticker Live Info Bar */}
          {(stockName || liveQuotedPrice !== null) && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-slate-50 dark:bg-slate-900/60 px-3 py-2 text-xs tabular-nums">
              <div className="font-semibold text-slate-700 dark:text-slate-200 truncate">
                {symbol} {stockName && stockName !== symbol ? stockName : ''}
                {market === 'TW' && (
                  <label className="ml-2.5 inline-flex items-center gap-1 text-[11px] font-normal text-slate-500 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={isEtf}
                      onChange={(e) => setIsEtf(e.target.checked)}
                      className="rounded border-slate-300"
                    />
                    ETF (0.1%稅)
                  </label>
                )}
              </div>
              {liveQuotedPrice !== null && (
                <div className="flex items-center gap-1.5">
                  <span className="text-slate-400">市價</span>
                  <span className="font-bold">
                    {formatMoney(liveQuotedPrice, currency, 2, true)}
                  </span>
                  {livePrevClose && livePrevClose > 0 && (
                    <span
                      className={`font-semibold ${pnlText(
                        ((liveQuotedPrice - livePrevClose) / livePrevClose) * 100
                      )}`}
                    >
                      ({formatPct(((liveQuotedPrice - livePrevClose) / livePrevClose) * 100)})
                    </span>
                  )}
                </div>
              )}
            </div>
          )}

          {/* Price & Quantity */}
          <div className="grid grid-cols-2 gap-3">
            <div>
              <div className="flex items-center justify-between mb-1">
                <label className="text-xs font-medium text-slate-500 dark:text-slate-400">
                  委託成交價 ({currency})
                </label>
                {liveQuotedPrice !== null && (
                  <button
                    type="button"
                    onClick={() => setPriceStr(formatPriceStr(liveQuotedPrice, market))}
                    className="text-[10px] font-semibold text-blue-600 dark:text-blue-400 hover:underline"
                  >
                    套用市價
                  </button>
                )}
              </div>
              <input
                type="number"
                min="0"
                step="any"
                value={priceStr}
                onChange={(e) => setPriceStr(e.target.value)}
                placeholder="輸入價格或抓即時價"
                className="w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 px-3 py-2 text-sm font-bold tabular-nums"
              />
            </div>

            <div>
              <div className="flex items-center justify-between mb-1">
                <label className="text-xs font-medium text-slate-500 dark:text-slate-400">
                  委託股數
                </label>
                {side === 'SELL' ? (
                  <span className="text-[11px] text-slate-400 tabular-nums">
                    可賣 {formatNumber(orderPreview.heldQty, market === 'US' ? 4 : 0)}
                  </span>
                ) : market === 'TW' ? (
                  <span className="text-[11px] text-slate-400 tabular-nums">
                    {formatNumber(orderPreview.qty / 1000, 3)} 張
                  </span>
                ) : null}
              </div>
              <input
                type="number"
                min="0"
                step={market === 'US' ? '0.01' : '1'}
                value={quantityStr}
                onChange={(e) => setQuantityStr(e.target.value)}
                className="w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 px-3 py-2 text-sm font-bold tabular-nums"
              />
            </div>
          </div>

          {/* Quick Quantity Shortcuts */}
          <div className="flex flex-wrap gap-1.5">
            {side === 'BUY' ? (
              <>
                {(market === 'TW'
                  ? [
                      { label: '100股', q: 100 },
                      { label: '1張', q: 1000 },
                      { label: '2張', q: 2000 },
                      { label: '5張', q: 5000 },
                    ]
                  : [
                      { label: '1股', q: 1 },
                      { label: '5股', q: 5 },
                      { label: '10股', q: 10 },
                      { label: '50股', q: 50 },
                    ]
                ).map((p) => (
                  <button
                    key={p.q}
                    type="button"
                    onClick={() => setQuantityStr(String(p.q))}
                    className="rounded-lg bg-slate-100 dark:bg-slate-800 px-2.5 py-1 text-[11px] font-semibold text-slate-600 dark:text-slate-300 hover:bg-blue-500/15 hover:text-blue-600 dark:hover:text-blue-400"
                  >
                    {p.label}
                  </button>
                ))}
                <button
                  type="button"
                  onClick={handleSetMaxBuyQty}
                  className="rounded-lg border border-blue-500/35 bg-blue-500/10 px-2.5 py-1 text-[11px] font-semibold text-blue-600 dark:text-blue-400 hover:bg-blue-500/20"
                >
                  最大可買
                </button>
              </>
            ) : (
              [
                { label: '25%', r: 0.25 },
                { label: '50%', r: 0.5 },
                { label: '75%', r: 0.75 },
                { label: '全部賣出', r: 1 },
              ].map((opt) => (
                <button
                  key={opt.label}
                  type="button"
                  disabled={orderPreview.heldQty <= 0}
                  onClick={() => {
                    const q =
                      market === 'TW'
                        ? opt.r === 1
                          ? orderPreview.heldQty
                          : Math.floor(orderPreview.heldQty * opt.r)
                        : Number((orderPreview.heldQty * opt.r).toFixed(4))
                    setQuantityStr(String(q))
                  }}
                  className="rounded-lg bg-slate-100 dark:bg-slate-800 px-2.5 py-1 text-[11px] font-semibold text-slate-600 dark:text-slate-300 hover:bg-emerald-500/15 hover:text-emerald-600 disabled:opacity-40"
                >
                  {opt.label}
                </button>
              ))
            )}
          </div>

          {/* US FX + Account Fee Profile + Note */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
            {market === 'US' && (
              <div>
                <label className="block text-[11px] text-slate-500 mb-1">
                  成交匯率 (USD/TWD)
                </label>
                <input
                  type="number"
                  min="1"
                  step="0.05"
                  value={fxStr}
                  onChange={(e) => setFxStr(e.target.value)}
                  className="w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 px-3 py-1.5 text-xs font-semibold tabular-nums"
                />
              </div>
            )}

            {accounts.length > 0 && (
              <div className={market === 'TW' ? 'sm:col-span-2' : ''}>
                <label className="block text-[11px] text-slate-500 mb-1">
                  套用券商費率規則
                </label>
                <select
                  value={selectedAccountId}
                  onChange={(e) => setSelectedAccountId(e.target.value)}
                  className="w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 px-2.5 py-1.5 text-xs"
                >
                  <option value="default">
                    預設券商（{activeAccount?.name || '系統預設'}）
                  </option>
                  {accounts.map((a) => (
                    <option key={a.id} value={String(a.id)}>
                      {a.name}
                    </option>
                  ))}
                </select>
              </div>
            )}
          </div>

          <div>
            <input
              type="text"
              maxLength={200}
              value={note}
              onChange={(e) => setNote(e.target.value)}
              placeholder="交易備註（選填，如：突破前高試單、停利減碼）"
              className="w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 px-3 py-2 text-xs"
            />
          </div>

          {/* Pre-trade Cost Summary */}
          <div className="rounded-xl bg-slate-50 dark:bg-slate-900/70 border border-slate-200/80 dark:border-slate-800 p-3 space-y-1.5 text-xs tabular-nums">
            <div className="flex justify-between">
              <span className="text-slate-500">預估成交金額</span>
              <span className="font-semibold">
                {formatMoney(orderPreview.notionalOrig, currency, market === 'US' ? 2 : 0)}
              </span>
            </div>
            <div className="flex justify-between">
              <span className="text-slate-500">
                預估手續費{side === 'SELL' && market === 'TW' ? ' + 證交稅' : ''}
              </span>
              <span className="font-medium">
                {formatMoney(orderPreview.fee, currency, market === 'US' ? 2 : 0)}
                {side === 'SELL' && market === 'TW'
                  ? ` + ${formatMoney(orderPreview.tax, 'TWD', 0)}`
                  : ''}
              </span>
            </div>
            <div className="flex justify-between border-t border-slate-200/80 dark:border-slate-800 pt-1.5 font-bold text-slate-900 dark:text-white">
              <span>{side === 'BUY' ? '預估扣款總額 (TWD)' : '預估淨入帳 (TWD)'}</span>
              <span>{formatMoney(orderPreview.totalTwd, 'TWD', 0)}</span>
            </div>
            <div className="flex justify-between text-[11px] text-slate-500">
              <span>成交後預估可用現金</span>
              <span
                className={
                  orderPreview.afterCashTwd < 0 ? 'font-bold text-red-500' : 'font-medium'
                }
              >
                {formatMoney(orderPreview.afterCashTwd, 'TWD', 0)}
              </span>
            </div>
          </div>

          {orderPreview.validationError && (
            <div className="flex items-center gap-1.5 text-xs text-red-500 font-medium">
              <AlertCircle className="h-3.5 w-3.5 shrink-0" />
              <span>{orderPreview.validationError}</span>
            </div>
          )}

          <button
            type="submit"
            disabled={isViewer || Boolean(orderPreview.validationError) || orderMutation.isPending}
            className={`w-full rounded-xl py-2.5 text-sm font-bold text-white shadow-sm transition disabled:opacity-50 ${
              side === 'BUY'
                ? 'bg-red-600 hover:bg-red-700'
                : 'bg-emerald-600 hover:bg-emerald-700'
            }`}
          >
            {isViewer
              ? '檢視者唯讀模式（無法模擬下單）'
              : orderMutation.isPending
                ? '送出模擬委託中...'
                : side === 'BUY'
                  ? `執行模擬買進 ${symbol || ''}`
                  : `執行模擬賣出 ${symbol || ''}`}
          </button>
        </form>

        {/* Right: Paper Holdings + P&L Chart + Order History */}
        <div className="xl:col-span-7 space-y-4">
          {/* Paper Holdings Card */}
          <div className="card overflow-hidden">
            <div className="px-4 py-3 border-b border-slate-200/80 dark:border-slate-800 flex items-center justify-between gap-2">
              <h3 className="text-sm font-bold">
                模擬持倉明細（{paper.holdings.length} 檔）
              </h3>
              <span className="text-[11px] text-slate-400 tabular-nums">
                報價時間 {formatDateTime(paper.quotes_updated_at)}
              </span>
            </div>

            {paper.holdings.length === 0 ? (
              <div className="p-8 text-center space-y-1.5">
                <div className="text-sm font-semibold text-slate-600 dark:text-slate-300">
                  目前尚無模擬持倉
                </div>
                <p className="text-xs text-slate-400">
                  在左側搜尋台美股並送出模擬買進委託，即可開始追蹤即時模擬損益！
                </p>
              </div>
            ) : (
              <>
                {/* Desktop Table */}
                <div className="hidden md:block overflow-x-auto">
                  <table className="w-full text-xs sm:text-sm">
                    <thead className="bg-slate-50 dark:bg-slate-800/70 text-[11px] text-slate-500 dark:text-slate-400 border-b border-slate-200 dark:border-slate-800">
                      <tr>
                        <th className="px-3.5 py-2.5 text-left font-medium">標的</th>
                        <th className="px-3 py-2.5 text-right font-medium">股數</th>
                        <th className="px-3 py-2.5 text-right font-medium">均價 / 現價</th>
                        <th className="px-3 py-2.5 text-right font-medium">市值 (TWD)</th>
                        <th className="px-3 py-2.5 text-right font-medium">未實現淨損益</th>
                        <th className="px-3.5 py-2.5 text-right font-medium">操作</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-200/70 dark:divide-slate-800 tabular-nums">
                      {paper.holdings.map((h) => (
                        <tr
                          key={`${h.market}-${h.symbol}`}
                          className="hover:bg-slate-50 dark:hover:bg-slate-800/40 transition"
                        >
                          <td className="px-3.5 py-3">
                            <div className="flex items-center gap-1.5">
                              <span className="font-bold">{h.symbol}</span>
                              <span className="text-xs text-slate-500 truncate max-w-[90px]">
                                {h.name !== h.symbol ? h.name : ''}
                              </span>
                            </div>
                            <span
                              className={`inline-flex mt-0.5 rounded px-1.5 py-0.5 text-[10px] font-semibold ${
                                h.market === 'US'
                                  ? 'bg-indigo-500/15 text-indigo-600 dark:text-indigo-300'
                                  : 'bg-slate-100 dark:bg-slate-800 text-slate-500'
                              }`}
                            >
                              {h.market} · {h.weight_pct.toFixed(1)}%
                            </span>
                          </td>
                          <td className="px-3 py-3 text-right font-medium">
                            {formatNumber(h.quantity, h.market === 'US' ? 4 : 0)}
                          </td>
                          <td className="px-3 py-3 text-right">
                            <div className="text-[11px] text-slate-400">
                              均 {formatMoney(h.avg_cost_orig, h.currency, 2, true)}
                            </div>
                            <div className="font-bold">
                              {formatMoney(h.current_price, h.currency, 2, true)}
                            </div>
                          </td>
                          <td className="px-3 py-3 text-right font-medium">
                            {formatMoney(h.market_value_twd, 'TWD', 0)}
                          </td>
                          <td className="px-3 py-3 text-right">
                            <div className={`font-bold ${pnlText(h.unrealized_pnl_twd)}`}>
                              {formatSignedMoney(h.unrealized_pnl_twd, 'TWD', 0)}
                            </div>
                            <div className={`text-[11px] font-semibold ${pnlText(h.unrealized_return_pct)}`}>
                              {formatPct(h.unrealized_return_pct)}
                            </div>
                          </td>
                          <td className="px-3.5 py-3 text-right whitespace-nowrap">
                            <div className="inline-flex items-center gap-1">
                              <button
                                type="button"
                                onClick={() => prefillFromPaperHolding(h, 'BUY')}
                                className="rounded-md bg-red-500/10 hover:bg-red-500/20 px-2 py-1 text-[11px] font-semibold text-red-600 dark:text-red-400"
                              >
                                <Plus className="h-3 w-3 inline -mt-0.5" />
                                買
                              </button>
                              <button
                                type="button"
                                onClick={() => prefillFromPaperHolding(h, 'SELL')}
                                className="rounded-md bg-emerald-500/10 hover:bg-emerald-500/20 px-2 py-1 text-[11px] font-semibold text-emerald-600 dark:text-emerald-400"
                              >
                                賣出
                              </button>
                              <button
                                type="button"
                                onClick={() => onInspectHoldingInCalc(h)}
                                title="帶入單筆買賣細算停利停損"
                                className="rounded-md border border-slate-200 dark:border-slate-700 px-1.5 py-1 text-[11px] text-blue-600 dark:text-blue-400 hover:bg-blue-500/10"
                              >
                                <ArrowRight className="h-3 w-3" />
                              </button>
                            </div>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>

                {/* Mobile Cards */}
                <div className="md:hidden divide-y divide-slate-200/70 dark:divide-slate-800 tabular-nums">
                  {paper.holdings.map((h) => (
                    <div key={`${h.market}-${h.symbol}`} className="p-3.5 space-y-2">
                      <div className="flex items-start justify-between gap-2">
                        <div>
                          <div className="flex items-center gap-1.5">
                            <span className="font-bold text-sm">{h.symbol}</span>
                            <span className="text-xs text-slate-500">
                              {h.name !== h.symbol ? h.name : ''}
                            </span>
                          </div>
                          <div className="text-[11px] text-slate-400">
                            {formatNumber(h.quantity, h.market === 'US' ? 4 : 0)} 股 · 均{' '}
                            {formatMoney(h.avg_cost_orig, h.currency, 2, true)} → 現{' '}
                            {formatMoney(h.current_price, h.currency, 2, true)}
                          </div>
                        </div>
                        <div className="text-right">
                          <div className={`text-sm font-bold ${pnlText(h.unrealized_pnl_twd)}`}>
                            {formatSignedMoney(h.unrealized_pnl_twd, 'TWD', 0)}
                          </div>
                          <div className={`text-[11px] font-semibold ${pnlText(h.unrealized_return_pct)}`}>
                            {formatPct(h.unrealized_return_pct)}
                          </div>
                        </div>
                      </div>
                      <div className="flex items-center justify-between pt-1">
                        <span className="text-xs text-slate-500">
                          市值 {formatMoney(h.market_value_twd, 'TWD', 0)}
                        </span>
                        <div className="flex items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => prefillFromPaperHolding(h, 'BUY')}
                            className="rounded-lg bg-red-500/10 px-2.5 py-1 text-[11px] font-semibold text-red-600 dark:text-red-400"
                          >
                            加碼
                          </button>
                          <button
                            type="button"
                            onClick={() => prefillFromPaperHolding(h, 'SELL')}
                            className="rounded-lg bg-emerald-500/10 px-2.5 py-1 text-[11px] font-semibold text-emerald-600 dark:text-emerald-400"
                          >
                            賣出
                          </button>
                          <button
                            type="button"
                            onClick={() => onInspectHoldingInCalc(h)}
                            className="rounded-lg border border-slate-200 dark:border-slate-700 px-2 py-1 text-[11px] font-semibold text-blue-600 dark:text-blue-400"
                          >
                            細算
                          </button>
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              </>
            )}
          </div>

          {/* Paper Holdings P&L Chart */}
          {holdingsChartData.length > 0 && (
            <div className="card p-4 sm:p-5 space-y-2.5">
              <div className="flex items-center justify-between">
                <h3 className="text-sm font-bold">模擬持倉未實現損益分佈</h3>
                <span className="text-[11px] text-slate-400">TWD</span>
              </div>
              <div className="h-44 w-full">
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart
                    data={holdingsChartData}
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
                      width={54}
                      tickFormatter={(v: number) =>
                        Math.abs(v) >= 10000
                          ? `${(v / 10000).toFixed(1)}萬`
                          : v.toLocaleString('zh-TW')
                      }
                    />
                    <Tooltip
                      cursor={{
                        fill:
                          theme === 'dark' ? 'rgba(148,163,184,0.08)' : 'rgba(15,23,42,0.04)',
                      }}
                      content={({ active, payload }) => {
                        if (!active || !payload || !payload.length) return null
                        const d = payload[0].payload as (typeof holdingsChartData)[number]
                        return (
                          <div className="rounded-xl border border-slate-200 dark:border-slate-700 bg-white/95 dark:bg-slate-900/95 px-3 py-2 text-xs shadow-lg tabular-nums space-y-0.5">
                            <div className="font-bold">
                              {d.symbol} {d.name !== d.symbol ? d.name : ''}
                            </div>
                            <div className={`font-semibold ${pnlText(d.pnlTwd)}`}>
                              未實現：{formatSignedMoney(d.pnlTwd, 'TWD', 0)} ({formatPct(d.retPct)})
                            </div>
                          </div>
                        )
                      }}
                    />
                    <ReferenceLine y={0} stroke={zeroLineColor} strokeWidth={1.2} />
                    <Bar dataKey="pnlTwd" radius={[4, 4, 0, 0]}>
                      {holdingsChartData.map((entry) => (
                        <Cell
                          key={entry.symbol}
                          fill={entry.pnlTwd >= 0 ? upColorHex : downColorHex}
                        />
                      ))}
                    </Bar>
                  </BarChart>
                </ResponsiveContainer>
              </div>
            </div>
          )}

          {/* Paper Order History Card */}
          <div className="card overflow-hidden">
            <div className="px-4 py-3 border-b border-slate-200/80 dark:border-slate-800 flex items-center justify-between gap-2">
              <h3 className="text-sm font-bold">
                模擬成交紀錄（{paper.total_orders_count} 筆）
              </h3>
              {paper.orders.length > 10 && (
                <button
                  type="button"
                  onClick={() => setShowAllOrders((v) => !v)}
                  className="text-xs font-semibold text-blue-600 dark:text-blue-400 hover:underline"
                >
                  {showAllOrders ? '收合為最近 10 筆' : `展開全部 (${paper.orders.length})`}
                </button>
              )}
            </div>

            {visibleOrders.length === 0 ? (
              <div className="p-6 text-center text-xs text-slate-400">
                尚無模擬成交紀錄
              </div>
            ) : (
              <div className="divide-y divide-slate-200/70 dark:divide-slate-800 tabular-nums">
                {visibleOrders.map((ord) => (
                  <div
                    key={ord.id}
                    className="px-4 py-3 flex items-start sm:items-center justify-between gap-3 text-xs hover:bg-slate-50/80 dark:hover:bg-slate-800/40 transition"
                  >
                    <div className="space-y-0.5 min-w-0">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span
                          className={`rounded-md px-1.5 py-0.5 text-[10px] font-bold ${
                            ord.side === 'BUY'
                              ? 'bg-red-500/15 text-red-600 dark:text-red-400'
                              : 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400'
                          }`}
                        >
                          {ord.side === 'BUY' ? '買進' : '賣出'}
                        </span>
                        <span className="font-bold text-slate-900 dark:text-white">
                          {ord.symbol}
                        </span>
                        <span className="text-slate-500 truncate max-w-[110px]">
                          {ord.name !== ord.symbol ? ord.name : ''}
                        </span>
                        <span className="text-slate-400">
                          {formatNumber(ord.quantity, ord.market === 'US' ? 4 : 0)} 股 @{' '}
                          {formatMoney(ord.price, ord.currency, 2, true)}
                        </span>
                      </div>
                      <div className="text-[11px] text-slate-400 flex flex-wrap items-center gap-x-2">
                        <span>{formatDateTime(ord.executed_at)}</span>
                        <span>
                          費稅 {formatMoney(ord.fee + ord.tax, ord.currency, ord.market === 'US' ? 2 : 0)}
                        </span>
                        {ord.note && <span className="text-slate-500">· {ord.note}</span>}
                      </div>
                    </div>

                    <div className="flex items-center gap-2.5 shrink-0">
                      <div className="text-right">
                        <div className="font-semibold text-slate-800 dark:text-slate-100">
                          {ord.side === 'BUY' ? '-' : '+'}
                          {formatMoney(ord.total_twd, 'TWD', 0)}
                        </div>
                        {ord.realized_pnl_twd !== null && (
                          <div className={`text-[11px] font-bold ${pnlText(ord.realized_pnl_twd)}`}>
                            損益 {formatSignedMoney(ord.realized_pnl_twd, 'TWD', 0)}
                          </div>
                        )}
                      </div>
                      {!isViewer && (
                        <button
                          type="button"
                          disabled={deleteOrderMutation.isPending}
                          onClick={() => deleteOrderMutation.mutate(ord.id)}
                          title="撤銷此筆模擬紀錄"
                          className="rounded-lg p-1.5 text-slate-400 hover:text-red-500 hover:bg-red-500/10 transition"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
