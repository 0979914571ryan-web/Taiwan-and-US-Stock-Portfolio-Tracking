export interface AuthStatus {
  needs_setup: boolean
  authenticated: boolean
  user_id?: number | null
  username: string | null
  is_admin?: boolean
  is_viewer?: boolean
  allow_public_registration?: boolean
}

export interface AdminUserSummary {
  id: number
  username: string
  is_admin: boolean
  is_viewer?: boolean
  transaction_count: number
  created_at: string
}

export interface AdminUserDetail {
  id: number
  username: string
  is_admin: boolean
  is_viewer?: boolean
  created_at: string
  transaction_count: number
  dividend_count: number
  holdings_count: number
  total_market_value_twd: number
  net_assets_twd: number
  total_liabilities_twd: number
  unrealized_pnl_twd: number
  unrealized_return_pct: number
  margin_maintenance_ratio: number | null
  has_risk_alert: boolean
  last_trade_date: string | null
}

export interface AdminOverviewResponse {
  generated_at: string
  total_users: number
  admin_count: number
  viewer_count?: number
  active_users_count: number
  total_transactions: number
  total_dividends: number
  total_aum_twd: number
  total_net_assets_twd: number
  total_liabilities_twd: number
  users_at_risk_count: number
  usd_twd_rate: number
  quotes_updated_at: string
  ai_provider: string
  ai_model: string
  ai_api_key_configured: boolean
  auto_refresh_quotes_seconds: number
  auto_sync_dividends_seconds: number
  users: AdminUserDetail[]
}

export type AccountType = 'TW_BROKER' | 'TW_SUB_BROKER' | 'US_BROKER'

export interface Account {
  id: number
  name: string
  account_type: AccountType
  currency: 'TWD' | 'USD'
  note: string | null
  tw_fee_rate: number
  tw_fee_discount: number
  tw_min_fee: number
  tw_odd_lot_min_fee: number
  tw_tax_rate: number
  tw_etf_tax_rate: number
  us_fee_rate: number
  us_min_fee: number
  us_fee_free: boolean
  us_dividend_tax_rate: number
  default_margin_rate: number
  default_pledge_rate: number
  maintenance_alert_threshold: number
  created_at: string
}

export type AccountPayload = Omit<Account, 'id' | 'created_at'> & {
  apply_to_existing?: boolean
}

export type TxType =
  | 'BUY'
  | 'SELL'
  | 'MARGIN_BUY'
  | 'MARGIN_SELL'
  | 'MARGIN_REPAY'
  | 'COLLATERAL_SET'
  | 'COLLATERAL_RELEASE'
  | 'PLEDGE_SET'
  | 'PLEDGE_RELEASE'
  | 'CAPITAL_REDUCTION'
  | 'MERGER_SWAP'

export interface Transaction {
  id: number
  account_id: number
  account_name?: string
  trade_date: string
  tx_type: TxType
  market: 'TW' | 'US'
  symbol: string
  name: string | null
  is_etf: boolean
  quantity: number
  price: number
  currency: 'TWD' | 'USD'
  fx_rate: number
  fee: number
  tax: number
  actual_twd_amount: number | null
  margin_ratio: number | null
  self_funded_amount: number | null
  loan_amount: number | null
  interest_rate: number | null
  collateral_haircut: number | null
  target_symbol?: string | null
  target_name?: string | null
  note: string | null
  created_at: string
}

export type TransactionPayload = {
  account_id?: number | null
  trade_date: string
  tx_type: TxType
  market: 'TW' | 'US'
  symbol: string
  name?: string | null
  is_etf?: boolean
  quantity: number
  price: number
  currency: 'TWD' | 'USD'
  fx_rate?: number | null
  fee?: number | null
  tax?: number | null
  actual_twd_amount?: number | null
  margin_ratio?: number | null
  self_funded_amount?: number | null
  loan_amount?: number | null
  interest_rate?: number | null
  collateral_haircut?: number | null
  target_symbol?: string | null
  target_name?: string | null
  note?: string | null
}

export interface TransactionBulkUpdatePayload {
  transaction_ids: number[]
  account_id?: number | null
  recalculate_fee_tax?: boolean
  fee?: number | null
  tax?: number | null
  interest_rate?: number | null
  collateral_haircut?: number | null
  note?: string | null
  clear_note?: boolean
}

export interface TransactionBulkUpdateResponse {
  updated_count: number
  message: string
}

export interface Dividend {
  id: number
  account_id: number
  account_name?: string
  pay_date: string
  dividend_type: 'CASH' | 'STOCK'
  market: 'TW' | 'US'
  symbol: string
  name: string | null
  currency: 'TWD' | 'USD'
  gross_amount: number
  tax_amount: number
  net_amount: number
  fx_rate: number
  net_amount_twd: number
  stock_shares: number
  note: string | null
  created_at: string
}

export interface DividendPayload {
  account_id?: number | null
  pay_date: string
  dividend_type: 'CASH' | 'STOCK'
  market: 'TW' | 'US'
  symbol: string
  name?: string | null
  currency: 'TWD' | 'USD'
  gross_amount?: number
  tax_amount?: number | null
  net_amount?: number | null
  fx_rate?: number
  net_amount_twd?: number | null
  stock_shares?: number
  note?: string | null
}

export interface LotDetail {
  lot_id: string
  trade_date: string
  source: string
  initial_qty: number
  remaining_qty: number
  unit_price_orig: number
  currency: string
  fx_rate: number
  remaining_cost_orig: number
  remaining_cost_twd: number
  avg_cost_twd: number
  remaining_loan_twd: number
  interest_rate: number
  accrued_interest_twd: number
  holding_days: number
}

export interface HoldingItem {
  account_id: number
  account_name: string
  account_type: string
  market: 'TW' | 'US'
  symbol: string
  name: string
  position_type: 'CASH' | 'MARGIN'
  currency: string
  quantity: number
  collateral_locked_qty: number
  collateral_haircut: number
  pledge_locked_qty: number
  available_qty: number
  avg_cost_orig: number
  avg_cost_twd: number
  total_cost_twd: number
  current_price: number
  prev_close: number
  fx_rate: number
  market_value_orig: number
  market_value_twd: number
  unrealized_pnl_twd: number
  unrealized_return_pct: number
  est_sell_fee_twd?: number
  est_sell_tax_twd?: number
  day_change_twd: number
  day_change_pct: number
  margin_loan_twd: number
  pledge_loan_twd: number
  accrued_interest_twd: number
  weight_pct: number
  lots: LotDetail[]
}

export interface RiskAlert {
  scope: string
  account_id: number | null
  metric: string
  current_ratio: number
  threshold: number
  message: string
}

export interface AccountRiskMetrics {
  account_id: number
  account_name: string
  alert_threshold: number
  margin_holdings_mv_twd: number
  collateral_effective_mv_twd: number
  margin_loan_twd: number
  margin_accrued_interest_twd: number
  margin_maintenance_ratio: number | null
  margin_buffer_to_130_pct: number | null
  pledge_collateral_mv_twd: number
  pledge_loan_twd: number
  pledge_accrued_interest_twd: number
  pledge_maintenance_ratio: number | null
  pledge_buffer_to_130_pct: number | null
  est_daily_interest_twd: number
  est_monthly_interest_twd: number
  is_alert: boolean
}

export interface LeverageRiskSummary {
  margin_holdings_mv_twd: number
  collateral_effective_mv_twd: number
  total_margin_loan_twd: number
  margin_accrued_interest_twd: number
  margin_maintenance_ratio: number | null
  margin_buffer_to_130_pct: number | null
  pledge_collateral_mv_twd: number
  total_pledge_loan_twd: number
  pledge_accrued_interest_twd: number
  pledge_maintenance_ratio: number | null
  pledge_buffer_to_130_pct: number | null
  total_accrued_interest_twd: number
  total_liabilities_twd: number
  effective_leverage: number | null
  est_daily_interest_twd: number
  est_monthly_interest_twd: number
  accounts: AccountRiskMetrics[]
  alerts: RiskAlert[]
}

export interface AllocationSlice {
  label: string
  value_twd: number
  pct: number
}

export interface PortfolioSummary {
  as_of: string
  usd_twd_rate: number
  quotes_updated_at: string
  total_market_value_twd: number
  total_liabilities_twd: number
  total_margin_loan_twd: number
  total_pledge_loan_twd: number
  total_accrued_interest_twd: number
  net_assets_twd: number
  remaining_cost_twd: number
  invested_capital_twd: number
  unrealized_pnl_twd: number
  est_sell_cost_twd?: number
  realized_pnl_twd: number
  total_dividends_twd: number
  total_pnl_excl_div_twd: number
  total_return_excl_div_pct: number
  total_pnl_incl_div_twd: number
  total_return_incl_div_pct: number
  day_change_twd: number
  day_change_pct: number
  day_change_date?: string
  risk: LeverageRiskSummary
  allocations: {
    market: AllocationSlice[]
    account: AllocationSlice[]
    symbol: AllocationSlice[]
    attribute: AllocationSlice[]
  }
  holdings: HoldingItem[]
}

export interface HistoryPoint {
  date: string
  total_market_value_twd: number
  total_debt_twd: number
  net_assets_twd: number
  invested_capital_twd: number
  return_excl_div_pct: number
  return_incl_div_pct: number
  nav_excl_div?: number
  nav_incl_div?: number
  daily_cash_flow_twd?: number
  cum_cash_dividends_twd?: number
  daily_pnl_twd?: number
  daily_pnl_incl_div_twd?: number
  daily_return_pct?: number
  daily_return_incl_div_pct?: number
  daily_paper_pnl_twd?: number
  daily_paper_return_pct?: number
  daily_mv_pnl_twd?: number
  daily_mv_return_pct?: number
}

export interface HistoryResponse {
  range_key: string
  starts_at_inception?: boolean
  points: HistoryPoint[]
}

export interface RealizedStatsBucket {
  period: string
  realized_pnl_twd: number
  dividend_twd: number
  total_twd: number
}

export interface RealizedStatsResponse {
  granularity: 'monthly' | 'yearly'
  buckets: RealizedStatsBucket[]
}

export interface BenchmarkPoint {
  date: string
  portfolio_return_pct: number
  benchmark_return_pct: number
  portfolio_value_twd: number
  shadow_value_twd: number
  excess_value_twd: number
  portfolio_drawdown_pct: number
  benchmark_drawdown_pct: number
  excess_return_pct: number
}

export interface BenchmarkResponse {
  benchmark_symbol: string
  benchmark_name: string
  range_key: string
  include_dividends: boolean
  methodology: string
  start_date: string | null
  end_date: string | null
  trading_days: number
  cash_flow_events_count: number
  portfolio_period_return_pct: number
  benchmark_period_return_pct: number
  alpha_pct: number
  portfolio_final_value_twd: number
  shadow_final_value_twd: number
  excess_value_twd: number
  net_invested_twd: number
  portfolio_profit_twd: number
  shadow_profit_twd: number
  portfolio_xirr_pct: number | null
  shadow_xirr_pct: number | null
  portfolio_cagr_pct: number | null
  benchmark_cagr_pct: number | null
  portfolio_max_drawdown_pct: number
  benchmark_max_drawdown_pct: number
  portfolio_volatility_pct: number | null
  benchmark_volatility_pct: number | null
  portfolio_sharpe: number | null
  benchmark_sharpe: number | null
  beta: number | null
  win_rate_pct: number | null
  tracking_error_pct: number | null
  information_ratio: number | null
  points: BenchmarkPoint[]
}

export interface ImportRowPreview {
  row_number: number
  record_kind: 'TRANSACTION' | 'DIVIDEND'
  data: Record<string, unknown>
  errors: string[]
}

export interface ImportPreviewResponse {
  total_rows: number
  valid_rows: number
  invalid_rows: number
  rows: ImportRowPreview[]
}

export interface ImportCommitResponse {
  imported_transactions: number
  imported_dividends: number
  errors: string[]
}

export interface AIConvertedRow {
  trade_date: string
  tx_type: string
  market: 'TW' | 'US'
  symbol: string
  name: string
  is_etf: boolean
  quantity: number
  price: number
  currency: 'TWD' | 'USD'
  fx_rate: number
  fee: number | null
  tax: number | null
  actual_twd_amount: number | null
  margin_ratio: number | null
  self_funded_amount: number | null
  loan_amount: number | null
  interest_rate: number | null
  collateral_haircut: number | null
  note: string
  errors: string[]
}

export interface AIParseResponse {
  engine_used: string
  summary: string
  detected_sources: string[]
  warnings: string[]
  total_rows: number
  valid_rows: number
  invalid_rows: number
  rows: AIConvertedRow[]
  standard_csv: string
}

export interface AppSettings {
  default_listed_haircut: number
  default_otc_haircut: number
  theme: 'dark' | 'light'
  color_scheme: 'tw' | 'us'
  display_currency: 'TWD' | 'USD' | 'NATIVE'
  cost_basis_method: 'FIFO' | 'AVG'
  include_accrued_interest: boolean
  quote_refresh_seconds: number
  default_history_range: '1M' | '3M' | '6M' | 'YTD' | '1Y' | 'ALL'
  default_allocation_tab: 'symbol' | 'market' | 'attribute'
  default_benchmark_symbol: string
  onboarding_broker_done: boolean
  onboarding_completed: boolean
  ai_provider: 'gemini' | 'openai_compatible'
  ai_model: string
  ai_base_url: string
  ai_api_key_configured: boolean
  ai_api_key_masked: string
  gemini_api_key_configured: boolean
}

export interface RestoreBackupResponse {
  restored_accounts: number
  restored_transactions: number
  restored_dividends: number
  message: string
}

export interface AITestResponse {
  ok: boolean
  provider: string
  model: string
  message: string
}

export interface StockSearchItem {
  symbol: string
  name: string
  market: 'TW' | 'US' | 'USER'
  is_etf: boolean
  exchange?: string | null
}

export interface LiveQuoteResponse {
  symbol: string
  name: string
  market: 'TW' | 'US'
  currency: 'TWD' | 'USD'
  price: number
  prev_close: number
  usd_twd_rate: number
  source: string
  updated_at: string
}

export interface PaperOrderCreate {
  side: 'BUY' | 'SELL'
  symbol: string
  name?: string | null
  market?: 'TW' | 'US' | null
  is_etf?: boolean | null
  quantity: number
  price?: number | null
  fx_rate?: number | null
  account_id?: number | null
  note?: string | null
}

export interface PaperOrderRead {
  id: string
  executed_at: string
  side: 'BUY' | 'SELL'
  market: 'TW' | 'US'
  symbol: string
  name: string
  is_etf: boolean
  quantity: number
  price: number
  currency: 'TWD' | 'USD'
  fx_rate: number
  fee: number
  tax: number
  total_twd: number
  realized_pnl_twd: number | null
  note: string
}

export interface PaperPortfolioMetrics {
  total_market_value_twd: number
  total_cost_twd: number
  total_est_sell_cost_twd: number
  unrealized_pnl_twd: number
  unrealized_return_pct: number
  day_change_twd: number
  day_change_pct: number
  holdings_count: number
  tw_weight_pct: number
  us_weight_pct: number
}

export type PaperHoldingStatus = 'UNCHANGED' | 'ADDED' | 'REDUCED' | 'NEW' | 'CLOSED'

export interface PaperHoldingRead {
  market: 'TW' | 'US'
  symbol: string
  name: string
  is_etf: boolean
  currency: 'TWD' | 'USD'
  status: PaperHoldingStatus
  baseline_quantity: number
  baseline_avg_cost_orig: number
  baseline_avg_cost_twd: number
  baseline_total_cost_twd: number
  baseline_market_value_twd: number
  baseline_unrealized_pnl_twd: number
  baseline_unrealized_return_pct: number
  baseline_weight_pct: number
  quantity: number
  avg_cost_orig: number
  avg_cost_twd: number
  total_cost_twd: number
  current_price: number
  prev_close: number
  fx_rate: number
  market_value_orig: number
  market_value_twd: number
  est_sell_fee_twd: number
  est_sell_tax_twd: number
  unrealized_pnl_twd: number
  unrealized_return_pct: number
  day_change_twd: number
  day_change_pct: number
  weight_pct: number
  delta_quantity: number
  delta_avg_cost_orig: number
  delta_avg_cost_pct: number
  delta_cost_twd: number
  delta_market_value_twd: number
  delta_unrealized_pnl_twd: number
  delta_unrealized_return_pct: number
  delta_weight_pct: number
  simulated_realized_pnl_twd: number
}

export interface PaperSummaryResponse {
  usd_twd_rate: number
  quotes_updated_at: string
  baseline: PaperPortfolioMetrics
  simulated: PaperPortfolioMetrics
  delta_market_value_twd: number
  delta_market_value_pct: number
  delta_cost_twd: number
  delta_unrealized_pnl_twd: number
  delta_unrealized_return_pct: number
  delta_day_change_twd: number
  total_buy_amount_twd: number
  total_sell_proceeds_twd: number
  net_cash_flow_twd: number
  simulated_realized_pnl_twd: number
  total_pnl_impact_twd: number
  total_orders_count: number
  changed_holdings_count: number
  closed_trades_count: number
  win_trades_count: number
  loss_trades_count: number
  warnings: string[]
  holdings: PaperHoldingRead[]
  orders: PaperOrderRead[]
}
