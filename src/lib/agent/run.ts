import { getConfig } from '../config';
import { SIFT_SYSTEM_PROMPT } from './system-prompt';
import type { PreparedAgentMessages } from './input-builder';
import {
  internalWebSearchTool,
  webSearchToolSchema,
  type SearchEvidence,
} from './tools/web-search';
import { deepScrapeUrl } from './tools/deep-scrape';
import {
  listProviderModels,
  OPENROUTER_FREE_ROUTER_ID,
  PROVIDER_FALLBACK_MODELS,
} from './providers/list-models';
import {
  createProviderAdapter,
  type ProviderAdapter,
  type ProviderMessage,
  type ToolDefinition,
  type ToolCallRecord,
  type TokenUsage,
} from './providers';
import {
  normalizeSources,
  extractCitationsWithAudit,
  getCanonicalUrl,
} from '../citations/normalize';
import { scrubSensitiveStrings, normalizeApiKey, validateProviderKeyFormat } from '../crypto/scrub';
import { validateCustomBaseUrl } from '../security/endpoint';
import { parseVerificationReport, formatVerificationTable } from './verification';
import { estimateTokens } from '../text';
import type { ExecutionTracer } from '../telemetry/trace';
import type {
  ChatPhase,
  ClientProviderConfig,
  NormalizedAgentResponse,
  SupportedProvider,
} from '@/types/chat';

export interface AgentRunCallbacks {
  onStatus?: (phase: ChatPhase) => void;
  onDelta?: (text: string) => void;
  onThinking?: (text: string) => void;
  onCheckpoint?: (stage: string, data?: Record<string, unknown>) => void;
}

export interface AgentRunResult {
  success: boolean;
  normalized?: NormalizedAgentResponse;
  errorCode?: string;
  errorMessage?: string;
  retryable?: boolean;
}

/**
 * Detects when a model with ZERO live search evidence falls back to its stale
 * training cutoff and asserts that a product/model/version does not exist or
 * recites an outdated lineup as current fact.
 */
export function isStaleCutoffDenial(text: string): boolean {
  const lower = text.toLowerCase();
  const denialPatterns = [
    /\bno evidence of a (?:model|product|service|version|plan) named\b/i,
    /\bdoes not exist\b/i,
    /\bno (?:official )?model (?:named|called)\b/i,
    /\bno pricing data exists for\b/i,
    /\blineup currently features\b/i,
    /\bmy knowledge cutoff\b/i,
    /\bas of my last (?:update|training)\b/i,
  ];
  return denialPatterns.some((re) => re.test(lower));
}

function zeroEvidenceFallbackMessage(): string {
  return (
    'Live web search did not return verifiable sources for this query right now, so I cannot confirm current details, release status, or pricing without guessing.\n\n' +
    'This does not mean the product, model, or pricing does not exist — it only means live search could not retrieve authoritative pages on this attempt. ' +
    'Try configuring a search API key (Exa, Firecrawl, Tavily, or Brave) in Provider Settings for reliable live retrieval, or retry shortly.'
  );
}

async function synthesizeFromEvidence(
  adapter: ProviderAdapter,
  messages: ProviderMessage[],
  callbacks: AgentRunCallbacks | undefined,
  signal: AbortSignal | undefined,
  tracer?: ExecutionTracer
): Promise<{ text: string; usage?: TokenUsage }> {
  messages.push({
    role: 'user',
    content:
      'You have already retrieved the web evidence above. Write the final answer now, using that evidence. Do not call any tools. If the evidence is insufficient, say exactly what could not be verified.',
  });

  const span = tracer?.startSpan('model.invocation', 'model.synthesis');
  let synthesis = '';
  let usage: TokenUsage | undefined;
  callbacks?.onStatus?.('writing');

  for await (const event of adapter.stream(messages, null, signal)) {
    if (signal?.aborted) throw new Error('AbortError');
    if (event.type === 'delta' && event.text) {
      synthesis += event.text;
      callbacks?.onDelta?.(event.text);
    } else if (event.type === 'thinking' && event.text) {
      callbacks?.onStatus?.('thinking');
    } else if (event.type === 'done' && event.usage) {
      usage = event.usage;
    }
  }

  span?.end('OK', {
    outputChars: synthesis.length,
    inputTokens: usage?.inputTokens || 0,
    outputTokens: usage?.outputTokens || 0,
  });

  return { text: synthesis.trim(), usage };
}

function fallbackFromEvidence(evidence: SearchEvidence[]): string {
  if (evidence.length === 0) {
    return zeroEvidenceFallbackMessage();
  }

  const lines = evidence.slice(0, 6).map((item, index) => {
    const title = item.title?.trim() || item.url;
    const snippet = item.snippet?.trim().replace(/\s+/g, ' ').slice(0, 220);
    return `${index + 1}. [${title}](${item.url})${snippet ? ` — ${snippet}` : ''}`;
  });

  return `I found the sources below, but I could not produce a reliable synthesis from them. These are the pages that were retrieved; please check them directly or retry.\n\n${lines.join('\n')}`;
}

function ensureSourceList(finalText: string, evidence: SearchEvidence[]): string {
  if (evidence.length === 0) return finalText;
  if (/https?:\/\//i.test(finalText)) return finalText;

  const lines = evidence.slice(0, 6).map((item, index) => {
    const title = (item.title?.trim() || item.url).replace(/[\[\]]/g, '');
    return `${index + 1}. [${title}](${item.url})`;
  });

  return `${finalText}\n\nSources consulted:\n${lines.join('\n')}`;
}

function evidenceToSources(evidence: SearchEvidence[]): Array<{
  url: string;
  title?: string | null;
  source_metadata_json?: string | null;
}> {
  return evidence.map((e) => ({
    url: e.url,
    title: e.title,
    source_metadata_json: JSON.stringify({
      retrievedAt: e.retrievedAt,
      publishedAt: e.publishedAt,
      snippet: e.snippet?.slice(0, 500) || undefined,
      evidencePassage: (e.extractedContent || e.snippet || '').slice(0, 1500) || undefined,
    }),
  }));
}

/**
 * Universal agent runner implementing a single unified tool execution loop
 * across all LLM providers via the ProviderAdapter interface.
 */
export async function runAgent(
  prepared: PreparedAgentMessages,
  assistantMessageId: string,
  callbacks?: AgentRunCallbacks,
  signal?: AbortSignal,
  providerConfig?: ClientProviderConfig,
  tracer?: ExecutionTracer
): Promise<AgentRunResult> {
  const config = getConfig();
  const provider: SupportedProvider = providerConfig?.provider || 'openrouter';

  // 1. Validate a client-supplied endpoint before any credential is resolved.
  let safeCustomBaseUrl: string | undefined;
  if (providerConfig?.customBaseUrl) {
    const isLocalProvider = provider === 'ollama' || provider === 'local';
    const endpoint = validateCustomBaseUrl(providerConfig.customBaseUrl, provider, {
      allowLoopback: isLocalProvider || process.env.NODE_ENV !== 'production',
    });
    if (!endpoint.ok) {
      return {
        success: false,
        errorCode: 'INVALID_CUSTOM_BASE_URL',
        errorMessage: endpoint.reason,
        retryable: false,
      };
    }

    if (!isLocalProvider && !providerConfig.apiKey?.trim()) {
      return {
        success: false,
        errorCode: 'CUSTOM_ENDPOINT_REQUIRES_CLIENT_KEY',
        errorMessage:
          'A custom base URL requires your own API key for that endpoint. Server-side keys are never sent to a custom URL.',
        retryable: false,
      };
    }

    safeCustomBaseUrl = endpoint.url;
  }

  // 2. Resolve & normalize API key (strips accidental Bearer/quotes/newlines)
  let apiKey = normalizeApiKey(providerConfig?.apiKey);
  if (!apiKey) {
    if (provider === 'openai') apiKey = normalizeApiKey(config.openaiApiKey);
    else if (provider === 'anthropic') apiKey = normalizeApiKey(config.anthropicApiKey);
    else if (provider === 'gemini') apiKey = normalizeApiKey(config.geminiApiKey);
    else if (provider === 'deepseek') apiKey = normalizeApiKey(config.deepseekApiKey);
    else if (provider === 'xai') apiKey = normalizeApiKey(config.xaiApiKey);
    else if (provider === 'cohere') apiKey = normalizeApiKey(config.cohereApiKey);
    else if (provider === 'openrouter') apiKey = normalizeApiKey(config.openrouterApiKey);
    else if (provider === 'groq') apiKey = normalizeApiKey(config.groqApiKey);
    else if (provider === 'ollama') apiKey = 'ollama';
    else if (provider === 'local') apiKey = 'local';
  }

  if (!apiKey && (provider === 'ollama' || provider === 'local')) {
    apiKey = provider;
  }

  if (!apiKey) {
    return {
      success: false,
      errorCode: 'MISSING_API_KEY',
      errorMessage: `No API key provided for ${provider.toUpperCase()}. Please configure it in provider settings or set it in your .env file.`,
      retryable: false,
    };
  }

  if (!safeCustomBaseUrl && provider !== 'ollama' && provider !== 'local') {
    const formatCheck = validateProviderKeyFormat(provider, apiKey);
    if (!formatCheck.valid) {
      return {
        success: false,
        errorCode: 'AUTHENTICATION_FAILED',
        errorMessage: formatCheck.reason,
        retryable: false,
      };
    }
  }

  // 3. Resolve Model (avoid unnecessary live /models round-trip if fallback or env model exists)
  let model = providerConfig?.model?.trim();
  if (!model) {
    if (provider === 'openai') model = config.openaiModel;
    else if (provider === 'anthropic') model = config.anthropicModel;
    else if (provider === 'gemini') model = config.geminiModel;
    else if (provider === 'deepseek') model = config.deepseekModel;
    else if (provider === 'xai') model = config.xaiModel;
    else if (provider === 'cohere') model = config.cohereModel;
    else if (provider === 'openrouter') model = config.openrouterModel || OPENROUTER_FREE_ROUTER_ID;
    else if (provider === 'groq') model = config.groqModel;
    else if (provider === 'ollama') model = 'llama3.2';
    else if (provider === 'local') model = 'local-model';
  }

  if (!model) {
    const fallbackFirst = PROVIDER_FALLBACK_MODELS[provider]?.[0]?.id;
    if (fallbackFirst) {
      model = fallbackFirst;
    } else {
      try {
        const liveData = await listProviderModels(provider, apiKey, safeCustomBaseUrl);
        if (liveData.models && liveData.models.length > 0) {
          model = liveData.models[0].id;
        }
      } catch (listErr: any) {
        console.warn(`Could not auto-fetch models for ${provider}:`, listErr.message);
      }
    }
  }

  if (!model) {
    return {
      success: false,
      errorCode: 'MISSING_MODEL',
      errorMessage: `No model specified for ${provider}. Please select an active model from provider settings.`,
      retryable: false,
    };
  }

  tracer?.setContext({ provider, model });
  const fullInstructions = `${SIFT_SYSTEM_PROMPT}\n\n${prepared.systemPromptAdditions}`;
  const providerLabel = provider.toUpperCase();

  try {
    const adapter = createProviderAdapter(provider, apiKey, model, safeCustomBaseUrl);
    return await executeUnifiedToolLoop(
      adapter,
      fullInstructions,
      prepared,
      model,
      assistantMessageId,
      providerLabel,
      callbacks,
      signal,
      providerConfig,
      tracer
    );
  } catch (err: any) {
    return handleProviderError(err, providerLabel, signal);
  }
}

// ---------------------------------------------------------------------------
// Single Unified Tool Execution Loop
// ---------------------------------------------------------------------------
async function executeUnifiedToolLoop(
  adapter: ProviderAdapter,
  fullInstructions: string,
  prepared: PreparedAgentMessages,
  model: string,
  assistantMessageId: string,
  providerLabel: string,
  callbacks?: AgentRunCallbacks,
  signal?: AbortSignal,
  providerConfig?: ClientProviderConfig,
  tracer?: ExecutionTracer
): Promise<AgentRunResult> {
  const messages: ProviderMessage[] = [
    { role: 'system', content: fullInstructions },
    ...prepared.inputItems.map((m) => ({
      role: m.role as 'user' | 'assistant',
      content: m.content,
    })),
  ];

  const tools: ToolDefinition[] = [webSearchToolSchema];
  const searchRequired = prepared.requiresSearch === true;
  const allEvidence: SearchEvidence[] = [];
  const scrapedUrls = new Set<string>();
  let searchCallCount = 0;
  let zeroEvidenceSearchRounds = 0;
  let forcedSearchRetry = false;
  let iterations = 0;
  const maxIterations = 4;
  let finalResponseId: string | undefined;
  let finalFinishReason: string | undefined;
  const cumulativeUsage: TokenUsage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
  let sawRealUsage = false;

  const recordUsage = (usage: TokenUsage | undefined, promptChars: number, outputChars: number) => {
    if (usage && (usage.inputTokens > 0 || usage.outputTokens > 0)) {
      sawRealUsage = true;
      cumulativeUsage.inputTokens += usage.inputTokens;
      cumulativeUsage.outputTokens += usage.outputTokens;
      cumulativeUsage.totalTokens = cumulativeUsage.inputTokens + cumulativeUsage.outputTokens;
      tracer?.addTokenUsage(usage, false);
    } else {
      const estIn = estimateTokens('x'.repeat(promptChars));
      const estOut = estimateTokens('x'.repeat(outputChars));
      cumulativeUsage.inputTokens += estIn;
      cumulativeUsage.outputTokens += estOut;
      cumulativeUsage.totalTokens = cumulativeUsage.inputTokens + cumulativeUsage.outputTokens;
      tracer?.addTokenUsage({ inputTokens: estIn, outputTokens: estOut }, true);
    }
  };

  const TURN_IDLE_TIMEOUT_MS = 35_000;
  const TURN_MAX_TIMEOUT_MS = 90_000;
  const isCompactBudgetProvider =
    providerLabel === 'GROQ' || providerLabel === 'OLLAMA' || providerLabel === 'LOCAL';

  const isTransientStreamError = (err: unknown): boolean => {
    const msg = String((err as any)?.message || err || '').toLowerCase();
    return (
      msg.includes('fetch failed') ||
      msg.includes('econnreset') ||
      msg.includes('etimedout') ||
      msg.includes('socket') ||
      msg.includes('stream_idle_timeout') ||
      msg.includes('terminated')
    );
  };

  const isPayloadTooLargeError = (err: unknown): boolean => {
    const status = (err as any)?.status || (err as any)?.statusCode;
    const msg = String((err as any)?.message || err || '').toLowerCase();
    return (
      status === 413 ||
      msg.includes('413') ||
      msg.includes('request too large') ||
      msg.includes('tokens per minute') ||
      msg.includes('itpm') ||
      msg.includes('context_length_exceeded')
    );
  };

  const compactToolMessages = () => {
    for (const msg of messages) {
      if (msg.role !== 'tool') continue;
      try {
        const parsed = JSON.parse(msg.content);
        if (Array.isArray(parsed?.results)) {
          parsed.results = parsed.results.slice(0, 3).map((r: any) => ({
            title: String(r.title || '').slice(0, 120),
            url: r.url,
            snippet: String(r.snippet || '').slice(0, 200),
            publishedAt: r.publishedAt || null,
          }));
          msg.content = JSON.stringify(parsed);
        }
      } catch {
        if (msg.content.length > 900) {
          msg.content = msg.content.slice(0, 900);
        }
      }
    }
  };

  while (iterations++ < maxIterations) {
    if (signal?.aborted) throw new Error('AbortError');

    const promptChars = messages.reduce((sum, m) => sum + (m.content?.length || 0), 0);
    const turnSpan = tracer?.startSpan('model.invocation', `model.turn.${iterations}`, {
      iteration: iterations,
      searchRequired,
      evidenceSoFar: allEvidence.length,
    });

    let turnText = '';
    const pendingToolCalls: ToolCallRecord[] = [];
    let turnUsage: TokenUsage | undefined;

    // Buffer streaming deltas whenever search is mandatory AND we don't yet have
    // live evidence (prevents leaking unverified memory or stale-cutoff denials).
    const shouldStreamLive = !searchRequired || allEvidence.length > 0;

    let attempt = 0;
    const maxTransportAttempts = 2;
    while (true) {
      attempt++;
      const turnController = new AbortController();
      let timedOutReason: string | null = null;
      let streamedVisibleChars = 0;

      const onParentAbort = () => turnController.abort();
      signal?.addEventListener('abort', onParentAbort, { once: true });

      let idleTimer: ReturnType<typeof setTimeout> | null = null;
      const resetIdleTimer = () => {
        if (idleTimer) clearTimeout(idleTimer);
        idleTimer = setTimeout(() => {
          timedOutReason = 'stream_idle_timeout';
          turnController.abort();
        }, TURN_IDLE_TIMEOUT_MS);
      };
      const maxTimer = setTimeout(() => {
        timedOutReason = 'stream_max_timeout';
        turnController.abort();
      }, TURN_MAX_TIMEOUT_MS);

      resetIdleTimer();

      try {
        for await (const event of adapter.stream(messages, tools, turnController.signal)) {
          resetIdleTimer();
          if (signal?.aborted) throw new Error('AbortError');

          if (event.type === 'delta' && event.text) {
            turnText += event.text;
            if (shouldStreamLive) {
              streamedVisibleChars += event.text.length;
              callbacks?.onStatus?.('writing');
              callbacks?.onDelta?.(event.text);
            }
          } else if (event.type === 'thinking' && event.text) {
            callbacks?.onStatus?.('thinking');
          } else if (event.type === 'tool_call' && event.toolCall) {
            pendingToolCalls.push(event.toolCall);
          } else if (event.type === 'done') {
            if (event.finishReason) finalFinishReason = event.finishReason;
            if (event.responseId) finalResponseId = event.responseId;
            if (event.usage) turnUsage = event.usage;
          }
        }
        break;
      } catch (err: any) {
        if (signal?.aborted) {
          turnSpan?.end('ERROR', { attempt }, 'Aborted by user');
          throw new Error('AbortError');
        }
        const effectiveErr = timedOutReason
          ? new Error(`${providerLabel} stream stalled (${timedOutReason})`)
          : err;

        if (
          attempt < maxTransportAttempts &&
          streamedVisibleChars === 0 &&
          (isTransientStreamError(effectiveErr) || isPayloadTooLargeError(effectiveErr))
        ) {
          if (isPayloadTooLargeError(effectiveErr)) {
            compactToolMessages();
          }
          turnText = '';
          pendingToolCalls.length = 0;
          turnUsage = undefined;
          tracer?.incrementRetry();
          continue;
        }

        turnSpan?.end('ERROR', { attempt, timedOutReason: timedOutReason || 'none' }, effectiveErr?.message);
        throw effectiveErr;
      } finally {
        if (idleTimer) clearTimeout(idleTimer);
        clearTimeout(maxTimer);
        signal?.removeEventListener('abort', onParentAbort);
      }
    }

    recordUsage(turnUsage, promptChars, turnText.length);
    turnSpan?.end('OK', {
      toolCallsCount: pendingToolCalls.length,
      outputChars: turnText.length,
      inputTokens: turnUsage?.inputTokens || 0,
      outputTokens: turnUsage?.outputTokens || 0,
    });

    // If no tool was called, finalize response
    if (pendingToolCalls.length === 0) {
      // Enforcement: a volatile question may not be answered from model memory alone.
      if (searchRequired && searchCallCount === 0) {
        if (!forcedSearchRetry) {
          forcedSearchRetry = true;
          tracer?.incrementRetry();
          messages.push({ role: 'assistant', content: turnText });
          messages.push({
            role: 'user',
            content:
              'STOP. You answered without calling web_search. This question is about current, volatile, or previously discussed facts and MUST be verified against live web evidence. Call web_search now with a concrete query. Do not answer from memory.',
          });
          continue;
        }

        const unavailableText =
          'I could not complete a live web verification for this question, so I do not want to guess. Please retry, or check the official sources directly.';
        callbacks?.onDelta?.(unavailableText);
        return {
          success: true,
          normalized: {
            text: unavailableText,
            citations: [],
            sources: [],
            model,
            responseId: finalResponseId || `${providerLabel.toLowerCase()}_${Date.now()}`,
            finishReason: 'search_not_completed',
            usage: cumulativeUsage,
          },
        };
      }

      let finalText = turnText.trim();

      // Zero-evidence anti-hallucination guard: never allow stale training-cutoff
      // non-existence denials to reach the user when live search returned 0 results.
      if (searchRequired && allEvidence.length === 0) {
        if (!finalText || isStaleCutoffDenial(finalText)) {
          finalText = zeroEvidenceFallbackMessage();
        } else {
          const caveat =
            '\n\n_No live sources were returned for this search, so I could not verify current details. This is not proof that nothing changed._';
          if (!finalText.includes(caveat.trim())) {
            finalText += caveat;
          }
        }
        if (!shouldStreamLive) {
          callbacks?.onStatus?.('writing');
          callbacks?.onDelta?.(finalText);
        }
      } else {
        const structuredReport = parseVerificationReport(finalText);
        if (structuredReport) {
          finalText = formatVerificationTable(structuredReport);
        }

        if (!finalText) {
          if (allEvidence.length > 0) {
            if (turnText) messages.push({ role: 'assistant', content: turnText });
            const synth = await synthesizeFromEvidence(adapter, messages, callbacks, signal, tracer);
            finalText = synth.text;
            if (synth.usage) recordUsage(synth.usage, promptChars, finalText.length);
          }
          if (!finalText) {
            finalText = fallbackFromEvidence(allEvidence);
            callbacks?.onDelta?.(finalText);
          }
        }

        finalText = ensureSourceList(finalText, allEvidence);
      }

      const citeSpan = tracer?.startSpan('citation.validation', 'citation.validation');
      const { citations: textCitations, decisions } = extractCitationsWithAudit(
        finalText,
        assistantMessageId,
        allEvidence
      );
      const normalizedSources = normalizeSources(evidenceToSources(allEvidence), assistantMessageId);
      tracer?.setCitationDecisions(decisions);
      citeSpan?.end('OK', {
        acceptedCount: decisions.filter((d) => d.decision === 'accepted').length,
        rejectedCount: decisions.filter((d) => d.decision === 'rejected').length,
        sourcesCount: normalizedSources.length,
      });

      callbacks?.onCheckpoint?.('synthesized', {
        sourcesCount: normalizedSources.length,
        citationsCount: textCitations.length,
      });

      return {
        success: true,
        normalized: {
          text: finalText,
          citations: textCitations,
          sources: normalizedSources,
          model,
          responseId: finalResponseId || `${providerLabel.toLowerCase()}_${Date.now()}`,
          finishReason: finalFinishReason || 'completed',
          usage: sawRealUsage ? cumulativeUsage : cumulativeUsage,
        },
      };
    }

    // Execute tool calls
    messages.push({
      role: 'assistant',
      content: turnText,
      tool_calls: pendingToolCalls,
    });

    callbacks?.onStatus?.('searching_web');

    let roundEvidenceCount = 0;
    const toolExecutions = await Promise.all(
      pendingToolCalls.map(async (tc) => {
        if (tc.name === 'web_search') {
          let args: any = {};
          try {
            args = JSON.parse(tc.arguments || '{}');
          } catch {
            args = {};
          }

          const query = (args.query || '').trim();
          if (!query) {
            return {
              tc,
              evidence: [],
              boundedEvidence: { error: 'web_search requires a non-empty query.', query },
              isError: false,
            };
          }

          searchCallCount += 1;
          const searchSpan = tracer?.startSpan('tool.web_search', 'tool.web_search', {
            query: query.slice(0, 120),
            recency: args.recency || 'any',
          });

          const searchResult = await internalWebSearchTool.executeWithMeta({
            query,
            recency: args.recency,
            maxResults: args.maxResults || 5,
            searchKeys: providerConfig?.searchKeys,
          });
          const evidence = searchResult.evidence;
          roundEvidenceCount += evidence.length;

          searchSpan?.end(evidence.length > 0 ? 'OK' : 'UNSET', {
            providerUsed: searchResult.provider,
            resultCount: evidence.length,
            attemptsCount: searchResult.attempts.length,
          });

          // Stage 2: Selective Deep Scrape — pick the best unscraped, scrapable article
          // (skipping Google News redirects, social/video URLs, and already-scraped pages).
          let deepScrapeUrlUsed: string | undefined;
          let deepScrapeLatencyMs: number | undefined;
          let deepScrapeSucceeded: boolean | undefined;

          const isScrapableArticleUrl = (rawUrl: string): boolean => {
            try {
              const host = new URL(rawUrl).hostname.toLowerCase();
              return !(
                host === 'news.google.com' ||
                host.endsWith('.youtube.com') ||
                host === 'youtube.com' ||
                host === 'youtu.be' ||
                host === 'twitter.com' ||
                host === 'www.twitter.com' ||
                host === 'x.com' ||
                host === 'www.x.com'
              );
            } catch {
              return false;
            }
          };

          const richSnippetCount = evidence.filter(
            (e) => (e.extractedContent?.length || 0) >= 240 || (e.snippet?.length || 0) >= 180
          ).length;

          const scrapeTargets = evidence
            .filter((item) => {
              const canonical = getCanonicalUrl(item.url);
              if (scrapedUrls.has(canonical)) return false;
              if (!isScrapableArticleUrl(item.url)) return false;
              const len = Math.max(item.extractedContent?.length || 0, item.snippet?.length || 0);
              return len < 240;
            })
            .slice(0, searchResult.provider === 'hn_algolia' ? 2 : 1);

          if (scrapeTargets.length > 0 && richSnippetCount < 3) {
            await Promise.all(
              scrapeTargets.map(async (targetItem, idx) => {
                const canonical = getCanonicalUrl(targetItem.url);
                scrapedUrls.add(canonical);
                const scrapeSpan = tracer?.startSpan('tool.deep_scrape', 'tool.deep_scrape', {
                  url: targetItem.url,
                });
                const scrapeStart = Date.now();
                if (idx === 0) deepScrapeUrlUsed = targetItem.url;
                try {
                  const deepContent = await deepScrapeUrl(
                    targetItem.url,
                    4000,
                    providerConfig?.searchKeys?.firecrawl
                  );
                  const elapsed = Date.now() - scrapeStart;
                  if (idx === 0) {
                    deepScrapeLatencyMs = elapsed;
                    deepScrapeSucceeded = Boolean(deepContent);
                  }
                  if (deepContent) {
                    targetItem.extractedContent = deepContent;
                  }
                  scrapeSpan?.end(deepContent ? 'OK' : 'UNSET', {
                    extractedChars: deepContent?.length || 0,
                  });
                } catch {
                  if (idx === 0) {
                    deepScrapeLatencyMs = Date.now() - scrapeStart;
                    deepScrapeSucceeded = false;
                  }
                  scrapeSpan?.end('ERROR');
                }
              })
            );
          }

          tracer?.addSearch({
            query,
            recency: args.recency,
            providerUsed: searchResult.provider,
            resultCount: evidence.length,
            latencyMs: searchResult.latencyMs,
            retrievedUrls: evidence.map((e) => e.url),
            attempts: searchResult.attempts,
            deepScrapeUrl: deepScrapeUrlUsed,
            deepScrapeLatencyMs,
            deepScrapeSucceeded,
          });

          const fallbackNote =
            searchResult.provider === 'wikipedia'
              ? 'General live web search is currently degraded (DuckDuckGo is bot-gated and no Exa/Firecrawl/Tavily/Brave API key is configured). Only Wikipedia encyclopedia articles are available — do NOT loop with site: queries or repeated pricing searches; answer concisely from verified facts or state what could not be confirmed.'
              : searchResult.provider === 'google_news_rss'
              ? 'Results come from Google News headlines because general web search is unavailable without a search API key (Exa/Firecrawl/Tavily/Brave). Cite only facts explicitly stated in the headlines/snippets.'
              : undefined;

          return {
            tc,
            evidence,
            boundedEvidence:
              evidence.length > 0
                ? {
                    query,
                    provider: searchResult.provider,
                    ...(fallbackNote ? { note: fallbackNote } : {}),
                    resultCount: evidence.length,
                    results: evidence
                      .slice(0, isCompactBudgetProvider ? 4 : 5)
                      .map((e) => ({
                        title: e.title,
                        url: e.url,
                        snippet: e.snippet?.slice(0, isCompactBudgetProvider ? 260 : 400),
                        publishedAt: e.publishedAt,
                        extractedContent: e.extractedContent?.slice(
                          0,
                          isCompactBudgetProvider ? 1000 : 2200
                        ),
                      })),
                  }
                : {
                    query,
                    resultCount: 0,
                    error:
                      'Live web search returned 0 relevant results. NEVER claim a product, model, or price does not exist based on training data. Either retry once with a concise query (avoid site: operators when no search API key is set), or explicitly state that live verification could not retrieve sources.',
                  },
            isError: false,
          };
        }

        return {
          tc,
          evidence: [],
          boundedEvidence: null,
          isError: true,
        };
      })
    );

    for (const res of toolExecutions) {
      if (res.isError) {
        messages.push({
          role: 'tool',
          content: JSON.stringify({ error: `Tool ${res.tc.name} not found.` }),
          tool_call_id: res.tc.id,
        });
      } else {
        for (const item of res.evidence) {
          allEvidence.push(item);
        }
        messages.push({
          role: 'tool',
          content: JSON.stringify(res.boundedEvidence),
          tool_call_id: res.tc.id,
        });
      }
    }

    callbacks?.onCheckpoint?.('searched_web', {
      searchCallCount,
      evidenceCount: allEvidence.length,
      urls: allEvidence.slice(0, 10).map((e) => e.url),
    });

    // Fail fast if live search returns 0 results across 2 consecutive rounds:
    // prevents burning 4-5 LLM turns and minutes of user wait time when search is offline.
    if (roundEvidenceCount === 0 && allEvidence.length === 0) {
      zeroEvidenceSearchRounds += 1;
      if (zeroEvidenceSearchRounds >= 2) {
        break;
      }
    }
  }

  // Never synthesize a volatile answer without any live evidence.
  if (searchRequired && searchCallCount === 0) {
    const unavailableText =
      'I could not complete a live web verification for this question, so I do not want to guess. Please retry, or check the official sources directly.';
    callbacks?.onDelta?.(unavailableText);
    return {
      success: true,
      normalized: {
        text: unavailableText,
        citations: [],
        sources: [],
        model,
        responseId: finalResponseId || `${providerLabel.toLowerCase()}_${Date.now()}`,
        finishReason: 'search_not_completed',
        usage: cumulativeUsage,
      },
    };
  }

  if (searchRequired && allEvidence.length === 0) {
    const text = zeroEvidenceFallbackMessage();
    callbacks?.onStatus?.('writing');
    callbacks?.onDelta?.(text);
    return {
      success: true,
      normalized: {
        text,
        citations: [],
        sources: [],
        model,
        responseId: finalResponseId || `${providerLabel.toLowerCase()}_${Date.now()}`,
        finishReason: 'no_live_evidence',
        usage: cumulativeUsage,
      },
    };
  }

  // Max iterations reached with evidence -> force final synthesis turn without tools
  const synth = await synthesizeFromEvidence(adapter, messages, callbacks, signal, tracer);
  let finalText = synth.text;
  if (synth.usage) {
    recordUsage(synth.usage, 0, finalText.length);
  }
  const structuredReport = parseVerificationReport(finalText);
  if (structuredReport) {
    finalText = formatVerificationTable(structuredReport);
  }

  if (!finalText) {
    finalText = fallbackFromEvidence(allEvidence);
    callbacks?.onDelta?.(finalText);
  }

  finalText = ensureSourceList(finalText, allEvidence);

  const citeSpan = tracer?.startSpan('citation.validation', 'citation.validation');
  const { citations: textCitations, decisions } = extractCitationsWithAudit(
    finalText,
    assistantMessageId,
    allEvidence
  );
  const normalizedSources = normalizeSources(evidenceToSources(allEvidence), assistantMessageId);
  tracer?.setCitationDecisions(decisions);
  citeSpan?.end('OK', {
    acceptedCount: decisions.filter((d) => d.decision === 'accepted').length,
    rejectedCount: decisions.filter((d) => d.decision === 'rejected').length,
    sourcesCount: normalizedSources.length,
  });

  return {
    success: true,
    normalized: {
      text: finalText,
      citations: textCitations,
      sources: normalizedSources,
      model,
      responseId: finalResponseId || `${providerLabel.toLowerCase()}_${Date.now()}`,
      finishReason: 'completed',
      usage: cumulativeUsage,
    },
  };
}

// ---------------------------------------------------------------------------
// Error Handling
// ---------------------------------------------------------------------------
export function handleProviderError(
  err: any,
  providerLabel: string,
  signal?: AbortSignal
): AgentRunResult {
  if (err?.name === 'AbortError' || signal?.aborted) {
    return {
      success: false,
      errorCode: 'REQUEST_TIMEOUT',
      errorMessage: `The research request to ${providerLabel} timed out. Please try again.`,
      retryable: true,
    };
  }

  const status = err?.status || err?.statusCode;
  const rawMsg =
    err?.message || err?.error?.message || `An error occurred while contacting ${providerLabel}.`;
  // Scrub secrets, internal provider organization IDs, and billing upsell URLs
  const msg = scrubSensitiveStrings(rawMsg)
    .replace(/\s*in organization\s+`?org_[a-zA-Z0-9_-]+`?/gi, '')
    .replace(/\s*Need more tokens\?.*$/i, '')
    .replace(/\s+/g, ' ')
    .trim();

  if (
    status === 413 ||
    /\b413\b/.test(msg) ||
    /request too large|tokens per minute|itpm|context_length_exceeded/i.test(msg)
  ) {
    const limitMatch = msg.match(/Limit\s+(\d+)[,\s]+Requested\s+(\d+)/i);
    const detail = limitMatch
      ? `input (${Number(limitMatch[2]).toLocaleString()} tokens) exceeded the model's ${Number(limitMatch[1]).toLocaleString()} tokens/min limit`
      : 'the prompt and search context exceeded the model token limit';
    return {
      success: false,
      errorCode: 'REQUEST_TOO_LARGE',
      errorMessage: `${providerLabel} rejected the request: ${detail}. Switch to a higher-limit model or retry.`,
      retryable: true,
    };
  }

  if (
    status === 401 ||
    status === 403 ||
    msg.includes('authentication') ||
    msg.includes('unauthorized') ||
    msg.includes('User not found')
  ) {
    const openRouterHint =
      providerLabel === 'OPENROUTER' && /missing authentication header/i.test(msg)
        ? ' OpenRouter returns this when the saved key is missing the "sk-or-v1-" prefix or is malformed — remove and re-paste your sk-or-v1-... key in Provider Settings.'
        : ` Please check your ${providerLabel} key in Provider Settings.`;
    return {
      success: false,
      errorCode: 'AUTHENTICATION_FAILED',
      errorMessage: `${providerLabel} authentication failed (${status || 401}): ${msg}.${openRouterHint}`,
      retryable: false,
    };
  }

  if (status === 402 || msg.includes('credits') || msg.includes('payment') || msg.includes('quota')) {
    return {
      success: false,
      errorCode: 'PAYMENT_REQUIRED',
      errorMessage: `${providerLabel} payment error (402): ${msg}. Your account has insufficient credits. Please add credits or select a free model.`,
      retryable: false,
    };
  }

  if (status === 429) {
    return {
      success: false,
      errorCode: 'RATE_LIMITED',
      errorMessage: `${providerLabel} rate limit exceeded: ${msg}. Please wait a moment and retry.`,
      retryable: true,
    };
  }

  if (msg.includes('fetch failed') || msg.includes('ECONNREFUSED') || msg.includes('Connect Timeout')) {
    if (providerLabel === 'OLLAMA' || providerLabel === 'LOCAL') {
      return {
        success: false,
        errorCode: 'LOCAL_SERVER_UNREACHABLE',
        errorMessage: `Could not connect to ${providerLabel} server (${msg}). Ensure your local server is running (e.g. 'ollama serve' or LM Studio local server).`,
        retryable: true,
      };
    }
  }

  return {
    success: false,
    errorCode: 'MODEL_REQUEST_FAILED',
    errorMessage: `${providerLabel} request failed: ${msg}`,
    retryable: true,
  };
}
