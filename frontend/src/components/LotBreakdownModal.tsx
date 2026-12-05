import React, { useEffect } from 'react'
import { X } from 'lucide-react'
import type { HoldingItem } from '../types/api'
import { usePreferences } from '../context/PreferencesContext'
import { ModalPortal } from './ModalPortal'
import { formatMoney, formatNumber, formatPct, formatSignedMoney } from '../utils/format'

interface LotBreakdownModalProps {
  holding: HoldingItem | null
  usdTwdRate?: number
  onClose: () => void
}

const SOURCE_LABEL: Record<string, string> = {
  BUY: '現股買進',
  MARGIN_BUY: '融資買進',
  MARGIN_REPAY: '融資現償轉現股',
  STOCK_DIVIDEND: '股票股利(零成本)',
}

export const LotBreakdownModal: React.FC<LotBreakdownModalProps> = ({
  holding,
  usdTwdRate = 32.0,
  onClose,
}) => {
  const { pnlText, formatVal, displayCurrency } = usePreferences()
  const nativeCurrency = displayCurrency === 'NATIVE'

  useEffect(() => {
    if (!holding) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [holding, onClose])

  if (!holding) return null
  const isUsHolding = holding.market === 'US' || holding.currency === 'USD'
  const totalCostOrig = holding.lots.reduce((sum, lot) => sum + lot.remaining_cost_orig, 0)
  const fxRate = holding.fx_rate > 0 ? holding.fx_rate : usdTwdRate > 0 ? usdTwdRate : 1
  const origDivisor = isUsHolding ? fxRate : 1
  const nativeInterest = holding.accrued_interest_twd / origDivisor
  const nativeSellFee = (holding.est_sell_fee_twd ?? 0) / origDivisor
  const nativeSellTax = (holding.est_sell_tax_twd ?? 0) / origDivisor
  const nativeUnrealizedPnl =
    holding.market_value_orig -
    totalCostOrig -
    nativeSellFee -
    nativeSellTax -
    (holding.position_type === 'MARGIN' ? nativeInterest : 0)
  const nativeInvested =
    totalCostOrig -
    (holding.position_type === 'MARGIN' ? holding.margin_loan_twd / origDivisor : 0)
  const nativeReturnPct =
    nativeInvested > 0 ? (nativeUnrealizedPnl / nativeInvested) * 100 : 0
  const displayCurrencyLabel = nativeCurrency ? holding.currency : displayCurrency
  const formatHoldingValue = (twdValue: number, nativeValue: number) =>
    nativeCurrency
      ? formatMoney(nativeValue, holding.currency, 2)
      : formatVal(twdValue, usdTwdRate)

  const usdBadge = (
    <span className="inline-flex shrink-0 items-center justify-center rounded px-1.5 py-0.5 text-[10px] font-bold tracking-wide bg-indigo-500/15 text-indigo-600 dark:bg-indigo-400/20 dark:text-indigo-300">
      USD
    </span>
  )
  const twdBadge = (
    <span className="inline-flex shrink-0 items-center justify-center rounded px-1.5 py-0.5 text-[10px] font-bold tracking-wide bg-slate-200/80 text-slate-600 dark:bg-slate-700/80 dark:text-slate-300">
      TWD
    </span>
  )

  return (
    <ModalPortal>
      <div
        className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/60 backdrop-blur-sm p-0 sm:p-4"
        onMouseDown={(e) => {
          if (e.target === e.currentTarget) onClose()
        }}
      >
        <div className="w-full max-w-4xl rounded-t-2xl sm:rounded-2xl border-t sm:border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#131C31] shadow-2xl max-h-[92dvh] sm:max-h-[90dvh] flex flex-col overflow-hidden safe-bottom">
        <div className="sm:hidden flex justify-center pt-2 pb-0.5 shrink-0">
          <span className="h-1 w-10 rounded-full bg-slate-300 dark:bg-slate-700" />
        </div>
        <div className="flex items-start justify-between gap-4 border-b border-slate-200 dark:border-slate-800 px-4 sm:px-6 py-3 sm:py-4">
          <div>
            <div className="flex items-center gap-2">
              <h2 className="text-lg font-bold">
                {holding.symbol} {holding.name !== holding.symbol ? holding.name : ''}
              </h2>
              <span
                className={`rounded-md px-2 py-0.5 text-xs font-semibold ${
                  holding.position_type === 'MARGIN'
                    ? 'bg-amber-500/15 text-amber-600 dark:text-amber-400'
                    : 'bg-blue-500/15 text-blue-600 dark:text-blue-400'
                }`}
              >
                {holding.position_type === 'MARGIN' ? '融資部位' : '現股部位'}
              </span>
            </div>
            <div className="mt-1 flex flex-wrap gap-4 text-xs text-slate-500 dark:text-slate-400 tabular-nums">
              <span>總股數：{formatNumber(holding.quantity, 4)}</span>
              <span>可用：{formatNumber(holding.available_qty, 4)}</span>
              <span>
                FIFO 均價（不含手續費）：
                {nativeCurrency
                  ? formatMoney(holding.avg_cost_orig, holding.currency, 4, true)
                  : formatVal(holding.avg_cost_twd, usdTwdRate, false, 4, true)}
              </span>
              {holding.collateral_locked_qty > 0 && (
                <span className="text-indigo-500 font-medium">
                  抵繳鎖定：{formatNumber(holding.collateral_locked_qty, 4)} 股（折數 {(holding.collateral_haircut * 100).toFixed(0)}%）
                </span>
              )}
              {holding.pledge_locked_qty > 0 && (
                <span className="text-purple-500 font-medium">
                  質押鎖定：{formatNumber(holding.pledge_locked_qty, 4)} 股
                </span>
              )}
            </div>
          </div>
          <button onClick={onClose} className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800">
            <X className="h-5 w-5" />
          </button>
        </div>

        <div className="p-6 space-y-5 overflow-y-auto">
          {/* Summary strip */}
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
            <div className="rounded-xl bg-slate-50 dark:bg-slate-800/60 p-3">
              <div className="text-xs text-slate-500 dark:text-slate-400">
                {isUsHolding ? '總成本（美金 / 台幣）' : `總成本 (${displayCurrencyLabel})`}
              </div>
              {isUsHolding ? (
                <div className="mt-1 space-y-1 tabular-nums">
                  <div className="flex items-center gap-1.5 text-sm font-bold leading-snug">
                    {usdBadge}
                    <span>{formatMoney(totalCostOrig, 'USD', 2)}</span>
                  </div>
                  <div className="flex items-center gap-1.5 text-xs font-semibold leading-snug text-slate-600 dark:text-slate-300">
                    {twdBadge}
                    <span>{formatMoney(holding.total_cost_twd, 'TWD', 0)}</span>
                  </div>
                </div>
              ) : (
                <div className="mt-1 text-base font-bold tabular-nums">
                  {formatHoldingValue(holding.total_cost_twd, totalCostOrig)}
                </div>
              )}
            </div>
            <div className="rounded-xl bg-slate-50 dark:bg-slate-800/60 p-3">
              <div className="text-xs text-slate-500 dark:text-slate-400">
                {isUsHolding ? '即時市值（美金 / 台幣）' : `即時市值 (${displayCurrencyLabel})`}
              </div>
              {isUsHolding ? (
                <div className="mt-1 space-y-1 tabular-nums">
                  <div className="flex items-center gap-1.5 text-sm font-bold leading-snug">
                    {usdBadge}
                    <span>{formatMoney(holding.market_value_orig, 'USD', 2)}</span>
                  </div>
                  <div className="flex items-center gap-1.5 text-xs font-semibold leading-snug text-slate-600 dark:text-slate-300">
                    {twdBadge}
                    <span>{formatMoney(holding.market_value_twd, 'TWD', 0)}</span>
                  </div>
                </div>
              ) : (
                <div className="mt-1 text-base font-bold tabular-nums">
                  {formatHoldingValue(holding.market_value_twd, holding.market_value_orig)}
                </div>
              )}
            </div>
            <div className="rounded-xl bg-slate-50 dark:bg-slate-800/60 p-3">
              <div className="text-xs text-slate-500 dark:text-slate-400">
                {isUsHolding ? '未實現損益（美金 / 台幣）' : '未實現損益（淨利潤）'}
              </div>
              {isUsHolding ? (
                <div className="mt-1 space-y-1 tabular-nums">
                  <div className={`flex items-center gap-1.5 text-sm font-bold leading-snug ${pnlText(nativeUnrealizedPnl)}`}>
                    {usdBadge}
                    <span>
                      {formatSignedMoney(nativeUnrealizedPnl, 'USD')} ({formatPct(nativeReturnPct)})
                    </span>
                  </div>
                  <div className={`flex items-center gap-1.5 text-xs font-semibold leading-snug ${pnlText(holding.unrealized_pnl_twd)}`}>
                    {twdBadge}
                    <span>
                      {formatSignedMoney(holding.unrealized_pnl_twd, 'TWD')} ({formatPct(holding.unrealized_return_pct)})
                    </span>
                  </div>
                </div>
              ) : (
                <div
                  className={`mt-1 text-base font-bold tabular-nums ${pnlText(
                    nativeCurrency ? nativeUnrealizedPnl : holding.unrealized_pnl_twd
                  )}`}
                >
                  {nativeCurrency
                    ? `${formatSignedMoney(nativeUnrealizedPnl, holding.currency)} (${formatPct(nativeReturnPct)})`
                    : `${formatVal(holding.unrealized_pnl_twd, usdTwdRate, true)} (${formatPct(holding.unrealized_return_pct)})`}
                </div>
              )}
            </div>
            <div className="rounded-xl bg-slate-50 dark:bg-slate-800/60 p-3">
              <div className="text-xs text-slate-500 dark:text-slate-400">累計未實現利息</div>
              <div className="mt-1 text-base font-bold tabular-nums text-amber-500">
                {nativeCurrency
                  ? formatMoney(nativeInterest, holding.currency, 2)
                  : formatVal(holding.accrued_interest_twd, usdTwdRate)}
              </div>
            </div>
          </div>

          <section className="rounded-xl border border-blue-500/20 bg-blue-500/[0.04] p-4">
            <h3 className="text-sm font-semibold">未實現損益（淨利潤）</h3>
            <div className="mt-3 grid grid-cols-2 sm:grid-cols-3 gap-2 text-xs tabular-nums">
              <div>
                <div className="text-slate-500 dark:text-slate-400">
                  {isUsHolding ? '即時市值（美金 / 台幣）' : '即時市值'}
                </div>
                {isUsHolding ? (
                  <div className="mt-0.5 space-y-1">
                    <div className="flex items-center gap-1.5 font-medium">
                      {usdBadge}
                      <span>{formatMoney(holding.market_value_orig, 'USD', 2)}</span>
                    </div>
                    <div className="flex items-center gap-1.5 font-medium text-slate-600 dark:text-slate-300">
                      {twdBadge}
                      <span>{formatMoney(holding.market_value_twd, 'TWD', 0)}</span>
                    </div>
                  </div>
                ) : (
                  <div className="font-medium">
                    {formatHoldingValue(holding.market_value_twd, holding.market_value_orig)}
                  </div>
                )}
              </div>
              <div>
                <div className="text-slate-500 dark:text-slate-400">
                  {isUsHolding ? '總成本（含買進手續費）' : '總成本（含買進手續費）'}
                </div>
                {isUsHolding ? (
                  <div className="mt-0.5 space-y-1">
                    <div className="flex items-center gap-1.5 font-medium">
                      {usdBadge}
                      <span>− {formatMoney(totalCostOrig, 'USD', 2)}</span>
                    </div>
                    <div className="flex items-center gap-1.5 font-medium text-slate-600 dark:text-slate-300">
                      {twdBadge}
                      <span>− {formatMoney(holding.total_cost_twd, 'TWD', 0)}</span>
                    </div>
                  </div>
                ) : (
                  <div className="font-medium">
                    − {formatHoldingValue(holding.total_cost_twd, totalCostOrig)}
                  </div>
                )}
              </div>
              <div>
                <div className="text-slate-500 dark:text-slate-400">預估賣出手續費</div>
                <div className="font-medium">
                  − {formatHoldingValue(holding.est_sell_fee_twd ?? 0, nativeSellFee)}
                </div>
              </div>
              <div>
                <div className="text-slate-500 dark:text-slate-400">預估賣出證交稅</div>
                <div className="font-medium">
                  − {formatHoldingValue(holding.est_sell_tax_twd ?? 0, nativeSellTax)}
                </div>
              </div>
              {holding.position_type === 'MARGIN' && (
                <div>
                  <div className="text-slate-500 dark:text-slate-400">累計融資利息</div>
                  <div className="font-medium">
                    − {formatHoldingValue(holding.accrued_interest_twd, nativeInterest)}
                  </div>
                </div>
              )}
              <div>
                <div className="text-slate-500 dark:text-slate-400">
                  {isUsHolding ? '未實現損益（美金 / 台幣）' : '未實現損益（淨利潤）'}
                </div>
                {isUsHolding ? (
                  <div className="mt-0.5 space-y-1">
                    <div className={`flex items-center gap-1.5 font-semibold ${pnlText(nativeUnrealizedPnl)}`}>
                      {usdBadge}
                      <span>
                        = {formatSignedMoney(nativeUnrealizedPnl, 'USD')} ({formatPct(nativeReturnPct)})
                      </span>
                    </div>
                    <div className={`flex items-center gap-1.5 font-semibold ${pnlText(holding.unrealized_pnl_twd)}`}>
                      {twdBadge}
                      <span>
                        = {formatSignedMoney(holding.unrealized_pnl_twd, 'TWD')} ({formatPct(holding.unrealized_return_pct)})
                      </span>
                    </div>
                  </div>
                ) : (
                  <div
                    className={`font-semibold ${pnlText(
                      nativeCurrency ? nativeUnrealizedPnl : holding.unrealized_pnl_twd
                    )}`}
                  >
                    = {nativeCurrency
                      ? formatSignedMoney(nativeUnrealizedPnl, holding.currency)
                      : formatVal(holding.unrealized_pnl_twd, usdTwdRate, true)}
                  </div>
                )}
              </div>
            </div>
            <p className="mt-3 text-[11px] text-slate-500 dark:text-slate-400">
              {isUsHolding
                ? '美股同時顯示美金原幣與台幣（含匯差，依買進成交匯率與即時匯率計算）未實現損益；賣出費用與融資利息依目前匯率換算，尚未實際賣出。'
                : '這是依目前報價估算的淨利潤，尚未實際賣出。'}
            </p>
          </section>

          {/* Lots Table */}
          <div>
            <h3 className="text-sm font-semibold mb-2">
              底層 FIFO 批次明細（依買進時間先進先出）
            </h3>
            <div className="overflow-x-auto rounded-xl border border-slate-200 dark:border-slate-700">
              <table className="w-full text-xs">
                <thead className="bg-slate-100 dark:bg-slate-800/90 text-slate-600 dark:text-slate-300">
                  <tr>
                    <th className="px-3 py-2.5 text-left">買進日期</th>
                    <th className="px-3 py-2.5 text-left">來源</th>
                    <th className="px-3 py-2.5 text-right">剩餘/原始股數</th>
                    <th className="px-3 py-2.5 text-right">成交單價</th>
                    {holding.market === 'US' && <th className="px-3 py-2.5 text-right">成交匯率</th>}
                    <th className="px-3 py-2.5 text-right">
                      剩餘成本 ({displayCurrencyLabel})
                    </th>
                    {holding.position_type === 'MARGIN' && (
                      <>
                        <th className="px-3 py-2.5 text-right">融資借款</th>
                        <th className="px-3 py-2.5 text-right">利率 / 計息天數</th>
                        <th className="px-3 py-2.5 text-right">累計利息</th>
                      </>
                    )}
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200 dark:divide-slate-800 tabular-nums">
                  {holding.lots.map((lot) => (
                    <tr key={lot.lot_id}>
                      <td className="px-3 py-2.5">{lot.trade_date}</td>
                      <td className="px-3 py-2.5">{SOURCE_LABEL[lot.source] || lot.source}</td>
                      <td className="px-3 py-2.5 text-right">
                        {formatNumber(lot.remaining_qty, 4)} / {formatNumber(lot.initial_qty, 4)}
                      </td>
                      <td className="px-3 py-2.5 text-right">{formatMoney(lot.unit_price_orig, lot.currency, 2)}</td>
                      {holding.market === 'US' && (
                        <td className="px-3 py-2.5 text-right">{lot.fx_rate.toFixed(2)}</td>
                      )}
                    <td className="px-3 py-2.5 text-right font-medium">
                      {nativeCurrency
                        ? formatMoney(lot.remaining_cost_orig, lot.currency, 2)
                        : formatVal(lot.remaining_cost_twd, usdTwdRate)}
                    </td>
                    {holding.position_type === 'MARGIN' && (
                      <>
                        <td className="px-3 py-2.5 text-right">
                          {nativeCurrency
                            ? formatMoney(
                                lot.remaining_loan_twd /
                                  (holding.currency === 'USD' ? fxRate : 1),
                                holding.currency,
                                2
                              )
                            : formatVal(lot.remaining_loan_twd, usdTwdRate)}
                        </td>
                        <td className="px-3 py-2.5 text-right">
                          {(lot.interest_rate * 100).toFixed(2)}% / {lot.holding_days}天
                        </td>
                        <td className="px-3 py-2.5 text-right text-amber-500">
                          {nativeCurrency
                            ? formatMoney(
                                lot.accrued_interest_twd /
                                  (holding.currency === 'USD' ? fxRate : 1),
                                holding.currency,
                                2
                              )
                            : formatVal(lot.accrued_interest_twd, usdTwdRate)}
                        </td>
                      </>
                    )}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {holding.position_type === 'MARGIN' && holding.market === 'TW' && (
              <p className="mt-2 text-[11px] text-slate-500 dark:text-slate-400">
                台股融資依券商實務採「買進 T+2 交易日交割起息，計算至基準日 T+2 交易日前一日（算頭不算尾、自動排除週末與台股休市日）」，單筆利息四捨五入至整數元。
              </p>
            )}
          </div>
        </div>
      </div>
    </div>
    </ModalPortal>
  )
}
