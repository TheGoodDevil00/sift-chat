# Sift — Architecture

Sift is a Next.js research agent built around a narrow model surface (**one tool: `web_search`**) and deterministic server infrastructure for memory, grounding, observability, verification, and durability.

## 1. System Context

```mermaid
flowchart LR
    subgraph Browser
        UI["Chat UI + Execution Inspector<br/>Next.js client components"]
        Vault["Provider key vault<br/>AES-GCM in localStorage"]
    end

    subgraph Server["Node.js / Next.js server"]
        ChatAPI["POST /api/chat"]
        StreamAPI["GET /api/chat/stream<br/>GET /api/runs<br/>POST /api/chat/cancel"]
        InspectAPI["GET /api/traces/[messageId]<br/>POST /api/verify/[messageId]"]
        Runs["Durable Run Manager<br/>SQLite checkpoints + crash recovery"]
        Memory["Temporal Resolver +<br/>Hybrid Retrieval (FTS5 + Semantic RRF)"]
        Runner["Agent Runner<br/>web_search + zero-evidence guard"]
        Cite["Citation Audit +<br/>Claim-Level Verifier"]
        Tracer["OTel Execution Tracer<br/>scrubbed spans + OTLP export"]
        DB[("SQLite (WAL)<br/>messages, FTS5, embeddings,<br/>durable_runs, traces, verifications")]
    end

    subgraph External["External services"]
        Model["Model Providers<br/>OpenAI, Gemini, Anthropic, Groq,<br/>DeepSeek, xAI, Cohere, OpenRouter, Local"]
        Search["Search Cascade<br/>Exa → Firecrawl → Tavily → Brave →<br/>DDG (cooldown) → HN Algolia →<br/>Google News RSS → Wikipedia"]
        Scrape["Selective Deep Scrape<br/>deduped Firecrawl or SSRF-guarded fetch"]
    end

    UI --> ChatAPI
    Vault -.->|"per-turn only"| ChatAPI
    ChatAPI --> Memory
    Memory --> DB
    ChatAPI --> Runs
    Runs --> Runner
    Runner --> Model
    Runner --> Search
    Search --> Scrape
    Runner --> Cite
    Runner --> Tracer
    Tracer --> DB
    Cite --> DB
    Runs -->|"SSE stream"| UI
    UI --> StreamAPI
    UI --> InspectAPI
    InspectAPI --> DB
```

## 2. Instrumented 9-Stage Request Lifecycle

Every request through `POST /api/chat` propagates a `correlationId` (`x-correlation-id` or `clientRequestId`) and records OpenTelemetry-compatible spans across all 9 stages:

1. `request.validation` — Zod schema + IANA timezone validation.
2. `idempotency.check` — Duplicate `clientRequestId` detection (replays stored turn or attaches to active run).
3. `temporal.resolution` — Timezone-aware UTC bounds (`chrono-node` + calendar/rolling interval rules).
4. `history.retrieval` — Hybrid retrieval (date window + FTS5 BM25 + SQLite semantic embeddings + RRF + dedup) packed within <=1,200 tokens.
5. `intent.classification` — Deterministic intent & mandatory search policy.
6. `prompt.assembly` — Untrusted quoted historical excerpts + runtime date/timezone context (`sift-v2.0`).
7. `model.invocation` / `tool.web_search` / `tool.deep_scrape` — Streaming tool loop with pre-flight key format checks, 35s idle / 90s max turn watchdogs, 1x transient transport and 413 payload-compaction retries, relevance-filtered search fallbacks, deduplicated deep-scraping, and zero-evidence stale-cutoff denial guard.
8. `citation.validation` — Strict URL grounding audit recording accepted and rejected decisions.
9. `persistence.streaming` — Persists message, sources (with evidence passages), citations, durable run completion, and scrubbed execution trace.

## 3. Hybrid Conversation Retrieval

```mermaid
flowchart TD
    Q["User query"] --> T["Temporal resolver<br/>(exact UTC window)"]
    T -->|"has date"| W["Date-window candidates"]
    T -->|"no date"| L["FTS5 BM25 lexical search"]
    Q --> S["SQLite dense semantic search<br/>(256-dim L2-normalized vectors)"]
    W --> P["Opposite-role turn pairing<br/>(<=15 min proximity)"]
    L --> P
    S --> P
    P --> F["Reciprocal Rank Fusion (RRF)<br/>+ window-scoped relevance floor"]
    F --> D["Near-duplicate cosine deduplication<br/>+ <=1200 token packing"]
```

- Named calendar dates always take primacy over out-of-window lexical matches.
- Embeddings use `sift-semantic-hash-v1` (256-dim deterministic FNV-1a feature hashing with 10 curated domain concept clusters, not a neural transformer) cached in SQLite (`message_embeddings`), with RRF (`k=60`, FTS weight `600`, semantic weight `500`), cosine floor `0.28`, and cross-conversation dedup `>= 0.94`. Benchmarked for both cold-cache and warm-cache latency via `bun run bench:retrieval`.

## 4. Claim-Level Citation Verification (Independent Path)

Triggered on demand (`POST /api/verify/[messageId]`):
1. **Deterministic layer:** extracts inline URLs, verifies canonical URL membership against `message_sources`, splits Markdown tables/lists/sentences into candidate claims, and parses currency/numeric tokens (`±1%` / `±2%` tolerance).
2. **Heuristic layer (NOT general NLI):** selects a 2-sentence token-overlap evidence window, checks availability/support polarity regexes (`NEGATION_RE` vs `POSITIVE_AVAILABILITY_RE`), and approximates entailment via lexical recall (`>= 0.50` and `>= 3` overlapping tokens) into `SUPPORTED`, `CONTRADICTED`, or `INSUFFICIENT`. Audited for FAR/FRR on 20 human-labelled standard + adversarial examples via `bun run bench:claims`.
3. **Offline model-assisted layer:** calibrated LLM-as-a-judge runs only in `bun run eval:e2e`, never inside `POST /api/verify/[messageId]`.
4. Caches the verification JSON in `claim_verifications`.

## 5. Durable Execution & Crash-Window Semantics

- Active runs are persisted to `durable_runs` with process `owner_id`, `checkpoint_stage`, `accumulated_text`, `retry_count`, `cancel_requested`, and `heartbeat_at`.
- On startup, `recoverOrphanedDurableRuns` transitions runs owned by dead processes to `interrupted_recoverable`.
- **Idempotency & crash-window boundary:**
  - *Before upstream send / after final SQLite commit (`messages.status = 'complete'`):* duplicate requests with the same `clientRequestId` replay the persisted reply or reattach to the active SSE stream with **zero duplicate model calls** and **at-most-once persisted conversation rows**.
  - *Mid-flight crash window (upstream request dispatched → before `messages.status = 'complete'` commits):* because upstream streaming LLM APIs lack client-keyed idempotent completion replay, Sift cannot know whether the provider executed or billed the interrupted request. Retrying an `interrupted_recoverable` run under the same `clientRequestId` reuses the existing `user` and `assistant` rows (no duplicate DB records), but performs an **at-least-once** upstream provider invocation.

## 6. Data Model

```mermaid
erDiagram
    CONVERSATIONS ||--o{ MESSAGES : contains
    MESSAGES ||--o{ MESSAGE_SOURCES : cites
    MESSAGES ||--o{ MESSAGE_CITATIONS : annotates
    MESSAGES ||--|| MESSAGES_FTS : indexes
    MESSAGES ||--|| MESSAGE_EMBEDDINGS : embeds
    MESSAGES ||--o| EXECUTION_TRACES : traces
    MESSAGES ||--o| CLAIM_VERIFICATIONS : verifies
    CONVERSATIONS ||--o{ DURABLE_RUNS : executes
```

## 7. Security Boundaries

- **SSRF protection:** Public HTTP(S) only; manual redirect validation on every hop; blocks loopback, private, CGNAT, link-local, metadata, `.internal`, `.local`, and IPv4-mapped IPv6 addresses.
- **Key isolation & hygiene:** Server `.env` keys are never combined with a client-supplied base URL. Client keys are normalized, format-validated against cross-provider mismatches, and verified via `/api/v1/key` for OpenRouter without logging secrets.
- **Telemetry privacy:** Blocked attribute keys (`api_key`, `authorization`, `user_message`, `transcript`, etc.) and regex secret scrubbing prevent credentials or raw user prompts from entering persisted traces or OTLP exports.
