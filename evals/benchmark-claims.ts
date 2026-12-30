import fs from 'fs';
import path from 'path';
import {
  verifyResponseClaims,
  CLAIM_VERIFIER_VERSION,
  type AggregateSupportState,
} from '../src/lib/citations/claim-verifier';

interface AuditCase {
  id: string;
  difficulty: 'standard' | 'adversarial';
  humanLabel: AggregateSupportState;
  category: string;
  claim: string;
  sourceUrl: string;
  passage: string;
}

export interface ClaimAuditReport {
  verifierVersion: string;
  datasetPath: string;
  totalExamples: number;
  exactAccuracy: number;
  standardAccuracy: number;
  adversarialAccuracy: number;
  /** Fraction of non-SUPPORTED examples (CONTRADICTED or INSUFFICIENT) erroneously predicted as SUPPORTED */
  falseAcceptanceRate: number;
  falseAcceptanceCount: number;
  nonSupportedTotal: number;
  /** Fraction of truly SUPPORTED examples erroneously rejected as INSUFFICIENT or CONTRADICTED */
  falseRejectionRate: number;
  falseRejectionCount: number;
  supportedTotal: number;
  confusionMatrix: Record<AggregateSupportState, Record<AggregateSupportState, number>>;
  misclassifications: Array<{
    id: string;
    difficulty: string;
    category: string;
    humanLabel: AggregateSupportState;
    predicted: AggregateSupportState;
    reason: string;
  }>;
}

export function runClaimVerificationAudit(): ClaimAuditReport {
  const datasetPath = path.resolve(process.cwd(), 'evals/datasets/v1/claim-verification-audit.json');
  const cases: AuditCase[] = JSON.parse(fs.readFileSync(datasetPath, 'utf-8'));

  const confusionMatrix: Record<AggregateSupportState, Record<AggregateSupportState, number>> = {
    SUPPORTED: { SUPPORTED: 0, CONTRADICTED: 0, INSUFFICIENT: 0 },
    CONTRADICTED: { SUPPORTED: 0, CONTRADICTED: 0, INSUFFICIENT: 0 },
    INSUFFICIENT: { SUPPORTED: 0, CONTRADICTED: 0, INSUFFICIENT: 0 },
  };

  let exactMatches = 0;
  let stdTotal = 0;
  let stdCorrect = 0;
  let advTotal = 0;
  let advCorrect = 0;

  let supportedTotal = 0;
  let falseRejectionCount = 0;
  let nonSupportedTotal = 0;
  let falseAcceptanceCount = 0;

  const misclassifications: ClaimAuditReport['misclassifications'] = [];

  for (const c of cases) {
    const res = verifyResponseClaims(c.claim, [
      { url: c.sourceUrl, title: c.category, evidenceText: c.passage },
    ]);
    const predicted: AggregateSupportState = res.claims[0]?.verification.state ?? res.overallState;
    const reason = res.claims[0]?.verification.reason ?? 'No claim extracted';

    confusionMatrix[c.humanLabel][predicted] += 1;

    const correct = predicted === c.humanLabel;
    if (correct) exactMatches++;
    if (c.difficulty === 'standard') {
      stdTotal++;
      if (correct) stdCorrect++;
    } else {
      advTotal++;
      if (correct) advCorrect++;
    }

    if (c.humanLabel === 'SUPPORTED') {
      supportedTotal++;
      if (predicted !== 'SUPPORTED') falseRejectionCount++;
    } else {
      nonSupportedTotal++;
      if (predicted === 'SUPPORTED') falseAcceptanceCount++;
    }

    if (!correct) {
      misclassifications.push({
        id: c.id,
        difficulty: c.difficulty,
        category: c.category,
        humanLabel: c.humanLabel,
        predicted,
        reason,
      });
    }
  }

  const pct = (n: number, d: number) => (d > 0 ? Number((n / d).toFixed(3)) : 0);

  return {
    verifierVersion: CLAIM_VERIFIER_VERSION,
    datasetPath: 'evals/datasets/v1/claim-verification-audit.json',
    totalExamples: cases.length,
    exactAccuracy: pct(exactMatches, cases.length),
    standardAccuracy: pct(stdCorrect, stdTotal),
    adversarialAccuracy: pct(advCorrect, advTotal),
    falseAcceptanceRate: pct(falseAcceptanceCount, nonSupportedTotal),
    falseAcceptanceCount,
    nonSupportedTotal,
    falseRejectionRate: pct(falseRejectionCount, supportedTotal),
    falseRejectionCount,
    supportedTotal,
    confusionMatrix,
    misclassifications,
  };
}

if (process.argv[1]?.endsWith('benchmark-claims.ts')) {
  const report = runClaimVerificationAudit();
  const reportsDir = path.resolve(process.cwd(), 'evals/reports');
  fs.mkdirSync(reportsDir, { recursive: true });
  fs.writeFileSync(
    path.join(reportsDir, 'claim-verification-audit.json'),
    JSON.stringify(report, null, 2)
  );

  const cm = report.confusionMatrix;
  const md = [
    `# Claim Verifier Audit (\`${report.verifierVersion}\`)`,
    '',
    `- **Dataset:** \`${report.datasetPath}\` (${report.totalExamples} human-labelled claims: 12 standard + 8 adversarial NLI edge cases)`,
    `- **3-Class Exact Accuracy:** ${(report.exactAccuracy * 100).toFixed(1)}% (Standard: ${(report.standardAccuracy * 100).toFixed(1)}%, Adversarial: ${(report.adversarialAccuracy * 100).toFixed(1)}%)`,
    `- **False-Acceptance Rate (FAR):** ${(report.falseAcceptanceRate * 100).toFixed(1)}% (${report.falseAcceptanceCount}/${report.nonSupportedTotal} non-supported claims erroneously marked \`SUPPORTED\`)`,
    `- **False-Rejection Rate (FRR):** ${(report.falseRejectionRate * 100).toFixed(1)}% (${report.falseRejectionCount}/${report.supportedTotal} supported claims erroneously rejected)`,
    '',
    '## Confusion Matrix (Rows = Human Label, Columns = Verifier Prediction)',
    '',
    '| Human \\ Predicted | SUPPORTED | CONTRADICTED | INSUFFICIENT |',
    '|---|---:|---:|---:|',
    `| **SUPPORTED** | ${cm.SUPPORTED.SUPPORTED} | ${cm.SUPPORTED.CONTRADICTED} | ${cm.SUPPORTED.INSUFFICIENT} |`,
    `| **CONTRADICTED** | ${cm.CONTRADICTED.SUPPORTED} | ${cm.CONTRADICTED.CONTRADICTED} | ${cm.CONTRADICTED.INSUFFICIENT} |`,
    `| **INSUFFICIENT** | ${cm.INSUFFICIENT.SUPPORTED} | ${cm.INSUFFICIENT.CONTRADICTED} | ${cm.INSUFFICIENT.INSUFFICIENT} |`,
    '',
    '## Known Heuristic Misclassifications',
    ...report.misclassifications.map(
      (m) => `- \`${m.id}\` (${m.difficulty} / ${m.category}): human=\`${m.humanLabel}\`, predicted=\`${m.predicted}\` — ${m.reason}`
    ),
    '',
  ].join('\n');

  fs.writeFileSync(path.join(reportsDir, 'claim-verification-audit.md'), md);
  console.log(md);
}
