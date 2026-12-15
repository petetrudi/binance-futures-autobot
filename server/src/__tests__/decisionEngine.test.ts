import { describe, expect, it } from 'vitest';
import {
  DEFAULT_STRATEGY_CONFIG,
  type CoinNewsContext,
  type TechnicalAnalysis,
} from '@bot/shared';
import { evaluateSignal } from '../strategy/decisionEngine.js';

function makeTechnical(overrides: Partial<TechnicalAnalysis> = {}): TechnicalAnalysis {
  return {
    symbol: 'SOLUSDT',
    timestamp: Date.now(),
    regime: 'STRONG_TREND_UP',
    trend4h: 'BULLISH',
    trend1h: 'BULLISH',
    trend15m: 'BULLISH',
    technicalScore: 76,
    indicators15m: {
      price: 150,
      ema9: 149.2,
      ema21: 147.8,
      ema50: 145.5,
      ema200: 140.0,
      rsi14: 58,
      macdLine: 1.2,
      macdSignal: 0.7,
      macdHistogram: 0.5,
      atr14: 1.8,
      atrPct: 1.2,
      adx14: 31,
      plusDi: 28,
      minusDi: 13,
      vwap: 148.5,
      bbUpper: 153,
      bbMiddle: 148,
      bbLower: 143,
      volumeRatio: 1.45,
      nearestSupport: 147,
      nearestResistance: 162,
    },
    fundingRate: 0.0001,
    suggestedLongPlan: {
      side: 'LONG',
      entryPrice: 150,
      stopLoss: 147.12,
      takeProfit1: 152.88,
      takeProfit2: 155.18,
      takeProfit3: 158.64,
      riskRewardRatio: 3.0,
      stopDistancePct: 0.0192,
    },
    suggestedShortPlan: {
      side: 'SHORT',
      entryPrice: 150,
      stopLoss: 152.88,
      takeProfit1: 147.12,
      takeProfit2: 144.82,
      takeProfit3: 141.36,
      riskRewardRatio: 3.0,
      stopDistancePct: 0.0192,
    },
    reasons: ['4H & 1H uptrend aligned', 'Price above VWAP with volume confirmation'],
    ...overrides,
  };
}

function makeNews(overrides: Partial<CoinNewsContext> = {}): CoinNewsContext {
  return {
    symbol: 'SOLUSDT',
    newsScore: 48,
    articleCount: 3,
    coinSpecificCount: 2,
    hasRecentHighImpact: false,
    hasBlackSwanAlert: false,
    dominantSentiment: 'BULLISH',
    headlineSummaries: ['Solana ecosystem inflows climb to multi-month highs'],
    ...overrides,
  };
}

describe('Decision fusion engine', () => {
  it('approves LONG when strong bullish technicals align with supportive news', () => {
    const signal = evaluateSignal({
      technical: makeTechnical(),
      newsContext: makeNews(),
      btcChange1hPct: 0.4,
      strategyConfig: DEFAULT_STRATEGY_CONFIG,
    });

    expect(signal.action).toBe('LONG');
    expect(signal.confidence).toBeGreaterThanOrEqual(65);
    expect(signal.vetoReasons).toHaveLength(0);
    expect(signal.emergencyCloseRequired).toBe(false);
  });

  it('vetoes LONG entry on opposite high-impact bearish news', () => {
    const signal = evaluateSignal({
      technical: makeTechnical({ technicalScore: 72 }),
      newsContext: makeNews({
        newsScore: -65,
        hasRecentHighImpact: true,
        dominantSentiment: 'BEARISH',
      }),
      btcChange1hPct: 0.1,
      strategyConfig: DEFAULT_STRATEGY_CONFIG,
    });

    expect(signal.action).toBe('HOLD');
    expect(signal.vetoReasons.some((r) => r.toLowerCase().includes('news'))).toBe(true);
  });

  it('blocks all entries and flags emergency exit when Black Swan alert is active', () => {
    const signal = evaluateSignal({
      technical: makeTechnical(),
      newsContext: makeNews({
        newsScore: -95,
        hasRecentHighImpact: true,
        hasBlackSwanAlert: true,
        dominantSentiment: 'BEARISH',
      }),
      btcChange1hPct: -1.5,
      strategyConfig: DEFAULT_STRATEGY_CONFIG,
    });

    expect(signal.action).toBe('HOLD');
    expect(signal.emergencyCloseRequired).toBe(true);
    expect(signal.vetoReasons.some((r) => r.toLowerCase().includes('black swan'))).toBe(true);
  });

  it('blocks altcoin LONG when BTC has a sharp 1H macro dump', () => {
    const signal = evaluateSignal({
      technical: makeTechnical({ symbol: 'SOLUSDT' }),
      newsContext: makeNews(),
      btcChange1hPct: -3.4,
      strategyConfig: DEFAULT_STRATEGY_CONFIG,
    });

    expect(signal.action).toBe('HOLD');
    expect(signal.vetoReasons.some((r) => r.toLowerCase().includes('btc'))).toBe(true);
  });

  it('holds in low-ADX choppy conditions when confidence threshold is not met', () => {
    const base = makeTechnical();
    const signal = evaluateSignal({
      technical: makeTechnical({
        regime: 'RANGING',
        technicalScore: 20,
        indicators15m: { ...base.indicators15m, adx14: 11 },
      }),
      newsContext: makeNews({ newsScore: 5, dominantSentiment: 'NEUTRAL' }),
      btcChange1hPct: 0,
      strategyConfig: DEFAULT_STRATEGY_CONFIG,
    });

    expect(signal.action).toBe('HOLD');
    expect(signal.vetoReasons.length).toBeGreaterThan(0);
  });

  it('does not dilute clean technical setups when background news is neutral', () => {
    const base = makeTechnical();
    const signal = evaluateSignal({
      technical: makeTechnical({
        regime: 'STRONG_TREND_DOWN',
        trend4h: 'BEARISH',
        trend1h: 'BEARISH',
        trend15m: 'BEARISH',
        technicalScore: -70,
        indicators15m: {
          ...base.indicators15m,
          ema9: 150.5,
          ema21: 152,
          ema50: 154,
          ema200: 162,
          vwap: 151.8,
          bbMiddle: 152,
          rsi14: 44,
          macdLine: -1.1,
          macdSignal: -0.6,
          macdHistogram: -0.5,
          plusDi: 13,
          minusDi: 28,
        },
      }),
      newsContext: makeNews({
        newsScore: -5,
        articleCount: 12,
        coinSpecificCount: 1,
        hasRecentHighImpact: false,
        hasBlackSwanAlert: false,
        dominantSentiment: 'NEUTRAL',
      }),
      btcChange1hPct: -0.6,
      strategyConfig: { ...DEFAULT_STRATEGY_CONFIG, minConfidence: 65 },
    });

    expect(signal.compositeScore).toBe(-70);
    expect(signal.confidence).toBeGreaterThanOrEqual(70);
    expect(signal.action).toBe('SHORT');
  });

  it('enforces Sniper gates: 4H alignment, no non-squeeze RANGING, CHOP <= 56, volume >= 1.1x, and conviction tiers', () => {
    const base = makeTechnical();

    // 1. High technicalScore in non-squeeze ADX < minAdx chop must be vetoed
    const lowAdxBlocked = evaluateSignal({
      technical: makeTechnical({
        regime: 'STRONG_TREND_UP',
        technicalScore: 76,
        indicators15m: { ...base.indicators15m, adx14: 15.5 },
      }),
      newsContext: makeNews({ newsScore: 0, dominantSentiment: 'NEUTRAL' }),
      btcChange1hPct: 0.2,
      strategyConfig: DEFAULT_STRATEGY_CONFIG,
    });
    expect(lowAdxBlocked.action).toBe('HOLD');
    expect(lowAdxBlocked.vetoReasons.some((r) => r.includes('ADX'))).toBe(true);

    // 2. Non-squeeze RANGING is blocked completely in Sniper mode
    const rangingBlocked = evaluateSignal({
      technical: makeTechnical({
        regime: 'RANGING',
        technicalScore: 76,
      }),
      newsContext: makeNews({ newsScore: 0, dominantSentiment: 'NEUTRAL' }),
      btcChange1hPct: 0.2,
      strategyConfig: DEFAULT_STRATEGY_CONFIG,
    });
    expect(rangingBlocked.action).toBe('HOLD');
    expect(rangingBlocked.vetoReasons.some((r) => r.includes('RANGING'))).toBe(true);

    // 3. Opposite 4H macro trend blocks counter-trend entries
    const counter4hBlocked = evaluateSignal({
      technical: makeTechnical({
        trend4h: 'BEARISH',
        trend1h: 'BULLISH',
        technicalScore: 78,
      }),
      newsContext: makeNews({ newsScore: 0, dominantSentiment: 'NEUTRAL' }),
      btcChange1hPct: 0.2,
      strategyConfig: DEFAULT_STRATEGY_CONFIG,
    });
    expect(counter4hBlocked.action).toBe('HOLD');
    expect(counter4hBlocked.vetoReasons.some((r) => r.includes('4H macro trend BEARISH'))).toBe(true);

    // 4. Elevated choppiness (> 56) & thin volume (< 1.1x) are blocked
    const choppyBlocked = evaluateSignal({
      technical: makeTechnical({
        technicalScore: 80,
        indicators15m: { ...base.indicators15m, choppiness14: 59, volumeRatio: 1.4 },
      }),
      newsContext: makeNews({ newsScore: 0, dominantSentiment: 'NEUTRAL' }),
      btcChange1hPct: 0.2,
      strategyConfig: DEFAULT_STRATEGY_CONFIG,
    });
    expect(choppyBlocked.action).toBe('HOLD');
    expect(choppyBlocked.vetoReasons.some((r) => r.includes('Choppiness'))).toBe(true);

    const thinVolBlocked = evaluateSignal({
      technical: makeTechnical({
        technicalScore: 80,
        indicators15m: { ...base.indicators15m, volumeRatio: 0.95 },
      }),
      newsContext: makeNews({ newsScore: 0, dominantSentiment: 'NEUTRAL' }),
      btcChange1hPct: 0.2,
      strategyConfig: DEFAULT_STRATEGY_CONFIG,
    });
    expect(thinVolBlocked.action).toBe('HOLD');
    expect(thinVolBlocked.vetoReasons.some((r) => r.includes('Volume ratio'))).toBe(true);

    // 5. High-winrate Sniper mode blocks 4H NEUTRAL and counter-EMA200 macro structure
    const neutral4hBlocked = evaluateSignal({
      technical: makeTechnical({
        trend4h: 'NEUTRAL',
        technicalScore: 76,
        indicators15m: { ...base.indicators15m, volumeRatio: 1.4 },
      }),
      newsContext: makeNews({ newsScore: 0, dominantSentiment: 'NEUTRAL' }),
      btcChange1hPct: 0.2,
      strategyConfig: DEFAULT_STRATEGY_CONFIG,
    });
    expect(neutral4hBlocked.action).toBe('HOLD');
    expect(neutral4hBlocked.vetoReasons.some((r) => r.includes('4H macro trend NEUTRAL'))).toBe(true);

    const counterEma200Blocked = evaluateSignal({
      technical: makeTechnical({
        technicalScore: 76,
        indicators15m: { ...base.indicators15m, ema50: 138, ema200: 145 },
      }),
      newsContext: makeNews({ newsScore: 0, dominantSentiment: 'NEUTRAL' }),
      btcChange1hPct: 0.2,
      strategyConfig: DEFAULT_STRATEGY_CONFIG,
    });
    expect(counterEma200Blocked.action).toBe('HOLD');
    expect(counterEma200Blocked.vetoReasons.some((r) => r.includes('EMA 200'))).toBe(true);

    // 6. Conviction tier classification (TIER_S vs TIER_A vs TIER_B)
    const tierS = evaluateSignal({
      technical: makeTechnical({
        technicalScore: 90,
        indicators15m: { ...base.indicators15m, adx14: 30, choppiness14: 40, volumeRatio: 1.5 },
      }),
      newsContext: makeNews({ newsScore: 60, dominantSentiment: 'BULLISH' }),
      btcChange1hPct: 0.4,
      btcTrend1h: 'BULLISH',
      btcTrend15m: 'BULLISH',
      quoteVolume24h: 150_000_000,
      strategyConfig: DEFAULT_STRATEGY_CONFIG,
    });
    expect(tierS.action).toBe('LONG');
    expect(tierS.convictionTier).toBe('TIER_S');

    const tierA = evaluateSignal({
      technical: makeTechnical({
        technicalScore: 75,
        indicators15m: { ...base.indicators15m, adx14: 24, choppiness14: 52, volumeRatio: 1.15 },
      }),
      newsContext: makeNews({ newsScore: 0, dominantSentiment: 'NEUTRAL' }),
      btcChange1hPct: 0.2,
      strategyConfig: DEFAULT_STRATEGY_CONFIG,
    });
    expect(tierA.action).toBe('LONG');
    expect(tierA.confidence).toBeGreaterThanOrEqual(78);
    expect(tierA.convictionTier).toBe('TIER_A');

    const tierSCalibrated = evaluateSignal({
      technical: makeTechnical({
        technicalScore: 80,
        indicators15m: { ...base.indicators15m, adx14: 26, choppiness14: 48, volumeRatio: 1.25 },
      }),
      newsContext: makeNews({ newsScore: 0, dominantSentiment: 'NEUTRAL' }),
      btcChange1hPct: 0.2,
      strategyConfig: DEFAULT_STRATEGY_CONFIG,
    });
    expect(tierSCalibrated.action).toBe('LONG');
    expect(tierSCalibrated.confidence).toBeGreaterThanOrEqual(83);
    expect(tierSCalibrated.convictionTier).toBe('TIER_S');

    const tierB = evaluateSignal({
      technical: makeTechnical({
        technicalScore: 74,
        indicators15m: { ...base.indicators15m, adx14: 22.5, choppiness14: 54, volumeRatio: 1.3 },
      }),
      newsContext: makeNews({ newsScore: 0, dominantSentiment: 'NEUTRAL' }),
      btcChange1hPct: 0.2,
      strategyConfig: DEFAULT_STRATEGY_CONFIG,
    });
    expect(tierB.action).toBe('LONG');
    expect(tierB.convictionTier).toBe('TIER_B');
  });

  it('blocks LONG into immediate overhead Resistance and SHORT into immediate Support unless breaking out on high volume', () => {
    const base = makeTechnical();

    const blockedLong = evaluateSignal({
      technical: makeTechnical({
        indicators15m: {
          ...base.indicators15m,
          nearestResistance: 150.45,
          volumeRatio: 1.1,
        },
      }),
      newsContext: makeNews(),
      btcChange1hPct: 0.3,
      strategyConfig: DEFAULT_STRATEGY_CONFIG,
    });
    expect(blockedLong.action).toBe('HOLD');
    expect(blockedLong.vetoReasons.some((r) => r.toLowerCase().includes('resistance'))).toBe(true);

    const blockedShort = evaluateSignal({
      technical: makeTechnical({
        regime: 'STRONG_TREND_DOWN',
        trend4h: 'BEARISH',
        trend1h: 'BEARISH',
        trend15m: 'BEARISH',
        technicalScore: -76,
        indicators15m: {
          ...base.indicators15m,
          ema50: 155,
          ema200: 162,
          rsi14: 44,
          nearestSupport: 149.6,
          volumeRatio: 1.15,
        },
      }),
      newsContext: makeNews({ newsScore: -45, dominantSentiment: 'BEARISH' }),
      btcChange1hPct: -0.3,
      strategyConfig: DEFAULT_STRATEGY_CONFIG,
    });
    expect(blockedShort.action).toBe('HOLD');
    expect(blockedShort.vetoReasons.some((r) => r.toLowerCase().includes('support'))).toBe(true);

    const breakoutLong = evaluateSignal({
      technical: makeTechnical({
        indicators15m: {
          ...base.indicators15m,
          nearestResistance: 150.45,
          volumeRatio: 1.75,
        },
      }),
      newsContext: makeNews(),
      btcChange1hPct: 0.3,
      strategyConfig: DEFAULT_STRATEGY_CONFIG,
    });
    expect(breakoutLong.action).toBe('LONG');
  });

  it('blocks counter-BTC altcoin trades on sharp 15m impulse, aligned 1H+15m BTC trend, and heavy opposing taker flow', () => {
    const base = makeTechnical();

    // 1. Sharp BTC 15m drop (-0.95%) blocks altcoin LONG even if 1H hasn't hit -2.5% yet
    const btc15mBlocked = evaluateSignal({
      technical: makeTechnical({ symbol: 'SOLUSDT' }),
      newsContext: makeNews(),
      btcChange1hPct: -0.9,
      btcChange15mPct: -0.95,
      btcTrend1h: 'NEUTRAL',
      btcTrend15m: 'BEARISH',
      strategyConfig: DEFAULT_STRATEGY_CONFIG,
    });
    expect(btc15mBlocked.action).toBe('HOLD');
    expect(btc15mBlocked.vetoReasons.some((r) => r.includes('BTC 15m sharp drop'))).toBe(true);

    // 2. Aligned BTC 1H + 15m BULLISH blocks counter-BTC altcoin SHORT without coin-specific bearish catalyst
    const counterBtcShort = evaluateSignal({
      technical: makeTechnical({
        symbol: 'XRPUSDT',
        regime: 'STRONG_TREND_DOWN',
        trend4h: 'BEARISH',
        trend1h: 'BEARISH',
        trend15m: 'BEARISH',
        technicalScore: -68,
        indicators15m: { ...base.indicators15m, ema50: 155, ema200: 162, rsi14: 44 },
      }),
      newsContext: makeNews({
        symbol: 'XRPUSDT',
        newsScore: 0,
        coinSpecificCount: 0,
        dominantSentiment: 'NEUTRAL',
      }),
      btcChange1hPct: 0.9,
      btcChange15mPct: 0.35,
      btcTrend1h: 'BULLISH',
      btcTrend15m: 'BULLISH',
      strategyConfig: DEFAULT_STRATEGY_CONFIG,
    });
    expect(counterBtcShort.action).toBe('HOLD');
    expect(counterBtcShort.vetoReasons.some((r) => r.includes('aligned BULLISH'))).toBe(true);

    // 3. Moderate-confidence LONG fighting heavy opposing taker sell flow (deltaRatio <= -0.18) is blocked
    const flowBlocked = evaluateSignal({
      technical: makeTechnical({
        symbol: 'SOLUSDT',
        technicalScore: 68,
        indicators15m: {
          ...base.indicators15m,
          takerBuyRatio: 0.36,
          takerDeltaRatio: -0.28,
        },
      }),
      newsContext: makeNews({ newsScore: 5, dominantSentiment: 'NEUTRAL' }),
      btcChange1hPct: 0.2,
      strategyConfig: DEFAULT_STRATEGY_CONFIG,
    });
    expect(flowBlocked.action).toBe('HOLD');
    expect(flowBlocked.vetoReasons.some((r) => r.toLowerCase().includes('taker sell flow'))).toBe(
      true,
    );

    // 4. Steep Open Interest contraction (-3.1%) blocks moderate-confidence breakout fakeouts
    const oiBlocked = evaluateSignal({
      technical: makeTechnical({ symbol: 'SOLUSDT', technicalScore: 68 }),
      newsContext: makeNews({ newsScore: 5, dominantSentiment: 'NEUTRAL' }),
      btcChange1hPct: 0.2,
      oiChangePct: -3.1,
      strategyConfig: DEFAULT_STRATEGY_CONFIG,
    });
    expect(oiBlocked.action).toBe('HOLD');
    expect(oiBlocked.vetoReasons.some((r) => r.includes('Open Interest contracting'))).toBe(true);

    // 5. Anti-chasing guard blocks entries stretched > 1.9 ATR past EMA 9 without massive breakout volume
    const chasedLong = evaluateSignal({
      technical: makeTechnical({
        symbol: 'STRKUSDT',
        technicalScore: 82,
        indicators15m: {
          ...base.indicators15m,
          ema9DistanceAtr: 2.15,
          volumeRatio: 1.35,
        },
      }),
      newsContext: makeNews({ newsScore: 0, dominantSentiment: 'NEUTRAL' }),
      btcChange1hPct: 0.2,
      strategyConfig: DEFAULT_STRATEGY_CONFIG,
    });
    expect(chasedLong.action).toBe('HOLD');
    expect(chasedLong.vetoReasons.some((r) => r.toLowerCase().includes('overextended'))).toBe(true);

    // 6. Extreme blow-off spike (> 2.5 ATR above EMA 9) is blocked even on high volume
    const spikeLong = evaluateSignal({
      technical: makeTechnical({
        symbol: 'SOLUSDT',
        technicalScore: 86,
        indicators15m: {
          ...base.indicators15m,
          ema9DistanceAtr: 2.65,
          volumeRatio: 2.4,
        },
      }),
      newsContext: makeNews({ newsScore: 0, dominantSentiment: 'NEUTRAL' }),
      btcChange1hPct: 0.2,
      strategyConfig: DEFAULT_STRATEGY_CONFIG,
    });
    expect(spikeLong.action).toBe('HOLD');
    expect(spikeLong.vetoReasons.some((r) => r.toLowerCase().includes('overextended'))).toBe(true);
  });
});
