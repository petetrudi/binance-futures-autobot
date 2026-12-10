import { describe, expect, it } from 'vitest';
import {
  DEFAULT_STRATEGY_CONFIG,
  type CoinNewsContext,
  type Position,
  type SymbolFilter,
} from '@bot/shared';
import {
  evaluatePositionTick,
  isAdverseBlackSwanExit,
  resolvePartialCloseQuantity,
} from '../execution/positionLifecycle.js';

function makePosition(overrides: Partial<Position> = {}): Position {
  return {
    id: 'pos-1',
    mode: 'PAPER',
    symbol: 'ETHUSDT',
    side: 'LONG',
    status: 'OPEN',
    entryPrice: 2000,
    markPrice: 2000,
    quantity: 1,
    remainingQuantity: 1,
    leverage: 3,
    isolatedMargin: 666.67,
    stopLoss: 1960,
    takeProfit1: 2040,
    takeProfit2: 2072,
    takeProfit3: 2120,
    tp1Hit: false,
    tp2Hit: false,
    trailingActive: false,
    peakPrice: 2000,
    entryAtr: 20,
    liquidationPrice: 1340,
    unrealizedPnl: 0,
    realizedPnl: 0,
    feesPaid: 1,
    confidence: 80,
    entryReasons: ['Aligned uptrend'],
    closeReason: null,
    slOrderId: null,
    tpOrderId: null,
    openedAt: 1_000_000,
    closedAt: null,
    ...overrides,
  };
}

const NEUTRAL_NEWS: CoinNewsContext = {
  symbol: 'ETHUSDT',
  newsScore: 0,
  articleCount: 0,
  coinSpecificCount: 0,
  hasRecentHighImpact: false,
  hasBlackSwanAlert: false,
  dominantSentiment: 'NEUTRAL',
  headlineSummaries: [],
};

const BTC_FILTER: SymbolFilter = {
  symbol: 'BTCUSDT',
  baseAsset: 'BTC',
  quoteAsset: 'USDT',
  pricePrecision: 1,
  quantityPrecision: 3,
  tickSize: 0.1,
  stepSize: 0.001,
  minQty: 0.001,
  maxQty: 1000,
  minNotional: 5,
  maxLeverage: 50,
};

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

describe('Position lifecycle 3-TP state machine', () => {
  it('triggers PARTIAL_TP1 (55% of initial qty) and moves stop-loss to break-even with fee buffer', () => {
    const pos = makePosition();
    const decision = evaluatePositionTick(
      pos,
      2045,
      20,
      NEUTRAL_NEWS,
      1_100_000,
      DEFAULT_STRATEGY_CONFIG,
    );

    expect(decision.type).toBe('PARTIAL_TP1');
    if (decision.type !== 'PARTIAL_TP1') throw new Error('Expected PARTIAL_TP1');
    expect(decision.closeQuantityTarget).toBeCloseTo(0.55, 4);
    expect(decision.newStopLoss).toBeGreaterThan(pos.entryPrice);
    expect(decision.activateTrailing).toBe(false);
  });

  it('holds at break-even SL between TP1 and TP2 without activating trailing prematurely', () => {
    const pos = makePosition({
      tp1Hit: true,
      tp2Hit: false,
      trailingActive: false,
      remainingQuantity: 0.45,
      stopLoss: 2003,
      peakPrice: 2055,
    });
    const decision = evaluatePositionTick(
      pos,
      2065,
      20,
      NEUTRAL_NEWS,
      1_150_000,
      DEFAULT_STRATEGY_CONFIG,
    );

    expect(decision.type).toBe('HOLD');
  });

  it('triggers PARTIAL_TP2 (25% of initial qty), moves SL to TP1, and activates trailing', () => {
    const pos = makePosition({
      tp1Hit: true,
      tp2Hit: false,
      trailingActive: false,
      remainingQuantity: 0.45,
      stopLoss: 2003,
      peakPrice: 2065,
    });
    const decision = evaluatePositionTick(
      pos,
      2075,
      20,
      NEUTRAL_NEWS,
      1_200_000,
      DEFAULT_STRATEGY_CONFIG,
    );

    expect(decision.type).toBe('PARTIAL_TP2');
    if (decision.type !== 'PARTIAL_TP2') throw new Error('Expected PARTIAL_TP2');
    expect(decision.closeQuantityTarget).toBeCloseTo(0.25, 4);
    expect(decision.newStopLoss).toBe(pos.takeProfit1);
    expect(decision.activateTrailing).toBe(true);
  });

  it('ratchets trailing stop behind peak price after TP2 without dropping below TP1', () => {
    const pos = makePosition({
      tp1Hit: true,
      tp2Hit: true,
      trailingActive: true,
      remainingQuantity: 0.25,
      stopLoss: 2040,
      peakPrice: 2090,
    });
    const decision = evaluatePositionTick(
      pos,
      2105,
      20,
      NEUTRAL_NEWS,
      1_250_000,
      DEFAULT_STRATEGY_CONFIG,
    );

    expect(decision.type).toBe('UPDATE_TRAILING_SL');
    if (decision.type !== 'UPDATE_TRAILING_SL') throw new Error('Expected UPDATE_TRAILING_SL');
    // peak = 2105, trail = 1.2 * 20 = 24 => new SL = 2081 (> TP1 2040)
    expect(decision.newStopLoss).toBeCloseTo(2081, 2);
    expect(decision.activateTrailing).toBe(true);
  });

  it('tightens stop-loss to -0.45R (+0.75R trigger) before TP1 instead of choking winners at entry BE', () => {
    const pos = makePosition({
      takeProfit1: 2040, // 1.0R * 40
      takeProfit2: 2068,
      takeProfit3: 2104,
    });
    // +0.525R should HOLD so normal noise does not choke the trade early
    expect(
      evaluatePositionTick(pos, 2021, 20, NEUTRAL_NEWS, 1_040_000, DEFAULT_STRATEGY_CONFIG).type,
    ).toBe('HOLD');

    const deRisk = evaluatePositionTick(
      pos,
      2031, // +0.775R move (>= 0.75R)
      20,
      NEUTRAL_NEWS,
      1_050_000,
      DEFAULT_STRATEGY_CONFIG,
    );
    expect(deRisk.type).toBe('UPDATE_TRAILING_SL');
    if (deRisk.type !== 'UPDATE_TRAILING_SL') throw new Error('Expected UPDATE_TRAILING_SL');
    expect(deRisk.activateTrailing).toBe(false);
    // SL tightens from 1960 (-1.0R) to 1982 (-0.45R), staying below entry 2000 so retests do not whip out
    expect(deRisk.newStopLoss).toBeCloseTo(1982, 1);
    expect(deRisk.newStopLoss).toBeLessThan(pos.entryPrice);

    // Subsequent pre-TP1 ticks after tightening should HOLD cleanly without looping
    const afterLock = evaluatePositionTick(
      { ...pos, stopLoss: deRisk.newStopLoss, peakPrice: deRisk.updatedPeakPrice },
      2028,
      20,
      NEUTRAL_NEWS,
      1_060_000,
      DEFAULT_STRATEGY_CONFIG,
    );
    expect(afterLock.type).toBe('HOLD');

    // Coarse tickSize (e.g. WLFIUSDT 0.0001) must NOT loop when SL is already beyond step-down target
    const wlfiShort = makePosition({
      symbol: 'WLFIUSDT',
      side: 'SHORT',
      entryPrice: 0.0132,
      markPrice: 0.0129,
      stopLoss: 0.0132,
      takeProfit1: 0.0129,
      takeProfit2: 0.0127,
      takeProfit3: 0.0124,
      peakPrice: 0.01295,
    });
    const wlfiTick = evaluatePositionTick(
      wlfiShort,
      0.01295,
      0.0002,
      NEUTRAL_NEWS,
      1_070_000,
      DEFAULT_STRATEGY_CONFIG,
      0.0001,
    );
    expect(wlfiTick.type).toBe('HOLD');
  });

  it('triggers CLOSE_SL when stop-loss is breached', () => {
    const pos = makePosition();
    const decision = evaluatePositionTick(
      pos,
      1958,
      20,
      NEUTRAL_NEWS,
      1_100_000,
      DEFAULT_STRATEGY_CONFIG,
    );

    expect(decision.type).toBe('CLOSE_SL');
  });

  it('triggers CLOSE_TP3 when final take-profit target is reached', () => {
    const pos = makePosition({ tp1Hit: true, tp2Hit: true, remainingQuantity: 0.2 });
    const decision = evaluatePositionTick(
      pos,
      2122,
      20,
      NEUTRAL_NEWS,
      1_300_000,
      DEFAULT_STRATEGY_CONFIG,
    );

    expect(decision.type).toBe('CLOSE_TP3');
  });

  it('triggers EMERGENCY_CLOSE on Black Swan negative news for open LONG', () => {
    const pos = makePosition();
    const decision = evaluatePositionTick(
      pos,
      2005,
      20,
      {
        ...NEUTRAL_NEWS,
        newsScore: -90,
        hasRecentHighImpact: true,
        hasBlackSwanAlert: true,
        dominantSentiment: 'BEARISH',
      },
      1_100_000,
      DEFAULT_STRATEGY_CONFIG,
    );

    expect(decision.type).toBe('EMERGENCY_CLOSE');
  });

  it('does not trigger directional Black Swan exit when news direction favors an open SHORT', () => {
    const shortPos = makePosition({
      symbol: 'TRXUSDT',
      side: 'SHORT',
      entryPrice: 0.25,
      markPrice: 0.25,
      stopLoss: 0.258,
      takeProfit1: 0.242,
      takeProfit2: 0.236,
      takeProfit3: 0.226,
      peakPrice: 0.25,
      entryAtr: 0.005,
    });
    const bearishMacroBlackSwan: CoinNewsContext = {
      symbol: 'TRXUSDT',
      newsScore: -80,
      articleCount: 4,
      coinSpecificCount: 0,
      hasRecentHighImpact: true,
      hasBlackSwanAlert: true,
      dominantSentiment: 'BEARISH',
      headlineSummaries: ['[CRITICAL] Bearish macro event'],
    };

    expect(isAdverseBlackSwanExit('SHORT', bearishMacroBlackSwan)).toBe(false);
    expect(isAdverseBlackSwanExit('LONG', { ...bearishMacroBlackSwan, newsScore: -32 })).toBe(
      false,
    );
    expect(isAdverseBlackSwanExit('LONG', bearishMacroBlackSwan)).toBe(true);

    const decision = evaluatePositionTick(
      shortPos,
      0.249,
      0.005,
      bearishMacroBlackSwan,
      1_100_000,
      DEFAULT_STRATEGY_CONFIG,
    );
    expect(decision.type).toBe('HOLD');

    const bullishShortAdverse: CoinNewsContext = {
      ...bearishMacroBlackSwan,
      newsScore: 65,
      dominantSentiment: 'BULLISH',
    };
    expect(isAdverseBlackSwanExit('SHORT', bullishShortAdverse)).toBe(true);
    expect(
      evaluatePositionTick(
        shortPos,
        0.251,
        0.005,
        bullishShortAdverse,
        1_100_000,
        DEFAULT_STRATEGY_CONFIG,
      ).type,
    ).toBe('EMERGENCY_CLOSE');
  });

  it('splits 50% / 30% / 20% cleanly on normal lot sizes and guards atomic lots (0.001 BTC runner)', () => {
    const solQty = 2.1;
    const tp1Sol = resolvePartialCloseQuantity(solQty, solQty, 50, 70, SOL_FILTER);
    expect(tp1Sol).toBeCloseTo(1.0, 2);
    const tp2Sol = resolvePartialCloseQuantity(solQty - tp1Sol, solQty, 30, 72, SOL_FILTER);
    expect(tp2Sol).toBeCloseTo(0.6, 2);
    expect(Number((solQty - tp1Sol - tp2Sol).toFixed(1))).toBeCloseTo(0.5, 2);

    // BTC 0.002 can split 0.001 at TP1, leaving atomic 0.001 which cannot split further at TP2
    const btcTp1 = resolvePartialCloseQuantity(0.002, 0.002, 50, 61000, BTC_FILTER);
    expect(btcTp1).toBe(0.001);
    const btcTp2 = resolvePartialCloseQuantity(0.001, 0.002, 30, 62000, BTC_FILTER);
    expect(btcTp2).toBe(0);
  });

  it('closes stalled pre-TP1 trades at 12h TIME_EXIT while allowing TP1-protected runners up to 36h', () => {
    const openedAt = 1_000_000;
    const preTp1 = makePosition({ openedAt, tp1Hit: false, trailingActive: false });
    const preTp1Decision = evaluatePositionTick(
      preTp1,
      2005,
      20,
      NEUTRAL_NEWS,
      openedAt + 12 * 3_600_000,
      DEFAULT_STRATEGY_CONFIG,
    );
    expect(preTp1Decision.type).toBe('CLOSE_TIME_EXIT');

    const tp1Runner = makePosition({
      openedAt,
      tp1Hit: true,
      stopLoss: 2003,
      remainingQuantity: 0.6,
      peakPrice: 2055,
    });
    const at18h = evaluatePositionTick(
      tp1Runner,
      2035,
      20,
      NEUTRAL_NEWS,
      openedAt + 18 * 3_600_000,
      DEFAULT_STRATEGY_CONFIG,
    );
    expect(at18h.type).toBe('HOLD');

    const at36h = evaluatePositionTick(
      tp1Runner,
      2035,
      20,
      NEUTRAL_NEWS,
      openedAt + 36 * 3_600_000,
      DEFAULT_STRATEGY_CONFIG,
    );
    expect(at36h.type).toBe('CLOSE_TIME_EXIT');
  });
});
