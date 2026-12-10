import { describe, expect, it } from 'vitest';
import {
  DEFAULT_RISK_CONFIG,
  type AccountSummary,
  type Position,
  type SymbolFilter,
  type TradeSignal,
} from '@bot/shared';
import { evaluateRisk } from '../risk/riskManager.js';

const SOL_FILTER: SymbolFilter = {
  symbol: 'SOLUSDT',
  baseAsset: 'SOL',
  quoteAsset: 'USDT',
  pricePrecision: 3,
  quantityPrecision: 1,
  tickSize: 0.001,
  stepSize: 0.1,
  minQty: 0.1,
  maxQty: 10_000,
  minNotional: 5,
  maxLeverage: 50,
};

function makeSignal(overrides: Partial<TradeSignal> = {}): TradeSignal {
  return {
    id: 'sig-1',
    symbol: 'SOLUSDT',
    action: 'LONG',
    regime: 'STRONG_TREND_UP',
    technicalScore: 76,
    newsScore: 40,
    compositeScore: 65,
    confidence: 78,
    entryPrice: 150,
    stopLoss: 147,
    takeProfit1: 153,
    takeProfit2: 155.4,
    takeProfit3: 159,
    riskRewardRatio: 3.0,
    atr: 1.8,
    executed: false,
    emergencyCloseRequired: false,
    reasons: ['Strong trend'],
    vetoReasons: [],
    createdAt: Date.now(),
    ...overrides,
  };
}

function makeAccount(overrides: Partial<AccountSummary> = {}): AccountSummary {
  return {
    mode: 'PAPER',
    walletBalance: 10_000,
    availableBalance: 10_000,
    isolatedMarginUsed: 0,
    unrealizedPnl: 0,
    totalEquity: 10_000,
    startingDayEquity: 10_000,
    dailyPnl: 0,
    dailyPnlPct: 0,
    dailyLossLimitPct: 5,
    circuitBreakerTripped: false,
    totalTrades: 0,
    winRatePct: 0,
    profitFactor: 0,
    ...overrides,
  };
}

function makeOpenPosition(symbol: string, side: 'LONG' | 'SHORT' = 'LONG'): Position {
  return {
    id: `pos-${symbol}`,
    mode: 'PAPER',
    symbol,
    side,
    status: 'OPEN',
    entryPrice: 100,
    markPrice: 100,
    quantity: 10,
    remainingQuantity: 10,
    leverage: 3,
    isolatedMargin: 333,
    stopLoss: 97,
    takeProfit1: 103,
    takeProfit2: 105.4,
    takeProfit3: 109,
    tp1Hit: false,
    tp2Hit: false,
    trailingActive: false,
    peakPrice: 100,
    entryAtr: 1.5,
    liquidationPrice: 67,
    unrealizedPnl: 0,
    realizedPnl: 0,
    feesPaid: 0.5,
    confidence: 75,
    entryReasons: [],
    closeReason: null,
    slOrderId: null,
    tpOrderId: null,
    openedAt: Date.now() - 10_000,
    closedAt: null,
  };
}

describe('Risk management engine', () => {
  it('sizes position by riskPerTradePct and stop-loss distance', () => {
    const res = evaluateRisk({
      signal: makeSignal(),
      account: makeAccount(),
      openPositions: [],
      symbolFilter: SOL_FILTER,
      recentClosedSymbolTimes: new Map(),
      riskConfig: DEFAULT_RISK_CONFIG,
      botState: { killSwitchActive: false, running: true },
      nowMs: Date.now(),
    });

    // Working capital cap = 500 USDT (lead copy trading setup).
    // Risk = 0.75% = 3.75 USDT. SL distance = 3/150 = 2%.
    // Desired notional = 3.75 / 0.02 = 187.5 USDT.
    // Max margin = 10% of 500 = 50 USDT. Leverage 2x => max notional = 100 USDT.
    // Target notional = min(187.5, 100) = 100 USDT.
    // Qty = 100 / 150 = 0.6 SOL. Required margin = 45 USDT (<= 50 USDT).
    expect(res.approved).toBe(true);
    expect(res.quantity).toBe(0.6);
    expect(res.requiredMarginUsdt).toBeLessThanOrEqual(51);
    expect(res.estimatedLiquidationPrice).toBeLessThan(147);
  });

  it('rejects entries when daily drawdown circuit breaker is tripped', () => {
    const res = evaluateRisk({
      signal: makeSignal(),
      account: makeAccount({
        totalEquity: 9400,
        startingDayEquity: 10_000,
        dailyPnl: -600,
        dailyPnlPct: -6,
        circuitBreakerTripped: true,
      }),
      openPositions: [],
      symbolFilter: SOL_FILTER,
      recentClosedSymbolTimes: new Map(),
      riskConfig: DEFAULT_RISK_CONFIG,
      botState: { killSwitchActive: false, running: true },
      nowMs: Date.now(),
    });

    expect(res.approved).toBe(false);
    expect(res.rejectionReason?.toLowerCase()).toContain('daily');
  });

  it('rejects duplicate symbol or exceeding same-direction correlation limit', () => {
    const dupRes = evaluateRisk({
      signal: makeSignal({ symbol: 'SOLUSDT' }),
      account: makeAccount(),
      openPositions: [makeOpenPosition('SOLUSDT', 'LONG')],
      symbolFilter: SOL_FILTER,
      recentClosedSymbolTimes: new Map(),
      riskConfig: DEFAULT_RISK_CONFIG,
      botState: { killSwitchActive: false, running: true },
      nowMs: Date.now(),
    });
    expect(dupRes.approved).toBe(false);

    const corrRes = evaluateRisk({
      signal: makeSignal({ symbol: 'SOLUSDT', action: 'LONG' }),
      account: makeAccount(),
      openPositions: [makeOpenPosition('BTCUSDT', 'LONG'), makeOpenPosition('ETHUSDT', 'LONG')],
      symbolFilter: SOL_FILTER,
      recentClosedSymbolTimes: new Map(),
      riskConfig: { ...DEFAULT_RISK_CONFIG, maxConcurrentPositions: 5, maxSameDirectionPositions: 2 },
      botState: { killSwitchActive: false, running: true },
      nowMs: Date.now(),
    });
    expect(corrRes.approved).toBe(false);
    expect(corrRes.rejectionReason?.toLowerCase()).toContain('direction');

    const unlockedRes = evaluateRisk({
      signal: makeSignal({ symbol: '1000PEPEUSDT', action: 'SHORT', confidence: 92 }),
      account: makeAccount(),
      openPositions: [makeOpenPosition('BTCUSDT', 'SHORT'), makeOpenPosition('ETHUSDT', 'SHORT')],
      symbolFilter: SOL_FILTER,
      recentClosedSymbolTimes: new Map(),
      riskConfig: {
        ...DEFAULT_RISK_CONFIG,
        maxConcurrentPositions: 5,
        maxSameDirectionPositions: 5,
      },
      botState: { killSwitchActive: false, running: true },
      nowMs: Date.now(),
    });
    expect(unlockedRes.approved).toBe(true);
  });

  it('enforces per-symbol regular and 4h losing-SL cooldown windows', () => {
    const now = Date.now();
    const res = evaluateRisk({
      signal: makeSignal({ symbol: 'SOLUSDT' }),
      account: makeAccount(),
      openPositions: [],
      symbolFilter: SOL_FILTER,
      recentClosedSymbolTimes: new Map([['SOLUSDT', now - 10 * 60_000]]),
      riskConfig: DEFAULT_RISK_CONFIG,
      botState: { killSwitchActive: false, running: true },
      nowMs: now,
    });

    expect(res.approved).toBe(false);
    expect(res.rejectionReason?.toLowerCase()).toContain('cooldown');

    // After 150m (> 90m normal cooldown), a symbol that closed via losing SL must still stay cooled down until 240m
    const lossCooldownRes = evaluateRisk({
      signal: makeSignal({ symbol: 'NEARUSDT' }),
      account: makeAccount(),
      openPositions: [],
      symbolFilter: SOL_FILTER,
      recentClosedSymbolTimes: new Map([['NEARUSDT', now - 150 * 60_000]]),
      recentLossSymbolTimes: new Map([['NEARUSDT', now - 150 * 60_000]]),
      riskConfig: DEFAULT_RISK_CONFIG,
      botState: { killSwitchActive: false, running: true },
      nowMs: now,
    });
    expect(lossCooldownRes.approved).toBe(false);
    expect(lossCooldownRes.rejectionReason?.toLowerCase()).toContain('loss cooldown');
  });

  it('enforces per-cycle, 20m same-side gap pacing, and blocks stacking while same-side trade is underwater', async () => {
    const { evaluateCorrelationPacing } = await import('../risk/riskManager.js');
    const now = Date.now();

    // Already opened 1 LONG this scan cycle -> block second LONG burst in same cycle
    expect(evaluateCorrelationPacing('LONG', [], 1, now)).toMatch(/cycle/i);

    // Existing LONG opened only 5 minutes ago (< 20m) -> block stacking correlated entries across adjacent cycles
    const freshLong = {
      ...makeOpenPosition('NEARUSDT', 'LONG'),
      openedAt: now - 5 * 60_000,
      isolatedMargin: 50,
      unrealizedPnl: 0.2,
    };
    expect(evaluateCorrelationPacing('LONG', [freshLong], 0, now)).toMatch(/20m/i);

    // Existing open LONG (>= 20m old) is currently red > 1.5% ROE -> block stacking more LONGs
    const redLong = {
      ...makeOpenPosition('ETHUSDT', 'LONG'),
      openedAt: now - 30 * 60_000,
      isolatedMargin: 50,
      unrealizedPnl: -1.1, // -2.2% ROE
    };
    expect(evaluateCorrelationPacing('LONG', [redLong], 0, now)).toMatch(/under pressure|losing|drawdown/i);

    // Existing LONG >= 20m old & healthy/green -> allow next cycle's LONG
    const greenLong = {
      ...makeOpenPosition('ETHUSDT', 'LONG'),
      openedAt: now - 30 * 60_000,
      isolatedMargin: 50,
      unrealizedPnl: 1.4,
    };
    expect(evaluateCorrelationPacing('LONG', [greenLong], 0, now, 0)).toBeNull();

    // Cross-direction whipsaw pacing: SHORT blocked within 12m of a fresh LONG open, or in same cycle
    expect(evaluateCorrelationPacing('SHORT', [freshLong], 0, now, 0)).toMatch(/12m/i);
    expect(evaluateCorrelationPacing('SHORT', [], 0, now, 1)).toMatch(/cycle/i);
  });

  it('applies conviction-tiered sizing probes and 15m global post-SL whipsaw cooldown', () => {
    const now = Date.now();
    const highConv = evaluateRisk({
      signal: makeSignal({ regime: 'STRONG_TREND_UP', confidence: 78 }),
      account: makeAccount(),
      openPositions: [],
      symbolFilter: SOL_FILTER,
      recentClosedSymbolTimes: new Map(),
      riskConfig: { ...DEFAULT_RISK_CONFIG, defaultLeverage: 5 },
      botState: { killSwitchActive: false, running: true },
      nowMs: now,
    });
    const probeConv = evaluateRisk({
      signal: makeSignal({ regime: 'RANGING', confidence: 72, reasons: ['Range mean-reversion'] }),
      account: makeAccount(),
      openPositions: [],
      symbolFilter: SOL_FILTER,
      recentClosedSymbolTimes: new Map(),
      riskConfig: { ...DEFAULT_RISK_CONFIG, defaultLeverage: 5 },
      botState: { killSwitchActive: false, running: true },
      nowMs: now,
    });
    expect(highConv.approved).toBe(true);
    expect(probeConv.approved).toBe(true);
    expect(probeConv.riskUsdt).toBeLessThan(highConv.riskUsdt * 0.65);

    // Another symbol hit hard SL 5m ago -> 15m market whipsaw pause blocks new entries
    const whipsawBlocked = evaluateRisk({
      signal: makeSignal({ symbol: 'SOLUSDT' }),
      account: makeAccount(),
      openPositions: [],
      symbolFilter: SOL_FILTER,
      recentClosedSymbolTimes: new Map([['BNBUSDT', now - 5 * 60_000]]),
      recentLossSymbolTimes: new Map([['BNBUSDT', now - 5 * 60_000]]),
      riskConfig: DEFAULT_RISK_CONFIG,
      botState: { killSwitchActive: false, running: true },
      nowMs: now,
    });
    expect(whipsawBlocked.approved).toBe(false);
    expect(whipsawBlocked.rejectionReason?.toLowerCase()).toContain('whipsaw cooldown');
  });
});
