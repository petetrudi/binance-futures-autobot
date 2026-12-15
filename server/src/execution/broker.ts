import { randomUUID } from 'node:crypto';
import type {
  AccountSummary,
  Position,
  RiskConfig,
  RiskEvaluation,
  SymbolFilter,
  TradeAction,
  TradeRecord,
  TradeSignal,
  TradingMode,
} from '@bot/shared';
import type { BotDatabase } from '../db/database.js';
import type { BinanceFuturesClient } from '../market/binanceClient.js';
import { formatPrice, formatQuantity, meetsMinNotional } from '../market/precision.js';
import {
  computeUnrealizedPnl,
  resolvePartialCloseQuantity,
} from './positionLifecycle.js';
import { estimateIsolatedLiquidationPrice } from '../risk/riskManager.js';

export type PartialTpStage = 'TP1' | 'TP2';

export interface PartialCloseParams {
  position: Position;
  stage: PartialTpStage;
  closePctOfInitial: number;
  newStopLoss: number;
  activateTrailing: boolean;
  execPrice: number;
  filter: SymbolFilter;
  riskConfig: RiskConfig;
  reason: string;
}

export interface ExecutionBroker {
  readonly mode: TradingMode;
  getAccountSummary(
    openPositions: Position[],
    riskConfig: RiskConfig,
  ): Promise<AccountSummary>;
  openPosition(
    signal: TradeSignal,
    riskEval: RiskEvaluation,
    filter: SymbolFilter,
    riskConfig: RiskConfig,
  ): Promise<Position>;
  partialClosePosition(params: PartialCloseParams): Promise<Position>;
  updateStopLoss(
    position: Position,
    newStopLoss: number,
    newPeakPrice: number,
    filter: SymbolFilter,
    activateTrailing?: boolean,
  ): Promise<Position>;
  closePosition(
    position: Position,
    action: Exclude<TradeAction, 'OPEN' | 'PARTIAL_TP1' | 'PARTIAL_TP2'>,
    execPrice: number,
    riskConfig: RiskConfig,
    reason: string,
  ): Promise<Position>;
  reconcileStartup?(): Promise<void>;
  verifyAndRepairStopLoss?(
    position: Position,
    filter: SymbolFilter,
    currentMarkPrice: number,
    exchangeOpenOrderIds?: Set<string>,
  ): Promise<'OK' | 'REPAIRED' | 'SL_ALREADY_BREACHED' | 'FAILED'>;
}

function buildPartialUpdatedPosition(
  position: Position,
  stage: PartialTpStage,
  activateTrailing: boolean,
  formattedSl: number,
  markPrice: number,
  remainingQty: number,
  netRealized: number,
  fee: number,
  slOrderId: string | null = position.slOrderId,
): Position {
  return {
    ...position,
    remainingQuantity: remainingQty,
    isolatedMargin:
      position.quantity > 0
        ? position.isolatedMargin * (remainingQty / position.quantity)
        : 0,
    stopLoss: formattedSl,
    slOrderId,
    tp1Hit: stage === 'TP1' ? true : position.tp1Hit,
    tp2Hit: stage === 'TP2' ? true : position.tp2Hit,
    trailingActive: position.trailingActive || activateTrailing,
    markPrice,
    realizedPnl: position.realizedPnl + netRealized,
    feesPaid: position.feesPaid + fee,
    unrealizedPnl: computeUnrealizedPnl(
      { ...position, remainingQuantity: remainingQty },
      markPrice,
    ),
  };
}

function utcDayKey(ts = Date.now()): string {
  return new Date(ts).toISOString().slice(0, 10);
}

/**
 * Simulated isolated-margin USD-M Futures broker backed by live market prices and SQLite.
 */
export class PaperBroker implements ExecutionBroker {
  readonly mode: TradingMode = 'PAPER';

  constructor(private readonly db: BotDatabase) {}

  async getAccountSummary(
    openPositions: Position[],
    riskConfig: RiskConfig,
  ): Promise<AccountSummary> {
    const account = this.db.getPaperAccount();
    const isolatedMarginUsed = openPositions.reduce(
      (sum, p) => sum + p.isolatedMargin,
      0,
    );
    const unrealizedPnl = openPositions.reduce((sum, p) => sum + p.unrealizedPnl, 0);
    const availableBalance = Math.max(0, account.balance - isolatedMarginUsed);
    const totalEquity = account.balance + unrealizedPnl;

    // Daily UTC rollover for Starting Day Equity
    const today = utcDayKey();
    let startingDayEquity = account.startingDayEquity;
    if (account.dayKey !== today) {
      startingDayEquity = totalEquity;
      this.db.updatePaperAccount(account.balance, startingDayEquity, today);
    }

    const dailyPnl = totalEquity - startingDayEquity;
    const dailyPnlPct =
      startingDayEquity > 0 ? (dailyPnl / startingDayEquity) * 100 : 0;
    const stats = this.db.getTradeStats('PAPER');

    return {
      mode: 'PAPER',
      walletBalance: account.balance,
      availableBalance,
      isolatedMarginUsed,
      unrealizedPnl,
      totalEquity,
      initialCapitalUsdt: this.db.getPaperInitialBalance(),
      startingDayEquity,
      dailyPnl,
      dailyPnlPct,
      dailyLossLimitPct: riskConfig.maxDailyLossPct,
      circuitBreakerTripped: dailyPnlPct <= -riskConfig.maxDailyLossPct,
      totalTrades: stats.totalTrades,
      winRatePct: stats.winRatePct,
      profitFactor: stats.profitFactor,
    };
  }

  async openPosition(
    signal: TradeSignal,
    riskEval: RiskEvaluation,
    filter: SymbolFilter,
    riskConfig: RiskConfig,
  ): Promise<Position> {
    const now = Date.now();
    const isPullbackMakerFill = signal.reasons.some((r) =>
      r.includes('OctoBot Pullback Limit fill'),
    );
    const slip = isPullbackMakerFill ? 0 : riskConfig.slippagePct / 100;
    const fillPrice = formatPrice(
      signal.action === 'LONG'
        ? signal.entryPrice * (1 + slip)
        : signal.entryPrice * (1 - slip),
      filter,
    );
    const qty = riskEval.quantity;
    const notional = fillPrice * qty;
    const feeRatePct = isPullbackMakerFill
      ? Math.min(riskConfig.takerFeePct * 0.4, 0.02)
      : riskConfig.takerFeePct;
    const fee = notional * (feeRatePct / 100);
    const isolatedMargin = notional / riskEval.leverage;
    const side = signal.action === 'SHORT' ? 'SHORT' : 'LONG';

    const paper = this.db.getPaperAccount();
    this.db.updatePaperAccount(paper.balance - fee);

    const pos: Position = {
      id: randomUUID(),
      mode: 'PAPER',
      symbol: signal.symbol,
      side,
      status: 'OPEN',
      entryPrice: fillPrice,
      markPrice: fillPrice,
      quantity: qty,
      remainingQuantity: qty,
      leverage: riskEval.leverage,
      isolatedMargin,
      stopLoss: formatPrice(signal.stopLoss, filter),
      takeProfit1: formatPrice(signal.takeProfit1, filter),
      takeProfit2: formatPrice(signal.takeProfit2, filter),
      takeProfit3: formatPrice(signal.takeProfit3, filter),
      tp1Hit: false,
      tp2Hit: false,
      trailingActive: false,
      peakPrice: fillPrice,
      entryAtr: signal.atr,
      liquidationPrice: formatPrice(
        estimateIsolatedLiquidationPrice(fillPrice, riskEval.leverage, side),
        filter,
      ),
      unrealizedPnl: 0,
      realizedPnl: -fee,
      feesPaid: fee,
      confidence: signal.confidence,
      entryReasons: signal.reasons,
      closeReason: null,
      slOrderId: `paper-sl-${randomUUID().slice(0, 8)}`,
      tpOrderId: `paper-tp-${randomUUID().slice(0, 8)}`,
      openedAt: now,
      closedAt: null,
    };

    this.db.upsertPosition(pos);
    this.db.insertTrade({
      id: randomUUID(),
      positionId: pos.id,
      mode: 'PAPER',
      symbol: pos.symbol,
      side: pos.side,
      action: 'OPEN',
      price: fillPrice,
      quantity: qty,
      notional,
      fee,
      realizedPnl: -fee,
      reason: signal.reasons.slice(0, 2).join('; ') || 'Signal confirmed',
      exchangeOrderId: null,
      createdAt: now,
    });

    return pos;
  }

  async partialClosePosition({
    position,
    stage,
    closePctOfInitial,
    newStopLoss,
    activateTrailing,
    execPrice,
    filter,
    riskConfig,
    reason,
  }: PartialCloseParams): Promise<Position> {
    const now = Date.now();
    const formattedSl = formatPrice(newStopLoss, filter);
    const closeQty = resolvePartialCloseQuantity(
      position.remainingQuantity,
      position.quantity,
      closePctOfInitial,
      execPrice,
      filter,
    );

    if (closeQty <= 0) {
      const updated = buildPartialUpdatedPosition(
        position,
        stage,
        activateTrailing,
        formattedSl,
        execPrice,
        position.remainingQuantity,
        0,
        0,
      );
      this.db.upsertPosition(updated);
      return updated;
    }

    const remainingQty = Math.max(
      0,
      Number((position.remainingQuantity - closeQty).toFixed(filter.quantityPrecision)),
    );
    const slip = riskConfig.slippagePct / 100;
    const fillPrice =
      position.side === 'LONG' ? execPrice * (1 - slip) : execPrice * (1 + slip);
    const notional = fillPrice * closeQty;
    const fee = notional * (riskConfig.takerFeePct / 100);
    const grossPnl =
      (position.side === 'LONG'
        ? fillPrice - position.entryPrice
        : position.entryPrice - fillPrice) * closeQty;
    const netRealized = grossPnl - fee;

    const paper = this.db.getPaperAccount();
    this.db.updatePaperAccount(paper.balance + netRealized);

    const updated = buildPartialUpdatedPosition(
      position,
      stage,
      activateTrailing,
      formattedSl,
      execPrice,
      remainingQty,
      netRealized,
      fee,
    );

    this.db.upsertPosition(updated);
    this.db.insertTrade({
      id: randomUUID(),
      positionId: position.id,
      mode: 'PAPER',
      symbol: position.symbol,
      side: position.side,
      action: stage === 'TP1' ? 'PARTIAL_TP1' : 'PARTIAL_TP2',
      price: fillPrice,
      quantity: closeQty,
      notional,
      fee,
      realizedPnl: netRealized,
      reason,
      exchangeOrderId: null,
      createdAt: now,
    });

    return updated;
  }

  async updateStopLoss(
    position: Position,
    newStopLoss: number,
    newPeakPrice: number,
    filter: SymbolFilter,
    activateTrailing = true,
  ): Promise<Position> {
    const formattedSl = formatPrice(newStopLoss, filter);
    const updated: Position = {
      ...position,
      stopLoss: formattedSl === position.stopLoss ? position.stopLoss : formattedSl,
      peakPrice: newPeakPrice,
      trailingActive: position.trailingActive || activateTrailing,
    };
    this.db.upsertPosition(updated);
    return updated;
  }

  async closePosition(
    position: Position,
    action: Exclude<TradeAction, 'OPEN' | 'PARTIAL_TP1' | 'PARTIAL_TP2'>,
    execPrice: number,
    riskConfig: RiskConfig,
    reason: string,
  ): Promise<Position> {
    const now = Date.now();
    const slip = riskConfig.slippagePct / 100;
    const fillPrice =
      position.side === 'LONG' ? execPrice * (1 - slip) : execPrice * (1 + slip);
    const qty = position.remainingQuantity;
    const notional = fillPrice * qty;
    const fee = notional * (riskConfig.takerFeePct / 100);
    const grossPnl =
      (position.side === 'LONG'
        ? fillPrice - position.entryPrice
        : position.entryPrice - fillPrice) * qty;
    const netRealized = grossPnl - fee;

    const paper = this.db.getPaperAccount();
    this.db.updatePaperAccount(paper.balance + netRealized);

    const closed: Position = {
      ...position,
      status: 'CLOSED',
      markPrice: execPrice,
      remainingQuantity: 0,
      isolatedMargin: 0,
      unrealizedPnl: 0,
      realizedPnl: position.realizedPnl + netRealized,
      feesPaid: position.feesPaid + fee,
      closeReason: reason,
      closedAt: now,
    };

    this.db.upsertPosition(closed);
    this.db.insertTrade({
      id: randomUUID(),
      positionId: position.id,
      mode: 'PAPER',
      symbol: position.symbol,
      side: position.side,
      action,
      price: fillPrice,
      quantity: qty,
      notional,
      fee,
      realizedPnl: netRealized,
      reason,
      exchangeOrderId: null,
      createdAt: now,
    });

    return closed;
  }
}

/**
 * Live / Testnet signed Binance USD-M Futures execution broker with server-side SL/TP orders.
 */
export class BinanceFuturesBroker implements ExecutionBroker {
  constructor(
    public readonly mode: 'TESTNET' | 'LIVE',
    private readonly db: BotDatabase,
    private readonly client: BinanceFuturesClient,
    private readonly onWarn?: (
      module: string,
      message: string,
      meta?: Record<string, unknown>,
    ) => void,
  ) {}

  async getAccountSummary(
    openPositions: Position[],
    riskConfig: RiskConfig,
  ): Promise<AccountSummary> {
    const stats = this.db.getTradeStats(this.mode);
    const cap =
      riskConfig.maxAccountCapitalUsdt && riskConfig.maxAccountCapitalUsdt > 0
        ? riskConfig.maxAccountCapitalUsdt
        : 0;
    const isolatedMarginUsed = openPositions.reduce(
      (s, p) => s + p.isolatedMargin,
      0,
    );
    const liveOpenUnrealized = openPositions.reduce(
      (s, p) => s + p.unrealizedPnl,
      0,
    );

    let info: {
      totalWalletBalance: number;
      availableBalance: number;
      totalUnrealizedProfit: number;
      totalMarginBalance: number;
    } | null = null;
    try {
      info = await this.client.getAccountInfo();
    } catch {
      info = null;
    }

    let walletBalance: number;
    let availableBalance: number;
    let unrealizedPnl = liveOpenUnrealized;
    let totalEquity: number;
    let initialCapitalUsdt: number;

    if (info) {
      let baseline = this.db.getExchangeBaselineWallet(this.mode);
      if (baseline === null) {
        baseline = info.totalWalletBalance - stats.netPnl;
        this.db.saveExchangeBaselineWallet(this.mode, baseline);
      }

      unrealizedPnl =
        openPositions.length > 0 ? liveOpenUnrealized : info.totalUnrealizedProfit;

      if (this.mode === 'TESTNET' && cap > 0 && info.totalWalletBalance > cap * 1.5) {
        // Scale Testnet faucet balance cleanly while tracking 100% real exchange wallet delta + WebSocket unrealized PnL
        const realExchangeDelta = info.totalWalletBalance - baseline;
        walletBalance = cap + realExchangeDelta;
        totalEquity = walletBalance + unrealizedPnl;
        availableBalance = Math.max(
          0,
          Math.min(info.availableBalance, walletBalance - isolatedMarginUsed),
        );
        initialCapitalUsdt = cap;
      } else {
        walletBalance = info.totalWalletBalance;
        totalEquity = walletBalance + unrealizedPnl;
        availableBalance = info.availableBalance;
        initialCapitalUsdt = cap > 0 ? Math.min(baseline, cap) : baseline;
      }
    } else {
      // Rate-limit / offline resilient fallback from DB ledger + live WebSocket mark prices
      initialCapitalUsdt = cap > 0 ? cap : 500;
      walletBalance = initialCapitalUsdt + stats.netPnl;
      totalEquity = walletBalance + unrealizedPnl;
      availableBalance = Math.max(0, walletBalance - isolatedMarginUsed);
    }

    const today = utcDayKey();
    let anchor = this.db.getExchangeDayAnchor(this.mode);
    if (!anchor || anchor.dayKey !== today) {
      anchor = { dayKey: today, equity: totalEquity };
      this.db.saveExchangeDayAnchor(this.mode, anchor);
    }
    const startingDayEquity = anchor.equity;
    const dailyPnl = totalEquity - startingDayEquity;
    const dailyPnlPct =
      startingDayEquity > 0 ? (dailyPnl / startingDayEquity) * 100 : 0;

    return {
      mode: this.mode,
      walletBalance,
      availableBalance,
      isolatedMarginUsed,
      unrealizedPnl,
      totalEquity,
      initialCapitalUsdt,
      startingDayEquity,
      dailyPnl,
      dailyPnlPct,
      dailyLossLimitPct: riskConfig.maxDailyLossPct,
      circuitBreakerTripped: dailyPnlPct <= -riskConfig.maxDailyLossPct,
      totalTrades: stats.totalTrades,
      winRatePct: stats.winRatePct,
      profitFactor: stats.profitFactor,
    };
  }

  async openPosition(
    signal: TradeSignal,
    riskEval: RiskEvaluation,
    filter: SymbolFilter,
    riskConfig: RiskConfig,
  ): Promise<Position> {
    const now = Date.now();
    const side = signal.action === 'SHORT' ? 'SHORT' : 'LONG';
    const orderSide = side === 'LONG' ? 'BUY' : 'SELL';
    const closeSide = side === 'LONG' ? 'SELL' : 'BUY';

    const appliedLeverage = await this.client.setIsolatedMarginAndLeverage(
      signal.symbol,
      riskEval.leverage,
    );
    const effectiveLeverage =
      typeof appliedLeverage === 'number' && appliedLeverage > 0
        ? appliedLeverage
        : riskEval.leverage;

    let orderQty = riskEval.quantity;
    if (effectiveLeverage < riskEval.leverage) {
      const scaled = formatQuantity(
        orderQty * (effectiveLeverage / riskEval.leverage),
        filter,
      );
      if (scaled > 0 && meetsMinNotional(scaled, signal.entryPrice, filter)) {
        orderQty = scaled;
      }
    }

    const attemptOrder = (qty: number, prefix: string) =>
      this.client.placeMarketOrder({
        symbol: signal.symbol,
        side: orderSide,
        quantity: qty,
        clientOrderId: `${prefix}_${signal.symbol}_${now}`.slice(0, 32),
      });

    let entryRes;
    try {
      entryRes = await attemptOrder(orderQty, 'bot_open');
    } catch (err) {
      const msg = err instanceof Error ? err.message : '';
      if (!msg.includes('-2019')) throw err;
      this.client.invalidateAccountCaches();

      // Step down twice (0.78, then 0.50) — capping against fresh exchange availableBalance when available
      let freshCapQty: number | null = null;
      if (typeof this.client.getAccountInfo === 'function') {
        try {
          const freshAccount = await this.client.getAccountInfo();
          if (freshAccount && freshAccount.availableBalance > 0 && signal.entryPrice > 0) {
            freshCapQty = formatQuantity(
              (freshAccount.availableBalance * 0.85 * effectiveLeverage) / signal.entryPrice,
              filter,
            );
          }
        } catch {
          // Fall back to percentage step-downs if account refresh fails
        }
      }

      const retryCandidates = [0.78, 0.5]
        .map((factor) => {
          const scaled = formatQuantity(orderQty * factor, filter);
          return freshCapQty !== null && freshCapQty > 0 ? Math.min(scaled, freshCapQty) : scaled;
        })
        .map((q) => formatQuantity(q, filter))
        .filter(
          (q, idx, arr) =>
            q > 0 &&
            q < orderQty &&
            arr.indexOf(q) === idx &&
            meetsMinNotional(q, signal.entryPrice, filter),
        );

      if (retryCandidates.length === 0) {
        throw err;
      }

      let lastRetryErr: unknown = err;
      for (let i = 0; i < retryCandidates.length; i++) {
        const retryQty = retryCandidates[i];
        try {
          orderQty = retryQty;
          entryRes = await attemptOrder(retryQty, i === 0 ? 'bot_openr' : 'bot_openr2');
          lastRetryErr = null;
          break;
        } catch (retryErr) {
          lastRetryErr = retryErr;
          const retryMsg = retryErr instanceof Error ? retryErr.message : '';
          if (!retryMsg.includes('-2019')) throw retryErr;
        }
      }
      if (!entryRes) {
        throw lastRetryErr instanceof Error ? lastRetryErr : err;
      }
    }

    let fillPrice = entryRes.avgPrice;
    let qty = entryRes.executedQty > 0 ? entryRes.executedQty : orderQty;
    let actualEntryFee: number | null = null;

    // Reconcile exact exchange entry fill price & fee immediately (handles avgPrice=0 on Testnet MARKET orders)
    try {
      let matchingOpenFills = (
        await this.client.getUserTrades(signal.symbol, Math.max(0, now - 5000), 15)
      ).filter((ut) => (entryRes.orderId ? String(ut.orderId) === String(entryRes.orderId) : ut.side === orderSide));
      if (matchingOpenFills.length === 0 && fillPrice <= 0) {
        await new Promise((r) => setTimeout(r, 250));
        matchingOpenFills = (
          await this.client.getUserTrades(signal.symbol, Math.max(0, now - 5000), 15)
        ).filter((ut) => (entryRes.orderId ? String(ut.orderId) === String(entryRes.orderId) : ut.side === orderSide));
      }
      if (matchingOpenFills.length > 0) {
        const filledQty = matchingOpenFills.reduce((s, f) => s + f.qty, 0);
        if (filledQty > 0) {
          fillPrice =
            matchingOpenFills.reduce((s, f) => s + f.price * f.qty, 0) / filledQty;
          qty = filledQty;
        }
        actualEntryFee = matchingOpenFills.reduce((s, f) => s + f.commission, 0);
      }
    } catch {
      // Fall back to order response / position risk
    }

    if (fillPrice <= 0 && typeof this.client.getPositionRisks === 'function') {
      try {
        const risks = await this.client.getPositionRisks();
        const posRisk = risks.find((r) => r.symbol === signal.symbol);
        if (posRisk && posRisk.entryPrice > 0) {
          fillPrice = posRisk.entryPrice;
        }
      } catch {
        // Fall back to signal.entryPrice
      }
    }

    if (fillPrice <= 0) fillPrice = signal.entryPrice;

    // Re-anchor SL and TP1/TP2/TP3 to the real exchange fill price so Break-Even never anchors below fill
    const slOffset = Math.abs(signal.entryPrice - signal.stopLoss);
    const tp1Offset = Math.abs(signal.takeProfit1 - signal.entryPrice);
    const tp2Offset = Math.abs(signal.takeProfit2 - signal.entryPrice);
    const tp3Offset = Math.abs(signal.takeProfit3 - signal.entryPrice);
    const sign = side === 'LONG' ? 1 : -1;

    const slPrice = formatPrice(fillPrice - sign * slOffset, filter);
    const tp1Price = formatPrice(fillPrice + sign * tp1Offset, filter);
    const tp2Price = formatPrice(fillPrice + sign * tp2Offset, filter);
    const tp3Price = formatPrice(fillPrice + sign * tp3Offset, filter);

    const [slAttempt, tpOrderId] = await Promise.all([
      this.placeStopLossOrderSafe(
        signal.symbol,
        closeSide,
        slPrice,
        `bot_sl_${signal.symbol}_${now}`.slice(0, 32),
      ),
      // In TESTNET, let the 2s monitor manage TP1/TP2/TP3 exits to avoid Testnet closePosition conditional clearing glitches
      this.mode === 'LIVE'
        ? this.client
            .placeConditionalCloseOrder({
              symbol: signal.symbol,
              side: closeSide,
              type: 'TAKE_PROFIT_MARKET',
              stopPrice: tp3Price,
              clientOrderId: `bot_tp_${signal.symbol}_${now}`.slice(0, 32),
            })
            .catch(() => null)
        : Promise.resolve(null),
    ]);
    const slOrderId = slAttempt.orderId;

    const notional = fillPrice * qty;
    const fee =
      actualEntryFee !== null ? actualEntryFee : notional * (riskConfig.takerFeePct / 100);

    const pos: Position = {
      id: randomUUID(),
      mode: this.mode,
      symbol: signal.symbol,
      side,
      status: 'OPEN',
      entryPrice: fillPrice,
      markPrice: fillPrice,
      quantity: qty,
      remainingQuantity: qty,
      leverage: effectiveLeverage,
      isolatedMargin: notional / effectiveLeverage,
      stopLoss: slPrice,
      takeProfit1: tp1Price,
      takeProfit2: tp2Price,
      takeProfit3: tp3Price,
      tp1Hit: false,
      tp2Hit: false,
      trailingActive: false,
      peakPrice: fillPrice,
      entryAtr: signal.atr,
      liquidationPrice: formatPrice(
        estimateIsolatedLiquidationPrice(fillPrice, effectiveLeverage, side),
        filter,
      ),
      unrealizedPnl: 0,
      realizedPnl: -fee,
      feesPaid: fee,
      confidence: signal.confidence,
      entryReasons: signal.reasons,
      closeReason: null,
      slOrderId,
      tpOrderId,
      openedAt: now,
      closedAt: null,
    };

    this.db.upsertPosition(pos);
    this.db.insertTrade({
      id: randomUUID(),
      positionId: pos.id,
      mode: this.mode,
      symbol: pos.symbol,
      side: pos.side,
      action: 'OPEN',
      price: fillPrice,
      quantity: qty,
      notional,
      fee,
      realizedPnl: -fee,
      reason: signal.reasons.slice(0, 2).join('; ') || 'Signal confirmed',
      exchangeOrderId: entryRes.orderId,
      createdAt: now,
    });

    return pos;
  }

  async partialClosePosition({
    position,
    stage,
    closePctOfInitial,
    newStopLoss,
    activateTrailing,
    execPrice,
    filter,
    riskConfig,
    reason,
  }: PartialCloseParams): Promise<Position> {
    const now = Date.now();
    const closeSide = position.side === 'LONG' ? 'SELL' : 'BUY';
    const formattedSl = formatPrice(newStopLoss, filter);
    const closeQty = resolvePartialCloseQuantity(
      position.remainingQuantity,
      position.quantity,
      closePctOfInitial,
      execPrice,
      filter,
    );

    if (closeQty <= 0) {
      if (position.slOrderId) {
        await this.client.cancelOrder(position.symbol, position.slOrderId);
      }
      const slAttempt = await this.placeStopLossOrderSafe(
        position.symbol,
        closeSide,
        formattedSl,
        `bot_${stage.toLowerCase()}sl_${position.symbol}_${now}`.slice(0, 32),
      );
      if (slAttempt.positionGone) {
        await this.reconcileStartup();
        const latest = this.db.getPositionById(position.id);
        if (latest) return latest;
      }
      const updated = buildPartialUpdatedPosition(
        position,
        stage,
        activateTrailing,
        formattedSl,
        execPrice,
        position.remainingQuantity,
        0,
        0,
        slAttempt.orderId,
      );
      this.db.upsertPosition(updated);
      return updated;
    }

    // Execute the partial market reduceOnly order BEFORE altering exchange SL so a -2022 race cannot leave an orphan SL
    let resAvgPrice = 0;
    let resExecutedQty = 0;
    let resOrderId: string | null = null;
    try {
      const res = await this.client.placeMarketOrder({
        symbol: position.symbol,
        side: closeSide,
        quantity: closeQty,
        reduceOnly: true,
        clientOrderId: `bot_${stage.toLowerCase()}_${position.symbol}_${now}`.slice(0, 32),
      });
      resAvgPrice = res.avgPrice;
      resExecutedQty = res.executedQty;
      resOrderId = res.orderId;
    } catch (err) {
      const msg = err instanceof Error ? err.message : '';
      if (msg.includes('-2022')) {
        await this.reconcileStartup();
        const latest = this.db.getPositionById(position.id);
        if (latest) return latest;
      }
      throw err;
    }

    const fallbackPrice = resAvgPrice > 0 ? resAvgPrice : execPrice;
    const initialQty = resExecutedQty > 0 ? resExecutedQty : closeQty;
    const reconciled = await this.reconcileExchangeFill({
      position,
      closeSide,
      exchangeOrderId: resOrderId,
      fallbackPrice,
      fallbackQty: initialQty,
      takerFeePct: riskConfig.takerFeePct,
    });

    const fillPrice = reconciled.fillPrice;
    const executed = reconciled.qty;
    const remainingQty = Math.max(
      0,
      Number((position.remainingQuantity - executed).toFixed(filter.quantityPrecision)),
    );
    const notional = reconciled.notional;
    const fee = reconciled.fee;
    const netRealized = reconciled.netRealized;

    let newSlOrderId = position.slOrderId;
    if (remainingQty > 0) {
      if (position.slOrderId) {
        await this.client.cancelOrder(position.symbol, position.slOrderId);
      }
      const slAttempt = await this.placeStopLossOrderSafe(
        position.symbol,
        closeSide,
        formattedSl,
        `bot_${stage.toLowerCase()}sl_${position.symbol}_${now}`.slice(0, 32),
      );
      newSlOrderId = slAttempt.orderId;
    } else {
      await this.client.cancelAllOpenOrders(position.symbol);
      newSlOrderId = null;
    }

    this.client.invalidateAccountCaches();

    const updated = buildPartialUpdatedPosition(
      position,
      stage,
      activateTrailing,
      formattedSl,
      fillPrice,
      remainingQty,
      netRealized,
      fee,
      newSlOrderId,
    );

    this.db.upsertPosition(updated);
    this.db.insertTrade({
      id: randomUUID(),
      positionId: position.id,
      mode: this.mode,
      symbol: position.symbol,
      side: position.side,
      action: stage === 'TP1' ? 'PARTIAL_TP1' : 'PARTIAL_TP2',
      price: fillPrice,
      quantity: executed,
      notional,
      fee,
      realizedPnl: netRealized,
      reason,
      exchangeOrderId: resOrderId,
      createdAt: now,
    });

    return updated;
  }

  async updateStopLoss(
    position: Position,
    newStopLoss: number,
    newPeakPrice: number,
    filter: SymbolFilter,
    activateTrailing = true,
  ): Promise<Position> {
    const now = Date.now();
    const closeSide = position.side === 'LONG' ? 'SELL' : 'BUY';
    const formattedSl = formatPrice(newStopLoss, filter);

    // Avoid redundant cancel+replace exchange calls when tickSize rounds SL to the existing price
    if (formattedSl === position.stopLoss && position.slOrderId) {
      const updated: Position = {
        ...position,
        peakPrice: newPeakPrice,
        trailingActive: position.trailingActive || activateTrailing,
      };
      this.db.upsertPosition(updated);
      return updated;
    }

    if (position.slOrderId) {
      await this.client.cancelOrder(position.symbol, position.slOrderId);
    }
    const slAttempt = await this.placeStopLossOrderSafe(
      position.symbol,
      closeSide,
      formattedSl,
      `bot_tsl_${position.symbol}_${now}`.slice(0, 32),
    );
    if (slAttempt.positionGone) {
      await this.reconcileStartup();
      const latest = this.db.getPositionById(position.id);
      if (latest) return latest;
    }

    const updated: Position = {
      ...position,
      stopLoss: formattedSl,
      peakPrice: newPeakPrice,
      trailingActive: position.trailingActive || activateTrailing,
      slOrderId: slAttempt.orderId,
    };
    this.db.upsertPosition(updated);
    return updated;
  }

  async closePosition(
    position: Position,
    action: Exclude<TradeAction, 'OPEN' | 'PARTIAL_TP1' | 'PARTIAL_TP2'>,
    execPrice: number,
    riskConfig: RiskConfig,
    reason: string,
  ): Promise<Position> {
    const now = Date.now();
    const closeSide = position.side === 'LONG' ? 'SELL' : 'BUY';

    await this.client.cancelAllOpenOrders(position.symbol);
    let fillPrice = execPrice;
    let qty = position.remainingQuantity;
    let exchangeOrderId: string | null = null;

    try {
      const res = await this.client.placeMarketOrder({
        symbol: position.symbol,
        side: closeSide,
        quantity: position.remainingQuantity,
        reduceOnly: true,
        clientOrderId: `bot_cls_${position.symbol}_${now}`.slice(0, 32),
      });
      if (res.avgPrice > 0) fillPrice = res.avgPrice;
      if (res.executedQty > 0) qty = res.executedQty;
      exchangeOrderId = res.orderId;
    } catch (err) {
      const msg = err instanceof Error ? err.message : '';
      // -2022 ReduceOnly Order is rejected (already closed on exchange by server-side SL/TP)
      if (!msg.includes('-2022')) throw err;
    }

    const reconciled = await this.reconcileExchangeFill({
      position,
      closeSide,
      exchangeOrderId,
      fallbackPrice: fillPrice,
      fallbackQty: qty,
      takerFeePct: riskConfig.takerFeePct,
    });
    fillPrice = reconciled.fillPrice;
    qty = reconciled.qty;
    const notional = reconciled.notional;
    const fee = reconciled.fee;
    const netRealized = reconciled.netRealized;

    this.client.invalidateAccountCaches();

    const closed: Position = {
      ...position,
      status: 'CLOSED',
      markPrice: fillPrice,
      remainingQuantity: 0,
      isolatedMargin: 0,
      unrealizedPnl: 0,
      realizedPnl: position.realizedPnl + netRealized,
      feesPaid: position.feesPaid + fee,
      closeReason: reason,
      closedAt: now,
    };

    this.db.upsertPosition(closed);
    this.db.insertTrade({
      id: randomUUID(),
      positionId: position.id,
      mode: this.mode,
      symbol: position.symbol,
      side: position.side,
      action,
      price: fillPrice,
      quantity: qty,
      notional,
      fee,
      realizedPnl: netRealized,
      reason,
      exchangeOrderId,
      createdAt: now,
    });

    return closed;
  }

  async reconcileStartup(): Promise<void> {
    const exchangeOpen = await this.client.getPositionRisks();
    const exchangeBySymbol = new Map(exchangeOpen.map((p) => [p.symbol, p]));
    const dbOpen = this.db.getOpenPositions(this.mode);

    // Sync real Binance fields for open positions & close positions already closed on Binance
    for (const pos of dbOpen) {
      const ex = exchangeBySymbol.get(pos.symbol);
      if (ex) {
        const absAmt = Math.abs(ex.positionAmt);
        this.db.upsertPosition({
          ...pos,
          entryPrice: ex.entryPrice > 0 ? ex.entryPrice : pos.entryPrice,
          markPrice: ex.markPrice > 0 ? ex.markPrice : pos.markPrice,
          remainingQuantity: absAmt > 0 ? absAmt : pos.remainingQuantity,
          isolatedMargin:
            ex.isolatedMargin > 0 ? ex.isolatedMargin : pos.isolatedMargin,
          liquidationPrice:
            ex.liquidationPrice > 0 ? ex.liquidationPrice : pos.liquidationPrice,
          unrealizedPnl: ex.unRealizedProfit,
          leverage: ex.leverage > 0 ? ex.leverage : pos.leverage,
        });
      } else {
        // Closed on exchange (via manual close or server-side SL/TP); reconcile exact fills
        const fallbackPrice = pos.markPrice > 0 ? pos.markPrice : pos.entryPrice;
        let exitPrice = fallbackPrice;
        let closeFee = 0;
        let closePnl = 0;
        let closeTs = Date.now();
        let anomalyGuarded = false;
        const riskConfig = this.db.getRiskConfig();
        try {
          const userTrades = await this.client.getUserTrades(
            pos.symbol,
            Math.max(0, pos.openedAt - 5000),
            50,
          );
          const recordedOrderIds = new Set(
            this.db
              .getRecentTrades(this.mode, 100)
              .filter((t) => t.positionId === pos.id && t.exchangeOrderId)
              .map((t) => String(t.exchangeOrderId)),
          );
          const closeSide = pos.side === 'LONG' ? 'SELL' : 'BUY';
          const closingFills = userTrades.filter(
            (ut) =>
              ut.side === closeSide &&
              ut.time >= pos.openedAt &&
              !recordedOrderIds.has(String(ut.orderId)),
          );
          if (closingFills.length > 0) {
            const totalQty = closingFills.reduce((s, f) => s + f.qty, 0);
            if (totalQty > 0) {
              exitPrice =
                closingFills.reduce((s, f) => s + f.price * f.qty, 0) / totalQty;
            }
            closeFee = closingFills.reduce((s, f) => s + f.commission, 0);
            closePnl =
              closingFills.reduce((s, f) => s + f.realizedPnl, 0) - closeFee;
            closeTs = closingFills.at(-1)?.time ?? closeTs;

            const guard = this.evaluateTestnetCloseAnomaly(
              pos,
              exitPrice,
              pos.remainingQuantity,
              closeFee,
              closePnl,
              fallbackPrice,
              riskConfig.takerFeePct,
            );
            if (guard.anomalous) {
              anomalyGuarded = true;
              exitPrice = guard.exitPrice;
              closeFee = guard.fee;
              closePnl = guard.closeNetPnl;
              this.offsetTestnetBaseline(guard.rawExchangeNetPnl - guard.closeNetPnl);
            }
          }
        } catch {
          // Fallback to markPrice if userTrades query fails
        }

        const totalRealized =
          closePnl !== 0 ? pos.realizedPnl + closePnl : pos.realizedPnl;
        const closeReason = anomalyGuarded
          ? 'Reconciled closed on exchange (Testnet fill anomaly guarded)'
          : 'Reconciled closed on exchange';
        const tradeReason = anomalyGuarded
          ? 'Reconciled closed on Binance Testnet (anomalous close fill guarded to last mark price)'
          : 'Reconciled closed on Binance exchange';
        this.db.upsertPosition({
          ...pos,
          status: 'CLOSED',
          markPrice: exitPrice,
          remainingQuantity: 0,
          isolatedMargin: 0,
          unrealizedPnl: 0,
          realizedPnl: totalRealized,
          feesPaid: pos.feesPaid + closeFee,
          closeReason,
          closedAt: closeTs,
        });
        this.db.insertTrade({
          id: randomUUID(),
          positionId: pos.id,
          mode: this.mode,
          symbol: pos.symbol,
          side: pos.side,
          action: 'CLOSE_MANUAL',
          price: exitPrice,
          quantity: pos.remainingQuantity,
          notional: exitPrice * pos.remainingQuantity,
          fee: closeFee,
          realizedPnl: closePnl,
          reason: tradeReason,
          exchangeOrderId: null,
          createdAt: closeTs,
        });
        this.client.invalidateAccountCaches?.();
      }
    }

    // Import orphan exchange positions not yet tracked locally
    const dbSymbols = new Set(dbOpen.map((p) => p.symbol));
    for (const ex of exchangeOpen) {
      if (dbSymbols.has(ex.symbol)) continue;
      const side = ex.positionAmt > 0 ? 'LONG' : 'SHORT';
      const qty = Math.abs(ex.positionAmt);
      const fallbackSl =
        side === 'LONG' ? ex.entryPrice * 0.975 : ex.entryPrice * 1.025;
      const fallbackTp1 =
        side === 'LONG' ? ex.entryPrice * 1.025 : ex.entryPrice * 0.975;
      const fallbackTp2 =
        side === 'LONG' ? ex.entryPrice * 1.045 : ex.entryPrice * 0.955;
      const fallbackTp3 =
        side === 'LONG' ? ex.entryPrice * 1.075 : ex.entryPrice * 0.925;

      this.db.upsertPosition({
        id: randomUUID(),
        mode: this.mode,
        symbol: ex.symbol,
        side,
        status: 'OPEN',
        entryPrice: ex.entryPrice,
        markPrice: ex.markPrice,
        quantity: qty,
        remainingQuantity: qty,
        leverage: ex.leverage || 2,
        isolatedMargin: ex.isolatedMargin,
        stopLoss: fallbackSl,
        takeProfit1: fallbackTp1,
        takeProfit2: fallbackTp2,
        takeProfit3: fallbackTp3,
        tp1Hit: false,
        tp2Hit: false,
        trailingActive: false,
        peakPrice: ex.markPrice,
        entryAtr: ex.entryPrice * 0.01,
        liquidationPrice: ex.liquidationPrice,
        unrealizedPnl: ex.unRealizedProfit,
        realizedPnl: 0,
        feesPaid: 0,
        confidence: 70,
        entryReasons: ['Synced from Binance exchange'],
        closeReason: null,
        slOrderId: null,
        tpOrderId: null,
        openedAt: Date.now(),
        closedAt: null,
      });
    }
  }

  private async placeStopLossOrderSafe(
    symbol: string,
    closeSide: 'BUY' | 'SELL',
    stopPrice: number,
    clientOrderId: string,
  ): Promise<{ orderId: string | null; positionGone: boolean }> {
    try {
      const orderId = await this.client.placeConditionalCloseOrder({
        symbol,
        side: closeSide,
        type: 'STOP_MARKET',
        stopPrice,
        clientOrderId,
      });
      return { orderId, positionGone: false };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // -4509 / -2022 means Binance already closed the position right before this tick
      const positionGone = msg.includes('-4509') || msg.includes('-2022');
      if (!positionGone) {
        this.onWarn?.(
          'Broker',
          `Failed to place STOP_MARKET SL on ${symbol} @ ${stopPrice}: ${msg}`,
          { error: msg },
        );
      }
      return { orderId: null, positionGone };
    }
  }

  private async reconcileExchangeFill(params: {
    position: Position;
    closeSide: 'BUY' | 'SELL';
    exchangeOrderId: string | null;
    fallbackPrice: number;
    fallbackQty: number;
    takerFeePct: number;
  }): Promise<{
    fillPrice: number;
    qty: number;
    notional: number;
    fee: number;
    netRealized: number;
  }> {
    let fillPrice = params.fallbackPrice;
    let qty = params.fallbackQty;
    let notional = fillPrice * qty;
    let fee = notional * (params.takerFeePct / 100);
    const gross =
      (params.position.side === 'LONG'
        ? fillPrice - params.position.entryPrice
        : params.position.entryPrice - fillPrice) * qty;
    let netRealized = gross - fee;

    try {
      const userTrades = await this.client.getUserTrades(
        params.position.symbol,
        Math.max(0, params.position.openedAt - 5000),
        50,
      );
      const recordedOrderIds = new Set(
        this.db
          .getRecentTrades(this.mode, 100)
          .filter((t) => t.positionId === params.position.id && t.exchangeOrderId)
          .map((t) => String(t.exchangeOrderId)),
      );
      const matchingFills = params.exchangeOrderId
        ? userTrades.filter(
            (ut) => String(ut.orderId) === String(params.exchangeOrderId),
          )
        : userTrades.filter(
            (ut) =>
              ut.side === params.closeSide &&
              ut.time >= params.position.openedAt &&
              !recordedOrderIds.has(String(ut.orderId)),
          );

      if (matchingFills.length > 0) {
        const totalFillQty = matchingFills.reduce((s, f) => s + f.qty, 0);
        let candidatePrice = fillPrice;
        if (totalFillQty > 0) {
          candidatePrice =
            matchingFills.reduce((s, f) => s + f.price * f.qty, 0) / totalFillQty;
        }
        const candidateFee = matchingFills.reduce((s, f) => s + f.commission, 0);
        const candidateNet =
          matchingFills.reduce((s, f) => s + f.realizedPnl, 0) - candidateFee;
        const guard = this.evaluateTestnetCloseAnomaly(
          params.position,
          candidatePrice,
          totalFillQty > 0 ? totalFillQty : qty,
          candidateFee,
          candidateNet,
          params.fallbackPrice,
          params.takerFeePct,
        );
        if (guard.anomalous) {
          fillPrice = guard.exitPrice;
          fee = guard.fee;
          netRealized = guard.closeNetPnl;
          notional = fillPrice * qty;
          this.offsetTestnetBaseline(guard.rawExchangeNetPnl - guard.closeNetPnl);
        } else {
          fillPrice = candidatePrice;
          if (totalFillQty > 0) {
            qty = totalFillQty;
            notional = fillPrice * qty;
          }
          fee = candidateFee;
          netRealized = candidateNet;
        }
      }
    } catch {
      // Fallback to local market fill estimate when userTrades query fails or rate-limited
    }

    return { fillPrice, qty, notional, fee, netRealized };
  }

  async verifyAndRepairStopLoss(
    position: Position,
    filter: SymbolFilter,
    currentMarkPrice: number,
    exchangeOpenOrderIds?: Set<string>,
  ): Promise<'OK' | 'REPAIRED' | 'SL_ALREADY_BREACHED' | 'FAILED'> {
    const hasTrackedId = Boolean(position.slOrderId);
    const activeOnExchange =
      hasTrackedId &&
      (!exchangeOpenOrderIds || exchangeOpenOrderIds.has(position.slOrderId!));
    if (activeOnExchange) {
      return 'OK';
    }

    const isLong = position.side === 'LONG';
    if (
      currentMarkPrice > 0 &&
      (isLong ? currentMarkPrice <= position.stopLoss : currentMarkPrice >= position.stopLoss)
    ) {
      return 'SL_ALREADY_BREACHED';
    }

    const formattedSl = formatPrice(position.stopLoss, filter);
    const closeSide: 'BUY' | 'SELL' = isLong ? 'SELL' : 'BUY';
    const slAttempt = await this.placeStopLossOrderSafe(
      position.symbol,
      closeSide,
      formattedSl,
      `bot_wdsl_${position.symbol}_${Date.now()}`.slice(0, 32),
    );
    if (slAttempt.positionGone) {
      await this.reconcileStartup();
      return 'OK';
    }
    if (!slAttempt.orderId) {
      return 'FAILED';
    }
    this.db.upsertPosition({
      ...position,
      stopLoss: formattedSl,
      slOrderId: slAttempt.orderId,
    });
    return 'REPAIRED';
  }

  private evaluateTestnetCloseAnomaly(
    position: Position,
    fillPrice: number,
    qty: number,
    rawFee: number,
    rawCloseNetPnl: number,
    refMarkPrice: number,
    takerFeePct: number,
  ):
    | { anomalous: false }
    | {
        anomalous: true;
        exitPrice: number;
        fee: number;
        closeNetPnl: number;
        rawExchangeNetPnl: number;
      } {
    if (this.mode !== 'TESTNET' || refMarkPrice <= 0) {
      return { anomalous: false };
    }
    const priceDivergencePct = Math.abs(fillPrice - refMarkPrice) / refMarkPrice;
    const lossExceedsIsolatedMargin =
      position.isolatedMargin > 0 && rawCloseNetPnl < -(position.isolatedMargin * 1.15);
    const zeroFeePriceJump = rawFee === 0 && priceDivergencePct > 0.15;

    if (!lossExceedsIsolatedMargin && !zeroFeePriceJump) {
      return { anomalous: false };
    }

    const fairFee = refMarkPrice * qty * (takerFeePct / 100);
    const fairGross =
      (position.side === 'LONG'
        ? refMarkPrice - position.entryPrice
        : position.entryPrice - refMarkPrice) * qty;

    return {
      anomalous: true,
      exitPrice: refMarkPrice,
      fee: fairFee,
      closeNetPnl: fairGross - fairFee,
      rawExchangeNetPnl: rawCloseNetPnl,
    };
  }

  private offsetTestnetBaseline(exchangeDeltaUsdt: number): void {
    if (this.mode !== 'TESTNET' || !Number.isFinite(exchangeDeltaUsdt) || exchangeDeltaUsdt === 0) {
      return;
    }
    const baseline = this.db.getExchangeBaselineWallet(this.mode);
    if (baseline !== null) {
      this.db.saveExchangeBaselineWallet(this.mode, baseline + exchangeDeltaUsdt);
    }
  }
}
