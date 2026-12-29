import { describe, expect, it, vi } from 'vitest';
import { erc20TimeRange, kstInputTime, USDC_CONTRACT, walletTimeRange, type WalletScope } from '../activity';
import { readEthereumTransfers, type WalletPageReader } from '../blockscout';
import type { WalletRpc } from '../ethereum';

const NOW = Date.parse('2026-09-21T14:55:00Z');
const HEAD = 23_000_000; const HEAD_TIME = NOW / 1000 - 900;
const OWNER = `0x${'a'.repeat(40)}`; const PEER = `0x${'b'.repeat(40)}`;
const scope: WalletScope = { address: OWNER, token: USDC_CONTRACT, start: '2026-08-22T00:00', end: '2026-08-22T06:00' };
const hash = (n: number) => `0x${n.toString(16).padStart(64, '0')}`;
const hex = (n: number) => `0x${n.toString(16)}`;
const timestamp = (number: number) => HEAD_TIME - (HEAD - number) * 12
  - (Math.floor(HEAD / 127) - Math.floor(number / 127)) * 12;
const block = (number: number) => ({ number: hex(number), hash: hash(number), timestamp: hex(timestamp(number)) });
function provider() {
  return vi.fn<WalletRpc>(async (method, params) => {
    if (method === 'eth_chainId') return '0x1';
    if (method === 'eth_getBlockByNumber') return block(params[0] === 'finalized' ? HEAD : Number(BigInt(String(params[0]))));
    throw new Error('Unexpected RPC');
  });
}
function lowerBound(target: number) {
  let number = HEAD;
  while (timestamp(number - 1) >= target) number--;
  return number;
}
function log(number: number, index: number) {
  return {
    block_number: number, block_hash: hash(number), log_index: index, transaction_hash: hash(number + 777),
    timestamp: new Date(timestamp(number) * 1000).toISOString(), from: { hash: OWNER }, to: { hash: PEER },
    token: { address_hash: USDC_CONTRACT, type: 'ERC-20', decimals: '6' }, total: { value: '1234567', decimals: '6' }, type: 'token_transfer',
  };
}
function reader(rows: ReturnType<typeof log>[]) {
  return vi.fn<WalletPageReader>(async (_scope, cursor) => {
    const remaining = rows.filter((row) => !cursor || row.block_number < cursor.block_number || (row.block_number === cursor.block_number && row.log_index < cursor.index));
    const items = remaining.slice(0, 50); const last = items.at(-1);
    return { items, next_page_params: remaining.length > 50 && last ? { block_number: last.block_number, index: last.log_index } : null };
  });
}

describe('ERC-20 calendar horizon independent from native receipt horizon', () => {
  it('accepts historical 31-day intervals and preserves the narrower native window', () => {
    expect(erc20TimeRange(scope, NOW)).toEqual({ start: Date.parse('2026-08-22T00:00:00+09:00') / 1000, end: Date.parse('2026-08-22T06:00:00+09:00') / 1000 });
    const recent = { start: kstInputTime(NOW - 3600_000), end: kstInputTime(NOW - 60_000) };
    expect(erc20TimeRange(recent, NOW)).toEqual(walletTimeRange(recent, NOW));
    expect(walletTimeRange(scope, NOW)).toBeNull();
    expect(erc20TimeRange({ start: '2020-01-01T00:00', end: '2020-02-01T00:00' }, NOW)).not.toBeNull();
    expect(erc20TimeRange({ start: '2020-01-01T00:00', end: '2020-02-01T00:01' }, NOW)).toBeNull();
  });

  it('keeps an old interval eligible across KST midnight and year transitions', () => {
    const historical = { start: '2020-01-01T00:00', end: '2020-02-01T00:00' };
    expect(erc20TimeRange(historical, Date.parse('2026-09-21T14:59:59.999Z')))
      .toEqual(erc20TimeRange(historical, Date.parse('2026-09-21T15:00:00Z')));
    expect(erc20TimeRange(historical, Date.parse('2027-01-05T03:00:00Z'))).not.toBeNull();
    expect(erc20TimeRange({ start: '2028-02-29T00:00', end: '2028-03-01T00:00' }, Date.parse('2028-03-01T03:00:00Z'))).not.toBeNull();
  });

  it.each([
    { start: '2026-08-01T12:00', end: '2026-09-01T12:01' },
    { start: '2026-09-21T12:00', end: '2026-09-21T12:00' },
    { start: '2026-09-21T12:01', end: '2026-09-21T12:00' },
    { start: '2026-09-21T23:00', end: '2026-09-21T23:56' },
    { start: '2026-08-32T00:00', end: '2026-09-01T01:00' },
    { start: '2026-09-21T24:00', end: '2026-09-22T01:00' },
    { start: '2026-09-21T09:00', end: '2026-09-21T10:60' },
  ])('rejects invalid dates, reversed/future intervals and more than31days: %j', (range) => {
    expect(erc20TimeRange(range, NOW)).toBeNull();
  });

  it('rejects calendar normalization even within the allowed horizon', () => {
    const now = Date.parse('2026-03-05T03:00:00Z');
    expect(erc20TimeRange({ start: '2026-02-31T00:00', end: '2026-03-03T01:00' }, now)).toBeNull();
    expect(erc20TimeRange({ start: '2026-02-29T00:00', end: '2026-03-01T01:00' }, now)).toBeNull();
  });
});

describe('historical ERC-20 provider traversal', () => {
  it('starts directly at exact historical boundaries with missed slots, then rechecks the finalized anchor', async () => {
    const rpc = provider(); const pageReader = vi.fn<WalletPageReader>(async () => ({ items: [], next_page_params: null }));
    const result = await readEthereumTransfers(scope, { now: NOW, rpc, pageReader });
    const time = erc20TimeRange(scope, NOW)!; const from = lowerBound(time.start); const to = lowerBound(time.end) - 1;
    expect(result.requestedBlocks).toEqual({ from, to });
    expect(pageReader).toHaveBeenCalledExactlyOnceWith(scope, { block_number: to + 1, index: 0 });
    expect(result.status).toBe('complete'); expect(result.checkedRanges).toEqual([{ from, to }]);
    expect(result.pendingFinality).toBe(false);
    expect(rpc.mock.calls.at(-1)).toEqual(['eth_getBlockByNumber', [hex(HEAD), false]]);
    expect(rpc.mock.calls.length + pageReader.mock.calls.length).toBeLessThanOrEqual(18);
  });

  it('rejects budget exhaustion before boundaries without fetching a page or claiming completion', async () => {
    let elapsed = 0; const base = provider();
    const rpc: WalletRpc = async (method, params) => { const result = await base(method, params); elapsed += 8000; return result; };
    const pageReader = vi.fn<WalletPageReader>();
    await expect(readEthereumTransfers(scope, { now: NOW, rpc, pageReader, clock: () => elapsed })).rejects.toThrow('조회 한도');
    expect(pageReader).not.toHaveBeenCalled();
  });

  it('keeps the 100-request cap and reserves the last RPC for anchor verification after historical lookup', async () => {
    const number = lowerBound(erc20TimeRange(scope, NOW)!.end) - 10;
    const rows = Array.from({ length: 150 }, (_, index) => log(number - index, 0));
    const rpc = provider(); const pageReader = reader(rows);
    const result = await readEthereumTransfers(scope, { now: NOW, rpc, pageReader });
    expect(rpc.mock.calls.length + pageReader.mock.calls.length).toBe(100);
    expect(rpc.mock.calls.at(-1)).toEqual(['eth_getBlockByNumber', [hex(HEAD), false]]);
    expect(result.status).toBe('partial'); expect(result.verificationFailed).toBe(false);
    expect(result.activities.length).toBeGreaterThan(0); expect(result.activities.length).toBeLessThan(100);
    expect(result.checkpoint?.count).toBe(result.activities.length);
    const second = await readEthereumTransfers(scope, { now: NOW + 1000, rpc: provider(), pageReader: reader(rows), resume: result.checkpoint! });
    expect(second.status).toBe('complete'); expect(second.activities.length + result.activities.length).toBe(150);
  });

  it.each(['null', 'number', 'timestamp', 'nonmonotonic', 'timeout'])('fails closed on %s during historical boundary lookup', async (kind) => {
    const base = provider(); const pageReader = vi.fn<WalletPageReader>();
    const rpc: WalletRpc = async (method, params) => {
      if (method !== 'eth_getBlockByNumber' || params[0] === 'finalized') return base(method, params);
      const number = Number(BigInt(String(params[0])));
      if (kind === 'null') return null;
      if (kind === 'timeout') throw new Error('timeout');
      if (kind === 'number') return { ...block(number), number: hex(number + 1) };
      if (kind === 'timestamp') return { ...block(number), timestamp: '-1' };
      return { ...block(number), timestamp: hex(HEAD_TIME) };
    };
    await expect(readEthereumTransfers(scope, { now: NOW, rpc, pageReader })).rejects.toThrow();
    expect(pageReader).not.toHaveBeenCalled();
  });

  it('resumes a signed historical scope across KST midnight until its original 30-minute expiry', async () => {
    const time = erc20TimeRange(scope, NOW)!; const number = lowerBound(time.end) - 10;
    const rows = Array.from({ length: 150 }, (_, index) => log(number, 149 - index));
    const pageReader = reader(rows);
    const first = await readEthereumTransfers(scope, { now: NOW, rpc: provider(), pageReader });
    expect(first.activities).toHaveLength(100); expect(first.checkpoint).not.toBeNull();
    const nextDay = NOW + 10 * 60_000;
    expect(erc20TimeRange(scope, nextDay)).not.toBeNull();
    const rpc = provider();
    const second = await readEthereumTransfers(scope, { now: nextDay, rpc, pageReader, resume: first.checkpoint! });
    expect(second.status).toBe('complete'); expect(second.activities).toHaveLength(50);
    expect(second.requestedBlocks).toEqual(first.requestedBlocks);
    expect(rpc.mock.calls.filter(([method]) => method === 'eth_getBlockByNumber')).toHaveLength(3);
    await expect(readEthereumTransfers(scope, { now: first.checkpoint!.expiresAt, resume: first.checkpoint!, rpc: provider(), pageReader })).rejects.toThrow('유효 시간');
  });
});
