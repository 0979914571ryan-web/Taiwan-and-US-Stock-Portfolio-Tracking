import React from 'react'
import { AlertTriangle, Lock, Shield } from 'lucide-react'
import type { HoldingItem, PortfolioSummary, TxType } from '../../types/api'
import { formatMoney, formatNumber } from '../../utils/format'

export interface SingleStockCallThreshold {
  triggerPrice: number | null
  dropPct: number | null
  limitDownDays: number | null
}

interface Props {
  leverageHoldings: HoldingItem[]
  risk: PortfolioSummary['risk']
  singleStockCallThresholds: Record<string, SingleStockCallThreshold>
  isViewer: boolean
  onQuickAction: (h: HoldingItem, txType: TxType) => void
  fmt: (v: number, showSign?: boolean) => string
}

export const LeveragePositionsSection: React.FC<Props> = ({
  leverageHoldings,
  risk,
  singleStockCallThresholds,
  isViewer,
  onQuickAction,
  fmt,
}) => {
  const hasMargin = risk.total_margin_loan_twd > 0

  return (
    <div className="space-y-4">
      {/* Leverage Positions Detail */}
      <div className="card p-4 sm:p-5 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-base font-bold">目前槓桿部位明細</h2>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
              檢視每筆融資、抵繳與質押借款，並可直接點按鈕記帳還款或賣出
            </p>
          </div>
          {leverageHoldings.length > 0 && (
            <span className="rounded-full bg-slate-100 dark:bg-slate-800 px-2.5 py-0.5 text-[11px] font-semibold text-slate-600 dark:text-slate-300 tabular-nums">
              共 {leverageHoldings.length} 筆
            </span>
          )}
        </div>

        {leverageHoldings.length === 0 ? (
          <div className="py-8 text-center text-xs text-slate-400">
            目前沒有任何融資、現股抵繳或股票質押部位。
          </div>
        ) : (
          <>
            {/* Mobile Cards */}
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
                          {h.account_name} · {formatNumber(h.quantity, 0)} 股 @{' '}
                          {formatMoney(h.current_price, h.currency, 2)}
                        </div>
                      </div>
                    </div>

                    <div className="grid grid-cols-2 gap-2 text-[11px] bg-white dark:bg-[#131C31] rounded-lg p-2.5 border border-slate-200/70 dark:border-slate-800">
                      <div>
                        <div className="text-[10px] text-slate-400">擔保市值</div>
                        <div className="font-semibold mt-0.5">{fmt(effMv)}</div>
                      </div>
                      <div className="text-right">
                        <div className="text-[10px] text-slate-400">借款與累計利息</div>
                        <div className="font-semibold text-amber-600 dark:text-amber-400 mt-0.5">
                          {loan > 0 ? fmt(loan) : '—'}
                          {h.accrued_interest_twd > 0 && (
                            <span className="text-[10px] text-slate-400 font-normal">
                              {' '}
                              · 息 {fmt(h.accrued_interest_twd)}
                            </span>
                          )}
                        </div>
                      </div>
                      {hasMargin && (
                        <div className="col-span-2 flex items-center justify-between pt-1.5 border-t border-slate-100 dark:border-slate-800">
                          <span className="text-[10px] text-slate-400">單股跌到此價會追繳</span>
                          <span className="font-semibold text-xs">
                            {callInfo && callInfo.triggerPrice !== null ? (
                              callInfo.triggerPrice === 0 ? (
                                <span className="text-emerald-500">歸零仍安全</span>
                              ) : (
                                <span className="text-red-500">
                                  {formatMoney(callInfo.triggerPrice, h.currency, 2)}{' '}
                                  <span className="text-[10px] text-slate-400 font-normal">
                                    ({callInfo.dropPct?.toFixed(1)}%
                                    {h.market === 'TW' && callInfo.limitDownDays !== null
                                      ? ` · 約 ${callInfo.limitDownDays.toFixed(1)} 根跌停`
                                      : ''}
                                    )
                                  </span>
                                </span>
                              )
                            ) : (
                              '—'
                            )}
                          </span>
                        </div>
                      )}
                    </div>

                    {!isViewer && (
                      <div className="flex flex-wrap gap-1.5">
                        {isMargin && (
                          <>
                            <button
                              type="button"
                              onClick={() => onQuickAction(h, 'MARGIN_REPAY')}
                              className="flex-1 rounded-lg border border-blue-500/35 bg-blue-500/10 text-blue-600 dark:text-blue-400 py-1.5 text-xs font-semibold text-center"
                            >
                              現償還款
                            </button>
                            <button
                              type="button"
                              onClick={() => onQuickAction(h, 'MARGIN_SELL')}
                              className="flex-1 rounded-lg border border-emerald-500/35 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 py-1.5 text-xs font-semibold text-center"
                            >
                              融資賣出
                            </button>
                          </>
                        )}
                        {h.collateral_locked_qty > 0 && (
                          <button
                            type="button"
                            onClick={() => onQuickAction(h, 'COLLATERAL_RELEASE')}
                            className="flex-1 rounded-lg border border-indigo-500/35 bg-indigo-500/10 text-indigo-600 dark:text-indigo-400 py-1.5 text-xs font-semibold text-center"
                          >
                            解除抵繳
                          </button>
                        )}
                        {h.pledge_locked_qty > 0 && (
                          <button
                            type="button"
                            onClick={() => onQuickAction(h, 'PLEDGE_RELEASE')}
                            className="flex-1 rounded-lg border border-purple-500/35 bg-purple-500/10 text-purple-600 dark:text-purple-400 py-1.5 text-xs font-semibold text-center"
                          >
                            解除質押
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                )
              })}
            </div>

            {/* Desktop Table (streamlined columns) */}
            <div className="hidden md:block overflow-x-auto">
              <table className="w-full text-xs sm:text-sm">
                <thead className="bg-slate-50 dark:bg-slate-800/80 text-xs text-slate-500 dark:text-slate-400 border-b border-slate-200 dark:border-slate-800">
                  <tr>
                    <th className="px-3 py-2.5 text-left font-medium">標的</th>
                    <th className="px-3 py-2.5 text-left font-medium">類型</th>
                    <th className="px-3 py-2.5 text-right font-medium">股數 / 現價</th>
                    <th className="px-3 py-2.5 text-right font-medium">有效擔保市值</th>
                    <th className="px-3 py-2.5 text-right font-medium">借款與累計利息</th>
                    {hasMargin && (
                      <th className="px-3 py-2.5 text-right font-medium">單股跌到此價追繳</th>
                    )}
                    <th className="px-3 py-2.5 text-right font-medium">操作</th>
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
                                抵繳 {formatNumber(h.collateral_locked_qty, 0)} 股 (
                                {(h.collateral_haircut * 100).toFixed(0)}%)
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
                        <td className="px-3 py-3 text-right whitespace-nowrap">
                          <div className="font-semibold text-amber-600 dark:text-amber-400">
                            {loan > 0 ? fmt(loan) : '—'}
                          </div>
                          {h.accrued_interest_twd > 0 && (
                            <div className="text-[11px] text-slate-400">
                              累計息 {fmt(h.accrued_interest_twd)}
                            </div>
                          )}
                        </td>
                        {hasMargin && (
                          <td className="px-3 py-3 text-right whitespace-nowrap text-xs">
                            {callInfo && callInfo.triggerPrice !== null ? (
                              callInfo.triggerPrice === 0 ? (
                                <span className="text-emerald-500 font-medium">歸零仍安全</span>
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
                        )}
                        <td className="px-3 py-3 text-right whitespace-nowrap">
                          {isViewer ? (
                            <span className="text-[11px] text-slate-400">唯讀</span>
                          ) : (
                            <div className="inline-flex flex-wrap justify-end gap-1">
                              {isMargin && (
                                <>
                                  <button
                                    type="button"
                                    onClick={() => onQuickAction(h, 'MARGIN_REPAY')}
                                    className="rounded-lg border border-blue-500/35 bg-blue-500/10 text-blue-600 dark:text-blue-400 hover:bg-blue-500/20 px-2 py-1 text-[11px] font-semibold"
                                  >
                                    現償
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => onQuickAction(h, 'MARGIN_SELL')}
                                    className="rounded-lg border border-emerald-500/35 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 hover:bg-emerald-500/20 px-2 py-1 text-[11px] font-semibold"
                                  >
                                    資賣
                                  </button>
                                </>
                              )}
                              {h.collateral_locked_qty > 0 && (
                                <button
                                  type="button"
                                  onClick={() => onQuickAction(h, 'COLLATERAL_RELEASE')}
                                  className="rounded-lg border border-indigo-500/35 bg-indigo-500/10 text-indigo-600 dark:text-indigo-400 hover:bg-indigo-500/20 px-2 py-1 text-[11px] font-semibold"
                                >
                                  解除抵繳
                                </button>
                              )}
                              {h.pledge_locked_qty > 0 && (
                                <button
                                  type="button"
                                  onClick={() => onQuickAction(h, 'PLEDGE_RELEASE')}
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

      {/* Multi-Broker Breakdown (only shown when user has 2+ accounts carrying leverage) */}
      {risk.accounts.length > 1 && (
        <div className="card p-4 sm:p-5 space-y-3">
          <div>
            <h2 className="text-base font-bold">各券商維持率</h2>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
              各家券商的融資與質押維持率獨立計算，請個別留意低於警戒線的帳戶
            </p>
          </div>
          <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-3">
            {risk.accounts.map((a) => (
              <div
                key={a.account_id}
                className={`rounded-xl border p-3.5 space-y-2 ${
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
                  {a.margin_maintenance_ratio !== null && (
                    <div>
                      <div className="text-[11px] text-slate-400">融資維持率</div>
                      <div className="font-bold">{a.margin_maintenance_ratio.toFixed(1)}%</div>
                    </div>
                  )}
                  {a.pledge_maintenance_ratio !== null && (
                    <div>
                      <div className="text-[11px] text-slate-400">質押維持率</div>
                      <div className="font-bold">{a.pledge_maintenance_ratio.toFixed(1)}%</div>
                    </div>
                  )}
                  <div>
                    <div className="text-[11px] text-slate-400">借款金額</div>
                    <div className="font-semibold text-amber-600 dark:text-amber-400">
                      {fmt(a.margin_loan_twd + a.pledge_loan_twd)}
                    </div>
                  </div>
                  <div>
                    <div className="text-[11px] text-slate-400">預估月息</div>
                    <div className="font-medium">{fmt(a.est_monthly_interest_twd)}</div>
                  </div>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  )
}
