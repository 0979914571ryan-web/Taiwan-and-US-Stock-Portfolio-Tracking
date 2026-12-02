import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { api } from '../api/client'
import { useAuth } from './AuthContext'

/**
 * 首次使用導覽（Onboarding）
 *
 * 流程：
 *   步驟 1：前往「系統設定 → 券商與手續費」設定券商與手續費 → 儲存
 *   步驟 2：新增第一筆交易（或使用 AI 匯入）
 *
 * 在步驟 1 完成前，所有「新增交易 / 匯入」入口都會被攔截並提示先完成設定。
 * 狀態存放於後端（用戶專屬設定），已有交易紀錄的既有用戶不會看到導覽。
 */
interface OnboardingContextValue {
  /** 此用戶仍在首次使用導覽中 */
  active: boolean
  /** 券商／手續費參數是否已完成設定 */
  brokerDone: boolean
  /** 目前應攔截「新增交易」類操作（導覽中且尚未設定券商參數） */
  blocked: boolean
  /** 導覽提示視窗是否開啟 */
  welcomeOpen: boolean
  /** 視窗開啟原因：自動歡迎 or 因嘗試新增交易而被攔截 */
  welcomeReason: 'welcome' | 'blocked'
  openWelcome: (reason?: 'welcome' | 'blocked') => void
  closeWelcome: () => void
  /** 被攔截時呼叫：顯示「請先設定券商與手續費」提示 */
  promptBrokerSetup: () => void
  /** 券商參數儲存成功後呼叫，進入步驟 2 */
  markBrokerDone: () => Promise<void>
  /** 完成或略過導覽 */
  complete: () => Promise<void>
}

const noop = async () => {}

const OnboardingContext = createContext<OnboardingContextValue>({
  active: false,
  brokerDone: true,
  blocked: false,
  welcomeOpen: false,
  welcomeReason: 'welcome',
  openWelcome: () => {},
  closeWelcome: () => {},
  promptBrokerSetup: () => {},
  markBrokerDone: noop,
  complete: noop,
})

export const OnboardingProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const { status, actingUser } = useAuth()
  const queryClient = useQueryClient()

  // 管理員切換檢視其他用戶時，不顯示也不攔截（避免干擾管理操作）
  const enabled = Boolean(status?.authenticated) && !actingUser

  const { data: settings } = useQuery({
    queryKey: ['app-settings'],
    queryFn: () => api.getSettings(),
    enabled,
    staleTime: 30 * 1000,
  })

  const { data: accounts } = useQuery({
    queryKey: ['accounts'],
    queryFn: () => api.listAccounts(),
    enabled,
    staleTime: 30 * 1000,
  })

  const [localBrokerDone, setLocalBrokerDone] = useState(false)
  const [localCompleted, setLocalCompleted] = useState(false)
  const [welcomeOpen, setWelcomeOpen] = useState(false)
  const [welcomeReason, setWelcomeReason] = useState<'welcome' | 'blocked'>('welcome')
  const welcomeShownRef = useRef(false)
  const completingRef = useRef(false)

  // 切換登入用戶時重置本地狀態
  useEffect(() => {
    setLocalBrokerDone(false)
    setLocalCompleted(false)
    setWelcomeOpen(false)
    welcomeShownRef.current = false
    completingRef.current = false
  }, [status?.user_id])

  const loaded = enabled && settings !== undefined
  const noAccounts = accounts !== undefined && accounts.length === 0
  const completed = !loaded || (!noAccounts && (localCompleted || Boolean(settings?.onboarding_completed)))
  const brokerDone = !loaded || (!noAccounts && (localBrokerDone || completed || Boolean(settings?.onboarding_broker_done)))
  const active = loaded && !completed
  const blocked = active && !brokerDone

  // 若用戶將所有券商都刪除了，重設本地完成旗標
  useEffect(() => {
    if (noAccounts) {
      setLocalBrokerDone(false)
      setLocalCompleted(false)
      completingRef.current = false
    }
  }, [noAccounts])

  // 首次進入系統時自動顯示歡迎導覽（每次載入只自動跳出一次）
  useEffect(() => {
    if (blocked && !welcomeShownRef.current) {
      welcomeShownRef.current = true
      setWelcomeReason('welcome')
      setWelcomeOpen(true)
    }
  }, [blocked])

  const persist = useCallback(
    async (patch: { onboarding_broker_done?: boolean; onboarding_completed?: boolean }) => {
      try {
        const res = await api.updateSettings(patch)
        queryClient.setQueryData(['app-settings'], res)
      } catch (err) {
        console.warn('Failed to persist onboarding state:', err)
      }
    },
    [queryClient]
  )

  const markBrokerDone = useCallback(async () => {
    setLocalBrokerDone(true)
    await persist({ onboarding_broker_done: true })
  }, [persist])

  const complete = useCallback(async () => {
    if (completingRef.current) return
    completingRef.current = true
    setLocalBrokerDone(true)
    setLocalCompleted(true)
    setWelcomeOpen(false)
    await persist({ onboarding_broker_done: true, onboarding_completed: true })
  }, [persist])

  // 步驟 2：偵測到第一筆交易建立後，自動結束導覽
  const { data: txs } = useQuery({
    queryKey: ['transactions', '', ''],
    queryFn: () => api.listTransactions(),
    enabled: active && brokerDone,
    staleTime: 10 * 1000,
  })
  useEffect(() => {
    if (active && brokerDone && txs && txs.length > 0) {
      void complete()
    }
  }, [active, brokerDone, txs, complete])

  const openWelcome = useCallback((reason: 'welcome' | 'blocked' = 'welcome') => {
    setWelcomeReason(reason)
    setWelcomeOpen(true)
  }, [])
  const closeWelcome = useCallback(() => setWelcomeOpen(false), [])
  const promptBrokerSetup = useCallback(() => openWelcome('blocked'), [openWelcome])

  const value = useMemo<OnboardingContextValue>(
    () => ({
      active,
      brokerDone,
      blocked,
      welcomeOpen,
      welcomeReason,
      openWelcome,
      closeWelcome,
      promptBrokerSetup,
      markBrokerDone,
      complete,
    }),
    [
      active,
      brokerDone,
      blocked,
      welcomeOpen,
      welcomeReason,
      openWelcome,
      closeWelcome,
      promptBrokerSetup,
      markBrokerDone,
      complete,
    ]
  )

  return <OnboardingContext.Provider value={value}>{children}</OnboardingContext.Provider>
}

export const useOnboarding = () => useContext(OnboardingContext)
