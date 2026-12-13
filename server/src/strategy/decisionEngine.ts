import { randomUUID } from 'node:crypto';
import {
  DEFAULT_STRATEGY_CONFIG,
  type CoinNewsContext,
  type SignalAction,
  type StrategyConfig,
  type TechnicalAnalysis,
  type TradeSignal,
} from '@bot/shared';

export interface DecisionInput {
  technical: TechnicalAnalysis;
  newsContext: CoinNewsContext;
  btcChange1hPct: number;
  btcChange15mPct?: number;
  btcTrend1h?: 'BULLISH' | 'BEARISH' | 'NEUTRAL';
  btcTrend15m?: 'BULLISH' | 'BEARISH' | 'NEUTRAL';
  oiChangePct?: number | null;
  quoteVolume24h?: number;
  strategyConfig?: StrategyConfig;
}

/**
 * Fuses multi-timeframe technical analysis, news sentiment intelligence, and macro filters
 * into an actionable TradeSignal (LONG, SHORT, or HOLD) with explicit veto reasoning.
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
  const chop14 = technical.indicators15m.choppiness14 ?? 50;
  if (technical.indicators15m.adx14 < strategyConfig.minAdx && !isSqueezeBreakout) {
    vetoReasons.push(
      `ADX ${technical.indicators15m.adx14.toFixed(1)} below minimum ${strategyConfig.minAdx}`,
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

  // Anti-chasing & anti-spike guard: reject vertical extensions from EMA 9 (hard ceiling at 2.5 ATR even on high volume)
  const ema9DistAtr = technical.indicators15m.ema9DistanceAtr;
  if (typeof ema9DistAtr === 'number') {
    const standardExtended = technical.indicators15m.volumeRatio < 2.0 && !isSqueezeBreakout;
    if (
      (rawSide === 'LONG' && ema9DistAtr > 2.5) ||
      (standardExtended && rawSide === 'LONG' && ema9DistAtr > 1.75)
    ) {
      vetoReasons.push(
        `Overextended above EMA 9 (${ema9DistAtr.toFixed(2)} ATR) — wait for pullback before entry`,
      );
    }
    if (
      (rawSide === 'SHORT' && ema9DistAtr < -2.5) ||
      (standardExtended && rawSide === 'SHORT' && ema9DistAtr < -1.75)
    ) {
      vetoReasons.push(
        `Overextended below EMA 9 (${Math.abs(ema9DistAtr).toFixed(2)} ATR) — wait for pullback before entry`,
      );
    }
  }

  // High Win-Rate Sniper Gates: forbid 4H counter-trend trades, non-squeeze ranging noise,
  // elevated choppiness (> 56), and thin volume (< 1.10x; 1.25x + aligned 1H when 4H is NEUTRAL).
  if (rawSide === 'LONG' && technical.trend4h === 'BEARISH') {
    vetoReasons.push('4H macro trend BEARISH blocks counter-trend LONG');
  }
  if (rawSide === 'SHORT' && technical.trend4h === 'BULLISH') {
    vetoReasons.push('4H macro trend BULLISH blocks counter-trend SHORT');
  }
  if (rawSide !== null && technical.regime === 'RANGING') {
    if (!isSqueezeBreakout) {
      vetoReasons.push('Sniper mode blocks non-squeeze RANGING entries to protect win rate');
    } else if (volRatio < 1.5) {
      vetoReasons.push(
        `Squeeze breakout in RANGING requires volume >= 1.5x (currently ${volRatio.toFixed(2)}x)`,
      );
    }
  }
  if (rawSide !== null && !isSqueezeBreakout && chop14 > 56) {
    vetoReasons.push(
      `Choppiness ${chop14.toFixed(1)} exceeds Sniper max 56 — market too choppy`,
    );
  }
  if (rawSide !== null && !isSqueezeBreakout && volRatio < 1.1) {
    vetoReasons.push(
      `Volume ratio ${volRatio.toFixed(2)}x below Sniper minimum 1.10x`,
    );
  }
  if (rawSide !== null && technical.trend4h === 'NEUTRAL' && !isSqueezeBreakout) {
    const required1h = rawSide === 'LONG' ? 'BULLISH' : 'BEARISH';
    if (technical.trend1h !== required1h || volRatio < 1.25) {
      vetoReasons.push(
        `4H trend NEUTRAL requires aligned 1H (${required1h}) and volume >= 1.25x (currently ${volRatio.toFixed(2)}x)`,
      );
    }
  }

  const effectiveMinConfidence = strategyConfig.minConfidence;

  if (confidence < effectiveMinConfidence) {
    vetoReasons.push(
      `Confidence ${confidence}% below threshold ${effectiveMinConfidence}%`,
    );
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
  const convictionTier: 'TIER_S' | 'TIER_A' | 'TIER_B' =
    fullMtfAligned &&
    (technical.regime === 'STRONG_TREND_UP' || technical.regime === 'STRONG_TREND_DOWN') &&
    confidence >= 83 &&
    technical.indicators15m.adx14 >= 26 &&
    chop14 <= 48 &&
    volRatio >= 1.25 &&
    btcAligned
      ? 'TIER_S'
      : fullMtfAligned &&
          confidence >= 78 &&
          technical.indicators15m.adx14 >= 24 &&
          chop14 <= 52 &&
          volRatio >= 1.15
        ? 'TIER_A'
        : 'TIER_B';

  let action: SignalAction = 'HOLD';
  if (rawSide !== null && vetoReasons.length === 0) {
    action = rawSide;
  }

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
