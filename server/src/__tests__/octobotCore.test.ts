import { describe, expect, it } from 'vitest';
import {
  DEFAULT_STRATEGY_CONFIG,
  type Candle,
  type CoinNewsContext,
  type RiskEvaluation,
  type SymbolFilter,
  type TechnicalAnalysis,
} from '@bot/shared';
import { klingerOscillator } from '../analysis/indicators.js';
import {
  evaluateOctoBotMatrix,
  resolvePullbackLimitPrice,
} from '../analysis/octobotMatrix.js';
import { PendingEntryManager } from '../execution/pendingEntryManager.js';
import { MarketStream } from '../market/marketStream.js';
import { evaluateSignal } from '../strategy/decisionEngine.js';

function makeCandles(
  count: number,
  priceFn: (i: number) => number,
  volFn: (i: number) => number = () => 1000,
): Candle[] {
  const start = Date.now() - count * 15 * 60_000;
  return Array.from({ length: count }, (_, i) => {
    const close = priceFn(i);
    const open = i === 0 ? close * 0.999 : priceFn(i - 1);
    const high = Math.max(open, close) * 1.003;
    const low = Math.min(open, close) * 0.997;
    return {
      openTime: start + i * 15 * 60_000,
      open,
      high,
      low,
      close,
      volume: volFn(i),
      closeTime: start + (i + 1) * 15 * 60_000 - 1,
    };
  });
}

function makeTechnical(overrides: Partial<TechnicalAnalysis> = {}): TechnicalAnalysis {
  return {
    symbol: 'SOLUSDT',
    timestamp: Date.now(),
    regime: 'STRONG_TREND_UP',
    trend4h: 'BULLISH',
    trend1h: 'BULLISH',
    trend15m: 'BULLISH',
    technicalScore: 82,
    indicators15m: {
      price: 150,
      ema9: 149.2,
      ema21: 148.0,
      ema50: 145.5,
      ema200: 140.0,
      rsi14: 60,
      macdLine: 1.4,
      macdSignal: 0.9,
      macdHistogram: 0.5,
      atr14: 1.5,
      atrPct: 1.0,
      adx14: 29,
      plusDi: 32,
      minusDi: 14,
      vwap: 148.5,
      bbUpper: 153,
      bbMiddle: 148,
      bbLower: 143,
      volumeRatio: 1.45,
      takerBuyRatio: 0.62,
      takerDeltaRatio: 0.24,
      choppiness14: 41,
      ema9DistanceAtr: 0.5,
      klingerHistogram: 180,
      klingerReversal: 'BULLISH',
      lastCandleDirection: 'BULLISH',
      touchedEma21: true,
      nearestSupport: 146,
      nearestResistance: 158,
    },
    fundingRate: 0.0001,
    suggestedLongPlan: {
      side: 'LONG',
      entryPrice: 150,
      stopLoss: 147,
      takeProfit1: 153,
      takeProfit2: 155.1,
      takeProfit3: 157.8,
      riskRewardRatio: 2.6,
      stopDistancePct: 0.02,
    },
    suggestedShortPlan: {
      side: 'SHORT',
      entryPrice: 150,
      stopLoss: 153,
      takeProfit1: 147,
      takeProfit2: 144.9,
      takeProfit3: 142.2,
      riskRewardRatio: 2.6,
      stopDistancePct: 0.02,
    },
    reasons: ['4H & 1H trends aligned BULLISH', 'Bullish pullback bounce off EMA 21 dynamic support'],
    ...overrides,
  };
}

function makeNews(overrides: Partial<CoinNewsContext> = {}): CoinNewsContext {
  return {
    symbol: 'SOLUSDT',
    newsScore: 0,
    articleCount: 0,
    coinSpecificCount: 0,
    hasRecentHighImpact: false,
    hasBlackSwanAlert: false,
    dominantSentiment: 'NEUTRAL',
    headlineSummaries: [],
    ...overrides,
  };
}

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

const APPROVED_RISK: RiskEvaluation = {
  approved: true,
  rejectionReason: null,
  quantity: 1.5,
  notionalUsdt: 225,
  requiredMarginUsdt: 32.14,
  leverage: 7,
  riskUsdt: 3.75,
  rewardUsdt: 9.75,
  estimatedLiquidationPrice: 129.5,
};

describe('Hybrid OctoBot Core (Evaluator Matrix, Klinger, InstantFluctuations, Pullback Limit)', () => {
  it('computes Klinger Volume Oscillator with directional volume force', () => {
    const bullCandles = makeCandles(
      80,
      (i) => (i < 50 ? 100 - i * 0.1 : 95 + (i - 50) * 0.45),
      (i) => (i < 50 ? 800 : 2600),
    );
    const res = klingerOscillator(bullCandles);
    expect(Number.isFinite(res.kvo)).toBe(true);
    expect(Number.isFinite(res.signal)).toBe(true);
    expect(res.kvo).toBeGreaterThan(0);
  });

  it('produces normalized -1..+1 Evaluator Matrix notes, 5-state consensus, and dynamic pullback offsets', () => {
    const bullMatrix = evaluateOctoBotMatrix(makeTechnical(), makeNews({ newsScore: 45, articleCount: 2 }));
    expect(bullMatrix.finalNote).toBeGreaterThanOrEqual(0.62);
    expect(bullMatrix.finalNote).toBeLessThanOrEqual(1);
    expect(bullMatrix.state).toBe('VERY_LONG');
    expect(bullMatrix.pullbackLimitOffsetPct).toBeLessThanOrEqual(0.08);

    const bearTech = makeTechnical({
      regime: 'STRONG_TREND_DOWN',
      trend4h: 'BEARISH',
      trend1h: 'BEARISH',
      trend15m: 'BEARISH',
      technicalScore: -82,
      indicators15m: {
        ...makeTechnical().indicators15m,
        ema9: 150.5,
        ema21: 152,
        ema50: 155,
        ema200: 160,
        vwap: 152.5,
        rsi14: 38,
        macdLine: -1.3,
        macdSignal: -0.7,
        macdHistogram: -0.6,
        plusDi: 12,
        minusDi: 34,
        klingerHistogram: -150,
        klingerReversal: 'BEARISH',
        takerDeltaRatio: -0.25,
      },
    });
    const bearMatrix = evaluateOctoBotMatrix(bearTech, makeNews({ newsScore: -40, articleCount: 2 }));
    expect(bearMatrix.finalNote).toBeLessThanOrEqual(-0.62);
    expect(bearMatrix.state).toBe('VERY_SHORT');
  });

  it('blocks entries on opposing InstantFluctuations 2m shock and computes limitEntryPrice on valid setups', () => {
    const tech = makeTechnical();

    // Clean setup produces VERY_LONG + pullback limit price below mark
    const valid = evaluateSignal({
      technical: tech,
      newsContext: makeNews({ newsScore: 30, articleCount: 1 }),
      btcChange1hPct: 0.4,
      btcTrend1h: 'BULLISH',
      btcTrend15m: 'BULLISH',
      instantFluctuation: { changePct: 0.2, spikeDirection: 'NONE', samples: 6 },
      strategyConfig: DEFAULT_STRATEGY_CONFIG,
    });
    expect(valid.action).toBe('LONG');
    expect(valid.matrixState).toBe('VERY_LONG');
    expect(valid.limitEntryPrice).toBeDefined();
    expect(valid.limitEntryPrice!).toBeLessThan(valid.entryPrice);

    // Real-time 2m flash dump (-1.5%) blocks knife-catch LONG
    const dumpBlocked = evaluateSignal({
      technical: tech,
      newsContext: makeNews(),
      btcChange1hPct: 0.2,
      instantFluctuation: { changePct: -1.5, spikeDirection: 'DUMP', samples: 6 },
      strategyConfig: DEFAULT_STRATEGY_CONFIG,
    });
    expect(dumpBlocked.action).toBe('HOLD');
    expect(dumpBlocked.vetoReasons.some((r) => r.includes('InstantFluctuations'))).toBe(true);

    // Parabolic 2m pump (+1.85%) blocks chasing LONG
    const pumpBlocked = evaluateSignal({
      technical: tech,
      newsContext: makeNews(),
      btcChange1hPct: 0.2,
      instantFluctuation: { changePct: 1.85, spikeDirection: 'PUMP', samples: 6 },
      strategyConfig: DEFAULT_STRATEGY_CONFIG,
    });
    expect(pumpBlocked.action).toBe('HOLD');
    expect(pumpBlocked.vetoReasons.some((r) => r.includes('InstantFluctuations'))).toBe(true);
  });

  it('tracks real-time 2m InstantFluctuations inside MarketStream ring buffer', () => {
    const stream = new MarketStream('PAPER', '', {} as never);
    const t0 = 1_700_000_000_000;
    // Seed current ticker & rolling samples
    (stream as unknown as { tickers: Map<string, { markPrice: number; lastPrice: number }> }).tickers.set(
      'SOLUSDT',
      { markPrice: 152.5, lastPrice: 152.5 },
    );
    stream.recordPriceSample('SOLUSDT', 150.0, t0);
    stream.recordPriceSample('SOLUSDT', 151.2, t0 + 10_000);
    stream.recordPriceSample('SOLUSDT', 152.5, t0 + 25_000);

    const reading = stream.getInstantFluctuation('SOLUSDT', 120_000, t0 + 30_000);
    expect(reading.samples).toBe(3);
    expect(reading.changePct).toBeCloseTo(1.67, 1);
    expect(reading.spikeDirection).toBe('PUMP');
  });

  it('queues, fills on pullback touch, and auto-cancels on runaway, spike, or 4m TTL in PendingEntryManager', () => {
    const mgr = new PendingEntryManager();
    const now = 1_700_000_000_000;
    const sig = evaluateSignal({
      technical: makeTechnical(),
      newsContext: makeNews({ newsScore: 30, articleCount: 1 }),
      btcChange1hPct: 0.3,
      strategyConfig: DEFAULT_STRATEGY_CONFIG,
    });

    // 1. Trigger fill when mark touches limitPrice
    const q1 = mgr.enqueue(sig, APPROVED_RISK, SOL_FILTER, now);
    expect(mgr.size()).toBe(1);
    expect(q1.entry.limitPrice).toBeLessThan(150);

    expect(mgr.evaluateTick('SOLUSDT', 150.1, undefined, now + 10_000).status).toBe('WAITING');
    const filled = mgr.evaluateTick('SOLUSDT', q1.entry.limitPrice, undefined, now + 20_000);
    expect(filled.status).toBe('TRIGGER_FILL');
    expect(mgr.size()).toBe(0);

    // 2. Cancel on runaway anti-chase breach
    const q2 = mgr.enqueue(sig, APPROVED_RISK, SOL_FILTER, now);
    const runaway = mgr.evaluateTick('SOLUSDT', q2.entry.maxChasePrice + 0.2, undefined, now + 15_000);
    expect(runaway.status).toBe('CANCELLED');
    if (runaway.status === 'CANCELLED') {
      expect(runaway.reason).toMatch(/anti-chase/i);
    }

    // 3. Cancel on adverse real-time spike
    mgr.enqueue(sig, APPROVED_RISK, SOL_FILTER, now);
    const spiked = mgr.evaluateTick(
      'SOLUSDT',
      149.95,
      { changePct: -1.4, spikeDirection: 'DUMP', samples: 5 },
      now + 15_000,
    );
    expect(spiked.status).toBe('CANCELLED');
    if (spiked.status === 'CANCELLED') {
      expect(spiked.reason).toMatch(/spike/i);
    }

    // 4. Cancel on 4m TTL expiry
    mgr.enqueue(sig, APPROVED_RISK, SOL_FILTER, now);
    const expired = mgr.evaluateTick('SOLUSDT', 150.0, undefined, now + 4 * 60_000 + 1);
    expect(expired.status).toBe('CANCELLED');
    if (expired.status === 'CANCELLED') {
      expect(expired.reason).toMatch(/TTL/i);
    }

    // 5. Short pullback resolves above entryPrice and maxChase below entryPrice
    const shortPlan = resolvePullbackLimitPrice('SHORT', 100, 0.15, 97);
    expect(shortPlan.limitPrice).toBeGreaterThan(100);
    expect(shortPlan.maxChasePrice).toBeLessThan(100);
  });
});
