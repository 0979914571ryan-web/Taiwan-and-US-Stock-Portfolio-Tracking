import { useEffect, useState } from 'react'
import type { HoldingItem } from '../types/api'

const WEEKDAYS = new Set(['Mon', 'Tue', 'Wed', 'Thu', 'Fri'])

export type ActiveMarketSession = 'TW' | 'US' | 'NONE'

function getTimeZoneClock(now: Date, timeZone: string): { weekday: string; mins: number } | null {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone,
      weekday: 'short',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).formatToParts(now)
    const weekday = parts.find((p) => p.type === 'weekday')?.value ?? ''
    const hourRaw = Number(parts.find((p) => p.type === 'hour')?.value ?? '0')
    const hour = hourRaw === 24 ? 0 : hourRaw
    const minute = Number(parts.find((p) => p.type === 'minute')?.value ?? '0')
    return { weekday, mins: hour * 60 + minute }
  } catch {
    return null
  }
}

/**
 * Return true iff Taiwan regular trading session (Mon–Fri 09:00–13:30 Asia/Taipei) is open.
 */
export function isTwRegularMarketOpen(now: Date = new Date()): boolean {
  const clock = getTimeZoneClock(now, 'Asia/Taipei')
  if (!clock || !WEEKDAYS.has(clock.weekday)) return false
  // 09:00 (540) <= mins < 13:30 (810)
  return clock.mins >= 540 && clock.mins < 810
}

/**
 * Return true iff US regular trading session (Mon–Fri 09:30–16:00 America/New_York)
 * is currently open. Automatically handles US Eastern Daylight / Standard Time (DST).
 */
export function isUsRegularMarketOpen(now: Date = new Date()): boolean {
  const clock = getTimeZoneClock(now, 'America/New_York')
  if (!clock || !WEEKDAYS.has(clock.weekday)) return false
  // 09:30 (570) <= mins < 16:00 (960)
  return clock.mins >= 570 && clock.mins < 960
}

/**
 * Determine which market is currently in its regular trading session:
 * 'TW' during 09:00–13:30 TWT, 'US' during 09:30–16:00 ET, otherwise 'NONE'.
 */
export function getActiveMarketSession(now: Date = new Date()): ActiveMarketSession {
  if (isTwRegularMarketOpen(now)) return 'TW'
  if (isUsRegularMarketOpen(now)) return 'US'
  return 'NONE'
}

/**
 * Reactive hook that re-evaluates the active market session ('TW' | 'US' | 'NONE') every 60s.
 */
export function useActiveMarketSession(): ActiveMarketSession {
  const [session, setSession] = useState<ActiveMarketSession>(() => getActiveMarketSession())

  useEffect(() => {
    const check = () => setSession(getActiveMarketSession())
    check()
    const id = window.setInterval(check, 60 * 1000)
    return () => window.clearInterval(id)
  }, [])

  return session
}

/**
 * Sort holdings according to active market session:
 * - TW open: pin TW holdings to top (each group sorted by market_value_twd desc or existing order)
 * - US open: pin US holdings to top
 * - Neither open: sort by market_value_twd desc (preserving caller's sorted order)
 */
export function sortHoldingsByMarketSession(
  holdings: HoldingItem[],
  activeSession: ActiveMarketSession
): HoldingItem[] {
  if (holdings.length <= 1) return holdings
  if (activeSession === 'NONE') {
    return [...holdings].sort((a, b) => b.market_value_twd - a.market_value_twd)
  }
  const pinned: HoldingItem[] = []
  const others: HoldingItem[] = []
  for (const h of holdings) {
    if (h.market === activeSession) {
      pinned.push(h)
    } else {
      others.push(h)
    }
  }
  return [...pinned, ...others]
}

export function getNativeUnrealizedPnl(holding: HoldingItem): number {
  const costOrig = holding.lots.reduce((sum, lot) => sum + lot.remaining_cost_orig, 0)
  const fxRate = holding.fx_rate > 0 ? holding.fx_rate : 1
  const interestTwd =
    holding.position_type === 'MARGIN' ? holding.accrued_interest_twd : 0
  const sellCostsOrig =
    ((holding.est_sell_fee_twd ?? 0) +
      (holding.est_sell_tax_twd ?? 0) +
      interestTwd) /
    (holding.currency === 'USD' ? fxRate : 1)
  return holding.market_value_orig - costOrig - sellCostsOrig
}

export function getNativeUnrealizedReturn(holding: HoldingItem, pnl: number): number {
  const fxRate = holding.fx_rate > 0 ? holding.fx_rate : 1
  const costOrig = holding.lots.reduce((sum, lot) => sum + lot.remaining_cost_orig, 0)
  const investedOrig =
    costOrig -
    (holding.position_type === 'MARGIN'
      ? holding.margin_loan_twd / (holding.currency === 'USD' ? fxRate : 1)
      : 0)
  return investedOrig > 0 ? (pnl / investedOrig) * 100 : 0
}

/**
 * Compact display formatter for tight 4-column mobile terminal KPI strips
 * (e.g. 246.3萬 / +26.8萬 / $75.0K) so values never truncate awkwardly on 360px screens.
 */
export function formatCompactCurrency(
  twdVal: number,
  displayCurrency: 'TWD' | 'USD' | 'NATIVE',
  usdTwdRate = 32.0,
  showSign = false,
  omitTwdPrefix = false
): string {
  if (displayCurrency === 'USD') {
    const rate = usdTwdRate > 0 ? usdTwdRate : 32.0
    const usd = twdVal / rate
    const sign = showSign && usd > 0 ? '+' : usd < 0 ? '-' : ''
    const abs = Math.abs(usd)
    if (abs >= 1_000_000) return `${sign}$${(abs / 1_000_000).toFixed(2)}M`
    if (abs >= 10_000) return `${sign}$${(abs / 1_000).toFixed(1)}K`
    return `${sign}$${Math.round(abs).toLocaleString('zh-TW')}`
  }
  const sign = showSign && twdVal > 0 ? '+' : twdVal < 0 ? '-' : ''
  const abs = Math.abs(twdVal)
  const prefix = omitTwdPrefix ? '' : 'NT$ '
  if (abs >= 100_000_000) return `${sign}${prefix}${(abs / 100_000_000).toFixed(2)}億`
  if (abs >= 10_000) return `${sign}${prefix}${(abs / 10_000).toFixed(1)}萬`
  return `${sign}${prefix}${Math.round(abs).toLocaleString('zh-TW')}`
}
