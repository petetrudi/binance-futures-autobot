import { randomUUID } from 'node:crypto';
import type {
  PendingLimitEntry,
  RiskEvaluation,
  SymbolFilter,
  TradeSignal,
} from '@bot/shared';
import {
  resolvePullbackLimitPrice,
  type InstantFluctuationReading,
} from '../analysis/octobotMatrix.js';
import { formatPrice } from '../market/precision.js';

export const DEFAULT_PULLBACK_TTL_MS = 4 * 60_000;

export interface QueuedPullbackEntry {
  entry: PendingLimitEntry;
  signal: TradeSignal;
  riskEval: RiskEvaluation;
  filter: SymbolFilter;
}

export type PendingTickOutcome =
  | { status: 'WAITING' }
  | { status: 'TRIGGER_FILL'; queued: QueuedPullbackEntry }
  | { status: 'CANCELLED'; reason: string; queued: QueuedPullbackEntry };

/**
 * OctoBot DailyTradingMode-inspired Smart Pullback Limit Entry queue.
 * Holds approved signals up to 4 minutes waiting for a favorable pullback fill price
 * without leaving orphaned resting limit orders on Binance if the bot restarts.
 */
export class PendingEntryManager {
  private readonly queue = new Map<string, QueuedPullbackEntry>();

  enqueue(
    signal: TradeSignal,
    riskEval: RiskEvaluation,
    filter: SymbolFilter,
    now = Date.now(),
    ttlMs = DEFAULT_PULLBACK_TTL_MS,
  ): QueuedPullbackEntry {
    const side = signal.action === 'SHORT' ? 'SHORT' : 'LONG';
    const offsetPct = signal.matrixBreakdown?.pullbackLimitOffsetPct ?? 0.1;
    const rawPlan = resolvePullbackLimitPrice(
      side,
      signal.entryPrice,
      offsetPct,
      signal.takeProfit1,
    );
    const limitPrice = formatPrice(signal.limitEntryPrice ?? rawPlan.limitPrice, filter);
    const maxChasePrice = formatPrice(rawPlan.maxChasePrice, filter);

    const queued: QueuedPullbackEntry = {
      entry: {
        id: randomUUID(),
        symbol: signal.symbol,
        side,
        signalPrice: signal.entryPrice,
        limitPrice,
        maxChasePrice,
        leverage: riskEval.leverage,
        confidence: signal.confidence,
        convictionTier: signal.convictionTier ?? 'TIER_B',
        matrixState: signal.matrixState ?? (side === 'LONG' ? 'LONG' : 'SHORT'),
        matrixNote: signal.matrixNote ?? (side === 'LONG' ? 0.4 : -0.4),
        createdAt: now,
        expiresAt: now + ttlMs,
      },
      signal,
      riskEval,
      filter,
    };

    this.queue.set(signal.symbol, queued);
    return queued;
  }

  has(symbol: string): boolean {
    return this.queue.has(symbol);
  }

  size(): number {
    return this.queue.size;
  }

  remove(symbol: string): boolean {
    return this.queue.delete(symbol);
  }

  clear(): void {
    this.queue.clear();
  }

  listQueued(): QueuedPullbackEntry[] {
    return Array.from(this.queue.values());
  }

  listPublic(): PendingLimitEntry[] {
    return Array.from(this.queue.values())
      .map((q) => q.entry)
      .sort((a, b) => b.createdAt - a.createdAt);
  }

  /**
   * Evaluates a queued pullback entry against live markPrice and real-time InstantFluctuations.
   */
  evaluateTick(
    symbol: string,
    currentMarkPrice: number,
    instantFluctuation?: InstantFluctuationReading,
    now = Date.now(),
  ): PendingTickOutcome {
    const queued = this.queue.get(symbol);
    if (!queued) return { status: 'WAITING' };
    const { entry } = queued;

    if (now >= entry.expiresAt) {
      this.queue.delete(symbol);
      return {
        status: 'CANCELLED',
        reason: `Pullback limit ${entry.limitPrice} expired after 4m TTL`,
        queued,
      };
    }

    if (
      instantFluctuation &&
      instantFluctuation.samples >= 2 &&
      ((entry.side === 'LONG' && instantFluctuation.changePct <= -1.25) ||
        (entry.side === 'SHORT' && instantFluctuation.changePct >= 1.25))
    ) {
      this.queue.delete(symbol);
      return {
        status: 'CANCELLED',
        reason: `Adverse real-time spike (${instantFluctuation.changePct >= 0 ? '+' : ''}${instantFluctuation.changePct.toFixed(2)}% in 2m)`,
        queued,
      };
    }

    if (
      (entry.side === 'LONG' && currentMarkPrice >= entry.maxChasePrice) ||
      (entry.side === 'SHORT' && currentMarkPrice <= entry.maxChasePrice)
    ) {
      this.queue.delete(symbol);
      return {
        status: 'CANCELLED',
        reason: `Price ran away to ${currentMarkPrice} past anti-chase ceiling ${entry.maxChasePrice}`,
        queued,
      };
    }

    if (
      (entry.side === 'LONG' && currentMarkPrice <= entry.limitPrice) ||
      (entry.side === 'SHORT' && currentMarkPrice >= entry.limitPrice)
    ) {
      this.queue.delete(symbol);
      return { status: 'TRIGGER_FILL', queued };
    }

    return { status: 'WAITING' };
  }
}
