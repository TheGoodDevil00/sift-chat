'use client';

import React, { useMemo } from 'react';
import markdownit from 'markdown-it';
import type { Citation, Source } from '@/types/chat';
import { SourcesList } from './SourcesList';

const md = markdownit({
  html: false, // Security: never render raw HTML
  linkify: true,
  breaks: true,
});

// Configure markdown-it to open external links safely
const defaultRender =
  md.renderer.rules.link_open ||
  function (tokens, idx, options, _env, self) {
    return self.renderToken(tokens, idx, options);
  };

md.renderer.rules.link_open = function (tokens, idx, options, env, self) {
  tokens[idx].attrSet('target', '_blank');
  tokens[idx].attrSet('rel', 'noopener noreferrer');
  return defaultRender(tokens, idx, options, env, self);
};

// Wrap markdown tables in a responsive scroll container to prevent layout blowout
md.renderer.rules.table_open = function () {
  return '<div class="table-scroll-container"><table class="sift-table">';
};

md.renderer.rules.table_close = function () {
  return '</table></div>';
};

interface TextMessageProps {
  id?: string;
  role: 'user' | 'assistant';
  content: string;
  thinking?: string | null;
  createdAt?: string;
  citations?: Citation[];
  sources?: Source[];
  isStreaming?: boolean;
  onInspectExecution?: (messageId: string) => void;
}

export const TextMessage = React.memo(function TextMessage({
  id,
  role,
  content,
  createdAt,
  citations = [],
  sources = [],
  isStreaming,
  onInspectExecution,
}: TextMessageProps) {
  const isAssistant = role === 'assistant';

  const timeString = useMemo(() => {
    if (!createdAt) return '';
    try {
      return new Date(createdAt).toLocaleTimeString([], {
        hour: '2-digit',
        minute: '2-digit',
      });
    } catch {
      return '';
    }
  }, [createdAt]);

  const renderedHtml = useMemo(() => {
    if (content) return md.render(content);
    if (isStreaming) return md.render('...');
    return '';
  }, [content, isStreaming]);

  return (
    <div
      className={`border rounded-lg p-4 transition-colors max-w-full min-w-0 overflow-hidden ${
        isAssistant
          ? 'bg-neutral-50 border-gray-200'
          : 'bg-white border-gray-300 ml-4 md:ml-12'
      }`}
    >
      <div className="flex items-center justify-between text-xs text-gray-500 mb-2 border-b border-gray-100 pb-1 gap-2">
        <span className="font-bold uppercase tracking-wider text-xs">
          {isAssistant ? 'Sift Assistant' : 'You'}
        </span>
        <div className="flex items-center gap-2">
          {isAssistant && !isStreaming && id && onInspectExecution && (
            <button
              type="button"
              onClick={() => onInspectExecution(id)}
              className="px-2 py-0.5 text-[11px] font-mono border border-gray-200 hover:border-orange-400 hover:bg-orange-50 hover:text-orange-800 text-gray-600 rounded transition-colors cursor-pointer"
              title="Inspect execution timeline, retrieval, tool calls, and claim verification"
            >
              Inspect Execution
            </button>
          )}
          {timeString && <span>{timeString}</span>}
        </div>
      </div>

      {renderedHtml ? (
        <div
          className="prose max-w-none text-sm leading-relaxed min-w-0 overflow-hidden break-words"
          dangerouslySetInnerHTML={{ __html: renderedHtml }}
        />
      ) : isAssistant && !isStreaming ? (
        <p className="text-sm text-gray-500 italic">
          No response text was produced for this turn.
        </p>
      ) : null}

      {isStreaming && content ? (
        <span className="inline-block w-2 h-4 ml-1 bg-orange-500 animate-pulse align-middle" />
      ) : null}

      {/* Render Consulted Sources for Assistant messages */}
      {isAssistant && !isStreaming && (sources.length > 0 || citations.length > 0) && (
        <SourcesList sources={sources} citations={citations} />
      )}
    </div>
  );
});
