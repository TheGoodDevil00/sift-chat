import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { runMigrations } from '@/lib/db/migrations';
import { setDbForTesting } from '@/lib/db/client';
import { createConversation } from '@/lib/db/repositories/conversations';
import { insertMessage, insertSources } from '@/lib/db/repositories/messages';
import { saveExecutionTrace } from '@/lib/db/repositories/traces';
import { ExecutionTracer } from '@/lib/telemetry/trace';
import { POST as chatHandler } from '@/app/api/chat/route';
import { POST as modelsHandler } from '@/app/api/models/route';
import { GET as getStreamHandler } from '@/app/api/chat/stream/route';
import { POST as cancelChatHandler } from '@/app/api/chat/cancel/route';
import { GET as getTraceHandler } from '@/app/api/traces/[messageId]/route';
import {
  GET as getVerifyHandler,
  POST as postVerifyHandler,
} from '@/app/api/verify/[messageId]/route';
import { runManager } from '@/lib/agent/run-manager';
import { NextRequest } from 'next/server';

describe('API Routes Integration', () => {
  let db: Database.Database;

  beforeEach(() => {
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    runMigrations(db);
    setDbForTesting(db);
  });

  afterEach(() => {
    setDbForTesting(null);
    db.close();
  });

  it('rejects invalid chat requests with 400 INVALID_REQUEST', async () => {
    const req = new NextRequest('http://localhost:3000/api/chat', {
      method: 'POST',
      body: JSON.stringify({
        message: '   ',
        clientRequestId: 'req-1',
      }),
    });

    const res = await chatHandler(req);
    expect(res.status).toBe(400);
    const data = await res.json();
    expect(data.code).toBe('INVALID_REQUEST');
  });

  it('rejects unknown conversationId with 404 CONVERSATION_NOT_FOUND', async () => {
    const req = new NextRequest('http://localhost:3000/api/chat', {
      method: 'POST',
      body: JSON.stringify({
        conversationId: '00000000-0000-0000-0000-000000000000',
        message: 'Hello Sift',
        clientRequestId: 'req-2',
      }),
    });

    const res = await chatHandler(req);
    expect(res.status).toBe(404);
    const data = await res.json();
    expect(data.code).toBe('CONVERSATION_NOT_FOUND');
  });

  it('rejects custom base URLs that target private/metadata addresses or omit client key', async () => {
    const ssrfRes = await modelsHandler(
      new NextRequest('http://localhost:3000/api/models', {
        method: 'POST',
        body: JSON.stringify({
          provider: 'groq',
          apiKey: 'gsk_test123',
          customBaseUrl: 'http://169.254.169.254/latest/meta-data',
        }),
      })
    );
    expect(ssrfRes.status).toBe(400);
    expect((await ssrfRes.json()).error).toContain('private, link-local, or metadata');

    const keylessRes = await modelsHandler(
      new NextRequest('http://localhost:3000/api/models', {
        method: 'POST',
        body: JSON.stringify({
          provider: 'groq',
          customBaseUrl: 'https://example.com/v1',
        }),
      })
    );
    expect(keylessRes.status).toBe(400);
    expect((await keylessRes.json()).error).toContain('requires your own API key');
  });

  it('returns 404 on stream reconnect for inactive run and cancels active runs cleanly', async () => {
    const missingStream = await getStreamHandler(
      new NextRequest('http://localhost:3000/api/chat/stream?conversationId=non-existent')
    );
    expect(missingStream.status).toBe(404);

    runManager.registerActiveRunForTesting({
      runId: 'test-run-1',
      conversationId: 'test-cancel-id',
      userMessageId: 'user-1',
      assistantMessageId: 'asst-1',
      status: 'running',
      phase: 'searching_web',
      timezone: 'UTC',
      accumulatedText: 'partial',
      accumulatedThinking: '',
      startedAt: new Date().toISOString(),
      abortController: new AbortController(),
      listeners: new Set(),
    });

    const cancelRes = await cancelChatHandler(
      new NextRequest('http://localhost:3000/api/chat/cancel', {
        method: 'POST',
        body: JSON.stringify({ conversationId: 'test-cancel-id' }),
      })
    );
    expect(cancelRes.status).toBe(200);
    expect((await cancelRes.json()).cancelled).toBe(true);

    const secondCancel = await cancelChatHandler(
      new NextRequest('http://localhost:3000/api/chat/cancel', {
        method: 'POST',
        body: JSON.stringify({ conversationId: 'test-cancel-id' }),
      })
    );
    expect(secondCancel.status).toBe(404);
  });

  it('serves persisted execution traces in both JSON and OpenTelemetry OTLP formats', async () => {
    const conv = createConversation({ title: 'Trace API Test' }, db);
    const msg = insertMessage(
      {
        conversation_id: conv.id,
        role: 'assistant',
        content: 'Verified response',
      },
      db
    ).message;

    const tracer = new ExecutionTracer({
      requestId: 'req-trace-1',
      correlationId: 'corr-trace-1',
      conversationId: conv.id,
      provider: 'gemini',
      model: 'gemini-4-carbon',
    });
    tracer.setContext({ assistantMessageId: msg.id });
    tracer.recordSpan('history.retrieval', 4, { mode: 'hybrid' });
    saveExecutionTrace(tracer.finish('completed'), db);

    const jsonRes = await getTraceHandler(
      new NextRequest(`http://localhost:3000/api/traces/${msg.id}`),
      { params: Promise.resolve({ messageId: msg.id }) }
    );
    expect(jsonRes.status).toBe(200);
    const jsonPayload = await jsonRes.json();
    expect(jsonPayload.trace.correlationId).toBe('corr-trace-1');
    expect(jsonPayload.trace.spans).toHaveLength(1);

    const otlpRes = await getTraceHandler(
      new NextRequest(`http://localhost:3000/api/traces/${msg.id}?format=otlp`),
      { params: Promise.resolve({ messageId: msg.id }) }
    );
    expect(otlpRes.status).toBe(200);
    const otlpPayload = await otlpRes.json();
    expect(otlpPayload.resourceSpans[0].scopeSpans[0].spans).toHaveLength(1);
  });

  it('runs on-demand claim-level verification via POST /api/verify/[messageId] and caches for GET', async () => {
    const conv = createConversation({ title: 'Verify API Test' }, db);
    const msg = insertMessage(
      {
        conversation_id: conv.id,
        role: 'assistant',
        content: 'Supabase Pro costs $25/month base ([Supabase Pricing](https://supabase.com/pricing)).',
      },
      db
    ).message;

    insertSources(
      [
        {
          message_id: msg.id,
          url: 'https://supabase.com/pricing',
          canonical_url: 'https://supabase.com/pricing',
          title: 'Supabase Pricing',
          source_metadata_json: JSON.stringify({
            evidencePassage:
              'Supabase Pro plan starts at $25/month base and includes $10 in compute credits.',
          }),
        },
      ],
      db
    );

    const beforeGet = await getVerifyHandler(
      new NextRequest(`http://localhost:3000/api/verify/${msg.id}`),
      { params: Promise.resolve({ messageId: msg.id }) }
    );
    expect(beforeGet.status).toBe(404);

    const postRes = await postVerifyHandler(
      new NextRequest(`http://localhost:3000/api/verify/${msg.id}`, { method: 'POST' }),
      { params: Promise.resolve({ messageId: msg.id }) }
    );
    expect(postRes.status).toBe(200);
    const postData = await postRes.json();
    expect(postData.verification.overallState).toBe('SUPPORTED');
    expect(postData.verification.supportedCount).toBe(1);

    const afterGet = await getVerifyHandler(
      new NextRequest(`http://localhost:3000/api/verify/${msg.id}`),
      { params: Promise.resolve({ messageId: msg.id }) }
    );
    expect(afterGet.status).toBe(200);
    expect((await afterGet.json()).verification.overallState).toBe('SUPPORTED');
  });
});
