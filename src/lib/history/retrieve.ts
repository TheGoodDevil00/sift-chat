import type Database from 'better-sqlite3';
import { getDb } from '../db/client';
import { resolveTemporalReference } from './temporal';
import { searchMessagesFts, extractFtsQueryTerms } from './fts';
import {
  searchMessagesSemantic,
  computeLocalEmbedding,
  cosineSimilarity,
} from './embeddings';
import { estimateTokens } from '../text';
import type { HistoryExcerpt, TemporalResolution, Message } from '@/types/chat';

export type RetrievalMode = 'lexical' | 'hybrid';

export interface HistoryRetrievalOptions {
  mode?: RetrievalMode;
}

export interface HistoryRetrievalResult {
  temporal: TemporalResolution;
  excerpts: HistoryExcerpt[];
  hasMatch: boolean;
  searchSummary: string;
  confidence: 'high' | 'medium' | 'low' | 'none';
  topicMatched: boolean;
  missingTopicExplanation?: string;
  totalTokensUsed: number;
  dayTruncated?: boolean;
  totalDayMessages?: number;
  packedDayMessages?: number;
  truncationNote?: string;
  retrievalMode: RetrievalMode;
  latencyMs: number;
}

const CALENDAR_META_WORDS = new Set([
  'discuss', 'discussed', 'discussing', 'discussion', 'discussions',
  'chat', 'chats', 'talk', 'talked', 'talking', 'ask', 'asked', 'asking',
  'conversation', 'conversations', 'recall', 'say', 'said', 'tell', 'told',
  'happen', 'happened', 'session', 'sessions', 'notes', 'summary', 'summarize',
  'review', 'remember', 'question', 'questions', 'answer', 'answers',
  'decide', 'decided', 'decision', 'spoke', 'history', 'earlier', 'previously',
  'hello', 'hi', 'hey', 'howdy', 'greetings', 'sup', 'thanks', 'thank',
  'please', 'help', 'welcome', 'good', 'morning', 'afternoon', 'evening',
  'bye', 'goodbye', 'okay', 'ok', 'yes', 'no',
  'mon', 'monday', 'tue', 'tuesday', 'wed', 'wednesday', 'thu', 'thursday',
  'fri', 'friday', 'sat', 'saturday', 'sun', 'sunday',
  'yesterday', 'today', 'tomorrow', 'day', 'days', 'week', 'weeks',
  'month', 'months', 'year', 'years', 'last', 'past', 'next', 'since', 'ago',
  'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten',
  'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen',
  'eighteen', 'nineteen', 'twenty',
  'january', 'jan', 'february', 'feb', 'march', 'mar', 'april', 'apr',
  'may', 'june', 'jun', 'july', 'jul', 'august', 'aug', 'september', 'sep',
  'october', 'oct', 'november', 'nov', 'december', 'dec',
  'correct', 'true', 'accurate', 'valid', 'case', 'still',
  'changed', 'changes', 'changing', 'pricing', 'prices', 'price',
  'shipping', 'shipped', 'updates', 'update', 'updating', 'new', 'latest',
  'recent', 'current', 'difference', 'differs', 'different', 'status',
]);

function isCalendarOrMetaToken(t: string): boolean {
  const lower = t.toLowerCase();
  if (CALENDAR_META_WORDS.has(lower)) return true;
  if (/^\d+(?:st|nd|rd|th)?$/i.test(lower)) return true;
  return false;
}

export function retrieveRelevantHistory(
  userQuery: string,
  userTimezone = 'UTC',
  currentConversationId?: string | null,
  excludeMessageId?: string | null,
  referenceDate = new Date(),
  dbInstance?: Database.Database,
  options?: HistoryRetrievalOptions
): HistoryRetrievalResult {
  const startedAt = Date.now();
  const mode: RetrievalMode = options?.mode || 'hybrid';
  const db = dbInstance || getDb();
  const temporal = resolveTemporalReference(userQuery, userTimezone, referenceDate);

  // 1. Analyze query terms: identify substantive domain keywords
  const allTerms = extractFtsQueryTerms(userQuery);
  const substantiveTerms = allTerms.filter((t) => !isCalendarOrMetaToken(t));
  const isTopicQuery = substantiveTerms.length > 0;

  interface Candidate {
    message: Message;
    ftsRank?: number;
    ftsOrder?: number;
    semanticSimilarity?: number;
    semanticOrder?: number;
    termMatches: number;
    isDateMatch: boolean;
    isPair: boolean;
    pairedWithDate: boolean;
    reason: 'fts' | 'date' | 'entity' | 'recent';
  }
  const candidateMap = new Map<string, Candidate>();

  const registerCandidate = (
    msg: Message,
    reason: 'fts' | 'date' | 'entity' | 'recent',
    isDateMatch: boolean,
    opts?: {
      ftsRank?: number;
      ftsOrder?: number;
      semanticSimilarity?: number;
      semanticOrder?: number;
      isPair?: boolean;
    }
  ) => {
    if (excludeMessageId && msg.id === excludeMessageId) return;

    const existing = candidateMap.get(msg.id);
    const contentLower = msg.content.toLowerCase();
    const termMatches = substantiveTerms.filter((t) => contentLower.includes(t.toLowerCase())).length;

    if (existing) {
      if (
        opts?.ftsRank !== undefined &&
        (existing.ftsRank === undefined || opts.ftsRank < existing.ftsRank)
      ) {
        existing.ftsRank = opts.ftsRank;
      }
      if (opts?.ftsOrder !== undefined) {
        existing.ftsOrder =
          existing.ftsOrder === undefined ? opts.ftsOrder : Math.min(existing.ftsOrder, opts.ftsOrder);
      }
      if (
        opts?.semanticSimilarity !== undefined &&
        (existing.semanticSimilarity === undefined ||
          opts.semanticSimilarity > existing.semanticSimilarity)
      ) {
        existing.semanticSimilarity = opts.semanticSimilarity;
      }
      if (opts?.semanticOrder !== undefined) {
        existing.semanticOrder =
          existing.semanticOrder === undefined
            ? opts.semanticOrder
            : Math.min(existing.semanticOrder, opts.semanticOrder);
      }
      if (isDateMatch) existing.isDateMatch = true;
      existing.termMatches = Math.max(existing.termMatches, termMatches);
      if (opts?.isPair) existing.isPair = true;
    } else {
      candidateMap.set(msg.id, {
        message: msg,
        ftsRank: opts?.ftsRank,
        ftsOrder: opts?.ftsOrder,
        semanticSimilarity: opts?.semanticSimilarity,
        semanticOrder: opts?.semanticOrder,
        termMatches,
        isDateMatch,
        isPair: Boolean(opts?.isPair),
        pairedWithDate: false,
        reason,
      });
    }
  };

  const loadMessageById = (id: string): Message | undefined =>
    db
      .prepare(`
        SELECT id, conversation_id, role, content, created_at, status, client_request_id, model, provider_response_id, usage_json
        FROM messages
        WHERE id = ? AND status != 'failed'
      `)
      .get(id) as Message | undefined;

  const checkInDateWindow = (createdAt: string): boolean => {
    if (!temporal.hasDate || !temporal.startDate || !temporal.endDate) return false;
    const t = new Date(createdAt).getTime();
    return t >= temporal.startDate.getTime() && t <= temporal.endDate.getTime();
  };

  // 2. Candidate Source A: SQLite FTS5 BM25 lexical search (substantive topic terms only)
  if (substantiveTerms.length > 0) {
    const ftsMatches = searchMessagesFts(substantiveTerms, 50, db);
    ftsMatches.forEach((match, idx) => {
      if (excludeMessageId && match.messageId === excludeMessageId) return;
      const msg = loadMessageById(match.messageId);
      if (msg) {
        registerCandidate(msg, 'fts', checkInDateWindow(msg.created_at), {
          ftsRank: match.rank,
          ftsOrder: idx + 1,
        });
      }
    });
  }

  // 3. Candidate Source B: Hybrid Semantic Retrieval (dense embedding cosine similarity)
  // Runs only for topic queries in hybrid mode so pure calendar recalls ("What did I ask on 3 Nov?")
  // stay exact and never pull unrelated dates.
  if (mode === 'hybrid' && isTopicQuery) {
    const semanticQuery = substantiveTerms.join(' ');
    const semanticMatches = searchMessagesSemantic(semanticQuery, {
      limit: 30,
      minSimilarity: 0.28,
      startIso: temporal.hasDate && temporal.startDate ? temporal.startDate.toISOString() : undefined,
      endIso: temporal.hasDate && temporal.endDate ? temporal.endDate.toISOString() : undefined,
      excludeMessageId,
      dbInstance: db,
    });

    semanticMatches.forEach((match, idx) => {
      const msg = loadMessageById(match.messageId);
      if (msg) {
        registerCandidate(msg, 'entity', checkInDateWindow(msg.created_at), {
          semanticSimilarity: match.similarity,
          semanticOrder: idx + 1,
        });
      }
    });
  }

  // 4. Candidate Source C: Temporal date window query
  let totalDayCandidates = 0;
  if (temporal.hasDate && temporal.startDate && temporal.endDate) {
    const startIso = temporal.startDate.toISOString();
    const endIso = temporal.endDate.toISOString();

    const dateRows = db
      .prepare(`
        SELECT id, conversation_id, role, content, created_at, status, client_request_id, model, provider_response_id, usage_json
        FROM messages
        WHERE created_at >= ? AND created_at <= ? AND status != 'failed'
        ORDER BY created_at ASC
        LIMIT 200
      `)
      .all(startIso, endIso) as Message[];

    for (const msg of dateRows) {
      if (excludeMessageId && msg.id === excludeMessageId) continue;
      totalDayCandidates++;
      registerCandidate(msg, 'date', true);
    }
  }

  // 5. Candidate Source D: Conversation pairs for high-signal candidates
  const initialCandidates = Array.from(candidateMap.values());
  for (const cand of initialCandidates) {
    const hasTopicalSignal =
      cand.termMatches > 0 ||
      cand.ftsRank !== undefined ||
      (cand.semanticSimilarity !== undefined && cand.semanticSimilarity >= 0.34);
    if (isTopicQuery && !hasTopicalSignal) continue;

    const pair = db
      .prepare(`
        SELECT id, conversation_id, role, content, created_at, status, client_request_id, model, provider_response_id, usage_json
        FROM messages
        WHERE conversation_id = ?
          AND status != 'failed'
          AND id != ?
          AND role != ?
          AND ABS(strftime('%s', created_at) - strftime('%s', ?)) <= 900
        ORDER BY ABS(strftime('%s', created_at) - strftime('%s', ?)) ASC
        LIMIT 1
      `)
      .get(
        cand.message.conversation_id,
        cand.message.id,
        cand.message.role,
        cand.message.created_at,
        cand.message.created_at
      ) as Message | undefined;

    if (pair) {
      registerCandidate(pair, cand.reason, checkInDateWindow(pair.created_at), { isPair: true });
      if (cand.isDateMatch) {
        const registered = candidateMap.get(pair.id);
        if (registered) registered.pairedWithDate = true;
      }
    }
  }

  // 6. Score Candidates with Reciprocal Rank Fusion (RRF) + Window-Scoped Relevance Floor
  interface ScoredCandidate {
    candidate: Candidate;
    score: number;
    lexicalScore: number;
    semanticScore: number;
    temporalScore: number;
  }

  const scoredList: ScoredCandidate[] = [];
  const RRF_K = 60;

  const dateWindowCandidates = Array.from(candidateMap.values()).filter((c) => c.isDateMatch);
  const hasDateWindow = temporal.hasDate && dateWindowCandidates.length > 0;

  // Lexical anchor inside the date window
  const hasInWindowLexicalHits = dateWindowCandidates.some(
    (c) => c.ftsRank !== undefined || c.termMatches > 0
  );
  // Strong semantic anchor inside the date window (e.g. "Neon and Supabase" for "Postgres hosting")
  const hasInWindowSemanticHits =
    mode === 'hybrid' &&
    dateWindowCandidates.some(
      (c) => c.semanticSimilarity !== undefined && c.semanticSimilarity >= 0.38
    );
  const hasInWindowTopicHits = hasInWindowLexicalHits || hasInWindowSemanticHits;

  const hasAnyTopicHits =
    substantiveTerms.length > 0 &&
    Array.from(candidateMap.values()).some(
      (c) =>
        c.ftsRank !== undefined ||
        c.termMatches > 0 ||
        (c.semanticSimilarity !== undefined && c.semanticSimilarity >= 0.28)
    );

  for (const cand of candidateMap.values()) {
    // A. Lexical score
    let lexicalScore = 0;
    if (cand.ftsRank !== undefined) {
      lexicalScore += Math.max(0, -cand.ftsRank * 10);
    }
    if (substantiveTerms.length > 0) {
      lexicalScore += (cand.termMatches / substantiveTerms.length) * 100;
    }

    // B. Semantic score (hybrid mode)
    let semanticScore = 0;
    if (mode === 'hybrid' && cand.semanticSimilarity !== undefined) {
      semanticScore = cand.semanticSimilarity * 85;
    }

    // C. Reciprocal Rank Fusion bonus when combining ranked lists
    let rrfBonus = 0;
    if (cand.ftsOrder !== undefined) {
      rrfBonus += (1 / (RRF_K + cand.ftsOrder)) * 600;
    }
    if (cand.semanticOrder !== undefined) {
      rrfBonus += (1 / (RRF_K + cand.semanticOrder)) * 500;
    }

    const relevanceSignal = lexicalScore + semanticScore;

    // D. Temporal alignment
    let temporalScore = 0;
    if (cand.isDateMatch) {
      temporalScore = relevanceSignal > 0 ? 100 : 50;

      if (currentConversationId && cand.message.conversation_id === currentConversationId) {
        temporalScore += 40;
      }

      if (temporal.startDate && temporal.endDate) {
        const startMs = temporal.startDate.getTime();
        const endMs = temporal.endDate.getTime();
        const msgMs = new Date(cand.message.created_at).getTime();
        if (endMs > startMs) {
          const recencyFraction = Math.max(0, Math.min(1, (msgMs - startMs) / (endMs - startMs)));
          temporalScore += recencyFraction * 40;
        }
      }

      if (cand.message.role === 'user') {
        temporalScore += 2;
      }
    }

    // E. Relevance Floor Check
    if (hasDateWindow) {
      if (!cand.isDateMatch && !cand.pairedWithDate) {
        continue;
      }
      if (cand.isDateMatch && hasInWindowTopicHits && relevanceSignal <= 0 && !cand.isPair) {
        continue;
      }
    } else if (hasAnyTopicHits && relevanceSignal <= 0) {
      if (cand.isPair) {
        lexicalScore = 20;
      } else {
        continue;
      }
    }

    let finalScore = lexicalScore + semanticScore + rrfBonus + temporalScore;
    if (cand.isPair && !cand.isDateMatch) {
      finalScore *= 0.85;
    }

    scoredList.push({
      candidate: cand,
      score: finalScore,
      lexicalScore,
      semanticScore,
      temporalScore,
    });
  }

  // 7. Sort by Score DESC, then recency DESC
  scoredList.sort((a, b) => {
    if (Math.abs(b.score - a.score) > 0.001) {
      return b.score - a.score;
    }
    return (
      new Date(b.candidate.message.created_at).getTime() -
      new Date(a.candidate.message.created_at).getTime()
    );
  });

  // 8. Token Budget Packing & Context Deduplication (exact + near-duplicate semantic dedup)
  const MAX_HISTORY_TOKENS = 1200;
  const MAX_EXCERPT_CHARS = 800;
  const MAX_EXCERPTS_COUNT = 25;

  const selectedExcerpts: HistoryExcerpt[] = [];
  const seenContentHashes = new Set<string>();
  const selectedVectors: number[][] = [];
  let totalTokensUsed = 0;
  let hitBudgetLimit = false;

  for (const item of scoredList) {
    if (selectedExcerpts.length >= MAX_EXCERPTS_COUNT) {
      hitBudgetLimit = true;
      break;
    }

    const rawContent = item.candidate.message.content.trim();
    const contentKey = rawContent.replace(/\s+/g, ' ').slice(0, 100);
    if (seenContentHashes.has(contentKey)) continue;

    // Near-duplicate check across different conversations in hybrid mode
    // (never deduplicate user/assistant pairs within the same conversation)
    let excerptVec: number[] | null = null;
    if (mode === 'hybrid' && rawContent.length >= 60) {
      excerptVec = computeLocalEmbedding(rawContent);
      const isNearDuplicate = selectedExcerpts.some((existing, idx) => {
        if (existing.conversationId === item.candidate.message.conversation_id) return false;
        const prevVec = selectedVectors[idx];
        return prevVec && cosineSimilarity(excerptVec!, prevVec) >= 0.94;
      });
      if (isNearDuplicate) continue;
    }

    let excerptContent = rawContent;
    if (excerptContent.length > MAX_EXCERPT_CHARS) {
      excerptContent = `${excerptContent.slice(0, MAX_EXCERPT_CHARS)}\n[... content truncated for context budget ...]`;
    }

    const itemTokens = estimateTokens(excerptContent);
    if (totalTokensUsed + itemTokens > MAX_HISTORY_TOKENS && selectedExcerpts.length > 0) {
      hitBudgetLimit = true;
      break;
    }

    seenContentHashes.add(contentKey);
    selectedVectors.push(excerptVec || []);
    totalTokensUsed += itemTokens;

    selectedExcerpts.push({
      messageId: item.candidate.message.id,
      conversationId: item.candidate.message.conversation_id,
      role: item.candidate.message.role,
      content: excerptContent,
      createdAt: item.candidate.message.created_at,
      matchReason: item.candidate.reason,
    });
  }

  // 9. Re-sort chronologically for reading coherence
  selectedExcerpts.sort(
    (a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime()
  );

  // 10. Determine Confidence, Grounding Status, and Truncation Signals
  const hasMatch = selectedExcerpts.length > 0;
  const totalScoredDayMessages = scoredList.filter((s) => s.candidate.isDateMatch).length;
  const selectedDayExcerptsCount = selectedExcerpts.filter((e) => {
    const t = new Date(e.createdAt).getTime();
    return (
      temporal.startDate &&
      temporal.endDate &&
      t >= temporal.startDate.getTime() &&
      t <= temporal.endDate.getTime()
    );
  }).length;

  const dayTruncated = Boolean(
    temporal.hasDate && hitBudgetLimit && selectedDayExcerptsCount < totalScoredDayMessages
  );
  const totalDayMessages = totalDayCandidates;
  const packedDayMessages = selectedDayExcerptsCount;
  let truncationNote: string | undefined;

  if (dayTruncated) {
    truncationNote = `Historical conversation on ${temporal.resolvedDisplay} contained ${totalDayMessages} messages. Context limits allowed displaying the ${packedDayMessages} most recent turns; earlier exchanges on that date were omitted.`;
  }

  let confidence: 'high' | 'medium' | 'low' | 'none' = 'none';
  let topicMatched = false;
  let missingTopicExplanation: string | undefined;

  if (hasMatch) {
    if (isTopicQuery) {
      if (hasDateWindow) {
        // Explicit lexical overlap earns 'high' + topicMatched.
        // Pure semantic/date match without lexical wording overlap stays 'medium'
        // so we never overclaim exact lexical match when wording differs.
        if (hasInWindowLexicalHits) {
          confidence = 'high';
          topicMatched = true;
        } else {
          confidence = 'medium';
          topicMatched = false;
        }
      } else {
        const topHit = scoredList[0];
        if (topHit && topHit.temporalScore > 0 && topHit.lexicalScore > 0) {
          confidence = 'high';
          topicMatched = true;
        } else if (topHit && (topHit.lexicalScore > 0 || topHit.semanticScore >= 25)) {
          confidence = 'medium';
          topicMatched = true;
        } else {
          confidence = 'low';
        }
      }
    } else {
      if (dayTruncated) {
        confidence = 'low';
        topicMatched = false;
      } else {
        confidence = 'high';
        topicMatched = true;
      }
    }
  } else {
    confidence = 'none';
    if (isTopicQuery) {
      const topicsStr = substantiveTerms.slice(0, 4).join(', ');
      missingTopicExplanation = `No prior conversation records discussing "${topicsStr}" were found in saved history${
        temporal.hasDate ? ` for ${temporal.resolvedDisplay}` : ''
      }.`;
    }
  }

  let searchSummary = '';
  if (temporal.hasDate) {
    if (hasMatch) {
      searchSummary = `Searched (${mode}) for date: ${temporal.resolvedDisplay}. Found ${selectedExcerpts.length} prior message records (confidence: ${confidence}${dayTruncated ? ', truncated' : ''}).`;
    } else {
      searchSummary = `Searched (${mode}) for date: ${temporal.resolvedDisplay}. No matching records found.`;
    }
  } else if (hasMatch) {
    searchSummary = `Searched (${mode}) by topic: [${substantiveTerms.join(', ')}]. Found ${selectedExcerpts.length} prior message records.`;
  } else {
    searchSummary = 'No matching historical conversation records found in saved database.';
  }

  return {
    temporal,
    excerpts: selectedExcerpts,
    hasMatch,
    searchSummary,
    confidence,
    topicMatched,
    missingTopicExplanation,
    totalTokensUsed,
    dayTruncated,
    totalDayMessages,
    packedDayMessages,
    truncationNote,
    retrievalMode: mode,
    latencyMs: Date.now() - startedAt,
  };
}
