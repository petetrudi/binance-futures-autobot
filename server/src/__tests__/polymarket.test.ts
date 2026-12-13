import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_POLYMARKET_CONFIG, type MarketTicker } from '@bot/shared';
import { BotDatabase } from '../db/database.js';
import {
  estimateCryptoFairYesProb,
  evaluatePolymarketOpportunity,
  parseCryptoMarketQuestion,
  type SpotMarketInfo,
} from '../polymarket/polymarketAnalyzer.js';
import type { PolymarketClient, RawPolymarketMarket } from '../polymarket/polymarketClient.js';
import { PolymarketOrchestrator } from '../polymarket/polymarketOrchestrator.js';

function makeRawMarket(overrides: Partial<RawPolymarketMarket> = {}): RawPolymarketMarket {
  return {
    marketId: 'pm-101',
    conditionId: '0xcond101',
    slug: 'will-bitcoin-be-above-50000',
    question: 'Will the price of Bitcoin be above $50,000 on December 20?',
    category: 'CRYPTO',
    endDate: new Date(Date.now() + 72 * 3_600_000).toISOString(),
    yesTokenId: 'tok-yes-101',
    noTokenId: 'tok-no-101',
    yesPrice: 0.45,
    noPrice: 0.55,
    bestBid: 0.44,
    bestAsk: 0.46,
    spread: 0.02,
    volume24hr: 85_000,
    liquidity: 45_000,
    acceptingOrders: true,
    ...overrides,
  };
}

describe('Polymarket Prediction Bot (Tahap 1)', () => {
  it('parses crypto price-target questions accurately and ignores FDV or non-crypto titles', () => {
    expect(parseCryptoMarketQuestion('Will Bitcoin be above $44,000 on December 10?')).toEqual({
      symbol: 'BTCUSDT',
      strikePrice: 44_000,
      direction: 'ABOVE',
    });
    expect(parseCryptoMarketQuestion('Will ETH reach $3.5k by Friday?')).toEqual({
      symbol: 'ETHUSDT',
      strikePrice: 3_500,
      direction: 'REACH',
    });
    expect(parseCryptoMarketQuestion('Will Solana dip below $50 this week?')).toEqual({
      symbol: 'SOLUSDT',
      strikePrice: 50,
      direction: 'BELOW',
    });
    expect(parseCryptoMarketQuestion('Will XRP dip to $0.65 in December?')).toEqual({
      symbol: 'XRPUSDT',
      strikePrice: 0.65,
      direction: 'DIP',
    });
    expect(
      parseCryptoMarketQuestion('Predict.fun FDV above $3B one day after launch?'),
    ).toBeNull();
    expect(
      parseCryptoMarketQuestion('Will Zohran Mamdani be TIME Person of the Year 2026?'),
    ).toBeNull();
  });

  it('computes monotonic log-normal fair probabilities within [0.01, 0.99]', () => {
    const deepIn = estimateCryptoFairYesProb(55_000, 48_000, 'ABOVE', 48, 0.65);
    const atm = estimateCryptoFairYesProb(48_000, 48_000, 'ABOVE', 48, 0.65);
    const deepOut = estimateCryptoFairYesProb(41_000, 48_000, 'ABOVE', 48, 0.65);

    expect(deepIn).toBeGreaterThan(0.8);
    expect(atm).toBeGreaterThan(0.45);
    expect(atm).toBeLessThan(0.55);
    expect(deepOut).toBeLessThan(0.2);

    const belowDeepIn = estimateCryptoFairYesProb(41_000, 48_000, 'BELOW', 48, 0.65);
    expect(belowDeepIn).toBeCloseTo(1 - deepOut, 6);

    // Already-crossed REACH / DIP targets clamp to 0.98
    expect(estimateCryptoFairYesProb(60_000, 58_000, 'REACH', 48, 0.7)).toBe(0.98);
    expect(estimateCryptoFairYesProb(40_000, 42_000, 'DIP', 48, 0.7)).toBe(0.98);
  });

  it('detects BUY YES / BUY NO crypto model edges, vetoes illiquid or lottery contracts, and spots YES+NO pair arbitrage', () => {
    const now = Date.now();
    const spots = new Map<string, SpotMarketInfo>([
      ['BTCUSDT', { price: 52_000, intradayRangePct: 3.5 }],
      ['ETHUSDT', { price: 1_500, intradayRangePct: 4.0 }],
    ]);

    // 1. BTC is $52k (> $50k strike) while market YES ask is cheap at $0.46 -> BUY YES
    const buyYes = evaluatePolymarketOpportunity(
      makeRawMarket({
        yesPrice: 0.45,
        bestBid: 0.44,
        bestAsk: 0.46,
        endDate: new Date(now + 48 * 3_600_000).toISOString(),
      }),
      spots,
      DEFAULT_POLYMARKET_CONFIG,
      now,
    );
    expect(buyYes.strategyType).toBe('CRYPTO_PRICE_MODEL');
    expect(buyYes.recommendedSide).toBe('YES');
    expect(buyYes.edgePct).toBeGreaterThan(15);

    // 2. ETH is $1.5k (< $2k strike) while market YES is overpriced ($0.52, NO ask $0.49) -> BUY NO
    const buyNo = evaluatePolymarketOpportunity(
      makeRawMarket({
        marketId: 'pm-eth',
        question: 'Will Ethereum be above $2,000 in 2 days?',
        yesPrice: 0.52,
        noPrice: 0.48,
        bestBid: 0.51,
        bestAsk: 0.53,
        endDate: new Date(now + 48 * 3_600_000).toISOString(),
      }),
      spots,
      DEFAULT_POLYMARKET_CONFIG,
      now,
    );
    expect(buyNo.strategyType).toBe('CRYPTO_PRICE_MODEL');
    expect(buyNo.recommendedSide).toBe('NO');
    expect(buyNo.edgePct).toBeGreaterThan(20);

    // 3. Lottery / extreme contract price ($0.05) or wide spread / low liquidity must HOLD
    const lotteryVeto = evaluatePolymarketOpportunity(
      makeRawMarket({
        yesPrice: 0.05,
        bestBid: 0.04,
        bestAsk: 0.05,
        spread: 0.01,
        liquidity: 500,
        endDate: new Date(now + 48 * 3_600_000).toISOString(),
      }),
      spots,
      DEFAULT_POLYMARKET_CONFIG,
      now,
    );
    expect(lotteryVeto.recommendedSide).toBe('HOLD');
    expect(lotteryVeto.vetoReasons.length).toBeGreaterThan(0);

    // 4. Positive R:R trade zone ($0.20-$0.75) rejects overpriced $0.84 contracts, and short-term <72h near-spot REACH/DIP (<6%) is vetoed
    const expensiveVeto = evaluatePolymarketOpportunity(
      makeRawMarket({
        marketId: 'pm-exp',
        question: 'Will Bitcoin be above $44,000 in 5 days?',
        yesPrice: 0.83,
        bestBid: 0.82,
        bestAsk: 0.84,
        endDate: new Date(now + 120 * 3_600_000).toISOString(),
      }),
      spots,
      DEFAULT_POLYMARKET_CONFIG,
      now,
    );
    expect(expensiveVeto.recommendedSide).toBe('HOLD');
    expect(expensiveVeto.vetoReasons.some((r) => r.includes('0.20–0.75'))).toBe(true);

    const shortWhipsawReachVeto = evaluatePolymarketOpportunity(
      makeRawMarket({
        marketId: 'pm-short-reach',
        question: 'Will Bitcoin reach $54,000 in 2 days?',
        yesPrice: 0.65,
        noPrice: 0.35,
        bestBid: 0.64,
        bestAsk: 0.66,
        endDate: new Date(now + 48 * 3_600_000).toISOString(),
      }),
      spots,
      DEFAULT_POLYMARKET_CONFIG,
      now,
    );
    expect(shortWhipsawReachVeto.recommendedSide).toBe('HOLD');
    expect(shortWhipsawReachVeto.vetoReasons.some((r) => r.includes('whipsaw-prone'))).toBe(true);

    // 5. Pair arbitrage: YES ask 0.48 + NO ask (= 1 - bestBid 0.54 = 0.46) = 0.94 (< 0.985) -> BOTH
    const arb = evaluatePolymarketOpportunity(
      makeRawMarket({
        question: 'Will the Fed cut rates in December?',
        category: 'GENERAL',
        bestBid: 0.54,
        bestAsk: 0.48,
        yesPrice: 0.51,
        noPrice: 0.49,
        spread: 0.02,
      }),
      spots,
      DEFAULT_POLYMARKET_CONFIG,
      now,
    );
    expect(arb.strategyType).toBe('ARBITRAGE_PAIR');
    expect(arb.recommendedSide).toBe('BOTH');
    expect(arb.edgePct).toBeCloseTo(6, 1);
  });

  it('keeps Polymarket pm_* SQLite tables completely isolated from Binance Futures tables', () => {
    const db = new BotDatabase(':memory:');
    const now = Date.now();

    // Seed Binance state
    db.resetPaperAccount(777);
    db.upsertPosition({
      id: 'bin-1',
      mode: 'PAPER',
      symbol: 'BTCUSDT',
      side: 'LONG',
      status: 'OPEN',
      entryPrice: 50_000,
      markPrice: 50_200,
      quantity: 0.01,
      remainingQuantity: 0.01,
      leverage: 5,
      isolatedMargin: 100,
      stopLoss: 49_000,
      takeProfit1: 51_000,
      takeProfit2: 52_000,
      takeProfit3: 53_000,
      tp1Hit: false,
      tp2Hit: false,
      trailingActive: false,
      peakPrice: 50_200,
      entryAtr: 300,
      liquidationPrice: 40_250,
      unrealizedPnl: 2,
      realizedPnl: 0,
      feesPaid: 0.2,
      confidence: 82,
      entryReasons: ['Binance trade'],
      closeReason: null,
      slOrderId: null,
      tpOrderId: null,
      openedAt: now,
      closedAt: null,
    });

    // Mutate Polymarket state, add a watchlist item, and reset paper account
    db.savePmAccount(420, 500);
    db.insertPmLog('INFO', 'PM sample log');
    db.addPmWatchItem({
      marketId: 'pm-nvda',
      slug: 'nvidia-nvda-q3',
      question: 'Will NVIDIA CEO Jensen Huang announce...',
      addedAt: now,
    });
    db.resetPmPaperAccount(1000);

    expect(db.getPmAccount().balance).toBe(1000);
    expect(db.getPmAccount().initialBalance).toBe(1000);
    expect(db.getPmRecentLogs(10)).toHaveLength(0);
    // Watchlist must survive paper account reset
    expect(db.getPmWatchlist()).toHaveLength(1);
    db.removePmWatchItem('pm-nvda');
    expect(db.getPmWatchlist()).toHaveLength(0);

    // Binance data must remain 100% intact
    expect(db.getPaperAccount().balance).toBe(777);
    expect(db.getOpenPositions('PAPER')).toHaveLength(1);
    db.close();
  });

  it('detects EVENT_VOLATILITY orderflow breakout and overreaction spike fade for politics/tech markets', () => {
    const now = Date.now();
    const emptySpots = new Map<string, SpotMarketInfo>();

    expect(DEFAULT_POLYMARKET_CONFIG.takeProfitPct).toBe(25);
    expect(DEFAULT_POLYMARKET_CONFIG.stopLossPct).toBe(14);

    // 1. Calibrated orderflow breakout YES (+3.5pp in 1h with 1.8x bid depth dominance)
    const breakoutHistory = [
      ...Array.from({ length: 16 }, (_, i) => ({ t: now - (20 - i) * 900_000, p: 0.46 })),
      { t: now - 3 * 900_000, p: 0.48 },
      { t: now - 2 * 900_000, p: 0.49 },
      { t: now - 900_000, p: 0.5 },
      { t: now, p: 0.515 },
    ];
    const breakoutSignal = evaluatePolymarketOpportunity(
      makeRawMarket({
        marketId: 'pm-nvda-1',
        question: 'Will Nvidia (Jensen Huang) launch Rubin chip before Q3?',
        category: 'TECH',
        yesPrice: 0.515,
        noPrice: 0.485,
        bestBid: 0.505,
        bestAsk: 0.525,
        spread: 0.02,
      }),
      emptySpots,
      DEFAULT_POLYMARKET_CONFIG,
      now,
      { history: breakoutHistory, bidDepthUsdt: 18_000, askDepthUsdt: 10_000, watched: true },
    );
    expect(breakoutSignal.strategyType).toBe('EVENT_VOLATILITY');
    expect(breakoutSignal.recommendedSide).toBe('YES');
    expect(breakoutSignal.watched).toBe(true);
    expect(breakoutSignal.edgePct).toBeGreaterThanOrEqual(6);

    // 2. Overreaction spike fade NO (+15pp jump above 6h mean without bid support)
    const spikeHistory = [
      ...Array.from({ length: 20 }, (_, i) => ({ t: now - (21 - i) * 900_000, p: 0.34 })),
      { t: now, p: 0.52 },
    ];
    const spikeFade = evaluatePolymarketOpportunity(
      makeRawMarket({
        marketId: 'pm-pol-1',
        question: 'Will Congress pass tariff bill this week?',
        category: 'POLITICS',
        yesPrice: 0.52,
        noPrice: 0.48,
        bestBid: 0.51,
        bestAsk: 0.53,
        spread: 0.02,
      }),
      emptySpots,
      DEFAULT_POLYMARKET_CONFIG,
      now,
      { history: spikeHistory, bidDepthUsdt: 8_000, askDepthUsdt: 12_000 },
    );
    expect(spikeFade.strategyType).toBe('EVENT_VOLATILITY');
    expect(spikeFade.recommendedSide).toBe('NO');
  });

  it('runs isolated PAPER scan-to-entry, manual entry, geo-check, and per-strategy stats via PolymarketOrchestrator', async () => {
    const db = new BotDatabase(':memory:');
    const tickers: MarketTicker[] = [
      {
        symbol: 'BTCUSDT',
        lastPrice: 53_000,
        markPrice: 53_000,
        indexPrice: 53_000,
        priceChangePercent24h: 3.0,
        high24h: 54_000,
        low24h: 51_500,
        volume24h: 10_000,
        quoteVolume24h: 530_000_000,
        fundingRate: 0.0001,
        nextFundingTime: Date.now() + 3_600_000,
        updatedAt: Date.now(),
      },
    ];
    const mockStream = {
      getAllTickers: () => tickers,
    };

    const rawMarket = makeRawMarket({
      bestBid: 0.49,
      bestAsk: 0.5,
      yesPrice: 0.5,
      endDate: new Date(Date.now() + 48 * 3_600_000).toISOString(),
    });
    const manualPolMarket = makeRawMarket({
      marketId: 'pm-pol-man',
      slug: 'jensen-huang-keynote',
      question: 'Will Jensen Huang announce new AI cluster?',
      category: 'TECH',
      bestBid: 0.4,
      bestAsk: 0.42,
      yesPrice: 0.41,
    });
    const fetchOrderBookMock = vi
      .fn()
      .mockResolvedValueOnce({
        bestBid: 0.49,
        bestAsk: 0.5,
        spread: 0.01,
        bidDepthUsdt: 10_000,
        askDepthUsdt: 10_000,
      })
      .mockResolvedValueOnce({
        bestBid: 0.65, // >= takeProfitPrice (~0.501 * 1.18 = ~0.591) -> CLOSE_TP
        bestAsk: 0.66,
        spread: 0.01,
        bidDepthUsdt: 10_000,
        askDepthUsdt: 10_000,
      })
      .mockResolvedValueOnce({
        bestBid: 0.4,
        bestAsk: 0.42,
        spread: 0.02,
        bidDepthUsdt: 5_000,
        askDepthUsdt: 5_000,
      });

    const mockClient = {
      fetchActiveMarkets: vi.fn().mockResolvedValue([rawMarket]),
      fetchOrderBook: fetchOrderBookMock,
      fetchPriceHistory: vi.fn().mockResolvedValue([]),
      fetchMarketById: vi.fn().mockResolvedValue(manualPolMarket),
      checkGeoBlock: vi.fn().mockResolvedValue({
        checkedAt: Date.now(),
        blocked: false,
        ip: '43.159.48.50',
        country: 'SG',
        region: 'SG',
      }),
    } as unknown as PolymarketClient;

    const pm = new PolymarketOrchestrator(db, mockStream as never, mockClient);
    const afterScan = await pm.runScanCycle();

    expect(afterScan.positions).toHaveLength(1);
    expect(afterScan.positions[0]?.outcome).toBe('YES');
    expect(afterScan.account.cashBalance).toBeLessThan(500);

    await pm.monitorPositionsTick();
    const afterTp = pm.getSnapshot();
    expect(afterTp.positions).toHaveLength(0);
    expect(afterTp.closedPositions).toHaveLength(1);
    expect(afterTp.account.realizedPnl).toBeGreaterThan(4);
    expect(afterTp.account.winRatePct).toBe(100);
    expect(afterTp.trades.some((t) => t.action === 'CLOSE_TP')).toBe(true);
    const cryptoStat = afterTp.strategyStats.find(
      (s) => s.strategyType === 'CRYPTO_PRICE_MODEL',
    );
    expect(cryptoStat?.winCount).toBe(1);
    expect(cryptoStat?.realizedPnl).toBeGreaterThan(4);

    // Manual PAPER buy + geo check
    const afterManual = await pm.manualOpenPaperPosition('pm-pol-man', 'NO', 25);
    expect(afterManual.positions).toHaveLength(1);
    expect(afterManual.positions[0]?.strategyType).toBe('MANUAL');
    expect(afterManual.positions[0]?.outcome).toBe('NO');

    const afterGeo = await pm.checkGeoStatus();
    expect(afterGeo.geoStatus?.blocked).toBe(false);
    expect(afterGeo.geoStatus?.country).toBe('SG');

    db.close();
  });

  it('calibrates REACH barrier conservatively, blocks counter-trend Binance bets, and prevents BTC multi-slot stacking', async () => {
    const now = Date.now();
    // 1. Conservative REACH barrier ($48k -> $60k over 21d stays realistic < 0.25)
    const probReach60k = estimateCryptoFairYesProb(48_000, 60_000, 'REACH', 21 * 24, 0.52);
    expect(probReach60k).toBeLessThan(0.25);

    // 2. Binance BEARISH trend vetoes bullish REACH/ABOVE YES, while BULLISH allows it
    const reachMarket = makeRawMarket({
      marketId: 'pm-btc-55k',
      question: 'Will Bitcoin reach $55,000 in December?',
      yesPrice: 0.28,
      bestBid: 0.27,
      bestAsk: 0.29,
      endDate: new Date(now + 15 * 24 * 3_600_000).toISOString(),
    });
    const bearSpot = new Map<string, SpotMarketInfo>([
      ['BTCUSDT', { price: 53_500, intradayRangePct: 4.5, trendBias: 'BEARISH' }],
    ]);
    const blockedByBearTrend = evaluatePolymarketOpportunity(
      reachMarket,
      bearSpot,
      DEFAULT_POLYMARKET_CONFIG,
      now,
    );
    expect(blockedByBearTrend.recommendedSide).toBe('HOLD');
    expect(blockedByBearTrend.vetoReasons.some((r) => r.includes('BEARISH'))).toBe(true);

    const bullSpot = new Map<string, SpotMarketInfo>([
      ['BTCUSDT', { price: 53_500, intradayRangePct: 4.5, trendBias: 'BULLISH' }],
    ]);
    const allowedByBullTrend = evaluatePolymarketOpportunity(
      reachMarket,
      bullSpot,
      DEFAULT_POLYMARKET_CONFIG,
      now,
    );
    expect(allowedByBullTrend.recommendedSide).toBe('YES');

    // 3. Anti-stacking: 2 actionable BTC strikes scanned across 2 cycles open at most 1 concurrent BTC position
    const db = new BotDatabase(':memory:');
    const btcMarket2 = makeRawMarket({
      marketId: 'pm-btc-57k',
      question: 'Will Bitcoin reach $57,500 in December?',
      yesPrice: 0.2,
      bestBid: 0.19,
      bestAsk: 0.21,
      endDate: new Date(now + 15 * 24 * 3_600_000).toISOString(),
    });
    const mockClient = {
      fetchActiveMarkets: vi.fn().mockResolvedValue([reachMarket, btcMarket2]),
      fetchOrderBook: vi.fn().mockResolvedValue(null),
      fetchPriceHistory: vi.fn().mockResolvedValue([]),
    } as unknown as PolymarketClient;
    const mockStream = {
      getAllTickers: () => [
        {
          symbol: 'BTCUSDT',
          lastPrice: 53_500,
          markPrice: 53_500,
          indexPrice: 53_500,
          priceChangePercent24h: 2.0,
          high24h: 54_700,
          low24h: 52_300,
          volume24h: 10_000,
          quoteVolume24h: 535_000_000,
          fundingRate: 0.0001,
          nextFundingTime: now + 3_600_000,
          updatedAt: now,
        },
      ],
    };

    const pm = new PolymarketOrchestrator(
      db,
      mockStream as never,
      mockClient,
      () => 'BULLISH',
    );
    await pm.runScanCycle();
    await pm.runScanCycle();
    const snap = pm.getSnapshot();
    expect(snap.positions).toHaveLength(1);
    db.close();
  });
});
