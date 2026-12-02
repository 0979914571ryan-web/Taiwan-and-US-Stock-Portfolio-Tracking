import React, { useEffect, useState } from 'react'
import { AlertTriangle, CheckSquare, Loader2, RefreshCw, X } from 'lucide-react'
import type { Account, Transaction, TransactionBulkUpdatePayload } from '../types/api'
import { ModalPortal } from './ModalPortal'

interface BulkEditTransactionsModalProps {
  open: boolean
  selectedTransactions: Transaction[]
  accounts: Account[]
  onClose: () => void
  onSubmitBulk: (payload: TransactionBulkUpdatePayload) => Promise<void>
}

export const BulkEditTransactionsModal: React.FC<BulkEditTransactionsModalProps> = ({
  open,
  selectedTransactions,
  accounts,
  onClose,
  onSubmitBulk,
}) => {
  const [accountId, setAccountId] = useState<string>('')
  const [recalculateFeeTax, setRecalculateFeeTax] = useState<boolean>(false)
  const [fee, setFee] = useState<string>('')
  const [tax, setTax] = useState<string>('')
  const [interestRate, setInterestRate] = useState<string>('')
  const [collateralHaircut, setCollateralHaircut] = useState<string>('')
  const [noteMode, setNoteMode] = useState<'keep' | 'set' | 'clear'>('keep')
  const [noteValue, setNoteValue] = useState<string>('')
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!open) return
    setAccountId('')
    setRecalculateFeeTax(false)
    setFee('')
    setTax('')
    setInterestRate('')
    setCollateralHaircut('')
    setNoteMode('keep')
    setNoteValue('')
    setError(null)
  }, [open])

  useEffect(() => {
    if (!open) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !submitting) onClose()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [open, submitting, onClose])

  if (!open) return null

  const count = selectedTransactions.length
  const targetBroker = accountId !== '' ? accounts.find((a) => String(a.id) === accountId) || null : null
  const hasLeverageRows = selectedTransactions.some(
    (t) => t.tx_type === 'MARGIN_BUY' || t.tx_type === 'PLEDGE_SET'
  )
  const hasCollateralRows = selectedTransactions.some((t) => t.tx_type === 'COLLATERAL_SET')

  const hasAnyChange =
    accountId !== '' ||
    recalculateFeeTax ||
    fee !== '' ||
    tax !== '' ||
    interestRate !== '' ||
    collateralHaircut !== '' ||
    noteMode !== 'keep'

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!hasAnyChange || count === 0) {
      setError('請至少勾選或填寫一項要批量修改的欄位')
      return
    }
    setError(null)
    setSubmitting(true)
    try {
      const effectiveRecalc = recalculateFeeTax || accountId !== ''
      const payload: TransactionBulkUpdatePayload = {
        transaction_ids: selectedTransactions.map((t) => t.id),
        account_id: accountId !== '' ? Number(accountId) : null,
        recalculate_fee_tax: effectiveRecalc,
        fee: !effectiveRecalc && fee !== '' ? parseFloat(fee) : null,
        tax: !effectiveRecalc && tax !== '' ? parseFloat(tax) : null,
        interest_rate: interestRate !== '' ? parseFloat(interestRate) / 100 : null,
        collateral_haircut: collateralHaircut !== '' ? parseFloat(collateralHaircut) : null,
        note: noteMode === 'set' ? noteValue.trim() : null,
        clear_note: noteMode === 'clear',
      }
      await onSubmitBulk(payload)
      onClose()
    } catch (err) {
      setError(err instanceof Error ? err.message : '批量修改失敗')
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <ModalPortal>
      <div
        className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm p-3 sm:p-4"
        onMouseDown={(e) => {
          if (e.target === e.currentTarget && !submitting) onClose()
        }}
      >
        <div className="w-full max-w-lg rounded-2xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#131C31] shadow-2xl max-h-[90dvh] flex flex-col overflow-hidden">
          <div className="flex items-center justify-between border-b border-slate-200 dark:border-slate-800 px-4 sm:px-5 py-3.5 sm:py-4 shrink-0">
            <div className="flex items-center gap-2">
              <CheckSquare className="h-4 w-4 text-blue-500" />
              <h2 className="text-base font-bold">批量修改交易紀錄（已選 {count} 筆）</h2>
            </div>
            <button
              type="button"
              disabled={submitting}
              onClick={onClose}
              className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-40"
              title="關閉 (Esc)"
            >
              <X className="h-5 w-5" />
            </button>
          </div>

          <form onSubmit={handleSubmit} className="p-4 sm:p-5 space-y-4 overflow-y-auto flex-1">
          <p className="text-xs text-slate-500 dark:text-slate-400">
            僅會更新您有指定或勾選的項目，其餘留空欄位皆維持各筆交易原值。
          </p>

          {error && (
            <div className="rounded-xl border border-red-500/30 bg-red-500/10 px-4 py-2.5 text-xs text-red-600 dark:text-red-400 flex items-start gap-2">
              <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" />
              <span>{error}</span>
            </div>
          )}

          {/* 1. Target Broker */}
          <div className="space-y-2">
            <label className="block text-xs font-semibold text-slate-600 dark:text-slate-300">
              變更交易券商
            </label>
            <select
              value={accountId}
              onChange={(e) => {
                const next = e.target.value
                setAccountId(next)
                if (next !== '') {
                  setRecalculateFeeTax(true)
                  setFee('')
                  setTax('')
                  setInterestRate('')
                }
              }}
              className="w-full rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2.5 text-sm"
            >
              <option value="">— 維持原券商不變 —</option>
              {accounts.map((a) => (
                <option key={a.id} value={String(a.id)}>
                  {a.name}
                </option>
              ))}
            </select>

            {targetBroker && (
              <div className="rounded-xl border border-emerald-500/30 bg-emerald-500/[0.06] px-3.5 py-2.5 text-[11px] space-y-1 text-slate-600 dark:text-slate-300">
                <div className="font-semibold text-emerald-600 dark:text-emerald-400">
                  將自動帶入「{targetBroker.name}」全部參數並重新計算：
                </div>
                <div className="grid grid-cols-2 gap-x-3 gap-y-0.5 tabular-nums">
                  <span>
                    台股折數：{(targetBroker.tw_fee_rate * 100).toFixed(4)}% ×{' '}
                    {targetBroker.tw_fee_discount}
                  </span>
                  <span>
                    台股低消：整股 ${targetBroker.tw_min_fee} / 零股 ${targetBroker.tw_odd_lot_min_fee}
                  </span>
                  <span>
                    美股手續費：
                    {targetBroker.us_fee_free
                      ? '免手續費'
                      : `${(targetBroker.us_fee_rate * 100).toFixed(2)}% (低消 $${targetBroker.us_min_fee})`}
                  </span>
                  <span>
                    融資 {(targetBroker.default_margin_rate * 100).toFixed(2)}% · 質押{' '}
                    {(targetBroker.default_pledge_rate * 100).toFixed(2)}%
                  </span>
                </div>
              </div>
            )}
          </div>

          {/* 2. Recalculate Fee & Tax Toggle */}
          <div className="rounded-xl border border-blue-500/25 bg-blue-500/[0.05] p-3.5 space-y-2">
            <label
              className={`flex items-start gap-2.5 ${targetBroker ? 'cursor-default' : 'cursor-pointer'}`}
            >
              <input
                type="checkbox"
                checked={recalculateFeeTax || Boolean(targetBroker)}
                disabled={Boolean(targetBroker)}
                onChange={(e) => {
                  const checked = e.target.checked
                  setRecalculateFeeTax(checked)
                  if (checked) {
                    setFee('')
                    setTax('')
                  }
                }}
                className="mt-0.5 h-4 w-4 rounded border-slate-300 text-blue-600 disabled:opacity-70"
              />
              <div>
                <div className="text-xs font-semibold text-slate-800 dark:text-slate-100 flex items-center gap-1.5">
                  <RefreshCw className="h-3.5 w-3.5 text-blue-500" />
                  {targetBroker
                    ? `已自動啟用：依「${targetBroker.name}」所有參數重算手續費、證交稅與利率`
                    : '依目前券商所有參數自動重算手續費、證交稅與利率'}
                </div>
                <p className="mt-0.5 text-[11px] text-slate-500 dark:text-slate-400">
                  依據券商折數、整股／零股低消、美股費率、法定證交稅（一般 0.3%、ETF 0.1%）及融資／質押年利率重新計算
                </p>
              </div>
            </label>
          </div>

          {/* 3. Manual Fee / Tax Override */}
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-medium text-slate-600 dark:text-slate-300 mb-1">
                統一指定手續費
              </label>
              <input
                type="number"
                step="any"
                min="0"
                disabled={recalculateFeeTax || Boolean(targetBroker)}
                value={fee}
                onChange={(e) => setFee(e.target.value)}
                placeholder={recalculateFeeTax || targetBroker ? '已自動重算' : '留空維持不變'}
                className="w-full rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2 text-sm tabular-nums disabled:opacity-50"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-600 dark:text-slate-300 mb-1">
                統一指定證交稅
              </label>
              <input
                type="number"
                step="any"
                min="0"
                disabled={recalculateFeeTax || Boolean(targetBroker)}
                value={tax}
                onChange={(e) => setTax(e.target.value)}
                placeholder={recalculateFeeTax || targetBroker ? '已自動重算' : '留空維持不變'}
                className="w-full rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2 text-sm tabular-nums disabled:opacity-50"
              />
            </div>
          </div>

          {/* 4. Leverage Rate & Collateral Haircut (shown when relevant rows are selected) */}
          {(hasLeverageRows || hasCollateralRows) && (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              {hasLeverageRows && (
                <div>
                  <label className="block text-xs font-medium text-slate-600 dark:text-slate-300 mb-1">
                    融資／質押年利率 (%)
                  </label>
                  <input
                    type="number"
                    step="0.01"
                    min="0"
                    value={interestRate}
                    onChange={(e) => setInterestRate(e.target.value)}
                    placeholder={
                      targetBroker
                        ? `自動帶入：融資 ${(targetBroker.default_margin_rate * 100).toFixed(2)}% / 質押 ${(targetBroker.default_pledge_rate * 100).toFixed(2)}%`
                        : '留空維持不變（如 6.25）'
                    }
                    className="w-full rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2 text-sm tabular-nums"
                  />
                </div>
              )}
              {hasCollateralRows && (
                <div>
                  <label className="block text-xs font-medium text-slate-600 dark:text-slate-300 mb-1">
                    現股抵繳折數
                  </label>
                  <select
                    value={collateralHaircut}
                    onChange={(e) => setCollateralHaircut(e.target.value)}
                    className="w-full rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2 text-sm"
                  >
                    <option value="">— 維持原折數不變 —</option>
                    <option value="1">100%</option>
                    <option value="0.7">上市 70%</option>
                    <option value="0.6">上櫃 60%</option>
                  </select>
                </div>
              )}
            </div>
          )}

          {/* 5. Note Action */}
          <div className="space-y-2">
            <label className="block text-xs font-medium text-slate-600 dark:text-slate-300">
              備註處理
            </label>
            <div className="grid grid-cols-3 gap-2 text-xs">
              {[
                { key: 'keep', label: '維持原備註' },
                { key: 'set', label: '統一更新備註' },
                { key: 'clear', label: '清空備註' },
              ].map((opt) => (
                <button
                  key={opt.key}
                  type="button"
                  onClick={() => setNoteMode(opt.key as typeof noteMode)}
                  className={`rounded-xl border px-2.5 py-2 font-medium transition ${
                    noteMode === opt.key
                      ? 'border-blue-500 bg-blue-500/15 text-blue-600 dark:text-blue-400'
                      : 'border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800'
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
            {noteMode === 'set' && (
              <input
                type="text"
                value={noteValue}
                onChange={(e) => setNoteValue(e.target.value)}
                placeholder="輸入欲套用至所選交易的統一備註..."
                className="w-full rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2 text-sm"
              />
            )}
          </div>

          <div className="flex items-center justify-end gap-2.5 pt-2 border-t border-slate-200 dark:border-slate-800">
            <button
              type="button"
              disabled={submitting}
              onClick={onClose}
              className="rounded-xl border border-slate-300 dark:border-slate-700 px-4 py-2 text-sm font-medium hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-50"
            >
              取消
            </button>
            <button
              type="submit"
              disabled={submitting || !hasAnyChange}
              className="inline-flex items-center gap-1.5 rounded-xl bg-blue-600 hover:bg-blue-700 px-5 py-2 text-sm font-semibold text-white shadow-sm disabled:opacity-50 disabled:cursor-not-allowed"
            >
              {submitting && <Loader2 className="h-4 w-4 animate-spin" />}
              {submitting ? '批量更新中...' : `確認修改 (${count} 筆)`}
            </button>
          </div>
        </form>
        </div>
      </div>
    </ModalPortal>
  )
}
