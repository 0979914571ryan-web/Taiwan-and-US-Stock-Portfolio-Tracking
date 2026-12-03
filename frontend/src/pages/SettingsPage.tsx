import React, { useEffect, useRef, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import {
  AlertTriangle,
  Building2,
  Calculator,
  CheckCircle2,
  Database,
  Download,
  Eye,
  EyeOff,
  FileJson,
  FileSpreadsheet,
  KeyRound,
  Moon,
  Palette,
  Plus,
  RefreshCw,
  Save,
  Shield,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Sun,
  Trash2,
  Upload,
  UserCircle2,
  X,
} from 'lucide-react'
import { api } from '../api/client'
import { useAuth } from '../context/AuthContext'
import { useTheme } from '../context/ThemeContext'
import { usePreferences } from '../context/PreferencesContext'
import { useUnsavedGuard } from '../context/UnsavedGuardContext'
import { useOnboarding } from '../context/OnboardingContext'
import { ModalPortal } from '../components/ModalPortal'
import type { Account, AccountPayload } from '../types/api'
import { refreshAllPortfolioData } from '../utils/refreshAll'

type SettingsTab = 'display' | 'accounting' | 'backup' | 'account'

const TABS: { key: SettingsTab; label: string; icon: React.ComponentType<{ className?: string }> }[] = [
  { key: 'display', label: '顯示與個人偏好', icon: Palette },
  { key: 'accounting', label: '券商與手續費', icon: Calculator },
  { key: 'backup', label: '資料備份與還原', icon: Database },
  { key: 'account', label: '帳號與安全', icon: ShieldCheck },
]

interface BrokerPreset {
  key: string
  category: 'TW' | 'US'
  label: string
  badge: string
  payload: AccountPayload
}

/**
 * 主流券商參考費率範本（法定台股牌告上限 0.1425%，證交稅一般股 0.3% / ETF 0.1%）。
 * 各券商之常態電子單折數、整股／零股低消與複委託網路單費率依公開資訊整理；
 * 新戶專案（如月交易額度內特惠折數）或營業員專案議價可於套用後自行微調。
 */
const BROKER_PRESETS: BrokerPreset[] = [
  // ===== 台股主流券商（含複委託網路單預設） =====
  {
    key: 'cathay',
    category: 'TW',
    label: '國泰證券',
    badge: '台股2.8折 · 整股20/零股1 · 美股0.08%無低消',
    payload: {
      name: '國泰證券',
      account_type: 'TW_BROKER',
      currency: 'TWD',
      note: '台股電子單 2.8 折（整股低消 20 / 零股低消 1 元）；美股個股網路單 0.08% 無低消（ETF 另為均一價 $3）；融資牌告約 6.45%',
      tw_fee_rate: 0.001425,
      tw_fee_discount: 0.28,
      tw_min_fee: 20,
      tw_odd_lot_min_fee: 1,
      tw_tax_rate: 0.003,
      tw_etf_tax_rate: 0.001,
      us_fee_free: false,
      us_fee_rate: 0.0008,
      us_min_fee: 0,
      us_dividend_tax_rate: 0.3,
      default_margin_rate: 0.0645,
      default_pledge_rate: 0.025,
      maintenance_alert_threshold: 150,
    },
  },
  {
    key: 'sinopac',
    category: 'TW',
    label: '永豐金證券（大戶投）',
    badge: '台股2折 · 整股20/零股1 · 美股0.08%無低消',
    payload: {
      name: '永豐金證券',
      account_type: 'TW_BROKER',
      currency: 'TWD',
      note: '大戶投線上開戶台股月交易 100 萬內 2 折（整股 20 / 零股 1 元，次月月退）；美股複委託網路單優惠 0.08% 無低消',
      tw_fee_rate: 0.001425,
      tw_fee_discount: 0.2,
      tw_min_fee: 20,
      tw_odd_lot_min_fee: 1,
      tw_tax_rate: 0.003,
      tw_etf_tax_rate: 0.001,
      us_fee_free: false,
      us_fee_rate: 0.0008,
      us_min_fee: 0,
      us_dividend_tax_rate: 0.3,
      default_margin_rate: 0.0625,
      default_pledge_rate: 0.025,
      maintenance_alert_threshold: 150,
    },
  },
  {
    key: 'fubon',
    category: 'TW',
    label: '富邦證券',
    badge: '台股6折(新戶1.8折) · 整股20/零股1 · 美股0.25%無低消',
    payload: {
      name: '富邦證券',
      account_type: 'TW_BROKER',
      currency: 'TWD',
      note: '台股常態電子單 6 折（新戶 100 萬內可調為 1.8 折；整股 20 / 零股 1 元）；美股網路單免低消（常態約 0.25%，新戶 AI PRO 0.06%）；融資牌告約 6.45%',
      tw_fee_rate: 0.001425,
      tw_fee_discount: 0.6,
      tw_min_fee: 20,
      tw_odd_lot_min_fee: 1,
      tw_tax_rate: 0.003,
      tw_etf_tax_rate: 0.001,
      us_fee_free: false,
      us_fee_rate: 0.0025,
      us_min_fee: 0,
      us_dividend_tax_rate: 0.3,
      default_margin_rate: 0.0645,
      default_pledge_rate: 0.025,
      maintenance_alert_threshold: 150,
    },
  },
  {
    key: 'yuanta',
    category: 'TW',
    label: '元大證券',
    badge: '台股6折 · 整股20/零股1 · 美股0.1%無低消',
    payload: {
      name: '元大證券',
      account_type: 'TW_BROKER',
      currency: 'TWD',
      note: '台股電子單 6 折（整股低消 20 / 盤中零股低消 1 元）；美股電子單 0.1% 無低消（部分筆數依活動規定另計系統服務費）；融資牌告約 6.25%',
      tw_fee_rate: 0.001425,
      tw_fee_discount: 0.6,
      tw_min_fee: 20,
      tw_odd_lot_min_fee: 1,
      tw_tax_rate: 0.003,
      tw_etf_tax_rate: 0.001,
      us_fee_free: false,
      us_fee_rate: 0.001,
      us_min_fee: 0,
      us_dividend_tax_rate: 0.3,
      default_margin_rate: 0.0625,
      default_pledge_rate: 0.025,
      maintenance_alert_threshold: 150,
    },
  },
  {
    key: 'kgi',
    category: 'TW',
    label: '凱基證券',
    badge: '台股6折 · 整股20/零股1 · 美股0.1%無低消',
    payload: {
      name: '凱基證券',
      account_type: 'TW_BROKER',
      currency: 'TWD',
      note: '台股常態電子單 6 折（整股低消 20 元；零股專案／定期定額 1 元，一般零股視專案）；美股網路單活動期間 0.1% 無低消',
      tw_fee_rate: 0.001425,
      tw_fee_discount: 0.6,
      tw_min_fee: 20,
      tw_odd_lot_min_fee: 1,
      tw_tax_rate: 0.003,
      tw_etf_tax_rate: 0.001,
      us_fee_free: false,
      us_fee_rate: 0.001,
      us_min_fee: 0,
      us_dividend_tax_rate: 0.3,
      default_margin_rate: 0.0625,
      default_pledge_rate: 0.025,
      maintenance_alert_threshold: 150,
    },
  },
  {
    key: 'esun',
    category: 'TW',
    label: '玉山證券',
    badge: '台股6折 · 整股20/零股1 · 美股0.08%無低消',
    payload: {
      name: '玉山證券',
      account_type: 'TW_BROKER',
      currency: 'TWD',
      note: '台股常態電子單 6 折（專案可低至 2.8~3.8 折；整股 20 / 零股與 e指存 1 元）；美股網路單 0.08% 無低消',
      tw_fee_rate: 0.001425,
      tw_fee_discount: 0.6,
      tw_min_fee: 20,
      tw_odd_lot_min_fee: 1,
      tw_tax_rate: 0.003,
      tw_etf_tax_rate: 0.001,
      us_fee_free: false,
      us_fee_rate: 0.0008,
      us_min_fee: 0,
      us_dividend_tax_rate: 0.3,
      default_margin_rate: 0.0625,
      default_pledge_rate: 0.025,
      maintenance_alert_threshold: 150,
    },
  },
  {
    key: 'skis',
    category: 'TW',
    label: '新光證券',
    badge: '台股2.8折(新戶1折) · 整股20/零股1 · 美股0.15%',
    payload: {
      name: '新光證券',
      account_type: 'TW_BROKER',
      currency: 'TWD',
      note: '台股電子單常態 2.8 折（新戶首年百萬額度內享 1 折／抵用金，日退；整股低消 20 / 零股優惠 1 元）；美股複委託牌告約 0.15% 低消 $20',
      tw_fee_rate: 0.001425,
      tw_fee_discount: 0.28,
      tw_min_fee: 20,
      tw_odd_lot_min_fee: 1,
      tw_tax_rate: 0.003,
      tw_etf_tax_rate: 0.001,
      us_fee_free: false,
      us_fee_rate: 0.0015,
      us_min_fee: 20,
      us_dividend_tax_rate: 0.3,
      default_margin_rate: 0.0625,
      default_pledge_rate: 0.025,
      maintenance_alert_threshold: 150,
    },
  },
  {
    key: 'pocket',
    category: 'TW',
    label: '口袋證券',
    badge: '台股2.8折 · 整股1/零股1 · 美股0.12%低消$3',
    payload: {
      name: '口袋證券',
      account_type: 'TW_BROKER',
      currency: 'TWD',
      note: '純網路券商，台股電子單 2.8 折、整股／零股低消皆 1 元（日退）；美股牌告 0.12% 低消 $3（新戶活動期間享 0.08% 無低消）',
      tw_fee_rate: 0.001425,
      tw_fee_discount: 0.28,
      tw_min_fee: 1,
      tw_odd_lot_min_fee: 1,
      tw_tax_rate: 0.003,
      tw_etf_tax_rate: 0.001,
      us_fee_free: false,
      us_fee_rate: 0.0012,
      us_min_fee: 3,
      us_dividend_tax_rate: 0.3,
      default_margin_rate: 0.0625,
      default_pledge_rate: 0.025,
      maintenance_alert_threshold: 150,
    },
  },
  {
    key: 'ctbc',
    category: 'TW',
    label: '中信證券',
    badge: '台股6折(可議) · 整股20/零股20 · 美股0.5%',
    payload: {
      name: '中信證券',
      account_type: 'TW_BROKER',
      currency: 'TWD',
      note: '台股官方牌告電子單 6 折（大戶或專案可議至 2.8 折；一般整股／零股低消 20 元，靚亮存定期定額 1 元）；美股牌告 0.5%',
      tw_fee_rate: 0.001425,
      tw_fee_discount: 0.6,
      tw_min_fee: 20,
      tw_odd_lot_min_fee: 20,
      tw_tax_rate: 0.003,
      tw_etf_tax_rate: 0.001,
      us_fee_free: false,
      us_fee_rate: 0.005,
      us_min_fee: 15,
      us_dividend_tax_rate: 0.3,
      default_margin_rate: 0.0625,
      default_pledge_rate: 0.025,
      maintenance_alert_threshold: 150,
    },
  },
  {
    key: 'capital',
    category: 'TW',
    label: '群益證券',
    badge: '台股6.5折(可議) · 整股20/零股1 · 美股0.1%無低消',
    payload: {
      name: '群益證券',
      account_type: 'TW_BROKER',
      currency: 'TWD',
      note: '台股常態電子單 6.5 折（專案／營業員可議至 2.8 折，日退；整股 20 / 零股 1 元）；美股複委託專案約 0.08%~0.1% 無低消',
      tw_fee_rate: 0.001425,
      tw_fee_discount: 0.65,
      tw_min_fee: 20,
      tw_odd_lot_min_fee: 1,
      tw_tax_rate: 0.003,
      tw_etf_tax_rate: 0.001,
      us_fee_free: false,
      us_fee_rate: 0.001,
      us_min_fee: 0,
      us_dividend_tax_rate: 0.3,
      default_margin_rate: 0.0625,
      default_pledge_rate: 0.025,
      maintenance_alert_threshold: 150,
    },
  },
  {
    key: 'mega',
    category: 'TW',
    label: '兆豐證券',
    badge: '台股5折 · 整股1/零股1 · 美股0.4%無低消',
    payload: {
      name: '兆豐證券',
      account_type: 'TW_BROKER',
      currency: 'TWD',
      note: '台股電子單約 5 折、整股／零股低消 1 元（月退）；美股複委託常態 0.4% 活動免低消（另可選「每股GO」每股 $0.1）',
      tw_fee_rate: 0.001425,
      tw_fee_discount: 0.5,
      tw_min_fee: 1,
      tw_odd_lot_min_fee: 1,
      tw_tax_rate: 0.003,
      tw_etf_tax_rate: 0.001,
      us_fee_free: false,
      us_fee_rate: 0.004,
      us_min_fee: 0,
      us_dividend_tax_rate: 0.3,
      default_margin_rate: 0.0625,
      default_pledge_rate: 0.025,
      maintenance_alert_threshold: 150,
    },
  },
  {
    key: 'taishin',
    category: 'TW',
    label: '台新證券（Richart）',
    badge: '台股2.8折 · 整股20/零股1 · 美股0.5%',
    payload: {
      name: '台新證券',
      account_type: 'TW_BROKER',
      currency: 'TWD',
      note: '台股數位帳戶常見 2~3.5 折（預設 2.8 折，月退；整股 20 / 零股 1 元）；美股單筆一般牌告約 0.5%（定期定額另享優惠）',
      tw_fee_rate: 0.001425,
      tw_fee_discount: 0.28,
      tw_min_fee: 20,
      tw_odd_lot_min_fee: 1,
      tw_tax_rate: 0.003,
      tw_etf_tax_rate: 0.001,
      us_fee_free: false,
      us_fee_rate: 0.005,
      us_min_fee: 1,
      us_dividend_tax_rate: 0.3,
      default_margin_rate: 0.0625,
      default_pledge_rate: 0.025,
      maintenance_alert_threshold: 150,
    },
  },
  {
    key: 'president',
    category: 'TW',
    label: '統一證券',
    badge: '台股2.5折 · 整股1/零股1 · 美股0.1%無低消',
    payload: {
      name: '統一證券',
      account_type: 'TW_BROKER',
      currency: 'TWD',
      note: '台股 UMONEY 專案常見 1.68~2.8 折（預設 2.5 折；整股／零股低消 1 元，月退）；美股複委託網路單 0.1% 無低消',
      tw_fee_rate: 0.001425,
      tw_fee_discount: 0.25,
      tw_min_fee: 1,
      tw_odd_lot_min_fee: 1,
      tw_tax_rate: 0.003,
      tw_etf_tax_rate: 0.001,
      us_fee_free: false,
      us_fee_rate: 0.001,
      us_min_fee: 0,
      us_dividend_tax_rate: 0.3,
      default_margin_rate: 0.0625,
      default_pledge_rate: 0.025,
      maintenance_alert_threshold: 150,
    },
  },
  {
    key: 'huanan',
    category: 'TW',
    label: '華南永昌證券',
    badge: '台股6.5折(可議) · 整股1/零股1 · 美股0.15%',
    payload: {
      name: '華南永昌證券',
      account_type: 'TW_BROKER',
      currency: 'TWD',
      note: '台股常態電子單 6.5 折（大戶可議至 2.8 折，月退；整股／零股低消 1 元）；美股複委託依專案調整',
      tw_fee_rate: 0.001425,
      tw_fee_discount: 0.65,
      tw_min_fee: 1,
      tw_odd_lot_min_fee: 1,
      tw_tax_rate: 0.003,
      tw_etf_tax_rate: 0.001,
      us_fee_free: false,
      us_fee_rate: 0.0015,
      us_min_fee: 15,
      us_dividend_tax_rate: 0.3,
      default_margin_rate: 0.0625,
      default_pledge_rate: 0.025,
      maintenance_alert_threshold: 150,
    },
  },
  {
    key: 'masterlink',
    category: 'TW',
    label: '元富證券',
    badge: '台股6.5折(可議) · 整股1/零股1 · 美股0.15%',
    payload: {
      name: '元富證券',
      account_type: 'TW_BROKER',
      currency: 'TWD',
      note: '台股常態電子單 6.5 折（依交易量可議至 2.8 折，月退；整股／零股低消 1 元）；美股複委託依專案調整',
      tw_fee_rate: 0.001425,
      tw_fee_discount: 0.65,
      tw_min_fee: 1,
      tw_odd_lot_min_fee: 1,
      tw_tax_rate: 0.003,
      tw_etf_tax_rate: 0.001,
      us_fee_free: false,
      us_fee_rate: 0.0015,
      us_min_fee: 15,
      us_dividend_tax_rate: 0.3,
      default_margin_rate: 0.0625,
      default_pledge_rate: 0.025,
      maintenance_alert_threshold: 150,
    },
  },
  {
    key: 'firstsec',
    category: 'TW',
    label: '第一金證券',
    badge: '台股6折 · 整股1/零股1 · 美股0.15%',
    payload: {
      name: '第一金證券',
      account_type: 'TW_BROKER',
      currency: 'TWD',
      note: '台股常態電子單 6 折（零股另有專案優惠，整股／零股低消 1 元，月退）；美股複委託依專案調整',
      tw_fee_rate: 0.001425,
      tw_fee_discount: 0.6,
      tw_min_fee: 1,
      tw_odd_lot_min_fee: 1,
      tw_tax_rate: 0.003,
      tw_etf_tax_rate: 0.001,
      us_fee_free: false,
      us_fee_rate: 0.0015,
      us_min_fee: 15,
      us_dividend_tax_rate: 0.3,
      default_margin_rate: 0.0625,
      default_pledge_rate: 0.025,
      maintenance_alert_threshold: 150,
    },
  },

  // ===== 海外美股券商／美股複委託 =====
  {
    key: 'firstrade',
    category: 'US',
    label: 'Firstrade（第一證券）',
    badge: '美股 $0 免手續費 · 無低消',
    payload: {
      name: 'Firstrade',
      account_type: 'US_BROKER',
      currency: 'USD',
      note: '海外美股券商，線上買賣美股／ETF $0 免手續費（賣出僅含極微額美國監管費）',
      tw_fee_rate: 0.001425,
      tw_fee_discount: 0.28,
      tw_min_fee: 20,
      tw_odd_lot_min_fee: 1,
      tw_tax_rate: 0.003,
      tw_etf_tax_rate: 0.001,
      us_fee_free: true,
      us_fee_rate: 0,
      us_min_fee: 0,
      us_dividend_tax_rate: 0.3,
      default_margin_rate: 0.0625,
      default_pledge_rate: 0.025,
      maintenance_alert_threshold: 150,
    },
  },
  {
    key: 'schwab',
    category: 'US',
    label: 'Charles Schwab（嘉信理財）',
    badge: '美股 $0 免手續費 · 無低消',
    payload: {
      name: 'Charles Schwab',
      account_type: 'US_BROKER',
      currency: 'USD',
      note: '海外美股券商（含國際帳戶），線上買賣美股上市股票／ETF $0 免手續費',
      tw_fee_rate: 0.001425,
      tw_fee_discount: 0.28,
      tw_min_fee: 20,
      tw_odd_lot_min_fee: 1,
      tw_tax_rate: 0.003,
      tw_etf_tax_rate: 0.001,
      us_fee_free: true,
      us_fee_rate: 0,
      us_min_fee: 0,
      us_dividend_tax_rate: 0.3,
      default_margin_rate: 0.0625,
      default_pledge_rate: 0.025,
      maintenance_alert_threshold: 150,
    },
  },
  {
    key: 'ibkr',
    category: 'US',
    label: 'Interactive Brokers（IBKR 盈透）',
    badge: '美股低消 $0.35（階梯式）',
    payload: {
      name: 'Interactive Brokers',
      account_type: 'US_BROKER',
      currency: 'USD',
      note: 'IBKR Pro 按股計費：階梯式 $0.0035/股、低消 $0.35；固定式 $0.005/股、低消 $1.00（大股數可於單筆交易手動覆寫實付手續費）',
      tw_fee_rate: 0.001425,
      tw_fee_discount: 0.28,
      tw_min_fee: 20,
      tw_odd_lot_min_fee: 1,
      tw_tax_rate: 0.003,
      tw_etf_tax_rate: 0.001,
      us_fee_free: false,
      us_fee_rate: 0,
      us_min_fee: 0.35,
      us_dividend_tax_rate: 0.3,
      default_margin_rate: 0.0625,
      default_pledge_rate: 0.025,
      maintenance_alert_threshold: 150,
    },
  },
  {
    key: 'sub_broker',
    category: 'US',
    label: '一般美股複委託（自訂範本）',
    badge: '美股 0.10% · 無低消',
    payload: {
      name: '美股複委託',
      account_type: 'TW_SUB_BROKER',
      currency: 'USD',
      note: '台股券商美股複委託通用範本（0.10% 無低消；可依各券商實際費率與低消自行調整）',
      tw_fee_rate: 0.001425,
      tw_fee_discount: 0.28,
      tw_min_fee: 20,
      tw_odd_lot_min_fee: 1,
      tw_tax_rate: 0.003,
      tw_etf_tax_rate: 0.001,
      us_fee_free: false,
      us_fee_rate: 0.001,
      us_min_fee: 0,
      us_dividend_tax_rate: 0.3,
      default_margin_rate: 0.0625,
      default_pledge_rate: 0.025,
      maintenance_alert_threshold: 150,
    },
  },
]

export const SettingsPage: React.FC = () => {
  const { status, actingUser } = useAuth()
  const { theme, setTheme } = useTheme()
  const {
    colorScheme,
    displayCurrency,
    privacyMode,
    saving: prefSaving,
    updatePreferences,
  } = usePreferences()
  const { registerGuard } = useUnsavedGuard()
  const queryClient = useQueryClient()

  const [activeTab, setActiveTab] = useState<SettingsTab>('display')

  // 首次使用導覽：步驟 1 引導至「券商與手續費」並於儲存後進入下一步
  const { blocked: onboardingBlocked, markBrokerDone } = useOnboarding()
  const onboardingTabForcedRef = useRef(false)
  useEffect(() => {
    if (onboardingBlocked && !onboardingTabForcedRef.current) {
      onboardingTabForcedRef.current = true
      setActiveTab('accounting')
    }
  }, [onboardingBlocked])

  const { data: accounts = [], isFetched: accountsFetched } = useQuery({
    queryKey: ['accounts'],
    queryFn: () => api.listAccounts(),
  })

  const [selectedBrokerId, setSelectedBrokerId] = useState<number | 'NEW' | null>(null)
  const [paramsError, setParamsError] = useState<string | null>(null)

  const { data: summary } = useQuery({
    queryKey: ['portfolio-summary'],
    queryFn: () => api.getSummary(false),
    staleTime: 30 * 1000,
  })

  const { data: transactions = [] } = useQuery({
    queryKey: ['transactions', '', ''],
    queryFn: () => api.listTransactions(),
    staleTime: 30 * 1000,
  })

  const { data: dividends = [] } = useQuery({
    queryKey: ['dividends'],
    queryFn: () => api.listDividends(),
    staleTime: 30 * 1000,
  })

  // Broker trading fee and leverage risk form states
  const [brokerName, setBrokerName] = useState('')
  const [brokerAccountType, setBrokerAccountType] = useState<'TW_BROKER' | 'TW_SUB_BROKER' | 'US_BROKER'>('TW_BROKER')
  const [brokerCurrency, setBrokerCurrency] = useState<'TWD' | 'USD'>('TWD')
  const [brokerNote, setBrokerNote] = useState('')
  const [twFeeRate, setTwFeeRate] = useState('0.1425')
  const [twDiscount, setTwDiscount] = useState('0.28')
  const [twMinFee, setTwMinFee] = useState('20')
  const [twOddMinFee, setTwOddMinFee] = useState('1')
  const [usFeeFree, setUsFeeFree] = useState(true)
  const [usFeeRate, setUsFeeRate] = useState('0.15')
  const [usMinFee, setUsMinFee] = useState('15')
  const [usDivTaxRate, setUsDivTaxRate] = useState('30')
  const [marginRate, setMarginRate] = useState('6.25')
  const [pledgeRate, setPledgeRate] = useState('2.50')
  const [alertThreshold, setAlertThreshold] = useState('150')
  const [paramsMsg, setParamsMsg] = useState<string | null>(null)
  const [paramsSaving, setParamsSaving] = useState(false)
  const [applyToExisting, setApplyToExisting] = useState(false)
  const [brokerDeleting, setBrokerDeleting] = useState(false)
  const [deleteBrokerModal, setDeleteBrokerModal] = useState<Account | null>(null)
  const [savedSnapshot, setSavedSnapshot] = useState<string>('')
  const [pendingLeaveAction, setPendingLeaveAction] = useState<(() => void) | null>(null)
  const loadedBrokerIdRef = useRef<number | 'NEW' | null>(null)

  const makeBrokerSnapshot = (vals: {
    brokerName: string
    brokerNote: string
    twFeeRate: string
    twDiscount: string
    twMinFee: string
    twOddMinFee: string
    usFeeFree: boolean
    usFeeRate: string
    usMinFee: string
    usDivTaxRate: string
    marginRate: string
    pledgeRate: string
    alertThreshold: string
  }) => JSON.stringify(vals)

  const currentBrokerSnapshot = makeBrokerSnapshot({
    brokerName,
    brokerNote,
    twFeeRate,
    twDiscount,
    twMinFee,
    twOddMinFee,
    usFeeFree,
    usFeeRate,
    usMinFee,
    usDivTaxRate,
    marginRate,
    pledgeRate,
    alertThreshold,
  })

  const hasUnsavedChanges =
    activeTab === 'accounting' && savedSnapshot !== '' && currentBrokerSnapshot !== savedSnapshot

  // Backup & Restore state
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const [restoreFile, setRestoreFile] = useState<File | null>(null)
  const [replaceExisting, setReplaceExisting] = useState(false)
  const [restoring, setRestoring] = useState(false)
  const [backupMsg, setBackupMsg] = useState<{ ok: boolean; text: string } | null>(null)

  // Danger Zone clear modal
  const [clearModalOpen, setClearModalOpen] = useState(false)
  const [clearConfirmInput, setClearConfirmInput] = useState('')
  const [clearing, setClearing] = useState(false)

  // Password change
  const [curPw, setCurPw] = useState('')
  const [newPw, setNewPw] = useState('')
  const [confirmPw, setConfirmPw] = useState('')
  const [pwSaving, setPwSaving] = useState(false)
  const [pwMsg, setPwMsg] = useState<{ ok: boolean; text: string } | null>(null)

  const populateBrokerForm = (acct: Account) => {
    const nextVals = {
      brokerName: acct.name,
      brokerNote: acct.note || '',
      twFeeRate: (acct.tw_fee_rate * 100).toFixed(4),
      twDiscount: String(acct.tw_fee_discount),
      twMinFee: String(acct.tw_min_fee),
      twOddMinFee: String(acct.tw_odd_lot_min_fee),
      usFeeFree: acct.us_fee_free,
      usFeeRate: (acct.us_fee_rate * 100).toFixed(3),
      usMinFee: String(acct.us_min_fee),
      usDivTaxRate: (acct.us_dividend_tax_rate * 100).toFixed(0),
      marginRate: (acct.default_margin_rate * 100).toFixed(2),
      pledgeRate: (acct.default_pledge_rate * 100).toFixed(2),
      alertThreshold: String(acct.maintenance_alert_threshold),
    }
    setBrokerName(nextVals.brokerName)
    setBrokerNote(nextVals.brokerNote)
    setTwFeeRate(nextVals.twFeeRate)
    setTwDiscount(nextVals.twDiscount)
    setTwMinFee(nextVals.twMinFee)
    setTwOddMinFee(nextVals.twOddMinFee)
    setUsFeeFree(nextVals.usFeeFree)
    setUsFeeRate(nextVals.usFeeRate)
    setUsMinFee(nextVals.usMinFee)
    setUsDivTaxRate(nextVals.usDivTaxRate)
    setMarginRate(nextVals.marginRate)
    setPledgeRate(nextVals.pledgeRate)
    setAlertThreshold(nextVals.alertThreshold)
    setApplyToExisting(false)
    setBrokerAccountType(acct.account_type)
    setBrokerCurrency(acct.currency)
    setSavedSnapshot(makeBrokerSnapshot(nextVals))
    loadedBrokerIdRef.current = acct.id
  }

  const applyPresetToForm = (preset: BrokerPreset, overwriteName = false) => {
    const p = preset.payload
    if (overwriteName || selectedBrokerId === 'NEW' || !brokerName.trim()) {
      setBrokerName(p.name)
    }
    setBrokerAccountType(p.account_type)
    setBrokerCurrency(p.currency)
    setBrokerNote(p.note || '')
    setTwFeeRate((p.tw_fee_rate * 100).toFixed(4))
    setTwDiscount(String(p.tw_fee_discount))
    setTwMinFee(String(p.tw_min_fee))
    setTwOddMinFee(String(p.tw_odd_lot_min_fee))
    setUsFeeFree(p.us_fee_free)
    setUsFeeRate((p.us_fee_rate * 100).toFixed(3))
    setUsMinFee(String(p.us_min_fee))
    setUsDivTaxRate((p.us_dividend_tax_rate * 100).toFixed(0))
    setMarginRate((p.default_margin_rate * 100).toFixed(2))
    setPledgeRate((p.default_pledge_rate * 100).toFixed(2))
    setAlertThreshold(String(p.maintenance_alert_threshold))
    setParamsError(null)
    setParamsMsg(`已套用「${preset.label}」費率預設（${preset.badge}），請點擊「${selectedBrokerId === 'NEW' ? '建立券商' : '儲存參數'}」生效`)
  }

  useEffect(() => {
    if (!accountsFetched) return
    if (accounts.length === 0) {
      if (selectedBrokerId !== 'NEW') {
        doStartNewBroker()
      }
      return
    }
    if (selectedBrokerId === 'NEW') return
    const current = accounts.find((a) => a.id === selectedBrokerId) || accounts[0]
    if (current) {
      if (selectedBrokerId !== current.id) {
        setSelectedBrokerId(current.id)
      }
      if (loadedBrokerIdRef.current !== current.id) {
        populateBrokerForm(current)
      }
    }
  }, [accounts, accountsFetched, selectedBrokerId])

  useEffect(() => {
    if (!paramsMsg) return
    const t = setTimeout(() => setParamsMsg(null), 4000)
    return () => clearTimeout(t)
  }, [paramsMsg])

  // Guard browser tab close / reload when unsaved broker edits exist
  useEffect(() => {
    if (!hasUnsavedChanges) return
    const handleBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault()
      e.returnValue = ''
    }
    window.addEventListener('beforeunload', handleBeforeUnload)
    return () => window.removeEventListener('beforeunload', handleBeforeUnload)
  }, [hasUnsavedChanges])

  // Register global sidebar/nav leave guard when unsaved broker edits exist
  useEffect(() => {
    registerGuard((proceed) => {
      if (!hasUnsavedChanges) {
        proceed()
        return true
      }
      setPendingLeaveAction(() => proceed)
      return false
    })
    return () => registerGuard(null)
  }, [hasUnsavedChanges, registerGuard])

  const guardAction = (proceed: () => void) => {
    if (!hasUnsavedChanges) {
      proceed()
      return
    }
    setPendingLeaveAction(() => proceed)
  }

  const doStartNewBroker = () => {
    setSelectedBrokerId('NEW')
    loadedBrokerIdRef.current = 'NEW'
    setBrokerAccountType('TW_BROKER')
    setBrokerCurrency('TWD')
    setParamsError(null)
    setParamsMsg(null)
    setApplyToExisting(false)
    const nextVals = {
      brokerName: '',
      brokerNote: '',
      twFeeRate: '0.1425',
      twDiscount: '0.28',
      twMinFee: '20',
      twOddMinFee: '1',
      usFeeFree: false,
      usFeeRate: '0.15',
      usMinFee: '15',
      usDivTaxRate: '30',
      marginRate: '6.25',
      pledgeRate: '2.50',
      alertThreshold: '150',
    }
    setBrokerName(nextVals.brokerName)
    setBrokerNote(nextVals.brokerNote)
    setTwFeeRate(nextVals.twFeeRate)
    setTwDiscount(nextVals.twDiscount)
    setTwMinFee(nextVals.twMinFee)
    setTwOddMinFee(nextVals.twOddMinFee)
    setUsFeeFree(nextVals.usFeeFree)
    setUsFeeRate(nextVals.usFeeRate)
    setUsMinFee(nextVals.usMinFee)
    setUsDivTaxRate(nextVals.usDivTaxRate)
    setMarginRate(nextVals.marginRate)
    setPledgeRate(nextVals.pledgeRate)
    setAlertThreshold(nextVals.alertThreshold)
    setSavedSnapshot(makeBrokerSnapshot(nextVals))
  }

  const saveBrokerParams = async (): Promise<boolean> => {
    setParamsMsg(null)
    setParamsError(null)
    const trimmedName = brokerName.trim()
    if (!trimmedName) {
      setParamsError('請輸入券商名稱')
      return false
    }
    const existingAcct =
      typeof selectedBrokerId === 'number' ? accounts.find((a) => a.id === selectedBrokerId) : undefined
    const payload: AccountPayload = {
      name: trimmedName,
      account_type: existingAcct?.account_type ?? brokerAccountType,
      currency: existingAcct?.currency ?? brokerCurrency,
      note: brokerNote.trim() || null,
      tw_fee_rate: (parseFloat(twFeeRate) || 0) / 100,
      tw_fee_discount: parseFloat(twDiscount) || 0,
      tw_min_fee: parseFloat(twMinFee) || 0,
      tw_odd_lot_min_fee: parseFloat(twOddMinFee) || 0,
      tw_tax_rate: 0.003,
      tw_etf_tax_rate: 0.001,
      us_fee_free: usFeeFree,
      us_fee_rate: usFeeFree ? 0 : (parseFloat(usFeeRate) || 0) / 100,
      us_min_fee: usFeeFree ? 0 : parseFloat(usMinFee) || 0,
      us_dividend_tax_rate: (parseFloat(usDivTaxRate) || 0) / 100,
      default_margin_rate: (parseFloat(marginRate) || 0) / 100,
      default_pledge_rate: (parseFloat(pledgeRate) || 0) / 100,
      maintenance_alert_threshold: parseFloat(alertThreshold) || 150,
      apply_to_existing: applyToExisting,
    }
    setParamsSaving(true)
    try {
      let savedAcct: Account
      if (selectedBrokerId === 'NEW' || accounts.length === 0) {
        savedAcct = await api.createAccount(payload)
        setSelectedBrokerId(savedAcct.id)
        populateBrokerForm(savedAcct)
        queryClient.setQueryData<Account[]>(['accounts'], (old) =>
          old ? [...old, savedAcct] : [savedAcct]
        )
        void refreshAllPortfolioData(queryClient)
        setParamsMsg(`已建立新券商「${savedAcct.name}」！可在新增交易時直接選用。`)
      } else if (typeof selectedBrokerId === 'number') {
        savedAcct = await api.updateAccount(selectedBrokerId, payload)
        populateBrokerForm(savedAcct)
        queryClient.setQueryData<Account[]>(['accounts'], (old) =>
          old ? old.map((a) => (a.id === savedAcct.id ? savedAcct : a)) : [savedAcct]
        )
        void refreshAllPortfolioData(queryClient)
        setParamsMsg(
          applyToExisting
            ? `「${trimmedName}」交易參數已儲存，並已同步重算該券商既有歷史交易手續費／利率！`
            : `「${trimmedName}」交易參數已儲存（僅套用於未來新交易，既有歷史成交成本維持不變）。`
        )
      } else {
        savedAcct = await api.updateDefaultAccount(payload)
        populateBrokerForm(savedAcct)
        void refreshAllPortfolioData(queryClient)
        setParamsMsg(
          applyToExisting
            ? '券商交易參數已儲存，並已同步重算既有歷史交易手續費／利率！'
            : '券商交易參數已儲存（僅套用於未來新交易，既有歷史成交成本維持不變）。'
        )
      }
      void markBrokerDone()
      return true
    } catch (err) {
      setParamsError(err instanceof Error ? err.message : '儲存參數失敗')
      return false
    } finally {
      setParamsSaving(false)
    }
  }

  const handleSaveTradingParams = async (e: React.FormEvent) => {
    e.preventDefault()
    await saveBrokerParams()
  }

  const handleDeleteBroker = async () => {
    const target = deleteBrokerModal
    if (!target) return
    setParamsError(null)
    setParamsMsg(null)
    setBrokerDeleting(true)
    try {
      await api.deleteAccount(target.id)
      queryClient.setQueryData<Account[]>(['accounts'], (old) =>
        old ? old.filter((a) => a.id !== target.id) : old
      )
      setDeleteBrokerModal(null)
      loadedBrokerIdRef.current = null
      setSelectedBrokerId(null)
      setSavedSnapshot('')
      setParamsMsg(`已刪除券商「${target.name}」`)
      void refreshAllPortfolioData(queryClient)
    } catch (err) {
      setDeleteBrokerModal(null)
      setParamsError(err instanceof Error ? err.message : '刪除券商失敗')
    } finally {
      setBrokerDeleting(false)
    }
  }

  const handleThemeSwitch = (nextTheme: 'dark' | 'light') => {
    setTheme(nextTheme)
    api
      .updateSettings({ theme: nextTheme })
      .catch(() => {
        // Theme is already persisted locally
      })
  }

  const handleExportBackup = async (format: 'json' | 'csv') => {
    setBackupMsg(null)
    try {
      await api.exportBackup(format)
    } catch (err) {
      setBackupMsg({ ok: false, text: err instanceof Error ? err.message : '匯出備份失敗' })
    }
  }

  const handleRestoreSubmit = async () => {
    if (!restoreFile) return
    setRestoring(true)
    setBackupMsg(null)
    try {
      const res = await api.restoreBackup(restoreFile, replaceExisting)
      setBackupMsg({ ok: true, text: res.message })
      setRestoreFile(null)
      if (fileInputRef.current) fileInputRef.current.value = ''
      void refreshAllPortfolioData(queryClient)
    } catch (err) {
      setBackupMsg({ ok: false, text: err instanceof Error ? err.message : '還原失敗' })
    } finally {
      setRestoring(false)
    }
  }

  const targetAccountName = actingUser?.username || status?.username || '個人帳號'

  const handleClearAllData = async () => {
    setClearing(true)
    setBackupMsg(null)
    try {
      const res = await api.deleteAllTransactions()
      queryClient.setQueryData(['transactions'], [])
      queryClient.setQueryData(['dividends'], [])
      setClearModalOpen(false)
      setClearConfirmInput('')
      setBackupMsg({ ok: true, text: res.message })
      void refreshAllPortfolioData(queryClient)
    } catch (err) {
      setBackupMsg({ ok: false, text: err instanceof Error ? err.message : '清空失敗' })
    } finally {
      setClearing(false)
    }
  }

  const handleChangePassword = async (e: React.FormEvent) => {
    e.preventDefault()
    setPwMsg(null)
    if (newPw !== confirmPw) {
      setPwMsg({ ok: false, text: '兩次輸入的新密碼不相符，請重新確認。' })
      return
    }
    setPwSaving(true)
    try {
      await api.changePassword(curPw, newPw)
      setCurPw('')
      setNewPw('')
      setConfirmPw('')
      setPwMsg({ ok: true, text: '密碼更新成功！' })
    } catch (err) {
      setPwMsg({ ok: false, text: err instanceof Error ? err.message : '更新失敗' })
    } finally {
      setPwSaving(false)
    }
  }

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="page-title">系統設定</h1>
          <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
            管理個人顯示偏好、帳務與風控參數、資料備份還原與帳號安全（所有偏好獨立儲存於個人帳號）
          </p>
        </div>
        {prefSaving && (
          <span className="inline-flex items-center gap-1.5 rounded-full bg-blue-500/10 border border-blue-500/20 px-3 py-1 text-xs font-medium text-blue-600 dark:text-blue-400">
            <RefreshCw className="h-3 w-3 animate-spin" />
            同步偏好設定中...
          </span>
        )}
      </div>

      {/* Category Tabs */}
      <div className="flex flex-wrap gap-2 border-b border-slate-200 dark:border-slate-800 pb-3">
        {TABS.map(({ key, label, icon: Icon }) => {
          const active = activeTab === key
          return (
            <button
              key={key}
              type="button"
              onClick={() => {
                if (key === activeTab) return
                guardAction(() => setActiveTab(key))
              }}
              className={`inline-flex items-center gap-2 rounded-xl px-4 py-2 text-xs sm:text-sm font-semibold transition ${
                active
                  ? 'bg-blue-600 text-white shadow-sm shadow-blue-600/20'
                  : 'bg-white dark:bg-[#131C31] border border-slate-200 dark:border-slate-800 text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800/70'
              }`}
            >
              <Icon className="h-4 w-4" />
              <span>{label}</span>
            </button>
          )
        })}
      </div>

      {/* ==================== TAB 1: DISPLAY & PREFERENCES ==================== */}
      {activeTab === 'display' && (
        <div className="space-y-5">
          {/* Theme & Privacy Mode */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
            <div className="card p-4 sm:p-5 space-y-4">
              <div>
                <h2 className="text-base font-bold flex items-center gap-2">
                  <Palette className="h-4 w-4 text-indigo-500" />
                  外觀主題
                </h2>
                <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
                  切換深色或淺色介面風格，偏好會自動同步儲存。
                </p>
              </div>
              <div className="grid grid-cols-2 gap-3">
                <button
                  type="button"
                  onClick={() => handleThemeSwitch('dark')}
                  className={`flex items-center justify-center gap-2.5 rounded-xl border p-3.5 text-xs font-semibold transition ${
                    theme === 'dark'
                      ? 'border-blue-500 bg-blue-500/15 text-blue-500 dark:text-blue-400 shadow-sm'
                      : 'border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800/60'
                  }`}
                >
                  <Moon className="h-4 w-4" />
                  <span>深色金融模式</span>
                </button>
                <button
                  type="button"
                  onClick={() => handleThemeSwitch('light')}
                  className={`flex items-center justify-center gap-2.5 rounded-xl border p-3.5 text-xs font-semibold transition ${
                    theme === 'light'
                      ? 'border-blue-500 bg-blue-500/15 text-blue-600 shadow-sm'
                      : 'border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800/60'
                  }`}
                >
                  <Sun className="h-4 w-4" />
                  <span>簡潔淺色模式</span>
                </button>
              </div>
            </div>

            <div className="card p-4 sm:p-5 flex flex-col justify-between gap-4">
              <div className="flex items-start justify-between gap-4">
                <div>
                  <h2 className="text-base font-bold flex items-center gap-2">
                    {privacyMode ? (
                      <EyeOff className="h-4 w-4 text-amber-500" />
                    ) : (
                      <Eye className="h-4 w-4 text-blue-500" />
                    )}
                    隱私遮蔽模式
                  </h2>
                  <p className="text-xs text-slate-500 dark:text-slate-400 mt-1 leading-relaxed">
                    在公開場合或截圖分享時，將所有資產市值、淨資產、負債、損益與股利金額遮蔽為{' '}
                    <code className="px-1 py-0.5 rounded bg-slate-100 dark:bg-slate-800">••••••</code>
                    ，僅保留報酬率、權重與維持率百分比。頂部工具列也可隨時一鍵切換。
                  </p>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={privacyMode}
                  aria-label="切換隱私遮蔽模式"
                  onClick={() => updatePreferences({ privacyMode: !privacyMode })}
                  className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition mt-0.5 ${
                    privacyMode ? 'bg-amber-500' : 'bg-slate-300 dark:bg-slate-700'
                  }`}
                >
                  <span
                    className={`inline-block h-4 w-4 transform rounded-full bg-white shadow transition ${
                      privacyMode ? 'translate-x-6' : 'translate-x-1'
                    }`}
                  />
                </button>
              </div>
              <div className="rounded-xl bg-slate-50 dark:bg-slate-900/50 px-3.5 py-2 text-xs text-slate-600 dark:text-slate-300 flex items-center justify-between">
                <span>目前狀態</span>
                <span className={`font-semibold ${privacyMode ? 'text-amber-500' : 'text-emerald-500'}`}>
                  {privacyMode ? '已開啟（金額遮蔽中）' : '已關閉（正常顯示金額）'}
                </span>
              </div>
            </div>
          </div>

          {/* Color Scheme & Display Currency */}
          <div className="card p-4 sm:p-5 space-y-4">
            <h2 className="text-base font-bold">漲跌配色與顯示幣別</h2>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div className="rounded-xl bg-slate-50 dark:bg-slate-900/50 p-4 space-y-2.5">
                <div className="text-xs font-semibold text-slate-700 dark:text-slate-200">
                  漲跌配色口徑
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    onClick={() => updatePreferences({ colorScheme: 'tw' })}
                    className={`rounded-xl border px-3 py-2.5 text-left transition ${
                      colorScheme === 'tw'
                        ? 'border-blue-500 bg-blue-500/10 shadow-sm'
                        : 'border-slate-200 dark:border-slate-700 hover:bg-white dark:hover:bg-slate-800/60'
                    }`}
                  >
                    <div className="flex items-center gap-1.5 text-xs font-semibold">
                      <span className="h-2 w-2 rounded-full bg-red-500" />
                      <span>台股口徑（紅漲綠跌）</span>
                    </div>
                    <div className="mt-1 text-[11px] text-slate-500 dark:text-slate-400">
                      獲利上漲紅 · 虧損下跌綠
                    </div>
                  </button>
                  <button
                    type="button"
                    onClick={() => updatePreferences({ colorScheme: 'us' })}
                    className={`rounded-xl border px-3 py-2.5 text-left transition ${
                      colorScheme === 'us'
                        ? 'border-blue-500 bg-blue-500/10 shadow-sm'
                        : 'border-slate-200 dark:border-slate-700 hover:bg-white dark:hover:bg-slate-800/60'
                    }`}
                  >
                    <div className="flex items-center gap-1.5 text-xs font-semibold">
                      <span className="h-2 w-2 rounded-full bg-emerald-500" />
                      <span>美股口徑（綠漲紅跌）</span>
                    </div>
                    <div className="mt-1 text-[11px] text-slate-500 dark:text-slate-400">
                      獲利上漲綠 · 虧損下跌紅
                    </div>
                  </button>
                </div>
              </div>

              <div className="rounded-xl bg-slate-50 dark:bg-slate-900/50 p-4 space-y-2.5">
                <div className="text-xs font-semibold text-slate-700 dark:text-slate-200">
                  全資產統整幣別（含匯差口徑）
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    onClick={() => updatePreferences({ displayCurrency: 'TWD' })}
                    className={`rounded-xl border px-3 py-2.5 text-left transition ${
                      displayCurrency === 'TWD'
                        ? 'border-blue-500 bg-blue-500/10 shadow-sm'
                        : 'border-slate-200 dark:border-slate-700 hover:bg-white dark:hover:bg-slate-800/60'
                    }`}
                  >
                    <div className="text-xs font-semibold">新台幣 (TWD)</div>
                    <div className="mt-1 text-[11px] text-slate-500 dark:text-slate-400">
                      美股依即時匯率換算台幣
                    </div>
                  </button>
                  <button
                    type="button"
                    onClick={() => updatePreferences({ displayCurrency: 'USD' })}
                    className={`rounded-xl border px-3 py-2.5 text-left transition ${
                      displayCurrency === 'USD'
                        ? 'border-blue-500 bg-blue-500/10 shadow-sm'
                        : 'border-slate-200 dark:border-slate-700 hover:bg-white dark:hover:bg-slate-800/60'
                    }`}
                  >
                    <div className="text-xs font-semibold">美元 (USD)</div>
                    <div className="mt-1 text-[11px] text-slate-500 dark:text-slate-400">
                      全資產依即時匯率換算美元
                    </div>
                  </button>
                </div>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* ==================== TAB 2: ACCOUNTING & TRADING FEES ==================== */}
      {activeTab === 'accounting' && (
        <div className="space-y-5">
          {/* Multi-Broker Profiles, Trading Fees, Tax & Leverage Risk Form */}
          <form
            onSubmit={handleSaveTradingParams}
            className={`card p-4 sm:p-5 space-y-5 ${
              onboardingBlocked ? 'ring-2 ring-blue-500/70 shadow-lg shadow-blue-500/20' : ''
            }`}
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h2 className="text-base font-bold flex items-center gap-2">
                  <Building2 className="h-4 w-4 text-blue-500" />
                  券商交易參數、手續費與風控設定
                </h2>
                <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                  可建立多組不同券商的費率方案（台股折數、整股／零股低消、複委託／海外美股、融資利率），於新增交易時自由切換
                </p>
              </div>
              <div className="flex items-center gap-2">
                {hasUnsavedChanges && (
                  <span className="hidden sm:inline-flex items-center gap-1 rounded-full bg-amber-500/15 border border-amber-500/30 px-2.5 py-1 text-[11px] font-semibold text-amber-600 dark:text-amber-400">
                    尚未儲存變更
                  </span>
                )}
                {typeof selectedBrokerId === 'number' && (
                  <button
                    type="button"
                    onClick={() => {
                      const target = accounts.find((a) => a.id === selectedBrokerId)
                      if (target) setDeleteBrokerModal(target)
                    }}
                    disabled={brokerDeleting}
                    className="inline-flex items-center gap-1 rounded-xl border border-red-500/40 bg-red-500/10 text-red-600 dark:text-red-400 hover:bg-red-500/20 px-3 py-2 text-xs font-semibold transition disabled:opacity-50"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                    {brokerDeleting ? '刪除中...' : '刪除此券商'}
                  </button>
                )}
                <button
                  type="submit"
                  disabled={paramsSaving}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-blue-600 hover:bg-blue-700 px-4 py-2 text-xs font-semibold text-white transition disabled:opacity-60"
                >
                  <Save className="h-3.5 w-3.5" />
                  {paramsSaving ? '儲存中...' : selectedBrokerId === 'NEW' ? '建立券商' : '儲存參數'}
                </button>
              </div>
            </div>

            {/* Configured Brokers Selector Bar */}
            <div className="flex flex-wrap items-center gap-2">
              {accounts.map((a) => {
                const active = selectedBrokerId === a.id
                return (
                  <button
                    key={a.id}
                    type="button"
                    onClick={() => {
                      if (selectedBrokerId === a.id) return
                      guardAction(() => {
                        setSelectedBrokerId(a.id)
                        setParamsError(null)
                        setParamsMsg(null)
                        populateBrokerForm(a)
                      })
                    }}
                    className={`inline-flex items-center gap-1.5 rounded-xl border px-3 py-1.5 text-xs font-semibold transition ${
                      active
                        ? 'border-blue-500 bg-blue-600 text-white shadow-sm'
                        : 'border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900/60 text-slate-700 dark:text-slate-200 hover:border-blue-400'
                    }`}
                  >
                    <Building2 className="h-3.5 w-3.5" />
                    <span>{a.name}</span>
                  </button>
                )
              })}
              <button
                type="button"
                onClick={() => {
                  if (selectedBrokerId === 'NEW') return
                  guardAction(doStartNewBroker)
                }}
                className={`inline-flex items-center gap-1 rounded-xl border border-dashed px-3 py-1.5 text-xs font-semibold transition ${
                  selectedBrokerId === 'NEW'
                    ? 'border-blue-500 bg-blue-500/15 text-blue-600 dark:text-blue-400'
                    : 'border-slate-300 dark:border-slate-700 text-slate-500 dark:text-slate-400 hover:border-blue-500 hover:text-blue-500'
                }`}
              >
                <Plus className="h-3.5 w-3.5" />
                {accounts.length === 0 ? '建立第一個券商' : '新增券商'}
              </button>
              {accountsFetched && accounts.length === 0 && (
                <span className="text-xs text-amber-600 dark:text-amber-400">
                  尚未建立券商，請先選擇下方常用範本或手動填寫後按「建立券商」
                </span>
              )}
            </div>

            {paramsMsg && (
              <div className="rounded-xl bg-emerald-500/10 border border-emerald-500/20 px-4 py-2 text-xs text-emerald-600 dark:text-emerald-400 flex items-center gap-1.5">
                <CheckCircle2 className="h-4 w-4 shrink-0" /> {paramsMsg}
              </div>
            )}
            {paramsError && (
              <div className="rounded-xl bg-red-500/10 border border-red-500/25 px-4 py-2 text-xs text-red-600 dark:text-red-400 flex items-center gap-1.5">
                <AlertTriangle className="h-4 w-4 shrink-0" /> {paramsError}
              </div>
            )}

            {/* Selected Broker Card */}
            <div className="rounded-xl border border-slate-200 dark:border-slate-700/80 bg-slate-50/40 dark:bg-slate-900/30 p-4 space-y-4">
              {/* Broker Name (+ One-click Mainstream Presets shown ONLY when creating a new broker) */}
              <div className={`grid grid-cols-1 gap-3 ${selectedBrokerId === 'NEW' ? 'sm:grid-cols-2' : ''}`}>
                <div>
                  <label className="block text-xs font-semibold text-slate-700 dark:text-slate-200 mb-1.5">
                    券商名稱
                  </label>
                  <input
                    type="text"
                    value={brokerName}
                    onChange={(e) => setBrokerName(e.target.value)}
                    placeholder="如：國泰證券、中信證券、口袋證券"
                    className={`w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2 text-sm ${
                      selectedBrokerId === 'NEW' ? '' : 'sm:max-w-sm'
                    }`}
                    required
                  />
                </div>
                {selectedBrokerId === 'NEW' && (
                  <div>
                    <label className="flex items-center gap-1.5 text-xs font-semibold text-indigo-600 dark:text-indigo-400 mb-1.5">
                      <Sparkles className="h-3.5 w-3.5" />
                      一鍵套用主流券商預設費率
                    </label>
                    <select
                      value=""
                      onChange={(e) => {
                        const hit = BROKER_PRESETS.find((p) => p.key === e.target.value)
                        if (hit) applyPresetToForm(hit, true)
                      }}
                      className="w-full rounded-lg border border-indigo-500/30 bg-white dark:bg-slate-900 px-3 py-2 text-sm text-slate-700 dark:text-slate-200 focus:border-indigo-500 focus:outline-none"
                    >
                      <option value="">選擇主流券商以套用預設費率（共 {BROKER_PRESETS.length} 組）...</option>
                      <optgroup label="台股主流券商（含美股複委託預設）">
                        {BROKER_PRESETS.filter((p) => p.category === 'TW').map((preset) => (
                          <option key={preset.key} value={preset.key}>
                            {preset.label}（{preset.badge}）
                          </option>
                        ))}
                      </optgroup>
                      <optgroup label="海外美股券商／美股複委託">
                        {BROKER_PRESETS.filter((p) => p.category === 'US').map((preset) => (
                          <option key={preset.key} value={preset.key}>
                            {preset.label}（{preset.badge}）
                          </option>
                        ))}
                      </optgroup>
                    </select>
                    <p className="mt-1 text-[11px] text-slate-400">
                      以上為公開常見電子單參考費率；新戶特惠或營業員議價折數，請於套用後依實際約定微調。
                    </p>
                  </div>
                )}
              </div>

            {/* Taiwan Stock Fee Parameters (Statutory Securities Tax Fixed by System) */}
            <div className="rounded-xl bg-slate-50 dark:bg-slate-900/50 p-4 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-xs font-semibold text-slate-700 dark:text-slate-200">
                  台股手續費參數
                </span>
                <span className="text-[11px] text-slate-400">
                  法定證交稅由系統統一套用：一般股票 0.3% · ETF 0.1%
                </span>
              </div>
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                <div>
                  <label className="block text-xs font-medium text-slate-600 dark:text-slate-300 mb-1">
                    手續費率 (%)
                  </label>
                  <input
                    type="number"
                    step="0.0001"
                    min="0"
                    value={twFeeRate}
                    onChange={(e) => setTwFeeRate(e.target.value)}
                    className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 py-2 text-sm tabular-nums"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-600 dark:text-slate-300 mb-1">
                    折數 (0.28=2.8折)
                  </label>
                  <input
                    type="number"
                    step="0.01"
                    min="0"
                    max="1"
                    value={twDiscount}
                    onChange={(e) => setTwDiscount(e.target.value)}
                    className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 py-2 text-sm tabular-nums"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-600 dark:text-slate-300 mb-1">
                    整股低消 (NT$)
                  </label>
                  <input
                    type="number"
                    step="1"
                    min="0"
                    value={twMinFee}
                    onChange={(e) => setTwMinFee(e.target.value)}
                    className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 py-2 text-sm tabular-nums"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-600 dark:text-slate-300 mb-1">
                    零股低消 (NT$)
                  </label>
                  <input
                    type="number"
                    step="1"
                    min="0"
                    value={twOddMinFee}
                    onChange={(e) => setTwOddMinFee(e.target.value)}
                    className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 py-2 text-sm tabular-nums"
                  />
                </div>
              </div>
            </div>

            {/* US Stock Fee & Dividend Tax Parameters */}
            <div className="rounded-xl bg-slate-50 dark:bg-slate-900/50 p-4 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-xs font-semibold text-slate-700 dark:text-slate-200">
                  美股手續費與股利預扣稅參數
                </span>
                <label className="inline-flex items-center gap-2 text-xs text-slate-600 dark:text-slate-300 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={usFeeFree}
                    onChange={(e) => setUsFeeFree(e.target.checked)}
                    className="rounded border-slate-300 text-blue-600"
                  />
                  美股免手續費（如 Firstrade / Schwab）
                </label>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div>
                  <label className="block text-xs font-medium text-slate-600 dark:text-slate-300 mb-1">
                    美股手續費率 (%)
                  </label>
                  <input
                    type="number"
                    step="0.01"
                    min="0"
                    disabled={usFeeFree}
                    value={usFeeFree ? '0' : usFeeRate}
                    onChange={(e) => setUsFeeRate(e.target.value)}
                    className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2 text-sm tabular-nums disabled:opacity-50"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-600 dark:text-slate-300 mb-1">
                    美股最低手續費 (USD)
                  </label>
                  <input
                    type="number"
                    step="0.5"
                    min="0"
                    disabled={usFeeFree}
                    value={usFeeFree ? '0' : usMinFee}
                    onChange={(e) => setUsMinFee(e.target.value)}
                    className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2 text-sm tabular-nums disabled:opacity-50"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-600 dark:text-slate-300 mb-1">
                    美股股利預扣稅 (%)
                  </label>
                  <input
                    type="number"
                    step="1"
                    min="0"
                    value={usDivTaxRate}
                    onChange={(e) => setUsDivTaxRate(e.target.value)}
                    className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2 text-sm tabular-nums"
                  />
                </div>
              </div>
            </div>

            {/* Leverage & Risk Parameters */}
            <div className="rounded-xl bg-slate-50 dark:bg-slate-900/50 p-4 space-y-3">
              <div className="text-xs font-semibold text-slate-700 dark:text-slate-200 flex items-center gap-1.5">
                <SlidersHorizontal className="h-3.5 w-3.5 text-blue-500" />
                槓桿利率與維持率風控
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div>
                  <label className="block text-xs font-medium text-slate-600 dark:text-slate-300 mb-1">
                    融資年利率 (%)
                  </label>
                  <input
                    type="number"
                    step="0.01"
                    value={marginRate}
                    onChange={(e) => setMarginRate(e.target.value)}
                    className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2 text-sm tabular-nums"
                  />
                  <p className="mt-1 text-[11px] text-slate-400">用於估算融資每日利息與未實現利息</p>
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-600 dark:text-slate-300 mb-1">
                    質押年利率 (%)
                  </label>
                  <input
                    type="number"
                    step="0.01"
                    value={pledgeRate}
                    onChange={(e) => setPledgeRate(e.target.value)}
                    className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2 text-sm tabular-nums"
                  />
                  <p className="mt-1 text-[11px] text-slate-400">用於估算股票質押借款累計利息</p>
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-600 dark:text-slate-300 mb-1">
                    維持率紅燈警戒線 (%)
                  </label>
                  <input
                    type="number"
                    step="5"
                    min="130"
                    value={alertThreshold}
                    onChange={(e) => setAlertThreshold(e.target.value)}
                    className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2 text-sm tabular-nums"
                  />
                  <p className="mt-1 text-[11px] text-slate-400">低於此水位時儀表板頂部顯示紅燈警告</p>
                </div>
              </div>
            </div>
            {selectedBrokerId !== 'NEW' && (
              <label className="flex items-start gap-2.5 rounded-xl border border-amber-500/25 bg-amber-500/[0.06] px-3.5 py-2.5 text-xs text-slate-700 dark:text-slate-200 cursor-pointer">
                <input
                  type="checkbox"
                  checked={applyToExisting}
                  onChange={(e) => setApplyToExisting(e.target.checked)}
                  className="mt-0.5 rounded border-slate-300 text-blue-600"
                />
                <span>
                  <strong>儲存時同步重算此券商既有歷史交易的手續費與利率</strong>
                  <span className="block text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">
                    預設不勾選以保護既有歷史成本不被竄改；勾選後會覆蓋並重算此券商所有歷史交易的手續費、證交稅與融資／質押利率（包含先前手動輸入之參數）。
                  </span>
                </span>
              </label>
            )}
            </div>
          </form>
        </div>
      )}

      {/* ==================== TAB 3: BACKUP & RESTORE ==================== */}
      {activeTab === 'backup' && (
        <div className="space-y-5">
          {backupMsg && (
            <div
              className={`rounded-xl border px-4 py-3 text-xs flex items-center gap-2 ${
                backupMsg.ok
                  ? 'bg-emerald-500/10 border-emerald-500/25 text-emerald-600 dark:text-emerald-400'
                  : 'bg-red-500/10 border-red-500/25 text-red-600 dark:text-red-400'
              }`}
            >
              {backupMsg.ok ? (
                <CheckCircle2 className="h-4 w-4 shrink-0" />
              ) : (
                <AlertTriangle className="h-4 w-4 shrink-0" />
              )}
              <span>{backupMsg.text}</span>
            </div>
          )}

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
            {/* Export Backup */}
            <div className="card p-4 sm:p-5 space-y-4">
              <div>
                <h2 className="text-base font-bold flex items-center gap-2">
                  <Download className="h-4 w-4 text-emerald-500" />
                  匯出個人資料備份
                </h2>
                <p className="text-xs text-slate-500 dark:text-slate-400 mt-1 leading-relaxed">
                  目前帳號共 <strong>{transactions.length}</strong> 筆交易與{' '}
                  <strong>{dividends.length}</strong> 筆股利紀錄。建議定期匯出 JSON 完整備份以利隨時還原。
                </p>
              </div>
              <div className="space-y-2.5">
                <button
                  type="button"
                  onClick={() => handleExportBackup('json')}
                  className="w-full flex items-center justify-between rounded-xl border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800/70 px-4 py-3 text-left transition"
                >
                  <div className="flex items-center gap-3">
                    <FileJson className="h-5 w-5 text-blue-500 shrink-0" />
                    <div>
                      <div className="text-xs font-semibold">匯出完整 JSON 備份</div>
                      <div className="text-[11px] text-slate-500 dark:text-slate-400">
                        包含帳戶費率參數、全部交易與股利（可用於右側還原）
                      </div>
                    </div>
                  </div>
                  <Download className="h-4 w-4 text-slate-400 shrink-0" />
                </button>
                <button
                  type="button"
                  onClick={() => handleExportBackup('csv')}
                  className="w-full flex items-center justify-between rounded-xl border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800/70 px-4 py-3 text-left transition"
                >
                  <div className="flex items-center gap-3">
                    <FileSpreadsheet className="h-5 w-5 text-emerald-500 shrink-0" />
                    <div>
                      <div className="text-xs font-semibold">匯出交易與股利 CSV</div>
                      <div className="text-[11px] text-slate-500 dark:text-slate-400">
                        UTF-8 編碼，適合以 Excel、Google 試算表檢視或報稅整理
                      </div>
                    </div>
                  </div>
                  <Download className="h-4 w-4 text-slate-400 shrink-0" />
                </button>
              </div>
            </div>

            {/* Restore JSON Backup */}
            <div className="card p-4 sm:p-5 space-y-4">
              <div>
                <h2 className="text-base font-bold flex items-center gap-2">
                  <Upload className="h-4 w-4 text-blue-500" />
                  從 JSON 備份檔還原
                </h2>
                <p className="text-xs text-slate-500 dark:text-slate-400 mt-1 leading-relaxed">
                  上傳先前由本系統匯出的 <code className="px-1 rounded bg-slate-100 dark:bg-slate-800">.json</code>{' '}
                  備份檔，還原交易、股利與費率設定。
                </p>
              </div>

              <div className="space-y-3">
                <input
                  ref={fileInputRef}
                  type="file"
                  accept=".json,application/json"
                  onChange={(e) => setRestoreFile(e.target.files?.[0] || null)}
                  className="block w-full text-xs text-slate-500 dark:text-slate-400 file:mr-3 file:rounded-lg file:border-0 file:bg-blue-600/10 file:px-3 file:py-2 file:text-xs file:font-semibold file:text-blue-600 dark:file:text-blue-400 hover:file:bg-blue-600/20 cursor-pointer"
                />

                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    onClick={() => setReplaceExisting(false)}
                    className={`rounded-xl border px-3 py-2 text-left transition ${
                      !replaceExisting
                        ? 'border-blue-500 bg-blue-500/10'
                        : 'border-slate-200 dark:border-slate-700'
                    }`}
                  >
                    <div className="text-xs font-semibold">合併匯入</div>
                    <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">
                      保留現有紀錄並附加
                    </div>
                  </button>
                  <button
                    type="button"
                    onClick={() => setReplaceExisting(true)}
                    className={`rounded-xl border px-3 py-2 text-left transition ${
                      replaceExisting
                        ? 'border-amber-500 bg-amber-500/10'
                        : 'border-slate-200 dark:border-slate-700'
                    }`}
                  >
                    <div className="text-xs font-semibold text-amber-600 dark:text-amber-400">
                      覆蓋現有資料
                    </div>
                    <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">
                      先清空再完整還原
                    </div>
                  </button>
                </div>

                <button
                  type="button"
                  disabled={!restoreFile || restoring}
                  onClick={handleRestoreSubmit}
                  className="w-full inline-flex items-center justify-center gap-2 rounded-xl bg-blue-600 hover:bg-blue-700 py-2.5 text-xs font-semibold text-white transition disabled:opacity-50"
                >
                  <Upload className="h-3.5 w-3.5" />
                  {restoring
                    ? '還原中...'
                    : restoreFile
                      ? `開始還原 (${restoreFile.name})`
                      : '請先選擇 JSON 備份檔'}
                </button>
              </div>
            </div>
          </div>

          {/* Danger Zone */}
          <div className="rounded-2xl border border-red-500/30 bg-red-500/[0.04] dark:bg-red-950/15 p-5 shadow-sm flex flex-wrap items-center justify-between gap-4">
            <div className="space-y-1">
              <h2 className="text-base font-bold text-red-600 dark:text-red-400 flex items-center gap-2">
                <AlertTriangle className="h-4 w-4" />
                危險區域：清空個人交易與股利資料
              </h2>
              <p className="text-xs text-slate-600 dark:text-slate-400">
                將永久刪除目前帳號（<strong>{targetAccountName}</strong>）底下的所有{' '}
                <strong>{transactions.length}</strong> 筆交易與 <strong>{dividends.length}</strong>{' '}
                筆股利紀錄（不影響其他用戶與費率設定）。建議先匯出 JSON 備份。
              </p>
            </div>
            <button
              type="button"
              onClick={() => {
                setClearConfirmInput('')
                setClearModalOpen(true)
              }}
              className="inline-flex items-center gap-1.5 rounded-xl border border-red-500/40 bg-red-600 hover:bg-red-700 px-4 py-2 text-xs font-semibold text-white transition shrink-0"
            >
              <Trash2 className="h-3.5 w-3.5" />
              清空所有紀錄
            </button>
          </div>
        </div>
      )}

      {/* ==================== TAB 4: ACCOUNT & SECURITY ==================== */}
      {activeTab === 'account' && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
          {/* Profile Summary Card */}
          <div className="card p-4 sm:p-5 space-y-4">
            <h2 className="text-base font-bold flex items-center gap-2">
              <UserCircle2 className="h-4 w-4 text-blue-500" />
              個人帳號資訊
            </h2>
            <div className="rounded-xl bg-slate-50 dark:bg-slate-900/50 p-4 space-y-3 text-xs">
              <div className="flex items-center justify-between">
                <span className="text-slate-500 dark:text-slate-400">登入帳號名稱</span>
                <span className="font-bold text-sm">{status?.username || '—'}</span>
              </div>
              <div className="flex items-center justify-between">
                <span className="text-slate-500 dark:text-slate-400">帳號權限角色</span>
                {status?.is_admin ? (
                  <span className="inline-flex items-center gap-1 rounded-full bg-indigo-500/15 px-2.5 py-0.5 text-[11px] font-semibold text-indigo-600 dark:text-indigo-400">
                    <Shield className="h-3 w-3" /> 系統管理員
                  </span>
                ) : (
                  <span className="inline-flex items-center rounded-full bg-slate-200 dark:bg-slate-800 px-2.5 py-0.5 text-[11px] font-semibold">
                    一般用戶
                  </span>
                )}
              </div>
              <div className="border-t border-slate-200 dark:border-slate-800 pt-3 grid grid-cols-3 gap-2 text-center">
                <div className="rounded-lg bg-white dark:bg-slate-800/70 p-2.5">
                  <div className="text-[11px] text-slate-500 dark:text-slate-400">目前持股檔數</div>
                  <div className="mt-1 text-base font-bold tabular-nums">
                    {summary?.holdings.length ?? 0}
                  </div>
                </div>
                <div className="rounded-lg bg-white dark:bg-slate-800/70 p-2.5">
                  <div className="text-[11px] text-slate-500 dark:text-slate-400">交易紀錄</div>
                  <div className="mt-1 text-base font-bold tabular-nums">{transactions.length}</div>
                </div>
                <div className="rounded-lg bg-white dark:bg-slate-800/70 p-2.5">
                  <div className="text-[11px] text-slate-500 dark:text-slate-400">股利紀錄</div>
                  <div className="mt-1 text-base font-bold tabular-nums">{dividends.length}</div>
                </div>
              </div>
            </div>

            {actingUser && (
              <div className="rounded-xl border border-indigo-500/30 bg-indigo-500/10 px-3.5 py-2.5 text-xs text-indigo-700 dark:text-indigo-300">
                您目前正以管理員身份切換檢視用戶 <strong>{actingUser.username}</strong>{' '}
                的資料；右側「修改登入密碼」表單僅會變更管理員本人（{status?.username}）的密碼。
              </div>
            )}
          </div>

          {/* Change Password Form */}
          <form
            onSubmit={handleChangePassword}
            className="card p-4 sm:p-5 space-y-4"
          >
            <h2 className="text-base font-bold flex items-center gap-2">
              <KeyRound className="h-4 w-4 text-blue-500" />
              修改登入密碼
            </h2>
            <div>
              <label className="block text-xs text-slate-500 dark:text-slate-400 mb-1">目前密碼</label>
              <input
                type="password"
                value={curPw}
                onChange={(e) => setCurPw(e.target.value)}
                className="w-full rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2 text-sm"
                required
              />
            </div>
            <div>
              <label className="block text-xs text-slate-500 dark:text-slate-400 mb-1">
                新密碼（至少 6 碼）
              </label>
              <input
                type="password"
                value={newPw}
                onChange={(e) => setNewPw(e.target.value)}
                minLength={6}
                className="w-full rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2 text-sm"
                required
              />
            </div>
            <div>
              <label className="block text-xs text-slate-500 dark:text-slate-400 mb-1">
                確認新密碼
              </label>
              <input
                type="password"
                value={confirmPw}
                onChange={(e) => setConfirmPw(e.target.value)}
                minLength={6}
                className="w-full rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2 text-sm"
                required
              />
            </div>
            {pwMsg && (
              <div className={`text-xs ${pwMsg.ok ? 'text-emerald-500' : 'text-red-500'}`}>
                {pwMsg.text}
              </div>
            )}
            <button
              type="submit"
              disabled={pwSaving}
              className="w-full rounded-xl bg-blue-600 hover:bg-blue-700 py-2.5 text-xs font-semibold text-white transition disabled:opacity-60"
            >
              {pwSaving ? '更新中...' : '更新登入密碼'}
            </button>
          </form>
        </div>
      )}

      {/* Clear All Data Confirmation Modal */}
      {clearModalOpen && (
        <ModalPortal>
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm p-4">
          <div className="w-full max-w-md rounded-2xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#131C31] p-6 shadow-2xl space-y-4">
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-center gap-2 text-red-600 dark:text-red-400">
                <AlertTriangle className="h-5 w-5 shrink-0" />
                <h3 className="text-base font-bold">確認清空所有交易與股利？</h3>
              </div>
              <button
                type="button"
                onClick={() => setClearModalOpen(false)}
                className="rounded-lg p-1 text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <p className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
              此操作將永久刪除帳號 <strong>{targetAccountName}</strong> 的{' '}
              <strong>{transactions.length}</strong> 筆交易與 <strong>{dividends.length}</strong>{' '}
              筆股利紀錄且無法復原。請輸入帳號名稱{' '}
              <code className="px-1.5 py-0.5 rounded bg-red-500/10 text-red-600 dark:text-red-400 font-bold">
                {targetAccountName}
              </code>{' '}
              以確認執行：
            </p>
            <input
              type="text"
              value={clearConfirmInput}
              onChange={(e) => setClearConfirmInput(e.target.value)}
              placeholder={`輸入 ${targetAccountName} 確認`}
              className="w-full rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2 text-sm"
            />
            <div className="flex items-center justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={() => setClearModalOpen(false)}
                className="rounded-xl border border-slate-300 dark:border-slate-700 px-4 py-2 text-xs font-semibold hover:bg-slate-50 dark:hover:bg-slate-800"
              >
                取消
              </button>
              <button
                type="button"
                disabled={clearConfirmInput.trim() !== targetAccountName || clearing}
                onClick={handleClearAllData}
                className="rounded-xl bg-red-600 hover:bg-red-700 px-4 py-2 text-xs font-semibold text-white transition disabled:opacity-40"
              >
                {clearing ? '清空中...' : '永久清空資料'}
              </button>
            </div>
          </div>
        </div>
        </ModalPortal>
      )}
      {/* Unsaved Broker Changes Confirmation Modal */}
      {pendingLeaveAction && (
        <ModalPortal>
          <div
            className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm p-4"
            onMouseDown={(e) => {
              if (e.target === e.currentTarget && !paramsSaving) setPendingLeaveAction(null)
            }}
          >
          <div className="w-full max-w-md rounded-2xl border border-amber-500/35 bg-white dark:bg-[#131C31] p-6 shadow-2xl space-y-4">
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-center gap-2.5 text-amber-500">
                <AlertTriangle className="h-5 w-5 shrink-0" />
                <h3 className="text-base font-bold text-slate-900 dark:text-white">
                  尚有未儲存的券商參數變更
                </h3>
              </div>
              <button
                type="button"
                disabled={paramsSaving}
                onClick={() => setPendingLeaveAction(null)}
                className="rounded-lg p-1 text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-40"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <p className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
              您剛才修改了「<strong>{brokerName.trim() || '新券商'}</strong>」的參數但尚未儲存，請問離開前是否要儲存變更？
            </p>
            <div className="flex flex-wrap items-center justify-end gap-2 pt-2">
              <button
                type="button"
                disabled={paramsSaving}
                onClick={() => setPendingLeaveAction(null)}
                className="rounded-xl border border-slate-300 dark:border-slate-700 px-3.5 py-2 text-xs font-semibold hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-50"
              >
                留在此頁
              </button>
              <button
                type="button"
                disabled={paramsSaving}
                onClick={() => {
                  const action = pendingLeaveAction
                  setPendingLeaveAction(null)
                  // Reset dirty state to saved account before proceeding
                  const curAcct =
                    typeof selectedBrokerId === 'number'
                      ? accounts.find((a) => a.id === selectedBrokerId)
                      : accounts[0]
                  if (curAcct) {
                    populateBrokerForm(curAcct)
                  } else {
                    loadedBrokerIdRef.current = null
                    setSavedSnapshot('')
                  }
                  action()
                }}
                className="rounded-xl border border-red-500/40 bg-red-500/10 text-red-600 dark:text-red-400 hover:bg-red-500/20 px-3.5 py-2 text-xs font-semibold transition disabled:opacity-50"
              >
                不儲存直接離開
              </button>
              <button
                type="button"
                disabled={paramsSaving}
                onClick={async () => {
                  const action = pendingLeaveAction
                  const ok = await saveBrokerParams()
                  setPendingLeaveAction(null)
                  if (ok) {
                    action()
                  }
                }}
                className="inline-flex items-center gap-1.5 rounded-xl bg-blue-600 hover:bg-blue-700 px-4 py-2 text-xs font-semibold text-white transition disabled:opacity-50"
              >
                <Save className="h-3.5 w-3.5" />
                {paramsSaving ? '儲存中...' : '儲存並離開'}
              </button>
            </div>
          </div>
        </div>
        </ModalPortal>
      )}
      {/* Delete Broker Confirmation Modal */}
      {deleteBrokerModal && (
        <ModalPortal>
          <div
            className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm p-4"
            onMouseDown={(e) => {
              if (e.target === e.currentTarget && !brokerDeleting) setDeleteBrokerModal(null)
            }}
          >
          <div className="w-full max-w-md rounded-2xl border border-red-500/35 bg-white dark:bg-[#131C31] p-6 shadow-2xl space-y-4">
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-center gap-2.5 text-red-500">
                <AlertTriangle className="h-5 w-5 shrink-0" />
                <h3 className="text-base font-bold text-slate-900 dark:text-white">
                  確認刪除券商「{deleteBrokerModal.name}」？
                </h3>
              </div>
              <button
                type="button"
                disabled={brokerDeleting}
                onClick={() => setDeleteBrokerModal(null)}
                className="rounded-lg p-1 text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-40"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <p className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
              此操作將永久移除「<strong>{deleteBrokerModal.name}</strong>」的費率與風控設定（若該券商底下仍有交易或股利紀錄，系統將自動阻擋刪除）。
            </p>
            <div className="flex items-center justify-end gap-2 pt-2">
              <button
                type="button"
                disabled={brokerDeleting}
                onClick={() => setDeleteBrokerModal(null)}
                className="rounded-xl border border-slate-300 dark:border-slate-700 px-3.5 py-2 text-xs font-semibold hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-50"
              >
                取消
              </button>
              <button
                type="button"
                disabled={brokerDeleting}
                onClick={handleDeleteBroker}
                className="inline-flex items-center gap-1.5 rounded-xl bg-red-600 hover:bg-red-700 px-4 py-2 text-xs font-semibold text-white transition disabled:opacity-50"
              >
                <Trash2 className="h-3.5 w-3.5" />
                {brokerDeleting ? '刪除中...' : '確認刪除'}
              </button>
            </div>
          </div>
        </div>
        </ModalPortal>
      )}
    </div>
  )
}
