import React, { useEffect, useMemo, useState } from 'react'
import { ChevronDown, ChevronUp, Loader2, SlidersHorizontal, X } from 'lucide-react'
import { api } from '../api/client'
import type { Account, Transaction, TransactionPayload, TxType } from '../types/api'
import { useOnboarding } from '../context/OnboardingContext'
import { ModalPortal } from './ModalPortal'
import { formatMoney, formatTWD, TX_TYPE_LABELS } from '../utils/format'

export interface StockSuggestion {
  symbol: string
  name: string
  market: 'TW' | 'US'
  is_etf?: boolean
}

const COMMON_STOCKS: StockSuggestion[] = [
  { symbol: '2330', name: '台積電', market: 'TW', is_etf: false },
  { symbol: '0050', name: '元大台灣50', market: 'TW', is_etf: true },
  { symbol: '006208', name: '富邦台50', market: 'TW', is_etf: true },
  { symbol: '0056', name: '元大高股息', market: 'TW', is_etf: true },
  { symbol: '00878', name: '國泰永續高股息', market: 'TW', is_etf: true },
  { symbol: '2317', name: '鴻海', market: 'TW', is_etf: false },
  { symbol: '2454', name: '聯發科', market: 'TW', is_etf: false },
  { symbol: 'NVDA', name: 'NVIDIA', market: 'US', is_etf: false },
  { symbol: 'AAPL', name: 'Apple', market: 'US', is_etf: false },
  { symbol: 'MSFT', name: 'Microsoft', market: 'US', is_etf: false },
  { symbol: 'TSLA', name: 'Tesla', market: 'US', is_etf: false },
  { symbol: 'QQQ', name: 'Invesco QQQ', market: 'US', is_etf: true },
  { symbol: 'VOO', name: 'Vanguard S&P 500', market: 'US', is_etf: true },
  { symbol: 'TSM', name: '台積電 ADR', market: 'US', is_etf: false },
]

const LAST_PREFS_KEY = 'portfolio_tx_last_prefs_v1'

interface LastTxPrefs {
  accountId: number | null
  txType: TxType
  marginRatio: string
  marginRate: string
  pledgeRate: string
  haircut: string
}

function loadLastPrefs(): Partial<LastTxPrefs> {
  try {
    const raw = localStorage.getItem(LAST_PREFS_KEY)
    if (!raw) return {}
    return JSON.parse(raw) as Partial<LastTxPrefs>
  } catch {
    return {}
  }
}

function saveLastPrefs(patch: Partial<LastTxPrefs>) {
  try {
    const cur = loadLastPrefs()
    localStorage.setItem(LAST_PREFS_KEY, JSON.stringify({ ...cur, ...patch }))
  } catch {
    // Ignore storage errors (private browsing, quota, etc.)
  }
}

function getDateOffset(daysAgo: number): string {
  const d = new Date()
  d.setDate(d.getDate() - daysAgo)
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

function parseStockQuery(raw: string): {
  symbol: string
  name: string
  market: 'TW' | 'US'
  currency: 'TWD' | 'USD'
  isEtf: boolean
} {
  const trimmed = raw.trim()
  if (!trimmed) {
    return { symbol: '', name: '', market: 'TW', currency: 'TWD', isEtf: false }
  }

  let symbol = ''
  let name = ''
  const parts = trimmed.split(/\s+/)
  if (parts.length >= 2) {
    if (/^[0-9A-Za-z.\-^]+$/.test(parts[0])) {
      symbol = parts[0].toUpperCase()
      name = parts.slice(1).join(' ')
    } else if (/^[0-9A-Za-z.\-^]+$/.test(parts[parts.length - 1])) {
      symbol = parts[parts.length - 1].toUpperCase()
      name = parts.slice(0, -1).join(' ')
    } else {
      symbol = parts[0].toUpperCase()
      name = trimmed
    }
  } else {
    const hit = COMMON_STOCKS.find(
      (s) => s.symbol.toUpperCase() === trimmed.toUpperCase() || s.name === trimmed
    )
    if (hit) {
      return {
        symbol: hit.symbol,
        name: hit.name,
        market: hit.market,
        currency: hit.market === 'US' ? 'USD' : 'TWD',
        isEtf: Boolean(hit.is_etf),
      }
    }
    symbol = trimmed.toUpperCase()
    name = symbol
  }

  const cleanSym = symbol.replace(/\.TWO?$/i, '')
  const firstChar = trimmed[0]
  const isTw =
    /^[0-9\u3105-\u312f\u3400-\u9fff\uf900-\ufaff]/.test(firstChar) ||
    (/^[A-Za-z]/.test(firstChar)
      ? false
      : /^\d{4,6}[A-Za-z]?$/.test(cleanSym) || /\.TWO?$/i.test(symbol))
  const market: 'TW' | 'US' = isTw ? 'TW' : 'US'
  const currency: 'TWD' | 'USD' = market === 'US' ? 'USD' : 'TWD'
  const isEtf = isTw
    ? cleanSym.startsWith('00')
    : ['QQQ', 'VOO', 'SPY', 'VTI', 'VT', 'IVV', 'SOXX', 'SMH', 'SOXQ', 'SCHD'].includes(cleanSym)

  return { symbol, name: name || symbol, market, currency, isEtf }
}

interface TransactionFormModalProps {
  open: boolean
  accounts?: Account[]
  defaultAccount?: Account | null
  initialTx?: Transaction | null
  prefill?: Partial<TransactionPayload>
  recentStocks?: StockSuggestion[]
  onClose: () => void
  onSubmitTransaction: (payload: TransactionPayload, editId?: number) => Promise<void>
}

function brokerSummaryTag(a: Account, market: 'TW' | 'US'): string {
  if (market === 'US') {
    return a.us_fee_free
      ? '美股免手續費'
      : `美股 ${(a.us_fee_rate * 100).toFixed(2)}% · 低消 $${a.us_min_fee}`
  }
  const discText =
    Math.abs(a.tw_fee_discount - 1) < 1e-4
      ? '原價'
      : `${(a.tw_fee_discount * 10).toFixed((a.tw_fee_discount * 10) % 1 === 0 ? 0 : 1)}折`
  return `台股 ${discText} · 整股$${a.tw_min_fee}/零股$${a.tw_odd_lot_min_fee}`
}

function estimateFeeAndTax(
  acct: Account | null | undefined,
  txType: TxType,
  market: 'TW' | 'US',
  qty: number,
  price: number,
  isEtf: boolean
): { fee: number; tax: number } {
  if (!acct || !['BUY', 'SELL', 'MARGIN_BUY', 'MARGIN_SELL'].includes(txType)) {
    return { fee: 0, tax: 0 }
  }
  const notional = Math.max(0, qty * price)
  if (notional <= 0) return { fee: 0, tax: 0 }

  if (market === 'TW') {
    const rawFee = notional * acct.tw_fee_rate * acct.tw_fee_discount
    const minFee = qty > 0 && qty < 1000 ? acct.tw_odd_lot_min_fee : acct.tw_min_fee
    const fee = Math.max(minFee, Math.floor(rawFee))
    // Statutory Taiwan securities transaction tax: 0.1% for ETF, 0.3% for regular stocks
    const tax =
      txType === 'SELL' || txType === 'MARGIN_SELL'
        ? Math.floor(notional * (isEtf ? 0.001 : 0.003))
        : 0
    return { fee, tax }
  }

  if (acct.us_fee_free) return { fee: 0, tax: 0 }
  const fee = Math.round(Math.max(acct.us_min_fee, notional * acct.us_fee_rate) * 100) / 100
  return { fee, tax: 0 }
}

export const TransactionFormModal: React.FC<TransactionFormModalProps> = ({
  open,
  accounts = [],
  defaultAccount,
  initialTx,
  prefill,
  recentStocks = [],
  onClose,
  onSubmitTransaction,
}) => {
  const [submitting, setSubmitting] = useState(false)
  const { blocked: onboardingBlocked, promptBrokerSetup } = useOnboarding()
  const blockedOpen = open && onboardingBlocked && !initialTx

  // 首次使用：尚未設定券商與手續費前，不可新增交易
  useEffect(() => {
    if (blockedOpen) {
      onClose()
      promptBrokerSetup()
    }
  }, [blockedOpen]) // eslint-disable-line react-hooks/exhaustive-deps
  const [error, setError] = useState<string | null>(null)
  const [showAdvanced, setShowAdvanced] = useState(false)
  const [showSuggestions, setShowSuggestions] = useState(false)
  const [remoteSuggestions, setRemoteSuggestions] = useState<StockSuggestion[]>([])
  const [searchingRemote, setSearchingRemote] = useState(false)

  const today = getDateOffset(0)

  // Essential inputs
  const [selectedAccountId, setSelectedAccountId] = useState<number | null>(null)
  const [tradeDate, setTradeDate] = useState(today)
  const [txType, setTxType] = useState<TxType>('BUY')
  const [stockInput, setStockInput] = useState('')
  const [targetStockInput, setTargetStockInput] = useState('')
  const [quantity, setQuantity] = useState('')
  const [price, setPrice] = useState('')

  // Advanced / one-time override fields (collapsed at bottom by default)
  const [marketOverride, setMarketOverride] = useState<'AUTO' | 'TW' | 'US'>('AUTO')
  const [isEtfOverride, setIsEtfOverride] = useState<boolean | null>(null)
  const [feeOverride, setFeeOverride] = useState('')
  const [taxOverride, setTaxOverride] = useState('')
  const [marginRatio, setMarginRatio] = useState('0.6')
  const [selfFunded, setSelfFunded] = useState('')
  const [loanAmount, setLoanAmount] = useState('')
  const [interestRate, setInterestRate] = useState('')
  const [haircut, setHaircut] = useState('1')
  const [note, setNote] = useState('')

  const availableAccounts = useMemo(() => {
    if (accounts.length > 0) return accounts
    return defaultAccount ? [defaultAccount] : []
  }, [accounts, defaultAccount])

  const selectedAccount = useMemo(() => {
    if (selectedAccountId !== null) {
      const hit = availableAccounts.find((a) => a.id === selectedAccountId)
      if (hit) return hit
    }
    return defaultAccount || availableAccounts[0] || null
  }, [selectedAccountId, availableAccounts, defaultAccount])

  const parsedStock = useMemo(() => parseStockQuery(stockInput), [stockInput])
  const parsedTargetStock = useMemo(() => parseStockQuery(targetStockInput), [targetStockInput])
  const effectiveMarket: 'TW' | 'US' = marketOverride === 'AUTO' ? parsedStock.market : marketOverride
  const effectiveCurrency: 'TWD' | 'USD' = effectiveMarket === 'US' ? 'USD' : 'TWD'
  const effectiveIsEtf: boolean = isEtfOverride !== null ? isEtfOverride : parsedStock.isEtf

  // Debounced full-market stock search (TWSE + TPEX + US via backend)
  useEffect(() => {
    const q = stockInput.trim()
    if (!open || !q) {
      setRemoteSuggestions([])
      setSearchingRemote(false)
      return
    }
    let cancelled = false
    setSearchingRemote(true)
    const timer = window.setTimeout(async () => {
      try {
        const items = await api.searchStocks(q, 12)
        if (!cancelled) {
          setRemoteSuggestions(
            items
              .filter((it): it is typeof it & { market: 'TW' | 'US' } => it.market === 'TW' || it.market === 'US')
              .map((it) => ({
                symbol: it.symbol,
                name: it.name,
                market: it.market,
                is_etf: Boolean(it.is_etf),
              }))
          )
        }
      } catch {
        if (!cancelled) setRemoteSuggestions([])
      } finally {
        if (!cancelled) setSearchingRemote(false)
      }
    }, 180)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [open, stockInput])

  // Merge user's recent stocks, remote search hits, and common defaults
  const allSuggestions = useMemo(() => {
    const seen = new Set<string>()
    const merged: StockSuggestion[] = []
    for (const s of [...recentStocks, ...remoteSuggestions, ...COMMON_STOCKS]) {
      const key = `${s.symbol.toUpperCase()}:${s.market}`
      if (!s.symbol || seen.has(key)) continue
      seen.add(key)
      merged.push(s)
    }
    return merged
  }, [recentStocks, remoteSuggestions])

  const normalizedStockSymbol = parsedStock.symbol.toUpperCase().replace(/\.TWO?$/, '')
  const matchedSuggestion = useMemo(
    () =>
      allSuggestions.find(
        (s) =>
          s.symbol.toUpperCase().replace(/\.TWO?$/, '') === normalizedStockSymbol ||
          (parsedStock.name.trim() !== '' &&
            s.name.trim().toLowerCase() === parsedStock.name.trim().toLowerCase())
      ) || null,
    [allSuggestions, normalizedStockSymbol, parsedStock.name]
  )
  const looksLikeValidTicker =
    /^\d{4,6}[A-Za-z]?$/.test(normalizedStockSymbol) ||
    /^[A-Za-z]{1,6}([.-][A-Za-z]{1,2})?$/.test(normalizedStockSymbol)
  const hasStockMatch = Boolean(matchedSuggestion) || looksLikeValidTicker

  const filteredSuggestions = useMemo(() => {
    const q = stockInput.trim().toLowerCase()
    if (!q) return allSuggestions.slice(0, 8)
    const tokens = q.split(/\s+/).filter(Boolean)
    return allSuggestions
      .filter((s) => {
        const symL = s.symbol.toLowerCase()
        const symClean = s.symbol.toUpperCase().replace(/\.TWO?$/, '')
        const nameL = s.name.toLowerCase()
        if (symL.includes(q) || nameL.includes(q) || symClean === normalizedStockSymbol) {
          return true
        }
        return tokens.some((t) => symL.includes(t) || nameL.includes(t))
      })
      .slice(0, 8)
  }, [stockInput, allSuggestions, normalizedStockSymbol])

  // Close modal with Escape key
  useEffect(() => {
    if (!open) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [open, onClose])

  useEffect(() => {
    if (!open) return
    const currentToday = getDateOffset(0)
    setError(null)
    setShowAdvanced(false)
    setShowSuggestions(false)

    if (initialTx) {
      setSelectedAccountId(initialTx.account_id)
      setTradeDate(initialTx.trade_date)
      setTxType(initialTx.tx_type)
      const combined =
        initialTx.name && initialTx.name !== initialTx.symbol
          ? `${initialTx.symbol} ${initialTx.name}`
          : initialTx.symbol
      setStockInput(combined)
      const combinedTarget = initialTx.target_symbol
        ? initialTx.target_name && initialTx.target_name !== initialTx.target_symbol
          ? `${initialTx.target_symbol} ${initialTx.target_name}`
          : initialTx.target_symbol
        : ''
      setTargetStockInput(combinedTarget)
      setMarketOverride(initialTx.market)
      setIsEtfOverride(initialTx.is_etf)
      setQuantity(String(initialTx.quantity))
      setPrice(String(initialTx.price))
      const origAcct = availableAccounts.find((a) => a.id === initialTx.account_id) || defaultAccount || null
      const origAuto = estimateFeeAndTax(
        origAcct,
        initialTx.tx_type,
        initialTx.market,
        initialTx.quantity,
        initialTx.price,
        initialTx.is_etf
      )
      setFeeOverride(
        initialTx.fee !== undefined &&
          initialTx.fee !== null &&
          Math.abs(initialTx.fee - origAuto.fee) > 0.01
          ? String(initialTx.fee)
          : ''
      )
      setTaxOverride(
        initialTx.tax !== undefined &&
          initialTx.tax !== null &&
          Math.abs(initialTx.tax - origAuto.tax) > 0.01
          ? String(initialTx.tax)
          : ''
      )
      setMarginRatio(initialTx.margin_ratio ? String(initialTx.margin_ratio) : '0.6')
      setSelfFunded(initialTx.self_funded_amount ? String(initialTx.self_funded_amount) : '')
      setLoanAmount(initialTx.loan_amount ? String(initialTx.loan_amount) : '')
      setInterestRate(initialTx.interest_rate ? String((initialTx.interest_rate * 100).toFixed(3)) : '')
      setHaircut(initialTx.collateral_haircut ? String(initialTx.collateral_haircut) : '1')
      setNote(initialTx.note || '')
    } else {
      const last = loadLastPrefs()
      const validLastAcctId =
        last.accountId && availableAccounts.some((a) => a.id === last.accountId) ? last.accountId : null
      const initialAcctId = prefill?.account_id ?? validLastAcctId ?? defaultAccount?.id ?? availableAccounts[0]?.id ?? null
      const initialAcct = availableAccounts.find((a) => a.id === initialAcctId) || defaultAccount || null

      const nextType: TxType = prefill?.tx_type || last.txType || 'BUY'
      setSelectedAccountId(initialAcctId)
      // Always default new transaction date to today (local date) unless explicitly prefilled
      setTradeDate(prefill?.trade_date || currentToday)
      setTxType(nextType)
      const combined = prefill?.symbol
        ? prefill.name && prefill.name !== prefill.symbol
          ? `${prefill.symbol} ${prefill.name}`
          : prefill.symbol
        : ''
      setStockInput(combined)
      const combinedTarget = prefill?.target_symbol
        ? prefill.target_name && prefill.target_name !== prefill.target_symbol
          ? `${prefill.target_symbol} ${prefill.target_name}`
          : prefill.target_symbol
        : ''
      setTargetStockInput(combinedTarget)
      setMarketOverride(prefill?.market || 'AUTO')
      setIsEtfOverride(prefill?.is_etf ?? null)
      setQuantity(prefill?.quantity ? String(prefill.quantity) : '')
      setPrice(prefill?.price ? String(prefill.price) : '')
      setFeeOverride('')
      setTaxOverride('')
      setMarginRatio(last.marginRatio || '0.6')
      setSelfFunded('')
      setLoanAmount('')
      const fallbackRate =
        nextType === 'PLEDGE_SET'
          ? ((initialAcct?.default_pledge_rate ?? 0.025) * 100).toFixed(2)
          : ((initialAcct?.default_margin_rate ?? 0.0625) * 100).toFixed(2)
      setInterestRate(fallbackRate)
      setHaircut(String(prefill?.collateral_haircut ?? (last.haircut || '1')))
      setNote('')
    }
  }, [open, initialTx, prefill, defaultAccount, availableAccounts])

  if (!open || blockedOpen) return null

  const needsPrice = ['BUY', 'SELL', 'MARGIN_BUY', 'MARGIN_SELL'].includes(txType)
  const isMarginBuy = txType === 'MARGIN_BUY'
  const isCollateralSet = txType === 'COLLATERAL_SET'
  const isPledgeSet = txType === 'PLEDGE_SET'
  const isPledgeRelease = txType === 'PLEDGE_RELEASE'
  const isCapitalReduction = txType === 'CAPITAL_REDUCTION'
  const isMergerSwap = txType === 'MERGER_SWAP'

  const qtyNum = parseFloat(quantity) || 0
  const priceNum = parseFloat(price) || 0
  const estNotional = needsPrice && priceNum > 0 && qtyNum > 0 ? priceNum * qtyNum : 0
  const autoEst = estimateFeeAndTax(selectedAccount, txType, effectiveMarket, qtyNum, priceNum, effectiveIsEtf)
  const effectiveEstFee = feeOverride !== '' ? Math.max(0, parseFloat(feeOverride) || 0) : autoEst.fee
  const effectiveEstTax = taxOverride !== '' ? Math.max(0, parseFloat(taxOverride) || 0) : autoEst.tax
  const isSellTx = txType === 'SELL' || txType === 'MARGIN_SELL'
  const estNetSettlement =
    estNotional > 0
      ? isSellTx
        ? Math.max(0, estNotional - effectiveEstFee - effectiveEstTax)
        : estNotional + effectiveEstFee + effectiveEstTax
      : 0

  const parsedMarginRatio = parseFloat(marginRatio)
  const effectiveMarginRatio =
    Number.isFinite(parsedMarginRatio) && parsedMarginRatio >= 0 ? parsedMarginRatio : 0.6
  const rawEstMarginLoan = isMarginBuy && estNotional > 0 ? estNotional * effectiveMarginRatio : 0
  const autoEstMarginLoan =
    isMarginBuy && estNotional > 0
      ? effectiveMarket === 'TW' && rawEstMarginLoan >= 1000
        ? Math.floor((rawEstMarginLoan + 1e-6) / 1000) * 1000
        : Math.round(rawEstMarginLoan * 100) / 100
      : 0
  const effectiveEstMarginLoan =
    isMarginBuy && estNotional > 0
      ? loanAmount !== ''
        ? Math.max(0, parseFloat(loanAmount) || 0)
        : autoEstMarginLoan
      : 0
  const autoEstSelfFunded =
    isMarginBuy && estNotional > 0
      ? Math.max(0, Math.round((estNetSettlement - effectiveEstMarginLoan) * 100) / 100)
      : 0
  const effectiveEstSelfFunded =
    isMarginBuy && estNotional > 0
      ? selfFunded !== ''
        ? Math.max(0, parseFloat(selfFunded) || 0)
        : autoEstSelfFunded
      : 0

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    setError(null)
    if (!parsedStock.symbol) {
      setError('請輸入股票代號或名稱（例如：2330 台積電 或 NVDA）')
      return
    }
    if (isMergerSwap && (!parsedTargetStock.symbol || parsedTargetStock.symbol === parsedStock.symbol)) {
      setError('併購換股／換代號請輸入與原代號不同的目標新股票代號（例如：2887 台新新光金 或 META）')
      return
    }
    setSubmitting(true)
    try {
      let finalSymbol = matchedSuggestion?.symbol || parsedStock.symbol
      let finalName =
        matchedSuggestion?.name ||
        (parsedStock.name && parsedStock.name !== parsedStock.symbol ? parsedStock.name : finalSymbol)
      let finalMarket: 'TW' | 'US' =
        marketOverride === 'AUTO' ? (matchedSuggestion?.market || parsedStock.market) : marketOverride
      let finalIsEtf: boolean =
        isEtfOverride !== null
          ? isEtfOverride
          : matchedSuggestion
            ? Boolean(matchedSuggestion.is_etf)
            : parsedStock.isEtf

      // If user submitted directly without clicking a suggestion, resolve via full-market search
      if (!matchedSuggestion) {
        try {
          const hits = await api.searchStocks(stockInput.trim(), 5)
          const exact =
            hits.find(
              (h) =>
                h.symbol.toUpperCase().replace(/\.TWO?$/, '') === normalizedStockSymbol ||
                h.name.trim().toLowerCase() === stockInput.trim().toLowerCase()
            ) || (!looksLikeValidTicker ? hits[0] : undefined)
          if (exact) {
            finalSymbol = exact.symbol
            finalName = exact.name || exact.symbol
            if (marketOverride === 'AUTO' && (exact.market === 'TW' || exact.market === 'US')) {
              finalMarket = exact.market
            }
            if (isEtfOverride === null) finalIsEtf = Boolean(exact.is_etf)
          } else if (!looksLikeValidTicker) {
            setError('找不到此股票，請確認股票代號或從建議清單選擇')
            setSubmitting(false)
            return
          }
        } catch {
          if (!looksLikeValidTicker) {
            setError('找不到此股票，請確認股票代號或名稱')
            setSubmitting(false)
            return
          }
        }
      }

      const finalCurrency: 'TWD' | 'USD' = finalMarket === 'US' ? 'USD' : 'TWD'
      const payload: TransactionPayload = {
        account_id: selectedAccount?.id ?? initialTx?.account_id ?? prefill?.account_id ?? null,
        trade_date: tradeDate,
        tx_type: txType,
        market: finalMarket,
        symbol: finalSymbol,
        name: finalName,
        is_etf: finalIsEtf,
        quantity: parseFloat(quantity),
        price: needsPrice || isCapitalReduction || isMergerSwap ? parseFloat(price) || 0 : 0,
        currency: finalCurrency,
        // US FX rate is automatically fetched by backend based on trade_date
        fx_rate: finalCurrency === 'USD' ? null : 1.0,
        fee: isCapitalReduction || isMergerSwap ? 0 : feeOverride !== '' ? parseFloat(feeOverride) : null,
        tax: isCapitalReduction || isMergerSwap ? 0 : taxOverride !== '' ? parseFloat(taxOverride) : null,
        margin_ratio: isMarginBuy && marginRatio !== '' ? parseFloat(marginRatio) : null,
        self_funded_amount: isMarginBuy && selfFunded !== '' ? parseFloat(selfFunded) : null,
        loan_amount:
          (isMarginBuy || isPledgeSet || isPledgeRelease || txType === 'MARGIN_REPAY') && loanAmount !== ''
            ? parseFloat(loanAmount)
            : null,
        interest_rate:
          (isMarginBuy || isPledgeSet) && interestRate !== '' ? parseFloat(interestRate) / 100 : null,
        collateral_haircut: isCollateralSet && haircut !== '' ? parseFloat(haircut) : null,
        target_symbol: isMergerSwap ? parsedTargetStock.symbol : null,
        target_name: isMergerSwap ? parsedTargetStock.name : null,
        note: note.trim() || null,
      }
      await onSubmitTransaction(payload, initialTx?.id)

      // Remember user's parameters (excluding tradeDate, which always defaults to today)
      if (!initialTx) {
        const nextPrefs: Partial<LastTxPrefs> = {
          accountId: selectedAccount?.id ?? null,
          txType,
        }
        if (isMarginBuy) {
          if (marginRatio) nextPrefs.marginRatio = marginRatio
          if (interestRate) nextPrefs.marginRate = interestRate
        }
        if (isPledgeSet && interestRate) {
          nextPrefs.pledgeRate = interestRate
        }
        if (isCollateralSet && haircut) {
          nextPrefs.haircut = haircut
        }
        saveLastPrefs(nextPrefs)
      }

      onClose()
    } catch (err) {
      setError(err instanceof Error ? err.message : '儲存失敗')
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <ModalPortal>
      <div
        className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/60 backdrop-blur-sm p-0 sm:p-4"
        onMouseDown={(e) => {
          if (e.target === e.currentTarget) onClose()
        }}
      >
        <div className="w-full max-w-lg rounded-t-2xl sm:rounded-2xl border-t sm:border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#131C31] shadow-2xl max-h-[92dvh] sm:max-h-[90dvh] flex flex-col overflow-hidden safe-bottom">
          <div className="sm:hidden flex justify-center pt-2 pb-0.5 shrink-0">
            <span className="h-1 w-10 rounded-full bg-slate-300 dark:bg-slate-700" />
          </div>
          <div className="flex items-center justify-between border-b border-slate-200 dark:border-slate-800 px-4 sm:px-5 py-3 sm:py-4 shrink-0">
            <h2 className="text-base font-bold">{initialTx ? '編輯交易' : '新增交易'}</h2>
            <button
              onClick={onClose}
              className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800"
              title="關閉 (Esc)"
            >
              <X className="h-5 w-5" />
            </button>
          </div>

          <form onSubmit={handleSubmit} className="p-4 sm:p-5 space-y-4 overflow-y-auto flex-1">
          {error && (
            <div className="rounded-xl border border-red-500/30 bg-red-500/10 px-4 py-2.5 text-sm text-red-600 dark:text-red-400">
              {error}
            </div>
          )}

          {/* Row 1: Type + Date */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-medium text-slate-500 dark:text-slate-400 mb-1">類型</label>
              <select
                value={txType}
                onChange={(e) => {
                  const next = e.target.value as TxType
                  setTxType(next)
                  const last = loadLastPrefs()
                  if (next === 'PLEDGE_SET') {
                    setInterestRate(
                      ((selectedAccount?.default_pledge_rate ?? 0.025) * 100).toFixed(2)
                    )
                  } else if (next === 'MARGIN_BUY') {
                    setInterestRate(
                      ((selectedAccount?.default_margin_rate ?? 0.0625) * 100).toFixed(2)
                    )
                  } else if (next === 'COLLATERAL_SET' && !haircut) {
                    setHaircut(last.haircut || '1')
                  } else if (next === 'CAPITAL_REDUCTION' && !price) {
                    setPrice(effectiveMarket === 'TW' ? '10' : '0')
                  } else if (next === 'MERGER_SWAP') {
                    setPrice('0')
                  }
                }}
                className="w-full rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2.5 text-sm"
              >
                {Object.entries(TX_TYPE_LABELS).map(([k, label]) => (
                  <option key={k} value={k}>
                    {label}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-500 dark:text-slate-400 mb-1">交易日期</label>
              <input
                type="date"
                value={tradeDate}
                onChange={(e) => setTradeDate(e.target.value)}
                className="w-full rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2.5 text-sm"
                required
              />
            </div>
          </div>

          {/* Row 2: Single Integrated Stock Code + Name Input */}
          <div className="relative">
            <div className="flex items-center justify-between mb-1">
              <label className="text-xs font-medium text-slate-500 dark:text-slate-400">
                {isMergerSwap ? '原股票代號 / 名稱（換出標的）' : '股票代號 / 名稱'}
              </label>
              {stockInput.trim() && (
                <div className="flex items-center gap-1.5 text-[11px]">
                  <span className="rounded bg-blue-500/10 text-blue-600 dark:text-blue-400 px-1.5 py-0.5 font-medium">
                    {effectiveMarket === 'TW' ? '台股 · TWD' : '美股 · USD（自動帶入當日匯率）'}
                  </span>
                  {effectiveIsEtf && (
                    <span className="rounded bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 px-1.5 py-0.5 font-medium">
                      ETF
                    </span>
                  )}
                </div>
              )}
            </div>
            <input
              type="text"
              value={stockInput}
              onFocus={() => setShowSuggestions(true)}
              onBlur={() => setTimeout(() => setShowSuggestions(false), 150)}
              onChange={(e) => {
                setStockInput(e.target.value)
                setMarketOverride('AUTO')
                setIsEtfOverride(null)
                setShowSuggestions(true)
              }}
              placeholder="輸入代號與名稱，如：2330 台積電 或 NVDA"
              className="w-full rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-3.5 py-2.5 text-sm focus:border-blue-500 focus:outline-none"
              required
            />
            {showSuggestions && (filteredSuggestions.length > 0 || stockInput.trim()) && (
              <div className="absolute z-20 mt-1 w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 shadow-lg overflow-hidden">
                {filteredSuggestions.map((s) => (
                  <button
                    key={s.symbol}
                    type="button"
                    onMouseDown={() => {
                      setStockInput(s.name && s.name !== s.symbol ? `${s.symbol} ${s.name}` : s.symbol)
                      setMarketOverride(s.market)
                      setIsEtfOverride(Boolean(s.is_etf))
                      setShowSuggestions(false)
                    }}
                    className="w-full flex items-center justify-between px-3.5 py-2 text-xs hover:bg-slate-100 dark:hover:bg-slate-800 text-left"
                  >
                    <span>
                      <strong className="font-semibold">{s.symbol}</strong>{' '}
                      <span className="text-slate-500 dark:text-slate-400">
                        {s.name !== s.symbol ? s.name : ''}
                      </span>
                    </span>
                    <span className="text-[10px] text-slate-400">
                      {s.market} {s.is_etf ? '· ETF' : ''}
                    </span>
                  </button>
                  ))}
                {searchingRemote && (
                  <div className="flex items-center gap-1.5 px-3.5 py-2 text-xs text-slate-400">
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    <span>搜尋台美股市場中…</span>
                  </div>
                )}
                {!searchingRemote && stockInput.trim() && !hasStockMatch && (
                  <div className="px-3.5 py-2 text-xs text-slate-500 dark:text-slate-400">
                    {filteredSuggestions.length > 0
                      ? '請從建議清單選擇股票以完成輸入'
                      : '找不到此股票，請確認股票代號或名稱'}
                  </div>
                )}
              </div>
            )}
            {!searchingRemote && stockInput.trim() && !hasStockMatch && !showSuggestions && (
              <p className="mt-1 text-xs text-red-500">
                {filteredSuggestions.length > 0
                  ? '請從建議清單選擇股票以完成輸入'
                  : '找不到此股票，請確認股票代號或名稱'}
              </p>
            )}
          </div>

          {/* Target Symbol Input for Merger Swap / Symbol Rename */}
          {isMergerSwap && (
            <div>
              <div className="flex items-center justify-between mb-1">
                <label className="text-xs font-medium text-amber-600 dark:text-amber-400">
                  新股票代號 / 名稱（換入標的）
                </label>
                {targetStockInput.trim() && (
                  <span className="rounded bg-amber-500/10 text-amber-600 dark:text-amber-400 px-1.5 py-0.5 text-[11px] font-medium">
                    {parsedTargetStock.market === 'TW' ? '台股 · TWD' : '美股 · USD'}
                  </span>
                )}
              </div>
              <input
                type="text"
                value={targetStockInput}
                onChange={(e) => setTargetStockInput(e.target.value)}
                placeholder="輸入合併後或更名後的新代號，如：2887 台新新光金 或 META"
                className="w-full rounded-xl border border-amber-500/40 bg-white dark:bg-slate-900 px-3.5 py-2.5 text-sm focus:border-amber-500 focus:outline-none"
                required
              />
            </div>
          )}

          {/* Row 3: Core Numbers (Price on left, Quantity on right) */}
          <div
            className={`grid gap-3 ${
              needsPrice || isPledgeSet || isCapitalReduction || isMergerSwap ? 'grid-cols-2' : 'grid-cols-1'
            }`}
          >
            {needsPrice && (
              <div>
                <label className="block text-xs font-medium text-slate-500 dark:text-slate-400 mb-1">
                  成交單價 ({effectiveCurrency})
                </label>
                <input
                  type="number"
                  step="any"
                  min="0"
                  value={price}
                  onChange={(e) => setPrice(e.target.value)}
                  placeholder="輸入成交價"
                  className="w-full rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-3.5 py-2.5 text-sm tabular-nums"
                  required
                />
              </div>
            )}
            {isCapitalReduction && (
              <div>
                <label className="block text-xs font-medium text-slate-500 dark:text-slate-400 mb-1">
                  每減 1 股退還金額 ({effectiveCurrency})
                </label>
                <input
                  type="number"
                  step="any"
                  min="0"
                  value={price}
                  onChange={(e) => setPrice(e.target.value)}
                  placeholder="台股現金減資為 10，虧損減資為 0"
                  className="w-full rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-3.5 py-2.5 text-sm tabular-nums"
                  required
                />
              </div>
            )}
            <div>
              <label className="block text-xs font-medium text-slate-500 dark:text-slate-400 mb-1">
                {isCapitalReduction
                  ? '減資減少股數'
                  : isMergerSwap
                    ? '換入後新股總股數'
                    : '股數'}
              </label>
              <input
                type="number"
                step="any"
                min="0"
                value={quantity}
                onChange={(e) => setQuantity(e.target.value)}
                placeholder={
                  isCapitalReduction
                    ? '如 20% 減資 1000 股填 200'
                    : isMergerSwap
                      ? '1:1 換代號填原股數，併購填換得新股數'
                      : effectiveMarket === 'TW'
                        ? '如 1000'
                        : '如 10'
                }
                className="w-full rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-3.5 py-2.5 text-sm tabular-nums"
                required
              />
            </div>
            {isMergerSwap && (
              <div>
                <label className="block text-xs font-medium text-slate-500 dark:text-slate-400 mb-1">
                  另收現金對價總額 ({effectiveCurrency}，無填 0)
                </label>
                <input
                  type="number"
                  step="any"
                  min="0"
                  value={price}
                  onChange={(e) => setPrice(e.target.value)}
                  placeholder="0"
                  className="w-full rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-3.5 py-2.5 text-sm tabular-nums"
                />
              </div>
            )}
            {isPledgeSet && (
              <div>
                <label className="block text-xs font-medium text-slate-500 dark:text-slate-400 mb-1">
                  質押借款金額 (TWD)
                </label>
                <input
                  type="number"
                  step="any"
                  min="0"
                  value={loanAmount}
                  onChange={(e) => setLoanAmount(e.target.value)}
                  placeholder="如 500000"
                  className="w-full rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-3.5 py-2.5 text-sm tabular-nums"
                  required
                />
              </div>
            )}
          </div>

          {/* Corporate Action Live Explanation Preview */}
          {isCapitalReduction && qtyNum > 0 && (
            <div className="rounded-xl border border-amber-500/30 bg-amber-500/[0.06] px-3.5 py-2.5 text-xs space-y-1 text-slate-600 dark:text-slate-300 tabular-nums">
              <div className="flex items-center justify-between font-semibold text-amber-600 dark:text-amber-400">
                <span>現金減資試算</span>
                <span>
                  退還本金：
                  {effectiveCurrency === 'TWD'
                    ? formatTWD(qtyNum * priceNum)
                    : formatMoney(qtyNum * priceNum, 'USD', 2)}
                </span>
              </div>
              <p className="text-[11px] text-slate-500 dark:text-slate-400">
                系統將等比縮減所有未賣出批次與鎖定股數、直接以退還本金扣減持股成本，完整保留原始買進日期且不產生假性損益。
              </p>
            </div>
          )}

          {isMergerSwap && parsedStock.symbol && parsedTargetStock.symbol && (
            <div className="rounded-xl border border-amber-500/30 bg-amber-500/[0.06] px-3.5 py-2.5 text-xs space-y-1 text-slate-600 dark:text-slate-300">
              <div className="font-semibold text-amber-600 dark:text-amber-400">
                換股預覽：{parsedStock.symbol} → {parsedTargetStock.symbol}
                {qtyNum > 0 ? `（換得 ${qtyNum.toLocaleString('zh-TW')} 股）` : ''}
              </div>
              <p className="text-[11px] text-slate-500 dark:text-slate-400">
                系統會將原標的之現股、融資與抵繳／質押部位無縫移轉至新代號，完整保留原始買進日期、成本與借款利率。
              </p>
            </div>
          )}

          {/* Row 4: Broker Selector (placed neatly below core inputs, never at the top) */}
          {availableAccounts.length > 0 && (
            <div>
              <div className="flex items-center justify-between mb-1">
                <label className="text-xs font-medium text-slate-500 dark:text-slate-400">交易券商參數</label>
                {selectedAccount && (
                  <span className="text-[11px] text-slate-400">
                    {brokerSummaryTag(selectedAccount, effectiveMarket)}
                  </span>
                )}
              </div>
              <select
                value={selectedAccount?.id ?? ''}
                onChange={(e) => {
                  const nextId = Number(e.target.value)
                  setSelectedAccountId(nextId)
                  // Always clear fee/tax overrides when changing broker so estimated fee & tax recalculate immediately
                  setFeeOverride('')
                  setTaxOverride('')
                  const nextAcct = availableAccounts.find((a) => a.id === nextId)
                  if (nextAcct) {
                    if (txType === 'PLEDGE_SET') {
                      setInterestRate((nextAcct.default_pledge_rate * 100).toFixed(2))
                    } else if (txType === 'MARGIN_BUY') {
                      setInterestRate((nextAcct.default_margin_rate * 100).toFixed(2))
                    }
                  }
                }}
                className="w-full rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2.5 text-sm"
              >
                {availableAccounts.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.name}（{brokerSummaryTag(a, effectiveMarket)}）
                  </option>
                ))}
              </select>
            </div>
          )}

          {/* Live Notional, Fee, Tax & Net Settlement Preview */}
          {estNotional > 0 && (
            <div className="rounded-xl bg-slate-100/80 dark:bg-slate-800/60 px-3.5 py-2.5 text-xs tabular-nums space-y-1.5">
              <div className="flex items-center justify-between">
                <span className="text-slate-500 dark:text-slate-400">預估成交金額</span>
                <span className="font-medium text-slate-700 dark:text-slate-200">
                  {effectiveCurrency === 'TWD'
                    ? formatTWD(estNotional)
                    : formatMoney(estNotional, 'USD', 2)}
                </span>
              </div>
              <div className="flex items-center justify-between">
                <span className="text-slate-500 dark:text-slate-400">
                  預估手續費{feeOverride !== '' ? '（手動覆寫）' : ''}
                </span>
                <span className="font-medium text-slate-700 dark:text-slate-200">
                  {effectiveCurrency === 'TWD'
                    ? formatTWD(effectiveEstFee)
                    : formatMoney(effectiveEstFee, 'USD', 2)}
                </span>
              </div>
              {(isSellTx || effectiveEstTax > 0) && (
                <div className="flex items-center justify-between">
                  <span className="text-slate-500 dark:text-slate-400">
                    預估證交稅{taxOverride !== '' ? '（手動覆寫）' : effectiveIsEtf && effectiveMarket === 'TW' ? '（ETF 0.1%）' : ''}
                  </span>
                  <span className="font-medium text-slate-700 dark:text-slate-200">
                    {effectiveCurrency === 'TWD'
                      ? formatTWD(effectiveEstTax)
                      : formatMoney(effectiveEstTax, 'USD', 2)}
                  </span>
                </div>
              )}
              <div className="flex items-center justify-between pt-1.5 border-t border-slate-200/80 dark:border-slate-700/80">
                <span className="font-medium text-slate-600 dark:text-slate-300">
                  {isSellTx ? '預估賣出淨收款' : '預估買進總交割'}
                </span>
                <span className="font-bold text-slate-900 dark:text-white">
                  {effectiveCurrency === 'TWD'
                    ? formatTWD(estNetSettlement)
                    : `${formatMoney(estNetSettlement, 'USD', 2)}（自動依交易日匯率換算）`}
                </span>
              </div>
              {isMarginBuy && (
                <>
                  <div className="flex items-center justify-between">
                    <span className="text-slate-500 dark:text-slate-400">
                      預估融資借款
                      {loanAmount !== ''
                        ? '（手動覆寫）'
                        : `（${(effectiveMarginRatio * 100).toFixed(0)}%${effectiveMarket === 'TW' && rawEstMarginLoan >= 1000 ? '，仟元捨去' : ''}）`}
                    </span>
                    <span className="font-medium text-slate-700 dark:text-slate-200">
                      {effectiveCurrency === 'TWD'
                        ? formatTWD(effectiveEstMarginLoan)
                        : formatMoney(effectiveEstMarginLoan, 'USD', 2)}
                    </span>
                  </div>
                  <div className="flex items-center justify-between">
                    <span className="font-medium text-indigo-600 dark:text-indigo-400">
                      預估融資自備款{selfFunded !== '' ? '（手動覆寫）' : ''}
                    </span>
                    <span className="font-bold text-indigo-600 dark:text-indigo-400">
                      {effectiveCurrency === 'TWD'
                        ? formatTWD(effectiveEstSelfFunded)
                        : formatMoney(effectiveEstSelfFunded, 'USD', 2)}
                    </span>
                  </div>
                </>
              )}
            </div>
          )}

          {/* Quick Haircut pills for Collateral Set */}
          {isCollateralSet && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-indigo-500/5 border border-indigo-500/20 px-3.5 py-2.5 text-xs">
              <span className="text-slate-600 dark:text-slate-300">
                抵繳折數：{(parseFloat(haircut || '1') * 100).toFixed(0)}%
              </span>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => setHaircut('1')}
                  className={`rounded-lg px-2.5 py-1 font-medium border transition ${
                    Math.abs(parseFloat(haircut || '0') - 1) < 1e-6
                      ? 'bg-indigo-600 text-white border-indigo-600'
                      : 'border-slate-300 dark:border-slate-700 hover:border-indigo-400'
                  }`}
                >
                  100%
                </button>
                <button
                  type="button"
                  onClick={() => setHaircut('0.7')}
                  className={`rounded-lg px-2.5 py-1 font-medium border transition ${
                    Math.abs(parseFloat(haircut || '0') - 0.7) < 1e-6
                      ? 'bg-indigo-600 text-white border-indigo-600'
                      : 'border-slate-300 dark:border-slate-700 hover:border-indigo-400'
                  }`}
                >
                  上市 70%
                </button>
                <button
                  type="button"
                  onClick={() => setHaircut('0.6')}
                  className={`rounded-lg px-2.5 py-1 font-medium border transition ${
                    Math.abs(parseFloat(haircut || '0') - 0.6) < 1e-6
                      ? 'bg-indigo-600 text-white border-indigo-600'
                      : 'border-slate-300 dark:border-slate-700 hover:border-indigo-400'
                  }`}
                >
                  上櫃 60%
                </button>
              </div>
            </div>
          )}

          {/* Collapsible Bottom Drawer: Meaningful Leverage / Note Options Only */}
          <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-900/50 overflow-hidden">
            <button
              type="button"
              onClick={() => setShowAdvanced((v) => !v)}
              className="w-full flex items-center justify-between px-3.5 py-2.5 text-xs text-slate-600 dark:text-slate-300 hover:bg-slate-100/70 dark:hover:bg-slate-800/60 transition"
            >
              <span className="inline-flex items-center gap-1.5 font-medium">
                <SlidersHorizontal className="h-3.5 w-3.5 text-slate-400" />
                {isMarginBuy
                  ? '進階參數（手續費覆寫、融資成數、利率、備註）'
                  : isCollateralSet
                    ? '進階參數（自訂折數、備註）'
                    : isPledgeSet
                      ? '進階參數（質押利率、備註）'
                      : isPledgeRelease || txType === 'MARGIN_REPAY'
                        ? '進階參數（償還金額、備註）'
                        : needsPrice
                          ? '進階參數（手續費／證交稅覆寫、備註）'
                          : '進階參數（備註）'}
              </span>
              {showAdvanced ? (
                <ChevronUp className="h-3.5 w-3.5 text-slate-400" />
              ) : (
                <ChevronDown className="h-3.5 w-3.5 text-slate-400" />
              )}
            </button>

            {showAdvanced && (
              <div className="border-t border-slate-200 dark:border-slate-800 p-3.5 space-y-3 text-xs">
                {needsPrice && (
                  <div className="grid grid-cols-2 gap-2.5">
                    <div>
                      <label className="block text-slate-500 mb-1">
                        手續費 ({effectiveCurrency}，留空自動算)
                      </label>
                      <input
                        type="number"
                        step="any"
                        min="0"
                        value={feeOverride}
                        onChange={(e) => setFeeOverride(e.target.value)}
                        placeholder={`自動：${autoEst.fee}`}
                        className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 py-1.5 tabular-nums"
                      />
                    </div>
                    <div>
                      <label className="block text-slate-500 mb-1">
                        證交稅 ({effectiveCurrency}，留空自動算)
                      </label>
                      <input
                        type="number"
                        step="any"
                        min="0"
                        value={taxOverride}
                        onChange={(e) => setTaxOverride(e.target.value)}
                        placeholder={`自動：${autoEst.tax}`}
                        className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 py-1.5 tabular-nums"
                      />
                    </div>
                  </div>
                )}
                {isMarginBuy && (
                  <div className="space-y-2.5">
                    <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
                      <div>
                        <label className="block text-slate-500 mb-1">融資成數</label>
                        <input
                          type="number"
                          step="0.05"
                          value={marginRatio}
                          onChange={(e) => setMarginRatio(e.target.value)}
                          className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 py-1.5 tabular-nums"
                        />
                      </div>
                      <div>
                        <label className="block text-slate-500 mb-1">自備款</label>
                        <input
                          type="number"
                          step="any"
                          value={selfFunded}
                          onChange={(e) => setSelfFunded(e.target.value)}
                          placeholder={estNotional > 0 ? `自動：${autoEstSelfFunded}` : '自動計算'}
                          className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 py-1.5 tabular-nums"
                        />
                      </div>
                      <div>
                        <label className="block text-slate-500 mb-1">融資借款</label>
                        <input
                          type="number"
                          step="any"
                          value={loanAmount}
                          onChange={(e) => setLoanAmount(e.target.value)}
                          placeholder={estNotional > 0 ? `自動：${autoEstMarginLoan}` : '自動計算'}
                          className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 py-1.5 tabular-nums"
                        />
                      </div>
                      <div>
                        <label className="block text-slate-500 mb-1">年利率 (%)</label>
                        <input
                          type="number"
                          step="0.01"
                          value={interestRate}
                          onChange={(e) => setInterestRate(e.target.value)}
                          className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 py-1.5 tabular-nums"
                        />
                      </div>
                    </div>
                    {estNotional > 0 && (
                      <div className="rounded-lg border border-indigo-500/20 bg-indigo-500/5 px-3 py-2 tabular-nums space-y-1">
                        <div className="flex items-center justify-between">
                          <span className="font-medium text-indigo-700 dark:text-indigo-300">
                            融資自備款試算{selfFunded !== '' ? '（手動覆寫）' : '（買進總交割 − 融資借款）'}
                          </span>
                          <span className="font-bold text-indigo-700 dark:text-indigo-300">
                            {effectiveCurrency === 'TWD'
                              ? formatTWD(effectiveEstSelfFunded)
                              : formatMoney(effectiveEstSelfFunded, 'USD', 2)}
                          </span>
                        </div>
                        <div className="flex items-center justify-between text-[11px] text-slate-500 dark:text-slate-400">
                          <span>
                            融資借款
                            {loanAmount !== ''
                              ? '（手動覆寫）'
                              : `（成數 ${(effectiveMarginRatio * 100).toFixed(0)}%${effectiveMarket === 'TW' && rawEstMarginLoan >= 1000 ? '，仟元無條件捨去' : ''}）`}
                          </span>
                          <span className="font-medium text-slate-700 dark:text-slate-300">
                            {effectiveCurrency === 'TWD'
                              ? formatTWD(effectiveEstMarginLoan)
                              : formatMoney(effectiveEstMarginLoan, 'USD', 2)}
                          </span>
                        </div>
                      </div>
                    )}
                  </div>
                )}

                {isCollateralSet && (
                  <div>
                    <label className="block text-slate-500 mb-1">自訂抵繳折數 (0~1)</label>
                    <input
                      type="number"
                      step="0.05"
                      min="0"
                      max="1"
                      value={haircut}
                      onChange={(e) => setHaircut(e.target.value)}
                      className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 py-1.5 tabular-nums"
                    />
                  </div>
                )}

                {(isPledgeSet || isPledgeRelease || txType === 'MARGIN_REPAY') && (
                  <div className="grid grid-cols-2 gap-2.5">
                    {!isPledgeSet && (
                      <div>
                        <label className="block text-slate-500 mb-1">償還借款金額 (留空按比例)</label>
                        <input
                          type="number"
                          step="any"
                          value={loanAmount}
                          onChange={(e) => setLoanAmount(e.target.value)}
                          className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 py-1.5 tabular-nums"
                        />
                      </div>
                    )}
                    {isPledgeSet && (
                      <div>
                        <label className="block text-slate-500 mb-1">質押年利率 (%)</label>
                        <input
                          type="number"
                          step="0.01"
                          value={interestRate}
                          onChange={(e) => setInterestRate(e.target.value)}
                          className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 py-1.5 tabular-nums"
                        />
                      </div>
                    )}
                  </div>
                )}

                <div>
                  <label className="block text-slate-500 dark:text-slate-400 mb-1">備註</label>
                  <input
                    type="text"
                    value={note}
                    onChange={(e) => setNote(e.target.value)}
                    placeholder="選填備註..."
                    className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 py-1.5"
                  />
                </div>
              </div>
            )}
          </div>

          <div className="flex justify-end gap-2.5 pt-2 border-t border-slate-200 dark:border-slate-800">
            <button
              type="button"
              onClick={onClose}
              className="rounded-xl border border-slate-300 dark:border-slate-700 px-4 py-2 text-sm font-medium hover:bg-slate-50 dark:hover:bg-slate-800"
            >
              取消
            </button>
            <button
              type="submit"
              disabled={submitting || (Boolean(stockInput.trim()) && !hasStockMatch)}
              className="rounded-xl bg-blue-600 hover:bg-blue-700 px-5 py-2 text-sm font-semibold text-white shadow-sm disabled:opacity-50"
            >
              {submitting ? '儲存中...' : initialTx ? '儲存修改' : '確認新增'}
            </button>
          </div>
        </form>
        </div>
      </div>
    </ModalPortal>
  )
}
