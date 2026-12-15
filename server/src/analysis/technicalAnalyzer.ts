import {
  DEFAULT_STRATEGY_CONFIG,
  type Candle,
  type MarketRegime,
  type Side,
  type StrategyConfig,
  type TechnicalAnalysis,
  type TechnicalIndicators,
  type TradePlan,
} from '@bot/shared';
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
  klingerOscillator,
  macd,
  rsi,
  volumeRatio,
  vwap,
} from './indicators.js';

function clamp(val: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, val));
}

export function classifyTimeframeTrend(candles: Candle[]): 'BULLISH' | 'BEARISH' | 'NEUTRAL' {
  if (candles.length < 25) return 'NEUTRAL';
  const closes = candles.map((c) => c.close);
  const price = closes.at(-1)!;
  const e21 = ema(closes, 21);
  const e50 = ema(closes, Math.min(50, closes.length));
  const emaSpreadPct = e50 > 0 ? Math.abs(e21 - e50) / e50 : 0;
  const { adx: adxVal, plusDi, minusDi } = adx(candles, 14);

  if (adxVal < 18 && emaSpreadPct < 0.0025) {
    return 'NEUTRAL';
  }
  if (price > e21 && e21 > e50 && emaSpreadPct >= 0.0015 && plusDi >= minusDi) {
    return 'BULLISH';
  }
  if (price < e21 && e21 < e50 && emaSpreadPct >= 0.0015 && minusDi >= plusDi) {
    return 'BEARISH';
  }
  return 'NEUTRAL';
}

function classifyRegime(
  ind: TechnicalIndicators,
  trend4h: 'BULLISH' | 'BEARISH' | 'NEUTRAL',
  trend1h: 'BULLISH' | 'BEARISH' | 'NEUTRAL',
): MarketRegime {
  if (
    (ind.atrPct > 3.2 && ind.adx14 < 22) ||
    (ind.atrPct > 2.6 && (ind.choppiness14 ?? 50) >= 64)
  ) {
    return 'HIGH_VOLATILITY_CHOP';
  }
  if (
    ind.adx14 >= 22 &&
    ind.plusDi > ind.minusDi &&
    trend4h !== 'BEARISH' &&
    trend1h !== 'BEARISH' &&
    (trend4h === 'BULLISH' || trend1h === 'BULLISH')
  ) {
    return 'STRONG_TREND_UP';
  }
  if (
    ind.adx14 >= 22 &&
    ind.minusDi > ind.plusDi &&
    trend4h !== 'BULLISH' &&
    trend1h !== 'BULLISH' &&
    (trend4h === 'BEARISH' || trend1h === 'BEARISH')
  ) {
    return 'STRONG_TREND_DOWN';
  }
  return 'RANGING';
}

function buildTradePlan(
  side: Side,
  price: number,
  atrVal: number,
  nearestSupport: number | null,
  nearestResistance: number | null,
  config: StrategyConfig,
): TradePlan {
  const safeAtr = Math.max(atrVal, price * 0.0085);
  const baseDistance = safeAtr * config.stopLossAtrMultiplier;
  const minDistance = price * 0.018;
  const maxDistance = price * 0.042;

  let stopLoss: number;
  if (side === 'LONG') {
    const atrStop = price - baseDistance;
    const structuralStop =
      nearestSupport !== null && nearestSupport < price
        ? nearestSupport - safeAtr * 0.5
        : atrStop;
    const rawStop = Math.min(atrStop, structuralStop);
    const dist = clamp(price - rawStop, minDistance, maxDistance);
    stopLoss = price - dist;
  } else {
    const atrStop = price + baseDistance;
    const structuralStop =
      nearestResistance !== null && nearestResistance > price
        ? nearestResistance + safeAtr * 0.5
        : atrStop;
    const rawStop = Math.max(atrStop, structuralStop);
    const dist = clamp(rawStop - price, minDistance, maxDistance);
    stopLoss = price + dist;
  }

  const riskDist = Math.abs(price - stopLoss);
  const sign = side === 'LONG' ? 1 : -1;
  const takeProfit1 = price + sign * riskDist * config.tp1RiskReward;
  const takeProfit2 = price + sign * riskDist * config.tp2RiskReward;
  const takeProfit3 = price + sign * riskDist * config.tp3RiskReward;

  return {
    side,
    entryPrice: price,
    stopLoss,
    takeProfit1,
    takeProfit2,
    takeProfit3,
    riskRewardRatio: config.tp3RiskReward,
    stopDistancePct: riskDist / price,
  };
}

/**
 * Performs multi-timeframe technical analysis across 15m (execution), 1H (setup), and 4H (macro bias).
 */
export function analyzeMultiTimeframe(
  symbol: string,
  candles15m: Candle[],
  candles1h: Candle[],
  candles4h: Candle[],
  fundingRate = 0,
  strategyConfig: StrategyConfig = DEFAULT_STRATEGY_CONFIG,
): TechnicalAnalysis {
  const closes = candles15m.map((c) => c.close);
  const price = closes.at(-1) ?? 0;

  const ema9 = ema(closes, 9);
  const ema21 = ema(closes, 21);
  const ema50 = ema(closes, Math.min(50, closes.length));
  const ema200 = ema(closes, Math.min(200, closes.length));
  const rsi14 = rsi(closes, 14);
  const macdVal = macd(closes);
  const atr14 = atr(candles15m, 14);
  const atrPct = price > 0 ? (atr14 / price) * 100 : 0;
  const adxVal = adx(candles15m, 14);
  const bb = bollingerBands(closes, 20, 2);
  const vwapVal = vwap(candles15m.slice(-32));
  const volRatio = volumeRatio(candles15m, 20);
  const sr = detectSupportResistance(candles15m, 90);
  const orderFlow = analyzeOrderFlowDelta(candles15m, 6);
  const chop14 = choppinessIndex(candles15m, 14);
  const klinger = klingerOscillator(candles15m);
  const prevCandle = candles15m.length >= 2 ? candles15m[candles15m.length - 2] : undefined;
  const lastCandle = candles15m.at(-1);
  const safeAtrBase = Math.max(atr14, price * 0.004);
  const ema9DistanceAtr = safeAtrBase > 0 ? (price - ema9) / safeAtrBase : 0;
  const lastCandleDirection: 'BULLISH' | 'BEARISH' | 'DOJI' | undefined = lastCandle
    ? lastCandle.close > lastCandle.open
      ? 'BULLISH'
      : lastCandle.close < lastCandle.open
        ? 'BEARISH'
        : 'DOJI'
    : undefined;
  const touchedEma21 =
    Boolean(lastCandle) &&
    ((lastCandle!.low <= ema21 * 1.003 && lastCandle!.high >= ema21 * 0.997) ||
      lastCandle!.low <= ema21 * 1.003 && lastCandle!.close >= ema21 * 0.996 ||
      lastCandle!.high >= ema21 * 0.997 && lastCandle!.close <= ema21 * 1.004 ||
      (prevCandle !== undefined &&
        ((prevCandle.low <= ema21 * 1.003 && lastCandle!.close > ema9) ||
          (prevCandle.high >= ema21 * 0.997 && lastCandle!.close < ema9))) ||
      Math.abs(price - ema21) <= safeAtrBase * 0.6);

  const indicators15m: TechnicalIndicators = {
    price,
    ema9,
    ema21,
    ema50,
    ema200,
    rsi14,
    macdLine: macdVal.macdLine,
    macdSignal: macdVal.signalLine,
    macdHistogram: macdVal.histogram,
    atr14,
    atrPct,
    adx14: adxVal.adx,
    plusDi: adxVal.plusDi,
    minusDi: adxVal.minusDi,
    vwap: vwapVal,
    bbUpper: bb.upper,
    bbMiddle: bb.middle,
    bbLower: bb.lower,
    volumeRatio: volRatio,
    ...(orderFlow.available
      ? {
          takerBuyRatio: orderFlow.takerBuyRatio,
          takerDeltaRatio: orderFlow.deltaRatio,
        }
      : {}),
    choppiness14: Number(chop14.toFixed(1)),
    ema9DistanceAtr: Number(ema9DistanceAtr.toFixed(2)),
    klingerHistogram: Number(klinger.histogram.toFixed(2)),
    klingerReversal: klinger.reversal,
    ...(lastCandleDirection ? { lastCandleDirection, touchedEma21 } : {}),
    nearestSupport: sr.nearestSupport,
    nearestResistance: sr.nearestResistance,
  };

  const trend4h = classifyTimeframeTrend(candles4h);
  const trend1h = classifyTimeframeTrend(candles1h);
  const trend15m = classifyTimeframeTrend(candles15m);
  const regime = classifyRegime(indicators15m, trend4h, trend1h);

  let score = 0;
  const reasons: string[] = [];

  // 1. Higher timeframe trend alignment (+/- 32)
  if (trend4h === 'BULLISH') score += 16;
  else if (trend4h === 'BEARISH') score -= 16;

  if (trend1h === 'BULLISH') score += 16;
  else if (trend1h === 'BEARISH') score -= 16;

  if (trend4h === trend1h && trend4h !== 'NEUTRAL') {
    reasons.push(`4H & 1H trends aligned ${trend4h}`);
  } else if (regime === 'STRONG_TREND_UP' && trend15m === 'BULLISH' && trend4h === 'NEUTRAL') {
    score += 10;
    reasons.push('1H & 15m uptrend impulse leading 4H');
  } else if (regime === 'STRONG_TREND_DOWN' && trend15m === 'BEARISH' && trend4h === 'NEUTRAL') {
    score -= 10;
    reasons.push('1H & 15m downtrend impulse leading 4H');
  }

  // 2. 15m EMA Ribbon & VWAP Structure (+/- 28)
  if (ema9 > ema21 && ema21 > ema50) {
    score += 18;
    reasons.push('15m EMA 9 > 21 > 50 bullish stack');
  } else if ((price > ema21 && ema21 > ema50) || (trend15m === 'BULLISH' && ema9 > ema21)) {
    score += 10;
    reasons.push('15m bullish EMA structure intact');
  } else if (ema9 < ema21 && ema21 < ema50) {
    score -= 18;
    reasons.push('15m EMA 9 < 21 < 50 bearish stack');
  } else if ((price < ema21 && ema21 < ema50) || (trend15m === 'BEARISH' && ema9 < ema21)) {
    score -= 10;
    reasons.push('15m bearish EMA structure intact');
  }

  if (price > vwapVal) {
    score += 10;
    reasons.push('Price trading above session VWAP');
  } else if (price < vwapVal) {
    score -= 10;
    reasons.push('Price trading below session VWAP');
  }

  // 2b. EMA 200 Macro Trend, EMA 21 Dynamic Pullback & S/R Confluence
  const safeAtr = Math.max(atr14, price * 0.004);
  const dippedToEma21 =
    Boolean(lastCandle) &&
    (lastCandle!.low <= ema21 * 1.003 ||
      (prevCandle !== undefined && prevCandle.low <= ema21 * 1.003) ||
      Math.abs(price - ema21) <= safeAtr * 0.85);
  const poppedToEma21 =
    Boolean(lastCandle) &&
    (lastCandle!.high >= ema21 * 0.997 ||
      (prevCandle !== undefined && prevCandle.high >= ema21 * 0.997) ||
      Math.abs(price - ema21) <= safeAtr * 0.85);

  if (price > ema200 && ema50 > ema200) {
    score += 8;
    reasons.push('Price & EMA 50 aligned above EMA 200');
  } else if (price < ema200 && ema50 < ema200) {
    score -= 8;
    reasons.push('Price & EMA 50 aligned below EMA 200');
  }

  if (
    lastCandle &&
    (trend1h === 'BULLISH' || trend4h === 'BULLISH') &&
    price >= ema50 &&
    dippedToEma21 &&
    lastCandle.close > lastCandle.open &&
    lastCandle.close >= ema9
  ) {
    score += 14;
    reasons.push('Bullish pullback bounce off EMA 21 dynamic support');
  } else if (
    lastCandle &&
    (trend1h === 'BEARISH' || trend4h === 'BEARISH') &&
    price <= ema50 &&
    poppedToEma21 &&
    lastCandle.close < lastCandle.open &&
    lastCandle.close <= ema9
  ) {
    score -= 14;
    reasons.push('Bearish pullback rejection at EMA 21 dynamic resistance');
  }

  if (
    lastCandle &&
    sr.nearestSupport !== null &&
    (lastCandle.low <= sr.nearestSupport * 1.004 ||
      Math.abs(price - sr.nearestSupport) <= safeAtr * 0.6) &&
    lastCandle.close > lastCandle.open &&
    price > sr.nearestSupport
  ) {
    score += 8;
    reasons.push('Confirmed bullish bounce off Support');
  }
  if (
    lastCandle &&
    sr.nearestResistance !== null &&
    (lastCandle.high >= sr.nearestResistance * 0.996 ||
      Math.abs(sr.nearestResistance - price) <= safeAtr * 0.6) &&
    lastCandle.close < lastCandle.open &&
    price < sr.nearestResistance
  ) {
    score -= 8;
    reasons.push('Confirmed bearish rejection at Resistance');
  }

  // 2c. Volatility Breakout, Divergence & Candlestick Price Action Confluence
  const bbBreakout = detectBollingerSqueezeBreakout(candles15m, 20, 2);
  if (bbBreakout === 'BULLISH') {
    score += 12;
    reasons.push('Bollinger Squeeze bullish breakout with volume');
  } else if (bbBreakout === 'BEARISH') {
    score -= 12;
    reasons.push('Bollinger Squeeze bearish breakdown with volume');
  }

  // Exempt fresh Bollinger Squeeze breakouts from late-trend EMA 9 overextension penalties
  if (bbBreakout === 'NONE') {
    if (ema9DistanceAtr > 1.85) {
      score -= 16;
      reasons.push(`Overextended above EMA 9 (${ema9DistanceAtr.toFixed(2)} ATR) — pullback risk`);
    } else if (ema9DistanceAtr > 1.25) {
      score -= 10;
      reasons.push(`Stretched above EMA 9 (${ema9DistanceAtr.toFixed(2)} ATR) — chasing risk`);
    } else if (ema9DistanceAtr < -1.85) {
      score += 16;
      reasons.push(`Overextended below EMA 9 (${Math.abs(ema9DistanceAtr).toFixed(2)} ATR) — snapback risk`);
    } else if (ema9DistanceAtr < -1.25) {
      score += 10;
      reasons.push(`Stretched below EMA 9 (${Math.abs(ema9DistanceAtr).toFixed(2)} ATR) — chasing risk`);
    }

    if (lastCandle) {
      const barMoveAtr = (lastCandle.close - lastCandle.open) / safeAtr;
      if (barMoveAtr > 2.0) {
        score -= 8;
        reasons.push('Late bullish impulse candle (> 2.0 ATR) — wait for pullback');
      } else if (barMoveAtr < -2.0) {
        score += 8;
        reasons.push('Late bearish impulse candle (> 2.0 ATR) — wait for pullback');
      }
    }
  }

  const rsiDiv = detectRsiDivergence(candles15m, 14, 45);
  if (rsiDiv === 'BULLISH') {
    score += 10;
    reasons.push('Bullish RSI divergence (momentum recovery)');
  } else if (rsiDiv === 'BEARISH') {
    score -= 10;
    reasons.push('Bearish RSI divergence (momentum exhaustion)');
  }

  const priceAction = detectPriceActionPattern(candles15m, sr);
  if (priceAction.bias === 'BULLISH' && priceAction.label) {
    score += 8;
    reasons.push(priceAction.label);
  } else if (priceAction.bias === 'BEARISH' && priceAction.label) {
    score -= 8;
    reasons.push(priceAction.label);
  }

  // 2d. Aggressive Taker Order-Flow Delta & Absorption Guard + OctoBot Klinger Volume Reversal
  if (klinger.reversal === 'BULLISH' && trend4h !== 'BEARISH') {
    score += 7;
    reasons.push('OctoBot Klinger volume oscillator bullish crossover');
  } else if (klinger.reversal === 'BEARISH' && trend4h !== 'BULLISH') {
    score -= 7;
    reasons.push('OctoBot Klinger volume oscillator bearish crossover');
  }

  if (orderFlow.available) {
    if (orderFlow.bias === 'BULLISH' && orderFlow.label) {
      score += 8;
      reasons.push(orderFlow.label);
    } else if (orderFlow.bias === 'BEARISH' && orderFlow.label) {
      score -= 8;
      reasons.push(orderFlow.label);
    }
    if (orderFlow.absorption === 'BULLISH_ABSORPTION') {
      score += 6;
      reasons.push('Buyer absorption detected on down-move (sell trap)');
    } else if (orderFlow.absorption === 'BEARISH_ABSORPTION') {
      score -= 6;
      reasons.push('Seller absorption detected on up-move (buy trap)');
    }
  }

  // 3. Momentum: MACD (zero-line aware) + RSI (+/- 22)
  if (macdVal.histogram > 0 && macdVal.macdLine > macdVal.signalLine && macdVal.macdLine >= 0) {
    score += 12;
  } else if (macdVal.macdLine > 0 && (macdVal.macdLine > macdVal.signalLine || regime === 'STRONG_TREND_UP')) {
    score += 6;
  } else if (macdVal.histogram < 0 && macdVal.macdLine < macdVal.signalLine && macdVal.macdLine <= 0) {
    score -= 12;
  } else if (macdVal.macdLine < 0 && (macdVal.macdLine < macdVal.signalLine || regime === 'STRONG_TREND_DOWN')) {
    score -= 6;
  } else if (macdVal.histogram > 0 && macdVal.macdLine > macdVal.signalLine) {
    score += 4;
  } else if (macdVal.histogram < 0 && macdVal.macdLine < macdVal.signalLine) {
    score -= 4;
  }

  if (rsi14 >= 52 && rsi14 <= 72) {
    score += 10;
    reasons.push(`Healthy bullish RSI (${rsi14.toFixed(1)})`);
  } else if (rsi14 > 72 && rsi14 <= 78) {
    score += 6;
    reasons.push(`Strong bullish momentum RSI (${rsi14.toFixed(1)})`);
  } else if (rsi14 <= 48 && rsi14 >= 28) {
    score -= 10;
    reasons.push(`Bearish momentum RSI (${rsi14.toFixed(1)})`);
  } else if (rsi14 < 28 && rsi14 >= 22) {
    score -= 6;
    reasons.push(`Strong bearish momentum RSI (${rsi14.toFixed(1)})`);
  } else if (rsi14 > 78) {
    score += regime === 'STRONG_TREND_UP' ? 6 : -8;
    reasons.push(`RSI overbought risk (${rsi14.toFixed(1)})`);
  } else if (rsi14 < 22) {
    score += regime === 'STRONG_TREND_DOWN' ? -6 : 8;
    reasons.push(`RSI oversold bounce risk (${rsi14.toFixed(1)})`);
  }

  // 4. ADX Directional Strength + Volume Expansion (+/- 12)
  if (adxVal.adx >= strategyConfig.minAdx) {
    const dir = adxVal.plusDi >= adxVal.minusDi ? 1 : -1;
    const fullStrength = volRatio >= 1.2 || adxVal.adx >= 30;
    score += dir * (fullStrength ? 12 : 6);
    if (fullStrength) {
      reasons.push(`ADX ${adxVal.adx.toFixed(1)} with ${volRatio.toFixed(2)}x volume`);
    }
  } else {
    reasons.push(`Weak trend strength (ADX ${adxVal.adx.toFixed(1)})`);
  }

  // 5. Funding Rate Crowding Guard (+/- 6)
  if (fundingRate > 0.0008) {
    score -= 6;
    reasons.push(`Elevated positive funding (${(fundingRate * 100).toFixed(3)}%)`);
  } else if (fundingRate < -0.0008) {
    score += 6;
    reasons.push(`Negative funding short squeeze skew (${(fundingRate * 100).toFixed(3)}%)`);
  }

  // 5b. High-Probability Range Mean-Reversion & Parabolic Spike Exhaustion Setups
  // Guardrail: never catch falling knives against an active 15m EMA stack below EMA 200 or bearish HTF trend
  const bearishRibbon = ema9 < ema21 && ema21 < ema50;
  const bullishRibbon = ema9 > ema21 && ema21 > ema50;

  const isBullishRangeBounce =
    regime === 'RANGING' &&
    bbBreakout === 'NONE' &&
    price <= bb.lower * 1.003 &&
    priceAction.bias === 'BULLISH' &&
    trend4h !== 'BEARISH' &&
    trend1h !== 'BEARISH' &&
    (!bearishRibbon || ema50 >= ema200) &&
    (sr.nearestSupport === null || price >= sr.nearestSupport * 0.995);

  const isBearishRangeReject =
    regime === 'RANGING' &&
    bbBreakout === 'NONE' &&
    price >= bb.upper * 0.997 &&
    priceAction.bias === 'BEARISH' &&
    trend4h !== 'BULLISH' &&
    trend1h !== 'BULLISH' &&
    (!bullishRibbon || ema50 <= ema200) &&
    (sr.nearestResistance === null || price <= sr.nearestResistance * 1.005);

  const isParabolicPumpFade =
    regime !== 'HIGH_VOLATILITY_CHOP' &&
    trend4h !== 'BULLISH' &&
    trend1h !== 'BULLISH' &&
    rsi14 >= 70 &&
    price >= bb.middle &&
    (price - ema9 > safeAtr * 1.6 || (lastCandle !== undefined && lastCandle.high - ema9 > safeAtr * 2.5)) &&
    (priceAction.bias === 'BEARISH' || rsiDiv === 'BEARISH');

  const isFlashDumpBounce =
    regime !== 'HIGH_VOLATILITY_CHOP' &&
    trend4h !== 'BEARISH' &&
    trend1h !== 'BEARISH' &&
    (!bearishRibbon || ema50 >= ema200) &&
    rsi14 <= 30 &&
    price <= bb.middle &&
    (ema9 - price > safeAtr * 1.6 || (lastCandle !== undefined && ema9 - lastCandle.low > safeAtr * 2.5)) &&
    (priceAction.bias === 'BULLISH' || (rsiDiv === 'BULLISH' && volRatio >= 1.3));

  if (isBullishRangeBounce) {
    score = Math.max(score, 68);
    reasons.push('Range mean-reversion bounce at Lower Bollinger Band');
  } else if (isBearishRangeReject) {
    score = Math.min(score, -68);
    reasons.push('Range mean-reversion rejection at Upper Bollinger Band');
  } else if (isParabolicPumpFade) {
    score = Math.min(score, -68);
    reasons.push('Parabolic spike exhaustion — bearish rejection scalp setup');
  } else if (isFlashDumpBounce) {
    score = Math.max(score, 68);
    reasons.push('Flash-dump exhaustion — bullish bounce scalp setup');
  } else if (regime === 'RANGING' || regime === 'HIGH_VOLATILITY_CHOP') {
    // Dampen trend score in ranging or choppy regimes unless backed by a high-volume Bollinger Squeeze breakout
    score *= bbBreakout !== 'NONE' ? 0.75 : 0.45;
  } else if (chop14 >= 61.8 && bbBreakout === 'NONE') {
    score *= 0.75;
    reasons.push(`Elevated choppiness (${chop14.toFixed(1)}) — trend dampened`);
  } else if (chop14 <= 38.2 && Math.abs(score) >= 25) {
    score += Math.sign(score) * 6;
    reasons.push(`Clean trend efficiency (CHOP ${chop14.toFixed(1)})`);
  }

  const technicalScore = clamp(Math.round(score), -100, 100);

  return {
    symbol,
    timestamp: candles15m.at(-1)?.closeTime ?? Date.now(),
    regime,
    trend4h,
    trend1h,
    trend15m,
    technicalScore,
    indicators15m,
    fundingRate,
    suggestedLongPlan: buildTradePlan(
      'LONG',
      price,
      atr14,
      sr.nearestSupport,
      sr.nearestResistance,
      strategyConfig,
    ),
    suggestedShortPlan: buildTradePlan(
      'SHORT',
      price,
      atr14,
      sr.nearestSupport,
      sr.nearestResistance,
      strategyConfig,
    ),
    reasons,
  };
}
