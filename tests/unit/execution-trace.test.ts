import { describe, it, expect } from 'vitest';
import {
  ExecutionTracer,
  exportTraceAsOtlp,
  sanitizeAttributes,
} from '@/lib/telemetry/trace';

describe('OpenTelemetry Execution Tracer & Privacy Scrubbing', () => {
  it('strips blocked sensitive keys and scrubs inline API secrets from span attributes', () => {
    const clean = sanitizeAttributes({
      api_key: 'sk-proj-secret12345678901234567890',
      user_message: 'Private salary discussion',
      transcript: 'Do not log me',
      note: 'Auth failed with sk-proj-abcdef1234567890abcdef1234567890',
      stageCount: 4,
    });

    expect(clean.api_key).toBeUndefined();
    expect(clean.user_message).toBeUndefined();
    expect(clean.transcript).toBeUndefined();
    expect(clean.stageCount).toBe(4);
    expect(String(clean.note)).not.toContain('sk-proj-abcdef');
  });

  it('produces valid OpenTelemetry OTLP/JSON export with 32-hex traceId, 16-hex spanIds, and nanosecond timestamps', () => {
    const tracer = new ExecutionTracer({
      requestId: 'req-otel-1',
      correlationId: 'corr-otel-1',
      conversationId: 'conv-1',
      provider: 'anthropic',
      model: 'claude-sonnet-5-6',
    });

    const span = tracer.startSpan('model.invocation', 'anthropic.stream', {
      iteration: 1,
      api_key: 'sk-ant-should-not-appear',
    });
    span.end('OK', { finishReason: 'stop' });

    tracer.addTokenUsage({ inputTokens: 120, outputTokens: 45 });
    const finished = tracer.finish('completed');

    expect(finished.traceId).toMatch(/^[a-f0-9]{32}$/);
    expect(finished.spans[0].spanId).toMatch(/^[a-f0-9]{16}$/);
    expect(finished.tokens).toEqual({
      input: 120,
      output: 45,
      total: 165,
      estimated: false,
    });

    const otlp = exportTraceAsOtlp(finished);
    const scopeSpans = otlp.resourceSpans[0].scopeSpans[0];
    expect(scopeSpans.spans).toHaveLength(1);
    expect(scopeSpans.spans[0].traceId).toBe(finished.traceId);
    expect(BigInt(scopeSpans.spans[0].endTimeUnixNano)).toBeGreaterThanOrEqual(
      BigInt(scopeSpans.spans[0].startTimeUnixNano)
    );
    expect(JSON.stringify(otlp)).not.toContain('sk-ant-should-not-appear');
  });
});
