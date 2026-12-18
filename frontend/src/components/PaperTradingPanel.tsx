import React, { useEffect, useMemo, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  AlertCircle,
  AlertTriangle,
  ArrowRight,
  CandlestickChart,
  CheckCircle2,
  Loader2,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Trash2,
  TrendingDown,
  TrendingUp,
} from 'lucide-react'
import {
  Bar,
  BarChart,
  CartesianGrid,
  Legend,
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
  PaperHoldingStatus,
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

const STATUS_BADGE: Record<PaperHoldingStatus, { label: string; cls: string }> = {
  NEW: {
    label: '新增',
    cls: 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border-emerald-500/30',
  },
  ADDED: {
    label: '加碼',
    cls: 'bg-blue-500/15 text-blue-700 dark:text-blue-300 border-blue-500/30',
  },
  REDUCED: {
    label: '減碼',
    cls: 'bg-amber-500/15 text-amber-700 dark:text-amber-300 border-amber-500/30',
  },
  CLOSED: {
    label: '模擬清倉',
    cls: 'bg-purple-500/15 text-purple-700 dark:text-purple-300 border-purple-500/30',
  },
  UNCHANGED: {
    label: '未變動',
    cls: 'bg-slate-200/70 dark:bg-slate-800 text-slate-500 dark:text-slate-400 border-slate-300/60 dark:border-slate-700',
  },
}

function parsePositive(raw: string, fallback = 0): number {
  const n = Number(raw)
  return Number.isFinite(n) && n >= 0 ? n : fallback
}

function formatPriceStr(val: number, market: 'TW' | 'US'): string {
  if (!Number.isFinite(val) || val <= 0) return ''
  const decimals = market === 'US' ? 2 : val >= 100 ? 1 : 2
  return String(Number(val.toFixed(decimals)))
}

function formatSignedDeltaPct(val: number, suffix = '%'): string {
  if (!Number.isFinite(val) || Math.abs(val) < 0.005) return `0.00${suffix}`
  return `${val > 0 ? '+' : ''}${val.toFixed(2)}${suffix}`
}

export const PaperTradingPanel: React.FC<PaperTradingPanelProps> = ({
  accounts,
  defaultAccount,
  realHoldings,
  onInspectHoldingInCalc,
}) => {
  const queryClient = useQueryClient()
  const { status, actingUser } = useAuth()
  const isViewer = Boolean(status?.is_viewer) && !status?.is_admin && Boolean(actingUser)
  const { theme } = useTheme()
  const { pnlText, pnlBadge, upColorHex, refetchIntervalMs } = usePreferences()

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
  const [symbol, setSymbol] = useState<string>('')
  const [stockName, setStockName] = useState<string>('')
  const [market, setMarket] = useState<'TW' | 'US'>('TW')
  const [isEtf, setIsEtf] = useState<boolean>(false)
  const [quantityStr, setQuantityStr] = useState<string>('1000')
  const [priceStr, setPriceStr] = useState<string>('')
  const [liveQuotedPrice, setLiveQuotedPrice] = useState<number | null>(null)
  const [fxStr, setFxStr] = useState<string>('')
  const [selectedAccountId, setSelectedAccountId] = useState<string>('default')
  const [note, setNote] = useState<string>('')

  // View State
  const [holdingsFilter, setHoldingsFilter] = useState<'all' | 'changed'>('all')
  const [chartMetric, setChartMetric] = useState<'weight' | 'pnl'>('weight')
  const [confirmReset, setConfirmReset] = useState<boolean>(false)
  const [showAllOrders, setShowAllOrders] = useState<boolean>(false)

  // Search Dropdown State
  const [searchQuery, setSearchQuery] = useState<string>('')
  const [searchResults, setSearchResults] = useState<StockSearchItem[]>([])
  const [searchOpen, setSearchOpen] = useState<boolean>(false)
  const [searchLoading, setSearchLoading] = useState<boolean>(false)
  const [quoteLoading, setQuoteLoading] = useState<boolean>(false)
  const searchRef = useRef<HTMLDivElement | null>(null)
  const formRef = useRef<HTMLDivElement | null>(null)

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
      setPriceStr(formatPriceStr(q.price, q.market))
      if (q.usd_twd_rate > 0) setFxStr(q.usd_twd_rate.toFixed(2))
      setFeedback(null)
    } catch (err) {
      setLiveQuotedPrice(null)
      setFeedback({
        type: 'error',
        text: err instanceof Error ? err.message : '查無即時市價，請手動輸入價格',
      })
    } finally {
      setQuoteLoading(false)
    }
  }

  // Initialize selected ticker from user's largest holding once paper summary loads
  const initSelectedRef = useRef(false)
  useEffect(() => {
    if (initSelectedRef.current || !paper) return
    initSelectedRef.current = true
    const firstHolding =
      paper.holdings.find((h) => h.quantity > 0) ?? paper.holdings[0] ?? null
    if (firstHolding) {
      setSymbol(firstHolding.symbol)
      setStockName(firstHolding.name)
      setMarket(firstHolding.market)
      setIsEtf(firstHolding.is_etf)
      setLiveQuotedPrice(firstHolding.current_price)
      setPriceStr(formatPriceStr(firstHolding.current_price, firstHolding.market))
      setQuantityStr(firstHolding.market === 'US' ? '10' : '1000')
    } else if (realHoldings.length > 0) {
      const rh = realHoldings[0]
      setSymbol(rh.symbol)
      setStockName(rh.name)
      setMarket(rh.market)
      setIsEtf(inferIsTwEtf(rh.symbol, rh.market))
      setLiveQuotedPrice(rh.current_price)
      setPriceStr(formatPriceStr(rh.current_price, rh.market))
      setQuantityStr(rh.market === 'US' ? '10' : '1000')
    } else {
      setSymbol('2330')
      setStockName('台積電')
      setMarket('TW')
      setIsEtf(false)
      setQuantityStr('1000')
      void fetchLiveQuote('2330', 'TW')
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [paper])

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

  const activeHolding = useMemo<PaperHoldingRead | null>(() => {
    const clean = symbol.trim().toUpperCase().replace(/\.TWO?$/, '')
    if (!clean) return null
    return (
      paper?.holdings.find((h) => h.symbol.toUpperCase() === clean && h.market === market) ?? null
    )
  }, [paper?.holdings, symbol, market])

  // Mutations
  const refreshMutation = useMutation({
    mutationFn: () => api.getPaperSummary(true),
    onSuccess: (data) => {
      queryClient.setQueryData(['paper-summary'], data)
      setFeedback({ type: 'success', text: '已刷新持倉與模擬即時報價' })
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
          ? `已加入模擬${vars.side === 'BUY' ? '買進' : '賣出'}：${latest.symbol} ${formatNumber(
              latest.quantity,
              latest.market === 'US' ? 4 : 0
            )} 股 @ ${formatMoney(latest.price, latest.currency, 2, true)}${
              latest.realized_pnl_twd !== null
                ? `（預估已實現 ${formatSignedMoney(latest.realized_pnl_twd, 'TWD', 0)}）`
                : ''
            }`
          : '已加入模擬交易',
      })
    },
    onError: (err) => {
      setFeedback({
        type: 'error',
        text: err instanceof Error ? err.message : '加入模擬交易失敗',
      })
    },
  })

  const deleteOrderMutation = useMutation({
    mutationFn: (orderId: string) => api.deletePaperOrder(orderId),
    onSuccess: (data) => {
      queryClient.setQueryData(['paper-summary'], data)
      setFeedback({ type: 'success', text: '已移除該筆模擬交易，持倉影響已重新計算' })
    },
    onError: (err) => {
      setFeedback({
        type: 'error',
        text: err instanceof Error ? err.message : '移除失敗',
      })
    },
  })

  const resetMutation = useMutation({
    mutationFn: () => api.resetPaperAccount(),
    onSuccess: (data) => {
      queryClient.setQueryData(['paper-summary'], data)
      setConfirmReset(false)
      setHoldingsFilter('all')
      setFeedback({
        type: 'success',
        text: '已清空所有模擬交易，還原為目前實際持倉基準',
      })
    },
    onError: (err) => {
      setFeedback({
        type: 'error',
        text: err instanceof Error ? err.message : '清空失敗',
      })
    },
  })

  // Live Pre-Trade Impact Preview (before clicking submit)
  const orderPreview = useMemo(() => {
    const qty = parsePositive(quantityStr, 0)
    const px = parsePositive(priceStr, 0)
    const fx = market === 'US' ? parsePositive(fxStr, liveFx) || liveFx : 1
    const cfg = buildFeeConfigFromAccount(activeAccount, market, isEtf, false)
    const { fee, tax } =
      qty > 0 && px > 0 ? calculateTradeFeeAndTax(side, qty, px, cfg) : { fee: 0, tax: 0 }
    const grossOrig = qty * px
    const netOrig = side === 'BUY' ? grossOrig + fee : Math.max(0, grossOrig - fee - tax)
    const totalTwd = netOrig * fx
    const feeTwd = fee * fx
    const taxTwd = tax * fx

    const curQty = activeHolding?.quantity ?? 0
    const curAvgOrig = activeHolding?.avg_cost_orig ?? 0
    const curCostTwd = activeHolding?.total_cost_twd ?? 0
    const curMvTwd = activeHolding?.market_value_twd ?? 0
    const curPrice = activeHolding?.current_price || liveQuotedPrice || px
    const portfolioMvTwd = paper?.simulated.total_market_value_twd ?? 0
    const curWeightPct = activeHolding?.weight_pct ?? 0

    const sellExceedsHolding = side === 'SELL' && qty > curQty + 1e-6

    let afterQty = curQty
    let afterAvgOrig = curAvgOrig
    let afterWeightPct = curWeightPct
    let estOrderRealizedTwd: number | null = null

    if (qty > 0 && px > 0 && !sellExceedsHolding) {
      if (side === 'BUY') {
        afterQty = curQty + qty
        afterAvgOrig = afterQty > 0 ? (curQty * curAvgOrig + qty * px) / afterQty : px
        const addMvTwd = qty * curPrice * fx
        const afterPortfolioMv = portfolioMvTwd + addMvTwd
        afterWeightPct = afterPortfolioMv > 0 ? ((curMvTwd + addMvTwd) / afterPortfolioMv) * 100 : 0
      } else {
        afterQty = Math.max(0, curQty - qty)
        afterAvgOrig = afterQty > 0 ? curAvgOrig : 0
        const removeMvTwd = qty * curPrice * fx
        const afterPortfolioMv = Math.max(0, portfolioMvTwd - removeMvTwd)
        afterWeightPct =
          afterPortfolioMv > 0 && afterQty > 0
            ? (Math.max(0, curMvTwd - removeMvTwd) / afterPortfolioMv) * 100
            : 0
        if (curQty > 0) {
          const avgCostTwdPerShare = curCostTwd / curQty
          estOrderRealizedTwd = totalTwd - avgCostTwdPerShare * qty
        }
      }
    }

    const avgChangePct =
      curAvgOrig > 0 && afterQty > 0 ? ((afterAvgOrig - curAvgOrig) / curAvgOrig) * 100 : 0

    return {
      qty,
      px,
      fx,
      fee,
      tax,
      feeTwd,
      taxTwd,
      totalTwd,
      curQty,
      curAvgOrig,
      curWeightPct,
      afterQty,
      afterAvgOrig,
      avgChangePct,
      afterWeightPct,
      estOrderRealizedTwd,
      sellExceedsHolding,
      canSubmit:
        !isViewer &&
        symbol.trim().length > 0 &&
        qty > 0 &&
        px > 0 &&
        !sellExceedsHolding &&
        !orderMutation.isPending,
    }
  }, [
    quantityStr,
    priceStr,
    fxStr,
    liveFx,
    market,
    activeAccount,
    isEtf,
    side,
    activeHolding,
    liveQuotedPrice,
    paper?.simulated.total_market_value_twd,
    isViewer,
    symbol,
    orderMutation.isPending,
  ])

  const selectHoldingForOrder = (h: PaperHoldingRead, targetSide?: 'BUY' | 'SELL') => {
    setSymbol(h.symbol)
    setStockName(h.name)
    setMarket(h.market)
    setIsEtf(h.is_etf)
    setLiveQuotedPrice(h.current_price)
    setPriceStr(formatPriceStr(h.current_price, h.market))
    if (h.market === 'US' && h.fx_rate > 0) setFxStr(h.fx_rate.toFixed(2))
    if (targetSide) setSide(targetSide)
    if (targetSide === 'SELL') {
      const half = h.market === 'TW' ? Math.max(1, Math.floor(h.quantity / 2)) : Number((h.quantity / 2).toFixed(4))
      setQuantityStr(String(h.quantity > 0 ? half : 0))
    } else if (targetSide === 'BUY') {
      setQuantityStr(h.market === 'US' ? '10' : '1000')
    }
    setSearchOpen(false)
    setSearchQuery('')
    setFeedback(null)
    formRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
  }

  const selectStockSearchItem = (item: {
    symbol: string
    name: string
    market: 'TW' | 'US'
    is_etf: boolean
  }) => {
    setSymbol(item.symbol)
    setStockName(item.name)
    setMarket(item.market)
    setIsEtf(item.is_etf)
    setQuantityStr(item.market === 'US' ? '10' : '1000')
    setSearchOpen(false)
    setSearchQuery('')
    void fetchLiveQuote(item.symbol, item.market)
  }

  const applyPriceOffset = (pctOffset: number) => {
    const base = liveQuotedPrice ?? activeHolding?.current_price ?? parsePositive(priceStr, 0)
    if (base <= 0) return
    setPriceStr(formatPriceStr(base * (1 + pctOffset / 100), market))
  }

  const handleSubmitOrder = (e: React.FormEvent) => {
    e.preventDefault()
    if (!orderPreview.canSubmit) return
    orderMutation.mutate({
      side,
      symbol: symbol.trim().toUpperCase(),
      name: stockName.trim() || undefined,
      market,
      is_etf: isEtf,
      quantity: orderPreview.qty,
      price: orderPreview.px,
      fx_rate: market === 'US' ? orderPreview.fx : 1,
      account_id: activeAccount?.id ?? undefined,
      note: note.trim() || undefined,
    })
  }

  const visibleHoldings = useMemo(() => {
    const list = paper?.holdings ?? []
    if (holdingsFilter === 'changed') {
      return list.filter((h) => h.status !== 'UNCHANGED')
    }
    return list
  }, [paper?.holdings, holdingsFilter])

  const comparisonChartData = useMemo(() => {
    const list = paper?.holdings ?? []
    return list.slice(0, 10).map((h) => ({
      name: h.symbol,
      fullName: `${h.symbol} ${h.name}`,
      status: h.status,
      beforeWeight: Number(h.baseline_weight_pct.toFixed(2)),
      afterWeight: Number(h.weight_pct.toFixed(2)),
      beforePnl: Math.round(h.baseline_unrealized_pnl_twd),
      afterPnl: Math.round(h.unrealized_pnl_twd),
    }))
  }, [paper?.holdings])

  const displayedOrders = useMemo(() => {
    const list = paper?.orders ?? []
    return showAllOrders ? list : list.slice(0, 10)
  }, [paper?.orders, showAllOrders])

  const axisColor = theme === 'dark' ? '#94a3b8' : '#64748b'
  const gridColor = theme === 'dark' ? '#1e293b' : '#e2e8f0'
  const tooltipStyle = {
    backgroundColor: theme === 'dark' ? '#0f172a' : '#ffffff',
    borderColor: theme === 'dark' ? '#334155' : '#e2e8f0',
    borderRadius: '0.75rem',
    fontSize: '12px',
  }

  if (isLoading && !paper) {
    return (
      <div className="card p-10 flex items-center justify-center gap-2 text-sm text-slate-500">
        <Loader2 className="w-4 h-4 animate-spin" />
        載入目前持倉與模擬交易分析中...
      </div>
    )
  }

  if (error || !paper) {
    return (
      <div className="card p-6 text-sm text-red-500 flex items-center gap-2">
        <AlertCircle className="w-4 h-4 shrink-0" />
        {error instanceof Error ? error.message : '無法載入模擬交易資料'}
      </div>
    )
  }

  const hasSimulatedOrders = paper.total_orders_count > 0
  const cashFlowIsOutflow = paper.net_cash_flow_twd < -1
  const cashFlowIsInflow = paper.net_cash_flow_twd > 1

  return (
    <div className="space-y-4">
      {/* Top Sandbox Status & Action Banner */}
      <div className="card p-3.5 sm:p-4 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 bg-gradient-to-r from-blue-500/[0.06] via-transparent to-emerald-500/[0.05]">
        <div className="flex items-start gap-2.5">
          <div className="w-9 h-9 rounded-xl bg-blue-500/15 text-blue-600 dark:text-blue-400 flex items-center justify-center shrink-0 mt-0.5">
            <CandlestickChart className="w-5 h-5" />
          </div>
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-sm font-bold text-slate-900 dark:text-slate-100">
                持倉模擬交易沙盒
              </span>
              <span className="rounded-full bg-blue-500/15 px-2 py-0.5 text-[10px] font-semibold text-blue-700 dark:text-blue-300">
                以目前實際持倉為基準 · 不影響真實帳本
              </span>
              {hasSimulatedOrders && (
                <span className="rounded-full bg-emerald-500/15 px-2 py-0.5 text-[10px] font-semibold text-emerald-700 dark:text-emerald-300">
                  已套用 {paper.total_orders_count} 筆模擬（影響 {paper.changed_holdings_count} 檔）
                </span>
              )}
            </div>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
              在現有 {paper.baseline.holdings_count} 檔實際持倉上模擬加碼、減碼、清倉或新增標的，即時對比均價、權重、現金流與損益變化。
              {paper.quotes_updated_at && (
                <span className="ml-1.5 text-[11px] text-slate-400">
                  報價更新：{formatDateTime(paper.quotes_updated_at)}
                </span>
              )}
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => refreshMutation.mutate()}
            disabled={refreshMutation.isPending}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-700/70 transition disabled:opacity-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${refreshMutation.isPending ? 'animate-spin' : ''}`} />
            刷新報價
          </button>

          {!isViewer && hasSimulatedOrders && (
            confirmReset ? (
              <div className="inline-flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => resetMutation.mutate()}
                  disabled={resetMutation.isPending}
                  className="inline-flex items-center gap-1 rounded-lg bg-red-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-red-700 transition disabled:opacity-50"
                >
                  {resetMutation.isPending && <Loader2 className="w-3 h-3 animate-spin" />}
                  確定清空
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmReset(false)}
                  className="rounded-lg border border-slate-300 dark:border-slate-700 px-2.5 py-1.5 text-xs text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800"
                >
                  取消
                </button>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => setConfirmReset(true)}
                className="inline-flex items-center gap-1.5 rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-1.5 text-xs font-semibold text-red-600 dark:text-red-400 hover:bg-red-500/15 transition"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                清空模擬 ({paper.total_orders_count})
              </button>
            )
          )}
        </div>
      </div>

      {/* Warnings if real holdings drifted */}
      {paper.warnings.length > 0 && (
        <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 px-3.5 py-2.5 text-xs text-amber-800 dark:text-amber-200 flex items-start gap-2">
          <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
          <div className="space-y-0.5">
            {paper.warnings.map((w, idx) => (
              <div key={idx}>{w}</div>
            ))}
          </div>
        </div>
      )}

      {/* Feedback Banner */}
      {feedback && (
        <div
          className={`rounded-xl border px-3.5 py-2.5 text-xs font-medium flex items-center justify-between gap-2 ${
            feedback.type === 'success'
              ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
              : 'border-red-500/30 bg-red-500/10 text-red-700 dark:text-red-300'
          }`}
        >
          <span className="flex items-center gap-2">
            {feedback.type === 'success' ? (
              <CheckCircle2 className="w-4 h-4 shrink-0" />
            ) : (
              <AlertCircle className="w-4 h-4 shrink-0" />
            )}
            {feedback.text}
          </span>
          <button
            type="button"
            onClick={() => setFeedback(null)}
            className="text-[11px] opacity-70 hover:opacity-100"
          >
            關閉
          </button>
        </div>
      )}

      {/* Plain-Language Impact Verdict (when simulated orders exist) */}
      {hasSimulatedOrders && (
        <div className="card p-3.5 sm:p-4 border-l-4 border-l-blue-500 bg-blue-500/[0.03] dark:bg-blue-500/[0.06]">
          <p className="text-xs leading-relaxed text-slate-700 dark:text-slate-200">
            <strong className="text-slate-900 dark:text-slate-100">模擬結果白話結論：</strong>
            套用這 <strong>{paper.total_orders_count} 筆</strong>模擬交易後，您的總市值將
            {paper.delta_market_value_twd >= 0 ? '增加 ' : '減少 '}
            <strong className="tabular-nums text-blue-600 dark:text-blue-400">
              {formatMoney(Math.abs(paper.delta_market_value_twd), 'TWD', 0)}
            </strong>
            ，
            {cashFlowIsOutflow ? (
              <>
                需額外準備資金{' '}
                <strong className="tabular-nums text-slate-900 dark:text-slate-100">
                  {formatMoney(Math.abs(paper.net_cash_flow_twd), 'TWD', 0)}
                </strong>
              </>
            ) : cashFlowIsInflow ? (
              <>
                可淨收回現金{' '}
                <strong className="tabular-nums text-emerald-600 dark:text-emerald-400">
                  {formatMoney(paper.net_cash_flow_twd, 'TWD', 0)}
                </strong>
              </>
            ) : (
              <>資金進出大致打平</>
            )}
            ，整體未實現報酬率從{' '}
            <strong className="tabular-nums">{formatPct(paper.baseline.unrealized_return_pct)}</strong> 變為{' '}
            <strong className={`tabular-nums ${pnlText(paper.simulated.unrealized_return_pct)}`}>
              {formatPct(paper.simulated.unrealized_return_pct)}
            </strong>
            {paper.closed_trades_count > 0 && (
              <>
                ，並先落袋模擬已實現損益{' '}
                <strong className={`tabular-nums ${pnlText(paper.simulated_realized_pnl_twd)}`}>
                  {formatSignedMoney(paper.simulated_realized_pnl_twd, 'TWD', 0)}
                </strong>
              </>
            )}
            。
          </p>
        </div>
      )}

      {/* 4 Portfolio Before vs After Impact KPI Cards */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        {/* Card 1: Total Market Value Before -> After */}
        <div className="kpi-card">
          <div className="kpi-label">模擬後總市值</div>
          <div className="kpi-value tabular-nums">
            {formatMoney(paper.simulated.total_market_value_twd, 'TWD', 0)}
          </div>
          <div className="kpi-sub flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
            <span>目前 {formatMoney(paper.baseline.total_market_value_twd, 'TWD', 0)}</span>
            {hasSimulatedOrders && (
              <span
                className={`font-semibold tabular-nums ${
                  paper.delta_market_value_twd >= 0
                    ? 'text-blue-600 dark:text-blue-400'
                    : 'text-amber-600 dark:text-amber-400'
                }`}
              >
                ({formatSignedMoney(paper.delta_market_value_twd, 'TWD', 0)} /{' '}
                {formatSignedDeltaPct(paper.delta_market_value_pct)})
              </span>
            )}
          </div>
        </div>

        {/* Card 2: Net Cash Flow Impact */}
        <div className="kpi-card">
          <div className="kpi-label">
            {cashFlowIsOutflow
              ? '模擬需額外投入資金'
              : cashFlowIsInflow
                ? '模擬淨收回現金'
                : '模擬資金淨變動'}
          </div>
          <div
            className={`kpi-value tabular-nums ${
              cashFlowIsOutflow
                ? 'text-blue-600 dark:text-blue-400'
                : cashFlowIsInflow
                  ? 'text-emerald-600 dark:text-emerald-400'
                  : ''
            }`}
          >
            {cashFlowIsOutflow
              ? formatMoney(Math.abs(paper.net_cash_flow_twd), 'TWD', 0)
              : cashFlowIsInflow
                ? `+${formatMoney(paper.net_cash_flow_twd, 'TWD', 0)}`
                : formatMoney(0, 'TWD', 0)}
          </div>
          <div className="kpi-sub tabular-nums">
            買進 {formatMoney(paper.total_buy_amount_twd, 'TWD', 0)} · 賣出{' '}
            {formatMoney(paper.total_sell_proceeds_twd, 'TWD', 0)}
          </div>
        </div>

        {/* Card 3: Unrealized P&L & Return Before -> After */}
        <div className="kpi-card">
          <div className="kpi-label">模擬後未實現損益</div>
          <div
            className={`kpi-value tabular-nums flex items-baseline gap-1.5 flex-wrap ${pnlText(
              paper.simulated.unrealized_pnl_twd
            )}`}
          >
            <span>{formatSignedMoney(paper.simulated.unrealized_pnl_twd, 'TWD', 0)}</span>
            <span className="text-xs font-semibold">
              ({formatPct(paper.simulated.unrealized_return_pct)})
            </span>
          </div>
          <div className="kpi-sub tabular-nums flex flex-wrap items-center gap-x-1.5">
            <span>
              目前 {formatSignedMoney(paper.baseline.unrealized_pnl_twd, 'TWD', 0)} (
              {formatPct(paper.baseline.unrealized_return_pct)})
            </span>
            {hasSimulatedOrders && (
              <span className={`font-semibold ${pnlText(paper.delta_unrealized_return_pct)}`}>
                Δ {formatSignedDeltaPct(paper.delta_unrealized_return_pct, 'pp')}
              </span>
            )}
          </div>
        </div>

        {/* Card 4: Simulated Realized P&L & Market Mix */}
        <div className="kpi-card">
          <div className="kpi-label">模擬賣出已實現損益</div>
          <div
            className={`kpi-value tabular-nums ${
              paper.closed_trades_count > 0 ? pnlText(paper.simulated_realized_pnl_twd) : ''
            }`}
          >
            {paper.closed_trades_count > 0
              ? formatSignedMoney(paper.simulated_realized_pnl_twd, 'TWD', 0)
              : '—'}
          </div>
          <div className="kpi-sub tabular-nums">
            台/美股比：{paper.baseline.tw_weight_pct.toFixed(0)}/{paper.baseline.us_weight_pct.toFixed(0)}%
            {hasSimulatedOrders && (
              <>
                {' '}→{' '}
                <strong className="text-slate-700 dark:text-slate-200">
                  {paper.simulated.tw_weight_pct.toFixed(0)}/{paper.simulated.us_weight_pct.toFixed(0)}%
                </strong>
              </>
            )}
          </div>
        </div>
      </div>

      {/* Main 2-Column Workspace: Left Order Ticket | Right Impact Table & Chart */}
      <div className="grid grid-cols-1 xl:grid-cols-12 gap-4 items-start">
        {/* Left Column: Add Simulated Trade Ticket */}
        <div ref={formRef} className="xl:col-span-4 card p-4 space-y-3.5">
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-sm font-bold text-slate-900 dark:text-slate-100">
              新增模擬交易
            </h3>
            <span className="text-[11px] text-slate-400">可疊加多筆觀察綜合影響</span>
          </div>

          {/* Buy / Sell Segmented Toggle */}
          <div className="grid grid-cols-2 gap-1.5 rounded-xl bg-slate-100 dark:bg-slate-800/80 p-1">
            <button
              type="button"
              onClick={() => setSide('BUY')}
              className={`rounded-lg py-2 text-xs font-bold transition flex items-center justify-center gap-1.5 ${
                side === 'BUY'
                  ? 'bg-red-600 text-white shadow-sm'
                  : 'text-slate-600 dark:text-slate-300 hover:bg-white/60 dark:hover:bg-slate-700/50'
              }`}
            >
              <TrendingUp className="w-3.5 h-3.5" />
              模擬買進 (加碼/新倉)
            </button>
            <button
              type="button"
              onClick={() => setSide('SELL')}
              className={`rounded-lg py-2 text-xs font-bold transition flex items-center justify-center gap-1.5 ${
                side === 'SELL'
                  ? 'bg-emerald-600 text-white shadow-sm'
                  : 'text-slate-600 dark:text-slate-300 hover:bg-white/60 dark:hover:bg-slate-700/50'
              }`}
            >
              <TrendingDown className="w-3.5 h-3.5" />
              模擬賣出 (減碼/清倉)
            </button>
          </div>

          {/* Quick-Pick Strip from Current / Simulated Holdings */}
          {paper.holdings.length > 0 && (
            <div className="space-y-1.5">
              <div className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
                點選現有持倉快速帶入：
              </div>
              <div className="flex flex-wrap gap-1.5 max-h-24 overflow-y-auto pr-0.5">
                {paper.holdings
                  .filter((h) => (side === 'SELL' ? h.quantity > 0 : true))
                  .slice(0, 12)
                  .map((h) => {
                    const isSelected =
                      h.symbol.toUpperCase() === symbol.trim().toUpperCase() && h.market === market
                    return (
                      <button
                        key={`${h.market}-${h.symbol}`}
                        type="button"
                        onClick={() => selectHoldingForOrder(h)}
                        className={`rounded-lg border px-2 py-1 text-[11px] font-medium transition ${
                          isSelected
                            ? 'border-blue-500 bg-blue-500/15 text-blue-700 dark:text-blue-300 font-semibold'
                            : 'border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/60 text-slate-700 dark:text-slate-300 hover:border-blue-400/60'
                        }`}
                      >
                        {h.symbol} {h.name.slice(0, 4)}
                        <span className="ml-1 opacity-70 tabular-nums">
                          ({formatNumber(h.quantity, h.market === 'US' ? 2 : 0)})
                        </span>
                      </button>
                    )
                  })}
              </div>
            </div>
          )}

          {/* Search Any New Stock */}
          <div ref={searchRef} className="relative">
            <label className="block text-[11px] font-medium text-slate-500 dark:text-slate-400 mb-1">
              搜尋標的（可模擬買進尚未持有的新股票）
            </label>
            <div className="relative">
              <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={searchQuery}
                onFocus={() => setSearchOpen(true)}
                onChange={(e) => {
                  setSearchQuery(e.target.value)
                  setSearchOpen(true)
                }}
                placeholder="輸入代號或名稱（如 2330、0050、NVDA）"
                className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 pl-8 pr-8 py-2 text-xs focus:border-blue-500 focus:outline-none"
              />
              {searchLoading && (
                <Loader2 className="w-3.5 h-3.5 text-slate-400 animate-spin absolute right-2.5 top-1/2 -translate-y-1/2" />
              )}
            </div>
            {searchOpen && (searchResults.length > 0 || !searchQuery.trim()) && (
              <div className="absolute z-30 mt-1 w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 shadow-xl max-h-56 overflow-y-auto py-1">
                {searchQuery.trim() ? (
                  searchResults.map((item) => (
                    <button
                      key={`${item.market}-${item.symbol}`}
                      type="button"
                      onClick={() =>
                        selectStockSearchItem({
                          symbol: item.symbol,
                          name: item.name,
                          market: item.market === 'US' ? 'US' : 'TW',
                          is_etf: Boolean(item.is_etf),
                        })
                      }
                      className="w-full px-3 py-2 text-left text-xs hover:bg-slate-50 dark:hover:bg-slate-800 flex items-center justify-between gap-2"
                    >
                      <span className="font-semibold text-slate-800 dark:text-slate-100">
                        {item.symbol}{' '}
                        <span className="font-normal text-slate-500 dark:text-slate-400">
                          {item.name}
                        </span>
                      </span>
                      <span className="rounded bg-slate-100 dark:bg-slate-800 px-1.5 py-0.5 text-[10px] font-medium text-slate-500">
                        {item.market}
                      </span>
                    </button>
                  ))
                ) : (
                  <div className="px-3 py-1.5">
                    <div className="text-[10px] font-medium text-slate-400 mb-1">熱門標的</div>
                    <div className="flex flex-wrap gap-1.5">
                      {QUICK_POPULAR_STOCKS.map((p) => (
                        <button
                          key={p.symbol}
                          type="button"
                          onClick={() => selectStockSearchItem(p)}
                          className="rounded-md border border-slate-200 dark:border-slate-700 px-2 py-1 text-[11px] hover:bg-slate-50 dark:hover:bg-slate-800"
                        >
                          {p.symbol} {p.name}
                        </button>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>

          <form onSubmit={handleSubmitOrder} className="space-y-3">
            {/* Selected Ticker Header */}
            <div className="rounded-xl border border-slate-200/80 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-800/40 p-2.5 flex items-center justify-between gap-2">
              <div className="min-w-0">
                <div className="flex items-center gap-1.5">
                  <span className="text-sm font-bold text-slate-900 dark:text-slate-100">
                    {symbol || '請選擇標的'}
                  </span>
                  <span className="rounded bg-slate-200/80 dark:bg-slate-700 px-1.5 py-0.5 text-[10px] font-semibold text-slate-600 dark:text-slate-300">
                    {market === 'US' ? '美股' : isEtf ? '台股 ETF' : '台股'}
                  </span>
                </div>
                <div className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
                  {stockName || '—'}
                  {activeHolding && (
                    <span className="ml-1.5 text-blue-600 dark:text-blue-400 font-medium tabular-nums">
                      · 現持 {formatNumber(activeHolding.quantity, market === 'US' ? 4 : 0)} 股（均{' '}
                      {formatMoney(activeHolding.avg_cost_orig, activeHolding.currency, 2, true)}）
                    </span>
                  )}
                </div>
              </div>
              <button
                type="button"
                onClick={() => void fetchLiveQuote(symbol, market)}
                disabled={!symbol.trim() || quoteLoading}
                className="shrink-0 inline-flex items-center gap-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 py-1.5 text-[11px] font-medium hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-50"
              >
                {quoteLoading ? (
                  <Loader2 className="w-3 h-3 animate-spin" />
                ) : (
                  <RefreshCw className="w-3 h-3" />
                )}
                套用現價
              </button>
            </div>

            {/* Price & Quantity Inputs */}
            <div className="grid grid-cols-2 gap-2.5">
              <div>
                <label className="block text-[11px] font-medium text-slate-500 dark:text-slate-400 mb-1">
                  模擬成交價 ({market === 'US' ? 'USD' : 'TWD'})
                </label>
                <input
                  type="number"
                  step="any"
                  min="0"
                  value={priceStr}
                  onChange={(e) => setPriceStr(e.target.value)}
                  placeholder="輸入價格"
                  className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 py-2 text-sm font-semibold tabular-nums focus:border-blue-500 focus:outline-none"
                />
              </div>
              <div>
                <label className="block text-[11px] font-medium text-slate-500 dark:text-slate-400 mb-1">
                  模擬股數
                </label>
                <input
                  type="number"
                  step={market === 'US' ? 'any' : '1'}
                  min="0"
                  value={quantityStr}
                  onChange={(e) => setQuantityStr(e.target.value)}
                  placeholder="股數"
                  className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 py-2 text-sm font-semibold tabular-nums focus:border-blue-500 focus:outline-none"
                />
              </div>
            </div>

            {/* Quick Price Offset Pills */}
            <div className="flex flex-wrap items-center gap-1">
              <span className="text-[10px] text-slate-400 mr-1">價格快捷：</span>
              {[-5, -3, 0, 3, 5].map((pct) => (
                <button
                  key={pct}
                  type="button"
                  onClick={() => applyPriceOffset(pct)}
                  className="rounded-md border border-slate-200 dark:border-slate-700 px-2 py-0.5 text-[11px] tabular-nums text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800"
                >
                  {pct === 0 ? '現價' : `${pct > 0 ? '+' : ''}${pct}%`}
                </button>
              ))}
            </div>

            {/* Quick Quantity Pills */}
            <div className="flex flex-wrap items-center gap-1">
              <span className="text-[10px] text-slate-400 mr-1">股數快捷：</span>
              {side === 'BUY' ? (
                (market === 'US'
                  ? [
                      { label: '1股', q: 1 },
                      { label: '5股', q: 5 },
                      { label: '10股', q: 10 },
                      { label: '50股', q: 50 },
                      { label: '100股', q: 100 },
                    ]
                  : [
                      { label: '100股', q: 100 },
                      { label: '500股', q: 500 },
                      { label: '1張', q: 1000 },
                      { label: '2張', q: 2000 },
                      { label: '5張', q: 5000 },
                    ]
                ).map((preset) => (
                  <button
                    key={preset.label}
                    type="button"
                    onClick={() => setQuantityStr(String(preset.q))}
                    className="rounded-md border border-slate-200 dark:border-slate-700 px-2 py-0.5 text-[11px] text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800"
                  >
                    {preset.label}
                  </button>
                ))
              ) : (
                [
                  { label: '25%', ratio: 0.25 },
                  { label: '50%', ratio: 0.5 },
                  { label: '75%', ratio: 0.75 },
                  { label: '全部清倉', ratio: 1 },
                ].map((preset) => {
                  const avail = activeHolding?.quantity ?? 0
                  const targetQty =
                    preset.ratio === 1
                      ? avail
                      : market === 'TW'
                        ? Math.max(1, Math.floor(avail * preset.ratio))
                        : Number((avail * preset.ratio).toFixed(4))
                  return (
                    <button
                      key={preset.label}
                      type="button"
                      disabled={avail <= 0}
                      onClick={() => setQuantityStr(String(targetQty))}
                      className="rounded-md border border-slate-200 dark:border-slate-700 px-2 py-0.5 text-[11px] text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-40"
                    >
                      {preset.label}
                    </button>
                  )
                })
              )}
            </div>

            {/* US FX Rate + Account Fee Selector */}
            <div className={`grid gap-2.5 ${market === 'US' ? 'grid-cols-2' : 'grid-cols-1'}`}>
              {market === 'US' && (
                <div>
                  <label className="block text-[11px] font-medium text-slate-500 dark:text-slate-400 mb-1">
                    美元匯率 (USD/TWD)
                  </label>
                  <input
                    type="number"
                    step="0.01"
                    min="1"
                    value={fxStr}
                    onChange={(e) => setFxStr(e.target.value)}
                    className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 py-1.5 text-xs tabular-nums focus:border-blue-500 focus:outline-none"
                  />
                </div>
              )}
              <div>
                <label className="block text-[11px] font-medium text-slate-500 dark:text-slate-400 mb-1">
                  手續費率設定（沿用帳戶）
                </label>
                <select
                  value={selectedAccountId}
                  onChange={(e) => setSelectedAccountId(e.target.value)}
                  className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 py-1.5 text-xs focus:border-blue-500 focus:outline-none"
                >
                  <option value="default">
                    預設帳戶（{defaultAccount?.name ?? accounts[0]?.name ?? '系統預設'}）
                  </option>
                  {accounts.map((a) => (
                    <option key={a.id} value={String(a.id)}>
                      {a.name} ({a.currency})
                    </option>
                  ))}
                </select>
              </div>
            </div>

            {/* Optional Note */}
            <div>
              <input
                type="text"
                value={note}
                onChange={(e) => setNote(e.target.value)}
                maxLength={120}
                placeholder="備註（選填，例如：回測季線加碼、高檔減碼一半）"
                className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 py-1.5 text-xs focus:border-blue-500 focus:outline-none"
              />
            </div>

            {/* Instant Pre-Trade Impact Preview Box */}
            <div className="rounded-xl border border-blue-500/20 bg-blue-500/[0.04] dark:bg-blue-500/[0.07] p-3 space-y-1.5 text-xs">
              <div className="flex items-center justify-between font-semibold text-slate-700 dark:text-slate-200">
                <span>此筆模擬預估影響</span>
                <span className="tabular-nums text-[11px] text-slate-500">
                  手續費 {formatMoney(orderPreview.feeTwd, 'TWD', 0)}
                  {side === 'SELL' && market === 'TW'
                    ? ` · 稅 ${formatMoney(orderPreview.taxTwd, 'TWD', 0)}`
                    : ''}
                </span>
              </div>

              <div className="flex items-center justify-between tabular-nums">
                <span className="text-slate-500 dark:text-slate-400">
                  {side === 'BUY' ? '此筆需投入資金' : '此筆可收回現金'}
                </span>
                <span className="font-bold text-slate-900 dark:text-slate-100">
                  {formatMoney(orderPreview.totalTwd, 'TWD', 0)}
                </span>
              </div>

              {!orderPreview.sellExceedsHolding && orderPreview.qty > 0 && orderPreview.px > 0 && (
                <>
                  <div className="flex items-center justify-between tabular-nums">
                    <span className="text-slate-500 dark:text-slate-400">該檔股數變化</span>
                    <span className="font-medium flex items-center gap-1">
                      {formatNumber(orderPreview.curQty, market === 'US' ? 4 : 0)}
                      <ArrowRight className="w-3 h-3 text-slate-400" />
                      <strong className="text-slate-900 dark:text-slate-100">
                        {formatNumber(orderPreview.afterQty, market === 'US' ? 4 : 0)}
                      </strong>
                    </span>
                  </div>

                  {orderPreview.afterQty > 0 && (
                    <div className="flex items-center justify-between tabular-nums">
                      <span className="text-slate-500 dark:text-slate-400">預估均價變化</span>
                      <span className="font-medium flex items-center gap-1">
                        {orderPreview.curAvgOrig > 0
                          ? formatMoney(
                              orderPreview.curAvgOrig,
                              market === 'US' ? 'USD' : 'TWD',
                              2,
                              true
                            )
                          : '新倉'}
                        <ArrowRight className="w-3 h-3 text-slate-400" />
                        <strong className="text-slate-900 dark:text-slate-100">
                          {formatMoney(
                            orderPreview.afterAvgOrig,
                            market === 'US' ? 'USD' : 'TWD',
                            2,
                            true
                          )}
                        </strong>
                        {orderPreview.curAvgOrig > 0 && Math.abs(orderPreview.avgChangePct) >= 0.01 && (
                          <span
                            className={`text-[11px] font-semibold ${
                              orderPreview.avgChangePct < 0
                                ? 'text-emerald-600 dark:text-emerald-400'
                                : 'text-amber-600 dark:text-amber-400'
                            }`}
                          >
                            ({formatSignedDeltaPct(orderPreview.avgChangePct)})
                          </span>
                        )}
                      </span>
                    </div>
                  )}

                  <div className="flex items-center justify-between tabular-nums">
                    <span className="text-slate-500 dark:text-slate-400">投組權重變化</span>
                    <span className="font-medium flex items-center gap-1">
                      {orderPreview.curWeightPct.toFixed(1)}%
                      <ArrowRight className="w-3 h-3 text-slate-400" />
                      <strong className="text-slate-900 dark:text-slate-100">
                        {orderPreview.afterWeightPct.toFixed(1)}%
                      </strong>
                    </span>
                  </div>

                  {orderPreview.estOrderRealizedTwd !== null && (
                    <div className="flex items-center justify-between tabular-nums pt-1 border-t border-blue-500/15">
                      <span className="text-slate-500 dark:text-slate-400">預估實現損益</span>
                      <span className={`font-bold ${pnlText(orderPreview.estOrderRealizedTwd)}`}>
                        {formatSignedMoney(orderPreview.estOrderRealizedTwd, 'TWD', 0)}
                      </span>
                    </div>
                  )}
                </>
              )}

              {orderPreview.sellExceedsHolding && (
                <div className="text-[11px] font-semibold text-red-600 dark:text-red-400 flex items-center gap-1 pt-1">
                  <AlertCircle className="w-3.5 h-3.5 shrink-0" />
                  超過可賣股數（目前僅持有 {formatNumber(orderPreview.curQty, market === 'US' ? 4 : 0)}{' '}
                  股）
                </div>
              )}
            </div>

            {/* Submit Button */}
            <button
              type="submit"
              disabled={!orderPreview.canSubmit}
              className={`w-full rounded-xl py-2.5 text-sm font-bold text-white transition flex items-center justify-center gap-1.5 disabled:opacity-45 disabled:cursor-not-allowed ${
                side === 'BUY'
                  ? 'bg-red-600 hover:bg-red-700'
                  : 'bg-emerald-600 hover:bg-emerald-700'
              }`}
            >
              {orderMutation.isPending ? (
                <Loader2 className="w-4 h-4 animate-spin" />
              ) : (
                <Plus className="w-4 h-4" />
              )}
              {isViewer
                ? '唯讀模式無法新增模擬交易'
                : side === 'BUY'
                  ? '加入模擬買進'
                  : '加入模擬賣出'}
            </button>
          </form>
        </div>

        {/* Right Column: Holdings Before vs After Impact Table + Chart */}
        <div className="xl:col-span-8 space-y-4">
          {/* Holdings Impact Table Card */}
          <div className="card overflow-hidden">
            <div className="px-4 py-3 border-b border-slate-200/80 dark:border-slate-800 flex flex-wrap items-center justify-between gap-2">
              <div>
                <h3 className="text-sm font-bold text-slate-900 dark:text-slate-100">
                  持倉變化對比（目前 → 模擬後）
                </h3>
                <p className="text-[11px] text-slate-400">
                  有變動的標的自動置頂，點擊「加碼 / 減碼」可快速繼續模擬
                </p>
              </div>
              <div className="seg">
                <button
                  type="button"
                  onClick={() => setHoldingsFilter('all')}
                  className={`seg-btn ${holdingsFilter === 'all' ? 'seg-btn-active' : ''}`}
                >
                  全部 ({paper.holdings.length})
                </button>
                <button
                  type="button"
                  onClick={() => setHoldingsFilter('changed')}
                  className={`seg-btn ${holdingsFilter === 'changed' ? 'seg-btn-active' : ''}`}
                >
                  僅看有變動 ({paper.changed_holdings_count})
                </button>
              </div>
            </div>

            {visibleHoldings.length === 0 ? (
              <div className="p-8 text-center text-xs text-slate-400">
                {holdingsFilter === 'changed'
                  ? '尚未加入任何模擬交易。請從左側新增一筆買進或賣出來檢視對目前持倉的影響。'
                  : '目前尚無持倉，請從左側搜尋標的加入模擬買進。'}
              </div>
            ) : (
              <>
                {/* Desktop Table */}
                <div className="hidden md:block overflow-x-auto">
                  <table className="w-full text-xs">
                    <thead className="bg-slate-50 dark:bg-slate-800/70 text-[11px] text-slate-500 dark:text-slate-400 border-b border-slate-200 dark:border-slate-800">
                      <tr>
                        <th className="px-3.5 py-2.5 text-left font-medium">標的 / 狀態</th>
                        <th className="px-3 py-2.5 text-right font-medium">股數變化</th>
                        <th className="px-3 py-2.5 text-right font-medium">均價變化</th>
                        <th className="px-3 py-2.5 text-right font-medium">權重變化</th>
                        <th className="px-3 py-2.5 text-right font-medium">損益影響 (TWD)</th>
                        <th className="px-3.5 py-2.5 text-right font-medium">操作</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-200/70 dark:divide-slate-800 tabular-nums">
                      {visibleHoldings.map((h) => {
                        const badge = STATUS_BADGE[h.status]
                        const isChanged = h.status !== 'UNCHANGED'
                        const qtyDecimals = h.market === 'US' ? 4 : 0
                        return (
                          <tr
                            key={`${h.market}-${h.symbol}`}
                            className={`transition ${
                              isChanged
                                ? 'bg-blue-500/[0.03] dark:bg-blue-500/[0.05] hover:bg-blue-500/[0.07]'
                                : 'hover:bg-slate-50 dark:hover:bg-slate-800/40'
                            }`}
                          >
                            {/* Symbol & Status */}
                            <td className="px-3.5 py-2.5">
                              <div className="flex items-center gap-1.5">
                                <span className="font-bold text-slate-900 dark:text-slate-100">
                                  {h.symbol}
                                </span>
                                <span
                                  className={`rounded-md border px-1.5 py-0.5 text-[10px] font-semibold ${badge.cls}`}
                                >
                                  {badge.label}
                                </span>
                              </div>
                              <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5 truncate max-w-[160px]">
                                {h.name} · 現價 {formatMoney(h.current_price, h.currency, 2, true)}
                              </div>
                            </td>

                            {/* Quantity Before -> After */}
                            <td className="px-3 py-2.5 text-right">
                              <div className="font-semibold text-slate-900 dark:text-slate-100">
                                {formatNumber(h.quantity, qtyDecimals)} 股
                              </div>
                              {isChanged ? (
                                <div className="text-[11px] text-slate-400">
                                  原 {formatNumber(h.baseline_quantity, qtyDecimals)}{' '}
                                  <span
                                    className={`font-semibold ${
                                      h.delta_quantity > 0
                                        ? 'text-blue-600 dark:text-blue-400'
                                        : 'text-amber-600 dark:text-amber-400'
                                    }`}
                                  >
                                    ({h.delta_quantity > 0 ? '+' : ''}
                                    {formatNumber(h.delta_quantity, qtyDecimals)})
                                  </span>
                                </div>
                              ) : (
                                <div className="text-[11px] text-slate-400">未變動</div>
                              )}
                            </td>

                            {/* Avg Cost Before -> After */}
                            <td className="px-3 py-2.5 text-right">
                              <div className="font-semibold text-slate-900 dark:text-slate-100">
                                {h.quantity > 0
                                  ? formatMoney(h.avg_cost_orig, h.currency, 2, true)
                                  : '已清倉'}
                              </div>
                              {h.status === 'ADDED' || h.status === 'REDUCED' ? (
                                <div className="text-[11px] text-slate-400">
                                  原 {formatMoney(h.baseline_avg_cost_orig, h.currency, 2, true)}
                                  {Math.abs(h.delta_avg_cost_pct) >= 0.01 && (
                                    <span
                                      className={`ml-1 font-semibold ${
                                        h.delta_avg_cost_pct < 0
                                          ? 'text-emerald-600 dark:text-emerald-400'
                                          : 'text-amber-600 dark:text-amber-400'
                                      }`}
                                    >
                                      ({formatSignedDeltaPct(h.delta_avg_cost_pct)})
                                    </span>
                                  )}
                                </div>
                              ) : h.status === 'CLOSED' ? (
                                <div className="text-[11px] text-slate-400">
                                  原 {formatMoney(h.baseline_avg_cost_orig, h.currency, 2, true)}
                                </div>
                              ) : (
                                <div className="text-[11px] text-slate-400">
                                  {h.status === 'NEW' ? '新建立成本' : '—'}
                                </div>
                              )}
                            </td>

                            {/* Weight & Market Value */}
                            <td className="px-3 py-2.5 text-right">
                              <div className="font-semibold text-slate-900 dark:text-slate-100">
                                {h.weight_pct.toFixed(1)}%
                                {Math.abs(h.delta_weight_pct) >= 0.05 && (
                                  <span
                                    className={`ml-1 text-[11px] font-semibold ${
                                      h.delta_weight_pct > 0
                                        ? 'text-blue-600 dark:text-blue-400'
                                        : 'text-amber-600 dark:text-amber-400'
                                    }`}
                                  >
                                    ({formatSignedDeltaPct(h.delta_weight_pct, 'pp')})
                                  </span>
                                )}
                              </div>
                              <div className="text-[11px] text-slate-400">
                                市值 {formatMoney(h.market_value_twd, 'TWD', 0)}
                              </div>
                            </td>

                            {/* P&L Impact */}
                            <td className="px-3 py-2.5 text-right">
                              {h.quantity > 0 ? (
                                <div className={`font-bold ${pnlText(h.unrealized_pnl_twd)}`}>
                                  {formatSignedMoney(h.unrealized_pnl_twd, 'TWD', 0)}{' '}
                                  <span className="text-[11px] font-semibold">
                                    ({formatPct(h.unrealized_return_pct)})
                                  </span>
                                </div>
                              ) : (
                                <div className="text-slate-400">未實現歸零</div>
                              )}
                              {Math.abs(h.simulated_realized_pnl_twd) >= 1 ? (
                                <div
                                  className={`text-[11px] font-semibold ${pnlText(
                                    h.simulated_realized_pnl_twd
                                  )}`}
                                >
                                  模擬已實現 {formatSignedMoney(h.simulated_realized_pnl_twd, 'TWD', 0)}
                                </div>
                              ) : isChanged && Math.abs(h.delta_unrealized_pnl_twd) >= 1 ? (
                                <div className="text-[11px] text-slate-400">
                                  原 {formatSignedMoney(h.baseline_unrealized_pnl_twd, 'TWD', 0)}
                                </div>
                              ) : null}
                            </td>

                            {/* Quick Actions */}
                            <td className="px-3.5 py-2.5 text-right whitespace-nowrap">
                              <div className="inline-flex items-center gap-1">
                                <button
                                  type="button"
                                  onClick={() => selectHoldingForOrder(h, 'BUY')}
                                  className="rounded-md bg-red-500/10 px-2 py-1 text-[11px] font-semibold text-red-600 dark:text-red-400 hover:bg-red-500/20"
                                >
                                  加碼
                                </button>
                                {h.quantity > 0 && (
                                  <button
                                    type="button"
                                    onClick={() => selectHoldingForOrder(h, 'SELL')}
                                    className="rounded-md bg-emerald-500/10 px-2 py-1 text-[11px] font-semibold text-emerald-600 dark:text-emerald-400 hover:bg-emerald-500/20"
                                  >
                                    減碼
                                  </button>
                                )}
                                {h.quantity > 0 && (
                                  <button
                                    type="button"
                                    onClick={() => onInspectHoldingInCalc(h)}
                                    className="rounded-md border border-slate-200 dark:border-slate-700 px-2 py-1 text-[11px] text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800"
                                  >
                                    細算
                                  </button>
                                )}
                              </div>
                            </td>
                          </tr>
                        )
                      })}
                    </tbody>
                  </table>
                </div>

                {/* Mobile Cards */}
                <div className="md:hidden divide-y divide-slate-200/70 dark:divide-slate-800">
                  {visibleHoldings.map((h) => {
                    const badge = STATUS_BADGE[h.status]
                    const qtyDecimals = h.market === 'US' ? 4 : 0
                    return (
                      <div key={`${h.market}-${h.symbol}`} className="p-3.5 space-y-2 text-xs">
                        <div className="flex items-start justify-between gap-2">
                          <div>
                            <div className="flex items-center gap-1.5">
                              <span className="font-bold text-slate-900 dark:text-slate-100">
                                {h.symbol} {h.name}
                              </span>
                              <span
                                className={`rounded-md border px-1.5 py-0.5 text-[10px] font-semibold ${badge.cls}`}
                              >
                                {badge.label}
                              </span>
                            </div>
                            <div className="text-[11px] text-slate-400 mt-0.5 tabular-nums">
                              現價 {formatMoney(h.current_price, h.currency, 2, true)} · 權重{' '}
                              {h.baseline_weight_pct.toFixed(1)}% → {h.weight_pct.toFixed(1)}%
                            </div>
                          </div>
                          <div className="text-right tabular-nums">
                            {h.quantity > 0 ? (
                              <div className={`font-bold ${pnlText(h.unrealized_pnl_twd)}`}>
                                {formatSignedMoney(h.unrealized_pnl_twd, 'TWD', 0)}
                              </div>
                            ) : (
                              <div className="text-slate-400 font-medium">已清倉</div>
                            )}
                            {Math.abs(h.simulated_realized_pnl_twd) >= 1 && (
                              <div
                                className={`text-[11px] font-semibold ${pnlText(
                                  h.simulated_realized_pnl_twd
                                )}`}
                              >
                                實現 {formatSignedMoney(h.simulated_realized_pnl_twd, 'TWD', 0)}
                              </div>
                            )}
                          </div>
                        </div>

                        <div className="grid grid-cols-2 gap-2 rounded-lg bg-slate-50 dark:bg-slate-800/50 p-2 text-[11px] tabular-nums">
                          <div>
                            <span className="text-slate-400">股數：</span>
                            {formatNumber(h.baseline_quantity, qtyDecimals)} →{' '}
                            <strong>{formatNumber(h.quantity, qtyDecimals)}</strong>
                          </div>
                          <div>
                            <span className="text-slate-400">均價：</span>
                            {h.baseline_avg_cost_orig > 0
                              ? formatMoney(h.baseline_avg_cost_orig, h.currency, 2, true)
                              : '—'}{' '}
                            →{' '}
                            <strong>
                              {h.quantity > 0
                                ? formatMoney(h.avg_cost_orig, h.currency, 2, true)
                                : '—'}
                            </strong>
                          </div>
                        </div>

                        <div className="flex items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => selectHoldingForOrder(h, 'BUY')}
                            className="flex-1 rounded-lg bg-red-500/10 py-1.5 text-[11px] font-semibold text-red-600 dark:text-red-400"
                          >
                            模擬加碼
                          </button>
                          {h.quantity > 0 && (
                            <button
                              type="button"
                              onClick={() => selectHoldingForOrder(h, 'SELL')}
                              className="flex-1 rounded-lg bg-emerald-500/10 py-1.5 text-[11px] font-semibold text-emerald-600 dark:text-emerald-400"
                            >
                              模擬減碼
                            </button>
                          )}
                          {h.quantity > 0 && (
                            <button
                              type="button"
                              onClick={() => onInspectHoldingInCalc(h)}
                              className="rounded-lg border border-slate-200 dark:border-slate-700 px-3 py-1.5 text-[11px] text-slate-600 dark:text-slate-300"
                            >
                              細算
                            </button>
                          )}
                        </div>
                      </div>
                    )
                  })}
                </div>
              </>
            )}
          </div>

          {/* Visual Before vs After Comparison Chart */}
          {comparisonChartData.length > 0 && (
            <div className="card p-4">
              <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
                <div>
                  <h3 className="text-sm font-bold text-slate-900 dark:text-slate-100">
                    模擬前後視覺化對比
                  </h3>
                  <p className="text-[11px] text-slate-400">
                    比較前 {comparisonChartData.length} 檔標的在目前與模擬後的結構差異
                  </p>
                </div>
                <div className="seg">
                  <button
                    type="button"
                    onClick={() => setChartMetric('weight')}
                    className={`seg-btn ${chartMetric === 'weight' ? 'seg-btn-active' : ''}`}
                  >
                    權重對比 (%)
                  </button>
                  <button
                    type="button"
                    onClick={() => setChartMetric('pnl')}
                    className={`seg-btn ${chartMetric === 'pnl' ? 'seg-btn-active' : ''}`}
                  >
                    未實現損益 (TWD)
                  </button>
                </div>
              </div>

              <div className="h-60 w-full">
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart
                    data={comparisonChartData}
                    margin={{ top: 8, right: 12, left: 4, bottom: 4 }}
                  >
                    <CartesianGrid strokeDasharray="3 3" stroke={gridColor} vertical={false} />
                    <XAxis
                      dataKey="name"
                      tick={{ fill: axisColor, fontSize: 11 }}
                      axisLine={{ stroke: gridColor }}
                      tickLine={false}
                    />
                    <YAxis
                      tick={{ fill: axisColor, fontSize: 11 }}
                      axisLine={false}
                      tickLine={false}
                      tickFormatter={(v) =>
                        chartMetric === 'weight'
                          ? `${v}%`
                          : Math.abs(v) >= 10000
                            ? `${(v / 10000).toFixed(0)}萬`
                            : String(v)
                      }
                    />
                    <ReferenceLine y={0} stroke={axisColor} strokeOpacity={0.5} />
                    <Tooltip
                      contentStyle={tooltipStyle}
                      labelFormatter={(_label, payload) =>
                        payload?.[0]?.payload?.fullName ?? String(_label)
                      }
                      formatter={(value: number, name: string) =>
                        chartMetric === 'weight'
                          ? [`${Number(value).toFixed(2)}%`, name]
                          : [formatSignedMoney(Number(value), 'TWD', 0), name]
                      }
                    />
                    <Legend wrapperStyle={{ fontSize: '12px' }} />
                    <Bar
                      dataKey={chartMetric === 'weight' ? 'beforeWeight' : 'beforePnl'}
                      name="目前實際"
                      fill={theme === 'dark' ? '#475569' : '#94a3b8'}
                      radius={[4, 4, 0, 0]}
                      maxBarSize={24}
                    />
                    <Bar
                      dataKey={chartMetric === 'weight' ? 'afterWeight' : 'afterPnl'}
                      name="模擬後"
                      fill={chartMetric === 'weight' ? '#3b82f6' : upColorHex}
                      radius={[4, 4, 0, 0]}
                      maxBarSize={24}
                    />
                  </BarChart>
                </ResponsiveContainer>
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Bottom Card: Simulated Trade Queue */}
      <div className="card overflow-hidden">
        <div className="px-4 py-3 border-b border-slate-200/80 dark:border-slate-800 flex items-center justify-between gap-2">
          <div>
            <h3 className="text-sm font-bold text-slate-900 dark:text-slate-100">
              已加入的模擬交易明細 ({paper.total_orders_count})
            </h3>
            <p className="text-[11px] text-slate-400">
              移除任一筆模擬交易即可即時還原並重新計算對目前持倉的影響
            </p>
          </div>
          {paper.orders.length > 10 && (
            <button
              type="button"
              onClick={() => setShowAllOrders((v) => !v)}
              className="text-xs font-medium text-blue-600 dark:text-blue-400 hover:underline"
            >
              {showAllOrders ? '收合' : `顯示全部 (${paper.orders.length})`}
            </button>
          )}
        </div>

        {displayedOrders.length === 0 ? (
          <div className="p-6 text-center text-xs text-slate-400">
            目前尚未加入模擬交易。從上方表單選擇現有持股或搜尋新標的，即可模擬買進／賣出後的投組變化。
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead className="bg-slate-50 dark:bg-slate-800/70 text-[11px] text-slate-500 dark:text-slate-400 border-b border-slate-200 dark:border-slate-800">
                <tr>
                  <th className="px-3.5 py-2.5 text-left font-medium">方向 / 標的</th>
                  <th className="px-3 py-2.5 text-right font-medium">數量</th>
                  <th className="px-3 py-2.5 text-right font-medium">模擬成交價</th>
                  <th className="px-3 py-2.5 text-right font-medium hidden sm:table-cell">
                    手續費 / 稅
                  </th>
                  <th className="px-3 py-2.5 text-right font-medium">資金影響 (TWD)</th>
                  <th className="px-3 py-2.5 text-right font-medium">預估已實現</th>
                  <th className="px-3 py-2.5 text-left font-medium hidden md:table-cell">備註</th>
                  <th className="px-3.5 py-2.5 text-right font-medium">移除</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200/70 dark:divide-slate-800 tabular-nums">
                {displayedOrders.map((o) => {
                  const isBuy = o.side === 'BUY'
                  return (
                    <tr key={o.id} className="hover:bg-slate-50 dark:hover:bg-slate-800/40">
                      <td className="px-3.5 py-2.5">
                        <div className="flex items-center gap-1.5">
                          <span
                            className={`rounded px-1.5 py-0.5 text-[10px] font-bold ${
                              isBuy
                                ? 'bg-red-500/15 text-red-600 dark:text-red-400'
                                : 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400'
                            }`}
                          >
                            {isBuy ? '買進' : '賣出'}
                          </span>
                          <span className="font-bold text-slate-900 dark:text-slate-100">
                            {o.symbol}
                          </span>
                          <span className="text-slate-500 dark:text-slate-400 truncate max-w-[110px]">
                            {o.name}
                          </span>
                        </div>
                      </td>
                      <td className="px-3 py-2.5 text-right font-medium">
                        {formatNumber(o.quantity, o.market === 'US' ? 4 : 0)}
                      </td>
                      <td className="px-3 py-2.5 text-right">
                        {formatMoney(o.price, o.currency, 2, true)}
                      </td>
                      <td className="px-3 py-2.5 text-right text-slate-500 hidden sm:table-cell">
                        {formatMoney((o.fee + o.tax) * o.fx_rate, 'TWD', 0)}
                      </td>
                      <td
                        className={`px-3 py-2.5 text-right font-semibold ${
                          isBuy
                            ? 'text-blue-600 dark:text-blue-400'
                            : 'text-emerald-600 dark:text-emerald-400'
                        }`}
                      >
                        {isBuy
                          ? `-${formatMoney(o.total_twd, 'TWD', 0)}`
                          : `+${formatMoney(o.total_twd, 'TWD', 0)}`}
                      </td>
                      <td className="px-3 py-2.5 text-right font-semibold">
                        {o.realized_pnl_twd !== null ? (
                          <span className={pnlBadge(o.realized_pnl_twd)}>
                            {formatSignedMoney(o.realized_pnl_twd, 'TWD', 0)}
                          </span>
                        ) : (
                          <span className="text-slate-400">—</span>
                        )}
                      </td>
                      <td className="px-3 py-2.5 text-left text-slate-500 dark:text-slate-400 hidden md:table-cell max-w-[180px] truncate">
                        {o.note || '—'}
                      </td>
                      <td className="px-3.5 py-2.5 text-right">
                        {!isViewer && (
                          <button
                            type="button"
                            onClick={() => deleteOrderMutation.mutate(o.id)}
                            disabled={deleteOrderMutation.isPending}
                            title="移除此筆模擬交易"
                            className="inline-flex items-center justify-center rounded-lg p-1.5 text-slate-400 hover:bg-red-500/10 hover:text-red-500 transition disabled:opacity-40"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        )}
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  )
}
