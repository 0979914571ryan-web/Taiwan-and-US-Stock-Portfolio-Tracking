import React from 'react'
import { AlertTriangle } from 'lucide-react'
import type { RiskAlert } from '../types/api'

interface AlertBannerProps {
  alerts: RiskAlert[]
}

export const AlertBanner: React.FC<AlertBannerProps> = ({ alerts }) => {
  if (!alerts || alerts.length === 0) return null

  return (
    <div className="mb-5 rounded-xl border border-red-500/40 bg-red-500/10 p-4 shadow-sm">
      <div className="flex items-start gap-3">
        <div className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-red-500 text-white animate-pulse">
          <AlertTriangle className="h-4 w-4" />
        </div>
        <div className="flex-1 min-w-0">
          <h3 className="text-sm font-bold text-red-600 dark:text-red-400">
            槓桿維持率紅燈警示（共 {alerts.length} 項）
          </h3>
          <ul className="mt-1.5 space-y-1.5 text-sm text-red-700 dark:text-red-300">
            {alerts.map((a, i) => (
              <li key={i} className="flex items-start gap-2">
                <span className="mt-2 h-1.5 w-1.5 shrink-0 rounded-full bg-red-500" />
                <div className="flex flex-wrap items-center gap-1.5">
                  <span>{a.message}</span>
                  <span className="rounded bg-red-500/20 px-1.5 py-0.5 text-xs font-semibold tabular-nums whitespace-nowrap">
                    目前 {a.current_ratio.toFixed(2)}% / 警戒 {a.threshold.toFixed(0)}%
                  </span>
                </div>
              </li>
            ))}
          </ul>
        </div>
      </div>
    </div>
  )
}
