import type { AccountSummary, Position } from './types.js';

export interface PerformanceAnalyticsInput {
  allClosed: Position[];
  allOpen: Position[];
  account: AccountSummary;
  initialCapital: number;
  windowMs: number;
  nowMs?: number;
}

export interface PerformanceMetricsSummary {
  roiPct: number;
  netPnl: number;
  realizedSum: number;
  totalCount: number;
  winCount: number;
  winRatePct: number;
  profitFactor: number;
  maxDdPct: number;
  sharpe: number;
}

export interface PerformanceEquityPoint {
  time: number;
  roi: number;
  pnl: number;
}

export interface PerformanceAnalyticsResult {
  filteredClosed: Position[];
  filteredOpen: Position[];
  metrics: PerformanceMetricsSummary;
  equityCurve: PerformanceEquityPoint[];
}

/**
 * Computes consistent real accounting metrics and equity curve points across all
 * time-range filters (7D..365D). Reconciles any exchange funding/commission delta
 * proportionally across closed positions so full-history windows always match live
 * wallet equity without producing artificial end-of-curve drops.
 */
export function computePerformanceAnalytics({
  allClosed,
  allOpen,
  account,
  initialCapital,
  windowMs,
  nowMs = Date.now(),
}: PerformanceAnalyticsInput): PerformanceAnalyticsResult {
  const cutoffMs = nowMs - windowMs;
  const filteredClosed = allClosed.filter((p) => (p.closedAt ?? p.openedAt) >= cutoffMs);
  const filteredOpen = allOpen.filter((p) => p.openedAt >= cutoffMs);

  const allDbRealized =
    allClosed.reduce((s, p) => s + p.realizedPnl, 0) +
    allOpen.reduce((s, p) => s + p.realizedPnl, 0);
  const exchangeRealized = account.walletBalance - initialCapital;
  const reconciliationDelta =
    allClosed.length > 0 ? exchangeRealized - allDbRealized : 0;

  // Allocate exchange wallet-vs-DB delta (e.g. 8h funding fees) proportionally by notional
  const totalNotional = allClosed.reduce(
    (s, p) => s + Math.max(p.quantity * p.entryPrice, 1),
    0,
  );
  const effectiveClosedPnl = new Map<string, number>();
  for (const p of allClosed) {
    const notional = Math.max(p.quantity * p.entryPrice, 1);
    const share =
      totalNotional > 0 ? reconciliationDelta * (notional / totalNotional) : 0;
    effectiveClosedPnl.set(p.id, p.realizedPnl + share);
  }

  const totalCount = filteredClosed.length;
  const wins = filteredClosed.filter((p) => p.realizedPnl > 0);
  const losses = filteredClosed.filter((p) => p.realizedPnl < 0);
  const winCount = wins.length;
  const winRatePct = totalCount > 0 ? (winCount / totalCount) * 100 : 0;

  const grossWin = wins.reduce((s, p) => s + p.realizedPnl, 0);
  const grossLoss = losses.reduce((s, p) => s + Math.abs(p.realizedPnl), 0);
  const profitFactor =
    grossLoss > 0 ? grossWin / grossLoss : grossWin > 0 ? 99.0 : 0;

  const isFullHistoryWindow =
    filteredClosed.length === allClosed.length &&
    filteredOpen.length === allOpen.length;

  const windowClosedRealized = filteredClosed.reduce(
    (s, p) => s + (effectiveClosedPnl.get(p.id) ?? p.realizedPnl),
    0,
  );
  const windowOpenRealized = filteredOpen.reduce((s, p) => s + p.realizedPnl, 0);
  const windowUnrealized = isFullHistoryWindow
    ? account.unrealizedPnl
    : filteredOpen.reduce((s, p) => s + p.unrealizedPnl, 0);

  const realizedSum = isFullHistoryWindow
    ? exchangeRealized
    : windowClosedRealized + windowOpenRealized;

  const netPnl = isFullHistoryWindow
    ? account.totalEquity - initialCapital
    : realizedSum + windowUnrealized;

  const roiPct = initialCapital > 0 ? (netPnl / initialCapital) * 100 : 0;

  // Build chronological reconciled equity curve + Sharpe + Max Drawdown
  const chrono = [...filteredClosed].sort(
    (a, b) => (a.closedAt ?? a.openedAt) - (b.closedAt ?? a.openedAt),
  );
  const nowSec = Math.floor(nowMs / 1000);
  const firstTsMs =
    chrono[0]?.openedAt ?? nowMs - Math.min(windowMs, 3_600_000);
  let startSec = Math.floor(firstTsMs / 1000) - 60;
  if (startSec >= nowSec) startSec = nowSec - 60;

  const equityCurve: PerformanceEquityPoint[] = [{ time: startSec, roi: 0, pnl: 0 }];
  let cumulativePnl = 0;
  let eq = initialCapital;
  let peak = eq;
  let maxDdPct = 0;
  const returns: number[] = [];
  let lastTime = startSec;

  for (const p of chrono) {
    const pnl = effectiveClosedPnl.get(p.id) ?? p.realizedPnl;
    const prevEq = eq;
    cumulativePnl += pnl;
    eq += pnl;
    if (prevEq > 0) returns.push(pnl / prevEq);
    if (eq > peak) peak = eq;
    const ddPct = peak > 0 ? ((peak - eq) / peak) * 100 : 0;
    if (ddPct > maxDdPct) maxDdPct = ddPct;

    let tSec = Math.floor((p.closedAt ?? p.openedAt) / 1000);
    if (tSec <= lastTime) tSec = lastTime + 1;
    lastTime = tSec;
    const roi = initialCapital > 0 ? (cumulativePnl / initialCapital) * 100 : 0;
    equityCurve.push({
      time: tSec,
      roi: Number(roi.toFixed(3)),
      pnl: Number(cumulativePnl.toFixed(3)),
    });
  }

  // Factor live equity into MDD if open positions change live equity below peak
  const liveEq = initialCapital + netPnl;
  if (liveEq > peak) peak = liveEq;
  const liveDd = peak > 0 ? ((peak - liveEq) / peak) * 100 : 0;
  if (liveDd > maxDdPct) maxDdPct = liveDd;

  const finalTime = nowSec <= lastTime ? lastTime + 1 : nowSec;
  equityCurve.push({
    time: finalTime,
    roi: Number(roiPct.toFixed(3)),
    pnl: Number(netPnl.toFixed(3)),
  });

  let sharpe = 0;
  if (returns.length >= 2) {
    const mean = returns.reduce((s, r) => s + r, 0) / returns.length;
    const variance =
      returns.reduce((s, r) => s + (r - mean) ** 2, 0) / (returns.length - 1);
    const std = Math.sqrt(variance);
    if (std > 0) {
      sharpe = (mean / std) * Math.sqrt(returns.length);
    }
  }

  return {
    filteredClosed,
    filteredOpen,
    metrics: {
      roiPct,
      netPnl,
      realizedSum,
      totalCount,
      winCount,
      winRatePct,
      profitFactor,
      maxDdPct,
      sharpe,
    },
    equityCurve,
  };
}
