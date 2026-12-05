export type ColorScheme = 'tw' | 'us'
export type DisplayCurrency = 'TWD' | 'USD' | 'NATIVE'

export function formatTWD(val: number, showSign = false): string {
  const sign = showSign && val > 0 ? '+' : ''
  return `${sign}NT$ ${Math.round(val).toLocaleString('zh-TW')}`
}

export function formatDisplayCurrency(
  twdVal: number,
  displayCurrency: DisplayCurrency = 'TWD',
  usdTwdRate = 32.0,
  showSign = false,
  twdDecimals = 0,
  trimTrailingZeros = false
): string {
  if (displayCurrency === 'USD') {
    const rate = usdTwdRate > 0 ? usdTwdRate : 32.0
    const usdVal = twdVal / rate
    const sign = showSign && usdVal > 0 ? '+' : usdVal < 0 ? '-' : ''
    const maxD = trimTrailingZeros ? Math.max(2, twdDecimals) : 2
    return `${sign}$${Math.abs(usdVal).toLocaleString('zh-TW', {
      minimumFractionDigits: trimTrailingZeros ? 0 : 2,
      maximumFractionDigits: maxD,
    })}`
  }
  const sign = showSign && twdVal > 0 ? '+' : twdVal < 0 ? '-' : ''
  if (twdDecimals > 0) {
    return `${sign}NT$ ${Math.abs(twdVal).toLocaleString('zh-TW', {
      minimumFractionDigits: trimTrailingZeros ? 0 : twdDecimals,
      maximumFractionDigits: twdDecimals,
    })}`
  }
  return `${sign}NT$ ${Math.round(Math.abs(twdVal)).toLocaleString('zh-TW')}`
}

export function formatMoney(
  val: number,
  currency: string,
  decimals?: number,
  trimTrailingZeros = false,
  omitTwdPrefix = false
): string {
  const d = decimals ?? (currency === 'USD' ? 2 : 0)
  const prefix = currency === 'USD' ? 'US$' : omitTwdPrefix ? '' : 'NT$ '
  return `${prefix}${val.toLocaleString('zh-TW', {
    minimumFractionDigits: trimTrailingZeros ? 0 : d,
    maximumFractionDigits: d,
  })}`
}

export function formatSignedMoney(
  val: number,
  currency: string,
  decimals?: number,
  omitTwdPrefix = false
): string {
  const sign = val > 0 ? '+' : val < 0 ? '-' : ''
  return `${sign}${formatMoney(
    Math.abs(val),
    currency,
    decimals ?? (currency === 'USD' ? 2 : 0),
    false,
    omitTwdPrefix
  )}`
}

export function convertTwdToCurrency(twdVal: number, currency: string, fxRate: number): number {
  if (currency !== 'USD') return twdVal
  return twdVal / (fxRate > 0 ? fxRate : 32.0)
}

export function formatNumber(val: number, maxDecimals = 2): string {
  return val.toLocaleString('zh-TW', { maximumFractionDigits: maxDecimals })
}

export function formatExactNumber(val: number, maxDecimals = 8): string {
  if (!Number.isFinite(val)) return '—'
  const cleaned = Number(val.toFixed(maxDecimals))
  return cleaned.toLocaleString('zh-TW', {
    minimumFractionDigits: 0,
    maximumFractionDigits: maxDecimals,
  })
}

export function formatExactMoney(val: number, currency: string, maxDecimals = 8): string {
  if (!Number.isFinite(val)) return '—'
  const prefix = currency === 'USD' ? '$' : 'NT$ '
  const sign = val < 0 ? '-' : ''
  return `${sign}${prefix}${formatExactNumber(Math.abs(val), maxDecimals)}`
}

export function formatPct(val: number | null | undefined, showSign = true): string {
  if (val === null || val === undefined) return '—'
  const sign = showSign && val > 0 ? '+' : ''
  return `${sign}${val.toFixed(2)}%`
}

/**
 * 漲跌配色輔助函式：支援台股（紅漲綠跌 'tw'）與美股（綠漲紅跌 'us'）
 */
export function pnlTextClass(val: number, scheme: ColorScheme = 'tw'): string {
  if (val === 0) return 'text-slate-500 dark:text-slate-400'
  const isPositive = val > 0
  const useRed = scheme === 'tw' ? isPositive : !isPositive
  return useRed ? 'text-red-500 dark:text-red-400' : 'text-emerald-600 dark:text-emerald-400'
}

export function pnlBadgeClass(val: number, scheme: ColorScheme = 'tw'): string {
  if (val === 0) return 'bg-slate-500/10 text-slate-500 dark:text-slate-400 border border-slate-500/20'
  const isPositive = val > 0
  const useRed = scheme === 'tw' ? isPositive : !isPositive
  return useRed
    ? 'bg-red-500/10 text-red-600 dark:text-red-400 border border-red-500/20'
    : 'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border border-emerald-500/20'
}

export const TX_TYPE_LABELS: Record<string, string> = {
  BUY: '現股買進',
  SELL: '現股賣出',
  MARGIN_BUY: '融資買進',
  MARGIN_SELL: '融資賣出',
  MARGIN_REPAY: '融資現償',
  COLLATERAL_SET: '現股抵繳',
  COLLATERAL_RELEASE: '解除抵繳',
  PLEDGE_SET: '股票質押',
  PLEDGE_RELEASE: '股票解質',
  CAPITAL_REDUCTION: '現金減資',
  MERGER_SWAP: '併購換股／換代號',
}

export const ACCOUNT_TYPE_LABELS: Record<string, string> = {
  TW_BROKER: '台股券商',
  TW_SUB_BROKER: '台股複委託（美股）',
  US_BROKER: '海外美股券商',
}

export function formatDateTime(iso: string): string {
  try {
    const d = new Date(iso.endsWith('Z') ? iso : `${iso}Z`)
    return d.toLocaleString('zh-TW', {
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    })
  } catch {
    return iso
  }
}
