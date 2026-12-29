import type { SessionData } from './session';

/** Bump when normalization or tax rules change stored results. This is a
 * compatibility marker, not proof that a client-supplied ledger is authentic. */
export const CALCULATION_PIPELINE_VERSION = '2026-12-17-bill-2223414';

export function hasCurrentCalculationPipeline(
  session: { calculationPipelineVersion?: unknown } | null | undefined,
): boolean {
  return session?.calculationPipelineVersion === CALCULATION_PIPELINE_VERSION;
}

/** Keep source records and sync tokens; only an explicit server calculation can
 * replace a stale result. Never upgrade the marker while restoring a cache. */
export function restoreCalculationSession(session: SessionData): SessionData {
  const knownMethod = ['totalAverage', 'fifo', 'avg'].includes(session.method);
  return hasCurrentCalculationPipeline(session) && knownMethod
    ? session
    : { ...session, result: null };
}
