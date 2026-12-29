import { z } from 'zod';
import { walletScopeSchema, type WalletActivity, type WalletActivityResult } from './activity';

export const ERC20_MAX_TOTAL = 1000;
export const ERC20_MAX_ROUNDS = 20;
export const ERC20_RESUME_TTL = 30 * 60_000;
const integer = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const hash = z.string().regex(/^0x[0-9a-f]{64}$/);
const address = z.string().regex(/^0x[0-9a-f]{40}$/);
const decimals = z.number().int().min(0).max(255).nullable();
export const erc20CandidateSchema = z.object({
  block_number: integer, block_hash: hash, log_index: integer.max(Number.MAX_SAFE_INTEGER - 1), transaction_hash: hash,
  timestamp: z.string().max(40).refine((s) => /Z$/.test(s) && Number.isFinite(Date.parse(s))),
  from: z.object({ hash: address }).strict(), to: z.object({ hash: address }).strict(),
  token: z.object({ address_hash: address, type: z.literal('ERC-20'), decimals }).strict(),
  total: z.object({ value: z.string().regex(/^\d{1,78}$/).refine((s) => BigInt(s) < 2n ** 256n), decimals }).strict(),
  type: z.enum(['token_transfer', 'token_minting', 'token_burning']),
}).strict();
export const erc20CheckpointSchema = z.object({
  scope: walletScopeSchema, startedAt: integer, expiresAt: integer,
  anchor: z.object({ number: integer, hash, timestamp: integer }).strict(),
  from: integer, to: integer, coveredFrom: integer,
  cursor: z.object({ block_number: integer, index: integer.max(Number.MAX_SAFE_INTEGER - 1) }).strict(),
  last: z.object({ candidate: erc20CandidateSchema, fingerprint: z.string().regex(/^[a-f0-9]{64}$/) }).strict(),
  count: integer.max(ERC20_MAX_TOTAL), rounds: integer.min(1).max(ERC20_MAX_ROUNDS), pendingFinality: z.boolean(),
}).strict();
export type Erc20Checkpoint = z.infer<typeof erc20CheckpointSchema>;
export interface Erc20Progress {
  chain: string; round: number; previousCount: number; totalCount: number;
  startedAt: number; expiresAt: number; continuation: string | null;
}
export interface Erc20ResultWithProgress extends WalletActivityResult { progress: Erc20Progress }
export function erc20FingerprintText(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(erc20FingerprintText).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.entries(value).filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([k, v]) => `${JSON.stringify(k)}:${erc20FingerprintText(v)}`).join(',')}}`;
  return JSON.stringify(value) ?? 'undefined';
}
export function sameErc20Scope(a: WalletActivityResult['scope'], b: WalletActivityResult['scope']) {
  return a.address.trim().toLowerCase() === b.address.trim().toLowerCase()
    && a.token.trim().toLowerCase() === b.token.trim().toLowerCase() && a.start === b.start && a.end === b.end;
}
/** Combines only server-verified chunks received in the current owner/session. */
export function mergeErc20Results(previous: Erc20ResultWithProgress | null, next: Erc20ResultWithProgress): Erc20ResultWithProgress {
  const fail = () => { throw new Error('이어 받은 기록이 기존 조회와 일치하지 않아요. 기존 결과는 유지했어요.'); };
  const p = next.progress;
  if (!Number.isSafeInteger(p.totalCount) || p.totalCount > ERC20_MAX_TOTAL || p.round > ERC20_MAX_ROUNDS
    || p.previousCount < 0 || p.expiresAt <= p.startedAt) fail();
  if (previous) {
    const old = previous.progress;
    if (!sameErc20Scope(previous.scope, next.scope) || erc20FingerprintText(previous.finalized) !== erc20FingerprintText(next.finalized)
      || erc20FingerprintText(previous.requestedBlocks) !== erc20FingerprintText(next.requestedBlocks)
      || old.chain !== p.chain || old.startedAt !== p.startedAt || old.expiresAt !== p.expiresAt
      || p.round !== old.round + 1 || p.previousCount !== previous.activities.length || !old.continuation) fail();
  } else if (p.round !== 1 || p.previousCount !== 0) fail();
  const rows = new Map<string, WalletActivity>(); const positions = new Map<string, string>();
  for (const row of [...(previous?.activities ?? []), ...next.activities]) {
    const old = rows.get(row.sourceId); const position = `${row.blockNumber}:${row.logIndex}`;
    if ((old && erc20FingerprintText(old) !== erc20FingerprintText(row))
      || (positions.has(position) && positions.get(position) !== row.sourceId)) fail();
    rows.set(row.sourceId, row); positions.set(position, row.sourceId);
  }
  if (rows.size !== p.totalCount) fail();
  const activities = [...rows.values()].sort((a, b) => b.blockNumber - a.blockNumber || b.logIndex - a.logIndex);
  return { ...next, activities, metadataAvailable: activities.every((a) => a.decimals !== null) };
}
