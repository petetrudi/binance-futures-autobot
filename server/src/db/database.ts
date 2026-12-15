import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  DEFAULT_POLYMARKET_CONFIG,
  DEFAULT_RISK_CONFIG,
  DEFAULT_STRATEGY_CONFIG,
  type LogLevel,
  type NewsItem,
  type PolymarketConfig,
  type PolymarketLog,
  type PolymarketMarket,
  type PolymarketOutcomeSide,
  type PolymarketPosition,
  type PolymarketStrategyType,
  type PolymarketTrade,
  type PolymarketTradeAction,
  type PolymarketWatchItem,
  type Position,
  type RiskConfig,
  type StrategyConfig,
  type SystemLog,
  type TradeAction,
  type TradeRecord,
  type TradeSignal,
  type TradingMode,
} from '@bot/shared';
import { isCryptoRelevantArticle } from '../news/newsFetcher.js';
import {
  analyzeArticleLexicon,
  hasBlackSwanTriggerKeyword,
  shouldSuppressBlackSwan,
} from '../news/sentimentAnalyzer.js';

export interface PaperAccountRow {
  balance: number;
  startingDayEquity: number;
  dayKey: string;
  updatedAt: number;
}

export interface StoredPinRecord {
  salt: string;
  hash: string;
  source: 'default' | 'env' | 'custom';
  envDigest?: string;
  updatedAt: number;
}

function utcDayKey(ts = Date.now()): string {
  return new Date(ts).toISOString().slice(0, 10);
}

function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export class BotDatabase {
  private readonly db: DatabaseSync;

  constructor(dbPath = path.resolve(process.cwd(), '..', 'data', 'bot.sqlite')) {
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.initSchema();
    this.seedDefaults();
  }

  private initSchema(): void {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;

      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS paper_account (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        balance REAL NOT NULL,
        starting_day_equity REAL NOT NULL,
        day_key TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS positions (
        id TEXT PRIMARY KEY,
        mode TEXT NOT NULL,
        symbol TEXT NOT NULL,
        side TEXT NOT NULL,
        status TEXT NOT NULL,
        entry_price REAL NOT NULL,
        mark_price REAL NOT NULL,
        quantity REAL NOT NULL,
        remaining_quantity REAL NOT NULL,
        leverage INTEGER NOT NULL,
        isolated_margin REAL NOT NULL,
        stop_loss REAL NOT NULL,
        take_profit_1 REAL NOT NULL,
        take_profit_2 REAL NOT NULL,
        take_profit_3 REAL NOT NULL DEFAULT 0,
        tp1_hit INTEGER NOT NULL DEFAULT 0,
        tp2_hit INTEGER NOT NULL DEFAULT 0,
        trailing_active INTEGER NOT NULL DEFAULT 0,
        peak_price REAL NOT NULL,
        entry_atr REAL NOT NULL,
        liquidation_price REAL NOT NULL,
        unrealized_pnl REAL NOT NULL DEFAULT 0,
        realized_pnl REAL NOT NULL DEFAULT 0,
        fees_paid REAL NOT NULL DEFAULT 0,
        confidence REAL NOT NULL,
        entry_reasons_json TEXT NOT NULL,
        close_reason TEXT,
        sl_order_id TEXT,
        tp_order_id TEXT,
        opened_at INTEGER NOT NULL,
        closed_at INTEGER
      );

      CREATE INDEX IF NOT EXISTS idx_positions_mode_status ON positions (mode, status);

      CREATE TABLE IF NOT EXISTS trades (
        id TEXT PRIMARY KEY,
        position_id TEXT NOT NULL,
        mode TEXT NOT NULL,
        symbol TEXT NOT NULL,
        side TEXT NOT NULL,
        action TEXT NOT NULL,
        price REAL NOT NULL,
        quantity REAL NOT NULL,
        notional REAL NOT NULL,
        fee REAL NOT NULL,
        realized_pnl REAL NOT NULL,
        reason TEXT NOT NULL,
        exchange_order_id TEXT,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_trades_mode_time ON trades (mode, created_at DESC);

      CREATE TABLE IF NOT EXISTS signals (
        id TEXT PRIMARY KEY,
        symbol TEXT NOT NULL,
        action TEXT NOT NULL,
        regime TEXT NOT NULL,
        technical_score REAL NOT NULL,
        news_score REAL NOT NULL,
        composite_score REAL NOT NULL,
        confidence REAL NOT NULL,
        entry_price REAL NOT NULL,
        stop_loss REAL NOT NULL,
        take_profit_1 REAL NOT NULL,
        take_profit_2 REAL NOT NULL,
        take_profit_3 REAL NOT NULL DEFAULT 0,
        risk_reward REAL NOT NULL,
        executed INTEGER NOT NULL DEFAULT 0,
        reasons_json TEXT NOT NULL,
        veto_reasons_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_signals_time ON signals (created_at DESC);

      CREATE TABLE IF NOT EXISTS news_items (
        id TEXT PRIMARY KEY,
        url_hash TEXT UNIQUE NOT NULL,
        source TEXT NOT NULL,
        title TEXT NOT NULL,
        url TEXT NOT NULL,
        published_at INTEGER NOT NULL,
        symbols_json TEXT NOT NULL,
        sentiment TEXT NOT NULL,
        score REAL NOT NULL,
        impact TEXT NOT NULL,
        is_black_swan INTEGER NOT NULL DEFAULT 0,
        summary TEXT NOT NULL,
        analysis_source TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_news_published ON news_items (published_at DESC);

      CREATE TABLE IF NOT EXISTS system_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        level TEXT NOT NULL,
        module TEXT NOT NULL,
        message TEXT NOT NULL,
        meta_json TEXT,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS pm_account (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        balance REAL NOT NULL,
        initial_balance REAL NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS pm_positions (
        id TEXT PRIMARY KEY,
        market_id TEXT NOT NULL,
        slug TEXT NOT NULL,
        question TEXT NOT NULL,
        outcome TEXT NOT NULL,
        token_id TEXT NOT NULL,
        status TEXT NOT NULL,
        strategy_type TEXT NOT NULL,
        entry_price REAL NOT NULL,
        mark_price REAL NOT NULL,
        shares REAL NOT NULL,
        cost_usdt REAL NOT NULL,
        current_value_usdt REAL NOT NULL,
        unrealized_pnl REAL NOT NULL DEFAULT 0,
        realized_pnl REAL NOT NULL DEFAULT 0,
        fees_paid REAL NOT NULL DEFAULT 0,
        take_profit_price REAL NOT NULL,
        stop_loss_price REAL NOT NULL,
        edge_at_entry_pct REAL NOT NULL,
        confidence REAL NOT NULL,
        reasons_json TEXT NOT NULL,
        close_reason TEXT,
        end_date TEXT,
        opened_at INTEGER NOT NULL,
        closed_at INTEGER
      );

      CREATE INDEX IF NOT EXISTS idx_pm_positions_status ON pm_positions (status, opened_at DESC);

      CREATE TABLE IF NOT EXISTS pm_trades (
        id TEXT PRIMARY KEY,
        position_id TEXT NOT NULL,
        market_id TEXT NOT NULL,
        question TEXT NOT NULL,
        outcome TEXT NOT NULL,
        action TEXT NOT NULL,
        price REAL NOT NULL,
        shares REAL NOT NULL,
        notional_usdt REAL NOT NULL,
        fee_usdt REAL NOT NULL,
        realized_pnl REAL NOT NULL,
        reason TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_pm_trades_time ON pm_trades (created_at DESC);

      CREATE TABLE IF NOT EXISTS pm_signals (
        id TEXT PRIMARY KEY,
        market_id TEXT NOT NULL,
        question TEXT NOT NULL,
        strategy_type TEXT NOT NULL,
        recommended_side TEXT NOT NULL,
        market_yes_price REAL NOT NULL,
        fair_yes_prob REAL,
        edge_pct REAL NOT NULL,
        confidence REAL NOT NULL,
        executed INTEGER NOT NULL DEFAULT 0,
        reasons_json TEXT NOT NULL,
        veto_reasons_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_pm_signals_time ON pm_signals (created_at DESC);

      CREATE TABLE IF NOT EXISTS pm_logs (
        id TEXT PRIMARY KEY,
        level TEXT NOT NULL,
        message TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_pm_logs_time ON pm_logs (created_at DESC);

      CREATE TABLE IF NOT EXISTS pm_watchlist (
        market_id TEXT PRIMARY KEY,
        slug TEXT NOT NULL,
        question TEXT NOT NULL,
        added_at INTEGER NOT NULL
      );
    `);

    this.migrateColumns();
  }

  private migrateColumns(): void {
    const ensureColumn = (table: string, col: string, definition: string) => {
      const cols = this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
      if (!cols.some((c) => c.name === col)) {
        this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${definition}`);
      }
    };

    ensureColumn('positions', 'take_profit_3', 'REAL NOT NULL DEFAULT 0');
    ensureColumn('positions', 'tp2_hit', 'INTEGER NOT NULL DEFAULT 0');
    ensureColumn('signals', 'take_profit_3', 'REAL NOT NULL DEFAULT 0');

    this.db.exec(
      'UPDATE positions SET take_profit_3 = take_profit_2 WHERE take_profit_3 = 0 AND take_profit_2 > 0',
    );
    this.db.exec(
      'UPDATE signals SET take_profit_3 = take_profit_2 WHERE take_profit_3 = 0 AND take_profit_2 > 0',
    );
  }

  private seedDefaults(): void {
    const now = Date.now();
    this.ensureSetting('risk_config', DEFAULT_RISK_CONFIG, now);
    this.ensureSetting('strategy_config', DEFAULT_STRATEGY_CONFIG, now);
    this.ensureSetting('trading_mode', 'PAPER' as TradingMode, now);

    // Auto-migrate legacy aggressive settings to conservative low-risk defaults
    const currentRisk = this.getSetting<Partial<RiskConfig>>('risk_config', {});
    if (
      currentRisk.maxMarginPerTradePct === undefined ||
      currentRisk.maxMarginPerTradePct > 12 ||
      !currentRisk.maxAccountCapitalUsdt
    ) {
      this.saveRiskConfig({
        ...DEFAULT_RISK_CONFIG,
        ...currentRisk,
        defaultLeverage: Math.min(currentRisk.defaultLeverage ?? 2, 3),
        riskPerTradePct: Math.min(currentRisk.riskPerTradePct ?? 0.75, 1.0),
        maxMarginPerTradePct: 10,
        maxConcurrentPositions: Math.min(currentRisk.maxConcurrentPositions ?? 2, 2),
        maxDailyLossPct: Math.min(currentRisk.maxDailyLossPct ?? 3, 3),
        maxAccountCapitalUsdt: currentRisk.maxAccountCapitalUsdt ?? 500,
      });
    }

    const migratedSameDirCap = this.getSetting<boolean>('migrated_same_dir_cap', false);
    if (!migratedSameDirCap) {
      const latestRisk = this.getSetting<Partial<RiskConfig>>('risk_config', {});
      const targetConcurrent =
        latestRisk.maxConcurrentPositions ?? DEFAULT_RISK_CONFIG.maxConcurrentPositions;
      if (
        latestRisk.maxSameDirectionPositions === undefined ||
        latestRisk.maxSameDirectionPositions === 2
      ) {
        this.saveRiskConfig({
          ...DEFAULT_RISK_CONFIG,
          ...latestRisk,
          maxSameDirectionPositions: Math.max(4, targetConcurrent),
        });
      }
      this.setSetting('migrated_same_dir_cap', true);
    }

    const currentStrat = this.getSetting<Partial<StrategyConfig>>('strategy_config', {});
    const migratedScanner20 = this.getSetting<boolean>('migrated_scanner_top_20', false);
    const migratedConf65 = this.getSetting<boolean>('migrated_confidence_65', false);
    const needsScanner20Migration =
      !migratedScanner20 &&
      (currentStrat.scannerTopN === undefined || currentStrat.scannerTopN === 8);
    const needsConf65Migration =
      !migratedConf65 &&
      (currentStrat.minConfidence === undefined || currentStrat.minConfidence === 72);

    if (
      currentStrat.minConfidence === undefined ||
      needsConf65Migration ||
      currentStrat.tp3RiskReward === undefined ||
      currentStrat.tp1ClosePct === undefined ||
      currentStrat.tp2ClosePct === undefined ||
      needsScanner20Migration
    ) {
      this.saveStrategyConfig({
        ...DEFAULT_STRATEGY_CONFIG,
        ...currentStrat,
        minConfidence: needsConf65Migration
          ? DEFAULT_STRATEGY_CONFIG.minConfidence
          : (currentStrat.minConfidence ?? DEFAULT_STRATEGY_CONFIG.minConfidence),
        scannerTopN: needsScanner20Migration
          ? DEFAULT_STRATEGY_CONFIG.scannerTopN
          : (currentStrat.scannerTopN ?? DEFAULT_STRATEGY_CONFIG.scannerTopN),
        tp1RiskReward:
          currentStrat.tp1RiskReward === undefined || currentStrat.tp1RiskReward === 1.5
            ? DEFAULT_STRATEGY_CONFIG.tp1RiskReward
            : currentStrat.tp1RiskReward,
        tp2RiskReward:
          currentStrat.tp2RiskReward === undefined || currentStrat.tp2RiskReward === 2.8
            ? DEFAULT_STRATEGY_CONFIG.tp2RiskReward
            : currentStrat.tp2RiskReward,
        tp3RiskReward:
          currentStrat.tp3RiskReward ?? DEFAULT_STRATEGY_CONFIG.tp3RiskReward,
        tp1ClosePct: currentStrat.tp1ClosePct ?? DEFAULT_STRATEGY_CONFIG.tp1ClosePct,
        tp2ClosePct: currentStrat.tp2ClosePct ?? DEFAULT_STRATEGY_CONFIG.tp2ClosePct,
      });
    }
    if (!migratedScanner20) {
      this.setSetting('migrated_scanner_top_20', true);
    }
    if (!migratedConf65) {
      this.setSetting('migrated_confidence_65', true);
    }

    const migratedLeadGuard = this.getSetting<boolean>('migrated_lead_trader_guard_v1', false);
    if (!migratedLeadGuard) {
      const latestRisk = this.getSetting<Partial<RiskConfig>>('risk_config', {});
      this.saveRiskConfig({
        ...DEFAULT_RISK_CONFIG,
        ...latestRisk,
        maxConcurrentPositions: Math.min(
          latestRisk.maxConcurrentPositions ?? DEFAULT_RISK_CONFIG.maxConcurrentPositions,
          5,
        ),
        maxSameDirectionPositions: Math.min(
          latestRisk.maxSameDirectionPositions ?? DEFAULT_RISK_CONFIG.maxSameDirectionPositions,
          3,
        ),
        maxDailyLossPct: Math.min(
          latestRisk.maxDailyLossPct ?? DEFAULT_RISK_CONFIG.maxDailyLossPct,
          5,
        ),
      });

      const latestStrat = this.getSetting<Partial<StrategyConfig>>('strategy_config', {});
      this.saveStrategyConfig({
        ...DEFAULT_STRATEGY_CONFIG,
        ...latestStrat,
        minConfidence:
          latestStrat.minConfidence === undefined || latestStrat.minConfidence > 65
            ? DEFAULT_STRATEGY_CONFIG.minConfidence
            : latestStrat.minConfidence,
        minVolume24hUsdt:
          latestStrat.minVolume24hUsdt === undefined || latestStrat.minVolume24hUsdt >= 20_000_000
            ? DEFAULT_STRATEGY_CONFIG.minVolume24hUsdt
            : latestStrat.minVolume24hUsdt,
      });
      this.setSetting('migrated_lead_trader_guard_v1', true);
    }

    const migratedCooldown90 = this.getSetting<boolean>('migrated_sl_cooldown_90', false);
    if (!migratedCooldown90) {
      const latestRisk = this.getSetting<Partial<RiskConfig>>('risk_config', {});
      if (
        latestRisk.symbolCooldownMinutes === undefined ||
        latestRisk.symbolCooldownMinutes < 90
      ) {
        this.saveRiskConfig({
          ...DEFAULT_RISK_CONFIG,
          ...latestRisk,
          symbolCooldownMinutes: DEFAULT_RISK_CONFIG.symbolCooldownMinutes,
        });
      }
      this.setSetting('migrated_sl_cooldown_90', true);
    }

    // Always sanitize stored news against updated Black Swan suppression rules on startup
    this.sanitizeStoredNews();

    const fixedHypeAnomaly = this.getSetting<boolean>('migrated_fix_hype_anomaly_v1', false);
    if (!fixedHypeAnomaly) {
      const hypeRow = this.db
        .prepare(
          `SELECT id, entry_price, mark_price, quantity, realized_pnl, fees_paid, closed_at
           FROM positions
           WHERE mode = 'TESTNET'
             AND symbol = 'HYPEUSDT'
             AND side = 'SHORT'
             AND status = 'CLOSED'
             AND mark_price >= 95
             AND realized_pnl <= -25
             AND close_reason = 'Reconciled closed on exchange'
           ORDER BY closed_at DESC
           LIMIT 1`,
        )
        .get() as
        | {
            id: string;
            entry_price: number;
            mark_price: number;
            quantity: number;
            realized_pnl: number;
            fees_paid: number;
            closed_at: number | null;
          }
        | undefined;

      if (hypeRow) {
        const correctedExitPrice = 57.551; // Exact Binance Testnet HYPEUSDT market price at 2026-12-03 19:10:23 WIB
        const qty = Number(hypeRow.quantity);
        const entryPrice = Number(hypeRow.entry_price);
        const openFee = Number(hypeRow.fees_paid);
        const oldTotalRealized = Number(hypeRow.realized_pnl);
        const riskCfg = this.getRiskConfig();
        const closeFee = correctedExitPrice * qty * (riskCfg.takerFeePct / 100);
        const closeGross = (entryPrice - correctedExitPrice) * qty;
        const closeNet = closeGross - closeFee;
        const newTotalRealized = closeNet - openFee;
        const newTotalFees = openFee + closeFee;
        const delta = newTotalRealized - oldTotalRealized;

        this.db
          .prepare(
            `UPDATE positions
             SET mark_price = ?, realized_pnl = ?, fees_paid = ?, close_reason = ?
             WHERE id = ?`,
          )
          .run(
            correctedExitPrice,
            newTotalRealized,
            newTotalFees,
            'Reconciled closed at 57.551 (Testnet 100.000 glitch corrected)',
            hypeRow.id,
          );

        this.db
          .prepare(
            `UPDATE trades
             SET price = ?, notional = ?, fee = ?, realized_pnl = ?, reason = ?
             WHERE position_id = ? AND action != 'OPEN'`,
          )
          .run(
            correctedExitPrice,
            correctedExitPrice * qty,
            closeFee,
            closeNet,
            'Corrected from Binance Testnet 100.000 close anomaly (actual market 57.551)',
            hypeRow.id,
          );

        // Cancel out the artificial Testnet wallet drop on baseline & post-glitch daily anchor
        const baseline = this.getExchangeBaselineWallet('TESTNET');
        if (baseline !== null) {
          this.saveExchangeBaselineWallet('TESTNET', baseline - delta);
        }

        const anchorRow = this.db
          .prepare('SELECT value_json, updated_at FROM settings WHERE key = ?')
          .get('exchange_day_anchor_TESTNET') as
          | { value_json: string; updated_at: number }
          | undefined;
        if (anchorRow && hypeRow.closed_at && anchorRow.updated_at >= hypeRow.closed_at) {
          const parsedAnchor = JSON.parse(anchorRow.value_json) as {
            dayKey: string;
            equity: number;
          };
          this.saveExchangeDayAnchor('TESTNET', {
            ...parsedAnchor,
            equity: parsedAnchor.equity + delta,
          });
        }
      }

      this.setSetting('migrated_fix_hype_anomaly_v1', true);
    }

    const migratedLossProtectionV4 = this.getSetting<boolean>('migrated_loss_protection_v4', false);
    if (!migratedLossProtectionV4) {
      const latestRisk = this.getSetting<Partial<RiskConfig>>('risk_config', {});
      this.saveRiskConfig({
        ...DEFAULT_RISK_CONFIG,
        ...latestRisk,
        riskPerTradePct:
          latestRisk.riskPerTradePct !== undefined && latestRisk.riskPerTradePct < 0.75
            ? latestRisk.riskPerTradePct
            : DEFAULT_RISK_CONFIG.riskPerTradePct,
      });

      const latestStrat = this.getSetting<Partial<StrategyConfig>>('strategy_config', {});
      this.saveStrategyConfig({
        ...DEFAULT_STRATEGY_CONFIG,
        ...latestStrat,
        minConfidence: Math.max(latestStrat.minConfidence ?? 0, DEFAULT_STRATEGY_CONFIG.minConfidence),
        stopLossAtrMultiplier: Math.max(
          latestStrat.stopLossAtrMultiplier ?? 0,
          DEFAULT_STRATEGY_CONFIG.stopLossAtrMultiplier,
        ),
        tp1RiskReward:
          latestStrat.tp1RiskReward === undefined || latestStrat.tp1RiskReward <= 1.0
            ? DEFAULT_STRATEGY_CONFIG.tp1RiskReward
            : latestStrat.tp1RiskReward,
        tp2RiskReward:
          latestStrat.tp2RiskReward === undefined || latestStrat.tp2RiskReward <= 1.8
            ? DEFAULT_STRATEGY_CONFIG.tp2RiskReward
            : latestStrat.tp2RiskReward,
        tp3RiskReward:
          latestStrat.tp3RiskReward === undefined || latestStrat.tp3RiskReward <= 3.0
            ? DEFAULT_STRATEGY_CONFIG.tp3RiskReward
            : latestStrat.tp3RiskReward,
        tp1ClosePct:
          latestStrat.tp1ClosePct === undefined || latestStrat.tp1ClosePct >= 50
            ? DEFAULT_STRATEGY_CONFIG.tp1ClosePct
            : latestStrat.tp1ClosePct,
        tp2ClosePct:
          latestStrat.tp2ClosePct === undefined || latestStrat.tp2ClosePct <= 30
            ? DEFAULT_STRATEGY_CONFIG.tp2ClosePct
            : latestStrat.tp2ClosePct,
      });
      this.setSetting('migrated_loss_protection_v4', true);
    }

    const migratedSniperDynamicV5 = this.getSetting<boolean>('migrated_sniper_dynamic_v5', false);
    if (!migratedSniperDynamicV5) {
      const latestRisk = this.getSetting<Partial<RiskConfig>>('risk_config', {});
      this.saveRiskConfig({
        ...DEFAULT_RISK_CONFIG,
        ...latestRisk,
        defaultLeverage: DEFAULT_RISK_CONFIG.defaultLeverage,
        riskPerTradePct: DEFAULT_RISK_CONFIG.riskPerTradePct,
        maxMarginPerTradePct: DEFAULT_RISK_CONFIG.maxMarginPerTradePct,
        maxConcurrentPositions: DEFAULT_RISK_CONFIG.maxConcurrentPositions,
        maxSameDirectionPositions: DEFAULT_RISK_CONFIG.maxSameDirectionPositions,
      });

      const latestStrat = this.getSetting<Partial<StrategyConfig>>('strategy_config', {});
      this.saveStrategyConfig({
        ...DEFAULT_STRATEGY_CONFIG,
        ...latestStrat,
        minVolume24hUsdt: DEFAULT_STRATEGY_CONFIG.minVolume24hUsdt,
        scannerTopN: DEFAULT_STRATEGY_CONFIG.scannerTopN,
        minConfidence: DEFAULT_STRATEGY_CONFIG.minConfidence,
        minAdx: DEFAULT_STRATEGY_CONFIG.minAdx,
        stopLossAtrMultiplier: DEFAULT_STRATEGY_CONFIG.stopLossAtrMultiplier,
        tp1RiskReward: DEFAULT_STRATEGY_CONFIG.tp1RiskReward,
        tp2RiskReward: DEFAULT_STRATEGY_CONFIG.tp2RiskReward,
        tp3RiskReward: DEFAULT_STRATEGY_CONFIG.tp3RiskReward,
        tp1ClosePct: DEFAULT_STRATEGY_CONFIG.tp1ClosePct,
        tp2ClosePct: DEFAULT_STRATEGY_CONFIG.tp2ClosePct,
      });
      this.setSetting('migrated_sniper_dynamic_v5', true);
    }

    const migratedHighWinrateV9 = this.getSetting<boolean>('migrated_high_winrate_v9', false);
    if (!migratedHighWinrateV9) {
      const latestStrat = this.getSetting<Partial<StrategyConfig>>('strategy_config', {});
      this.saveStrategyConfig({
        ...DEFAULT_STRATEGY_CONFIG,
        ...latestStrat,
        stopLossAtrMultiplier: DEFAULT_STRATEGY_CONFIG.stopLossAtrMultiplier,
        tp1RiskReward: DEFAULT_STRATEGY_CONFIG.tp1RiskReward,
        tp2RiskReward: DEFAULT_STRATEGY_CONFIG.tp2RiskReward,
        tp3RiskReward: DEFAULT_STRATEGY_CONFIG.tp3RiskReward,
        tp1ClosePct: DEFAULT_STRATEGY_CONFIG.tp1ClosePct,
        tp2ClosePct: DEFAULT_STRATEGY_CONFIG.tp2ClosePct,
        trailingAtrMultiplier: DEFAULT_STRATEGY_CONFIG.trailingAtrMultiplier,
      });
      this.setSetting('migrated_high_winrate_v9', true);
    }

    const existingPaper = this.db
      .prepare('SELECT id, balance FROM paper_account WHERE id = 1')
      .get() as { id: number; balance: number } | undefined;
    if (!existingPaper) {
      this.db
        .prepare(
          'INSERT INTO paper_account (id, balance, starting_day_equity, day_key, updated_at) VALUES (1, ?, ?, ?, ?)',
        )
        .run(500, 500, utcDayKey(now), now);
      this.ensureSetting('paper_initial_balance', 500, now);
    } else if (existingPaper.balance === 10_000) {
      this.db
        .prepare(
          'UPDATE paper_account SET balance = 500, starting_day_equity = 500 WHERE id = 1',
        )
        .run();
      this.setSetting('paper_initial_balance', 500);
    }
    this.ensureSetting('paper_initial_balance', existingPaper ? existingPaper.balance : 500, now);

    // Seed isolated Polymarket PAPER account & config
    this.ensureSetting('polymarket_config', DEFAULT_POLYMARKET_CONFIG, now);
    const existingPmAccount = this.db
      .prepare('SELECT id FROM pm_account WHERE id = 1')
      .get() as { id: number } | undefined;
    if (!existingPmAccount) {
      this.db
        .prepare(
          'INSERT INTO pm_account (id, balance, initial_balance, updated_at) VALUES (1, ?, ?, ?)',
        )
        .run(500, 500, now);
    }

    const migratedCycle8TuningV6 = this.getSetting<boolean>('migrated_cycle8_tuning_v6', false);
    if (!migratedCycle8TuningV6) {
      const latestRisk = this.getSetting<Partial<RiskConfig>>('risk_config', {});
      if (latestRisk.maxConcurrentPositions !== undefined && latestRisk.maxConcurrentPositions > 3) {
        this.saveRiskConfig({
          ...DEFAULT_RISK_CONFIG,
          ...latestRisk,
          maxConcurrentPositions: 3,
        });
      }

      const latestPmConfig = this.getSetting<Partial<PolymarketConfig>>('polymarket_config', {});
      this.savePmConfig({
        ...DEFAULT_POLYMARKET_CONFIG,
        ...latestPmConfig,
        takeProfitPct: DEFAULT_POLYMARKET_CONFIG.takeProfitPct,
        stopLossPct: DEFAULT_POLYMARKET_CONFIG.stopLossPct,
      });

      const pmTradesCountRow = this.db
        .prepare('SELECT COUNT(*) AS cnt FROM pm_trades')
        .get() as { cnt: number };
      if ((pmTradesCountRow?.cnt ?? 0) > 0) {
        this.resetPmPaperAccount(500);
      }

      this.setSetting('migrated_cycle8_tuning_v6', true);
    }
  }

  private ensureSetting<T>(key: string, value: T, now: number): void {
    const row = this.db
      .prepare('SELECT key FROM settings WHERE key = ?')
      .get(key);
    if (!row) {
      this.db
        .prepare(
          'INSERT INTO settings (key, value_json, updated_at) VALUES (?, ?, ?)',
        )
        .run(key, JSON.stringify(value), now);
    }
  }

  private getSetting<T>(key: string, fallback: T): T {
    const row = this.db
      .prepare('SELECT value_json FROM settings WHERE key = ?')
      .get(key) as { value_json: string } | undefined;
    return row ? safeJsonParse<T>(row.value_json, fallback) : fallback;
  }

  private setSetting<T>(key: string, value: T): void {
    this.db
      .prepare(
        `INSERT INTO settings (key, value_json, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
      )
      .run(key, JSON.stringify(value), Date.now());
  }

  getRiskConfig(): RiskConfig {
    return {
      ...DEFAULT_RISK_CONFIG,
      ...this.getSetting<Partial<RiskConfig>>('risk_config', DEFAULT_RISK_CONFIG),
    };
  }

  saveRiskConfig(config: RiskConfig): void {
    this.setSetting('risk_config', config);
  }

  getStrategyConfig(): StrategyConfig {
    return {
      ...DEFAULT_STRATEGY_CONFIG,
      ...this.getSetting<Partial<StrategyConfig>>(
        'strategy_config',
        DEFAULT_STRATEGY_CONFIG,
      ),
    };
  }

  saveStrategyConfig(config: StrategyConfig): void {
    this.setSetting('strategy_config', config);
  }

  getTradingMode(): TradingMode {
    return this.getSetting<TradingMode>('trading_mode', 'PAPER');
  }

  saveTradingMode(mode: TradingMode): void {
    this.setSetting('trading_mode', mode);
  }

  getPinRecord(): StoredPinRecord | null {
    return this.getSetting<StoredPinRecord | null>('dashboard_pin', null);
  }

  savePinRecord(record: StoredPinRecord): void {
    this.setSetting('dashboard_pin', record);
  }

  getGeminiCallTimestamps(): number[] {
    const raw = this.getSetting<number[]>('gemini_call_timestamps', []);
    if (!Array.isArray(raw)) return [];
    const cutoff = Date.now() - 24 * 3_600_000;
    return raw.filter((ts) => typeof ts === 'number' && Number.isFinite(ts) && ts >= cutoff);
  }

  saveGeminiCallTimestamps(timestamps: number[]): void {
    const cutoff = Date.now() - 24 * 3_600_000;
    const pruned = timestamps.filter(
      (ts) => typeof ts === 'number' && Number.isFinite(ts) && ts >= cutoff,
    );
    this.setSetting('gemini_call_timestamps', pruned);
  }

  getPaperAccount(): PaperAccountRow {
    const row = this.db
      .prepare(
        'SELECT balance, starting_day_equity, day_key, updated_at FROM paper_account WHERE id = 1',
      )
      .get() as {
      balance: number;
      starting_day_equity: number;
      day_key: string;
      updated_at: number;
    };
    return {
      balance: row.balance,
      startingDayEquity: row.starting_day_equity,
      dayKey: row.day_key,
      updatedAt: row.updated_at,
    };
  }

  updatePaperAccount(
    balance: number,
    startingDayEquity?: number,
    dayKey = utcDayKey(),
  ): void {
    const current = this.getPaperAccount();
    this.db
      .prepare(
        'UPDATE paper_account SET balance = ?, starting_day_equity = ?, day_key = ?, updated_at = ? WHERE id = 1',
      )
      .run(
        balance,
        startingDayEquity ?? current.startingDayEquity,
        dayKey,
        Date.now(),
      );
  }

  getPaperInitialBalance(): number {
    return this.getSetting<number>('paper_initial_balance', 500);
  }

  getExchangeDayAnchor(
    mode: TradingMode,
  ): { dayKey: string; equity: number } | null {
    return this.getSetting<{ dayKey: string; equity: number } | null>(
      `exchange_day_anchor_${mode}`,
      null,
    );
  }

  saveExchangeDayAnchor(
    mode: TradingMode,
    anchor: { dayKey: string; equity: number },
  ): void {
    this.setSetting(`exchange_day_anchor_${mode}`, anchor);
  }

  getExchangeBaselineWallet(mode: TradingMode): number | null {
    return this.getSetting<number | null>(`exchange_baseline_wallet_${mode}`, null);
  }

  saveExchangeBaselineWallet(mode: TradingMode, walletBalance: number): void {
    this.setSetting(`exchange_baseline_wallet_${mode}`, walletBalance);
  }

  resetPaperAccount(initialBalance = 500): void {
    const now = Date.now();
    this.db.prepare("DELETE FROM trades WHERE mode = 'PAPER'").run();
    this.db.prepare("DELETE FROM positions WHERE mode = 'PAPER'").run();
    this.setSetting('paper_initial_balance', initialBalance);
    this.db
      .prepare(
        'UPDATE paper_account SET balance = ?, starting_day_equity = ?, day_key = ?, updated_at = ? WHERE id = 1',
      )
      .run(initialBalance, initialBalance, utcDayKey(now), now);
  }

  private mapPositionRow(row: Record<string, unknown>): Position {
    return {
      id: String(row.id),
      mode: row.mode as TradingMode,
      symbol: String(row.symbol),
      side: row.side as 'LONG' | 'SHORT',
      status: row.status as 'OPEN' | 'CLOSED',
      entryPrice: Number(row.entry_price),
      markPrice: Number(row.mark_price),
      quantity: Number(row.quantity),
      remainingQuantity: Number(row.remaining_quantity),
      leverage: Number(row.leverage),
      isolatedMargin: Number(row.isolated_margin),
      stopLoss: Number(row.stop_loss),
      takeProfit1: Number(row.take_profit_1),
      takeProfit2: Number(row.take_profit_2),
      takeProfit3: Number(row.take_profit_3) || Number(row.take_profit_2),
      tp1Hit: Number(row.tp1_hit) === 1,
      tp2Hit: Number(row.tp2_hit) === 1,
      trailingActive: Number(row.trailing_active) === 1,
      peakPrice: Number(row.peak_price),
      entryAtr: Number(row.entry_atr),
      liquidationPrice: Number(row.liquidation_price),
      unrealizedPnl: Number(row.unrealized_pnl),
      realizedPnl: Number(row.realized_pnl),
      feesPaid: Number(row.fees_paid),
      confidence: Number(row.confidence),
      entryReasons: safeJsonParse<string[]>(
        row.entry_reasons_json as string,
        [],
      ),
      closeReason: (row.close_reason as string | null) ?? null,
      slOrderId: (row.sl_order_id as string | null) ?? null,
      tpOrderId: (row.tp_order_id as string | null) ?? null,
      openedAt: Number(row.opened_at),
      closedAt: row.closed_at !== null ? Number(row.closed_at) : null,
    };
  }

  upsertPosition(pos: Position): void {
    this.db
      .prepare(
        `INSERT INTO positions (
          id, mode, symbol, side, status, entry_price, mark_price, quantity, remaining_quantity,
          leverage, isolated_margin, stop_loss, take_profit_1, take_profit_2, take_profit_3,
          tp1_hit, tp2_hit, trailing_active, peak_price, entry_atr, liquidation_price, unrealized_pnl,
          realized_pnl, fees_paid, confidence, entry_reasons_json, close_reason,
          sl_order_id, tp_order_id, opened_at, closed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          status = excluded.status,
          mark_price = excluded.mark_price,
          remaining_quantity = excluded.remaining_quantity,
          isolated_margin = excluded.isolated_margin,
          stop_loss = excluded.stop_loss,
          tp1_hit = excluded.tp1_hit,
          tp2_hit = excluded.tp2_hit,
          trailing_active = excluded.trailing_active,
          peak_price = excluded.peak_price,
          unrealized_pnl = excluded.unrealized_pnl,
          realized_pnl = excluded.realized_pnl,
          fees_paid = excluded.fees_paid,
          close_reason = excluded.close_reason,
          sl_order_id = excluded.sl_order_id,
          tp_order_id = excluded.tp_order_id,
          closed_at = excluded.closed_at`,
      )
      .run(
        pos.id,
        pos.mode,
        pos.symbol,
        pos.side,
        pos.status,
        pos.entryPrice,
        pos.markPrice,
        pos.quantity,
        pos.remainingQuantity,
        pos.leverage,
        pos.isolatedMargin,
        pos.stopLoss,
        pos.takeProfit1,
        pos.takeProfit2,
        pos.takeProfit3,
        pos.tp1Hit ? 1 : 0,
        pos.tp2Hit ? 1 : 0,
        pos.trailingActive ? 1 : 0,
        pos.peakPrice,
        pos.entryAtr,
        pos.liquidationPrice,
        pos.unrealizedPnl,
        pos.realizedPnl,
        pos.feesPaid,
        pos.confidence,
        JSON.stringify(pos.entryReasons ?? []),
        pos.closeReason ?? null,
        pos.slOrderId ?? null,
        pos.tpOrderId ?? null,
        pos.openedAt,
        pos.closedAt ?? null,
      );
  }

  getOpenPositions(mode: TradingMode): Position[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM positions WHERE mode = ? AND status = 'OPEN' ORDER BY opened_at DESC",
      )
      .all(mode) as Record<string, unknown>[];
    return rows.map((r) => this.mapPositionRow(r));
  }

  getClosedPositions(mode: TradingMode, limit = 100): Position[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM positions WHERE mode = ? AND status = 'CLOSED' ORDER BY COALESCE(closed_at, opened_at) DESC LIMIT ?",
      )
      .all(mode, limit) as Record<string, unknown>[];
    return rows.map((r) => this.mapPositionRow(r));
  }

  getPositionById(id: string): Position | null {
    const row = this.db
      .prepare('SELECT * FROM positions WHERE id = ?')
      .get(id) as Record<string, unknown> | undefined;
    return row ? this.mapPositionRow(row) : null;
  }

  getRecentClosedSymbolTimes(mode: TradingMode): Map<string, number> {
    const rows = this.db
      .prepare(
        "SELECT symbol, MAX(closed_at) as last_closed FROM positions WHERE mode = ? AND status = 'CLOSED' AND closed_at IS NOT NULL GROUP BY symbol",
      )
      .all(mode) as Array<{ symbol: string; last_closed: number }>;
    const map = new Map<string, number>();
    for (const r of rows) {
      map.set(r.symbol, Number(r.last_closed));
    }
    return map;
  }

  /**
   * Returns timestamp of the latest losing stop-out / reconciled loss per symbol
   * so consecutive SL bleed on the same choppy coin is gated for 4+ hours.
   */
  getRecentLossSymbolTimes(mode: TradingMode): Map<string, number> {
    const rows = this.db
      .prepare(
        `SELECT symbol, MAX(closed_at) as last_loss
         FROM positions
         WHERE mode = ?
           AND status = 'CLOSED'
           AND closed_at IS NOT NULL
           AND realized_pnl < 0
           AND (
             close_reason LIKE '%Stop Loss%'
             OR close_reason LIKE 'Reconciled closed%'
           )
         GROUP BY symbol`,
      )
      .all(mode) as Array<{ symbol: string; last_loss: number }>;
    const map = new Map<string, number>();
    for (const r of rows) {
      map.set(r.symbol, Number(r.last_loss));
    }
    return map;
  }

  /**
   * Counts losing stop-loss / reconciled exits within the current UTC day
   * so the daily SL guard pauses entries after consecutive daily stop-outs.
   */
  getDailySlLossCount(mode: TradingMode, dayStartMs: number): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) as cnt
         FROM positions
         WHERE mode = ?
           AND status = 'CLOSED'
           AND closed_at IS NOT NULL
           AND closed_at >= ?
           AND realized_pnl < 0
           AND (
             close_reason LIKE '%Stop Loss%'
             OR close_reason LIKE 'Reconciled closed%'
           )`,
      )
      .get(mode, dayStartMs) as { cnt: number } | undefined;
    return Number(row?.cnt ?? 0);
  }

  insertTrade(trade: TradeRecord): void {
    this.db
      .prepare(
        `INSERT INTO trades (
          id, position_id, mode, symbol, side, action, price, quantity, notional,
          fee, realized_pnl, reason, exchange_order_id, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        trade.id,
        trade.positionId,
        trade.mode,
        trade.symbol,
        trade.side,
        trade.action,
        trade.price,
        trade.quantity,
        trade.notional,
        trade.fee,
        trade.realizedPnl,
        trade.reason,
        trade.exchangeOrderId ?? null,
        trade.createdAt,
      );
  }

  getRecentTrades(mode: TradingMode, limit = 100): TradeRecord[] {
    const rows = this.db
      .prepare(
        'SELECT * FROM trades WHERE mode = ? ORDER BY created_at DESC LIMIT ?',
      )
      .all(mode, limit) as Record<string, unknown>[];
    return rows.map((r) => ({
      id: String(r.id),
      positionId: String(r.position_id),
      mode: r.mode as TradingMode,
      symbol: String(r.symbol),
      side: r.side as 'LONG' | 'SHORT',
      action: r.action as TradeAction,
      price: Number(r.price),
      quantity: Number(r.quantity),
      notional: Number(r.notional),
      fee: Number(r.fee),
      realizedPnl: Number(r.realized_pnl),
      reason: String(r.reason),
      exchangeOrderId: (r.exchange_order_id as string | null) ?? null,
      createdAt: Number(r.created_at),
    }));
  }

  getTradeStats(mode: TradingMode): {
    totalTrades: number;
    winRatePct: number;
    profitFactor: number;
    netPnl: number;
  } {
    const rows = this.db
      .prepare(
        "SELECT realized_pnl FROM trades WHERE mode = ? AND action != 'OPEN'",
      )
      .all(mode) as Array<{ realized_pnl: number }>;
    const netRow = this.db
      .prepare('SELECT COALESCE(SUM(realized_pnl), 0) AS total FROM trades WHERE mode = ?')
      .get(mode) as { total: number } | undefined;
    const totalNetPnl = Number(netRow?.total ?? 0);

    if (rows.length === 0) {
      return { totalTrades: 0, winRatePct: 0, profitFactor: 0, netPnl: totalNetPnl };
    }
    let wins = 0;
    let grossWin = 0;
    let grossLoss = 0;
    for (const r of rows) {
      const pnl = Number(r.realized_pnl);
      if (pnl > 0) {
        wins++;
        grossWin += pnl;
      } else if (pnl < 0) {
        grossLoss += Math.abs(pnl);
      }
    }
    const winRatePct = (wins / rows.length) * 100;
    const profitFactor =
      grossLoss > 0 ? grossWin / grossLoss : grossWin > 0 ? 99 : 0;
    return {
      totalTrades: rows.length,
      winRatePct,
      profitFactor,
      netPnl: totalNetPnl,
    };
  }

  insertSignal(signal: TradeSignal): void {
    this.db
      .prepare(
        `INSERT INTO signals (
          id, symbol, action, regime, technical_score, news_score, composite_score,
          confidence, entry_price, stop_loss, take_profit_1, take_profit_2, take_profit_3,
          risk_reward, executed, reasons_json, veto_reasons_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        signal.id,
        signal.symbol,
        signal.action,
        signal.regime,
        signal.technicalScore,
        signal.newsScore,
        signal.compositeScore,
        signal.confidence,
        signal.entryPrice,
        signal.stopLoss,
        signal.takeProfit1,
        signal.takeProfit2,
        signal.takeProfit3,
        signal.riskRewardRatio,
        signal.executed ? 1 : 0,
        JSON.stringify(signal.reasons ?? []),
        JSON.stringify(signal.vetoReasons ?? []),
        signal.createdAt,
      );
  }

  getRecentSignals(limit = 50): TradeSignal[] {
    const rows = this.db
      .prepare('SELECT * FROM signals ORDER BY created_at DESC LIMIT ?')
      .all(limit) as Record<string, unknown>[];
    return rows.map((r) => ({
      id: String(r.id),
      symbol: String(r.symbol),
      action: r.action as TradeSignal['action'],
      regime: r.regime as TradeSignal['regime'],
      technicalScore: Number(r.technical_score),
      newsScore: Number(r.news_score),
      compositeScore: Number(r.composite_score),
      confidence: Number(r.confidence),
      entryPrice: Number(r.entry_price),
      stopLoss: Number(r.stop_loss),
      takeProfit1: Number(r.take_profit_1),
      takeProfit2: Number(r.take_profit_2),
      takeProfit3: Number(r.take_profit_3) || Number(r.take_profit_2),
      riskRewardRatio: Number(r.risk_reward),
      atr: 0,
      executed: Number(r.executed) === 1,
      emergencyCloseRequired: false,
      reasons: safeJsonParse<string[]>(r.reasons_json as string, []),
      vetoReasons: safeJsonParse<string[]>(r.veto_reasons_json as string, []),
      createdAt: Number(r.created_at),
    }));
  }

  hasNewsHash(urlHash: string): boolean {
    const row = this.db
      .prepare('SELECT id FROM news_items WHERE url_hash = ?')
      .get(urlHash);
    return Boolean(row);
  }

  /**
   * Removes non-crypto articles and downgrades false-positive Black Swan alerts in stored news.
   */
  sanitizeStoredNews(): { deletedNonCrypto: number; fixedBlackSwans: number } {
    const newsRows = this.db
      .prepare(
        'SELECT id, title, summary, is_black_swan, analysis_source FROM news_items',
      )
      .all() as Array<{
      id: string;
      title: string;
      summary: string;
      is_black_swan: number;
      analysis_source: string;
    }>;

    const deleteStmt = this.db.prepare('DELETE FROM news_items WHERE id = ?');
    const updateStmt = this.db.prepare(
      'UPDATE news_items SET sentiment = ?, score = ?, impact = ?, is_black_swan = ?, summary = ? WHERE id = ?',
    );

    let deletedNonCrypto = 0;
    let fixedBlackSwans = 0;

    for (const row of newsRows) {
      if (!isCryptoRelevantArticle(row.title, row.summary)) {
        deleteStmt.run(row.id);
        deletedNonCrypto += 1;
        continue;
      }
      if (row.is_black_swan === 1) {
        const suppressed = shouldSuppressBlackSwan(row.title, row.summary);
        const missingKeyword = !hasBlackSwanTriggerKeyword(row.title, row.summary);
        const rescored = analyzeArticleLexicon(row.title, '');
        if (
          suppressed ||
          missingKeyword ||
          (row.analysis_source === 'LEXICON' && !rescored.isBlackSwan)
        ) {
          updateStmt.run(
            rescored.sentiment,
            rescored.score,
            rescored.impact,
            0,
            rescored.summary,
            row.id,
          );
          fixedBlackSwans += 1;
        }
      }
    }

    return { deletedNonCrypto, fixedBlackSwans };
  }

  insertNewsItems(items: NewsItem[]): number {
    if (items.length === 0) return 0;
    const stmt = this.db.prepare(
      `INSERT OR IGNORE INTO news_items (
        id, url_hash, source, title, url, published_at, symbols_json,
        sentiment, score, impact, is_black_swan, summary, analysis_source, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );

    let inserted = 0;
    for (const item of items) {
      const res = stmt.run(
        item.id,
        item.urlHash,
        item.source,
        item.title,
        item.url,
        item.publishedAt,
        JSON.stringify(item.symbols ?? []),
        item.sentiment,
        item.score,
        item.impact,
        item.isBlackSwan ? 1 : 0,
        item.summary,
        item.analysisSource,
        item.createdAt,
      );
      inserted += Number(res.changes ?? 0);
    }
    return inserted;
  }

  getRecentNews(limit = 60, sinceMs?: number): NewsItem[] {
    const rows = sinceMs
      ? (this.db
          .prepare(
            'SELECT * FROM news_items WHERE published_at >= ? ORDER BY published_at DESC LIMIT ?',
          )
          .all(sinceMs, limit) as Record<string, unknown>[])
      : (this.db
          .prepare(
            'SELECT * FROM news_items ORDER BY published_at DESC LIMIT ?',
          )
          .all(limit) as Record<string, unknown>[]);

    return rows.map((r) => ({
      id: String(r.id),
      urlHash: String(r.url_hash),
      source: String(r.source),
      title: String(r.title),
      url: String(r.url),
      publishedAt: Number(r.published_at),
      symbols: safeJsonParse<string[]>(r.symbols_json as string, []),
      sentiment: r.sentiment as NewsItem['sentiment'],
      score: Number(r.score),
      impact: r.impact as NewsItem['impact'],
      isBlackSwan: Number(r.is_black_swan) === 1,
      summary: String(r.summary),
      analysisSource: r.analysis_source as NewsItem['analysisSource'],
      createdAt: Number(r.created_at),
    }));
  }

  addLog(
    level: LogLevel,
    module: string,
    message: string,
    meta: Record<string, unknown> | null = null,
  ): SystemLog {
    const createdAt = Date.now();
    const metaJson = meta ? JSON.stringify(meta) : null;
    const res = this.db
      .prepare(
        'INSERT INTO system_logs (level, module, message, meta_json, created_at) VALUES (?, ?, ?, ?, ?)',
      )
      .run(level, module, message, metaJson, createdAt);

    return {
      id: Number(res.lastInsertRowid),
      level,
      module,
      message,
      meta,
      createdAt,
    };
  }

  getRecentLogs(limit = 100): SystemLog[] {
    const rows = this.db
      .prepare('SELECT * FROM system_logs ORDER BY id DESC LIMIT ?')
      .all(limit) as Record<string, unknown>[];
    return rows.map((r) => ({
      id: Number(r.id),
      level: r.level as LogLevel,
      module: String(r.module),
      message: String(r.message),
      meta: r.meta_json
        ? safeJsonParse<Record<string, unknown>>(r.meta_json as string, {})
        : null,
      createdAt: Number(r.created_at),
    }));
  }

  // =====================================================================
  // Isolated Polymarket Prediction Paper Storage (pm_* tables only)
  // =====================================================================

  getPmAccount(): { balance: number; initialBalance: number; updatedAt: number } {
    const row = this.db
      .prepare('SELECT balance, initial_balance, updated_at FROM pm_account WHERE id = 1')
      .get() as
      | { balance: number; initial_balance: number; updated_at: number }
      | undefined;
    if (!row) {
      return { balance: 500, initialBalance: 500, updatedAt: Date.now() };
    }
    return {
      balance: Number(row.balance),
      initialBalance: Number(row.initial_balance),
      updatedAt: Number(row.updated_at),
    };
  }

  savePmAccount(balance: number, initialBalance?: number): void {
    const now = Date.now();
    const cur = this.getPmAccount();
    this.db
      .prepare(
        `INSERT INTO pm_account (id, balance, initial_balance, updated_at)
         VALUES (1, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           balance = excluded.balance,
           initial_balance = excluded.initial_balance,
           updated_at = excluded.updated_at`,
      )
      .run(balance, initialBalance ?? cur.initialBalance, now);
  }

  resetPmPaperAccount(balance = 500): {
    balance: number;
    initialBalance: number;
    updatedAt: number;
  } {
    const cleanBalance = Math.max(10, Math.min(1_000_000, balance));
    const now = Date.now();
    this.db.prepare('DELETE FROM pm_positions').run();
    this.db.prepare('DELETE FROM pm_trades').run();
    this.db.prepare('DELETE FROM pm_signals').run();
    this.db.prepare('DELETE FROM pm_logs').run();
    this.savePmAccount(cleanBalance, cleanBalance);
    return { balance: cleanBalance, initialBalance: cleanBalance, updatedAt: now };
  }

  getPmConfig(): PolymarketConfig {
    return {
      ...DEFAULT_POLYMARKET_CONFIG,
      ...this.getSetting<Partial<PolymarketConfig>>(
        'polymarket_config',
        DEFAULT_POLYMARKET_CONFIG,
      ),
    };
  }

  savePmConfig(config: PolymarketConfig): void {
    this.setSetting('polymarket_config', config);
  }

  private mapPmPositionRow(row: Record<string, unknown>): PolymarketPosition {
    return {
      id: String(row.id),
      marketId: String(row.market_id),
      slug: String(row.slug),
      question: String(row.question),
      outcome: row.outcome as PolymarketOutcomeSide,
      tokenId: String(row.token_id),
      status: row.status as PolymarketPosition['status'],
      strategyType: row.strategy_type as PolymarketStrategyType,
      entryPrice: Number(row.entry_price),
      markPrice: Number(row.mark_price),
      shares: Number(row.shares),
      costUsdt: Number(row.cost_usdt),
      currentValueUsdt: Number(row.current_value_usdt),
      unrealizedPnl: Number(row.unrealized_pnl),
      realizedPnl: Number(row.realized_pnl),
      feesPaid: Number(row.fees_paid),
      takeProfitPrice: Number(row.take_profit_price),
      stopLossPrice: Number(row.stop_loss_price),
      edgeAtEntryPct: Number(row.edge_at_entry_pct),
      confidence: Number(row.confidence),
      reasons: safeJsonParse<string[]>(row.reasons_json as string, []),
      closeReason: row.close_reason ? String(row.close_reason) : null,
      endDate: row.end_date ? String(row.end_date) : null,
      openedAt: Number(row.opened_at),
      closedAt: row.closed_at !== null ? Number(row.closed_at) : null,
    };
  }

  upsertPmPosition(pos: PolymarketPosition): void {
    this.db
      .prepare(
        `INSERT INTO pm_positions (
          id, market_id, slug, question, outcome, token_id, status, strategy_type,
          entry_price, mark_price, shares, cost_usdt, current_value_usdt,
          unrealized_pnl, realized_pnl, fees_paid, take_profit_price, stop_loss_price,
          edge_at_entry_pct, confidence, reasons_json, close_reason, end_date,
          opened_at, closed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          status = excluded.status,
          mark_price = excluded.mark_price,
          shares = excluded.shares,
          cost_usdt = excluded.cost_usdt,
          current_value_usdt = excluded.current_value_usdt,
          unrealized_pnl = excluded.unrealized_pnl,
          realized_pnl = excluded.realized_pnl,
          fees_paid = excluded.fees_paid,
          close_reason = excluded.close_reason,
          closed_at = excluded.closed_at`,
      )
      .run(
        pos.id,
        pos.marketId,
        pos.slug,
        pos.question,
        pos.outcome,
        pos.tokenId,
        pos.status,
        pos.strategyType,
        pos.entryPrice,
        pos.markPrice,
        pos.shares,
        pos.costUsdt,
        pos.currentValueUsdt,
        pos.unrealizedPnl,
        pos.realizedPnl,
        pos.feesPaid,
        pos.takeProfitPrice,
        pos.stopLossPrice,
        pos.edgeAtEntryPct,
        pos.confidence,
        JSON.stringify(pos.reasons ?? []),
        pos.closeReason ?? null,
        pos.endDate ?? null,
        pos.openedAt,
        pos.closedAt ?? null,
      );
  }

  getPmOpenPositions(): PolymarketPosition[] {
    const rows = this.db
      .prepare("SELECT * FROM pm_positions WHERE status = 'OPEN' ORDER BY opened_at DESC")
      .all() as Record<string, unknown>[];
    return rows.map((r) => this.mapPmPositionRow(r));
  }

  getPmClosedPositions(limit = 100): PolymarketPosition[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM pm_positions WHERE status = 'CLOSED' ORDER BY COALESCE(closed_at, opened_at) DESC LIMIT ?",
      )
      .all(limit) as Record<string, unknown>[];
    return rows.map((r) => this.mapPmPositionRow(r));
  }

  getPmPositionById(id: string): PolymarketPosition | null {
    const row = this.db
      .prepare('SELECT * FROM pm_positions WHERE id = ?')
      .get(id) as Record<string, unknown> | undefined;
    return row ? this.mapPmPositionRow(row) : null;
  }

  getPmRecentClosedMarketTimes(): Map<string, number> {
    const rows = this.db
      .prepare(
        "SELECT market_id, MAX(closed_at) as last_closed FROM pm_positions WHERE status = 'CLOSED' AND closed_at IS NOT NULL GROUP BY market_id",
      )
      .all() as Array<{ market_id: string; last_closed: number }>;
    const map = new Map<string, number>();
    for (const r of rows) {
      map.set(String(r.market_id), Number(r.last_closed));
    }
    return map;
  }

  insertPmTrade(trade: PolymarketTrade): void {
    this.db
      .prepare(
        `INSERT INTO pm_trades (
          id, position_id, market_id, question, outcome, action, price, shares,
          notional_usdt, fee_usdt, realized_pnl, reason, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        trade.id,
        trade.positionId,
        trade.marketId,
        trade.question,
        trade.outcome,
        trade.action,
        trade.price,
        trade.shares,
        trade.notionalUsdt,
        trade.feeUsdt,
        trade.realizedPnl,
        trade.reason,
        trade.createdAt,
      );
  }

  getPmRecentTrades(limit = 100): PolymarketTrade[] {
    const rows = this.db
      .prepare('SELECT * FROM pm_trades ORDER BY created_at DESC LIMIT ?')
      .all(limit) as Record<string, unknown>[];
    return rows.map((r) => ({
      id: String(r.id),
      positionId: String(r.position_id),
      marketId: String(r.market_id),
      question: String(r.question),
      outcome: r.outcome as PolymarketOutcomeSide,
      action: r.action as PolymarketTradeAction,
      price: Number(r.price),
      shares: Number(r.shares),
      notionalUsdt: Number(r.notional_usdt),
      feeUsdt: Number(r.fee_usdt),
      realizedPnl: Number(r.realized_pnl),
      reason: String(r.reason),
      createdAt: Number(r.created_at),
    }));
  }

  insertPmSignal(
    id: string,
    market: PolymarketMarket,
    executed: boolean,
    createdAt = Date.now(),
  ): void {
    this.db
      .prepare(
        `INSERT INTO pm_signals (
          id, market_id, question, strategy_type, recommended_side, market_yes_price,
          fair_yes_prob, edge_pct, confidence, executed, reasons_json, veto_reasons_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        market.marketId,
        market.question,
        market.strategyType,
        market.recommendedSide,
        market.yesPrice,
        market.fairYesProb ?? null,
        market.edgePct,
        market.confidence,
        executed ? 1 : 0,
        JSON.stringify(market.reasons ?? []),
        JSON.stringify(market.vetoReasons ?? []),
        createdAt,
      );
  }

  insertPmLog(level: LogLevel, message: string, createdAt = Date.now()): PolymarketLog {
    const id = `${createdAt}-${Math.random().toString(36).slice(2, 8)}`;
    this.db
      .prepare('INSERT INTO pm_logs (id, level, message, created_at) VALUES (?, ?, ?, ?)')
      .run(id, level, message, createdAt);
    this.db
      .prepare(
        `DELETE FROM pm_logs WHERE id NOT IN (SELECT id FROM pm_logs ORDER BY created_at DESC LIMIT 250)`,
      )
      .run();
    return { id, level, message, createdAt };
  }

  getPmRecentLogs(limit = 50): PolymarketLog[] {
    const rows = this.db
      .prepare('SELECT * FROM pm_logs ORDER BY created_at DESC LIMIT ?')
      .all(limit) as Record<string, unknown>[];
    return rows.map((r) => ({
      id: String(r.id),
      level: r.level as LogLevel,
      message: String(r.message),
      createdAt: Number(r.created_at),
    }));
  }

  getPmWatchlist(): PolymarketWatchItem[] {
    const rows = this.db
      .prepare('SELECT market_id, slug, question, added_at FROM pm_watchlist ORDER BY added_at DESC')
      .all() as Array<{ market_id: string; slug: string; question: string; added_at: number }>;
    return rows.map((r) => ({
      marketId: String(r.market_id),
      slug: String(r.slug),
      question: String(r.question),
      addedAt: Number(r.added_at),
    }));
  }

  addPmWatchItem(item: PolymarketWatchItem): void {
    this.db
      .prepare(
        `INSERT INTO pm_watchlist (market_id, slug, question, added_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(market_id) DO UPDATE SET
           slug = excluded.slug,
           question = excluded.question`,
      )
      .run(item.marketId, item.slug, item.question, item.addedAt);
  }

  removePmWatchItem(marketId: string): void {
    this.db.prepare('DELETE FROM pm_watchlist WHERE market_id = ?').run(marketId);
  }

  close(): void {
    this.db.close();
  }
}
