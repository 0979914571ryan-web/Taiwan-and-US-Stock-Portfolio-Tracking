import React, { useState } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import {
  ArrowRight,
  Building2,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Lightbulb,
  ListPlus,
  Sparkles,
  X,
} from 'lucide-react'
import { useOnboarding } from '../context/OnboardingContext'
import { useUnsavedGuard } from '../context/UnsavedGuardContext'
import { ModalPortal } from './ModalPortal'

const STEPS = [
  {
    no: 1,
    title: '設定券商與手續費',
    desc: '至「系統設定 → 券商與手續費」選擇常用券商範本（或手動輸入手續費折數、最低手續費），按「建立券商」。系統會依此自動計算每筆交易的手續費與交易稅。',
    icon: Building2,
  },
  {
    no: 2,
    title: '新增第一筆交易',
    desc: '至「交易與匯入」點擊「新增交易」手動輸入，或使用「AI 匯入」上傳券商對帳單截圖／CSV 一次匯入多筆。',
    icon: ListPlus,
  },
  {
    no: 3,
    title: '查看資產總覽',
    desc: '回到「總覽儀表板」與「持股明細」，即可看到即時損益、資產配置與績效對比。',
    icon: Sparkles,
  },
]

export const OnboardingGuide: React.FC = () => {
  const {
    active,
    brokerDone,
    blocked,
    welcomeOpen,
    welcomeReason,
    closeWelcome,
    openWelcome,
    complete,
  } = useOnboarding()
  const navigate = useNavigate()
  const location = useLocation()
  const { requestLeave } = useUnsavedGuard()
  const [minimized, setMinimized] = useState(false)

  if (!active) return null

  const go = (to: string) => {
    if (location.pathname === to) return
    requestLeave(() => navigate(to))
  }

  const currentStep = brokerDone ? 2 : 1
  const onSettings = location.pathname === '/settings'
  const onTransactions = location.pathname === '/transactions'

  return (
    <>
      {/* ===== 歡迎 / 攔截提示視窗 ===== */}
      {welcomeOpen && blocked && (
        <ModalPortal>
          <div
            className="fixed inset-0 z-[60] flex items-center justify-center bg-black/60 backdrop-blur-sm p-3 sm:p-4"
            role="dialog"
            aria-modal="true"
            aria-label="首次使用導覽"
          >
            <div className="w-full max-w-lg rounded-2xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#131C31] shadow-2xl max-h-[90dvh] flex flex-col overflow-hidden">
            <div className="flex items-start justify-between gap-3 border-b border-slate-200 dark:border-slate-800 px-5 py-4">
              <div>
                <h2 className="text-base font-bold">
                  {welcomeReason === 'blocked' ? '請先完成券商與手續費設定' : '歡迎使用台美股資產追蹤 👋'}
                </h2>
                <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
                  {welcomeReason === 'blocked'
                    ? '新增交易前，需先設定券商與手續費參數，系統才能正確計算成本與損益。'
                    : '首次使用請依下列 3 個步驟開始，約 1 分鐘即可完成。'}
                </p>
              </div>
              <button
                type="button"
                onClick={closeWelcome}
                className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800"
                title="稍後再說"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            <ol className="p-5 space-y-3 overflow-y-auto flex-1">
              {STEPS.map(({ no, title, desc, icon: Icon }) => {
                const isCurrent = no === 1
                return (
                  <li
                    key={no}
                    className={`flex gap-3 rounded-xl border px-3.5 py-3 ${
                      isCurrent
                        ? 'border-blue-500/50 bg-blue-500/10'
                        : 'border-slate-200 dark:border-slate-700/70 opacity-70'
                    }`}
                  >
                    <div
                      className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-sm font-bold ${
                        isCurrent
                          ? 'bg-blue-600 text-white'
                          : 'bg-slate-100 dark:bg-slate-800 text-slate-500 dark:text-slate-400'
                      }`}
                    >
                      {no}
                    </div>
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5 text-sm font-semibold">
                        <Icon className="h-4 w-4 shrink-0" />
                        {title}
                        {isCurrent && (
                          <span className="rounded bg-blue-600 px-1.5 py-0.5 text-[10px] font-semibold text-white">
                            請先完成
                          </span>
                        )}
                      </div>
                      <p className="mt-1 text-xs leading-relaxed text-slate-500 dark:text-slate-400">{desc}</p>
                    </div>
                  </li>
                )
              })}
            </ol>

            <div className="flex flex-col-reverse sm:flex-row sm:items-center sm:justify-end gap-2 border-t border-slate-200 dark:border-slate-800 px-5 py-4">
              <button
                type="button"
                onClick={closeWelcome}
                className="rounded-xl px-4 py-2 text-sm font-medium text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800"
              >
                稍後再說
              </button>
              <button
                type="button"
                onClick={() => {
                  closeWelcome()
                  go('/settings')
                }}
                className="inline-flex items-center justify-center gap-1.5 rounded-xl bg-blue-600 hover:bg-blue-700 px-4 py-2 text-sm font-semibold text-white shadow-sm"
              >
                前往設定券商與手續費
                <ArrowRight className="h-4 w-4" />
              </button>
              </div>
            </div>
          </div>
        </ModalPortal>
      )}

      {/* ===== 浮動導覽卡片 ===== */}
      {!(welcomeOpen && blocked) && (
        <div className="fixed z-[55] right-3 sm:right-5 bottom-20 lg:bottom-6 w-[calc(100vw-1.5rem)] max-w-sm rounded-2xl border border-blue-500/40 bg-white dark:bg-[#131C31] shadow-2xl shadow-blue-900/20">
          <div className="flex items-center justify-between gap-2 px-4 py-3">
            <div className="flex items-center gap-2 text-sm font-bold">
              <Lightbulb className="h-4 w-4 text-amber-500" />
              <span>新手導覽 · 步驟 {currentStep}/2</span>
            </div>
            <button
              type="button"
              onClick={() => setMinimized((v) => !v)}
              className="rounded-lg p-1 text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800"
              title={minimized ? '展開' : '收合'}
              aria-label={minimized ? '展開導覽' : '收合導覽'}
            >
              {minimized ? <ChevronUp className="h-4 w-4" /> : <ChevronDown className="h-4 w-4" />}
            </button>
          </div>

          {!minimized && (
            <div className="border-t border-slate-200 dark:border-slate-800 px-4 py-3 space-y-3 text-xs">
              {currentStep === 1 ? (
                <>
                  <div className="font-semibold text-sm">設定券商與手續費</div>
                  {onSettings ? (
                    <ol className="list-decimal pl-4 space-y-1 text-slate-600 dark:text-slate-300 leading-relaxed">
                      <li>
                        在「<strong>券商與手續費</strong>」分頁，點選常用<strong>券商範本</strong>快速帶入
                      </li>
                      <li>確認台股<strong>手續費折數</strong>與<strong>整股／零股最低手續費</strong>（有複委託請一併設定美股）</li>
                      <li>
                        按下表單右上角的「<strong>建立券商</strong>」（或「<strong>儲存參數</strong>」），即可進入下一步
                      </li>
                    </ol>
                  ) : (
                    <p className="text-slate-600 dark:text-slate-300 leading-relaxed">
                      新增交易前，請先到「系統設定」設定券商與手續費，之後每筆交易都會自動套用。
                    </p>
                  )}
                  {!onSettings && (
                    <button
                      type="button"
                      onClick={() => go('/settings')}
                      className="inline-flex w-full items-center justify-center gap-1.5 rounded-xl bg-blue-600 hover:bg-blue-700 px-3 py-2 text-sm font-semibold text-white"
                    >
                      前往系統設定
                      <ArrowRight className="h-4 w-4" />
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => openWelcome('welcome')}
                    className="text-[11px] text-slate-500 dark:text-slate-400 underline underline-offset-2 hover:text-blue-500"
                  >
                    查看完整導覽
                  </button>
                </>
              ) : (
                <>
                  <div className="flex items-center gap-1.5 rounded-lg bg-emerald-500/10 border border-emerald-500/30 px-2.5 py-1.5 text-emerald-600 dark:text-emerald-400 font-medium">
                    <CheckCircle2 className="h-4 w-4 shrink-0" />
                    券商與手續費已設定完成
                  </div>
                  <div className="font-semibold text-sm">新增第一筆交易</div>
                  <p className="text-slate-600 dark:text-slate-300 leading-relaxed">
                    {onTransactions
                      ? '點擊頁面右上角的「新增交易」手動輸入，或使用「AI 匯入」上傳對帳單截圖／CSV。新增完成後導覽會自動結束。'
                      : '前往「交易與匯入」新增第一筆交易，或使用 AI 匯入對帳單。'}
                  </p>
                  {!onTransactions && (
                    <button
                      type="button"
                      onClick={() => go('/transactions')}
                      className="inline-flex w-full items-center justify-center gap-1.5 rounded-xl bg-blue-600 hover:bg-blue-700 px-3 py-2 text-sm font-semibold text-white"
                    >
                      前往新增交易
                      <ArrowRight className="h-4 w-4" />
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => void complete()}
                    className="text-[11px] text-slate-500 dark:text-slate-400 underline underline-offset-2 hover:text-blue-500"
                  >
                    略過導覽
                  </button>
                </>
              )}
            </div>
          )}
        </div>
      )}
    </>
  )
}
