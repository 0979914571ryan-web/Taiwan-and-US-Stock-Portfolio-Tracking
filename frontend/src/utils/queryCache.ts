import type { QueryClient } from '@tanstack/react-query'
import { getActAsUserId, getStoredToken } from '../api/client'
import type { AuthStatus } from '../types/api'

const CACHE_PREFIX = 'portfolio_rq_cache_v1'
const AUTH_CACHE_KEY = 'portfolio_auth_status_cache_v1'
const MAX_AGE_MS = 24 * 60 * 60 * 1000 // 24 hours
const MAX_SERIALIZED_CHARS = 1_500_000 // ~1.5 MB safety cap

const PERSISTABLE_ROOT_KEYS = new Set([
  'portfolio-summary',
  'portfolio-history',
  'realized-stats',
  'portfolio-benchmark',
  'accounts',
  'app-settings',
])

interface CachedQueryEntry {
  queryKey: unknown[]
  data: unknown
  updatedAt: number
}

interface PersistedEnvelope {
  savedAt: number
  entries: CachedQueryEntry[]
}

export function loadCachedAuthStatus(): AuthStatus | null {
  try {
    if (!getStoredToken()) return null
    const raw = localStorage.getItem(AUTH_CACHE_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as AuthStatus
    if (parsed && parsed.authenticated && parsed.username) {
      return parsed
    }
    return null
  } catch {
    return null
  }
}

export function saveCachedAuthStatus(status: AuthStatus | null): void {
  try {
    if (status && status.authenticated) {
      localStorage.setItem(AUTH_CACHE_KEY, JSON.stringify(status))
    } else {
      localStorage.removeItem(AUTH_CACHE_KEY)
    }
  } catch {
    // ignore storage errors
  }
}

export function clearCachedAuthStatus(): void {
  try {
    localStorage.removeItem(AUTH_CACHE_KEY)
  } catch {
    // ignore storage errors
  }
}

export function getCacheScope(userId?: number | null): string | null {
  if (!userId || !getStoredToken()) return null
  const actAs = getActAsUserId()
  return `${CACHE_PREFIX}:u${userId}${actAs ? `:act${actAs}` : ''}`
}

export function hydrateQueryCache(queryClient: QueryClient, scope: string | null): void {
  if (!scope) return
  try {
    const raw = localStorage.getItem(scope)
    if (!raw) return
    const envelope = JSON.parse(raw) as PersistedEnvelope
    if (!envelope || !Array.isArray(envelope.entries)) return
    const now = Date.now()
    if (now - (envelope.savedAt || 0) > MAX_AGE_MS) {
      localStorage.removeItem(scope)
      return
    }
    for (const entry of envelope.entries) {
      if (!entry || !Array.isArray(entry.queryKey) || entry.data === undefined) continue
      const rootKey = String(entry.queryKey[0] ?? '')
      if (!PERSISTABLE_ROOT_KEYS.has(rootKey)) continue
      if (now - (entry.updatedAt || 0) > MAX_AGE_MS) continue
      // Only hydrate if not already populated in memory.
      // Mark updatedAt=0 so React Query renders cached data immediately (0ms)
      // while automatically triggering a background refetch for fresh live quotes.
      if (queryClient.getQueryData(entry.queryKey) === undefined) {
        queryClient.setQueryData(entry.queryKey, entry.data, { updatedAt: 0 })
      }
    }
  } catch {
    // Ignore corrupt cache
  }
}

export function clearPersistedQueryCache(): void {
  try {
    const keysToRemove: string[] = []
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i)
      if (k && k.startsWith(CACHE_PREFIX)) {
        keysToRemove.push(k)
      }
    }
    for (const k of keysToRemove) {
      localStorage.removeItem(k)
    }
  } catch {
    // Ignore storage errors
  }
}

export function subscribeQueryCachePersistence(
  queryClient: QueryClient,
  getScope: () => string | null
): () => void {
  let timer: number | undefined

  const flush = () => {
    timer = undefined
    try {
      const scope = getScope()
      if (!scope) return
      const now = Date.now()
      const queries = queryClient.getQueryCache().getAll()
      const entries: CachedQueryEntry[] = []
      for (const q of queries) {
        if (q.state.status !== 'success' || q.state.data === undefined) continue
        const rootKey = String(q.queryKey[0] ?? '')
        if (!PERSISTABLE_ROOT_KEYS.has(rootKey)) continue
        entries.push({
          queryKey: [...q.queryKey],
          data: q.state.data,
          updatedAt: q.state.dataUpdatedAt || now,
        })
      }
      if (entries.length === 0) return
      const payload = JSON.stringify({ savedAt: now, entries } satisfies PersistedEnvelope)
      if (payload.length <= MAX_SERIALIZED_CHARS) {
        localStorage.setItem(scope, payload)
      }
    } catch {
      // Ignore quota exceeded or serialization errors
    }
  }

  const unsubscribe = queryClient.getQueryCache().subscribe((event) => {
    if (event.type !== 'updated') return
    if (event.action?.type !== 'success') return
    const rootKey = String(event.query.queryKey[0] ?? '')
    if (!PERSISTABLE_ROOT_KEYS.has(rootKey)) return
    if (timer !== undefined) window.clearTimeout(timer)
    timer = window.setTimeout(flush, 350)
  })

  return () => {
    if (timer !== undefined) window.clearTimeout(timer)
    unsubscribe()
  }
}
