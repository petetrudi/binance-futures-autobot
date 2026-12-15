import { randomUUID } from 'node:crypto';
import {
  DEFAULT_STRATEGY_CONFIG,
  type CoinNewsContext,
  type SignalAction,
  type StrategyConfig,
  type TechnicalAnalysis,
  type TradeSignal,
} from '@bot/shared';
import {
  evaluateOctoBotMatrix,
  resolvePullbackLimitPrice,
  type InstantFluctuationReading,
} from '../analysis/octobotMatrix.js';

export interface DecisionInput {
  technical: TechnicalAnalysis;
  newsContext: CoinNewsContext;
  btcChange1hPct: number;
  btcChange15mPct?: number;
  btcTrend1h?: 'BULLISH' | 'BEARISH' | 'NEUTRAL';
  btcTrend15m?: 'BULLISH' | 'BEARISH' | 'NEUTRAL';
  oiChangePct?: number | null;
  quoteVolume24h?: number;
  instantFluctuation?: InstantFluctuationReading;
  strategyConfig?: StrategyConfig;
}

/**
 * Fuses multi-timeframe technical analysis, OctoBot-style Evaluator Matrix (-1..+1),
 * news sentiment intelligence, and macro filters into an actionable TradeSignal.
 */
export function evaluateSignal({
  technical,
  newsContext,
  btcChange1hPct,
  btcChange15mPct = 0,
  btcTrend1h = 'NEUTRAL',
  btcTrend15m = 'NEUTRAL',
  oiChangePct = null,
  quoteVolume24h,
  instantFluctuation,
  strategyConfig = DEFAULT_STRATEGY_CONFIG,
}: DecisionInput): TradeSignal {
  const reasons = [...technical.reasons, ...newsContext.headlineSummaries.slice(0, 2)];
  const vetoReasons: string[] = [];

  // Adaptive weighting: neutral/low-impact chatter should not dilute a clean technical trend;
  // news weighs in once directional sentiment or a high-impact catalyst is present.
  const hasNews = newsContext.articleCount > 0;
  const hasActionableNews =
    hasNews &&
    (newsContext.hasBlackSwanAlert ||
      newsContext.hasRecentHighImpact ||
      Math.abs(newsContext.newsScore) >= 15);
  const hasStrongCatalyst =
    hasActionableNews && newsContext.hasRecentHighImpact && newsContext.coinSpecificCount > 0;
  const techWeight = !hasActionableNews ? 1.0 : hasStrongCatalyst ? 0.55 : 0.7;
  const newsWeight = !hasActionableNews ? 0.0 : hasStrongCatalyst ? 0.45 : 0.3;

  const compositeScore = Math.round(
    technical.technicalScore * techWeight + newsContext.newsScore * newsWeight,
  );

  // Determine directional candidate from composite score (or technical anchor if neutral news)
  const rawSide: 'LONG' | 'SHORT' | null =
    compositeScore >= 20 ? 'LONG' : compositeScore <= -20 ? 'SHORT' : null;

  const plan =
    rawSide === 'SHORT' ? technical.suggestedShortPlan : technical.suggestedLongPlan;

  // Confidence scales cleanly from 0-100 combining score magnitude & alignment bonus
  const sameSideNews =
    (rawSide === 'LONG' && newsContext.newsScore > 15) ||
    (rawSide === 'SHORT' && newsContext.newsScore < -15);
  const alignmentBonus = sameSideNews ? 10 : 0;
  const confidence = Math.min(100, Math.round(Math.abs(compositeScore) * 1.05 + alignmentBonus));

  // Hard Safety Vetoes
  if (newsContext.hasBlackSwanAlert) {
    vetoReasons.push('Black Swan critical news alert active — blocking new entries');
  }

  if (technical.regime === 'HIGH_VOLATILITY_CHOP') {
    vetoReasons.push('High volatility chop regime detected');
  }

  const isSqueezeBreakout = technical.reasons.some((r) => r.includes('Bollinger Squeeze'));
  const isExhaustionFade = technical.reasons.some((r) => /exhaustion/i.test(r));
  const isMeanReversion = technical.reasons.some((r) => /mean-reversion/i.test(r));
  const isPullbackBounce = technical.reasons.some((r) =>
    /pullback (?:bounce|rejection)/i.test(r),
  );
  const chop14 = technical.indicators15m.choppiness14 ?? 50;
  const minRequiredAdx = isSqueezeBreakout
    ? Math.max(18, strategyConfig.minAdx - 4)
    : strategyConfig.minAdx;
  if (technical.indicators15m.adx14 < minRequiredAdx) {
    vetoReasons.push(
      `ADX ${technical.indicators15m.adx14.toFixed(1)} below minimum ${minRequiredAdx}`,
    );
  }

  if (
    (rawSide === 'LONG' || technical.technicalScore >= 40) &&
    newsContext.hasRecentHighImpact &&
    newsContext.newsScore <= -45
  ) {
    vetoReasons.push(
      `High-impact bearish news conflict (news score ${newsContext.newsScore})`,
    );
  }

  if (
    (rawSide === 'SHORT' || technical.technicalScore <= -40) &&
    newsContext.hasRecentHighImpact &&
    newsContext.newsScore >= 45
  ) {
    vetoReasons.push(
      `High-impact bullish news conflict (news score ${newsContext.newsScore})`,
    );
  }

  if (technical.symbol !== 'BTCUSDT') {
    const btcShockThreshold =
      technical.regime === 'RANGING'
        ? Math.min(strategyConfig.btcMacroShockPct, 1.0)
        : strategyConfig.btcMacroShockPct;
    if (rawSide === 'LONG' && btcChange1hPct <= -btcShockThreshold) {
      vetoReasons.push(`BTC 1H macro dump (${btcChange1hPct.toFixed(2)}%) blocks altcoin LONG`);
    }
    if (rawSide === 'SHORT' && btcChange1hPct >= btcShockThreshold) {
      vetoReasons.push(`BTC 1H macro surge (+${btcChange1hPct.toFixed(2)}%) blocks altcoin SHORT`);
    }

    // Beta alignment guard: block sudden 15m BTC counter-impulses and aligned 15m+1H counter-BTC altcoin trades
    if (rawSide === 'LONG' && btcChange15mPct <= -0.8) {
      vetoReasons.push(`BTC 15m sharp drop (${btcChange15mPct.toFixed(2)}%) blocks altcoin LONG`);
    }
    if (rawSide === 'SHORT' && btcChange15mPct >= 0.8) {
      vetoReasons.push(`BTC 15m sharp bounce (+${btcChange15mPct.toFixed(2)}%) blocks altcoin SHORT`);
    }

    const coinBullCatalyst = newsContext.coinSpecificCount > 0 && newsContext.newsScore >= 30;
    const coinBearCatalyst = newsContext.coinSpecificCount > 0 && newsContext.newsScore <= -30;
    if (rawSide === 'LONG' && btcTrend1h === 'BEARISH' && btcTrend15m === 'BEARISH' && !coinBullCatalyst) {
      vetoReasons.push('BTC 1H & 15m aligned BEARISH — blocking counter-BTC altcoin LONG');
    }
    if (rawSide === 'SHORT' && btcTrend1h === 'BULLISH' && btcTrend15m === 'BULLISH' && !coinBearCatalyst) {
      vetoReasons.push('BTC 1H & 15m aligned BULLISH — blocking counter-BTC altcoin SHORT');
    }
  }

  // Order-flow confrontation veto: block moderate-confidence entries fighting strong opposing taker flow
  const takerDeltaRatio = technical.indicators15m.takerDeltaRatio;
  if (typeof takerDeltaRatio === 'number') {
    if (rawSide === 'LONG' && takerDeltaRatio <= -0.18 && confidence < 78) {
      vetoReasons.push(
        `Heavy opposing taker sell flow (${((1 - (technical.indicators15m.takerBuyRatio ?? 0.5)) * 100).toFixed(0)}%) blocks LONG`,
      );
    }
    if (rawSide === 'SHORT' && takerDeltaRatio >= 0.18 && confidence < 78) {
      vetoReasons.push(
        `Heavy opposing taker buy flow (${((technical.indicators15m.takerBuyRatio ?? 0.5) * 100).toFixed(0)}%) blocks SHORT`,
      );
    }
  }

  // Open Interest confirmation: rising OI confirms new positions; steep contraction warns of short-covering/liquidation fakeout
  if (typeof oiChangePct === 'number' && Number.isFinite(oiChangePct) && rawSide !== null) {
    if (oiChangePct >= 1.2) {
      reasons.push(`Open Interest rising (+${oiChangePct.toFixed(2)}%) confirms trend participation`);
    } else if (oiChangePct <= -2.5 && confidence < 78) {
      vetoReasons.push(
        `Open Interest contracting (${oiChangePct.toFixed(2)}%) — likely fakeout/short-covering move`,
      );
    }
  }

  if (plan.riskRewardRatio < strategyConfig.minRiskReward) {
    vetoReasons.push(
      `Risk:Reward ${plan.riskRewardRatio.toFixed(2)} below minimum ${strategyConfig.minRiskReward}`,
    );
  }

  // Support / Resistance Headroom Guard: avoid entering directly into nearby S/R unless high-volume breakout
  const tp1Dist = Math.abs(plan.takeProfit1 - plan.entryPrice);
  const minRoomRequired = Math.min(
    tp1Dist * 0.45,
    Math.max(technical.indicators15m.atr14 * 0.9, plan.entryPrice * 0.004),
  );
  const volRatio = technical.indicators15m.volumeRatio;
  if (
    rawSide === 'LONG' &&
    technical.indicators15m.nearestResistance !== null &&
    technical.indicators15m.nearestResistance > plan.entryPrice
  ) {
    const headroom = technical.indicators15m.nearestResistance - plan.entryPrice;
    if (headroom < minRoomRequired && volRatio < 1.6) {
      vetoReasons.push(
        `Immediate Resistance at ${technical.indicators15m.nearestResistance.toFixed(4)} leaves insufficient room before TP1`,
      );
    }
  }
  if (
    rawSide === 'SHORT' &&
    technical.indicators15m.nearestSupport !== null &&
    technical.indicators15m.nearestSupport < plan.entryPrice
  ) {
    const headroom = plan.entryPrice - technical.indicators15m.nearestSupport;
    if (headroom < minRoomRequired && volRatio < 1.6) {
      vetoReasons.push(
        `Immediate Support at ${technical.indicators15m.nearestSupport.toFixed(4)} leaves insufficient room before TP1`,
      );
    }
  }

  // Anti-chasing & pullback-quality guard: prevent chasing extended candles far from EMA 9
  const ema9DistAtr = technical.indicators15m.ema9DistanceAtr;
  if (typeof ema9DistAtr === 'number' && !isExhaustionFade && !isMeanReversion) {
    const standardLimit = isSqueezeBreakout && volRatio >= 2.0 ? 1.8 : 1.25;
    if (
      (rawSide === 'LONG' && ema9DistAtr > 2.0) ||
      (rawSide === 'LONG' && ema9DistAtr > standardLimit)
    ) {
      vetoReasons.push(
        `Overextended above EMA 9 (${ema9DistAtr.toFixed(2)} ATR) — wait for pullback before entry`,
      );
    }
    if (
      (rawSide === 'SHORT' && ema9DistAtr < -2.0) ||
      (rawSide === 'SHORT' && ema9DistAtr < -standardLimit)
    ) {
      vetoReasons.push(
        `Overextended below EMA 9 (${Math.abs(ema9DistAtr).toFixed(2)} ATR) — wait for pullback before entry`,
      );
    }
  }

  // High Win-Rate Sniper Gates: forbid 4H counter-trend trades, non-squeeze ranging noise,
  // elevated choppiness (> 56), thin volume (< 1.10x), and off-pullback / counter-candle entries.
  if (rawSide === 'LONG' && technical.trend4h === 'BEARISH') {
    vetoReasons.push('4H macro trend BEARISH blocks counter-trend LONG');
  }
  if (rawSide === 'SHORT' && technical.trend4h === 'BULLISH') {
    vetoReasons.push('4H macro trend BULLISH blocks counter-trend SHORT');
  }
  if (rawSide !== null && technical.regime === 'RANGING') {
    if (!isSqueezeBreakout && !isMeanReversion) {
      vetoReasons.push('Sniper mode blocks non-squeeze RANGING entries to protect win rate');
    } else if (isSqueezeBreakout && volRatio < 1.6) {
      vetoReasons.push(
        `Squeeze breakout in RANGING requires volume >= 1.6x (currently ${volRatio.toFixed(2)}x)`,
      );
    }
  }
  if (rawSide !== null && chop14 > 56) {
    vetoReasons.push(
      `Choppiness ${chop14.toFixed(1)} exceeds Sniper max 56 — market too choppy`,
    );
  }
  if (rawSide !== null && !isSqueezeBreakout && volRatio < 1.1) {
    vetoReasons.push(
      `Volume ratio ${volRatio.toFixed(2)}x below Sniper minimum 1.10x`,
    );
  }
  if (rawSide !== null && technical.trend4h === 'NEUTRAL') {
    vetoReasons.push('4H macro trend NEUTRAL blocked — Sniper mode requires aligned 4H trend');
  }

  // Macro EMA 50 / EMA 200 trend-structure alignment for trend-following entries
  const { ema50, ema200, price } = technical.indicators15m;
  if (rawSide !== null && !isExhaustionFade && !isMeanReversion && ema50 > 0 && ema200 > 0) {
    if (rawSide === 'LONG' && !(ema50 > ema200 && price > ema50)) {
      vetoReasons.push('Price & EMA 50 not aligned above EMA 200 for LONG trend entry');
    }
    if (rawSide === 'SHORT' && !(ema50 < ema200 && price < ema50)) {
      vetoReasons.push('Price & EMA 50 not aligned below EMA 200 for SHORT trend entry');
    }
  }

  // Pullback confirmation & RSI climax guard on real-candle trend setups
  const candleDir = technical.indicators15m.lastCandleDirection;
  const touchedEma21 = technical.indicators15m.touchedEma21;
  const rsi14 = technical.indicators15m.rsi14;
  if (rawSide !== null && !isExhaustionFade && !isMeanReversion) {
    if (rawSide === 'LONG' && (rsi14 > 66 || rsi14 < 40)) {
      vetoReasons.push(
        `RSI ${rsi14.toFixed(1)} outside high-winrate LONG pullback zone (40-66)`,
      );
    }
    if (rawSide === 'SHORT' && (rsi14 < 34 || rsi14 > 60)) {
      vetoReasons.push(
        `RSI ${rsi14.toFixed(1)} outside high-winrate SHORT pullback zone (34-60)`,
      );
    }
    if (candleDir !== undefined) {
      if (rawSide === 'LONG' && candleDir !== 'BULLISH') {
        vetoReasons.push('Wait for bullish 15m confirmation candle before LONG entry');
      }
      if (rawSide === 'SHORT' && candleDir !== 'BEARISH') {
        vetoReasons.push('Wait for bearish 15m confirmation candle before SHORT entry');
      }
    }
    if (
      !isSqueezeBreakout &&
      touchedEma21 === false &&
      !isPullbackBounce &&
      typeof ema9DistAtr === 'number' &&
      Math.abs(ema9DistAtr) > 0.65
    ) {
      vetoReasons.push(
        'Entry away from EMA 21 pullback zone — waiting for retest to protect win rate',
      );
    }
  }

  const effectiveMinConfidence = strategyConfig.minConfidence;

  if (confidence < effectiveMinConfidence) {
    vetoReasons.push(
      `Confidence ${confidence}% below threshold ${effectiveMinConfidence}%`,
    );
  }

  // OctoBot-inspired Evaluator Matrix (-1.0 to +1.0) & 5-state consensus gate
  const matrix = evaluateOctoBotMatrix(technical, newsContext, instantFluctuation);
  if (rawSide === 'LONG') {
    if (matrix.finalNote < 0.22) {
      vetoReasons.push(
        `OctoBot Matrix (${matrix.state}, ${matrix.finalNote >= 0 ? '+' : ''}${matrix.finalNote.toFixed(2)}) does not confirm LONG`,
      );
    } else if (matrix.state === 'VERY_LONG') {
      reasons.push(`OctoBot Matrix VERY_LONG (+${matrix.finalNote.toFixed(2)}) consensus`);
    }
  } else if (rawSide === 'SHORT') {
    if (matrix.finalNote > -0.22) {
      vetoReasons.push(
        `OctoBot Matrix (${matrix.state}, ${matrix.finalNote >= 0 ? '+' : ''}${matrix.finalNote.toFixed(2)}) does not confirm SHORT`,
      );
    } else if (matrix.state === 'VERY_SHORT') {
      reasons.push(`OctoBot Matrix VERY_SHORT (${matrix.finalNote.toFixed(2)}) consensus`);
    }
  }

  // OctoBot-inspired InstantFluctuations real-time 2m spike/dump guard
  if (instantFluctuation && instantFluctuation.samples >= 2 && rawSide !== null) {
    if (rawSide === 'LONG' && instantFluctuation.changePct <= -1.25) {
      vetoReasons.push(
        `InstantFluctuations: sharp ${instantFluctuation.changePct.toFixed(2)}% 2m dump blocks knife-catch LONG`,
      );
    } else if (rawSide === 'LONG' && instantFluctuation.changePct >= 1.6) {
      vetoReasons.push(
        `InstantFluctuations: parabolic +${instantFluctuation.changePct.toFixed(2)}% 2m spike — wait for pullback`,
      );
    } else if (rawSide === 'SHORT' && instantFluctuation.changePct >= 1.25) {
      vetoReasons.push(
        `InstantFluctuations: sharp +${instantFluctuation.changePct.toFixed(2)}% 2m pump blocks counter-spike SHORT`,
      );
    } else if (rawSide === 'SHORT' && instantFluctuation.changePct <= -1.6) {
      vetoReasons.push(
        `InstantFluctuations: panic ${instantFluctuation.changePct.toFixed(2)}% 2m drop — wait for bounce`,
      );
    }
  }

  const btcAligned =
    technical.symbol === 'BTCUSDT' ||
    (rawSide === 'LONG' && btcTrend1h !== 'BEARISH' && btcTrend15m !== 'BEARISH') ||
    (rawSide === 'SHORT' && btcTrend1h !== 'BULLISH' && btcTrend15m !== 'BULLISH');
  const fullMtfAligned =
    (rawSide === 'LONG' &&
      technical.trend4h === 'BULLISH' &&
      technical.trend1h === 'BULLISH' &&
      technical.trend15m === 'BULLISH') ||
    (rawSide === 'SHORT' &&
      technical.trend4h === 'BEARISH' &&
      technical.trend1h === 'BEARISH' &&
      technical.trend15m === 'BEARISH');
  const nonExtendedForConviction =
    typeof ema9DistAtr !== 'number' || Math.abs(ema9DistAtr) <= 1.25;
  const matrixStrong =
    (rawSide === 'LONG' && matrix.state === 'VERY_LONG') ||
    (rawSide === 'SHORT' && matrix.state === 'VERY_SHORT');
  const convictionTier: 'TIER_S' | 'TIER_A' | 'TIER_B' =
    fullMtfAligned &&
    nonExtendedForConviction &&
    (technical.regime === 'STRONG_TREND_UP' || technical.regime === 'STRONG_TREND_DOWN') &&
    confidence >= 83 &&
    technical.indicators15m.adx14 >= 26 &&
    chop14 <= 48 &&
    volRatio >= 1.25 &&
    btcAligned &&
    (matrixStrong || Math.abs(matrix.finalNote) >= 0.58)
      ? 'TIER_S'
      : fullMtfAligned &&
          nonExtendedForConviction &&
          confidence >= 78 &&
          technical.indicators15m.adx14 >= 24 &&
          chop14 <= 52 &&
          volRatio >= 1.15 &&
          Math.abs(matrix.finalNote) >= 0.35
        ? 'TIER_A'
        : 'TIER_B';

  let action: SignalAction = 'HOLD';
  if (rawSide !== null && vetoReasons.length === 0) {
    action = rawSide;
  }

  const pullbackPlan =
    rawSide !== null
      ? resolvePullbackLimitPrice(
          rawSide,
          plan.entryPrice,
          matrix.pullbackLimitOffsetPct,
          plan.takeProfit1,
        )
      : null;

  return {
    id: randomUUID(),
    symbol: technical.symbol,
    action,
    regime: technical.regime,
    technicalScore: technical.technicalScore,
    newsScore: newsContext.newsScore,
    compositeScore,
    confidence,
    convictionTier,
    matrixState: matrix.state,
    matrixNote: matrix.finalNote,
    matrixBreakdown: matrix,
    ...(pullbackPlan ? { limitEntryPrice: pullbackPlan.limitPrice } : {}),
    ...(instantFluctuation && instantFluctuation.samples >= 2
      ? { instantFluctuationPct: instantFluctuation.changePct }
      : {}),
    trend4h: technical.trend4h,
    trend1h: technical.trend1h,
    adx14: technical.indicators15m.adx14,
    choppiness14: chop14,
    volumeRatio: volRatio,
    ...(quoteVolume24h !== undefined ? { quoteVolume24h } : {}),
    btcAligned,
    entryPrice: plan.entryPrice,
    stopLoss: plan.stopLoss,
    takeProfit1: plan.takeProfit1,
    takeProfit2: plan.takeProfit2,
    takeProfit3: plan.takeProfit3,
    riskRewardRatio: plan.riskRewardRatio,
    atr: technical.indicators15m.atr14,
    executed: false,
    emergencyCloseRequired: newsContext.hasBlackSwanAlert,
    reasons,
    vetoReasons,
    createdAt: Date.now(),
  };
}
