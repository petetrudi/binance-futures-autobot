import { describe, expect, it, vi } from 'vitest';
import {
  computePerformanceAnalytics,
  DEFAULT_RISK_CONFIG,
  type AccountSummary,
  type Position,
} from '@bot/shared';
import { BotDatabase } from '../db/database.js';
import { BinanceFuturesBroker } from '../execution/broker.js';
import type { BinanceFuturesClient } from '../market/binanceClient.js';

function makeClosedPos(
  id: string,
  realizedPnl: number,
  closedAt: number,
  notional = 150,
): Position {
  return {
    id,
    mode: 'TESTNET',
    symbol: 'ZECUSDT',
    side: 'SHORT',
    status: 'CLOSED',
    entryPrice: 100,
    markPrice: 95,
    quantity: notional / 100,
    remainingQuantity: 0,
    leverage: 3,
    isolatedMargin: 0,
    stopLoss: 103,
    takeProfit1: 97,
    takeProfit2: 94.6,
    takeProfit3: 91,
    tp1Hit: true,
    tp2Hit: false,
    trailingActive: false,
    peakPrice: 95,
    entryAtr: 2,
    liquidationPrice: 133,
    unrealizedPnl: 0,
    realizedPnl,
    feesPaid: 0.15,
    confidence: 80,
    entryReasons: ['Downtrend'],
    closeReason: 'TP1/Trailing',
    slOrderId: null,
    tpOrderId: null,
    openedAt: closedAt - 3_600_000,
    closedAt,
  };
}

function makeAccount(overrides: Partial<AccountSummary> = {}): AccountSummary {
  return {
    mode: 'TESTNET',
    walletBalance: 511.98,
    availableBalance: 511.98,
    isolatedMarginUsed: 0,
    unrealizedPnl: 0,
    totalEquity: 511.98,
    initialCapitalUsdt: 500,
    startingDayEquity: 511.98,
    dailyPnl: 0,
    dailyPnlPct: 0,
    dailyLossLimitPct: 3,
    circuitBreakerTripped: false,
    totalTrades: 9,
    winRatePct: 88.89,
    profitFactor: 26.57,
    ...overrides,
  };
}

describe('Unified performance accounting across 7D..365D windows', () => {
  it('returns identical ROI, Net PnL, Realized PnL, MDD, and flat trailing curve for 7D and 365D when all trades are within 7 days', () => {
    const nowMs = 1_795_956_000_000;
    const day = 24 * 3_600_000;
    // 9 positions within last 5 days summing to +12.83 in DB while real Binance wallet is +11.98 (-0.85 funding/fee gap)
    const closed: Position[] = [
      makeClosedPos('p1', 1.6, nowMs - 5 * day),
      makeClosedPos('p2', 1.9, nowMs - 4.5 * day),
      makeClosedPos('p3', 0.9, nowMs - 4 * day),
      makeClosedPos('p4', 3.57, nowMs - 3.5 * day),
      makeClosedPos('p5', -0.5, nowMs - 3 * day),
      makeClosedPos('p6', 0.37, nowMs - 2.5 * day),
      makeClosedPos('p7', 2.49, nowMs - 2 * day),
      makeClosedPos('p8', 1.5, nowMs - 1.5 * day),
      makeClosedPos('p9', 1.0, nowMs - 1 * day),
    ];
    const account = makeAccount();

    const r7 = computePerformanceAnalytics({
      allClosed: closed,
      allOpen: [],
      account,
      initialCapital: 500,
      windowMs: 7 * day,
      nowMs,
    });
    const r365 = computePerformanceAnalytics({
      allClosed: closed,
      allOpen: [],
      account,
      initialCapital: 500,
      windowMs: 365 * day,
      nowMs,
    });

    // Exact match between 7D and 365D, aligned with real wallet delta (+11.98 / +2.40%)
    expect(r7.metrics.netPnl).toBeCloseTo(11.98, 2);
    expect(r365.metrics.netPnl).toBeCloseTo(11.98, 2);
    expect(r7.metrics.realizedSum).toBeCloseTo(11.98, 2);
    expect(r365.metrics.realizedSum).toBeCloseTo(11.98, 2);
    expect(r7.metrics.roiPct).toBeCloseTo(2.396, 2);
    expect(r365.metrics.roiPct).toBeCloseTo(r7.metrics.roiPct, 4);
    expect(r365.metrics.maxDdPct).toBeCloseTo(r7.metrics.maxDdPct, 4);

    // No fake drop between the last closed trade point and the final `now` point
    const prevPt = r365.equityCurve.at(-2)!;
    const finalPt = r365.equityCurve.at(-1)!;
    expect(prevPt.pnl).toBeCloseTo(11.98, 2);
    expect(finalPt.pnl).toBeCloseTo(11.98, 2);
    expect(prevPt.roi).toBeCloseTo(finalPt.roi, 2);
  });

  it('includes live unrealized PnL cleanly on the final equity curve point when positions are open', () => {
    const nowMs = 1_795_956_000_000;
    const day = 24 * 3_600_000;
    const closed = [makeClosedPos('p1', 10, nowMs - 2 * day)];
    const openPos: Position = {
      ...makeClosedPos('open-1', -0.1, nowMs - 60_000),
      status: 'OPEN',
      remainingQuantity: 1,
      unrealizedPnl: 4.5,
      closedAt: null,
    };
    const account = makeAccount({
      walletBalance: 509.9,
      unrealizedPnl: 4.5,
      totalEquity: 514.4,
    });

    const res = computePerformanceAnalytics({
      allClosed: closed,
      allOpen: [openPos],
      account,
      initialCapital: 500,
      windowMs: 7 * day,
      nowMs,
    });

    expect(res.metrics.realizedSum).toBeCloseTo(9.9, 2);
    expect(res.metrics.netPnl).toBeCloseTo(14.4, 2);
    expect(res.equityCurve.at(-1)!.pnl).toBeCloseTo(14.4, 2);
    expect(res.equityCurve.at(-2)!.pnl).toBeCloseTo(10, 2);
  });

  it('filters partial sub-windows accurately when older trades exist outside the 7D window', () => {
    const nowMs = 1_795_956_000_000;
    const day = 24 * 3_600_000;
    const closed = [
      makeClosedPos('old-1', 20, nowMs - 40 * day),
      makeClosedPos('new-1', 5, nowMs - 2 * day),
    ];
    const account = makeAccount({
      walletBalance: 525,
      totalEquity: 525,
    });

    const r7 = computePerformanceAnalytics({
      allClosed: closed,
      allOpen: [],
      account,
      initialCapital: 500,
      windowMs: 7 * day,
      nowMs,
    });
    const r365 = computePerformanceAnalytics({
      allClosed: closed,
      allOpen: [],
      account,
      initialCapital: 500,
      windowMs: 365 * day,
      nowMs,
    });

    expect(r7.metrics.totalCount).toBe(1);
    expect(r7.metrics.netPnl).toBeCloseTo(5, 2);
    expect(r365.metrics.totalCount).toBe(2);
    expect(r365.metrics.netPnl).toBeCloseTo(25, 2);
  });
});

describe('BinanceFuturesBroker.closePosition real fill reconciliation', () => {
  it('records exact exchange realizedPnl and commission from getUserTrades on close and invalidates account cache', async () => {
    const db = new BotDatabase(':memory:');
    const openedAt = 1_795_900_000_000;
    const openPos: Position = {
      ...makeClosedPos('pos-live-1', -0.08, openedAt),
      status: 'OPEN',
      entryPrice: 100,
      markPrice: 96,
      quantity: 2,
      remainingQuantity: 2,
      feesPaid: 0.08,
      openedAt,
      closedAt: null,
    };
    db.upsertPosition(openPos);

    const mockClient = {
      cancelAllOpenOrders: vi.fn().mockResolvedValue(undefined),
      placeMarketOrder: vi.fn().mockResolvedValue({
        orderId: 'ord-999',
        clientOrderId: 'bot_cls_1',
        symbol: 'ZECUSDT',
        status: 'FILLED',
        avgPrice: 96,
        executedQty: 2,
      }),
      getUserTrades: vi.fn().mockResolvedValue([
        {
          id: 'ut-1',
          orderId: 'ord-999',
          symbol: 'ZECUSDT',
          side: 'BUY',
          price: 96.1,
          qty: 2,
          realizedPnl: 7.8,
          commission: 0.096,
          time: openedAt + 120_000,
        },
      ]),
      invalidateAccountCaches: vi.fn(),
    } as unknown as BinanceFuturesClient;

    const broker = new BinanceFuturesBroker('TESTNET', db, mockClient);
    const closed = await broker.closePosition(
      openPos,
      'CLOSE_TP3',
      96,
      DEFAULT_RISK_CONFIG,
      'TP3 reached',
    );

    expect(mockClient.getUserTrades).toHaveBeenCalledTimes(1);
    expect(mockClient.invalidateAccountCaches).toHaveBeenCalledTimes(1);
    expect(closed.markPrice).toBeCloseTo(96.1, 4);
    // entry fee (-0.08) + exchange close (7.8 - 0.096 = 7.704) = 7.624
    expect(closed.realizedPnl).toBeCloseTo(7.624, 4);
    expect(closed.feesPaid).toBeCloseTo(0.176, 4);
    db.close();
  });
});
