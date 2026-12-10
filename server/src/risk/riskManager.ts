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

/**
 * Scales per-trade risk budget by signal conviction & regime so marginal/ranging
 * entries act as smaller probes (~0.41% risk) while high-conviction aligned trends take full 1.0x size.
 */
export function computeConvictionRiskMultiplier(signal: TradeSignal): number {
  const isMeanReversion = signal.reasons.some((r) =>
    /mean-reversion|exhaustion/i.test(r),
  );
  if (signal.regime === 'RANGING' || signal.confidence < 75 || isMeanReversion) {
    return 0.55;
  }
  if (
    (signal.regime === 'STRONG_TREND_UP' || signal.regime === 'STRONG_TREND_DOWN') &&
    signal.confidence >= 76
  ) {
    return 1.0;
  }
  return 0.75;
}

/**
 * Prevents stacking multiple entries in one scan cycle, rapid-fire cross-direction
 * whipsaw entries (< 12m apart), correlated same-direction bets (< 20m apart), or
 * stacking while any existing same-side position is suffering >1.5% ROE drawdown.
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
  const minSameSideGapMs = 20 * 60_000;
  const tooSoonSameSide = openPositions.some(
    (p) => p.side === side && nowMs - p.openedAt < minSameSideGapMs,
  );
  if (tooSoonSameSide) {
    return `Correlation pacing: waiting 20m cooldown after recent ${side} entry`;
  }
  const minAnySideGapMs = 12 * 60_000;
  const tooSoonAnySide = openPositions.some(
    (p) => nowMs - p.openedAt < minAnySideGapMs,
  );
  if (tooSoonAnySide) {
    return 'Whipsaw pacing: waiting 12m cooldown after recent position open';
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
 * Enforces portfolio circuit breakers, correlation caps, cooldowns, and ATR-based position sizing.
 */
export function evaluateRisk({
  signal,
  account,
  openPositions,
  symbolFilter,
  recentClosedSymbolTimes,
  recentLossSymbolTimes,
  riskConfig = DEFAULT_RISK_CONFIG,
  botState,
  nowMs = Date.now(),
}: RiskEvaluationInput): RiskEvaluation {
  const leverage = Math.min(riskConfig.defaultLeverage, symbolFilter.maxLeverage);

  if (botState.killSwitchActive || !botState.running) {
    return reject('Bot is paused or kill switch is active', leverage);
  }

  if (signal.action === 'HOLD') {
    return reject('Signal action is HOLD', leverage);
  }

  if (account.circuitBreakerTripped || account.dailyPnlPct <= -riskConfig.maxDailyLossPct) {
    return reject(
      `Daily loss circuit breaker reached (${account.dailyPnlPct.toFixed(2)}% <= -${riskConfig.maxDailyLossPct}%)`,
      leverage,
    );
  }

  if (openPositions.length >= riskConfig.maxConcurrentPositions) {
    return reject(
      `Max concurrent positions reached (${openPositions.length}/${riskConfig.maxConcurrentPositions})`,
      leverage,
    );
  }

  if (openPositions.some((p) => p.symbol === signal.symbol)) {
    return reject(`Already holding an open position on ${signal.symbol}`, leverage);
  }

  const sameDirCount = openPositions.filter((p) => p.side === signal.action).length;
  if (sameDirCount >= riskConfig.maxSameDirectionPositions) {
    return reject(
      `Max same-direction exposure reached (${sameDirCount}/${riskConfig.maxSameDirectionPositions} ${signal.action})`,
      leverage,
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
        leverage,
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
        leverage,
      );
    }
  }

  const lastClosed = recentClosedSymbolTimes.get(signal.symbol);
  if (lastClosed !== undefined) {
    const cooldownMs = riskConfig.symbolCooldownMinutes * 60_000;
    const remainingMs = cooldownMs - (nowMs - lastClosed);
    if (remainingMs > 0) {
      const mins = Math.ceil(remainingMs / 60_000);
      return reject(`${signal.symbol} in cooldown for ${mins}m after previous exit`, leverage);
    }
  }

  const entry = signal.entryPrice;
  const stopDist = Math.abs(entry - signal.stopLoss);
  if (entry <= 0 || stopDist <= 0) {
    return reject('Invalid entry or stop-loss distance', leverage);
  }

  const stopDistPct = stopDist / entry;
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

  const convictionMultiplier = computeConvictionRiskMultiplier(signal);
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
