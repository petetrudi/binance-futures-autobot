import type { PolymarketGeoStatus, PolymarketMarketCategory } from '@bot/shared';

const GAMMA_BASE = 'https://gamma-api.polymarket.com';
const CLOB_BASE = 'https://clob.polymarket.com';
const GEOBLOCK_URL = 'https://polymarket.com/api/geoblock';

export interface RawPolymarketMarket {
  marketId: string;
  conditionId: string;
  slug: string;
  question: string;
  category: PolymarketMarketCategory;
  endDate: string | null;
  yesTokenId: string;
  noTokenId: string;
  yesPrice: number;
  noPrice: number;
  bestBid: number;
  bestAsk: number;
  spread: number;
  volume24hr: number;
  liquidity: number;
  acceptingOrders: boolean;
}

export interface OrderBookSummary {
  bestBid: number;
  bestAsk: number;
  spread: number;
  bidDepthUsdt: number;
  askDepthUsdt: number;
}

export interface PriceHistoryPoint {
  t: number;
  p: number;
}

function parseJsonOrArray(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.map((v) => String(v));
  }
  if (typeof value === 'string' && value.trim().startsWith('[')) {
    try {
      const parsed = JSON.parse(value);
      return Array.isArray(parsed) ? parsed.map((v) => String(v)) : [];
    } catch {
      return [];
    }
  }
  return [];
}

function toFiniteNumber(val: unknown, fallback = 0): number {
  const n = Number(val);
  return Number.isFinite(n) ? n : fallback;
}

function classifyMarketCategory(
  question: string,
  hintCategory: PolymarketMarketCategory,
): PolymarketMarketCategory {
  if (
    /\b(bitcoin|btc|ethereum|ether|eth|solana|sol|xrp|ripple|bnb|dogecoin|doge|crypto|altcoin|defi|stablecoin)\b/i.test(
      question,
    )
  ) {
    return 'CRYPTO';
  }
  if (
    /\b(jensen\s*huang|nvidia|nvda|openai|chatgpt|anthropic|claude|gemini|apple|tesla|spacex|meta|google|microsoft|semiconductor|tsmc|\bai\b|robotics)\b/i.test(
      question,
    )
  ) {
    return 'TECH';
  }
  if (
    /\b(trump|biden|harris|congress|senate|house|election|president|prime\s*minister|governor|parliament|nato|tariff|sanctions|ukraine|russia|china|israel|iran|democrat|republican|supreme\s*court)\b/i.test(
      question,
    )
  ) {
    return 'POLITICS';
  }
  if (
    /\b(fed|fomc|powell|cpi|inflation|recession|gdp|interest\s*rate|rate\s*cut|rate\s*hike|unemployment|treasury|s&p\s*500|nasdaq|jobs\s*report)\b/i.test(
      question,
    )
  ) {
    return 'ECONOMY';
  }
  return hintCategory;
}

function normalizeGammaMarket(
  raw: Record<string, unknown>,
  hintCategory: PolymarketMarketCategory,
  fallbackSlug = '',
): RawPolymarketMarket | null {
  const marketId = String(raw.id ?? '');
  const question = String(raw.question ?? '').trim();
  const conditionId = String(raw.conditionId ?? '');
  if (!marketId || !question || raw.closed === true || raw.active === false) {
    return null;
  }
  if (raw.acceptingOrders === false) {
    return null;
  }

  const outcomes = parseJsonOrArray(raw.outcomes);
  const prices = parseJsonOrArray(raw.outcomePrices);
  const tokenIds = parseJsonOrArray(raw.clobTokenIds);
  if (outcomes.length !== 2 || prices.length !== 2 || tokenIds.length !== 2) {
    return null;
  }

  const yesIdx = outcomes.findIndex((o) => o.trim().toLowerCase() === 'yes');
  const noIdx = outcomes.findIndex((o) => o.trim().toLowerCase() === 'no');
  if (yesIdx === -1 || noIdx === -1) {
    return null;
  }

  const yesTokenId = tokenIds[yesIdx];
  const noTokenId = tokenIds[noIdx];
  if (!yesTokenId || !noTokenId) {
    return null;
  }

  const yesPrice = Math.max(0.001, Math.min(0.999, toFiniteNumber(prices[yesIdx], 0.5)));
  const noPrice = Math.max(0.001, Math.min(0.999, toFiniteNumber(prices[noIdx], 1 - yesPrice)));

  const rawSpread = Math.max(0, toFiniteNumber(raw.spread, 0));
  const bestBid =
    raw.bestBid !== undefined && raw.bestBid !== null
      ? Math.max(0.001, Math.min(0.999, toFiniteNumber(raw.bestBid, yesPrice)))
      : Math.max(0.001, yesPrice - rawSpread / 2);
  const bestAsk =
    raw.bestAsk !== undefined && raw.bestAsk !== null
      ? Math.max(bestBid, Math.min(0.999, toFiniteNumber(raw.bestAsk, yesPrice)))
      : Math.min(0.999, Math.max(bestBid, yesPrice + rawSpread / 2));
  const spread = rawSpread > 0 ? rawSpread : Math.max(0, bestAsk - bestBid);

  const slug = String(raw.slug ?? fallbackSlug ?? marketId);
  const category = classifyMarketCategory(question, hintCategory);

  return {
    marketId,
    conditionId,
    slug,
    question,
    category,
    endDate: typeof raw.endDate === 'string' && raw.endDate ? raw.endDate : null,
    yesTokenId,
    noTokenId,
    yesPrice,
    noPrice,
    bestBid,
    bestAsk,
    spread,
    volume24hr: Math.max(0, toFiniteNumber(raw.volume24hr ?? raw.volumeNum ?? raw.volume, 0)),
    liquidity: Math.max(0, toFiniteNumber(raw.liquidityNum ?? raw.liquidity, 0)),
    acceptingOrders: raw.acceptingOrders !== false,
  };
}

/**
 * Read-only HTTP client for public Polymarket Gamma, Search, CLOB orderbook/history, and Geoblock APIs.
 */
export class PolymarketClient {
  private readonly gammaBaseUrl: string;
  private readonly clobBaseUrl: string;
  private readonly geoblockUrl: string;

  constructor(
    gammaBaseUrl = GAMMA_BASE,
    clobBaseUrl = CLOB_BASE,
    geoblockUrl = GEOBLOCK_URL,
  ) {
    this.gammaBaseUrl = gammaBaseUrl.replace(/\/$/, '');
    this.clobBaseUrl = clobBaseUrl.replace(/\/$/, '');
    this.geoblockUrl = geoblockUrl;
  }

  private ingestEventsPayload(
    events: unknown,
    hintCategory: PolymarketMarketCategory,
    byId: Map<string, RawPolymarketMarket>,
    maxPerEvent = 5,
    maxFeedTotal = 120,
  ): void {
    if (!Array.isArray(events)) return;
    let addedForFeed = 0;
    for (const ev of events as Array<Record<string, unknown>>) {
      if (addedForFeed >= maxFeedTotal) break;
      const evSlug = typeof ev.slug === 'string' ? ev.slug : '';
      const subMarkets = Array.isArray(ev.markets)
        ? (ev.markets as Array<Record<string, unknown>>)
        : [];
      const candidates: RawPolymarketMarket[] = [];
      for (const m of subMarkets) {
        const parsed = normalizeGammaMarket(m, hintCategory, evSlug);
        if (parsed) candidates.push(parsed);
      }
      // Prioritize near-the-money liquid strikes (0.12-0.88) so multi-strike events don't flood with lottery odds
      candidates.sort((a, b) => {
        const aTradable = a.yesPrice >= 0.12 && a.yesPrice <= 0.88 ? 0 : 1;
        const bTradable = b.yesPrice >= 0.12 && b.yesPrice <= 0.88 ? 0 : 1;
        if (aTradable !== bTradable) return aTradable - bTradable;
        const distDiff = Math.abs(a.yesPrice - 0.5) - Math.abs(b.yesPrice - 0.5);
        if (Math.abs(distDiff) > 0.05) return distDiff;
        return b.liquidity + b.volume24hr - (a.liquidity + a.volume24hr);
      });
      for (const m of candidates.slice(0, maxPerEvent)) {
        if (addedForFeed >= maxFeedTotal) break;
        if (!byId.has(m.marketId)) {
          byId.set(m.marketId, m);
          addedForFeed += 1;
        }
      }
    }
  }

  async fetchActiveMarkets(): Promise<RawPolymarketMarket[]> {
    const tagFeeds: Array<{
      tag: string;
      category: PolymarketMarketCategory;
      limit: number;
      cap: number;
    }> = [
      { tag: 'crypto', category: 'CRYPTO', limit: 20, cap: 35 },
      { tag: 'politics', category: 'POLITICS', limit: 15, cap: 30 },
      { tag: 'tech', category: 'TECH', limit: 10, cap: 20 },
      { tag: 'economy', category: 'ECONOMY', limit: 10, cap: 20 },
    ];
    const marketsUrl = `${this.gammaBaseUrl}/markets?active=true&closed=false&limit=30&order=volume24hr&ascending=false`;

    const [topMarketsRes, ...tagResponses] = await Promise.allSettled([
      fetch(marketsUrl, { signal: AbortSignal.timeout(10_000) }),
      ...tagFeeds.map((f) =>
        fetch(
          `${this.gammaBaseUrl}/events?active=true&closed=false&tag_slug=${f.tag}&limit=${f.limit}&order=volume24hr&ascending=false`,
          { signal: AbortSignal.timeout(10_000) },
        ),
      ),
    ]);

    const byId = new Map<string, RawPolymarketMarket>();
    let anySuccess = false;

    for (let i = 0; i < tagFeeds.length; i++) {
      const res = tagResponses[i];
      if (res?.status === 'fulfilled' && res.value.ok) {
        anySuccess = true;
        const payload = await res.value.json().catch(() => []);
        this.ingestEventsPayload(payload, tagFeeds[i].category, byId, 5, tagFeeds[i].cap);
      }
    }

    if (topMarketsRes.status === 'fulfilled' && topMarketsRes.value.ok) {
      anySuccess = true;
      const markets = (await topMarketsRes.value.json().catch(() => [])) as Array<
        Record<string, unknown>
      >;
      if (Array.isArray(markets)) {
        for (const m of markets) {
          const parsed = normalizeGammaMarket(m, 'GENERAL');
          if (parsed && !byId.has(parsed.marketId)) {
            byId.set(parsed.marketId, parsed);
          }
        }
      }
    }

    if (byId.size === 0 && !anySuccess) {
      throw new Error('Failed to fetch active markets from Polymarket Gamma API');
    }

    return Array.from(byId.values()).slice(0, 120);
  }

  async fetchMarketById(marketId: string): Promise<RawPolymarketMarket | null> {
    if (!marketId) return null;
    try {
      const res = await fetch(
        `${this.gammaBaseUrl}/markets/${encodeURIComponent(marketId)}`,
        { signal: AbortSignal.timeout(8_000) },
      );
      if (!res.ok) return null;
      const raw = (await res.json()) as Record<string, unknown>;
      return normalizeGammaMarket(raw, 'GENERAL');
    } catch {
      return null;
    }
  }

  async searchMarkets(query: string): Promise<RawPolymarketMarket[]> {
    const clean = query.trim();
    if (!clean) return [];
    const url = `${this.gammaBaseUrl}/public-search?q=${encodeURIComponent(clean)}&limit_per_type=15`;
    const res = await fetch(url, { signal: AbortSignal.timeout(10_000) });
    if (!res.ok) {
      throw new Error(`Polymarket search failed (${res.status})`);
    }
    const data = (await res.json().catch(() => ({}))) as {
      events?: unknown;
      markets?: unknown;
    };
    const byId = new Map<string, RawPolymarketMarket>();
    this.ingestEventsPayload(data.events, 'GENERAL', byId);
    if (Array.isArray(data.markets)) {
      for (const m of data.markets as Array<Record<string, unknown>>) {
        const parsed = normalizeGammaMarket(m, 'GENERAL');
        if (parsed && !byId.has(parsed.marketId)) {
          byId.set(parsed.marketId, parsed);
        }
      }
    }
    return Array.from(byId.values()).slice(0, 25);
  }

  async fetchOrderBook(tokenId: string): Promise<OrderBookSummary | null> {
    if (!tokenId) return null;
    try {
      const url = `${this.clobBaseUrl}/book?token_id=${encodeURIComponent(tokenId)}`;
      const res = await fetch(url, { signal: AbortSignal.timeout(8_000) });
      if (!res.ok) return null;

      const data = (await res.json()) as {
        bids?: Array<{ price: string | number; size: string | number }>;
        asks?: Array<{ price: string | number; size: string | number }>;
      };
      const bids = Array.isArray(data.bids) ? data.bids : [];
      const asks = Array.isArray(data.asks) ? data.asks : [];
      if (bids.length === 0 && asks.length === 0) return null;

      const sortedBids = [...bids]
        .map((b) => ({ price: Number(b.price), size: Number(b.size) }))
        .filter((b) => Number.isFinite(b.price) && b.price > 0 && Number.isFinite(b.size) && b.size > 0)
        .sort((a, b) => b.price - a.price);
      const sortedAsks = [...asks]
        .map((a) => ({ price: Number(a.price), size: Number(a.size) }))
        .filter((a) => Number.isFinite(a.price) && a.price > 0 && Number.isFinite(a.size) && a.size > 0)
        .sort((a, b) => a.price - b.price);

      const bestBid = sortedBids[0]?.price ?? 0;
      const bestAsk = sortedAsks[0]?.price ?? 0;
      const spread = bestBid > 0 && bestAsk > 0 ? Math.max(0, bestAsk - bestBid) : 0;

      const bidDepthUsdt = sortedBids
        .slice(0, 5)
        .reduce((acc, b) => acc + b.price * b.size, 0);
      const askDepthUsdt = sortedAsks
        .slice(0, 5)
        .reduce((acc, a) => acc + a.price * a.size, 0);

      return { bestBid, bestAsk, spread, bidDepthUsdt, askDepthUsdt };
    } catch {
      return null;
    }
  }

  async fetchPriceHistory(tokenId: string): Promise<PriceHistoryPoint[]> {
    if (!tokenId) return [];
    try {
      const url = `${this.clobBaseUrl}/prices-history?market=${encodeURIComponent(tokenId)}&interval=1d&fidelity=15`;
      const res = await fetch(url, { signal: AbortSignal.timeout(8_000) });
      if (!res.ok) return [];
      const data = (await res.json()) as {
        history?: Array<{ t: number | string; p: number | string }>;
      };
      if (!Array.isArray(data.history)) return [];
      return data.history
        .map((pt) => ({ t: Number(pt.t), p: Number(pt.p) }))
        .filter((pt) => Number.isFinite(pt.t) && Number.isFinite(pt.p) && pt.p > 0)
        .sort((a, b) => a.t - b.t);
    } catch {
      return [];
    }
  }

  async checkGeoBlock(): Promise<PolymarketGeoStatus> {
    const checkedAt = Date.now();
    try {
      const res = await fetch(this.geoblockUrl, { signal: AbortSignal.timeout(8_000) });
      if (!res.ok) {
        return { checkedAt, blocked: false, error: `HTTP ${res.status}` };
      }
      const data = (await res.json()) as {
        blocked?: boolean;
        ip?: string;
        country?: string;
        region?: string;
      };
      return {
        checkedAt,
        blocked: Boolean(data.blocked),
        ...(data.ip ? { ip: data.ip } : {}),
        ...(data.country ? { country: data.country } : {}),
        ...(data.region ? { region: data.region } : {}),
      };
    } catch (err) {
      return {
        checkedAt,
        blocked: false,
        error: err instanceof Error ? err.message : 'Geo check unavailable',
      };
    }
  }
}
