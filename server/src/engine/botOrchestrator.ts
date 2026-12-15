import { EventEmitter } from 'node:events';
import type {
  AccountSummary,
  BacktestRequest,
  BacktestResult,
  BotStatus,
  CandleChartResponse,
  DashboardSnapshot,
  LogLevel,
  NewsItem,
  Position,
  RiskConfig,
  RiskEvaluation,
  ScannerCandidate,
  SettingsUpdatePayload,
  SettingsView,
  StrategyConfig,
  SymbolFilter,
  SystemLog,
  TechnicalAnalysis,
  Timeframe,
  TradeSignal,
  TradingMode,
} from '@bot/shared';
import { emaSeries } from '../analysis/indicators.js';
import {
  analyzeMultiTimeframe,
  classifyTimeframeTrend,
} from '../analysis/technicalAnalyzer.js';
import { runHistoricalBacktest } from '../backtest/backtester.js';
import type { BotDatabase } from '../db/database.js';
import {
  BinanceFuturesBroker,
  PaperBroker,
  type ExecutionBroker,
} from '../execution/broker.js';
import {
  computeUnrealizedPnl,
  evaluatePositionTick,
  isAdverseBlackSwanExit,
} from '../execution/positionLifecycle.js';
import { PendingEntryManager } from '../execution/pendingEntryManager.js';
import { scanMarketCandidates } from '../market/autoScanner.js';
import type { BinanceFuturesClient } from '../market/binanceClient.js';
import type { MarketStream } from '../market/marketStream.js';
import {
  fetchCryptoNews,
  isCryptoRelevantArticle,
  isUrgentCryptoCatalyst,
} from '../news/newsFetcher.js';
import {
  analyzeArticlesBatch,
  getCoinNewsContext,
  parseGeminiRetryDelayMs,
} from '../news/sentimentAnalyzer.js';
import type { TelegramNotifier } from '../notifications/telegramNotifier.js';
import { evaluateCorrelationPacing, evaluateRisk } from '../risk/riskManager.js';
import { evaluateSignal } from '../strategy/decisionEngine.js';

const GEMINI_MAX_DAILY_CALLS = 16;

export interface RuntimeCredentials {
  binanceApiKey: string;
  binanceApiSecret: string;
  binanceFapiBaseUrl: string;
  binanceFwsBaseUrl: string;
  geminiApiKey: string;
  cryptoPanicApiKey: string;
  telegramBotToken: string;
  telegramChatId: string;
}

export class BotOrchestrator extends EventEmitter {
  private running = true;
  private killSwitchActive = false;
  private liveConfirmed = false;
  private mode: TradingMode;
  private riskConfig: RiskConfig;
  private strategyConfig: StrategyConfig;
  private credentials: RuntimeCredentials;
  private broker: ExecutionBroker;

  private scannerCandidates: ScannerCandidate[] = [];
  private latestTechnical = new Map<string, TechnicalAnalysis>();
  private latestSignals = new Map<string, TradeSignal>();
  private exchangeFilters = new Map<string, SymbolFilter>();
  private perpetualSymbols = new Set<string>();

  private lastScanAt: number | null = null;
  private lastNewsRefreshAt: number | null = null;
  private geminiCooldownUntilMs = 0;
  private lastGeminiBatchAt = 0;
  private geminiCallTimestamps: number[] = [];
  private closingPositionIds = new Set<string>();
  private pendingEntries = new PendingEntryManager();
  private scannerSkipWarnAt = new Map<string, number>();
  private marginCooldownUntil = new Map<string, number>();
  private static readonly MARGIN_RETRY_COOLDOWN_MS = 60 * 60_000;
  private lastTickAt: number | null = null;
  private lastTickBroadcastAt = 0;
  private lastTickSignature = '';
  private lastExchangeSyncAt = 0;
  private scannerInProgress = false;
  private newsRefreshInProgress = false;
  private tickInProgress = false;
  private watchdogInProgress = false;
  private lastScanStartedAt = 0;
  private lastTickStartedAt = 0;
  private lastWatchdogAt: number | null = null;
  private readonly startedAt = Date.now();

  private positionTimer: NodeJS.Timeout | null = null;
  private scanTimer: NodeJS.Timeout | null = null;
  private newsTimer: NodeJS.Timeout | null = null;
  private watchdogTimer: NodeJS.Timeout | null = null;
  private watchdogInitialTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly db: BotDatabase,
    private readonly binanceClient: BinanceFuturesClient,
    private readonly marketStream: MarketStream,
    private readonly telegram: TelegramNotifier,
    initialCreds: RuntimeCredentials,
    envModeOverride?: TradingMode,
    liveConfirmed = false,
  ) {
    super();
    this.credentials = { ...initialCreds };
    this.liveConfirmed = liveConfirmed;
    this.riskConfig = db.getRiskConfig();
    this.strategyConfig = db.getStrategyConfig();
    this.geminiCallTimestamps = db.getGeminiCallTimestamps();

    const storedMode = envModeOverride ?? db.getTradingMode();
    if (
      (storedMode === 'TESTNET' || storedMode === 'LIVE') &&
      (!this.credentials.binanceApiKey || !this.credentials.binanceApiSecret)
    ) {
      this.mode = 'PAPER';
      db.saveTradingMode('PAPER');
    } else if (storedMode === 'LIVE' && !this.liveConfirmed) {
      this.mode = 'PAPER';
      db.saveTradingMode('PAPER');
    } else {
      this.mode = storedMode;
    }

    this.binanceClient.updateConfig({
      mode: this.mode,
      apiKey: this.credentials.binanceApiKey,
      apiSecret: this.credentials.binanceApiSecret,
      fapiBaseUrl: this.credentials.binanceFapiBaseUrl,
    });
    this.telegram.updateCredentials(
      this.credentials.telegramBotToken,
      this.credentials.telegramChatId,
    );
    this.broker = this.createBroker(this.mode);
  }

  private createBroker(mode: TradingMode): ExecutionBroker {
    if (mode === 'TESTNET' || mode === 'LIVE') {
      return new BinanceFuturesBroker(mode, this.db, this.binanceClient, (mod, msg, meta) => {
        this.log('WARN', mod, msg, meta ?? null);
      });
    }
    return new PaperBroker(this.db);
  }

  private log(
    level: LogLevel,
    module: string,
    message: string,
    meta: Record<string, unknown> | null = null,
  ): SystemLog {
    const entry = this.db.addLog(level, module, message, meta);
    this.emit('log', entry);
    return entry;
  }

  async startEngine(): Promise<void> {
    this.log('INFO', 'Engine', `Starting autonomous bot engine in ${this.mode} mode`);

    // Load exchange precision filters (non-fatal if offline briefly)
    try {
      this.exchangeFilters = await this.binanceClient.getExchangeFilters();
      this.perpetualSymbols = new Set(this.exchangeFilters.keys());
      this.log(
        'INFO',
        'Market',
        `Loaded ${this.exchangeFilters.size} USD-M perpetual symbol filters`,
      );
    } catch (err) {
      this.log('WARN', 'Market', 'Failed to preload exchange filters', {
        error: err instanceof Error ? err.message : String(err),
      });
    }

    await this.marketStream.start();

    if (this.broker.reconcileStartup) {
      try {
        await this.broker.reconcileStartup();
        this.log('INFO', 'Broker', `Reconciled ${this.mode} exchange positions`);
      } catch (err) {
        this.log('WARN', 'Broker', 'Startup position reconciliation failed', {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    // Kick off initial news + scanner cycle asynchronously so HTTP server binds immediately
    void (async () => {
      await this.refreshNews();
      await this.runScannerCycle();
    })();

    this.scheduleTimers();
  }

  private scheduleTimers(): void {
    this.clearTimers();

    this.positionTimer = setInterval(() => {
      void this.monitorPositionsTick();
    }, 2000);

    const scanMs = Math.max(15, this.strategyConfig.scanIntervalSeconds) * 1000;
    this.scanTimer = setInterval(() => {
      void this.runScannerCycle();
    }, scanMs);

    const newsMs = Math.max(1, this.strategyConfig.newsRefreshMinutes) * 60_000;
    this.newsTimer = setInterval(() => {
      void this.refreshNews();
    }, newsMs);

    // 6-hour automated health audit + self-healing watchdog (plus initial check 3m after boot)
    this.watchdogTimer = setInterval(() => {
      void this.runHealthWatchdog('SCHEDULED');
    }, 6 * 3_600_000);
    this.watchdogInitialTimer = setTimeout(() => {
      void this.runHealthWatchdog('STARTUP');
    }, 3 * 60_000);
  }

  private clearTimers(): void {
    if (this.positionTimer) clearInterval(this.positionTimer);
    if (this.scanTimer) clearInterval(this.scanTimer);
    if (this.newsTimer) clearInterval(this.newsTimer);
    if (this.watchdogTimer) clearInterval(this.watchdogTimer);
    if (this.watchdogInitialTimer) clearTimeout(this.watchdogInitialTimer);
    this.positionTimer = null;
    this.scanTimer = null;
    this.newsTimer = null;
    this.watchdogTimer = null;
    this.watchdogInitialTimer = null;
  }

  async shutdown(): Promise<void> {
    this.clearTimers();
    this.marketStream.stop();
    this.db.close();
  }

  private getFilter(symbol: string, fallbackPrice: number): SymbolFilter {
    return (
      this.exchangeFilters.get(symbol) ??
      this.binanceClient.getDefaultFilter(symbol, fallbackPrice)
    );
  }

  async refreshNews(): Promise<NewsItem[]> {
    if (this.newsRefreshInProgress) return this.db.getRecentNews(50);
    this.newsRefreshInProgress = true;
    try {
      const raw = await fetchCryptoNews(this.credentials.cryptoPanicApiKey);
      const unseen = raw.filter(
        (item) =>
          isCryptoRelevantArticle(item.title, item.summarySourceText) &&
          !this.db.hasNewsHash(item.urlHash),
      );
      if (unseen.length > 0) {
        const now = Date.now();
        const prioritized = [...unseen].sort((a, b) => {
          const aUrgent = isUrgentCryptoCatalyst(a.title, a.summarySourceText) ? 1 : 0;
          const bUrgent = isUrgentCryptoCatalyst(b.title, b.summarySourceText) ? 1 : 0;
          return bUrgent - aUrgent || b.publishedAt - a.publishedAt;
        });
        const batch = prioritized.slice(0, 24);
        const hasGeminiKey = Boolean(this.credentials.geminiApiKey?.trim());
        const inCooldown = now < this.geminiCooldownUntilMs;
        const hasUrgent = batch.some((item) =>
          isUrgentCryptoCatalyst(item.title, item.summarySourceText),
        );
        this.geminiCallTimestamps = this.geminiCallTimestamps.filter(
          (ts) => now - ts < 24 * 3_600_000,
        );
        const dailyCapReached = this.geminiCallTimestamps.length >= GEMINI_MAX_DAILY_CALLS;
        // Hard spacing + 24h rolling cap fits safely under Free Tier 20 RPD
        const spacingMs = hasUrgent ? 35 * 60_000 : 90 * 60_000;
        const useGemini =
          hasGeminiKey &&
          !inCooldown &&
          !dailyCapReached &&
          now - this.lastGeminiBatchAt >= spacingMs;

        if (useGemini) {
          this.lastGeminiBatchAt = now;
          this.geminiCallTimestamps.push(now);
          this.db.saveGeminiCallTimestamps(this.geminiCallTimestamps);
        }

        const aiErrors: string[] = [];
        const geminiSlice = useGemini ? batch.slice(0, 8) : [];
        const lexiconSlice = useGemini ? batch.slice(8) : batch;

        const [aiAnalyzed, lexiconAnalyzed] = await Promise.all([
          geminiSlice.length > 0
            ? analyzeArticlesBatch(geminiSlice, {
                apiKey: this.credentials.geminiApiKey,
                model: this.strategyConfig.geminiModel,
                onError: (err) => {
                  const msg = err instanceof Error ? err.message : String(err);
                  if (!aiErrors.includes(msg)) aiErrors.push(msg);
                  const retryMs = parseGeminiRetryDelayMs(err);
                  if (retryMs > 0) {
                    this.geminiCooldownUntilMs = Math.max(
                      this.geminiCooldownUntilMs,
                      Date.now() + retryMs,
                    );
                  }
                },
              })
            : Promise.resolve([]),
          lexiconSlice.length > 0
            ? analyzeArticlesBatch(lexiconSlice)
            : Promise.resolve([]),
        ]);
        const analyzed = [...aiAnalyzed, ...lexiconAnalyzed];
        if (aiErrors.length > 0) {
          this.log(
            'WARN',
            'News',
            `Gemini AI fallback to Lexicon (${this.strategyConfig.geminiModel}): ${aiErrors[0]}`,
          );
        }
        const inserted = this.db.insertNewsItems(analyzed);
        if (inserted > 0) {
          const aiCount = analyzed.filter((n) => n.analysisSource === 'GEMINI_AI').length;
          let aiSuffix = '';
          if (aiCount === 0) {
            if (!hasGeminiKey) aiSuffix = ' (GEMINI_API_KEY unset)';
            else if (inCooldown || aiErrors.length > 0) aiSuffix = ' (Gemini rate-limit cooldown)';
            else if (dailyCapReached) aiSuffix = ' (Gemini 16/24h quota cap)';
            else if (!useGemini) aiSuffix = ' (Lexicon quota saver)';
          }
          this.log(
            'INFO',
            'News',
            `Ingested ${inserted} new articles (${aiCount} Gemini AI, ${inserted - aiCount} Lexicon)${aiSuffix}`,
          );
          const blackSwans = analyzed.filter((n) => n.isBlackSwan);
          for (const bs of blackSwans) {
            this.log('WARN', 'News', `BLACK SWAN ALERT: ${bs.title}`, {
              symbols: bs.symbols,
              score: bs.score,
            });
            void this.telegram.sendAlert('BLACK SWAN NEWS ALERT', [
              `Title: ${bs.title}`,
              `Symbols: ${bs.symbols.join(', ')}`,
              `Score: ${bs.score}`,
            ]);
          }
        }
      }
      this.lastNewsRefreshAt = Date.now();
      const recent = this.db.getRecentNews(60);
      this.emit('news', { news: recent });
      return recent;
    } catch (err) {
      this.log('ERROR', 'News', 'News refresh cycle failed', {
        error: err instanceof Error ? err.message : String(err),
      });
      return this.db.getRecentNews(60);
    } finally {
      this.newsRefreshInProgress = false;
    }
  }

  async runScannerCycle(): Promise<{
    scanner: ScannerCandidate[];
    signals: TradeSignal[];
  }> {
    if (this.scannerInProgress) {
      return {
        scanner: this.scannerCandidates,
        signals: Array.from(this.latestSignals.values()),
      };
    }

    this.scannerInProgress = true;
    this.lastScanStartedAt = Date.now();
    try {
      let tickers = this.marketStream.getAllTickers();
      if (tickers.length === 0) {
        tickers = await this.binanceClient.fetchTickersRest();
      }
      const recentNews = this.db.getRecentNews(80, Date.now() - 12 * 3_600_000);
      const realVolumeMap = await this.binanceClient.getRealSpotVolumeMap();

      const candidates = scanMarketCandidates(
        tickers,
        recentNews,
        this.perpetualSymbols,
        this.strategyConfig,
        Date.now(),
        realVolumeMap,
      );
      this.scannerCandidates = candidates;

      // Compute BTC 1H/15m trends & impulse changes for macro beta alignment protection
      let btcChange1hPct = 0;
      let btcChange15mPct = 0;
      const [btc1h, btc15m] = await Promise.all([
        this.binanceClient.getKlines('BTCUSDT', '1h', 60),
        this.binanceClient.getKlines('BTCUSDT', '15m', 60),
      ]);
      if (btc1h.length >= 2) {
        const prev = btc1h[btc1h.length - 2].close;
        const cur = btc1h[btc1h.length - 1].close;
        if (prev > 0) btcChange1hPct = ((cur - prev) / prev) * 100;
      }
      if (btc15m.length >= 2) {
        const prev = btc15m[btc15m.length - 2].close;
        const cur = btc15m[btc15m.length - 1].close;
        if (prev > 0) btcChange15mPct = ((cur - prev) / prev) * 100;
      }
      const btcTrend1h = classifyTimeframeTrend(btc1h);
      const btcTrend15m = classifyTimeframeTrend(btc15m);

      // Analyze top candidates concurrently in small batches to avoid burst rate limits
      const cycleSignals: TradeSignal[] = [];
      const openedThisCycleBySide: Record<'LONG' | 'SHORT', number> = { LONG: 0, SHORT: 0 };
      for (const candidate of candidates) {
        try {
          const [c15m, c1h, c4h] = await Promise.all([
            this.binanceClient.getKlines(candidate.symbol, '15m', 220),
            this.binanceClient.getKlines(candidate.symbol, '1h', 160),
            this.binanceClient.getKlines(candidate.symbol, '4h', 160),
          ]);
          if (c15m.length < 60 || c1h.length < 40 || c4h.length < 30) {
            continue;
          }

          const tech = analyzeMultiTimeframe(
            candidate.symbol,
            c15m,
            c1h,
            c4h,
            candidate.fundingRate,
            this.strategyConfig,
          );
          this.latestTechnical.set(candidate.symbol, tech);

          const newsCtx = getCoinNewsContext(candidate.symbol, recentNews, 12);
          const instantFluctuation = this.marketStream.getInstantFluctuation(candidate.symbol);
          let signal = evaluateSignal({
            technical: tech,
            newsContext: newsCtx,
            btcChange1hPct,
            btcChange15mPct,
            btcTrend1h,
            btcTrend15m,
            quoteVolume24h: candidate.quoteVolume24h,
            instantFluctuation,
            strategyConfig: this.strategyConfig,
          });

          // Fetch Binance Futures Open Interest confirmation ONLY for actionable candidates (cached 5m)
          if (signal.action !== 'HOLD') {
            const oiChangePct = await this.binanceClient
              .getOpenInterestChangePct(candidate.symbol)
              .catch(() => null);
            if (oiChangePct !== null) {
              tech.indicators15m.oiChange15mPct = Number(oiChangePct.toFixed(2));
              signal = evaluateSignal({
                technical: tech,
                newsContext: newsCtx,
                btcChange1hPct,
                btcChange15mPct,
                btcTrend1h,
                btcTrend15m,
                oiChangePct,
                quoteVolume24h: candidate.quoteVolume24h,
                instantFluctuation,
                strategyConfig: this.strategyConfig,
              });
            }
          }

          // Handle emergency exit only when Black Swan news direction threatens the open position
          if (signal.emergencyCloseRequired) {
            const openPos = this.db
              .getOpenPositions(this.mode)
              .find((p) => p.symbol === candidate.symbol);
            if (openPos && isAdverseBlackSwanExit(openPos.side, newsCtx)) {
              const px = this.marketStream.getMarkPrice(openPos.symbol) ?? candidate.markPrice;
              await this.closePositionInternal(
                openPos,
                'CLOSE_EMERGENCY',
                px,
                `Black Swan emergency signal exit (news score ${newsCtx.newsScore})`,
              );
            }
          }

          // Autonomous Order Execution when active & risk approves
          if (
            signal.action !== 'HOLD' &&
            this.running &&
            !this.killSwitchActive &&
            this.strategyConfig.enableAutoTrading
          ) {
            const nowExec = Date.now();
            const marginCooldownUntilTs = this.marginCooldownUntil.get(candidate.symbol) ?? 0;
            const openPositions = this.db.getOpenPositions(this.mode);
            const pacingRejection = evaluateCorrelationPacing(
              signal.action,
              openPositions,
              openedThisCycleBySide[signal.action],
              nowExec,
              openedThisCycleBySide.LONG + openedThisCycleBySide.SHORT,
            );
            if (marginCooldownUntilTs > nowExec) {
              const minsLeft = Math.ceil((marginCooldownUntilTs - nowExec) / 60_000);
              signal = {
                ...signal,
                vetoReasons: [
                  ...signal.vetoReasons,
                  `Execution: Margin cooldown (${minsLeft}m) after repeated -2019`,
                ],
              };
            } else if (pacingRejection) {
              if (marginCooldownUntilTs > 0) {
                this.marginCooldownUntil.delete(candidate.symbol);
              }
              signal = {
                ...signal,
                vetoReasons: [...signal.vetoReasons, `Risk: ${pacingRejection}`],
              };
            } else {
              if (marginCooldownUntilTs > 0) {
                this.marginCooldownUntil.delete(candidate.symbol);
              }
              const account = await this.broker.getAccountSummary(
                openPositions,
                this.riskConfig,
              );
              const filter = this.getFilter(candidate.symbol, candidate.lastPrice);
              const recentClosed = this.db.getRecentClosedSymbolTimes(this.mode);
              const recentLosses = this.db.getRecentLossSymbolTimes(this.mode);
              const nowDate = new Date(nowExec);
              const dayStartMs = Date.UTC(
                nowDate.getUTCFullYear(),
                nowDate.getUTCMonth(),
                nowDate.getUTCDate(),
              );
              const dailySlLossCount = this.db.getDailySlLossCount(this.mode, dayStartMs);
              const riskEval = evaluateRisk({
                signal,
                account,
                openPositions,
                symbolFilter: filter,
                recentClosedSymbolTimes: recentClosed,
                recentLossSymbolTimes: recentLosses,
                dailySlLossCount,
                riskConfig: this.riskConfig,
                botState: {
                  killSwitchActive: this.killSwitchActive,
                  running: this.running,
                },
                nowMs: nowExec,
              });

              if (riskEval.approved) {
                const livePx =
                  this.marketStream.getMarkPrice(candidate.symbol) ?? signal.entryPrice;
                const limitPx = signal.limitEntryPrice ?? signal.entryPrice;
                const alreadyAtPullback =
                  (signal.action === 'LONG' && livePx <= limitPx) ||
                  (signal.action === 'SHORT' && livePx >= limitPx);

                if (!alreadyAtPullback && openPositions.length + this.pendingEntries.size() < this.riskConfig.maxConcurrentPositions) {
                  const queued = this.pendingEntries.enqueue(signal, riskEval, filter, nowExec);
                  openedThisCycleBySide[signal.action] += 1;
                  this.log(
                    'INFO',
                    'Execution',
                    `Queued OctoBot Pullback Limit ${queued.entry.side} ${queued.entry.symbol} @ ${queued.entry.limitPrice} (mark ${livePx}, ${queued.entry.matrixState} ${queued.entry.matrixNote >= 0 ? '+' : ''}${queued.entry.matrixNote.toFixed(2)}, 4m TTL)`,
                    {
                      limitPrice: queued.entry.limitPrice,
                      maxChasePrice: queued.entry.maxChasePrice,
                      leverage: queued.entry.leverage,
                    },
                  );
                  this.emitSnapshotUpdate();
                } else if (alreadyAtPullback) {
                  const executedNow = await this.executeApprovedEntry(
                    {
                      ...signal,
                      entryPrice: limitPx,
                      reasons: [...signal.reasons, 'OctoBot Pullback Limit fill'],
                    },
                    riskEval,
                    filter,
                  );
                  if (executedNow) {
                    openedThisCycleBySide[signal.action] += 1;
                    signal = { ...signal, executed: true };
                  }
                } else {
                  signal = {
                    ...signal,
                    vetoReasons: [
                      ...signal.vetoReasons,
                      'Risk: Max concurrent positions reached including pending pullback orders',
                    ],
                  };
                }
              } else if (riskEval.rejectionReason) {
                signal = {
                  ...signal,
                  vetoReasons: [...signal.vetoReasons, `Risk: ${riskEval.rejectionReason}`],
                };
              }
            }
          }

          this.latestSignals.set(candidate.symbol, signal);
          if (signal.action !== 'HOLD' || signal.executed) {
            this.db.insertSignal(signal);
          }
          cycleSignals.push(signal);
        } catch (err) {
          const nowTs = Date.now();
          const lastWarned = this.scannerSkipWarnAt.get(candidate.symbol) ?? 0;
          if (nowTs - lastWarned >= 30 * 60_000) {
            this.scannerSkipWarnAt.set(candidate.symbol, nowTs);
            this.log('WARN', 'Scanner', `Skipped ${candidate.symbol} analysis`, {
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }
        if (candidates.length > 10) {
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
      }

      const activeSymbols = new Set([
        ...candidates.map((c) => c.symbol),
        ...this.db.getOpenPositions(this.mode).map((p) => p.symbol),
      ]);
      for (const sym of this.latestSignals.keys()) {
        if (!activeSymbols.has(sym)) {
          this.latestSignals.delete(sym);
        }
      }

      this.lastScanAt = Date.now();
      const sortedSignals = this.getOrderedSignals();
      this.emit('scanner', {
        scanner: this.scannerCandidates,
        signals: sortedSignals,
      });
      return { scanner: this.scannerCandidates, signals: sortedSignals };
    } finally {
      this.scannerInProgress = false;
    }
  }

  private getOrderedSignals(): TradeSignal[] {
    return Array.from(this.latestSignals.values()).sort(
      (a, b) => Math.abs(b.compositeScore) - Math.abs(a.compositeScore),
    );
  }

  private async executeApprovedEntry(
    signal: TradeSignal,
    riskEval: RiskEvaluation,
    filter: SymbolFilter,
  ): Promise<boolean> {
    try {
      const opened = await this.broker.openPosition(
        signal,
        riskEval,
        filter,
        this.riskConfig,
      );
      this.marginCooldownUntil.delete(signal.symbol);
      const prevSig = this.latestSignals.get(signal.symbol);
      if (prevSig) {
        this.latestSignals.set(signal.symbol, { ...prevSig, executed: true });
      }
      this.log(
        'SUCCESS',
        'Execution',
        `Opened ${opened.side} ${opened.symbol} @ ${opened.entryPrice} (${opened.quantity} qty, ${opened.leverage}x${signal.convictionTier ? ` ${signal.convictionTier}` : ''}${signal.matrixState ? ` · ${signal.matrixState}` : ''})`,
        {
          positionId: opened.id,
          stopLoss: opened.stopLoss,
          tp1: opened.takeProfit1,
          tp2: opened.takeProfit2,
          tp3: opened.takeProfit3,
        },
      );
      void this.telegram.sendAlert(`OPEN ${opened.side} ${opened.symbol}`, [
        `Mode: ${this.mode} (${opened.leverage}x Isolated)`,
        `Entry: ${opened.entryPrice}`,
        `Qty: ${opened.quantity}`,
        `SL: ${opened.stopLoss} | TP1: ${opened.takeProfit1} | TP2: ${opened.takeProfit2} | TP3: ${opened.takeProfit3}`,
        `Confidence: ${signal.confidence}% (${signal.matrixState ?? 'SNIPER'})`,
      ]);
      this.emitSnapshotUpdate();
      return true;
    } catch (execErr) {
      const msg = execErr instanceof Error ? execErr.message : String(execErr);
      const isMarginReject = msg.includes('-2019');
      const nowTs = Date.now();
      if (isMarginReject) {
        this.binanceClient.invalidateAccountCaches();
        this.marginCooldownUntil.set(
          signal.symbol,
          nowTs + BotOrchestrator.MARGIN_RETRY_COOLDOWN_MS,
        );
      }
      const warnKey = `exec:${signal.symbol}`;
      const lastExecWarn = this.scannerSkipWarnAt.get(warnKey) ?? 0;
      if (
        !isMarginReject ||
        nowTs - lastExecWarn >= BotOrchestrator.MARGIN_RETRY_COOLDOWN_MS
      ) {
        if (isMarginReject) {
          this.scannerSkipWarnAt.set(warnKey, nowTs);
        }
        this.log(
          isMarginReject ? 'WARN' : 'ERROR',
          'Execution',
          isMarginReject
            ? `Skipped ${signal.action} ${signal.symbol} (-2019 margin reject after size retries; cooling down 60m)`
            : `Failed to open ${signal.action} ${signal.symbol}: ${msg}`,
          { maxQty: filter.maxQty, quantity: riskEval.quantity },
        );
      }
      return false;
    }
  }

  private async processPendingEntries(now: number): Promise<void> {
    if (this.pendingEntries.size() === 0) return;
    if (!this.running || this.killSwitchActive || !this.strategyConfig.enableAutoTrading) {
      this.pendingEntries.clear();
      this.emitSnapshotUpdate();
      return;
    }

    const queuedList = this.pendingEntries.listQueued();
    for (const item of queuedList) {
      const { entry, signal, filter } = item;
      const openPositions = this.db.getOpenPositions(this.mode);
      if (
        openPositions.some((p) => p.symbol === entry.symbol) ||
        openPositions.length >= this.riskConfig.maxConcurrentPositions
      ) {
        this.pendingEntries.remove(entry.symbol);
        this.emitSnapshotUpdate();
        continue;
      }

      const markPrice = this.marketStream.getMarkPrice(entry.symbol);
      if (!markPrice || markPrice <= 0) continue;

      const instantFluctuation = this.marketStream.getInstantFluctuation(entry.symbol, 120_000, now);
      const outcome = this.pendingEntries.evaluateTick(
        entry.symbol,
        markPrice,
        instantFluctuation,
        now,
      );

      if (outcome.status === 'CANCELLED') {
        this.log(
          'INFO',
          'Execution',
          `Cancelled pending pullback ${entry.side} ${entry.symbol}: ${outcome.reason}`,
        );
        this.emitSnapshotUpdate();
      } else if (outcome.status === 'TRIGGER_FILL') {
        const pacingRejection = evaluateCorrelationPacing(
          entry.side,
          openPositions,
          0,
          now,
          0,
        );
        if (pacingRejection) {
          this.log(
            'INFO',
            'Execution',
            `Skipped pullback fill ${entry.side} ${entry.symbol}: ${pacingRejection}`,
          );
          this.emitSnapshotUpdate();
          continue;
        }
        const account = await this.broker.getAccountSummary(openPositions, this.riskConfig);
        const recentClosed = this.db.getRecentClosedSymbolTimes(this.mode);
        const recentLosses = this.db.getRecentLossSymbolTimes(this.mode);
        const nowDate = new Date(now);
        const dayStartMs = Date.UTC(
          nowDate.getUTCFullYear(),
          nowDate.getUTCMonth(),
          nowDate.getUTCDate(),
        );
        const dailySlLossCount = this.db.getDailySlLossCount(this.mode, dayStartMs);
        const fillSignal: TradeSignal = {
          ...signal,
          entryPrice: entry.limitPrice,
          reasons: [...signal.reasons, 'OctoBot Pullback Limit fill'],
        };
        const freshRiskEval = evaluateRisk({
          signal: fillSignal,
          account,
          openPositions,
          symbolFilter: filter,
          recentClosedSymbolTimes: recentClosed,
          recentLossSymbolTimes: recentLosses,
          dailySlLossCount,
          riskConfig: this.riskConfig,
          botState: {
            killSwitchActive: this.killSwitchActive,
            running: this.running,
          },
          nowMs: now,
        });
        if (!freshRiskEval.approved) {
          this.log(
            'INFO',
            'Execution',
            `Skipped pullback fill ${entry.side} ${entry.symbol}: ${freshRiskEval.rejectionReason}`,
          );
          this.emitSnapshotUpdate();
          continue;
        }
        await this.executeApprovedEntry(fillSignal, freshRiskEval, filter);
      }
    }
  }

  private async closePositionInternal(
    position: Position,
    action:
      | 'CLOSE_SL'
      | 'CLOSE_TP2'
      | 'CLOSE_TP3'
      | 'CLOSE_TRAILING'
      | 'CLOSE_EMERGENCY'
      | 'CLOSE_TIME_EXIT'
      | 'CLOSE_MANUAL'
      | 'CLOSE_KILL_SWITCH'
      | 'LIQUIDATION',
    price: number,
    reason: string,
  ): Promise<Position> {
    if (this.closingPositionIds.has(position.id)) {
      return position;
    }
    const stillOpen = this.db
      .getOpenPositions(this.mode)
      .find((p) => p.id === position.id);
    if (!stillOpen) {
      return position;
    }

    this.closingPositionIds.add(position.id);
    try {
      const closed = await this.broker.closePosition(
        stillOpen,
        action,
        price,
        this.riskConfig,
        reason,
      );
      const level: LogLevel = closed.realizedPnl >= 0 ? 'SUCCESS' : 'WARN';
      this.log(
        level,
        'Position',
        `Closed ${closed.side} ${closed.symbol} (${action}): PnL ${closed.realizedPnl >= 0 ? '+' : ''}${closed.realizedPnl.toFixed(2)} USDT`,
        { positionId: closed.id, reason },
      );
      void this.telegram.sendAlert(`CLOSE ${closed.side} ${closed.symbol}`, [
        `Action: ${action}`,
        `Exit Price: ${price}`,
        `Realized PnL: ${closed.realizedPnl >= 0 ? '+' : ''}${closed.realizedPnl.toFixed(2)} USDT`,
        `Reason: ${reason}`,
      ]);
      this.emitSnapshotUpdate();
      return closed;
    } finally {
      this.closingPositionIds.delete(position.id);
    }
  }

  async monitorPositionsTick(): Promise<void> {
    if (this.tickInProgress) return;
    this.tickInProgress = true;
    this.lastTickStartedAt = Date.now();
    try {
      const now = Date.now();
      if (
        this.mode !== 'PAPER' &&
        this.broker.reconcileStartup &&
        !this.binanceClient.isSignedRateLimited() &&
        now - this.lastExchangeSyncAt >= 45_000
      ) {
        this.lastExchangeSyncAt = now;
        const beforeCount = this.db.getOpenPositions(this.mode).length;
        try {
          await this.broker.reconcileStartup();
          const afterCount = this.db.getOpenPositions(this.mode).length;
          if (afterCount !== beforeCount) {
            this.emitSnapshotUpdate();
          }
        } catch {
          // Non-fatal exchange sync error; retry next window
        }
      }

      const openPositions = this.db.getOpenPositions(this.mode);
      await this.processPendingEntries(now);
      const recentNews =
        openPositions.length > 0
          ? this.db.getRecentNews(40, Date.now() - 6 * 3_600_000)
          : [];

      for (const pos of openPositions) {
        const markPrice = this.marketStream.getMarkPrice(pos.symbol);
        if (!markPrice || markPrice <= 0) continue;

        const filter = this.getFilter(pos.symbol, markPrice);
        const tech = this.latestTechnical.get(pos.symbol);
        const curAtr = tech?.indicators15m.atr14 ?? pos.entryAtr;
        const newsCtx = getCoinNewsContext(pos.symbol, recentNews, 6, now);

        // Check liquidation first for realistic Paper simulation
        const liquidated =
          this.mode === 'PAPER' &&
          (pos.side === 'LONG'
            ? markPrice <= pos.liquidationPrice
            : markPrice >= pos.liquidationPrice);
        if (liquidated) {
          await this.closePositionInternal(
            pos,
            'LIQUIDATION',
            pos.liquidationPrice,
            `Isolated margin liquidation reached at ${pos.liquidationPrice}`,
          );
          continue;
        }

        const decision = evaluatePositionTick(
          pos,
          markPrice,
          curAtr,
          newsCtx,
          now,
          this.strategyConfig,
          filter.tickSize,
        );

        if (decision.type === 'HOLD') {
          const updated: Position = {
            ...pos,
            markPrice,
            peakPrice: decision.updatedPeakPrice,
            unrealizedPnl: computeUnrealizedPnl(pos, markPrice),
          };
          this.db.upsertPosition(updated);
        } else if (decision.type === 'PARTIAL_TP1' || decision.type === 'PARTIAL_TP2') {
          const stage = decision.type === 'PARTIAL_TP1' ? 'TP1' : 'TP2';
          const updated = await this.broker.partialClosePosition({
            position: pos,
            stage,
            closePctOfInitial: decision.closePctOfInitial,
            newStopLoss: decision.newStopLoss,
            activateTrailing: decision.activateTrailing,
            execPrice: markPrice,
            filter,
            riskConfig: this.riskConfig,
            reason: decision.reason,
          });
          if (updated.status === 'OPEN') {
            const slDesc =
              stage === 'TP1'
                ? `Break-Even (${updated.stopLoss})`
                : `TP1 (${updated.stopLoss}) + Trailing`;
            this.log(
              'SUCCESS',
              'Position',
              `${stage} partial close on ${pos.symbol}: SL moved to ${slDesc}`,
            );
            void this.telegram.sendAlert(`PARTIAL ${stage} ${pos.symbol}`, [
              `Price: ${markPrice}`,
              `SL moved to ${slDesc}`,
              `Remaining Qty: ${updated.remainingQuantity}`,
            ]);
          }
          this.emitSnapshotUpdate();
        } else if (decision.type === 'UPDATE_TRAILING_SL') {
          const updated = await this.broker.updateStopLoss(
            { ...pos, markPrice, unrealizedPnl: computeUnrealizedPnl(pos, markPrice) },
            decision.newStopLoss,
            decision.updatedPeakPrice,
            filter,
            decision.activateTrailing,
          );
          if (updated.status === 'CLOSED') {
            this.log(
              updated.realizedPnl >= 0 ? 'SUCCESS' : 'WARN',
              'Position',
              `Synced exchange-closed ${pos.side} ${pos.symbol}: PnL ${updated.realizedPnl >= 0 ? '+' : ''}${updated.realizedPnl.toFixed(2)} USDT`,
            );
            this.emitSnapshotUpdate();
          } else if (!decision.activateTrailing && updated.stopLoss !== pos.stopLoss) {
            this.log(
              'INFO',
              'Position',
              `Early break-even locked on ${pos.symbol}: SL moved to ${updated.stopLoss}`,
            );
            this.emitSnapshotUpdate();
          } else if (updated.peakPrice !== pos.peakPrice || updated.trailingActive !== pos.trailingActive) {
            this.emitSnapshotUpdate();
          }
        } else if (decision.type === 'CLOSE_SL') {
          await this.closePositionInternal(
            pos,
            pos.trailingActive ? 'CLOSE_TRAILING' : 'CLOSE_SL',
            markPrice,
            decision.reason,
          );
        } else if (decision.type === 'CLOSE_TP3') {
          await this.closePositionInternal(pos, 'CLOSE_TP3', markPrice, decision.reason);
        } else if (decision.type === 'EMERGENCY_CLOSE') {
          await this.closePositionInternal(
            pos,
            'CLOSE_EMERGENCY',
            markPrice,
            decision.reason,
          );
        } else if (decision.type === 'CLOSE_TIME_EXIT') {
          await this.closePositionInternal(
            pos,
            'CLOSE_TIME_EXIT',
            markPrice,
            decision.reason,
          );
        }
      }

      this.lastTickAt = now;
      const latestOpen = this.db.getOpenPositions(this.mode);
      const account = await this.broker.getAccountSummary(latestOpen, this.riskConfig);

      if (account.circuitBreakerTripped && this.running) {
        this.running = false;
        this.log(
          'ERROR',
          'Risk',
          `Daily Loss Circuit Breaker tripped (${account.dailyPnlPct.toFixed(2)}%). Auto-trading paused.`,
        );
        void this.telegram.sendAlert('DAILY LOSS CIRCUIT BREAKER', [
          `Daily PnL: ${account.dailyPnlPct.toFixed(2)}%`,
          'Auto-trading has been automatically PAUSED.',
        ]);
      }

      const status = this.getBotStatus();
      const tickSignature = [
        status.running ? 1 : 0,
        status.killSwitchActive ? 1 : 0,
        status.marketStreamConnected ? 1 : 0,
        latestOpen.length,
        account.totalEquity.toFixed(2),
        account.unrealizedPnl.toFixed(2),
        account.walletBalance.toFixed(2),
      ].join('|');

      const shouldBroadcast =
        latestOpen.length > 0 ||
        tickSignature !== this.lastTickSignature ||
        now - this.lastTickBroadcastAt >= 10_000;

      if (shouldBroadcast) {
        this.lastTickBroadcastAt = now;
        this.lastTickSignature = tickSignature;
        this.emit('tick', {
          status,
          account,
          positions: latestOpen,
        });
      }
    } catch (err) {
      this.log('ERROR', 'Monitor', 'Position monitor tick failed', {
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      this.tickInProgress = false;
    }
  }

  async startAutoTrading(): Promise<BotStatus> {
    try {
      const openPositions = this.db.getOpenPositions(this.mode);
      const account = await this.broker.getAccountSummary(openPositions, this.riskConfig);
      if (account.circuitBreakerTripped) {
        const today = new Date().toISOString().slice(0, 10);
        if (this.mode === 'PAPER') {
          this.db.updatePaperAccount(account.walletBalance, account.totalEquity, today);
        } else {
          this.db.saveExchangeDayAnchor(this.mode, {
            dayKey: today,
            equity: account.totalEquity,
          });
        }
        this.log(
          'INFO',
          'Control',
          `Daily Loss Guard anchor reset to ${account.totalEquity.toFixed(2)} USDT on manual resume`,
        );
      }
    } catch {
      // Non-fatal: continue starting even if exchange balance fetch temporarily fails
    }
    this.killSwitchActive = false;
    this.running = true;
    this.log('SUCCESS', 'Control', 'Autonomous trading STARTED');
    this.emitSnapshotUpdate();
    void this.runScannerCycle();
    return this.getBotStatus();
  }

  pauseAutoTrading(): BotStatus {
    this.running = false;
    this.pendingEntries.clear();
    this.log('WARN', 'Control', 'Autonomous trading PAUSED');
    return this.getBotStatus();
  }

  async activateKillSwitch(): Promise<DashboardSnapshot> {
    this.killSwitchActive = true;
    this.running = false;
    this.pendingEntries.clear();
    this.log('ERROR', 'KillSwitch', 'EMERGENCY KILL SWITCH ACTIVATED — closing all positions');

    const open = this.db.getOpenPositions(this.mode);
    for (const pos of open) {
      const px = this.marketStream.getMarkPrice(pos.symbol) ?? pos.markPrice;
      try {
        await this.closePositionInternal(
          pos,
          'CLOSE_KILL_SWITCH',
          px,
          'Emergency Kill Switch triggered by user',
        );
      } catch (err) {
        this.log('ERROR', 'KillSwitch', `Failed closing ${pos.symbol}`, {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    void this.telegram.sendAlert('KILL SWITCH ACTIVATED', [
      `Mode: ${this.mode}`,
      `Closed ${open.length} open position(s) and paused bot.`,
    ]);
    return this.getDashboardSnapshot();
  }

  async manualClosePosition(positionId: string): Promise<Position> {
    const pos = this.db.getPositionById(positionId);
    if (!pos || pos.status !== 'OPEN') {
      throw new Error('Position not found or already closed');
    }
    const px = this.marketStream.getMarkPrice(pos.symbol) ?? pos.markPrice;
    return this.closePositionInternal(pos, 'CLOSE_MANUAL', px, 'Manual close from dashboard');
  }

  resetPaperAccount(balance = 500): AccountSummary {
    if (this.mode !== 'PAPER') {
      throw new Error('Paper reset is only allowed in PAPER trading mode');
    }
    const safeBalance = Math.max(100, Math.min(10_000_000, Number(balance) || 500));
    this.db.resetPaperAccount(safeBalance);
    this.log('INFO', 'Paper', `Paper account reset to ${safeBalance.toFixed(2)} USDT`);
    this.emitSnapshotUpdate();
    return {
      mode: 'PAPER',
      walletBalance: safeBalance,
      availableBalance: safeBalance,
      isolatedMarginUsed: 0,
      unrealizedPnl: 0,
      totalEquity: safeBalance,
      initialCapitalUsdt: safeBalance,
      startingDayEquity: safeBalance,
      dailyPnl: 0,
      dailyPnlPct: 0,
      dailyLossLimitPct: this.riskConfig.maxDailyLossPct,
      circuitBreakerTripped: false,
      totalTrades: this.db.getTradeStats('PAPER').totalTrades,
      winRatePct: this.db.getTradeStats('PAPER').winRatePct,
      profitFactor: this.db.getTradeStats('PAPER').profitFactor,
    };
  }

  async getChartData(
    symbol: string,
    interval: Timeframe = '15m',
    limit = 200,
  ): Promise<CandleChartResponse> {
    const upper = symbol.toUpperCase();
    const rawCandles = await this.binanceClient.getKlines(upper, interval, limit);
    // Deduplicate & sort strictly ascending by timestamp for lightweight-charts safety
    const seenTimes = new Set<number>();
    const candles = rawCandles
      .filter((c) => {
        const tSec = Math.floor(c.openTime / 1000);
        if (seenTimes.has(tSec)) return false;
        seenTimes.add(tSec);
        return true;
      })
      .sort((a, b) => a.openTime - b.openTime);

    const closes = candles.map((c) => c.close);
    const e9 = emaSeries(closes, 9);
    const e21 = emaSeries(closes, 21);
    const e50 = emaSeries(closes, 50);

    const ema9 = candles.map((c, i) => ({
      time: Math.floor(c.openTime / 1000),
      value: e9[i] ?? c.close,
    }));
    const ema21 = candles.map((c, i) => ({
      time: Math.floor(c.openTime / 1000),
      value: e21[i] ?? c.close,
    }));
    const ema50 = candles.map((c, i) => ({
      time: Math.floor(c.openTime / 1000),
      value: e50[i] ?? c.close,
    }));

    let technical = this.latestTechnical.get(upper) ?? null;
    if (!technical && candles.length >= 60) {
      const [c15m, c1h, c4h] =
        interval === '15m'
          ? [
              candles,
              await this.binanceClient.getKlines(upper, '1h', 160),
              await this.binanceClient.getKlines(upper, '4h', 160),
            ]
          : await Promise.all([
              this.binanceClient.getKlines(upper, '15m', 220),
              this.binanceClient.getKlines(upper, '1h', 160),
              this.binanceClient.getKlines(upper, '4h', 160),
            ]);

      if (c15m.length >= 60 && c1h.length >= 30 && c4h.length >= 25) {
        const ticker = this.marketStream.getTicker(upper);
        technical = analyzeMultiTimeframe(
          upper,
          c15m,
          c1h,
          c4h,
          ticker?.fundingRate ?? 0,
          this.strategyConfig,
        );
        this.latestTechnical.set(upper, technical);
      }
    }

    const recentNews = this.db.getRecentNews(60, Date.now() - 12 * 3_600_000);
    const newsContext = getCoinNewsContext(upper, recentNews, 12);

    return {
      symbol: upper,
      interval,
      candles,
      ema9,
      ema21,
      ema50,
      technical,
      newsContext,
    };
  }

  async runBacktest(req: BacktestRequest): Promise<BacktestResult> {
    const symbol = req.symbol.toUpperCase();
    const bars = Math.min(Math.max(Number(req.bars) || 350, 150), 1000);
    const candles = await this.binanceClient.getKlines(symbol, req.interval, bars);
    if (candles.length < 120) {
      throw new Error(`Insufficient historical candles returned for ${symbol} (${candles.length})`);
    }
    return runHistoricalBacktest({
      request: { ...req, symbol, bars },
      candles,
      riskConfig: this.riskConfig,
      strategyConfig: this.strategyConfig,
    });
  }

  getSymbolTrendBias(symbol: string): 'BULLISH' | 'BEARISH' | 'NEUTRAL' {
    const tech = this.latestTechnical.get(symbol.toUpperCase());
    if (!tech) return 'NEUTRAL';
    if (
      (tech.trend1h === 'BEARISH' && tech.trend4h !== 'BULLISH') ||
      (tech.trend4h === 'BEARISH' && tech.trend1h === 'NEUTRAL')
    ) {
      return 'BEARISH';
    }
    if (
      (tech.trend1h === 'BULLISH' && tech.trend4h !== 'BEARISH') ||
      (tech.trend4h === 'BULLISH' && tech.trend1h === 'NEUTRAL')
    ) {
      return 'BULLISH';
    }
    return 'NEUTRAL';
  }

  getBotStatus(): BotStatus {
    return {
      running: this.running,
      mode: this.mode,
      killSwitchActive: this.killSwitchActive,
      marketStreamConnected: this.marketStream.isConnected(),
      klinesFallbackActive: this.binanceClient.isKlinesFallbackActive(),
      geminiEnabled: Boolean(this.credentials.geminiApiKey),
      telegramEnabled: this.telegram.isEnabled(),
      lastScanAt: this.lastScanAt,
      lastNewsRefreshAt: this.lastNewsRefreshAt,
      lastTickAt: this.lastTickAt,
      scannerInProgress: this.scannerInProgress,
      newsRefreshInProgress: this.newsRefreshInProgress,
      uptimeSeconds: Math.floor((Date.now() - this.startedAt) / 1000),
    };
  }

  getSettingsView(): SettingsView {
    return {
      mode: this.mode,
      liveConfirmed: this.liveConfirmed,
      risk: this.riskConfig,
      strategy: this.strategyConfig,
      credentials: {
        hasBinanceKey: Boolean(this.credentials.binanceApiKey),
        hasBinanceSecret: Boolean(this.credentials.binanceApiSecret),
        hasGeminiKey: Boolean(this.credentials.geminiApiKey),
        hasCryptoPanicKey: Boolean(this.credentials.cryptoPanicApiKey),
        hasTelegramConfig: this.telegram.isEnabled(),
        binanceFapiBaseUrl: this.credentials.binanceFapiBaseUrl,
        binanceFwsBaseUrl: this.credentials.binanceFwsBaseUrl,
      },
    };
  }

  async updateSettings(payload: SettingsUpdatePayload): Promise<SettingsView> {
    if (payload.credentials) {
      const c = payload.credentials;
      if (c.binanceApiKey !== undefined && c.binanceApiKey.trim()) {
        this.credentials.binanceApiKey = c.binanceApiKey.trim();
      }
      if (c.binanceApiSecret !== undefined && c.binanceApiSecret.trim()) {
        this.credentials.binanceApiSecret = c.binanceApiSecret.trim();
      }
      if (c.geminiApiKey !== undefined) {
        this.credentials.geminiApiKey = c.geminiApiKey.trim();
        this.geminiCooldownUntilMs = 0;
      }
      if (c.cryptoPanicApiKey !== undefined) {
        this.credentials.cryptoPanicApiKey = c.cryptoPanicApiKey.trim();
      }
      if (c.telegramBotToken !== undefined) {
        this.credentials.telegramBotToken = c.telegramBotToken.trim();
      }
      if (c.telegramChatId !== undefined) {
        this.credentials.telegramChatId = c.telegramChatId.trim();
      }
      if (c.binanceFapiBaseUrl !== undefined) {
        this.credentials.binanceFapiBaseUrl = c.binanceFapiBaseUrl.trim();
      }
      if (c.binanceFwsBaseUrl !== undefined) {
        this.credentials.binanceFwsBaseUrl = c.binanceFwsBaseUrl.trim();
      }
    }

    if (payload.liveConfirmed !== undefined) {
      this.liveConfirmed = Boolean(payload.liveConfirmed);
    }

    if (payload.risk) {
      const mergedRisk = { ...this.riskConfig, ...payload.risk };
      if (
        !Number.isFinite(mergedRisk.maxSameDirectionPositions) ||
        mergedRisk.maxSameDirectionPositions < 1 ||
        mergedRisk.maxSameDirectionPositions > 10
      ) {
        throw new Error('Max same-direction positions must be between 1 and 10');
      }
      mergedRisk.maxSameDirectionPositions = Math.round(mergedRisk.maxSameDirectionPositions);
      this.riskConfig = mergedRisk;
      this.db.saveRiskConfig(this.riskConfig);
    }

    let timersNeedReset = false;
    if (payload.strategy) {
      const mergedStrat = { ...this.strategyConfig, ...payload.strategy };
      if (
        !Number.isInteger(mergedStrat.scannerTopN) ||
        mergedStrat.scannerTopN < 3 ||
        mergedStrat.scannerTopN > 40
      ) {
        throw new Error('Top scan pairs (scannerTopN) must be an integer between 3 and 40');
      }
      if (
        mergedStrat.tp1RiskReward <= 0 ||
        mergedStrat.tp2RiskReward <= mergedStrat.tp1RiskReward ||
        mergedStrat.tp3RiskReward <= mergedStrat.tp2RiskReward
      ) {
        throw new Error('Take Profit R:R targets must satisfy 0 < TP1 < TP2 < TP3');
      }
      if (
        mergedStrat.tp1ClosePct < 10 ||
        mergedStrat.tp2ClosePct < 10 ||
        mergedStrat.tp1ClosePct + mergedStrat.tp2ClosePct > 90
      ) {
        throw new Error('TP1 and TP2 close percentages must be >= 10% and total <= 90%');
      }
      if (
        payload.strategy.scanIntervalSeconds !== undefined ||
        payload.strategy.newsRefreshMinutes !== undefined
      ) {
        timersNeedReset = true;
      }
      this.strategyConfig = mergedStrat;
      this.db.saveStrategyConfig(this.strategyConfig);
    }

    if (payload.mode && payload.mode !== this.mode) {
      if (
        (payload.mode === 'TESTNET' || payload.mode === 'LIVE') &&
        (!this.credentials.binanceApiKey || !this.credentials.binanceApiSecret)
      ) {
        throw new Error(`Binance API Key and Secret are required to switch to ${payload.mode}`);
      }
      if (payload.mode === 'LIVE' && !this.liveConfirmed) {
        throw new Error('Explicit LIVE trading confirmation is required before enabling LIVE mode');
      }
      this.mode = payload.mode;
      this.db.saveTradingMode(this.mode);
      this.broker = this.createBroker(this.mode);
      if (this.broker.reconcileStartup) {
        await this.broker.reconcileStartup();
      }
      this.log('WARN', 'Settings', `Switched trading mode to ${this.mode}`);
    }

    this.binanceClient.updateConfig({
      mode: this.mode,
      apiKey: this.credentials.binanceApiKey,
      apiSecret: this.credentials.binanceApiSecret,
      fapiBaseUrl: this.credentials.binanceFapiBaseUrl,
    });
    this.marketStream.updateEndpoint(this.mode, this.credentials.binanceFwsBaseUrl);
    this.telegram.updateCredentials(
      this.credentials.telegramBotToken,
      this.credentials.telegramChatId,
    );

    if (timersNeedReset) {
      this.scheduleTimers();
    }

    this.log('INFO', 'Settings', 'Updated bot risk, strategy, or credential settings');
    return this.getSettingsView();
  }

  private emitSnapshotUpdate(): void {
    void this.getDashboardSnapshot()
      .then((snapshot) => this.emit('snapshot', snapshot))
      .catch(() => undefined);
  }

  async getDashboardSnapshot(): Promise<DashboardSnapshot> {
    const positions = this.db.getOpenPositions(this.mode);
    const closedPositions = this.db.getClosedPositions(this.mode, 100);
    let account: AccountSummary;
    try {
      account = await this.broker.getAccountSummary(positions, this.riskConfig);
    } catch {
      const cap = this.riskConfig.maxAccountCapitalUsdt ?? 500;
      const stats = this.db.getTradeStats(this.mode);
      const marginUsed = positions.reduce((s, p) => s + p.isolatedMargin, 0);
      const unrealized = positions.reduce((s, p) => s + p.unrealizedPnl, 0);
      const wallet = cap + stats.netPnl;
      account = {
        mode: this.mode,
        walletBalance: wallet,
        availableBalance: Math.max(0, wallet - marginUsed),
        isolatedMarginUsed: marginUsed,
        unrealizedPnl: unrealized,
        totalEquity: wallet + unrealized,
        initialCapitalUsdt: cap,
        startingDayEquity: cap,
        dailyPnl: stats.netPnl + unrealized,
        dailyPnlPct: cap > 0 ? ((stats.netPnl + unrealized) / cap) * 100 : 0,
        dailyLossLimitPct: this.riskConfig.maxDailyLossPct,
        circuitBreakerTripped: false,
        totalTrades: stats.totalTrades,
        winRatePct: stats.winRatePct,
        profitFactor: stats.profitFactor,
      };
    }

    const nowDate = new Date();
    const dayStartMs = Date.UTC(
      nowDate.getUTCFullYear(),
      nowDate.getUTCMonth(),
      nowDate.getUTCDate(),
    );
    const dailySlLossCount = this.db.getDailySlLossCount(this.mode, dayStartMs);

    return {
      status: this.getBotStatus(),
      account: {
        ...account,
        dailySlLossCount,
        maxDailySlLosses: 2,
      },
      positions,
      closedPositions,
      pendingEntries: this.pendingEntries.listPublic(),
      scanner: this.scannerCandidates,
      signals: this.getOrderedSignals(),
      news: this.db.getRecentNews(60),
      trades: this.db.getRecentTrades(this.mode, 100),
      logs: this.db.getRecentLogs(100),
      settings: this.getSettingsView(),
    };
  }

  /**
   * 6-hour automated health check & self-healing watchdog:
   * detects stuck locks, WS disconnects, exchange drift, missing STOP_MARKET SLs,
   * news Black Swan false positives, and notifies Telegram with auto-repaired status.
   */
  async runHealthWatchdog(
    trigger: 'SCHEDULED' | 'STARTUP' | 'MANUAL' = 'MANUAL',
  ): Promise<{
    trigger: 'SCHEDULED' | 'STARTUP' | 'MANUAL';
    checkedAt: number;
    healthy: boolean;
    issuesFound: string[];
    fixesApplied: string[];
    openPositions: number;
    protectedStopLosses: number;
  }> {
    const now = Date.now();
    if (this.watchdogInProgress) {
      return {
        trigger,
        checkedAt: now,
        healthy: true,
        issuesFound: [],
        fixesApplied: [],
        openPositions: this.db.getOpenPositions(this.mode).length,
        protectedStopLosses: 0,
      };
    }

    this.watchdogInProgress = true;
    const issuesFound: string[] = [];
    const fixesApplied: string[] = [];

    try {
      // 1. Stuck async lock recovery
      if (
        this.scannerInProgress &&
        this.lastScanStartedAt > 0 &&
        now - this.lastScanStartedAt > 10 * 60_000
      ) {
        issuesFound.push('Scanner loop lock stuck > 10m');
        this.scannerInProgress = false;
        fixesApplied.push('Reset stuck scannerInProgress lock');
      }
      if (
        this.tickInProgress &&
        this.lastTickStartedAt > 0 &&
        now - this.lastTickStartedAt > 2 * 60_000
      ) {
        issuesFound.push('Position tick lock stuck > 2m');
        this.tickInProgress = false;
        fixesApplied.push('Reset stuck tickInProgress lock');
      }

      // 2. WebSocket market stream health check
      if (!this.marketStream.isConnected()) {
        issuesFound.push('Binance WebSocket stream disconnected');
        try {
          this.marketStream.stop();
          await this.marketStream.start();
          fixesApplied.push('Restarted Binance WebSocket market stream');
        } catch (err) {
          issuesFound.push(
            `WebSocket restart failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }

      // 3. Exchange filters check
      if (this.exchangeFilters.size === 0) {
        issuesFound.push('Exchange symbol precision filters empty');
        try {
          this.exchangeFilters = await this.binanceClient.getExchangeFilters();
          this.perpetualSymbols = new Set(this.exchangeFilters.keys());
          if (this.exchangeFilters.size > 0) {
            fixesApplied.push(`Reloaded ${this.exchangeFilters.size} exchange symbol filters`);
          }
        } catch {
          // Will retry next scan/watchdog cycle
        }
      }

      // 4. Exchange vs DB reconciliation
      if (
        this.mode !== 'PAPER' &&
        this.broker.reconcileStartup &&
        !this.binanceClient.isSignedRateLimited()
      ) {
        const beforeOpen = this.db.getOpenPositions(this.mode).length;
        try {
          await this.broker.reconcileStartup();
          const afterOpen = this.db.getOpenPositions(this.mode).length;
          if (afterOpen !== beforeOpen) {
            issuesFound.push(`Exchange position drift (${beforeOpen} -> ${afterOpen})`);
            fixesApplied.push('Synced DB positions with Binance exchange');
            this.emitSnapshotUpdate();
          }
        } catch (err) {
          issuesFound.push(
            `Exchange reconciliation error: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }

      // 5. Verify STOP_MARKET SL order exists on exchange for every OPEN position
      const openPositions = this.db.getOpenPositions(this.mode);
      let protectedStopLosses = 0;
      if (openPositions.length > 0 && this.mode === 'PAPER') {
        protectedStopLosses = openPositions.length;
      } else if (
        openPositions.length > 0 &&
        this.broker.verifyAndRepairStopLoss &&
        !this.binanceClient.isSignedRateLimited()
      ) {
        let openSlIds: Set<string> | undefined;
        try {
          const openOrders = await this.binanceClient.getOpenOrders();
          openSlIds = new Set(
            openOrders
              .filter((o) => o.type === 'STOP_MARKET')
              .map((o) => o.orderId),
          );
        } catch {
          // Proceed checking local slOrderId presence if openOrders query fails
        }

        for (const pos of openPositions) {
          const curPx = this.marketStream.getMarkPrice(pos.symbol) ?? pos.markPrice;
          const filter = this.getFilter(pos.symbol, curPx);
          const status = await this.broker.verifyAndRepairStopLoss(
            pos,
            filter,
            curPx,
            openSlIds,
          );
          if (status === 'OK') {
            protectedStopLosses += 1;
          } else if (status === 'REPAIRED') {
            protectedStopLosses += 1;
            issuesFound.push(`Missing STOP_MARKET SL on ${pos.symbol}`);
            fixesApplied.push(`Re-placed STOP_MARKET SL on ${pos.symbol} @ ${pos.stopLoss}`);
          } else if (status === 'SL_ALREADY_BREACHED') {
            issuesFound.push(`${pos.symbol} markPrice ${curPx} already past SL ${pos.stopLoss}`);
            await this.closePositionInternal(
              pos,
              'CLOSE_SL',
              curPx,
              `Watchdog emergency SL close at ${curPx}`,
            );
            fixesApplied.push(`Closed breached ${pos.symbol} position at ${curPx}`);
          } else {
            issuesFound.push(
              `Unable to place STOP_MARKET SL on ${pos.symbol} (2s local monitor active)`,
            );
          }
        }
      }

      // 6. News hygiene & stale feed refresh
      const newsCleanup = this.db.sanitizeStoredNews();
      if (newsCleanup.deletedNonCrypto > 0 || newsCleanup.fixedBlackSwans > 0) {
        issuesFound.push(
          `News hygiene drift (${newsCleanup.deletedNonCrypto} non-crypto, ${newsCleanup.fixedBlackSwans} false Black Swan)`,
        );
        fixesApplied.push('Sanitized stored news & downgraded false Black Swans');
      }
      if (!this.lastNewsRefreshAt || now - this.lastNewsRefreshAt > 30 * 60_000) {
        await this.refreshNews();
      }

      // 7. Circuit breaker & summary check
      const finalOpen = this.db.getOpenPositions(this.mode);
      const account = await this.broker.getAccountSummary(finalOpen, this.riskConfig);
      if (account.circuitBreakerTripped && this.running) {
        this.running = false;
        issuesFound.push(`Circuit breaker tripped (${account.dailyPnlPct.toFixed(2)}%) while running`);
        fixesApplied.push('Paused auto-trading to enforce Daily Loss Guard');
      }

      const healthy = issuesFound.length === 0 || fixesApplied.length >= issuesFound.length;
      const statusLabel =
        issuesFound.length === 0
          ? 'ALL HEALTHY'
          : healthy
            ? `AUTO-REPAIRED (${fixesApplied.length}/${issuesFound.length})`
            : `ATTENTION NEEDED (${fixesApplied.length}/${issuesFound.length} fixed)`;

      this.log(
        issuesFound.length === 0 ? 'INFO' : healthy ? 'SUCCESS' : 'WARN',
        'Watchdog',
        `[${trigger}] 6H Health Check: ${statusLabel} | Equity ${account.totalEquity.toFixed(2)} USDT | Open ${finalOpen.length} (SL protected: ${protectedStopLosses})`,
        issuesFound.length > 0 ? { issuesFound, fixesApplied } : null,
      );

      const shouldNotifyTelegram =
        trigger === 'SCHEDULED' ||
        trigger === 'MANUAL' ||
        issuesFound.length > 0;

      if (shouldNotifyTelegram) {
        const lines = [
          `Trigger: ${trigger} | Status: ${statusLabel}`,
          `Engine: ${this.running ? 'RUNNING' : 'PAUSED'} (${this.mode}) | WS: ${this.marketStream.isConnected() ? 'Connected' : 'Disconnected'}`,
          `Equity: $${account.totalEquity.toFixed(2)} | Daily PnL: ${account.dailyPnl >= 0 ? '+' : ''}$${account.dailyPnl.toFixed(2)} (${account.dailyPnlPct.toFixed(2)}%)`,
          `Win Rate: ${account.winRatePct.toFixed(1)}% | PF: ${account.profitFactor.toFixed(2)} | Open: ${finalOpen.length} (SL: ${protectedStopLosses})`,
        ];
        if (issuesFound.length > 0) {
          lines.push(`Issues: ${issuesFound.join('; ')}`);
        }
        if (fixesApplied.length > 0) {
          lines.push(`Auto-Fixed: ${fixesApplied.join('; ')}`);
        }
        void this.telegram.sendAlert('6H WATCHDOG HEALTH CHECK', lines);
      }

      this.lastWatchdogAt = now;
      if (fixesApplied.length > 0) {
        this.emitSnapshotUpdate();
      }

      return {
        trigger,
        checkedAt: now,
        healthy,
        issuesFound,
        fixesApplied,
        openPositions: finalOpen.length,
        protectedStopLosses,
      };
    } finally {
      this.watchdogInProgress = false;
    }
  }
}
