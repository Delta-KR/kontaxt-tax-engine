import { describe, expect, it, vi } from 'vitest';
import { readEthereumTransfers, Erc20InvalidationError, type WalletPageReader } from '../blockscout';
import { kstInputTime, USDC_CONTRACT, walletActivityCsv, type WalletScope } from '../activity';
import { ERC20_RESUME_TTL, mergeErc20Results, type Erc20Checkpoint, type Erc20ResultWithProgress } from '../erc20-resume';
import { erc20Fingerprint, signErc20Continuation, verifyErc20Continuation } from '../erc20-resume.server';
import type { WalletRpc } from '../ethereum';
const NOW = Date.parse('2026-09-09T04:00:00Z'); const HEAD = 30000; const HEAD_TIME = NOW / 1000 - 900;
const OWNER = `0x${'a'.repeat(40)}`; const PEER = `0x${'b'.repeat(40)}`;
const USER = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const hash = (n: number) => `0x${n.toString(16).padStart(64, '0')}`; const hex = (n: number) => `0x${n.toString(16)}`;
const scope: WalletScope = { address: OWNER, token: USDC_CONTRACT, start: kstInputTime(NOW - 3600_000), end: kstInputTime(NOW - 1200_000) };
const timestamp = (n: number) => HEAD_TIME - (HEAD - n) * 12;
const block = (n: number) => ({ number: hex(n), hash: hash(n), timestamp: hex(timestamp(n)) });
function log(index: number, n = HEAD - 50) {
  return { block_number: n, block_hash: hash(n), log_index: index, transaction_hash: hash(n + 777),
    timestamp: new Date(timestamp(n) * 1000).toISOString(), from: { hash: OWNER }, to: { hash: PEER },
    token: { address_hash: USDC_CONTRACT, type: 'ERC-20', decimals: '6' }, total: { value: '123456789012345678901234567', decimals: '6' }, type: 'token_transfer' };
}
function provider() { return vi.fn<WalletRpc>(async (method, params) => {
  if (method === 'eth_chainId') return '0x1';
  if (method === 'eth_getBlockByNumber') return block(params[0] === 'finalized' ? HEAD : Number(BigInt(String(params[0]))));
  throw new Error('no other RPC');
}); }
const all = Array.from({ length: 150 }, (_, i) => log(149 - i));
function reader(rows = all) { return vi.fn<WalletPageReader>(async (_scope, cursor) => {
  const remaining = rows.filter((r) => !cursor || r.block_number < cursor.block_number || (r.block_number === cursor.block_number && r.log_index < cursor.index));
  const items = remaining.slice(0, 50); const last = items.at(-1);
  return { items, next_page_params: remaining.length > 50 && last ? { block_number: last.block_number, index: last.log_index } : null };
}); }
async function initial(rows = all) { return readEthereumTransfers(scope, { now: NOW, rpc: provider(), pageReader: reader(rows) }); }
function envelope(batch: Awaited<ReturnType<typeof initial>>, previousCount = 0, round = 1): Erc20ResultWithProgress {
  return { ...batch, progress: { chain: 'a'.repeat(32), round, previousCount, totalCount: previousCount + batch.activities.length,
    startedAt: NOW, expiresAt: NOW + ERC20_RESUME_TTL, continuation: batch.checkpoint ? 'signed-token' : null } };
}
describe('ERC20 continuation with synthetic canonical headers and keyset pages', () => {
  it('starts at the selected upper block, resumes mid-page and preserves 150 separate logs from one tx in cumulative CSV', async () => {
    const pages = reader(); const first = await readEthereumTransfers(scope, { now: NOW, rpc: provider(), pageReader: pages });
    expect(pages.mock.calls[0][1]).toEqual({ block_number: first.requestedBlocks!.to + 1, index: 0 });
    expect(first.activities).toHaveLength(100); expect(first.checkpoint?.cursor).toEqual({ block_number: HEAD - 50, index: 50 });
    expect(first.checkedRanges).toEqual([{ from: HEAD - 49, to: first.requestedBlocks!.to }]);
    const second = await readEthereumTransfers(scope, { now: NOW + 1000, rpc: provider(), pageReader: pages, resume: first.checkpoint! });
    expect(second.activities).toHaveLength(50); expect(second.status).toBe('complete'); expect(second.checkpoint).toBeNull();
    const combined = mergeErc20Results(envelope(first), envelope(second, 100, 2));
    expect(new Set(combined.activities.map((r) => r.sourceId)).size).toBe(150);
    expect(combined.activities.map((r) => r.logIndex)).toEqual(Array.from({ length: 150 }, (_, i) => 149 - i));
    const csv = walletActivityCsv(combined); expect(csv.match(/ethereum:1:/g)).toHaveLength(150);
    expect(csv).toContain('123456789012345678901234567'); expect(csv).toContain('누적 조회 횟수'); expect(csv).not.toContain('signed-token');
  });
  it('makes progress through excluded token/mint rows even when no selected activities are returned', async () => {
    const rows = Array.from({ length: 550 }, (_, i) => ({ ...log(549 - i), type: 'token_burning' }));
    const first = await initial(rows); expect(first.activities).toHaveLength(0); expect(first.checkpoint?.count).toBe(0); expect(first.checkpoint?.cursor.index).toBe(50);
    const second = await readEthereumTransfers(scope, { now: NOW + 1000, rpc: provider(), pageReader: reader(rows), resume: first.checkpoint! });
    expect(second.activities).toHaveLength(0); expect(second.status).toBe('complete');
    const otherRows = rows.map((r) => ({ ...r, type: 'token_transfer', token: { ...r.token, address_hash: PEER } }));
    expect((await initial(otherRows)).checkpoint?.count).toBe(0);
  });
  it('checkpoints only successful rows after a mid-page RPC failure and includes the failed row on retry', async () => {
    const rows = Array.from({ length: 30 }, (_, i) => log(i, HEAD - 50 - i)); const base = provider();
    const first = await readEthereumTransfers(scope, { now: NOW, pageReader: reader(rows), rpc: async (m, p) => {
      if (m === 'eth_getBlockByNumber' && p[0] === hex(HEAD - 63)) throw new Error('temporary'); return base(m, p);
    } });
    expect(first.activities.length).toBeGreaterThan(0); expect(first.activities.some((r) => r.blockNumber === HEAD - 63)).toBe(false);
    expect(first.checkpoint?.cursor.block_number).toBe(HEAD - 62); expect(first.checkedRanges).toEqual([]);
    const next = await readEthereumTransfers(scope, { now: NOW + 1000, rpc: provider(), pageReader: reader(rows), resume: first.checkpoint! });
    expect(next.activities.some((r) => r.blockNumber === HEAD - 63)).toBe(true);
    expect(first.activities.length + next.activities.length).toBe(30);
  });
  it.each(['order', 'cursor', 'batch', 'conflict', 'owner'])('does not issue a continuation for a malformed %s tail', async (kind) => {
    const bad = [log(9), log(8)]; let next: unknown = null;
    if (kind === 'order') bad[1] = log(10);
    if (kind === 'cursor') next = { block_number: HEAD - 50, index: 7 };
    if (kind === 'batch') next = { block_number: HEAD - 50, index: 8, batch_log_index: 1 };
    if (kind === 'conflict') bad[1] = { ...log(9), total: { value: '1', decimals: '6' } };
    if (kind === 'owner') bad[1] = { ...log(8), from: { hash: PEER } };
    const result = await readEthereumTransfers(scope, { now: NOW, rpc: provider(), pageReader: async () => ({ items: bad, next_page_params: next }) });
    expect(result.status).toBe('partial'); expect(result.checkpoint).toBeNull(); expect(result.activities).toHaveLength(0); expect(result.reason).toContain('이어 조회는 중단');
  });
  it('holds original time eligibility across the 24-hour boundary but enforces expiry and scope', async () => {
    const originalScope = { ...scope, start: kstInputTime(NOW - 24 * 3600_000), end: kstInputTime(NOW - 23 * 3600_000) };
    const oldRows = Array.from({ length: 150 }, (_, i) => log(149 - i, HEAD - 7000));
    const first = await readEthereumTransfers(originalScope, { now: NOW, rpc: provider(), pageReader: reader(oldRows) });
    const checkpoint = first.checkpoint!; expect(checkpoint).not.toBeNull();
    expect((await readEthereumTransfers(originalScope, { now: NOW + 1000, rpc: provider(), pageReader: reader(oldRows), resume: checkpoint })).status).toBe('complete');
    await expect(readEthereumTransfers(scope, { now: NOW + ERC20_RESUME_TTL, resume: first.checkpoint! })).rejects.toThrow();
    await expect(readEthereumTransfers({ ...scope, token: PEER }, { now: NOW, resume: first.checkpoint! })).rejects.toThrow();
  });
  it.each(['anchor', 'last', 'final'])('keeps temporary %s check failures distinct from proven changes', async (stage) => {
    const first = await initial(); const resume = first.checkpoint!; const base = provider(); let headReads = 0;
    const rpc: WalletRpc = async (m, p) => { if (m === 'eth_getBlockByNumber' && p[0] === hex(HEAD)) { headReads++; if ((stage === 'anchor' && headReads === 1) || (stage === 'final' && headReads === 2)) throw new Error('timeout'); } return base(m, p); };
    const pages = stage === 'last' ? vi.fn<WalletPageReader>().mockRejectedValue(new Error('timeout')) : reader();
    if (stage === 'final') { const result = await readEthereumTransfers(scope, { now: NOW, rpc, pageReader: pages, resume }); expect(result.verificationFailed).toBe(true); expect(result.invalidated).toBe(false); expect(result.activities).toHaveLength(0); }
    else await expect(readEthereumTransfers(scope, { now: NOW, rpc, pageReader: pages, resume })).rejects.not.toBeInstanceOf(Erc20InvalidationError);
  });
  it('invalidates only observed anchor/hash-time or last-row value changes', async () => {
    const first = await initial(); const base = provider();
    await expect(readEthereumTransfers(scope, { now: NOW, resume: first.checkpoint!, rpc: async (m, p) => m === 'eth_getBlockByNumber' && p[0] === hex(HEAD) ? { ...block(HEAD), timestamp: hex(HEAD_TIME - 1) } : base(m, p) })).rejects.toBeInstanceOf(Erc20InvalidationError);
    const changed = all.map((r) => r.log_index === 50 ? { ...r, total: { value: '1', decimals: '6' } } : r);
    await expect(readEthereumTransfers(scope, { now: NOW, rpc: provider(), pageReader: reader(changed), resume: first.checkpoint! })).rejects.toBeInstanceOf(Erc20InvalidationError);
  });
  it('limits total records/rounds without losing verified rows or issuing another token', async () => {
    const first = await initial(); const checkpoint = { ...first.checkpoint!, count: 999, rounds: 19 };
    const next = await readEthereumTransfers(scope, { now: NOW, rpc: provider(), pageReader: reader(), resume: checkpoint });
    expect(next.activities).toHaveLength(1); expect(next.checkpoint).toBeNull(); expect(next.reason).toContain('누적 조회 한도');
  });
  it('binds HMAC tokens to owner, version, scope, time and exact last log tuple', async () => {
    const checkpoint = (await initial()).checkpoint!; const secret = 'synthetic-secret';
    const token = signErc20Continuation(USER, 'a'.repeat(32), checkpoint, secret);
    expect(verifyErc20Continuation(token, USER, secret, NOW)?.checkpoint).toEqual(checkpoint);
    for (const bad of [token + 'x', 'a'.repeat(8193), token.replace(/.$/, token.endsWith('a') ? 'b' : 'a')]) expect(verifyErc20Continuation(bad, USER, secret, NOW)).toBeNull();
    expect(verifyErc20Continuation(token, 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', secret, NOW)).toBeNull();
    expect(verifyErc20Continuation(token, USER, secret, checkpoint.expiresAt)).toBeNull();
    const forged = signErc20Continuation(USER, 'a'.repeat(32), { ...checkpoint, cursor: { ...checkpoint.cursor, index: 49 } }, secret);
    expect(verifyErc20Continuation(forged, USER, secret, NOW)).toBeNull();
    expect(erc20Fingerprint(checkpoint.last.candidate)).toBe(checkpoint.last.fingerprint);
  });
  it.each(['token', 'chain', 'anchor', 'count', 'value', 'position'])('rejects cumulative %s conflicts without mutating previous data', async (field) => {
    const first = await initial(); const next = await readEthereumTransfers(scope, { now: NOW + 1000, rpc: provider(), pageReader: reader(), resume: first.checkpoint! });
    const previous = envelope(first); const before = JSON.stringify(previous); const incoming = envelope(next, 100, 2);
    if (field === 'token') incoming.scope = { ...incoming.scope, token: PEER };
    if (field === 'chain') incoming.progress.chain = 'b'.repeat(32);
    if (field === 'anchor') incoming.finalized = { ...incoming.finalized, hash: hash(8) };
    if (field === 'count') incoming.progress.totalCount++;
    if (field === 'value') incoming.activities = [{ ...previous.activities[0], amount: '9' }];
    if (field === 'position') incoming.activities = [{ ...incoming.activities[0], logIndex: previous.activities[0].logIndex }];
    expect(() => mergeErc20Results(previous, incoming)).toThrow(); expect(JSON.stringify(previous)).toBe(before);
  });
});
