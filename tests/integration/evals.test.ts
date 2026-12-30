import { describe, it, expect, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { runEvaluationSuite, compareAgainstBaseline } from '@/lib/evals/runner';
import { renderMarkdownReport, renderHtmlReport } from '@/lib/evals/report';
import { captureRegressionCase } from '@/lib/evals/capture';

describe('Evaluation & Regression Framework', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('demonstrates measurable hybrid retrieval improvement over lexical baseline with zero regressions', () => {
    const lexical = runEvaluationSuite({
      datasetVersion: 'v1',
      siftVersion: 'v1-lexical',
      retrievalMode: 'lexical',
    });
    const hybrid = runEvaluationSuite({
      datasetVersion: 'v1',
      siftVersion: 'v2-hybrid',
      retrievalMode: 'hybrid',
    });

    const compared = compareAgainstBaseline(hybrid, lexical, 'in-memory-baseline.json');

    expect(hybrid.failedCases).toBe(0);
    expect(hybrid.metrics.overallPassRate).toBe(1);
    expect(compared.metrics.regressionCount).toBe(0);
    expect(compared.metrics.improvementCount).toBeGreaterThanOrEqual(1);
    expect(compared.diff?.metricDeltas.historyRetrievalPrecision).toBeGreaterThan(0);

    const md = renderMarkdownReport(compared);
    const html = renderHtmlReport(compared);
    expect(md).toContain('Version Comparison vs `v1-lexical`');
    expect(md).toContain('FIXED');
    expect(html).toContain('Sift Evaluation Report');
  });

  it('detects regressions when a previously passing case fails', () => {
    const baseline = runEvaluationSuite({ siftVersion: 'v-good', retrievalMode: 'hybrid' });
    const degraded = {
      ...baseline,
      siftVersion: 'v-bad',
      cases: baseline.cases.map((c, idx) => (idx === 0 ? { ...c, passed: false } : c)),
    };

    const diffed = compareAgainstBaseline(degraded, baseline, 'baseline.json');
    expect(diffed.metrics.regressionCount).toBe(1);
    expect(diffed.diff?.regressions[0].id).toBe(baseline.cases[0].id);
  });

  it('captures a failed case into a permanent versioned regression dataset', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sift-eval-capture-'));
    tempDirs.push(tmpRoot);

    const saved = captureRegressionCase(
      {
        id: 'reg-test-01',
        name: 'Pricing lookup must enforce search',
        severity: 'critical',
        kind: 'intent',
        prompt: 'What is the current API pricing for Model Z?',
        expected: { intent: 'current_research', requiresSearch: true },
      },
      'v1',
      tmpRoot
    );

    expect(fs.existsSync(saved.filePath)).toBe(true);
    const entries = JSON.parse(fs.readFileSync(saved.filePath, 'utf8'));
    expect(entries).toHaveLength(1);
    expect(entries[0].id).toBe('reg-test-01');
    expect(entries[0].category).toBe('regression');
  });
});
