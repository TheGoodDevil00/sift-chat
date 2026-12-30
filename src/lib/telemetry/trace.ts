import { randomBytes } from 'crypto';
import { scrubSensitiveStrings } from '../crypto/scrub';
import { PROMPT_VERSION } from '../agent/system-prompt';

export type SpanStatusCode = 'UNSET' | 'OK' | 'ERROR';

export type TraceAttributeValue = string | number | boolean | string[];

export interface TraceSpan {
  spanId: string;
  parentSpanId: string | null;
  name: string;
  stage:
    | 'request.validation'
    | 'idempotency.check'
    | 'temporal.resolution'
    | 'history.retrieval'
    | 'intent.classification'
    | 'prompt.assembly'
    | 'model.invocation'
    | 'tool.web_search'
    | 'tool.deep_scrape'
    | 'citation.validation'
    | 'persistence.streaming';
  startTimeMs: number;
  endTimeMs: number;
  startTimeUnixNano: string;
  endTimeUnixNano: string;
  durationMs: number;
  status: SpanStatusCode;
  errorMessage?: string;
  attributes: Record<string, TraceAttributeValue>;
}

export interface RetrievalTraceSummary {
  mode: 'lexical' | 'hybrid';
  temporalResolved: string | null;
  temporalConfidence: string;
  confidence: string;
  topicMatched: boolean;
  excerptsCount: number;
  tokensUsed: number;
  tokenBudget: number;
  dayTruncated: boolean;
  references: Array<{
    messageId: string;
    conversationId: string;
    role: string;
    createdAt: string;
    matchReason: string;
  }>;
}

export interface SearchTraceRecord {
  query: string;
  recency?: string;
  providerUsed: string;
  resultCount: number;
  latencyMs: number;
  retrievedUrls: string[];
  attempts: Array<{
    provider: string;
    status: string;
    resultCount: number;
    latencyMs: number;
    note?: string;
  }>;
  deepScrapeUrl?: string;
  deepScrapeLatencyMs?: number;
  deepScrapeSucceeded?: boolean;
}

export interface CitationDecisionRecord {
  url: string;
  canonicalUrl: string;
  decision: 'accepted' | 'rejected';
  reason: string;
  sourceType?: 'markdown_link' | 'bare_url';
}

export interface ExecutionTrace {
  traceId: string;
  correlationId: string;
  requestId: string;
  conversationId: string;
  userMessageId?: string;
  assistantMessageId?: string;
  status: 'running' | 'completed' | 'failed' | 'aborted';
  provider: string;
  model: string;
  promptVersion: string;
  intent?: string;
  requiresSearch?: boolean;
  tokens: {
    input: number;
    output: number;
    total: number;
    estimated?: boolean;
  };
  startedAt: string;
  completedAt?: string;
  totalDurationMs: number;
  retryCount: number;
  cancellationReason?: string;
  error?: {
    code: string;
    message: string;
    retryable: boolean;
  };
  retrieval?: RetrievalTraceSummary;
  searches: SearchTraceRecord[];
  citationDecisions: CitationDecisionRecord[];
  spans: TraceSpan[];
}

const BLOCKED_ATTR_KEYS = new Set([
  'api_key',
  'apikey',
  'authorization',
  'token',
  'secret',
  'password',
  'message_content',
  'raw_prompt',
  'user_message',
  'assistant_content',
  'transcript',
]);

function hexId(bytes: number): string {
  return randomBytes(bytes).toString('hex');
}

function msToUnixNano(ms: number): string {
  return (BigInt(Math.round(ms)) * BigInt(1_000_000)).toString();
}

function sanitizeAttributeValue(val: unknown): TraceAttributeValue | undefined {
  if (typeof val === 'boolean' || typeof val === 'number') return val;
  if (typeof val === 'string') {
    return scrubSensitiveStrings(val).slice(0, 240);
  }
  if (Array.isArray(val)) {
    return val
      .filter((v) => typeof v === 'string')
      .slice(0, 25)
      .map((v) => scrubSensitiveStrings(v).slice(0, 200));
  }
  return undefined;
}

export function sanitizeAttributes(
  attrs?: Record<string, unknown>
): Record<string, TraceAttributeValue> {
  if (!attrs) return {};
  const clean: Record<string, TraceAttributeValue> = {};
  for (const [key, value] of Object.entries(attrs)) {
    if (BLOCKED_ATTR_KEYS.has(key.toLowerCase())) continue;
    const sanitized = sanitizeAttributeValue(value);
    if (sanitized !== undefined) {
      clean[key] = sanitized;
    }
  }
  return clean;
}

export class ExecutionTracer {
  private readonly trace: ExecutionTrace;
  private readonly rootSpanId: string;
  private readonly startEpochMs: number;

  constructor(options: {
    requestId: string;
    correlationId?: string;
    conversationId: string;
    provider?: string;
    model?: string;
    promptVersion?: string;
  }) {
    this.startEpochMs = Date.now();
    this.rootSpanId = hexId(8);
    this.trace = {
      traceId: hexId(16),
      correlationId: options.correlationId || options.requestId || hexId(8),
      requestId: options.requestId,
      conversationId: options.conversationId,
      status: 'running',
      provider: options.provider || 'unknown',
      model: options.model || 'unknown',
      promptVersion: options.promptVersion || PROMPT_VERSION,
      tokens: { input: 0, output: 0, total: 0 },
      startedAt: new Date(this.startEpochMs).toISOString(),
      totalDurationMs: 0,
      retryCount: 0,
      searches: [],
      citationDecisions: [],
      spans: [],
    };
  }

  public get traceId(): string {
    return this.trace.traceId;
  }

  public get correlationId(): string {
    return this.trace.correlationId;
  }

  public setContext(updates: {
    conversationId?: string;
    userMessageId?: string;
    assistantMessageId?: string;
    provider?: string;
    model?: string;
    intent?: string;
    requiresSearch?: boolean;
  }): void {
    if (updates.conversationId) this.trace.conversationId = updates.conversationId;
    if (updates.userMessageId) this.trace.userMessageId = updates.userMessageId;
    if (updates.assistantMessageId) this.trace.assistantMessageId = updates.assistantMessageId;
    if (updates.provider) this.trace.provider = updates.provider;
    if (updates.model) this.trace.model = updates.model;
    if (updates.intent) this.trace.intent = updates.intent;
    if (updates.requiresSearch !== undefined) this.trace.requiresSearch = updates.requiresSearch;
  }

  public startSpan(
    stage: TraceSpan['stage'],
    name?: string,
    attributes?: Record<string, unknown>,
    parentSpanId: string | null = this.rootSpanId
  ): {
    spanId: string;
    end: (
      status?: SpanStatusCode,
      extraAttributes?: Record<string, unknown>,
      errorMessage?: string
    ) => TraceSpan;
  } {
    const spanId = hexId(8);
    const startTimeMs = Date.now();
    const mergedAttrs = sanitizeAttributes(attributes);

    return {
      spanId,
      end: (status: SpanStatusCode = 'OK', extraAttributes?: Record<string, unknown>, errorMessage?: string) => {
        const endTimeMs = Date.now();
        const span: TraceSpan = {
          spanId,
          parentSpanId,
          name: name || stage,
          stage,
          startTimeMs,
          endTimeMs,
          startTimeUnixNano: msToUnixNano(startTimeMs),
          endTimeUnixNano: msToUnixNano(endTimeMs),
          durationMs: Math.max(0, endTimeMs - startTimeMs),
          status,
          errorMessage: errorMessage ? scrubSensitiveStrings(errorMessage).slice(0, 240) : undefined,
          attributes: {
            ...mergedAttrs,
            ...sanitizeAttributes(extraAttributes),
          },
        };
        this.trace.spans.push(span);
        return span;
      },
    };
  }

  public recordSpan(
    stage: TraceSpan['stage'],
    durationMs: number,
    attributes?: Record<string, unknown>,
    status: SpanStatusCode = 'OK',
    name?: string
  ): TraceSpan {
    const endTimeMs = Date.now();
    const startTimeMs = Math.max(this.startEpochMs, endTimeMs - Math.max(0, durationMs));
    const span: TraceSpan = {
      spanId: hexId(8),
      parentSpanId: this.rootSpanId,
      name: name || stage,
      stage,
      startTimeMs,
      endTimeMs,
      startTimeUnixNano: msToUnixNano(startTimeMs),
      endTimeUnixNano: msToUnixNano(endTimeMs),
      durationMs: Math.max(0, durationMs),
      status,
      attributes: sanitizeAttributes(attributes),
    };
    this.trace.spans.push(span);
    return span;
  }

  public setRetrieval(summary: RetrievalTraceSummary): void {
    this.trace.retrieval = summary;
  }

  public addSearch(record: SearchTraceRecord): void {
    this.trace.searches.push({
      ...record,
      query: scrubSensitiveStrings(record.query).slice(0, 240),
      retrievedUrls: record.retrievedUrls.slice(0, 15),
    });
  }

  public setCitationDecisions(decisions: CitationDecisionRecord[]): void {
    this.trace.citationDecisions = decisions;
  }

  public addTokenUsage(usage: { inputTokens: number; outputTokens: number; totalTokens?: number }, estimated = false): void {
    this.trace.tokens.input += Math.max(0, usage.inputTokens || 0);
    this.trace.tokens.output += Math.max(0, usage.outputTokens || 0);
    this.trace.tokens.total = this.trace.tokens.input + this.trace.tokens.output;
    if (estimated && this.trace.tokens.estimated === undefined) {
      this.trace.tokens.estimated = true;
    } else if (!estimated) {
      this.trace.tokens.estimated = false;
    }
  }

  public incrementRetry(): void {
    this.trace.retryCount += 1;
  }

  public finish(
    status: 'completed' | 'failed' | 'aborted',
    options?: {
      error?: { code: string; message: string; retryable: boolean };
      cancellationReason?: string;
    }
  ): ExecutionTrace {
    const endEpochMs = Date.now();
    this.trace.status = status;
    this.trace.completedAt = new Date(endEpochMs).toISOString();
    this.trace.totalDurationMs = Math.max(0, endEpochMs - this.startEpochMs);
    if (options?.error) {
      this.trace.error = {
        code: options.error.code,
        message: scrubSensitiveStrings(options.error.message).slice(0, 300),
        retryable: options.error.retryable,
      };
    }
    if (options?.cancellationReason) {
      this.trace.cancellationReason = scrubSensitiveStrings(options.cancellationReason).slice(0, 200);
    }
    return this.snapshot();
  }

  public snapshot(): ExecutionTrace {
    return {
      ...this.trace,
      totalDurationMs:
        this.trace.completedAt ? this.trace.totalDurationMs : Math.max(0, Date.now() - this.startEpochMs),
      tokens: { ...this.trace.tokens },
      searches: [...this.trace.searches],
      citationDecisions: [...this.trace.citationDecisions],
      spans: [...this.trace.spans].sort((a, b) => a.startTimeMs - b.startTimeMs),
    };
  }
}

/**
 * Convert an ExecutionTrace into OpenTelemetry OTLP/JSON ExportTraceServiceRequest format.
 */
export function exportTraceAsOtlp(trace: ExecutionTrace) {
  const toOtlpAttr = (key: string, value: TraceAttributeValue) => {
    if (typeof value === 'boolean') return { key, value: { boolValue: value } };
    if (typeof value === 'number') {
      return Number.isInteger(value)
        ? { key, value: { intValue: String(value) } }
        : { key, value: { doubleValue: value } };
    }
    if (Array.isArray(value)) {
      return {
        key,
        value: { arrayValue: { values: value.map((v) => ({ stringValue: v })) } },
      };
    }
    return { key, value: { stringValue: value } };
  };

  const statusMap: Record<SpanStatusCode, number> = {
    UNSET: 0,
    OK: 1,
    ERROR: 2,
  };

  return {
    resourceSpans: [
      {
        resource: {
          attributes: [
            toOtlpAttr('service.name', 'sift-chat'),
            toOtlpAttr('sift.prompt.version', trace.promptVersion),
            toOtlpAttr('sift.correlation.id', trace.correlationId),
            toOtlpAttr('gen_ai.system', trace.provider),
            toOtlpAttr('gen_ai.request.model', trace.model),
          ],
        },
        scopeSpans: [
          {
            scope: {
              name: 'sift.execution.tracer',
              version: '1.0.0',
            },
            spans: trace.spans.map((span) => ({
              traceId: trace.traceId,
              spanId: span.spanId,
              parentSpanId: span.parentSpanId || '',
              name: span.name,
              kind: 1, // SPAN_KIND_INTERNAL
              startTimeUnixNano: span.startTimeUnixNano,
              endTimeUnixNano: span.endTimeUnixNano,
              attributes: [
                toOtlpAttr('sift.stage', span.stage),
                ...Object.entries(span.attributes).map(([k, v]) => toOtlpAttr(k, v)),
              ],
              status: {
                code: statusMap[span.status],
                message: span.errorMessage || '',
              },
            })),
          },
        ],
      },
    ],
  };
}
