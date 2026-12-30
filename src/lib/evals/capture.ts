import fs from 'fs';
import path from 'path';
import type { EvalSeverity } from './types';

export interface RegressionCaptureInput {
  id?: string;
  name: string;
  severity?: EvalSeverity;
  kind: 'intent' | 'stale_cutoff_guard';
  prompt?: string;
  hasHistoricalDate?: boolean;
  modelDraft?: string;
  expected: Record<string, unknown>;
  sourceNote?: string;
}

/**
 * Append a failed production/development case as a permanent regression test
 * in the versioned dataset so the same failure cannot recur silently.
 */
export function captureRegressionCase(
  input: RegressionCaptureInput,
  datasetVersion = 'v1',
  datasetRoot = path.resolve(process.cwd(), 'evals/datasets')
): { filePath: string; caseId: string } {
  const filePath = path.join(datasetRoot, datasetVersion, 'regressions.json');
  fs.mkdirSync(path.dirname(filePath), { recursive: true });

  const existing: any[] = fs.existsSync(filePath)
    ? JSON.parse(fs.readFileSync(filePath, 'utf8'))
    : [];

  const caseId =
    input.id ||
    `reg-${Date.now()}-${input.name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .slice(0, 24)}`;

  const entry = {
    id: caseId,
    name: input.name,
    category: 'regression',
    severity: input.severity || 'high',
    kind: input.kind,
    prompt: input.prompt,
    hasHistoricalDate: input.hasHistoricalDate,
    modelDraft: input.modelDraft,
    expected: input.expected,
    capturedAt: new Date().toISOString(),
    sourceNote: input.sourceNote || 'Captured from failure investigation',
  };

  const idx = existing.findIndex((c) => c.id === caseId);
  if (idx >= 0) {
    existing[idx] = entry;
  } else {
    existing.push(entry);
  }

  fs.writeFileSync(filePath, JSON.stringify(existing, null, 2) + '\n');
  return { filePath, caseId };
}
