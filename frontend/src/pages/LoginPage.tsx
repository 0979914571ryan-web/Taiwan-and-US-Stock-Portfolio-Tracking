import React, { useState } from 'react'
import { Lock, ShieldCheck, UserPlus } from 'lucide-react'
import { BrandLogo } from '../components/BrandLogo'
import { useAuth } from '../context/AuthContext'

export const LoginPage: React.FC = () => {
  const { status, login, register, setup } = useAuth()
  const isSetup = status?.needs_setup ?? false
  const allowRegistration = status?.allow_public_registration !== false

  const [mode, setMode] = useState<'login' | 'register'>('login')
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [confirmPw, setConfirmPw] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const effectiveMode = allowRegistration ? mode : 'login'
  const isRegisterOrSetup = isSetup || effectiveMode === 'register'

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    setError(null)
    if (isRegisterOrSetup && password !== confirmPw) {
      setError('兩次輸入的密碼不一致')
      return
    }
    setSubmitting(true)
    try {
      if (isSetup) {
        await setup(username, password)
      } else if (effectiveMode === 'register') {
        await register(username, password)
      } else {
        await login(username, password)
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : effectiveMode === 'register' ? '註冊失敗' : '登入失敗')
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div className="min-h-screen flex items-center justify-center bg-slate-50 dark:bg-[#0B1120] p-4">
      <div className="w-full max-w-md card p-8 shadow-2xl">
        <div className="flex flex-col items-center text-center mb-6">
          <BrandLogo size="lg" className="mb-3" />
          <h1 className="text-xl font-bold tracking-tight">台美股整合資產追蹤系統</h1>
          <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
            {isSetup
              ? '首次啟動引導：建立系統管理員帳號'
              : 'FIFO 帳務引擎 · 融資質押維持率 · 含匯差台幣損益'}
          </p>
        </div>

        {isSetup ? (
          <div className="mb-5 flex items-start gap-2.5 rounded-xl bg-blue-500/10 border border-blue-500/20 p-3 text-xs text-blue-600 dark:text-blue-400">
            <ShieldCheck className="h-4 w-4 shrink-0 mt-0.5" />
            <span>第一位建立的帳號將作為系統管理員，密碼以 bcrypt 加密保存。</span>
          </div>
        ) : allowRegistration ? (
          <div className="grid grid-cols-2 gap-1 rounded-xl bg-slate-100 dark:bg-slate-800/80 p-1 mb-5 text-xs font-semibold">
            <button
              type="button"
              onClick={() => {
                setMode('login')
                setError(null)
              }}
              className={`rounded-lg py-2 transition ${
                effectiveMode === 'login'
                  ? 'bg-white dark:bg-slate-900 text-blue-600 dark:text-blue-400 shadow-sm'
                  : 'text-slate-500 dark:text-slate-400 hover:text-slate-700 dark:hover:text-slate-200'
              }`}
            >
              登入帳號
            </button>
            <button
              type="button"
              onClick={() => {
                setMode('register')
                setError(null)
              }}
              className={`rounded-lg py-2 transition ${
                effectiveMode === 'register'
                  ? 'bg-white dark:bg-slate-900 text-blue-600 dark:text-blue-400 shadow-sm'
                  : 'text-slate-500 dark:text-slate-400 hover:text-slate-700 dark:hover:text-slate-200'
              }`}
            >
              註冊新帳號
            </button>
          </div>
        ) : null}

        {error && (
          <div className="mb-4 rounded-xl border border-red-500/30 bg-red-500/10 px-4 py-2.5 text-sm text-red-600 dark:text-red-400">
            {error}
          </div>
        )}

        <form onSubmit={handleSubmit} className="space-y-4">
          <div>
            <label className="block text-xs font-medium text-slate-500 dark:text-slate-400 mb-1">帳號名稱</label>
            <input
              type="text"
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              placeholder={isRegisterOrSetup ? '請輸入 2~64 字元帳號名稱' : '請輸入帳號名稱'}
              className="w-full rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-3.5 py-2.5 text-sm focus:border-blue-500 focus:outline-none"
              required
              minLength={isRegisterOrSetup ? 2 : 1}
              autoFocus
            />
          </div>
          <div>
            <label className="block text-xs font-medium text-slate-500 dark:text-slate-400 mb-1">密碼</label>
            <input
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder={isRegisterOrSetup ? '請設定至少 6 碼密碼' : '請輸入密碼'}
              className="w-full rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-3.5 py-2.5 text-sm focus:border-blue-500 focus:outline-none"
              required
              minLength={isRegisterOrSetup ? 6 : 4}
            />
          </div>
          {isRegisterOrSetup && (
            <div>
              <label className="block text-xs font-medium text-slate-500 dark:text-slate-400 mb-1">確認密碼</label>
              <input
                type="password"
                value={confirmPw}
                onChange={(e) => setConfirmPw(e.target.value)}
                placeholder="再次輸入密碼"
                className="w-full rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-3.5 py-2.5 text-sm focus:border-blue-500 focus:outline-none"
                required
                minLength={6}
              />
            </div>
          )}

          <button
            type="submit"
            disabled={submitting}
            className="w-full inline-flex items-center justify-center gap-2 rounded-xl bg-blue-600 hover:bg-blue-700 py-2.5 text-sm font-semibold text-white shadow-md shadow-blue-600/20 transition disabled:opacity-50"
          >
            {isRegisterOrSetup ? <UserPlus className="h-4 w-4" /> : <Lock className="h-4 w-4" />}
            {submitting
              ? '處理中...'
              : isSetup
                ? '建立管理員帳號並開始使用'
                : effectiveMode === 'register'
                  ? '註冊並開始追蹤資產'
                  : '登入系統'}
          </button>
        </form>

        <div className="mt-5 pt-4 border-t border-slate-200/80 dark:border-slate-800 space-y-1.5 text-center text-[11px] leading-relaxed text-slate-400 dark:text-slate-500">
          {!isSetup && effectiveMode === 'login' && (
            <p>若忘記密碼，請聯繫網站管理員協助重設。</p>
          )}
          <p>
            本系統僅供個人投資紀錄與試算參考，不構成任何投資建議；市場報價取自公開資料源，實際成交與損益請以券商對帳單為準。
          </p>
        </div>
      </div>
    </div>
  )
}
