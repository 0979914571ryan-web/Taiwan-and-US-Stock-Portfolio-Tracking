import type { Account, HoldingItem, PortfolioSummary } from '../types/api'

const EPS = 1e-8

export interface FeeConfig {
  market: 'TW' | 'US'
  isEtf: boolean
  isDayTrade: boolean
  twFeeRate: number
  twFeeDiscount: number
  twMinFee: number
  twOddLotMinFee: number
  twTaxRate: number
  twEtfTaxRate: number
  usFeeFree: boolean
  usFeeRate: number
  usMinFee: number
}

export const DEFAULT_TW_FEE_CONFIG: FeeConfig = {
  market: 'TW',
  isEtf: false,
  isDayTrade: false,
  twFeeRate: 0.001425,
  twFeeDiscount: 0.28,
  twMinFee: 20,
  twOddLotMinFee: 1,
  twTaxRate: 0.003,
  twEtfTaxRate: 0.001,
  usFeeFree: false,
  usFeeRate: 0.0015,
  usMinFee: 15,
}

export function buildFeeConfigFromAccount(
  account: Account | null | undefined,
  market: 'TW' | 'US',
  isEtf = false,
  isDayTrade = false
): FeeConfig {
  if (!account) {
    return {
      ...DEFAULT_TW_FEE_CONFIG,
      market,
      isEtf,
      isDayTrade: market === 'TW' ? isDayTrade : false,
    }
  }
  return {
    market,
    isEtf,
    isDayTrade: market === 'TW' ? isDayTrade : false,
    twFeeRate: account.tw_fee_rate ?? 0.001425,
    twFeeDiscount: account.tw_fee_discount ?? 0.28,
    twMinFee: account.tw_min_fee ?? 20,
    twOddLotMinFee: account.tw_odd_lot_min_fee ?? 1,
    twTaxRate: account.tw_tax_rate ?? 0.003,
    twEtfTaxRate: account.tw_etf_tax_rate ?? 0.001,
    usFeeFree: Boolean(account.us_fee_free),
    usFeeRate: account.us_fee_rate ?? 0.0015,
    usMinFee: account.us_min_fee ?? 15,
  }
}

export function inferIsTwEtf(symbol: string, market: 'TW' | 'US'): boolean {
  if (market !== 'TW') return false
  const clean = symbol.trim().toUpperCase().replace(/\.TWO?$/, '')
  return clean.startsWith('00')
}

/**
 * Calculate brokerage fee and securities transaction tax in native currency,
 * matching backend/app/services/accounting.py rules.
 */
export function calculateTradeFeeAndTax(
  side: 'BUY' | 'SELL',
  quantity: number,
  price: number,
  cfg: FeeConfig
): { fee: number; tax: number } {
  const notional = Math.max(0, quantity * price)
  if (!Number.isFinite(notional) || notional <= EPS) {
    return { fee: 0, tax: 0 }
  }

  if (cfg.market === 'TW') {
    const rawFee = notional * Math.max(0, cfg.twFeeRate) * Math.max(0, cfg.twFeeDiscount)
    const floorFee = Math.floor(rawFee + 1e-9)
    const isOddLot = quantity > 0 && quantity < 1000
    const minFee = Math.max(0, isOddLot ? cfg.twOddLotMinFee : cfg.twMinFee)
    const fee = Math.max(minFee, floorFee)

    if (side === 'SELL') {
      const baseTaxRate = cfg.isEtf
        ? Math.max(0, cfg.twEtfTaxRate)
        : cfg.isDayTrade
          ? Math.max(0, cfg.twTaxRate) / 2
          : Math.max(0, cfg.twTaxRate)
      const tax = Math.floor(notional * baseTaxRate + 1e-9)
      return { fee, tax }
    }
    return { fee, tax: 0 }
  }

  // US market
  if (cfg.usFeeFree) {
    return { fee: 0, tax: 0 }
  }
  const rawUsFee = Math.max(Math.max(0, cfg.usMinFee), notional * Math.max(0, cfg.usFeeRate))
  const fee = Math.round(rawUsFee * 100) / 100
  return { fee, tax: 0 }
}

export interface SingleTradeInput {
  market: 'TW' | 'US'
  positionType: 'CASH' | 'MARGIN'
  quantity: number
  buyPrice: number
  sellPrice: number
  buyFxRate: number
  sellFxRate: number
  feeConfig: FeeConfig
  includeBuyFee: boolean
  overrideBuyFeeOrig?: number | null
  marginLoanRatio: number // e.g. 0.60 (融資 6 成、自備 4 成)
  customMarginLoanTwd?: number | null
  marginAnnualRate: number // e.g. 0.0625
  holdingDays: number
}

export interface SingleTradeResult {
  buyNotionalOrig: number
  buyFeeOrig: number
  buyTotalOrig: number
  buyTotalTwd: number
  loanTwd: number
  selfFundedTwd: number
  marginInterestTwd: number
  sellNotionalOrig: number
  sellFeeOrig: number
  sellTaxOrig: number
  sellNetOrig: number
  sellNetTwd: number
  netPnlOrig: number
  netPnlTwd: number
  priceOnlyPnlTwd: number
  fxPnlTwd: number
  totalFrictionOrig: number
  totalFrictionTwd: number
  frictionPctOfBuy: number
  capitalBaseTwd: number
  roiPct: number
  grossRoiPct: number
  priceChangePct: number
  breakevenPrice: number
  breakevenGapPct: number
}

function evaluateTradeAtSellPrice(
  input: SingleTradeInput,
  sellPrice: number
): Omit<SingleTradeResult, 'breakevenPrice' | 'breakevenGapPct'> {
  const qty = Math.max(0, Number.isFinite(input.quantity) ? input.quantity : 0)
  const buyPrice = Math.max(0, Number.isFinite(input.buyPrice) ? input.buyPrice : 0)
  const safeSell = Math.max(0, Number.isFinite(sellPrice) ? sellPrice : 0)
  const isMargin = input.market === 'TW' && input.positionType === 'MARGIN'
  const buyFx = input.market === 'US' ? (input.buyFxRate > 0 ? input.buyFxRate : 32) : 1
  const sellFx = input.market === 'US' ? (input.sellFxRate > 0 ? input.sellFxRate : buyFx) : 1

  const effectiveCfg: FeeConfig = {
    ...input.feeConfig,
    market: input.market,
    isDayTrade: input.market === 'TW' && !isMargin ? input.feeConfig.isDayTrade : false,
  }

  const buyNotionalOrig = qty * buyPrice
  const buyFeeOrig = !input.includeBuyFee
    ? 0
    : input.overrideBuyFeeOrig !== undefined &&
        input.overrideBuyFeeOrig !== null &&
        Number.isFinite(input.overrideBuyFeeOrig) &&
        input.overrideBuyFeeOrig >= 0
      ? input.overrideBuyFeeOrig
      : calculateTradeFeeAndTax('BUY', qty, buyPrice, effectiveCfg).fee
  const buyTotalOrig = buyNotionalOrig + buyFeeOrig
  const buyTotalTwd = buyTotalOrig * buyFx

  let loanTwd = 0
  let selfFundedTwd = buyTotalTwd
  let marginInterestTwd = 0
  if (isMargin && buyNotionalOrig > EPS) {
    if (
      input.customMarginLoanTwd !== undefined &&
      input.customMarginLoanTwd !== null &&
      Number.isFinite(input.customMarginLoanTwd) &&
      input.customMarginLoanTwd >= 0
    ) {
      loanTwd = Math.min(buyNotionalOrig, input.customMarginLoanTwd)
    } else {
      const rawLoan = buyNotionalOrig * Math.max(0, Math.min(0.9, input.marginLoanRatio))
      // Taiwan brokerage convention: margin loan rounds down to nearest 1,000 TWD when >= 1,000
      loanTwd = rawLoan >= 1000 ? Math.floor(rawLoan / 1000) * 1000 : Math.floor(rawLoan)
    }
    selfFundedTwd = Math.max(0, buyTotalTwd - loanTwd)
    const days = Math.max(0, Number.isFinite(input.holdingDays) ? input.holdingDays : 0)
    const rate = Math.max(0, Number.isFinite(input.marginAnnualRate) ? input.marginAnnualRate : 0)
    marginInterestTwd = Math.round(loanTwd * rate * (days / 365))
  }

  const sellNotionalOrig = qty * safeSell
  const { fee: sellFeeOrig, tax: sellTaxOrig } = calculateTradeFeeAndTax(
    'SELL',
    qty,
    safeSell,
    effectiveCfg
  )
  const sellNetOrig = sellNotionalOrig - sellFeeOrig - sellTaxOrig
  const sellNetTwd = sellNetOrig * sellFx - marginInterestTwd

  const netPnlTwd = sellNetTwd - buyTotalTwd
  const netPnlOrig =
    input.market === 'US'
      ? sellNetOrig - buyTotalOrig
      : sellNetOrig - buyTotalOrig - marginInterestTwd

  const priceOnlyPnlTwd = (sellNetOrig - buyTotalOrig) * buyFx - marginInterestTwd
  const fxPnlTwd = input.market === 'US' ? sellNetOrig * (sellFx - buyFx) : 0

  const totalFrictionOrig =
    buyFeeOrig + sellFeeOrig + sellTaxOrig + (input.market === 'TW' ? marginInterestTwd : 0)
  const totalFrictionTwd =
    buyFeeOrig * buyFx + (sellFeeOrig + sellTaxOrig) * sellFx + marginInterestTwd
  const frictionPctOfBuy = buyTotalTwd > EPS ? (totalFrictionTwd / buyTotalTwd) * 100 : 0

  const capitalBaseTwd = isMargin && selfFundedTwd > EPS ? selfFundedTwd : buyTotalTwd
  const roiPct = capitalBaseTwd > EPS ? (netPnlTwd / capitalBaseTwd) * 100 : 0
  const grossRoiPct = buyTotalTwd > EPS ? (netPnlTwd / buyTotalTwd) * 100 : 0
  const priceChangePct = buyPrice > EPS ? ((safeSell - buyPrice) / buyPrice) * 100 : 0

  return {
    buyNotionalOrig,
    buyFeeOrig,
    buyTotalOrig,
    buyTotalTwd,
    loanTwd,
    selfFundedTwd,
    marginInterestTwd,
    sellNotionalOrig,
    sellFeeOrig,
    sellTaxOrig,
    sellNetOrig,
    sellNetTwd,
    netPnlOrig,
    netPnlTwd,
    priceOnlyPnlTwd,
    fxPnlTwd,
    totalFrictionOrig,
    totalFrictionTwd,
    frictionPctOfBuy,
    capitalBaseTwd,
    roiPct,
    grossRoiPct,
    priceChangePct,
  }
}

/**
 * Exact binary search for the minimum sell price yielding netPnlTwd >= targetPnlTwd.
 * Handles piecewise min-fee floors, Taiwan tax rounding, margin interest, and FX differences.
 */
export function solveSellPriceForTargetPnlTwd(
  input: SingleTradeInput,
  targetPnlTwd: number
): number | null {
  if (input.quantity <= EPS || input.buyPrice <= EPS) return null

  const atZero = evaluateTradeAtSellPrice(input, 0)
  if (atZero.netPnlTwd >= targetPnlTwd) return 0

  let lo = 0
  let hi = Math.max(input.buyPrice * 2, 100)
  let guard = 0
  while (evaluateTradeAtSellPrice(input, hi).netPnlTwd < targetPnlTwd && guard < 40) {
    hi *= 2
    guard += 1
    if (hi > 1e11) return null
  }

  for (let i = 0; i < 64; i += 1) {
    const mid = (lo + hi) / 2
    if (evaluateTradeAtSellPrice(input, mid).netPnlTwd >= targetPnlTwd) {
      hi = mid
    } else {
      lo = mid
    }
  }
  return hi
}

export function simulateSingleTrade(input: SingleTradeInput): SingleTradeResult {
  const base = evaluateTradeAtSellPrice(input, input.sellPrice)
  const breakeven = solveSellPriceForTargetPnlTwd(input, 0) ?? 0
  const breakevenGapPct =
    input.buyPrice > EPS && breakeven > 0 ? ((breakeven - input.buyPrice) / input.buyPrice) * 100 : 0

  return {
    ...base,
    breakevenPrice: breakeven,
    breakevenGapPct,
  }
}

export interface LadderRow {
  pctFromBuy: number
  label: string
  sellPrice: number
  sellNetTwd: number
  netPnlOrig: number
  netPnlTwd: number
  roiPct: number
  isBreakeven?: boolean
  isLimitUp?: boolean
  isLimitDown?: boolean
}

export function buildPriceLadder(
  input: SingleTradeInput,
  pctSteps: number[] = [-30, -20, -15, -10, -5, 0, 5, 10, 15, 20, 30, 50]
): LadderRow[] {
  if (input.quantity <= EPS || input.buyPrice <= EPS) return []
  return pctSteps.map((pct) => {
    const sellPrice = Math.max(0, input.buyPrice * (1 + pct / 100))
    const res = evaluateTradeAtSellPrice(input, sellPrice)
    return {
      pctFromBuy: pct,
      label: pct === 0 ? '買進原價' : `${pct > 0 ? '+' : ''}${pct}%`,
      sellPrice,
      sellNetTwd: res.sellNetTwd,
      netPnlOrig: res.netPnlOrig,
      netPnlTwd: res.netPnlTwd,
      roiPct: res.roiPct,
      isLimitUp: input.market === 'TW' && pct === 10,
      isLimitDown: input.market === 'TW' && pct === -10,
    }
  })
}

// ===== Portfolio-Wide What-If Simulator =====

export interface PortfolioSimHoldingRow {
  key: string
  holding: HoldingItem
  shockPct: number
  simPrice: number
  simFx: number
  simMvOrig: number
  simMvTwd: number
  mvDeltaTwd: number
  simSellCostTwd: number
  simUnrealizedPnlTwd: number
  pnlDeltaTwd: number
  simReturnPct: number
}

export interface PortfolioSimResult {
  rows: PortfolioSimHoldingRow[]
  currentTotalMvTwd: number
  simTotalMvTwd: number
  totalMvDeltaTwd: number
  totalMvDeltaPct: number
  currentNetAssetsTwd: number
  simNetAssetsTwd: number
  currentUnrealizedPnlTwd: number
  simUnrealizedPnlTwd: number
  unrealizedPnlDeltaTwd: number
  simTotalPnlExclDivTwd: number
  simTotalReturnExclDivPct: number
  simMarginRatio: number | null
  simPledgeRatio: number | null
}

function floorPct2(val: number): number {
  return Math.floor(val * 100 + 1e-9) / 100
}

export function holdingRowKey(h: HoldingItem): string {
  return `${h.account_id}-${h.symbol}-${h.position_type}`
}

export function simulatePortfolio(params: {
  summary: PortfolioSummary
  accountsById: Map<number, Account>
  mode: 'market' | 'custom'
  twShockPct: number
  usShockPct: number
  simUsdTwdRate: number
  customTargetPrices: Record<string, number>
}): PortfolioSimResult {
  const { summary, accountsById, mode, twShockPct, usShockPct, simUsdTwdRate, customTargetPrices } =
    params
  const safeFx = simUsdTwdRate > 0 ? simUsdTwdRate : summary.usd_twd_rate || 32

  let simTotalMvTwd = 0
  let simUnrealizedPnlTwd = 0
  let simMarginMvTwd = 0
  let simCollEffMvTwd = 0
  let simPledgeMvTwd = 0

  const rows: PortfolioSimHoldingRow[] = summary.holdings.map((h) => {
    const key = holdingRowKey(h)
    let simPrice: number
    let shockPct: number

    if (mode === 'custom' && customTargetPrices[key] !== undefined && Number.isFinite(customTargetPrices[key])) {
      simPrice = Math.max(0, customTargetPrices[key])
      shockPct = h.current_price > EPS ? ((simPrice - h.current_price) / h.current_price) * 100 : 0
    } else {
      shockPct = mode === 'market' ? (h.market === 'US' ? usShockPct : twShockPct) : 0
      simPrice = Math.max(0, h.current_price * (1 + shockPct / 100))
    }

    const simFx = h.market === 'US' ? safeFx : 1
    const simMvOrig = h.quantity * simPrice
    const simMvTwd = simMvOrig * simFx
    const mvDeltaTwd = simMvTwd - h.market_value_twd

    const acct = accountsById.get(h.account_id)
    const feeCfg = buildFeeConfigFromAccount(acct, h.market, inferIsTwEtf(h.symbol, h.market), false)
    const { fee: sellFeeOrig, tax: sellTaxOrig } = calculateTradeFeeAndTax(
      'SELL',
      h.quantity,
      simPrice,
      feeCfg
    )
    const simSellCostTwd = (sellFeeOrig + sellTaxOrig) * simFx
    const marginInterest = h.position_type === 'MARGIN' ? h.accrued_interest_twd : 0
    const simUnrealized = simMvTwd - simSellCostTwd - h.total_cost_twd - marginInterest
    const pnlDeltaTwd = simUnrealized - h.unrealized_pnl_twd

    const retBaseTwd =
      h.position_type === 'MARGIN' && h.total_cost_twd - h.margin_loan_twd > EPS
        ? h.total_cost_twd - h.margin_loan_twd
        : h.total_cost_twd
    const simReturnPct = retBaseTwd > EPS ? (simUnrealized / retBaseTwd) * 100 : 0

    simTotalMvTwd += simMvTwd
    simUnrealizedPnlTwd += simUnrealized

    if (h.position_type === 'MARGIN') {
      simMarginMvTwd += simMvTwd
    }
    if (h.collateral_locked_qty > 0) {
      simCollEffMvTwd += h.collateral_locked_qty * simPrice * simFx * h.collateral_haircut
    }
    if (h.pledge_locked_qty > 0) {
      simPledgeMvTwd += h.pledge_locked_qty * simPrice * simFx
    }

    return {
      key,
      holding: h,
      shockPct,
      simPrice,
      simFx,
      simMvOrig,
      simMvTwd,
      mvDeltaTwd,
      simSellCostTwd,
      simUnrealizedPnlTwd: simUnrealized,
      pnlDeltaTwd,
      simReturnPct,
    }
  })

  const currentTotalMvTwd = summary.total_market_value_twd
  const totalMvDeltaTwd = simTotalMvTwd - currentTotalMvTwd
  const totalMvDeltaPct = currentTotalMvTwd > EPS ? (totalMvDeltaTwd / currentTotalMvTwd) * 100 : 0
  const currentNetAssetsTwd = summary.net_assets_twd
  const simNetAssetsTwd = simTotalMvTwd - summary.total_liabilities_twd
  const currentUnrealizedPnlTwd = summary.unrealized_pnl_twd
  const unrealizedPnlDeltaTwd = simUnrealizedPnlTwd - currentUnrealizedPnlTwd
  const simTotalPnlExclDivTwd = summary.realized_pnl_twd + simUnrealizedPnlTwd
  const simTotalReturnExclDivPct =
    summary.invested_capital_twd > EPS
      ? (simTotalPnlExclDivTwd / summary.invested_capital_twd) * 100
      : 0

  const marginLoan = summary.risk.total_margin_loan_twd
  const pledgeLoan = summary.risk.total_pledge_loan_twd
  const simMarginRatio =
    marginLoan > EPS ? floorPct2(((simMarginMvTwd + simCollEffMvTwd) / marginLoan) * 100) : null
  const simPledgeRatio =
    pledgeLoan > EPS ? floorPct2((simPledgeMvTwd / pledgeLoan) * 100) : null

  return {
    rows,
    currentTotalMvTwd,
    simTotalMvTwd,
    totalMvDeltaTwd,
    totalMvDeltaPct,
    currentNetAssetsTwd,
    simNetAssetsTwd,
    currentUnrealizedPnlTwd,
    simUnrealizedPnlTwd,
    unrealizedPnlDeltaTwd,
    simTotalPnlExclDivTwd,
    simTotalReturnExclDivPct,
    simMarginRatio,
    simPledgeRatio,
  }
}

// ===== Averaging (DCA / 攤平) & Partial Sell (減碼鎖利) Simulator =====

export interface AveragingInput {
  market: 'TW' | 'US'
  existingQty: number
  existingAvgPrice: number
  addQty: number
  addPrice: number
  feeConfig: FeeConfig
  fxRate: number
  desiredTargetAvgPrice?: number | null
}

export interface AveragingResult {
  existingCostOrig: number
  addNotionalOrig: number
  addBuyFeeOrig: number
  addTotalCashOrig: number
  addTotalCashTwd: number
  newTotalQty: number
  newAvgPrice: number
  newAvgCostInclFee: number
  avgPriceDelta: number
  avgPriceChangePct: number
  breakevenSellPrice: number
  neededGainFromAddPricePct: number
  // Reverse solver: shares & budget needed to reach desiredTargetAvgPrice
  reversePossible: boolean
  reverseReason?: string
  reverseNeededQty: number | null
  reverseNeededCashOrig: number | null
  reverseNeededCashTwd: number | null
}

export function simulateAveraging(input: AveragingInput): AveragingResult {
  const existingQty = Math.max(0, input.existingQty)
  const existingAvgPrice = Math.max(0, input.existingAvgPrice)
  const addQty = Math.max(0, input.addQty)
  const addPrice = Math.max(0, input.addPrice)
  const fx = input.market === 'US' ? (input.fxRate > 0 ? input.fxRate : 32) : 1

  const existingCostOrig = existingQty * existingAvgPrice
  const existingBuyFee = calculateTradeFeeAndTax('BUY', existingQty, existingAvgPrice, input.feeConfig).fee
  const addNotionalOrig = addQty * addPrice
  const addBuyFeeOrig = calculateTradeFeeAndTax('BUY', addQty, addPrice, input.feeConfig).fee
  const addTotalCashOrig = addNotionalOrig + addBuyFeeOrig
  const addTotalCashTwd = addTotalCashOrig * fx

  const newTotalQty = existingQty + addQty
  const newAvgPrice =
    newTotalQty > EPS ? (existingCostOrig + addNotionalOrig) / newTotalQty : 0
  const newAvgCostInclFee =
    newTotalQty > EPS
      ? (existingCostOrig + existingBuyFee + addNotionalOrig + addBuyFeeOrig) / newTotalQty
      : 0

  const avgPriceDelta = existingAvgPrice > EPS ? newAvgPrice - existingAvgPrice : 0
  const avgPriceChangePct =
    existingAvgPrice > EPS ? (avgPriceDelta / existingAvgPrice) * 100 : 0

  const breakevenSellPrice =
    newTotalQty > EPS && newAvgPrice > EPS
      ? solveSellPriceForTargetPnlTwd(
          {
            market: input.market,
            positionType: 'CASH',
            quantity: newTotalQty,
            buyPrice: newAvgPrice,
            sellPrice: newAvgPrice,
            buyFxRate: fx,
            sellFxRate: fx,
            feeConfig: input.feeConfig,
            includeBuyFee: true,
            overrideBuyFeeOrig: existingBuyFee + addBuyFeeOrig,
            marginLoanRatio: 0,
            marginAnnualRate: 0,
            holdingDays: 0,
          },
          0
        ) ?? newAvgPrice
      : 0

  const neededGainFromAddPricePct =
    addPrice > EPS && breakevenSellPrice > 0
      ? ((breakevenSellPrice - addPrice) / addPrice) * 100
      : 0

  // Reverse solver: solve existingQty * existingAvg + Q * addPrice = (existingQty + Q) * target
  let reversePossible = false
  let reverseReason: string | undefined
  let reverseNeededQty: number | null = null
  let reverseNeededCashOrig: number | null = null
  let reverseNeededCashTwd: number | null = null

  const target = input.desiredTargetAvgPrice
  if (target !== undefined && target !== null && Number.isFinite(target) && target > 0) {
    if (existingQty <= EPS || existingAvgPrice <= EPS || addPrice <= EPS) {
      reverseReason = '請先輸入有效的原持倉與加碼價格'
    } else if (Math.abs(addPrice - existingAvgPrice) <= EPS) {
      reverseReason = '加碼價與原均價相同，無法改變均價'
    } else {
      const denom = target - addPrice
      const numer = existingQty * (existingAvgPrice - target)
      if (denom === 0 || numer / denom <= 0) {
        reverseReason =
          addPrice < existingAvgPrice
            ? `目標均價需介於加碼價 (${addPrice.toFixed(2)}) 與原均價 (${existingAvgPrice.toFixed(2)}) 之間`
            : `目標均價需介於原均價 (${existingAvgPrice.toFixed(2)}) 與加碼價 (${addPrice.toFixed(2)}) 之間`
      } else {
        const rawQty = numer / denom
        const neededQty = input.market === 'TW' ? Math.ceil(rawQty) : Number(rawQty.toFixed(4))
        const fee = calculateTradeFeeAndTax('BUY', neededQty, addPrice, input.feeConfig).fee
        const cashOrig = neededQty * addPrice + fee
        reversePossible = true
        reverseNeededQty = neededQty
        reverseNeededCashOrig = cashOrig
        reverseNeededCashTwd = cashOrig * fx
      }
    }
  }

  return {
    existingCostOrig,
    addNotionalOrig,
    addBuyFeeOrig,
    addTotalCashOrig,
    addTotalCashTwd,
    newTotalQty,
    newAvgPrice,
    newAvgCostInclFee,
    avgPriceDelta,
    avgPriceChangePct,
    breakevenSellPrice,
    neededGainFromAddPricePct,
    reversePossible,
    reverseReason,
    reverseNeededQty,
    reverseNeededCashOrig,
    reverseNeededCashTwd,
  }
}

export interface PartialSellInput {
  market: 'TW' | 'US'
  existingQty: number
  existingAvgPrice: number
  sellQty: number
  sellPrice: number
  feeConfig: FeeConfig
  fxRate: number
}

export interface PartialSellResult {
  sellNotionalOrig: number
  sellFeeOrig: number
  sellTaxOrig: number
  sellNetProceedsOrig: number
  sellNetProceedsTwd: number
  soldCostBasisOrig: number
  realizedPnlOrig: number
  realizedPnlTwd: number
  realizedRoiPct: number
  remainingQty: number
  remainingBookCostOrig: number
  effectiveRemainingUnitCost: number | null // (remainingBookCost - realizedPnl) / remainingQty; <= 0 means zero-cost shares!
  costRecoveryPct: number // net proceeds / total original cost * 100
}

export function simulatePartialSell(input: PartialSellInput): PartialSellResult {
  const existingQty = Math.max(0, input.existingQty)
  const existingAvgPrice = Math.max(0, input.existingAvgPrice)
  const sellQty = Math.min(existingQty, Math.max(0, input.sellQty))
  const sellPrice = Math.max(0, input.sellPrice)
  const fx = input.market === 'US' ? (input.fxRate > 0 ? input.fxRate : 32) : 1

  const totalBuyFeeOrig = calculateTradeFeeAndTax(
    'BUY',
    existingQty,
    existingAvgPrice,
    input.feeConfig
  ).fee
  const totalBookCostOrig = existingQty * existingAvgPrice + totalBuyFeeOrig
  const sellRatio = existingQty > EPS ? sellQty / existingQty : 0
  const soldCostBasisOrig = totalBookCostOrig * sellRatio

  const sellNotionalOrig = sellQty * sellPrice
  const { fee: sellFeeOrig, tax: sellTaxOrig } = calculateTradeFeeAndTax(
    'SELL',
    sellQty,
    sellPrice,
    input.feeConfig
  )
  const sellNetProceedsOrig = sellNotionalOrig - sellFeeOrig - sellTaxOrig
  const sellNetProceedsTwd = sellNetProceedsOrig * fx

  const realizedPnlOrig = sellNetProceedsOrig - soldCostBasisOrig
  const realizedPnlTwd = realizedPnlOrig * fx
  const realizedRoiPct = soldCostBasisOrig > EPS ? (realizedPnlOrig / soldCostBasisOrig) * 100 : 0

  const remainingQty = Math.max(0, existingQty - sellQty)
  const remainingBookCostOrig = Math.max(0, totalBookCostOrig - soldCostBasisOrig)
  // After applying realized gains/losses to remaining shares:
  // net remaining cash at risk = totalBookCostOrig - sellNetProceedsOrig
  const netCashAtRiskOrig = totalBookCostOrig - sellNetProceedsOrig
  const effectiveRemainingUnitCost =
    remainingQty > EPS ? netCashAtRiskOrig / remainingQty : null
  const costRecoveryPct =
    totalBookCostOrig > EPS ? (sellNetProceedsOrig / totalBookCostOrig) * 100 : 0

  return {
    sellNotionalOrig,
    sellFeeOrig,
    sellTaxOrig,
    sellNetProceedsOrig,
    sellNetProceedsTwd,
    soldCostBasisOrig,
    realizedPnlOrig,
    realizedPnlTwd,
    realizedRoiPct,
    remainingQty,
    remainingBookCostOrig,
    effectiveRemainingUnitCost,
    costRecoveryPct,
  }
}
