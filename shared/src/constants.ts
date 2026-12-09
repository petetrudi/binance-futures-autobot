import type { RiskConfig, StrategyConfig } from './types.js';

export const DEFAULT_RISK_CONFIG: RiskConfig = {
  defaultLeverage: 2,
  riskPerTradePct: 0.75,
  maxMarginPerTradePct: 10,
  maxConcurrentPositions: 5,
  maxSameDirectionPositions: 3,
  maxDailyLossPct: 5,
  symbolCooldownMinutes: 90,
  takerFeePct: 0.05,
  slippagePct: 0.03,
  maxAccountCapitalUsdt: 500,
};

export const DEFAULT_STRATEGY_CONFIG: StrategyConfig = {
  minVolume24hUsdt: 15_000_000,
  scannerTopN: 20,
  minConfidence: 70,
  minRiskReward: 1.8,
  minAdx: 18,
  stopLossAtrMultiplier: 1.8,
  tp1RiskReward: 1.2,
  tp2RiskReward: 2.0,
  tp3RiskReward: 3.2,
  tp1ClosePct: 40,
  tp2ClosePct: 35,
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
