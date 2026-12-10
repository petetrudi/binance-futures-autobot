import { describe, expect, it } from 'vitest';
import { analyzeMultiTimeframe } from '../analysis/technicalAnalyzer.js';
import { makeChopCandles, makeTrendCandles } from './fixtures.js';

describe('Multi-timeframe technical analyzer', () => {
  it('classifies aligned bullish trend with positive technical score and valid LONG/SHORT plans', () => {
    const c15m = makeTrendCandles(220, 100, 0.35, 0.003, 15 * 60_000);
    const c1h = makeTrendCandles(220, 100, 0.6, 0.003, 60 * 60_000);
    const c4h = makeTrendCandles(220, 100, 1.1, 0.003, 4 * 60 * 60_000);

    const analysis = analyzeMultiTimeframe('ETHUSDT', c15m, c1h, c4h, 0.0001);

    expect(analysis.symbol).toBe('ETHUSDT');
    expect(analysis.trend4h).toBe('BULLISH');
    expect(analysis.trend1h).toBe('BULLISH');
    expect(analysis.regime).toBe('STRONG_TREND_UP');
    expect(analysis.technicalScore).toBeGreaterThan(40);
    expect(analysis.suggestedLongPlan.stopLoss).toBeLessThan(analysis.suggestedLongPlan.entryPrice);
    expect(analysis.suggestedLongPlan.stopDistancePct).toBeGreaterThanOrEqual(0.013);
    expect(analysis.suggestedLongPlan.takeProfit1).toBeGreaterThan(analysis.suggestedLongPlan.entryPrice);
    expect(analysis.suggestedLongPlan.takeProfit2).toBeGreaterThan(analysis.suggestedLongPlan.takeProfit1);
    expect(analysis.suggestedLongPlan.takeProfit3).toBeGreaterThan(analysis.suggestedLongPlan.takeProfit2);
    const longRisk = analysis.suggestedLongPlan.entryPrice - analysis.suggestedLongPlan.stopLoss;
    expect(analysis.suggestedLongPlan.stopDistancePct).toBeLessThanOrEqual(0.042);
    expect(analysis.suggestedLongPlan.takeProfit1 - analysis.suggestedLongPlan.entryPrice).toBeCloseTo(longRisk * 1.0, 4);
    expect(analysis.suggestedLongPlan.takeProfit2 - analysis.suggestedLongPlan.entryPrice).toBeCloseTo(longRisk * 1.7, 4);
    expect(analysis.suggestedLongPlan.takeProfit3 - analysis.suggestedLongPlan.entryPrice).toBeCloseTo(longRisk * 2.6, 4);
    expect(analysis.suggestedLongPlan.riskRewardRatio).toBeCloseTo(2.6, 2);
    expect(analysis.reasons.length).toBeGreaterThan(0);
  });

  it('classifies aligned bearish trend with negative technical score', () => {
    const c15m = makeTrendCandles(220, 400, -0.55, 0.002, 15 * 60_000);
    const c1h = makeTrendCandles(220, 400, -0.8, 0.002, 60 * 60_000);
    const c4h = makeTrendCandles(220, 400, -1.2, 0.002, 4 * 60 * 60_000);

    const analysis = analyzeMultiTimeframe('SOLUSDT', c15m, c1h, c4h, -0.0001);

    expect(analysis.trend4h).toBe('BEARISH');
    expect(analysis.trend1h).toBe('BEARISH');
    expect(analysis.regime).toBe('STRONG_TREND_DOWN');
    expect(analysis.technicalScore).toBeLessThan(-40);
    expect(analysis.suggestedShortPlan.stopLoss).toBeGreaterThan(analysis.suggestedShortPlan.entryPrice);
    expect(analysis.suggestedShortPlan.takeProfit1).toBeLessThan(analysis.suggestedShortPlan.entryPrice);
    expect(analysis.suggestedShortPlan.takeProfit2).toBeLessThan(analysis.suggestedShortPlan.takeProfit1);
    expect(analysis.suggestedShortPlan.takeProfit3).toBeLessThan(analysis.suggestedShortPlan.takeProfit2);
  });

  it('identifies ranging market on choppy sideways candles', () => {
    const c15m = makeChopCandles(220, 100, 0.005);
    const c1h = makeChopCandles(220, 100, 0.005);
    const c4h = makeChopCandles(220, 100, 0.005);

    const analysis = analyzeMultiTimeframe('ADAUSDT', c15m, c1h, c4h, 0.0001);
    expect(['RANGING', 'HIGH_VOLATILITY_CHOP']).toContain(analysis.regime);
    expect(Math.abs(analysis.technicalScore)).toBeLessThan(40);
  });

  it('scores strong 15m + 1H trend setups above starvation levels even when 4H lags neutral', () => {
    const c15m = makeTrendCandles(220, 400, -0.55, 0.002, 15 * 60_000);
    const c1h = makeTrendCandles(220, 400, -0.8, 0.002, 60 * 60_000);
    const c4h = makeChopCandles(220, 300, 0.004);

    const analysis = analyzeMultiTimeframe('BTCUSDT', c15m, c1h, c4h, -0.0001);
    expect(analysis.trend1h).toBe('BEARISH');
    expect(analysis.regime).toBe('STRONG_TREND_DOWN');
    expect(analysis.technicalScore).toBeLessThanOrEqual(-62);

    // Opposite 4H trend (4H BEARISH vs 1H BULLISH) must NOT be labeled STRONG_TREND_UP
    const bull15m = makeTrendCandles(220, 100, 0.35, 0.003, 15 * 60_000);
    const bull1h = makeTrendCandles(220, 100, 0.6, 0.003, 60 * 60_000);
    const bear4h = makeTrendCandles(220, 400, -1.2, 0.002, 4 * 60 * 60_000);
    const conflicting = analyzeMultiTimeframe('SOLUSDT', bull15m, bull1h, bear4h, 0.0);
    expect(conflicting.trend4h).toBe('BEARISH');
    expect(conflicting.trend1h).toBe('BULLISH');
    expect(conflicting.regime).toBe('RANGING');
  });

  it('incorporates EMA 200 macro structure and flags sudden vertical spike chasing above EMA 9', () => {
    const c15m = makeTrendCandles(220, 100, 0.35, 0.003, 15 * 60_000);
    const c1h = makeTrendCandles(220, 100, 0.6, 0.003, 60 * 60_000);
    const c4h = makeTrendCandles(220, 100, 1.1, 0.003, 4 * 60 * 60_000);

    const trendAnalysis = analyzeMultiTimeframe('ETHUSDT', c15m, c1h, c4h, 0.0001);
    expect(trendAnalysis.reasons.some((r) => r.includes('EMA 200'))).toBe(true);

    // Append an extreme vertical spike candle far above EMA 9 (> 2.5 ATR)
    const spiked15m = [...c15m];
    const prev = spiked15m.at(-1)!;
    spiked15m.push({
      openTime: prev.closeTime + 1,
      open: prev.close,
      high: prev.close * 1.075,
      low: prev.close,
      close: prev.close * 1.07,
      volume: 4500,
      closeTime: prev.closeTime + 15 * 60_000,
      quoteVolume: prev.close * 1.07 * 4500,
    });
    const spikedAnalysis = analyzeMultiTimeframe('ETHUSDT', spiked15m, c1h, c4h, 0.0001);
    expect(spikedAnalysis.reasons.some((r) => r.toLowerCase().includes('overextended'))).toBe(true);
  });

  it('scores Bollinger Squeeze volume breakout setups constructively in technicalAnalyzer', () => {
    const squeeze15m = makeChopCandles(60, 100, 0.002, 15 * 60_000);
    const last = squeeze15m.at(-1)!;
    const breakout15m = [
      ...squeeze15m,
      {
        openTime: last.closeTime + 1,
        open: last.close,
        high: 103.8,
        low: last.close,
        close: 103.5,
        volume: 2_800,
        closeTime: last.closeTime + 15 * 60_000,
        quoteVolume: 103.5 * 2_800,
      },
    ];
    const flat1h = makeChopCandles(60, 100, 0.002, 60 * 60_000);
    const flat4h = makeChopCandles(60, 100, 0.002, 4 * 60 * 60_000);

    const analysis = analyzeMultiTimeframe('SOLUSDT', breakout15m, flat1h, flat4h, 0.0001);
    expect(analysis.reasons.some((r) => r.toLowerCase().includes('bollinger squeeze'))).toBe(true);
    expect(analysis.technicalScore).toBeGreaterThan(25);
  });

  it('detects parabolic spike exhaustion fade only outside aligned bullish HTF/EMA trends', () => {
    const c15m = makeTrendCandles(220, 100, 0.35, 0.003, 15 * 60_000);
    const bull1h = makeTrendCandles(220, 100, 0.6, 0.003, 60 * 60_000);
    const bull4h = makeTrendCandles(220, 100, 1.1, 0.003, 4 * 60 * 60_000);
    const flat1h = makeChopCandles(220, c15m.at(-1)!.close, 0.003, 60 * 60_000);
    const flat4h = makeChopCandles(220, c15m.at(-1)!.close, 0.003, 4 * 60 * 60_000);

    const p1 = c15m.at(-1)!;
    const pumpCandle = {
      openTime: p1.closeTime + 1,
      open: p1.close,
      high: p1.close * 1.06,
      low: p1.close,
      close: p1.close * 1.055,
      volume: 4_000,
      closeTime: p1.closeTime + 15 * 60_000,
      quoteVolume: p1.close * 1.055 * 4_000,
    };
    const rejectionPin = {
      openTime: pumpCandle.closeTime + 1,
      open: pumpCandle.close,
      high: pumpCandle.close * 1.045,
      low: pumpCandle.close * 0.996,
      close: pumpCandle.close * 0.997,
      volume: 3_600,
      closeTime: pumpCandle.closeTime + 15 * 60_000,
      quoteVolume: pumpCandle.close * 0.997 * 3_600,
    };

    // In an aligned 4H+1H bullish uptrend, fade SHORT must NOT override to -68
    const alignedBullFadeCheck = analyzeMultiTimeframe(
      '1000PEPEUSDT',
      [...c15m, pumpCandle, rejectionPin],
      bull1h,
      bull4h,
      0.0002,
    );
    expect(alignedBullFadeCheck.technicalScore).toBeGreaterThan(-20);

    // When HTF is neutral/ranging (non-bullish 4H/1H), parabolic blow-off spike exhaustion fade is valid
    const chop15m = makeChopCandles(160, 100, 0.002, 15 * 60_000);
    const base = chop15m.at(-1)!;
    const pumpFromRange = {
      openTime: base.closeTime + 1,
      open: base.close,
      high: base.close * 1.032,
      low: base.close,
      close: base.close * 1.03,
      volume: 4_000,
      closeTime: base.closeTime + 15 * 60_000,
      quoteVolume: base.close * 1.03 * 4_000,
    };
    const rangeRejectionPin = {
      openTime: pumpFromRange.closeTime + 1,
      open: pumpFromRange.close,
      high: pumpFromRange.close * 1.028,
      low: pumpFromRange.close * 0.996,
      close: pumpFromRange.close * 0.997,
      volume: 3_600,
      closeTime: pumpFromRange.closeTime + 15 * 60_000,
      quoteVolume: pumpFromRange.close * 0.997 * 3_600,
    };
    const fadeAnalysis = analyzeMultiTimeframe(
      'IRYSUSDT',
      [...chop15m, pumpFromRange, rangeRejectionPin],
      flat1h,
      flat4h,
      0.0002,
    );
    expect(fadeAnalysis.reasons.some((r) => r.toLowerCase().includes('exhaustion'))).toBe(true);
    expect(fadeAnalysis.technicalScore).toBeLessThanOrEqual(-65);
  });

  it('detects high-probability ranging mean-reversion bounces only with bullish reversal price action and no bearish stack breakdown', () => {
    const uptrendBase = makeTrendCandles(80, 95, 0.08, 0.002, 15 * 60_000);
    const flat1h = makeChopCandles(80, 101, 0.003, 60 * 60_000);
    const flat4h = makeChopCandles(80, 101, 0.003, 4 * 60 * 60_000);

    // Controlled 3-bar pullback to Lower BB while broader 15m EMA50 stays >= EMA200, ending in bullish rejection wick
    let t = uptrendBase.at(-1)!.closeTime + 1;
    let p = uptrendBase.at(-1)!.close;
    const pullback = [-0.65, -0.75, -0.65].map((delta) => {
      const c = {
        openTime: t,
        open: p,
        high: p + 0.05,
        low: p + delta - 0.08,
        close: p + delta,
        volume: 1_100,
        closeTime: t + 15 * 60_000 - 1,
        quoteVolume: (p + delta) * 1_100,
      };
      t += 15 * 60_000;
      p = c.close;
      return c;
    });
    const bouncePin = {
      openTime: t,
      open: p + 0.04,
      high: p + 0.25,
      low: p - 1.2,
      close: p + 0.22,
      volume: 1_250,
      closeTime: t + 15 * 60_000 - 1,
      quoteVolume: (p + 0.22) * 1_250,
    };

    const rangeAnalysis = analyzeMultiTimeframe(
      'XRPUSDT',
      [...uptrendBase, ...pullback, bouncePin],
      flat1h,
      flat4h,
      0.0,
    );
    expect(rangeAnalysis.regime).toBe('RANGING');
    expect(rangeAnalysis.reasons.some((r) => r.toLowerCase().includes('mean-reversion'))).toBe(true);
    expect(rangeAnalysis.technicalScore).toBeGreaterThanOrEqual(65);

    // Must NOT catch falling knife when 15m EMA 9 < 21 < 50 bearish stack below EMA 200 is active
    const bearishKnife15m = makeTrendCandles(120, 120, -0.25, 0.002, 15 * 60_000);
    const knifeAnalysis = analyzeMultiTimeframe('TRUMPUSDT', bearishKnife15m, flat1h, flat4h, 0.0);
    expect(knifeAnalysis.technicalScore).toBeLessThan(0);

    // Must NOT trigger Flash-dump bounce LONG against active 15m bearish stack even with steep dump + hammer wick in RANGING 1H/4H
    const kLast = bearishKnife15m.at(-1)!;
    const sharpDump = {
      openTime: kLast.closeTime + 1,
      open: kLast.close,
      high: kLast.close * 1.001,
      low: kLast.close * 0.96,
      close: kLast.close * 0.962,
      volume: 3_500,
      closeTime: kLast.closeTime + 15 * 60_000,
      quoteVolume: kLast.close * 0.962 * 3_500,
    };
    const hammerAttempt = {
      openTime: sharpDump.closeTime + 1,
      open: sharpDump.close * 1.001,
      high: sharpDump.close * 1.004,
      low: sharpDump.close * 0.982,
      close: sharpDump.close * 1.003,
      volume: 3_200,
      closeTime: sharpDump.closeTime + 15 * 60_000,
      quoteVolume: sharpDump.close * 1.003 * 3_200,
    };
    const uniStyleKnife = analyzeMultiTimeframe(
      'UNIUSDT',
      [...bearishKnife15m, sharpDump, hammerAttempt],
      flat1h,
      flat4h,
      0.0,
    );
    expect(uniStyleKnife.technicalScore).toBeLessThan(20);
  });
});
