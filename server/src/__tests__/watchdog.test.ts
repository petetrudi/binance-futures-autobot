import { describe, expect, it, vi } from 'vitest';
import { BotDatabase } from '../db/database.js';
import { BotOrchestrator } from '../engine/botOrchestrator.js';

describe('6-hour self-healing watchdog', () => {
  it('auto-repairs disconnected WS, missing STOP_MARKET SL, and false Black Swan news while notifying Telegram', async () => {
    const db = new BotDatabase(':memory:');
    db.upsertPosition({
      id: 'pos-wd-1',
      mode: 'TESTNET',
      symbol: 'BTCUSDT',
      side: 'LONG',
      status: 'OPEN',
      entryPrice: 60_000,
      markPrice: 60_400,
      quantity: 0.01,
      remainingQuantity: 0.01,
      leverage: 5,
      isolatedMargin: 120,
      stopLoss: 59_300,
      takeProfit1: 60_700,
      takeProfit2: 61_260,
      takeProfit3: 62_100,
      tp1Hit: false,
      tp2Hit: false,
      trailingActive: false,
      peakPrice: 60_450,
      entryAtr: 200,
      liquidationPrice: 48_000,
      unrealizedPnl: 4,
      realizedPnl: -0.3,
      feesPaid: 0.3,
      confidence: 80,
      entryReasons: ['Trend'],
      closeReason: null,
      slOrderId: null,
      tpOrderId: null,
      openedAt: Date.now() - 60_000,
      closedAt: null,
    });

    db.insertNewsItems([
      {
        id: 'n-wd-bs',
        urlHash: 'h-wd-bs',
        source: 'CoinTelegraph',
        title: 'Frozen USD1 from Binance hack returned to exchange',
        url: 'https://example.com/wd-bs',
        publishedAt: Date.now() - 10_000,
        symbols: ['MARKET'],
        sentiment: 'BEARISH',
        score: -80,
        impact: 'CRITICAL',
        isBlackSwan: true,
        summary: 'CRITICAL RISK',
        analysisSource: 'GEMINI_AI',
        createdAt: Date.now(),
      },
    ]);

    const mockClient = {
      updateConfig: vi.fn(),
      isSignedRateLimited: vi.fn().mockReturnValue(false),
      getPositionRisks: vi.fn().mockResolvedValue([
        {
          symbol: 'BTCUSDT',
          positionAmt: 0.01,
          entryPrice: 60_000,
          markPrice: 60_400,
          unRealizedProfit: 4,
          liquidationPrice: 48_000,
          leverage: 5,
          isolatedMargin: 120,
        },
      ]),
      getOpenOrders: vi.fn().mockResolvedValue([]),
      placeConditionalCloseOrder: vi.fn().mockResolvedValue('repaired-sl-1'),
      getAccountInfo: vi.fn().mockResolvedValue({
        totalWalletBalance: 500,
        availableBalance: 380,
        totalUnrealizedProfit: 4,
        totalMarginBalance: 504,
      }),
      getDefaultFilter: vi.fn().mockReturnValue({
        symbol: 'BTCUSDT',
        baseAsset: 'BTC',
        quoteAsset: 'USDT',
        pricePrecision: 1,
        quantityPrecision: 3,
        tickSize: 0.1,
        stepSize: 0.001,
        minQty: 0.001,
        maxQty: 100,
        minNotional: 5,
        maxLeverage: 50,
      }),
      getExchangeFilters: vi.fn().mockResolvedValue(new Map([
        ['BTCUSDT', {
          symbol: 'BTCUSDT',
          baseAsset: 'BTC',
          quoteAsset: 'USDT',
          pricePrecision: 1,
          quantityPrecision: 3,
          tickSize: 0.1,
          stepSize: 0.001,
          minQty: 0.001,
          maxQty: 100,
          minNotional: 5,
          maxLeverage: 50,
        }],
      ])),
    };

    let wsConnected = false;
    const mockStream = {
      isConnected: vi.fn(() => wsConnected),
      stop: vi.fn(() => {
        wsConnected = false;
      }),
      start: vi.fn(async () => {
        wsConnected = true;
      }),
      getMarkPrice: vi.fn().mockReturnValue(60_400),
    };

    const mockTelegram = {
      updateCredentials: vi.fn(),
      sendAlert: vi.fn().mockResolvedValue(undefined),
    };

    const orchestrator = new BotOrchestrator(
      db,
      mockClient as never,
      mockStream as never,
      mockTelegram as never,
      {
        binanceApiKey: 'k',
        binanceApiSecret: 's',
        binanceFapiBaseUrl: '',
        binanceFwsBaseUrl: '',
        geminiApiKey: '',
        cryptoPanicApiKey: '',
        telegramBotToken: 'tg',
        telegramChatId: 'chat',
      },
      'TESTNET',
      false,
    );

    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response('<rss><channel></channel></rss>', { status: 200 }));

    try {
      const report = await orchestrator.runHealthWatchdog('SCHEDULED');

      expect(report.healthy).toBe(true);
      expect(report.issuesFound.length).toBeGreaterThanOrEqual(3);
      expect(report.fixesApplied.length).toBeGreaterThanOrEqual(3);
      expect(report.protectedStopLosses).toBe(1);
      expect(mockStream.start).toHaveBeenCalledTimes(1);
      expect(mockClient.placeConditionalCloseOrder).toHaveBeenCalledTimes(1);
      expect(db.getPositionById('pos-wd-1')?.slOrderId).toBe('repaired-sl-1');
      expect(db.getRecentNews(5)[0]?.isBlackSwan).toBe(false);
      expect(mockTelegram.sendAlert).toHaveBeenCalledWith(
        '6H WATCHDOG HEALTH CHECK',
        expect.arrayContaining([expect.stringContaining('AUTO-REPAIRED')]),
      );
    } finally {
      fetchSpy.mockRestore();
      db.close();
    }
  });

  it('prevents concurrent duplicate CLOSE_EMERGENCY / double-close execution on the same position', async () => {
    const db = new BotDatabase(':memory:');
    db.upsertPosition({
      id: 'pos-race-1',
      mode: 'PAPER',
      symbol: 'ETHUSDT',
      side: 'LONG',
      status: 'OPEN',
      entryPrice: 1_500,
      markPrice: 1_490,
      quantity: 0.2,
      remainingQuantity: 0.2,
      leverage: 5,
      isolatedMargin: 60,
      stopLoss: 1_450,
      takeProfit1: 1_550,
      takeProfit2: 1_585,
      takeProfit3: 1_630,
      tp1Hit: false,
      tp2Hit: false,
      trailingActive: false,
      peakPrice: 1_510,
      entryAtr: 20,
      liquidationPrice: 1_210,
      unrealizedPnl: -2,
      realizedPnl: -0.15,
      feesPaid: 0.15,
      confidence: 77,
      entryReasons: ['Trend'],
      closeReason: null,
      slOrderId: null,
      tpOrderId: null,
      openedAt: Date.now() - 120_000,
      closedAt: null,
    });

    const mockClient = {
      updateConfig: vi.fn(),
      isSignedRateLimited: vi.fn().mockReturnValue(false),
      getDefaultFilter: vi.fn(),
    };
    const mockStream = {
      isConnected: vi.fn().mockReturnValue(true),
      stop: vi.fn(),
      start: vi.fn(),
      getMarkPrice: vi.fn().mockReturnValue(1_490),
    };
    const mockTelegram = {
      updateCredentials: vi.fn(),
      sendAlert: vi.fn().mockResolvedValue(undefined),
    };

    const orchestrator = new BotOrchestrator(
      db,
      mockClient as never,
      mockStream as never,
      mockTelegram as never,
      {
        binanceApiKey: '',
        binanceApiSecret: '',
        binanceFapiBaseUrl: '',
        binanceFwsBaseUrl: '',
        geminiApiKey: '',
        cryptoPanicApiKey: '',
        telegramBotToken: '',
        telegramChatId: '',
      },
      'PAPER',
      false,
    );

    const brokerCloseSpy = vi.fn(async (pos) => {
      await new Promise((resolve) => setTimeout(resolve, 25));
      const closed = {
        ...pos,
        status: 'CLOSED' as const,
        remainingQuantity: 0,
        realizedPnl: -2.15,
        closedAt: Date.now(),
      };
      db.upsertPosition(closed);
      return closed;
    });
    (orchestrator as unknown as { broker: { closePosition: typeof brokerCloseSpy } }).broker.closePosition =
      brokerCloseSpy;

    try {
      const openPos = db.getOpenPositions('PAPER')[0]!;
      const closeFn = (
        orchestrator as unknown as {
          closePositionInternal: (
            pos: typeof openPos,
            action: 'CLOSE_EMERGENCY',
            price: number,
            reason: string,
          ) => Promise<typeof openPos>;
        }
      ).closePositionInternal.bind(orchestrator);

      await Promise.all([
        closeFn(openPos, 'CLOSE_EMERGENCY', 1_490, 'Scanner emergency'),
        closeFn(openPos, 'CLOSE_EMERGENCY', 1_490, 'Tick emergency'),
      ]);

      expect(brokerCloseSpy).toHaveBeenCalledTimes(1);
      expect(db.getOpenPositions('PAPER')).toHaveLength(0);
    } finally {
      db.close();
    }
  });
});
