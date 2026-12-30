import fs from 'fs';
import path from 'path';
import { runEvaluationSuite } from '../src/lib/evals/runner';
import { writeEvalReports } from '../src/lib/evals/report';
import type { RetrievalMode } from '../src/lib/history/retrieve';

function parseArgs(argv: string[]) {
  const args: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token.startsWith('--')) {
      const key = token.slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith('--')) {
        args[key] = next;
        i++;
      } else {
        args[key] = 'true';
      }
    }
  }
  return args;
}

function pct(n: number): string {
  return `${(n * 100).toFixed(1)}%`;
}

function deltaPct(n: number | undefined): string {
  if (n === undefined) return '';
  const sign = n >= 0 ? '+' : '';
  return ` (${sign}${(n * 100).toFixed(1)}%)`;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const datasetVersion = args.dataset || 'v1';
  const retrievalMode: RetrievalMode =
    args.mode === 'lexical' ? 'lexical' : 'hybrid';
  const siftVersion = args.version || (retrievalMode === 'lexical' ? 'v1-lexical' : 'v2-hybrid');
  const outputDir = path.resolve(process.cwd(), args.out || 'evals/reports');

  const defaultBaseline = path.resolve(
    process.cwd(),
    'evals/baselines/v1-lexical-baseline.json'
  );
  const baselinePath =
    args.baseline === 'none'
      ? undefined
      : args.baseline
        ? path.resolve(process.cwd(), args.baseline)
        : !args['save-baseline'] && fs.existsSync(defaultBaseline)
          ? defaultBaseline
          : undefined;

  const report = runEvaluationSuite({
    datasetVersion,
    siftVersion,
    retrievalMode,
    baselinePath,
  });

  if (args['save-baseline']) {
    const savePath = path.resolve(process.cwd(), args['save-baseline']);
    fs.mkdirSync(path.dirname(savePath), { recursive: true });
    fs.writeFileSync(savePath, JSON.stringify(report, null, 2) + '\n');
    console.log(`Saved evaluation baseline to ${savePath}`);
  }

  const paths = writeEvalReports(report, outputDir);

  console.log('==============================================================');
  console.log(` SIFT EVALUATION & REGRESSION REPORT (${report.siftVersion})`);
  console.log('==============================================================');
  console.log(
    `Dataset: ${report.datasetVersion} | Retrieval: ${report.retrievalMode} | Prompt: ${report.promptVersion}`
  );
  console.log(
    `Overall: ${report.passedCases}/${report.totalCases} passed (${pct(report.metrics.overallPassRate)})${deltaPct(report.diff?.metricDeltas.overallPassRate)}\n`
  );

  const m = report.metrics;
  const d = report.diff?.metricDeltas;
  console.log('Core Metrics:');
  console.log(`  Temporal Resolution Accuracy : ${pct(m.temporalResolutionAccuracy)}${deltaPct(d?.temporalResolutionAccuracy)}`);
  console.log(`  Search Policy Compliance     : ${pct(m.searchPolicyCompliance)}${deltaPct(d?.searchPolicyCompliance)}`);
  console.log(`  History Retrieval Precision  : ${pct(m.historyRetrievalPrecision)}${deltaPct(d?.historyRetrievalPrecision)}`);
  console.log(`  Citation Validity            : ${pct(m.citationValidity)}${deltaPct(d?.citationValidity)}`);
  console.log(`  Claim Evidence-Support Rate  : ${pct(m.citationEvidenceSupportRate)}${deltaPct(d?.citationEvidenceSupportRate)}`);
  console.log(`  Answer Factuality            : ${pct(m.answerFactuality)}`);
  console.log(`  Provider Failure Rate        : ${pct(m.providerFailureRate)}`);

  if (report.diff) {
    console.log(
      `\nBaseline Diff vs ${report.diff.baselineVersion}: +${report.diff.improvements.length} improvements, ${report.diff.regressions.length} regressions`
    );
    for (const imp of report.diff.improvements) {
      console.log(`  [IMPROVED]  ${imp.id} (${imp.category}): ${imp.name}`);
    }
    for (const reg of report.diff.regressions) {
      console.log(`  [REGRESSED] ${reg.id} (${reg.category}, ${reg.severity}): ${reg.name}`);
    }
  }

  console.log('\nBy Category:');
  for (const [cat, stats] of Object.entries(report.byCategory)) {
    console.log(`  ${cat.padEnd(24)} ${String(stats.passed).padStart(2)}/${String(stats.total).padEnd(2)} (${pct(stats.passRate)})`);
  }

  const failures = report.cases.filter((c) => !c.passed);
  if (failures.length > 0) {
    console.log('\nUnresolved Failures:');
    for (const f of failures) {
      const reasons = f.assertions
        .filter((a) => !a.passed)
        .map((a) => `${a.name} [exp=${a.expected}, got=${a.actual}]`)
        .join('; ');
      console.log(`  [FAIL] ${f.id} (${f.severity}): ${f.name} -> ${reasons}`);
    }
  }

  console.log('\nReports written:');
  console.log(`  JSON     : ${paths.jsonPath}`);
  console.log(`  Markdown : ${paths.markdownPath}`);
  console.log(`  HTML     : ${paths.htmlPath}`);
  console.log('==============================================================\n');

  if (!args['save-baseline'] && (report.failedCases > 0 || report.metrics.regressionCount > 0)) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('Evaluation run failed:', err);
  process.exit(1);
});
