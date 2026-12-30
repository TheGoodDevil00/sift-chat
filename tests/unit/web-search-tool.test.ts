import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  internalWebSearchTool,
  resetSearchProviderCooldowns,
  filterRelevantEvidence,
} from '@/lib/agent/tools/web-search';

describe('WebSearchTool resilient fallback cascade', () => {
  const originalFetch = global.fetch;

  beforeEach(() => {
    resetSearchProviderCooldowns();
  });

  afterEach(() => {
    global.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('returns empty evidence with zero network calls for blank queries', async () => {
    const fetchSpy = vi.fn();
    global.fetch = fetchSpy as any;

    const res = await internalWebSearchTool.executeWithMeta({ query: '   ' });
    expect(res.evidence).toEqual([]);
    expect(res.provider).toBe('none');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('falls back from DDG HTML bot-challenge (HTTP 202) to DDG Lite and records full attempt telemetry', async () => {
    global.fetch = vi.fn().mockImplementation(async (url: string) => {
      if (url.includes('html.duckduckgo.com')) {
        return {
          ok: true,
          status: 202,
          text: async () => '<html><body>Please confirm you are human</body></html>',
        };
      }
      if (url.includes('lite.duckduckgo.com')) {
        return {
          ok: true,
          status: 200,
          text: async () => `
            <table>
              <tr><td><a class="result-link" href="https://ai.google.dev/gemini-api/docs/pricing">Gemini API Pricing</a></td></tr>
              <tr><td class="result-snippet">Gemini 4 Carbon is $4.00 per 1M input tokens and $20.00 per 1M output tokens.</td></tr>
            </table>
          `,
        };
      }
      throw new Error(`Unexpected URL: ${url}`);
    }) as any;

    const res = await internalWebSearchTool.executeWithMeta({
      query: 'Gemini API pricing',
      maxResults: 3,
      searchKeys: { exa: '', firecrawl: '', tavily: '', brave: '' },
    });

    expect(res.provider).toBe('ddg_lite');
    expect(res.evidence).toHaveLength(1);
    expect(res.evidence[0].url).toBe('https://ai.google.dev/gemini-api/docs/pricing');
    expect(res.attempts.map((a) => `${a.provider}:${a.status}`)).toEqual([
      'ddg_html:blocked',
      'ddg_lite:ok',
    ]);
  });

  it('uses HN Algolia primary URLs when DDG endpoints are bot-gated and filters off-topic noise', async () => {
    global.fetch = vi.fn().mockImplementation(async (url: string) => {
      if (url.includes('duckduckgo.com')) {
        return { ok: false, status: 403, text: async () => '' };
      }
      if (url.includes('hn.algolia.com')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            hits: [
              {
                title: 'Show HN: Random video about GPT-6.3 Astra',
                url: 'https://www.youtube.com/watch?v=abc123',
                created_at: '2026-12-12T00:00:00Z',
              },
              {
                title: 'GPT-6.3 Astra',
                url: 'https://openai.com/index/introducing-gpt-6-3-astra/',
                created_at: '2026-12-11T18:57:48Z',
              },
              {
                title: 'Unrelated Cerebras chip news',
                url: 'https://example.com/cerebras',
                created_at: '2026-12-10T00:00:00Z',
              },
            ],
          }),
        };
      }
      throw new Error(`Unexpected URL: ${url}`);
    }) as any;

    const res = await internalWebSearchTool.executeWithMeta({
      query: 'GPT-6.3 Astra API pricing',
      maxResults: 3,
      searchKeys: { exa: '', firecrawl: '', tavily: '', brave: '' },
    });

    expect(res.provider).toBe('hn_algolia');
    expect(res.evidence.map((e) => e.url)).toEqual([
      'https://openai.com/index/introducing-gpt-6-3-astra/',
      'https://www.youtube.com/watch?v=abc123',
    ]);
  });

  it('skips Wikipedia for domain-scoped site: queries and falls back to Wikipedia only for matching topics', async () => {
    global.fetch = vi.fn().mockImplementation(async (url: string) => {
      if (url.includes('duckduckgo.com')) {
        return { ok: false, status: 403, text: async () => '' };
      }
      if (url.includes('hn.algolia.com')) {
        return { ok: true, status: 200, json: async () => ({ hits: [] }) };
      }
      if (url.includes('news.google.com')) {
        return { ok: true, status: 200, text: async () => '<rss><channel></channel></rss>' };
      }
      if (url.includes('en.wikipedia.org/w/api.php')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            query: {
              search: [
                {
                  title: 'PostgreSQL',
                  snippet: '<span>PostgreSQL</span> supports ACID transactions and MVCC.',
                  timestamp: '2026-12-01T00:00:00Z',
                },
                {
                  title: 'Mistral AI',
                  snippet: 'Mistral AI is a French company.',
                  timestamp: '2026-12-01T00:00:00Z',
                },
              ],
            },
          }),
        };
      }
      throw new Error(`Unexpected URL: ${url}`);
    }) as any;

    const siteRes = await internalWebSearchTool.executeWithMeta({
      query: 'site:openai.com GPT-6.3 Astra pricing',
      maxResults: 3,
      searchKeys: { exa: '', firecrawl: '', tavily: '', brave: '' },
    });
    expect(siteRes.provider).toBe('none');
    expect(siteRes.evidence).toEqual([]);

    const wikiRes = await internalWebSearchTool.executeWithMeta({
      query: 'PostgreSQL ACID',
      maxResults: 3,
      searchKeys: { exa: '', firecrawl: '', tavily: '', brave: '' },
    });
    expect(wikiRes.provider).toBe('wikipedia');
    expect(wikiRes.evidence).toHaveLength(1);
    expect(wikiRes.evidence[0].url).toBe('https://en.wikipedia.org/wiki/PostgreSQL');
  });

  it('drops off-topic fallback items via filterRelevantEvidence', () => {
    const now = new Date().toISOString();
    const filtered = filterRelevantEvidence(
      'GPT-6.3 Astra API pricing',
      [
        { title: 'Cerebras Systems', url: 'https://en.wikipedia.org/wiki/Cerebras_Systems', snippet: 'Wafer scale engine', publishedAt: null, retrievedAt: now },
        { title: 'Mistral AI', url: 'https://en.wikipedia.org/wiki/Mistral_AI', snippet: 'French AI lab', publishedAt: null, retrievedAt: now },
        { title: 'GPT-6.3 Astra Release', url: 'https://openai.com/index/introducing-gpt-6-3-astra/', snippet: 'OpenAI released GPT-6.3 Astra.', publishedAt: null, retrievedAt: now },
      ],
      5
    );
    expect(filtered.map((f) => f.title)).toEqual(['GPT-6.3 Astra Release']);

    const supabaseFiltered = filterRelevantEvidence(
      'Supabase Pro plan pricing',
      [
        { title: 'Claude Code Pro plan update', url: 'https://support.anthropic.com/pro', snippet: 'Anthropic Pro plan details', publishedAt: null, retrievedAt: now },
        { title: 'Supabase Pricing & Pro Plan', url: 'https://supabase.com/pricing', snippet: 'Supabase Pro starts at $25/mo', publishedAt: null, retrievedAt: now },
      ],
      5
    );
    expect(supabaseFiltered.map((f) => f.title)).toEqual(['Supabase Pricing & Pro Plan']);
  });
});
