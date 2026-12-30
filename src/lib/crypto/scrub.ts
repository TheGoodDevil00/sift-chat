/**
 * Utility to scrub and redact sensitive credentials and API keys from text,
 * error messages, stack traces, and logs.
 */

const SENSITIVE_PATTERNS = [
  // OpenAI keys: sk-..., sk-proj-...
  /\bsk-[a-zA-Z0-9_\-]{20,}\b/g,
  // Anthropic API keys: sk-ant-...
  /\bsk-ant-[a-zA-Z0-9_\-]{20,}\b/g,
  // Groq API keys: gsk_...
  /\bgsk_[a-zA-Z0-9_\-]{20,}\b/g,
  // Google Gemini API keys: AIzaSy...
  /\bAIzaSy[a-zA-Z0-9_\-]{33}\b/g,
  // Cohere / generic 40-char hex/alphanumeric tokens
  /\b[a-f0-9]{40}\b/gi,
  // Bearer tokens in headers
  /Bearer\s+[a-zA-Z0-9_\-\.]{16,}/gi,
  // Key query parameters: ?key=..., &apiKey=...
  /([?&](?:apiKey|api_key|key)=)[^&\s]+/gi,
];

/**
 * Scrubs any API key or bearer token from the input string, replacing
 * it with [REDACTED_API_KEY].
 */
export function scrubSensitiveStrings(input: string): string {
  if (!input || typeof input !== 'string') return input;
  let result = input;
  for (const pattern of SENSITIVE_PATTERNS) {
    result = result.replace(pattern, (match, p1) => {
      if (p1) {
        return `${p1}[REDACTED_API_KEY]`;
      }
      return '[REDACTED_API_KEY]';
    });
  }
  return result;
}

/**
 * Generates a safe masked fingerprint for display in the UI,
 * e.g., "gsk_••••••••••••3a9b" or "sk-p••••••••••••7c41".
 */
export function maskApiKey(key: string): string {
  const trimmed = key.trim();
  if (!trimmed) return '';
  if (trimmed.length <= 8) return '••••••••';
  const prefix = trimmed.slice(0, 4);
  const suffix = trimmed.slice(-4);
  return `${prefix}••••••••••••${suffix}`;
}

/**
 * Normalizes a pasted or env-supplied API key by stripping accidental
 * `export VAR=...`, `Authorization:`, `Bearer `, quotes/backticks,
 * invisible Unicode characters, and line breaks.
 * Prevents double-Bearer and malformed headers (e.g. OpenRouter 401
 * "Missing Authentication header").
 */
export function normalizeApiKey(raw: string | undefined | null): string {
  if (!raw || typeof raw !== 'string') return '';
  let key = raw
    // Remove invisible copy-paste artifacts (BOM, zero-width spaces, NBSP)
    .replace(/[\uFEFF\u200B-\u200D\u2060\u00A0]/g, '')
    .trim();

  // Strip optional `export ` and env assignments like `OPENROUTER_API_KEY=...` or `API_KEY=...`
  key = key.replace(/^export\s+/i, '').trim();
  key = key.replace(/^[A-Za-z_][A-Za-z0-9_]*\s*=\s*/, '').trim();

  // Strip surrounding quotes or markdown backticks
  const stripQuotes = (s: string) => {
    if (
      (s.startsWith('"') && s.endsWith('"')) ||
      (s.startsWith("'") && s.endsWith("'")) ||
      (s.startsWith('`') && s.endsWith('`'))
    ) {
      return s.slice(1, -1).trim();
    }
    return s;
  };
  key = stripQuotes(key);

  // Strip accidental HTTP header prefixes (`Authorization: Bearer ...`)
  key = key.replace(/^Authorization\s*:\s*/i, '').replace(/^(?:Bearer\s+)+/i, '').trim();
  key = stripQuotes(key);
  key = key.replace(/[\r\n]+/g, '').trim();
  return key;
}

const KNOWN_KEY_PREFIXES: Array<{ prefix: string; owner: string; provider?: string }> = [
  { prefix: 'sk-or-', owner: 'OpenRouter', provider: 'openrouter' },
  { prefix: 'gsk_', owner: 'Groq', provider: 'groq' },
  { prefix: 'sk-ant-', owner: 'Anthropic', provider: 'anthropic' },
  { prefix: 'sk-proj-', owner: 'OpenAI', provider: 'openai' },
  { prefix: 'AIza', owner: 'Google Gemini', provider: 'gemini' },
  { prefix: 'xai-', owner: 'xAI', provider: 'xai' },
  { prefix: 'fc-', owner: 'Firecrawl' },
  { prefix: 'tvly-', owner: 'Tavily' },
];

/**
 * Lightweight pre-flight format check for API keys. Never leaks the key value.
 * Catches invisible/non-ASCII chars, embedded whitespace, and cross-provider key
 * mismatches (which OpenRouter rejects with a cryptic "401 Missing Authentication header").
 */
export function validateProviderKeyFormat(
  provider: string,
  normalizedKey: string
): { valid: true } | { valid: false; reason: string } {
  if (!normalizedKey) {
    return { valid: false, reason: `No API key configured for ${provider.toUpperCase()}.` };
  }

  if (/\s/.test(normalizedKey)) {
    return {
      valid: false,
      reason: `Your saved ${provider.toUpperCase()} API key contains spaces or line breaks. Open Provider Settings, remove the key, and paste only the raw key token.`,
    };
  }

  if (/[^\x21-\x7E]/.test(normalizedKey)) {
    return {
      valid: false,
      reason: `Your saved ${provider.toUpperCase()} API key contains invalid non-ASCII characters (for example, masked bullets or hidden copy-paste characters). Open Provider Settings, remove the key, and paste your raw API key.`,
    };
  }

  const matched = KNOWN_KEY_PREFIXES.find((p) => normalizedKey.startsWith(p.prefix));
  if (matched && matched.provider !== provider) {
    return {
      valid: false,
      reason: `Your saved ${provider.toUpperCase()} key looks like a ${matched.owner} key (${matched.prefix}...), not a ${provider.toUpperCase()} key. Open Provider Settings -> ${provider.toUpperCase()}, click Remove Key, and paste the correct key.`,
    };
  }

  if (provider === 'openrouter' && !normalizedKey.startsWith('sk-or-')) {
    return {
      valid: false,
      reason:
        'Your saved OpenRouter key does not start with "sk-or-v1-". OpenRouter rejects non-"sk-or-..." keys with "401 Missing Authentication header". Open Provider Settings -> OpenRouter, click Remove Key, and paste your sk-or-v1-... key from openrouter.ai/keys.',
    };
  }

  return { valid: true };
}
