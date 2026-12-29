import { describe, expect, it, vi } from 'vitest';
import { createBlockscoutPageReader, readEthereumTransfers, type WalletPageReader } from '../blockscout';
import { formatTokenAmount, kstInputTime, USDC_CONTRACT, walletActivityCsv, walletExplorerUrl, walletTimeRange, type WalletScope } from '../activity';
import type { WalletRpc } from '../ethereum';

const NOW = Date.parse('2026-09-09T04:00:00Z');
const HEAD = 30000; const HEAD_TIME = NOW / 1000 - 900;
const OWNER = `0x${'a'.repeat(40)}`; const PEER = `0x${'b'.repeat(40)}`;
const hash = (n: number) => `0x${n.toString(16).padStart(64, '0')}`;
const hex = (n: number) => `0x${n.toString(16)}`;
const scope: WalletScope = { address: OWNER, token: USDC_CONTRACT, start: kstInputTime(NOW - 3600_000), end: kstInputTime(NOW - 1200_000) };
const timestamp = (n: number) => HEAD_TIME - (HEAD - n) * 12;
const block = (n: number) => ({ number: hex(n), hash: hash(n), timestamp: hex(timestamp(n)) });
function log(n = HEAD - 50, index = 0) {
  return { block_number: n, block_hash: hash(n), log_index: index, transaction_hash: hash(n + 777),
    timestamp: new Date(timestamp(n) * 1000).toISOString(), from: { hash: OWNER }, to: { hash: PEER },
    token: { address_hash: USDC_CONTRACT, type: 'ERC-20', decimals: '6' }, total: { value: '1234567', decimals: '6' }, type: 'token_transfer' };
}
function provider() {
  return vi.fn<WalletRpc>(async (method, params) => {
    if (method === 'eth_chainId') return '0x1';
    if (method === 'eth_getBlockByNumber') return block(params[0] === 'finalized' ? HEAD : Number(BigInt(String(params[0]))));
    throw new Error('Only canonical headers may be read through RPC');
  });
}
const page = (items: unknown[], next_page_params: unknown = null) => ({ items, next_page_params });

describe('Blockscout indexed activity + PublicNode headers (mocked)', () => {
  it('preserves separate logs in one tx and exact original amount fields', async () => {
    const result = await readEthereumTransfers(scope, { now: NOW, rpc: provider(), pageReader: async () => page([log(undefined, 1), log()]) });
    expect(result.status).toBe('complete'); expect(result.activities).toHaveLength(2);
    expect(new Set(result.activities.map((a) => a.sourceId)).size).toBe(2);
    expect(result.activities[0]).toMatchObject({ rawAmount: '1234567', amount: '1.234567', eventStatus: 'finalized-log' });
    expect(result.activities[0].raw.total).toEqual({ value: '1234567', decimals: '6' });
  });
  it('deduplicates only identical source identities and preserves self-transfer direction', async () => {
    const self = { ...log(), to: { hash: OWNER } };
    const result = await readEthereumTransfers(scope, { now: NOW, rpc: provider(), pageReader: async () => page([self, self]) });
    expect(result.activities).toHaveLength(1); expect(result.activities[0].direction).toBe('self');
  });
  it('follows keyset pages until the selected start is passed', async () => {
    const reader = vi.fn<WalletPageReader>()
      .mockResolvedValueOnce(page([log()], { block_number: HEAD - 50, index: 0 }))
      .mockResolvedValueOnce(page([log(HEAD - 500)], { block_number: HEAD - 500, index: 0 }));
    const result = await readEthereumTransfers(scope, { now: NOW, rpc: provider(), pageReader: reader });
    expect(result.status).toBe('complete'); expect(result.activities).toHaveLength(1);
    expect(reader.mock.calls[1][1]).toEqual({ block_number: HEAD - 50, index: 0 });
    expect(result.uncheckedFromBlock).toBeNull();
  });
  it('retains previous validated pages and marks older unvisited blocks on failure', async () => {
    const reader = vi.fn<WalletPageReader>().mockResolvedValueOnce(page([log()], { block_number: HEAD - 50, index: 0 })).mockRejectedValue(new Error('429'));
    const result = await readEthereumTransfers(scope, { now: NOW, rpc: provider(), pageReader: reader });
    expect(result.status).toBe('partial'); expect(result.activities).toHaveLength(1);
    expect(result.checkedRanges[0].from).toBe(HEAD - 49); expect(result.uncheckedFromBlock).toBe(result.requestedBlocks?.from);
  });
  it('does not call a denied first page an empty success', async () => {
    const result = await readEthereumTransfers(scope, { now: NOW, rpc: provider(), pageReader: async () => { throw new Error('403'); } });
    expect(result.status).toBe('partial'); expect(result.activities).toEqual([]); expect(result.checkedRanges).toEqual([]);
  });
  it.each([
    ['wrong owner', { from: { hash: PEER } }], ['bad block hash', { block_hash: hash(8) }],
    ['bad amount', { total: { value: '-2', decimals: '6' } }], ['NFT', { token: { address_hash: USDC_CONTRACT, type: 'ERC-721', decimals: '6' } }],
    ['conflicting decimals', { total: { value: '1', decimals: '18' } }], ['bad timestamp', { timestamp: 'invalid' }],
  ])('fails closed for %s', async (_name, change) => {
    const result = await readEthereumTransfers(scope, { now: NOW, rpc: provider(), pageReader: async () => page([{ ...log(), ...change }]) });
    expect(result.status).toBe('partial'); expect(result.activities).toEqual([]);
  });
  it('rejects duplicate identities with conflicting values', async () => {
    const result = await readEthereumTransfers(scope, { now: NOW, rpc: provider(), pageReader: async () => page([log(), { ...log(), total: { value: '999', decimals: '6' } }]) });
    expect(result.status).toBe('partial'); expect(result.activities).toEqual([]);
  });
  it('rejects repeated and untrusted cursors instead of silently skipping pages', async () => {
    for (const cursor of [{ block_number: HEAD - 50, index: 0 }, { url: 'https://other.example/' }]) {
      const result = await readEthereumTransfers(scope, { now: NOW, rpc: provider(), pageReader: async () => page([log()], cursor) });
      expect(result.status).toBe('partial'); expect(result.reason).toBeTruthy();
    }
  });
  it('does not mark a partial boundary block as fully checked', async () => {
    const reader = vi.fn<WalletPageReader>().mockResolvedValueOnce(page([log(undefined, 9)], { block_number: HEAD - 50, index: 9 })).mockRejectedValue(new Error('timeout'));
    const result = await readEthereumTransfers(scope, { now: NOW, rpc: provider(), pageReader: reader });
    expect(result.checkedRanges[0].from).toBe(HEAD - 49);
  });
  it('omits another token and excludes unfinalized tail explicitly', async () => {
    const other = { ...log(), token: { address_hash: PEER, type: 'ERC-20', decimals: '6' } };
    const result = await readEthereumTransfers({ ...scope, end: kstInputTime(NOW) }, { now: NOW, rpc: provider(), pageReader: async () => page([other]) });
    expect(result.activities).toEqual([]); expect(result.pendingFinality).toBe(true); expect(result.status).toBe('partial');
  });
  it('skips provider mint/burn classifications while still reading transfer pages', async () => {
    const result = await readEthereumTransfers(scope, { now: NOW, rpc: provider(), pageReader: async () => page([
      { ...log(undefined, 2), type: 'token_burning' }, { ...log(undefined, 1), type: 'token_minting' }, log(),
    ]) });
    expect(result.status).toBe('complete'); expect(result.activities).toHaveLength(1);
  });
  it('does not stop early on a false boundary timestamp outside the selected period', async () => {
    const result = await readEthereumTransfers(scope, { now: NOW, rpc: provider(), pageReader: async () => page([
      { ...log(), timestamp: new Date(NOW - 7200_000).toISOString() },
    ], { block_number: HEAD - 50, index: 0 }) });
    expect(result.status).toBe('partial'); expect(result.checkedRanges).toEqual([]);
  });
  it('rejects a below-range completion row whose canonical timestamp contradicts the verified start boundary', async () => {
    const boundary = HEAD - 500; const falseTime = NOW / 1000 - 1800; const base = provider();
    const result = await readEthereumTransfers(scope, { now: NOW,
      rpc: async (method, params) => method === 'eth_getBlockByNumber' && params[0] === hex(boundary)
        ? { ...block(boundary), timestamp: hex(falseTime) } : base(method, params),
      pageReader: async () => page([log(), { ...log(boundary), timestamp: new Date(falseTime * 1000).toISOString() }], { block_number: boundary, index: 0 }),
    });
    // Matching provider/RPC timestamps are not enough: this older block cannot
    // prove the start has been passed when its time is inside the selected range.
    expect(result.status).toBe('partial'); expect(result.activities).toHaveLength(1);
    expect(result.checkedRanges).toEqual([]); expect(result.uncheckedFromBlock).toBe(result.requestedBlocks?.from);
    expect(result.checkpoint).toBeNull(); expect(result.reason).toContain('이어 조회는 중단');
  });
  it('rejects an in-range row with an out-of-range timestamp even when the page boundary is valid', async () => {
    const result = await readEthereumTransfers(scope, { now: NOW, rpc: provider(), pageReader: async () => page([
      { ...log(HEAD - 50), timestamp: new Date(NOW - 5400_000).toISOString() }, log(HEAD - 1000),
    ]) });
    expect(result.status).toBe('partial'); expect(result.activities).toEqual([]); expect(result.checkedRanges).toEqual([]);
  });
  it('invalidates all rows if the finalized anchor changes', async () => {
    const base = provider();
    const result = await readEthereumTransfers(scope, { now: NOW, rpc: async (m, p) => m === 'eth_getBlockByNumber' && p[0] === hex(HEAD) ? { ...block(HEAD), hash: hash(7) } : base(m, p), pageReader: async () => page([log()]) });
    expect(result.status).toBe('partial'); expect(result.activities).toEqual([]); expect(result.checkedRanges).toEqual([]);
  });
  it('preserves raw units when decimals are absent', async () => {
    const raw = { ...log(), token: { ...log().token, decimals: null }, total: { value: '1234567', decimals: null } };
    const result = await readEthereumTransfers(scope, { now: NOW, rpc: provider(), pageReader: async () => page([raw]) });
    expect(result.metadataAvailable).toBe(false); expect(result.activities[0].amount).toBeNull();
  });
  it('rejects an oversized provider page', async () => {
    const result = await readEthereumTransfers(scope, { now: NOW, rpc: provider(), pageReader: async () => page(Array.from({ length: 51 }, () => log())) });
    expect(result.status).toBe('partial'); expect(result.activities).toEqual([]);
  });
  it('requires fresh finality and Ethereum chain identity', async () => {
    const base = provider();
    await expect(readEthereumTransfers(scope, { now: NOW, rpc: async (m, p) => m === 'eth_chainId' ? '0x89' : base(m, p) })).rejects.toThrow();
    await expect(readEthereumTransfers(scope, { now: NOW, rpc: async (m, p) => m === 'eth_getBlockByNumber' ? { ...block(HEAD), timestamp: hex(NOW / 1000 - 7200) } : base(m, p) })).rejects.toThrow();
  });
  it('rejects overflow dates, future periods, and excessive time windows', () => {
    expect(walletTimeRange({ ...scope, start: '2026-02-31T00:00' }, NOW)).toBeNull();
    expect(walletTimeRange({ ...scope, start: kstInputTime(NOW - 25 * 3600_000) }, NOW)).toBeNull();
    expect(walletTimeRange({ ...scope, end: kstInputTime(NOW + 60000) }, NOW)).toBeNull();
  });
  it('includes coverage metadata even for an empty partial CSV and prevents formula interpretation', async () => {
    const result = await readEthereumTransfers({ ...scope, end: kstInputTime(NOW) }, { now: NOW, rpc: provider(), pageReader: async () => page([]) });
    result.reason = ' =HYPERLINK("https://example.com")'; const csv = walletActivityCsv(result);
    expect(csv).toContain('Ethereum ERC-20 Transfer'); expect(csv).toContain('일부 구간 미확인');
    expect(csv).toContain('세금 원장 반영'); expect(csv).toContain('ETH 송금'); expect(csv).toContain('"\' =HYPERLINK('); expect(csv).toContain('log_index');
  });
  it('formats uint256 as decimal strings and validates explorer links', () => {
    expect(formatTokenAmount('0', 6)).toBe('0'); expect(formatTokenAmount('10000000', 6)).toBe('10');
    expect(formatTokenAmount('123456789123456789123456789', 18)).toBe('123456789.123456789123456789');
    expect(walletExplorerUrl('javascript:alert(1)')).toBeNull(); expect(walletExplorerUrl(OWNER)).toBe(`https://etherscan.io/address/${OWNER}`);
  });
});

describe('Blockscout documented fixed-origin HTTP transport (mocked)', () => {
  it('uses only validated cursor numbers, no-store, redirect rejection and timeout', async () => {
    const fetcher = vi.fn<typeof fetch>(async () => new Response(JSON.stringify(page([]))));
    await createBlockscoutPageReader(fetcher)(scope, { block_number: 200, index: 3 });
    const url = String(fetcher.mock.calls[0][0]); expect(url).toContain('https://eth.blockscout.com/api/v2/addresses/');
    expect(url).toContain('block_number=200'); expect(url).toContain('index=3'); expect(url).toContain('type=ERC-20');
    expect(fetcher.mock.calls[0][1]).toMatchObject({ cache: 'no-store', redirect: 'error' });
  });
  it.each([403, 429, 500])('fails on %s without retry', async (status) => {
    const fetcher = vi.fn<typeof fetch>(async () => new Response('raw detail', { status }));
    await expect(createBlockscoutPageReader(fetcher)(scope, null)).rejects.toThrow(); expect(fetcher).toHaveBeenCalledTimes(1);
  });
});
