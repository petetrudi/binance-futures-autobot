import { describe, expect, it, vi } from 'vitest';
import type { NewsItem } from '@bot/shared';
import {
  detectAffectedSymbols,
  isCryptoRelevantArticle,
  parseRssFeedXml,
} from '../news/newsFetcher.js';
import {
  analyzeArticleLexicon,
  analyzeArticlesBatch,
  getCoinNewsContext,
  parseGeminiRetryDelayMs,
} from '../news/sentimentAnalyzer.js';

describe('News fetcher and sentiment intelligence', () => {
  it('parses RSS XML with CDATA and strips HTML cleanly', () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
    <rss version="2.0"><channel>
      <item>
        <title><![CDATA[Solana ETF inflows surge to record high]]></title>
        <link>https://example.com/sol-etf</link>
        <pubDate>Tue, 24 Nov 2026 05:30:00 GMT</pubDate>
        <description><![CDATA[<p>Institutional demand for <b>SOL</b> accelerates.</p>]]></description>
      </item>
    </channel></rss>`;

    const parsed = parseRssFeedXml(xml, 'CoinTelegraph');
    expect(parsed).toHaveLength(1);
    expect(parsed[0].title).toBe('Solana ETF inflows surge to record high');
    expect(parsed[0].summarySourceText).toContain('Institutional demand for SOL accelerates.');
    expect(parsed[0].url).toBe('https://example.com/sol-etf');
  });

  it('detects coin symbols and macro MARKET keywords accurately', () => {
    expect(detectAffectedSymbols('Bitcoin and Ethereum rally as Fed hints rate cut')).toEqual(
      expect.arrayContaining(['BTCUSDT', 'ETHUSDT', 'MARKET']),
    );
    expect(detectAffectedSymbols('Pepe memecoin breaks out on Binance')).toContain('1000PEPEUSDT');
    expect(detectAffectedSymbols('Solana DeFi TVL surges')).toContain('SOLUSDT');
  });

  it('classifies bullish, bearish, negated, and Black Swan headlines in lexicon analyzer', () => {
    const bull = analyzeArticleLexicon(
      'Bitcoin ETF approval sparks massive institutional inflows and rally',
      '',
    );
    expect(bull.sentiment).toBe('BULLISH');
    expect(bull.score).toBeGreaterThan(35);
    expect(bull.isBlackSwan).toBe(false);

    const blackSwan = analyzeArticleLexicon(
      'Major protocol suffers $120M exploit and hack; Binance announces delisting',
      '',
    );
    expect(blackSwan.sentiment).toBe('BEARISH');
    expect(blackSwan.isBlackSwan).toBe(true);
    expect(blackSwan.impact).toBe('CRITICAL');

    const negated = analyzeArticleLexicon(
      'Binance denies rumors: exchange was not hacked and funds remain safe',
      '',
    );
    expect(negated.isBlackSwan).toBe(false);

    const roundup = analyzeArticleLexicon(
      'French bank’s $133M hack tops November crypto-linked thefts: PeckShield',
      'Monthly security roundup comparing traditional finance and crypto incidents.',
    );
    expect(roundup.isBlackSwan).toBe(false);

    const legalRecovery = analyzeArticleLexicon(
      'Judge backs six-week deadline to return crypto from Binance hack',
      'Court backs restitution plan to return funds to victims.',
    );
    expect(legalRecovery.isBlackSwan).toBe(false);

    const serviceRestored = analyzeArticleLexicon(
      'Mercado Bitcoin restores more trading services after $49M hack',
      'Exchange resumes spot markets and gradually reopens withdrawals.',
    );
    expect(serviceRestored.isBlackSwan).toBe(false);

    const reopenedStory = analyzeArticleLexicon(
      'EXCLUSIVE: How THORChain reopened Ether trading after the $1.5B Bybit hack',
      'Protocol restored ETH swaps following an earlier exchange exploit.',
    );
    expect(reopenedStory.isBlackSwan).toBe(false);

    const activeHack = analyzeArticleLexicon(
      'Bybit suffers $1.4B exploit; emergency halt on withdrawals',
      'Suspicious outflows prompt immediate withdrawal freeze.',
    );
    expect(activeHack.isBlackSwan).toBe(true);

    const recoveredFunds = analyzeArticleLexicon(
      'Frozen USD1 from Binance hack returned to exchange',
      'Authorities and investigators coordinated the return of previously frozen assets.',
    );
    expect(recoveredFunds.isBlackSwan).toBe(false);

    const cyberBenchmark = analyzeArticleLexicon(
      'OpenAI’s GPT-6.2 Astra Cracked the UK’s Toughest Hacking Test in Five Hours for $50',
      'AI model passed a cybersecurity capture-the-flag benchmark.',
    );
    expect(cyberBenchmark.isBlackSwan).toBe(false);

    const corporateRansomware = analyzeArticleLexicon(
      'Nestlé Probes Breach as Hackers Demand $80 Million in Bitcoin or Monero',
      'Threat actors threatened to leak corporate files unless ransom is paid.',
    );
    expect(corporateRansomware.isBlackSwan).toBe(false);

    const cryptoExchangeRansom = analyzeArticleLexicon(
      'Major crypto exchange suffers hot wallet hack; attackers demand $50M',
      'Protocol funds drained before freeze.',
    );
    expect(cryptoExchangeRansom.isBlackSwan).toBe(true);

    const fatfPolicyReflection = analyzeArticleLexicon(
      "Binance Hack Pushed Crypto 'Up the Agenda,' Says Global Watchdog FATF",
      'Policy review discusses how past exchange incidents shaped compliance standards.',
    );
    expect(fatfPolicyReflection.isBlackSwan).toBe(false);

    const plannedQuantumUpgrade = analyzeArticleLexicon(
      'Bybit targets September 2027 for security upgrade against future quantum attacks',
      'Exchange outlines long-term post-quantum cryptography roadmap.',
    );
    expect(plannedQuantumUpgrade.isBlackSwan).toBe(false);

    const minorDefiHack = analyzeArticleLexicon(
      'DeFi protocol collected $2.68 million in fees as a hack wiped out $9.9 million in its deposits',
      'Small unnamed decentralized lending pool suffered an exploit before pausing contracts.',
    );
    expect(minorDefiHack.isBlackSwan).toBe(false);
    expect(minorDefiHack.impact).not.toBe('CRITICAL');
  });

  it('aggregates coin-specific and macro news with exponential time decay', () => {
    const now = Date.now();
    const items: NewsItem[] = [
      {
        id: '1',
        urlHash: 'h1',
        source: 'CoinDesk',
        title: 'SOL institutional adoption grows',
        url: 'https://example.com/1',
        publishedAt: now - 30 * 60_000,
        symbols: ['SOLUSDT'],
        sentiment: 'BULLISH',
        score: 70,
        impact: 'HIGH',
        isBlackSwan: false,
        summary: 'Strong SOL adoption',
        analysisSource: 'LEXICON',
        createdAt: now,
      },
      {
        id: '2',
        urlHash: 'h2',
        source: 'Decrypt',
        title: 'Fed CPI cooling boosts risk assets',
        url: 'https://example.com/2',
        publishedAt: now - 60 * 60_000,
        symbols: ['MARKET'],
        sentiment: 'BULLISH',
        score: 40,
        impact: 'MEDIUM',
        isBlackSwan: false,
        summary: 'Macro tailwind',
        analysisSource: 'LEXICON',
        createdAt: now,
      },
    ];

    const ctx = getCoinNewsContext('SOLUSDT', items, 12, now);
    expect(ctx.newsScore).toBeGreaterThan(40);
    expect(ctx.coinSpecificCount).toBe(1);
    expect(ctx.hasRecentHighImpact).toBe(true);
    expect(ctx.dominantSentiment).toBe('BULLISH');
  });

  it('does not let stale macro Black Swan news block unrelated coins', () => {
    const now = Date.now();
    const base: NewsItem = {
      id: 'bs',
      urlHash: 'bs',
      source: 'CoinTelegraph',
      title: 'Exchange hack funds moved through mixers',
      url: 'https://example.com/bs',
      publishedAt: now - 3 * 3_600_000,
      symbols: ['MARKET'],
      sentiment: 'BEARISH',
      score: -85,
      impact: 'CRITICAL',
      isBlackSwan: true,
      summary: 'Old hack follow-up',
      analysisSource: 'LEXICON',
      createdAt: now,
    };
    expect(getCoinNewsContext('SOLUSDT', [base], 12, now).hasBlackSwanAlert).toBe(false);
    expect(
      getCoinNewsContext('SOLUSDT', [{ ...base, publishedAt: now - 20 * 60_000 }], 12, now)
        .hasBlackSwanAlert,
    ).toBe(true);
    expect(
      getCoinNewsContext('SOLUSDT', [{ ...base, symbols: ['SOLUSDT'] }], 12, now)
        .hasBlackSwanAlert,
    ).toBe(true);
  });

  it('uses Gemini Interactions API when available and gracefully falls back on failure', async () => {
    const now = Date.now();
    const rawArticles = [
      {
        urlHash: 'u1',
        source: 'CoinDesk',
        title: 'Ethereum L2 blobs hit record throughput after upgrade',
        url: 'https://example.com/eth-l2',
        publishedAt: now,
        summarySourceText: 'Network fees drop sharply while adoption increases.',
      },
    ];

    const mockClient = {
      interactions: {
        create: vi.fn().mockResolvedValue({
          output_text: JSON.stringify({
            items: [
              {
                index: 0,
                symbols: ['ETHUSDT'],
                sentiment: 'BULLISH',
                score: 72,
                impact: 'HIGH',
                isBlackSwan: false,
                summary: 'Upgrade lowers L2 fees and increases ETH network utility.',
              },
            ],
          }),
        }),
      },
    };

    const analyzed = await analyzeArticlesBatch(rawArticles, {
      geminiClient: mockClient as never,
      model: 'gemini-3.8-flash',
    });

    expect(mockClient.interactions.create).toHaveBeenCalledWith(
      expect.objectContaining({
        model: 'gemini-3.8-flash',
        store: false,
      }),
    );
    expect(analyzed[0].analysisSource).toBe('GEMINI_AI');
    expect(analyzed[0].score).toBe(72);
    expect(analyzed[0].symbols).toContain('ETHUSDT');

    const failingClient = {
      interactions: {
        create: vi.fn().mockRejectedValue(new Error('Quota exceeded')),
      },
    };
    const onError = vi.fn();
    const fallback = await analyzeArticlesBatch(rawArticles, {
      geminiClient: failingClient as never,
      model: 'gemini-3.8-flash',
      onError,
    });
    expect(onError).toHaveBeenCalledTimes(1);
    expect(fallback[0].analysisSource).toBe('LEXICON');
    expect(fallback[0].symbols).toContain('ETHUSDT');

    // Gemini AI hallucinations flagging returned/recovered funds as Black Swan must be suppressed deterministically
    const geminiFalseBsClient = {
      interactions: {
        create: vi.fn().mockResolvedValue({
          output_text: JSON.stringify({
            items: [
              {
                index: 0,
                symbols: ['MARKET'],
                sentiment: 'BEARISH',
                score: -80,
                impact: 'CRITICAL',
                isBlackSwan: true,
                summary: 'CRITICAL RISK: Frozen USD1 returned to Binance',
              },
              {
                index: 1,
                symbols: ['BTCUSDT'],
                sentiment: 'BEARISH',
                score: -85,
                impact: 'CRITICAL',
                isBlackSwan: true,
                summary: 'CRITICAL RISK: Nestlé ransomware demand in Bitcoin',
              },
              {
                index: 2,
                symbols: ['BTCUSDT'],
                sentiment: 'BEARISH',
                score: -75,
                impact: 'CRITICAL',
                isBlackSwan: true,
                summary: 'CRITICAL RISK: Cloudflare stock slides on FUD',
              },
              {
                index: 3,
                symbols: ['MARKET'],
                sentiment: 'BEARISH',
                score: -80,
                impact: 'CRITICAL',
                isBlackSwan: true,
                summary: 'CRITICAL RISK: Bybit quantum upgrade',
              },
              {
                index: 4,
                symbols: ['MARKET'],
                sentiment: 'BEARISH',
                score: -80,
                impact: 'CRITICAL',
                isBlackSwan: true,
                summary: 'CRITICAL RISK: DeFi protocol $9.9 million hack',
              },
            ],
          }),
        }),
      },
    };
    const filteredAi = await analyzeArticlesBatch(
      [
        {
          urlHash: 'u-ret',
          source: 'CoinTelegraph',
          title: 'Frozen USD1 from Binance hack returned to exchange',
          url: 'https://example.com/returned',
          publishedAt: now,
          summarySourceText: 'Previously frozen funds were returned.',
        },
        {
          urlHash: 'u-nestle',
          source: 'Decrypt',
          title: 'Nestlé Probes Breach as Hackers Demand $80 Million in Bitcoin or Monero',
          url: 'https://example.com/nestle',
          publishedAt: now,
          summarySourceText: 'Corporate breach ransom extortion notice.',
        },
        {
          urlHash: 'u-cf',
          source: 'CoinDesk',
          title: 'Cloudflare Stock Slides as Bitcoin Backers Fight FUD With FUD',
          url: 'https://example.com/cf',
          publishedAt: now,
          summarySourceText: 'Equity market commentary on infrastructure stock.',
        },
        {
          urlHash: 'u-quantum',
          source: 'CoinDesk',
          title: 'Bybit targets September 2027 for security upgrade against future quantum attacks',
          url: 'https://example.com/quantum',
          publishedAt: now,
          summarySourceText: 'Long-term security roadmap for post-quantum keys.',
        },
        {
          urlHash: 'u-minordefi',
          source: 'Decrypt',
          title: 'DeFi protocol collected $2.68 million in fees as a hack wiped out $9.9 million in its deposits',
          url: 'https://example.com/minordefi',
          publishedAt: now,
          summarySourceText: 'Unnamed DeFi pool lost $9.9M in deposits.',
        },
      ],
      { geminiClient: geminiFalseBsClient as never, model: 'gemini-3.8-flash' },
    );
    expect(filteredAi[0].isBlackSwan).toBe(false);
    expect(filteredAi[0].score).toBe(0);
    expect(filteredAi[0].impact).toBe('LOW');
    expect(filteredAi[1].analysisSource).toBe('GEMINI_AI');
    expect(filteredAi[1].isBlackSwan).toBe(false);
    expect(filteredAi[1].score).toBe(0);
    expect(filteredAi[2].isBlackSwan).toBe(false);
    expect(filteredAi[2].score).toBe(0);
    expect(filteredAi[3].isBlackSwan).toBe(false);
    expect(filteredAi[3].score).toBe(0);
    expect(filteredAi[4].isBlackSwan).toBe(false);
    expect(filteredAi[4].score).toBe(0);
  });

  it('filters out off-topic non-crypto articles while retaining crypto and macro catalysts', () => {
    expect(
      isCryptoRelevantArticle(
        'Amazon enters open-weight AI race with first frontier model, Ergo',
        'Amazon Web Services launched a new AI foundation model.',
      ),
    ).toBe(false);
    expect(
      isCryptoRelevantArticle(
        'Warren Buffett, billionaire investor and Berkshire icon, dies at 96',
        'Tributes pour in for the Berkshire Hathaway chairman.',
      ),
    ).toBe(false);
    expect(
      isCryptoRelevantArticle(
        "Nvidia's Jensen Huang Tells Congress He Didn't Believe Alice Huang Was a Chinese Spy",
        'Chipmaker CEO discusses semiconductor export policy.',
      ),
    ).toBe(false);
    expect(
      isCryptoRelevantArticle(
        'OpenAI’s GPT-6.2 Astra Cracked the UK’s Toughest Hacking Test in Five Hours for $50',
        'AI benchmark evaluates automated penetration testing speed.',
      ),
    ).toBe(false);

    expect(
      isCryptoRelevantArticle(
        'Fed’s Bowman warns stablecoin rules may miss GENIUS Act start date',
        'Regulatory timeline update for dollar-backed tokens.',
      ),
    ).toBe(true);
    expect(
      isCryptoRelevantArticle(
        'WLFI surges as World Liberty Financial updates DeFi lending pool',
        'Token rallies across perpetual markets.',
      ),
    ).toBe(true);
    expect(
      isCryptoRelevantArticle(
        'Zcash shielded pool sees record inflows ahead of halving',
        'ZEC volume climbs on major exchanges.',
      ),
    ).toBe(true);
  });

  it('parses Gemini 429 retry-in durations accurately for rate-limit cooldowns', () => {
    const msg =
      '429 Rate limit exceeded for model gemini-3.8-flash (limit: 20 requests per day on Free Tier). Please retry in 6h4m53s or upgrade your tier at https://ai.dev/rate-limit.';
    const ms = parseGeminiRetryDelayMs(new Error(msg));
    expect(ms).toBe((6 * 3600 + 4 * 60 + 53) * 1000);

    expect(parseGeminiRetryDelayMs(new Error('429 Quota exceeded'))).toBe(30 * 60_000);
    expect(parseGeminiRetryDelayMs(new Error('Network timeout'))).toBe(0);
  });
});
