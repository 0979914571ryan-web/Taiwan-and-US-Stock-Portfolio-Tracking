import React from 'react'
import { AlertTriangle, RefreshCw } from 'lucide-react'

interface ErrorBoundaryState {
  hasError: boolean
  errorMessage: string
}

export class ErrorBoundary extends React.Component<
  { children: React.ReactNode },
  ErrorBoundaryState
> {
  constructor(props: { children: React.ReactNode }) {
    super(props)
    this.state = { hasError: false, errorMessage: '' }
  }

  static getDerivedStateFromError(error: unknown): ErrorBoundaryState {
    return {
      hasError: true,
      errorMessage: error instanceof Error ? error.message : '頁面發生非預期錯誤',
    }
  }

  componentDidCatch(error: unknown, info: React.ErrorInfo): void {
    console.error('Unhandled UI error:', error, info)
  }

  render() {
    if (this.state.hasError) {
      return (
        <div className="min-h-screen flex items-center justify-center bg-slate-50 dark:bg-[#0B1120] text-slate-900 dark:text-slate-100 p-6">
          <div className="w-full max-w-md rounded-2xl border border-red-500/30 bg-white dark:bg-[#131C31] p-6 shadow-xl space-y-4 text-center">
            <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-full bg-red-500/15 text-red-500">
              <AlertTriangle className="h-6 w-6" />
            </div>
            <h1 className="text-lg font-bold">頁面顯示發生異常</h1>
            <p className="text-xs text-slate-500 dark:text-slate-400 break-words">
              {this.state.errorMessage || '請重新整理頁面以恢復正常運作。'}
            </p>
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="inline-flex items-center justify-center gap-1.5 rounded-xl bg-blue-600 hover:bg-blue-700 px-4 py-2 text-xs font-semibold text-white transition"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              重新載入頁面
            </button>
          </div>
        </div>
      )
    }
    return this.props.children
  }
}
