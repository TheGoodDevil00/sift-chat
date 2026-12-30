import fs from 'fs';
import path from 'path';
import type { EvalReport } from './types';

function pct(value: number): string {
  return `${(value * 100).toFixed(1)}%`;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function renderMarkdownReport(report: EvalReport): string {
  const lines: string[] = [
    `# Sift Evaluation Report — \`${report.siftVersion}\``,
    '',
    `- **Dataset:** \`${report.datasetVersion}\``,
    `- **Retrieval Mode:** \`${report.retrievalMode}\``,
    `- **Prompt Version:** \`${report.promptVersion}\``,
    `- **Generated:** ${report.generatedAt}`,
    `- **Overall:** **${report.passedCases}/${report.totalCases}** passed (${pct(report.metrics.overallPassRate)})`,
    '',
    '## Core Metrics',
    '',
    '| Metric | Score |' + (report.diff ? ' Delta vs Baseline |' : ''),
    '|---|---:|' + (report.diff ? '---:|' : ''),
  ];

  const metricRows: Array<[string, string, keyof typeof report.metrics]> = [
    ['Overall Task Pass Rate', pct(report.metrics.overallPassRate), 'overallPassRate'],
    ['Temporal Resolution Accuracy', pct(report.metrics.temporalResolutionAccuracy), 'temporalResolutionAccuracy'],
    ['Search Policy Compliance', pct(report.metrics.searchPolicyCompliance), 'searchPolicyCompliance'],
    ['Citation Validity', pct(report.metrics.citationValidity), 'citationValidity'],
    ['Citation Evidence-Support Rate', pct(report.metrics.citationEvidenceSupportRate), 'citationEvidenceSupportRate'],
    ['History Retrieval Precision', pct(report.metrics.historyRetrievalPrecision), 'historyRetrievalPrecision'],
    ['Answer Factuality', pct(report.metrics.answerFactuality), 'answerFactuality'],
    ['Provider Failure Rate (unhandled)', pct(report.metrics.providerFailureRate), 'providerFailureRate'],
  ];

  for (const [label, formatted, key] of metricRows) {
    if (report.diff) {
      const d = report.diff.metricDeltas[key];
      const deltaStr = d === undefined ? '—' : `${d >= 0 ? '+' : ''}${(d * 100).toFixed(1)}%`;
      lines.push(`| ${label} | ${formatted} | ${deltaStr} |`);
    } else {
      lines.push(`| ${label} | ${formatted} |`);
    }
  }

  if (report.diff) {
    lines.push(
      '',
      `## Version Comparison vs \`${report.diff.baselineVersion}\``,
      '',
      `- **Regressions:** ${report.diff.regressions.length}`,
      `- **Improvements:** ${report.diff.improvements.length}`
    );

    if (report.diff.improvements.length > 0) {
      lines.push('', '### Improvements');
      for (const imp of report.diff.improvements) {
        lines.push(`- **FIXED** \`${imp.id}\` (${imp.category}, ${imp.severity}): ${imp.name}`);
      }
    }

    if (report.diff.regressions.length > 0) {
      lines.push('', '### Regressions');
      for (const reg of report.diff.regressions) {
        lines.push(`- **REGRESSED** \`${reg.id}\` (${reg.category}, ${reg.severity}): ${reg.name}`);
      }
    }
  }

  lines.push('', '## Results by Category', '', '| Category | Passed | Total | Pass Rate |', '|---|---:|---:|---:|');
  for (const [cat, stats] of Object.entries(report.byCategory)) {
    lines.push(`| \`${cat}\` | ${stats.passed} | ${stats.total} | ${pct(stats.passRate)} |`);
  }

  const failures = report.cases.filter((c) => !c.passed);
  if (failures.length > 0) {
    lines.push('', '## Unresolved Failures', '');
    for (const f of failures) {
      lines.push(`### \`${f.id}\` — ${f.name} (${f.severity})`);
      for (const a of f.assertions.filter((x) => !x.passed)) {
        lines.push(`- FAIL: ${a.name} (expected \`${a.expected}\`, got \`${a.actual}\`)`);
      }
      lines.push('');
    }
  }

  return lines.join('\n') + '\n';
}

export function renderHtmlReport(report: EvalReport): string {
  const rows = report.cases
    .map((c) => {
      const badge = c.passed
        ? '<span style="background:#dcfce7;color:#166534;padding:2px 8px;border-radius:4px;font-weight:600">PASS</span>'
        : '<span style="background:#fee2e2;color:#991b1b;padding:2px 8px;border-radius:4px;font-weight:600">FAIL</span>';
      const failedAssertions = c.assertions
        .filter((a) => !a.passed)
        .map((a) => `${a.name} (exp: ${a.expected}, got: ${a.actual})`)
        .join('; ');
      return `<tr>
        <td><code>${escapeHtml(c.id)}</code></td>
        <td>${escapeHtml(c.name)}</td>
        <td><code>${escapeHtml(c.category)}</code></td>
        <td>${escapeHtml(c.severity)}</td>
        <td>${badge}</td>
        <td>${c.durationMs}ms</td>
        <td>${escapeHtml(failedAssertions || 'All assertions passed')}</td>
      </tr>`;
    })
    .join('\n');

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Sift Evaluation Report — ${escapeHtml(report.siftVersion)}</title>
  <style>
    body { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; margin: 32px; color: #111827; background: #fbfbfb; }
    h1 { font-size: 20px; margin-bottom: 4px; }
    .meta { color: #6b7280; font-size: 12px; margin-bottom: 20px; }
    .cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 12px; margin-bottom: 24px; }
    .card { background: #fff; border: 1px solid #e5e7eb; border-radius: 8px; padding: 12px; }
    .card .label { font-size: 11px; color: #6b7280; text-transform: uppercase; }
    .card .val { font-size: 22px; font-weight: 700; margin-top: 4px; }
    table { width: 100%; border-collapse: collapse; background: #fff; border: 1px solid #e5e7eb; font-size: 12px; }
    th, td { padding: 8px 10px; border-bottom: 1px solid #f3f4f6; text-align: left; }
    th { background: #f9fafb; text-transform: uppercase; font-size: 11px; color: #4b5563; }
  </style>
</head>
<body>
  <h1>Sift Evaluation Report — ${escapeHtml(report.siftVersion)}</h1>
  <div class="meta">Dataset: ${escapeHtml(report.datasetVersion)} · Retrieval: ${escapeHtml(report.retrievalMode)} · Prompt: ${escapeHtml(report.promptVersion)} · Generated: ${escapeHtml(report.generatedAt)}</div>
  <div class="cards">
    <div class="card"><div class="label">Overall Pass Rate</div><div class="val">${pct(report.metrics.overallPassRate)}</div></div>
    <div class="card"><div class="label">Temporal Accuracy</div><div class="val">${pct(report.metrics.temporalResolutionAccuracy)}</div></div>
    <div class="card"><div class="label">Search Compliance</div><div class="val">${pct(report.metrics.searchPolicyCompliance)}</div></div>
    <div class="card"><div class="label">Retrieval Precision</div><div class="val">${pct(report.metrics.historyRetrievalPrecision)}</div></div>
    <div class="card"><div class="label">Citation Validity</div><div class="val">${pct(report.metrics.citationValidity)}</div></div>
    <div class="card"><div class="label">Claim Evidence Rate</div><div class="val">${pct(report.metrics.citationEvidenceSupportRate)}</div></div>
    <div class="card"><div class="label">Regressions</div><div class="val">${report.metrics.regressionCount}</div></div>
  </div>
  <table>
    <thead><tr><th>ID</th><th>Case</th><th>Category</th><th>Severity</th><th>Result</th><th>Latency</th><th>Details</th></tr></thead>
    <tbody>${rows}</tbody>
  </table>
</body>
</html>`;
}

export function writeEvalReports(report: EvalReport, outputDir: string): {
  jsonPath: string;
  markdownPath: string;
  htmlPath: string;
} {
  fs.mkdirSync(outputDir, { recursive: true });
  const jsonPath = path.join(outputDir, 'latest.json');
  const markdownPath = path.join(outputDir, 'latest.md');
  const htmlPath = path.join(outputDir, 'latest.html');

  fs.writeFileSync(jsonPath, JSON.stringify(report, null, 2));
  fs.writeFileSync(markdownPath, renderMarkdownReport(report));
  fs.writeFileSync(htmlPath, renderHtmlReport(report));

  return { jsonPath, markdownPath, htmlPath };
}
