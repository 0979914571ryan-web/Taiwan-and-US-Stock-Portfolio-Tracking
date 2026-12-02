import React, { createContext, useCallback, useContext, useRef } from 'react'

export type LeaveGuardFn = (proceed: () => void) => boolean

interface UnsavedGuardContextValue {
  /** Register a leave guard. Returning `true` allows leaving immediately; `false` intercepts and prompts the user. */
  registerGuard: (guard: LeaveGuardFn | null) => void
  /** Run the active guard before performing a navigation/leave action. */
  requestLeave: (proceed: () => void) => boolean
}

const UnsavedGuardContext = createContext<UnsavedGuardContextValue>({
  registerGuard: () => {},
  requestLeave: (proceed) => {
    proceed()
    return true
  },
})

export const UnsavedGuardProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const guardRef = useRef<LeaveGuardFn | null>(null)

  const registerGuard = useCallback((guard: LeaveGuardFn | null) => {
    guardRef.current = guard
  }, [])

  const requestLeave = useCallback((proceed: () => void) => {
    if (!guardRef.current) {
      proceed()
      return true
    }
    return guardRef.current(proceed)
  }, [])

  return (
    <UnsavedGuardContext.Provider value={{ registerGuard, requestLeave }}>
      {children}
    </UnsavedGuardContext.Provider>
  )
}

export function useUnsavedGuard() {
  return useContext(UnsavedGuardContext)
}
