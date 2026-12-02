import React, { useEffect } from 'react'
import { Lock, PlusCircle, TrendingDown, Unlock, X } from 'lucide-react'
import type { HoldingItem, TxType } from '../types/api'
import { usePreferences } from '../context/PreferencesContext'
import { ModalPortal } from './ModalPortal'
import { formatMoney, formatNumber, formatPct } from '../utils/format'

interface LotBreakdownModalProps {
  holding: HoldingItem | null
  usdTwdRate?: number
  onClose: () => void
  onQuickAction: (action: TxType, h: HoldingItem) => void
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
  onQuickAction,
}) => {
  const { pnlText, formatVal, displayCurrency } = usePreferences()

  useEffect(() => {
    if (!holding) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [holding, onClose])

  if (!holding) return null

  return (
    <ModalPortal>
      <div
        className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm p-3 sm:p-4"
        onMouseDown={(e) => {
          if (e.target === e.currentTarget) onClose()
        }}
      >
        <div className="w-full max-w-4xl rounded-2xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#131C31] shadow-2xl max-h-[90dvh] flex flex-col overflow-hidden">
        <div className="flex items-start justify-between gap-4 border-b border-slate-200 dark:border-slate-800 px-6 py-4">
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
                {formatVal(holding.avg_cost_twd, usdTwdRate, false, 4, true)}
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
                FIFO 剩餘成本 ({displayCurrency})
              </div>
              <div className="mt-1 text-base font-bold tabular-nums">
                {formatVal(holding.total_cost_twd, usdTwdRate)}
              </div>
            </div>
            <div className="rounded-xl bg-slate-50 dark:bg-slate-800/60 p-3">
              <div className="text-xs text-slate-500 dark:text-slate-400">即時市值 ({displayCurrency})</div>
              <div className="mt-1 text-base font-bold tabular-nums">
                {formatVal(holding.market_value_twd, usdTwdRate)}
              </div>
            </div>
            <div className="rounded-xl bg-slate-50 dark:bg-slate-800/60 p-3">
              <div className="text-xs text-slate-500 dark:text-slate-400">
                {holding.position_type === 'MARGIN'
                  ? '未實現損益（已扣稅費與資息）'
                  : '未實現損益（已扣稅費）'}
              </div>
              <div className={`mt-1 text-base font-bold tabular-nums ${pnlText(holding.unrealized_pnl_twd)}`}>
                {formatVal(holding.unrealized_pnl_twd, usdTwdRate, true)} ({formatPct(holding.unrealized_return_pct)})
              </div>
              {((holding.est_sell_fee_twd ?? 0) > 0 ||
                (holding.est_sell_tax_twd ?? 0) > 0 ||
                (holding.position_type === 'MARGIN' && holding.accrued_interest_twd > 0)) && (
                <div className="mt-0.5 text-[11px] text-slate-400 tabular-nums">
                  預估賣出費 {formatVal(holding.est_sell_fee_twd ?? 0, usdTwdRate)} · 稅{' '}
                  {formatVal(holding.est_sell_tax_twd ?? 0, usdTwdRate)}
                  {holding.position_type === 'MARGIN' && holding.accrued_interest_twd > 0
                    ? ` · 資息 ${formatVal(holding.accrued_interest_twd, usdTwdRate)}`
                    : ''}
                </div>
              )}
            </div>
            <div className="rounded-xl bg-slate-50 dark:bg-slate-800/60 p-3">
              <div className="text-xs text-slate-500 dark:text-slate-400">累計未實現利息</div>
              <div className="mt-1 text-base font-bold tabular-nums text-amber-500">
                {formatVal(holding.accrued_interest_twd, usdTwdRate)}
              </div>
            </div>
          </div>

          {/* Quick Actions */}
          <div className="flex flex-wrap gap-2">
            <button
              onClick={() =>
                onQuickAction(holding.position_type === 'MARGIN' ? 'MARGIN_BUY' : 'BUY', holding)
              }
              className="inline-flex items-center gap-1.5 rounded-lg bg-red-500/15 text-red-600 dark:text-red-400 hover:bg-red-500/25 px-3 py-1.5 text-xs font-semibold transition"
            >
              <PlusCircle className="h-3.5 w-3.5" />
              {holding.position_type === 'MARGIN' ? '融資加碼' : '加碼買進'}
            </button>
            {holding.available_qty > 0 && (
              <button
                onClick={() =>
                  onQuickAction(holding.position_type === 'MARGIN' ? 'MARGIN_SELL' : 'SELL', holding)
                }
                className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 hover:bg-emerald-500/25 px-3 py-1.5 text-xs font-semibold transition"
              >
                <TrendingDown className="h-3.5 w-3.5" />
                {holding.position_type === 'MARGIN' ? '融資賣出' : '賣出部位'}
              </button>
            )}
            {holding.position_type === 'CASH' && holding.market === 'TW' && holding.available_qty > 0 && (
              <button
                onClick={() => onQuickAction('COLLATERAL_SET', holding)}
                className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-700 px-3 py-1.5 text-xs font-medium text-white transition"
              >
                <Lock className="h-3.5 w-3.5" />
                設為現股抵繳
              </button>
            )}
            {holding.collateral_locked_qty > 0 && (
              <button
                onClick={() => onQuickAction('COLLATERAL_RELEASE', holding)}
                className="inline-flex items-center gap-1.5 rounded-lg border border-indigo-500/40 text-indigo-600 dark:text-indigo-400 hover:bg-indigo-500/10 px-3 py-1.5 text-xs font-medium transition"
              >
                <Unlock className="h-3.5 w-3.5" />
                解除抵繳
              </button>
            )}
          </div>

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
                    <th className="px-3 py-2.5 text-right">成交匯率</th>
                    <th className="px-3 py-2.5 text-right">剩餘成本 ({displayCurrency})</th>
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
                      <td className="px-3 py-2.5 text-right">{lot.fx_rate.toFixed(2)}</td>
                    <td className="px-3 py-2.5 text-right font-medium">
                      {formatVal(lot.remaining_cost_twd, usdTwdRate)}
                    </td>
                    {holding.position_type === 'MARGIN' && (
                      <>
                        <td className="px-3 py-2.5 text-right">
                          {formatVal(lot.remaining_loan_twd, usdTwdRate)}
                        </td>
                        <td className="px-3 py-2.5 text-right">
                          {(lot.interest_rate * 100).toFixed(2)}% / {lot.holding_days}天
                        </td>
                        <td className="px-3 py-2.5 text-right text-amber-500">
                          {formatVal(lot.accrued_interest_twd, usdTwdRate)}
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
