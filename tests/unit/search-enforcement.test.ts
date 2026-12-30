import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { PreparedAgentMessages } from '@/lib/agent/input-builder';

const { streamMock, searchWithMetaMock } = vi.hoisted(() => ({
  streamMock: vi.fn(),
  searchWithMetaMock: vi.fn(),
}));

vi.mock('@/lib/agent/providers', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/agent/providers')>();
  return {
    ...actual,
    createProviderAdapter: () => ({ stream: streamMock }),
  };
});

vi.mock('@/lib/agent/tools/web-search', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/agent/tools/web-search')>();
  return {
    ...actual,
    internalWebSearchTool: {
      ...actual.internalWebSearchTool,
      executeWithMeta: searchWithMetaMock,
    },
  };
});

import { runAgent, handleProviderError } from '@/lib/agent/run';

function prepared(requiresSearch: boolean): PreparedAgentMessages {
  return {
    systemPromptAdditions: '',
    inputItems: [{ role: 'user', content: 'What is the current API pricing?' }],
    requiresSearch,
  };
}

function textOnlyAdapter(text: string) {
  return async function* () {
    yield { type: 'delta' as const, text };
    yield { type: 'done' as const, finishReason: 'stop' };
  };
}

function toolCallAdapter(query: string) {
  return async function* () {
    yield {
      type: 'tool_call' as const,
      toolCall: {
        id: 'tc-1',
        name: 'web_search',
        arguments: JSON.stringify({ query }),
      },
    };
    yield { type: 'done' as const, finishReason: 'tool_calls' };
  };
}

describe('Mandatory web search enforcement & zero-evidence anti-hallucination guard', () => {
  beforeEach(() => {
    streamMock.mockReset();
    searchWithMetaMock.mockReset();
  });

  it('refuses a model-memory answer when search is required and no tool was invoked', async () => {
    streamMock.mockImplementation(textOnlyAdapter('The price is $20.'));

    let streamed = '';
    const result = await runAgent(
      prepared(true),
      'assistant-1',
      { onDelta: (text) => (streamed += text) },
      undefined,
      { provider: 'openai', model: 'gpt-test', apiKey: 'client-key' }
    );

    expect(streamMock).toHaveBeenCalledTimes(2);
    expect(result.success).toBe(true);
    expect(result.normalized?.finishReason).toBe('search_not_completed');
    expect(result.normalized?.text).toContain('could not complete a live web verification');
    expect(streamed).not.toContain('The price is $20.');
    expect(result.normalized?.citations).toEqual([]);
  });

  it('blocks stale training-cutoff denials when live search returns zero results', async () => {
    searchWithMetaMock.mockResolvedValue({
      query: 'Model X API pricing',
      provider: 'none',
      evidence: [],
      latencyMs: 50,
      attempts: [{ provider: 'ddg_html', status: 'blocked', resultCount: 0, latencyMs: 50 }],
    });

    let call = 0;
    streamMock.mockImplementation(() => {
      call++;
      if (call === 1) return toolCallAdapter('Model X API pricing')();
      return textOnlyAdapter(
        'Model Status: Could not be verified. The official lineup currently features only 1.0 and 2.0 series. There is no evidence of a model named Model X.'
      )();
    });

    let streamed = '';
    const result = await runAgent(
      prepared(true),
      'assistant-zero-ev',
      { onDelta: (text) => (streamed += text) },
      undefined,
      { provider: 'openai', model: 'gpt-test', apiKey: 'client-key' }
    );

    expect(result.success).toBe(true);
    expect(result.normalized?.text).toContain('Live web search did not return verifiable sources');
    expect(result.normalized?.text).not.toContain('There is no evidence of a model');
    expect(streamed).not.toContain('There is no evidence of a model');
  });

  it('fails fast after 2 consecutive zero-result search rounds instead of looping 5 iterations', async () => {
    searchWithMetaMock.mockResolvedValue({
      query: 'latest model pricing',
      provider: 'none',
      evidence: [],
      latencyMs: 40,
      attempts: [{ provider: 'ddg_html', status: 'empty', resultCount: 0, latencyMs: 40 }],
    });

    streamMock.mockImplementation(toolCallAdapter('latest model pricing'));

    const result = await runAgent(
      prepared(true),
      'assistant-fast-fail',
      undefined,
      undefined,
      { provider: 'openai', model: 'gpt-test', apiKey: 'client-key' }
    );

    expect(searchWithMetaMock).toHaveBeenCalledTimes(2);
    expect(streamMock).toHaveBeenCalledTimes(2);
    expect(result.success).toBe(true);
    expect(result.normalized?.finishReason).toBe('no_live_evidence');
    expect(result.normalized?.text).toContain('Live web search did not return verifiable sources');
  });

  it('allows a direct single-pass answer when search is not required', async () => {
    streamMock.mockImplementation(textOnlyAdapter('A primary key uniquely identifies a row.'));

    const result = await runAgent(
      prepared(false),
      'assistant-2',
      undefined,
      undefined,
      { provider: 'openai', model: 'gpt-test', apiKey: 'client-key' }
    );

    expect(streamMock).toHaveBeenCalledTimes(1);
    expect(result.normalized?.text).toBe('A primary key uniquely identifies a row.');
  });

  it('automatically retries once on transient transport failure (fetch failed) before streaming text', async () => {
    let calls = 0;
    streamMock.mockImplementation(() => {
      calls++;
      if (calls === 1) {
        return (async function* () {
          throw new TypeError('fetch failed');
        })();
      }
      return textOnlyAdapter('Recovered cleanly after transient socket drop.')();
    });

    const result = await runAgent(
      prepared(false),
      'assistant-retry',
      undefined,
      undefined,
      { provider: 'openai', model: 'gpt-test', apiKey: 'client-key' }
    );

    expect(streamMock).toHaveBeenCalledTimes(2);
    expect(result.success).toBe(true);
    expect(result.normalized?.text).toBe('Recovered cleanly after transient socket drop.');
  });

  it('compacts tool payloads and retries once on HTTP 413 TPM limit, and formats 413 cleanly without org IDs', async () => {
    let calls = 0;
    streamMock.mockImplementation(() => {
      calls++;
      if (calls === 1) {
        return (async function* () {
          const err: any = new Error(
            '413 Request too large for model `qwen/qwen3.8-27b` in organization `org_01kstb4tpwfyjr9ehj653avvdj`: Limit 7000, Requested 9208. Need more tokens? Upgrade at https://console.groq.com/settings/billing'
          );
          err.status = 413;
          throw err;
        })();
      }
      return textOnlyAdapter('Compacted and answered within token budget.')();
    });

    const result = await runAgent(
      prepared(false),
      'assistant-413-retry',
      undefined,
      undefined,
      { provider: 'groq', model: 'qwen/qwen3.8-27b', apiKey: 'client-key' }
    );
    expect(streamMock).toHaveBeenCalledTimes(2);
    expect(result.success).toBe(true);
    expect(result.normalized?.text).toBe('Compacted and answered within token budget.');

    const formatted = handleProviderError(
      Object.assign(
        new Error(
          '413 Request too large in organization `org_01kstb4tpwfyjr9ehj653avvdj` on ITPM: Limit 7000, Requested 9208. Need more tokens? Upgrade at https://console.groq.com/settings/billing'
        ),
        { status: 413 }
      ),
      'GROQ'
    );
    expect(formatted.errorCode).toBe('REQUEST_TOO_LARGE');
    expect(formatted.errorMessage).toContain('9,208 tokens');
    expect(formatted.errorMessage).toContain('7,000 tokens/min');
    expect(formatted.errorMessage).not.toContain('org_01kstb');
    expect(formatted.errorMessage).not.toContain('console.groq.com');
  });
});
