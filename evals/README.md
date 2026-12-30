# Sift Evaluation, Benchmarking & Audit Framework

Versioned evaluation datasets, baseline regression diffs, reproducible retrieval benchmarks, claim-verifier FAR/FRR audits, and calibrated LLM-as-a-judge live checks.

## Datasets (`evals/datasets/v1/`)

| Dataset File | Scope |
|---|---|
| `temporal.json` | 6 cases — relative dates, DST/timezone boundaries, negative date detection |
| `retrieval.json` | 6 cases — multi-turn recall, 25-message noise resilience, paraphrase retrieval, budget caps |
| `intent-and-policy.json` | 5 cases — intent classification, mandatory search policy, zero-evidence denial guard |
| `citations-and-claims.json` | 6 cases — grounded URL audit + 4 standard claim-verification checks |
| `security-and-resilience.json` | 6 cases — prompt-injection isolation, SSRF endpoint checks, provider error handling |
| `regressions.json` | Permanent regression cases captured from production/development failures |
| `claim-verification-audit.json` | Separate **20-example** human-labelled audit (12 standard + 8 adversarial NLI edge cases) measuring FAR, FRR, and 3×3 confusion matrix |
| `calibration.json` | Human-labelled ground truth for calibrating offline LLM-as-a-judge MAE and agreement |

## Commands

```bash
# Run 32-case regression suite & compare against saved baseline (writes JSON/MD/HTML to evals/reports/)
bun run eval

# Run against lexical-only retrieval mode for A/B comparison
bun run eval -- --mode lexical --version v1-lexical

# Save a new baseline snapshot
bun run eval -- --mode lexical --version v1-lexical --save-baseline evals/baselines/v1-lexical-baseline.json

# Run reproducible lexical vs hybrid retrieval benchmark (9 queries, cold & warm cache, full metadata)
bun run bench:retrieval

# Audit claim verifier FAR, FRR, and confusion matrix on 20 human-labelled examples
bun run bench:claims

# Convert a failed case or persisted execution trace into a permanent regression test
bun run eval:capture -- --kind intent --name "New model release search" --prompt "What is the pricing for FooModel 5?" --expected-intent volatile_current_fact --requires-search true

# Run live provider E2E evals with human-calibrated LLM judge + claim verification
bun run eval:e2e
```
