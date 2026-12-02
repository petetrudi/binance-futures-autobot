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
    expect(analysis.suggestedLongPlan.takeProfit1).toBeGreaterThan(analysis.suggestedLongPlan.entryPrice);
    expect(analysis.suggestedLongPlan.takeProfit2).toBeGreaterThan(analysis.suggestedLongPlan.takeProfit1);
    expect(analysis.suggestedLongPlan.takeProfit3).toBeGreaterThan(analysis.suggestedLongPlan.takeProfit2);
    const longRisk = analysis.suggestedLongPlan.entryPrice - analysis.suggestedLongPlan.stopLoss;
    expect(analysis.suggestedLongPlan.takeProfit1 - analysis.suggestedLongPlan.entryPrice).toBeCloseTo(longRisk * 1.0, 4);
    expect(analysis.suggestedLongPlan.takeProfit2 - analysis.suggestedLongPlan.entryPrice).toBeCloseTo(longRisk * 1.8, 4);
    expect(analysis.suggestedLongPlan.takeProfit3 - analysis.suggestedLongPlan.entryPrice).toBeCloseTo(longRisk * 3.0, 4);
    expect(analysis.suggestedLongPlan.riskRewardRatio).toBeCloseTo(3.0, 2);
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
});
