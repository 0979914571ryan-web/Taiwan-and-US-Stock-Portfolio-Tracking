import React, { createContext, useCallback, useContext, useEffect, useState } from 'react'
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
  privacyMode: boolean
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
  displayCurrency: 'TWD',
  costBasisMethod: 'FIFO',
  includeAccruedInterest: true,
  privacyMode: false,
  quoteRefreshSeconds: 15,
  defaultHistoryRange: '6M',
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
    : '6M'
  const alloc = VALID_ALLOC_TABS.includes(raw.defaultAllocationTab as AllocationTab)
    ? (raw.defaultAllocationTab as AllocationTab)
    : 'symbol'
  const bench =
    typeof raw.defaultBenchmarkSymbol === 'string' && raw.defaultBenchmarkSymbol.trim()
      ? raw.defaultBenchmarkSymbol.trim().toUpperCase()
      : '^TWII'

  return {
    colorScheme: raw.colorScheme === 'us' ? 'us' : 'tw',
    displayCurrency: raw.displayCurrency === 'USD' ? 'USD' : 'TWD',
    costBasisMethod: 'FIFO',
    includeAccruedInterest: raw.includeAccruedInterest !== false,
    privacyMode: raw.privacyMode === true,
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
  maskText: (text: string) => string
  convertVal: (twdVal: number, usdTwdRate?: number) => number
  togglePrivacyMode: () => Promise<void>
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
  maskText: (text) => text,
  convertVal: (twdVal) => twdVal,
  togglePrivacyMode: async () => {},
  updatePreferences: async () => {},
})

export const PreferencesProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const { status, actingUser } = useAuth()
  const queryClient = useQueryClient()
  const [prefs, setPrefs] = useState<UserPreferences>(() => loadLocalPrefs())
  const [saving, setSaving] = useState(false)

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
          displayCurrency: s.display_currency === 'USD' ? 'USD' : 'TWD',
          costBasisMethod: 'FIFO',
          includeAccruedInterest: s.include_accrued_interest !== false,
          privacyMode: Boolean(s.privacy_mode),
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
          privacy_mode: next.privacyMode,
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

  const togglePrivacyMode = useCallback(
    () => updatePreferences({ privacyMode: !prefs.privacyMode }),
    [prefs.privacyMode, updatePreferences]
  )

  const upColorHex = prefs.colorScheme === 'tw' ? '#EF4444' : '#10B981'
  const downColorHex = prefs.colorScheme === 'tw' ? '#10B981' : '#EF4444'
  const refetchIntervalMs: number | false =
    prefs.quoteRefreshSeconds > 0 ? prefs.quoteRefreshSeconds * 1000 : false

  const pnlText = useCallback(
    (val: number) => pnlTextClass(val, prefs.colorScheme),
    [prefs.colorScheme]
  )
  const pnlBadge = useCallback(
    (val: number) => pnlBadgeClass(val, prefs.colorScheme),
    [prefs.colorScheme]
  )

  const formatVal = useCallback(
    (twdVal: number, usdTwdRate = 32.0, showSign = false, twdDecimals = 0, trimTrailingZeros = false) => {
      if (prefs.privacyMode) return '••••••'
      return formatDisplayCurrency(
        twdVal,
        prefs.displayCurrency,
        usdTwdRate,
        showSign,
        twdDecimals,
        trimTrailingZeros
      )
    },
    [prefs.displayCurrency, prefs.privacyMode]
  )

  const maskText = useCallback(
    (text: string) => (prefs.privacyMode ? '••••••' : text),
    [prefs.privacyMode]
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
        maskText,
        convertVal,
        togglePrivacyMode,
        updatePreferences,
      }}
    >
      {children}
    </PreferencesContext.Provider>
  )
}

export const usePreferences = () => useContext(PreferencesContext)
