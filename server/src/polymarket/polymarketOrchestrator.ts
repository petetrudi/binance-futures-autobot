import { randomUUID } from 'node:crypto';
import type {
  PolymarketAccountSummary,
  PolymarketConfig,
  PolymarketMarket,
  PolymarketOutcomeSide,
  PolymarketPosition,
  PolymarketSnapshot,
  PolymarketTradeAction,
} from '@bot/shared';
import type { BotDatabase } from '../db/database.js';
import type { MarketStream } from '../market/marketStream.js';
import {
  evaluatePolymarketOpportunity,
  type SpotMarketInfo,
} from './polymarketAnalyzer.js';
import { PolymarketClient } from './polymarketClient.js';

const SIM_SLIPPAGE_RATE = 0.002;
const SIM_FEE_RATE = 0.001;
const REENTRY_COOLDOWN_MS = 60 * 60_000;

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

  private running = true;
  private scanning = false;
  private lastScanAt: number | null = null;
  private lastError: string | null = null;
  private latestMarkets: PolymarketMarket[] = [];

  private scanTimer: NodeJS.Timeout | null = null;
  private monitorTimer: NodeJS.Timeout | null = null;

  constructor(
    db: BotDatabase,
    marketStream: MarketStream,
    client = new PolymarketClient(),
  ) {
    this.db = db;
    this.marketStream = marketStream;
    this.client = client;
  }

  async startEngine(): Promise<void> {
    this.db.insertPmLog('INFO', 'Polymarket PAPER engine initialized (live Gamma + CLOB data)');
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

  private getBinanceSpotMap(): Map<string, SpotMarketInfo> {
    const spotMap = new Map<string, SpotMarketInfo>();
    for (const ticker of this.marketStream.getAllTickers()) {
      const price = ticker.markPrice || ticker.lastPrice;
      if (price <= 0) continue;
      const intradayRangePct =
        ticker.low24h > 0 ? ((ticker.high24h - ticker.low24h) / ticker.low24h) * 100 : undefined;
      spotMap.set(ticker.symbol, { price, intradayRangePct });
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
      const spotMap = this.getBinanceSpotMap();

      const evaluated = rawMarkets.map((raw) =>
        evaluatePolymarketOpportunity(raw, spotMap, config, now),
      );

      // Sort actionable first, then by absolute edge & 24h volume
      evaluated.sort((a, b) => {
        const aAct = a.recommendedSide !== 'HOLD' ? 1 : 0;
        const bAct = b.recommendedSide !== 'HOLD' ? 1 : 0;
        if (aAct !== bAct) return bAct - aAct;
        const edgeDiff = Math.abs(b.edgePct) - Math.abs(a.edgePct);
        if (Math.abs(edgeDiff) > 0.1) return edgeDiff;
        return b.volume24hr - a.volume24hr;
      });

      // Confirm live CLOB orderbooks for top actionable candidates
      const topActionable = evaluated.filter((m) => m.recommendedSide !== 'HOLD').slice(0, 6);
      for (const candidate of topActionable) {
        const rawMatch = rawMarkets.find((r) => r.marketId === candidate.marketId);
        if (!rawMatch) continue;
        const book = await this.client.fetchOrderBook(rawMatch.yesTokenId);
        if (book && book.bestAsk > 0) {
          const updatedRaw = {
            ...rawMatch,
            bestBid: book.bestBid > 0 ? book.bestBid : rawMatch.bestBid,
            bestAsk: book.bestAsk,
            spread: book.spread,
          };
          const reEvaluated = evaluatePolymarketOpportunity(updatedRaw, spotMap, config, Date.now());
          const idx = evaluated.findIndex((m) => m.marketId === candidate.marketId);
          if (idx !== -1) evaluated[idx] = reEvaluated;
        }
      }

      this.latestMarkets = evaluated;
      this.lastScanAt = Date.now();
      this.lastError = null;

      // Mark open positions with fresh market prices from this scan
      this.markPositionsFromMarkets(evaluated);

      // Autonomous PAPER entry evaluation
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

      const entryPrice = clamp(rawEntry * (1 + SIM_SLIPPAGE_RATE), 0.01, 0.99);
      const shares = allocUsdt / entryPrice;
      const feeUsdt = allocUsdt * SIM_FEE_RATE;
      const totalCost = allocUsdt + feeUsdt;
      if (totalCost > account.balance || shares <= 0) {
        continue;
      }

      const tokenId = outcome === 'NO' ? signal.noTokenId : signal.yesTokenId;
      const takeProfitPrice =
        outcome === 'BOTH'
          ? 0.99
          : clamp(entryPrice * (1 + config.takeProfitPct / 100), entryPrice + 0.02, 0.98);
      const stopLossPrice =
        outcome === 'BOTH'
          ? 0
          : clamp(entryPrice * (1 - config.stopLossPct / 100), 0.02, Math.max(0.02, entryPrice - 0.02));

      const posId = randomUUID();
      const pos: PolymarketPosition = {
        id: posId,
        marketId: signal.marketId,
        slug: signal.slug,
        question: signal.question,
        outcome,
        tokenId,
        status: 'OPEN',
        strategyType: signal.strategyType,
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
        edgeAtEntryPct: signal.edgePct,
        confidence: signal.confidence,
        reasons: signal.reasons,
        closeReason: null,
        endDate: signal.endDate,
        openedAt: now,
        closedAt: null,
      };

      this.db.savePmAccount(account.balance - totalCost);
      this.db.upsertPmPosition(pos);
      this.db.insertPmTrade({
        id: randomUUID(),
        positionId: posId,
        marketId: signal.marketId,
        question: signal.question,
        outcome,
        action: 'OPEN',
        price: entryPrice,
        shares,
        notionalUsdt: allocUsdt,
        feeUsdt,
        realizedPnl: -feeUsdt,
        reason: `${signal.strategyType} (edge +${signal.edgePct.toFixed(1)}%)`,
        createdAt: now,
      });
      this.db.insertPmSignal(randomUUID(), signal, true, now);
      this.db.insertPmLog(
        'SUCCESS',
        `Opened PAPER ${outcome} on "${signal.question.slice(0, 60)}" @ $${entryPrice.toFixed(3)} ($${allocUsdt.toFixed(2)}, edge +${signal.edgePct.toFixed(1)}%)`,
      );
      // Max 1 new position per scan cycle to avoid rapid over-allocation
      break;
    }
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

  getSnapshot(): PolymarketSnapshot {
    const accountRow = this.db.getPmAccount();
    const config = this.db.getPmConfig();
    const positions = this.db.getPmOpenPositions();
    const closedPositions = this.db.getPmClosedPositions(100);
    const trades = this.db.getPmRecentTrades(100);
    const logs = this.db.getPmRecentLogs(50);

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
      closedPositions,
      trades,
      logs,
    };
  }
}
