import React, { Suspense, lazy } from 'react'
import { BrowserRouter, Navigate, Route, Routes } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { AuthProvider, useAuth } from './context/AuthContext'
import { ThemeProvider } from './context/ThemeContext'
import { PreferencesProvider } from './context/PreferencesContext'
import { UnsavedGuardProvider } from './context/UnsavedGuardContext'
import { OnboardingProvider } from './context/OnboardingContext'
import { Layout } from './components/Layout'
import { ErrorBoundary } from './components/ErrorBoundary'
import { LoginPage } from './pages/LoginPage'
import { DashboardPage } from './pages/DashboardPage'

const LAZY_RELOAD_KEY = '__portfolio_lazy_reload_ts'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function lazyWithRetry<T extends React.ComponentType<any>>(
  importer: () => Promise<{ default: T }>
) {
  return lazy(async () => {
    try {
      return await importer()
    } catch (err) {
      try {
        const now = Date.now()
        const last = Number(sessionStorage.getItem(LAZY_RELOAD_KEY) || '0')
        if (now - last >= 15000) {
          sessionStorage.setItem(LAZY_RELOAD_KEY, String(now))
          window.location.reload()
          return await new Promise<{ default: T }>(() => {})
        }
      } catch {
        // fall through to ErrorBoundary
      }
      throw err
    }
  })
}

const HoldingsPage = lazyWithRetry(() =>
  import('./pages/HoldingsPage').then((m) => ({ default: m.HoldingsPage }))
)
const TransactionsPage = lazyWithRetry(() =>
  import('./pages/TransactionsPage').then((m) => ({ default: m.TransactionsPage }))
)
const BenchmarkPage = lazyWithRetry(() =>
  import('./pages/BenchmarkPage').then((m) => ({ default: m.BenchmarkPage }))
)
const LeveragePage = lazyWithRetry(() =>
  import('./pages/LeveragePage').then((m) => ({ default: m.LeveragePage }))
)
const PnlSimulatorPage = lazyWithRetry(() =>
  import('./pages/PnlSimulatorPage').then((m) => ({ default: m.PnlSimulatorPage }))
)
const SettingsPage = lazyWithRetry(() =>
  import('./pages/SettingsPage').then((m) => ({ default: m.SettingsPage }))
)
const AdminPage = lazyWithRetry(() =>
  import('./pages/AdminPage').then((m) => ({ default: m.AdminPage }))
)

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 30 * 1000,
      gcTime: 10 * 60 * 1000,
      retry: 1,
      refetchOnWindowFocus: true,
      refetchOnReconnect: true,
    },
  },
})

const PageFallback: React.FC = () => (
  <div className="space-y-4 animate-pulse">
    <div className="h-8 w-44 rounded-lg bg-slate-200 dark:bg-slate-800" />
    <div className="h-72 rounded-2xl bg-slate-200/80 dark:bg-slate-800/80" />
  </div>
)

const AppRoutes: React.FC = () => {
  const { status, loading } = useAuth()

  if (loading) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-slate-50 dark:bg-[#0B1120] text-sm text-slate-400">
        載入系統中...
      </div>
    )
  }

  if (!status?.authenticated) {
    return <LoginPage />
  }

  return (
    <Suspense fallback={<PageFallback />}>
      <Routes>
        <Route element={<Layout />}>
          <Route path="/" element={<DashboardPage />} />
          <Route path="/holdings" element={<HoldingsPage />} />
          <Route path="/transactions" element={<TransactionsPage />} />
          <Route path="/simulator" element={<PnlSimulatorPage />} />
          <Route path="/leverage" element={<LeveragePage />} />
          <Route path="/benchmark" element={<BenchmarkPage />} />
          <Route path="/settings" element={<SettingsPage />} />
          <Route
            path="/admin"
            element={status.is_admin ? <AdminPage /> : <Navigate to="/" replace />}
          />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Route>
      </Routes>
    </Suspense>
  )
}

export default function App() {
  return (
    <ErrorBoundary>
      <ThemeProvider>
        <QueryClientProvider client={queryClient}>
          <AuthProvider>
            <PreferencesProvider>
              <UnsavedGuardProvider>
                <BrowserRouter>
                  <OnboardingProvider>
                    <AppRoutes />
                  </OnboardingProvider>
                </BrowserRouter>
              </UnsavedGuardProvider>
            </PreferencesProvider>
          </AuthProvider>
        </QueryClientProvider>
      </ThemeProvider>
    </ErrorBoundary>
  )
}
