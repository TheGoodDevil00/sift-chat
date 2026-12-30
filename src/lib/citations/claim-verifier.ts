import { getCanonicalUrl } from './normalize';

export type SupportStatus = 'supported' | 'contradicted' | 'insufficient';
export type AggregateSupportState = 'SUPPORTED' | 'CONTRADICTED' | 'INSUFFICIENT';

export interface ClaimCitationEvidence {
  url: string;
  support_status: SupportStatus;
  evidence: string;
}

export interface VerifiedClaimRecord {
  claim: string;
  citations: ClaimCitationEvidence[];
  verification: {
    status: 'verified' | 'contradicted' | 'unverified';
    state: AggregateSupportState;
    confidence: number;
    flagged: boolean;
    reason: string;
  };
}

export interface ClaimVerificationSummary {
  verifierVersion: string;
  totalClaims: number;
  supportedCount: number;
  contradictedCount: number;
  insufficientCount: number;
  flaggedCount: number;
  evidenceSupportRate: number;
  overallState: AggregateSupportState;
  claims: VerifiedClaimRecord[];
  verifiedAt: string;
}

export interface SourceEvidenceRecord {
  url: string;
  canonicalUrl?: string;
  title?: string | null;
  evidenceText: string;
}

export const CLAIM_VERIFIER_VERSION = 'sift-claim-verifier-v1.0';

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'have', 'been', 'were',
  'will', 'your', 'into', 'about', 'more', 'than', 'also', 'only', 'their',
  'they', 'them', 'there', 'here', 'what', 'when', 'where', 'which', 'while',
  'does', 'did', 'not', 'are', 'was', 'has', 'had', 'can', 'may', 'its', 'per',
  'all', 'any', 'but', 'our', 'you', 'who', 'how', 'one', 'two', 'new', 'now',
]);

const NON_FACTUAL_PATTERNS = [
  /^sources consulted:?$/i,
  /^no live sources were returned/i,
  /^i couldn't find that discussion/i,
  /^i could not complete a live web verification/i,
  /^live web search did not return/i,
  /^if you meant a different/i,
  /^let me know if/i,
  /^please retry/i,
  /^here is (?:a|the) (?:summary|comparison|breakdown|shortlist)/i,
];

const NEGATION_RE =
  /\b(not available(?:\s+on\s+the\s+free\s+tier)?|no free tier|unavailable|does not support|doesn't support|not supported|deprecated|discontinued|removed|no longer|never|false|none)\b/i;

const POSITIVE_AVAILABILITY_RE =
  /(?<!\b(?:not|no|never)\s)(?:\b(?:available on the free tier|offers? a free tier|free tier available|includes? free|is supported|supports? explicit|still available|is free)\b)/i;

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/\[([^\]]+)\]\(https?:\/\/[^\s)]+\)/g, '$1')
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/[^a-z0-9$.%-]+/g, ' ')
    .split(/\s+/)
    .map((t) => t.replace(/^[-.]+|[-.]+$/g, ''))
    .filter((t) => t.length >= 2 && !STOP_WORDS.has(t));
}

function extractNumbersAndPrices(text: string): Array<{ raw: string; value: number; isCurrency: boolean }> {
  const results: Array<{ raw: string; value: number; isCurrency: boolean }> = [];
  const regex = /(\$)?(\d+(?:,\d{3})*(?:\.\d+)?)(\s*(?:k|m|million|billion|gb|mb|tb|%|x))?/gi;
  let m: RegExpExecArray | null;
  while ((m = regex.exec(text)) !== null) {
    const isCurrency = Boolean(m[1]);
    const rawNum = parseFloat(m[2].replace(/,/g, ''));
    if (Number.isNaN(rawNum)) continue;
    // Skip obvious years like 2024..2030 from pure price comparison unless currency
    if (!isCurrency && rawNum >= 2000 && rawNum <= 2035 && !m[3]) continue;
    let multiplier = 1;
    const unit = (m[3] || '').trim().toLowerCase();
    if (unit === 'k') multiplier = 1_000;
    else if (unit === 'm' || unit === 'million') multiplier = 1_000_000;
    else if (unit === 'billion') multiplier = 1_000_000_000;
    results.push({ raw: m[0].trim(), value: rawNum * multiplier, isCurrency });
  }
  return results;
}

function extractInlineUrls(text: string): string[] {
  const urls: string[] = [];
  const seen = new Set<string>();

  const mdRe = /\[[^\]]+\]\((https?:\/\/[^\s)]+)\)/g;
  let m: RegExpExecArray | null;
  while ((m = mdRe.exec(text)) !== null) {
    const c = getCanonicalUrl(m[1]);
    if (!seen.has(c)) {
      seen.add(c);
      urls.push(m[1]);
    }
  }

  const bareRe = /\bhttps?:\/\/[^\s<>"'{}|\\^`[\])]+/g;
  while ((m = bareRe.exec(text)) !== null) {
    const cleaned = m[0].replace(/[.,;:!?)\]'">]+$/, '');
    const c = getCanonicalUrl(cleaned);
    if (!seen.has(c)) {
      seen.add(c);
      urls.push(cleaned);
    }
  }

  return urls;
}

function cleanClaimText(raw: string): string {
  return raw
    .replace(/\[([^\]]+)\]\(https?:\/\/[^\s)]+\)/g, '$1')
    .replace(/\bhttps?:\/\/[^\s<>"'{}|\\^`[\])]+/g, '')
    .replace(/[*_`#>]+/g, '')
    .replace(/\s+/g, ' ')
    .replace(/\s+([.,;:])/g, '$1')
    .trim();
}

export interface ExtractedClaim {
  claim: string;
  citedUrls: string[];
}

/**
 * Extract atomic factual claims and their associated inline citation URLs
 * from markdown prose, lists, and comparison tables.
 */
export function extractFactualClaims(markdown: string): ExtractedClaim[] {
  if (!markdown || !markdown.trim()) return [];

  const claims: ExtractedClaim[] = [];
  const seen = new Set<string>();
  const lines = markdown.split(/\r?\n/);
  let inSourcesSection = false;
  let tableHeaders: string[] = [];

  const pushClaim = (rawText: string, urls: string[]) => {
    const cleaned = cleanClaimText(rawText);
    if (cleaned.length < 18) return;
    if (NON_FACTUAL_PATTERNS.some((re) => re.test(cleaned))) return;
    // Must contain at least 3 meaningful tokens or a price/number to qualify as a factual claim
    const tokens = tokenize(cleaned);
    if (tokens.length < 3) return;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    claims.push({ claim: cleaned, citedUrls: urls });
  };

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) {
      tableHeaders = [];
      continue;
    }

    if (/^#{1,6}\s+sources/i.test(line) || /^sources consulted:?$/i.test(line)) {
      inSourcesSection = true;
      continue;
    }
    if (inSourcesSection) continue;

    // Skip headings and horizontal rules
    if (/^#{1,6}\s/.test(line) || /^[-*_]{3,}$/.test(line)) continue;

    // Markdown table row
    if (line.startsWith('|') && line.endsWith('|')) {
      const cells = line
        .slice(1, -1)
        .split('|')
        .map((c) => c.trim());
      if (cells.every((c) => /^:?-+:?$/.test(c))) continue;
      if (tableHeaders.length === 0) {
        tableHeaders = cells.map((c) => cleanClaimText(c));
        continue;
      }

      const rowUrls = extractInlineUrls(line);
      const parts = cells
        .map((cell, idx) => {
          const val = cleanClaimText(cell);
          if (!val || val === '—' || val === '-') return '';
          const header = tableHeaders[idx];
          return header ? `${header}: ${val}` : val;
        })
        .filter(Boolean);
      if (parts.length >= 2) {
        pushClaim(parts.join('; '), rowUrls);
      }
      continue;
    }

    // Bullet / numbered list item
    const bulletMatch = line.match(/^(?:[-*+]|\d+\.)\s+(.+)$/);
    if (bulletMatch) {
      const body = bulletMatch[1];
      const urls = extractInlineUrls(body);
      pushClaim(body, urls);
      continue;
    }

    // Regular paragraph: split into sentences preserving markdown links
    const paragraphUrls = extractInlineUrls(line);
    const sentences = line
      .split(/(?<=[.!?])\s+(?=[A-Z0-9"'\[\*])/)
      .map((s) => s.trim())
      .filter(Boolean);

    for (const sentence of sentences) {
      const sentenceUrls = extractInlineUrls(sentence);
      pushClaim(sentence, sentenceUrls.length > 0 ? sentenceUrls : paragraphUrls);
    }
  }

  return claims.slice(0, 20);
}

/**
 * Select the most relevant evidence passage window from a source's text for a claim.
 */
function selectBestEvidencePassage(claim: string, sourceText: string): string {
  const cleanSource = sourceText.replace(/\s+/g, ' ').trim();
  if (!cleanSource) return '';
  if (cleanSource.length <= 320) return cleanSource;

  const claimTokens = new Set(tokenize(claim));
  const sentences = cleanSource
    .split(/(?<=[.!?])\s+|\n+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 10);

  if (sentences.length === 0) return cleanSource.slice(0, 320);

  let bestIdx = 0;
  let bestScore = -1;

  for (let i = 0; i < sentences.length; i++) {
    const windowText = [sentences[i], sentences[i + 1] || ''].join(' ').trim();
    const sTokens = tokenize(windowText);
    let overlap = 0;
    for (const t of sTokens) {
      if (claimTokens.has(t)) overlap += 1;
    }
    if (overlap > bestScore) {
      bestScore = overlap;
      bestIdx = i;
    }
  }

  const passage = [sentences[bestIdx], sentences[bestIdx + 1] || '']
    .join(' ')
    .trim()
    .slice(0, 360);
  return passage;
}

/**
 * Deterministically evaluate whether a passage supports, contradicts, or fails
 * to establish a factual claim.
 */
export function evaluateClaimAgainstPassage(
  claim: string,
  passage: string
): { status: SupportStatus; confidence: number; reason: string } {
  if (!passage || passage.trim().length < 10) {
    return {
      status: 'insufficient',
      confidence: 0.25,
      reason: 'No substantive evidence passage was captured for this source.',
    };
  }

  const claimTokens = Array.from(new Set(tokenize(claim)));
  const passageTokenSet = new Set(tokenize(passage));
  const matchedTokens = claimTokens.filter((t) => passageTokenSet.has(t));
  const lexicalRecall = claimTokens.length > 0 ? matchedTokens.length / claimTokens.length : 0;

  // 1. Polarity contradiction check (e.g., claim asserts free tier exists, passage says "not available on the free tier")
  const claimNeg = NEGATION_RE.test(claim);
  const claimPos = POSITIVE_AVAILABILITY_RE.test(claim);
  const passageNeg = NEGATION_RE.test(passage);
  const passagePos = POSITIVE_AVAILABILITY_RE.test(passage);

  if (lexicalRecall >= 0.25) {
    if ((claimPos && passageNeg && !passagePos) || (claimNeg && passagePos && !passageNeg)) {
      return {
        status: 'contradicted',
        confidence: 0.86,
        reason: 'Source passage states the opposite availability/support polarity from the claim.',
      };
    }
  }

  // 2. Currency / numeric consistency & contradiction check
  const claimNums = extractNumbersAndPrices(claim);
  const passageNums = extractNumbersAndPrices(passage);
  const claimCurrencies = claimNums.filter((n) => n.isCurrency);
  const passageCurrencies = passageNums.filter((n) => n.isCurrency);

  if (claimCurrencies.length > 0 && passageCurrencies.length > 0 && lexicalRecall >= 0.2) {
    const matchedCurrency = claimCurrencies.filter((cn) =>
      passageCurrencies.some((pn) => Math.abs(pn.value - cn.value) <= Math.max(0.01, cn.value * 0.01))
    );
    if (matchedCurrency.length === 0) {
      return {
        status: 'contradicted',
        confidence: 0.89,
        reason: `Numeric/price mismatch: claim cites ${claimCurrencies.map((c) => c.raw).join(', ')} while source cites ${passageCurrencies.slice(0, 3).map((p) => p.raw).join(', ')}.`,
      };
    }
    if (matchedCurrency.length === claimCurrencies.length) {
      const conf = Math.min(0.96, 0.72 + lexicalRecall * 0.25);
      return {
        status: 'supported',
        confidence: Number(conf.toFixed(2)),
        reason: 'Claim prices/figures and key terms are directly supported by the retrieved passage.',
      };
    }
  }

  if (claimNums.length > 0 && passageNums.length > 0 && lexicalRecall >= 0.3) {
    const matchedNums = claimNums.filter((cn) =>
      passageNums.some((pn) => Math.abs(pn.value - cn.value) <= Math.max(0.01, cn.value * 0.02))
    );
    if (matchedNums.length === 0 && claimNums.some((n) => n.isCurrency)) {
      return {
        status: 'contradicted',
        confidence: 0.84,
        reason: 'Claim figures conflict with the figures reported in the source passage.',
      };
    }
    if (matchedNums.length > 0 && lexicalRecall >= 0.35) {
      const conf = Math.min(0.95, 0.68 + lexicalRecall * 0.27);
      return {
        status: 'supported',
        confidence: Number(conf.toFixed(2)),
        reason: 'Key entities and quantitative values align with the cited passage.',
      };
    }
  }

  // 3. General lexical entailment
  if (lexicalRecall >= 0.5 && matchedTokens.length >= 3) {
    // If claim introduces a price/currency that does NOT appear in passage at all, mark insufficient
    if (claimCurrencies.length > 0 && passageCurrencies.length === 0) {
      return {
        status: 'insufficient',
        confidence: 0.55,
        reason: 'Passage discusses the topic but does not establish the specific price cited in the claim.',
      };
    }
    const conf = Math.min(0.93, 0.62 + lexicalRecall * 0.32);
    return {
      status: 'supported',
      confidence: Number(conf.toFixed(2)),
      reason: 'Retrieved evidence passage directly corroborates the claim terms.',
    };
  }

  return {
    status: 'insufficient',
    confidence: Number(Math.max(0.25, 0.55 - lexicalRecall * 0.3).toFixed(2)),
    reason: 'Available passage does not contain sufficient evidence to establish the claim.',
  };
}

/**
 * Verify all factual claims in an assistant response against retrieved source passages.
 * Runs independently outside the normal generation path.
 */
export function verifyResponseClaims(
  responseText: string,
  sources: SourceEvidenceRecord[]
): ClaimVerificationSummary {
  const verifiedAt = new Date().toISOString();
  const extracted = extractFactualClaims(responseText);

  const sourceByCanonical = new Map<string, SourceEvidenceRecord>();
  for (const src of sources) {
    if (!src.url) continue;
    const canonical = src.canonicalUrl || getCanonicalUrl(src.url);
    sourceByCanonical.set(canonical, src);
  }

  const verifiedClaims: VerifiedClaimRecord[] = [];

  for (const item of extracted) {
    const citationRecords: ClaimCitationEvidence[] = [];

    // Resolve candidate sources: explicit inline citations first; if none, match against consulted sources
    const candidateUrls =
      item.citedUrls.length > 0
        ? item.citedUrls
        : sources.slice(0, 3).map((s) => s.url);

    let bestSupport: SupportStatus = 'insufficient';
    let bestConfidence = 0.3;
    let bestReason =
      item.citedUrls.length === 0
        ? 'Claim has no inline citation.'
        : 'Cited URL was not found in retrieved evidence.';

    for (const url of candidateUrls) {
      const canonical = getCanonicalUrl(url);
      const src = sourceByCanonical.get(canonical);
      if (!src) {
        citationRecords.push({
          url,
          support_status: 'insufficient',
          evidence: 'URL was not retrieved during this turn (ungrounded citation).',
        });
        continue;
      }

      const passage = selectBestEvidencePassage(item.claim, src.evidenceText);
      const evalRes = evaluateClaimAgainstPassage(item.claim, passage);

      citationRecords.push({
        url: src.url,
        support_status: evalRes.status,
        evidence: passage || 'No passage text recorded.',
      });

      // Precedence: CONTRADICTED overrides SUPPORTED; SUPPORTED overrides INSUFFICIENT
      if (evalRes.status === 'contradicted') {
        bestSupport = 'contradicted';
        bestConfidence = Math.max(bestConfidence, evalRes.confidence);
        bestReason = evalRes.reason;
      } else if (evalRes.status === 'supported' && bestSupport !== 'contradicted') {
        bestSupport = 'supported';
        bestConfidence = Math.max(bestConfidence, evalRes.confidence);
        bestReason = evalRes.reason;
      } else if (bestSupport === 'insufficient' && citationRecords.length === 1) {
        bestConfidence = evalRes.confidence;
        bestReason = evalRes.reason;
      }
    }

    const state: AggregateSupportState =
      bestSupport === 'supported'
        ? 'SUPPORTED'
        : bestSupport === 'contradicted'
        ? 'CONTRADICTED'
        : 'INSUFFICIENT';

    verifiedClaims.push({
      claim: item.claim,
      citations: citationRecords,
      verification: {
        status:
          state === 'SUPPORTED'
            ? 'verified'
            : state === 'CONTRADICTED'
            ? 'contradicted'
            : 'unverified',
        state,
        confidence: Number(bestConfidence.toFixed(2)),
        flagged: state !== 'SUPPORTED',
        reason: bestReason,
      },
    });
  }

  const supportedCount = verifiedClaims.filter((c) => c.verification.state === 'SUPPORTED').length;
  const contradictedCount = verifiedClaims.filter((c) => c.verification.state === 'CONTRADICTED').length;
  const insufficientCount = verifiedClaims.filter((c) => c.verification.state === 'INSUFFICIENT').length;
  const totalClaims = verifiedClaims.length;
  const flaggedCount = contradictedCount + insufficientCount;
  const evidenceSupportRate =
    totalClaims > 0 ? Number((supportedCount / totalClaims).toFixed(3)) : 1;

  const overallState: AggregateSupportState =
    contradictedCount > 0
      ? 'CONTRADICTED'
      : totalClaims > 0 && supportedCount === totalClaims
      ? 'SUPPORTED'
      : totalClaims === 0
      ? 'SUPPORTED'
      : 'INSUFFICIENT';

  return {
    verifierVersion: CLAIM_VERIFIER_VERSION,
    totalClaims,
    supportedCount,
    contradictedCount,
    insufficientCount,
    flaggedCount,
    evidenceSupportRate,
    overallState,
    claims: verifiedClaims,
    verifiedAt,
  };
}
