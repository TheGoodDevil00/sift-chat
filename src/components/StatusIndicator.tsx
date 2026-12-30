'use client';

import React from 'react';
import type { ChatPhase } from '@/types/chat';

interface StatusIndicatorProps {
  phase: ChatPhase | null;
  error?: string | null;
  /** False when the active provider has no key and is not a local endpoint. */
  configured?: boolean;
}

function summarizeHeaderError(error: string): string {
  const lower = error.toLowerCase();
  if (lower.includes('413') || lower.includes('too large') || lower.includes('tokens per minute') || lower.includes('token limit')) {
    return 'Input Limit Exceeded';
  }
  if (lower.includes('429') || lower.includes('rate limit')) {
    return 'Rate Limited';
  }
  if (lower.includes('401') || lower.includes('403') || lower.includes('authentication') || lower.includes('api key')) {
    return 'Auth Error';
  }
  if (lower.includes('402') || lower.includes('credit') || lower.includes('quota')) {
    return 'Quota Error';
  }
  if (lower.includes('timed out') || lower.includes('timeout')) {
    return 'Timed Out';
  }
  return 'Request Error';
}

export function StatusIndicator({ phase, error, configured = true }: StatusIndicatorProps) {
  if (error) {
    return (
      <div
        className="flex items-center gap-1.5 text-xs text-red-700 bg-red-50 border border-red-200 px-2.5 py-1 rounded whitespace-nowrap shrink-0 max-w-[180px]"
        title={error}
      >
        <span className="w-2 h-2 rounded-full bg-red-500 shrink-0" />
        <span className="font-semibold truncate">{summarizeHeaderError(error)}</span>
      </div>
    );
  }

  if (phase === 'retrieving_history') {
    return (
      <div className="flex items-center gap-2 text-xs text-blue-700 bg-blue-50 border border-blue-200 px-2.5 py-1 rounded whitespace-nowrap shrink-0">
        <span className="w-2 h-2 rounded-full bg-blue-500 animate-pulse shrink-0" />
        <span>Checking history...</span>
      </div>
    );
  }

  if (phase === 'searching_web') {
    return (
      <div className="flex items-center gap-2 text-xs text-orange-700 bg-orange-50 border border-orange-200 px-2.5 py-1 rounded whitespace-nowrap shrink-0">
        <span className="w-2 h-2 rounded-full bg-orange-500 animate-pulse shrink-0" />
        <span className="font-bold">Searching web...</span>
      </div>
    );
  }

  if (phase === 'thinking') {
    return (
      <div className="flex items-center gap-2 text-xs text-gray-700 bg-gray-100 border border-gray-300 px-2.5 py-1 rounded whitespace-nowrap shrink-0">
        <span className="w-2 h-2 rounded-full bg-gray-600 animate-pulse shrink-0" />
        <span className="font-semibold">Reasoning...</span>
      </div>
    );
  }

  if (phase === 'writing') {
    return (
      <div className="flex items-center gap-2 text-xs text-emerald-700 bg-emerald-50 border border-emerald-200 px-2.5 py-1 rounded whitespace-nowrap shrink-0">
        <span className="w-2 h-2 rounded-full bg-emerald-500 shrink-0" />
        <span>Synthesizing...</span>
      </div>
    );
  }

  if (!configured) {
    return (
      <div className="flex items-center gap-1.5 text-xs text-amber-700 whitespace-nowrap shrink-0">
        <span className="w-2 h-2 rounded-full bg-amber-400 shrink-0" />
        <span>No provider</span>
      </div>
    );
  }

  return (
    <div className="flex items-center gap-1.5 text-xs text-gray-500 whitespace-nowrap shrink-0">
      <span className="w-2 h-2 rounded-full bg-emerald-500 shrink-0" />
      <span>Ready</span>
    </div>
  );
}
