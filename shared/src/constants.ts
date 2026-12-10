import type { PolymarketConfig, RiskConfig, StrategyConfig } from './types.js';

export const DEFAULT_RISK_CONFIG: RiskConfig = {
  defaultLeverage: 10,
  riskPerTradePct: 1.0,
  maxMarginPerTradePct: 10,
  maxConcurrentPositions: 2,
  maxSameDirectionPositions: 2,
  maxDailyLossPct: 5,
  symbolCooldownMinutes: 90,
  takerFeePct: 0.05,
  slippagePct: 0.03,
  maxAccountCapitalUsdt: 500,
};

export const DEFAULT_STRATEGY_CONFIG: StrategyConfig = {
  minVolume24hUsdt: 30_000_000,
  scannerTopN: 15,
  minConfidence: 75,
  minRiskReward: 1.8,
  minAdx: 22,
  stopLossAtrMultiplier: 1.8,
  tp1RiskReward: 1.0,
  tp2RiskReward: 1.7,
  tp3RiskReward: 2.6,
  tp1ClosePct: 55,
  tp2ClosePct: 25,
  trailingAtrMultiplier: 1.2,
  maxHoldHours: 12,
  scanIntervalSeconds: 60,
  newsRefreshMinutes: 3,
  enableAutoTrading: true,
  btcMacroShockPct: 2.5,
  geminiModel: 'gemini-3.8-flash',
};

export const STABLECOIN_SYMBOLS = new Set([
  'USDCUSDT',
  'FDUSDUSDT',
  'BUSDUSDT',
  'TUSDUSDT',
  'USDPUSDT',
  'DAIUSDT',
  'EURUSDT',
]);

export const DEFAULT_POLYMARKET_CONFIG: PolymarketConfig = {
  autoTradeEnabled: true,
  maxConcurrentPositions: 5,
  maxAllocationPerTradePct: 6,
  minEdgePct: 6,
  minLiquidityUsdt: 10_000,
  minVolume24hUsdt: 5_000,
  maxSpreadPct: 4,
  takeProfitPct: 18,
  stopLossPct: 22,
  scanIntervalSeconds: 90,
};
