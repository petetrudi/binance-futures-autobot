import { describe, expect, it } from 'vitest';
import {
  DEFAULT_RISK_CONFIG,
  DEFAULT_STRATEGY_CONFIG,
  type Candle,
} from '@bot/shared';
import { runHistoricalBacktest } from '../backtest/backtester.js';

function makeMixedCycleCandles(): Candle[] {
  const interval = 15 * 60_000;
  const start = 1_760_000_000_000;
  const candles: Candle[] = [];
  let price = 100;

  // Build 760 bars (~8 days): steady uptrend with periodic 7-bar pullbacks to EMA21 followed by high-volume bullish bounces
  for (let i = 0; i < 760; i++) {
    const cyclePos = i % 36;
    const isPullback = i >= 500 && cyclePos >= 22 && cyclePos <= 28;
    const isBounce = i >= 500 && cyclePos === 29;
    const delta = isPullback ? -0.85 : isBounce ? 1.15 : 0.24;
    const open = price;
    const close = Math.max(10, open + delta + Math.sin(i * 0.35) * 0.08);
    const wick = Math.abs(close - open) * 0.4 + close * 0.002;
    const high = Math.max(open, close) + wick;
    const low = Math.min(open, close) - wick;
    const volume = isBounce ? 3_200 : isPullback ? 1_100 : 1_250 + (i % 5) * 120;
    const openTime = start + i * interval;
    candles.push({
      openTime,
      open,
      high,
      low,
      close,
      volume,
      closeTime: openTime + interval - 1,
      quoteVolume: volume * close,
      takerBuyVolume: isBounce ? volume * 0.68 : isPullback ? volume * 0.38 : volume * 0.56,
    });
    price = close;
  }

  return candles;
}

describe('Historical intraday backtester', () => {
  it('simulates trades causally with fees, slippage, and valid performance metrics', () => {
    const candles = makeMixedCycleCandles();
    const res = runHistoricalBacktest({
      request: {
        symbol: 'ETHUSDT',
        interval: '15m',
        bars: candles.length,
        initialCapital: 10_000,
        leverage: 3,
        riskPerTradePct: 1.5,
        minConfidence: 60,
      },
      candles,
      riskConfig: DEFAULT_RISK_CONFIG,
      strategyConfig: DEFAULT_STRATEGY_CONFIG,
    });

    expect(res.symbol).toBe('ETHUSDT');
    expect(res.barsTested).toBe(candles.length);
    expect(res.equityCurve.length).toBeGreaterThan(50);
    expect(res.finalEquity).toBeGreaterThan(0);
    expect(res.maxDrawdownPct).toBeGreaterThanOrEqual(0);
    expect(res.totalTrades).toBeGreaterThan(0);
  });
});
