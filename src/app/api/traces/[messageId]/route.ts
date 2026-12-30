import { NextRequest, NextResponse } from 'next/server';
import { getExecutionTraceByMessageId } from '@/lib/db/repositories/traces';
import { exportTraceAsOtlp } from '@/lib/telemetry/trace';

export const dynamic = 'force-dynamic';

export async function GET(
  req: NextRequest,
  context: { params: Promise<{ messageId: string }> }
) {
  const { messageId } = await context.params;
  const { searchParams } = new URL(req.url);
  const format = searchParams.get('format') || 'json';

  const trace = getExecutionTraceByMessageId(messageId);
  if (!trace) {
    return NextResponse.json(
      { error: 'Execution trace not found for this message', code: 'TRACE_NOT_FOUND' },
      { status: 404 }
    );
  }

  if (format === 'otlp') {
    return NextResponse.json(exportTraceAsOtlp(trace));
  }

  return NextResponse.json({ trace });
}
