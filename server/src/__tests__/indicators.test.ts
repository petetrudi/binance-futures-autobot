import { describe, expect, it } from 'vitest';
import {
  adx,
  analyzeOrderFlowDelta,
  atr,
  bollingerBands,
  choppinessIndex,
  detectBollingerSqueezeBreakout,
  detectPriceActionPattern,
  detectRsiDivergence,
  detectSupportResistance,
  ema,
  macd,
  rsi,
  sma,
  volumeRatio,
  vwap,
} from '../analysis/indicators.js';
import { makeChopCandles, makeTrendCandles } from './fixtures.js';

describe('Technical indicators engine', () => {
  it('computes SMA and EMA accurately on sequential arrays', () => {
    expect(sma([10, 20, 30, 40, 50], 3)).toBeCloseTo(40, 6);
    const e = ema([10, 11, 12, 13, 14, 15], 3);
    expect(e).toBeGreaterThan(13);
    expect(e).toBeLessThan(15);
  });

  it('computes RSI near upper zone on strong uptrend and lower zone on strong downtrend', () => {
    const up = makeTrendCandles(60, 100, 1.4, 0.001).map((c) => c.close);
    const down = makeTrendCandles(60, 200, -1.4, 0.001).map((c) => c.close);

    expect(rsi(up, 14)).toBeGreaterThan(68);
    expect(rsi(down, 14)).toBeLessThan(32);
  });

  it('computes positive MACD histogram on accelerating uptrend', () => {
    const up = makeTrendCandles(80, 100, 1.5, 0.001).map((c) => c.close);
    const res = macd(up);
    expect(res.macdLine).toBeGreaterThan(0);
    expect(res.signalLine).toBeGreaterThan(0);
  });

  it('computes positive Wilder ATR and ADX on directional candles', () => {
    const candles = makeTrendCandles(80, 100, 1.2, 0.002);
    const atrVal = atr(candles, 14);
    const adxVal = adx(candles, 14);

    expect(atrVal).toBeGreaterThan(0);
    expect(adxVal.adx).toBeGreaterThan(25);
    expect(adxVal.plusDi).toBeGreaterThan(adxVal.minusDi);
  });

  it('computes Bollinger Bands ordered lower < middle < upper', () => {
    const closes = makeTrendCandles(40, 500, 1.2, 0.008).map((c) => c.close);
    const bb = bollingerBands(closes, 20, 2);
    expect(bb.lower).toBeLessThan(bb.middle);
    expect(bb.middle).toBeLessThan(bb.upper);
  });

  it('computes VWAP, volumeRatio, and nearest Support/Resistance levels', () => {
    const candles = makeTrendCandles(60, 100, 0.3, 0.015);
    const vwapVal = vwap(candles.slice(-24));
    const volRatio = volumeRatio(candles, 20);
    const sr = detectSupportResistance(candles, 100);

    expect(vwapVal).toBeGreaterThan(80);
    expect(volRatio).toBeGreaterThan(0);
    expect(sr.nearestSupport === null || sr.nearestSupport <= candles.at(-1)!.close).toBe(true);
    expect(sr.nearestResistance === null || sr.nearestResistance >= candles.at(-1)!.close).toBe(true);
  });

  it('detects Bollinger Squeeze breakout with volume and ignores flat chop', () => {
    const squeeze = makeChopCandles(40, 100, 0.002);
    expect(detectBollingerSqueezeBreakout(squeeze)).toBe('NONE');

    const last = squeeze.at(-1)!;
    const breakout = [
      ...squeeze,
      {
        openTime: last.closeTime + 1,
        open: last.close,
        high: 103.5,
        low: last.close,
        close: 103.2,
        volume: 2_600,
        closeTime: last.closeTime + 15 * 60_000,
        quoteVolume: 103.2 * 2_600,
      },
    ];
    expect(detectBollingerSqueezeBreakout(breakout)).toBe('BULLISH');
  });

  it('detects bullish RSI divergence when price makes a lower low while RSI makes a higher low', () => {
    const closes = [
      // Initial downtrend to oversold first swing low at idx 19
      120, 118, 117, 115, 113, 111, 109, 107, 105, 103, 101, 99, 97, 95, 93, 91, 89, 88, 87, 86,
      // Bounce recovery
      89, 92, 95, 97, 98, 97,
      // Gradual drift down to a slightly lower low (84.5) with gentler drops -> higher RSI
      96, 94.5, 93, 91.5, 90, 88.5, 87.5, 86.5, 85.5, 84.5,
      // Early pivot up
      86, 87.5, 89,
    ];
    const candles = closes.map((close, idx) => ({
      openTime: idx * 15 * 60_000,
      open: close + 0.3,
      high: close + 0.6,
      low: close - 0.5,
      close,
      volume: 1000,
      closeTime: (idx + 1) * 15 * 60_000 - 1,
      quoteVolume: 1000 * close,
    }));

    expect(detectRsiDivergence(candles, 14, 45)).toBe('BULLISH');
  });

  it('detects liquidity sweep pin bars and engulfing price action patterns', () => {
    const base = makeTrendCandles(10, 100, -0.2, 0.002);
    const prev = base.at(-1)!;
    const sweepCandle = {
      openTime: prev.closeTime + 1,
      open: prev.close + 0.1,
      high: prev.close + 0.35,
      low: prev.low - 1.8,
      close: prev.close + 0.3,
      volume: 1800,
      closeTime: prev.closeTime + 15 * 60_000,
      quoteVolume: 180_000,
    };
    const sweepRes = detectPriceActionPattern([...base, sweepCandle], {
      nearestSupport: prev.low,
      nearestResistance: null,
    });
    expect(sweepRes.bias).toBe('BULLISH');
    expect(sweepRes.label?.toLowerCase()).toContain('sweep');

    const prevBull = {
      openTime: 1000,
      open: 100,
      high: 101.2,
      low: 99.8,
      close: 101.0,
      volume: 1000,
      closeTime: 2000,
      quoteVolume: 100_000,
    };
    const bearishEngulfing = {
      openTime: 2001,
      open: 101.05,
      high: 101.2,
      low: 98.4,
      close: 98.5,
      volume: 1500,
      closeTime: 3000,
      quoteVolume: 150_000,
    };
    const engulfRes = detectPriceActionPattern([prevBull, bearishEngulfing], {
      nearestSupport: null,
      nearestResistance: null,
    });
    expect(engulfRes.bias).toBe('BEARISH');
    expect(engulfRes.label?.toLowerCase()).toContain('engulfing');
  });

  it('computes taker buy/sell volume delta and detects buyer absorption on down-moves', () => {
    const bullishFlow = Array.from({ length: 6 }, (_, i) => ({
      openTime: i * 1000,
      open: 100 + i * 0.2,
      high: 100.5 + i * 0.2,
      low: 99.9 + i * 0.2,
      close: 100.4 + i * 0.2,
      volume: 1000,
      takerBuyVolume: 680,
      closeTime: i * 1000 + 999,
    }));
    const resBull = analyzeOrderFlowDelta(bullishFlow, 6);
    expect(resBull.available).toBe(true);
    expect(resBull.bias).toBe('BULLISH');
    expect(resBull.deltaRatio).toBeGreaterThan(0.3);

    // Price slides from 100 -> 99.0 (-1%), yet last 2 bars show aggressive buyer absorption (>= 56%)
    const downWithBuyerAbsorption = [
      { openTime: 1, open: 100, high: 100.1, low: 99.5, close: 99.6, volume: 900, takerBuyVolume: 300, closeTime: 2 },
      { openTime: 3, open: 99.6, high: 99.7, low: 99.2, close: 99.3, volume: 900, takerBuyVolume: 320, closeTime: 4 },
      { openTime: 5, open: 99.3, high: 99.4, low: 98.9, close: 99.0, volume: 1200, takerBuyVolume: 720, closeTime: 6 },
      { openTime: 7, open: 99.0, high: 99.2, low: 98.8, close: 99.1, volume: 1400, takerBuyVolume: 900, closeTime: 8 },
    ];
    const resTrap = analyzeOrderFlowDelta(downWithBuyerAbsorption, 6);
    expect(resTrap.available).toBe(true);
    expect(resTrap.absorption).toBe('BULLISH_ABSORPTION');
  });

  it('distinguishes clean trend from sideways chop using Choppiness Index', () => {
    const cleanTrend = makeTrendCandles(40, 100, 0.8, 0.001, 15 * 60_000);
    const choppy = makeChopCandles(40, 100, 0.006, 15 * 60_000);

    expect(choppinessIndex(cleanTrend, 14)).toBeLessThan(38.2);
    expect(choppinessIndex(choppy, 14)).toBeGreaterThan(55);
  });
});
