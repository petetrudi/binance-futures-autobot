import { randomUUID } from 'node:crypto';
import type {
  PolymarketAccountSummary,
  PolymarketConfig,
  PolymarketGeoStatus,
  PolymarketMarket,
  PolymarketOutcomeSide,
  PolymarketPosition,
  PolymarketSnapshot,
  PolymarketStrategyStats,
  PolymarketStrategyType,
  PolymarketTradeAction,
} from '@bot/shared';
import type { BotDatabase } from '../db/database.js';
import type { MarketStream } from '../market/marketStream.js';
import {
  evaluatePolymarketOpportunity,
  parseCryptoMarketQuestion,
  type SpotMarketInfo,
} from './polymarketAnalyzer.js';
import { PolymarketClient } from './polymarketClient.js';

const SIM_SLIPPAGE_RATE = 0.002;
const SIM_FEE_RATE = 0.001;
const REENTRY_COOLDOWN_MS = 60 * 60_000;
const TRACKED_STRATEGIES: PolymarketStrategyType[] = [
  'CRYPTO_PRICE_MODEL',
  'EVENT_VOLATILITY',
  'ARBITRAGE_PAIR',
  'MANUAL',
];

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

/**
 * Standalone PAPER Polymarket prediction bot isolated from Binance execution and DB tables.
 */
export class PolymarketOrchestrator {
  private readonly db: BotDatabase;
  private readonly marketStream: MarketStream;
  private readonly client: PolymarketClient;
  private readonly getTrendBias?: (symbol: string) => 'BULLISH' | 'BEARISH' | 'NEUTRAL';

  private running = true;
  private scanning = false;
  private lastScanAt: number | null = null;
  private lastError: string | null = null;
  private latestMarkets: PolymarketMarket[] = [];
  private geoStatus: PolymarketGeoStatus | null = null;

  private scanTimer: NodeJS.Timeout | null = null;
  private monitorTimer: NodeJS.Timeout | null = null;

  constructor(
    db: BotDatabase,
    marketStream: MarketStream,
    client = new PolymarketClient(),
    getTrendBias?: (symbol: string) => 'BULLISH' | 'BEARISH' | 'NEUTRAL',
  ) {
    this.db = db;
    this.marketStream = marketStream;
    this.client = client;
    this.getTrendBias = getTrendBias;
  }

  async startEngine(): Promise<void> {
    this.db.insertPmLog(
      'INFO',
      'Polymarket PAPER engine initialized (Crypto + Politics/Tech/Economy live data)',
    );
    this.scheduleTimers();
    void this.runScanCycle();
  }

  async shutdown(): Promise<void> {
    this.clearTimers();
  }

  private scheduleTimers(): void {
    this.clearTimers();
    const config = this.db.getPmConfig();
    const scanMs = Math.max(30, config.scanIntervalSeconds) * 1000;

    this.scanTimer = setInterval(() => {
      void this.runScanCycle();
    }, scanMs);

    this.monitorTimer = setInterval(() => {
      void this.monitorPositionsTick();
    }, 30_000);
  }

  private clearTimers(): void {
    if (this.scanTimer) clearInterval(this.scanTimer);
    if (this.monitorTimer) clearInterval(this.monitorTimer);
    this.scanTimer = null;
    this.monitorTimer = null;
  }

  start(): PolymarketSnapshot {
    this.running = true;
    this.db.insertPmLog('INFO', 'Polymarket PAPER auto-trading started');
    return this.getSnapshot();
  }

  pause(): PolymarketSnapshot {
    this.running = false;
    this.db.insertPmLog('WARN', 'Polymarket PAPER auto-trading paused');
    return this.getSnapshot();
  }

  updateConfig(partial: Partial<PolymarketConfig>): PolymarketSnapshot {
    const prev = this.db.getPmConfig();
    const next: PolymarketConfig = {
      ...prev,
      ...partial,
      maxConcurrentPositions: Math.max(
        1,
        Math.min(20, Math.round(partial.maxConcurrentPositions ?? prev.maxConcurrentPositions)),
      ),
      maxAllocationPerTradePct: clamp(
        partial.maxAllocationPerTradePct ?? prev.maxAllocationPerTradePct,
        1,
        25,
      ),
      minEdgePct: clamp(partial.minEdgePct ?? prev.minEdgePct, 1, 40),
      minLiquidityUsdt: Math.max(100, partial.minLiquidityUsdt ?? prev.minLiquidityUsdt),
      minVolume24hUsdt: Math.max(0, partial.minVolume24hUsdt ?? prev.minVolume24hUsdt),
      maxSpreadPct: clamp(partial.maxSpreadPct ?? prev.maxSpreadPct, 0.5, 20),
      takeProfitPct: clamp(partial.takeProfitPct ?? prev.takeProfitPct, 3, 150),
      stopLossPct: clamp(partial.stopLossPct ?? prev.stopLossPct, 3, 95),
      scanIntervalSeconds: Math.max(
        30,
        Math.min(600, Math.round(partial.scanIntervalSeconds ?? prev.scanIntervalSeconds)),
      ),
    };
    this.db.savePmConfig(next);
    this.scheduleTimers();
    this.db.insertPmLog(
      'INFO',
      `Updated Polymarket config (minEdge=${next.minEdgePct}%, maxPos=${next.maxConcurrentPositions}, alloc=${next.maxAllocationPerTradePct}%)`,
    );
    return this.getSnapshot();
  }

  resetPaperAccount(balance = 500): PolymarketSnapshot {
    this.db.resetPmPaperAccount(balance);
    this.db.insertPmLog('INFO', `Reset Polymarket PAPER account to $${balance.toFixed(2)}`);
    return this.getSnapshot();
  }

  addWatchlistItem(marketId: string, slug: string, question: string): PolymarketSnapshot {
    const cleanId = marketId.trim();
    if (!cleanId) throw new Error('Market ID required for watchlist');
    this.db.addPmWatchItem({
      marketId: cleanId,
      slug: slug.trim() || cleanId,
      question: question.trim() || cleanId,
      addedAt: Date.now(),
    });
    this.latestMarkets = this.latestMarkets.map((m) =>
      m.marketId === cleanId ? { ...m, watched: true } : m,
    );
    this.db.insertPmLog('INFO', `Added to watchlist: "${question.slice(0, 55)}"`);
    return this.getSnapshot();
  }

  removeWatchlistItem(marketId: string): PolymarketSnapshot {
    this.db.removePmWatchItem(marketId.trim());
    this.latestMarkets = this.latestMarkets.map((m) =>
      m.marketId === marketId.trim() ? { ...m, watched: false } : m,
    );
    this.db.insertPmLog('INFO', `Removed market ${marketId} from watchlist`);
    return this.getSnapshot();
  }

  async checkGeoStatus(): Promise<PolymarketSnapshot> {
    this.geoStatus = await this.client.checkGeoBlock();
    const loc = [this.geoStatus.country, this.geoStatus.region].filter(Boolean).join('/');
    this.db.insertPmLog(
      this.geoStatus.blocked ? 'WARN' : 'INFO',
      this.geoStatus.error
        ? `Geo check failed: ${this.geoStatus.error}`
        : `VPS geo check: ${this.geoStatus.blocked ? 'BLOCKED' : 'READY'} (${loc || 'unknown'}${this.geoStatus.ip ? `, ${this.geoStatus.ip}` : ''})`,
    );
    return this.getSnapshot();
  }

  private getBinanceSpotMap(): Map<string, SpotMarketInfo> {
    const spotMap = new Map<string, SpotMarketInfo>();
    for (const ticker of this.marketStream.getAllTickers()) {
      const price = ticker.markPrice || ticker.lastPrice;
      if (price <= 0) continue;
      const intradayRangePct =
        ticker.low24h > 0 ? ((ticker.high24h - ticker.low24h) / ticker.low24h) * 100 : undefined;
      const trendBias = this.getTrendBias ? this.getTrendBias(ticker.symbol) : undefined;
      spotMap.set(ticker.symbol, {
        price,
        intradayRangePct,
        ...(trendBias ? { trendBias } : {}),
      });
    }
    return spotMap;
  }

  async runScanCycle(): Promise<PolymarketSnapshot> {
    if (this.scanning) return this.getSnapshot();
    this.scanning = true;
    const now = Date.now();
    try {
      const config = this.db.getPmConfig();
      const rawMarkets = await this.client.fetchActiveMarkets();
      const watchlist = this.db.getPmWatchlist();
      const watchedIds = new Set(watchlist.map((w) => w.marketId));

      // Hydrate watched markets that weren't in top liquidity feeds
      const existingIds = new Set(rawMarkets.map((m) => m.marketId));
      const missingWatched = watchlist.filter((w) => !existingIds.has(w.marketId)).slice(0, 8);
      if (missingWatched.length > 0) {
        const fetched = await Promise.all(
          missingWatched.map((w) => this.client.fetchMarketById(w.marketId)),
        );
        for (const item of fetched) {
          if (item && !existingIds.has(item.marketId)) {
            rawMarkets.push(item);
            existingIds.add(item.marketId);
          }
        }
      }

      const rawById = new Map(rawMarkets.map((r) => [r.marketId, r]));
      const spotMap = this.getBinanceSpotMap();

      const evaluated = rawMarkets.map((raw) =>
        evaluatePolymarketOpportunity(raw, spotMap, config, now, {
          watched: watchedIds.has(raw.marketId),
        }),
      );

      // Enrich top actionable markets + watched + highest-volume non-crypto/event candidates with live CLOB /book + /prices-history
      const enrichIds = new Set<string>();
      for (const m of evaluated) {
        if (m.recommendedSide !== 'HOLD') enrichIds.add(m.marketId);
        if (enrichIds.size >= 6) break;
      }
      for (const m of evaluated) {
        if (enrichIds.size >= 20) break;
        if (watchedIds.has(m.marketId)) {
          enrichIds.add(m.marketId);
        }
      }
      const eventCandidates = evaluated
        .filter(
          (m) =>
            !enrichIds.has(m.marketId) &&
            m.strategyType === 'MARKET_WATCH' &&
            m.yesPrice >= 0.15 &&
            m.yesPrice <= 0.85 &&
            m.liquidity >= config.minLiquidityUsdt,
        )
        .sort((a, b) => b.volume24hr - a.volume24hr);
      for (const m of eventCandidates) {
        if (enrichIds.size >= 20) break;
        enrichIds.add(m.marketId);
      }

      await Promise.all(
        Array.from(enrichIds).map(async (marketId) => {
          const rawMatch = rawById.get(marketId);
          if (!rawMatch) return;
          const [book, history] = await Promise.all([
            this.client.fetchOrderBook(rawMatch.yesTokenId),
            this.client.fetchPriceHistory(rawMatch.yesTokenId),
          ]);
          const updatedRaw =
            book && book.bestAsk > 0
              ? {
                  ...rawMatch,
                  bestBid: book.bestBid > 0 ? book.bestBid : rawMatch.bestBid,
                  bestAsk: book.bestAsk,
                  spread: book.spread,
                }
              : rawMatch;
          const reEvaluated = evaluatePolymarketOpportunity(
            updatedRaw,
            spotMap,
            config,
            Date.now(),
            {
              history,
              bidDepthUsdt: book?.bidDepthUsdt,
              askDepthUsdt: book?.askDepthUsdt,
              watched: watchedIds.has(marketId),
            },
          );
          const idx = evaluated.findIndex((m) => m.marketId === marketId);
          if (idx !== -1) evaluated[idx] = reEvaluated;
        }),
      );

      // Sort watched & actionable first, then by absolute edge & 24h volume
      evaluated.sort((a, b) => {
        const aAct = a.recommendedSide !== 'HOLD' ? 2 : a.watched ? 1 : 0;
        const bAct = b.recommendedSide !== 'HOLD' ? 2 : b.watched ? 1 : 0;
        if (aAct !== bAct) return bAct - aAct;
        const edgeDiff = Math.abs(b.edgePct) - Math.abs(a.edgePct);
        if (Math.abs(edgeDiff) > 0.1) return edgeDiff;
        return b.volume24hr - a.volume24hr;
      });

      this.latestMarkets = evaluated;
      this.lastScanAt = Date.now();
      this.lastError = null;

      this.markPositionsFromMarkets(evaluated);

      if (this.running && config.autoTradeEnabled) {
        await this.executeSignals(evaluated, config);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.lastError = msg;
      this.db.insertPmLog('WARN', `Polymarket scan failed: ${msg}`);
    } finally {
      this.scanning = false;
    }
    return this.getSnapshot();
  }

  async searchLiveMarkets(query: string): Promise<PolymarketMarket[]> {
    const config = this.db.getPmConfig();
    const rawResults = await this.client.searchMarkets(query);
    const spotMap = this.getBinanceSpotMap();
    const watchedIds = new Set(this.db.getPmWatchlist().map((w) => w.marketId));
    const now = Date.now();

    const evaluated = rawResults.map((raw) =>
      evaluatePolymarketOpportunity(raw, spotMap, config, now, {
        watched: watchedIds.has(raw.marketId),
      }),
    );

    // Enrich top 4 search results with live CLOB orderbook & history for immediate volatility insight
    await Promise.all(
      rawResults.slice(0, 4).map(async (raw, idx) => {
        const [book, history] = await Promise.all([
          this.client.fetchOrderBook(raw.yesTokenId),
          this.client.fetchPriceHistory(raw.yesTokenId),
        ]);
        const updatedRaw =
          book && book.bestAsk > 0
            ? {
                ...raw,
                bestBid: book.bestBid > 0 ? book.bestBid : raw.bestBid,
                bestAsk: book.bestAsk,
                spread: book.spread,
              }
            : raw;
        evaluated[idx] = evaluatePolymarketOpportunity(
          updatedRaw,
          spotMap,
          config,
          Date.now(),
          {
            history,
            bidDepthUsdt: book?.bidDepthUsdt,
            askDepthUsdt: book?.askDepthUsdt,
            watched: watchedIds.has(raw.marketId),
          },
        );
      }),
    );

    return evaluated;
  }

  async manualOpenPaperPosition(
    marketId: string,
    outcome: 'YES' | 'NO',
    amountUsdt?: number,
  ): Promise<PolymarketSnapshot> {
    const config = this.db.getPmConfig();
    const spotMap = this.getBinanceSpotMap();
    let market = this.latestMarkets.find((m) => m.marketId === marketId);
    if (!market) {
      const raw = await this.client.fetchMarketById(marketId);
      if (!raw) throw new Error('Polymarket market not found or closed');
      market = evaluatePolymarketOpportunity(raw, spotMap, config, Date.now());
    }

    const openPositions = this.db.getPmOpenPositions();
    if (openPositions.some((p) => p.marketId === market.marketId)) {
      throw new Error('Already holding an open PAPER position in this market');
    }

    const book = await this.client.fetchOrderBook(market.yesTokenId);
    const yesAsk = book && book.bestAsk > 0 ? book.bestAsk : market.bestAsk;
    const yesBid = book && book.bestBid > 0 ? book.bestBid : market.bestBid;
    const rawEntry =
      outcome === 'YES'
        ? clamp(yesAsk, 0.01, 0.99)
        : clamp(yesBid > 0 ? 1 - yesBid : market.noPrice, 0.01, 0.99);

    const account = this.db.getPmAccount();
    const totalEquity = this.computeEquity(account.balance, openPositions);
    const defaultAlloc = totalEquity * (config.maxAllocationPerTradePct / 100);
    const requested = amountUsdt !== undefined && Number.isFinite(amountUsdt) ? amountUsdt : defaultAlloc;
    const maxAffordable = account.balance / (1 + SIM_FEE_RATE);
    const allocUsdt = Math.min(Math.max(2, requested), maxAffordable);
    if (allocUsdt < 2 || account.balance < 2.01) {
      throw new Error('Insufficient Polymarket PAPER cash balance');
    }

    this.createPaperPosition(
      { ...market, bestBid: yesBid, bestAsk: yesAsk },
      outcome,
      'MANUAL',
      rawEntry,
      allocUsdt,
      config,
      Date.now(),
    );
    return this.getSnapshot();
  }

  private inferCryptoAsset(question: string): string | null {
    return parseCryptoMarketQuestion(question)?.symbol ?? null;
  }

  private slugFamily(slug: string): string {
    return slug.toLowerCase().split('-').slice(0, 3).join('-');
  }

  private async executeSignals(
    markets: PolymarketMarket[],
    config: PolymarketConfig,
  ): Promise<void> {
    const actionable = markets.filter((m) => m.recommendedSide !== 'HOLD');
    const recentClosed = this.db.getPmRecentClosedMarketTimes();
    const now = Date.now();

    for (const signal of actionable) {
      const openPositions = this.db.getPmOpenPositions();
      if (openPositions.length >= config.maxConcurrentPositions) {
        this.db.insertPmSignal(randomUUID(), signal, false, now);
        break;
      }
      if (openPositions.some((p) => p.marketId === signal.marketId)) {
        continue;
      }
      // Enforce max 1 open position per crypto asset (prevents stacking 5 correlated BTC strikes)
      const asset = signal.cryptoSymbol ?? this.inferCryptoAsset(signal.question);
      if (
        asset &&
        openPositions.some((p) => this.inferCryptoAsset(p.question) === asset)
      ) {
        continue;
      }
      // Prevent stacking >= 2 EVENT_VOLATILITY positions from the same parent event family
      if (signal.strategyType === 'EVENT_VOLATILITY') {
        const sigFam = this.slugFamily(signal.slug);
        const sameEventCount = openPositions.filter(
          (p) => p.strategyType === 'EVENT_VOLATILITY' && this.slugFamily(p.slug) === sigFam,
        ).length;
        if (sameEventCount >= 2) {
          continue;
        }
      }
      const lastClosed = recentClosed.get(signal.marketId);
      if (lastClosed && now - lastClosed < REENTRY_COOLDOWN_MS) {
        this.db.insertPmSignal(randomUUID(), signal, false, now);
        continue;
      }

      const account = this.db.getPmAccount();
      const totalEquity = this.computeEquity(account.balance, openPositions);
      const targetUsdt = totalEquity * (config.maxAllocationPerTradePct / 100);
      const maxAffordable = account.balance / (1 + SIM_FEE_RATE);
      const allocUsdt = Math.min(targetUsdt, maxAffordable);
      if (allocUsdt < 2) {
        break;
      }

      const outcome = signal.recommendedSide as PolymarketOutcomeSide;
      const rawEntry =
        outcome === 'BOTH'
          ? signal.bestAsk + clamp(1 - signal.bestBid, 0.01, 0.99)
          : outcome === 'YES'
            ? signal.bestAsk
            : clamp(1 - signal.bestBid, 0.01, 0.99);

      const created = this.createPaperPosition(
        signal,
        outcome,
        signal.strategyType,
        rawEntry,
        allocUsdt,
        config,
        now,
      );
      if (!created) continue;
      this.db.insertPmSignal(randomUUID(), signal, true, now);
      // Max 1 automated entry per scan cycle
      break;
    }
  }

  private createPaperPosition(
    market: PolymarketMarket,
    outcome: PolymarketOutcomeSide,
    strategyType: PolymarketStrategyType,
    rawEntry: number,
    allocUsdt: number,
    config: PolymarketConfig,
    now: number,
  ): boolean {
    const account = this.db.getPmAccount();
    const entryPrice = clamp(rawEntry * (1 + SIM_SLIPPAGE_RATE), 0.01, 0.99);
    const shares = allocUsdt / entryPrice;
    const feeUsdt = allocUsdt * SIM_FEE_RATE;
    const totalCost = allocUsdt + feeUsdt;
    if (totalCost > account.balance || shares <= 0) {
      return false;
    }

    const tokenId = outcome === 'NO' ? market.noTokenId : market.yesTokenId;
    const takeProfitPrice =
      outcome === 'BOTH'
        ? 0.99
        : clamp(entryPrice * (1 + config.takeProfitPct / 100), entryPrice + 0.02, 0.98);
    const stopLossPrice =
      outcome === 'BOTH'
        ? 0
        : clamp(
            entryPrice * (1 - config.stopLossPct / 100),
            0.02,
            Math.max(0.02, entryPrice - 0.02),
          );

    const posId = randomUUID();
    const pos: PolymarketPosition = {
      id: posId,
      marketId: market.marketId,
      slug: market.slug,
      question: market.question,
      outcome,
      tokenId,
      status: 'OPEN',
      strategyType,
      entryPrice,
      markPrice: entryPrice,
      shares,
      costUsdt: allocUsdt,
      currentValueUsdt: allocUsdt,
      unrealizedPnl: -feeUsdt,
      realizedPnl: -feeUsdt,
      feesPaid: feeUsdt,
      takeProfitPrice,
      stopLossPrice,
      edgeAtEntryPct: market.edgePct,
      confidence: market.confidence,
      reasons:
        strategyType === 'MANUAL'
          ? [`Manual PAPER ${outcome} order`]
          : market.reasons,
      closeReason: null,
      endDate: market.endDate,
      openedAt: now,
      closedAt: null,
    };

    this.db.savePmAccount(account.balance - totalCost);
    this.db.upsertPmPosition(pos);
    this.db.insertPmTrade({
      id: randomUUID(),
      positionId: posId,
      marketId: market.marketId,
      question: market.question,
      outcome,
      action: 'OPEN',
      price: entryPrice,
      shares,
      notionalUsdt: allocUsdt,
      feeUsdt,
      realizedPnl: -feeUsdt,
      reason:
        strategyType === 'MANUAL'
          ? `Manual PAPER ${outcome}`
          : `${strategyType} (edge +${market.edgePct.toFixed(1)}%)`,
      createdAt: now,
    });
    this.db.insertPmLog(
      'SUCCESS',
      `Opened PAPER ${outcome} [${strategyType}] "${market.question.slice(0, 52)}" @ $${entryPrice.toFixed(3)} ($${allocUsdt.toFixed(2)})`,
      now,
    );
    return true;
  }

  private markPositionsFromMarkets(markets: PolymarketMarket[]): void {
    const byId = new Map(markets.map((m) => [m.marketId, m]));
    for (const pos of this.db.getPmOpenPositions()) {
      const m = byId.get(pos.marketId);
      if (!m) continue;
      const markPrice =
        pos.outcome === 'BOTH'
          ? clamp(m.yesPrice + m.noPrice, 0.01, 1.0)
          : pos.outcome === 'YES'
            ? m.yesPrice
            : m.noPrice;
      const currentValueUsdt = pos.shares * markPrice;
      const unrealizedPnl = currentValueUsdt - pos.costUsdt - pos.feesPaid;
      this.db.upsertPmPosition({
        ...pos,
        markPrice,
        currentValueUsdt,
        unrealizedPnl,
      });
    }
  }

  async monitorPositionsTick(): Promise<void> {
    const openPositions = this.db.getPmOpenPositions();
    if (openPositions.length === 0) return;

    const now = Date.now();
    const byId = new Map(this.latestMarkets.map((m) => [m.marketId, m]));

    for (const pos of openPositions) {
      let markPrice = pos.markPrice;
      if (pos.outcome !== 'BOTH') {
        const book = await this.client.fetchOrderBook(pos.tokenId);
        if (book && book.bestBid > 0) {
          markPrice = book.bestBid;
        } else {
          const cached = byId.get(pos.marketId);
          if (cached) {
            markPrice = pos.outcome === 'YES' ? cached.yesPrice : cached.noPrice;
          }
        }
      } else {
        const cached = byId.get(pos.marketId);
        if (cached) {
          markPrice = clamp(cached.yesPrice + cached.noPrice, 0.01, 1.0);
        }
      }

      const currentValueUsdt = pos.shares * markPrice;
      const unrealizedPnl = currentValueUsdt - pos.costUsdt - pos.feesPaid;
      const updatedPos: PolymarketPosition = {
        ...pos,
        markPrice,
        currentValueUsdt,
        unrealizedPnl,
      };

      const endMs = pos.endDate ? Date.parse(pos.endDate) : NaN;
      const isExpired = Number.isFinite(endMs) && now >= endMs;

      if (pos.outcome !== 'BOTH' && markPrice >= pos.takeProfitPrice) {
        this.closePositionInternal(
          updatedPos,
          'CLOSE_TP',
          markPrice,
          `Take Profit reached ($${markPrice.toFixed(3)} >= $${pos.takeProfitPrice.toFixed(3)})`,
          now,
        );
      } else if (pos.outcome !== 'BOTH' && pos.stopLossPrice > 0 && markPrice <= pos.stopLossPrice) {
        this.closePositionInternal(
          updatedPos,
          'CLOSE_SL',
          markPrice,
          `Stop Loss triggered ($${markPrice.toFixed(3)} <= $${pos.stopLossPrice.toFixed(3)})`,
          now,
        );
      } else if (isExpired && (pos.outcome === 'BOTH' || markPrice >= 0.98 || markPrice <= 0.02)) {
        const settlePrice = pos.outcome === 'BOTH' ? 1.0 : markPrice >= 0.98 ? 1.0 : 0.0;
        this.closePositionInternal(
          updatedPos,
          'CLOSE_RESOLVED',
          settlePrice,
          `Market resolved at $${settlePrice.toFixed(2)}`,
          now,
        );
      } else {
        this.db.upsertPmPosition(updatedPos);
      }
    }
  }

  manualClosePosition(id: string): PolymarketSnapshot {
    const pos = this.db.getPmPositionById(id);
    if (!pos || pos.status !== 'OPEN') {
      throw new Error('Polymarket position not found or already closed');
    }
    this.closePositionInternal(
      pos,
      'CLOSE_MANUAL',
      pos.markPrice,
      `Manual close at $${pos.markPrice.toFixed(3)}`,
      Date.now(),
    );
    return this.getSnapshot();
  }

  private closePositionInternal(
    pos: PolymarketPosition,
    action: Exclude<PolymarketTradeAction, 'OPEN'>,
    rawExitPrice: number,
    reason: string,
    now: number,
  ): void {
    const exitPrice =
      action === 'CLOSE_RESOLVED'
        ? rawExitPrice
        : clamp(rawExitPrice * (1 - SIM_SLIPPAGE_RATE), 0.001, 1.0);
    const proceeds = pos.shares * exitPrice;
    const exitFee = action === 'CLOSE_RESOLVED' ? 0 : proceeds * SIM_FEE_RATE;
    const totalFees = pos.feesPaid + exitFee;
    const netRealized = proceeds - pos.costUsdt - totalFees;

    const account = this.db.getPmAccount();
    this.db.savePmAccount(account.balance + proceeds - exitFee);

    this.db.upsertPmPosition({
      ...pos,
      status: 'CLOSED',
      markPrice: exitPrice,
      currentValueUsdt: 0,
      unrealizedPnl: 0,
      realizedPnl: netRealized,
      feesPaid: totalFees,
      closeReason: reason,
      closedAt: now,
    });

    this.db.insertPmTrade({
      id: randomUUID(),
      positionId: pos.id,
      marketId: pos.marketId,
      question: pos.question,
      outcome: pos.outcome,
      action,
      price: exitPrice,
      shares: pos.shares,
      notionalUsdt: proceeds,
      feeUsdt: exitFee,
      realizedPnl: netRealized,
      reason,
      createdAt: now,
    });

    this.db.insertPmLog(
      netRealized >= 0 ? 'SUCCESS' : 'WARN',
      `Closed ${pos.outcome} "${pos.question.slice(0, 50)}" (${action}): ${netRealized >= 0 ? '+' : ''}$${netRealized.toFixed(2)}`,
      now,
    );
  }

  private computeEquity(cashBalance: number, openPositions: PolymarketPosition[]): number {
    const positionsValue = openPositions.reduce((sum, p) => sum + p.currentValueUsdt, 0);
    return cashBalance + positionsValue;
  }

  private computeStrategyStats(closedPositions: PolymarketPosition[]): PolymarketStrategyStats[] {
    return TRACKED_STRATEGIES.map((strategyType) => {
      const subset = closedPositions.filter((p) => p.strategyType === strategyType);
      const winCount = subset.filter((p) => p.realizedPnl > 0).length;
      const totalTrades = subset.length;
      const lossCount = totalTrades - winCount;
      const realizedPnl = subset.reduce((sum, p) => sum + p.realizedPnl, 0);
      const winRatePct = totalTrades > 0 ? (winCount / totalTrades) * 100 : 0;
      return {
        strategyType,
        totalTrades,
        winCount,
        lossCount,
        winRatePct,
        realizedPnl,
      };
    });
  }

  getSnapshot(): PolymarketSnapshot {
    const accountRow = this.db.getPmAccount();
    const config = this.db.getPmConfig();
    const positions = this.db.getPmOpenPositions();
    const closedPositions = this.db.getPmClosedPositions(200);
    const trades = this.db.getPmRecentTrades(100);
    const logs = this.db.getPmRecentLogs(50);
    const watchlist = this.db.getPmWatchlist();

    const positionsValue = positions.reduce((s, p) => s + p.currentValueUsdt, 0);
    const unrealizedPnl = positions.reduce((s, p) => s + p.unrealizedPnl, 0);
    const realizedPnl = closedPositions.reduce((s, p) => s + p.realizedPnl, 0);
    const totalEquity = accountRow.balance + positionsValue;
    const roiPct =
      accountRow.initialBalance > 0
        ? ((totalEquity - accountRow.initialBalance) / accountRow.initialBalance) * 100
        : 0;
    const winCount = closedPositions.filter((p) => p.realizedPnl > 0).length;
    const lossCount = closedPositions.filter((p) => p.realizedPnl <= 0).length;
    const totalTrades = closedPositions.length;
    const winRatePct = totalTrades > 0 ? (winCount / totalTrades) * 100 : 0;

    const account: PolymarketAccountSummary = {
      mode: 'PAPER',
      initialBalance: accountRow.initialBalance,
      cashBalance: accountRow.balance,
      positionsValue,
      totalEquity,
      unrealizedPnl,
      realizedPnl,
      roiPct,
      totalTrades,
      winCount,
      lossCount,
      winRatePct,
      openPositionsCount: positions.length,
    };

    return {
      running: this.running,
      scanning: this.scanning,
      lastScanAt: this.lastScanAt,
      lastError: this.lastError,
      account,
      config,
      markets: this.latestMarkets,
      positions,
      closedPositions: closedPositions.slice(0, 100),
      trades,
      logs,
      watchlist,
      strategyStats: this.computeStrategyStats(closedPositions),
      geoStatus: this.geoStatus,
    };
  }
}
