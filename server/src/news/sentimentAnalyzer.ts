import { randomUUID } from 'node:crypto';
import { GoogleGenAI } from '@google/genai';
import type {
  CoinNewsContext,
  NewsImpact,
  NewsItem,
  SentimentLabel,
} from '@bot/shared';
import {
  detectAffectedSymbols,
  isCryptoRelevantArticle,
  type RawNewsArticle,
} from './newsFetcher.js';

const BLACK_SWAN_PATTERNS = [
  /\bhack(?:ed|ing)?\b/i,
  /\bexploit(?:ed)?\b/i,
  /\bdelist(?:ed|ing)?\b/i,
  /\bbankrupt(?:cy)?\b/i,
  /\binsolven(?:t|cy)\b/i,
  /\brug\s*pull\b/i,
  /\bsec\s+sues\b/i,
  /\bfunds\s+frozen\b/i,
  /\bemergency\s+halt\b/i,
];

const NEGATION_PATTERN = /\b(not|no|never|denies|denied|dismisses|false|rumor|debunked)\b/i;

const ACTIVE_CRISIS_PATTERNS = [
  /\bfunds\s+frozen\b/i,
  /\bemergency\s+halt\b/i,
  /\bwithdrawals?\s+(?:halted|suspended|paused|frozen)\b/i,
  /\bannounces?\s+delist(?:ing)?\b/i,
  /\bsec\s+sues\b/i,
];

const RETROSPECTIVE_OR_LEGAL_PATTERN =
  /\b(tops?\s+(?:january|february|march|april|may|june|july|august|september|october|november|december|\d{4})|(?:monthly|quarterly|annual|yearly)\s+(?:report|roundup|summary|thefts?|hacks?|losses)|(?:january|february|march|april|may|june|july|august|september|october|november|december)\s+(?:crypto[\s-]*)?(?:thefts?|hacks?|exploits?|losses)|roundup|recap|retrospective|post[\s-]?mortem|judge|court|sentenc(?:e|ed|ing)|pleads?\s+guilty|settlement|restitution|reimburse(?:d|ment)?|compensat(?:e|ion)|deadline\s+to\s+return|(?:pushed|put|kept)\b[\s\S]{0,40}\b(?:agenda|spotlight|focus)|(?:global\s+)?watchdog|says\s+(?:global\s+)?(?:watchdog|regulator)|(?:years|months)\s+(?:after|later|since|ago)|fight(?:ing|s)?\s+fud|\bfud\b[\s\S]{0,30}\bfud\b|\bstock\s+(?:slides?|falls?|drops?|slips?))\b/i;

const SERVICE_RESTORED_PATTERN =
  /\b(restor(?:es?|ed|ing)|resum(?:es?|ed|ing)|reopen(?:s|ed|ing)?)\b[\s\S]{0,60}\b(trading|services|withdrawals|deposits|operations|swaps)\b/i;

const RECOVERY_PATTERN =
  /\b(?:returned|recovered|reclaimed|seized|clawed\s+back|given\s+back|rescued)\b[\s\S]{0,60}\b(?:exchange|victims?|users?|owners?|treasury|protocol|platform|wallet|funds?|assets?|crypto|tokens?|usd\d*)\b|\b(?:frozen|stolen|hacked|missing|looted)\b[\s\S]{0,60}\b(?:returned|recovered|reclaimed|seized|released)\b/i;

const NON_CRISIS_CYBER_TEST_PATTERN =
  /\b(?:hacking\s+test|penetration\s+test|pentest|bug\s+bounty|capture\s+the\s+flag|\bctf\b|cyber(?:security)?\s+(?:test|benchmark|competition|drill|exercise)|vulnerability\s+disclosure)\b/i;

const CORPORATE_RANSOM_PATTERN =
  /\bransomware\b|\b(?:hackers?|attackers?|extortionists?|threat\s+actors?)\s+(?:demand(?:s|ed|ing)?|extort(?:s|ed|ing)?)\b|\bdemand(?:s|ed|ing)?\s+(?:\$[\d.,]+\s*(?:million|billion|m|b|k)?\s+)?(?:in\s+)?(?:bitcoin|btc|monero|xmr|crypto(?:currency)?)\b|\b(?:(?:probes?|investigates?|confirms?|reports?)\s+(?:a\s+)?)?(?:data|security)\s+breach\b[\s\S]{0,80}\b(?:hackers?|demand(?:s|ed|ing)?|ransom|monero|xmr)\b|\bprobes?\s+breach\b[\s\S]{0,80}\b(?:hackers?|demand(?:s|ed|ing)?|ransom|monero|xmr)\b/i;

const CRYPTO_INFRASTRUCTURE_TARGET_PATTERN =
  /\b(?:crypto(?:currency)?[\s-]*exchange|defi|protocol|bridge|smart[\s-]?contract|hot[\s-]?wallet|liquidity[\s-]?pool|dex|cex|binance|coinbase|bybit|okx|kraken|hyperliquid|bitget)\b/i;

const PLANNED_SECURITY_UPGRADE_PATTERN =
  /\b(?:security\s+(?:upgrade|roadmap|enhancement|overhaul)|quantum[\s-]*(?:attacks?|threats?|computing|resistan(?:t|ce)|proof|defense|security)|post[\s-]?quantum|future\s+(?:quantum\s+)?(?:attacks?|threats?|risks?)|prepar(?:e|es|ing)\s+(?:for|against)\s+future|targets?\s+(?:january|february|march|april|may|june|july|august|september|october|november|december|\d{4})[\s\S]{0,60}\b(?:upgrade|security|defense|protect(?:ion)?))\b/i;

const MAJOR_SYSTEMIC_ENTITY_PATTERN =
  /\b(?:binance|coinbase|bybit|okx|kraken|bitget|upbit|robinhood|tether|usdt|circle|usdc|ethena|usde|bitcoin|btc|ethereum|eth|solana|sol|ripple|xrp|hyperliquid|sec\s+sues|cftc\s+sues)\b/i;

/**
 * Extracts the largest USD dollar figure expressed in millions from article text, or null if none found.
 */
export function extractMaxMentionedUsdMillions(text: string): number | null {
  const re = /\$\s*([\d,]+(?:\.\d+)?)\s*(billion|million|bn|mn|b|m|k)?\b/gi;
  let maxM: number | null = null;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    const raw = Number(match[1].replace(/,/g, ''));
    if (!Number.isFinite(raw) || raw <= 0) continue;
    const unit = (match[2] ?? '').toLowerCase();
    let valM: number;
    if (unit === 'billion' || unit === 'bn' || unit === 'b') {
      valM = raw * 1000;
    } else if (unit === 'million' || unit === 'mn' || unit === 'm') {
      valM = raw;
    } else if (unit === 'k') {
      valM = raw / 1000;
    } else {
      valM = raw / 1_000_000;
    }
    if (maxM === null || valM > maxM) {
      maxM = valM;
    }
  }
  return maxM;
}

/**
 * Returns true when an exploit headline mentions only a small (< $50M) unnamed protocol without systemic entities.
 */
export function isMinorUnnamedDefiHack(title: string, body = ''): boolean {
  const text = `${title}. ${body}`.trim();
  if (ACTIVE_CRISIS_PATTERNS.some((pat) => pat.test(text))) {
    return false;
  }
  if (MAJOR_SYSTEMIC_ENTITY_PATTERN.test(text)) {
    return false;
  }
  const detected = detectAffectedSymbols(text);
  const onlyMarket = detected.length > 0 && detected.every((s) => s === 'MARKET');
  const maxUsdM = extractMaxMentionedUsdMillions(text);
  return onlyMarket && maxUsdM !== null && maxUsdM < 50;
}

export function hasBlackSwanTriggerKeyword(title: string, body = ''): boolean {
  const text = `${title}. ${body}`.trim();
  return (
    BLACK_SWAN_PATTERNS.some((pat) => pat.test(text)) ||
    ACTIVE_CRISIS_PATTERNS.some((pat) => pat.test(text))
  );
}

/**
 * Returns true when a headline/summary is negated, recovered/returned, retrospective/legal,
 * planned future security upgrade, minor unnamed DeFi hack (< $50M), corporate ransomware extortion,
 * or a non-crisis cybersecurity benchmark rather than an active systemic crypto Black Swan.
 */
export function shouldSuppressBlackSwan(title: string, body = ''): boolean {
  const text = `${title}. ${body}`.trim();
  if (
    NEGATION_PATTERN.test(text) ||
    NON_CRISIS_CYBER_TEST_PATTERN.test(text) ||
    PLANNED_SECURITY_UPGRADE_PATTERN.test(text)
  ) {
    return true;
  }
  const hasActiveCrisis = ACTIVE_CRISIS_PATTERNS.some((pat) => pat.test(text));
  if (hasActiveCrisis) {
    return false;
  }
  if (
    CORPORATE_RANSOM_PATTERN.test(text) &&
    !CRYPTO_INFRASTRUCTURE_TARGET_PATTERN.test(text)
  ) {
    return true;
  }
  if (isMinorUnnamedDefiHack(title, body)) {
    return true;
  }
  return (
    RETROSPECTIVE_OR_LEGAL_PATTERN.test(text) ||
    SERVICE_RESTORED_PATTERN.test(text) ||
    RECOVERY_PATTERN.test(text)
  );
}

const BULLISH_WEIGHTS: Array<[RegExp, number]> = [
  [/\betf\s+approv(?:ed|al)\b/i, 35],
  [/\bapproval|approved\b/i, 22],
  [/\binstitutional\s+(?:demand|inflow|adoption|buying)\b/i, 26],
  [/\binflows?\b/i, 18],
  [/\brate\s+cut|dovish\b/i, 24],
  [/\bsurge[sd]?|rally|breakout|record\s+high|all-time\s+high\b/i, 20],
  [/\bpartnership|integration|upgrade|mainnet\s+launch|listing\b/i, 18],
  [/\baccumulation|whale\s+buying|bullish\b/i, 16],
];

const BEARISH_WEIGHTS: Array<[RegExp, number]> = [
  [/\blawsuit|sued|crackdown|ban(?:ned)?\b/i, 28],
  [/\boutflows?|sell-?off|dump|crash|plunge[sd]?\b/i, 22],
  [/\brate\s+hike|hawkish|hotter\s+cpi\b/i, 24],
  [/\bliquidation(?:s)?\b/i, 16],
  [/\bwarning|delay(?:ed)?|reject(?:ed|ion)?\b/i, 18],
  [/\bbearish|downtrend|breach\b/i, 18],
];

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

/**
 * Extracts rate-limit backoff duration (ms) from a Gemini API error when quota/429 is hit.
 * Returns 0 for non-rate-limit errors.
 */
export function parseGeminiRetryDelayMs(err: unknown): number {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  const retryMatch = msg.match(
    /retry\s+in\s+(?:(\d+)h)?(?:(\d+)m)?(?:(\d+(?:\.\d+)?)s)?/i,
  );
  if (retryMatch && (retryMatch[1] || retryMatch[2] || retryMatch[3])) {
    const hours = Number(retryMatch[1] ?? 0);
    const mins = Number(retryMatch[2] ?? 0);
    const secs = Number(retryMatch[3] ?? 0);
    const totalMs = Math.round((hours * 3600 + mins * 60 + secs) * 1000);
    if (totalMs > 0) {
      return clamp(totalMs, 60_000, 12 * 3_600_000);
    }
  }
  if (/429|rate\s*limit|quota\s*exceeded|resource_exhausted/i.test(msg)) {
    return 30 * 60_000;
  }
  return 0;
}

export interface LexiconResult {
  sentiment: SentimentLabel;
  score: number;
  impact: NewsImpact;
  isBlackSwan: boolean;
  summary: string;
}

/**
 * Deterministic lexicon analyzer used when GEMINI_API_KEY is unset or unavailable.
 */
export function analyzeArticleLexicon(title: string, body: string): LexiconResult {
  const text = `${title}. ${body}`.trim();
  const negated = NEGATION_PATTERN.test(text);
  const suppressedBlackSwan = shouldSuppressBlackSwan(title, body);

  let rawBlackSwan = false;
  for (const pat of BLACK_SWAN_PATTERNS) {
    if (pat.test(text)) {
      rawBlackSwan = true;
      break;
    }
  }
  const isBlackSwan = rawBlackSwan && !suppressedBlackSwan;

  let score = 0;
  for (const [pat, w] of BULLISH_WEIGHTS) {
    if (pat.test(text)) score += negated ? -w * 0.3 : w;
  }
  for (const [pat, w] of BEARISH_WEIGHTS) {
    if (pat.test(text)) score -= negated ? -w * 0.4 : w;
  }

  if (isBlackSwan) {
    score = Math.min(score - 70, -80);
  }

  const minorDefiSuppressed = rawBlackSwan && isMinorUnnamedDefiHack(title, body);
  if (minorDefiSuppressed && score < -30) {
    score = -30;
  }

  score = clamp(Math.round(score), -100, 100);
  const sentiment: SentimentLabel =
    score >= 15 ? 'BULLISH' : score <= -15 ? 'BEARISH' : 'NEUTRAL';

  let impact: NewsImpact = 'LOW';
  if (isBlackSwan) impact = 'CRITICAL';
  else if (Math.abs(score) >= 45 && !minorDefiSuppressed) impact = 'HIGH';
  else if (Math.abs(score) >= 20) impact = 'MEDIUM';

  const summary =
    isBlackSwan
      ? `CRITICAL RISK: ${title}`
      : `${sentiment} (${score >= 0 ? '+' : ''}${score}): ${title}`;

  return { sentiment, score, impact, isBlackSwan, summary };
}

export interface GeminiInteractionsLike {
  interactions: {
    create(params: Record<string, unknown>): Promise<{ output_text?: string | null }>;
  };
}

export interface SentimentBatchOptions {
  apiKey?: string;
  model?: string;
  geminiClient?: GeminiInteractionsLike;
  onError?: (err: unknown) => void;
}

interface GeminiNewsAssessment {
  index: number;
  symbols: string[];
  sentiment: SentimentLabel;
  score: number;
  impact: NewsImpact;
  isBlackSwan: boolean;
  summary: string;
}

const GEMINI_NEWS_SCHEMA = {
  type: 'object',
  properties: {
    items: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          index: { type: 'integer' },
          symbols: { type: 'array', items: { type: 'string' } },
          sentiment: { type: 'string', enum: ['BULLISH', 'BEARISH', 'NEUTRAL'] },
          score: { type: 'number' },
          impact: { type: 'string', enum: ['LOW', 'MEDIUM', 'HIGH', 'CRITICAL'] },
          isBlackSwan: { type: 'boolean' },
          summary: { type: 'string' },
        },
        required: [
          'index',
          'symbols',
          'sentiment',
          'score',
          'impact',
          'isBlackSwan',
          'summary',
        ],
      },
    },
  },
  required: ['items'],
};

function buildLexiconNewsItem(raw: RawNewsArticle, nowMs: number): NewsItem {
  const symbols = detectAffectedSymbols(`${raw.title} ${raw.summarySourceText}`);
  const res = analyzeArticleLexicon(raw.title, raw.summarySourceText);
  return {
    id: randomUUID(),
    urlHash: raw.urlHash,
    source: raw.source,
    title: raw.title,
    url: raw.url,
    publishedAt: raw.publishedAt,
    symbols,
    sentiment: res.sentiment,
    score: res.score,
    impact: res.impact,
    isBlackSwan: res.isBlackSwan,
    summary: res.summary,
    analysisSource: 'LEXICON',
    createdAt: nowMs,
  };
}

/**
 * Analyzes a batch of raw articles via Gemini Interactions API (gemini-3.8-flash),
 * automatically falling back to deterministic Lexicon scoring on missing key or API error.
 */
export async function analyzeArticlesBatch(
  articles: RawNewsArticle[],
  options: SentimentBatchOptions = {},
): Promise<NewsItem[]> {
  if (articles.length === 0) return [];
  const nowMs = Date.now();
  const client: GeminiInteractionsLike | null =
    options.geminiClient ??
    (options.apiKey?.trim()
      ? (new GoogleGenAI({ apiKey: options.apiKey.trim() }) as unknown as GeminiInteractionsLike)
      : null);

  if (!client) {
    return articles.map((a) => buildLexiconNewsItem(a, nowMs));
  }

  const results: NewsItem[] = [];
  const batchSize = 8;

  for (let offset = 0; offset < articles.length; offset += batchSize) {
    const chunk = articles.slice(offset, offset + batchSize);
    try {
      const payload = chunk.map((a, idx) => ({
        index: idx,
        source: a.source,
        title: a.title,
        excerpt: a.summarySourceText,
      }));

      const response = await client.interactions.create({
        model: options.model || 'gemini-3.8-flash',
        store: false,
        system_instruction:
          'You are an institutional crypto futures quantitative analyst. Score each news item for short-to-intraday Binance USD-M Futures impact (-100 extreme bearish to +100 extreme bullish). Map coins to Binance perpetual symbols like BTCUSDT, ETHUSDT, SOLUSDT, 1000PEPEUSDT, or MARKET for macro/Fed/SEC/market-wide news. Flag isBlackSwan=true only for active, unrecovered verified crypto major exchange/systemic protocol hacks, exploits, delistings, insolvency, or sudden severe trading halts; never flag Black Swan for planned/future security upgrades (e.g. post-quantum defense roadmaps), minor (<$50M) unnamed DeFi protocol exploits, recovered/returned funds, legal settlements, restored services, retrospectives, corporate data breaches/ransomware demands paid in crypto, or non-crypto AI/cybersecurity tests.',
        input: JSON.stringify(payload),
        response_format: {
          type: 'text',
          mime_type: 'application/json',
          schema: GEMINI_NEWS_SCHEMA,
        },
      });

      const rawText = response.output_text ?? '';
      const parsed = JSON.parse(rawText) as { items?: GeminiNewsAssessment[] };
      if (!Array.isArray(parsed.items) || parsed.items.length === 0) {
        throw new Error('Gemini returned empty news analysis items');
      }
      const byIndex = new Map<number, GeminiNewsAssessment>();
      for (const item of parsed.items ?? []) {
        byIndex.set(item.index, item);
      }

      for (let idx = 0; idx < chunk.length; idx++) {
        const raw = chunk[idx];
        const ai = byIndex.get(idx);
        if (!ai) {
          results.push(buildLexiconNewsItem(raw, nowMs));
          continue;
        }
        const fallbackSymbols = detectAffectedSymbols(
          `${raw.title} ${raw.summarySourceText}`,
        );
        const normalizedSymbols = Array.from(
          new Set(
            (ai.symbols?.length ? ai.symbols : fallbackSymbols).map((s) =>
              s.toUpperCase(),
            ),
          ),
        );
        const aiIsBlackSwan = Boolean(ai.isBlackSwan);
        const suppressAiBlackSwan =
          aiIsBlackSwan &&
          (shouldSuppressBlackSwan(raw.title, raw.summarySourceText) ||
            !hasBlackSwanTriggerKeyword(raw.title, raw.summarySourceText) ||
            !isCryptoRelevantArticle(raw.title, raw.summarySourceText));
        const finalIsBlackSwan = aiIsBlackSwan && !suppressAiBlackSwan;
        const clampedAiScore = clamp(Math.round(ai.score), -100, 100);
        const finalScore =
          suppressAiBlackSwan && clampedAiScore <= -60 ? 0 : clampedAiScore;
        const finalSentiment: SentimentLabel =
          suppressAiBlackSwan && clampedAiScore <= -60
            ? 'NEUTRAL'
            : finalScore >= 15
              ? 'BULLISH'
              : finalScore <= -15
                ? 'BEARISH'
                : 'NEUTRAL';
        const finalImpact: NewsImpact = suppressAiBlackSwan
          ? Math.abs(finalScore) >= 45
            ? 'HIGH'
            : Math.abs(finalScore) >= 20
              ? 'MEDIUM'
              : 'LOW'
          : ai.impact;

        results.push({
          id: randomUUID(),
          urlHash: raw.urlHash,
          source: raw.source,
          title: raw.title,
          url: raw.url,
          publishedAt: raw.publishedAt,
          symbols: normalizedSymbols,
          sentiment: finalSentiment,
          score: finalScore,
          impact: finalImpact,
          isBlackSwan: finalIsBlackSwan,
          summary: ai.summary || raw.title,
          analysisSource: 'GEMINI_AI',
          createdAt: nowMs,
        });
      }
    } catch (err) {
      options.onError?.(err);
      for (const raw of chunk) {
        results.push(buildLexiconNewsItem(raw, nowMs));
      }
    }
  }

  return results;
}

/**
 * Aggregates coin-specific and macro news with exponential time-decay (4h half-life).
 */
export function getCoinNewsContext(
  symbol: string,
  newsItems: NewsItem[],
  lookbackHours = 12,
  nowMs = Date.now(),
): CoinNewsContext {
  const cutoff = nowMs - lookbackHours * 3_600_000;
  const halfLifeMs = 4 * 3_600_000;
  const impactWeight: Record<NewsImpact, number> = {
    LOW: 0.6,
    MEDIUM: 1.0,
    HIGH: 1.6,
    CRITICAL: 2.5,
  };

  let weightedSum = 0;
  let totalWeight = 0;
  let articleCount = 0;
  let coinSpecificCount = 0;
  let hasRecentHighImpact = false;
  let hasBlackSwanAlert = false;
  const headlineSummaries: string[] = [];

  for (const item of newsItems) {
    if (item.publishedAt < cutoff) continue;
    const isCoinSpecific = item.symbols.includes(symbol);
    const isMacro = item.symbols.includes('MARKET');
    if (!isCoinSpecific && !isMacro) continue;

    const ageMs = Math.max(0, nowMs - item.publishedAt);
    const decay = Math.pow(0.5, ageMs / halfLifeMs);
    const specificity = isCoinSpecific ? 1.0 : 0.4;
    const w = decay * specificity * impactWeight[item.impact];

    weightedSum += item.score * w;
    totalWeight += w;
    articleCount += 1;
    if (isCoinSpecific) coinSpecificCount += 1;

    if (
      ageMs <= 2 * 3_600_000 &&
      (item.impact === 'HIGH' || item.impact === 'CRITICAL')
    ) {
      hasRecentHighImpact = true;
    }
    // Coin-specific Black Swan blocks that coin; macro Black Swan only blocks while very fresh (<=1h)
    if (item.isBlackSwan && (isCoinSpecific || ageMs <= 3_600_000)) {
      hasBlackSwanAlert = true;
    }
    if (headlineSummaries.length < 4 && (isCoinSpecific || item.impact !== 'LOW')) {
      headlineSummaries.push(`[${item.impact}] ${item.summary}`);
    }
  }

  const newsScore = totalWeight > 0 ? clamp(Math.round(weightedSum / totalWeight), -100, 100) : 0;
  const dominantSentiment: SentimentLabel =
    newsScore >= 15 ? 'BULLISH' : newsScore <= -15 ? 'BEARISH' : 'NEUTRAL';

  return {
    symbol,
    newsScore,
    articleCount,
    coinSpecificCount,
    hasRecentHighImpact,
    hasBlackSwanAlert,
    dominantSentiment,
    headlineSummaries,
  };
}
