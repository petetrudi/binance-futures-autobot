import type {
  PolymarketConfig,
  PolymarketMarket,
  PolymarketOutcomeSide,
  PolymarketStrategyType,
} from '@bot/shared';
import type { PriceHistoryPoint, RawPolymarketMarket } from './polymarketClient.js';

export interface SpotMarketInfo {
  price: number;
  intradayRangePct?: number;
  trendBias?: 'BULLISH' | 'BEARISH' | 'NEUTRAL';
}

export interface ParsedCryptoQuestion {
  symbol: string;
  strikePrice: number;
  direction: 'ABOVE' | 'BELOW' | 'REACH' | 'DIP';
}

export interface EventOrderflowContext {
  history?: PriceHistoryPoint[];
  bidDepthUsdt?: number;
  askDepthUsdt?: number;
  watched?: boolean;
}

export interface HistoryVolatilityMetrics {
  priceChange1hPct: number;
  priceChange24hPct: number;
  mean6h: number;
  devFrom6hMeanPct: number;
  range24hPct: number;
}

const SYMBOL_PATTERNS: Array<[RegExp, string]> = [
  [/\b(bitcoin|btc)\b/i, 'BTCUSDT'],
  [/\b(ethereum|ether|eth)\b/i, 'ETHUSDT'],
  [/\b(solana|sol)\b/i, 'SOLUSDT'],
  [/\b(xrp|ripple)\b/i, 'XRPUSDT'],
  [/\b(bnb|binance\s*coin)\b/i, 'BNBUSDT'],
  [/\b(dogecoin|doge)\b/i, 'DOGEUSDT'],
];

function clamp(val: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, val));
}

/**
 * Standard normal cumulative distribution function (Abramowitz & Stegun 7.1.26).
 */
export function normalCdf(z: number): number {
  if (!Number.isFinite(z)) return z > 0 ? 1 : 0;
  const sign = z < 0 ? -1 : 1;
  const x = Math.abs(z) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * x);
  const poly =
    ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) *
      t +
      0.254829592) *
    t;
  const erf = 1 - poly * Math.exp(-x * x);
  return 0.5 * (1 + sign * erf);
}

/**
 * Parses Polymarket crypto price-target questions into Binance perpetual symbols, strike prices, and payoff direction.
 */
export function parseCryptoMarketQuestion(question: string): ParsedCryptoQuestion | null {
  if (!question || /\b(fdv|market\s*cap|tvl|dominance|etf\s+inflow|dominate)\b/i.test(question)) {
    return null;
  }

  let symbol: string | null = null;
  for (const [pat, sym] of SYMBOL_PATTERNS) {
    if (pat.test(question)) {
      symbol = sym;
      break;
    }
  }
  if (!symbol) return null;

  const strikeMatch = question.match(/\$\s*([\d,]+(?:\.\d+)?)\s*([km])?\b/i);
  if (!strikeMatch) return null;

  const rawNum = Number(strikeMatch[1].replace(/,/g, ''));
  if (!Number.isFinite(rawNum) || rawNum <= 0) return null;
  const suffix = (strikeMatch[2] || '').toLowerCase();
  const multiplier = suffix === 'm' ? 1_000_000 : suffix === 'k' ? 1_000 : 1;
  const strikePrice = rawNum * multiplier;

  if (strikePrice > 2_000_000) return null;

  let direction: ParsedCryptoQuestion['direction'] | null = null;
  if (/\b(above|over|exceed|greater\s+than|higher\s+than|at\s+least)\b/i.test(question)) {
    direction = 'ABOVE';
  } else if (/\b(below|under|less\s+than|lower\s+than|at\s+most)\b/i.test(question)) {
    direction = 'BELOW';
  } else if (/\b(reach|hit|touch|climb\s+to|rally\s+to)\b/i.test(question)) {
    direction = 'REACH';
  } else if (/\b(dip|drop|fall|crash)\b/i.test(question)) {
    direction = 'DIP';
  }

  if (!direction) return null;
  return { symbol, strikePrice, direction };
}

/**
 * Estimates log-normal probability for binary crypto price-target contracts (digital or one-touch barrier).
 */
export function estimateCryptoFairYesProb(
  spot: number,
  strike: number,
  direction: ParsedCryptoQuestion['direction'],
  hoursToExpiry: number,
  annualVol = 0.7,
): number {
  if (spot <= 0 || strike <= 0) return 0.5;
  const tYears = Math.max(hoursToExpiry, 0.25) / (24 * 365);
  const sigma = clamp(annualVol, 0.25, 1.8);
  const sigmaSqrtT = sigma * Math.sqrt(tYears);

  if (direction === 'REACH') {
    if (spot >= strike) return 0.98;
    const dist = Math.abs(Math.log(strike / spot));
    return clamp(2 * normalCdf(-dist / sigmaSqrtT) * 0.78, 0.01, 0.96);
  }
  if (direction === 'DIP') {
    if (spot <= strike) return 0.98;
    const dist = Math.abs(Math.log(strike / spot));
    return clamp(2 * normalCdf(-dist / sigmaSqrtT) * 0.78, 0.01, 0.96);
  }

  const d2 = (Math.log(spot / strike) - 0.5 * sigma * sigma * tYears) / sigmaSqrtT;
  const probAbove = normalCdf(d2);
  const rawProb = direction === 'ABOVE' ? probAbove : 1 - probAbove;
  return clamp(rawProb, 0.01, 0.99);
}

/**
 * Extracts short-term momentum, 24h range, and 6h mean deviation from 15-minute CLOB price history.
 */
export function computeHistoryMetrics(
  history: PriceHistoryPoint[],
  currentYesPrice: number,
): HistoryVolatilityMetrics {
  if (history.length === 0) {
    return {
      priceChange1hPct: 0,
      priceChange24hPct: 0,
      mean6h: currentYesPrice,
      devFrom6hMeanPct: 0,
      range24hPct: 0,
    };
  }

  const firstP = history[0]?.p ?? currentYesPrice;
  const idx1h = Math.max(0, history.length - 5);
  const p1h = history[idx1h]?.p ?? firstP;
  const recent6h = history.slice(-24);
  const mean6h =
    recent6h.reduce((sum, pt) => sum + pt.p, 0) / Math.max(1, recent6h.length);

  let minP = currentYesPrice;
  let maxP = currentYesPrice;
  for (const pt of history) {
    if (pt.p < minP) minP = pt.p;
    if (pt.p > maxP) maxP = pt.p;
  }

  return {
    priceChange1hPct: Number(((currentYesPrice - p1h) * 100).toFixed(2)),
    priceChange24hPct: Number(((currentYesPrice - firstP) * 100).toFixed(2)),
    mean6h,
    devFrom6hMeanPct: Number(((currentYesPrice - mean6h) * 100).toFixed(2)),
    range24hPct: Number(((maxP - minP) * 100).toFixed(2)),
  };
}

/**
 * Evaluates a Polymarket contract for pair arbitrage, Binance-derived crypto mispricing,
 * or non-crypto event volatility/orderflow breakout and spike fade.
 */
export function evaluatePolymarketOpportunity(
  raw: RawPolymarketMarket,
  spotBySymbol: Map<string, SpotMarketInfo>,
  config: PolymarketConfig,
  nowMs = Date.now(),
  orderflowCtx?: EventOrderflowContext,
): PolymarketMarket {
  const yesAsk = clamp(raw.bestAsk > 0 ? raw.bestAsk : raw.yesPrice, 0.01, 0.99);
  const yesBid = clamp(raw.bestBid > 0 ? raw.bestBid : raw.yesPrice, 0.01, yesAsk);
  const noAsk = clamp(raw.bestBid > 0 ? 1 - raw.bestBid : raw.noPrice, 0.01, 0.99);
  const spreadPct = raw.spread * 100;
  const watched = Boolean(orderflowCtx?.watched);

  const reasons: string[] = [];
  const vetoReasons: string[] = [];

  if (!raw.acceptingOrders) {
    vetoReasons.push('Market not accepting orders');
  }
  if (raw.liquidity < config.minLiquidityUsdt) {
    vetoReasons.push(
      `Liquidity $${raw.liquidity.toFixed(0)} below min $${config.minLiquidityUsdt.toFixed(0)}`,
    );
  }
  if (raw.volume24hr < config.minVolume24hUsdt) {
    vetoReasons.push(
      `24h Vol $${raw.volume24hr.toFixed(0)} below min $${config.minVolume24hUsdt.toFixed(0)}`,
    );
  }
  if (spreadPct > config.maxSpreadPct) {
    vetoReasons.push(`Spread ${spreadPct.toFixed(1)}% exceeds max ${config.maxSpreadPct}%`);
  }

  let strategyType: PolymarketStrategyType = 'MARKET_WATCH';
  let recommendedSide: PolymarketOutcomeSide | 'HOLD' = 'HOLD';
  let edgePct = 0;
  let confidence = 0;
  let cryptoSymbol: string | undefined;
  let strikePrice: number | undefined;
  let direction: ParsedCryptoQuestion['direction'] | undefined;
  let spotPrice: number | undefined;
  let fairYesProb: number | undefined;
  let priceChange1hPct: number | undefined;
  let priceChange24hPct: number | undefined;
  let range24hPct: number | undefined;
  let bidAskImbalance: number | undefined;

  if (orderflowCtx?.history && orderflowCtx.history.length > 0) {
    const metrics = computeHistoryMetrics(orderflowCtx.history, raw.yesPrice);
    priceChange1hPct = metrics.priceChange1hPct;
    priceChange24hPct = metrics.priceChange24hPct;
    range24hPct = metrics.range24hPct;
  }
  if (
    orderflowCtx?.bidDepthUsdt !== undefined &&
    orderflowCtx?.askDepthUsdt !== undefined &&
    orderflowCtx.askDepthUsdt > 0
  ) {
    bidAskImbalance = Number(
      (orderflowCtx.bidDepthUsdt / orderflowCtx.askDepthUsdt).toFixed(2),
    );
  }

  const telemetryPatch = {
    ...(priceChange1hPct !== undefined ? { priceChange1hPct } : {}),
    ...(priceChange24hPct !== undefined ? { priceChange24hPct } : {}),
    ...(range24hPct !== undefined ? { range24hPct } : {}),
    ...(bidAskImbalance !== undefined ? { bidAskImbalance } : {}),
    ...(watched ? { watched } : {}),
  };

  // Strategy B: Structural YES + NO <= 0.985 pair arbitrage
  const pairCost = yesAsk + noAsk;
  if (yesAsk > 0.02 && noAsk > 0.02 && pairCost <= 0.985) {
    strategyType = 'ARBITRAGE_PAIR';
    edgePct = Number(((1 - pairCost) * 100).toFixed(2));
    reasons.push(
      `YES ask ($${yesAsk.toFixed(3)}) + NO ask ($${noAsk.toFixed(3)}) = $${pairCost.toFixed(3)} (< $0.985)`,
    );
    if (vetoReasons.length === 0) {
      recommendedSide = 'BOTH';
      confidence = Math.round(clamp(75 + edgePct * 3, 75, 98));
    }
    return {
      ...raw,
      bestBid: yesBid,
      bestAsk: yesAsk,
      ...telemetryPatch,
      edgePct,
      recommendedSide,
      strategyType,
      confidence,
      reasons,
      vetoReasons,
      updatedAt: nowMs,
    };
  }

  // Strategy A: Crypto Price-Target Synergy with Binance Live Prices
  const parsed = parseCryptoMarketQuestion(raw.question);
  if (parsed) {
    cryptoSymbol = parsed.symbol;
    strikePrice = parsed.strikePrice;
    direction = parsed.direction;
    const spotInfo = spotBySymbol.get(parsed.symbol);
    if (spotInfo && spotInfo.price > 0) {
      spotPrice = spotInfo.price;
      const endMs = raw.endDate ? Date.parse(raw.endDate) : NaN;
      const hoursToExpiry = Number.isFinite(endMs) ? (endMs - nowMs) / 3_600_000 : NaN;

      if (!Number.isFinite(hoursToExpiry) || hoursToExpiry < 1 || hoursToExpiry > 24 * 45) {
        vetoReasons.push('Expiry outside 1h–45d quantitative pricing window');
      } else {
        strategyType = 'CRYPTO_PRICE_MODEL';
        const annualVol =
          spotInfo.intradayRangePct && spotInfo.intradayRangePct > 0
            ? clamp((spotInfo.intradayRangePct / 100) * Math.sqrt(365) * 0.55, 0.35, 0.85)
            : 0.52;
        fairYesProb = Number(
          estimateCryptoFairYesProb(
            spotInfo.price,
            parsed.strikePrice,
            parsed.direction,
            hoursToExpiry,
            annualVol,
          ).toFixed(4),
        );

        const edgeYes = (fairYesProb - yesAsk) * 100;
        const edgeNo = (1 - fairYesProb - noAsk) * 100;
        const bestSide: PolymarketOutcomeSide = edgeYes >= edgeNo ? 'YES' : 'NO';
        const bestEdge = bestSide === 'YES' ? edgeYes : edgeNo;
        const entryCost = bestSide === 'YES' ? yesAsk : noAsk;

        edgePct = Number(bestEdge.toFixed(2));
        reasons.push(
          `${parsed.symbol} spot $${spotInfo.price.toFixed(spotInfo.price >= 100 ? 0 : 2)} vs strike $${parsed.strikePrice} (${parsed.direction}, ${hoursToExpiry.toFixed(0)}h left)`,
        );
        reasons.push(
          `Model fair YES ${(fairYesProb * 100).toFixed(1)}% vs market ask ${(yesAsk * 100).toFixed(1)}%`,
        );

        const isBullishCryptoBet =
          (bestSide === 'YES' && (parsed.direction === 'ABOVE' || parsed.direction === 'REACH')) ||
          (bestSide === 'NO' && (parsed.direction === 'BELOW' || parsed.direction === 'DIP'));
        const isBearishCryptoBet =
          (bestSide === 'YES' && (parsed.direction === 'BELOW' || parsed.direction === 'DIP')) ||
          (bestSide === 'NO' && (parsed.direction === 'ABOVE' || parsed.direction === 'REACH'));
        if (spotInfo.trendBias === 'BEARISH' && isBullishCryptoBet) {
          vetoReasons.push(
            `Binance ${parsed.symbol} trend is BEARISH — blocking bullish crypto bet`,
          );
        } else if (spotInfo.trendBias === 'BULLISH' && isBearishCryptoBet) {
          vetoReasons.push(
            `Binance ${parsed.symbol} trend is BULLISH — blocking bearish crypto bet`,
          );
        }

        if ((parsed.direction === 'REACH' || parsed.direction === 'DIP') && hoursToExpiry < 72) {
          const strikeDistPct =
            (Math.abs(parsed.strikePrice - spotInfo.price) / spotInfo.price) * 100;
          if (strikeDistPct < 6) {
            vetoReasons.push(
              `Short-term ${parsed.direction} (<72h) within ${strikeDistPct.toFixed(1)}% of spot is too whipsaw-prone`,
            );
          }
        }

        if (entryCost < 0.2 || entryCost > 0.75) {
          vetoReasons.push(
            `Contract price $${entryCost.toFixed(2)} outside 0.20–0.75 positive-R:R trade zone`,
          );
        }
        if (bestEdge < config.minEdgePct) {
          vetoReasons.push(`Model edge ${bestEdge.toFixed(1)}% below min ${config.minEdgePct}%`);
        }

        if (vetoReasons.length === 0) {
          recommendedSide = bestSide;
          confidence = Math.round(clamp(58 + bestEdge * 1.4, 60, 96));
        }
      }
    }
  } else if (orderflowCtx?.history && orderflowCtx.history.length >= 8) {
    // Strategy C: Event / Politics / Tech Volatility & Orderflow Imbalance
    const metrics = computeHistoryMetrics(orderflowCtx.history, raw.yesPrice);
    const imb = bidAskImbalance ?? 1;

    if (metrics.range24hPct >= 5) {
      strategyType = 'EVENT_VOLATILITY';
    }

    let candidateSide: PolymarketOutcomeSide | null = null;
    let candidateEdge = 0;

    if (metrics.priceChange1hPct >= 3 && imb >= 1.7) {
      candidateSide = 'YES';
      candidateEdge = Math.min(25, metrics.priceChange1hPct * 1.4 + (imb - 1.2) * 4);
      reasons.push(
        `Orderflow breakout: YES +${metrics.priceChange1hPct.toFixed(1)}pp (1h) with ${imb.toFixed(1)}x bid depth`,
      );
    } else if (metrics.priceChange1hPct <= -3 && imb <= 0.6) {
      candidateSide = 'NO';
      candidateEdge = Math.min(
        25,
        Math.abs(metrics.priceChange1hPct) * 1.4 + (1 / Math.max(imb, 0.15) - 1.2) * 3.5,
      );
      reasons.push(
        `Orderflow breakdown: YES ${metrics.priceChange1hPct.toFixed(1)}pp (1h) with heavy ask pressure (${imb.toFixed(2)}x)`,
      );
    } else if (metrics.range24hPct >= 7 && metrics.devFrom6hMeanPct >= 8 && imb <= 1.25) {
      candidateSide = 'NO';
      candidateEdge = Math.min(22, metrics.devFrom6hMeanPct * 0.85);
      reasons.push(
        `Overreaction fade: YES +${metrics.devFrom6hMeanPct.toFixed(1)}pp above 6h mean without bid support`,
      );
    } else if (metrics.range24hPct >= 7 && metrics.devFrom6hMeanPct <= -8 && imb >= 0.8) {
      candidateSide = 'YES';
      candidateEdge = Math.min(22, Math.abs(metrics.devFrom6hMeanPct) * 0.85);
      reasons.push(
        `Panic fade: YES ${metrics.devFrom6hMeanPct.toFixed(1)}pp below 6h mean with stabilizing book`,
      );
    } else if (metrics.range24hPct >= 5) {
      reasons.push(
        `Volatile ${metrics.range24hPct.toFixed(1)}pp 24h range (1h ${metrics.priceChange1hPct >= 0 ? '+' : ''}${metrics.priceChange1hPct.toFixed(1)}pp, book ${imb.toFixed(2)}x)`,
      );
    }

    if (candidateSide !== null) {
      edgePct = Number(candidateEdge.toFixed(2));
      const entryCost = candidateSide === 'YES' ? yesAsk : noAsk;
      if (entryCost < 0.18 || entryCost > 0.78) {
        vetoReasons.push(
          `Event contract price $${entryCost.toFixed(2)} outside 0.18–0.78 positive-R:R trade zone`,
        );
      }
      if (candidateEdge < config.minEdgePct) {
        vetoReasons.push(
          `Volatility edge ${candidateEdge.toFixed(1)}% below min ${config.minEdgePct}%`,
        );
      }
      if (vetoReasons.length === 0) {
        recommendedSide = candidateSide;
        confidence = Math.round(clamp(60 + candidateEdge * 1.4, 60, 94));
      }
    }
  }

  return {
    ...raw,
    bestBid: yesBid,
    bestAsk: yesAsk,
    ...(cryptoSymbol ? { cryptoSymbol } : {}),
    ...(strikePrice !== undefined ? { strikePrice } : {}),
    ...(direction ? { direction } : {}),
    ...(spotPrice !== undefined ? { spotPrice } : {}),
    ...(fairYesProb !== undefined ? { fairYesProb } : {}),
    ...telemetryPatch,
    edgePct,
    recommendedSide,
    strategyType,
    confidence,
    reasons,
    vetoReasons,
    updatedAt: nowMs,
  };
}
