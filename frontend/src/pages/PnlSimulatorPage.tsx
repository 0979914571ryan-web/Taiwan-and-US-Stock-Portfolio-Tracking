import React, { useMemo, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import {
  Calculator,
  CandlestickChart,
  Layers,
  Loader2,
  PieChart as PieChartIcon,
} from 'lucide-react'
import { api } from '../api/client'
import { PaperTradingPanel } from '../components/PaperTradingPanel'
import { AveragingPanel } from '../components/simulator/AveragingPanel'
import { PortfolioWhatIfPanel } from '../components/simulator/PortfolioWhatIfPanel'
import { SingleTradePanel, type SingleTradePreset } from '../components/simulator/SingleTradePanel'
import { usePreferences } from '../context/PreferencesContext'
import { useChartPreference } from '../hooks/useChartPreference'
import type { Account, HoldingItem, PaperHoldingRead } from '../types/api'

type SimulatorTab = 'trade' | 'paper' | 'portfolio' | 'averaging'

const isSimTab = (v: unknown): v is SimulatorTab =>
  v === 'trade' || v === 'paper' || v === 'portfolio' || v === 'averaging'

interface ModeCardMeta {
  id: SimulatorTab
  title: string
  desc: string
  icon: React.ComponentType<{ className?: string }>
  accent: string
  activeBorder: string
}

const MODE_CARDS: ModeCardMeta[] = [
  {
    id: 'trade',
    title: '單筆買賣試算',
    desc: '買這張要花多少？漲到多少才回本？',
    icon: Calculator,
    accent: 'text-blue-600 dark:text-blue-400 bg-blue-500/15',
    activeBorder: 'border-blue-500 bg-blue-500/[0.04] dark:bg-blue-500/[0.08]',
  },
  {
    id: 'paper',
    title: '持倉模擬交易',
    desc: '基於目前持倉，模擬加碼或賣出後的影響',
    icon: CandlestickChart,
    accent: 'text-emerald-600 dark:text-emerald-400 bg-emerald-500/15',
    activeBorder: 'border-emerald-500 bg-emerald-500/[0.04] dark:bg-emerald-500/[0.08]',
  },
  {
    id: 'portfolio',
    title: '大盤漲跌壓力測試',
    desc: '市場漲跌 10% 或匯率變動，資產變多少？',
    icon: PieChartIcon,
    accent: 'text-violet-600 dark:text-violet-400 bg-violet-500/15',
    activeBorder: 'border-violet-500 bg-violet-500/[0.04] dark:bg-violet-500/[0.08]',
  },
  {
    id: 'averaging',
    title: '攤平與分批停利',
    desc: '套牢再買幾張降均價？賣一半鎖多少利？',
    icon: Layers,
    accent: 'text-amber-600 dark:text-amber-400 bg-amber-500/15',
    activeBorder: 'border-amber-500 bg-amber-500/[0.04] dark:bg-amber-500/[0.08]',
  },
]

export const PnlSimulatorPage: React.FC = () => {
  const { refetchIntervalMs } = usePreferences()

  const [activeTab, setActiveTab] = useChartPreference<SimulatorTab>(
    'pnl_simulator_tab',
    'trade',
    isSimTab
  )
  const [tradePreset, setTradePreset] = useState<SingleTradePreset | null>(null)

  const { data: summary, isLoading: summaryLoading } = useQuery({
    queryKey: ['portfolio-summary'],
    queryFn: () => api.getSummary(false),
    staleTime: 10 * 1000,
    refetchInterval: refetchIntervalMs,
    refetchOnWindowFocus: true,
  })

  const { data: accounts = [] } = useQuery({
    queryKey: ['accounts'],
    queryFn: () => api.listAccounts(),
    staleTime: 60 * 1000,
  })

  const { data: defaultAccount } = useQuery({
    queryKey: ['default-account'],
    queryFn: () => api.getDefaultAccount(),
    staleTime: 60 * 1000,
  })

  const { data: paperQuick } = useQuery({
    queryKey: ['paper-summary'],
    queryFn: () => api.getPaperSummary(false),
    staleTime: 15 * 1000,
  })

  const accountsById = useMemo(() => {
    const map = new Map<number, Account>()
    for (const a of accounts) map.set(a.id, a)
    return map
  }, [accounts])

  const liveFx = summary?.usd_twd_rate && summary.usd_twd_rate > 0 ? summary.usd_twd_rate : 32.0
  const holdings = summary?.holdings ?? []
  const activePaperOrdersCount = paperQuick?.total_orders_count ?? 0

  const handleInspectRealHolding = (holding: HoldingItem, simPrice: number) => {
    setTradePreset({
      source: 'real',
      holding,
      overrideSellPrice: simPrice,
      nonce: Date.now(),
    })
    setActiveTab('trade')
  }

  const handleInspectPaperHolding = (paperHolding: PaperHoldingRead) => {
    setTradePreset({
      source: 'paper',
      paperHolding,
      nonce: Date.now(),
    })
    setActiveTab('trade')
  }

  return (
    <div className="space-y-4 lg:space-y-5">
      {/* Page Header */}
      <div>
        <div className="flex items-center gap-2">
          <Calculator className="h-5 w-5 sm:h-6 sm:w-6 text-blue-600 dark:text-blue-400 shrink-0" />
          <h1 className="page-title">損益試算中心</h1>
        </div>
        <p className="page-subtitle">
          先選擇您想解決的問題 — 自動套用您的券商折數、法定稅率與最新市價，所有試算皆不影響真實帳本
        </p>
      </div>

      {/* Scenario-Based 4-Card Navigation */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-2.5 sm:gap-3">
        {MODE_CARDS.map((card) => {
          const Icon = card.icon
          const isActive = activeTab === card.id
          return (
            <button
              key={card.id}
              type="button"
              onClick={() => setActiveTab(card.id)}
              className={`card p-3 sm:p-3.5 text-left transition border-2 flex flex-col justify-between gap-1.5 ${
                isActive
                  ? `${card.activeBorder} shadow-sm`
                  : 'border-transparent hover:border-slate-300 dark:hover:border-slate-700'
              }`}
            >
              <div className="flex items-center justify-between gap-2">
                <div className={`w-8 h-8 rounded-xl flex items-center justify-center shrink-0 ${card.accent}`}>
                  <Icon className="w-4 h-4" />
                </div>
                {card.id === 'paper' && activePaperOrdersCount > 0 && (
                  <span className="rounded-full bg-emerald-500/15 px-2 py-0.5 text-[10px] font-bold text-emerald-700 dark:text-emerald-300 tabular-nums">
                    {activePaperOrdersCount} 筆模擬中
                  </span>
                )}
              </div>
              <div>
                <div className="text-xs sm:text-sm font-bold text-slate-900 dark:text-slate-100">
                  {card.title}
                </div>
                <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5 leading-snug line-clamp-2">
                  {card.desc}
                </p>
              </div>
            </button>
          )
        })}
      </div>

      {/* Active Mode Content */}
      {activeTab === 'trade' && (
        <SingleTradePanel
          accounts={accounts}
          accountsById={accountsById}
          defaultAccount={defaultAccount}
          holdings={holdings}
          liveFx={liveFx}
          incomingPreset={tradePreset}
        />
      )}

      {activeTab === 'paper' && (
        <PaperTradingPanel
          accounts={accounts}
          defaultAccount={defaultAccount}
          realHoldings={holdings}
          onInspectHoldingInCalc={handleInspectPaperHolding}
        />
      )}

      {activeTab === 'portfolio' &&
        (summaryLoading && !summary ? (
          <div className="card p-10 flex items-center justify-center gap-2 text-sm text-slate-500">
            <Loader2 className="w-4 h-4 animate-spin" />
            載入投組資料中...
          </div>
        ) : (
          <PortfolioWhatIfPanel
            summary={summary}
            accountsById={accountsById}
            liveFx={liveFx}
            onInspectHoldingInTrade={handleInspectRealHolding}
          />
        ))}

      {activeTab === 'averaging' && (
        <AveragingPanel
          accounts={accounts}
          accountsById={accountsById}
          defaultAccount={defaultAccount}
          holdings={holdings}
          liveFx={liveFx}
        />
      )}
    </div>
  )
}
