import { NextRequest, NextResponse } from 'next/server';
import { listExecutionTracesForConversation } from '@/lib/db/repositories/traces';
import { exportTraceAsOtlp } from '@/lib/telemetry/trace';

export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
  const { searchParams } = new URL(req.url);
  const conversationId = searchParams.get('conversationId');
  const format = searchParams.get('format') || 'json';

  if (!conversationId) {
    return NextResponse.json(
      { error: 'conversationId query parameter is required', code: 'INVALID_REQUEST' },
      { status: 400 }
    );
  }

  const traces = listExecutionTracesForConversation(conversationId, 30);
  if (format === 'otlp') {
    return NextResponse.json({
      traces: traces.map((t) => exportTraceAsOtlp(t)),
    });
  }

  return NextResponse.json({ traces });
}
