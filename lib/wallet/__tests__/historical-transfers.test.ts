import { describe, expect, it, vi } from 'vitest';
import { readEthereumTransfers, type WalletPageReader } from '../blockscout';
import { kstInputTime, USDC_CONTRACT, walletActivityCsv, walletHistoricalTimeRange, walletTimeRange, type WalletScope } from '../activity';
import type { WalletRpc } from '../ethereum';
import { mergeErc20Results, ERC20_RESUME_TTL, type Erc20ResultWithProgress } from '../erc20-resume';
import { signErc20Continuation, verifyErc20Continuation } from '../erc20-resume.server';

const NOW = Date.parse('2026-09-21T12:00:00Z');
const HEAD = 30_000_000;
const HEAD_TIME = NOW / 1000 - 900;
const ADDRESS = `0x${'a'.repeat(40)}`;
const PEER = `0x${'b'.repeat(40)}`;
const hex = (n: number) => `0x${n.toString(16)}`;
const hash = (n: number) => `0x${n.toString(16).padStart(64, '0')}`;
// Historical and recent block cadences deliberately differ.
const timestamp = (n: number) => HEAD_TIME - (HEAD - n) * 12 - Math.max(0, 20_000_000 - n) * 3;
const block = (n: number) => ({ number: hex(n), hash: hash(n), timestamp: hex(timestamp(n)) });
const scope: WalletScope = { address: ADDRESS, token: USDC_CONTRACT, start: '2020-09-01T00:00', end: '2020-10-01T00:00' };
const boundary = (time: string) => {
  let n = 0, end = HEAD + 1;
  const target = Date.parse(`${time}:00+09:00`) / 1000;
  while (n < end) { const mid = Math.floor((n + end) / 2); if (timestamp(mid) < target) n = mid + 1; else end = mid; }
  return n;
};
const FROM = boundary(scope.start), TO = boundary(scope.end) - 1;
const row = (n: number, index = 0) => ({ block_number: n, block_hash: hash(n), log_index: index,
  transaction_hash: hash(n + 1), timestamp: new Date(timestamp(n) * 1000).toISOString(),
  from: { hash: ADDRESS }, to: { hash: PEER }, token: { address_hash: USDC_CONTRACT, type: 'ERC-20', decimals: '18' },
  total: { value: '123456789123456789123456789', decimals: '18' }, type: 'token_transfer' });
const page = (items: unknown[], next_page_params: unknown = null) => ({ items, next_page_params });
function provider() {
  return vi.fn<WalletRpc>(async (method, params) => {
    if (method === 'eth_chainId') return '0x1';
    if (method === 'eth_getBlockByNumber') return block(params[0] === 'finalized' ? HEAD : Number(BigInt(String(params[0]))));
    throw new Error('Unexpected RPC method');
  });
}

describe('historical Ethereum ERC20 periods', () => {
  it('accepts past31days and preserves native recent6h validation', () => {
    expect(walletHistoricalTimeRange(scope, NOW)).not.toBeNull();
    expect(walletHistoricalTimeRange({ ...scope, end: '2020-10-02T00:00' }, NOW)).not.toBeNull();
    expect(walletHistoricalTimeRange({ ...scope, end: '2020-10-02T00:01' }, NOW)).toBeNull();
    expect(walletTimeRange(scope, NOW)).toBeNull();
    expect(walletTimeRange({ ...scope, start: kstInputTime(NOW - 6 * 3600_000), end: kstInputTime(NOW) }, NOW)).not.toBeNull();
  });
  it.each([
    { start: '2020-02-31T01:00' }, { start: '1969-12-31T00:00' }, { end: '2020-09-01T00:00' },
    { start: '2026-09-21T20:00', end: '2026-09-21T22:00' },
  ])('rejects malformed/future/reversed dates before external work: %j', async change => {
    const rpc = provider(), pages = vi.fn();
    await expect(readEthereumTransfers({ ...scope, ...change }, { now: NOW, rpc, pageReader: pages })).rejects.toThrow();
    expect(rpc).not.toHaveBeenCalled(); expect(pages).not.toHaveBeenCalled();
  });
  it('finds a years-old variable-cadence range and starts just after the inclusive end block', async () => {
    const rpc = provider(), pages = vi.fn<WalletPageReader>(async () => page([row(TO, 8), row(TO), row(FROM), row(FROM - 1)]));
    const result = await readEthereumTransfers(scope, { now: NOW, rpc, pageReader: pages });
    expect(result.status).toBe('complete'); expect(result.requestedBlocks).toEqual({ from: FROM, to: TO });
    expect(pages).toHaveBeenCalledTimes(1); expect(pages.mock.calls[0][1]).toEqual({ block_number: TO + 1, index: 0 });
    expect(result.activities.map(r => [r.blockNumber, r.logIndex])).toEqual([[TO, 8], [TO, 0], [FROM, 0]]);
    expect(result.activities[0].amount).toBe('123456789.123456789123456789');
    expect(result.checkedRanges).toEqual([{ from: FROM, to: TO }]);
    expect(rpc.mock.calls.length).toBeLessThan(70);
    expect(rpc.mock.calls.at(-1)).toEqual(['eth_getBlockByNumber', [hex(HEAD), false]]);
  });
  it('rejects a provider ignoring the initial end-block cursor', async () => {
    const result = await readEthereumTransfers(scope, { now: NOW, rpc: provider(), pageReader: async () => page([row(TO + 1), row(TO)]) });
    expect(result.status).toBe('partial'); expect(result.activities).toEqual([]); expect(result.checkedRanges).toEqual([]);
  });
  it('covers every log at a split boundary block including log0', async () => {
    const pages = vi.fn<WalletPageReader>().mockResolvedValueOnce(page([row(TO, 2), row(TO, 1)], { block_number: TO, index: 1 }))
      .mockResolvedValueOnce(page([row(TO, 0), row(FROM - 1)], { block_number: FROM - 1, index: 0 }));
    const result = await readEthereumTransfers(scope, { now: NOW, rpc: provider(), pageReader: pages });
    expect(result.status).toBe('complete'); expect(result.activities.map(r => r.logIndex)).toEqual([2, 1, 0]);
    expect(pages.mock.calls[1][1]).toEqual({ block_number: TO, index: 1 });
  });
  it('keeps accepted pages and incomplete boundary coverage when later history is unavailable', async () => {
    const pages = vi.fn<WalletPageReader>().mockResolvedValueOnce(page([row(TO - 1)], { block_number: TO - 1, index: 0 })).mockRejectedValue(new Error('403'));
    const result = await readEthereumTransfers(scope, { now: NOW, rpc: provider(), pageReader: pages });
    expect(result.status).toBe('partial'); expect(result.activities).toHaveLength(1);
    expect(result.checkedRanges).toEqual([{ from: TO, to: TO }]); expect(result.uncheckedFromBlock).toBe(FROM);
  });
  it('retains the100row ceiling for a historical month without claiming a truncated page complete', async () => {
    let pageNumber = 0;
    const pages = vi.fn<WalletPageReader>(async () => {
      const items = Array.from({ length: 50 }, (_, i) => row(TO, 200 - pageNumber * 50 - i));
      pageNumber++;
      return page(items, { block_number: TO, index: items.at(-1)!.log_index });
    });
    const result = await readEthereumTransfers(scope, { now: NOW, rpc: provider(), pageReader: pages });
    expect(result.status).toBe('partial'); expect(result.activities).toHaveLength(100);
    expect(result.checkedRanges).toEqual([]); expect(result.uncheckedFromBlock).toBe(FROM);
    expect(result.reason).toContain('조회 한도'); expect(result.checkpoint?.count).toBe(100); expect(pages).toHaveBeenCalledTimes(3);
  });
  it('retains the10page ceiling even when pages contain only other tokens', async () => {
    let pageNumber = 0;
    const pages = vi.fn<WalletPageReader>(async () => {
      const item = row(TO - pageNumber++);
      item.token.address_hash = PEER;
      return page([item], { block_number: item.block_number, index: 0 });
    });
    const result = await readEthereumTransfers(scope, { now: NOW, rpc: provider(), pageReader: pages });
    expect(result.status).toBe('partial'); expect(result.activities).toEqual([]);
    expect(result.reason).toContain('10페이지'); expect(pages).toHaveBeenCalledTimes(10);
  });
  it('detects repeated cursor identities even if items_count changes', async () => {
    let count = 0;
    const result = await readEthereumTransfers(scope, { now: NOW, rpc: provider(), pageReader: async () => page([row(TO)], { block_number: TO, index: 0, items_count: ++count }) });
    expect(result.status).toBe('partial'); expect(count).toBe(2); expect(result.activities).toHaveLength(1);
  });
  it('resolves an empty interval between canonical blocks without querying the indexer', async () => {
    const gapBlock = TO, gapTime = timestamp(gapBlock);
    const gapTimestamp = (n: number) => timestamp(n) - (n < gapBlock ? 180 : 0);
    const emptyScope = { ...scope, start: kstInputTime((gapTime - 120) * 1000), end: kstInputTime((gapTime - 60) * 1000) };
    const rpc = vi.fn<WalletRpc>(async (m, p) => {
      if (m === 'eth_chainId') return '0x1';
      const n = p[0] === 'finalized' ? HEAD : Number(BigInt(String(p[0])));
      return { ...block(n), timestamp: hex(gapTimestamp(n)) };
    });
    const pages = vi.fn();
    const result = await readEthereumTransfers(emptyScope, { now: NOW, rpc, pageReader: pages });
    expect(result.status).toBe('complete'); expect(result.requestedBlocks).toBeNull();
    expect(result.activities).toEqual([]); expect(result.uncheckedFromBlock).toBeNull(); expect(pages).not.toHaveBeenCalled();
    expect(rpc.mock.calls.at(-1)).toEqual(['eth_getBlockByNumber', [hex(HEAD), false]]);
  });
  it('does not mislabel missing historical headers as an empty history', async () => {
    const base = provider(), pages = vi.fn();
    await expect(readEthereumTransfers(scope, { now: NOW, rpc: async (m, p) => m === 'eth_getBlockByNumber' && p[0] !== 'finalized' ? null : base(m, p), pageReader: pages })).rejects.toThrow();
    expect(pages).not.toHaveBeenCalled();
  });
  it('rejects inconsistent canonical timestamp ordering during historical search', async () => {
    const base = provider();
    await expect(readEthereumTransfers(scope, { now: NOW, rpc: async (m, p) => m === 'eth_getBlockByNumber' && p[0] !== 'finalized'
      ? { ...block(Number(BigInt(String(p[0])))), timestamp: hex(HEAD_TIME + 1) } : base(m, p) })).rejects.toThrow();
  });
  it('reserves a final recheck when the elapsed budget stops a later page', async () => {
    let elapsed = 0;
    const rpc = provider(), pages = vi.fn<WalletPageReader>(async () => { elapsed = 30_000; return page([row(TO)], { block_number: TO, index: 0 }); });
    const result = await readEthereumTransfers(scope, { now: NOW, clock: () => elapsed, rpc, pageReader: pages });
    expect(result.status).toBe('partial'); expect(result.activities).toHaveLength(1); expect(pages).toHaveBeenCalledTimes(1);
    expect(result.reason).toContain('조회 한도'); expect(rpc.mock.calls.at(-1)).toEqual(['eth_getBlockByNumber', [hex(HEAD), false]]);
  });
  it('invalidates accepted history on a changed final anchor timestamp even with the same hash', async () => {
    const base = provider();
    const result = await readEthereumTransfers(scope, { now: NOW, rpc: async (m, p) => m === 'eth_getBlockByNumber' && p[0] === hex(HEAD)
      ? { ...block(HEAD), timestamp: hex(HEAD_TIME - 1) } : base(m, p), pageReader: async () => page([row(TO)]) });
    expect(result.status).toBe('partial'); expect(result.activities).toEqual([]); expect(result.checkedRanges).toEqual([]);
  });
  it('exports the actual historical scope with exact large raw units protected for spreadsheets', async () => {
    const result = await readEthereumTransfers(scope, { now: NOW, rpc: provider(), pageReader: async () => page([row(TO)]) });
    const csv = walletActivityCsv(result);
    expect(csv).toContain('2020-09-01T00:00'); expect(csv).toContain('2020-10-01T00:00');
    expect(csv).toContain('"\'123456789123456789123456789"'); expect(csv).toContain('"\'123456789.123456789123456789"');
    expect(csv).toContain('제공처 색인 누락 여부');
  });
});


describe('historical31day scope with deployed continuation contracts', () => {
  it('resumes an owner-signed years-old31day interval and exports all150 exact rows without the token', async () => {
    const historical = { ...scope, end: '2020-10-02T00:00' };
    const to = boundary(historical.end) - 1;
    const rows = Array.from({ length: 150 }, (_, index) => row(to, 149 - index));
    const pages = vi.fn<WalletPageReader>(async (_request, cursor) => {
      const remaining = rows.filter(r => !cursor || r.block_number < cursor.block_number || (r.block_number === cursor.block_number && r.log_index < cursor.index));
      const items = remaining.slice(0, 50), last = items.at(-1);
      return page(items, remaining.length > 50 && last ? { block_number: last.block_number, index: last.log_index } : null);
    });
    const first = await readEthereumTransfers(historical, { now: NOW, rpc: provider(), pageReader: pages });
    expect(first.activities).toHaveLength(100); expect(first.checkpoint).not.toBeNull(); expect(first.status).toBe('partial');
    const owner = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', chain = 'a'.repeat(32), secret = 'synthetic-history-test';
    const token = signErc20Continuation(owner, chain, first.checkpoint!, secret);
    expect(verifyErc20Continuation(token, 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', secret, NOW)).toBeNull();
    const verified = verifyErc20Continuation(token, owner, secret, NOW + 1000)!;
    expect(verified.checkpoint.scope).toEqual(historical);
    const second = await readEthereumTransfers(historical, { now: NOW + 1000, rpc: provider(), pageReader: pages, resume: verified.checkpoint });
    expect(second.activities).toHaveLength(50); expect(second.status).toBe('complete');
    expect(second.finalized).toEqual(first.finalized); expect(second.requestedBlocks).toEqual(first.requestedBlocks);
    const progress = { chain, startedAt: NOW, expiresAt: NOW + ERC20_RESUME_TTL };
    const firstPublic: Erc20ResultWithProgress = { ...first, progress: { ...progress, round: 1, previousCount: 0, totalCount: 100, continuation: token } };
    const secondPublic: Erc20ResultWithProgress = { ...second, progress: { ...progress, round: 2, previousCount: 100, totalCount: 150, continuation: null } };
    const combined = mergeErc20Results(mergeErc20Results(null, firstPublic), secondPublic);
    expect(new Set(combined.activities.map(r => r.sourceId)).size).toBe(150);
    expect(combined.activities.slice(0, 100)).toEqual(first.activities);
    expect(combined.scope).toEqual(historical);
    const csv = walletActivityCsv(combined);
    expect(csv.match(/ethereum:1:/g)).toHaveLength(150); expect(csv).toContain('2020-09-01T00:00'); expect(csv).toContain('2020-10-02T00:00');
    expect(csv).toContain('누적 조회 횟수'); expect(csv).toContain('"누적 기록 수","150"');
    expect(csv).toContain('"\'123456789123456789123456789"'); expect(csv).toContain('"\'123456789.123456789123456789"');
    expect(csv).not.toContain(token); expect(csv).not.toContain(secret);
  });
});
