'use client';

import React, { useEffect, useState, useCallback } from 'react';
import type { ExecutionTrace } from '@/lib/telemetry/trace';
import type { ClaimVerificationSummary } from '@/lib/citations/claim-verifier';

interface ExecutionInspectorDrawerProps {
  messageId: string | null;
  onClose: () => void;
}

function formatMs(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  return `${(ms / 1000).toFixed(2)}s`;
}

function stageColor(stage: string): string {
  if (stage.startsWith('model.')) return 'bg-orange-500';
  if (stage.startsWith('tool.')) return 'bg-blue-500';
  if (stage.startsWith('history.') || stage.startsWith('temporal.')) return 'bg-emerald-500';
  if (stage.startsWith('citation.')) return 'bg-amber-500';
  return 'bg-gray-500';
}

function statusBadgeClass(status: string): string {
  switch (status) {
    case 'completed':
    case 'SUPPORTED':
    case 'supported':
    case 'accepted':
      return 'bg-emerald-50 text-emerald-800 border-emerald-200';
    case 'failed':
    case 'CONTRADICTED':
    case 'contradicted':
    case 'rejected':
      return 'bg-red-50 text-red-800 border-red-200';
    case 'aborted':
    case 'INSUFFICIENT':
    case 'insufficient':
      return 'bg-amber-50 text-amber-800 border-amber-200';
    default:
      return 'bg-gray-100 text-gray-700 border-gray-200';
  }
}

export function ExecutionInspectorDrawer({
  messageId,
  onClose,
}: ExecutionInspectorDrawerProps) {
  const [trace, setTrace] = useState<ExecutionTrace | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [verification, setVerification] = useState<ClaimVerificationSummary | null>(null);
  const [verifying, setVerifying] = useState(false);
  const [verifyError, setVerifyError] = useState<string | null>(null);

  useEffect(() => {
    if (!messageId) {
      setTrace(null);
      setVerification(null);
      setError(null);
      setVerifyError(null);
      return;
    }

    let cancelled = false;
    setLoading(true);
    setError(null);
    setVerification(null);
    setVerifyError(null);

    (async () => {
      try {
        const [traceRes, verifyRes] = await Promise.all([
          fetch(`/api/traces/${encodeURIComponent(messageId)}`),
          fetch(`/api/verify/${encodeURIComponent(messageId)}`),
        ]);

        if (cancelled) return;

        if (!traceRes.ok) {
          const data = await traceRes.json().catch(() => ({}));
          setError(data.error || 'No execution trace recorded for this turn.');
          setTrace(null);
        } else {
          const data = await traceRes.json();
          setTrace(data.trace || null);
        }

        if (verifyRes.ok) {
          const vData = await verifyRes.json();
          setVerification(vData.verification || null);
        }
      } catch (err: any) {
        if (!cancelled) {
          setError(err?.message || 'Failed to load execution trace.');
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [messageId]);

  useEffect(() => {
    if (!messageId) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [messageId, onClose]);

  const handleRunClaimVerification = useCallback(async () => {
    if (!messageId || verifying) return;
    setVerifying(true);
    setVerifyError(null);
    try {
      const res = await fetch(`/api/verify/${encodeURIComponent(messageId)}`, {
        method: 'POST',
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error || `Verification failed (${res.status})`);
      }
      const data = await res.json();
      setVerification(data.verification || null);
    } catch (err: any) {
      setVerifyError(err?.message || 'Claim verification failed.');
    } finally {
      setVerifying(false);
    }
  }, [messageId, verifying]);

  const handleDownload = useCallback(
    async (format: 'json' | 'otlp') => {
      if (!messageId) return;
      try {
        const url =
          format === 'otlp'
            ? `/api/traces/${encodeURIComponent(messageId)}?format=otlp`
            : `/api/traces/${encodeURIComponent(messageId)}`;
        const res = await fetch(url);
        if (!res.ok) return;
        const payload = await res.json();
        const blob = new Blob([JSON.stringify(payload, null, 2)], {
          type: 'application/json',
        });
        const href = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = href;
        a.download = `sift-trace-${messageId.slice(0, 8)}.${format}.json`;
        a.click();
        URL.revokeObjectURL(href);
      } catch {
        // Non-fatal export failure
      }
    },
    [messageId]
  );

  if (!messageId) return null;

  const traceStartMs = trace
    ? Math.min(
        new Date(trace.startedAt).getTime(),
        ...trace.spans.map((s) => s.startTimeMs)
      )
    : 0;
  const totalMs = Math.max(1, trace?.totalDurationMs || 1);

  const acceptedCitations =
    trace?.citationDecisions.filter((d) => d.decision === 'accepted') || [];
  const rejectedCitations =
    trace?.citationDecisions.filter((d) => d.decision === 'rejected') || [];

  return (
    <div
      className="fixed inset-0 z-50 flex justify-end bg-black/30 backdrop-blur-[1px]"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-label="Execution Trace Inspector"
    >
      <aside
        className="w-full max-w-2xl bg-white h-full shadow-2xl border-l border-gray-200 flex flex-col font-mono text-xs overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="px-4 py-3 border-b border-gray-200 bg-[#fbfbfb] flex items-center justify-between shrink-0">
          <div>
            <div className="flex items-center gap-2">
              <h2 className="text-sm font-bold uppercase tracking-wider text-gray-900">
                Execution Inspector
              </h2>
              {trace && (
                <span
                  className={`px-2 py-0.5 text-[10px] uppercase font-semibold border rounded ${statusBadgeClass(
                    trace.status
                  )}`}
                >
                  {trace.status}
                </span>
              )}
            </div>
            <p className="text-[11px] text-gray-500 mt-0.5">
              Message {messageId.slice(0, 12)} · OpenTelemetry-compatible lifecycle trace
            </p>
          </div>
          <div className="flex items-center gap-2">
            {trace && (
              <>
                <button
                  type="button"
                  onClick={() => handleDownload('json')}
                  className="px-2 py-1 text-[11px] border border-gray-300 rounded hover:bg-gray-100 text-gray-700 cursor-pointer"
                  title="Download structured execution trace JSON"
                >
                  Export JSON
                </button>
                <button
                  type="button"
                  onClick={() => handleDownload('otlp')}
                  className="px-2 py-1 text-[11px] border border-gray-300 rounded hover:bg-gray-100 text-gray-700 cursor-pointer"
                  title="Download OpenTelemetry OTLP/JSON export"
                >
                  Export OTLP
                </button>
              </>
            )}
            <button
              type="button"
              onClick={onClose}
              className="px-2 py-1 text-gray-500 hover:text-black border border-gray-200 rounded cursor-pointer"
              aria-label="Close inspector"
            >
              ✕
            </button>
          </div>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto p-4 space-y-5">
          {loading && (
            <div className="py-12 text-center text-gray-500">
              Loading execution trace...
            </div>
          )}

          {!loading && error && (
            <div className="p-3 bg-amber-50 border border-amber-200 rounded text-amber-900">
              {error}
              <p className="text-[11px] text-amber-700 mt-1">
                Traces are captured for all turns completed after trace instrumentation was enabled.
              </p>
            </div>
          )}

          {!loading && trace && (
            <>
              {/* Overview Metrics Grid */}
              <section className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                <div className="p-2.5 border border-gray-200 rounded bg-neutral-50">
                  <div className="text-[10px] uppercase text-gray-500">Total Duration</div>
                  <div className="text-base font-bold text-gray-900 mt-0.5">
                    {formatMs(trace.totalDurationMs)}
                  </div>
                </div>
                <div className="p-2.5 border border-gray-200 rounded bg-neutral-50">
                  <div className="text-[10px] uppercase text-gray-500">Model</div>
                  <div
                    className="text-xs font-bold text-gray-900 mt-1 truncate"
                    title={`${trace.provider}/${trace.model}`}
                  >
                    {trace.provider}/{trace.model}
                  </div>
                </div>
                <div className="p-2.5 border border-gray-200 rounded bg-neutral-50">
                  <div className="text-[10px] uppercase text-gray-500">
                    Tokens {trace.tokens.estimated ? '(est)' : ''}
                  </div>
                  <div className="text-xs font-bold text-gray-900 mt-1">
                    {trace.tokens.input.toLocaleString()} in / {trace.tokens.output.toLocaleString()} out
                  </div>
                </div>
                <div className="p-2.5 border border-gray-200 rounded bg-neutral-50">
                  <div className="text-[10px] uppercase text-gray-500">Policy / Retries</div>
                  <div className="text-xs font-bold text-gray-900 mt-1">
                    {trace.requiresSearch ? 'search:req' : 'search:opt'} · {trace.retryCount} retries
                  </div>
                </div>
              </section>

              {/* Correlation Metadata */}
              <section className="p-2.5 border border-gray-200 rounded bg-white text-[11px] text-gray-600 grid grid-cols-1 sm:grid-cols-2 gap-1.5">
                <div className="truncate" title={trace.traceId}>
                  <span className="text-gray-400">Trace ID:</span> {trace.traceId}
                </div>
                <div className="truncate" title={trace.correlationId}>
                  <span className="text-gray-400">Correlation ID:</span> {trace.correlationId}
                </div>
                <div>
                  <span className="text-gray-400">Prompt Version:</span> {trace.promptVersion}
                </div>
                <div>
                  <span className="text-gray-400">Intent:</span> {trace.intent || 'n/a'}
                </div>
              </section>

              {/* Errors / Cancellation */}
              {(trace.error || trace.cancellationReason) && (
                <section className="p-3 border border-red-200 bg-red-50 rounded text-red-800 space-y-1">
                  <div className="font-bold uppercase text-[10px]">Failure / Cancellation</div>
                  {trace.error && (
                    <div>
                      [{trace.error.code}] {trace.error.message}{' '}
                      ({trace.error.retryable ? 'retryable' : 'non-retryable'})
                    </div>
                  )}
                  {trace.cancellationReason && <div>Cancelled: {trace.cancellationReason}</div>}
                </section>
              )}

              {/* Execution Timeline Waterfall */}
              <section>
                <div className="flex items-center justify-between mb-2">
                  <h3 className="text-[11px] font-bold uppercase tracking-wider text-gray-700">
                    Execution Timeline ({trace.spans.length} spans)
                  </h3>
                  <span className="text-[10px] text-gray-400">0ms → {formatMs(totalMs)}</span>
                </div>
                <div className="border border-gray-200 rounded divide-y divide-gray-100 bg-white">
                  {trace.spans.map((span) => {
                    const offsetPct = Math.min(
                      96,
                      Math.max(0, ((span.startTimeMs - traceStartMs) / totalMs) * 100)
                    );
                    const widthPct = Math.max(
                      2,
                      Math.min(100 - offsetPct, (span.durationMs / totalMs) * 100)
                    );
                    return (
                      <div key={span.spanId} className="p-2 hover:bg-gray-50">
                        <div className="flex items-center justify-between gap-2 mb-1">
                          <div className="flex items-center gap-1.5 min-w-0">
                            <span
                              className={`w-2 h-2 rounded-full shrink-0 ${
                                span.status === 'ERROR' ? 'bg-red-500' : stageColor(span.stage)
                              }`}
                            />
                            <span className="font-semibold text-gray-800 truncate">
                              {span.name}
                            </span>
                            <span className="text-[10px] text-gray-400 truncate">
                              ({span.stage})
                            </span>
                          </div>
                          <span className="text-[11px] text-gray-700 shrink-0 font-semibold">
                            {formatMs(span.durationMs)}
                          </span>
                        </div>
                        <div className="w-full h-1.5 bg-gray-100 rounded overflow-hidden relative">
                          <div
                            className={`h-full rounded ${
                              span.status === 'ERROR' ? 'bg-red-500' : stageColor(span.stage)
                            }`}
                            style={{
                              marginLeft: `${offsetPct}%`,
                              width: `${widthPct}%`,
                            }}
                          />
                        </div>
                        {span.errorMessage && (
                          <div className="text-[10px] text-red-600 mt-1">{span.errorMessage}</div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </section>

              {/* Retrieval Inspection */}
              {trace.retrieval && (
                <section>
                  <h3 className="text-[11px] font-bold uppercase tracking-wider text-gray-700 mb-2">
                    Retrieval Inspection
                  </h3>
                  <div className="border border-gray-200 rounded p-3 bg-white space-y-2">
                    <div className="flex flex-wrap gap-x-4 gap-y-1 text-[11px]">
                      <span>
                        <span className="text-gray-400">Mode:</span>{' '}
                        <strong className="uppercase">{trace.retrieval.mode}</strong>
                      </span>
                      <span>
                        <span className="text-gray-400">Confidence:</span>{' '}
                        <strong>{trace.retrieval.confidence}</strong>
                      </span>
                      <span>
                        <span className="text-gray-400">Temporal:</span>{' '}
                        {trace.retrieval.temporalResolved || 'none'} ({trace.retrieval.temporalConfidence})
                      </span>
                      <span>
                        <span className="text-gray-400">Budget:</span> {trace.retrieval.tokensUsed}/
                        {trace.retrieval.tokenBudget} tok
                      </span>
                      {trace.retrieval.dayTruncated && (
                        <span className="text-amber-700 font-semibold">day truncated</span>
                      )}
                    </div>

                    {trace.retrieval.references.length > 0 ? (
                      <div className="border-t border-gray-100 pt-2 space-y-1">
                        <div className="text-[10px] uppercase text-gray-400">
                          Retrieved References ({trace.retrieval.references.length}) — content omitted for privacy
                        </div>
                        {trace.retrieval.references.map((ref) => (
                          <div
                            key={ref.messageId}
                            className="flex items-center justify-between text-[11px] text-gray-700 bg-gray-50 px-2 py-1 rounded"
                          >
                            <span>
                              {ref.role} · {ref.messageId.slice(0, 10)}
                            </span>
                            <span className="text-gray-500">
                              {ref.matchReason} · {ref.createdAt.slice(0, 10)}
                            </span>
                          </div>
                        ))}
                      </div>
                    ) : (
                      <div className="text-[11px] text-gray-500">
                        No historical excerpts injected for this turn.
                      </div>
                    )}
                  </div>
                </section>
              )}

              {/* Tool Invocation History */}
              <section>
                <h3 className="text-[11px] font-bold uppercase tracking-wider text-gray-700 mb-2">
                  Tool Invocations ({trace.searches.length})
                </h3>
                {trace.searches.length === 0 ? (
                  <div className="border border-gray-200 rounded p-3 bg-white text-[11px] text-gray-500">
                    No external web search tools were invoked on this turn.
                  </div>
                ) : (
                  <div className="space-y-2">
                    {trace.searches.map((s, idx) => (
                      <div
                        key={`${s.query}-${idx}`}
                        className="border border-gray-200 rounded p-3 bg-white space-y-1.5"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-semibold text-gray-900 break-words">
                            &ldquo;{s.query}&rdquo;
                          </span>
                          <span className="text-[10px] px-1.5 py-0.5 rounded bg-blue-50 text-blue-800 border border-blue-200 shrink-0">
                            {s.providerUsed} · {s.resultCount} hits · {formatMs(s.latencyMs)}
                          </span>
                        </div>
                        {s.attempts.length > 0 && (
                          <div className="text-[10px] text-gray-500">
                            Cascade:{' '}
                            {s.attempts
                              .map(
                                (a) =>
                                  `${a.provider}:${a.status}(${a.resultCount}, ${a.latencyMs}ms)`
                              )
                              .join(' → ')}
                          </div>
                        )}
                        {s.deepScrapeUrl && (
                          <div className="text-[10px] text-gray-600">
                            Deep scrape: {s.deepScrapeSucceeded ? 'ok' : 'skipped/failed'} (
                            {formatMs(s.deepScrapeLatencyMs || 0)}) —{' '}
                            <span className="underline break-all">{s.deepScrapeUrl}</span>
                          </div>
                        )}
                        {s.retrievedUrls.length > 0 && (
                          <ul className="text-[10px] text-gray-600 list-disc pl-4 space-y-0.5">
                            {s.retrievedUrls.slice(0, 6).map((u) => (
                              <li key={u} className="break-all">
                                <a
                                  href={u}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  className="hover:underline text-blue-700"
                                >
                                  {u}
                                </a>
                              </li>
                            ))}
                          </ul>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </section>

              {/* Citation Validation Audit */}
              <section>
                <div className="flex items-center justify-between mb-2">
                  <h3 className="text-[11px] font-bold uppercase tracking-wider text-gray-700">
                    Citation Validation Audit
                  </h3>
                  <span className="text-[10px] text-gray-500">
                    {acceptedCitations.length} accepted · {rejectedCitations.length} rejected
                  </span>
                </div>
                {trace.citationDecisions.length === 0 ? (
                  <div className="border border-gray-200 rounded p-3 bg-white text-[11px] text-gray-500">
                    No inline URL citations found in the response.
                  </div>
                ) : (
                  <div className="border border-gray-200 rounded divide-y divide-gray-100 bg-white">
                    {trace.citationDecisions.map((c, idx) => (
                      <div key={`${c.canonicalUrl}-${idx}`} className="p-2 flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <div className="break-all text-gray-800">{c.url}</div>
                          <div className="text-[10px] text-gray-500">{c.reason}</div>
                        </div>
                        <span
                          className={`px-1.5 py-0.5 text-[10px] uppercase border rounded shrink-0 ${statusBadgeClass(
                            c.decision
                          )}`}
                        >
                          {c.decision}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </section>

              {/* Claim-Level Citation Verification (On-Demand) */}
              <section>
                <div className="flex items-center justify-between mb-2">
                  <h3 className="text-[11px] font-bold uppercase tracking-wider text-gray-700">
                    Claim-Level Citation Verification
                  </h3>
                  <button
                    type="button"
                    onClick={handleRunClaimVerification}
                    disabled={verifying}
                    className="px-2.5 py-1 text-[11px] font-semibold border border-orange-400 text-orange-700 bg-orange-50 hover:bg-orange-100 rounded cursor-pointer disabled:opacity-50"
                  >
                    {verifying
                      ? 'Verifying...'
                      : verification
                      ? 'Re-verify Claims'
                      : 'Verify Claims'}
                  </button>
                </div>

                {verifyError && (
                  <div className="p-2.5 border border-red-200 bg-red-50 rounded text-red-700 mb-2">
                    {verifyError}
                  </div>
                )}

                {!verification ? (
                  <div className="border border-dashed border-gray-300 rounded p-3 bg-neutral-50 text-[11px] text-gray-600">
                    Verification runs independently on demand to keep generation latency zero-overhead.
                    Click <strong>Verify Claims</strong> to extract factual claims and assess whether
                    retrieved evidence passages support, contradict, or fail to establish each claim.
                  </div>
                ) : (
                  <div className="border border-gray-200 rounded p-3 bg-white space-y-3">
                    <div className="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-gray-100">
                      <div className="flex items-center gap-2">
                        <span
                          className={`px-2 py-0.5 text-[10px] font-bold uppercase border rounded ${statusBadgeClass(
                            verification.overallState
                          )}`}
                        >
                          {verification.overallState}
                        </span>
                        <span className="text-[11px] font-semibold text-gray-800">
                          {(verification.evidenceSupportRate * 100).toFixed(0)}% evidence-supported
                        </span>
                      </div>
                      <span className="text-[10px] text-gray-500">
                        {verification.supportedCount} supported · {verification.contradictedCount}{' '}
                        contradicted · {verification.insufficientCount} insufficient
                      </span>
                    </div>

                    {verification.claims.length === 0 ? (
                      <div className="text-[11px] text-gray-500">
                        No atomic factual claims detected in this response.
                      </div>
                    ) : (
                      <div className="space-y-2.5">
                        {verification.claims.map((claim, idx) => (
                          <div
                            key={idx}
                            className="p-2.5 rounded border border-gray-100 bg-neutral-50 space-y-1.5"
                          >
                            <div className="flex items-start justify-between gap-2">
                              <p className="text-gray-900 font-sans text-xs leading-snug">
                                {claim.claim}
                              </p>
                              <span
                                className={`px-1.5 py-0.5 text-[10px] font-semibold uppercase border rounded shrink-0 ${statusBadgeClass(
                                  claim.verification.state
                                )}`}
                              >
                                {claim.verification.state} ({Math.round(claim.verification.confidence * 100)}%)
                              </span>
                            </div>
                            <div className="text-[10px] text-gray-600">
                              {claim.verification.reason}
                            </div>
                            {claim.citations.length > 0 && (
                              <div className="space-y-1 pt-1 border-t border-gray-200/70">
                                {claim.citations.map((cit, cIdx) => (
                                  <div key={cIdx} className="text-[10px] text-gray-600">
                                    <span
                                      className={`inline-block px-1 py-0.2 mr-1.5 uppercase border rounded ${statusBadgeClass(
                                        cit.support_status
                                      )}`}
                                    >
                                      {cit.support_status}
                                    </span>
                                    <a
                                      href={cit.url}
                                      target="_blank"
                                      rel="noopener noreferrer"
                                      className="text-blue-700 hover:underline break-all"
                                    >
                                      {cit.url}
                                    </a>
                                    <p className="text-gray-500 italic mt-0.5 pl-2 border-l-2 border-gray-200">
                                      &ldquo;{cit.evidence}&rdquo;
                                    </p>
                                  </div>
                                ))}
                              </div>
                            )}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </section>
            </>
          )}
        </div>
      </aside>
    </div>
  );
}
