import { runManager, type ActiveRun } from './run-manager';
import { getMessageCitations, getMessageSources } from '@/lib/db/repositories/messages';
import type { ChatEvent } from '@/types/chat';

/**
 * Replay a run (live in-memory OR hydrated from durable SQLite state) to a newly
 * connected client and, if still running, subscribe it to future events.
 */
export async function replayRun(
  run: ActiveRun,
  writeEvent: (event: ChatEvent) => Promise<void>,
  signal?: AbortSignal
): Promise<() => void> {
  await writeEvent({
    type: 'start',
    conversationId: run.conversationId,
    userMessageId: run.userMessageId,
  });

  if (run.status === 'running') {
    if (run.phase) {
      await writeEvent({ type: 'status', phase: run.phase });
    }

    if (run.accumulatedText) {
      await writeEvent({ type: 'delta', text: run.accumulatedText });
    }

    const unsubscribe = runManager.subscribe(run.conversationId, (event) => {
      writeEvent(event);
    });

    if (signal) {
      signal.addEventListener('abort', unsubscribe, { once: true });
    }

    return unsubscribe;
  }

  if (run.status === 'completed') {
    const citations =
      run.finalResult?.citations || getMessageCitations(run.assistantMessageId);
    const sources =
      run.finalResult?.sources || getMessageSources(run.assistantMessageId);
    await writeEvent({
      type: 'complete',
      assistantMessageId: run.assistantMessageId,
      citations,
      sources,
      createdAt: run.completedAt || new Date().toISOString(),
      timezoneUsed: run.timezone,
      thinking: null,
      text: run.accumulatedText,
    });
    return () => {};
  }

  if (run.status === 'interrupted_recoverable') {
    if (run.accumulatedText) {
      await writeEvent({ type: 'delta', text: run.accumulatedText });
    }
    await writeEvent({
      type: 'error',
      code: run.error?.code || 'RUN_INTERRUPTED_BY_RESTART',
      message:
        run.error?.message ||
        'Server restarted while this task was running. Retry to resume safely.',
      retryable: true,
    });
    return () => {};
  }

  if (run.status === 'failed') {
    await writeEvent({
      type: 'error',
      code: run.error?.code || 'MODEL_REQUEST_FAILED',
      message: run.error?.message || 'Task failed.',
      retryable: run.error?.retryable ?? true,
    });
    return () => {};
  }

  await writeEvent({
    type: 'error',
    code: 'USER_CANCELLED',
    message: 'Generation was stopped by user.',
    retryable: false,
  });
  return () => {};
}
