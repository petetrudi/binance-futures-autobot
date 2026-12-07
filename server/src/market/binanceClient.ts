import { createHmac } from 'node:crypto';
import type {
  Candle,
  MarketTicker,
  SymbolFilter,
  Timeframe,
  TradingMode,
} from '@bot/shared';

export interface BinanceClientConfig {
  mode: TradingMode;
  apiKey?: string;
  apiSecret?: string;
  fapiBaseUrl?: string;
}

export interface BinanceOrderResult {
  orderId: string;
  clientOrderId: string;
  symbol: string;
  status: string;
  avgPrice: number;
  executedQty: number;
}

export interface BinanceAccountInfo {
  totalWalletBalance: number;
  availableBalance: number;
  totalUnrealizedProfit: number;
  totalMarginBalance: number;
}

export interface BinanceExchangePosition {
  symbol: string;
  positionAmt: number;
  entryPrice: number;
  markPrice: number;
  unRealizedProfit: number;
  liquidationPrice: number;
  leverage: number;
  isolatedMargin: number;
}

export interface BinanceUserTrade {
  id: string;
  orderId: string;
  symbol: string;
  side: 'BUY' | 'SELL';
  price: number;
  qty: number;
  realizedPnl: number;
  commission: number;
  time: number;
}

export interface BinanceOpenOrder {
  orderId: string;
  symbol: string;
  type: string;
  side: 'BUY' | 'SELL';
  stopPrice: number;
  reduceOnly: boolean;
  closePosition: boolean;
}

interface CacheEntry<T> {
  data: T;
  expiresAt: number;
}

const VISION_BASE_URL = 'https://data-api.binance.vision';
const TESTNET_FAPI_URL = 'https://testnet.binancefuture.com';
const LIVE_FAPI_URL = 'https://fapi.binance.com';

const KLINE_TTL_MS: Record<Timeframe, number> = {
  '5m': 20_000,
  '15m': 45_000,
  '1h': 120_000,
  '4h': 300_000,
};

function mapThousandSymbol(symbol: string): { spotSymbol: string; scale: number } {
  if (symbol.startsWith('1000') && symbol.endsWith('USDT')) {
    return { spotSymbol: symbol.slice(4), scale: 1000 };
  }
  if (symbol.startsWith('1MBABYDOGE')) {
    return { spotSymbol: symbol.slice(2), scale: 1_000_000 };
  }
  return { spotSymbol: symbol, scale: 1 };
}

function parseKlineArray(raw: unknown[][], scale = 1): Candle[] {
  return raw.map((row) => {
    const volume = Number(row[5]) / scale;
    const rawTakerBuy = row[9] !== undefined ? Number(row[9]) / scale : undefined;
    const takerBuyVolume =
      rawTakerBuy !== undefined && Number.isFinite(rawTakerBuy) && rawTakerBuy >= 0
        ? Math.min(rawTakerBuy, volume)
        : undefined;
    return {
      openTime: Number(row[0]),
      open: Number(row[1]) * scale,
      high: Number(row[2]) * scale,
      low: Number(row[3]) * scale,
      close: Number(row[4]) * scale,
      volume,
      closeTime: Number(row[6]),
      quoteVolume: Number(row[7] ?? 0),
      ...(takerBuyVolume !== undefined ? { takerBuyVolume } : {}),
    };
  });
}

export class BinanceFuturesClient {
  private mode: TradingMode;
  private apiKey: string;
  private apiSecret: string;
  private customFapiUrl: string;
  private timeOffsetMs = 0;
  private lastTimeSyncAt = 0;

  private futuresKlinesBannedUntil = 0;
  private fapiSignedBannedUntil = 0;
  private exchangeFiltersCache: CacheEntry<Map<string, SymbolFilter>> | null = null;
  private klinesCache = new Map<string, CacheEntry<Candle[]>>();
  private oiHistoryCache = new Map<string, CacheEntry<number | null>>();
  private accountInfoCache: CacheEntry<BinanceAccountInfo> | null = null;
  private lastKnownAccountInfo: BinanceAccountInfo | null = null;
  private positionRisksCache: CacheEntry<BinanceExchangePosition[]> | null = null;

  constructor(config: BinanceClientConfig) {
    this.mode = config.mode;
    this.apiKey = config.apiKey ?? '';
    this.apiSecret = config.apiSecret ?? '';
    this.customFapiUrl = config.fapiBaseUrl ?? '';
  }

  updateConfig(config: Partial<BinanceClientConfig>): void {
    if (config.mode !== undefined) this.mode = config.mode;
    if (config.apiKey !== undefined) this.apiKey = config.apiKey;
    if (config.apiSecret !== undefined) this.apiSecret = config.apiSecret;
    if (config.fapiBaseUrl !== undefined) this.customFapiUrl = config.fapiBaseUrl;
  }

  getFapiBaseUrl(): string {
    if (this.customFapiUrl.trim()) {
      return this.customFapiUrl.trim().replace(/\/+$/, '');
    }
    if (this.mode === 'LIVE') return LIVE_FAPI_URL;
    return TESTNET_FAPI_URL;
  }

  isKlinesFallbackActive(): boolean {
    return Date.now() < this.futuresKlinesBannedUntil;
  }

  isSignedRateLimited(): boolean {
    return Date.now() < this.fapiSignedBannedUntil;
  }

  getSignedRetryAtMs(): number {
    return this.fapiSignedBannedUntil;
  }

  invalidateAccountCaches(): void {
    this.accountInfoCache = null;
    this.positionRisksCache = null;
  }

  private parseBanUntil(status: number, text: string): number {
    const match = /banned until (\d+)/i.exec(text);
    const now = Date.now();
    if (match?.[1]) {
      const serverBanEpoch = Number(match[1]);
      const serverNow = now + this.timeOffsetMs;
      const waitMs = serverBanEpoch - serverNow;
      if (Number.isFinite(waitMs) && waitMs > 0) {
        return now + Math.min(waitMs + 5_000, 4 * 3_600_000);
      }
    }
    return now + (status === 418 ? 3 * 60_000 : 60_000);
  }

  private async fetchJson<T>(
    url: string,
    init?: RequestInit & { timeoutMs?: number },
  ): Promise<{ ok: boolean; status: number; data: T | null; text: string }> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), init?.timeoutMs ?? 8000);
    try {
      const res = await fetch(url, { ...init, signal: controller.signal });
      const text = await res.text();
      if (!res.ok) {
        return { ok: false, status: res.status, data: null, text };
      }
      return { ok: true, status: res.status, data: JSON.parse(text) as T, text };
    } catch (err) {
      return {
        ok: false,
        status: 0,
        data: null,
        text: err instanceof Error ? err.message : String(err),
      };
    } finally {
      clearTimeout(timeout);
    }
  }

  async syncServerTime(): Promise<void> {
    if (Date.now() < this.fapiSignedBannedUntil) return;
    if (Date.now() - this.lastTimeSyncAt < 300_000) return;
    const base = this.getFapiBaseUrl();
    const res = await this.fetchJson<{ serverTime: number }>(`${base}/fapi/v1/time`, {
      timeoutMs: 5000,
    });
    if (res.ok && res.data?.serverTime) {
      this.timeOffsetMs = res.data.serverTime - Date.now();
      this.lastTimeSyncAt = Date.now();
    } else if (res.status === 418 || res.status === 429) {
      this.fapiSignedBannedUntil = Math.max(
        this.fapiSignedBannedUntil,
        this.parseBanUntil(res.status, res.text),
      );
    }
  }

  private signParams(params: Record<string, string | number | boolean | undefined>): string {
    const entries = Object.entries(params)
      .filter(([, v]) => v !== undefined && v !== '')
      .map(([k, v]) => [k, String(v)] as const);
    entries.push(['timestamp', String(Date.now() + this.timeOffsetMs)]);
    entries.push(['recvWindow', '5000']);

    const query = new URLSearchParams(entries as unknown as [string, string][]).toString();
    const signature = createHmac('sha256', this.apiSecret)
      .update(query)
      .digest('hex');
    return `${query}&signature=${signature}`;
  }

  private async signedRequest<T>(
    method: 'GET' | 'POST' | 'DELETE',
    path: string,
    params: Record<string, string | number | boolean | undefined> = {},
  ): Promise<T> {
    if (!this.apiKey || !this.apiSecret) {
      throw new Error('Binance API key and secret are required for signed Futures requests');
    }
    if (Date.now() < this.fapiSignedBannedUntil) {
      const waitSec = Math.ceil((this.fapiSignedBannedUntil - Date.now()) / 1000);
      throw new Error(
        `Binance REST rate-limit cooldown active (${waitSec}s remaining) — using live WebSocket stream to prevent ban escalation`,
      );
    }
    await this.syncServerTime();
    const qs = this.signParams(params);
    const url = `${this.getFapiBaseUrl()}${path}?${qs}`;
    const res = await this.fetchJson<T>(url, {
      method,
      headers: {
        'X-MBX-APIKEY': this.apiKey,
        'Content-Type': 'application/json',
      },
      timeoutMs: 10_000,
    });

    if (!res.ok || res.data === null) {
      if (res.status === 418 || res.status === 429) {
        const until = this.parseBanUntil(res.status, res.text);
        this.fapiSignedBannedUntil = Math.max(this.fapiSignedBannedUntil, until);
        this.futuresKlinesBannedUntil = Math.max(this.futuresKlinesBannedUntil, until);
      }
      throw new Error(`Binance API ${method} ${path} failed (${res.status}): ${res.text}`);
    }
    return res.data;
  }

  /**
   * Loads USDT-M perpetual symbol precision rules (tickSize, stepSize, minNotional).
   */
  async getExchangeFilters(): Promise<Map<string, SymbolFilter>> {
    if (
      this.exchangeFiltersCache &&
      Date.now() < this.exchangeFiltersCache.expiresAt
    ) {
      return this.exchangeFiltersCache.data;
    }

    const base = this.getFapiBaseUrl();
    const res = await this.fetchJson<{
      symbols: Array<{
        symbol: string;
        status: string;
        contractType: string;
        quoteAsset: string;
        baseAsset: string;
        pricePrecision: number;
        quantityPrecision: number;
        filters: Array<Record<string, string>>;
      }>;
    }>(`${base}/fapi/v1/exchangeInfo`, { timeoutMs: 10_000 });

    if (!res.ok || !res.data?.symbols) {
      if (this.exchangeFiltersCache) return this.exchangeFiltersCache.data;
      return new Map();
    }

    let maxLeverageBySymbol = new Map<string, number>();
    if (this.apiKey && this.apiSecret && Date.now() >= this.fapiSignedBannedUntil) {
      try {
        const brackets = await this.signedRequest<
          Array<{
            symbol?: string;
            brackets?: Array<{ initialLeverage?: number }>;
          }>
        >('GET', '/fapi/v1/leverageBracket');
        if (Array.isArray(brackets)) {
          for (const b of brackets) {
            const symName = String(b.symbol ?? '');
            const topLev = Number(b.brackets?.[0]?.initialLeverage ?? 0);
            if (symName && Number.isFinite(topLev) && topLev > 0) {
              maxLeverageBySymbol.set(symName, topLev);
            }
          }
        }
      } catch {
        // Non-fatal: fall back to safe default maxLeverage=50 if leverageBracket unavailable
      }
    }

    const map = new Map<string, SymbolFilter>();
    for (const sym of res.data.symbols) {
      if (
        sym.status !== 'TRADING' ||
        sym.contractType !== 'PERPETUAL' ||
        sym.quoteAsset !== 'USDT'
      ) {
        continue;
      }
      const priceFilter = sym.filters.find((f) => f.filterType === 'PRICE_FILTER');
      const lotFilter = sym.filters.find((f) => f.filterType === 'LOT_SIZE');
      const marketLotFilter = sym.filters.find((f) => f.filterType === 'MARKET_LOT_SIZE');
      const minNotionalFilter = sym.filters.find(
        (f) => f.filterType === 'MIN_NOTIONAL',
      );
      const lotMaxQty = Number(lotFilter?.maxQty ?? 100_000);
      const marketMaxQty = Number(marketLotFilter?.maxQty ?? lotMaxQty);
      const effectiveMaxQty =
        Number.isFinite(marketMaxQty) && marketMaxQty > 0
          ? Math.min(lotMaxQty, marketMaxQty)
          : lotMaxQty;

      map.set(sym.symbol, {
        symbol: sym.symbol,
        baseAsset: sym.baseAsset,
        quoteAsset: sym.quoteAsset,
        pricePrecision: Number(sym.pricePrecision ?? 2),
        quantityPrecision: Number(sym.quantityPrecision ?? 3),
        tickSize: Number(priceFilter?.tickSize ?? 0.01),
        stepSize: Number(lotFilter?.stepSize ?? 0.001),
        minQty: Number(lotFilter?.minQty ?? 0.001),
        maxQty: effectiveMaxQty,
        minNotional: Number(minNotionalFilter?.notional ?? 5),
        maxLeverage: maxLeverageBySymbol.get(sym.symbol) ?? 50,
      });
    }

    this.exchangeFiltersCache = {
      data: map,
      expiresAt: Date.now() + 6 * 3_600_000,
    };
    return map;
  }

  getDefaultFilter(symbol: string, lastPrice: number): SymbolFilter {
    const tickSize = lastPrice >= 1000 ? 0.1 : lastPrice >= 10 ? 0.01 : 0.0001;
    const stepSize = lastPrice >= 1000 ? 0.001 : lastPrice >= 10 ? 0.1 : 1;
    return {
      symbol,
      baseAsset: symbol.replace(/USDT$/, ''),
      quoteAsset: 'USDT',
      pricePrecision: lastPrice >= 1000 ? 1 : lastPrice >= 10 ? 2 : 4,
      quantityPrecision: lastPrice >= 1000 ? 3 : lastPrice >= 10 ? 1 : 0,
      tickSize,
      stepSize,
      minQty: stepSize,
      maxQty: 100_000,
      minNotional: 5,
      maxLeverage: 25,
    };
  }

  /**
   * Fetches initial 24h ticker + funding snapshot via REST when WebSocket cache is warming up.
   */
  async fetchTickersRest(): Promise<MarketTicker[]> {
    const base = this.getFapiBaseUrl();
    const [tickerRes, premiumRes] = await Promise.all([
      this.fetchJson<Array<Record<string, string>>>(`${base}/fapi/v1/ticker/24hr`, {
        timeoutMs: 8000,
      }),
      this.fetchJson<Array<Record<string, string | number>>>(
        `${base}/fapi/v1/premiumIndex`,
        { timeoutMs: 8000 },
      ),
    ]);

    const fundingMap = new Map<
      string,
      { markPrice: number; indexPrice: number; fundingRate: number; nextFundingTime: number }
    >();
    if (premiumRes.ok && Array.isArray(premiumRes.data)) {
      for (const p of premiumRes.data) {
        fundingMap.set(String(p.symbol), {
          markPrice: Number(p.markPrice ?? 0),
          indexPrice: Number(p.indexPrice ?? 0),
          fundingRate: Number(p.lastFundingRate ?? 0),
          nextFundingTime: Number(p.nextFundingTime ?? 0),
        });
      }
    }

    if (tickerRes.ok && Array.isArray(tickerRes.data)) {
      const now = Date.now();
      return tickerRes.data
        .filter((t) => String(t.symbol).endsWith('USDT'))
        .map((t) => {
          const sym = String(t.symbol);
          const lastPrice = Number(t.lastPrice ?? 0);
          const prem = fundingMap.get(sym);
          return {
            symbol: sym,
            lastPrice,
            markPrice: prem?.markPrice || lastPrice,
            indexPrice: prem?.indexPrice || lastPrice,
            priceChangePercent24h: Number(t.priceChangePercent ?? 0),
            high24h: Number(t.highPrice ?? lastPrice),
            low24h: Number(t.lowPrice ?? lastPrice),
            volume24h: Number(t.volume ?? 0),
            quoteVolume24h: Number(t.quoteVolume ?? 0),
            fundingRate: prem?.fundingRate ?? 0,
            nextFundingTime: prem?.nextFundingTime ?? 0,
            updatedAt: now,
          };
        });
    }

    // Fallback to public spot mirror for baseline prices if Futures REST is unreachable
    const visionRes = await this.fetchJson<Array<Record<string, string>>>(
      `${VISION_BASE_URL}/api/v3/ticker/24hr`,
      { timeoutMs: 8000 },
    );
    if (!visionRes.ok || !Array.isArray(visionRes.data)) return [];
    const now = Date.now();
    return visionRes.data
      .filter((t) => String(t.symbol).endsWith('USDT'))
      .map((t) => {
        const lastPrice = Number(t.lastPrice ?? 0);
        return {
          symbol: String(t.symbol),
          lastPrice,
          markPrice: lastPrice,
          indexPrice: lastPrice,
          priceChangePercent24h: Number(t.priceChangePercent ?? 0),
          high24h: Number(t.highPrice ?? lastPrice),
          low24h: Number(t.lowPrice ?? lastPrice),
          volume24h: Number(t.volume ?? 0),
          quoteVolume24h: Number(t.quoteVolume ?? 0),
          fundingRate: 0,
          nextFundingTime: 0,
          updatedAt: now,
        };
      });
  }

  private realSpotVolumeCache: {
    data: Map<string, { quoteVolume: number; priceChangePercent: number }>;
    expiresAt: number;
  } | null = null;

  /**
   * Fetches real 24h ticker metrics from public spot data to filter dummy testnet volume.
   */
  async getRealSpotVolumeMap(): Promise<
    Map<string, { quoteVolume: number; priceChangePercent: number }>
  > {
    if (this.realSpotVolumeCache && Date.now() < this.realSpotVolumeCache.expiresAt) {
      return this.realSpotVolumeCache.data;
    }
    const res = await this.fetchJson<Array<Record<string, string>>>(
      `${VISION_BASE_URL}/api/v3/ticker/24hr`,
      { timeoutMs: 8000 },
    );
    const map = new Map<string, { quoteVolume: number; priceChangePercent: number }>();
    if (res.ok && Array.isArray(res.data)) {
      for (const t of res.data) {
        const sym = String(t.symbol);
        if (sym.endsWith('USDT')) {
          map.set(sym, {
            quoteVolume: Number(t.quoteVolume ?? 0),
            priceChangePercent: Number(t.priceChangePercent ?? 0),
          });
        }
      }
      this.realSpotVolumeCache = {
        data: map,
        expiresAt: Date.now() + 60_000,
      };
    }
    return map;
  }

  /**
   * Fetches OHLCV klines with TTL caching and automatic fallback to Binance Vision
   * if Futures klines hits HTTP 418/429 rate limits or network blocks.
   */
  async getKlines(
    symbol: string,
    interval: Timeframe,
    limit = 220,
  ): Promise<Candle[]> {
    const cacheKey = `${symbol}:${interval}:${limit}`;
    const cached = this.klinesCache.get(cacheKey);
    if (cached && Date.now() < cached.expiresAt) {
      return cached.data;
    }

    let candles: Candle[] = [];

    // When in TESTNET mode, query public mainnet Futures klines first to preserve Testnet API weight budget
    const primaryKlinesBase =
      this.mode === 'TESTNET' && !this.customFapiUrl.trim()
        ? LIVE_FAPI_URL
        : this.getFapiBaseUrl();

    if (
      primaryKlinesBase === LIVE_FAPI_URL ||
      Date.now() >= this.futuresKlinesBannedUntil
    ) {
      const fapiUrl = `${primaryKlinesBase}/fapi/v1/klines?symbol=${encodeURIComponent(
        symbol,
      )}&interval=${interval}&limit=${limit}`;
      const fapiRes = await this.fetchJson<unknown[][]>(fapiUrl, { timeoutMs: 6000 });
      if (fapiRes.ok && Array.isArray(fapiRes.data)) {
        candles = parseKlineArray(fapiRes.data, 1);
      } else if (
        primaryKlinesBase !== LIVE_FAPI_URL &&
        (fapiRes.status === 418 || fapiRes.status === 429 || fapiRes.status === 0)
      ) {
        this.futuresKlinesBannedUntil =
          fapiRes.status === 0
            ? Date.now() + 5 * 60_000
            : Math.max(
                this.futuresKlinesBannedUntil,
                this.parseBanUntil(fapiRes.status, fapiRes.text),
              );
      }
    }

    // Fallback to configured FAPI host if primary mainnet klines failed
    if (
      candles.length === 0 &&
      primaryKlinesBase === LIVE_FAPI_URL &&
      Date.now() >= this.futuresKlinesBannedUntil
    ) {
      const fapiUrl = `${this.getFapiBaseUrl()}/fapi/v1/klines?symbol=${encodeURIComponent(
        symbol,
      )}&interval=${interval}&limit=${limit}`;
      const fapiRes = await this.fetchJson<unknown[][]>(fapiUrl, { timeoutMs: 6000 });
      if (fapiRes.ok && Array.isArray(fapiRes.data)) {
        candles = parseKlineArray(fapiRes.data, 1);
      } else if (fapiRes.status === 418 || fapiRes.status === 429) {
        this.futuresKlinesBannedUntil = Math.max(
          this.futuresKlinesBannedUntil,
          this.parseBanUntil(fapiRes.status, fapiRes.text),
        );
      }
    }

    // Automatic fallback to public data-api.binance.vision
    if (candles.length === 0) {
      const { spotSymbol, scale } = mapThousandSymbol(symbol);
      const visionUrl = `${VISION_BASE_URL}/api/v3/klines?symbol=${encodeURIComponent(
        spotSymbol,
      )}&interval=${interval}&limit=${limit}`;
      const visionRes = await this.fetchJson<unknown[][]>(visionUrl, { timeoutMs: 8000 });
      if (visionRes.ok && Array.isArray(visionRes.data)) {
        candles = parseKlineArray(visionRes.data, scale);
      }
    }

    if (candles.length > 0) {
      this.klinesCache.set(cacheKey, {
        data: candles,
        expiresAt: Date.now() + KLINE_TTL_MS[interval],
      });
      return candles;
    }

    return cached?.data ?? [];
  }

  // --- Signed Trading Endpoints (TESTNET / LIVE) ---

  async setIsolatedMarginAndLeverage(symbol: string, leverage: number): Promise<number> {
    try {
      await this.signedRequest('POST', '/fapi/v1/marginType', {
        symbol,
        marginType: 'ISOLATED',
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : '';
      // -4046 means already isolated
      if (!msg.includes('-4046')) throw err;
    }

    const attempts = Array.from(new Set([leverage, Math.min(leverage, 3), Math.min(leverage, 2), 1]));
    let lastErr: unknown;
    for (const lev of attempts) {
      try {
        const res = await this.signedRequest<{ leverage?: number }>('POST', '/fapi/v1/leverage', {
          symbol,
          leverage: lev,
        });
        const applied = Number(res?.leverage ?? lev);
        return Number.isFinite(applied) && applied > 0 ? applied : lev;
      } catch (err) {
        lastErr = err;
        const msg = err instanceof Error ? err.message : '';
        // Step down only if Binance rejects leverage tier (-4028); rethrow any other error
        if (!msg.includes('-4028')) throw err;
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error('Failed to set leverage');
  }

  async placeMarketOrder(params: {
    symbol: string;
    side: 'BUY' | 'SELL';
    quantity: number;
    reduceOnly?: boolean;
    clientOrderId: string;
  }): Promise<BinanceOrderResult> {
    const data = await this.signedRequest<Record<string, unknown>>(
      'POST',
      '/fapi/v1/order',
      {
        symbol: params.symbol,
        side: params.side,
        type: 'MARKET',
        quantity: params.quantity,
        reduceOnly: params.reduceOnly ? 'true' : undefined,
        newClientOrderId: params.clientOrderId,
        newOrderRespType: 'RESULT',
      },
    );
    const executedQty = Number(data.executedQty ?? 0);
    const cumQuote = Number(data.cumQuote ?? 0);
    let avgPrice = Number(data.avgPrice ?? 0);
    if (avgPrice <= 0 && cumQuote > 0 && executedQty > 0) {
      avgPrice = cumQuote / executedQty;
    }
    this.invalidateAccountCaches();
    return {
      orderId: String(data.orderId ?? ''),
      clientOrderId: String(data.clientOrderId ?? params.clientOrderId),
      symbol: String(data.symbol ?? params.symbol),
      status: String(data.status ?? 'FILLED'),
      avgPrice,
      executedQty: executedQty > 0 ? executedQty : params.quantity,
    };
  }

  async placeConditionalCloseOrder(params: {
    symbol: string;
    side: 'BUY' | 'SELL';
    type: 'STOP_MARKET' | 'TAKE_PROFIT_MARKET';
    stopPrice: number;
    clientOrderId: string;
  }): Promise<string> {
    const data = await this.signedRequest<Record<string, unknown>>(
      'POST',
      '/fapi/v1/algoOrder',
      {
        algoType: 'CONDITIONAL',
        symbol: params.symbol,
        side: params.side,
        type: params.type,
        triggerPrice: params.stopPrice,
        closePosition: 'true',
        workingType: 'MARK_PRICE',
        clientAlgoId: params.clientOrderId,
      },
    );
    const nested =
      typeof data.data === 'object' && data.data !== null
        ? (data.data as Record<string, unknown>)
        : undefined;
    return String(data.algoId ?? nested?.algoId ?? data.orderId ?? '');
  }

  async cancelOrder(symbol: string, orderId: string): Promise<void> {
    try {
      await this.signedRequest('DELETE', '/fapi/v1/algoOrder', {
        symbol,
        algoId: orderId,
      });
      return;
    } catch {
      // Fall back to standard order endpoint for legacy non-algo IDs
    }
    try {
      await this.signedRequest('DELETE', '/fapi/v1/order', { symbol, orderId });
    } catch {
      // Order may already be filled or expired
    }
  }

  async cancelAllOpenOrders(symbol: string): Promise<void> {
    await Promise.allSettled([
      this.signedRequest('DELETE', '/fapi/v1/allOpenOrders', { symbol }),
      this.signedRequest('DELETE', '/fapi/v1/algoOpenOrders', { symbol }),
    ]);
    this.invalidateAccountCaches();
  }

  async getAccountInfo(): Promise<BinanceAccountInfo> {
    if (this.accountInfoCache && Date.now() < this.accountInfoCache.expiresAt) {
      return this.accountInfoCache.data;
    }

    if (Date.now() < this.fapiSignedBannedUntil && this.lastKnownAccountInfo) {
      return this.lastKnownAccountInfo;
    }

    try {
      const data = await this.signedRequest<Record<string, unknown>>(
        'GET',
        '/fapi/v2/account',
      );
      const info: BinanceAccountInfo = {
        totalWalletBalance: Number(data.totalWalletBalance ?? 0),
        availableBalance: Number(data.availableBalance ?? 0),
        totalUnrealizedProfit: Number(data.totalUnrealizedProfit ?? 0),
        totalMarginBalance: Number(data.totalMarginBalance ?? 0),
      };
      this.lastKnownAccountInfo = info;
      this.accountInfoCache = {
        data: info,
        expiresAt: Date.now() + 45_000,
      };
      return info;
    } catch (err) {
      if (this.lastKnownAccountInfo) {
        return this.lastKnownAccountInfo;
      }
      throw err;
    }
  }

  async getPositionRisks(): Promise<BinanceExchangePosition[]> {
    if (this.positionRisksCache && Date.now() < this.positionRisksCache.expiresAt) {
      return this.positionRisksCache.data;
    }

    const rows = await this.signedRequest<Array<Record<string, unknown>>>(
      'GET',
      '/fapi/v2/positionRisk',
    );
    const list = rows
      .map((r) => ({
        symbol: String(r.symbol ?? ''),
        positionAmt: Number(r.positionAmt ?? 0),
        entryPrice: Number(r.entryPrice ?? 0),
        markPrice: Number(r.markPrice ?? 0),
        unRealizedProfit: Number(r.unRealizedProfit ?? 0),
        liquidationPrice: Number(r.liquidationPrice ?? 0),
        leverage: Number(r.leverage ?? 1),
        isolatedMargin: Number(r.isolatedMargin ?? 0),
      }))
      .filter((p) => Math.abs(p.positionAmt) > 0);
    this.positionRisksCache = {
      data: list,
      expiresAt: Date.now() + 45_000,
    };
    return list;
  }

  async getUserTrades(
    symbol: string,
    startTime?: number,
    limit = 25,
  ): Promise<BinanceUserTrade[]> {
    const rows = await this.signedRequest<Array<Record<string, unknown>>>(
      'GET',
      '/fapi/v1/userTrades',
      {
        symbol: symbol.toUpperCase(),
        startTime,
        limit,
      },
    );
    return rows.map((r) => ({
      id: String(r.id ?? ''),
      orderId: String(r.orderId ?? ''),
      symbol: String(r.symbol ?? symbol),
      side: r.side === 'SELL' ? 'SELL' : 'BUY',
      price: Number(r.price ?? 0),
      qty: Number(r.qty ?? 0),
      realizedPnl: Number(r.realizedPnl ?? 0),
      commission: Number(r.commission ?? 0),
      time: Number(r.time ?? Date.now()),
    }));
  }

  async getOpenOrders(symbol?: string): Promise<BinanceOpenOrder[]> {
    const params = symbol ? { symbol: symbol.toUpperCase() } : {};
    const [stdRes, algoRes] = await Promise.allSettled([
      this.signedRequest<Array<Record<string, unknown>>>('GET', '/fapi/v1/openOrders', params),
      this.signedRequest<Array<Record<string, unknown>> | { orders?: Array<Record<string, unknown>> }>(
        'GET',
        '/fapi/v1/openAlgoOrders',
        params,
      ),
    ]);

    const combined: BinanceOpenOrder[] = [];
    if (stdRes.status === 'fulfilled' && Array.isArray(stdRes.value)) {
      for (const r of stdRes.value) {
        combined.push({
          orderId: String(r.orderId ?? ''),
          symbol: String(r.symbol ?? ''),
          type: String(r.type ?? ''),
          side: r.side === 'SELL' ? 'SELL' : 'BUY',
          stopPrice: Number(r.stopPrice ?? 0),
          reduceOnly: Boolean(r.reduceOnly),
          closePosition: Boolean(r.closePosition),
        });
      }
    }

    if (algoRes.status === 'fulfilled') {
      const algoRows = Array.isArray(algoRes.value)
        ? algoRes.value
        : Array.isArray(algoRes.value?.orders)
          ? algoRes.value.orders
          : [];
      for (const r of algoRows) {
        combined.push({
          orderId: String(r.algoId ?? r.orderId ?? ''),
          symbol: String(r.symbol ?? ''),
          type: String(r.orderType ?? r.type ?? ''),
          side: r.side === 'SELL' ? 'SELL' : 'BUY',
          stopPrice: Number(r.triggerPrice ?? r.stopPrice ?? 0),
          reduceOnly: Boolean(r.reduceOnly),
          closePosition: Boolean(r.closePosition),
        });
      }
    }

    if (stdRes.status === 'rejected' && algoRes.status === 'rejected') {
      throw stdRes.reason;
    }

    return combined;
  }

  /**
   * Fetches recent Binance Futures Open Interest percentage change (5m cached, public endpoint)
   * to confirm whether fresh leveraged positions support a breakout/trend.
   */
  async getOpenInterestChangePct(
    symbol: string,
    period: '5m' | '15m' | '1h' = '15m',
    limit = 5,
  ): Promise<number | null> {
    const sym = symbol.toUpperCase();
    const cacheKey = `${sym}:${period}:${limit}`;
    const cached = this.oiHistoryCache.get(cacheKey);
    if (cached && Date.now() < cached.expiresAt) {
      return cached.data;
    }

    const base = this.mode === 'LIVE' || !this.customFapiUrl.trim() ? LIVE_FAPI_URL : this.getFapiBaseUrl();
    const url = `${base}/futures/data/openInterestHist?symbol=${encodeURIComponent(sym)}&period=${period}&limit=${limit}`;
    const res = await this.fetchJson<Array<{ sumOpenInterestValue?: string; sumOpenInterest?: string }>>(
      url,
      { timeoutMs: 4500 },
    );

    let pct: number | null = null;
    if (res.ok && Array.isArray(res.data) && res.data.length >= 2) {
      const firstVal = Number(
        res.data[0]?.sumOpenInterestValue ?? res.data[0]?.sumOpenInterest ?? 0,
      );
      const lastVal = Number(
        res.data.at(-1)?.sumOpenInterestValue ?? res.data.at(-1)?.sumOpenInterest ?? 0,
      );
      if (Number.isFinite(firstVal) && firstVal > 0 && Number.isFinite(lastVal) && lastVal > 0) {
        pct = ((lastVal - firstVal) / firstVal) * 100;
      }
    }

    this.oiHistoryCache.set(cacheKey, {
      data: pct,
      expiresAt: Date.now() + 5 * 60_000,
    });
    return pct;
  }
}
