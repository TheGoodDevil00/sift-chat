import Exa from 'exa-js';
import { isValidHttpUrl, getCanonicalUrl } from '../../citations/normalize';
import { isSafeRemoteUrl } from '../../security/endpoint';

/** A result URL is usable only if it is a public HTTP(S) URL we may later fetch. */
function isUsableResultUrl(url: unknown): url is string {
  return typeof url === 'string' && isValidHttpUrl(url) && isSafeRemoteUrl(url);
}

/** Decode the HTML entities search snippets carry into the prompt and UI. */
function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const code = parseInt(hex, 16);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      const code = Number(dec);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    })
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

export type SearchProviderName =
  | 'exa'
  | 'firecrawl'
  | 'tavily'
  | 'brave'
  | 'ddg_html'
  | 'ddg_lite'
  | 'hn_algolia'
  | 'google_news_rss'
  | 'wikipedia'
  | 'none';

export interface SearchEvidence {
  title: string;
  url: string;
  snippet: string;
  publishedAt: string | null;
  retrievedAt: string;
  extractedContent?: string;
}

export interface SearchAttemptRecord {
  provider: SearchProviderName;
  status: 'ok' | 'empty' | 'blocked' | 'error';
  resultCount: number;
  latencyMs: number;
  note?: string;
}

export interface SearchExecutionResult {
  query: string;
  provider: SearchProviderName;
  evidence: SearchEvidence[];
  latencyMs: number;
  attempts: SearchAttemptRecord[];
}

export interface WebSearchToolInput {
  query: string;
  recency?: 'day' | 'week' | 'month' | 'any';
  maxResults?: number;
  searchKeys?: {
    exa?: string;
    firecrawl?: string;
    tavily?: string;
    brave?: string;
  };
}

export interface WebSearchTool {
  name: 'web_search';
  execute(input: WebSearchToolInput): Promise<SearchEvidence[]>;
  executeWithMeta(input: WebSearchToolInput): Promise<SearchExecutionResult>;
}

export const webSearchToolSchema = {
  name: 'web_search',
  description:
    'Search the live web for current evidence, official pricing, product release notes, changelogs, announcements, or freshness verification.',
  parameters: {
    type: 'object',
    properties: {
      query: {
        type: 'string',
        description:
          'The focused search query (e.g. "HubSpot Sales Hub pricing 2026", "Neon Postgres pricing changelog")',
      },
      recency: {
        type: 'string',
        enum: ['day', 'week', 'month', 'any'],
        description: 'Filter search by recency to isolate changes since a previous date',
      },
      maxResults: {
        type: 'number',
        description: 'Maximum number of evidence results to return (default: 5)',
      },
    },
    required: ['query'],
  },
};

function dedupeEvidence(items: SearchEvidence[]): SearchEvidence[] {
  const seen = new Set<string>();
  const out: SearchEvidence[] = [];
  for (const item of items) {
    const canonical = getCanonicalUrl(item.url);
    if (!seen.has(canonical)) {
      seen.add(canonical);
      out.push(item);
    }
  }
  return out;
}

const SEARCH_STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'what', 'how', 'are', 'was', 'were',
  'can', 'does', 'did', 'about', 'into', 'your', 'our', 'has', 'have', 'had', 'not', 'but',
  'all', 'any', 'new', 'latest', 'current', 'now', 'today', 'official', 'page', 'web', 'site',
  'api', 'pricing', 'price', 'prices', 'cost', 'costs', 'per', 'token', 'tokens', 'million',
  'input', 'output', 'model', 'models', 'release', 'notes', 'changelog', 'announcement',
  'introducing', 'check', 'please', 'find', 'look', 'search', 'details', 'info', 'information',
  'plan', 'plans', 'pro', 'tier', 'tiers', 'free', 'plus', 'team', 'enterprise', 'standard',
  'basic', 'billing', 'limit', 'limits', 'quota', 'rate', 'rates', 'vs', 'versus', 'compare',
  'comparison', 'review', 'benchmark', 'benchmarks', 'update', 'updates',
]);

const LOW_SIGNAL_HOSTS = new Set([
  'youtube.com',
  'www.youtube.com',
  'm.youtube.com',
  'youtu.be',
  'twitter.com',
  'www.twitter.com',
  'x.com',
  'www.x.com',
]);

// Short cooldown after an upstream provider explicitly returns a bot-gate / rate limit
// so subsequent tool calls in the same turn don't repeatedly hammer a blocked endpoint.
const DDG_BLOCK_COOLDOWN_MS = 5 * 60_000;
const blockedUntil = new Map<SearchProviderName, number>();

export function resetSearchProviderCooldowns(): void {
  blockedUntil.clear();
}

function extractSiteConstraint(query: string): { siteDomain: string | null; cleanQuery: string } {
  const match = query.match(/\bsite:([a-z0-9.-]+)/i);
  if (!match) return { siteDomain: null, cleanQuery: query.trim() };
  const siteDomain = match[1].toLowerCase().replace(/^www\./, '');
  const cleanQuery = query.replace(/\bsite:[a-z0-9.-]+/gi, '').replace(/\s+/g, ' ').trim();
  return { siteDomain, cleanQuery };
}

function extractCoreTokens(query: string): { coreTokens: string[]; allTokens: string[] } {
  const stripped = query
    .replace(/\bsite:[a-z0-9.-]+/gi, ' ')
    .replace(/["'()]/g, ' ')
    .toLowerCase();

  // Keep version numbers like 6.3, 16.4, 3.5 intact and also split hyphenated identifiers
  const rawTokens = stripped
    .split(/[^a-z0-9.]+/)
    .map((t) => t.replace(/^\.+|\.+$/g, ''))
    .filter((t) => t.length >= 2 || /^\d$/.test(t));

  const allTokens = Array.from(new Set(rawTokens));
  const coreTokens = allTokens.filter((t) => !SEARCH_STOPWORDS.has(t));
  return {
    coreTokens: coreTokens.length > 0 ? coreTokens : allTokens,
    allTokens,
  };
}

function matchesHost(url: string, domain: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase().replace(/^www\./, '');
    return host === domain || host.endsWith(`.${domain}`);
  } catch {
    return false;
  }
}

function isLowSignalUrl(url: string): boolean {
  try {
    return LOW_SIGNAL_HOSTS.has(new URL(url).hostname.toLowerCase());
  } catch {
    return false;
  }
}

/**
 * Filters and ranks keyless fallback results by lexical overlap with the query's
 * core subject tokens, dropping off-topic noise (e.g. unrelated Wikipedia pages)
 * and demoting video/social links below primary articles & documentation.
 */
export function filterRelevantEvidence(
  query: string,
  items: SearchEvidence[],
  maxResults: number
): SearchEvidence[] {
  if (items.length === 0) return [];
  const { siteDomain } = extractSiteConstraint(query);
  const { coreTokens, allTokens } = extractCoreTokens(query);

  const minCoreMatches =
    coreTokens.length <= 1
      ? coreTokens.length
      : Math.max(2, Math.ceil(coreTokens.length * 0.6));
  const anchorToken = coreTokens.find((t) => /[a-z]/.test(t) && t.length >= 3) || coreTokens[0];

  const scored: Array<{ item: SearchEvidence; score: number }> = [];

  for (const item of items) {
    if (siteDomain && !matchesHost(item.url, siteDomain)) {
      continue;
    }

    const haystack = `${item.title} ${item.snippet} ${item.url}`.toLowerCase();
    const titleHaystack = item.title.toLowerCase();

    if (anchorToken && !haystack.includes(anchorToken)) {
      continue;
    }

    let coreMatches = 0;
    let titleMatches = 0;
    for (const token of coreTokens) {
      if (haystack.includes(token)) {
        coreMatches++;
        if (titleHaystack.includes(token)) titleMatches++;
      }
    }

    if (coreMatches < minCoreMatches) continue;

    let extraMatches = 0;
    for (const token of allTokens) {
      if (haystack.includes(token)) extraMatches++;
    }

    const lowSignalPenalty = isLowSignalUrl(item.url) ? -3 : 0;
    const score = coreMatches * 4 + titleMatches * 2 + extraMatches + lowSignalPenalty;
    scored.push({ item, score });
  }

  scored.sort((a, b) => b.score - a.score);
  return dedupeEvidence(scored.map((s) => s.item)).slice(0, maxResults);
}

// ---------------------------------------------------------------------------
// 1. Exa: Neural Semantic Search + Content + Highlights
// ---------------------------------------------------------------------------
async function searchWithExa(
  query: string,
  maxResults: number,
  recency?: string,
  customKey?: string
): Promise<SearchEvidence[]> {
  const apiKey = customKey || process.env.EXA_API_KEY;
  if (!apiKey) throw new Error('EXA_API_KEY not configured');

  const exa = new (Exa as any)(apiKey);
  const retrievedAt = new Date().toISOString();

  let startPublishedDate: string | undefined;
  if (recency === 'day') {
    startPublishedDate = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
  } else if (recency === 'week') {
    startPublishedDate = new Date(Date.now() - 7 * 86400000).toISOString().slice(0, 10);
  } else if (recency === 'month') {
    startPublishedDate = new Date(Date.now() - 30 * 86400000).toISOString().slice(0, 10);
  }

  const result = await exa.searchAndContents(query, {
    type: 'auto',
    numResults: maxResults,
    startPublishedDate,
    text: { maxCharacters: 3500 },
    highlights: {
      numSentences: 3,
      highlightsPerUrl: 2,
    },
    livecrawl: 'fallback',
  });

  return dedupeEvidence(
    (result.results || [])
      .filter((r: any) => isUsableResultUrl(r.url))
      .map((r: any) => ({
        title: r.title || '',
        url: r.url,
        snippet: r.highlights?.join(' ') || r.text?.slice(0, 300) || '',
        publishedAt: r.publishedDate || null,
        retrievedAt,
        extractedContent: r.text || undefined,
      }))
  );
}

// ---------------------------------------------------------------------------
// 2. Firecrawl: Search + Headless Chromium Markdown Scrape
// ---------------------------------------------------------------------------
async function searchWithFirecrawl(
  query: string,
  maxResults: number,
  customKey?: string
): Promise<SearchEvidence[]> {
  const apiKey = customKey || process.env.FIRECRAWL_API_KEY;
  if (!apiKey) throw new Error('FIRECRAWL_API_KEY not configured');

  const res = await fetch('https://api.firecrawl.dev/v1/search', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      query,
      limit: maxResults,
      scrapeOptions: {
        formats: ['markdown'],
      },
    }),
    signal: AbortSignal.timeout(12000),
  });

  if (!res.ok) return [];

  const json = await res.json();
  const items: any[] = json.data || [];
  const retrievedAt = new Date().toISOString();

  return dedupeEvidence(
    items
      .filter((r: any) => isUsableResultUrl(r.url))
      .map((r: any) => ({
        title: r.metadata?.title || r.title || '',
        url: r.url,
        snippet: r.metadata?.description || r.description || '',
        publishedAt: r.metadata?.publishedDate || null,
        retrievedAt,
        extractedContent: r.markdown || r.content || undefined,
      }))
  );
}

// ---------------------------------------------------------------------------
// 3. Tavily Search
// ---------------------------------------------------------------------------
async function searchWithTavily(
  query: string,
  maxResults: number,
  recency?: string,
  customKey?: string
): Promise<SearchEvidence[]> {
  const apiKey = customKey || process.env.TAVILY_API_KEY;
  if (!apiKey) throw new Error('TAVILY_API_KEY not configured');

  const body: Record<string, unknown> = {
    query,
    max_results: maxResults,
    include_raw_content: false,
    search_depth: 'advanced',
  };

  if (recency === 'day') body.days = 1;
  else if (recency === 'week') body.days = 7;
  else if (recency === 'month') body.days = 30;

  const res = await fetch('https://api.tavily.com/search', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10000),
  });

  if (!res.ok) return [];

  const json = await res.json();
  const retrievedAt = new Date().toISOString();

  return dedupeEvidence(
    (json.results || [])
      .filter((r: any) => isUsableResultUrl(r.url))
      .map((r: any) => ({
        title: r.title || '',
        url: r.url,
        snippet: r.content || '',
        publishedAt: r.published_date || null,
        retrievedAt,
        extractedContent: r.content || undefined,
      }))
  );
}

// ---------------------------------------------------------------------------
// 4. Brave Search API (Optional API key)
// ---------------------------------------------------------------------------
async function searchWithBrave(
  query: string,
  maxResults: number,
  recency?: string,
  customKey?: string
): Promise<SearchEvidence[]> {
  const apiKey = customKey || process.env.BRAVE_API_KEY;
  if (!apiKey) throw new Error('BRAVE_API_KEY not configured');

  const params = new URLSearchParams({
    q: query,
    count: String(maxResults),
  });
  if (recency === 'day') params.set('freshness', 'pd');
  else if (recency === 'week') params.set('freshness', 'pw');
  else if (recency === 'month') params.set('freshness', 'pm');

  const res = await fetch(`https://api.search.brave.com/res/v1/web/search?${params.toString()}`, {
    method: 'GET',
    headers: {
      Accept: 'application/json',
      'X-Subscription-Token': apiKey,
    },
    signal: AbortSignal.timeout(8000),
  });

  if (!res.ok) return [];

  const json = await res.json();
  const retrievedAt = new Date().toISOString();
  const items: any[] = json.web?.results || [];

  return dedupeEvidence(
    items
      .filter((r: any) => isUsableResultUrl(r.url))
      .map((r: any) => ({
        title: r.title || '',
        url: r.url,
        snippet: r.description || (r.extra_snippets || []).join(' '),
        publishedAt: r.page_age || r.age || null,
        retrievedAt,
        extractedContent: r.extra_snippets?.length
          ? `${r.description || ''}\n${r.extra_snippets.join('\n')}`
          : undefined,
      }))
  );
}

// ---------------------------------------------------------------------------
// 5. Keyless Fallback A: DuckDuckGo HTML (fast 5s timeout, explicit block detection)
// ---------------------------------------------------------------------------
function unwrapDdgUrl(rawUrl: string): string {
  let clean = rawUrl;
  if (clean.includes('uddg=')) {
    try {
      const matchUddg = clean.match(/uddg=([^&]+)/);
      if (matchUddg) clean = decodeURIComponent(matchUddg[1]);
    } catch {}
  }
  if (clean.startsWith('//')) clean = `https:${clean}`;
  return clean;
}

async function searchWithDdgHtml(
  cleanQuery: string,
  maxResults: number,
  recency?: string
): Promise<{ evidence: SearchEvidence[]; blocked?: boolean }> {
  const retrievedAt = new Date().toISOString();
  let recencyParam = '';
  if (recency === 'day') recencyParam = '&df=d';
  else if (recency === 'week') recencyParam = '&df=w';
  else if (recency === 'month') recencyParam = '&df=m';

  const url = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(cleanQuery)}${recencyParam}`;
  const response = await fetch(url, {
    headers: {
      'User-Agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'en-US,en;q=0.5',
    },
    signal: AbortSignal.timeout(5000),
  });

  // 202 / 403 / 429 indicates an anti-bot gate — never bypass; immediately fall back cleanly.
  if (response.status === 202 || response.status === 403 || response.status === 429) {
    return { evidence: [], blocked: true };
  }
  if (!response.ok) return { evidence: [] };

  const html = await response.text();
  if (/anomaly-modal|bot\s+check|challenge-form/i.test(html)) {
    return { evidence: [], blocked: true };
  }

  const results: SearchEvidence[] = [];
  const itemRegex =
    /<h2[^>]*class="[^"]*result__title[^"]*"[^>]*>[\s\S]*?<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>[\s\S]*?(?:<a[^>]*class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/a>|<div[^>]*class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/div>)/gi;

  let match: RegExpExecArray | null;
  while ((match = itemRegex.exec(html)) !== null && results.length < maxResults) {
    const rawUrl = unwrapDdgUrl(match[1]);
    const title = decodeHtmlEntities(match[2].replace(/<[^>]+>/g, '')).trim();
    const snippet = decodeHtmlEntities((match[3] || match[4] || '').replace(/<[^>]+>/g, '')).trim();

    let publishedAt: string | null = null;
    const dateMatch = snippet.match(
      /^([A-Za-z]{3}\s+\d{1,2},?\s+\d{4}|\d{1,2}\s+[A-Za-z]{3}\s+\d{4}|\d+\s+(?:days?|hours?|weeks?|months?)\s+ago)/i
    );
    if (dateMatch) publishedAt = dateMatch[1];

    if (isUsableResultUrl(rawUrl)) {
      results.push({
        title: title || getCanonicalUrl(rawUrl),
        url: rawUrl,
        snippet,
        publishedAt,
        retrievedAt,
        extractedContent: undefined,
      });
    }
  }

  return { evidence: dedupeEvidence(results) };
}

// ---------------------------------------------------------------------------
// 6. Keyless Fallback B: DuckDuckGo Lite endpoint
// ---------------------------------------------------------------------------
async function searchWithDdgLite(
  cleanQuery: string,
  maxResults: number
): Promise<{ evidence: SearchEvidence[]; blocked?: boolean }> {
  const retrievedAt = new Date().toISOString();
  const response = await fetch(
    `https://lite.duckduckgo.com/lite/?q=${encodeURIComponent(cleanQuery)}`,
    {
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
        Accept: 'text/html',
      },
      signal: AbortSignal.timeout(5000),
    }
  );

  if (response.status === 202 || response.status === 403 || response.status === 429) {
    return { evidence: [], blocked: true };
  }
  if (!response.ok) return { evidence: [] };

  const html = await response.text();
  if (/anomaly-modal|bot\s+check|challenge-form/i.test(html)) {
    return { evidence: [], blocked: true };
  }

  const results: SearchEvidence[] = [];
  const linkRegex = /<a[^>]*class=['"]result-link['"][^>]*href=['"]([^'"]+)['"][^>]*>([\s\S]*?)<\/a>/gi;
  const snippetRegex = /<td[^>]*class=['"]result-snippet['"][^>]*>([\s\S]*?)<\/td>/gi;

  const links: Array<{ url: string; title: string }> = [];
  let m: RegExpExecArray | null;
  while ((m = linkRegex.exec(html)) !== null && links.length < maxResults) {
    const url = unwrapDdgUrl(m[1]);
    if (isUsableResultUrl(url)) {
      links.push({ url, title: decodeHtmlEntities(m[2].replace(/<[^>]+>/g, '')).trim() });
    }
  }

  const snippets: string[] = [];
  while ((m = snippetRegex.exec(html)) !== null && snippets.length < links.length) {
    snippets.push(decodeHtmlEntities(m[1].replace(/<[^>]+>/g, '')).trim());
  }

  for (let i = 0; i < links.length; i++) {
    results.push({
      title: links[i].title || getCanonicalUrl(links[i].url),
      url: links[i].url,
      snippet: snippets[i] || '',
      publishedAt: null,
      retrievedAt,
    });
  }

  return { evidence: dedupeEvidence(results) };
}

// ---------------------------------------------------------------------------
// 7. Keyless Fallback C: Hacker News Algolia Public Search API (direct primary URLs)
// ---------------------------------------------------------------------------
async function searchWithHnAlgolia(
  rawQuery: string,
  maxResults: number,
  recency?: string
): Promise<SearchEvidence[]> {
  const { cleanQuery } = extractSiteConstraint(rawQuery);
  const { coreTokens } = extractCoreTokens(cleanQuery);
  const searchQuery = coreTokens.slice(0, 6).join(' ') || cleanQuery;
  if (!searchQuery) return [];

  const retrievedAt = new Date().toISOString();
  const params = new URLSearchParams({
    query: searchQuery,
    tags: 'story',
    hitsPerPage: String(Math.max(maxResults * 3, 12)),
    optionalWords: searchQuery,
  });

  if (recency === 'day') {
    params.set('numericFilters', `created_at_i>${Math.floor((Date.now() - 86400_000) / 1000)}`);
  } else if (recency === 'week') {
    params.set('numericFilters', `created_at_i>${Math.floor((Date.now() - 7 * 86400_000) / 1000)}`);
  } else if (recency === 'month') {
    params.set('numericFilters', `created_at_i>${Math.floor((Date.now() - 30 * 86400_000) / 1000)}`);
  }

  const res = await fetch(`https://hn.algolia.com/api/v1/search?${params.toString()}`, {
    headers: {
      Accept: 'application/json',
      'User-Agent': 'SiftResearchAgent/1.0',
    },
    signal: AbortSignal.timeout(4500),
  });

  if (!res.ok) return [];
  const json = await res.json();
  const hits: any[] = json.hits || [];

  const candidates: SearchEvidence[] = [];
  for (const hit of hits) {
    if (!isUsableResultUrl(hit.url)) continue;
    const title = decodeHtmlEntities(String(hit.title || '')).trim();
    if (!title) continue;
    const storyText = hit.story_text
      ? decodeHtmlEntities(String(hit.story_text).replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim()
      : '';
    candidates.push({
      title,
      url: hit.url,
      snippet: storyText.slice(0, 320) || `${title} (${hit.points ?? 0} pts on HN)`,
      publishedAt: hit.created_at || null,
      retrievedAt,
    });
  }

  return filterRelevantEvidence(rawQuery, candidates, maxResults);
}

// ---------------------------------------------------------------------------
// 8. Keyless Fallback D: Google News Public RSS Feed (fresh dated coverage)
// ---------------------------------------------------------------------------
async function searchWithGoogleNewsRss(
  rawQuery: string,
  maxResults: number,
  recency?: string
): Promise<SearchEvidence[]> {
  const { siteDomain, cleanQuery } = extractSiteConstraint(rawQuery);
  const { coreTokens } = extractCoreTokens(cleanQuery);
  const baseQuery = coreTokens.slice(0, 7).join(' ') || cleanQuery;
  if (!baseQuery) return [];

  let q = siteDomain ? `${baseQuery} site:${siteDomain}` : baseQuery;
  if (recency === 'day') q += ' when:1d';
  else if (recency === 'week') q += ' when:7d';
  else if (recency === 'month') q += ' when:30d';

  const retrievedAt = new Date().toISOString();
  const url = `https://news.google.com/rss/search?q=${encodeURIComponent(q)}&hl=en-US&gl=US&ceid=US:en`;
  const res = await fetch(url, {
    headers: {
      Accept: 'application/rss+xml, application/xml, text/xml',
      'User-Agent': 'SiftResearchAgent/1.0',
    },
    signal: AbortSignal.timeout(4500),
  });

  if (!res.ok) return [];
  const xml = await res.text();
  const candidates: SearchEvidence[] = [];
  const itemRe = /<item>([\s\S]*?)<\/item>/gi;
  let match: RegExpExecArray | null;

  while ((match = itemRe.exec(xml)) !== null && candidates.length < maxResults * 3) {
    const block = match[1];
    const readTag = (tag: string) => {
      const m = block.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`, 'i'));
      return m ? decodeHtmlEntities(m[1].replace(/^<!\[CDATA\[|\]\]>$/g, '')).trim() : '';
    };
    const title = readTag('title');
    const link = readTag('link');
    const pubDate = readTag('pubDate') || null;
    const sourceName = readTag('source');

    if (!title || !isUsableResultUrl(link)) continue;
    candidates.push({
      title,
      url: link,
      snippet: sourceName ? `${title} — Reported by ${sourceName}${pubDate ? ` (${pubDate})` : ''}` : title,
      publishedAt: pubDate,
      retrievedAt,
    });
  }

  // Note: Google News RSS URLs are news.google.com links, so match on query without site: host filter
  return filterRelevantEvidence(cleanQuery, candidates, maxResults);
}

// ---------------------------------------------------------------------------
// 9. Keyless Fallback E: Wikipedia Search API (encyclopedic last resort)
// ---------------------------------------------------------------------------
async function searchWithWikipedia(
  rawQuery: string,
  maxResults: number
): Promise<SearchEvidence[]> {
  // Never hit Wikipedia for domain-scoped site: queries (e.g. site:openai.com)
  const { siteDomain, cleanQuery } = extractSiteConstraint(rawQuery);
  if (siteDomain && !siteDomain.endsWith('wikipedia.org')) {
    return [];
  }
  if (!cleanQuery) return [];

  const retrievedAt = new Date().toISOString();
  const params = new URLSearchParams({
    action: 'query',
    list: 'search',
    srsearch: cleanQuery,
    srlimit: String(Math.min(maxResults * 2, 8)),
    format: 'json',
    utf8: '1',
  });

  const res = await fetch(`https://en.wikipedia.org/w/api.php?${params.toString()}`, {
    headers: {
      Accept: 'application/json',
      'User-Agent': 'SiftResearchAgent/1.0 (https://github.com/sift-chat)',
    },
    signal: AbortSignal.timeout(4500),
  });

  if (!res.ok) return [];
  const json = await res.json();
  const items: any[] = json.query?.search || [];

  const candidates = items.map((item) => {
    const slug = encodeURIComponent(String(item.title || '').replace(/\s+/g, '_'));
    const url = `https://en.wikipedia.org/wiki/${slug}`;
    const snippet = decodeHtmlEntities(String(item.snippet || '').replace(/<[^>]+>/g, '')).trim();
    return {
      title: String(item.title || 'Wikipedia'),
      url,
      snippet,
      publishedAt: item.timestamp || null,
      retrievedAt,
    };
  });

  return filterRelevantEvidence(cleanQuery, candidates, maxResults);
}

// ---------------------------------------------------------------------------
// Unified Search Tool Cascade with Full Attempt Telemetry
// ---------------------------------------------------------------------------
export const internalWebSearchTool: WebSearchTool = {
  name: 'web_search',
  async execute(input: WebSearchToolInput): Promise<SearchEvidence[]> {
    const res = await this.executeWithMeta(input);
    return res.evidence;
  },

  async executeWithMeta(input: WebSearchToolInput): Promise<SearchExecutionResult> {
    const started = Date.now();
    const query = (input.query || '').trim();
    if (!query) {
      return { query: '', provider: 'none', evidence: [], latencyMs: 0, attempts: [] };
    }

    const max = Math.min(Math.max(input.maxResults || 5, 1), 10);
    const exaKey = input.searchKeys?.exa || process.env.EXA_API_KEY;
    const firecrawlKey = input.searchKeys?.firecrawl || process.env.FIRECRAWL_API_KEY;
    const tavilyKey = input.searchKeys?.tavily || process.env.TAVILY_API_KEY;
    const braveKey = input.searchKeys?.brave || process.env.BRAVE_API_KEY;
    const attempts: SearchAttemptRecord[] = [];

    const runProvider = async (
      provider: SearchProviderName,
      fn: () => Promise<{ evidence: SearchEvidence[]; blocked?: boolean }>
    ): Promise<SearchEvidence[] | null> => {
      const cooldownUntil = blockedUntil.get(provider);
      if (cooldownUntil && Date.now() < cooldownUntil) {
        attempts.push({
          provider,
          status: 'blocked',
          resultCount: 0,
          latencyMs: 0,
          note: 'Skipped during block cooldown',
        });
        return null;
      }

      const t0 = Date.now();
      try {
        const { evidence, blocked } = await fn();
        const latencyMs = Date.now() - t0;
        if (blocked) {
          if (provider === 'ddg_html' || provider === 'ddg_lite') {
            blockedUntil.set(provider, Date.now() + DDG_BLOCK_COOLDOWN_MS);
          }
          attempts.push({ provider, status: 'blocked', resultCount: 0, latencyMs, note: 'Rate-limited or bot-gated' });
          return null;
        }
        if (evidence.length > 0) {
          attempts.push({ provider, status: 'ok', resultCount: evidence.length, latencyMs });
          return evidence;
        }
        attempts.push({ provider, status: 'empty', resultCount: 0, latencyMs });
        return null;
      } catch (err: any) {
        attempts.push({
          provider,
          status: 'error',
          resultCount: 0,
          latencyMs: Date.now() - t0,
          note: err?.message?.slice(0, 120) || 'Search provider error',
        });
        return null;
      }
    };

    const configuredChain: Array<{
      provider: SearchProviderName;
      enabled: boolean;
      run: () => Promise<{ evidence: SearchEvidence[]; blocked?: boolean }>;
    }> = [
      {
        provider: 'exa',
        enabled: Boolean(exaKey),
        run: async () => ({ evidence: await searchWithExa(query, max, input.recency, exaKey) }),
      },
      {
        provider: 'firecrawl',
        enabled: Boolean(firecrawlKey),
        run: async () => ({ evidence: await searchWithFirecrawl(query, max, firecrawlKey) }),
      },
      {
        provider: 'tavily',
        enabled: Boolean(tavilyKey),
        run: async () => ({ evidence: await searchWithTavily(query, max, input.recency, tavilyKey) }),
      },
      {
        provider: 'brave',
        enabled: Boolean(braveKey),
        run: async () => ({ evidence: await searchWithBrave(query, max, input.recency, braveKey) }),
      },
      {
        provider: 'ddg_html',
        enabled: true,
        run: () => searchWithDdgHtml(query, max, input.recency),
      },
      {
        provider: 'ddg_lite',
        enabled: true,
        run: () => searchWithDdgLite(query, max),
      },
      {
        provider: 'hn_algolia',
        enabled: true,
        run: async () => ({ evidence: await searchWithHnAlgolia(query, max, input.recency) }),
      },
      {
        provider: 'google_news_rss',
        enabled: true,
        run: async () => ({ evidence: await searchWithGoogleNewsRss(query, max, input.recency) }),
      },
      {
        provider: 'wikipedia',
        enabled: true,
        run: async () => ({ evidence: await searchWithWikipedia(query, max) }),
      },
    ];

    for (const step of configuredChain) {
      if (!step.enabled) continue;
      const evidence = await runProvider(step.provider, step.run);
      if (evidence && evidence.length > 0) {
        return {
          query,
          provider: step.provider,
          evidence,
          latencyMs: Date.now() - started,
          attempts,
        };
      }
    }

    return {
      query,
      provider: 'none',
      evidence: [],
      latencyMs: Date.now() - started,
      attempts,
    };
  },
};
