import { createHash } from 'crypto';
import type Database from 'better-sqlite3';
import { getDb } from '../db/client';

export const EMBEDDING_MODEL = 'sift-semantic-hash-v1';
export const EMBEDDING_DIMENSIONS = 256;

const STOP_WORDS = new Set([
  'a', 'an', 'the', 'and', 'or', 'but', 'for', 'with', 'that', 'this', 'from',
  'have', 'has', 'had', 'were', 'was', 'are', 'is', 'be', 'been', 'will', 'would',
  'could', 'should', 'can', 'may', 'might', 'about', 'into', 'over', 'after',
  'before', 'since', 'what', 'when', 'where', 'which', 'who', 'how', 'why',
  'you', 'your', 'we', 'our', 'they', 'their', 'it', 'its', 'on', 'in', 'at',
  'to', 'of', 'by', 'as', 'if', 'not', 'no', 'yes', 'did', 'do', 'does', 'any',
  'all', 'some', 'more', 'most', 'very', 'just', 'than', 'then', 'there', 'here',
  'still', 'today', 'yesterday', 'last', 'week', 'month', 'day', 'monday',
  'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday', 'ask',
  'asked', 'discuss', 'discussed', 'talk', 'talked', 'earlier', 'previously',
]);

/**
 * Semantic concept groups map domain paraphrases, vendor names, and synonyms
 * into shared latent concepts so semantic retrieval connects e.g.
 * "Neon and Supabase" <-> "Postgres hosting", or "HubSpot & Pipedrive" <-> "sales CRM".
 */
const CONCEPT_CLUSTERS: Record<string, string[]> = {
  concept_postgres_db: [
    'postgres', 'postgresql', 'neon', 'supabase', 'crunchy', 'rds', 'aurora',
    'cockroach', 'database', 'databases', 'db', 'sql', 'relational', 'pg', 'hosting', 'serverless',
  ],
  concept_vector_search: [
    'vector', 'vectors', 'pinecone', 'qdrant', 'milvus', 'weaviate', 'turbopuffer',
    'pgvector', 'chroma', 'embedding', 'embeddings', 'similarity', 'ann', 'index', 'indexes',
  ],
  concept_crm_sales: [
    'crm', 'hubspot', 'salesforce', 'pipedrive', 'zoho', 'close', 'freshsales',
    'attio', 'copper', 'sales', 'pipeline', 'leads', 'contacts', 'deals', 'prospect',
  ],
  concept_llm_models: [
    'llm', 'model', 'models', 'gemini', 'carbon', 'neon', 'hydrogen', 'helium',
    'openai', 'gpt', 'claude', 'anthropic', 'opus', 'sonnet', 'haiku', 'deepseek',
    'groq', 'llama', 'grok', 'cohere', 'mistral', 'ollama', 'inference', 'token', 'tokens',
  ],
  concept_billing_payments: [
    'payment', 'payments', 'billing', 'stripe', 'paddle', 'adyen', 'braintree',
    'checkout', 'subscription', 'subscriptions', 'invoice', 'invoicing', 'merchant',
  ],
  concept_pricing_cost: [
    'price', 'prices', 'pricing', 'cost', 'costs', 'tier', 'tiers', 'plan', 'plans',
    'budget', 'seat', 'seats', 'free', 'starter', 'pro', 'enterprise', 'fee', 'fees',
  ],
  concept_cloud_infra: [
    'cloud', 'aws', 'gcp', 'azure', 'kubernetes', 'k8s', 'eks', 'gke', 'docker',
    'container', 'containers', 'deploy', 'deployment', 'vercel', 'netlify', 'cloudflare',
    'edge', 'worker', 'workers', 'lambda', 'compute', 'server', 'hosting',
  ],
  concept_observability: [
    'observability', 'monitoring', 'telemetry', 'opentelemetry', 'otel', 'trace',
    'traces', 'tracing', 'logging', 'logs', 'metrics', 'datadog', 'grafana', 'prometheus',
    'sentry', 'latency', 'alert', 'alerts',
  ],
  concept_warehouse_logistics: [
    'warehouse', 'wms', 'inventory', 'logistics', 'fulfillment', 'shipping', 'supply',
    'freight', 'stock', 'erp',
  ],
  concept_auth_security: [
    'auth', 'authentication', 'oauth', 'oidc', 'saml', 'sso', 'cognito', 'auth0',
    'clerk', 'jwt', 'encryption', 'security', 'rbac', 'iam', 'vault',
  ],
};

// Build inverted token -> concepts lookup once at module load
const TOKEN_TO_CONCEPTS = new Map<string, string[]>();
for (const [concept, terms] of Object.entries(CONCEPT_CLUSTERS)) {
  for (const term of terms) {
    const existing = TOKEN_TO_CONCEPTS.get(term) || [];
    existing.push(concept);
    TOKEN_TO_CONCEPTS.set(term, existing);
  }
}

function stemToken(token: string): string {
  if (token.length <= 4) return token;
  if (token.endsWith('ing') && token.length > 5) return token.slice(0, -3);
  if (token.endsWith('ies') && token.length > 4) return token.slice(0, -3) + 'y';
  if (token.endsWith('es') && token.length > 4) return token.slice(0, -2);
  if (token.endsWith('ed') && token.length > 4) return token.slice(0, -2);
  if (token.endsWith('s') && !token.endsWith('ss') && token.length > 4) return token.slice(0, -1);
  return token;
}

function fnv1aHash(str: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    hash ^= str.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

function addHashedFeature(vec: Float32Array, feature: string, weight: number): void {
  const h1 = fnv1aHash(feature);
  const h2 = fnv1aHash(`s2:${feature}`);
  const idx = h1 % vec.length;
  const sign = (h2 & 1) === 0 ? 1 : -1;
  vec[idx] += sign * weight;
}

/**
 * Compute a deterministic L2-normalized semantic vector for a piece of text.
 */
export function computeLocalEmbedding(text: string): number[] {
  const vec = new Float32Array(EMBEDDING_DIMENSIONS);
  const rawTokens = text
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, ' ')
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2 && !STOP_WORDS.has(t));

  if (rawTokens.length === 0) {
    return Array.from(vec);
  }

  const seenConcepts = new Set<string>();

  for (const token of rawTokens) {
    const stemmed = stemToken(token);
    // Exact & stemmed lexical features
    addHashedFeature(vec, `tok:${token}`, 1.0);
    if (stemmed !== token) {
      addHashedFeature(vec, `stem:${stemmed}`, 0.85);
    }

    // Character 3-grams for morphological/vendor fuzziness
    if (token.length >= 4) {
      const padded = `^${token}$`;
      for (let i = 0; i <= padded.length - 3; i++) {
        addHashedFeature(vec, `ng:${padded.slice(i, i + 3)}`, 0.2);
      }
    }

    // Semantic concept projection (high weight so paraphrases bridge zero-overlap queries)
    const concepts = TOKEN_TO_CONCEPTS.get(token) || TOKEN_TO_CONCEPTS.get(stemmed);
    if (concepts) {
      for (const concept of concepts) {
        const boost = seenConcepts.has(concept) ? 0.6 : 1.75;
        seenConcepts.add(concept);
        addHashedFeature(vec, `concept:${concept}`, boost);
      }
    }
  }

  // L2 normalize
  let normSq = 0;
  for (let i = 0; i < vec.length; i++) {
    normSq += vec[i] * vec[i];
  }
  const norm = Math.sqrt(normSq);
  if (norm > 0) {
    for (let i = 0; i < vec.length; i++) {
      vec[i] = Number((vec[i] / norm).toFixed(5));
    }
  }

  return Array.from(vec);
}

export function cosineSimilarity(a: number[], b: number[]): number {
  const len = Math.min(a.length, b.length);
  if (len === 0) return 0;
  let dot = 0;
  for (let i = 0; i < len; i++) {
    dot += a[i] * b[i];
  }
  return dot;
}

function hashContent(content: string): string {
  return createHash('sha1').update(content).digest('hex').slice(0, 16);
}

export interface SemanticMatchResult {
  messageId: string;
  similarity: number;
}

/**
 * Lazily ensure message embeddings exist for candidate rows in SQLite,
 * then return top-K semantically similar messages.
 */
export function searchMessagesSemantic(
  query: string,
  options?: {
    limit?: number;
    minSimilarity?: number;
    startIso?: string;
    endIso?: string;
    excludeMessageId?: string | null;
    dbInstance?: Database.Database;
  }
): SemanticMatchResult[] {
  const db = options?.dbInstance || getDb();
  const limit = options?.limit ?? 30;
  const minSimilarity = options?.minSimilarity ?? 0.16;

  const queryVec = computeLocalEmbedding(query);
  const queryNorm = queryVec.reduce((s, v) => s + v * v, 0);
  if (queryNorm <= 0) return [];

  // Load candidate messages (date-scoped if requested, otherwise recent archive up to 500 msgs)
  const rows = (
    options?.startIso && options?.endIso
      ? db
          .prepare(`
            SELECT m.id, m.content, e.vector_json, e.content_hash, e.model
            FROM messages m
            LEFT JOIN message_embeddings e ON e.message_id = m.id
            WHERE m.created_at >= ? AND m.created_at <= ? AND m.status != 'failed'
            ORDER BY m.created_at DESC
            LIMIT 300
          `)
          .all(options.startIso, options.endIso)
      : db
          .prepare(`
            SELECT m.id, m.content, e.vector_json, e.content_hash, e.model
            FROM messages m
            LEFT JOIN message_embeddings e ON e.message_id = m.id
            WHERE m.status != 'failed'
            ORDER BY m.created_at DESC
            LIMIT 500
          `)
          .all()
  ) as Array<{
    id: string;
    content: string;
    vector_json: string | null;
    content_hash: string | null;
    model: string | null;
  }>;

  const upsertStmt = db.prepare(`
    INSERT INTO message_embeddings (message_id, model, dimensions, vector_json, content_hash, updated_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(message_id) DO UPDATE SET
      model = excluded.model,
      dimensions = excluded.dimensions,
      vector_json = excluded.vector_json,
      content_hash = excluded.content_hash,
      updated_at = excluded.updated_at
  `);

  const nowIso = new Date().toISOString();
  const toPersist: Array<{ id: string; vecJson: string; hash: string }> = [];
  const scored: SemanticMatchResult[] = [];

  for (const row of rows) {
    if (options?.excludeMessageId && row.id === options.excludeMessageId) continue;
    if (!row.content || !row.content.trim()) continue;

    const currentHash = hashContent(row.content);
    let vec: number[] | null = null;

    if (row.vector_json && row.content_hash === currentHash && row.model === EMBEDDING_MODEL) {
      try {
        vec = JSON.parse(row.vector_json);
      } catch {
        vec = null;
      }
    }

    if (!vec) {
      vec = computeLocalEmbedding(row.content);
      toPersist.push({ id: row.id, vecJson: JSON.stringify(vec), hash: currentHash });
    }

    const sim = cosineSimilarity(queryVec, vec);
    if (sim >= minSimilarity) {
      scored.push({ messageId: row.id, similarity: Number(sim.toFixed(4)) });
    }
  }

  if (toPersist.length > 0) {
    const tx = db.transaction(() => {
      for (const item of toPersist) {
        upsertStmt.run(
          item.id,
          EMBEDDING_MODEL,
          EMBEDDING_DIMENSIONS,
          item.vecJson,
          item.hash,
          nowIso
        );
      }
    });
    tx();
  }

  scored.sort((a, b) => b.similarity - a.similarity);
  return scored.slice(0, limit);
}
