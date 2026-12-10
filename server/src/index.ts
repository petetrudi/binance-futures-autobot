import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import cors from 'cors';
import dotenv from 'dotenv';
import express from 'express';
import { WebSocket, WebSocketServer } from 'ws';
import type { TradingMode, WsMessage } from '@bot/shared';
import { createApiRouter } from './api/routes.js';
import { PinAuthService } from './auth/pinAuth.js';
import { BotDatabase } from './db/database.js';
import { BotOrchestrator } from './engine/botOrchestrator.js';
import { createGzipMiddleware } from './http/compression.js';
import { BinanceFuturesClient } from './market/binanceClient.js';
import { MarketStream } from './market/marketStream.js';
import { TelegramNotifier } from './notifications/telegramNotifier.js';
import { PolymarketOrchestrator } from './polymarket/polymarketOrchestrator.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '../..');

dotenv.config({ path: path.join(rootDir, '.env') });
dotenv.config();

const PORT = Number(process.env.PORT || 4000);
const envModeRaw = (process.env.TRADING_MODE || '').toUpperCase();
const envModeOverride: TradingMode | undefined =
  envModeRaw === 'PAPER' || envModeRaw === 'TESTNET' || envModeRaw === 'LIVE'
    ? (envModeRaw as TradingMode)
    : undefined;

const dbPath = path.join(rootDir, 'data', 'bot.sqlite');
const db = new BotDatabase(dbPath);
const pinAuth = new PinAuthService(db, { envPin: process.env.DASHBOARD_PIN });

const initialMode = envModeOverride ?? db.getTradingMode();
const fapiBaseUrl = process.env.BINANCE_FAPI_BASE_URL ?? '';
const fwsBaseUrl = process.env.BINANCE_FWS_BASE_URL ?? '';

const binanceClient = new BinanceFuturesClient({
  mode: initialMode,
  apiKey: process.env.BINANCE_API_KEY ?? '',
  apiSecret: process.env.BINANCE_API_SECRET ?? '',
  fapiBaseUrl,
});

const marketStream = new MarketStream(initialMode, fwsBaseUrl, binanceClient);
const telegram = new TelegramNotifier(
  process.env.TELEGRAM_BOT_TOKEN ?? '',
  process.env.TELEGRAM_CHAT_ID ?? '',
);

const orchestrator = new BotOrchestrator(
  db,
  binanceClient,
  marketStream,
  telegram,
  {
    binanceApiKey: process.env.BINANCE_API_KEY ?? '',
    binanceApiSecret: process.env.BINANCE_API_SECRET ?? '',
    binanceFapiBaseUrl: fapiBaseUrl,
    binanceFwsBaseUrl: fwsBaseUrl,
    geminiApiKey: process.env.GEMINI_API_KEY ?? '',
    cryptoPanicApiKey: process.env.CRYPTOPANIC_API_KEY ?? '',
    telegramBotToken: process.env.TELEGRAM_BOT_TOKEN ?? '',
    telegramChatId: process.env.TELEGRAM_CHAT_ID ?? '',
  },
  envModeOverride,
  process.env.LIVE_TRADING_CONFIRMED === 'true',
);

const polymarketOrchestrator = new PolymarketOrchestrator(
  db,
  marketStream,
  undefined,
  (sym) => orchestrator.getSymbolTrendBias(sym),
);

const app = express();
app.use(cors());
app.use(createGzipMiddleware());
app.use(express.json({ limit: '1mb' }));
app.use('/api', createApiRouter(orchestrator, db, pinAuth, polymarketOrchestrator));

// Serve built web frontend in production if present
const webDistDir = path.join(rootDir, 'web', 'dist');
if (fs.existsSync(webDistDir)) {
  app.use(
    express.static(webDistDir, {
      etag: true,
      setHeaders: (res, filePath) => {
        if (filePath.includes(`${path.sep}assets${path.sep}`)) {
          res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
        } else {
          res.setHeader('Cache-Control', 'no-cache');
        }
      },
    }),
  );
  app.use((req, res, next) => {
    if (req.method !== 'GET' || req.path.startsWith('/api') || req.path.startsWith('/ws')) {
      next();
      return;
    }
    res.setHeader('Cache-Control', 'no-cache');
    res.sendFile(path.join(webDistDir, 'index.html'));
  });
}

const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ws' });
const wsTokens = new WeakMap<WebSocket, string>();

function broadcast(msg: WsMessage): void {
  const payload = JSON.stringify(msg);
  for (const client of wss.clients) {
    if (client.readyState !== WebSocket.OPEN) continue;
    const token = wsTokens.get(client);
    if (!pinAuth.verifyToken(token)) {
      client.close(4401, 'Unauthorized');
      continue;
    }
    client.send(payload);
  }
}

wss.on('connection', (ws, req) => {
  const reqUrl = new URL(req.url ?? '/ws', `http://${req.headers.host || 'localhost'}`);
  const token = reqUrl.searchParams.get('token') ?? '';
  if (!pinAuth.verifyToken(token)) {
    ws.close(4401, 'Unauthorized');
    return;
  }
  wsTokens.set(ws, token);

  void (async () => {
    try {
      const snapshot = await orchestrator.getDashboardSnapshot();
      if (ws.readyState === WebSocket.OPEN && pinAuth.verifyToken(token)) {
        const msg: WsMessage = { type: 'snapshot', data: snapshot };
        ws.send(JSON.stringify(msg));
      }
    } catch {
      // Ignore transient snapshot error on immediate disconnect
    }
  })();
});

orchestrator.on('snapshot', (data) => broadcast({ type: 'snapshot', data }));
orchestrator.on('tick', (data) => broadcast({ type: 'tick', data }));
orchestrator.on('scanner', (data) => broadcast({ type: 'scanner', data }));
orchestrator.on('news', (data) => broadcast({ type: 'news', data }));
orchestrator.on('log', (data) => broadcast({ type: 'log', data }));

server.listen(PORT, () => {
  console.log(`[Server] Binance Futures AutoBot listening on http://localhost:${PORT}`);
  void orchestrator.startEngine();
  void polymarketOrchestrator.startEngine();
});

async function gracefulShutdown(): Promise<void> {
  console.log('\n[Server] Shutting down...');
  wss.close();
  server.close();
  await Promise.allSettled([orchestrator.shutdown(), polymarketOrchestrator.shutdown()]);
  process.exit(0);
}

process.on('SIGINT', () => void gracefulShutdown());
process.on('SIGTERM', () => void gracefulShutdown());
