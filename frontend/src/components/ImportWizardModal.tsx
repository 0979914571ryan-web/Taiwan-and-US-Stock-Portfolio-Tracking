import React, { useEffect, useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import {
  CheckCircle2,
  ClipboardPaste,
  Download,
  FileCode2,
  FileSpreadsheet,
  FileText,
  Image as ImageIcon,
  Loader2,
  Sparkles,
  Trash2,
  UploadCloud,
  X,
  XCircle,
} from 'lucide-react'
import { api } from '../api/client'
import { useOnboarding } from '../context/OnboardingContext'
import { ModalPortal } from './ModalPortal'
import type { Account, AIConvertedRow, AIParseResponse } from '../types/api'

interface ImportWizardModalProps {
  open: boolean
  accounts?: Account[]
  onClose: () => void
  onImported: () => void
}

const TX_OPTIONS = [
  { value: 'BUY', label: '現股買進' },
  { value: 'SELL', label: '現股賣出' },
  { value: 'MARGIN_BUY', label: '融資買進' },
  { value: 'MARGIN_SELL', label: '融資賣出' },
  { value: 'MARGIN_REPAY', label: '融資現償' },
  { value: 'COLLATERAL_SET', label: '現股抵繳' },
  { value: 'COLLATERAL_RELEASE', label: '解除抵繳' },
  { value: 'PLEDGE_SET', label: '股票質押' },
  { value: 'PLEDGE_RELEASE', label: '股票解質' },
  { value: 'CASH_DIVIDEND', label: '現金股利' },
  { value: 'STOCK_DIVIDEND', label: '股票股利' },
]

function isImageFile(f: File): boolean {
  return f.type.startsWith('image/') || /\.(png|jpe?g|webp|gif|bmp|heic)$/i.test(f.name)
}

function fileBadgeIcon(f: File) {
  if (isImageFile(f)) return <ImageIcon className="h-3.5 w-3.5 text-pink-500" />
  if (/\.pdf$/i.test(f.name)) return <FileText className="h-3.5 w-3.5 text-red-500" />
  if (/\.json|\.html?$/i.test(f.name)) return <FileCode2 className="h-3.5 w-3.5 text-amber-500" />
  return <FileSpreadsheet className="h-3.5 w-3.5 text-emerald-500" />
}

const MAX_IMAGE_DIM = 1600
const COMPRESS_TRIGGER_BYTES = 700 * 1024

/** Downscale large screenshots/photos on the client to speed up upload & AI vision parsing. */
async function compressImageIfNeeded(file: File): Promise<File> {
  if (!file.type.startsWith('image/') || file.type === 'image/gif') return file
  if (file.size <= COMPRESS_TRIGGER_BYTES) return file
  try {
    const imgUrl = URL.createObjectURL(file)
    try {
      const img = await new Promise<HTMLImageElement>((resolve, reject) => {
        const el = new Image()
        el.onload = () => resolve(el)
        el.onerror = reject
        el.src = imgUrl
      })
      const maxSide = Math.max(img.naturalWidth, img.naturalHeight)
      const scale = maxSide > MAX_IMAGE_DIM ? MAX_IMAGE_DIM / maxSide : 1
      const targetW = Math.max(1, Math.round(img.naturalWidth * scale))
      const targetH = Math.max(1, Math.round(img.naturalHeight * scale))
      const canvas = document.createElement('canvas')
      canvas.width = targetW
      canvas.height = targetH
      const ctx = canvas.getContext('2d')
      if (!ctx) return file
      ctx.fillStyle = '#FFFFFF'
      ctx.fillRect(0, 0, targetW, targetH)
      ctx.drawImage(img, 0, 0, targetW, targetH)
      const blob = await new Promise<Blob | null>((resolve) =>
        canvas.toBlob(resolve, 'image/jpeg', 0.85)
      )
      if (!blob || blob.size >= file.size) return file
      const baseName = file.name.replace(/\.[^.]+$/, '') || 'screenshot'
      return new File([blob], `${baseName}.jpg`, { type: 'image/jpeg' })
    } finally {
      URL.revokeObjectURL(imgUrl)
    }
  } catch {
    return file
  }
}

export const ImportWizardModal: React.FC<ImportWizardModalProps> = ({
  open,
  accounts = [],
  onClose,
  onImported,
}) => {
  const [selectedAccountId, setSelectedAccountId] = useState<number | null>(null)
  const { blocked: onboardingBlocked, promptBrokerSetup } = useOnboarding()
  const blockedOpen = open && onboardingBlocked

  // 首次使用：尚未設定券商與手續費前，不可匯入交易
  useEffect(() => {
    if (blockedOpen) {
      onClose()
      promptBrokerSetup()
    }
  }, [blockedOpen]) // eslint-disable-line react-hooks/exhaustive-deps
  const [files, setFiles] = useState<File[]>([])
  const [rawText, setRawText] = useState('')
  const [userHint, setUserHint] = useState('')
  const [showTextBox, setShowTextBox] = useState(false)

  const [result, setResult] = useState<AIParseResponse | null>(null)
  const [rows, setRows] = useState<AIConvertedRow[]>([])
  const [parsing, setParsing] = useState(false)
  const [parseStage, setParseStage] = useState<string>('')
  const [elapsedSec, setElapsedSec] = useState<number>(0)
  const [committing, setCommitting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [importSuccess, setImportSuccess] = useState<{
    transactions: number
    dividends: number
  } | null>(null)

  // Synchronous ref lock to prevent rapid double-clicks before React state flushes
  const commitLockRef = useRef(false)
  const autoCloseTimerRef = useRef<number | null>(null)
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose

  const clearAutoCloseTimer = () => {
    if (autoCloseTimerRef.current !== null) {
      window.clearTimeout(autoCloseTimerRef.current)
      autoCloseTimerRef.current = null
    }
  }

  const resetForNextImport = () => {
    clearAutoCloseTimer()
    commitLockRef.current = false
    setFiles([])
    setRawText('')
    setResult(null)
    setRows([])
    setError(null)
    setImportSuccess(null)
  }

  // Reset modal state whenever it opens cleanly, and clean up timers on close/unmount
  useEffect(() => {
    if (open) {
      resetForNextImport()
      if (accounts.length > 0 && (selectedAccountId === null || !accounts.some((a) => a.id === selectedAccountId))) {
        setSelectedAccountId(accounts[0].id)
      }
    } else {
      clearAutoCloseTimer()
    }
    return () => clearAutoCloseTimer()
  }, [open, accounts])

  // Auto-close modal 3s after showing the import success animation
  useEffect(() => {
    if (!open || !importSuccess) return
    clearAutoCloseTimer()
    autoCloseTimerRef.current = window.setTimeout(() => {
      onCloseRef.current()
    }, 3000)
    return () => clearAutoCloseTimer()
  }, [open, importSuccess])

  const { data: appSettings } = useQuery({
    queryKey: ['app-settings'],
    queryFn: () => api.getSettings(),
    enabled: open,
  })

  // Global clipboard paste handler while modal is open (supports Ctrl+V screenshots directly!)
  useEffect(() => {
    if (!open || importSuccess) return
    const handlePaste = (e: ClipboardEvent) => {
      const items = e.clipboardData?.items
      if (!items) return
      const pastedImages: File[] = []
      for (let i = 0; i < items.length; i++) {
        const item = items[i]
        if (item.kind === 'file' && item.type.startsWith('image/')) {
          const blob = item.getAsFile()
          if (blob) {
            const ext = item.type.split('/')[1] || 'png'
            const named = new File([blob], `clipboard_${Date.now()}_${i + 1}.${ext}`, { type: item.type })
            pastedImages.push(named)
          }
        }
      }
      if (pastedImages.length > 0) {
        setFiles((prev) => [...prev, ...pastedImages])
        setError(null)
      }
    }
    window.addEventListener('paste', handlePaste)
    return () => window.removeEventListener('paste', handlePaste)
  }, [open, importSuccess])

  // Live elapsed timer while AI parsing runs so user clearly sees progress
  useEffect(() => {
    if (!parsing) {
      setElapsedSec(0)
      return
    }
    const startedAt = Date.now()
    const timer = window.setInterval(() => {
      setElapsedSec(Math.floor((Date.now() - startedAt) / 1000))
    }, 1000)
    return () => window.clearInterval(timer)
  }, [parsing])

  if (!open || blockedOpen) return null

  const addFiles = (incoming: FileList | File[]) => {
    const arr = Array.from(incoming)
    if (arr.length === 0) return
    setFiles((prev) => [...prev, ...arr])
    setError(null)
  }

  const removeFile = (idx: number) => {
    setFiles((prev) => prev.filter((_, i) => i !== idx))
  }

  const runParse = async () => {
    if (files.length === 0 && !rawText.trim()) {
      setError('請先上傳至少一個檔案（表格、PDF 或截圖），或貼上文字內容')
      return
    }
    setError(null)
    setImportSuccess(null)
    setResult(null)
    setRows([])
    setParsing(true)
    try {
      let preparedFiles = files
      if (files.some((f) => f.type.startsWith('image/') && f.size > COMPRESS_TRIGGER_BYTES)) {
        setParseStage('正在最佳化圖片大小以加速辨識...')
        preparedFiles = await Promise.all(files.map(compressImageIfNeeded))
      }
      setParseStage('正在上傳並由 AI 引擎辨識解析中...')
      const effectiveAccountId = selectedAccountId ?? accounts[0]?.id ?? null
      const res = await api.aiParseTable({
        files: preparedFiles,
        rawText: rawText.trim() || undefined,
        userHint: userHint.trim() || undefined,
        useAi: true,
        accountId: effectiveAccountId,
      })
      const targetAcct = accounts.find((a) => a.id === effectiveAccountId) ?? accounts[0] ?? null
      const normalizedRows = res.rows.map((r) => {
        if (!targetAcct || !['BUY', 'SELL', 'MARGIN_BUY', 'MARGIN_SELL'].includes(r.tx_type)) {
          return r
        }
        const est = estimateRowFeeTax(r, targetAcct)
        const nextFee = r.fee === null || r.fee === undefined || (r.fee <= 0 && est.fee > 0) ? est.fee : r.fee
        const nextTax =
          r.tax === null ||
          r.tax === undefined ||
          ((r.market || 'TW').toUpperCase() === 'TW' &&
            (r.tx_type === 'SELL' || r.tx_type === 'MARGIN_SELL') &&
            r.tax <= 0 &&
            est.tax > 0)
            ? est.tax
            : r.tax
        return { ...r, fee: nextFee, tax: nextTax }
      })
      setResult(res)
      setRows(normalizedRows)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'AI 解析失敗，請稍後重試')
    } finally {
      setParsing(false)
      setParseStage('')
    }
  }

  const activeAccount = accounts.find((a) => a.id === selectedAccountId) ?? accounts[0] ?? null

  const estimateRowFeeTax = (row: AIConvertedRow, acct: Account | null): { fee: number; tax: number } => {
    if (!acct || !['BUY', 'SELL', 'MARGIN_BUY', 'MARGIN_SELL'].includes(row.tx_type)) {
      return { fee: 0, tax: 0 }
    }
    const notional = Math.max(0, (row.quantity || 0) * (row.price || 0))
    if (notional <= 0) return { fee: 0, tax: 0 }
    if ((row.market || 'TW').toUpperCase() === 'TW') {
      const rawFee = notional * acct.tw_fee_rate * acct.tw_fee_discount
      const minFee = row.quantity > 0 && row.quantity < 1000 ? acct.tw_odd_lot_min_fee : acct.tw_min_fee
      const fee = Math.max(minFee, Math.floor(rawFee + 1e-9))
      const tax =
        row.tx_type === 'SELL' || row.tx_type === 'MARGIN_SELL'
          ? Math.floor(notional * (row.is_etf ? 0.001 : 0.003) + 1e-9)
          : 0
      return { fee, tax }
    }
    if (acct.us_fee_free) return { fee: 0, tax: 0 }
    const fee = Math.round(Math.max(acct.us_min_fee, notional * acct.us_fee_rate) * 100) / 100
    return { fee, tax: 0 }
  }

  const updateRow = (idx: number, patch: Partial<AIConvertedRow>) => {
    setRows((prev) =>
      prev.map((r, i) => {
        if (i !== idx) return r
        const next: AIConvertedRow = { ...r, ...patch, errors: [] }
        if ('symbol' in patch && !('is_etf' in patch)) {
          const sym = (next.symbol || '').trim().toUpperCase().replace(/\.TWO?$/, '')
          if ((next.market || 'TW').toUpperCase() === 'TW') {
            next.is_etf = /^00\d{2,4}[A-Z]?$/.test(sym)
          }
        }
        const recalcTriggered =
          ('tx_type' in patch ||
            'quantity' in patch ||
            'price' in patch ||
            'market' in patch ||
            'is_etf' in patch ||
            'symbol' in patch) &&
          !('fee' in patch) &&
          !('tax' in patch)
        if (recalcTriggered && activeAccount) {
          const est = estimateRowFeeTax(next, activeAccount)
          next.fee = est.fee
          next.tax = est.tax
        }
        return next
      })
    )
  }

  const removeRow = (idx: number) => {
    setRows((prev) => prev.filter((_, i) => i !== idx))
  }

  const downloadConvertedCsv = () => {
    if (!result?.standard_csv) return
    const blob = new Blob(['\uFEFF' + result.standard_csv], { type: 'text/csv;charset=utf-8;' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = 'converted_portfolio_standard.csv'
    document.body.appendChild(a)
    a.click()
    a.remove()
    URL.revokeObjectURL(url)
  }

  const handleCommit = async () => {
    if (commitLockRef.current || committing || rows.length === 0 || importSuccess !== null) return
    commitLockRef.current = true
    setCommitting(true)
    setError(null)
    try {
      const res = await api.aiCommitRows(rows, selectedAccountId)
      // Immediately clear parsed rows and transition to animated success screen so rows can never be re-submitted
      setRows([])
      setResult(null)
      setFiles([])
      setRawText('')
      setImportSuccess({
        transactions: res.imported_transactions,
        dividends: res.imported_dividends,
      })
      onImported()
    } catch (err) {
      commitLockRef.current = false
      setError(err instanceof Error ? err.message : '批次匯入失敗')
    } finally {
      setCommitting(false)
    }
  }

  const hasErrors = rows.some((r) => r.errors && r.errors.length > 0)

  const handleSafeClose = () => {
    if (committing) return
    clearAutoCloseTimer()
    onClose()
  }

  return (
    <ModalPortal>
      <div
        className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm p-3 sm:p-4"
        onMouseDown={(e) => {
          if (e.target === e.currentTarget) handleSafeClose()
        }}
      >
        <div className="w-full max-w-5xl rounded-2xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#131C31] shadow-2xl max-h-[90dvh] flex flex-col overflow-hidden">
        {/* Header */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 dark:border-slate-800 px-5 py-4">
          <div className="flex items-center gap-2.5">
            <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-gradient-to-br from-blue-600 to-purple-600 text-white">
              <Sparkles className="h-4 w-4" />
            </div>
            <div>
              <h2 className="text-base font-bold">AI 多格式匯入與轉換</h2>
              <p className="text-[11px] text-slate-500 dark:text-slate-400">
                支援一次上傳多種資料：多工作表 Excel、CSV/TSV、券商 HTML、PDF 對帳單、APP 截圖、JSON 與剪貼簿 Ctrl+V 貼圖／貼字
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() =>
                api.downloadTemplate('csv').catch((err) => {
                  setError(err instanceof Error ? err.message : '下載範本失敗')
                })
              }
              className="hidden sm:inline-flex items-center gap-1 rounded-lg border border-slate-300 dark:border-slate-700 px-2.5 py-1 text-[11px] hover:bg-slate-50 dark:hover:bg-slate-800"
            >
              <Download className="h-3 w-3" /> 標準範本
            </button>
            <button
              onClick={handleSafeClose}
              disabled={committing}
              className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-40"
            >
              <X className="h-5 w-5" />
            </button>
          </div>
        </div>

        <div className="p-5 space-y-4 overflow-y-auto flex-1">
          {importSuccess ? (
            /* Animated Import Success View */
            <div className="flex flex-col items-center justify-center py-10 px-4 text-center">
              <div className="relative flex h-24 w-24 items-center justify-center animate-import-pop">
                {/* Expanding emerald halo ripple */}
                <span className="absolute inset-0 rounded-full bg-emerald-500/25 animate-import-ripple pointer-events-none" />
                <div className="relative flex h-24 w-24 items-center justify-center rounded-full bg-emerald-500/10 dark:bg-emerald-500/15 shadow-lg shadow-emerald-500/15">
                  <svg className="h-24 w-24" viewBox="0 0 96 96" fill="none" aria-hidden="true">
                    <circle
                      cx="48"
                      cy="48"
                      r="40"
                      stroke="currentColor"
                      strokeWidth="4.5"
                      strokeLinecap="round"
                      transform="rotate(-90 48 48)"
                      className="text-emerald-500 animate-import-ring"
                    />
                    <path
                      d="M31 49.5L43 61.5L66 36.5"
                      stroke="currentColor"
                      strokeWidth="5.5"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      className="text-emerald-500 animate-import-check"
                    />
                  </svg>
                </div>
              </div>

              <h3 className="mt-6 text-2xl font-bold tracking-tight text-slate-900 dark:text-white animate-import-fade-up">
                匯入成功！
              </h3>
              <p className="mt-2 text-sm text-slate-500 dark:text-slate-400 animate-import-fade-up">
                資料已寫入帳戶並自動重算持倉成本、股利與歷史淨值曲線
              </p>

              <div className="mt-5 flex flex-wrap items-center justify-center gap-3 animate-import-fade-up-delay">
                <div className="rounded-xl border border-emerald-500/25 bg-emerald-500/10 px-4 py-2.5 text-center min-w-[130px]">
                  <div className="text-[11px] font-medium text-emerald-600 dark:text-emerald-400">寫入交易筆數</div>
                  <div className="mt-0.5 text-xl font-bold tabular-nums text-emerald-600 dark:text-emerald-400">
                    {importSuccess.transactions} 筆
                  </div>
                </div>
                {importSuccess.dividends > 0 && (
                  <div className="rounded-xl border border-blue-500/25 bg-blue-500/10 px-4 py-2.5 text-center min-w-[130px]">
                    <div className="text-[11px] font-medium text-blue-600 dark:text-blue-400">寫入股利筆數</div>
                    <div className="mt-0.5 text-xl font-bold tabular-nums text-blue-600 dark:text-blue-400">
                      {importSuccess.dividends} 筆
                    </div>
                  </div>
                )}
              </div>

              {/* Smooth auto-close progress bar */}
              <div className="mt-7 w-full max-w-xs space-y-1.5 animate-import-fade-up-delay">
                <div className="h-1.5 w-full overflow-hidden rounded-full bg-slate-200 dark:bg-slate-800">
                  <div className="h-full w-full rounded-full bg-gradient-to-r from-emerald-500 to-teal-400 animate-import-progress" />
                </div>
                <p className="text-[11px] text-slate-400">視窗將於 3 秒後自動關閉，或點擊下方按鈕繼續操作</p>
              </div>
            </div>
          ) : (
            <>
              {/* Server-Managed AI Engine Status Strip (no user API key needed) */}
              <div className="rounded-xl border border-purple-500/20 bg-purple-500/5 px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs">
                <div className="flex items-center gap-2">
                  <Sparkles className="h-3.5 w-3.5 text-purple-500 shrink-0" />
                  {appSettings?.ai_api_key_configured ? (
                    <span>
                      由系統後台提供 AI 辨識服務：
                      <strong className="text-purple-500 ml-1">{appSettings.ai_model}</strong>
                    </span>
                  ) : (
                    <span className="text-slate-500 dark:text-slate-400">
                      目前使用內建智慧轉換規則（待後台完成 AI 服務設定後自動升級 AI 辨識）
                    </span>
                  )}
                </div>
                <span className="text-[11px] text-slate-400">使用者免設定 API Key</span>
              </div>

          {/* Multi-file Dropzone */}
          <label
            onDragOver={(e) => e.preventDefault()}
            onDrop={(e) => {
              e.preventDefault()
              if (e.dataTransfer.files?.length) addFiles(e.dataTransfer.files)
            }}
            className="flex flex-col items-center justify-center rounded-2xl border-2 border-dashed border-slate-300 dark:border-slate-700 hover:border-purple-500 bg-slate-50/50 dark:bg-slate-900/40 p-6 cursor-pointer transition"
          >
            <UploadCloud className="h-9 w-9 text-purple-500 mb-2" />
            <div className="text-sm font-semibold text-center">
              拖曳多個檔案至此、點擊選擇，或直接按 <kbd className="rounded bg-slate-200 dark:bg-slate-800 px-1.5 py-0.5 text-xs">Ctrl+V</kbd> 貼上券商截圖
            </div>
            <div className="mt-2 flex flex-wrap justify-center gap-1.5 text-[11px] text-slate-500 dark:text-slate-400">
              {['Excel 多分頁 (.xlsx/.xls)', 'CSV / TSV / TXT', '券商 HTML 報表', 'PDF 對帳單', 'App 截圖 (PNG/JPG)', 'JSON'].map(
                (tag) => (
                  <span key={tag} className="rounded-full bg-slate-200/70 dark:bg-slate-800 px-2.5 py-0.5">
                    {tag}
                  </span>
                )
              )}
            </div>
            <input
              type="file"
              multiple
              accept=".csv,.xlsx,.xls,.tsv,.txt,.html,.htm,.json,.pdf,image/*"
              className="hidden"
              onChange={(e) => {
                if (e.target.files?.length) addFiles(e.target.files)
                e.target.value = ''
              }}
            />
          </label>

          {/* Uploaded / Pasted Files List */}
          {files.length > 0 && (
            <div className="flex flex-wrap gap-2">
              {files.map((f, idx) => (
                <div
                  key={`${f.name}-${idx}`}
                  className="inline-flex items-center gap-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-1.5 text-xs"
                >
                  {fileBadgeIcon(f)}
                  <span className="max-w-[180px] truncate font-medium">{f.name}</span>
                  <span className="text-[10px] text-slate-400">{(f.size / 1024).toFixed(0)} KB</span>
                  <button
                    type="button"
                    onClick={() => removeFile(idx)}
                    className="text-slate-400 hover:text-red-500"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
              ))}
            </div>
          )}

          {/* Optional Paste Text & User Hint Row */}
          <div className="space-y-2.5">
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => setShowTextBox((v) => !v)}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 dark:border-slate-700 px-3 py-1.5 text-xs font-medium hover:bg-slate-50 dark:hover:bg-slate-800"
              >
                <ClipboardPaste className="h-3.5 w-3.5 text-blue-500" />
                {showTextBox ? '收合貼上文字區' : '貼上表格 / 交易文字（Excel、網頁、Line 筆記）'}
              </button>

              {accounts.length > 0 && (
                <select
                  value={selectedAccountId ?? accounts[0]?.id ?? ''}
                  onChange={(e) => {
                    const nextId = Number(e.target.value)
                    setSelectedAccountId(nextId)
                    const nextAcct = accounts.find((a) => a.id === nextId) ?? null
                    if (nextAcct) {
                      setRows((prev) =>
                        prev.map((r) => {
                          if (!['BUY', 'SELL', 'MARGIN_BUY', 'MARGIN_SELL'].includes(r.tx_type)) return r
                          const est = estimateRowFeeTax(r, nextAcct)
                          return { ...r, fee: est.fee, tax: est.tax }
                        })
                      )
                    }
                  }}
                  className="rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 py-1.5 text-xs"
                  title="匯入所採用的券商費率與帳戶"
                >
                  {accounts.map((a) => (
                    <option key={a.id} value={a.id}>
                      券商：{a.name}
                    </option>
                  ))}
                </select>
              )}

              <input
                type="text"
                value={userHint}
                onChange={(e) => setUserHint(e.target.value)}
                placeholder="選填提示給 AI（例如：全部都是融資、金額皆為台幣...）"
                className="w-full sm:w-auto sm:flex-1 sm:min-w-[200px] rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-1.5 text-xs"
              />

              <button
                type="button"
                disabled={(files.length === 0 && !rawText.trim()) || parsing}
                onClick={runParse}
                className="inline-flex items-center gap-1.5 rounded-xl bg-gradient-to-r from-blue-600 to-purple-600 hover:opacity-95 px-4 py-2 text-xs font-semibold text-white shadow-sm disabled:opacity-50"
              >
                <Sparkles className={`h-3.5 w-3.5 ${parsing ? 'animate-spin' : ''}`} />
                {parsing ? `AI 解析中 (${elapsedSec}s)...` : '開始 AI 辨識轉換'}
              </button>
            </div>

            {parsing && (
              <div className="flex items-center gap-2.5 rounded-xl border border-purple-500/25 bg-purple-500/5 px-3.5 py-2.5 text-xs text-purple-600 dark:text-purple-300">
                <Loader2 className="h-4 w-4 animate-spin shrink-0" />
                <span>
                  {parseStage || 'AI 引擎解析中...'}（已耗時 {elapsedSec} 秒
                  {elapsedSec >= 15 ? '，圖片或多筆對帳單通常需 15～45 秒，請稍候' : ''}）
                </span>
              </div>
            )}

            {showTextBox && (
              <textarea
                rows={4}
                value={rawText}
                onChange={(e) => setRawText(e.target.value)}
                placeholder={`支援貼上任意表格（Tab / 逗號 / Markdown）、JSON、HTML，甚至自然語言文字，例如：\n114/03/15 買進 2330 台積電 2張 1050元\n2025/04/01 Buy NVDA 20 shares @ $120 FX 32.5`}
                className="w-full rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 p-3 text-xs font-mono focus:border-purple-500 focus:outline-none"
              />
            )}
          </div>

          {error && (
            <div className="rounded-xl border border-red-500/35 bg-red-500/10 p-3.5 text-xs sm:text-sm text-red-600 dark:text-red-400 space-y-2">
              <div className="flex items-start justify-between gap-2">
                <div className="flex items-start gap-2">
                  <XCircle className="h-4 w-4 shrink-0 mt-0.5" />
                  <div className="space-y-1">
                    <div className="font-semibold">AI 匯入解析失敗</div>
                    <div className="leading-relaxed">{error}</div>
                  </div>
                </div>
                {!parsing && (files.length > 0 || rawText.trim()) && (
                  <button
                    type="button"
                    onClick={runParse}
                    className="shrink-0 rounded-lg border border-red-500/40 bg-white/70 dark:bg-slate-900/60 px-2.5 py-1 text-xs font-semibold hover:bg-red-500/10 transition"
                  >
                    重試
                  </button>
                )}
              </div>
            </div>
          )}

          {/* Converted Result & Editable Preview Table */}
          {result && (
            <div className="space-y-3">
              <div className="rounded-xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700/80 p-3 space-y-1.5 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <span
                      className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 font-semibold ${
                        result.engine_used !== 'smart_rules'
                          ? 'bg-purple-500/15 text-purple-500'
                          : 'bg-blue-500/15 text-blue-500'
                      }`}
                    >
                      <Sparkles className="h-3 w-3" />
                      {result.engine_used !== 'smart_rules' ? `AI 引擎 (${result.engine_used})` : '內建智慧轉換規則'}
                    </span>
                    <span className="text-slate-600 dark:text-slate-300">{result.summary}</span>
                  </div>
                  <span className="font-semibold text-emerald-600 dark:text-emerald-400">
                    共轉換 {rows.length} 筆
                  </span>
                </div>
                {result.detected_sources.length > 0 && (
                  <div className="flex flex-wrap gap-1.5 text-[11px] text-slate-500">
                    <span>已讀取來源：</span>
                    {result.detected_sources.map((src, i) => (
                      <span key={i} className="rounded bg-slate-200/80 dark:bg-slate-700 px-1.5 py-0.5">
                        {src}
                      </span>
                    ))}
                  </div>
                )}
              </div>

              {result.warnings.length > 0 && (
                <div
                  className={`rounded-xl border px-3.5 py-2.5 text-xs space-y-1 ${
                    rows.length === 0
                      ? 'bg-red-500/10 border-red-500/30 text-red-600 dark:text-red-400'
                      : 'bg-amber-500/10 border-amber-500/20 text-amber-600 dark:text-amber-400'
                  }`}
                >
                  <div className="font-semibold">
                    {rows.length === 0 ? '解析未產生任何交易紀錄，原因如下：' : '解析提醒：'}
                  </div>
                  <ul className="list-disc pl-4 space-y-0.5 leading-relaxed">
                    {result.warnings.map((w, i) => (
                      <li key={i}>{w}</li>
                    ))}
                  </ul>
                </div>
              )}

              {rows.length > 0 && (
                <div className="overflow-x-auto rounded-xl border border-slate-200 dark:border-slate-700 max-h-72">
                  <table className="w-full text-xs">
                    <thead className="bg-slate-100 dark:bg-slate-800/90 sticky top-0 text-left">
                      <tr>
                        <th className="px-2.5 py-2">日期</th>
                        <th className="px-2.5 py-2">類型</th>
                        <th className="px-2.5 py-2">代號</th>
                        <th className="px-2.5 py-2">名稱</th>
                        <th className="px-2.5 py-2">市場</th>
                        <th className="px-2.5 py-2 text-right">股數</th>
                        <th className="px-2.5 py-2 text-right">單價/金額</th>
                        <th className="px-2.5 py-2 text-right">手續費</th>
                        <th className="px-2.5 py-2 text-right">證交稅</th>
                        <th className="px-2.5 py-2">狀態</th>
                        <th className="px-2 py-2" />
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-200 dark:divide-slate-800">
                      {rows.map((r, idx) => (
                        <tr key={idx} className={r.errors.length > 0 ? 'bg-red-500/5' : ''}>
                          <td className="px-2 py-1.5">
                            <input
                              type="text"
                              value={r.trade_date}
                              onChange={(e) => updateRow(idx, { trade_date: e.target.value })}
                              className="w-24 rounded border border-slate-300 dark:border-slate-700 bg-transparent px-1.5 py-0.5 tabular-nums"
                            />
                          </td>
                          <td className="px-2 py-1.5">
                            <select
                              value={r.tx_type}
                              onChange={(e) => updateRow(idx, { tx_type: e.target.value })}
                              className={`rounded border px-1.5 py-0.5 font-semibold ${
                                r.tx_type.includes('SELL')
                                  ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400'
                                  : r.tx_type.includes('BUY')
                                    ? 'border-red-500/40 bg-red-500/10 text-red-600 dark:text-red-400'
                                    : 'border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900'
                              }`}
                            >
                              {TX_OPTIONS.map((o) => (
                                <option key={o.value} value={o.value} className="bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100">
                                  {o.label}
                                </option>
                              ))}
                            </select>
                          </td>
                          <td className="px-2 py-1.5">
                            <input
                              type="text"
                              value={r.symbol}
                              onChange={(e) => updateRow(idx, { symbol: e.target.value.toUpperCase() })}
                              className="w-16 rounded border border-slate-300 dark:border-slate-700 bg-transparent px-1.5 py-0.5 font-semibold uppercase"
                            />
                          </td>
                          <td className="px-2 py-1.5">
                            <input
                              type="text"
                              value={r.name}
                              onChange={(e) => updateRow(idx, { name: e.target.value })}
                              className="w-20 rounded border border-slate-300 dark:border-slate-700 bg-transparent px-1.5 py-0.5"
                            />
                          </td>
                          <td className="px-2 py-1.5">
                            <select
                              value={r.market}
                              onChange={(e) => {
                                const m = e.target.value as 'TW' | 'US'
                                updateRow(idx, {
                                  market: m,
                                  currency: m === 'US' ? 'USD' : 'TWD',
                                  fx_rate: m === 'US' ? (r.fx_rate > 1 ? r.fx_rate : 32.2) : 1.0,
                                })
                              }}
                              className="rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-1 py-0.5"
                            >
                              <option value="TW">TW</option>
                              <option value="US">US</option>
                            </select>
                          </td>
                          <td className="px-2 py-1.5 text-right">
                            <input
                              type="number"
                              step="any"
                              value={r.quantity}
                              onChange={(e) => updateRow(idx, { quantity: parseFloat(e.target.value) || 0 })}
                              className="w-20 rounded border border-slate-300 dark:border-slate-700 bg-transparent px-1.5 py-0.5 text-right tabular-nums"
                            />
                          </td>
                          <td className="px-2 py-1.5 text-right">
                            <input
                              type="number"
                              step="any"
                              value={r.price}
                              onChange={(e) => updateRow(idx, { price: parseFloat(e.target.value) || 0 })}
                              className="w-20 rounded border border-slate-300 dark:border-slate-700 bg-transparent px-1.5 py-0.5 text-right tabular-nums"
                            />
                          </td>
                          <td className="px-2 py-1.5 text-right">
                            <input
                              type="number"
                              step="any"
                              value={r.fee ?? ''}
                              placeholder="自動"
                              onChange={(e) =>
                                updateRow(idx, {
                                  fee: e.target.value === '' ? null : parseFloat(e.target.value) || 0,
                                })
                              }
                              className="w-16 rounded border border-slate-300 dark:border-slate-700 bg-transparent px-1.5 py-0.5 text-right tabular-nums"
                            />
                          </td>
                          <td className="px-2 py-1.5 text-right">
                            <input
                              type="number"
                              step="any"
                              value={r.tax ?? ''}
                              placeholder="自動"
                              onChange={(e) =>
                                updateRow(idx, {
                                  tax: e.target.value === '' ? null : parseFloat(e.target.value) || 0,
                                })
                              }
                              className="w-16 rounded border border-slate-300 dark:border-slate-700 bg-transparent px-1.5 py-0.5 text-right tabular-nums"
                            />
                          </td>
                          <td className="px-2 py-1.5">
                            {r.errors.length === 0 ? (
                              <span className="inline-flex items-center gap-1 text-emerald-500">
                                <CheckCircle2 className="h-3.5 w-3.5" /> 正常
                              </span>
                            ) : (
                              <span className="inline-flex items-center gap-1 text-red-500">
                                <XCircle className="h-3.5 w-3.5 shrink-0" /> {r.errors.join('；')}
                              </span>
                            )}
                          </td>
                          <td className="px-2 py-1.5">
                            <button
                              type="button"
                              onClick={() => removeRow(idx)}
                              className="text-slate-400 hover:text-red-500 p-0.5"
                              title="移除此列"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )}
            </>
          )}
        </div>

        {/* Footer */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-200 dark:border-slate-800 px-5 py-4">
          {importSuccess ? (
            <>
              <div className="text-xs text-emerald-600 dark:text-emerald-400 inline-flex items-center gap-1.5 font-medium">
                <CheckCircle2 className="h-4 w-4" />
                已完成批次匯入
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={resetForNextImport}
                  className="rounded-xl border border-slate-300 dark:border-slate-700 px-4 py-2 text-sm font-medium hover:bg-slate-50 dark:hover:bg-slate-800"
                >
                  繼續匯入其他檔案
                </button>
                <button
                  type="button"
                  onClick={handleSafeClose}
                  className="rounded-xl bg-emerald-600 hover:bg-emerald-700 px-5 py-2 text-sm font-semibold text-white"
                >
                  完成並查看
                </button>
              </div>
            </>
          ) : (
            <>
              <div>
                {result && rows.length > 0 && (
                  <button
                    type="button"
                    onClick={downloadConvertedCsv}
                    disabled={committing}
                    className="inline-flex items-center gap-1.5 rounded-xl border border-slate-300 dark:border-slate-700 px-3.5 py-2 text-xs font-medium hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-50"
                  >
                    <Download className="h-3.5 w-3.5" />
                    下載轉換後標準 CSV
                  </button>
                )}
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={handleSafeClose}
                  disabled={committing}
                  className="rounded-xl border border-slate-300 dark:border-slate-700 px-4 py-2 text-sm font-medium hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-50"
                >
                  關閉
                </button>
                <button
                  type="button"
                  disabled={rows.length === 0 || hasErrors || committing}
                  onClick={handleCommit}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-blue-600 hover:bg-blue-700 px-5 py-2 text-sm font-semibold text-white disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  {committing && <Loader2 className="h-4 w-4 animate-spin" />}
                  {committing ? '寫入並重算中...' : `確認匯入 (${rows.length} 筆)`}
                </button>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
    </ModalPortal>
  )
}
