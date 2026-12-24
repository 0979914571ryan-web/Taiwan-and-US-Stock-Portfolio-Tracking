import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { api } from '../api/client'
import { useAuth } from './AuthContext'
import { refreshAllPortfolioData } from '../utils/refreshAll'
import {
  type ColorScheme,
  type DisplayCurrency,
  formatDisplayCurrency,
  pnlBadgeClass,
  pnlTextClass,
} from '../utils/format'

export type CostBasisMethod = 'FIFO' | 'AVG'
export type HistoryRange = '1M' | '3M' | '6M' | 'YTD' | '1Y' | 'ALL'
export type AllocationTab = 'symbol' | 'market' | 'attribute'

export interface UserPreferences {
  colorScheme: ColorScheme
  displayCurrency: DisplayCurrency
  costBasisMethod: CostBasisMethod
  includeAccruedInterest: boolean
  quoteRefreshSeconds: number
  defaultHistoryRange: HistoryRange
  defaultAllocationTab: AllocationTab
  defaultBenchmarkSymbol: string
}

const PREFS_STORAGE_KEY = 'portfolio_user_display_prefs_v2'

const VALID_RANGES: readonly HistoryRange[] = ['1M', '3M', '6M', 'YTD', '1Y', 'ALL']
const VALID_ALLOC_TABS: readonly AllocationTab[] = ['symbol', 'market', 'attribute']

const DEFAULT_PREFS: UserPreferences = {
  colorScheme: 'tw',
  displayCurrency: 'NATIVE',
  costBasisMethod: 'FIFO',
  includeAccruedInterest: true,
  quoteRefreshSeconds: 15,
  defaultHistoryRange: 'ALL',
  defaultAllocationTab: 'symbol',
  defaultBenchmarkSymbol: '^TWII',
}

function normalizePrefs(raw: Partial<UserPreferences>): UserPreferences {
  const parsedRefresh =
    typeof raw.quoteRefreshSeconds === 'number' &&
    Number.isFinite(raw.quoteRefreshSeconds) &&
    raw.quoteRefreshSeconds >= 0 &&
    raw.quoteRefreshSeconds <= 3600
      ? Math.round(raw.quoteRefreshSeconds)
      : 15
  const refresh = parsedRefresh === 60 ? 15 : parsedRefresh
  const range = VALID_RANGES.includes(raw.defaultHistoryRange as HistoryRange)
    ? (raw.defaultHistoryRange as HistoryRange)
    : 'ALL'
  const alloc = VALID_ALLOC_TABS.includes(raw.defaultAllocationTab as AllocationTab)
    ? (raw.defaultAllocationTab as AllocationTab)
    : 'symbol'
  const bench =
    typeof raw.defaultBenchmarkSymbol === 'string' && raw.defaultBenchmarkSymbol.trim()
      ? raw.defaultBenchmarkSymbol.trim().toUpperCase()
      : '^TWII'

  return {
    colorScheme: raw.colorScheme === 'us' ? 'us' : 'tw',
    displayCurrency: 'NATIVE',
    costBasisMethod: 'FIFO',
    includeAccruedInterest: raw.includeAccruedInterest !== false,
    quoteRefreshSeconds: refresh,
    defaultHistoryRange: range,
    defaultAllocationTab: alloc,
    defaultBenchmarkSymbol: bench,
  }
}

function loadLocalPrefs(): UserPreferences {
  try {
    const raw = localStorage.getItem(PREFS_STORAGE_KEY)
    if (!raw) return DEFAULT_PREFS
    return normalizePrefs(JSON.parse(raw) as Partial<UserPreferences>)
  } catch {
    return DEFAULT_PREFS
  }
}

function saveLocalPrefs(prefs: UserPreferences) {
  try {
    localStorage.setItem(PREFS_STORAGE_KEY, JSON.stringify(prefs))
  } catch {
    // ignore
  }
}

interface PreferencesContextValue extends UserPreferences {
  saving: boolean
  upColorHex: string
  downColorHex: string
  refetchIntervalMs: number | false
  pnlText: (val: number) => string
  pnlBadge: (val: number) => string
  formatVal: (
    twdVal: number,
    usdTwdRate?: number,
    showSign?: boolean,
    twdDecimals?: number,
    trimTrailingZeros?: boolean
  ) => string
  convertVal: (twdVal: number, usdTwdRate?: number) => number
  updatePreferences: (patch: Partial<UserPreferences>) => Promise<void>
}

const PreferencesContext = createContext<PreferencesContextValue>({
  ...DEFAULT_PREFS,
  saving: false,
  upColorHex: '#EF4444',
  downColorHex: '#10B981',
  refetchIntervalMs: 60 * 1000,
  pnlText: (val) => pnlTextClass(val, 'tw'),
  pnlBadge: (val) => pnlBadgeClass(val, 'tw'),
  formatVal: (twdVal, rate = 32, showSign = false, twdDecimals = 0, trimTrailingZeros = false) =>
    formatDisplayCurrency(twdVal, 'TWD', rate, showSign, twdDecimals, trimTrailingZeros),
  convertVal: (twdVal) => twdVal,
  updatePreferences: async () => {},
})

function isAnyMarketOpenNow(): boolean {
  try {
    const now = new Date()
    const checkZone = (timeZone: string, openMin: number, closeMin: number): boolean => {
      const parts = new Intl.DateTimeFormat('en-US', {
        timeZone,
        weekday: 'short',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
      }).formatToParts(now)
      const wd = parts.find((p) => p.type === 'weekday')?.value ?? ''
      if (wd === 'Sat' || wd === 'Sun') return false
      const h = Number(parts.find((p) => p.type === 'hour')?.value ?? '0')
      const m = Number(parts.find((p) => p.type === 'minute')?.value ?? '0')
      const mins = (h % 24) * 60 + m
      return mins >= openMin && mins <= closeMin
    }
    // TW regular session 08:55-13:40 Asia/Taipei; US regular session 09:25-16:10 America/New_York
    return (
      checkZone('Asia/Taipei', 8 * 60 + 55, 13 * 60 + 40) ||
      checkZone('America/New_York', 9 * 60 + 25, 16 * 60 + 10)
    )
  } catch {
    return true
  }
}

const USER_IDLE_PAUSE_MS = 15 * 60 * 1000 // Pause background polling after 15 min without user interaction

export const PreferencesProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const { status, actingUser } = useAuth()
  const queryClient = useQueryClient()
  const [prefs, setPrefs] = useState<UserPreferences>(() => loadLocalPrefs())
  const [saving, setSaving] = useState(false)
  const [marketOpen, setMarketOpen] = useState<boolean>(() => isAnyMarketOpenNow())
  const [userActive, setUserActive] = useState<boolean>(() =>
    typeof document === 'undefined' ? true : document.visibilityState === 'visible'
  )
  const lastInteractionRef = useRef<number>(Date.now())

  useEffect(() => {
    const markActive = () => {
      const now = Date.now()
      if (now - lastInteractionRef.current < 5000) return
      lastInteractionRef.current = now
      setUserActive(true)
    }
    const onVisibility = () => {
      if (document.visibilityState === 'visible') {
        lastInteractionRef.current = Date.now()
        setUserActive(true)
      } else {
        setUserActive(false)
      }
    }
    const events: Array<keyof WindowEventMap> = [
      'pointerdown',
      'keydown',
      'mousemove',
      'touchstart',
      'scroll',
    ]
    for (const ev of events) {
      window.addEventListener(ev, markActive, { passive: true })
    }
    document.addEventListener('visibilitychange', onVisibility)

    const id = window.setInterval(() => {
      setMarketOpen(isAnyMarketOpenNow())
      const visible = typeof document === 'undefined' || document.visibilityState === 'visible'
      const recentlyActive = Date.now() - lastInteractionRef.current < USER_IDLE_PAUSE_MS
      setUserActive(visible && recentlyActive)
    }, 60 * 1000)

    return () => {
      window.clearInterval(id)
      for (const ev of events) {
        window.removeEventListener(ev, markActive)
      }
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [])

  // Sync preferences from backend whenever user logs in or admin switches user view
  useEffect(() => {
    if (!status?.authenticated) return
    let active = true
    api
      .getSettings()
      .then((s) => {
        if (!active) return
        const next = normalizePrefs({
          colorScheme: s.color_scheme === 'us' ? 'us' : 'tw',
          displayCurrency: 'NATIVE',
          costBasisMethod: 'FIFO',
          includeAccruedInterest: s.include_accrued_interest !== false,
          quoteRefreshSeconds: s.quote_refresh_seconds,
          defaultHistoryRange: s.default_history_range,
          defaultAllocationTab: s.default_allocation_tab,
          defaultBenchmarkSymbol: s.default_benchmark_symbol,
        })
        setPrefs(next)
        saveLocalPrefs(next)
      })
      .catch(() => {
        // Keep local prefs on network error
      })
    return () => {
      active = false
    }
  }, [status?.authenticated, status?.user_id, actingUser?.id])

  const updatePreferences = useCallback(
    async (patch: Partial<UserPreferences>) => {
      const next = normalizePrefs({ ...prefs, ...patch })
      const affectsAccounting =
        (patch.costBasisMethod !== undefined && patch.costBasisMethod !== prefs.costBasisMethod) ||
        (patch.includeAccruedInterest !== undefined &&
          patch.includeAccruedInterest !== prefs.includeAccruedInterest)
      setPrefs(next)
      saveLocalPrefs(next)
      setSaving(true)
      try {
        await api.updateSettings({
          color_scheme: next.colorScheme,
          display_currency: next.displayCurrency,
          cost_basis_method: next.costBasisMethod,
          include_accrued_interest: next.includeAccruedInterest,
          quote_refresh_seconds: next.quoteRefreshSeconds,
          default_history_range: next.defaultHistoryRange,
          default_allocation_tab: next.defaultAllocationTab,
          default_benchmark_symbol: next.defaultBenchmarkSymbol,
        })
        if (affectsAccounting) {
          void refreshAllPortfolioData(queryClient)
        }
      } catch (err) {
        console.warn('Failed to sync user preferences to server:', err)
      } finally {
        setSaving(false)
      }
    },
    [prefs, queryClient]
  )

  const upColorHex = prefs.colorScheme === 'tw' ? '#EF4444' : '#10B981'
  const downColorHex = prefs.colorScheme === 'tw' ? '#10B981' : '#EF4444'
  // Pause background auto-polling when both TW and US markets are closed OR user has been idle >15 min
  // (or tab hidden), so leaving a tab open overnight/weekends never keeps serverless PostgreSQL (Neon) awake.
  const refetchIntervalMs: number | false =
    prefs.quoteRefreshSeconds > 0 && marketOpen && userActive
      ? prefs.quoteRefreshSeconds * 1000
      : false

  const pnlText = useCallback(
    (val: number) => pnlTextClass(val, prefs.colorScheme),
    [prefs.colorScheme]
  )
  const pnlBadge = useCallback(
    (val: number) => pnlBadgeClass(val, prefs.colorScheme),
    [prefs.colorScheme]
  )

  const formatVal = useCallback(
    (twdVal: number, usdTwdRate = 32.0, showSign = false, twdDecimals = 0, trimTrailingZeros = false) =>
      formatDisplayCurrency(
        twdVal,
        prefs.displayCurrency,
        usdTwdRate,
        showSign,
        twdDecimals,
        trimTrailingZeros
      ),
    [prefs.displayCurrency]
  )

  const convertVal = useCallback(
    (twdVal: number, usdTwdRate = 32.0) => {
      if (prefs.displayCurrency === 'USD') {
        const rate = usdTwdRate > 0 ? usdTwdRate : 32.0
        return Number((twdVal / rate).toFixed(2))
      }
      return twdVal
    },
    [prefs.displayCurrency]
  )

  return (
    <PreferencesContext.Provider
      value={{
        ...prefs,
        saving,
        upColorHex,
        downColorHex,
        refetchIntervalMs,
        pnlText,
        pnlBadge,
        formatVal,
        convertVal,
        updatePreferences,
      }}
    >
      {children}
    </PreferencesContext.Provider>
  )
}

export const usePreferences = () => useContext(PreferencesContext)
