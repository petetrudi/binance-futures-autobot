import { useCallback, useEffect, useState, type CSSProperties, type FormEvent } from 'react';
import {
  ExternalLink,
  Globe,
  Pause,
  Play,
  RefreshCw,
  RotateCcw,
  Save,
  Search,
  ShieldCheck,
  SlidersHorizontal,
  Star,
  X,
} from 'lucide-react';
import type {
  PolymarketConfig,
  PolymarketMarket,
  PolymarketSnapshot,
  PolymarketStrategyType,
} from '@bot/shared';
import { api } from '../lib/api.js';
import { fmtCompactUsd, fmtLocalDateTime, fmtPct, fmtTimeAgo, fmtUsdt } from '../lib/format.js';

type MarketFilter =
  | 'ALL'
  | 'CRYPTO'
  | 'POLITICS'
  | 'TECH'
  | 'ECONOMY'
  | 'WATCHLIST'
  | 'ARBITRAGE'
  | 'ACTIONABLE';

const MARKET_TABLE_VARS = {
  '--label-2': '"Sector / Strategy"',
  '--label-3': '"Spot / Momentum"',
  '--label-4': '"Market YES / NO"',
  '--label-5': '"Model Fair"',
  '--label-6': '"Edge"',
  '--label-7': '"Liq / 24h Vol"',
  '--label-8': '"Decision & Trade"',
} as CSSProperties;

const POS_TABLE_VARS = {
  '--label-2': '"Outcome"',
  '--label-3': '"Entry / Mark"',
  '--label-4': '"Shares / Cost"',
  '--label-5': '"TP / SL"',
  '--label-6': '"uPnL"',
  '--label-7': '"Action"',
} as CSSProperties;

const TRADE_TABLE_VARS = {
  '--label-2': '"Action"',
  '--label-3': '"Outcome"',
  '--label-4': '"Price"',
  '--label-5': '"Notional"',
  '--label-6': '"Realized PnL"',
  '--label-7': '"Time"',
} as CSSProperties;

const STRATEGY_LABEL: Record<PolymarketStrategyType, string> = {
  CRYPTO_PRICE_MODEL: 'Crypto Model',
  EVENT_VOLATILITY: 'Event Volatility',
  ARBITRAGE_PAIR: 'Arbitrage Pair',
  MANUAL: 'Manual Paper',
  MARKET_WATCH: 'Watchlist',
};

export function PolymarketTab() {
  const [snapshot, setSnapshot] = useState<PolymarketSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<MarketFilter>('ALL');
  const [showConfig, setShowConfig] = useState(false);
  const [draftConfig, setDraftConfig] = useState<PolymarketConfig | null>(null);

  const [searchQuery, setSearchQuery] = useState('');
  const [searchResults, setSearchResults] = useState<PolymarketMarket[]>([]);
  const [searching, setSearching] = useState(false);

  const loadSnapshot = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    try {
      const data = await api.getPolymarketSnapshot();
      setSnapshot(data);
      setDraftConfig((prev) => prev ?? data.config);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal memuat data Polymarket');
    } finally {
      if (!silent) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadSnapshot(false);
    const timer = window.setInterval(() => {
      void loadSnapshot(true);
    }, 15_000);
    return () => window.clearInterval(timer);
  }, [loadSnapshot]);

  const runAction = async (key: string, fn: () => Promise<PolymarketSnapshot>) => {
    setBusy(key);
    try {
      const next = await fn();
      setSnapshot(next);
      setDraftConfig(next.config);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Aksi Polymarket gagal');
    } finally {
      setBusy(null);
    }
  };

  const handleSearch = async (e: FormEvent) => {
    e.preventDefault();
    const q = searchQuery.trim();
    if (!q) {
      setSearchResults([]);
      return;
    }
    setSearching(true);
    try {
      const res = await api.searchPolymarket(q);
      setSearchResults(res.markets);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Pencarian Polymarket gagal');
    } finally {
      setSearching(false);
    }
  };

  if (loading && !snapshot) {
    return (
      <div className="flex min-h-[260px] items-center justify-center rounded-xl border border-slate-800/90 bg-[#0E1420] text-xs text-slate-400">
        Memuat modul Polymarket & data Gamma/CLOB live...
      </div>
    );
  }

  if (!snapshot) {
    return (
      <div className="rounded-xl border border-rose-500/40 bg-rose-950/40 p-4 text-xs text-rose-200">
        {error ?? 'Polymarket engine belum tersedia.'}
      </div>
    );
  }

  const {
    account,
    config,
    markets,
    positions,
    closedPositions,
    trades,
    logs,
    watchlist,
    strategyStats,
    geoStatus,
  } = snapshot;
  const watchedIds = new Set((watchlist ?? []).map((w) => w.marketId));

  const filteredMarkets: PolymarketMarket[] = markets.filter((m) => {
    if (filter === 'CRYPTO') return m.category === 'CRYPTO' || m.strategyType === 'CRYPTO_PRICE_MODEL';
    if (filter === 'POLITICS') return m.category === 'POLITICS';
    if (filter === 'TECH') return m.category === 'TECH';
    if (filter === 'ECONOMY') return m.category === 'ECONOMY';
    if (filter === 'WATCHLIST') return Boolean(m.watched) || watchedIds.has(m.marketId);
    if (filter === 'ARBITRAGE') return m.strategyType === 'ARBITRAGE_PAIR';
    if (filter === 'ACTIONABLE') return m.recommendedSide !== 'HOLD';
    return true;
  });

  const toggleWatch = (m: PolymarketMarket) => {
    const isWatched = Boolean(m.watched) || watchedIds.has(m.marketId);
    if (isWatched) {
      void runAction(`unwatch-${m.marketId}`, () => api.removePolymarketWatch(m.marketId));
    } else {
      void runAction(`watch-${m.marketId}`, () =>
        api.addPolymarketWatch(m.marketId, m.slug, m.question),
      );
    }
  };

  return (
    <div className="space-y-4">
      {/* Control Header */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-800/90 bg-[#0E1420] p-4">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <Globe className="h-4 w-4 text-indigo-400" />
            <h2 className="text-sm font-bold text-slate-100">
              Polymarket Prediction Bot (Isolated)
            </h2>
            <span className="rounded-md border border-indigo-500/40 bg-indigo-500/15 px-2 py-0.5 text-[10px] font-bold text-indigo-300">
              PAPER SIMULATION · LIVE DATA
            </span>
            <span
              className={`rounded-md border px-2 py-0.5 text-[10px] font-bold ${
                snapshot.running
                  ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
                  : 'border-amber-500/40 bg-amber-500/15 text-amber-300'
              }`}
            >
              {snapshot.running ? 'RUNNING' : 'PAUSED'}
            </span>
            {geoStatus && (
              <span
                className={`rounded-md border px-2 py-0.5 text-[10px] font-bold ${
                  geoStatus.error
                    ? 'border-slate-600 bg-slate-800 text-slate-300'
                    : geoStatus.blocked
                      ? 'border-rose-500/40 bg-rose-500/15 text-rose-300'
                      : 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
                }`}
              >
                {geoStatus.error
                  ? `Geo Err: ${geoStatus.error}`
                  : geoStatus.blocked
                    ? `VPS Geo-Blocked (${geoStatus.country ?? 'XX'})`
                    : `VPS Ready (${[geoStatus.country, geoStatus.region].filter(Boolean).join('/') || 'OK'})`}
              </span>
            )}
          </div>
          <p className="mt-0.5 text-xs text-slate-400">
            Menyilangkan Gamma + CLOB live (Crypto, Politik, Tech/AI, Economy) dengan spot Binance untuk Crypto Model, Event Orderflow/Fade, dan Arbitrage (YES+NO &lt; $1). Scan: {fmtTimeAgo(snapshot.lastScanAt)}.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {snapshot.running ? (
            <button
              type="button"
              onClick={() => void runAction('pause', api.pausePolymarket)}
              disabled={busy !== null}
              className="inline-flex items-center gap-1.5 rounded-lg border border-amber-500/40 bg-amber-500/15 px-3 py-1.5 text-xs font-semibold text-amber-300 hover:bg-amber-500/25 disabled:opacity-50"
            >
              <Pause className="h-3.5 w-3.5" />
              Pause
            </button>
          ) : (
            <button
              type="button"
              onClick={() => void runAction('start', api.startPolymarket)}
              disabled={busy !== null}
              className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-500/40 bg-emerald-500/15 px-3 py-1.5 text-xs font-semibold text-emerald-300 hover:bg-emerald-500/25 disabled:opacity-50"
            >
              <Play className="h-3.5 w-3.5" />
              Start
            </button>
          )}

          <button
            type="button"
            onClick={() => void runAction('scan', api.scanPolymarket)}
            disabled={busy !== null || snapshot.scanning}
            className="inline-flex items-center gap-1.5 rounded-lg border border-cyan-500/40 bg-cyan-500/15 px-3 py-1.5 text-xs font-semibold text-cyan-300 hover:bg-cyan-500/25 disabled:opacity-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${snapshot.scanning ? 'animate-spin' : ''}`} />
            Scan Now
          </button>

          <button
            type="button"
            onClick={() => void runAction('geo', api.checkPolymarketGeo)}
            disabled={busy !== null}
            className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-1.5 text-xs font-semibold text-emerald-300 hover:bg-emerald-500/20 disabled:opacity-50"
          >
            <ShieldCheck className="h-3.5 w-3.5" />
            Cek Geo VPS
          </button>

          <button
            type="button"
            onClick={() => setShowConfig((v) => !v)}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800/70 px-3 py-1.5 text-xs font-semibold text-slate-200 hover:bg-slate-700/70"
          >
            <SlidersHorizontal className="h-3.5 w-3.5" />
            Setting
          </button>

          <button
            type="button"
            onClick={() => void runAction('reset', () => api.resetPolymarketPaper(500))}
            disabled={busy !== null}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-900 px-3 py-1.5 text-xs font-semibold text-slate-300 hover:border-rose-500/40 hover:text-rose-300 disabled:opacity-50"
          >
            <RotateCcw className="h-3.5 w-3.5" />
            Reset $500
          </button>
        </div>
      </div>

      {(error || snapshot.lastError) && (
        <div className="flex items-center justify-between rounded-xl border border-rose-500/40 bg-rose-950/50 px-4 py-2 text-xs text-rose-200">
          <span>{error || snapshot.lastError}</span>
          <button type="button" onClick={() => setError(null)} className="rounded p-0.5 hover:bg-rose-800/50">
            <X className="h-4 w-4" />
          </button>
        </div>
      )}

      {/* KPI Summary Cards */}
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <div className="rounded-xl border border-slate-800/90 bg-[#0E1420] p-4">
          <div className="text-[11px] font-medium text-slate-400">Polymarket Paper Equity</div>
          <div className="font-mono-num mt-1 text-xl font-bold text-slate-100">
            {fmtUsdt(account.totalEquity)}
          </div>
          <div
            className={`font-mono-num mt-0.5 text-xs font-semibold ${
              account.roiPct >= 0 ? 'text-emerald-400' : 'text-rose-400'
            }`}
          >
            ROI {fmtPct(account.roiPct)} (Cap {fmtUsdt(account.initialBalance)})
          </div>
        </div>

        <div className="rounded-xl border border-slate-800/90 bg-[#0E1420] p-4">
          <div className="text-[11px] font-medium text-slate-400">Cash vs Open Shares</div>
          <div className="font-mono-num mt-1 text-xl font-bold text-cyan-300">
            {fmtUsdt(account.cashBalance)}
          </div>
          <div className="font-mono-num mt-0.5 text-xs text-slate-400">
            Invested Value: {fmtUsdt(account.positionsValue)}
          </div>
        </div>

        <div className="rounded-xl border border-slate-800/90 bg-[#0E1420] p-4">
          <div className="text-[11px] font-medium text-slate-400">Realized / Unrealized PnL</div>
          <div
            className={`font-mono-num mt-1 text-xl font-bold ${
              account.realizedPnl >= 0 ? 'text-emerald-400' : 'text-rose-400'
            }`}
          >
            {fmtUsdt(account.realizedPnl, true)}
          </div>
          <div
            className={`font-mono-num mt-0.5 text-xs ${
              account.unrealizedPnl >= 0 ? 'text-emerald-400' : 'text-rose-400'
            }`}
          >
            Floating: {fmtUsdt(account.unrealizedPnl, true)}
          </div>
        </div>

        <div className="rounded-xl border border-slate-800/90 bg-[#0E1420] p-4">
          <div className="text-[11px] font-medium text-slate-400">Win Rate & Open Slots</div>
          <div className="font-mono-num mt-1 text-xl font-bold text-slate-100">
            {account.winRatePct.toFixed(1)}%
          </div>
          <div className="font-mono-num mt-0.5 text-xs text-slate-400">
            {account.winCount}W / {account.lossCount}L ({account.totalTrades} closed) ·{' '}
            {account.openPositionsCount}/{config.maxConcurrentPositions} Open
          </div>
        </div>
      </div>

      {/* Per-Strategy Performance Breakdown */}
      {strategyStats && strategyStats.length > 0 && (
        <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
          {strategyStats.map((st) => (
            <div
              key={st.strategyType}
              className="rounded-xl border border-slate-800/80 bg-[#0A0F1A] px-3.5 py-2.5"
            >
              <div className="flex items-center justify-between text-[11px]">
                <span className="font-semibold text-slate-300">
                  {STRATEGY_LABEL[st.strategyType]}
                </span>
                <span className="font-mono-num text-slate-400">
                  {st.winCount}W/{st.lossCount}L
                </span>
              </div>
              <div className="mt-1 flex items-baseline justify-between font-mono-num">
                <span className="text-sm font-bold text-slate-100">
                  {st.totalTrades > 0 ? `${st.winRatePct.toFixed(0)}% WR` : '—'}
                </span>
                <span
                  className={`text-xs font-semibold ${
                    st.realizedPnl >= 0 ? 'text-emerald-400' : 'text-rose-400'
                  }`}
                >
                  {fmtUsdt(st.realizedPnl, true)}
                </span>
              </div>
            </div>
          ))}
        </div>
      )}

      {/* Live Global Search & Watchlist */}
      <div className="rounded-xl border border-slate-800/90 bg-[#0E1420] p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="text-xs font-bold uppercase tracking-wider text-slate-200">
              Live Global Search & Custom Watchlist ({watchlist?.length ?? 0})
            </h3>
            <p className="text-[11px] text-slate-400">
              Cari pasar spesifik (mis. Jensen Huang, Nvidia, Trump, Fed) untuk dimasukkan ke pantauan otomatis atau uji Paper Buy YES/NO.
            </p>
          </div>
          <form onSubmit={(e) => void handleSearch(e)} className="flex items-center gap-2">
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Cari isu: Nvidia, Trump, Fed..."
              className="w-56 rounded-lg border border-slate-700 bg-[#0A0F1A] px-3 py-1.5 text-xs text-slate-100 placeholder:text-slate-500 focus:border-cyan-500 focus:outline-none sm:w-72"
            />
            <button
              type="submit"
              disabled={searching}
              className="inline-flex items-center gap-1.5 rounded-lg border border-cyan-500/40 bg-cyan-500/15 px-3 py-1.5 text-xs font-semibold text-cyan-300 hover:bg-cyan-500/25 disabled:opacity-50"
            >
              <Search className="h-3.5 w-3.5" />
              {searching ? 'Mencari...' : 'Cari'}
            </button>
          </form>
        </div>

        {watchlist && watchlist.length > 0 && (
          <div className="mt-3 flex flex-wrap gap-1.5">
            {watchlist.map((w) => (
              <span
                key={w.marketId}
                className="inline-flex items-center gap-1.5 rounded-full border border-amber-500/40 bg-amber-500/10 px-2.5 py-0.5 text-[11px] text-amber-200"
              >
                <Star className="h-3 w-3 fill-amber-400 text-amber-400" />
                <span className="max-w-[220px] truncate" title={w.question}>
                  {w.question}
                </span>
                <button
                  type="button"
                  onClick={() =>
                    void runAction(`rm-watch-${w.marketId}`, () =>
                      api.removePolymarketWatch(w.marketId),
                    )
                  }
                  className="rounded-full p-0.5 hover:bg-amber-500/20"
                  title="Hapus dari Watchlist"
                >
                  <X className="h-3 w-3" />
                </button>
              </span>
            ))}
          </div>
        )}

        {searchResults.length > 0 && (
          <div className="mt-3 space-y-2 border-t border-slate-800/80 pt-3">
            <div className="flex items-center justify-between text-[11px] text-slate-400">
              <span>Hasil pencarian live ({searchResults.length} pasar aktif)</span>
              <button
                type="button"
                onClick={() => setSearchResults([])}
                className="text-slate-400 hover:text-slate-200"
              >
                Tutup hasil
              </button>
            </div>
            <div className="grid grid-cols-1 gap-2 md:grid-cols-2">
              {searchResults.slice(0, 8).map((m) => {
                const isWatched = Boolean(m.watched) || watchedIds.has(m.marketId);
                return (
                  <div
                    key={`srch-${m.marketId}`}
                    className="flex flex-col justify-between gap-2 rounded-lg border border-slate-800 bg-[#0A0F1A] p-3 text-xs"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div>
                        <span className="mr-1.5 rounded bg-slate-800 px-1.5 py-0.5 text-[10px] font-semibold text-indigo-300">
                          {m.category}
                        </span>
                        <a
                          href={`https://polymarket.com/event/${m.slug}`}
                          target="_blank"
                          rel="noreferrer"
                          className="font-medium text-slate-100 hover:text-cyan-300"
                        >
                          {m.question}
                        </a>
                      </div>
                      <button
                        type="button"
                        onClick={() => toggleWatch(m)}
                        disabled={busy !== null}
                        className={`shrink-0 rounded border px-2 py-0.5 text-[10px] font-semibold ${
                          isWatched
                            ? 'border-amber-500/50 bg-amber-500/20 text-amber-300'
                            : 'border-slate-700 bg-slate-800 text-slate-300 hover:border-amber-500/40'
                        }`}
                      >
                        {isWatched ? '★ Watched' : '☆ Watch'}
                      </button>
                    </div>
                    <div className="flex flex-wrap items-center justify-between gap-2 font-mono-num text-[11px]">
                      <div className="text-slate-300">
                        YES {(m.yesPrice * 100).toFixed(1)}¢ · NO {(m.noPrice * 100).toFixed(1)}¢ · Liq{' '}
                        {fmtCompactUsd(m.liquidity)}
                        {m.priceChange1hPct !== undefined && (
                          <span className="ml-1.5 text-cyan-300">
                            (1h {m.priceChange1hPct >= 0 ? '+' : ''}
                            {m.priceChange1hPct.toFixed(1)}pp)
                          </span>
                        )}
                      </div>
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() =>
                            void runAction(`manual-yes-${m.marketId}`, () =>
                              api.manualOpenPolymarketPosition(m.marketId, 'YES'),
                            )
                          }
                          disabled={busy !== null}
                          className="rounded border border-emerald-500/40 bg-emerald-500/15 px-2 py-0.5 text-[10px] font-bold text-emerald-300 hover:bg-emerald-500/25 disabled:opacity-50"
                        >
                          Paper YES
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            void runAction(`manual-no-${m.marketId}`, () =>
                              api.manualOpenPolymarketPosition(m.marketId, 'NO'),
                            )
                          }
                          disabled={busy !== null}
                          className="rounded border border-rose-500/40 bg-rose-500/15 px-2 py-0.5 text-[10px] font-bold text-rose-300 hover:bg-rose-500/25 disabled:opacity-50"
                        >
                          Paper NO
                        </button>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </div>

      {/* Collapsible Settings Drawer */}
      {showConfig && draftConfig && (
        <div className="rounded-xl border border-slate-800/90 bg-[#0E1420] p-4">
          <div className="mb-3 flex items-center justify-between">
            <h3 className="text-xs font-bold uppercase tracking-wider text-slate-300">
              Polymarket Strategy & Risk Parameters (Isolated)
            </h3>
            <label className="flex items-center gap-2 text-xs text-slate-300">
              <input
                type="checkbox"
                checked={draftConfig.autoTradeEnabled}
                onChange={(e) =>
                  setDraftConfig({ ...draftConfig, autoTradeEnabled: e.target.checked })
                }
                className="rounded border-slate-700 bg-slate-900"
              />
              Auto-Open PAPER Orders
            </label>
          </div>
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4 lg:grid-cols-7">
            <label className="flex flex-col text-[11px] text-slate-400">
              Min Edge (%)
              <input
                type="number"
                step="0.5"
                value={draftConfig.minEdgePct}
                onChange={(e) =>
                  setDraftConfig({ ...draftConfig, minEdgePct: Number(e.target.value) })
                }
                className="font-mono-num mt-1 rounded border border-slate-700 bg-[#0A0F1A] px-2 py-1 text-xs text-slate-100"
              />
            </label>
            <label className="flex flex-col text-[11px] text-slate-400">
              Alloc / Trade (%)
              <input
                type="number"
                step="0.5"
                value={draftConfig.maxAllocationPerTradePct}
                onChange={(e) =>
                  setDraftConfig({
                    ...draftConfig,
                    maxAllocationPerTradePct: Number(e.target.value),
                  })
                }
                className="font-mono-num mt-1 rounded border border-slate-700 bg-[#0A0F1A] px-2 py-1 text-xs text-slate-100"
              />
            </label>
            <label className="flex flex-col text-[11px] text-slate-400">
              Max Positions
              <input
                type="number"
                value={draftConfig.maxConcurrentPositions}
                onChange={(e) =>
                  setDraftConfig({
                    ...draftConfig,
                    maxConcurrentPositions: Number(e.target.value),
                  })
                }
                className="font-mono-num mt-1 rounded border border-slate-700 bg-[#0A0F1A] px-2 py-1 text-xs text-slate-100"
              />
            </label>
            <label className="flex flex-col text-[11px] text-slate-400">
              Min Liquidity ($)
              <input
                type="number"
                step="1000"
                value={draftConfig.minLiquidityUsdt}
                onChange={(e) =>
                  setDraftConfig({
                    ...draftConfig,
                    minLiquidityUsdt: Number(e.target.value),
                  })
                }
                className="font-mono-num mt-1 rounded border border-slate-700 bg-[#0A0F1A] px-2 py-1 text-xs text-slate-100"
              />
            </label>
            <label className="flex flex-col text-[11px] text-slate-400">
              Take Profit (%)
              <input
                type="number"
                value={draftConfig.takeProfitPct}
                onChange={(e) =>
                  setDraftConfig({ ...draftConfig, takeProfitPct: Number(e.target.value) })
                }
                className="font-mono-num mt-1 rounded border border-slate-700 bg-[#0A0F1A] px-2 py-1 text-xs text-slate-100"
              />
            </label>
            <label className="flex flex-col text-[11px] text-slate-400">
              Stop Loss (%)
              <input
                type="number"
                value={draftConfig.stopLossPct}
                onChange={(e) =>
                  setDraftConfig({ ...draftConfig, stopLossPct: Number(e.target.value) })
                }
                className="font-mono-num mt-1 rounded border border-slate-700 bg-[#0A0F1A] px-2 py-1 text-xs text-slate-100"
              />
            </label>
            <div className="flex items-end">
              <button
                type="button"
                onClick={() =>
                  void runAction('save-cfg', () => api.updatePolymarketConfig(draftConfig))
                }
                disabled={busy !== null}
                className="inline-flex w-full items-center justify-center gap-1.5 rounded-lg bg-cyan-500 px-3 py-1.5 text-xs font-bold text-slate-950 hover:bg-cyan-400 disabled:opacity-50"
              >
                <Save className="h-3.5 w-3.5" />
                Save
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Open Paper Positions Table */}
      <div className="rounded-xl border border-slate-800/90 bg-[#0E1420] p-4">
        <div className="mb-3 flex items-center justify-between">
          <h3 id="pm-open-caption" className="text-xs font-bold uppercase tracking-wider text-slate-200">
            Open Paper Positions ({positions.length})
          </h3>
        </div>
        {positions.length === 0 ? (
          <p className="text-xs text-slate-500">
            Belum ada posisi Polymarket terbuka. Klik Scan Now atau uji Paper YES/NO dari hasil pencarian.
          </p>
        ) : (
          <div
            tabIndex={0}
            role="region"
            aria-labelledby="pm-open-caption"
            className="pm-table-wrapper"
            style={POS_TABLE_VARS}
          >
            <table className="text-left text-xs">
              <thead>
                <tr className="border-b border-slate-800 text-[11px] text-slate-400">
                  <th className="py-2 pr-3">Market</th>
                  <th className="py-2 pr-3">Outcome</th>
                  <th className="py-2 pr-3">Entry / Mark</th>
                  <th className="py-2 pr-3">Shares / Cost</th>
                  <th className="py-2 pr-3">TP / SL</th>
                  <th className="py-2 pr-3">uPnL</th>
                  <th className="py-2">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70">
                {positions.map((pos) => (
                  <tr key={pos.id}>
                    <th className="py-2.5 pr-3 font-medium text-slate-200">
                      <div className="max-w-[260px] truncate" title={pos.question}>
                        {pos.question}
                      </div>
                      <div className="text-[10px] text-slate-500">
                        {STRATEGY_LABEL[pos.strategyType]} · edge +{pos.edgeAtEntryPct.toFixed(1)}%
                      </div>
                    </th>
                    <td className="py-2.5 pr-3">
                      <span
                        className={`rounded px-2 py-0.5 text-[10px] font-bold ${
                          pos.outcome === 'YES'
                            ? 'bg-emerald-500/20 text-emerald-300'
                            : pos.outcome === 'NO'
                              ? 'bg-rose-500/20 text-rose-300'
                              : 'bg-cyan-500/20 text-cyan-300'
                        }`}
                      >
                        {pos.outcome}
                      </span>
                    </td>
                    <td className="font-mono-num py-2.5 pr-3 text-slate-200">
                      ${pos.entryPrice.toFixed(3)} → ${pos.markPrice.toFixed(3)}
                    </td>
                    <td className="font-mono-num py-2.5 pr-3 text-slate-300">
                      {pos.shares.toFixed(1)} sh ({fmtUsdt(pos.costUsdt)})
                    </td>
                    <td className="font-mono-num py-2.5 pr-3 text-slate-400">
                      ${pos.takeProfitPrice.toFixed(3)} /{' '}
                      {pos.stopLossPrice > 0 ? `$${pos.stopLossPrice.toFixed(3)}` : 'None'}
                    </td>
                    <td
                      className={`font-mono-num py-2.5 pr-3 font-bold ${
                        pos.unrealizedPnl >= 0 ? 'text-emerald-400' : 'text-rose-400'
                      }`}
                    >
                      {fmtUsdt(pos.unrealizedPnl, true)}
                    </td>
                    <td className="py-2.5">
                      <button
                        type="button"
                        onClick={() =>
                          void runAction(`close-${pos.id}`, () => api.closePolymarketPosition(pos.id))
                        }
                        disabled={busy !== null}
                        className="rounded border border-slate-700 bg-slate-800 px-2 py-1 text-[11px] text-slate-200 hover:border-rose-500/50 hover:text-rose-300 disabled:opacity-50"
                      >
                        Close
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Live Polymarket Opportunity Scanner Table */}
      <div className="rounded-xl border border-slate-800/90 bg-[#0E1420] p-4">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <h3 id="pm-markets-caption" className="text-xs font-bold uppercase tracking-wider text-slate-200">
            Live Polymarket Scanner & Edge Analyzer ({filteredMarkets.length} Markets)
          </h3>
          <div className="flex flex-wrap gap-1.5">
            {(
              [
                ['ALL', 'Semua'],
                ['CRYPTO', 'Crypto'],
                ['POLITICS', 'Politik'],
                ['TECH', 'Tech/AI'],
                ['ECONOMY', 'Economy'],
                ['WATCHLIST', 'Watchlist'],
                ['ARBITRAGE', 'Arbitrage'],
                ['ACTIONABLE', 'Sinyal Valid'],
              ] as Array<[MarketFilter, string]>
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                onClick={() => setFilter(key)}
                className={`rounded-md px-2.5 py-1 text-[11px] font-semibold transition ${
                  filter === key
                    ? 'bg-indigo-500/25 text-indigo-300 ring-1 ring-indigo-500/50'
                    : 'bg-slate-900 text-slate-400 hover:text-slate-200'
                }`}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        <div
          tabIndex={0}
          role="region"
          aria-labelledby="pm-markets-caption"
          className="pm-table-wrapper"
          style={MARKET_TABLE_VARS}
        >
          <table className="text-left text-xs">
            <thead>
              <tr className="border-b border-slate-800 text-[11px] text-slate-400">
                <th className="py-2 pr-3">Market</th>
                <th className="py-2 pr-3">Sector / Strategy</th>
                <th className="py-2 pr-3">Spot / Momentum</th>
                <th className="py-2 pr-3">Market YES / NO</th>
                <th className="py-2 pr-3">Model Fair</th>
                <th className="py-2 pr-3">Edge</th>
                <th className="py-2 pr-3">Liq / 24h Vol</th>
                <th className="py-2">Decision & Trade</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/70">
              {filteredMarkets.slice(0, 60).map((m) => {
                const isWatched = Boolean(m.watched) || watchedIds.has(m.marketId);
                return (
                  <tr key={m.marketId} className="hover:bg-slate-800/30">
                    <th className="py-2.5 pr-3">
                      <div className="flex max-w-[260px] items-start gap-1.5">
                        <a
                          href={`https://polymarket.com/event/${m.slug}`}
                          target="_blank"
                          rel="noreferrer"
                          className="line-clamp-2 font-medium text-slate-100 hover:text-cyan-300"
                          title={m.question}
                        >
                          {m.question}
                        </a>
                        <ExternalLink className="mt-0.5 h-3 w-3 shrink-0 text-slate-500" />
                      </div>
                    </th>
                    <td className="py-2.5 pr-3">
                      <div className="flex flex-col gap-1">
                        <span className="w-fit rounded bg-indigo-500/15 px-1.5 py-0.5 text-[10px] font-bold text-indigo-300">
                          {m.category}
                        </span>
                        <span className="w-fit rounded bg-slate-800 px-1.5 py-0.5 text-[10px] font-semibold text-slate-300">
                          {STRATEGY_LABEL[m.strategyType]}
                        </span>
                      </div>
                    </td>
                    <td className="font-mono-num py-2.5 pr-3 text-slate-300">
                      {m.cryptoSymbol && m.spotPrice ? (
                        <div>
                          <div className="text-cyan-300">
                            {m.cryptoSymbol}: {fmtUsdt(m.spotPrice)}
                          </div>
                          <div className="text-[10px] text-slate-400">
                            {m.direction} {fmtUsdt(m.strikePrice ?? 0)}
                          </div>
                        </div>
                      ) : m.range24hPct !== undefined ? (
                        <div>
                          <div className="text-amber-300">
                            1h {m.priceChange1hPct && m.priceChange1hPct >= 0 ? '+' : ''}
                            {(m.priceChange1hPct ?? 0).toFixed(1)}pp
                          </div>
                          <div className="text-[10px] text-slate-400">
                            Rng {m.range24hPct.toFixed(1)}pp · Imb {(m.bidAskImbalance ?? 1).toFixed(2)}x
                          </div>
                        </div>
                      ) : (
                        <span className="text-slate-500">—</span>
                      )}
                    </td>
                    <td className="font-mono-num py-2.5 pr-3 text-slate-200">
                      {(m.yesPrice * 100).toFixed(1)}¢ / {(m.noPrice * 100).toFixed(1)}¢
                    </td>
                    <td className="font-mono-num py-2.5 pr-3 text-slate-200">
                      {m.fairYesProb !== undefined ? `${(m.fairYesProb * 100).toFixed(1)}%` : '—'}
                    </td>
                    <td
                      className={`font-mono-num py-2.5 pr-3 font-bold ${
                        m.edgePct >= config.minEdgePct
                          ? 'text-emerald-400'
                          : m.edgePct > 0
                            ? 'text-slate-300'
                            : 'text-slate-500'
                      }`}
                    >
                      {m.edgePct !== 0 ? fmtPct(m.edgePct) : '0.00%'}
                    </td>
                    <td className="font-mono-num py-2.5 pr-3 text-slate-300">
                      <div>{fmtCompactUsd(m.liquidity)}</div>
                      <div className="text-[10px] text-slate-500">{fmtCompactUsd(m.volume24hr)}</div>
                    </td>
                    <td className="py-2.5 text-[11px]">
                      <div className="flex flex-wrap items-center gap-1">
                        <span
                          className={`inline-block rounded px-2 py-0.5 text-[10px] font-bold ${
                            m.recommendedSide === 'YES'
                              ? 'bg-emerald-500/20 text-emerald-300'
                              : m.recommendedSide === 'NO'
                                ? 'bg-rose-500/20 text-rose-300'
                                : m.recommendedSide === 'BOTH'
                                  ? 'bg-cyan-500/20 text-cyan-300'
                                  : 'bg-slate-800 text-slate-400'
                          }`}
                        >
                          {m.recommendedSide === 'HOLD' ? 'HOLD' : `BUY ${m.recommendedSide}`}
                        </span>
                        <button
                          type="button"
                          onClick={() => toggleWatch(m)}
                          disabled={busy !== null}
                          className={`rounded border px-1.5 py-0.5 text-[10px] ${
                            isWatched
                              ? 'border-amber-500/50 bg-amber-500/15 text-amber-300'
                              : 'border-slate-700 bg-slate-900 text-slate-400 hover:text-amber-300'
                          }`}
                          title={isWatched ? 'Hapus dari Watchlist' : 'Pantau di Watchlist'}
                        >
                          {isWatched ? '★' : '☆'}
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            void runAction(`row-yes-${m.marketId}`, () =>
                              api.manualOpenPolymarketPosition(m.marketId, 'YES'),
                            )
                          }
                          disabled={busy !== null}
                          className="rounded border border-emerald-500/30 bg-emerald-500/10 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-300 hover:bg-emerald-500/20"
                          title="Manual PAPER Buy YES"
                        >
                          YES
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            void runAction(`row-no-${m.marketId}`, () =>
                              api.manualOpenPolymarketPosition(m.marketId, 'NO'),
                            )
                          }
                          disabled={busy !== null}
                          className="rounded border border-rose-500/30 bg-rose-500/10 px-1.5 py-0.5 text-[10px] font-semibold text-rose-300 hover:bg-rose-500/20"
                          title="Manual PAPER Buy NO"
                        >
                          NO
                        </button>
                      </div>
                      <div className="mt-1 max-w-[240px] truncate text-[10px] text-slate-400">
                        {m.vetoReasons[0] ?? m.reasons[0] ?? 'Monitoring liquidity'}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>

      {/* Trade Ledger & Engine Logs */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <div className="rounded-xl border border-slate-800/90 bg-[#0E1420] p-4">
          <h3 id="pm-trades-caption" className="mb-3 text-xs font-bold uppercase tracking-wider text-slate-200">
            Paper Trade History ({closedPositions.length} Closed · {trades.length} Executions)
          </h3>
          {trades.length === 0 ? (
            <p className="text-xs text-slate-500">Belum ada eksekusi PAPER Polymarket.</p>
          ) : (
            <div
              tabIndex={0}
              role="region"
              aria-labelledby="pm-trades-caption"
              className="pm-table-wrapper"
              style={TRADE_TABLE_VARS}
            >
              <table className="text-left text-xs">
                <thead>
                  <tr className="border-b border-slate-800 text-[11px] text-slate-400">
                    <th className="py-2 pr-3">Market</th>
                    <th className="py-2 pr-3">Action</th>
                    <th className="py-2 pr-3">Outcome</th>
                    <th className="py-2 pr-3">Price</th>
                    <th className="py-2 pr-3">Notional</th>
                    <th className="py-2 pr-3">Realized PnL</th>
                    <th className="py-2">Time</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/70">
                  {trades.slice(0, 30).map((t) => (
                    <tr key={t.id}>
                      <th className="py-2 pr-3 font-normal text-slate-200">
                        <div className="max-w-[160px] truncate" title={t.question}>
                          {t.question}
                        </div>
                      </th>
                      <td className="py-2 pr-3 text-[10px] font-bold text-slate-300">{t.action}</td>
                      <td className="py-2 pr-3 text-[10px] font-bold text-cyan-300">{t.outcome}</td>
                      <td className="font-mono-num py-2 pr-3 text-slate-300">
                        ${t.price.toFixed(3)}
                      </td>
                      <td className="font-mono-num py-2 pr-3 text-slate-300">
                        {fmtUsdt(t.notionalUsdt)}
                      </td>
                      <td
                        className={`font-mono-num py-2 pr-3 font-semibold ${
                          t.realizedPnl >= 0 ? 'text-emerald-400' : 'text-rose-400'
                        }`}
                      >
                        {fmtUsdt(t.realizedPnl, true)}
                      </td>
                      <td className="font-mono-num py-2 text-[10px] text-slate-500">
                        {fmtLocalDateTime(t.createdAt)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>

        <div className="rounded-xl border border-slate-800/90 bg-[#0E1420] p-4">
          <h3 className="mb-3 text-xs font-bold uppercase tracking-wider text-slate-200">
            Polymarket Engine Logs ({logs.length})
          </h3>
          <div className="max-h-[280px] space-y-1.5 overflow-y-auto pr-1 font-mono-num text-[11px]">
            {logs.map((l) => (
              <div
                key={l.id}
                className="rounded border border-slate-800/80 bg-[#0A0F1A] px-2.5 py-1.5"
              >
                <span
                  className={`mr-2 font-bold ${
                    l.level === 'SUCCESS'
                      ? 'text-emerald-400'
                      : l.level === 'WARN'
                        ? 'text-amber-400'
                        : l.level === 'ERROR'
                          ? 'text-rose-400'
                          : 'text-cyan-400'
                  }`}
                >
                  [{l.level}]
                </span>
                <span className="mr-2 text-slate-500">{fmtLocalDateTime(l.createdAt)}</span>
                <span className="text-slate-200">{l.message}</span>
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}
