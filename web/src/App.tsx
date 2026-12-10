import { lazy, Suspense, useCallback, useEffect, useState } from 'react';
import {
  FlaskConical,
  Globe,
  LayoutDashboard,
  LineChart,
  Newspaper,
  Radar,
  Sliders,
  X,
} from 'lucide-react';
import type { AuthVerifyResponse, CandleChartResponse, Timeframe } from '@bot/shared';
import { PinLockScreen } from './components/PinLockScreen.js';
import { TopBar } from './components/TopBar.js';
import { useDashboard } from './hooks/useDashboard.js';
import { api, setAuthToken, setUnauthorizedHandler } from './lib/api.js';

const loadOverviewTab = () =>
  import('./components/OverviewTab.js').then((m) => ({ default: m.OverviewTab }));
const OverviewTab = lazy(loadOverviewTab);
const ScannerTab = lazy(() =>
  import('./components/ScannerTab.js').then((m) => ({ default: m.ScannerTab })),
);
const NewsTab = lazy(() =>
  import('./components/NewsTab.js').then((m) => ({ default: m.NewsTab })),
);
const BacktestTab = lazy(() =>
  import('./components/BacktestTab.js').then((m) => ({ default: m.BacktestTab })),
);
const SettingsAndHistoryTab = lazy(() =>
  import('./components/SettingsAndHistoryTab.js').then((m) => ({
    default: m.SettingsAndHistoryTab,
  })),
);
const PolymarketTab = lazy(() =>
  import('./components/PolymarketTab.js').then((m) => ({
    default: m.PolymarketTab,
  })),
);
const RealtimeChartTab = lazy(() =>
  import('./components/RealtimeChartTab.js').then((m) => ({
    default: m.RealtimeChartTab,
  })),
);

type BaseTabId = 'overview' | 'scanner' | 'news' | 'backtest' | 'polymarket' | 'settings';
type TabId = BaseTabId | 'chart';

const TABS: Array<{ id: BaseTabId; label: string; icon: typeof LayoutDashboard }> = [
  { id: 'overview', label: 'Command Center', icon: LayoutDashboard },
  { id: 'scanner', label: 'Auto-Scanner', icon: Radar },
  { id: 'news', label: 'News & AI', icon: Newspaper },
  { id: 'backtest', label: 'Backtest Lab', icon: FlaskConical },
  { id: 'polymarket', label: 'Polymarket', icon: Globe },
  { id: 'settings', label: 'History & Settings', icon: Sliders },
];

export function App() {
  // Always starts locked (in-memory only) so every new visit or page refresh requires PIN
  const [authToken, setAuthTokenState] = useState<string | null>(null);
  const [isDefaultPin, setIsDefaultPin] = useState(false);

  const handleLock = useCallback(() => {
    setAuthToken(null);
    setAuthTokenState(null);
    setActiveChartSymbol(null);
    setChartData(null);
  }, []);

  const handleUnlocked = useCallback((session: AuthVerifyResponse) => {
    setAuthToken(session.token);
    setAuthTokenState(session.token);
    setIsDefaultPin(session.isDefaultPin);
  }, []);

  useEffect(() => {
    setUnauthorizedHandler(handleLock);
    return () => setUnauthorizedHandler(null);
  }, [handleLock]);

  const {
    snapshot,
    wsConnected,
    loading,
    error,
    clearError,
    busyAction,
    startBot,
    pauseBot,
    killSwitch,
    scanNow,
    refreshNews,
    closePosition,
    resetPaper,
    saveSettings,
  } = useDashboard(authToken, handleLock);

  const [tab, setTab] = useState<TabId>('overview');
  const [previousTab, setPreviousTab] = useState<BaseTabId>('overview');
  const [activeChartSymbol, setActiveChartSymbol] = useState<string | null>(null);
  const [interval, setIntervalState] = useState<Timeframe>('15m');
  const [chartData, setChartData] = useState<CandleChartResponse | null>(null);
  const [chartLoading, setChartLoading] = useState(false);

  const openRealtimeChart = (sym: string) => {
    const cleanSym = sym.toUpperCase();
    if (tab !== 'chart') {
      setPreviousTab(tab);
    }
    setActiveChartSymbol(cleanSym);
    setTab('chart');
    window.scrollTo({ top: 0, behavior: 'instant' });
  };

  const closeRealtimeChart = () => {
    setActiveChartSymbol(null);
    if (tab === 'chart') {
      setTab(previousTab);
      window.scrollTo({ top: 0, behavior: 'instant' });
    }
  };

  useEffect(() => {
    if (!authToken || !activeChartSymbol) return;
    let cancelled = false;
    setChartLoading(true);
    void api
      .getCandles(activeChartSymbol, interval, 200)
      .then((res) => {
        if (!cancelled) setChartData(res);
      })
      .catch(() => {
        // Handled cleanly via loading/empty fallback
      })
      .finally(() => {
        if (!cancelled) setChartLoading(false);
      });

    const timer = window.setInterval(() => {
      void api
        .getCandles(activeChartSymbol, interval, 200)
        .then((res) => {
          if (!cancelled) setChartData(res);
        })
        .catch(() => undefined);
    }, 15_000);

    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [activeChartSymbol, authToken, interval]);

  const handlePreloadDashboard = useCallback(() => {
    void loadOverviewTab();
  }, []);

  if (!authToken) {
    return (
      <PinLockScreen
        pinLength={6}
        onUnlocked={handleUnlocked}
        onFirstInput={handlePreloadDashboard}
      />
    );
  }

  if (loading || !snapshot) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-[#06090F] text-sm text-slate-300">
        {error ? `Connection error: ${error}` : 'Booting APEX-QUANT Futures Terminal...'}
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-[#06090F] text-slate-100">
      <TopBar
        status={snapshot.status}
        wsConnected={wsConnected}
        busyAction={busyAction}
        onStart={startBot}
        onPause={pauseBot}
        onKillSwitch={killSwitch}
        onLock={handleLock}
      />

      <nav className="border-b border-slate-800/80 bg-[#0A0F1A]">
        <div className="mx-auto flex max-w-[1600px] items-center gap-1.5 overflow-x-auto px-4 py-2">
          {TABS.map((t) => {
            const Icon = t.icon;
            const active = tab === t.id;
            return (
              <button
                key={t.id}
                type="button"
                onClick={() => setTab(t.id)}
                className={`inline-flex shrink-0 items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold transition ${
                  active
                    ? 'bg-cyan-500/15 text-cyan-300 ring-1 ring-cyan-500/40'
                    : 'text-slate-400 hover:bg-slate-800/60 hover:text-slate-200'
                }`}
              >
                <Icon className="h-3.5 w-3.5" />
                {t.label}
              </button>
            );
          })}

          {activeChartSymbol && (
            <div
              className={`ml-1 inline-flex shrink-0 items-center rounded-lg border text-xs font-semibold transition ${
                tab === 'chart'
                  ? 'border-emerald-500/50 bg-emerald-500/15 text-emerald-300'
                  : 'border-slate-700/80 bg-[#0E1420] text-slate-300 hover:border-slate-600'
              }`}
            >
              <button
                type="button"
                onClick={() => setTab('chart')}
                className="inline-flex items-center gap-1.5 py-1.5 pl-3 pr-1.5"
              >
                <LineChart className="h-3.5 w-3.5 text-emerald-400" />
                Grafik: {activeChartSymbol}
              </button>
              <button
                type="button"
                onClick={closeRealtimeChart}
                className="mr-1 rounded p-0.5 text-slate-400 hover:bg-slate-800 hover:text-slate-100"
                title="Tutup Tab Grafik"
              >
                <X className="h-3 w-3" />
              </button>
            </div>
          )}
        </div>
      </nav>

      <main className="mx-auto max-w-[1600px] px-4 py-4">
        {error && (
          <div className="mb-4 flex items-center justify-between rounded-xl border border-rose-500/40 bg-rose-950/60 px-4 py-2.5 text-xs text-rose-200">
            <span>{error}</span>
            <button
              type="button"
              onClick={clearError}
              className="rounded p-0.5 hover:bg-rose-800/50"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        )}

        <Suspense
          fallback={
            <div className="flex min-h-[260px] items-center justify-center rounded-xl border border-slate-800/80 bg-[#0E1420] text-xs text-slate-400">
              Memuat modul terminal...
            </div>
          }
        >
          {tab === 'overview' && (
            <OverviewTab
              snapshot={snapshot}
              busyAction={busyAction}
              onScanNow={scanNow}
              onClosePosition={closePosition}
              onOpenChart={openRealtimeChart}
            />
          )}

          {tab === 'chart' && activeChartSymbol && (
            <RealtimeChartTab
              symbol={activeChartSymbol}
              snapshot={snapshot}
              interval={interval}
              chartData={chartData}
              loading={chartLoading}
              busyAction={busyAction}
              onSelectSymbol={openRealtimeChart}
              onIntervalChange={setIntervalState}
              onClosePosition={closePosition}
              onCloseTab={closeRealtimeChart}
            />
          )}

          {tab === 'scanner' && (
            <ScannerTab
              snapshot={snapshot}
              busyAction={busyAction}
              onScanNow={scanNow}
              onInspectChart={openRealtimeChart}
            />
          )}

          {tab === 'news' && (
            <NewsTab
              snapshot={snapshot}
              busyAction={busyAction}
              onRefreshNews={refreshNews}
            />
          )}

          {tab === 'backtest' && (
            <BacktestTab
              defaultSymbol={
                activeChartSymbol ?? snapshot.scanner[0]?.symbol ?? 'BTCUSDT'
              }
            />
          )}

          {tab === 'polymarket' && <PolymarketTab />}

          {tab === 'settings' && (
            <SettingsAndHistoryTab
              snapshot={snapshot}
              busyAction={busyAction}
              isDefaultPin={isDefaultPin}
              onSaveSettings={saveSettings}
              onResetPaper={resetPaper}
              onOpenChart={openRealtimeChart}
              onPinChanged={handleUnlocked}
            />
          )}
        </Suspense>
      </main>
    </div>
  );
}
