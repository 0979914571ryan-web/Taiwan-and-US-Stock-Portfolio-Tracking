import type { QueryClient } from '@tanstack/react-query'

const ALL_PORTFOLIO_QUERY_KEYS = [
  ['app-settings'],
  ['transactions'],
  ['dividends'],
  ['portfolio-summary'],
  ['portfolio-history'],
  ['realized-stats'],
  ['portfolio-benchmark'],
  ['default-account'],
  ['accounts'],
  ['admin-users'],
  ['admin-overview'],
] as const

/**
 * Cancel any stale in-flight background polls first (so an older 60s poll can never
 * overwrite freshly mutated data), then invalidate and immediately refetch every
 * portfolio-derived query across the app.
 */
export async function refreshAllPortfolioData(queryClient: QueryClient): Promise<void> {
  await Promise.all(
    ALL_PORTFOLIO_QUERY_KEYS.map((queryKey) =>
      queryClient.cancelQueries({ queryKey: [...queryKey] })
    )
  )
  await Promise.all(
    ALL_PORTFOLIO_QUERY_KEYS.map((queryKey) =>
      queryClient.invalidateQueries({ queryKey: [...queryKey], refetchType: 'all' })
    )
  )
}
