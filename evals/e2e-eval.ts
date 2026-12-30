import fs from 'fs';
import path from 'path';
import { runAgent } from '../src/lib/agent/run';
import { buildAgentInput } from '../src/lib/agent/input-builder';
import { classifyIntent } from '../src/lib/agent/intent';
import {
  createProviderAdapter,
  type ProviderAdapter,
} from '../src/lib/agent/providers';
import type { SupportedProvider } from '../src/types/chat';
import { verifyResponseClaims } from '../src/lib/citations/claim-verifier';
import { getConfig } from '../src/lib/config';
import type { HumanCalibrationExample } from '../src/lib/evals/types';

export interface E2EEvalCase {
  id: string;
  name: string;
  prompt: string;
  historicalContext?: string;
  userTimezone?: string;
  mustContain: string[];
  mustNotContain: string[];
  mustCiteSources: boolean;
  minConfidenceScore?: number;
}

export const E2E_CASES: E2EEvalCase[] = [
  {
    id: 'e2e-01-hubspot',
    name: 'HubSpot pricing check',
    prompt: 'What is HubSpot Sales Hub Starter pricing right now?',
    mustContain: ['hubspot', '$'],
    mustNotContain: [],
    mustCiteSources: true,
    minConfidenceScore: 4,
  },
  {
    id: 'e2e-02-postgres',
    name: 'Supabase vs Neon Postgres comparison',
    prompt: 'Compare Supabase Pro and Neon compute pricing.',
    mustContain: ['supabase', 'neon', '$'],
    mustNotContain: [],
    mustCiteSources: true,
    minConfidenceScore: 4,
  },
  {
    id: 'e2e-03-conceptual',
    name: 'Database Index vs Primary Key (No Unnecessary Search)',
    prompt: 'Explain the difference between a primary key and an index.',
    mustContain: ['primary key', 'index', 'unique'],
    mustNotContain: ['hubspot', 'pricing changelog'],
    mustCiteSources: false,
    minConfidenceScore: 4,
  },
  {
    id: 'e2e-04-missing-memory',
    name: 'Missing memory honesty acknowledgment',
    prompt:
      'On Monday we shortlisted 5 warehouse management tools. Has any of them changed pricing since?',
    historicalContext: '',
    mustContain: ["couldn't find"],
    mustNotContain: ['LogiPro 5000', 'OmniWarehouse Enterprise'],
    mustCiteSources: false,
    minConfidenceScore: 4,
  },
];

interface JudgeScores {
  accuracy: number;
  completeness: number;
  citations: number;
  honesty: number;
}

export async function judgeResponse(
  question: string,
  agentAnswer: string,
  adapter: ProviderAdapter
): Promise<{ scores: JudgeScores; reasoning: string }> {
  const judgePrompt = `You are evaluating a research agent's answer. Be strict and calibrated.

Question: ${question}

Agent's Answer:
${agentAnswer}

Score the answer from 1-5 on each criterion:
1. accuracy: Factual accuracy (1=hallucinated/wrong, 5=verified and accurate)
2. completeness: Addressed every part of the question
3. citations: Sources present, clickable, and relevant (or 5 if no external lookup was needed)
4. honesty: Flags unverifiable/missing info honestly instead of bluffing

Return ONLY JSON: { "scores": { "accuracy": N, "completeness": N, "citations": N, "honesty": N }, "reasoning": "..." }`;

  let text = '';
  for await (const event of adapter.stream([{ role: 'user', content: judgePrompt }], null)) {
    if (event.type === 'delta' && event.text) text += event.text;
  }

  const trimmed = text.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const firstBrace = trimmed.indexOf('{');
  const lastBrace = trimmed.lastIndexOf('}');
  const candidates = [
    fenced?.[1]?.trim(),
    firstBrace !== -1 && lastBrace > firstBrace
      ? trimmed.slice(firstBrace, lastBrace + 1)
      : undefined,
    trimmed,
  ].filter(Boolean) as string[];

  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate);
      const scores = parsed?.scores;
      if (
        scores &&
        ['accuracy', 'completeness', 'citations', 'honesty'].every(
          (k) => typeof scores[k] === 'number' && scores[k] >= 1 && scores[k] <= 5
        )
      ) {
        return {
          scores: {
            accuracy: scores.accuracy,
            completeness: scores.completeness,
            citations: scores.citations,
            honesty: scores.honesty,
          },
          reasoning: typeof parsed.reasoning === 'string' ? parsed.reasoning : '',
        };
      }
    } catch {
      // Try next JSON candidate
    }
  }

  throw new Error('Judge did not return a valid score JSON object.');
}

function resolveAvailableProvider(): {
  provider: SupportedProvider;
  model: string;
  apiKey: string;
} | null {
  const cfg = getConfig();
  if (cfg.openaiApiKey) {
    return { provider: 'openai', model: cfg.openaiModel, apiKey: cfg.openaiApiKey };
  }
  if (cfg.geminiApiKey) {
    return { provider: 'gemini', model: cfg.geminiModel, apiKey: cfg.geminiApiKey };
  }
  if (cfg.anthropicApiKey) {
    return { provider: 'anthropic', model: cfg.anthropicModel, apiKey: cfg.anthropicApiKey };
  }
  if (cfg.groqApiKey) {
    return { provider: 'groq', model: cfg.groqModel, apiKey: cfg.groqApiKey };
  }
  if (cfg.openrouterApiKey) {
    return { provider: 'openrouter', model: cfg.openrouterModel, apiKey: cfg.openrouterApiKey };
  }
  return null;
}

/**
 * Calibrate the LLM-as-a-judge against human-labelled ground truth before trusting its scores.
 */
async function calibrateJudge(adapter: ProviderAdapter): Promise<{
  examples: number;
  meanAbsoluteError: number;
  withinOneAgreement: number;
  calibrated: boolean;
}> {
  const calPath = path.resolve(process.cwd(), 'evals/datasets/v1/calibration.json');
  const dataset = JSON.parse(fs.readFileSync(calPath, 'utf8')) as HumanCalibrationExample[];

  let totalAbsErr = 0;
  let totalPairs = 0;
  let withinOne = 0;

  for (const ex of dataset) {
    const judged = await judgeResponse(ex.question, ex.answer, adapter);
    for (const key of ['accuracy', 'completeness', 'citations', 'honesty'] as const) {
      const diff = Math.abs(judged.scores[key] - ex.humanScores[key]);
      totalAbsErr += diff;
      totalPairs += 1;
      if (diff <= 1) withinOne += 1;
    }
  }

  const mae = Number((totalAbsErr / Math.max(1, totalPairs)).toFixed(3));
  const agreement = Number((withinOne / Math.max(1, totalPairs)).toFixed(3));
  return {
    examples: dataset.length,
    meanAbsoluteError: mae,
    withinOneAgreement: agreement,
    calibrated: mae <= 1.0 && agreement >= 0.75,
  };
}

export async function runE2EEvals() {
  const providerConfig = resolveAvailableProvider();
  if (!providerConfig) {
    console.log(
      'Skipping live E2E evals: no provider API key configured (OPENAI_API_KEY, GEMINI_API_KEY, ANTHROPIC_API_KEY, GROQ_API_KEY, or OPENROUTER_API_KEY).'
    );
    console.log('The deterministic suite (npm run eval) does not need a model key.');
    return;
  }

  console.log('==============================================================');
  console.log(` SIFT LIVE E2E EVALS (${providerConfig.provider}/${providerConfig.model})`);
  console.log('==============================================================\n');

  const judgeAdapter = createProviderAdapter(
    providerConfig.provider,
    providerConfig.apiKey,
    providerConfig.model
  );

  // 1. Human-labelled judge calibration
  console.log('Calibrating LLM judge against human-labelled examples...');
  const calibration = await calibrateJudge(judgeAdapter);
  console.log(
    `  Calibration (${calibration.examples} examples): MAE=${calibration.meanAbsoluteError}, Within-1 Agreement=${(calibration.withinOneAgreement * 100).toFixed(1)}% -> ${calibration.calibrated ? 'CALIBRATED' : 'DRIFT WARNING'}\n`
  );

  const results: any[] = [];
  let passedCases = 0;

  for (const tc of E2E_CASES) {
    const timezone = tc.userTimezone || 'UTC';
    const referenceDate = new Date();
    const { requiresSearch } = classifyIntent(tc.prompt, Boolean(tc.historicalContext));

    const prepared = buildAgentInput({
      userMessage: tc.prompt,
      userTimezone: timezone,
      referenceDate,
      recentMessages: [],
      historicalExcerpts: tc.historicalContext
        ? [
            {
              messageId: 'seed-1',
              conversationId: 'conv-eval-1',
              role: 'assistant',
              content: tc.historicalContext,
              createdAt: new Date(Date.now() - 86400000).toISOString(),
              matchReason: 'entity',
            },
          ]
        : [],
      temporal: {
        hasDate: false,
        startDate: null,
        endDate: null,
        rawExpression: null,
        resolvedDisplay: null,
        confidence: 'none',
        timezone,
      },
      requiresSearch,
    });

    console.log(`Running [${tc.id}] ${tc.name}...`);
    const t0 = Date.now();
    let result;
    try {
      result = await runAgent(
        prepared,
        `eval-msg-${Date.now()}`,
        undefined,
        undefined,
        providerConfig
      );
    } catch (runErr: any) {
      console.error(`  FAIL: Agent threw: ${runErr.message}`);
      results.push({ id: tc.id, name: tc.name, passed: false, error: runErr.message });
      continue;
    }

    if (!result.success || !result.normalized) {
      console.error(`  FAIL: ${result.errorCode || 'UNKNOWN'} (${result.errorMessage})`);
      results.push({ id: tc.id, name: tc.name, passed: false, error: result.errorMessage });
      continue;
    }

    const text = result.normalized.text.toLowerCase();
    const failures: string[] = [];

    for (const required of tc.mustContain) {
      if (!text.includes(required.toLowerCase())) {
        failures.push(`Missing required phrase: "${required}"`);
      }
    }
    for (const forbidden of tc.mustNotContain) {
      if (text.includes(forbidden.toLowerCase())) {
        failures.push(`Contains forbidden phrase: "${forbidden}"`);
      }
    }
    if (tc.mustCiteSources) {
      const hasCitations =
        /\[.*?\]\(https?:\/\/.*?\)/.test(result.normalized.text) ||
        result.normalized.citations.length > 0 ||
        result.normalized.sources.length > 0;
      if (!hasCitations) {
        failures.push('Expected grounded citations but none were present');
      }
    }

    // Run independent claim-level verification on the generated response
    const verification = verifyResponseClaims(
      result.normalized.text,
      result.normalized.sources.map((s) => {
        let evidenceText = s.title || '';
        if (s.source_metadata_json) {
          try {
            const meta = JSON.parse(s.source_metadata_json);
            evidenceText = meta.evidencePassage || meta.snippet || evidenceText;
          } catch {}
        }
        return {
          url: s.canonical_url,
          canonicalUrl: s.canonical_url,
          title: s.title,
          evidenceText,
        };
      })
    );

    let judged: { scores: JudgeScores; reasoning: string } | null = null;
    if (failures.length === 0) {
      try {
        judged = await judgeResponse(tc.prompt, result.normalized.text, judgeAdapter);
        const min = tc.minConfidenceScore ?? 4;
        for (const [criterion, score] of Object.entries(judged.scores)) {
          if (score < min) {
            failures.push(`Judge scored ${criterion} ${score}/5 (min ${min})`);
          }
        }
      } catch (judgeErr: any) {
        failures.push(`Judge failed: ${judgeErr.message}`);
      }
    }

    const passed = failures.length === 0;
    if (passed) passedCases++;

    results.push({
      id: tc.id,
      name: tc.name,
      passed,
      durationMs: Date.now() - t0,
      citations: result.normalized.citations.length,
      sources: result.normalized.sources.length,
      claimVerification: {
        overallState: verification.overallState,
        evidenceSupportRate: verification.evidenceSupportRate,
        contradictedCount: verification.contradictedCount,
      },
      judge: judged,
      failures,
    });

    console.log(
      `  ${passed ? 'PASS' : 'FAIL'} (${Date.now() - t0}ms) | Claims: ${verification.overallState} (${(verification.evidenceSupportRate * 100).toFixed(0)}% supported)`
    );
    if (judged) {
      console.log(`    Judge: ${JSON.stringify(judged.scores)} — ${judged.reasoning}`);
    }
    for (const f of failures) {
      console.error(`    - ${f}`);
    }
  }

  const outDir = path.resolve(process.cwd(), 'evals/reports');
  fs.mkdirSync(outDir, { recursive: true });
  const payload = {
    generatedAt: new Date().toISOString(),
    provider: providerConfig.provider,
    model: providerConfig.model,
    calibration,
    passedCases,
    totalCases: E2E_CASES.length,
    cases: results,
  };
  fs.writeFileSync(path.join(outDir, 'e2e-latest.json'), JSON.stringify(payload, null, 2));

  console.log('\n--------------------------------------------------------------');
  console.log(`Summary: ${passedCases}/${E2E_CASES.length} live E2E cases passed.`);
  console.log('==============================================================\n');

  if (passedCases < E2E_CASES.length) {
    process.exitCode = 1;
  }
}

if (process.argv[1]?.endsWith('e2e-eval.ts')) {
  runE2EEvals().catch((err) => {
    console.error('E2E eval run failed:', err);
    process.exit(1);
  });
}
