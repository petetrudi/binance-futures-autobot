import {
  DEFAULT_RISK_CONFIG,
  type AccountSummary,
  type Position,
  type RiskConfig,
  type RiskEvaluation,
  type SymbolFilter,
  type TradeSignal,
} from '@bot/shared';
import { formatQuantity, meetsMinNotional } from '../market/precision.js';

export interface RiskEvaluationInput {
  signal: TradeSignal;
  account: AccountSummary;
  openPositions: Position[];
  symbolFilter: SymbolFilter;
  recentClosedSymbolTimes: Map<string, number>;
  recentLossSymbolTimes?: Map<string, number>;
  dailySlLossCount?: number;
  maxDailySlLosses?: number;
  riskConfig?: RiskConfig;
  botState: { killSwitchActive: boolean; running: boolean };
  nowMs?: number;
}

function reject(reason: string, leverage: number): RiskEvaluation {
  return {
    approved: false,
    rejectionReason: reason,
    quantity: 0,
    notionalUsdt: 0,
    requiredMarginUsdt: 0,
    leverage,
    riskUsdt: 0,
    rewardUsdt: 0,
    estimatedLiquidationPrice: 0,
  };
}

/**
 * Estimates isolated margin liquidation price accounting for maintenance margin rate (~0.5%).
 */
export function estimateIsolatedLiquidationPrice(
  entryPrice: number,
  leverage: number,
  side: 'LONG' | 'SHORT',
): number {
  const mmr = 0.005;
  const marginRatio = Math.max(1 / Math.max(leverage, 1) - mmr, 0.01);
  if (side === 'LONG') {
    return Math.max(0, entryPrice * (1 - marginRatio));
  }
  return entryPrice * (1 + marginRatio);
}

export type ConvictionTier = 'TIER_S' | 'TIER_A' | 'TIER_B';

function inferConvictionTier(signal: TradeSignal): ConvictionTier {
  const isMeanReversion = signal.reasons.some((r) =>
    /mean-reversion|exhaustion/i.test(r),
  );
  if (isMeanReversion || signal.regime === 'RANGING' || signal.regime === 'HIGH_VOLATILITY_CHOP') {
    return 'TIER_B';
  }
  if (signal.convictionTier) {
    return signal.convictionTier;
  }
  const isStrongTrend =
    signal.regime === 'STRONG_TREND_UP' || signal.regime === 'STRONG_TREND_DOWN';
  const adxOkS = signal.adx14 === undefined || signal.adx14 >= 28;
  const chopOkS = signal.choppiness14 === undefined || signal.choppiness14 <= 45;
  const volOkS = signal.volumeRatio === undefined || signal.volumeRatio >= 1.35;
  const btcOkS = signal.btcAligned !== false;
  if (isStrongTrend && signal.confidence >= 85 && adxOkS && chopOkS && volOkS && btcOkS) {
    return 'TIER_S';
  }
  const adxOkA = signal.adx14 === undefined || signal.adx14 >= 25;
  const chopOkA = signal.choppiness14 === undefined || signal.choppiness14 <= 50;
  if (isStrongTrend && signal.confidence >= 80 && adxOkA && chopOkA) {
    return 'TIER_A';
  }
  return 'TIER_B';
}

/**
 * Resolves dynamic isolated leverage (3x-10x) and risk multiplier from conviction tier,
 * stop-loss distance (to preserve liquidation cushion), and liquidity, clamped by maxAllowedLeverage.
 */
export function resolveDynamicLeverageAndRisk(
  signal: TradeSignal,
  stopDistPct: number,
  maxAllowedLeverage: number,
): { tier: ConvictionTier; leverage: number; riskMultiplier: number } {
  const tier = inferConvictionTier(signal);
  let targetLeverage = 3;
  let riskMultiplier = 0.5;

  if (tier === 'TIER_S') {
    riskMultiplier = 1.0;
    const liquidFor10x =
      signal.quoteVolume24h === undefined || signal.quoteVolume24h >= 30_000_000;
    if (stopDistPct <= 0.025 && liquidFor10x) {
      targetLeverage = 10;
    } else if (stopDistPct <= 0.032) {
      targetLeverage = 7;
    } else {
      targetLeverage = 5;
    }
  } else if (tier === 'TIER_A') {
    riskMultiplier = 0.75;
    targetLeverage = stopDistPct <= 0.032 ? 7 : 5;
  } else {
    riskMultiplier = 0.5;
    targetLeverage = stopDistPct <= 0.03 && signal.regime !== 'RANGING' ? 5 : 3;
  }

  const leverage = Math.max(1, Math.min(targetLeverage, Math.max(1, maxAllowedLeverage)));
  return { tier, leverage, riskMultiplier };
}

/**
 * Returns the conviction risk multiplier (1.0x TIER_S, 0.75x TIER_A, 0.50x TIER_B).
 */
export function computeConvictionRiskMultiplier(signal: TradeSignal): number {
  return resolveDynamicLeverageAndRisk(signal, 0.02, 10).riskMultiplier;
}

/**
 * Enforces Sniper entry pacing: max 1 entry per cycle, >= 60m same-direction gap,
 * >= 45m cross-direction gap, and blocks stacking while same-side ROE <= -1.5%.
 */
export function evaluateCorrelationPacing(
  side: 'LONG' | 'SHORT',
  openPositions: Position[],
  openedThisCycleCount: number,
  nowMs = Date.now(),
  openedTotalThisCycle = openedThisCycleCount,
): string | null {
  if (openedThisCycleCount >= 1) {
    return 'Cycle pacing: max 1 new same-direction entry per scan';
  }
  if (openedTotalThisCycle >= 1) {
    return 'Cycle pacing: max 1 new position entry per scan cycle';
  }
  const minSameSideGapMs = 60 * 60_000;
  const tooSoonSameSide = openPositions.some(
    (p) => p.side === side && nowMs - p.openedAt < minSameSideGapMs,
  );
  if (tooSoonSameSide) {
    return `Correlation pacing: waiting 60m cooldown after recent ${side} entry`;
  }
  const minAnySideGapMs = 45 * 60_000;
  const tooSoonAnySide = openPositions.some(
    (p) => nowMs - p.openedAt < minAnySideGapMs,
  );
  if (tooSoonAnySide) {
    return 'Whipsaw pacing: waiting 45m cooldown after recent position open';
  }
  const hasUnderPressure = openPositions.some(
    (p) =>
      p.side === side &&
      p.isolatedMargin > 0 &&
      p.unrealizedPnl / p.isolatedMargin <= -0.015,
  );
  if (hasUnderPressure) {
    return 'Correlation guard: existing same-direction position under pressure';
  }
  return null;
}

/**
 * Enforces portfolio circuit breakers, daily SL stops, correlation caps, cooldowns,
 * and dynamic conviction leverage/sizing.
 */
export function evaluateRisk({
  signal,
  account,
  openPositions,
  symbolFilter,
  recentClosedSymbolTimes,
  recentLossSymbolTimes,
  dailySlLossCount,
  maxDailySlLosses,
  riskConfig = DEFAULT_RISK_CONFIG,
  botState,
  nowMs = Date.now(),
}: RiskEvaluationInput): RiskEvaluation {
  const maxAllowedLeverage = Math.min(riskConfig.defaultLeverage, symbolFilter.maxLeverage);

  if (botState.killSwitchActive || !botState.running) {
    return reject('Bot is paused or kill switch is active', maxAllowedLeverage);
  }

  if (signal.action === 'HOLD') {
    return reject('Signal action is HOLD', maxAllowedLeverage);
  }

  if (account.circuitBreakerTripped || account.dailyPnlPct <= -riskConfig.maxDailyLossPct) {
    return reject(
      `Daily loss circuit breaker reached (${account.dailyPnlPct.toFixed(2)}% <= -${riskConfig.maxDailyLossPct}%)`,
      maxAllowedLeverage,
    );
  }

  const maxSlLosses = maxDailySlLosses ?? 2;
  const slLossesToday = dailySlLossCount ?? 0;
  if (slLossesToday >= maxSlLosses) {
    return reject(
      `Daily SL guard reached (${slLossesToday}/${maxSlLosses} losing SL exits today) — pausing new entries until next UTC day`,
      maxAllowedLeverage,
    );
  }

  if (openPositions.length >= riskConfig.maxConcurrentPositions) {
    return reject(
      `Max concurrent positions reached (${openPositions.length}/${riskConfig.maxConcurrentPositions})`,
      maxAllowedLeverage,
    );
  }

  if (openPositions.some((p) => p.symbol === signal.symbol)) {
    return reject(`Already holding an open position on ${signal.symbol}`, maxAllowedLeverage);
  }

  const sameDirCount = openPositions.filter((p) => p.side === signal.action).length;
  if (sameDirCount >= riskConfig.maxSameDirectionPositions) {
    return reject(
      `Max same-direction exposure reached (${sameDirCount}/${riskConfig.maxSameDirectionPositions} ${signal.action})`,
      maxAllowedLeverage,
    );
  }

  const lastLossClosed = recentLossSymbolTimes?.get(signal.symbol);
  if (lastLossClosed !== undefined) {
    const lossCooldownMs = Math.max(riskConfig.symbolCooldownMinutes * 2.5, 240) * 60_000;
    const remainingLossMs = lossCooldownMs - (nowMs - lastLossClosed);
    if (remainingLossMs > 0) {
      const mins = Math.ceil(remainingLossMs / 60_000);
      return reject(
        `${signal.symbol} in loss cooldown for ${mins}m after previous losing SL exit`,
        maxAllowedLeverage,
      );
    }
  }

  // Global post-SL pause: prevent immediate revenge/whipsaw entries on other coins for 15m after any hard SL exit
  if (recentLossSymbolTimes && recentLossSymbolTimes.size > 0) {
    const mostRecentLossAt = Math.max(...recentLossSymbolTimes.values());
    const globalSlCooldownMs = 15 * 60_000;
    const remainingGlobalMs = globalSlCooldownMs - (nowMs - mostRecentLossAt);
    if (remainingGlobalMs > 0) {
      const mins = Math.ceil(remainingGlobalMs / 60_000);
      return reject(
        `Market whipsaw cooldown: waiting ${mins}m after recent SL exit`,
        maxAllowedLeverage,
      );
    }
  }

  const lastClosed = recentClosedSymbolTimes.get(signal.symbol);
  if (lastClosed !== undefined) {
    const cooldownMs = riskConfig.symbolCooldownMinutes * 60_000;
    const remainingMs = cooldownMs - (nowMs - lastClosed);
    if (remainingMs > 0) {
      const mins = Math.ceil(remainingMs / 60_000);
      return reject(
        `${signal.symbol} in cooldown for ${mins}m after previous exit`,
        maxAllowedLeverage,
      );
    }
  }

  const entry = signal.entryPrice;
  const stopDist = Math.abs(entry - signal.stopLoss);
  if (entry <= 0 || stopDist <= 0) {
    return reject('Invalid entry or stop-loss distance', maxAllowedLeverage);
  }

  const stopDistPct = stopDist / entry;
  const { leverage, riskMultiplier: convictionMultiplier } = resolveDynamicLeverageAndRisk(
    signal,
    stopDistPct,
    maxAllowedLeverage,
  );
  const capitalCap =
    riskConfig.maxAccountCapitalUsdt && riskConfig.maxAccountCapitalUsdt > 0
      ? riskConfig.maxAccountCapitalUsdt
      : undefined;

  const effectiveEquity = capitalCap
    ? Math.min(Math.max(0, account.totalEquity), capitalCap)
    : Math.max(0, account.totalEquity);

  const effectiveAvailable = capitalCap
    ? Math.min(Math.max(0, account.availableBalance), capitalCap)
    : Math.max(0, account.availableBalance);

  const riskBudgetUsdt =
    effectiveEquity * (riskConfig.riskPerTradePct / 100) * convictionMultiplier;
  const desiredNotional = riskBudgetUsdt / stopDistPct;

  const maxMarginUsdt = Math.min(
    effectiveAvailable * 0.9,
    effectiveEquity * (riskConfig.maxMarginPerTradePct / 100),
  );
  const maxNotionalByMargin = maxMarginUsdt * leverage;
  const targetNotional = Math.min(desiredNotional, maxNotionalByMargin);

  const quantity = formatQuantity(targetNotional / entry, symbolFilter);
  if (quantity <= 0 || !meetsMinNotional(quantity, entry, symbolFilter)) {
    return reject(
      `Sized quantity below ${symbolFilter.symbol} minNotional (${symbolFilter.minNotional} USDT)`,
      leverage,
    );
  }

  const actualNotional = quantity * entry;
  const requiredMarginUsdt = actualNotional / leverage;
  const feeBuffer = actualNotional * ((riskConfig.takerFeePct * 2) / 100);
  // Reserve a 5% initial-margin cushion to avoid Binance -2019 during concurrent slot rotation
  if (requiredMarginUsdt * 1.05 + feeBuffer > account.availableBalance) {
    return reject('Insufficient available margin balance', leverage);
  }

  const riskUsdt = quantity * stopDist;
  const rewardUsdt = quantity * Math.abs(signal.takeProfit3 - entry);
  const estimatedLiquidationPrice = estimateIsolatedLiquidationPrice(
    entry,
    leverage,
    signal.action,
  );

  return {
    approved: true,
    rejectionReason: null,
    quantity,
    notionalUsdt: actualNotional,
    requiredMarginUsdt,
    leverage,
    riskUsdt,
    rewardUsdt,
    estimatedLiquidationPrice,
  };
}
