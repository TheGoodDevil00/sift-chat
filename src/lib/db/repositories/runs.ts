import type Database from 'better-sqlite3';
import { getDb } from '../client';
import type { ChatEvent, ChatPhase } from '@/types/chat';

export type DurableRunStatus =
  | 'queued'
  | 'running'
  | 'completed'
  | 'failed'
  | 'aborted'
  | 'interrupted_recoverable';

export interface DurableRunRecord {
  run_id: string;
  conversation_id: string;
  user_message_id: string;
  assistant_message_id: string;
  client_request_id: string | null;
  owner_id: string;
  status: DurableRunStatus;
  phase: ChatPhase | null;
  timezone: string;
  checkpoint_stage: string;
  checkpoint_json: string | null;
  accumulated_text: string;
  events_json: string;
  retry_count: number;
  cancel_requested: number;
  error_json: string | null;
  heartbeat_at: string;
  started_at: string;
  updated_at: string;
  completed_at: string | null;
}

export function createDurableRun(
  data: {
    runId: string;
    conversationId: string;
    userMessageId: string;
    assistantMessageId: string;
    clientRequestId?: string | null;
    ownerId: string;
    timezone: string;
    retryCount?: number;
    checkpointStage?: string;
    checkpointData?: Record<string, unknown>;
  },
  dbInstance?: Database.Database
): void {
  const db = dbInstance || getDb();
  const now = new Date().toISOString();
  db.prepare(`
    INSERT INTO durable_runs (
      run_id, conversation_id, user_message_id, assistant_message_id,
      client_request_id, owner_id, status, phase, timezone,
      checkpoint_stage, checkpoint_json, accumulated_text, events_json,
      retry_count, cancel_requested, heartbeat_at, started_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, 'running', 'retrieving_history', ?, ?, ?, '', '[]', ?, 0, ?, ?, ?)
  `).run(
    data.runId,
    data.conversationId,
    data.userMessageId,
    data.assistantMessageId,
    data.clientRequestId || null,
    data.ownerId,
    data.timezone,
    data.checkpointStage || 'initialized',
    data.checkpointData ? JSON.stringify(data.checkpointData) : null,
    data.retryCount || 0,
    now,
    now,
    now
  );
}

export function updateDurableRunState(
  runId: string,
  updates: {
    status?: DurableRunStatus;
    phase?: ChatPhase | null;
    checkpointStage?: string;
    checkpointData?: Record<string, unknown>;
    accumulatedText?: string;
    events?: ChatEvent[];
    cancelRequested?: boolean;
    error?: { code: string; message: string; retryable: boolean } | null;
    completedAt?: string | null;
  },
  dbInstance?: Database.Database
): void {
  const db = dbInstance || getDb();
  const now = new Date().toISOString();
  const fields: string[] = ['updated_at = ?', 'heartbeat_at = ?'];
  const params: unknown[] = [now, now];

  if (updates.status !== undefined) {
    fields.push('status = ?');
    params.push(updates.status);
  }
  if (updates.phase !== undefined) {
    fields.push('phase = ?');
    params.push(updates.phase);
  }
  if (updates.checkpointStage !== undefined) {
    fields.push('checkpoint_stage = ?');
    params.push(updates.checkpointStage);
  }
  if (updates.checkpointData !== undefined) {
    fields.push('checkpoint_json = ?');
    params.push(JSON.stringify(updates.checkpointData));
  }
  if (updates.accumulatedText !== undefined) {
    fields.push('accumulated_text = ?');
    params.push(updates.accumulatedText);
  }
  if (updates.events !== undefined) {
    fields.push('events_json = ?');
    params.push(JSON.stringify(updates.events));
  }
  if (updates.cancelRequested !== undefined) {
    fields.push('cancel_requested = ?');
    params.push(updates.cancelRequested ? 1 : 0);
  }
  if (updates.error !== undefined) {
    fields.push('error_json = ?');
    params.push(updates.error ? JSON.stringify(updates.error) : null);
  }
  if (updates.completedAt !== undefined) {
    fields.push('completed_at = ?');
    params.push(updates.completedAt);
  }

  params.push(runId);
  db.prepare(`UPDATE durable_runs SET ${fields.join(', ')} WHERE run_id = ?`).run(...params);
}

export function heartbeatDurableRun(
  runId: string,
  dbInstance?: Database.Database
): { cancelRequested: boolean } {
  const db = dbInstance || getDb();
  const now = new Date().toISOString();
  db.prepare(`UPDATE durable_runs SET heartbeat_at = ?, updated_at = ? WHERE run_id = ?`).run(
    now,
    now,
    runId
  );
  const row = db
    .prepare(`SELECT cancel_requested FROM durable_runs WHERE run_id = ?`)
    .get(runId) as { cancel_requested: number } | undefined;
  return { cancelRequested: Boolean(row?.cancel_requested) };
}

export function getLatestDurableRunForConversation(
  conversationId: string,
  dbInstance?: Database.Database
): DurableRunRecord | null {
  const db = dbInstance || getDb();
  const row = db
    .prepare(
      `SELECT * FROM durable_runs WHERE conversation_id = ? ORDER BY started_at DESC LIMIT 1`
    )
    .get(conversationId) as DurableRunRecord | undefined;
  return row || null;
}

export function getRetryCountForClientRequest(
  clientRequestId: string,
  dbInstance?: Database.Database
): number {
  const db = dbInstance || getDb();
  const row = db
    .prepare(
      `SELECT COUNT(*) as cnt FROM durable_runs WHERE client_request_id = ?`
    )
    .get(clientRequestId) as { cnt: number } | undefined;
  return row?.cnt || 0;
}

export function listActiveDurableRuns(
  dbInstance?: Database.Database
): DurableRunRecord[] {
  const db = dbInstance || getDb();
  return db
    .prepare(
      `SELECT * FROM durable_runs WHERE status IN ('running', 'interrupted_recoverable') ORDER BY updated_at DESC`
    )
    .all() as DurableRunRecord[];
}

/**
 * Crash / restart recovery: transitions any 'running' runs owned by a previous
 * process (or with stale heartbeats) to 'interrupted_recoverable' so clients
 * see an explicit recoverable state rather than an eternal spinner.
 */
export function recoverOrphanedDurableRuns(
  currentOwnerId: string,
  staleThresholdMs = 60_000,
  dbInstance?: Database.Database
): DurableRunRecord[] {
  const db = dbInstance || getDb();
  const cutoffIso = new Date(Date.now() - staleThresholdMs).toISOString();

  const orphaned = db
    .prepare(`
      SELECT * FROM durable_runs
      WHERE status = 'running'
        AND (owner_id != ? OR heartbeat_at < ?)
    `)
    .all(currentOwnerId, cutoffIso) as DurableRunRecord[];

  if (orphaned.length === 0) return [];

  const now = new Date().toISOString();
  const errorJson = JSON.stringify({
    code: 'RUN_INTERRUPTED_BY_RESTART',
    message:
      'Server restarted while this research task was running. Your checkpoint was preserved — click Retry to resume safely without duplicating turns.',
    retryable: true,
  });

  const tx = db.transaction(() => {
    const updateRun = db.prepare(`
      UPDATE durable_runs
      SET status = 'interrupted_recoverable', error_json = ?, updated_at = ?
      WHERE run_id = ?
    `);
    const updateMsg = db.prepare(`
      UPDATE messages
      SET status = 'interrupted'
      WHERE id = ? AND status != 'complete'
    `);

    for (const run of orphaned) {
      updateRun.run(errorJson, now, run.run_id);
      updateMsg.run(run.assistant_message_id);
    }
  });

  tx();
  return orphaned;
}
