import { randomUUID } from 'crypto';
import { runAgent, type AgentRunResult } from './run';
import type { PreparedAgentMessages } from './input-builder';
import type { ExecutionTracer } from '../telemetry/trace';
import type {
  ChatEvent,
  ChatPhase,
  ClientProviderConfig,
  Citation,
  Source,
} from '@/types/chat';
import {
  getMessage,
  insertMessage,
  updateMessage,
  insertCitations,
  insertSources,
} from '@/lib/db/repositories/messages';
import { touchConversation } from '@/lib/db/repositories/conversations';
import { saveExecutionTrace } from '@/lib/db/repositories/traces';
import {
  createDurableRun,
  updateDurableRunState,
  heartbeatDurableRun,
  getLatestDurableRunForConversation,
  getRetryCountForClientRequest,
  listActiveDurableRuns,
  recoverOrphanedDurableRuns,
  type DurableRunRecord,
} from '@/lib/db/repositories/runs';

export interface ActiveRun {
  runId: string;
  conversationId: string;
  userMessageId: string;
  assistantMessageId: string;
  status: 'running' | 'completed' | 'failed' | 'aborted' | 'interrupted_recoverable';
  phase: ChatPhase | null;
  timezone: string;
  checkpointStage?: string;
  accumulatedText: string;
  accumulatedThinking: string;
  retryCount?: number;
  error?: { code: string; message: string; retryable: boolean };
  startedAt: string;
  completedAt?: string;
  abortController: AbortController;
  listeners: Set<(event: ChatEvent) => void>;
  eventLog?: ChatEvent[];
  finalResult?: {
    citations: Citation[];
    sources: Source[];
  };
}

class RunManager {
  private runs = new Map<string, ActiveRun>();
  public readonly ownerId: string;
  private recoveredOnce = false;

  constructor(ownerId?: string) {
    this.ownerId = ownerId || `proc-${process.pid}-${randomUUID().slice(0, 8)}`;
  }

  /**
   * Ensure any runs left dangling from a previous server process are cleanly
   * marked as 'interrupted_recoverable' on first touch after restart.
   */
  public ensureRecovery(): DurableRunRecord[] {
    if (this.recoveredOnce) return [];
    this.recoveredOnce = true;
    try {
      return recoverOrphanedDurableRuns(this.ownerId);
    } catch {
      return [];
    }
  }

  /**
   * Explicitly trigger recovery (used after simulated process restarts in tests).
   */
  public recoverOrphanedRuns(staleThresholdMs = 60_000): DurableRunRecord[] {
    return recoverOrphanedDurableRuns(this.ownerId, staleThresholdMs);
  }

  /**
   * Look up the active or latest run for a given conversation.
   * Falls back to persisted durable_runs in SQLite if not in memory (e.g. after server restart).
   */
  public getRun(conversationId: string): ActiveRun | undefined {
    this.ensureRecovery();
    const inMemory = this.runs.get(conversationId);
    if (inMemory) return inMemory;

    try {
      const persisted = getLatestDurableRunForConversation(conversationId);
      if (!persisted) return undefined;
      return this.hydrateFromDurableRecord(persisted);
    } catch {
      return undefined;
    }
  }

  private hydrateFromDurableRecord(record: DurableRunRecord): ActiveRun {
    let error: ActiveRun['error'];
    if (record.error_json) {
      try {
        error = JSON.parse(record.error_json);
      } catch {}
    }

    let eventLog: ChatEvent[] = [];
    if (record.events_json) {
      try {
        eventLog = JSON.parse(record.events_json);
      } catch {}
    }

    return {
      runId: record.run_id,
      conversationId: record.conversation_id,
      userMessageId: record.user_message_id,
      assistantMessageId: record.assistant_message_id,
      status: record.status === 'queued' ? 'running' : record.status,
      phase: record.phase,
      timezone: record.timezone,
      checkpointStage: record.checkpoint_stage,
      accumulatedText: record.accumulated_text,
      accumulatedThinking: '',
      retryCount: record.retry_count,
      error,
      startedAt: record.started_at,
      completedAt: record.completed_at || undefined,
      abortController: new AbortController(),
      listeners: new Set(),
      eventLog,
    };
  }

  /**
   * Register a run directly (used in tests to simulate active runs).
   */
  public registerActiveRunForTesting(run: ActiveRun): void {
    this.runs.set(run.conversationId, run);
  }

  /**
   * Return a summary map of all currently running (or recoverable) tasks.
   */
  public getAllActiveRuns(): Record<
    string,
    {
      conversationId: string;
      status: 'running' | 'interrupted_recoverable';
      phase: ChatPhase | null;
      checkpointStage?: string;
      startedAt: string;
      accumulatedText: string;
    }
  > {
    this.ensureRecovery();
    const activeMap: Record<string, any> = {};

    for (const [convId, run] of this.runs.entries()) {
      if (run.status === 'running') {
        activeMap[convId] = {
          conversationId: convId,
          status: 'running',
          phase: run.phase,
          checkpointStage: run.checkpointStage,
          startedAt: run.startedAt,
          accumulatedText: run.accumulatedText,
        };
      }
    }

    try {
      const durable = listActiveDurableRuns();
      for (const rec of durable) {
        if (!activeMap[rec.conversation_id]) {
          activeMap[rec.conversation_id] = {
            conversationId: rec.conversation_id,
            status: rec.status === 'running' ? 'running' : 'interrupted_recoverable',
            phase: rec.phase,
            checkpointStage: rec.checkpoint_stage,
            startedAt: rec.started_at,
            accumulatedText: rec.accumulated_text,
          };
        }
      }
    } catch {
      // Ignore in mocked unit tests where DB isn't initialized
    }

    return activeMap;
  }

  /**
   * Subscribe a listener function to events for a specific conversation run.
   */
  public subscribe(
    conversationId: string,
    listener: (event: ChatEvent) => void
  ): () => void {
    const run = this.runs.get(conversationId);
    if (!run) return () => {};

    run.listeners.add(listener);
    return () => {
      run.listeners.delete(listener);
    };
  }

  /**
   * Start a new durable background run for a conversation.
   */
  public startRun(options: {
    conversationId: string;
    userMessageId: string;
    assistantMessageId: string;
    preparedInput: PreparedAgentMessages;
    providerConfig?: ClientProviderConfig;
    timezone: string;
    clientRequestId?: string;
    reuseAssistantMessage?: boolean;
    tracer?: ExecutionTracer;
    initialSubscriber?: (event: ChatEvent) => void;
  }): ActiveRun {
    this.ensureRecovery();
    const {
      conversationId,
      userMessageId,
      assistantMessageId,
      preparedInput,
      providerConfig,
      timezone,
      clientRequestId,
      reuseAssistantMessage,
      tracer,
      initialSubscriber,
    } = options;

    // Cancel any existing active run for this conversation first
    const existing = this.runs.get(conversationId);
    if (existing && existing.status === 'running') {
      existing.abortController.abort();
      existing.status = 'aborted';
      try {
        updateDurableRunState(existing.runId, {
          status: 'aborted',
          cancelRequested: true,
          completedAt: new Date().toISOString(),
        });
      } catch {}
    }

    const abortController = new AbortController();
    const listeners = new Set<(event: ChatEvent) => void>();
    if (initialSubscriber) {
      listeners.add(initialSubscriber);
    }

    let priorAttempts = 0;
    if (clientRequestId) {
      try {
        priorAttempts = getRetryCountForClientRequest(clientRequestId);
      } catch {}
    }

    const runId = randomUUID();
    const run: ActiveRun = {
      runId,
      conversationId,
      userMessageId,
      assistantMessageId,
      status: 'running',
      phase: 'retrieving_history',
      timezone,
      checkpointStage: 'retrieved_history',
      accumulatedText: '',
      accumulatedThinking: '',
      retryCount: priorAttempts,
      startedAt: new Date().toISOString(),
      abortController,
      listeners,
      eventLog: [],
    };

    this.runs.set(conversationId, run);
    if (priorAttempts > 0) {
      for (let i = 0; i < priorAttempts; i++) tracer?.incrementRetry();
    }

    // Persist placeholder assistant message
    try {
      if (reuseAssistantMessage && getMessage(assistantMessageId)) {
        updateMessage(assistantMessageId, {
          content: '',
          thinking: null,
          status: 'interrupted',
        });
      } else {
        insertMessage({
          id: assistantMessageId,
          conversation_id: conversationId,
          role: 'assistant',
          content: '',
          thinking: null,
          status: 'interrupted',
          client_request_id: clientRequestId ? `${clientRequestId}:assistant` : null,
        });
      }
    } catch (err) {
      console.warn('Could not insert placeholder assistant message:', err);
    }

    // Persist durable run record
    try {
      createDurableRun({
        runId,
        conversationId,
        userMessageId,
        assistantMessageId,
        clientRequestId,
        ownerId: this.ownerId,
        timezone,
        retryCount: priorAttempts,
        checkpointStage: 'retrieved_history',
      });
    } catch {
      // Safe fallback for unit tests mocking DB repositories
    }

    const persistEvents = (force = false) => {
      if (!force && (run.eventLog?.length || 0) % 12 !== 0) return;
      try {
        updateDurableRunState(run.runId, {
          phase: run.phase,
          checkpointStage: run.checkpointStage,
          accumulatedText: run.accumulatedText,
          events: run.eventLog,
        });
      } catch {}
    };

    const broadcast = (event: ChatEvent) => {
      if (event.type !== 'delta') {
        run.eventLog?.push(event);
      }
      for (const listener of run.listeners) {
        try {
          listener(event);
        } catch (err) {
          console.warn('Listener error in runManager broadcast:', err);
        }
      }
    };

    // Heartbeat + cross-process cancellation propagation (unref'd so tests exit cleanly)
    const heartbeatTimer = setInterval(() => {
      if (run.status !== 'running') return;
      try {
        const hb = heartbeatDurableRun(run.runId);
        if (hb.cancelRequested && !abortController.signal.aborted) {
          abortController.abort();
        }
      } catch {}
    }, 5000);
    if (typeof heartbeatTimer.unref === 'function') {
      heartbeatTimer.unref();
    }

    const saveTraceSafe = (
      status: 'completed' | 'failed' | 'aborted',
      extra?: { error?: { code: string; message: string; retryable: boolean }; cancellationReason?: string }
    ) => {
      if (!tracer) return;
      try {
        const finalTrace = tracer.finish(status, extra);
        saveExecutionTrace(finalTrace);
      } catch {}
    };

    // Execute background worker
    (async () => {
      try {
        broadcast({ type: 'start', conversationId, userMessageId });
        broadcast({ type: 'status', phase: 'retrieving_history' });
        persistEvents(true);

        const agentResult: AgentRunResult = await runAgent(
          preparedInput,
          assistantMessageId,
          {
            onStatus: (phase) => {
              if (run.status !== 'running') return;
              if (run.phase === phase) return;
              run.phase = phase;
              broadcast({ type: 'status', phase });
              persistEvents(true);
            },
            onThinking: () => {},
            onDelta: (text) => {
              if (run.status !== 'running') return;
              run.accumulatedText += text;
              broadcast({ type: 'delta', text });
            },
            onCheckpoint: (stage, data) => {
              run.checkpointStage = stage;
              try {
                updateDurableRunState(run.runId, {
                  checkpointStage: stage,
                  checkpointData: data,
                  accumulatedText: run.accumulatedText,
                });
              } catch {}
            },
          },
          abortController.signal,
          providerConfig,
          tracer
        );

        if (abortController.signal.aborted) {
          run.status = 'aborted';
          updateMessage(assistantMessageId, {
            content: run.accumulatedText,
            thinking: null,
            status: 'interrupted',
          });
          try {
            updateDurableRunState(run.runId, {
              status: 'aborted',
              cancelRequested: true,
              accumulatedText: run.accumulatedText,
              events: run.eventLog,
              completedAt: new Date().toISOString(),
            });
          } catch {}
          saveTraceSafe('aborted', { cancellationReason: 'USER_CANCELLED' });
          return;
        }

        if (!agentResult.success || !agentResult.normalized) {
          run.status = 'failed';
          run.error = {
            code: agentResult.errorCode || 'MODEL_REQUEST_FAILED',
            message: agentResult.errorMessage || 'Failed to generate agent response.',
            retryable: agentResult.retryable ?? true,
          };

          updateMessage(assistantMessageId, {
            content: run.accumulatedText,
            thinking: null,
            status: 'failed',
          });

          const errEvent: ChatEvent = {
            type: 'error',
            code: run.error.code,
            message: run.error.message,
            retryable: run.error.retryable,
          };
          broadcast(errEvent);

          try {
            updateDurableRunState(run.runId, {
              status: 'failed',
              accumulatedText: run.accumulatedText,
              events: run.eventLog,
              error: run.error,
              completedAt: new Date().toISOString(),
            });
          } catch {}

          saveTraceSafe('failed', { error: run.error });
          return;
        }

        const persistSpan = tracer?.startSpan('persistence.streaming', 'persistence.streaming');
        const normalized = agentResult.normalized;
        const nowIso = new Date().toISOString();

        updateMessage(assistantMessageId, {
          content: normalized.text,
          thinking: null,
          status: 'complete',
          model: normalized.model || null,
          provider_response_id: normalized.responseId || null,
          usage_json: normalized.usage ? JSON.stringify(normalized.usage) : null,
        });

        const savedCitations = insertCitations(normalized.citations);
        const savedSources = insertSources(normalized.sources);
        touchConversation(conversationId, { timezone });

        run.status = 'completed';
        run.completedAt = nowIso;
        run.checkpointStage = 'persisted_assistant';
        run.accumulatedText = normalized.text;
        run.finalResult = {
          citations: savedCitations,
          sources: savedSources,
        };

        broadcast({
          type: 'complete',
          assistantMessageId,
          citations: savedCitations,
          sources: savedSources,
          createdAt: nowIso,
          timezoneUsed: timezone,
          thinking: null,
          text: normalized.text,
        });

        persistSpan?.end('OK', {
          citationsSaved: savedCitations.length,
          sourcesSaved: savedSources.length,
        });

        try {
          updateDurableRunState(run.runId, {
            status: 'completed',
            phase: null,
            checkpointStage: 'persisted_assistant',
            accumulatedText: normalized.text,
            events: run.eventLog,
            completedAt: nowIso,
          });
        } catch {}

        saveTraceSafe('completed');
      } catch (err: any) {
        if (abortController.signal.aborted) {
          run.status = 'aborted';
          saveTraceSafe('aborted', { cancellationReason: 'USER_CANCELLED' });
          return;
        }

        run.status = 'failed';
        run.error = {
          code: 'UNEXPECTED_ERROR',
          message: err.message || 'An unexpected error occurred during execution.',
          retryable: true,
        };

        updateMessage(assistantMessageId, {
          content: run.accumulatedText,
          status: 'failed',
        });

        broadcast({
          type: 'error',
          code: run.error.code,
          message: run.error.message,
          retryable: true,
        });

        try {
          updateDurableRunState(run.runId, {
            status: 'failed',
            accumulatedText: run.accumulatedText,
            events: run.eventLog,
            error: run.error,
            completedAt: new Date().toISOString(),
          });
        } catch {}

        saveTraceSafe('failed', { error: run.error });
      } finally {
        clearInterval(heartbeatTimer);
        const cleanupTimer = setTimeout(() => {
          if (this.runs.get(conversationId)?.runId === run.runId) {
            this.runs.delete(conversationId);
          }
        }, 180_000);
        if (typeof cleanupTimer.unref === 'function') {
          cleanupTimer.unref();
        }
      }
    })();

    return run;
  }

  /**
   * Cancel an ongoing run for a conversation, propagating to persistent state.
   */
  public cancelRun(conversationId: string): boolean {
    const run = this.runs.get(conversationId);
    if (!run || run.status !== 'running') {
      // Also check durable table in case of an orphaned running entry
      try {
        const persisted = getLatestDurableRunForConversation(conversationId);
        if (persisted && persisted.status === 'running') {
          updateDurableRunState(persisted.run_id, {
            status: 'aborted',
            cancelRequested: true,
            completedAt: new Date().toISOString(),
          });
          return true;
        }
      } catch {}
      return false;
    }

    run.abortController.abort();
    run.status = 'aborted';
    try {
      updateMessage(run.assistantMessageId, {
        content: run.accumulatedText,
        status: 'interrupted',
      });
      updateDurableRunState(run.runId, {
        status: 'aborted',
        cancelRequested: true,
        accumulatedText: run.accumulatedText,
        completedAt: new Date().toISOString(),
      });
    } catch {}

    for (const listener of run.listeners) {
      try {
        listener({
          type: 'error',
          code: 'USER_CANCELLED',
          message: 'Generation was stopped by user.',
          retryable: false,
        });
      } catch {}
    }

    return true;
  }
}

const globalForRunManager = globalThis as unknown as { runManager?: RunManager };
export const runManager = globalForRunManager.runManager || new RunManager();
if (process.env.NODE_ENV !== 'production') {
  globalForRunManager.runManager = runManager;
}
