import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_RISK_CONFIG,
  type RiskEvaluation,
  type SymbolFilter,
  type TradeSignal,
} from '@bot/shared';
import { BotDatabase } from '../db/database.js';
import { BinanceFuturesBroker } from '../execution/broker.js';

const BTC_FILTER: SymbolFilter = {
  symbol: 'BTCUSDT',
  baseAsset: 'BTC',
  quoteAsset: 'USDT',
  pricePrecision: 1,
  quantityPrecision: 3,
  tickSize: 0.1,
  stepSize: 0.001,
  minQty: 0.001,
  maxQty: 1000,
  minNotional: 5,
  maxLeverage: 100,
};

describe('BinanceFuturesBroker fill reconciliation', () => {
  it('reconciles actual fillPrice from userTrades when placeMarketOrder returns avgPrice=0 and re-anchors SL/TP', async () => {
    const db = new BotDatabase(':memory:');
    const mockClient = {
      setIsolatedMarginAndLeverage: vi.fn().mockResolvedValue(undefined),
      placeMarketOrder: vi.fn().mockResolvedValue({
        orderId: 'ord-open-1',
        clientOrderId: 'cli-1',
        symbol: 'BTCUSDT',
        status: 'FILLED',
        avgPrice: 0,
        executedQty: 0.004,
      }),
      getUserTrades: vi.fn().mockResolvedValue([
        {
          id: 't-1',
          orderId: 'ord-open-1',
          symbol: 'BTCUSDT',
          side: 'BUY',
          price: 59_795.0,
          qty: 0.004,
          realizedPnl: 0,
          commission: 0.12,
          time: Date.now(),
        },
      ]),
      placeConditionalCloseOrder: vi.fn().mockResolvedValue('cond-1'),
      invalidateAccountCaches: vi.fn(),
    };

    const broker = new BinanceFuturesBroker('TESTNET', db, mockClient as never);
    const signal: TradeSignal = {
      id: 'sig-1',
      symbol: 'BTCUSDT',
      action: 'LONG',
      regime: 'STRONG_TREND_UP',
      technicalScore: 72,
      newsScore: 0,
      compositeScore: 72,
      confidence: 76,
      entryPrice: 59_392.0,
      stopLoss: 58_792.0, // riskDist = 600
      takeProfit1: 59_992.0,
      takeProfit2: 60_472.0,
      takeProfit3: 61_192.0,
      riskRewardRatio: 3.0,
      atr: 350,
      executed: false,
      emergencyCloseRequired: false,
      reasons: ['Test'],
      vetoReasons: [],
      createdAt: Date.now(),
    };
    const riskEval: RiskEvaluation = {
      approved: true,
      rejectionReason: null,
      quantity: 0.004,
      notionalUsdt: 237.5,
      requiredMarginUsdt: 47.5,
      leverage: 5,
      riskUsdt: 2.4,
      rewardUsdt: 7.2,
      estimatedLiquidationPrice: 48_000,
    };

    const opened = await broker.openPosition(signal, riskEval, BTC_FILTER, {
      ...DEFAULT_RISK_CONFIG,
      defaultLeverage: 5,
    });

    // Entry must reflect real exchange fill 59795.0, NOT stale 59392.0
    expect(opened.entryPrice).toBeCloseTo(59_795.0, 1);
    // SL and TP1..TP3 must be re-anchored relative to 59795.0 (59795 - 600 = 59195, 59795 + 600 = 60395)
    expect(opened.stopLoss).toBeCloseTo(59_195.0, 1);
    expect(opened.takeProfit1).toBeCloseTo(60_395.0, 1);
    expect(opened.takeProfit3).toBeCloseTo(61_595.0, 1);
    expect(opened.feesPaid).toBeCloseTo(0.12, 4);

    db.close();
  });
});
