import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_RISK_CONFIG,
  DEFAULT_STRATEGY_CONFIG,
  type NewsItem,
  type Position,
  type TradeRecord,
  type TradeSignal,
} from '@bot/shared';
import { BotDatabase } from '../db/database.js';

describe('BotDatabase (node:sqlite)', () => {
  it('seeds default configs and paper account on initialization', () => {
    const db = new BotDatabase(':memory:');
    const risk = db.getRiskConfig();
    const strategy = db.getStrategyConfig();
    const paper = db.getPaperAccount();

    expect(risk.defaultLeverage).toBe(DEFAULT_RISK_CONFIG.defaultLeverage);
    expect(risk.maxSameDirectionPositions).toBe(DEFAULT_RISK_CONFIG.maxSameDirectionPositions);
    expect(strategy.minConfidence).toBe(DEFAULT_STRATEGY_CONFIG.minConfidence);
    expect(paper.balance).toBe(500);
    db.close();
  });

  it('persists and updates positions, trades, and daily metrics cleanly', () => {
    const db = new BotDatabase(':memory:');
    const now = Date.now();
    const pos: Position = {
      id: 'p-1',
      mode: 'PAPER',
      symbol: 'BTCUSDT',
      side: 'LONG',
      status: 'OPEN',
      entryPrice: 60000,
      markPrice: 60000,
      quantity: 0.05,
      remainingQuantity: 0.05,
      leverage: 3,
      isolatedMargin: 1000,
      stopLoss: 59000,
      takeProfit1: 61000,
      takeProfit2: 61800,
      takeProfit3: 63000,
      tp1Hit: false,
      tp2Hit: false,
      trailingActive: false,
      peakPrice: 60000,
      entryAtr: 400,
      liquidationPrice: 40300,
      unrealizedPnl: 0,
      realizedPnl: 0,
      feesPaid: 1.5,
      confidence: 82,
      entryReasons: ['4H & 1H uptrend'],
      closeReason: null,
      slOrderId: null,
      tpOrderId: null,
      openedAt: now,
      closedAt: null,
    };

    db.upsertPosition(pos);
    expect(db.getOpenPositions('PAPER')).toHaveLength(1);

    db.upsertPosition({
      ...pos,
      status: 'CLOSED',
      remainingQuantity: 0,
      realizedPnl: 140,
      tp1Hit: true,
      tp2Hit: true,
      closeReason: 'TP3 reached',
      closedAt: now + 5000,
    });
    expect(db.getOpenPositions('PAPER')).toHaveLength(0);
    expect(db.getClosedPositions('PAPER')[0]?.takeProfit3).toBe(63000);
    expect(db.getClosedPositions('PAPER')[0]?.tp2Hit).toBe(true);

    const trade: TradeRecord = {
      id: 't-1',
      positionId: 'p-1',
      mode: 'PAPER',
      symbol: 'BTCUSDT',
      side: 'LONG',
      action: 'CLOSE_TP3',
      price: 63000,
      quantity: 0.05,
      notional: 3150,
      fee: 1.57,
      realizedPnl: 140,
      reason: 'TP3 reached',
      exchangeOrderId: null,
      createdAt: now + 5000,
    };
    db.insertTrade(trade);

    const stats = db.getTradeStats('PAPER');
    expect(stats.totalTrades).toBe(1);
    expect(stats.winRatePct).toBe(100);
    db.close();
  });

  it('deduplicates news items by urlHash and persists signals & logs', () => {
    const db = new BotDatabase(':memory:');
    const now = Date.now();
    const item: NewsItem = {
      id: 'n-1',
      urlHash: 'abc123',
      source: 'CoinDesk',
      title: 'Ethereum upgrade hits testnet milestone',
      url: 'https://example.com/eth',
      publishedAt: now,
      symbols: ['ETHUSDT'],
      sentiment: 'BULLISH',
      score: 65,
      impact: 'HIGH',
      isBlackSwan: false,
      summary: 'Strong bullish catalyst for ETH.',
      analysisSource: 'LEXICON',
      createdAt: now,
    };

    expect(db.hasNewsHash('abc123')).toBe(false);
    db.insertNewsItems([item, item]);
    expect(db.hasNewsHash('abc123')).toBe(true);
    expect(db.getRecentNews(10)).toHaveLength(1);

    const sig: TradeSignal = {
      id: 's-1',
      symbol: 'ETHUSDT',
      action: 'LONG',
      regime: 'STRONG_TREND_UP',
      technicalScore: 70,
      newsScore: 65,
      compositeScore: 68,
      confidence: 80,
      entryPrice: 2200,
      stopLoss: 2150,
      takeProfit1: 2250,
      takeProfit2: 2290,
      takeProfit3: 2350,
      riskRewardRatio: 3.0,
      atr: 25,
      executed: true,
      emergencyCloseRequired: false,
      reasons: ['Aligned uptrend'],
      vetoReasons: [],
      createdAt: now,
    };
    db.insertSignal(sig);
    expect(db.getRecentSignals(10)).toHaveLength(1);

    db.addLog('INFO', 'Test', 'Booted ok', { ok: true });
    expect(db.getRecentLogs(10)[0]?.message).toBe('Booted ok');
    db.close();
  });

  it('migrates legacy 2-TP sqlite database schema and strategy_config to 3-TP Option B safely', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-db-mig-'));
    const dbPath = path.join(tmpDir, 'legacy.sqlite');
    const raw = new DatabaseSync(dbPath);
    const now = Date.now();
    raw.exec(`
      CREATE TABLE settings (key TEXT PRIMARY KEY, value_json TEXT NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE paper_account (id INTEGER PRIMARY KEY CHECK (id = 1), balance REAL NOT NULL, starting_day_equity REAL NOT NULL, day_key TEXT NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE positions (
        id TEXT PRIMARY KEY, mode TEXT NOT NULL, symbol TEXT NOT NULL, side TEXT NOT NULL, status TEXT NOT NULL,
        entry_price REAL NOT NULL, mark_price REAL NOT NULL, quantity REAL NOT NULL, remaining_quantity REAL NOT NULL,
        leverage INTEGER NOT NULL, isolated_margin REAL NOT NULL, stop_loss REAL NOT NULL,
        take_profit_1 REAL NOT NULL, take_profit_2 REAL NOT NULL, tp1_hit INTEGER NOT NULL DEFAULT 0,
        trailing_active INTEGER NOT NULL DEFAULT 0, peak_price REAL NOT NULL, entry_atr REAL NOT NULL,
        liquidation_price REAL NOT NULL, unrealized_pnl REAL NOT NULL DEFAULT 0, realized_pnl REAL NOT NULL DEFAULT 0,
        fees_paid REAL NOT NULL DEFAULT 0, confidence REAL NOT NULL, entry_reasons_json TEXT NOT NULL,
        close_reason TEXT, sl_order_id TEXT, tp_order_id TEXT, opened_at INTEGER NOT NULL, closed_at INTEGER
      );
      CREATE TABLE signals (
        id TEXT PRIMARY KEY, symbol TEXT NOT NULL, action TEXT NOT NULL, regime TEXT NOT NULL,
        technical_score REAL NOT NULL, news_score REAL NOT NULL, composite_score REAL NOT NULL,
        confidence REAL NOT NULL, entry_price REAL NOT NULL, stop_loss REAL NOT NULL,
        take_profit_1 REAL NOT NULL, take_profit_2 REAL NOT NULL, risk_reward REAL NOT NULL,
        executed INTEGER NOT NULL DEFAULT 0, reasons_json TEXT NOT NULL, veto_reasons_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
    `);
    raw
      .prepare('INSERT INTO settings (key, value_json, updated_at) VALUES (?, ?, ?)')
      .run(
        'strategy_config',
        JSON.stringify({
          tp1RiskReward: 1.5,
          tp2RiskReward: 2.8,
          scannerTopN: 8,
          minConfidence: 70,
          minVolume24hUsdt: 25_000_000,
        }),
        now,
      );
    raw
      .prepare('INSERT INTO settings (key, value_json, updated_at) VALUES (?, ?, ?)')
      .run(
        'risk_config',
        JSON.stringify({
          ...DEFAULT_RISK_CONFIG,
          defaultLeverage: 5,
          maxConcurrentPositions: 10,
          maxSameDirectionPositions: 10,
          maxDailyLossPct: 10,
          maxMarginPerTradePct: 10,
          maxAccountCapitalUsdt: 500,
        }),
        now,
      );
    raw.exec(`
      CREATE TABLE news_items (
        id TEXT PRIMARY KEY, url_hash TEXT UNIQUE NOT NULL, source TEXT NOT NULL,
        title TEXT NOT NULL, url TEXT NOT NULL, published_at INTEGER NOT NULL,
        symbols_json TEXT NOT NULL, sentiment TEXT NOT NULL, score REAL NOT NULL,
        impact TEXT NOT NULL, is_black_swan INTEGER NOT NULL DEFAULT 0,
        summary TEXT NOT NULL, analysis_source TEXT NOT NULL, created_at INTEGER NOT NULL
      );
    `);
    raw
      .prepare(
        `INSERT INTO news_items (
          id, url_hash, source, title, url, published_at, symbols_json,
          sentiment, score, impact, is_black_swan, summary, analysis_source, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        'n-noncrypto', 'h-nc', 'Decrypt',
        'Amazon enters open-weight AI race with first frontier model, Ergo',
        'https://example.com/nc', now, '["MARKET"]', 'NEUTRAL', 0, 'LOW', 0,
        'NEUTRAL (+0): Amazon AI model', 'LEXICON', now,
      );
    raw
      .prepare(
        `INSERT INTO news_items (
          id, url_hash, source, title, url, published_at, symbols_json,
          sentiment, score, impact, is_black_swan, summary, analysis_source, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        'n-falsebs', 'h-bs', 'CoinTelegraph',
        'EXCLUSIVE: How THORChain reopened Ether trading after the $1.5B Bybit hack',
        'https://example.com/bs', now, '["ETHUSDT","MARKET"]', 'BEARISH', -80, 'CRITICAL', 1,
        'CRITICAL RISK: THORChain', 'LEXICON', now,
      );
    raw
      .prepare(
        `INSERT INTO positions (
          id, mode, symbol, side, status, entry_price, mark_price, quantity, remaining_quantity,
          leverage, isolated_margin, stop_loss, take_profit_1, take_profit_2, tp1_hit,
          trailing_active, peak_price, entry_atr, liquidation_price, unrealized_pnl, realized_pnl,
          fees_paid, confidence, entry_reasons_json, close_reason, sl_order_id, tp_order_id, opened_at, closed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        'legacy-1', 'TESTNET', 'SOLUSDT', 'SHORT', 'CLOSED', 75, 70, 2, 0,
        3, 0, 77, 72, 69.4, 1, 0, 70, 1.2, 99, 0, 3.5, 0.2, 80, '["legacy"]', 'Closed',
        null, null, now - 5000, now,
      );
    raw.close();

    let migrated: BotDatabase | null = null;
    try {
      migrated = new BotDatabase(dbPath);
      const strat = migrated.getStrategyConfig();
      expect(strat.tp1RiskReward).toBe(0.8);
      expect(strat.tp2RiskReward).toBe(1.5);
      expect(strat.tp3RiskReward).toBe(2.2);
      expect(strat.tp1ClosePct).toBe(65);
      expect(strat.tp2ClosePct).toBe(20);
      expect(strat.stopLossAtrMultiplier).toBe(2.3);
      expect(strat.scannerTopN).toBe(15);
      expect(strat.minConfidence).toBe(75);
      expect(strat.minAdx).toBe(22);
      expect(strat.minVolume24hUsdt).toBe(30_000_000);

      // Subsequent custom user change (e.g. 12 pairs and 80% confidence) should persist across restarts
      migrated.saveStrategyConfig({ ...strat, scannerTopN: 12, minConfidence: 80 });
      migrated.close();
      migrated = new BotDatabase(dbPath);
      expect(migrated.getStrategyConfig().scannerTopN).toBe(12);
      expect(migrated.getStrategyConfig().minConfidence).toBe(80);

      // Sniper dynamic 3x-10x portfolio guard sets 10x cap, 1.0% TIER_S budget, and max 3 concurrent slots
      expect(migrated.getRiskConfig().defaultLeverage).toBe(10);
      expect(migrated.getRiskConfig().riskPerTradePct).toBe(1.0);
      expect(migrated.getRiskConfig().maxConcurrentPositions).toBe(3);
      expect(migrated.getRiskConfig().maxSameDirectionPositions).toBe(2);
      expect(migrated.getRiskConfig().maxDailyLossPct).toBe(5);
      expect(migrated.getRiskConfig().symbolCooldownMinutes).toBe(90);
      expect(migrated.getPmConfig().takeProfitPct).toBe(25);
      expect(migrated.getPmConfig().stopLossPct).toBe(14);

      migrated.saveRiskConfig({ ...migrated.getRiskConfig(), defaultLeverage: 7 });
      migrated.close();
      migrated = new BotDatabase(dbPath);
      expect(migrated.getRiskConfig().defaultLeverage).toBe(7);

      // Legacy non-crypto news removed and false-positive Lexicon Black Swan re-scored cleanly
      const cleanedNews = migrated.getRecentNews(20);
      expect(cleanedNews.some((n) => n.id === 'n-noncrypto')).toBe(false);
      const rescored = cleanedNews.find((n) => n.id === 'n-falsebs');
      expect(rescored?.isBlackSwan).toBe(false);

      const closed = migrated.getClosedPositions('TESTNET');
      expect(closed).toHaveLength(1);
      expect(closed[0]?.takeProfit3).toBe(69.4);
      expect(closed[0]?.tp2Hit).toBe(false);
    } finally {
      migrated?.close();
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    }
  });

  it('repairs historical HYPEUSDT 100.000 Testnet close anomaly on startup migration', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-hype-fix-'));
    const dbPath = path.join(tmpDir, 'hype.db');
    let db1: BotDatabase | null = null;
    let db2: BotDatabase | null = null;

    try {
      db1 = new BotDatabase(dbPath);
      const openedAt = Date.now() - 6 * 3_600_000;
      const closedAt = Date.now() - 60_000;

      db1.upsertPosition({
        id: 'hype-glitch-1',
        mode: 'TESTNET',
        symbol: 'HYPEUSDT',
        side: 'SHORT',
        status: 'CLOSED',
        entryPrice: 60.715,
        markPrice: 100.0,
        quantity: 1.49,
        remainingQuantity: 0,
        leverage: 5,
        isolatedMargin: 0,
        stopLoss: 62.5,
        takeProfit1: 59.0,
        takeProfit2: 58.0,
        takeProfit3: 57.5,
        tp1Hit: false,
        tp2Hit: false,
        trailingActive: false,
        peakPrice: 57.5,
        entryAtr: 0.6,
        liquidationPrice: 72.5,
        unrealizedPnl: 0,
        realizedPnl: -58.57988,
        feesPaid: 0.04523,
        confidence: 80,
        entryReasons: ['Trend short'],
        closeReason: 'Reconciled closed on exchange',
        slOrderId: null,
        tpOrderId: null,
        openedAt,
        closedAt,
      });
      db1.insertTrade({
        id: 't-hype-close',
        positionId: 'hype-glitch-1',
        mode: 'TESTNET',
        symbol: 'HYPEUSDT',
        side: 'SHORT',
        action: 'CLOSE_MANUAL',
        price: 100.0,
        quantity: 1.49,
        notional: 149.0,
        fee: 0,
        realizedPnl: -58.53465,
        reason: 'Reconciled closed on Binance exchange',
        exchangeOrderId: null,
        createdAt: closedAt,
      });
      db1.saveExchangeBaselineWallet('TESTNET', 15_000);
      db1.saveExchangeDayAnchor('TESTNET', { dayKey: '2026-12-03', equity: 433.0 });
      db1.close();
      db1 = null;

      // Clear migration flag cleanly or simulate pre-migration upgrade on raw sqlite
      const raw = new DatabaseSync(dbPath);
      raw.prepare("DELETE FROM settings WHERE key = 'migrated_fix_hype_anomaly_v1'").run();
      raw.close();

      db2 = new BotDatabase(dbPath);
      const fixedPos = db2.getClosedPositions('TESTNET').find((p) => p.id === 'hype-glitch-1');
      expect(fixedPos?.markPrice).toBeCloseTo(57.551, 3);
      expect(fixedPos?.realizedPnl).toBeCloseTo(4.626, 2);
      expect(fixedPos?.closeReason).toContain('57.551');

      const fixedTrade = db2
        .getRecentTrades('TESTNET', 10)
        .find((t) => t.id === 't-hype-close');
      expect(fixedTrade?.price).toBeCloseTo(57.551, 3);
      expect(fixedTrade?.realizedPnl).toBeGreaterThan(4.6);

      expect(db2.getExchangeBaselineWallet('TESTNET')).toBeLessThan(14_940);
      expect(db2.getExchangeDayAnchor('TESTNET')?.equity).toBeGreaterThan(495);
    } finally {
      db1?.close();
      db2?.close();
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    }
  });

  it('tracks losing SL/reconciled closes separately from profitable or time-exit closes', () => {
    const db = new BotDatabase(':memory:');
    const now = Date.now();
    const basePos = {
      mode: 'TESTNET' as const,
      side: 'LONG' as const,
      status: 'CLOSED' as const,
      entryPrice: 3,
      markPrice: 2.95,
      quantity: 50,
      remainingQuantity: 0,
      leverage: 5,
      isolatedMargin: 0,
      stopLoss: 2.95,
      takeProfit1: 3.06,
      takeProfit2: 3.1,
      takeProfit3: 3.16,
      tp1Hit: false,
      tp2Hit: false,
      trailingActive: false,
      peakPrice: 3,
      entryAtr: 0.03,
      liquidationPrice: 2.4,
      unrealizedPnl: 0,
      feesPaid: 0.15,
      confidence: 75,
      entryReasons: ['Trend'],
      slOrderId: null,
      tpOrderId: null,
      openedAt: now - 3_600_000,
    };

    db.upsertPosition({
      ...basePos,
      id: 'loss-sl-1',
      symbol: 'NEARUSDT',
      realizedPnl: -5.12,
      closeReason: 'Hard Stop Loss triggered at 2.952',
      closedAt: now - 120_000,
    });
    db.upsertPosition({
      ...basePos,
      id: 'win-sl-be',
      symbol: 'ENAUSDT',
      realizedPnl: 2.43,
      closeReason: 'Hard Stop Loss triggered at 0.0944',
      closedAt: now - 90_000,
    });
    db.upsertPosition({
      ...basePos,
      id: 'small-time-exit',
      symbol: 'SOLUSDT',
      realizedPnl: -0.67,
      closeReason: 'Intraday max hold window (12h) elapsed',
      closedAt: now - 60_000,
    });

    const lossMap = db.getRecentLossSymbolTimes('TESTNET');
    expect(lossMap.get('NEARUSDT')).toBe(now - 120_000);
    expect(lossMap.has('ENAUSDT')).toBe(false);
    expect(lossMap.has('SOLUSDT')).toBe(false);

    // Yesterday SL exit must NOT count toward today's daily SL loss guard
    db.upsertPosition({
      ...basePos,
      id: 'yesterday-sl',
      symbol: 'BNBUSDT',
      realizedPnl: -3.5,
      closeReason: 'Hard Stop Loss triggered at 450',
      closedAt: now - 30 * 3_600_000,
    });
    expect(db.getDailySlLossCount('TESTNET', now - 10 * 60_000)).toBe(1);
    db.close();
  });
});
