import { useState, useCallback, useRef, useEffect } from 'react';
import type {
  ChatPhase,
  ChatEvent,
  MessageWithMeta,
  ClientProviderConfig,
} from '@/types/chat';
import { getProviderKey } from '@/lib/crypto/vault';
import { normalizeApiKey } from '@/lib/crypto/scrub';

export interface UseChatStreamOptions {
  activeConversationId: string | null;
  setActiveConversationId: (id: string | null) => void;
  setMessages: React.Dispatch<React.SetStateAction<MessageWithMeta[]>>;
  fetchConversations: () => Promise<void>;
  timezone: string;
}

/**
 * Shared SSE line reader used by both live POST /api/chat and reconnect /api/chat/stream.
 */
async function readSseEvents(
  body: ReadableStream<Uint8Array>,
  onEvent: (event: ChatEvent) => void
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;

    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split('\n');
    buffer = lines.pop() || '';

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || !trimmed.startsWith('data: ')) continue;
      try {
        onEvent(JSON.parse(trimmed.slice(6)) as ChatEvent);
      } catch (pErr) {
        console.warn('Failed to parse SSE line:', trimmed, pErr);
      }
    }
  }
}

export function useChatStream({
  activeConversationId,
  setActiveConversationId,
  setMessages,
  fetchConversations,
  timezone,
}: UseChatStreamOptions) {
  const [streamingMessage, setStreamingMessage] = useState<{
    content: string;
    thinking?: string;
    phase: ChatPhase | null;
  } | null>(null);
  const [activePhase, setActivePhase] = useState<ChatPhase | null>(null);
  const [isInternalGenerating, setIsInternalGenerating] = useState(false);
  const [streamError, setStreamError] = useState<string | null>(null);
  const [lastFailedPrompt, setLastFailedPrompt] = useState<string | null>(null);
  const [lastFailedRequestId, setLastFailedRequestId] = useState<string | null>(null);

  const [activeRuns, setActiveRuns] = useState<
    Record<string, { phase: ChatPhase | null; status?: string }>
  >({});

  const activeStreamsRef = useRef<Map<string, AbortController>>(new Map());
  const activeConversationIdRef = useRef<string | null>(null);
  const activePhaseRef = useRef<ChatPhase | null>(null);

  const isGenerating = Boolean(
    activeConversationId
      ? activeRuns[activeConversationId]?.status === 'running'
      : isInternalGenerating
  );

  useEffect(() => {
    activeConversationIdRef.current = activeConversationId;
  }, [activeConversationId]);

  useEffect(() => {
    activePhaseRef.current = activePhase;
  }, [activePhase]);

  const pollActiveRuns = useCallback(async () => {
    if (typeof document !== 'undefined' && document.hidden) return;
    try {
      const res = await fetch('/api/runs');
      if (!res.ok) return;
      const data = await res.json();
      const serverRuns = data.activeRuns || {};
      setActiveRuns((prev) => {
        const merged: Record<string, { phase: ChatPhase | null; status?: string }> = {};
        for (const [id, r] of Object.entries(serverRuns) as [string, any][]) {
          merged[id] = { phase: r.phase, status: r.status };
        }
        for (const [id] of activeStreamsRef.current.entries()) {
          if (!merged[id]) {
            merged[id] = prev[id] || { phase: 'writing', status: 'running' };
          }
        }
        return merged;
      });
    } catch {
      // Transient polling failure is non-fatal
    }
  }, []);

  // Adaptive polling: quiet (15s) when idle, 10s while this tab already holds a live SSE stream
  const hasActiveRun = Object.keys(activeRuns).length > 0 || isInternalGenerating;
  useEffect(() => {
    pollActiveRuns();
    const intervalMs = hasActiveRun ? 10000 : 15000;
    const interval = setInterval(pollActiveRuns, intervalMs);
    return () => clearInterval(interval);
  }, [pollActiveRuns, hasActiveRun]);

  const clearRunState = useCallback((convId: string | null) => {
    if (!convId) return;
    activeStreamsRef.current.delete(convId);
    setActiveRuns((prev) => {
      if (!(convId in prev)) return prev;
      const next = { ...prev };
      delete next[convId];
      return next;
    });
  }, []);

  const connectToThreadStream = useCallback(
    async (convId: string, initialAccumulated = '', initialPrompt?: string) => {
      if (activeStreamsRef.current.has(convId)) return;

      const controller = new AbortController();
      activeStreamsRef.current.set(convId, controller);

      setActiveRuns((prev) => ({
        ...prev,
        [convId]: { phase: 'retrieving_history', status: 'running' },
      }));

      try {
        const res = await fetch(`/api/chat/stream?conversationId=${convId}`, {
          signal: controller.signal,
        });

        if (!res.ok || !res.body) {
          clearRunState(convId);
          return;
        }

        let accumulatedContent = initialAccumulated;
        let accumulatedThinking = '';

        await readSseEvents(res.body, (event) => {
          if (event.type === 'start') {
            accumulatedContent = '';
            accumulatedThinking = '';
            if (activeConversationIdRef.current === convId) {
              setActivePhase('retrieving_history');
              setStreamingMessage({ content: '', phase: 'retrieving_history' });
            }
          } else if (event.type === 'status') {
            setActiveRuns((prev) => ({
              ...prev,
              [convId]: { phase: event.phase, status: 'running' },
            }));
            if (activeConversationIdRef.current === convId) {
              setActivePhase(event.phase);
              setStreamingMessage((prev) =>
                prev
                  ? { ...prev, phase: event.phase }
                  : {
                      content: accumulatedContent,
                      thinking: accumulatedThinking,
                      phase: event.phase,
                    }
              );
            }
          } else if (event.type === 'thinking') {
            accumulatedThinking += event.text;
            if (activeConversationIdRef.current === convId) {
              setActivePhase('thinking');
              setStreamingMessage({
                content: accumulatedContent,
                thinking: accumulatedThinking,
                phase: 'thinking',
              });
            }
          } else if (event.type === 'delta') {
            accumulatedContent += event.text;
            if (activeConversationIdRef.current === convId) {
              setStreamingMessage({
                content: accumulatedContent,
                thinking: accumulatedThinking,
                phase: activePhaseRef.current || 'writing',
              });
            }
          } else if (event.type === 'complete') {
            clearRunState(convId);
            if (activeConversationIdRef.current === convId) {
              const finalAssistantMsg: MessageWithMeta = {
                id: event.assistantMessageId,
                conversation_id: convId,
                role: 'assistant',
                content: event.text || accumulatedContent,
                thinking: event.thinking || accumulatedThinking || null,
                created_at: event.createdAt,
                status: 'complete',
                citations: event.citations || [],
                sources: event.sources || [],
              };
              setMessages((prev) => [...prev, finalAssistantMsg]);
              setStreamingMessage(null);
              setActivePhase(null);
              setIsInternalGenerating(false);
              setLastFailedRequestId(null);
            }
            fetchConversations();
          } else if (event.type === 'error') {
            clearRunState(convId);
            if (activeConversationIdRef.current === convId) {
              setStreamError(event.message);
              if (initialPrompt) setLastFailedPrompt(initialPrompt);
              setStreamingMessage(null);
              setActivePhase(null);
              setIsInternalGenerating(false);
            }
          }
        });
      } catch (err: any) {
        if (err.name !== 'AbortError') {
          console.error('Stream connection error for thread:', convId, err);
        }
      } finally {
        clearRunState(convId);
        if (activeConversationIdRef.current === convId) {
          setIsInternalGenerating(false);
        }
      }
    },
    [clearRunState, fetchConversations, setMessages]
  );

  const handleSendMessage = useCallback(
    async (prompt: string, providerConfig: ClientProviderConfig, retryRequestId?: string) => {
      const isThreadGenerating = activeConversationId
        ? Boolean(
            activeStreamsRef.current.has(activeConversationId) ||
              activeRuns[activeConversationId]?.status === 'running'
          )
        : isInternalGenerating;
      if (isThreadGenerating) return;

      setStreamError(null);
      setLastFailedPrompt(null);
      setLastFailedRequestId(null);
      setIsInternalGenerating(true);
      setActivePhase('retrieving_history');

      const userMsg: MessageWithMeta = {
        id: `user-${Date.now()}`,
        conversation_id: activeConversationId || 'pending',
        role: 'user',
        content: prompt,
        created_at: new Date().toISOString(),
        status: 'complete',
        citations: [],
        sources: [],
      };

      setMessages((prev) => [...prev, userMsg]);
      setStreamingMessage({ content: '', phase: 'retrieving_history' });
      if (activeConversationId) {
        setActiveRuns((prev) => ({
          ...prev,
          [activeConversationId]: { phase: 'retrieving_history', status: 'running' },
        }));
      }

      const clientRequestId =
        retryRequestId || `req-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;

      let effectiveConfig = providerConfig;
      const [vaultKey, exaKey, firecrawlKey, tavilyKey, braveKey] = await Promise.all([
        getProviderKey(effectiveConfig.provider),
        getProviderKey('exa'),
        getProviderKey('firecrawl'),
        getProviderKey('tavily'),
        getProviderKey('brave'),
      ]);
      const decryptedKey = normalizeApiKey(vaultKey || effectiveConfig.apiKey);

      effectiveConfig = {
        ...effectiveConfig,
        apiKey: decryptedKey || undefined,
        searchKeys: {
          exa: exaKey || effectiveConfig.searchKeys?.exa || undefined,
          firecrawl: firecrawlKey || effectiveConfig.searchKeys?.firecrawl || undefined,
          tavily: tavilyKey || effectiveConfig.searchKeys?.tavily || undefined,
          brave: braveKey || effectiveConfig.searchKeys?.brave || undefined,
        },
      };

      try {
        const response = await fetch('/api/chat', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-correlation-id': clientRequestId,
          },
          body: JSON.stringify({
            conversationId: activeConversationId,
            message: prompt,
            timezone,
            clientRequestId,
            providerConfig: effectiveConfig,
          }),
        });

        if (!response.ok) {
          const errJson = await response.json().catch(() => ({}));
          throw new Error(errJson.error || `Server responded with ${response.status}`);
        }
        if (!response.body) {
          throw new Error('Readable stream not supported by browser.');
        }

        let accumulatedContent = '';
        let accumulatedThinking = '';
        let currentConvId = activeConversationId;

        await readSseEvents(response.body, (event) => {
          if (event.type === 'start') {
            currentConvId = event.conversationId;
            localStorage.setItem('sift_active_conversation_id', event.conversationId);
            setActiveConversationId(event.conversationId);
            setActiveRuns((prev) => ({
              ...prev,
              [event.conversationId]: { phase: 'retrieving_history', status: 'running' },
            }));
          } else if (event.type === 'status') {
            if (currentConvId) {
              setActiveRuns((prev) => ({
                ...prev,
                [currentConvId!]: { phase: event.phase, status: 'running' },
              }));
            }
            if (activeConversationIdRef.current === currentConvId) {
              setActivePhase(event.phase);
              setStreamingMessage((prev) =>
                prev ? { ...prev, phase: event.phase } : null
              );
            }
          } else if (event.type === 'thinking') {
            accumulatedThinking += event.text;
            if (activeConversationIdRef.current === currentConvId) {
              setActivePhase('thinking');
              setStreamingMessage({
                content: accumulatedContent,
                thinking: accumulatedThinking,
                phase: 'thinking',
              });
            }
          } else if (event.type === 'delta') {
            accumulatedContent += event.text;
            if (activeConversationIdRef.current === currentConvId) {
              setStreamingMessage({
                content: accumulatedContent,
                thinking: accumulatedThinking,
                phase: activePhaseRef.current || 'writing',
              });
            }
          } else if (event.type === 'complete') {
            clearRunState(currentConvId);
            if (activeConversationIdRef.current === currentConvId) {
              const finalAssistantMsg: MessageWithMeta = {
                id: event.assistantMessageId,
                conversation_id: currentConvId || '',
                role: 'assistant',
                content: event.text || accumulatedContent,
                thinking: event.thinking || accumulatedThinking || null,
                created_at: event.createdAt,
                status: 'complete',
                citations: event.citations || [],
                sources: event.sources || [],
              };
              setMessages((prev) => [...prev, finalAssistantMsg]);
              setStreamingMessage(null);
              setActivePhase(null);
              setIsInternalGenerating(false);
              setLastFailedRequestId(null);
            }
            fetchConversations();
          } else if (event.type === 'error') {
            clearRunState(currentConvId);
            if (activeConversationIdRef.current === currentConvId) {
              setStreamError(event.message);
              setLastFailedPrompt(prompt);
              setLastFailedRequestId(clientRequestId);
              setStreamingMessage(null);
              setActivePhase(null);
              setIsInternalGenerating(false);
            }
          }
        });
      } catch (err: any) {
        console.error('Error during chat request:', err);
        setStreamError(err?.message || 'Failed to complete research response.');
        setLastFailedPrompt(prompt);
        setLastFailedRequestId(clientRequestId);
        setStreamingMessage(null);
        setActivePhase(null);
        setIsInternalGenerating(false);
        clearRunState(activeConversationId);
      }
    },
    [
      activeConversationId,
      activeRuns,
      clearRunState,
      isInternalGenerating,
      timezone,
      setActiveConversationId,
      setMessages,
      fetchConversations,
    ]
  );

  const handleStopGenerating = useCallback(async () => {
    if (!activeConversationId) return;

    try {
      await fetch('/api/chat/cancel', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ conversationId: activeConversationId }),
      });
    } catch {
      // Non-fatal
    }

    if (activeStreamsRef.current.has(activeConversationId)) {
      activeStreamsRef.current.get(activeConversationId)?.abort();
    }
    clearRunState(activeConversationId);

    setIsInternalGenerating(false);
    setActivePhase(null);
    setStreamingMessage(null);
  }, [activeConversationId, clearRunState]);

  const abortStream = useCallback((id: string) => {
    if (activeStreamsRef.current.has(id)) {
      activeStreamsRef.current.get(id)?.abort();
      activeStreamsRef.current.delete(id);
    }
  }, []);

  return {
    streamingMessage,
    setStreamingMessage,
    activePhase,
    setActivePhase,
    isGenerating,
    setIsGenerating: setIsInternalGenerating,
    streamError,
    setStreamError,
    lastFailedPrompt,
    setLastFailedPrompt,
    lastFailedRequestId,
    setLastFailedRequestId,
    activeRuns,
    setActiveRuns,
    activeStreamsRef,
    connectToThreadStream,
    handleSendMessage,
    handleStopGenerating,
    abortStream,
  };
}
