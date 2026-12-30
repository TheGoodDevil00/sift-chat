import type Database from 'better-sqlite3';
import { getDb } from '../client';
import type { ExecutionTrace } from '@/lib/telemetry/trace';

export function saveExecutionTrace(
  trace: ExecutionTrace,
  dbInstance?: Database.Database
): void {
  const db = dbInstance || getDb();
  const createdAt = trace.completedAt || trace.startedAt || new Date().toISOString();

  db.prepare(`
    INSERT INTO execution_traces (
      trace_id, correlation_id, request_id, conversation_id,
      user_message_id, assistant_message_id, status, provider, model,
      prompt_version, input_tokens, output_tokens, total_tokens,
      total_duration_ms, retry_count, error_code, trace_json, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(trace_id) DO UPDATE SET
      assistant_message_id = excluded.assistant_message_id,
      status = excluded.status,
      provider = excluded.provider,
      model = excluded.model,
      input_tokens = excluded.input_tokens,
      output_tokens = excluded.output_tokens,
      total_tokens = excluded.total_tokens,
      total_duration_ms = excluded.total_duration_ms,
      retry_count = excluded.retry_count,
      error_code = excluded.error_code,
      trace_json = excluded.trace_json
  `).run(
    trace.traceId,
    trace.correlationId,
    trace.requestId,
    trace.conversationId,
    trace.userMessageId || null,
    trace.assistantMessageId || null,
    trace.status,
    trace.provider,
    trace.model,
    trace.promptVersion,
    trace.tokens.input,
    trace.tokens.output,
    trace.tokens.total,
    trace.totalDurationMs,
    trace.retryCount,
    trace.error?.code || null,
    JSON.stringify(trace),
    createdAt
  );
}

export function getExecutionTraceByMessageId(
  assistantMessageId: string,
  dbInstance?: Database.Database
): ExecutionTrace | null {
  const db = dbInstance || getDb();
  const row = db
    .prepare(
      `SELECT trace_json FROM execution_traces WHERE assistant_message_id = ? ORDER BY created_at DESC LIMIT 1`
    )
    .get(assistantMessageId) as { trace_json: string } | undefined;

  if (!row) return null;
  try {
    return JSON.parse(row.trace_json) as ExecutionTrace;
  } catch {
    return null;
  }
}

export function listExecutionTracesForConversation(
  conversationId: string,
  limit = 20,
  dbInstance?: Database.Database
): ExecutionTrace[] {
  const db = dbInstance || getDb();
  const rows = db
    .prepare(
      `SELECT trace_json FROM execution_traces WHERE conversation_id = ? ORDER BY created_at DESC LIMIT ?`
    )
    .all(conversationId, limit) as Array<{ trace_json: string }>;

  const traces: ExecutionTrace[] = [];
  for (const r of rows) {
    try {
      traces.push(JSON.parse(r.trace_json) as ExecutionTrace);
    } catch {
      // ignore corrupted rows
    }
  }
  return traces;
}
