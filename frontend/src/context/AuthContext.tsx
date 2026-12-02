import React, { createContext, useCallback, useContext, useEffect, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { api, getActAsUserId, setActAsUserId, setStoredToken } from '../api/client'
import type { AuthStatus } from '../types/api'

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
  const [status, setStatus] = useState<AuthStatus | null>(null)
  const [loading, setLoading] = useState(true)
  const [actingUser, setActingUser] = useState<ActingUser | null>(() => loadActingUserMeta())

  const clearActingState = useCallback(() => {
    setActAsUserId(null)
    saveActingUserMeta(null)
    setActingUser(null)
  }, [])

  const refreshStatus = useCallback(async () => {
    try {
      const s = await api.authStatus()
      setStatus(s)
      if (!s.authenticated || !s.is_admin) {
        clearActingState()
      }
    } catch {
      setStatus({ needs_setup: false, authenticated: false, username: null, is_admin: false })
      clearActingState()
    } finally {
      setLoading(false)
    }
  }, [clearActingState])

  useEffect(() => {
    refreshStatus()
  }, [refreshStatus])

  // Auto-logout gracefully when any authenticated API call returns 401 (expired/revoked JWT)
  useEffect(() => {
    const onUnauthorized = () => {
      clearActingState()
      setStoredToken(null)
      queryClient.clear()
      setStatus((prev) =>
        prev?.authenticated
          ? { needs_setup: false, authenticated: false, username: null, is_admin: false }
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
    queryClient.clear()
    setStatus({
      needs_setup: false,
      authenticated: true,
      user_id: res.user_id,
      username: res.username,
      is_admin: res.is_admin,
    })
  }

  const register = async (username: string, password: string) => {
    clearActingState()
    const res = await api.register(username, password)
    setStoredToken(res.access_token)
    queryClient.clear()
    setStatus({
      needs_setup: false,
      authenticated: true,
      user_id: res.user_id,
      username: res.username,
      is_admin: res.is_admin,
    })
  }

  const setup = async (username: string, password: string) => {
    clearActingState()
    const res = await api.setup(username, password)
    setStoredToken(res.access_token)
    queryClient.clear()
    setStatus({
      needs_setup: false,
      authenticated: true,
      user_id: res.user_id,
      username: res.username,
      is_admin: res.is_admin,
    })
  }

  const logout = async () => {
    try {
      await api.logout()
    } finally {
      clearActingState()
      setStoredToken(null)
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
