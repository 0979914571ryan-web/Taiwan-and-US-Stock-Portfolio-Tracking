import { useCallback, useEffect, useRef, useState } from 'react'
import { useAuth } from '../context/AuthContext'

const STORAGE_PREFIX = 'portfolio_chart_pref_v1'

function buildStorageKey(userScope: string | number, prefKey: string): string {
  return `${STORAGE_PREFIX}:${userScope}:${prefKey}`
}

function readStoredValue<T>(
  storageKey: string,
  defaultValue: T,
  validator?: (val: unknown) => val is T
): T {
  try {
    const raw = localStorage.getItem(storageKey)
    if (raw === null) return defaultValue
    const parsed: unknown = JSON.parse(raw)
    if (validator) {
      return validator(parsed) ? parsed : defaultValue
    }
    return parsed as T
  } catch {
    return defaultValue
  }
}

/**
 * Persist a chart UI option in localStorage scoped to the active user
 * (respects admin impersonation via actingUser).
 * Restores synchronously on mount so charts never flicker back to defaults.
 */
export function useChartPreference<T>(
  prefKey: string,
  defaultValue: T,
  validator?: (val: unknown) => val is T
): [T, (next: T | ((prev: T) => T)) => void] {
  const { status, actingUser } = useAuth()
  const userScope = actingUser?.id ?? status?.user_id ?? 'anon'
  const storageKey = buildStorageKey(userScope, prefKey)

  const validatorRef = useRef(validator)
  validatorRef.current = validator
  const defaultRef = useRef(defaultValue)
  defaultRef.current = defaultValue

  const [value, setValue] = useState<T>(() =>
    readStoredValue(storageKey, defaultValue, validator)
  )

  const prevKeyRef = useRef(storageKey)
  useEffect(() => {
    if (prevKeyRef.current !== storageKey) {
      prevKeyRef.current = storageKey
      setValue(readStoredValue(storageKey, defaultRef.current, validatorRef.current))
    }
  }, [storageKey])

  const setPersistedValue = useCallback(
    (next: T | ((prev: T) => T)) => {
      setValue((prev) => {
        const resolved = typeof next === 'function' ? (next as (p: T) => T)(prev) : next
        try {
          localStorage.setItem(storageKey, JSON.stringify(resolved))
        } catch {
          // ignore storage quota / privacy mode errors
        }
        return resolved
      })
    },
    [storageKey]
  )

  return [value, setPersistedValue]
}
