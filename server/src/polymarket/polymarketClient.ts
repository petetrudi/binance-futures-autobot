const GAMMA_BASE = 'https://gamma-api.polymarket.com';
const CLOB_BASE = 'https://clob.polymarket.com';

export interface RawPolymarketMarket {
  marketId: string;
  conditionId: string;
  slug: string;
  question: string;
  category: 'CRYPTO' | 'GENERAL';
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

function isCryptoQuestion(question: string): boolean {
  return /\b(bitcoin|btc|ethereum|ether|eth|solana|sol|xrp|ripple|bnb|dogecoin|doge|crypto|altcoin)\b/i.test(
    question,
  );
}

function normalizeGammaMarket(
  raw: Record<string, unknown>,
  defaultCategory: 'CRYPTO' | 'GENERAL',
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
  const category: 'CRYPTO' | 'GENERAL' =
    defaultCategory === 'CRYPTO' || isCryptoQuestion(question) ? 'CRYPTO' : 'GENERAL';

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
 * Read-only HTTP client for public Polymarket Gamma & CLOB APIs (no wallet or API key required).
 */
export class PolymarketClient {
  private readonly gammaBaseUrl: string;
  private readonly clobBaseUrl: string;

  constructor(gammaBaseUrl = GAMMA_BASE, clobBaseUrl = CLOB_BASE) {
    this.gammaBaseUrl = gammaBaseUrl.replace(/\/$/, '');
    this.clobBaseUrl = clobBaseUrl.replace(/\/$/, '');
  }

  async fetchActiveMarkets(): Promise<RawPolymarketMarket[]> {
    const eventsUrl = `${this.gammaBaseUrl}/events?active=true&closed=false&tag_slug=crypto&limit=25&order=volume24hr&ascending=false`;
    const marketsUrl = `${this.gammaBaseUrl}/markets?active=true&closed=false&limit=40&order=volume24hr&ascending=false`;

    const [eventsRes, marketsRes] = await Promise.allSettled([
      fetch(eventsUrl, { signal: AbortSignal.timeout(10_000) }),
      fetch(marketsUrl, { signal: AbortSignal.timeout(10_000) }),
    ]);

    const byId = new Map<string, RawPolymarketMarket>();

    if (eventsRes.status === 'fulfilled' && eventsRes.value.ok) {
      const events = (await eventsRes.value.json().catch(() => [])) as Array<
        Record<string, unknown>
      >;
      if (Array.isArray(events)) {
        for (const ev of events) {
          const evSlug = typeof ev.slug === 'string' ? ev.slug : '';
          const subMarkets = Array.isArray(ev.markets)
            ? (ev.markets as Array<Record<string, unknown>>)
            : [];
          for (const m of subMarkets) {
            const parsed = normalizeGammaMarket(m, 'CRYPTO', evSlug);
            if (parsed && !byId.has(parsed.marketId)) {
              byId.set(parsed.marketId, parsed);
            }
          }
        }
      }
    }

    if (marketsRes.status === 'fulfilled' && marketsRes.value.ok) {
      const markets = (await marketsRes.value.json().catch(() => [])) as Array<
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

    if (byId.size === 0) {
      const bothFailed =
        (eventsRes.status === 'rejected' || !eventsRes.value.ok) &&
        (marketsRes.status === 'rejected' || !marketsRes.value.ok);
      if (bothFailed) {
        throw new Error('Failed to fetch active markets from Polymarket Gamma API');
      }
    }

    return Array.from(byId.values()).slice(0, 80);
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
}
