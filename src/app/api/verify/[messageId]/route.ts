import { NextRequest, NextResponse } from 'next/server';
import { getMessage, getMessageSources } from '@/lib/db/repositories/messages';
import {
  getClaimVerification,
  saveClaimVerification,
} from '@/lib/db/repositories/verifications';
import {
  verifyResponseClaims,
  type SourceEvidenceRecord,
} from '@/lib/citations/claim-verifier';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

function extractEvidenceText(source: {
  title?: string | null;
  source_metadata_json?: string | null;
}): string {
  if (!source.source_metadata_json) return source.title || '';
  try {
    const meta = JSON.parse(source.source_metadata_json);
    return (
      meta.evidencePassage ||
      meta.extractedContent ||
      meta.snippet ||
      source.title ||
      ''
    );
  } catch {
    return source.title || '';
  }
}

export async function GET(
  _req: NextRequest,
  context: { params: Promise<{ messageId: string }> }
) {
  const { messageId } = await context.params;
  const cached = getClaimVerification(messageId);
  if (!cached) {
    return NextResponse.json(
      { error: 'No verification report generated for this message yet', code: 'NOT_VERIFIED' },
      { status: 404 }
    );
  }
  return NextResponse.json({ verification: cached });
}

export async function POST(
  _req: NextRequest,
  context: { params: Promise<{ messageId: string }> }
) {
  const { messageId } = await context.params;
  const msg = getMessage(messageId);

  if (!msg || msg.role !== 'assistant') {
    return NextResponse.json(
      { error: 'Assistant message not found', code: 'MESSAGE_NOT_FOUND' },
      { status: 404 }
    );
  }

  const sources = getMessageSources(messageId);
  const evidenceRecords: SourceEvidenceRecord[] = sources.map((s) => ({
    url: s.url,
    canonicalUrl: s.canonical_url,
    title: s.title,
    evidenceText: extractEvidenceText(s),
  }));

  const report = verifyResponseClaims(msg.content, evidenceRecords);
  saveClaimVerification(messageId, report);

  return NextResponse.json({ verification: report });
}
