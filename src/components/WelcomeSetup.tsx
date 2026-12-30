'use client';

import React, { useState, useEffect } from 'react';
import type { SupportedProvider, ClientProviderConfig } from '@/types/chat';
import type { ProviderServerStatus, DiscoveredModel } from './ProviderSettingsModal';
import {
  saveProviderKey,
  getProviderKey,
  type ProviderKeyStatus,
} from '@/lib/crypto/vault';
import { normalizeApiKey, validateProviderKeyFormat } from '@/lib/crypto/scrub';
import { OPENROUTER_FREE_ROUTER_ID } from '@/lib/agent/providers/list-models';

interface WelcomeSetupProps {
  serverStatus: ProviderServerStatus | null;
  vaultStatuses: Record<string, ProviderKeyStatus>;
  onComplete: (config: ClientProviderConfig) => void;
  onSkip: () => void;
  onOpenFullSettings: () => void;
}

interface QuickProviderMeta {
  id: SupportedProvider;
  label: string;
  badge?: string;
  keyUrl: string;
  keyLinkLabel: string;
  keyPlaceholder: string;
  defaultModel: string;
  modelHint: string;
  presets: DiscoveredModel[];
}

const QUICK_PROVIDERS: QuickProviderMeta[] = [
  {
    id: 'openrouter',
    label: 'OpenRouter',
    badge: 'Free',
    keyUrl: 'https://openrouter.ai/settings/keys',
    keyLinkLabel: 'Get free key',
    keyPlaceholder: 'sk-or-v1-...',
    defaultModel: OPENROUTER_FREE_ROUTER_ID,
    modelHint: 'Free Models Router ($0) auto-selects free models supporting tool calling.',
    presets: [
      {
        id: OPENROUTER_FREE_ROUTER_ID,
        name: 'Free Models Router (openrouter/free — $0 Auto)',
      },
      { id: 'anthropic/claude-sonnet-5.6', name: 'Anthropic: Claude Sonnet 5.6' },
      { id: 'google/gemini-4-carbon', name: 'Google: Gemini 4 Carbon' },
      { id: 'openai/gpt-6.2-sol', name: 'OpenAI: GPT-6.2 Sol' },
    ],
  },
  {
    id: 'openai',
    label: 'OpenAI',
    keyUrl: 'https://platform.openai.com/api-keys',
    keyLinkLabel: 'Get API key',
    keyPlaceholder: 'sk-proj-...',
    defaultModel: 'gpt-4o',
    modelHint: 'Standard OpenAI Chat Completions.',
    presets: [
      { id: 'gpt-4o', name: 'gpt-4o' },
      { id: 'gpt-6.3-astra', name: 'GPT-6.3 Astra' },
      { id: 'gpt-6.2-sol', name: 'GPT-6.2 Sol' },
    ],
  },
  {
    id: 'anthropic',
    label: 'Anthropic',
    keyUrl: 'https://console.anthropic.com/settings/keys',
    keyLinkLabel: 'Get API key',
    keyPlaceholder: 'sk-ant-...',
    defaultModel: 'claude-sonnet-4-6',
    modelHint: 'Direct Anthropic Messages API.',
    presets: [
      { id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6' },
      { id: 'claude-sonnet-5-6', name: 'Claude Sonnet 5.6' },
      { id: 'claude-opus-5-6', name: 'Claude Opus 5.6' },
    ],
  },
  {
    id: 'gemini',
    label: 'Gemini',
    keyUrl: 'https://aistudio.google.com/apikey',
    keyLinkLabel: 'Get free key',
    keyPlaceholder: 'AIzaSy...',
    defaultModel: 'gemini-4-hydrogen',
    modelHint: 'Google AI Studio free & paid tiers.',
    presets: [
      { id: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen (Fast)' },
      { id: 'gemini-4-carbon', name: 'Gemini 4 Carbon' },
      { id: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash' },
    ],
  },
  {
    id: 'groq',
    label: 'Groq',
    keyUrl: 'https://console.groq.com/keys',
    keyLinkLabel: 'Get free key',
    keyPlaceholder: 'gsk_...',
    defaultModel: 'llama-3.3-70b-versatile',
    modelHint: 'Fast inference with free tier limits.',
    presets: [
      { id: 'llama-3.3-70b-versatile', name: 'llama-3.3-70b-versatile' },
      { id: 'llama-3.1-8b-instant', name: 'llama-3.1-8b-instant' },
    ],
  },
];

export function WelcomeSetup({
  serverStatus,
  vaultStatuses,
  onComplete,
  onSkip,
  onOpenFullSettings,
}: WelcomeSetupProps) {
  const [provider, setProvider] = useState<SupportedProvider>('openrouter');
  const [apiKey, setApiKey] = useState('');
  const [showApiKey, setShowApiKey] = useState(false);
  const [model, setModel] = useState<string>(OPENROUTER_FREE_ROUTER_ID);
  const [customModel, setCustomModel] = useState(false);

  const [exaKey, setExaKey] = useState('');
  const [firecrawlKey, setFirecrawlKey] = useState('');
  const [showExaKey, setShowExaKey] = useState(false);
  const [showFirecrawlKey, setShowFirecrawlKey] = useState(false);

  const [error, setError] = useState<string | null>(null);
  const [isSaving, setIsSaving] = useState(false);

  const meta = QUICK_PROVIDERS.find((p) => p.id === provider) || QUICK_PROVIDERS[0];

  // Hydrate existing search keys if the user saved search keys earlier
  useEffect(() => {
    let active = true;
    Promise.all([getProviderKey('exa'), getProviderKey('firecrawl')])
      .then(([savedExa, savedFirecrawl]) => {
        if (!active) return;
        if (savedExa) setExaKey(savedExa);
        if (savedFirecrawl) setFirecrawlKey(savedFirecrawl);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);

  const handleSelectProvider = (next: SupportedProvider) => {
    const nextMeta = QUICK_PROVIDERS.find((p) => p.id === next) || QUICK_PROVIDERS[0];
    setProvider(next);
    setModel(nextMeta.defaultModel);
    setCustomModel(false);
    setError(null);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);

    const normalizedKey = normalizeApiKey(apiKey);
    const hasServerKey = Boolean(serverStatus?.providers?.[provider]);
    const hasVaultKey = Boolean(vaultStatuses[provider]?.isConfigured);

    if (!normalizedKey && !hasServerKey && !hasVaultKey) {
      setError(`Enter your ${meta.label} API key to continue, or click "Skip for now".`);
      return;
    }

    if (normalizedKey) {
      const check = validateProviderKeyFormat(provider, normalizedKey);
      if (!check.valid) {
        setError(check.reason);
        return;
      }
    }

    const chosenModel = model.trim() || meta.defaultModel;
    setIsSaving(true);

    try {
      if (normalizedKey) {
        await saveProviderKey(provider, normalizedKey);
      }

      const trimmedExa = normalizeApiKey(exaKey);
      const trimmedFirecrawl = normalizeApiKey(firecrawlKey);
      if (trimmedExa) {
        await saveProviderKey('exa', trimmedExa);
      }
      if (trimmedFirecrawl) {
        await saveProviderKey('firecrawl', trimmedFirecrawl);
      }

      try {
        localStorage.setItem('sift_active_provider', provider);
        localStorage.setItem(`sift_model_${provider}`, chosenModel);
      } catch {}

      const effectiveKey = normalizedKey || (await getProviderKey(provider)) || undefined;

      onComplete({
        provider,
        model: chosenModel,
        apiKey: effectiveKey,
        searchKeys: {
          exa: trimmedExa || undefined,
          firecrawl: trimmedFirecrawl || undefined,
        },
      });
    } catch (err) {
      console.error('Welcome setup save error:', err);
      setError('Could not save keys in browser storage. Check storage permissions and try again.');
    } finally {
      setIsSaving(false);
    }
  };

  const hasExaServer = Boolean(serverStatus?.searchProviders?.exa);
  const hasFirecrawlServer = Boolean(serverStatus?.searchProviders?.firecrawl);

  return (
    <div className="max-w-2xl mx-auto my-6 sm:my-10 bg-white border border-gray-200 rounded-xl shadow-xs overflow-hidden">
      {/* Header */}
      <div className="px-5 sm:px-6 pt-5 pb-4 border-b border-gray-100 bg-gray-50/60">
        <div className="flex items-center justify-between gap-2 mb-2">
          <span className="inline-flex items-center gap-1.5 px-2 py-0.5 bg-orange-100 text-orange-800 rounded text-[11px] font-mono font-semibold uppercase tracking-wider">
            <span className="w-1.5 h-1.5 rounded-full bg-orange-500" />
            Quick Setup
          </span>
          <span className="text-[11px] font-mono text-gray-500">
            AES-GCM-256 browser vault
          </span>
        </div>
        <h2 className="text-xl font-bold text-gray-950 tracking-tight">
          Welcome to Sift
        </h2>
        <p className="text-xs sm:text-sm text-gray-600 mt-1 leading-relaxed">
          Connect a model provider and optional web search to start researching. Keys are encrypted locally in your browser and never stored on the server.
        </p>
      </div>

      <form onSubmit={handleSubmit} className="p-5 sm:p-6 space-y-6">
        {/* Step 1: Model Provider */}
        <section className="space-y-3">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <span className="w-5 h-5 rounded-full bg-gray-900 text-white text-[11px] font-mono font-bold flex items-center justify-center shrink-0">
                1
              </span>
              <h3 className="text-sm font-bold text-gray-900">Model Provider</h3>
              <span className="text-[10px] font-mono uppercase px-1.5 py-0.5 rounded bg-orange-50 text-orange-700 border border-orange-200 font-semibold">
                Required
              </span>
            </div>
            <button
              type="button"
              onClick={onOpenFullSettings}
              className="text-xs text-gray-500 hover:text-gray-900 underline cursor-pointer"
            >
              All 10 providers
            </button>
          </div>

          {/* Provider Quick-Pick Pills */}
          <div className="flex flex-wrap gap-1.5">
            {QUICK_PROVIDERS.map((item) => {
              const selected = provider === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => handleSelectProvider(item.id)}
                  className={`px-3 py-1.5 rounded-md text-xs font-mono transition-colors cursor-pointer flex items-center gap-1.5 border ${
                    selected
                      ? 'bg-gray-900 text-white border-gray-900 font-semibold shadow-2xs'
                      : 'bg-white text-gray-700 border-gray-300 hover:border-orange-400 hover:bg-orange-50/40'
                  }`}
                >
                  <span>{item.label}</span>
                  {item.badge && (
                    <span
                      className={`text-[10px] px-1.5 py-0.2 rounded font-semibold ${
                        selected
                          ? 'bg-orange-500 text-white'
                          : 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                      }`}
                    >
                      {item.badge}
                    </span>
                  )}
                </button>
              );
            })}
          </div>

          {/* Provider API Key */}
          <div className="space-y-1.5">
            <div className="flex items-center justify-between text-xs">
              <label htmlFor="welcome-provider-key" className="font-mono font-semibold text-gray-700">
                {meta.label} API Key
              </label>
              <a
                href={meta.keyUrl}
                target="_blank"
                rel="noreferrer"
                className="text-blue-600 hover:text-blue-800 hover:underline font-medium"
              >
                {meta.keyLinkLabel} ↗
              </a>
            </div>
            <div className="flex items-center gap-2">
              <input
                id="welcome-provider-key"
                type={showApiKey ? 'text' : 'password'}
                name={`sift-welcome-key-${provider}`}
                autoComplete="new-password"
                data-lpignore="true"
                autoCorrect="off"
                spellCheck="false"
                value={apiKey}
                onChange={(e) => {
                  setApiKey(e.target.value);
                  if (error) setError(null);
                }}
                placeholder={meta.keyPlaceholder}
                className="flex-1 px-3 py-2 border border-gray-300 rounded-md font-mono text-xs sm:text-sm focus:border-orange-500 focus:outline-none bg-white"
              />
              <button
                type="button"
                onClick={() => setShowApiKey((v) => !v)}
                className="px-2.5 py-2 border border-gray-300 hover:bg-gray-50 rounded-md text-xs font-mono text-gray-600 cursor-pointer shrink-0"
              >
                {showApiKey ? 'Hide' : 'Show'}
              </button>
            </div>
          </div>

          {/* Model Selection */}
          <div className="space-y-1.5">
            <div className="flex items-center justify-between text-xs">
              <label htmlFor="welcome-model" className="font-mono font-semibold text-gray-700">
                Default Model
              </label>
              <button
                type="button"
                onClick={() => setCustomModel((v) => !v)}
                className="text-[11px] text-gray-500 hover:text-gray-900 underline cursor-pointer"
              >
                {customModel ? 'Use preset' : 'Custom model ID'}
              </button>
            </div>
            {customModel ? (
              <input
                id="welcome-model"
                type="text"
                value={model}
                onChange={(e) => setModel(e.target.value)}
                placeholder={meta.defaultModel}
                className="w-full px-3 py-2 border border-gray-300 rounded-md font-mono text-xs sm:text-sm focus:border-orange-500 focus:outline-none bg-white"
              />
            ) : (
              <select
                id="welcome-model"
                value={model}
                onChange={(e) => setModel(e.target.value)}
                className="w-full px-3 py-2 border border-gray-300 rounded-md font-mono text-xs sm:text-sm focus:border-orange-500 focus:outline-none bg-white cursor-pointer"
              >
                {meta.presets.map((preset) => (
                  <option key={preset.id} value={preset.id}>
                    {preset.name}
                  </option>
                ))}
              </select>
            )}
            <p className="text-[11px] text-gray-500">{meta.modelHint}</p>
          </div>
        </section>

        {/* Step 2: Live Web Search (Exa & Firecrawl) */}
        <section className="pt-5 border-t border-gray-200 space-y-3">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <span className="w-5 h-5 rounded-full bg-gray-200 text-gray-700 text-[11px] font-mono font-bold flex items-center justify-center shrink-0">
                2
              </span>
              <h3 className="text-sm font-bold text-gray-900">Live Web Search</h3>
              <span className="text-[10px] font-mono uppercase px-1.5 py-0.5 rounded bg-gray-100 text-gray-600 border border-gray-200">
                Optional · Recommended
              </span>
            </div>
          </div>

          <p className="text-xs text-gray-600 leading-relaxed">
            Sift works out of the box with keyless fallback search. Adding <strong>Exa</strong> (neural search) or <strong>Firecrawl</strong> (JS page scraper) dramatically improves live citations and pricing accuracy. Both offer free tiers with no credit card.
          </p>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            {/* Exa Input */}
            <div className="p-3 rounded-lg border border-gray-200 bg-gray-50/50 space-y-1.5">
              <div className="flex items-center justify-between text-xs">
                <label htmlFor="welcome-exa-key" className="font-mono font-semibold text-gray-800">
                  Exa AI
                </label>
                <a
                  href="https://dashboard.exa.ai/api-keys"
                  target="_blank"
                  rel="noreferrer"
                  className="text-[11px] text-blue-600 hover:underline"
                >
                  Free key ↗
                </a>
              </div>
              <div className="flex items-center gap-1.5">
                <input
                  id="welcome-exa-key"
                  type={showExaKey ? 'text' : 'password'}
                  name="sift-welcome-exa-key"
                  autoComplete="new-password"
                  data-lpignore="true"
                  spellCheck="false"
                  value={exaKey}
                  onChange={(e) => setExaKey(e.target.value)}
                  placeholder={hasExaServer ? 'Server key active' : 'exa-...'}
                  className="min-w-0 flex-1 px-2.5 py-1.5 border border-gray-300 rounded font-mono text-xs focus:border-orange-500 focus:outline-none bg-white"
                />
                <button
                  type="button"
                  onClick={() => setShowExaKey((v) => !v)}
                  className="px-2 py-1.5 border border-gray-300 hover:bg-white rounded text-[11px] font-mono text-gray-600 cursor-pointer shrink-0"
                >
                  {showExaKey ? 'Hide' : 'Show'}
                </button>
              </div>
              <div className="text-[11px] text-gray-500">Neural search · $10/mo free credit</div>
            </div>

            {/* Firecrawl Input */}
            <div className="p-3 rounded-lg border border-gray-200 bg-gray-50/50 space-y-1.5">
              <div className="flex items-center justify-between text-xs">
                <label
                  htmlFor="welcome-firecrawl-key"
                  className="font-mono font-semibold text-gray-800"
                >
                  Firecrawl
                </label>
                <a
                  href="https://www.firecrawl.dev/app/api-keys"
                  target="_blank"
                  rel="noreferrer"
                  className="text-[11px] text-blue-600 hover:underline"
                >
                  Free key ↗
                </a>
              </div>
              <div className="flex items-center gap-1.5">
                <input
                  id="welcome-firecrawl-key"
                  type={showFirecrawlKey ? 'text' : 'password'}
                  name="sift-welcome-firecrawl-key"
                  autoComplete="new-password"
                  data-lpignore="true"
                  spellCheck="false"
                  value={firecrawlKey}
                  onChange={(e) => setFirecrawlKey(e.target.value)}
                  placeholder={hasFirecrawlServer ? 'Server key active' : 'fc-...'}
                  className="min-w-0 flex-1 px-2.5 py-1.5 border border-gray-300 rounded font-mono text-xs focus:border-orange-500 focus:outline-none bg-white"
                />
                <button
                  type="button"
                  onClick={() => setShowFirecrawlKey((v) => !v)}
                  className="px-2 py-1.5 border border-gray-300 hover:bg-white rounded text-[11px] font-mono text-gray-600 cursor-pointer shrink-0"
                >
                  {showFirecrawlKey ? 'Hide' : 'Show'}
                </button>
              </div>
              <div className="text-[11px] text-gray-500">JS deep scraping · Free credits</div>
            </div>
          </div>
        </section>

        {/* Inline Validation Error */}
        {error && (
          <div className="p-3 bg-red-50 border border-red-200 rounded-md text-xs text-red-800 leading-relaxed">
            {error}
          </div>
        )}

        {/* Footer Actions */}
        <div className="pt-2 flex flex-col-reverse sm:flex-row items-stretch sm:items-center justify-between gap-2.5">
          <button
            type="button"
            onClick={onSkip}
            className="px-3 py-2 text-xs font-mono text-gray-500 hover:text-gray-900 cursor-pointer text-center sm:text-left"
          >
            Skip for now
          </button>

          <button
            type="submit"
            disabled={isSaving}
            className="px-5 py-2.5 bg-gray-950 hover:bg-orange-600 disabled:opacity-50 text-white font-mono text-xs font-semibold uppercase tracking-wider rounded-md cursor-pointer transition-colors shadow-xs"
          >
            {isSaving ? 'Encrypting & Saving...' : 'Save & Start Researching →'}
          </button>
        </div>
      </form>
    </div>
  );
}
