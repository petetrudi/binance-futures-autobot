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
      signal: makeSignal({ confidence: 76 }),
      account: makeAccount(),
      openPositions: [],
      symbolFilter: SOL_FILTER,
      recentClosedSymbolTimes: new Map(),
      riskConfig: DEFAULT_RISK_CONFIG,
      botState: { killSwitchActive: false, running: true },
      nowMs: Date.now(),
    });

    // Working capital cap = 500 USDT.
    // Signal confidence 76 (< 78) resolves to TIER_B (0.50x risk = $2.50, 5x isolated).
    // SL distance = 3/150 = 2%. Desired notional = 2.50 / 0.02 = 125 USDT.
    // Max margin = 10% of 500 = 50 USDT; at 5x max notional = 250 USDT => qty = 125/150 = 0.8 SOL.
    expect(res.approved).toBe(true);
    expect(res.leverage).toBe(5);
    expect(res.quantity).toBe(0.8);
    expect(res.requiredMarginUsdt).toBeLessThanOrEqual(50);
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

  it('enforces per-cycle, 60m same-side & 45m cross-side gap pacing, and blocks stacking while underwater', async () => {
    const { evaluateCorrelationPacing } = await import('../risk/riskManager.js');
    const now = Date.now();

    // Already opened 1 LONG this scan cycle -> block second LONG burst in same cycle
    expect(evaluateCorrelationPacing('LONG', [], 1, now)).toMatch(/cycle/i);

    // Existing LONG opened only 10 minutes ago (< 60m) -> block stacking same-direction entries
    const freshLong = {
      ...makeOpenPosition('NEARUSDT', 'LONG'),
      openedAt: now - 10 * 60_000,
      isolatedMargin: 50,
      unrealizedPnl: 0.2,
    };
    expect(evaluateCorrelationPacing('LONG', [freshLong], 0, now)).toMatch(/60m/i);

    // Cross-direction Sniper whipsaw pacing: SHORT blocked within 45m of a fresh LONG open, or in same cycle
    expect(evaluateCorrelationPacing('SHORT', [freshLong], 0, now, 0)).toMatch(/45m/i);
    expect(evaluateCorrelationPacing('SHORT', [], 0, now, 1)).toMatch(/cycle/i);

    // Existing open LONG (>= 60m old) is currently red > 1.5% ROE -> block stacking more LONGs
    const redLong = {
      ...makeOpenPosition('ETHUSDT', 'LONG'),
      openedAt: now - 70 * 60_000,
      isolatedMargin: 50,
      unrealizedPnl: -1.1, // -2.2% ROE
    };
    expect(evaluateCorrelationPacing('LONG', [redLong], 0, now)).toMatch(/under pressure|losing|drawdown/i);

    // Existing LONG >= 60m old & healthy/green -> allow next cycle's LONG
    const greenLong = {
      ...makeOpenPosition('ETHUSDT', 'LONG'),
      openedAt: now - 70 * 60_000,
      isolatedMargin: 50,
      unrealizedPnl: 1.4,
    };
    expect(evaluateCorrelationPacing('LONG', [greenLong], 0, now, 0)).toBeNull();
  });

  it('scales dynamic leverage 3x-10x by conviction tier, SL distance, liquidity, user cap, and enforces daily SL guard', () => {
    const now = Date.now();

    // 1. Calibrated TIER_S (confidence 83, adx 26, chop 48, vol 1.25) with tight SL <= 2.5% -> 10x leverage and 1.0x risk
    const tierS = evaluateRisk({
      signal: makeSignal({
        confidence: 83,
        adx14: 26,
        choppiness14: 48,
        volumeRatio: 1.25,
        entryPrice: 150,
        stopLoss: 147, // 2.0% SL
        quoteVolume24h: 120_000_000,
      }),
      account: makeAccount(),
      openPositions: [],
      symbolFilter: SOL_FILTER,
      recentClosedSymbolTimes: new Map(),
      riskConfig: DEFAULT_RISK_CONFIG,
      botState: { killSwitchActive: false, running: true },
      nowMs: now,
    });
    expect(tierS.approved).toBe(true);
    expect(tierS.leverage).toBe(10);
    expect(tierS.riskUsdt).toBeGreaterThan(4.5);

    // 2. TIER_S with wider SL (3.0%) auto-downshifts from 10x to 7x to preserve liquidation cushion
    const tierSWideSl = evaluateRisk({
      signal: makeSignal({
        convictionTier: 'TIER_S',
        confidence: 87,
        entryPrice: 150,
        stopLoss: 145.5, // 3.0% SL
        quoteVolume24h: 120_000_000,
      }),
      account: makeAccount(),
      openPositions: [],
      symbolFilter: SOL_FILTER,
      recentClosedSymbolTimes: new Map(),
      riskConfig: DEFAULT_RISK_CONFIG,
      botState: { killSwitchActive: false, running: true },
      nowMs: now,
    });
    expect(tierSWideSl.approved).toBe(true);
    expect(tierSWideSl.leverage).toBe(7);

    // 3. Calibrated TIER_A (confidence 78, adx 24, chop 52) with SL <= 3.2% -> 7x leverage and 0.75x risk (~$3.75)
    const tierA = evaluateRisk({
      signal: makeSignal({
        confidence: 78,
        adx14: 24,
        choppiness14: 52,
        entryPrice: 150,
        stopLoss: 147,
      }),
      account: makeAccount(),
      openPositions: [],
      symbolFilter: SOL_FILTER,
      recentClosedSymbolTimes: new Map(),
      riskConfig: DEFAULT_RISK_CONFIG,
      botState: { killSwitchActive: false, running: true },
      nowMs: now,
    });
    expect(tierA.approved).toBe(true);
    expect(tierA.leverage).toBe(7);
    expect(tierA.riskUsdt).toBeGreaterThan(3.0);
    expect(tierA.riskUsdt).toBeLessThan(tierS.riskUsdt);

    // 4. TIER_B with wide SL (3.6%) -> drops to 3x leverage and 0.50x risk (~$2.50)
    const tierBWide = evaluateRisk({
      signal: makeSignal({
        convictionTier: 'TIER_B',
        confidence: 76,
        entryPrice: 150,
        stopLoss: 144.6, // 3.6% SL
      }),
      account: makeAccount(),
      openPositions: [],
      symbolFilter: SOL_FILTER,
      recentClosedSymbolTimes: new Map(),
      riskConfig: DEFAULT_RISK_CONFIG,
      botState: { killSwitchActive: false, running: true },
      nowMs: now,
    });
    expect(tierBWide.approved).toBe(true);
    expect(tierBWide.leverage).toBe(3);
    expect(tierBWide.riskUsdt).toBeLessThan(tierA.riskUsdt * 0.78);

    // 5. Lower user defaultLeverage cap (e.g. 5x) clamps TIER_S cleanly to 5x
    const capped = evaluateRisk({
      signal: makeSignal({ convictionTier: 'TIER_S', confidence: 88, quoteVolume24h: 90_000_000 }),
      account: makeAccount(),
      openPositions: [],
      symbolFilter: SOL_FILTER,
      recentClosedSymbolTimes: new Map(),
      riskConfig: { ...DEFAULT_RISK_CONFIG, defaultLeverage: 5 },
      botState: { killSwitchActive: false, running: true },
      nowMs: now,
    });
    expect(capped.approved).toBe(true);
    expect(capped.leverage).toBe(5);

    // 6. Another symbol hit hard SL 5m ago -> 15m global market whipsaw pause blocks new entries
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

    // 7. Daily hard-SL stop (>= 2 SL exits today) pauses further entries for the UTC day
    const dailySlStopped = evaluateRisk({
      signal: makeSignal({ symbol: 'ETHUSDT', convictionTier: 'TIER_S', confidence: 90 }),
      account: makeAccount(),
      openPositions: [],
      symbolFilter: SOL_FILTER,
      recentClosedSymbolTimes: new Map(),
      dailySlLossCount: 2,
      riskConfig: DEFAULT_RISK_CONFIG,
      botState: { killSwitchActive: false, running: true },
      nowMs: now,
    });
    expect(dailySlStopped.approved).toBe(false);
    expect(dailySlStopped.rejectionReason?.toLowerCase()).toContain('daily sl guard');
  });
});
