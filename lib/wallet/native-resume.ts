import { z } from 'zod';
import { nativeScopeSchema, type NativeActivity, type NativeActivityResult } from './native-activity';

export const NATIVE_MAX_TOTAL = 1000;
export const NATIVE_MAX_ROUNDS = 20;
export const NATIVE_RESUME_TTL = 30 * 60_000;
const integer = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const hash = z.string().regex(/^0x[0-9a-f]{64}$/);
const address = z.string().regex(/^0x[0-9a-f]{40}$/);
export const nativeCheckpointSchema = z.object({
  scope: nativeScopeSchema,
  startedAt: integer, expiresAt: integer,
  anchor: z.object({ number: integer, hash, timestamp: integer }).strict(),
  from: integer, to: integer, coveredFrom: integer,
  cursor: z.object({ block_number: integer, index: integer }).strict(),
  last: z.object({
    candidate: z.object({ hash, block_number: integer, position: integer, timestamp: z.string().max(40),
      from: z.object({ hash: address }).strict(), to: z.object({ hash: address }).strict().nullable(),
      created_contract: z.object({ hash: address }).strict().nullable().optional(),
    }).strict(),
    fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  }).strict(),
  count: integer.min(1).max(NATIVE_MAX_TOTAL), rounds: integer.min(1).max(NATIVE_MAX_ROUNDS),
  pendingFinality: z.boolean(),
}).strict();
export type NativeCheckpoint = z.infer<typeof nativeCheckpointSchema>;
export interface NativeProgress {
  chain: string;
  round: number;
  previousCount: number;
  totalCount: number;
  startedAt: number;
  expiresAt: number;
  continuation: string | null;
}
export interface NativeResultWithProgress extends NativeActivityResult { progress: NativeProgress }

// Stable field ordering makes object-key order irrelevant, while preserving every
// selected raw value (including an absent field versus explicit null).
export function nativeFingerprintText(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(nativeFingerprintText).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.entries(value).filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([k, v]) => `${JSON.stringify(k)}:${nativeFingerprintText(v)}`).join(',')}}`;
  return JSON.stringify(value) ?? 'undefined';
}
export function sameNativeScope(a: NativeActivityResult['scope'], b: NativeActivityResult['scope']) {
  return a.address.trim().toLowerCase() === b.address.trim().toLowerCase() && a.start === b.start && a.end === b.end;
}
/** Only combines server-verified batches received in this UI session. No ledger writes. */
export function mergeNativeResults(previous: NativeResultWithProgress | null, next: NativeResultWithProgress): NativeResultWithProgress {
  const fail = () => { throw new Error('이어 받은 기록이 기존 조회와 일치하지 않아요. 기존 결과는 유지했어요.'); };
  const p = next.progress;
  if (!Number.isSafeInteger(p.totalCount) || p.totalCount > NATIVE_MAX_TOTAL || p.round > NATIVE_MAX_ROUNDS
    || p.previousCount < 0 || p.expiresAt <= p.startedAt) fail();
  if (previous) {
    const old = previous.progress;
    if (!sameNativeScope(previous.scope, next.scope) || nativeFingerprintText(previous.finalized) !== nativeFingerprintText(next.finalized)
      || nativeFingerprintText(previous.requestedBlocks) !== nativeFingerprintText(next.requestedBlocks)
      || old.chain !== p.chain || old.startedAt !== p.startedAt || old.expiresAt !== p.expiresAt
      || p.round !== old.round + 1 || p.previousCount !== previous.activities.length
      || !old.continuation) fail();
  } else if (p.round !== 1 || p.previousCount !== 0) fail();
  const rows = new Map<string, NativeActivity>(); const positions = new Map<string, string>();
  for (const row of [...(previous?.activities ?? []), ...next.activities]) {
    const old = rows.get(row.sourceId); const position = `${row.blockNumber}:${row.transactionIndex}`;
    if ((old && nativeFingerprintText(old) !== nativeFingerprintText(row))
      || (positions.has(position) && positions.get(position) !== row.sourceId)) fail();
    rows.set(row.sourceId, row); positions.set(position, row.sourceId);
  }
  if (rows.size !== p.totalCount) fail();
  const activities = [...rows.values()].sort((a, b) => b.blockNumber - a.blockNumber || b.transactionIndex - a.transactionIndex);
  return { ...next, activities };
}
