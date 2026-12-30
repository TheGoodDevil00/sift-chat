import { NextRequest, NextResponse } from 'next/server';
import { validateChatRequest } from '@/lib/validation';
import {
  createConversation,
  getConversation,
  touchConversation,
} from '@/lib/db/repositories/conversations';
import {
  insertMessage,
  getMessageByClientRequestId,
  getMessageCitations,
  getMessageSources,
  getRecentMessages,
} from '@/lib/db/repositories/messages';
import { retrieveRelevantHistory } from '@/lib/history/retrieve';
import { classifyIntent } from '@/lib/agent/intent';
import { buildAgentInput } from '@/lib/agent/input-builder';
import { runManager } from '@/lib/agent/run-manager';
import { replayRun } from '@/lib/agent/replay';
import { createSseStream } from '@/lib/agent/sse';
import { ExecutionTracer } from '@/lib/telemetry/trace';
import { randomUUID } from 'crypto';
import type { Conversation, Message } from '@/types/chat';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

function generateTitle(message: string): string {
  const clean = message.replace(/\s+/g, ' ').trim();
  if (clean.length <= 60) return clean;
  return clean.slice(0, 57) + '...';
}

async function replayExistingReply(
  conv: Conversation,
  userMessage: Message,
  clientRequestId: string,
  req: NextRequest
): Promise<Response | null> {
  const assistantRequestId = `${clientRequestId}:assistant`;
  const existingReply = getMessageByClientRequestId(assistantRequestId);
  if (!existingReply) return null;

  const activeRun = runManager.getRun(conv.id);
  if (
    activeRun &&
    activeRun.assistantMessageId === existingReply.id &&
    activeRun.status === 'running'
  ) {
    const { response, writeEvent, close } = createSseStream();
    (async () => {
      const unsubscribe = await replayRun(activeRun, writeEvent, req.signal);
      req.signal.addEventListener('abort', () => {
        unsubscribe();
        close();
      });
    })();
    return response;
  }

  if (existingReply.status !== 'complete') {
    return null;
  }

  const { response, writeEvent } = createSseStream();
  await writeEvent({
    type: 'start',
    conversationId: conv.id,
    userMessageId: userMessage.id,
  });
  await writeEvent({
    type: 'complete',
    assistantMessageId: existingReply.id,
    citations: getMessageCitations(existingReply.id),
    sources: getMessageSources(existingReply.id),
    createdAt: existingReply.created_at,
    timezoneUsed: conv.timezone || 'UTC',
    thinking: null,
    text: existingReply.content,
  });
  return response;
}

export async function POST(req: NextRequest) {
  try {
    const valStart = Date.now();
    const json = await req.json().catch(() => null);
    const validation = validateChatRequest(json);
    const valDurationMs = Date.now() - valStart;

    if (!validation.success) {
      return NextResponse.json(
        { error: validation.error, code: 'INVALID_REQUEST' },
        { status: 400 }
      );
    }

    const { message, timezone, clientRequestId, providerConfig } = validation.data;
    const requestedConversationId = validation.data.conversationId;
    const correlationId = req.headers.get('x-correlation-id') || clientRequestId;

    const tracer = new ExecutionTracer({
      requestId: clientRequestId,
      correlationId,
      conversationId: requestedConversationId || 'pending',
      provider: providerConfig?.provider || 'openrouter',
      model: providerConfig?.model || 'openrouter/free',
    });
    tracer.recordSpan('request.validation', valDurationMs, {
      timezone,
      messageLength: message.length,
    });

    const idemSpan = tracer.startSpan('idempotency.check');

    let conv: Conversation;
    let userMessage: Message;
    let retryAssistantId: string | undefined;

    const existingUser = getMessageByClientRequestId(clientRequestId);
    if (existingUser) {
      if (requestedConversationId && requestedConversationId !== existingUser.conversation_id) {
        idemSpan.end('ERROR', { conflict: 'conversation_mismatch' });
        return NextResponse.json(
          {
            error: 'This clientRequestId belongs to a different conversation.',
            code: 'REQUEST_ID_CONFLICT',
          },
          { status: 409 }
        );
      }

      if (existingUser.content !== message) {
        idemSpan.end('ERROR', { conflict: 'content_mismatch' });
        return NextResponse.json(
          {
            error: 'This clientRequestId was already used with different message content.',
            code: 'REQUEST_ID_CONFLICT',
          },
          { status: 409 }
        );
      }

      const existingConversation = getConversation(existingUser.conversation_id);
      if (!existingConversation) {
        idemSpan.end('ERROR', { conflict: 'conversation_not_found' });
        return NextResponse.json(
          { error: 'Conversation not found for existing request', code: 'CONVERSATION_NOT_FOUND' },
          { status: 404 }
        );
      }

      conv = existingConversation;
      userMessage = existingUser;
      touchConversation(conv.id, { timezone });

      const replayed = await replayExistingReply(conv, userMessage, clientRequestId, req);
      if (replayed) {
        idemSpan.end('OK', { replayed: true });
        return replayed;
      }

      const retryReply = getMessageByClientRequestId(`${clientRequestId}:assistant`);
      if (retryReply && retryReply.status !== 'complete') {
        retryAssistantId = retryReply.id;
      }

      const competingRun = runManager.getRun(conv.id);
      if (
        competingRun &&
        competingRun.status === 'running' &&
        (competingRun.userMessageId !== userMessage.id ||
          (retryAssistantId && competingRun.assistantMessageId !== retryAssistantId))
      ) {
        idemSpan.end('ERROR', { conflict: 'conversation_busy' });
        return NextResponse.json(
          {
            error: 'Another response is already being generated for this conversation.',
            code: 'CONVERSATION_BUSY',
          },
          { status: 409 }
        );
      }
      idemSpan.end('OK', { retry: true, reusedAssistantRow: Boolean(retryAssistantId) });
    } else {
      const found = requestedConversationId ? getConversation(requestedConversationId) : null;
      if (requestedConversationId && !found) {
        idemSpan.end('ERROR', { conflict: 'conversation_not_found' });
        return NextResponse.json(
          { error: 'Conversation not found', code: 'CONVERSATION_NOT_FOUND' },
          { status: 404 }
        );
      }

      conv = found || createConversation({ title: generateTitle(message), timezone });
      if (found) touchConversation(conv.id, { timezone });

      const userMsgResult = insertMessage({
        conversation_id: conv.id,
        role: 'user',
        content: message,
        client_request_id: clientRequestId,
      });
      userMessage = userMsgResult.message;

      if (userMsgResult.isExisting) {
        const replayed = await replayExistingReply(conv, userMessage, clientRequestId, req);
        if (replayed) {
          idemSpan.end('OK', { replayed: true });
          return replayed;
        }
        const retryReply = getMessageByClientRequestId(`${clientRequestId}:assistant`);
        if (retryReply && retryReply.status !== 'complete') {
          retryAssistantId = retryReply.id;
        }
      }
      idemSpan.end('OK', { replayed: false, isNewConversation: !found });
    }

    tracer.setContext({
      conversationId: conv.id,
      userMessageId: userMessage.id,
    });

    // Load recent messages
    const recentMessages = getRecentMessages(conv.id, 10).filter(
      (m) => m.id !== userMessage.id
    );

    // Temporal resolution + hybrid history retrieval
    const retrievalSpan = tracer.startSpan('history.retrieval');
    const nowRef = new Date();
    const historyResult = retrieveRelevantHistory(
      message,
      timezone,
      conv.id,
      userMessage.id,
      nowRef
    );
    tracer.recordSpan('temporal.resolution', 0, {
      hasDate: historyResult.temporal.hasDate,
      resolvedDisplay: historyResult.temporal.resolvedDisplay || 'none',
      confidence: historyResult.temporal.confidence,
    });
    retrievalSpan.end('OK', {
      mode: historyResult.retrievalMode,
      excerptsCount: historyResult.excerpts.length,
      confidence: historyResult.confidence,
      tokensUsed: historyResult.totalTokensUsed,
    });
    tracer.setRetrieval({
      mode: historyResult.retrievalMode,
      temporalResolved: historyResult.temporal.resolvedDisplay,
      temporalConfidence: historyResult.temporal.confidence,
      confidence: historyResult.confidence,
      topicMatched: historyResult.topicMatched,
      excerptsCount: historyResult.excerpts.length,
      tokensUsed: historyResult.totalTokensUsed,
      tokenBudget: 1200,
      dayTruncated: Boolean(historyResult.dayTruncated),
      references: historyResult.excerpts.map((e) => ({
        messageId: e.messageId,
        conversationId: e.conversationId,
        role: e.role,
        createdAt: e.createdAt,
        matchReason: e.matchReason,
      })),
    });

    // Intent classification
    const intentSpan = tracer.startSpan('intent.classification');
    const { intent, requiresSearch } = classifyIntent(
      message,
      historyResult.temporal.hasDate
    );
    intentSpan.end('OK', { intent, requiresSearch });
    tracer.setContext({ intent, requiresSearch });

    // Prompt assembly
    const promptSpan = tracer.startSpan('prompt.assembly');
    const preparedInput = buildAgentInput({
      userMessage: message,
      userTimezone: timezone,
      referenceDate: nowRef,
      recentMessages,
      historicalExcerpts: historyResult.excerpts,
      temporal: historyResult.temporal,
      requiresSearch,
      confidence: historyResult.confidence,
      missingTopicExplanation: historyResult.missingTopicExplanation,
      dayTruncated: historyResult.dayTruncated,
      truncationNote: historyResult.truncationNote,
      intent,
    });
    promptSpan.end('OK', {
      recentMessagesCount: recentMessages.length,
      inputItemsCount: preparedInput.inputItems.length,
    });

    const assistantMessageId = retryAssistantId || randomUUID();
    tracer.setContext({ assistantMessageId });
    const { response, writeEvent, close } = createSseStream();

    runManager.startRun({
      conversationId: conv.id,
      userMessageId: userMessage.id,
      assistantMessageId,
      preparedInput,
      providerConfig,
      timezone,
      clientRequestId,
      reuseAssistantMessage: Boolean(retryAssistantId),
      tracer,
      initialSubscriber: (event) => {
        writeEvent(event);
      },
    });

    req.signal.addEventListener('abort', () => {
      close();
    });

    return response;
  } catch (err: any) {
    console.error('Fatal error in POST /api/chat:', err);
    return NextResponse.json(
      { error: 'An unexpected internal error occurred', code: 'INTERNAL_ERROR' },
      { status: 500 }
    );
  }
}
