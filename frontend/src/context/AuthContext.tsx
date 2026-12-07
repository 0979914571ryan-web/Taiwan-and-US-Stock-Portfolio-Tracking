import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { api, getActAsUserId, setActAsUserId, setStoredToken } from '../api/client'
import type { AuthStatus } from '../types/api'
import {
  clearCachedAuthStatus,
  clearPersistedQueryCache,
  getCacheScope,
  hydrateQueryCache,
  loadCachedAuthStatus,
  saveCachedAuthStatus,
  subscribeQueryCachePersistence,
} from '../utils/queryCache'

export interface ActingUser {
  id: number
  username: string
}

const ACTING_USER_META_KEY = 'portfolio_act_as_user_meta'

function loadActingUserMeta(): ActingUser | null {
  try {
    const id = getActAsUserId()
    const raw = sessionStorage.getItem(ACTING_USER_META_KEY)
    if (!id || !raw) return null
    const parsed = JSON.parse(raw) as ActingUser
    return parsed?.id === id ? parsed : null
  } catch {
    return null
  }
}

function saveActingUserMeta(u: ActingUser | null) {
  try {
    if (u) sessionStorage.setItem(ACTING_USER_META_KEY, JSON.stringify(u))
    else sessionStorage.removeItem(ACTING_USER_META_KEY)
  } catch {
    // ignore
  }
}

interface AuthContextValue {
  status: AuthStatus | null
  loading: boolean
  actingUser: ActingUser | null
  refreshStatus: () => Promise<void>
  login: (username: string, password: string) => Promise<void>
  register: (username: string, password: string) => Promise<void>
  setup: (username: string, password: string) => Promise<void>
  logout: () => Promise<void>
  switchToUser: (user: ActingUser | null) => void
}

const AuthContext = createContext<AuthContextValue>({
  status: null,
  loading: true,
  actingUser: null,
  refreshStatus: async () => {},
  login: async () => {},
  register: async () => {},
  setup: async () => {},
  logout: async () => {},
  switchToUser: () => {},
})

export const AuthProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const queryClient = useQueryClient()
  const initialCachedAuth = useRef<AuthStatus | null | undefined>(undefined)
  if (initialCachedAuth.current === undefined) {
    initialCachedAuth.current = loadCachedAuthStatus()
    if (initialCachedAuth.current?.authenticated) {
      hydrateQueryCache(queryClient, getCacheScope(initialCachedAuth.current.user_id))
    }
  }
  const [status, setStatus] = useState<AuthStatus | null>(initialCachedAuth.current ?? null)
  const [loading, setLoading] = useState(!initialCachedAuth.current?.authenticated)
  const [actingUser, setActingUser] = useState<ActingUser | null>(() => loadActingUserMeta())
  const scopeRef = useRef<string | null>(getCacheScope(status?.user_id))
  scopeRef.current = status?.authenticated ? getCacheScope(status.user_id) : null

  useEffect(() => {
    return subscribeQueryCachePersistence(queryClient, () => scopeRef.current)
  }, [queryClient])

  const clearActingState = useCallback(() => {
    setActAsUserId(null)
    saveActingUserMeta(null)
    setActingUser(null)
  }, [])

  const refreshStatus = useCallback(async () => {
    try {
      const s = await api.authStatus()
      setStatus(s)
      saveCachedAuthStatus(s)
      if (!s.authenticated || (!s.is_admin && !s.is_viewer)) {
        clearActingState()
      }
      if (!s.authenticated) {
        clearPersistedQueryCache()
      } else {
        hydrateQueryCache(queryClient, getCacheScope(s.user_id))
      }
    } catch {
      // Only kick out to login if we had no cached authenticated session
      // or if the server explicitly rejected the token (handled by portfolio:unauthorized).
      if (!initialCachedAuth.current?.authenticated) {
        setStatus({ needs_setup: false, authenticated: false, username: null, is_admin: false, is_viewer: false })
        clearCachedAuthStatus()
        clearActingState()
      }
    } finally {
      setLoading(false)
    }
  }, [clearActingState, queryClient])

  useEffect(() => {
    refreshStatus()
  }, [refreshStatus])

  // Auto-logout gracefully when any authenticated API call returns 401 (expired/revoked JWT)
  useEffect(() => {
    const onUnauthorized = () => {
      clearActingState()
      setStoredToken(null)
      clearCachedAuthStatus()
      clearPersistedQueryCache()
      queryClient.clear()
      setStatus((prev) =>
        prev?.authenticated
          ? { needs_setup: false, authenticated: false, username: null, is_admin: false, is_viewer: false }
          : prev
      )
    }
    window.addEventListener('portfolio:unauthorized', onUnauthorized)
    return () => window.removeEventListener('portfolio:unauthorized', onUnauthorized)
  }, [clearActingState, queryClient])

  const login = async (username: string, password: string) => {
    clearActingState()
    const res = await api.login(username, password)
    setStoredToken(res.access_token)
    clearPersistedQueryCache()
    queryClient.clear()
    const nextStatus: AuthStatus = {
      needs_setup: false,
      authenticated: true,
      user_id: res.user_id,
      username: res.username,
      is_admin: res.is_admin,
      is_viewer: Boolean(res.is_viewer),
    }
    saveCachedAuthStatus(nextStatus)
    setStatus(nextStatus)
  }

  const register = async (username: string, password: string) => {
    clearActingState()
    const res = await api.register(username, password)
    setStoredToken(res.access_token)
    clearPersistedQueryCache()
    queryClient.clear()
    const nextStatus: AuthStatus = {
      needs_setup: false,
      authenticated: true,
      user_id: res.user_id,
      username: res.username,
      is_admin: res.is_admin,
      is_viewer: Boolean(res.is_viewer),
    }
    saveCachedAuthStatus(nextStatus)
    setStatus(nextStatus)
  }

  const setup = async (username: string, password: string) => {
    clearActingState()
    const res = await api.setup(username, password)
    setStoredToken(res.access_token)
    clearPersistedQueryCache()
    queryClient.clear()
    const nextStatus: AuthStatus = {
      needs_setup: false,
      authenticated: true,
      user_id: res.user_id,
      username: res.username,
      is_admin: res.is_admin,
      is_viewer: Boolean(res.is_viewer),
    }
    saveCachedAuthStatus(nextStatus)
    setStatus(nextStatus)
  }

  const logout = async () => {
    try {
      await api.logout()
    } finally {
      clearActingState()
      setStoredToken(null)
      clearCachedAuthStatus()
      clearPersistedQueryCache()
      queryClient.clear()
      setStatus({ needs_setup: false, authenticated: false, username: null, is_admin: false })
    }
  }

  const switchToUser = useCallback(
    (user: ActingUser | null) => {
      if (!user || (status?.user_id && user.id === status.user_id)) {
        clearActingState()
      } else {
        setActAsUserId(user.id)
        saveActingUserMeta(user)
        setActingUser(user)
      }
      // Clear cached portfolio/tx/settings queries so every view reloads cleanly for the target user
      queryClient.removeQueries({
        predicate: (q) => q.queryKey[0] !== 'admin-users',
      })
      hydrateQueryCache(queryClient, getCacheScope(status?.user_id))
    },
    [status?.user_id, clearActingState, queryClient]
  )

  return (
    <AuthContext.Provider
      value={{ status, loading, actingUser, refreshStatus, login, register, setup, logout, switchToUser }}
    >
      {children}
    </AuthContext.Provider>
  )
}

export const useAuth = () => useContext(AuthContext)
