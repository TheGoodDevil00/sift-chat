'use client';

import React, { useEffect, useRef } from 'react';
import type { MessageWithMeta, ChatPhase } from '@/types/chat';
import { TextMessage } from './TextMessage';

interface MessageListProps {
  messages: MessageWithMeta[];
  streamingMessage?: {
    content: string;
    thinking?: string;
    phase: ChatPhase | null;
  } | null;
  onInspectExecution?: (messageId: string) => void;
}

export function MessageList({
  messages,
  streamingMessage,
  onInspectExecution,
}: MessageListProps) {
  const listRef = useRef<HTMLDivElement>(null);
  const bottomRef = useRef<HTMLDivElement>(null);
  const prevCountRef = useRef(0);

  useEffect(() => {
    const scrollParent = listRef.current?.closest('main');
    const isNewMessage = messages.length !== prevCountRef.current;
    prevCountRef.current = messages.length;

    if (scrollParent) {
      const distanceFromBottom =
        scrollParent.scrollHeight - scrollParent.scrollTop - scrollParent.clientHeight;
      // Do not yank the viewport back down if the user scrolled up to read earlier messages
      if (!isNewMessage && distanceFromBottom > 180) {
        return;
      }
      if (isNewMessage) {
        bottomRef.current?.scrollIntoView({ behavior: 'smooth' });
      } else {
        scrollParent.scrollTop = scrollParent.scrollHeight;
      }
      return;
    }

    bottomRef.current?.scrollIntoView({ behavior: isNewMessage ? 'smooth' : 'auto' });
  }, [
    messages.length,
    streamingMessage?.content,
    streamingMessage?.thinking,
    streamingMessage?.phase,
  ]);

  return (
    <div
      ref={listRef}
      id="message-list"
      className="flex flex-col gap-4 max-w-4xl mx-auto w-full min-w-0 px-2 md:px-0 py-4"
    >
      {messages.map((m) => (
        <TextMessage
          key={m.id}
          id={m.id}
          role={m.role}
          content={m.content}
          thinking={m.thinking}
          createdAt={m.created_at}
          citations={m.citations}
          sources={m.sources}
          onInspectExecution={onInspectExecution}
        />
      ))}

      {streamingMessage && (
        <TextMessage
          role="assistant"
          content={streamingMessage.content}
          thinking={streamingMessage.thinking}
          isStreaming={true}
        />
      )}

      <div ref={bottomRef} className="h-2" />
    </div>
  );
}
