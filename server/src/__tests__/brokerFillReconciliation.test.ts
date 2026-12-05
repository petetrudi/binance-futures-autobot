import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_RISK_CONFIG,
  type RiskEvaluation,
  type SymbolFilter,
  type TradeSignal,
} from '@bot/shared';
import { BotDatabase } from '../db/database.js';
import { BinanceFuturesBroker } from '../execution/broker.js';
import { BinanceFuturesClient } from '../market/binanceClient.js';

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

  it('guards anomalous zero-fee Testnet reconciliation fills exceeding isolated margin back to last markPrice', async () => {
    const db = new BotDatabase(':memory:');
    db.saveExchangeBaselineWallet('TESTNET', 15_000);
    const openedAt = Date.now() - 60 * 60_000;
    db.upsertPosition({
      id: 'pos-hype-1',
      mode: 'TESTNET',
      symbol: 'HYPEUSDT',
      side: 'SHORT',
      status: 'OPEN',
      entryPrice: 60.715,
      markPrice: 57.551,
      quantity: 1.49,
      remainingQuantity: 1.49,
      leverage: 5,
      isolatedMargin: 18.09,
      stopLoss: 62.5,
      takeProfit1: 59.0,
      takeProfit2: 58.0,
      takeProfit3: 57.5,
      tp1Hit: false,
      tp2Hit: false,
      trailingActive: false,
      peakPrice: 57.551,
      entryAtr: 0.6,
      liquidationPrice: 72.5,
      unrealizedPnl: 4.71,
      realizedPnl: -0.045,
      feesPaid: 0.045,
      confidence: 80,
      entryReasons: ['Trend short'],
      closeReason: null,
      slOrderId: 'sl-1',
      tpOrderId: null,
      openedAt,
      closedAt: null,
    });

    const mockClient = {
      getPositionRisks: vi.fn().mockResolvedValue([]),
      invalidateAccountCaches: vi.fn(),
      getUserTrades: vi.fn().mockResolvedValue([
        {
          id: 'ut-anom-1',
          orderId: 'ord-anom-1',
          symbol: 'HYPEUSDT',
          side: 'BUY',
          price: 100.0,
          qty: 1.49,
          realizedPnl: -58.53465,
          commission: 0,
          time: openedAt + 59 * 60_000,
        },
      ]),
    };

    const broker = new BinanceFuturesBroker('TESTNET', db, mockClient as never);
    await broker.reconcileStartup();

    const closed = db.getClosedPositions('TESTNET').find((p) => p.id === 'pos-hype-1');
    expect(closed).toBeDefined();
    expect(closed?.markPrice).toBeCloseTo(57.551, 3);
    expect(closed?.realizedPnl).toBeGreaterThan(4.5);
    expect(closed?.closeReason).toContain('anomaly guarded');
    // Baseline shifted down by (-58.53465 - fairCloseNet) so fake Testnet wallet hit doesn't trip circuit breaker
    expect(db.getExchangeBaselineWallet('TESTNET')).toBeLessThan(14_940);

    db.close();
  });

  it('executes partialClose before updating SL, reconciles userTrades fills, and repairs missing SL orders', async () => {
    const db = new BotDatabase(':memory:');
    const openedAt = Date.now() - 30 * 60_000;
    const pos = {
      id: 'pos-partial-1',
      mode: 'TESTNET' as const,
      symbol: 'BTCUSDT',
      side: 'LONG' as const,
      status: 'OPEN' as const,
      entryPrice: 60_000,
      markPrice: 60_600,
      quantity: 0.01,
      remainingQuantity: 0.01,
      leverage: 5,
      isolatedMargin: 120,
      stopLoss: 59_400,
      takeProfit1: 60_600,
      takeProfit2: 61_080,
      takeProfit3: 61_800,
      tp1Hit: false,
      tp2Hit: false,
      trailingActive: false,
      peakPrice: 60_650,
      entryAtr: 200,
      liquidationPrice: 48_000,
      unrealizedPnl: 6,
      realizedPnl: -0.3,
      feesPaid: 0.3,
      confidence: 80,
      entryReasons: ['Trend'],
      closeReason: null,
      slOrderId: 'old-sl-1',
      tpOrderId: null,
      openedAt,
      closedAt: null,
    };
    db.upsertPosition(pos);

    const callOrder: string[] = [];
    const mockClient = {
      placeMarketOrder: vi.fn().mockImplementation(async () => {
        callOrder.push('placeMarketOrder');
        return {
          orderId: 'part-1',
          clientOrderId: 'c-1',
          symbol: 'BTCUSDT',
          status: 'FILLED',
          avgPrice: 0,
          executedQty: 0.005,
        };
      }),
      getUserTrades: vi.fn().mockResolvedValue([
        {
          id: 'ut-p1',
          orderId: 'part-1',
          symbol: 'BTCUSDT',
          side: 'SELL',
          price: 60_620,
          qty: 0.005,
          realizedPnl: 3.1,
          commission: 0.15,
          time: Date.now(),
        },
      ]),
      cancelOrder: vi.fn().mockImplementation(async () => {
        callOrder.push('cancelOrder');
      }),
      placeConditionalCloseOrder: vi.fn().mockImplementation(async () => {
        callOrder.push('placeConditionalCloseOrder');
        return 'new-sl-2';
      }),
      invalidateAccountCaches: vi.fn(),
    };

    const broker = new BinanceFuturesBroker('TESTNET', db, mockClient as never);
    const updated = await broker.partialClosePosition({
      position: pos,
      stage: 'TP1',
      closePctOfInitial: 50,
      newStopLoss: 60_072,
      activateTrailing: false,
      execPrice: 60_600,
      filter: BTC_FILTER,
      riskConfig: DEFAULT_RISK_CONFIG,
      reason: 'TP1 hit',
    });

    // Must place reduceOnly exit BEFORE touching existing SL
    expect(callOrder[0]).toBe('placeMarketOrder');
    expect(updated.markPrice).toBeCloseTo(60_620, 1);
    expect(updated.slOrderId).toBe('new-sl-2');

    // Verify watchdog SL repair re-places missing STOP_MARKET order when absent on exchange
    const repairStatus = await broker.verifyAndRepairStopLoss(
      updated,
      BTC_FILTER,
      60_620,
      new Set<string>(),
    );
    expect(repairStatus).toBe('REPAIRED');
    expect(mockClient.placeConditionalCloseOrder).toHaveBeenCalledTimes(2);

    db.close();
  });

  it('routes conditional STOP_MARKET orders through Binance Futures Algo Order API (/fapi/v1/algoOrder)', async () => {
    const client = new BinanceFuturesClient({
      mode: 'TESTNET',
      apiKey: 'test-key',
      apiSecret: 'test-secret',
    });

    const requestedUrls: string[] = [];
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      requestedUrls.push(url);
      if (url.includes('/fapi/v1/time')) {
        return new Response(JSON.stringify({ serverTime: Date.now() }), { status: 200 });
      }
      if (url.includes('/fapi/v1/algoOrder')) {
        return new Response(JSON.stringify({ algoId: 2146760, clientAlgoId: 'bot_sl_1' }), {
          status: 200,
        });
      }
      if (url.includes('/fapi/v1/openAlgoOrders')) {
        return new Response(
          JSON.stringify([
            {
              algoId: 2146760,
              symbol: 'BTCUSDT',
              orderType: 'STOP_MARKET',
              side: 'SELL',
              triggerPrice: '59400',
              reduceOnly: false,
              closePosition: true,
            },
          ]),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify([]), { status: 200 });
    });

    try {
      const algoId = await client.placeConditionalCloseOrder({
        symbol: 'BTCUSDT',
        side: 'SELL',
        type: 'STOP_MARKET',
        stopPrice: 59_400,
        clientOrderId: 'bot_sl_1',
      });
      expect(algoId).toBe('2146760');
      const algoReq = requestedUrls.find((u) => u.includes('/fapi/v1/algoOrder'));
      expect(algoReq).toContain('algoType=CONDITIONAL');
      expect(algoReq).toContain('triggerPrice=59400');

      const openOrders = await client.getOpenOrders('BTCUSDT');
      expect(openOrders.some((o) => o.orderId === '2146760' && o.type === 'STOP_MARKET')).toBe(
        true,
      );
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('reconciles exchange closure immediately without warning spam when trailing SL hits Binance -4509', async () => {
    const db = new BotDatabase(':memory:');
    const openedAt = Date.now() - 2 * 3_600_000;
    const pos = {
      id: 'pos-4509-1',
      mode: 'TESTNET' as const,
      symbol: 'ETHUSDT',
      side: 'SHORT' as const,
      status: 'OPEN' as const,
      entryPrice: 1386.78,
      markPrice: 1270,
      quantity: 0.083,
      remainingQuantity: 0.02,
      leverage: 5,
      isolatedMargin: 5.5,
      stopLoss: 1300,
      takeProfit1: 1340,
      takeProfit2: 1300,
      takeProfit3: 1250,
      tp1Hit: true,
      tp2Hit: true,
      trailingActive: true,
      peakPrice: 1260,
      entryAtr: 15,
      liquidationPrice: 1650,
      unrealizedPnl: 2.3,
      realizedPnl: 5.0,
      feesPaid: 0.06,
      confidence: 82,
      entryReasons: ['Trend'],
      closeReason: null,
      slOrderId: 'old-algo-1',
      tpOrderId: null,
      openedAt,
      closedAt: null,
    };
    db.upsertPosition(pos);

    const onWarn = vi.fn();
    const mockClient = {
      cancelOrder: vi.fn().mockResolvedValue(undefined),
      placeConditionalCloseOrder: vi
        .fn()
        .mockRejectedValue(
          new Error(
            'Binance API POST /fapi/v1/algoOrder failed (400): {"code":-4509,"msg":"Time in Force (TIF) GTE can only be used with open positions."}',
          ),
        ),
      getPositionRisks: vi.fn().mockResolvedValue([]),
      getUserTrades: vi.fn().mockResolvedValue([
        {
          id: 'ut-4509',
          orderId: 'ord-4509',
          symbol: 'ETHUSDT',
          side: 'BUY',
          price: 1265.93,
          qty: 0.02,
          realizedPnl: 2.41,
          commission: 0.01,
          time: Date.now(),
        },
      ]),
      invalidateAccountCaches: vi.fn(),
    };

    const broker = new BinanceFuturesBroker('TESTNET', db, mockClient as never, onWarn);
    const synced = await broker.updateStopLoss(pos, 1265.93, 1260, BTC_FILTER, true);

    expect(synced.status).toBe('CLOSED');
    expect(onWarn).not.toHaveBeenCalled();
    expect(mockClient.invalidateAccountCaches).toHaveBeenCalled();

    db.close();
  });
});
