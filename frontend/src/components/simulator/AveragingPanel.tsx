import React, { useEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowRight,
  Layers,
  Scale,
  Sparkles,
  Target,
  TrendingDown,
  TrendingUp,
} from 'lucide-react'
import { usePreferences } from '../../context/PreferencesContext'
import type { Account, HoldingItem } from '../../types/api'
import { formatMoney, formatNumber, formatPct, formatSignedMoney } from '../../utils/format'
import {
  buildFeeConfigFromAccount,
  holdingRowKey,
  inferIsTwEtf,
  simulateAveraging,
  simulatePartialSell,
} from '../../utils/pnlSimulator'

interface AveragingPanelProps {
  accounts: Account[]
  accountsById: Map<number, Account>
  defaultAccount: Account | null | undefined
  holdings: HoldingItem[]
  liveFx: number
}

function parsePositiveFloat(raw: string, fallback = 0): number {
  const n = Number(raw)
  return Number.isFinite(n) && n >= 0 ? n : fallback
}

function formatPriceInput(val: number, market: 'TW' | 'US'): string {
  if (!Number.isFinite(val) || val <= 0) return ''
  const decimals = market === 'US' ? 2 : val >= 100 ? 1 : 2
  return String(Number(val.toFixed(decimals)))
}

export const AveragingPanel: React.FC<AveragingPanelProps> = ({
  accounts,
  accountsById,
  defaultAccount,
  holdings,
  liveFx,
}) => {
  const { pnlText } = usePreferences()

  const [subMode, setSubMode] = useState<'dca' | 'partial_sell'>('dca')
  const [holdingKey, setHoldingKey] = useState<string>('')
  const [market, setMarket] = useState<'TW' | 'US'>('TW')
  const [isEtf, setIsEtf] = useState<boolean>(false)
  const [accountId, setAccountId] = useState<string>('default')

  const [existingQtyStr, setExistingQtyStr] = useState<string>('1000')
  const [existingPriceStr, setExistingPriceStr] = useState<string>('120')
  const [actionPriceStr, setActionPriceStr] = useState<string>('100')
  const [addInputMode, setAddInputMode] = useState<'qty' | 'budget'>('qty')
  const [addQtyStr, setAddQtyStr] = useState<string>('1000')
  const [addBudgetStr, setAddBudgetStr] = useState<string>('100000')
  const [desiredTargetStr, setDesiredTargetStr] = useState<string>('')
  const [partialSellQtyStr, setPartialSellQtyStr] = useState<string>('500')
  const [fxStr, setFxStr] = useState<string>(() => liveFx.toFixed(2))
  const fxInitRef = useRef(false)

  useEffect(() => {
    if (!fxInitRef.current && liveFx > 0) {
      fxInitRef.current = true
      setFxStr(liveFx.toFixed(2))
    }
  }, [liveFx])

  const activeAccount = useMemo<Account | null>(() => {
    if (accountId !== 'default') {
      const id = Number(accountId)
      if (accountsById.has(id)) return accountsById.get(id) ?? null
    }
    return defaultAccount ?? accounts[0] ?? null
  }, [accountId, accountsById, defaultAccount, accounts])

  const feeConfig = useMemo(
    () => buildFeeConfigFromAccount(activeAccount, market, isEtf, false),
    [activeAccount, market, isEtf]
  )

  const loadHolding = (h: HoldingItem) => {
    setHoldingKey(holdingRowKey(h))
    setMarket(h.market)
    setIsEtf(inferIsTwEtf(h.symbol, h.market))
    setAccountId(String(h.account_id))
    const unitCost = h.market === 'US' ? h.avg_cost_orig : h.avg_cost_twd
    setExistingQtyStr(String(Number(h.quantity.toFixed(h.market === 'US' ? 4 : 0))))
    setExistingPriceStr(formatPriceInput(unitCost, h.market))
    setActionPriceStr(formatPriceInput(h.current_price, h.market))
    setAddQtyStr(h.market === 'TW' ? '1000' : String(Number((h.quantity * 0.5).toFixed(2))))
    setPartialSellQtyStr(String(Number((h.quantity * 0.5).toFixed(h.market === 'US' ? 4 : 0))))
    setDesiredTargetStr('')
    setFxStr(liveFx.toFixed(2))
  }

  const effectiveAddQty = useMemo(() => {
    if (addInputMode === 'qty') return parsePositiveFloat(addQtyStr, 0)
    const budget = parsePositiveFloat(addBudgetStr, 0)
    const px = parsePositiveFloat(actionPriceStr, 0)
    if (budget <= 0 || px <= 0) return 0
    return market === 'TW' ? Math.floor(budget / px) : Number((budget / px).toFixed(4))
  }, [addInputMode, addQtyStr, addBudgetStr, actionPriceStr, market])

  const existingQty = parsePositiveFloat(existingQtyStr, 0)
  const existingAvg = parsePositiveFloat(existingPriceStr, 0)
  const actionPrice = parsePositiveFloat(actionPriceStr, 0)
  const fx = parsePositiveFloat(fxStr, liveFx) || liveFx

  const dcaResult = useMemo(
    () =>
      simulateAveraging({
        market,
        existingQty,
        existingAvgPrice: existingAvg,
        addQty: effectiveAddQty,
        addPrice: actionPrice,
        feeConfig,
        fxRate: fx,
        desiredTargetAvgPrice:
          desiredTargetStr.trim() !== '' ? parsePositiveFloat(desiredTargetStr, 0) : null,
      }),
    [market, existingQty, existingAvg, effectiveAddQty, actionPrice, feeConfig, fx, desiredTargetStr]
  )

  const partialSellResult = useMemo(
    () =>
      simulatePartialSell({
        market,
        existingQty,
        existingAvgPrice: existingAvg,
        sellQty: parsePositiveFloat(partialSellQtyStr, 0),
        sellPrice: actionPrice,
        feeConfig,
        fxRate: fx,
      }),
    [market, existingQty, existingAvg, partialSellQtyStr, actionPrice, feeConfig, fx]
  )

  const currency = market === 'US' ? 'USD' : 'TWD'
  const qtyDecimals = market === 'US' ? 4 : 0

  return (
    <div className="space-y-4">
      {/* Sub-Mode Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <button
          type="button"
          onClick={() => setSubMode('dca')}
          className={`card p-3.5 text-left transition border-2 ${
            subMode === 'dca'
              ? 'border-blue-500 bg-blue-500/[0.04]'
              : 'border-transparent hover:border-slate-300 dark:hover:border-slate-700'
          }`}
        >
          <div className="flex items-center gap-2 font-bold text-sm text-slate-900 dark:text-slate-100">
            <Layers className="w-4 h-4 text-blue-600 dark:text-blue-400" />
            往下攤平 / 加碼試算
          </div>
          <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-1">
            套牢想拉低均價或逢低加碼？算算看再買幾張，均價與解套價會降到多少。
          </p>
        </button>

        <button
          type="button"
          onClick={() => setSubMode('partial_sell')}
          className={`card p-3.5 text-left transition border-2 ${
            subMode === 'partial_sell'
              ? 'border-emerald-500 bg-emerald-500/[0.04]'
              : 'border-transparent hover:border-slate-300 dark:hover:border-slate-700'
          }`}
        >
          <div className="flex items-center gap-2 font-bold text-sm text-slate-900 dark:text-slate-100">
            <Scale className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />
            分批停利 / 減碼鎖利
          </div>
          <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-1">
            漲多了想先賣一半落袋為安？算算看可收回多少本金，剩下的股票實質成本降到多少！
          </p>
        </button>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-start">
        {/* LEFT: Inputs */}
        <div className="lg:col-span-5 card p-4 sm:p-5 space-y-4">
          {/* Quick-Pick Current Holdings */}
          {holdings.length > 0 && (
            <div className="space-y-1.5">
              <div className="text-xs font-semibold text-slate-700 dark:text-slate-200">
                一鍵帶入目前持股：
              </div>
              <div className="flex flex-wrap gap-1.5 max-h-24 overflow-y-auto">
                {holdings.slice(0, 12).map((h) => {
                  const key = holdingRowKey(h)
                  return (
                    <button
                      key={key}
                      type="button"
                      onClick={() => loadHolding(h)}
                      className={`rounded-lg border px-2 py-1 text-[11px] font-medium transition ${
                        holdingKey === key
                          ? 'border-blue-500 bg-blue-500/15 text-blue-700 dark:text-blue-300 font-semibold'
                          : 'border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/60 text-slate-700 dark:text-slate-300 hover:border-blue-400'
                      }`}
                    >
                      {h.symbol} {h.name !== h.symbol ? h.name.slice(0, 4) : ''}
                    </button>
                  )
                })}
              </div>
            </div>
          )}

          {/* Market + Existing Position */}
          <div className="space-y-3">
            <div className="flex items-center justify-between">
              <span className="text-xs font-bold text-slate-800 dark:text-slate-100">
                1. 您目前手上的持倉
              </span>
              <div className="inline-flex rounded-lg bg-slate-100 dark:bg-slate-800 p-0.5 text-[11px]">
                <button
                  type="button"
                  onClick={() => setMarket('TW')}
                  className={`rounded-md px-2 py-0.5 font-semibold ${
                    market === 'TW'
                      ? 'bg-white dark:bg-slate-700 text-slate-900 dark:text-white shadow-sm'
                      : 'text-slate-500'
                  }`}
                >
                  台股
                </button>
                <button
                  type="button"
                  onClick={() => setMarket('US')}
                  className={`rounded-md px-2 py-0.5 font-semibold ${
                    market === 'US'
                      ? 'bg-white dark:bg-slate-700 text-slate-900 dark:text-white shadow-sm'
                      : 'text-slate-500'
                  }`}
                >
                  美股
                </button>
              </div>
            </div>

            <div className="grid grid-cols-2 gap-2.5">
              <div>
                <label className="block text-[11px] text-slate-500 mb-1">原有股數</label>
                <input
                  type="number"
                  step={market === 'US' ? 'any' : '1'}
                  min="0"
                  value={existingQtyStr}
                  onChange={(e) => setExistingQtyStr(e.target.value)}
                  className="w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2 text-sm font-bold tabular-nums focus:border-blue-500 focus:outline-none"
                />
              </div>
              <div>
                <label className="block text-[11px] text-slate-500 mb-1">
                  原有均價 ({currency})
                </label>
                <input
                  type="number"
                  step="any"
                  min="0"
                  value={existingPriceStr}
                  onChange={(e) => setExistingPriceStr(e.target.value)}
                  className="w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2 text-sm font-bold tabular-nums focus:border-blue-500 focus:outline-none"
                />
              </div>
            </div>
          </div>

          {/* Action Inputs */}
          <div className="space-y-3 pt-2 border-t border-slate-200/70 dark:border-slate-800">
            <span className="block text-xs font-bold text-slate-800 dark:text-slate-100">
              {subMode === 'dca' ? '2. 預計加碼買進條件' : '2. 預計分批賣出條件'}
            </span>

            <div>
              <label className="block text-[11px] text-slate-500 mb-1">
                {subMode === 'dca' ? `加碼買進價 (${currency})` : `賣出價格 (${currency})`}
              </label>
              <input
                type="number"
                step="any"
                min="0"
                value={actionPriceStr}
                onChange={(e) => setActionPriceStr(e.target.value)}
                className="w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2 text-sm font-bold tabular-nums focus:border-blue-500 focus:outline-none"
              />
            </div>

            {subMode === 'dca' ? (
              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <label className="text-[11px] text-slate-500">加碼方式</label>
                  <div className="inline-flex rounded-lg bg-slate-100 dark:bg-slate-800 p-0.5 text-[11px]">
                    <button
                      type="button"
                      onClick={() => setAddInputMode('qty')}
                      className={`rounded-md px-2 py-0.5 font-semibold ${
                        addInputMode === 'qty'
                          ? 'bg-white dark:bg-slate-700 text-slate-900 dark:text-white shadow-sm'
                          : 'text-slate-500'
                      }`}
                    >
                      輸入股數
                    </button>
                    <button
                      type="button"
                      onClick={() => setAddInputMode('budget')}
                      className={`rounded-md px-2 py-0.5 font-semibold ${
                        addInputMode === 'budget'
                          ? 'bg-white dark:bg-slate-700 text-slate-900 dark:text-white shadow-sm'
                          : 'text-slate-500'
                      }`}
                    >
                      輸入預算金額
                    </button>
                  </div>
                </div>

                {addInputMode === 'qty' ? (
                  <input
                    type="number"
                    step={market === 'US' ? 'any' : '1'}
                    min="0"
                    value={addQtyStr}
                    onChange={(e) => setAddQtyStr(e.target.value)}
                    className="w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2 text-sm font-bold tabular-nums focus:border-blue-500 focus:outline-none"
                  />
                ) : (
                  <div className="space-y-1">
                    <input
                      type="number"
                      step="any"
                      min="0"
                      value={addBudgetStr}
                      onChange={(e) => setAddBudgetStr(e.target.value)}
                      className="w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2 text-sm font-bold tabular-nums focus:border-blue-500 focus:outline-none"
                    />
                    <div className="text-[11px] text-blue-600 dark:text-blue-400 tabular-nums">
                      可買進約 {formatNumber(effectiveAddQty, qtyDecimals)} 股
                    </div>
                  </div>
                )}

                {/* Reverse Target Average Solver */}
                <div className="rounded-xl bg-blue-500/[0.05] border border-blue-500/20 p-3 space-y-2 mt-2">
                  <div className="flex items-center gap-1.5 text-[11px] font-bold text-blue-700 dark:text-blue-300">
                    <Target className="w-3.5 h-3.5" />
                    進階反推：想把均價降到多少？（選填）
                  </div>
                  <input
                    type="number"
                    step="any"
                    min="0"
                    value={desiredTargetStr}
                    onChange={(e) => setDesiredTargetStr(e.target.value)}
                    placeholder={`輸入目標均價（例如 ${actionPrice > 0 && existingAvg > 0 ? ((actionPrice + existingAvg) / 2).toFixed(1) : '110'}）`}
                    className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 py-1.5 text-xs font-semibold tabular-nums focus:border-blue-500 focus:outline-none"
                  />
                  {desiredTargetStr.trim() !== '' && (
                    dcaResult.reversePossible && dcaResult.reverseNeededQty !== null ? (
                      <div className="flex items-center justify-between gap-2 text-[11px] text-slate-700 dark:text-slate-200 tabular-nums">
                        <span>
                          需再買 <strong>{formatNumber(dcaResult.reverseNeededQty, qtyDecimals)} 股</strong>
                          （約 {formatMoney(dcaResult.reverseNeededCashTwd ?? 0, 'TWD', 0)}）
                        </span>
                        <button
                          type="button"
                          onClick={() => {
                            setAddInputMode('qty')
                            setAddQtyStr(String(dcaResult.reverseNeededQty))
                          }}
                          className="shrink-0 rounded-md bg-blue-600 px-2 py-0.5 text-[10px] font-semibold text-white hover:bg-blue-700"
                        >
                          套用
                        </button>
                      </div>
                    ) : dcaResult.reverseReason ? (
                      <div className="text-[11px] text-amber-600 dark:text-amber-400">
                        {dcaResult.reverseReason}
                      </div>
                    ) : null
                  )}
                </div>
              </div>
            ) : (
              <div className="space-y-2">
                <label className="block text-[11px] text-slate-500">本次賣出股數</label>
                <input
                  type="number"
                  step={market === 'US' ? 'any' : '1'}
                  min="0"
                  max={existingQty}
                  value={partialSellQtyStr}
                  onChange={(e) => setPartialSellQtyStr(e.target.value)}
                  className="w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2 text-sm font-bold tabular-nums focus:border-blue-500 focus:outline-none"
                />
                <div className="flex flex-wrap gap-1">
                  {[
                    { label: '賣 25%', r: 0.25 },
                    { label: '賣一半 50%', r: 0.5 },
                    { label: '賣 75%', r: 0.75 },
                    { label: '全數清倉', r: 1 },
                  ].map((p) => (
                    <button
                      key={p.label}
                      type="button"
                      onClick={() => {
                        const q =
                          p.r === 1
                            ? existingQty
                            : market === 'TW'
                              ? Math.floor(existingQty * p.r)
                              : Number((existingQty * p.r).toFixed(4))
                        setPartialSellQtyStr(String(q))
                      }}
                      className="rounded-md border border-slate-200 dark:border-slate-700 px-2 py-0.5 text-[11px] text-slate-600 dark:text-slate-300 hover:border-emerald-500"
                    >
                      {p.label}
                    </button>
                  ))}
                </div>
              </div>
            )}

            {market === 'US' && (
              <div>
                <label className="block text-[11px] text-slate-500 mb-1">美元匯率 (USD/TWD)</label>
                <input
                  type="number"
                  step="0.01"
                  value={fxStr}
                  onChange={(e) => setFxStr(e.target.value)}
                  className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 py-1.5 text-xs tabular-nums"
                />
              </div>
            )}
          </div>
        </div>

        {/* RIGHT: Plain-Language Results */}
        <div className="lg:col-span-7 space-y-4">
          {subMode === 'dca' ? (
            <>
              {/* DCA Plain-Language Verdict */}
              <div className="card p-4 sm:p-5 border-l-4 border-l-blue-500 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <div className="text-xs font-semibold text-slate-500 dark:text-slate-400">
                      攤平／加碼後的新平均成本
                    </div>
                    <div className="mt-1 flex items-baseline gap-2 tabular-nums">
                      <span className="text-sm text-slate-400 line-through">
                        {formatMoney(existingAvg, currency, 2, true)}
                      </span>
                      <ArrowRight className="w-4 h-4 text-slate-400" />
                      <span className="text-2xl sm:text-3xl font-extrabold text-blue-600 dark:text-blue-400">
                        {formatMoney(dcaResult.newAvgPrice, currency, 2, true)}
                      </span>
                      {Math.abs(dcaResult.avgPriceChangePct) >= 0.01 && (
                        <span
                          className={`text-sm font-bold ${
                            dcaResult.avgPriceChangePct < 0
                              ? 'text-emerald-600 dark:text-emerald-400'
                              : 'text-amber-600 dark:text-amber-400'
                          }`}
                        >
                          ({dcaResult.avgPriceChangePct > 0 ? '+' : ''}
                          {dcaResult.avgPriceChangePct.toFixed(2)}%)
                        </span>
                      )}
                    </div>
                  </div>

                  <div className="rounded-xl bg-slate-100/80 dark:bg-slate-800/70 px-3.5 py-2 text-right tabular-nums">
                    <div className="text-[11px] text-slate-500 flex items-center justify-end gap-1">
                      <Sparkles className="w-3 h-3 text-amber-500" />
                      新解套回本價（含稅費）
                    </div>
                    <div className="text-base font-bold text-slate-900 dark:text-slate-100">
                      {formatMoney(dcaResult.breakevenSellPrice, currency, 2, true)}
                    </div>
                  </div>
                </div>

                <p className="text-xs leading-relaxed text-slate-600 dark:text-slate-300 bg-slate-50 dark:bg-slate-800/50 rounded-xl px-3.5 py-2.5">
                  再準備{' '}
                  <strong className="text-slate-900 dark:text-slate-100">
                    {formatMoney(dcaResult.addTotalCashTwd, 'TWD', 0)}
                  </strong>{' '}
                  加碼買進{' '}
                  <strong className="text-slate-900 dark:text-slate-100">
                    {formatNumber(effectiveAddQty, qtyDecimals)} 股
                  </strong>
                  後，總持股會變成{' '}
                  <strong className="text-slate-900 dark:text-slate-100">
                    {formatNumber(dcaResult.newTotalQty, qtyDecimals)} 股
                  </strong>
                  ，股價只要從加碼價反彈{' '}
                  <strong className="text-blue-600 dark:text-blue-400">
                    {dcaResult.neededGainFromAddPricePct >= 0 ? '+' : ''}
                    {dcaResult.neededGainFromAddPricePct.toFixed(2)}%
                  </strong>{' '}
                  到 {formatMoney(dcaResult.breakevenSellPrice, currency, 2, true)} 就能全部解套回本！
                </p>
              </div>

              <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
                <div className="kpi-card">
                  <div className="kpi-label">本次需投入資金</div>
                  <div className="kpi-value tabular-nums">
                    {formatMoney(dcaResult.addTotalCashTwd, 'TWD', 0)}
                  </div>
                  <div className="kpi-sub tabular-nums">
                    含手續費 {formatMoney(dcaResult.addBuyFeeOrig * fx, 'TWD', 0)}
                  </div>
                </div>
                <div className="kpi-card">
                  <div className="kpi-label">加碼後總股數</div>
                  <div className="kpi-value tabular-nums">
                    {formatNumber(dcaResult.newTotalQty, qtyDecimals)} 股
                  </div>
                  <div className="kpi-sub tabular-nums">
                    原有 {formatNumber(existingQty, qtyDecimals)} + 新增{' '}
                    {formatNumber(effectiveAddQty, qtyDecimals)}
                  </div>
                </div>
                <div className="kpi-card col-span-2 sm:col-span-1">
                  <div className="kpi-label">含買費實質均價</div>
                  <div className="kpi-value tabular-nums">
                    {formatMoney(dcaResult.newAvgCostInclFee, currency, 2, true)}
                  </div>
                  <div className="kpi-sub">已計入買進手續費</div>
                </div>
              </div>
            </>
          ) : (
            <>
              {/* Partial Sell Plain-Language Verdict */}
              <div
                className={`card p-4 sm:p-5 border-l-4 space-y-3 ${
                  partialSellResult.realizedPnlTwd >= 0
                    ? 'border-l-red-500'
                    : 'border-l-emerald-500'
                }`}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <div className="text-xs font-semibold text-slate-500 dark:text-slate-400 flex items-center gap-1">
                      {partialSellResult.realizedPnlTwd >= 0 ? (
                        <TrendingUp className="w-4 h-4 text-red-500" />
                      ) : (
                        <TrendingDown className="w-4 h-4 text-emerald-500" />
                      )}
                      本次賣出落袋損益（已扣稅費）
                    </div>
                    <div
                      className={`mt-1 text-2xl sm:text-3xl font-extrabold tabular-nums ${pnlText(
                        partialSellResult.realizedPnlTwd
                      )}`}
                    >
                      {formatSignedMoney(partialSellResult.realizedPnlTwd, 'TWD', 0)}
                      <span className="ml-2 text-base font-bold">
                        ({formatPct(partialSellResult.realizedRoiPct)})
                      </span>
                    </div>
                  </div>

                  {partialSellResult.remainingQty > 0 &&
                    partialSellResult.effectiveRemainingUnitCost !== null && (
                      <div className="rounded-xl bg-emerald-500/10 border border-emerald-500/20 px-3.5 py-2 text-right tabular-nums">
                        <div className="text-[11px] text-emerald-700 dark:text-emerald-300 font-semibold">
                          剩餘持股實質成本
                        </div>
                        <div className="text-base font-extrabold text-emerald-700 dark:text-emerald-300">
                          {partialSellResult.effectiveRemainingUnitCost <= 0
                            ? `🎉 零成本 (${
                                partialSellResult.effectiveRemainingUnitCost < 0
                                  ? `-${formatMoney(
                                      Math.abs(partialSellResult.effectiveRemainingUnitCost),
                                      currency,
                                      2,
                                      true
                                    )}`
                                  : '0'
                              })`
                            : formatMoney(
                                partialSellResult.effectiveRemainingUnitCost,
                                currency,
                                2,
                                true
                              )}
                        </div>
                      </div>
                    )}
                </div>

                <p className="text-xs leading-relaxed text-slate-600 dark:text-slate-300 bg-slate-50 dark:bg-slate-800/50 rounded-xl px-3.5 py-2.5">
                  賣出{' '}
                  <strong className="text-slate-900 dark:text-slate-100">
                    {formatNumber(parsePositiveFloat(partialSellQtyStr, 0), qtyDecimals)} 股
                  </strong>
                  可實拿現金{' '}
                  <strong className="text-slate-900 dark:text-slate-100">
                    {formatMoney(partialSellResult.sellNetProceedsTwd, 'TWD', 0)}
                  </strong>
                  （已收回原投入本金的{' '}
                  <strong className="text-blue-600 dark:text-blue-400">
                    {partialSellResult.costRecoveryPct.toFixed(1)}%
                  </strong>
                  ）。
                  {partialSellResult.remainingQty > 0 &&
                    partialSellResult.effectiveRemainingUnitCost !== null &&
                    (partialSellResult.effectiveRemainingUnitCost <= 0 ? (
                      <>
                        {' '}
                        <strong className="text-emerald-600 dark:text-emerald-400">
                          恭喜！剩下的 {formatNumber(partialSellResult.remainingQty, qtyDecimals)} 股已完全零成本持有！
                        </strong>
                      </>
                    ) : (
                      <>
                        {' '}
                        若把這次賺的錢拿來攤提，剩下的{' '}
                        {formatNumber(partialSellResult.remainingQty, qtyDecimals)} 股實質成本會降到{' '}
                        <strong className="text-slate-900 dark:text-slate-100">
                          {formatMoney(
                            partialSellResult.effectiveRemainingUnitCost,
                            currency,
                            2,
                            true
                          )}
                        </strong>
                        。
                      </>
                    ))}
                </p>
              </div>

              <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
                <div className="kpi-card">
                  <div className="kpi-label">本次收回現金 (TWD)</div>
                  <div className="kpi-value tabular-nums">
                    {formatMoney(partialSellResult.sellNetProceedsTwd, 'TWD', 0)}
                  </div>
                  <div className="kpi-sub tabular-nums">
                    本金回收率 {partialSellResult.costRecoveryPct.toFixed(1)}%
                  </div>
                </div>
                <div className="kpi-card">
                  <div className="kpi-label">剩餘股數</div>
                  <div className="kpi-value tabular-nums">
                    {formatNumber(partialSellResult.remainingQty, qtyDecimals)} 股
                  </div>
                  <div className="kpi-sub">
                    {partialSellResult.remainingQty === 0 ? '已全數清倉' : '繼續參與後續行情'}
                  </div>
                </div>
                <div className="kpi-card col-span-2 sm:col-span-1">
                  <div className="kpi-label">本次手續費＋稅</div>
                  <div className="kpi-value tabular-nums">
                    {formatMoney(
                      (partialSellResult.sellFeeOrig + partialSellResult.sellTaxOrig) * fx,
                      'TWD',
                      0
                    )}
                  </div>
                  <div className="kpi-sub tabular-nums">
                    費 {formatMoney(partialSellResult.sellFeeOrig * fx, 'TWD', 0)} · 稅{' '}
                    {formatMoney(partialSellResult.sellTaxOrig * fx, 'TWD', 0)}
                  </div>
                </div>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  )
}
