import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { runMigrations } from '@/lib/db/migrations';
import { setDbForTesting } from '@/lib/db/client';
import { createConversation } from '@/lib/db/repositories/conversations';
import { insertMessage, getMessage } from '@/lib/db/repositories/messages';
import {
  createDurableRun,
  updateDurableRunState,
  heartbeatDurableRun,
  getLatestDurableRunForConversation,
  recoverOrphanedDurableRuns,
} from '@/lib/db/repositories/runs';
import { replayRun } from '@/lib/agent/replay';
import type { ChatEvent } from '@/types/chat';

describe('Durable Background Execution & Crash Recovery', () => {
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

  it('recovers orphaned runs from a terminated process into interrupted_recoverable state without duplicating rows', () => {
    const conv = createConversation({ title: 'Crash Recovery Chat' }, db);
    const userMsg = insertMessage(
      { conversation_id: conv.id, role: 'user', content: 'Research CRM pricing' },
      db
    ).message;
    const asstMsg = insertMessage(
      {
        conversation_id: conv.id,
        role: 'assistant',
        content: '',
        status: 'interrupted',
        client_request_id: 'req-crash-1:assistant',
      },
      db
    ).message;

    createDurableRun(
      {
        runId: 'run-orphan-1',
        conversationId: conv.id,
        userMessageId: userMsg.id,
        assistantMessageId: asstMsg.id,
        clientRequestId: 'req-crash-1',
        ownerId: 'dead-process-owner',
        timezone: 'UTC',
        checkpointStage: 'tool.web_search',
      },
      db
    );
    updateDurableRunState(
      'run-orphan-1',
      {
        phase: 'searching_web',
        accumulatedText: 'Partial verified findings before crash.',
      },
      db
    );

    const recovered = recoverOrphanedDurableRuns('new-process-owner', 60_000, db);
    expect(recovered).toHaveLength(1);
    expect(recovered[0].run_id).toBe('run-orphan-1');

    const persisted = getLatestDurableRunForConversation(conv.id, db);
    expect(persisted?.status).toBe('interrupted_recoverable');
    expect(persisted?.checkpoint_stage).toBe('tool.web_search');
    expect(persisted?.accumulated_text).toBe('Partial verified findings before crash.');

    const updatedMsg = getMessage(asstMsg.id, db);
    expect(updatedMsg?.status).toBe('interrupted');
  });

  it('replays recovered partial text and retryable error event to reconnecting clients', async () => {
    const replayed: ChatEvent[] = [];
    await replayRun(
      {
        runId: 'run-orphan-1',
        conversationId: 'conv-1',
        userMessageId: 'u-1',
        assistantMessageId: 'a-1',
        status: 'interrupted_recoverable',
        phase: 'writing',
        timezone: 'UTC',
        accumulatedText: 'Partial output before server restart.',
        accumulatedThinking: '',
        startedAt: new Date().toISOString(),
        error: {
          code: 'RUN_INTERRUPTED_BY_RESTART',
          message: 'Server restarted during generation. Click Retry to resume safely.',
          retryable: true,
        },
        abortController: new AbortController(),
        listeners: new Set(),
      },
      async (ev: ChatEvent) => {
        replayed.push(ev);
      }
    );

    expect(replayed.map((e) => e.type)).toEqual(['start', 'delta', 'error']);
    const errEvent = replayed[2];
    expect(errEvent.type === 'error' && errEvent.retryable).toBe(true);
  });

  it('propagates cross-process cancellation requests via durable run heartbeat', () => {
    const conv = createConversation({ title: 'Cancel Prop Chat' }, db);
    const userMsg = insertMessage(
      { conversation_id: conv.id, role: 'user', content: 'Long research task' },
      db
    ).message;
    const asstMsg = insertMessage(
      { conversation_id: conv.id, role: 'assistant', content: '', status: 'interrupted' },
      db
    ).message;

    createDurableRun(
      {
        runId: 'run-cancel-prop',
        conversationId: conv.id,
        userMessageId: userMsg.id,
        assistantMessageId: asstMsg.id,
        ownerId: 'worker-a',
        timezone: 'UTC',
      },
      db
    );

    expect(heartbeatDurableRun('run-cancel-prop', db).cancelRequested).toBe(false);
    updateDurableRunState('run-cancel-prop', { cancelRequested: true }, db);
    expect(heartbeatDurableRun('run-cancel-prop', db).cancelRequested).toBe(true);
  });
});
