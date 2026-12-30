import fs from 'fs';
import os from 'os';
import path from 'path';
import Database from 'better-sqlite3';
import { runMigrations } from '../src/lib/db/migrations';
import { createConversation } from '../src/lib/db/repositories/conversations';
import { insertMessage } from '../src/lib/db/repositories/messages';
import { retrieveRelevantHistory, type RetrievalMode } from '../src/lib/history/retrieve';
import { EMBEDDING_MODEL, EMBEDDING_DIMENSIONS } from '../src/lib/history/embeddings';

interface SeedDoc {
  id: string;
  conversation: string;
  role: 'user' | 'assistant';
  createdAt: string;
  content: string;
}

interface BenchmarkQuery {
  id: string;
  category: 'lexical' | 'paraphrase' | 'temporal_paraphrase' | 'cross_session';
  query: string;
  relevantDocIds: string[];
  referenceDate: string;
}

const CORPUS: SeedDoc[] = [
  {
    id: 'doc-pg-1',
    conversation: 'DB Architecture',
    role: 'user',
    createdAt: '2026-11-03T15:00:00.000Z',
    content: 'Compare Neon and Supabase Pro for our backend team.',
  },
  {
    id: 'doc-pg-2',
    conversation: 'DB Architecture',
    role: 'assistant',
    createdAt: '2026-11-03T15:01:00.000Z',
    content: 'Supabase Pro is $25/month base; Neon Scale starts at $69/month plus compute unit hours.',
  },
  {
    id: 'doc-noise-tue',
    conversation: 'Tuesday Random',
    role: 'user',
    createdAt: '2026-11-03T09:10:00.000Z',
    content: 'Reminder to order espresso beans and update office snacks list.',
  },
  {
    id: 'doc-crm-1',
    conversation: 'Sales Stack',
    role: 'user',
    createdAt: '2026-11-02T14:00:00.000Z',
    content: 'Shortlisted HubSpot, Pipedrive, Close, Zoho, and Freshsales for our 20 reps.',
  },
  {
    id: 'doc-crm-2',
    conversation: 'Sales Stack',
    role: 'assistant',
    createdAt: '2026-11-02T14:01:00.000Z',
    content: 'HubSpot Starter is $20/seat, Pipedrive $24, Zoho $14, Close $49, Freshsales $9.',
  },
  {
    id: 'doc-vec-1',
    conversation: 'Semantic Search Infra',
    role: 'user',
    createdAt: '2026-10-28T11:00:00.000Z',
    content: 'Evaluating Pinecone, Qdrant Cloud, and Turbopuffer for 10M embeddings.',
  },
  {
    id: 'doc-vec-2',
    conversation: 'Semantic Search Infra',
    role: 'assistant',
    createdAt: '2026-10-28T11:01:00.000Z',
    content: 'Pinecone Serverless scales automatically; Qdrant offers a free 1GB cluster.',
  },
  {
    id: 'doc-pay-1',
    conversation: 'Checkout Vendor',
    role: 'user',
    createdAt: '2026-10-22T16:00:00.000Z',
    content: 'Should we integrate Stripe or Paddle for global SaaS subscriptions?',
  },
  {
    id: 'doc-pay-2',
    conversation: 'Checkout Vendor',
    role: 'assistant',
    createdAt: '2026-10-22T16:01:00.000Z',
    content: 'Paddle acts as Merchant of Record handling VAT/sales tax; Stripe offers deeper API flexibility.',
  },
  {
    id: 'doc-obs-1',
    conversation: 'Telemetry Setup',
    role: 'user',
    createdAt: '2026-10-25T10:00:00.000Z',
    content: 'We configured Datadog, Grafana, and Prometheus exporters for latency dashboards.',
  },
  {
    id: 'doc-obs-2',
    conversation: 'Telemetry Setup',
    role: 'assistant',
    createdAt: '2026-10-25T10:01:00.000Z',
    content: 'Use OpenTelemetry OTLP collectors so traces and metrics remain vendor-neutral.',
  },
  {
    id: 'doc-auth-1',
    conversation: 'Identity Layer',
    role: 'user',
    createdAt: '2026-10-19T12:00:00.000Z',
    content: 'Comparing Clerk, Auth0, and AWS Cognito for B2B SSO login.',
  },
  {
    id: 'doc-auth-2',
    conversation: 'Identity Layer',
    role: 'assistant',
    createdAt: '2026-10-19T12:01:00.000Z',
    content: 'Auth0 and Clerk provide drop-in SAML/OIDC flows; Cognito is lowest cost at scale.',
  },
  {
    id: 'doc-llm-1',
    conversation: 'Frontier Models',
    role: 'user',
    createdAt: '2026-11-08T13:00:00.000Z',
    content: 'Comparing Gemini 4 Carbon, Claude Opus 5.6, and GPT-6.3 Astra for agent coding.',
  },
  {
    id: 'doc-llm-2',
    conversation: 'Frontier Models',
    role: 'assistant',
    createdAt: '2026-11-08T13:01:00.000Z',
    content: 'Gemini 4 Carbon is $4/1M input and $20/1M output; Claude Opus 5.6 matches $4/$20.',
  },
];

const BENCHMARK_QUERIES: BenchmarkQuery[] = [
  {
    id: 'q-lexical-crm',
    category: 'lexical',
    query: 'What did we shortlist for HubSpot and Pipedrive?',
    relevantDocIds: ['doc-crm-1', 'doc-crm-2'],
    referenceDate: '2026-11-10T12:00:00.000Z',
  },
  {
    id: 'q-paraphrase-postgres',
    category: 'paraphrase',
    query: 'Which Postgres relational database hosting options did we compare?',
    relevantDocIds: ['doc-pg-1', 'doc-pg-2'],
    referenceDate: '2026-11-10T12:00:00.000Z',
  },
  {
    id: 'q-paraphrase-crm',
    category: 'paraphrase',
    query: 'What sales pipeline CRM software did we evaluate?',
    relevantDocIds: ['doc-crm-1', 'doc-crm-2'],
    referenceDate: '2026-11-10T12:00:00.000Z',
  },
  {
    id: 'q-paraphrase-vector',
    category: 'paraphrase',
    query: 'Which vector similarity index providers did we look at?',
    relevantDocIds: ['doc-vec-1', 'doc-vec-2'],
    referenceDate: '2026-11-10T12:00:00.000Z',
  },
  {
    id: 'q-paraphrase-payments',
    category: 'paraphrase',
    query: 'Which billing and payment gateway did we consider for invoicing?',
    relevantDocIds: ['doc-pay-1', 'doc-pay-2'],
    referenceDate: '2026-11-10T12:00:00.000Z',
  },
  {
    id: 'q-paraphrase-obs',
    category: 'paraphrase',
    query: 'What observability and monitoring alerts stack did we plan?',
    relevantDocIds: ['doc-obs-1', 'doc-obs-2'],
    referenceDate: '2026-11-10T12:00:00.000Z',
  },
  {
    id: 'q-paraphrase-auth',
    category: 'paraphrase',
    query: 'Which user authentication and identity providers did we compare?',
    relevantDocIds: ['doc-auth-1', 'doc-auth-2'],
    referenceDate: '2026-11-10T12:00:00.000Z',
  },
  {
    id: 'q-temporal-paraphrase',
    category: 'temporal_paraphrase',
    query: 'Last Tuesday I asked about Postgres database hosting. What were the plans?',
    relevantDocIds: ['doc-pg-1', 'doc-pg-2'],
    referenceDate: '2026-11-10T12:00:00.000Z',
  },
  {
    id: 'q-cross-session-llm',
    category: 'cross_session',
    query: 'Which AI model token pricing did we review recently?',
    relevantDocIds: ['doc-llm-1', 'doc-llm-2'],
    referenceDate: '2026-11-10T12:00:00.000Z',
  },
];

export interface RetrievalBenchmarkMetrics {
  mode: RetrievalMode;
  k: number;
  precisionAtK: number;
  recallAtK: number;
  mrr: number;
  contextRelevance: number;
  avgLatencyMs: number;
  coldCacheAvgLatencyMs: number;
  warmCacheAvgLatencyMs: number;
  avgTokenUtilization: number;
  perQuery: Array<{
    id: string;
    category: string;
    precisionAtK: number;
    recallAtK: number;
    rr: number;
    tokensUsed: number;
    coldLatencyMs: number;
    warmLatencyMs: number;
    latencyMs: number;
    retrievedIds: string[];
  }>;
}

export interface RetrievalBenchmarkMetadata {
  queryCount: number;
  corpusMessageCount: number;
  corpusConversationCount: number;
  categoryBreakdown: Record<string, number>;
  labelingMethodology: string;
  embeddingModel: string;
  embeddingDimensions: number;
  embeddingImplementation: string;
  rrfParameters: {
    k: number;
    ftsRrfWeight: number;
    semanticRrfWeight: number;
    semanticCosineWeight: number;
    minSimilarityFloor: number;
    inWindowSemanticFloor: number;
    pairExpansionSimilarityFloor: number;
    nearDuplicateCosineThreshold: number;
    tokenBudget: number;
  };
  environment: {
    platform: string;
    arch: string;
    cpu: string;
    cores: number;
    ramGB: number;
    runtime: string;
  };
}

export function runRetrievalBenchmark(k = 4): {
  metadata: RetrievalBenchmarkMetadata;
  lexical: RetrievalBenchmarkMetrics;
  hybrid: RetrievalBenchmarkMetrics;
  delta: {
    precisionAtK: number;
    recallAtK: number;
    mrr: number;
    contextRelevance: number;
    coldCacheAvgLatencyMs: number;
    warmCacheAvgLatencyMs: number;
    avgLatencyMs: number;
  };
} {
  const buildFreshDb = () => {
    const db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    runMigrations(db);

    const convMap = new Map<string, string>();
    for (const doc of CORPUS) {
      if (!convMap.has(doc.conversation)) {
        const conv = createConversation({ title: doc.conversation, timezone: 'UTC' }, db);
        convMap.set(doc.conversation, conv.id);
      }
      insertMessage(
        {
          id: doc.id,
          conversation_id: convMap.get(doc.conversation)!,
          role: doc.role,
          content: doc.content,
          created_at: doc.createdAt,
        },
        db
      );
    }
    return db;
  };

  const runMode = (mode: RetrievalMode): RetrievalBenchmarkMetrics => {
    const perQuery: RetrievalBenchmarkMetrics['perQuery'] = [];

    // Pass 1 (Cold-cache): each query runs against a fresh DB with empty message_embeddings
    const coldLatencies: number[] = [];
    for (const bq of BENCHMARK_QUERIES) {
      const coldDb = buildFreshDb();
      const t0 = performance.now();
      retrieveRelevantHistory(
        bq.query,
        'UTC',
        null,
        null,
        new Date(bq.referenceDate),
        coldDb,
        { mode }
      );
      coldLatencies.push(Number((performance.now() - t0).toFixed(3)));
      coldDb.close();
    }

    // Pass 2 (Warm-cache): shared DB pre-warmed once so message_embeddings are already populated
    const warmDb = buildFreshDb();
    retrieveRelevantHistory(
      BENCHMARK_QUERIES[0].query,
      'UTC',
      null,
      null,
      new Date(BENCHMARK_QUERIES[0].referenceDate),
      warmDb,
      { mode }
    );

    BENCHMARK_QUERIES.forEach((bq, idx) => {
      const relevantSet = new Set(bq.relevantDocIds);
      const t0 = performance.now();
      const res = retrieveRelevantHistory(
        bq.query,
        'UTC',
        null,
        null,
        new Date(bq.referenceDate),
        warmDb,
        { mode }
      );
      const warmLatencyMs = Number((performance.now() - t0).toFixed(3));

      const topK = res.excerpts.slice(0, k);
      const retrievedIds = topK.map((e) => e.messageId);
      const relevantHits = retrievedIds.filter((id) => relevantSet.has(id)).length;

      const precisionAtK = topK.length > 0 ? relevantHits / topK.length : 0;
      const recallAtK = relevantSet.size > 0 ? relevantHits / relevantSet.size : 0;

      let rr = 0;
      for (let i = 0; i < retrievedIds.length; i++) {
        if (relevantSet.has(retrievedIds[i])) {
          rr = 1 / (i + 1);
          break;
        }
      }

      perQuery.push({
        id: bq.id,
        category: bq.category,
        precisionAtK: Number(precisionAtK.toFixed(3)),
        recallAtK: Number(recallAtK.toFixed(3)),
        rr: Number(rr.toFixed(3)),
        tokensUsed: res.totalTokensUsed,
        coldLatencyMs: coldLatencies[idx],
        warmLatencyMs,
        latencyMs: warmLatencyMs,
        retrievedIds,
      });
    });

    warmDb.close();

    const avg = (vals: number[]) =>
      vals.length > 0 ? Number((vals.reduce((a, b) => a + b, 0) / vals.length).toFixed(3)) : 0;

    const coldCacheAvgLatencyMs = avg(perQuery.map((q) => q.coldLatencyMs));
    const warmCacheAvgLatencyMs = avg(perQuery.map((q) => q.warmLatencyMs));

    return {
      mode,
      k,
      precisionAtK: avg(perQuery.map((q) => q.precisionAtK)),
      recallAtK: avg(perQuery.map((q) => q.recallAtK)),
      mrr: avg(perQuery.map((q) => q.rr)),
      contextRelevance: avg(perQuery.map((q) => (q.precisionAtK + q.recallAtK) / 2)),
      avgLatencyMs: warmCacheAvgLatencyMs,
      coldCacheAvgLatencyMs,
      warmCacheAvgLatencyMs,
      avgTokenUtilization: avg(perQuery.map((q) => q.tokensUsed / 1200)),
      perQuery,
    };
  };

  const categoryBreakdown: Record<string, number> = {};
  for (const q of BENCHMARK_QUERIES) {
    categoryBreakdown[q.category] = (categoryBreakdown[q.category] || 0) + 1;
  }

  const runtime =
    typeof (globalThis as any).Bun !== 'undefined'
      ? `Bun ${(globalThis as any).Bun.version} (Node compat ${process.version})`
      : `Node.js ${process.version}`;

  const metadata: RetrievalBenchmarkMetadata = {
    queryCount: BENCHMARK_QUERIES.length,
    corpusMessageCount: CORPUS.length,
    corpusConversationCount: new Set(CORPUS.map((d) => d.conversation)).size,
    categoryBreakdown,
    labelingMethodology:
      'Binary relevance (author-curated synthetic benchmark): each query maps to the exact 2-message user+assistant turn pair (2 relevant docs, 13 non-relevant distractors including an in-window noise message). Separate from the 32-case eval suite.',
    embeddingModel: EMBEDDING_MODEL,
    embeddingDimensions: EMBEDDING_DIMENSIONS,
    embeddingImplementation:
      'Local deterministic signed FNV-1a feature hashing (exact tokens 1.0, stemmed 0.85, char 3-grams 0.20, 10 curated SaaS/engineering concept clusters 1.75/0.60), L2-normalized, cached in SQLite message_embeddings. Not a neural transformer encoder.',
    rrfParameters: {
      k: 60,
      ftsRrfWeight: 600,
      semanticRrfWeight: 500,
      semanticCosineWeight: 85,
      minSimilarityFloor: 0.28,
      inWindowSemanticFloor: 0.38,
      pairExpansionSimilarityFloor: 0.34,
      nearDuplicateCosineThreshold: 0.94,
      tokenBudget: 1200,
    },
    environment: {
      platform: process.platform,
      arch: process.arch,
      cpu: (os.cpus()[0]?.model || 'unknown').trim(),
      cores: os.cpus().length,
      ramGB: Math.round(os.totalmem() / 1024 ** 3),
      runtime,
    },
  };

  // Throwaway JIT warm-up (chrono-node + better-sqlite3 + embedding encoder) so V8
  // startup does not skew whichever mode runs first.
  const jitDb = buildFreshDb();
  retrieveRelevantHistory(
    BENCHMARK_QUERIES[0].query,
    'UTC',
    null,
    null,
    new Date(BENCHMARK_QUERIES[0].referenceDate),
    jitDb,
    { mode: 'hybrid' }
  );
  jitDb.close();

  const lexical = runMode('lexical');
  const hybrid = runMode('hybrid');

  return {
    metadata,
    lexical,
    hybrid,
    delta: {
      precisionAtK: Number((hybrid.precisionAtK - lexical.precisionAtK).toFixed(3)),
      recallAtK: Number((hybrid.recallAtK - lexical.recallAtK).toFixed(3)),
      mrr: Number((hybrid.mrr - lexical.mrr).toFixed(3)),
      contextRelevance: Number((hybrid.contextRelevance - lexical.contextRelevance).toFixed(3)),
      coldCacheAvgLatencyMs: Number((hybrid.coldCacheAvgLatencyMs - lexical.coldCacheAvgLatencyMs).toFixed(3)),
      warmCacheAvgLatencyMs: Number((hybrid.warmCacheAvgLatencyMs - lexical.warmCacheAvgLatencyMs).toFixed(3)),
      avgLatencyMs: Number((hybrid.warmCacheAvgLatencyMs - lexical.warmCacheAvgLatencyMs).toFixed(3)),
    },
  };
}

if (process.argv[1]?.endsWith('benchmark-retrieval.ts')) {
  const report = runRetrievalBenchmark(4);
  const reportsDir = path.resolve(process.cwd(), 'evals/reports');
  fs.mkdirSync(reportsDir, { recursive: true });
  fs.writeFileSync(
    path.join(reportsDir, 'retrieval-benchmark.json'),
    JSON.stringify(report, null, 2)
  );

  const m = report.metadata;
  const md = [
    '# Sift Retrieval Benchmark: Lexical (FTS5) vs Hybrid (FTS5 + Semantic RRF)',
    '',
    '## Methodology & Environment',
    `- **Queries:** ${m.queryCount} (${Object.entries(m.categoryBreakdown).map(([k, v]) => `${v} ${k}`).join(', ')})`,
    `- **Corpus:** ${m.corpusMessageCount} messages across ${m.corpusConversationCount} conversations in in-memory SQLite`,
    `- **Labeling:** ${m.labelingMethodology}`,
    `- **Embedding Model:** \`${m.embeddingModel}\` (${m.embeddingDimensions}-dim) — ${m.embeddingImplementation}`,
    `- **RRF Parameters:** \`k=${m.rrfParameters.k}\`, FTS RRF weight \`${m.rrfParameters.ftsRrfWeight}\`, Semantic RRF weight \`${m.rrfParameters.semanticRrfWeight}\`, cosine weight \`${m.rrfParameters.semanticCosineWeight}\`, minSimilarity \`${m.rrfParameters.minSimilarityFloor}\`, dedup threshold \`${m.rrfParameters.nearDuplicateCosineThreshold}\`, budget \`${m.rrfParameters.tokenBudget}\` tokens`,
    `- **Environment:** ${m.environment.cpu} (${m.environment.cores} cores, ${m.environment.ramGB} GB RAM), ${m.environment.platform}/${m.environment.arch}, ${m.environment.runtime}`,
    '',
    '| Metric | Lexical (FTS5) | Hybrid (FTS5 + Semantic) | Delta |',
    '|---|---:|---:|---:|',
    `| Precision@${report.lexical.k} | ${report.lexical.precisionAtK} | ${report.hybrid.precisionAtK} | ${report.delta.precisionAtK >= 0 ? '+' : ''}${report.delta.precisionAtK} |`,
    `| Recall@${report.lexical.k} | ${report.lexical.recallAtK} | ${report.hybrid.recallAtK} | ${report.delta.recallAtK >= 0 ? '+' : ''}${report.delta.recallAtK} |`,
    `| MRR | ${report.lexical.mrr} | ${report.hybrid.mrr} | ${report.delta.mrr >= 0 ? '+' : ''}${report.delta.mrr} |`,
    `| Context Relevance | ${report.lexical.contextRelevance} | ${report.hybrid.contextRelevance} | ${report.delta.contextRelevance >= 0 ? '+' : ''}${report.delta.contextRelevance} |`,
    `| Cold-Cache Latency (ms) | ${report.lexical.coldCacheAvgLatencyMs} | ${report.hybrid.coldCacheAvgLatencyMs} | ${report.delta.coldCacheAvgLatencyMs >= 0 ? '+' : ''}${report.delta.coldCacheAvgLatencyMs} |`,
    `| Warm-Cache Latency (ms) | ${report.lexical.warmCacheAvgLatencyMs} | ${report.hybrid.warmCacheAvgLatencyMs} | ${report.delta.warmCacheAvgLatencyMs >= 0 ? '+' : ''}${report.delta.warmCacheAvgLatencyMs} |`,
    `| Avg Token Utilization | ${(report.lexical.avgTokenUtilization * 100).toFixed(1)}% | ${(report.hybrid.avgTokenUtilization * 100).toFixed(1)}% | — |`,
    '',
  ].join('\n');

  fs.writeFileSync(path.join(reportsDir, 'retrieval-benchmark.md'), md);
  console.log(md);
}
