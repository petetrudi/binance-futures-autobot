import type {
  CoinNewsContext,
  EvaluatorMatrixBreakdown,
  OctoBotMatrixState,
  TechnicalAnalysis,
} from '@bot/shared';

export interface InstantFluctuationReading {
  changePct: number;
  spikeDirection: 'PUMP' | 'DUMP' | 'NONE';
  samples: number;
}

function clamp(val: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, val));
}

function round2(val: number): number {
  return Number(val.toFixed(2));
}

/**
 * Port of OctoBot's Evaluator Matrix (-1.0 to +1.0 per evaluator) and SimpleStrategyEvaluator
 * 5-state consensus (VERY_LONG / LONG / NEUTRAL / SHORT / VERY_SHORT) with DailyTradingMode
 * dynamic pullback limit offsets tailored for Binance USD-M Futures.
 */
export function evaluateOctoBotMatrix(
  technical: TechnicalAnalysis,
  newsContext: CoinNewsContext,
  instantFluctuation?: InstantFluctuationReading,
): EvaluatorMatrixBreakdown {
  const ind = technical.indicators15m;
  const price = ind.price;

  // 1. DoubleMovingAverageTrendEvaluator + HTF alignment (-1 to +1)
  let emaTrend = 0;
  if (technical.trend4h === 'BULLISH') emaTrend += 0.35;
  else if (technical.trend4h === 'BEARISH') emaTrend -= 0.35;

  if (technical.trend1h === 'BULLISH') emaTrend += 0.3;
  else if (technical.trend1h === 'BEARISH') emaTrend -= 0.3;

  if (ind.ema9 > ind.ema21 && ind.ema21 > ind.ema50) emaTrend += 0.25;
  else if (ind.ema9 < ind.ema21 && ind.ema21 < ind.ema50) emaTrend -= 0.25;
  else if (ind.ema9 > ind.ema21) emaTrend += 0.1;
  else if (ind.ema9 < ind.ema21) emaTrend -= 0.1;

  if (price > ind.vwap) emaTrend += 0.1;
  else if (price < ind.vwap) emaTrend -= 0.1;
  emaTrend = clamp(emaTrend, -1, 1);

  // 2. RSIMomentumEvaluator (-1 to +1)
  let rsiMomentum = 0;
  if (ind.rsi14 >= 52 && ind.rsi14 <= 72) {
    rsiMomentum = clamp((ind.rsi14 - 50) / 22, 0.25, 0.95);
  } else if (ind.rsi14 > 72 && ind.rsi14 <= 78) {
    rsiMomentum = 0.55;
  } else if (ind.rsi14 > 78) {
    rsiMomentum = technical.regime === 'STRONG_TREND_UP' ? 0.25 : -0.4;
  } else if (ind.rsi14 <= 48 && ind.rsi14 >= 28) {
    rsiMomentum = -clamp((50 - ind.rsi14) / 22, 0.25, 0.95);
  } else if (ind.rsi14 < 28 && ind.rsi14 >= 22) {
    rsiMomentum = -0.55;
  } else if (ind.rsi14 < 22) {
    rsiMomentum = technical.regime === 'STRONG_TREND_DOWN' ? -0.25 : 0.4;
  }

  // 3. BollingerBandsMomentumEvaluator (-1 to +1)
  const bbHalf = Math.max((ind.bbUpper - ind.bbLower) / 2, price * 0.002);
  let bollinger = clamp(((price - ind.bbMiddle) / bbHalf) * 0.75, -0.85, 0.85);
  const isSqueezeBreakout = technical.reasons.some((r) => r.includes('Bollinger Squeeze'));
  if (isSqueezeBreakout && price > ind.bbMiddle) bollinger = 0.95;
  else if (isSqueezeBreakout && price < ind.bbMiddle) bollinger = -0.95;

  // 4. MACDMomentumEvaluator (-1 to +1)
  let macdMomentum = 0;
  if (ind.macdHistogram > 0 && ind.macdLine > ind.macdSignal) {
    macdMomentum = ind.macdLine >= 0 ? 0.9 : 0.5;
  } else if (ind.macdHistogram < 0 && ind.macdLine < ind.macdSignal) {
    macdMomentum = ind.macdLine <= 0 ? -0.9 : -0.5;
  } else if (ind.macdLine > 0) {
    macdMomentum = 0.25;
  } else if (ind.macdLine < 0) {
    macdMomentum = -0.25;
  }

  // 5. ADXMomentumEvaluator (-1 to +1)
  const adxScale = clamp((ind.adx14 - 14) / 20, 0, 1);
  const adxDir = ind.plusDi >= ind.minusDi ? 1 : -1;
  const adxStrength = adxDir * adxScale;

  // 6. KlingerOscillatorReversalConfirmationMomentumEvaluator (-1 to +1)
  let klingerVolume = 0;
  if (ind.klingerReversal === 'BULLISH') {
    klingerVolume = 0.9;
  } else if (ind.klingerReversal === 'BEARISH') {
    klingerVolume = -0.9;
  } else if (typeof ind.klingerHistogram === 'number' && ind.klingerHistogram !== 0) {
    klingerVolume = ind.klingerHistogram > 0 ? 0.45 : -0.45;
  }

  // 7. Taker Order-Flow Evaluator (-1 to +1)
  const hasOrderFlow = typeof ind.takerDeltaRatio === 'number';
  const orderFlow = hasOrderFlow ? clamp(ind.takerDeltaRatio! * 2.5, -1, 1) : 0;

  // 8. Social / News Sentiment Evaluator (-1 to +1)
  const hasActionableNews =
    newsContext.articleCount > 0 &&
    (newsContext.hasBlackSwanAlert ||
      newsContext.hasRecentHighImpact ||
      Math.abs(newsContext.newsScore) >= 15);
  const sentiment = hasActionableNews ? clamp(newsContext.newsScore / 100, -1, 1) : 0;

  // 9. InstantFluctuationsEvaluator (-1 to +1)
  const instantPct = instantFluctuation?.changePct ?? 0;
  const instantNote =
    instantFluctuation && instantFluctuation.samples >= 2 && Math.abs(instantPct) >= 0.45
      ? clamp(instantPct / 1.5, -1, 1)
      : 0;

  // Weighted Matrix Aggregation (auto-normalizes weights when optional evaluators are inactive)
  const weightedTerms: Array<[number, number]> = [
    [emaTrend, 0.28],
    [rsiMomentum, 0.14],
    [bollinger, 0.11],
    [macdMomentum, 0.15],
    [adxStrength, 0.14],
    [klingerVolume, 0.1],
  ];
  if (hasOrderFlow) {
    weightedTerms.push([orderFlow, 0.08]);
  }
  if (hasActionableNews) {
    weightedTerms.push([sentiment, newsContext.hasRecentHighImpact ? 0.22 : 0.12]);
  }
  if (instantNote !== 0) {
    weightedTerms.push([instantNote, 0.08]);
  }

  const totalWeight = weightedTerms.reduce((acc, [, w]) => acc + w, 0);
  let rawFinal =
    totalWeight > 0
      ? weightedTerms.reduce((acc, [val, w]) => acc + val * w, 0) / totalWeight
      : 0;

  // Dampen consensus in choppy regimes (aligned with Sniper choppiness protection)
  if ((ind.choppiness14 ?? 50) >= 60 && !isSqueezeBreakout) {
    rawFinal *= 0.72;
  }

  const finalNote = round2(clamp(rawFinal, -1, 1));
  const state: OctoBotMatrixState =
    finalNote >= 0.62
      ? 'VERY_LONG'
      : finalNote >= 0.28
        ? 'LONG'
        : finalNote <= -0.62
          ? 'VERY_SHORT'
          : finalNote <= -0.28
            ? 'SHORT'
            : 'NEUTRAL';

  // DailyTradingMode-inspired dynamic pullback limit offset:
  // VERY_LONG/VERY_SHORT enters tight (0.06%) for high fill rate; moderate LONG/SHORT waits for 0.12%–0.18% dip.
  const absNote = Math.abs(finalNote);
  const atrBoundPct = ind.atrPct > 0 ? ind.atrPct * 0.14 : 0.12;
  const baseOffsetPct =
    state === 'VERY_LONG' || state === 'VERY_SHORT'
      ? 0.06
      : absNote >= 0.45
        ? 0.12
        : 0.18;
  const pullbackLimitOffsetPct = round2(clamp(Math.min(baseOffsetPct, atrBoundPct), 0.04, 0.22));

  return {
    emaTrend: round2(emaTrend),
    rsiMomentum: round2(rsiMomentum),
    bollinger: round2(bollinger),
    macdMomentum: round2(macdMomentum),
    adxStrength: round2(adxStrength),
    klingerVolume: round2(klingerVolume),
    orderFlow: round2(orderFlow),
    sentiment: round2(sentiment),
    instantFluctuation: round2(instantNote),
    finalNote,
    state,
    pullbackLimitOffsetPct,
  };
}

/**
 * Computes the DailyTradingMode pullback limit entry price and max runaway chase threshold.
 */
export function resolvePullbackLimitPrice(
  side: 'LONG' | 'SHORT',
  currentPrice: number,
  offsetPct: number,
  takeProfit1: number,
): { limitPrice: number; maxChasePrice: number } {
  const frac = clamp(offsetPct, 0.04, 0.25) / 100;
  const tp1Dist = Math.abs(takeProfit1 - currentPrice);
  const maxChaseDist = Math.max(tp1Dist * 0.5, currentPrice * 0.004);
  if (side === 'LONG') {
    return {
      limitPrice: currentPrice * (1 - frac),
      maxChasePrice: currentPrice + maxChaseDist,
    };
  }
  return {
    limitPrice: currentPrice * (1 + frac),
    maxChasePrice: Math.max(0, currentPrice - maxChaseDist),
  };
}
