import { randomUUID } from 'crypto';
import type Database from 'better-sqlite3';
import { getDb } from '../client';
import type { ClaimVerificationSummary } from '@/lib/citations/claim-verifier';

export function saveClaimVerification(
  messageId: string,
  report: ClaimVerificationSummary,
  dbInstance?: Database.Database
): void {
  const db = dbInstance || getDb();
  const summaryMeta = {
    totalClaims: report.totalClaims,
    supportedCount: report.supportedCount,
    contradictedCount: report.contradictedCount,
    insufficientCount: report.insufficientCount,
    flaggedCount: report.flaggedCount,
    evidenceSupportRate: report.evidenceSupportRate,
    overallState: report.overallState,
  };

  db.prepare(`
    INSERT INTO claim_verifications (
      id, message_id, verifier_version, status, summary_json, claims_json, verified_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(message_id) DO UPDATE SET
      verifier_version = excluded.verifier_version,
      status = excluded.status,
      summary_json = excluded.summary_json,
      claims_json = excluded.claims_json,
      verified_at = excluded.verified_at
  `).run(
    randomUUID(),
    messageId,
    report.verifierVersion,
    report.overallState,
    JSON.stringify(summaryMeta),
    JSON.stringify(report.claims),
    report.verifiedAt
  );
}

export function getClaimVerification(
  messageId: string,
  dbInstance?: Database.Database
): ClaimVerificationSummary | null {
  const db = dbInstance || getDb();
  const row = db
    .prepare(
      `SELECT verifier_version, status, summary_json, claims_json, verified_at
       FROM claim_verifications
       WHERE message_id = ?`
    )
    .get(messageId) as
    | {
        verifier_version: string;
        status: string;
        summary_json: string;
        claims_json: string;
        verified_at: string;
      }
    | undefined;

  if (!row) return null;

  try {
    const summary = JSON.parse(row.summary_json);
    const claims = JSON.parse(row.claims_json);
    return {
      verifierVersion: row.verifier_version,
      totalClaims: summary.totalClaims ?? claims.length,
      supportedCount: summary.supportedCount ?? 0,
      contradictedCount: summary.contradictedCount ?? 0,
      insufficientCount: summary.insufficientCount ?? 0,
      flaggedCount: summary.flaggedCount ?? 0,
      evidenceSupportRate: summary.evidenceSupportRate ?? 0,
      overallState: summary.overallState || row.status,
      claims,
      verifiedAt: row.verified_at,
    };
  } catch {
    return null;
  }
}
