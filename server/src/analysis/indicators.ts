import type { Candle } from '@bot/shared';

export function sma(values: number[], period: number): number {
  if (values.length === 0 || period <= 0) return 0;
  const slice = values.slice(-period);
  return slice.reduce((acc, v) => acc + v, 0) / slice.length;
}

export function emaSeries(values: number[], period: number): number[] {
  if (values.length === 0) return [];
  const k = 2 / (period + 1);
  const result: number[] = new Array(values.length);

  if (values.length < period) {
    let running = values[0];
    result[0] = running;
    for (let i = 1; i < values.length; i++) {
      running = values[i] * k + running * (1 - k);
      result[i] = running;
    }
    return result;
  }

  let seed = 0;
  for (let i = 0; i < period; i++) seed += values[i];
  seed /= period;

  for (let i = 0; i < period - 1; i++) result[i] = values[i];
  result[period - 1] = seed;

  let prev = seed;
  for (let i = period; i < values.length; i++) {
    prev = values[i] * k + prev * (1 - k);
    result[i] = prev;
  }
  return result;
}

export function ema(values: number[], period: number): number {
  const series = emaSeries(values, period);
  return series.at(-1) ?? 0;
}

/**
 * Computes full Wilder RSI series aligned with input array indices (padding initial bars with 50).
 */
export function rsiSeries(values: number[], period = 14): number[] {
  if (values.length === 0) return [];
  if (values.length <= period) return values.map(() => 50);

  const result = new Array<number>(values.length).fill(50);
  let gainSum = 0;
  let lossSum = 0;
  for (let i = 1; i <= period; i++) {
    const diff = values[i] - values[i - 1];
    if (diff >= 0) gainSum += diff;
    else lossSum += -diff;
  }

  let avgGain = gainSum / period;
  let avgLoss = lossSum / period;
  result[period] = avgLoss === 0 ? (avgGain === 0 ? 50 : 100) : 100 - 100 / (1 + avgGain / avgLoss);

  for (let i = period + 1; i < values.length; i++) {
    const diff = values[i] - values[i - 1];
    const gain = diff > 0 ? diff : 0;
    const loss = diff < 0 ? -diff : 0;
    avgGain = (avgGain * (period - 1) + gain) / period;
    avgLoss = (avgLoss * (period - 1) + loss) / period;
    result[i] = avgLoss === 0 ? (avgGain === 0 ? 50 : 100) : 100 - 100 / (1 + avgGain / avgLoss);
  }

  return result;
}

export function rsi(values: number[], period = 14): number {
  return rsiSeries(values, period).at(-1) ?? 50;
}

export function macd(
  values: number[],
  fastPeriod = 12,
  slowPeriod = 26,
  signalPeriod = 9,
): { macdLine: number; signalLine: number; histogram: number } {
  if (values.length < slowPeriod + 2) {
    return { macdLine: 0, signalLine: 0, histogram: 0 };
  }
  const fast = emaSeries(values, fastPeriod);
  const slow = emaSeries(values, slowPeriod);
  const macdSeries = values.map((_, i) => fast[i] - slow[i]);
  const validMacd = macdSeries.slice(slowPeriod - 1);
  const signalSeries = emaSeries(validMacd, signalPeriod);

  const macdLine = validMacd.at(-1) ?? 0;
  const signalLine = signalSeries.at(-1) ?? 0;
  return {
    macdLine,
    signalLine,
    histogram: macdLine - signalLine,
  };
}

export function atr(candles: Candle[], period = 14): number {
  if (candles.length < 2) return 0;
  const trs: number[] = [];
  for (let i = 1; i < candles.length; i++) {
    const cur = candles[i];
    const prevClose = candles[i - 1].close;
    const tr = Math.max(
      cur.high - cur.low,
      Math.abs(cur.high - prevClose),
      Math.abs(cur.low - prevClose),
    );
    trs.push(tr);
  }

  if (trs.length < period) {
    return trs.reduce((a, b) => a + b, 0) / trs.length;
  }

  let wilderAtr = trs.slice(0, period).reduce((a, b) => a + b, 0) / period;
  for (let i = period; i < trs.length; i++) {
    wilderAtr = (wilderAtr * (period - 1) + trs[i]) / period;
  }
  return wilderAtr;
}

export function bollingerBands(
  values: number[],
  period = 20,
  stdMult = 2,
): { upper: number; middle: number; lower: number } {
  if (values.length === 0) return { upper: 0, middle: 0, lower: 0 };
  const slice = values.slice(-period);
  const middle = slice.reduce((a, b) => a + b, 0) / slice.length;
  const variance =
    slice.reduce((acc, v) => acc + (v - middle) ** 2, 0) / slice.length;
  const stdDev = Math.sqrt(variance);
  return {
    upper: middle + stdMult * stdDev,
    middle,
    lower: middle - stdMult * stdDev,
  };
}

export function adx(
  candles: Candle[],
  period = 14,
): { adx: number; plusDi: number; minusDi: number } {
  if (candles.length <= period * 2) {
    return { adx: 15, plusDi: 15, minusDi: 15 };
  }

  const trList: number[] = [];
  const plusDmList: number[] = [];
  const minusDmList: number[] = [];

  for (let i = 1; i < candles.length; i++) {
    const cur = candles[i];
    const prev = candles[i - 1];
    const upMove = cur.high - prev.high;
    const downMove = prev.low - cur.low;

    plusDmList.push(upMove > downMove && upMove > 0 ? upMove : 0);
    minusDmList.push(downMove > upMove && downMove > 0 ? downMove : 0);

    trList.push(
      Math.max(
        cur.high - cur.low,
        Math.abs(cur.high - prev.close),
        Math.abs(cur.low - prev.close),
      ),
    );
  }

  let smoothTr = trList.slice(0, period).reduce((a, b) => a + b, 0);
  let smoothPlusDm = plusDmList.slice(0, period).reduce((a, b) => a + b, 0);
  let smoothMinusDm = minusDmList.slice(0, period).reduce((a, b) => a + b, 0);

  const dxValues: number[] = [];
  let lastPlusDi = 0;
  let lastMinusDi = 0;

  for (let i = period; i < trList.length; i++) {
    if (i > period) {
      smoothTr = smoothTr - smoothTr / period + trList[i];
      smoothPlusDm = smoothPlusDm - smoothPlusDm / period + plusDmList[i];
      smoothMinusDm = smoothMinusDm - smoothMinusDm / period + minusDmList[i];
    }

    lastPlusDi = smoothTr > 0 ? (100 * smoothPlusDm) / smoothTr : 0;
    lastMinusDi = smoothTr > 0 ? (100 * smoothMinusDm) / smoothTr : 0;
    const diSum = lastPlusDi + lastMinusDi;
    dxValues.push(diSum > 0 ? (100 * Math.abs(lastPlusDi - lastMinusDi)) / diSum : 0);
  }

  if (dxValues.length < period) {
    const avgDx = dxValues.reduce((a, b) => a + b, 0) / Math.max(dxValues.length, 1);
    return { adx: avgDx, plusDi: lastPlusDi, minusDi: lastMinusDi };
  }

  let adxVal = dxValues.slice(0, period).reduce((a, b) => a + b, 0) / period;
  for (let i = period; i < dxValues.length; i++) {
    adxVal = (adxVal * (period - 1) + dxValues[i]) / period;
  }

  return {
    adx: adxVal,
    plusDi: lastPlusDi,
    minusDi: lastMinusDi,
  };
}

export function vwap(candles: Candle[]): number {
  if (candles.length === 0) return 0;
  let pvSum = 0;
  let volSum = 0;
  for (const c of candles) {
    const typical = (c.high + c.low + c.close) / 3;
    pvSum += typical * c.volume;
    volSum += c.volume;
  }
  return volSum > 0 ? pvSum / volSum : candles.at(-1)!.close;
}

export function volumeRatio(candles: Candle[], lookback = 20): number {
  if (candles.length < 2) return 1;
  const current = candles.at(-1)!.volume;
  const prior = candles.slice(-(lookback + 1), -1);
  if (prior.length === 0) return 1;
  const avg = prior.reduce((acc, c) => acc + c.volume, 0) / prior.length;
  return avg > 0 ? current / avg : 1;
}

export function detectSupportResistance(
  candles: Candle[],
  lookback = 80,
): { nearestSupport: number | null; nearestResistance: number | null } {
  const window = candles.slice(-lookback);
  if (window.length < 7) {
    return { nearestSupport: null, nearestResistance: null };
  }

  const currentPrice = window.at(-1)!.close;
  const supports: number[] = [];
  const resistances: number[] = [];

  for (let i = 2; i < window.length - 2; i++) {
    const c = window[i];
    if (
      c.low < window[i - 1].low &&
      c.low < window[i - 2].low &&
      c.low <= window[i + 1].low &&
      c.low <= window[i + 2].low
    ) {
      supports.push(c.low);
    }
    if (
      c.high > window[i - 1].high &&
      c.high > window[i - 2].high &&
      c.high >= window[i + 1].high &&
      c.high >= window[i + 2].high
    ) {
      resistances.push(c.high);
    }
  }

  const below = supports.filter((s) => s < currentPrice);
  const above = resistances.filter((r) => r > currentPrice);

  return {
    nearestSupport: below.length > 0 ? Math.max(...below) : null,
    nearestResistance: above.length > 0 ? Math.min(...above) : null,
  };
}

/**
 * Detects a Bollinger Bands squeeze breakout backed by above-average volume expansion.
 */
export function detectBollingerSqueezeBreakout(
  candles: Candle[],
  period = 20,
  stdMult = 2,
): 'BULLISH' | 'BEARISH' | 'NONE' {
  if (candles.length < period + 12) return 'NONE';
  if (volumeRatio(candles, 20) < 1.6) return 'NONE';

  const closes = candles.map((c) => c.close);
  const priorEnd = closes.length - 1;
  const priorCloses = closes.slice(0, priorEnd);
  const priorBand = bollingerBands(priorCloses, period, stdMult);
  if (priorBand.middle <= 0) return 'NONE';

  let minPriorWidth = Number.POSITIVE_INFINITY;
  let widthSum = 0;
  let widthCount = 0;
  const startIdx = Math.max(period, priorEnd - 12);
  for (let i = startIdx; i < priorEnd; i++) {
    const bb = bollingerBands(closes.slice(0, i + 1), period, stdMult);
    if (bb.middle <= 0) continue;
    const width = (bb.upper - bb.lower) / bb.middle;
    minPriorWidth = Math.min(minPriorWidth, width);
    widthSum += width;
    widthCount += 1;
  }

  const avgWidth = widthCount > 0 ? widthSum / widthCount : minPriorWidth;
  const wasSqueezed =
    minPriorWidth < 0.022 || (avgWidth > 0 && minPriorWidth <= avgWidth * 0.65);
  if (!wasSqueezed) return 'NONE';

  const latest = candles.at(-1)!;
  if (latest.close > priorBand.upper && latest.close > latest.open) return 'BULLISH';
  if (latest.close < priorBand.lower && latest.close < latest.open) return 'BEARISH';
  return 'NONE';
}

/**
 * Detects classical swing-based RSI divergence on recent closed candles.
 */
export function detectRsiDivergence(
  candles: Candle[],
  period = 14,
  lookback = 45,
): 'BULLISH' | 'BEARISH' | 'NONE' {
  const window = candles.slice(-Math.max(lookback, period + 20));
  if (window.length < period + 12) return 'NONE';

  const rsis = rsiSeries(
    window.map((c) => c.close),
    period,
  );
  const swingLows: number[] = [];
  const swingHighs: number[] = [];

  for (let i = period + 1; i <= window.length - 2; i++) {
    const cur = window[i];
    const prev1 = window[i - 1];
    const prev2 = window[i - 2];
    const next1 = window[i + 1];
    const next2 = i + 2 < window.length ? window[i + 2] : next1;

    if (cur.low <= prev1.low && cur.low <= prev2.low && cur.low <= next1.low && cur.low <= next2.low) {
      swingLows.push(i);
    }
    if (cur.high >= prev1.high && cur.high >= prev2.high && cur.high >= next1.high && cur.high >= next2.high) {
      swingHighs.push(i);
    }
  }

  if (swingLows.length >= 2) {
    const prevIdx = swingLows.at(-2)!;
    const currIdx = swingLows.at(-1)!;
    if (
      currIdx - prevIdx >= 5 &&
      currIdx >= window.length - 10 &&
      window[currIdx].low < window[prevIdx].low * 0.999 &&
      rsis[currIdx] > rsis[prevIdx] + 3 &&
      rsis[prevIdx] < 45
    ) {
      return 'BULLISH';
    }
  }

  if (swingHighs.length >= 2) {
    const prevIdx = swingHighs.at(-2)!;
    const currIdx = swingHighs.at(-1)!;
    if (
      currIdx - prevIdx >= 5 &&
      currIdx >= window.length - 10 &&
      window[currIdx].high > window[prevIdx].high * 1.001 &&
      rsis[currIdx] < rsis[prevIdx] - 3 &&
      rsis[prevIdx] > 55
    ) {
      return 'BEARISH';
    }
  }

  return 'NONE';
}

/**
 * Detects liquidity-sweep pin bars and engulfing candles on the latest closed bars.
 */
export function detectPriceActionPattern(
  candles: Candle[],
  sr: { nearestSupport: number | null; nearestResistance: number | null },
): { bias: 'BULLISH' | 'BEARISH' | 'NONE'; label: string | null } {
  if (candles.length < 2) return { bias: 'NONE', label: null };
  const prev = candles.at(-2)!;
  const curr = candles.at(-1)!;
  const range = curr.high - curr.low;
  if (range <= 0) return { bias: 'NONE', label: null };

  const body = Math.abs(curr.close - curr.open);
  const lowerWick = Math.min(curr.open, curr.close) - curr.low;
  const upperWick = curr.high - Math.max(curr.open, curr.close);

  if (
    lowerWick >= range * 0.55 &&
    lowerWick >= body * 2 &&
    upperWick <= range * 0.22 &&
    curr.close >= curr.low + range * 0.65
  ) {
    const sweptLiquidity =
      curr.low < prev.low || (sr.nearestSupport !== null && curr.low <= sr.nearestSupport * 1.003);
    return {
      bias: 'BULLISH',
      label: sweptLiquidity ? 'Bullish liquidity sweep & rejection wick' : 'Bullish pin bar rejection',
    };
  }

  if (
    upperWick >= range * 0.55 &&
    upperWick >= body * 2 &&
    lowerWick <= range * 0.22 &&
    curr.close <= curr.high - range * 0.65
  ) {
    const sweptLiquidity =
      curr.high > prev.high ||
      (sr.nearestResistance !== null && curr.high >= sr.nearestResistance * 0.997);
    return {
      bias: 'BEARISH',
      label: sweptLiquidity ? 'Bearish liquidity sweep & rejection wick' : 'Bearish pin bar rejection',
    };
  }

  const prevBody = Math.abs(prev.close - prev.open);
  if (
    prev.close < prev.open &&
    curr.close > curr.open &&
    curr.open <= prev.close * 1.001 &&
    curr.close > prev.open &&
    body > prevBody * 1.1
  ) {
    return { bias: 'BULLISH', label: 'Bullish engulfing candle' };
  }

  if (
    prev.close > prev.open &&
    curr.close < curr.open &&
    curr.open >= prev.close * 0.999 &&
    curr.close < prev.open &&
    body > prevBody * 1.1
  ) {
    return { bias: 'BEARISH', label: 'Bearish engulfing candle' };
  }

  return { bias: 'NONE', label: null };
}

export interface OrderFlowDeltaResult {
  available: boolean;
  takerBuyRatio: number;
  deltaRatio: number;
  bias: 'BULLISH' | 'BEARISH' | 'NEUTRAL';
  absorption: 'BULLISH_ABSORPTION' | 'BEARISH_ABSORPTION' | 'NONE';
  label: string | null;
}

/**
 * Analyzes Binance Futures aggressive taker buy vs taker sell volume delta
 * across recent closed candles to confirm real order-flow backing and spot absorption traps.
 */
export function analyzeOrderFlowDelta(
  candles: Candle[],
  lookback = 6,
): OrderFlowDeltaResult {
  const window = candles.slice(-Math.max(3, lookback));
  const withTaker = window.filter(
    (c) => typeof c.takerBuyVolume === 'number' && Number.isFinite(c.takerBuyVolume) && c.volume > 0,
  );
  if (withTaker.length < 3) {
    return {
      available: false,
      takerBuyRatio: 0.5,
      deltaRatio: 0,
      bias: 'NEUTRAL',
      absorption: 'NONE',
      label: null,
    };
  }

  let totalVol = 0;
  let totalTakerBuy = 0;
  for (const c of withTaker) {
    totalVol += c.volume;
    totalTakerBuy += Math.min(c.takerBuyVolume!, c.volume);
  }
  if (totalVol <= 0) {
    return {
      available: false,
      takerBuyRatio: 0.5,
      deltaRatio: 0,
      bias: 'NEUTRAL',
      absorption: 'NONE',
      label: null,
    };
  }

  const takerBuyRatio = totalTakerBuy / totalVol;
  const deltaRatio = (2 * totalTakerBuy - totalVol) / totalVol;

  const recent2 = withTaker.slice(-2);
  const r2Vol = recent2.reduce((s, c) => s + c.volume, 0);
  const r2Buy = recent2.reduce((s, c) => s + Math.min(c.takerBuyVolume!, c.volume), 0);
  const r2BuyRatio = r2Vol > 0 ? r2Buy / r2Vol : takerBuyRatio;

  const firstClose = withTaker[0]!.open;
  const latestClose = withTaker.at(-1)!.close;
  const windowChangePct = firstClose > 0 ? ((latestClose - firstClose) / firstClose) * 100 : 0;

  let absorption: 'BULLISH_ABSORPTION' | 'BEARISH_ABSORPTION' | 'NONE' = 'NONE';
  if (windowChangePct <= -0.4 && r2BuyRatio >= 0.56) {
    absorption = 'BULLISH_ABSORPTION';
  } else if (windowChangePct >= 0.4 && r2BuyRatio <= 0.44) {
    absorption = 'BEARISH_ABSORPTION';
  }

  let bias: 'BULLISH' | 'BEARISH' | 'NEUTRAL' = 'NEUTRAL';
  let label: string | null = null;
  if (deltaRatio >= 0.14) {
    bias = 'BULLISH';
    label = `Strong taker buy flow (${(takerBuyRatio * 100).toFixed(0)}%)`;
  } else if (deltaRatio <= -0.14) {
    bias = 'BEARISH';
    label = `Strong taker sell flow (${((1 - takerBuyRatio) * 100).toFixed(0)}%)`;
  }

  return {
    available: true,
    takerBuyRatio,
    deltaRatio,
    bias,
    absorption,
    label,
  };
}

/**
 * Computes the Choppiness Index (0..100) over the given lookback window:
 * values >= 61.8 indicate sideways/choppy consolidation; <= 38.2 indicate clean directional trending.
 */
export function choppinessIndex(candles: Candle[], period = 14): number {
  if (candles.length < period + 1 || period < 2) return 50;
  const start = candles.length - period;
  let sumTr = 0;
  let highestHigh = -Infinity;
  let lowestLow = Infinity;

  for (let i = start; i < candles.length; i++) {
    const cur = candles[i]!;
    const prevClose = candles[i - 1]!.close;
    const tr = Math.max(
      cur.high - cur.low,
      Math.abs(cur.high - prevClose),
      Math.abs(cur.low - prevClose),
    );
    sumTr += tr;
    if (cur.high > highestHigh) highestHigh = cur.high;
    if (cur.low < lowestLow) lowestLow = cur.low;
  }

  const range = highestHigh - lowestLow;
  if (range <= 0 || sumTr <= 0) return 50;
  const raw = (100 * Math.log10(sumTr / range)) / Math.log10(period);
  return Math.max(0, Math.min(100, raw));
}

export interface KlingerResult {
  kvo: number;
  signal: number;
  histogram: number;
  prevHistogram: number;
  reversal: 'BULLISH' | 'BEARISH' | 'NONE';
}

/**
 * Computes the Klinger Volume Oscillator (inspired by OctoBot's KlingerOscillatorReversalConfirmationMomentumEvaluator)
 * to confirm trend continuation and volume-backed reversals.
 */
export function klingerOscillator(
  candles: Candle[],
  shortPeriod = 34,
  longPeriod = 55,
  signalPeriod = 13,
): KlingerResult {
  if (candles.length < 10) {
    return { kvo: 0, signal: 0, histogram: 0, prevHistogram: 0, reversal: 'NONE' };
  }

  const effLong = Math.min(longPeriod, Math.max(12, Math.floor(candles.length * 0.6)));
  const effShort = Math.min(shortPeriod, Math.max(6, Math.floor(effLong * 0.62)));
  const effSignal = Math.min(signalPeriod, Math.max(4, Math.floor(effShort * 0.4)));

  const vf: number[] = new Array(candles.length).fill(0);
  let prevTrend = 1;
  let cm = 0;

  for (let i = 1; i < candles.length; i++) {
    const cur = candles[i]!;
    const prev = candles[i - 1]!;
    const hlcCur = cur.high + cur.low + cur.close;
    const hlcPrev = prev.high + prev.low + prev.close;
    const trend = hlcCur >= hlcPrev ? 1 : -1;
    const dm = Math.max(0, cur.high - cur.low);
    const prevDm = Math.max(0, prev.high - prev.low);

    if (trend === prevTrend) {
      cm += dm;
    } else {
      cm = prevDm + dm;
    }
    prevTrend = trend;

    if (cm > 0 && cur.volume > 0) {
      const temp = Math.abs(2 * (dm / cm) - 1);
      vf[i] = cur.volume * temp * trend * 100;
    }
  }

  const shortEma = emaSeries(vf, effShort);
  const longEma = emaSeries(vf, effLong);
  const kvoSeries = vf.map((_, i) => shortEma[i]! - longEma[i]!);
  const signalSeries = emaSeries(kvoSeries, effSignal);

  const kvo = kvoSeries.at(-1) ?? 0;
  const signal = signalSeries.at(-1) ?? 0;
  const histogram = kvo - signal;
  const prevKvo = kvoSeries.at(-2) ?? kvo;
  const prevSignal = signalSeries.at(-2) ?? signal;
  const prevHistogram = prevKvo - prevSignal;

  let reversal: 'BULLISH' | 'BEARISH' | 'NONE' = 'NONE';
  if (prevHistogram <= 0 && histogram > 0) {
    reversal = 'BULLISH';
  } else if (prevHistogram >= 0 && histogram < 0) {
    reversal = 'BEARISH';
  }

  return {
    kvo,
    signal,
    histogram,
    prevHistogram,
    reversal,
  };
}
