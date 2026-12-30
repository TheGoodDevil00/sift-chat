import { captureRegressionCase } from '../src/lib/evals/capture';
import { getExecutionTraceByMessageId } from '../src/lib/db/repositories/traces';
import { getMessage } from '../src/lib/db/repositories/messages';
import type { EvalSeverity } from '../src/lib/evals/types';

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

function main() {
  const args = parseArgs(process.argv.slice(2));
  const datasetVersion = args.dataset || 'v1';

  // Mode 1: Capture directly from a persisted message/trace ID in local SQLite
  if (args['message-id']) {
    const msg = getMessage(args['message-id']);
    if (!msg) {
      console.error(`Message not found in local database: ${args['message-id']}`);
      process.exit(1);
    }
    const trace = getExecutionTraceByMessageId(args['message-id']);
    const kind =
      args.kind === 'intent' ? 'intent' : 'stale_cutoff_guard';

    const saved = captureRegressionCase(
      {
        id: args.id,
        name: args.name || `Captured failure from message ${msg.id.slice(0, 8)}`,
        severity: (args.severity as EvalSeverity) || 'high',
        kind,
        modelDraft: kind === 'stale_cutoff_guard' ? msg.content : undefined,
        prompt: kind === 'intent' ? args.prompt || msg.content : undefined,
        expected:
          kind === 'stale_cutoff_guard'
            ? { shouldBlock: args['should-block'] !== 'false' }
            : {
                intent: args['expected-intent'] || 'volatile_current_fact',
                requiresSearch: args['requires-search'] !== 'false',
              },
        sourceNote: trace
          ? `Captured from trace ${trace.traceId} (${trace.provider}/${trace.model})`
          : `Captured from message ${msg.id}`,
      },
      datasetVersion
    );

    console.log(`Captured permanent regression case ${saved.caseId} -> ${saved.filePath}`);
    return;
  }

  // Mode 2: Capture from explicit CLI parameters
  const kind = args.kind as 'intent' | 'stale_cutoff_guard' | undefined;
  if (!kind || !args.name) {
    console.log(
      'Usage:\n' +
        '  npm run eval:capture -- --kind intent --name "..." --prompt "..." --expected-intent volatile_current_fact --requires-search true\n' +
        '  npm run eval:capture -- --kind stale_cutoff_guard --name "..." --draft "..." --should-block true\n' +
        '  npm run eval:capture -- --message-id <assistantMessageId> --name "..."'
    );
    process.exit(1);
  }

  const saved = captureRegressionCase(
    {
      id: args.id,
      name: args.name,
      severity: (args.severity as EvalSeverity) || 'high',
      kind,
      prompt: args.prompt,
      hasHistoricalDate: args['has-date'] === 'true',
      modelDraft: args.draft,
      expected:
        kind === 'stale_cutoff_guard'
          ? { shouldBlock: args['should-block'] !== 'false' }
          : {
              intent: args['expected-intent'] || 'volatile_current_fact',
              requiresSearch: args['requires-search'] !== 'false',
            },
      sourceNote: args.note || 'Captured via eval:capture CLI',
    },
    datasetVersion
  );

  console.log(`Captured permanent regression case ${saved.caseId} -> ${saved.filePath}`);
}

main();
