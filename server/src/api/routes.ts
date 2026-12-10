import { Router, type Request, type Response } from 'express';
import type {
  AuthStatusResponse,
  BacktestRequest,
  PolymarketConfig,
  SettingsUpdatePayload,
  Timeframe,
} from '@bot/shared';
import { extractBearerToken, type PinAuthService } from '../auth/pinAuth.js';
import type { BotDatabase } from '../db/database.js';
import type { BotOrchestrator } from '../engine/botOrchestrator.js';
import type { PolymarketOrchestrator } from '../polymarket/polymarketOrchestrator.js';

function getClientIp(req: Request): string {
  const fwd = req.headers['x-forwarded-for'];
  const raw = Array.isArray(fwd) ? fwd[0] : fwd;
  if (raw) {
    const first = raw.split(',')[0]?.trim();
    if (first) return first;
  }
  return req.socket.remoteAddress || req.ip || 'unknown';
}

export function createApiRouter(
  orchestrator: BotOrchestrator,
  db: BotDatabase,
  pinAuth?: PinAuthService,
  polymarket?: PolymarketOrchestrator,
): Router {
  const router = Router();

  router.get('/health', (_req: Request, res: Response) => {
    const status = orchestrator.getBotStatus();
    res.json({
      ok: true,
      db: 'connected',
      pinRequired: Boolean(pinAuth),
      uptimeSeconds: status.uptimeSeconds,
    });
  });

  router.get('/auth/status', (req: Request, res: Response) => {
    if (!pinAuth) {
      const payload: AuthStatusResponse = {
        pinRequired: false,
        pinLength: 6,
        authenticated: true,
      };
      res.json(payload);
      return;
    }
    const token = extractBearerToken(req.headers.authorization);
    const authenticated = pinAuth.verifyToken(token);
    const payload: AuthStatusResponse = {
      pinRequired: true,
      pinLength: 6,
      authenticated,
      ...(authenticated ? { isDefaultPin: pinAuth.isDefaultPin() } : {}),
    };
    res.json(payload);
  });

  router.post('/auth/verify', (req: Request, res: Response) => {
    if (!pinAuth) {
      res.json({ token: '', expiresAt: 0, isDefaultPin: false });
      return;
    }
    const result = pinAuth.verifyPin(String(req.body?.pin ?? ''), getClientIp(req));
    if (!result.ok) {
      res.status(result.status).json({
        error: result.error,
        remainingAttempts: result.remainingAttempts,
        retryAfterSeconds: result.retryAfterSeconds,
      });
      return;
    }
    res.json({
      token: result.token,
      expiresAt: result.expiresAt,
      isDefaultPin: result.isDefaultPin,
    });
  });

  if (pinAuth) {
    router.use((req, res, next) => {
      const token = extractBearerToken(req.headers.authorization);
      if (!pinAuth.verifyToken(token)) {
        res.status(401).json({ error: 'Akses ditolak: PIN diperlukan.' });
        return;
      }
      next();
    });
  }

  router.post('/auth/change-pin', (req: Request, res: Response) => {
    if (!pinAuth) {
      res.status(400).json({ error: 'PIN authentication is not enabled.' });
      return;
    }
    try {
      const currentPin = String(req.body?.currentPin ?? '');
      const newPin = String(req.body?.newPin ?? '');
      const session = pinAuth.changePin(currentPin, newPin);
      res.json({
        token: session.token,
        expiresAt: session.expiresAt,
        isDefaultPin: false,
      });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Gagal mengganti PIN',
      });
    }
  });

  router.get('/dashboard', async (_req: Request, res: Response) => {
    try {
      const snapshot = await orchestrator.getDashboardSnapshot();
      res.json(snapshot);
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to build dashboard snapshot',
      });
    }
  });

  router.get('/candles/:symbol', async (req: Request, res: Response) => {
    try {
      const symbol = String(req.params.symbol || 'BTCUSDT');
      const rawInterval = String(req.query.interval || '15m');
      const interval: Timeframe = (
        ['5m', '15m', '1h', '4h'].includes(rawInterval) ? rawInterval : '15m'
      ) as Timeframe;
      const limit = Math.min(Math.max(Number(req.query.limit) || 200, 50), 500);
      const data = await orchestrator.getChartData(symbol, interval, limit);
      res.json(data);
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to fetch candles',
      });
    }
  });

  router.post('/bot/start', async (_req: Request, res: Response) => {
    try {
      res.json({ status: await orchestrator.startAutoTrading() });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to start autonomous trading',
      });
    }
  });

  router.post('/bot/pause', (_req: Request, res: Response) => {
    res.json({ status: orchestrator.pauseAutoTrading() });
  });

  router.post('/bot/kill-switch', async (_req: Request, res: Response) => {
    try {
      const snapshot = await orchestrator.activateKillSwitch();
      res.json(snapshot);
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Kill switch failed',
      });
    }
  });

  router.post('/scanner/run', async (_req: Request, res: Response) => {
    try {
      const result = await orchestrator.runScannerCycle();
      res.json(result);
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Scanner cycle failed',
      });
    }
  });

  router.post('/news/refresh', async (_req: Request, res: Response) => {
    try {
      const news = await orchestrator.refreshNews();
      res.json({ news });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'News refresh failed',
      });
    }
  });

  router.post('/positions/:id/close', async (req: Request, res: Response) => {
    try {
      const closed = await orchestrator.manualClosePosition(String(req.params.id));
      res.json({ position: closed });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Failed to close position',
      });
    }
  });

  router.post('/paper/reset', (req: Request, res: Response) => {
    try {
      const balance = Number(req.body?.balance ?? 10_000);
      const account = orchestrator.resetPaperAccount(balance);
      res.json({ account });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Paper reset failed',
      });
    }
  });

  router.post('/watchdog/run', async (_req: Request, res: Response) => {
    try {
      const report = await orchestrator.runHealthWatchdog('MANUAL');
      res.json(report);
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Watchdog audit failed',
      });
    }
  });

  router.post('/backtest/run', async (req: Request, res: Response) => {
    try {
      const payload: BacktestRequest = {
        symbol: String(req.body?.symbol || 'BTCUSDT').toUpperCase(),
        interval: req.body?.interval === '1h' ? '1h' : '15m',
        bars: Number(req.body?.bars || 350),
        initialCapital: Number(req.body?.initialCapital || 10_000),
        leverage: Number(req.body?.leverage || 3),
        riskPerTradePct: Number(req.body?.riskPerTradePct || 1.5),
        minConfidence: Number(req.body?.minConfidence || 62),
      };
      const result = await orchestrator.runBacktest(payload);
      res.json(result);
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Backtest failed',
      });
    }
  });

  router.get('/trades', (req: Request, res: Response) => {
    const mode = orchestrator.getBotStatus().mode;
    const limit = Math.min(Math.max(Number(req.query.limit) || 100, 1), 500);
    res.json({ trades: db.getRecentTrades(mode, limit) });
  });

  router.get('/signals', (req: Request, res: Response) => {
    const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 300);
    res.json({ signals: db.getRecentSignals(limit) });
  });

  router.get('/news', (req: Request, res: Response) => {
    const limit = Math.min(Math.max(Number(req.query.limit) || 60, 1), 200);
    res.json({ news: db.getRecentNews(limit) });
  });

  router.get('/logs', (req: Request, res: Response) => {
    const limit = Math.min(Math.max(Number(req.query.limit) || 100, 1), 300);
    res.json({ logs: db.getRecentLogs(limit) });
  });

  router.get('/settings', (_req: Request, res: Response) => {
    res.json(orchestrator.getSettingsView());
  });

  router.put('/settings', async (req: Request, res: Response) => {
    try {
      const payload = (req.body ?? {}) as SettingsUpdatePayload;
      const updated = await orchestrator.updateSettings(payload);
      res.json(updated);
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Failed to update settings',
      });
    }
  });

  if (polymarket) {
    router.get('/polymarket/snapshot', (_req: Request, res: Response) => {
      res.json(polymarket.getSnapshot());
    });

    router.post('/polymarket/start', (_req: Request, res: Response) => {
      res.json(polymarket.start());
    });

    router.post('/polymarket/pause', (_req: Request, res: Response) => {
      res.json(polymarket.pause());
    });

    router.post('/polymarket/scan', async (_req: Request, res: Response) => {
      try {
        const snapshot = await polymarket.runScanCycle();
        res.json(snapshot);
      } catch (err) {
        res.status(500).json({
          error: err instanceof Error ? err.message : 'Polymarket scan failed',
        });
      }
    });

    router.post('/polymarket/positions/:id/close', (req: Request, res: Response) => {
      try {
        const snapshot = polymarket.manualClosePosition(String(req.params.id));
        res.json(snapshot);
      } catch (err) {
        res.status(400).json({
          error: err instanceof Error ? err.message : 'Failed to close Polymarket position',
        });
      }
    });

    router.post('/polymarket/paper/reset', (req: Request, res: Response) => {
      try {
        const balance = Number(req.body?.balance ?? 500);
        const snapshot = polymarket.resetPaperAccount(balance);
        res.json(snapshot);
      } catch (err) {
        res.status(400).json({
          error: err instanceof Error ? err.message : 'Failed to reset Polymarket PAPER account',
        });
      }
    });

    router.put('/polymarket/config', (req: Request, res: Response) => {
      try {
        const payload = (req.body ?? {}) as Partial<PolymarketConfig>;
        const snapshot = polymarket.updateConfig(payload);
        res.json(snapshot);
      } catch (err) {
        res.status(400).json({
          error: err instanceof Error ? err.message : 'Failed to update Polymarket config',
        });
      }
    });

    router.get('/polymarket/search', async (req: Request, res: Response) => {
      try {
        const query = String(req.query.q ?? '').trim();
        if (!query) {
          res.json({ markets: [] });
          return;
        }
        const markets = await polymarket.searchLiveMarkets(query);
        res.json({ markets });
      } catch (err) {
        res.status(500).json({
          error: err instanceof Error ? err.message : 'Polymarket search failed',
        });
      }
    });

    router.post('/polymarket/watchlist', (req: Request, res: Response) => {
      try {
        const marketId = String(req.body?.marketId ?? '');
        const slug = String(req.body?.slug ?? '');
        const question = String(req.body?.question ?? '');
        const snapshot = polymarket.addWatchlistItem(marketId, slug, question);
        res.json(snapshot);
      } catch (err) {
        res.status(400).json({
          error: err instanceof Error ? err.message : 'Failed to update Polymarket watchlist',
        });
      }
    });

    router.delete('/polymarket/watchlist/:marketId', (req: Request, res: Response) => {
      const snapshot = polymarket.removeWatchlistItem(String(req.params.marketId ?? ''));
      res.json(snapshot);
    });

    router.post('/polymarket/positions/manual', async (req: Request, res: Response) => {
      try {
        const marketId = String(req.body?.marketId ?? '');
        const rawOutcome = String(req.body?.outcome ?? '').toUpperCase();
        if (!marketId || (rawOutcome !== 'YES' && rawOutcome !== 'NO')) {
          res.status(400).json({ error: 'Valid marketId and YES/NO outcome required' });
          return;
        }
        const amountUsdt =
          req.body?.amountUsdt !== undefined ? Number(req.body.amountUsdt) : undefined;
        const snapshot = await polymarket.manualOpenPaperPosition(
          marketId,
          rawOutcome,
          amountUsdt,
        );
        res.json(snapshot);
      } catch (err) {
        res.status(400).json({
          error: err instanceof Error ? err.message : 'Manual Polymarket PAPER entry failed',
        });
      }
    });

    router.post('/polymarket/geo-check', async (_req: Request, res: Response) => {
      try {
        const snapshot = await polymarket.checkGeoStatus();
        res.json(snapshot);
      } catch (err) {
        res.status(500).json({
          error: err instanceof Error ? err.message : 'Polymarket geo check failed',
        });
      }
    });
  }

  return router;
}
