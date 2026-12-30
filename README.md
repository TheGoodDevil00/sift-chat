# Sift — Conversational Web Research Agent with Temporal Memory

> **LLM output is probabilistic. Product correctness cannot be.**

Sift is a production-oriented conversational research agent for questions whose answers depend on both **what was said before** and **what is true now**.

The model is equipped with **exactly one tool: `web_search`**. Temporal resolution, hybrid history retrieval, mandatory search enforcement, citation grounding, claim-level verification, OpenTelemetry-compatible execution tracing, and durable background run recovery are handled outside the model on the server.

Full system diagrams live in [ARCHITECTURE.md](ARCHITECTURE.md).

---

## Reproducible Benchmarks & Evaluation Methodology

Sift keeps its **regression suite**, **retrieval benchmark**, and **claim-verification audit** strictly separate so each metric is tied to an explicit dataset and known limits.

### 1. Deterministic Regression Suite (`bun run eval`)
- **Dataset:** 32 author-curated deterministic cases across 9 categories in `evals/datasets/v1/` (`temporal_reasoning`: 6, `history_retrieval`: 6, `intent_classification`: 5, `search_enforcement`: 2, `citation_grounding`: 2, `claim_verification`: 4, `prompt_injection`: 3, `provider_resilience`: 3, `regression`: 1).
- **Result (`v2-hybrid` vs `v1-lexical`):** **32 / 32 (100.0%)**, `+3.1%` overall, `+16.7%` history retrieval precision, **0 regressions**.
- **Scope disclaimer:** Passing 32 curated regression cases verifies that Sift's deterministic contracts have not regressed on known failure modes; it is **not** evidence of universal reliability across open-ended real-world queries. Live provider behavior is additionally spot-checked via `bun run eval:e2e` with a human-calibrated LLM judge (`evals/datasets/v1/calibration.json`).

### 2. Hybrid vs. Lexical Retrieval Benchmark (`bun run bench:retrieval`)
Separate from the 32-case eval suite, defined in [evals/benchmark-retrieval.ts](evals/benchmark-retrieval.ts):
- **Queries & corpus:** **9 evaluation queries** (1 lexical, 6 paraphrase, 1 temporal paraphrase, 1 cross-session) over **15 seeded messages across 8 conversations** in in-memory SQLite (`:memory:`).
- **Relevance labeling:** Binary author-curated ground truth — each query has an exact 2-message (`user` + `assistant`) target turn pair and 13 distractors (including an in-window noise message).
- **Embedding model & version:** `sift-semantic-hash-v1` (256-dim L2-normalized `Float32Array`, [src/lib/history/embeddings.ts](src/lib/history/embeddings.ts)). This is **not** a neural transformer encoder; it is a local deterministic signed FNV-1a feature-hashing encoder (exact tokens `1.0`, suffix-stemmed `0.85`, char 3-grams `0.20`, plus **10 hand-curated SaaS/engineering concept clusters** weighted `1.75` first hit / `0.60` repeat) cached in SQLite `message_embeddings`. *Caveat:* gains reflect Sift's target tech/SaaS research domain where concept clusters apply; out-of-domain paraphrases fall back to lexical + 3-gram overlap and would require a neural embedding model for open-domain recall.
- **RRF & scoring parameters** ([src/lib/history/retrieve.ts](src/lib/history/retrieve.ts)): `RRF_K = 60`, FTS RRF weight `600` (`+ max(0, -bm25*10) + termCoverage*100`), semantic RRF weight `500` (`+ cosine*85`), `minSimilarity = 0.28`, in-window semantic anchor `>= 0.38`, pair-expansion floor `>= 0.34`, cross-conversation near-duplicate dedup `cosine >= 0.94`, context cap `1,200` tokens / `25` excerpts.
- **Hardware & runtime:** AMD Ryzen 7 7445HS (12 cores, 15 GB RAM), `win32/x64`, Node.js `v26.11.1` (run via `bun run bench:retrieval`, after a throwaway JIT warm-up).

| Metric (k = 4) | Lexical (FTS5) | Hybrid (FTS5 + Semantic RRF) | Delta |
|---|---:|---:|---:|
| Precision@4 | `0.352` | `0.815` | `+0.463` |
| Recall@4 | `0.444` | `1.000` | `+0.556` |
| MRR | `0.315` | `0.815` | `+0.500` |
| Context Relevance | `0.398` | `0.907` | `+0.509` |
| **Cold-cache latency** (empty `message_embeddings`) | `1.559 ms` | `1.926 ms` | `+0.367 ms` |
| **Warm-cache latency** (populated `message_embeddings`) | `0.471 ms` | `1.220 ms` | `+0.749 ms` |
| Avg Token Utilization (of 1,200 budget) | `2.6%` | `4.2%` | — |

### 3. Claim Verification Audit (`bun run bench:claims`)
Defined in [evals/benchmark-claims.ts](evals/benchmark-claims.ts) against 20 human-labelled examples in [evals/datasets/v1/claim-verification-audit.json](evals/datasets/v1/claim-verification-audit.json) (12 standard pricing/polarity/URL cases + 8 adversarial NLI edge cases).

**What is deterministic vs. heuristic vs. model-assisted** ([src/lib/citations/claim-verifier.ts](src/lib/citations/claim-verifier.ts)):
- **Strictly deterministic:** inline URL extraction & canonical membership check against persisted `message_sources`, Markdown table/list/sentence claim splitting, regex currency/numeric parsing, and numeric tolerance comparison (`±1%` currency, `±2%` other numbers).
- **Rule-based / lexical heuristics (repeatable execution, NOT general NLI):** 2-sentence token-overlap passage selection, availability/support polarity contradiction regexes (`NEGATION_RE` vs `POSITIVE_AVAILABILITY_RE`), and lexical entailment approximation (`lexicalRecall >= 0.50` and `>= 3` overlapping non-stopword tokens).
- **Model-assisted (offline evals only):** LLM-as-a-judge runs only in `bun run eval:e2e`, calibrated against human scores in `evals/datasets/v1/calibration.json`; it is **not** called by `POST /api/verify/[messageId]`.

| Audit Slice | 3-Class Exact Accuracy | False-Acceptance Rate (FAR)* | False-Rejection Rate (FRR)** |
|---|---:|---:|---:|
| **Standard cases** (12: direct price, polarity, missing/ungrounded evidence) | **100.0%** (12/12) | **0.0%** (0/7) | **0.0%** (0/5) |
| **Adversarial NLI cases** (8: paraphrases, unit conversion, entity swap, scope caveats, rumors) | **0.0%** (0/8) | **100.0%** (5/5) | **100.0%** (3/3) |
| **Combined 20-case human-labelled audit** | **60.0%** (12/20) | **41.7%** (5/12) | **37.5%** (3/8) |

*\*FAR = fraction of truly `CONTRADICTED` or `INSUFFICIENT` claims erroneously accepted as `SUPPORTED`. \*\*FRR = fraction of truly `SUPPORTED` claims erroneously rejected as `INSUFFICIENT` or `CONTRADICTED`.*

**Documented heuristic failure modes** (reproduced in `evals/reports/claim-verification-audit.md`):
- **False acceptances:** swapped entity-to-price bindings when both figures appear in the passage, scope/commitment caveats (`annual` vs `month-to-month`), deprecation/recommendation contradictions without explicit negation words, hedged rumors containing the claimed number, and high-keyword-overlap traps.
- **False rejections:** heavily paraphrased claims with low token overlap and equivalent unit conversions (`$0.004 / 1K` vs `$4.00 / 1M`).

### 4. Unit & Integration Test Suite (`bun run test`)
- **112 / 112 tests passing across 18 files** (Vitest), covering temporal math, retrieval, search enforcement, citation grounding, claim verification, execution traces, durable runs, key hygiene, and SSRF boundaries.

---

## Key Capabilities

1. **LLM Evaluation & Regression Framework (`eval`, `eval:e2e`, `eval:capture`):**
   - Versioned datasets (`evals/datasets/v1/`), baseline diffing (`evals/baselines/v1-lexical-baseline.json`), JSON/Markdown/HTML reports (`evals/reports/`), human-calibrated LLM-as-a-judge checks (`calibration.json`), and one-command failure capture (`bun run eval:capture`).

2. **OpenTelemetry-Compatible Execution Trace Inspector:**
   - Instruments all 9 request lifecycle stages with W3C-compatible 32-hex Trace IDs, 16-hex Span IDs, nanosecond timestamps, correlation IDs, model/prompt version, token usage, per-stage latency, retrieval references, search cascade attempts, citation accept/reject audits, retries, and errors.
   - Scrubs sensitive transcripts and API secrets before persistence; exposed via **Inspect Execution** with timeline waterfall and JSON / OTLP (`?format=otlp`) exports.

3. **Claim-Level Citation Verification (On-Demand):**
   - Runs independently outside the generation path (`POST /api/verify/[messageId]` / **Verify Claims** in the Execution Inspector) using the deterministic URL/numeric checks + lexical/polarity heuristics audited above.

4. **Hybrid Conversation Retrieval (`bench:retrieval`):**
   - Combines calendar-day UTC boundary queries, SQLite FTS5 BM25, local `sift-semantic-hash-v1` embeddings cached in SQLite (`message_embeddings`), Reciprocal Rank Fusion (`k=60`), opposite-role turn pairing (`<= 15 min`), and cross-conversation deduplication within 1,200 tokens.

5. **Durable Background Execution & Crash-Window Guarantee:**
   - Persists run state, process ownership, checkpoints (`retrieved_history`, `synthesized`, `persisted_assistant`), heartbeats, cancellation flags, and accumulated output in SQLite (`durable_runs`).
   - On startup, orphaned runs from dead processes transition to `interrupted_recoverable` so reconnecting clients can inspect partial state and explicitly retry under the original `clientRequestId`.
   - **Exact guarantee (not exactly-once provider execution):**
     - **Application state:** **At-most-once persisted conversation turn per `clientRequestId`**. Completed turns replay from SQLite without re-calling the model; active in-process runs reattach to the live SSE stream without starting a second run; retrying an `interrupted_recoverable` or `failed` turn reuses the existing `user` and `assistant` message rows so no duplicate messages are written.
     - **Upstream LLM/search invocations:** **At-least-once across a mid-flight server crash.** Between dispatching an upstream provider request (`t1`) and committing the completed assistant message to SQLite (`t3`), a hard process crash leaves an unavoidable ambiguity window: Sift cannot determine whether the upstream provider executed or billed the request because provider streaming APIs do not support client-keyed idempotent completion retrieval. Retrying after a crash in `t1 → t3` therefore issues a new upstream provider call.

6. **Multi-Provider Streaming, Resilience & Search Cascade:**
   - True token streaming across OpenAI (`gpt-6.3-astra`, `gpt-6.2-sol`, `gpt-6.1-terra`), Google Gemini (`gemini-4-carbon`, `gemini-4-neon`, `gemini-4-hydrogen`, `gemini-helium`), Anthropic (`claude-opus-5-6`, `claude-sonnet-5-6`, `claude-haiku-5-5`), Groq, DeepSeek, xAI, Cohere, OpenRouter, Ollama, and LM Studio.
   - **Execution resilience:** per-turn stream idle watchdog (35s) and hard ceiling (90s), provider-level timeouts with stateless stream recovery, 1x transient transport retry, and automatic 413 tool-payload compaction + retry for strict-TPM providers (`Groq`, `Ollama`, `Local`).
   - **Search cascade:** `Exa → Firecrawl → Tavily → Brave → DuckDuckGo HTML/Lite (explicit bot-gate detection + 5-min cooldown) → HN Algolia public API (direct primary URLs) → Google News public RSS → Wikipedia API (skipped for domain-scoped site: queries)`, with anchor-entity relevance filtering, deduplicated deep-scraping, degraded-mode signaling, and a zero-evidence stale-cutoff denial guard.

7. **Security, Key Hygiene & Privacy Invariants:**
   - Browser-entered keys are encrypted at rest (AES-GCM-256) and never written to disk or server logs.
   - Automatic key normalization strips pasted `export VAR=...`, `Authorization: Bearer ...`, quotes/backticks, and invisible Unicode characters; pre-flight format validation and live OpenRouter `/api/v1/key` checks catch cross-provider mismatches immediately in Provider Settings.
   - Server `.env` keys are never forwarded to client-chosen custom base URLs; all outbound fetches and redirect hops enforce SSRF protection against loopback, private, link-local, and metadata hosts.
   - Compact header status pills and sanitized error cards scrub secrets, internal org IDs, and provider upsell URLs.

---

## Getting Started

### Prerequisites

- **Bun** v1.2+ (recommended) or **Node.js** v22+ with **npm** v10+

### 1. Install & Configure

```bash
bun install
cp .env.example .env
```

Provide at least one model provider key in `.env` (or configure keys directly in **Provider Settings** in the browser UI, or use a local Ollama / LM Studio server). Search works keyless via the fallback cascade, or with optional `EXA_API_KEY`, `FIRECRAWL_API_KEY`, `TAVILY_API_KEY`, or `BRAVE_API_KEY` for full neural search and JS-rendered pricing pages.

### 2. Run Development Server

```bash
bun run dev
```

Open [http://localhost:3000](http://localhost:3000).

---

## Commands

*(All scripts work with `bun run <script>` or `npm run <script>`.)*

| Command | Description |
|---|---|
| `bun run dev` | Start development server on port 3000 (Turbopack) |
| `bun run test` | Run unit & integration test suite (Vitest) |
| `bun run eval` | Run 32-case regression suite, baseline diff, and generate JSON/MD/HTML reports |
| `bun run eval:e2e` | Run live E2E evals with human-calibrated LLM judge + claim verification |
| `bun run eval:capture` | Convert a failed case or persisted trace into a permanent regression test |
| `bun run bench:retrieval` | Reproducibly benchmark lexical vs hybrid retrieval (cold & warm cache) |
| `bun run bench:claims` | Audit claim verifier FAR, FRR, and 3×3 confusion matrix on 20 human-labelled examples |
| `bun run typecheck` | Run TypeScript type checking (`tsc --noEmit`) |
| `bun run lint` | Run ESLint check |
| `bun run build` | Build production Next.js bundle |
| `bun run start` | Start production server |

---

## Known Scope Boundaries

- Single-user local workspace (no multi-tenant auth layer).
- Local embeddings (`sift-semantic-hash-v1`) use feature hashing + 10 curated concept clusters rather than a neural transformer; swap in a neural embedding model before relying on open-domain paraphrase retrieval outside engineering/SaaS topics.
- On-demand claim verification is a fast URL/numeric + lexical/polarity heuristic (not general NLI); see the measured FAR/FRR audit above. Use calibrated model-assisted checks when high-recall semantic entailment is required.
- Durable execution guarantees **at-most-once persisted conversation rows** per `clientRequestId`, but **at-least-once upstream provider invocations** if the server crashes between sending the provider request and committing the completed reply to SQLite.
- Keyless search relies on public APIs/RSS when DuckDuckGo bot-gates an IP; configuring a free Exa, Firecrawl, Tavily, or Brave key in **Provider Settings → Live Web Search** gives the broadest general web and JS pricing-table coverage.

---

## License

MIT
