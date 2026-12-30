/**
 * Shared lightweight token estimator (~4 chars/token heuristic for English/code).
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  return Math.ceil(text.length / 4);
}
