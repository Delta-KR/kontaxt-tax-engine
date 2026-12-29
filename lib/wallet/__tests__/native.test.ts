import { describe, expect, it, vi } from 'vitest';
import { NativeInvalidationError, createNativePageReader, readEthereumNative, type NativePageReader } from '../native';
import { nativeActivityCsv, type NativeScope } from '../native-activity';
import { verifyNativeTransaction } from '../native-verify';
import { kstInputTime } from '../activity';
import type { WalletRpc } from '../ethereum';

const NOW = Date.parse('2026-09-09T04:00:00Z');
const HEAD = 30000; const HEAD_TIME = NOW / 1000 - 900;
const OWNER = `0x${'a'.repeat(40)}`; const PEER = `0x${'b'.repeat(40)}`;
const hash = (n: number) => `0x${n.toString(16).padStart(64, '0')}`;
const hex = (n: number | bigint) => `0x${n.toString(16)}`;
const timestamp = (n: number) => HEAD_TIME - (HEAD - n) * 12;
const block = (n: number) => ({ number: hex(n), hash: hash(n), timestamp: hex(timestamp(n)), transactions: [] as string[] });
const scope: NativeScope = { address: OWNER, start: kstInputTime(NOW - 3600_000), end: kstInputTime(NOW - 1200_000) };
function fixture(n = HEAD - 50, index = 9) {
  const txHash = hash(n * 1000 + index);
  const candidate = { hash: txHash, block_number: n, position: index, timestamp: new Date(timestamp(n) * 1000).toISOString(), from: { hash: OWNER }, to: { hash: PEER } as { hash: string } | null, created_contract: null as { hash: string } | null };
  const tx = { hash: txHash, blockHash: hash(n), blockNumber: hex(n), transactionIndex: hex(index), from: OWNER, to: PEER as string | null, value: hex(10n ** 18n), gas: hex(50000), type: '0x2' };
  const receipt = { transactionHash: txHash, blockHash: hash(n), blockNumber: hex(n), transactionIndex: hex(index), from: OWNER, to: PEER as string | null, contractAddress: null as string | null,
    status: '0x1', type: '0x2', gasUsed: hex(21000), effectiveGasPrice: hex(1000000007), blobGasUsed: undefined as string | undefined, blobGasPrice: undefined as string | undefined };
  const transactions = Array.from({ length: index + 1 }, (_, i) => hash(n * 1000 + i));
  return { candidate, tx, receipt, canonical: { number: n, hash: hash(n), timestamp: timestamp(n), transactions } };
}
type Fixture = ReturnType<typeof fixture>;
function verify(f: Fixture, owner = OWNER) { return verifyNativeTransaction(owner, f.candidate, f.tx, f.receipt, f.canonical); }
function rpcProvider(fixtures = [fixture()]) {
  return vi.fn<WalletRpc>(async (method, params) => {
    if (method === 'eth_chainId') return '0x1';
    if (method === 'eth_getBlockByNumber') {
      const number = params[0] === 'finalized' ? HEAD : Number(BigInt(String(params[0])));
      const inBlock = fixtures.filter((f) => f.canonical.number === number);
      const transactions = Array.from({ length: inBlock.length ? Math.max(...inBlock.map((f) => f.candidate.position)) + 1 : 0 }, () => hash(0));
      for (const f of inBlock) transactions[f.candidate.position] = f.candidate.hash;
      return { ...block(number), transactions };
    }
    const f = fixtures.find((f) => f.candidate.hash === params[0]);
    if (method === 'eth_getTransactionByHash') return f?.tx ?? null;
    if (method === 'eth_getTransactionReceipt') return f?.receipt ?? null;
    throw new Error('unsupported method');
  });
}
const page = (items: unknown[], next_page_params: unknown = null) => ({ items, next_page_params });

describe('native transaction and receipt normalization (synthetic, no live API)', () => {
  it.each([0, 1, 2, 4])('uses actual receipt gas price and one fee for supported type %i', (type) => {
    const f = fixture(); f.tx.type = hex(type); f.receipt.type = hex(type);
    const row = verify(f);
    expect(row.requestedValueWei).toBe('1000000000000000000'); expect(row.transferredValueWei).toBe(row.requestedValueWei);
    expect(row.transactionFeeWei).toBe('21000000147000'); expect(row.addressFeeWei).toBe(row.transactionFeeWei);
    expect(row.raw.receipt.effectiveGasPrice).toBe(f.receipt.effectiveGasPrice);
  });
  it('keeps failed requested value but no transferred ETH, while charging actual gas', () => {
    const f = fixture(); f.receipt.status = '0x0';
    expect(verify(f)).toMatchObject({ executionStatus: 'failed', transferredValueWei: '0', requestedValueWei: '1000000000000000000', addressFeeWei: '21000000147000' });
  });
  it('never charges the receiving address and preserves zero-value transactions', () => {
    const f = fixture(); f.tx.value = '0x0';
    expect(verify(f, PEER)).toMatchObject({ direction: 'in', transferredValueWei: '0', transactionFeeWei: '21000000147000', addressFeeWei: '0' });
  });
  it('labels self transactions separately and charges their sender once', () => {
    const f = fixture(); f.tx.to = OWNER; f.receipt.to = OWNER; f.candidate.to = { hash: OWNER };
    expect(verify(f)).toMatchObject({ direction: 'self', addressFeeWei: '21000000147000' });
  });
  it('handles successful and failed contract creation without inventing a receiver', () => {
    const f = fixture(); f.tx.to = null; f.receipt.to = null; f.candidate.to = null; f.receipt.contractAddress = PEER;
    expect(verify(f)).toMatchObject({ direction: 'create', to: null, createdContract: PEER, transferredValueWei: '1000000000000000000' });
    f.receipt.status = '0x0';
    expect(verify(f)).toMatchObject({ executionStatus: 'failed', createdContract: null, transferredValueWei: '0', addressFeeWei: '21000000147000', raw: { receipt: { contractAddress: PEER } } });
    f.receipt.contractAddress = null;
    expect(verify(f)).toMatchObject({ executionStatus: 'failed', createdContract: null, transferredValueWei: '0' });
  });
  it('includes the queried created contract without charging it for its creator’s gas', () => {
    const f = fixture(); f.tx.to = null; f.receipt.to = null; f.candidate.to = null; f.receipt.contractAddress = PEER; f.candidate.created_contract = { hash: PEER };
    expect(verify(f, PEER)).toMatchObject({ direction: 'create', createdContract: PEER, addressFeeWei: '0', transactionFeeWei: '21000000147000' });
    f.receipt.contractAddress = OWNER; expect(() => verify(f, PEER)).toThrow();
  });
  it('adds blob fees exactly, including on a failed type-3 transaction', () => {
    const f = fixture(); f.tx.type = '0x3'; f.receipt.type = '0x3'; f.receipt.status = '0x0';
    f.receipt.blobGasUsed = hex(131072); f.receipt.blobGasPrice = hex(1234567890123456789n);
    const expectedBlob = 131072n * 1234567890123456789n;
    expect(verify(f)).toMatchObject({ blobFeeWei: expectedBlob.toString(), transactionFeeWei: (expectedBlob + 21000000147000n).toString(), transferredValueWei: '0' });
    f.receipt.blobGasPrice = undefined; expect(() => verify(f)).toThrow();
  });
  it.each([
    ['hash', (f: Fixture) => { f.receipt.transactionHash = hash(8); }],
    ['block', (f: Fixture) => { f.receipt.blockHash = hash(8); }],
    ['height', (f: Fixture) => { f.receipt.blockNumber = '0x1'; }],
    ['index', (f: Fixture) => { f.receipt.transactionIndex = '0x1'; }],
    ['block membership', (f: Fixture) => { f.canonical.transactions[f.candidate.position] = hash(99); }],
    ['sender', (f: Fixture) => { f.receipt.from = PEER; }],
    ['receiver', (f: Fixture) => { f.receipt.to = OWNER; }],
    ['time', (f: Fixture) => { f.candidate.timestamp = new Date(NOW - 7200_000).toISOString(); }],
    ['future type', (f: Fixture) => { f.tx.type = '0x5'; f.receipt.type = '0x5'; }],
    ['receipt type', (f: Fixture) => { f.receipt.type = '0x1'; }],
    ['non-blob extra fee', (f: Fixture) => { f.receipt.blobGasUsed = '0x1'; }],
    ['invalid gas', (f: Fixture) => { f.receipt.gasUsed = hex(60000); }],
    ['invalid status', (f: Fixture) => { f.receipt.status = '0x2'; }],
  ])('rejects inconsistent %s', (_name, change) => { const f = fixture(); change(f); expect(() => verify(f)).toThrow(); });
  it('rejects null/pending receipts and missing actual gas price rather than estimates', () => {
    const f = fixture(); expect(() => verifyNativeTransaction(OWNER, f.candidate, f.tx, null, f.canonical)).toThrow();
    const { effectiveGasPrice: _, ...missing } = f.receipt;
    expect(() => verifyNativeTransaction(OWNER, f.candidate, f.tx, missing, f.canonical)).toThrow();
  });
});

describe('native pagination and completeness (mocked)', () => {
  it('anchors the first page at the end-exclusive block and validates a complete result', async () => {
    const f = fixture(); const reader = vi.fn<NativePageReader>(async () => page([f.candidate]));
    const result = await readEthereumNative(scope, { now: NOW, rpc: rpcProvider(), pageReader: reader });
    expect(reader.mock.calls[0][1]).toEqual({ block_number: 29975, index: 0 });
    expect(result.status).toBe('complete'); expect(result.activities).toHaveLength(1); expect(result.coverageBasis).toBe('provider-pages');
  });
  it('accepts a contract-creation candidate when querying the created address', async () => {
    const f = fixture(); f.tx.to = null; f.receipt.to = null; f.candidate.to = null; f.receipt.contractAddress = PEER; f.candidate.created_contract = { hash: PEER };
    const result = await readEthereumNative({ ...scope, address: PEER }, { now: NOW, rpc: rpcProvider([f]), pageReader: async () => page([f.candidate]) });
    expect(result.status).toBe('complete'); expect(result.activities[0]).toMatchObject({ direction: 'create', addressFeeWei: '0' });
  });
  it('retains verified rows in an interrupted first page but no page coverage', async () => {
    const a = fixture(); const b = fixture(undefined, 8); b.receipt.status = '0x9';
    const result = await readEthereumNative(scope, { now: NOW, rpc: rpcProvider([a, b]), pageReader: async () => page([a.candidate, b.candidate]) });
    expect(result.status).toBe('partial'); expect(result.activities).toHaveLength(1); expect(result.checkedRanges).toEqual([]);
  });
  it('excludes the boundary block from coverage until the next page completes it', async () => {
    const a = fixture(); const reader = vi.fn<NativePageReader>().mockResolvedValueOnce(page([a.candidate], { block_number: 29950, index: 9 })).mockRejectedValue(new Error('429'));
    const result = await readEthereumNative(scope, { now: NOW, rpc: rpcProvider(), pageReader: reader });
    expect(result.status).toBe('partial'); expect(result.activities).toHaveLength(1); expect(result.checkedRanges).toEqual([{ from: 29951, to: 29974 }]);
  });
  it('finishes after a canonical boundary older than the selected range', async () => {
    const a = fixture(); const old = fixture(29000);
    const result = await readEthereumNative(scope, { now: NOW, rpc: rpcProvider([a, old]), pageReader: async () => page([a.candidate, old.candidate], { block_number: 29000, index: 9 }) });
    expect(result.status).toBe('complete'); expect(result.activities).toHaveLength(1); expect(result.uncheckedFromBlock).toBeNull();
  });
  it('does not accept an out-of-range boundary hash missing from its canonical block', async () => {
    const a = fixture(); const old = fixture(29000); const base = rpcProvider([a, old]);
    const result = await readEthereumNative(scope, { now: NOW, rpc: async (m, p) => m === 'eth_getBlockByNumber' && p[0] === hex(29000) ? block(29000) : base(m, p), pageReader: async () => page([a.candidate, old.candidate]) });
    expect(result.status).toBe('partial'); expect(result.activities).toHaveLength(1); expect(result.checkedRanges).toEqual([]);
  });
  it('handles a one-minute canonical block gap without an inverted or claimed checked range', async () => {
    const old = fixture(29924); old.candidate.timestamp = new Date((timestamp(29924) - 72) * 1000).toISOString();
    const base = rpcProvider([old]);
    const result = await readEthereumNative({ ...scope, start: kstInputTime(NOW - 31 * 60000), end: kstInputTime(NOW - 30 * 60000) }, {
      now: NOW, rpc: async (m, p) => {
        const response = await base(m, p);
        if (m !== 'eth_getBlockByNumber') return response;
        const header = response as ReturnType<typeof block>;
        return Number(BigInt(header.number)) < 29925 ? { ...header, timestamp: hex(Number(BigInt(header.timestamp)) - 72) } : header;
      }, pageReader: async () => page([old.candidate]),
    });
    expect(result.status).toBe('complete'); expect(result.activities).toEqual([]); expect(result.requestedBlocks).toBeNull();
    expect(result.checkedRanges).toEqual([]); expect(result.uncheckedFromBlock).toBeNull(); expect(result.reason).toContain('포함되는 확정 블록이 없어요');
  });
  it('deduplicates equal tx hashes and charges one fee', async () => {
    const f = fixture(); const rpc = rpcProvider();
    const result = await readEthereumNative(scope, { now: NOW, rpc, pageReader: async () => page([f.candidate, f.candidate]) });
    expect(result.activities).toHaveLength(1); expect(rpc.mock.calls.filter(([m]) => m === 'eth_getTransactionReceipt')).toHaveLength(1);
  });
  it('rejects a different hash claiming an occupied transaction index', async () => {
    const a = fixture(); const b = fixture(); b.candidate.hash = hash(88); b.tx.hash = hash(88); b.receipt.transactionHash = hash(88);
    const base = rpcProvider([a, b]);
    const result = await readEthereumNative(scope, { now: NOW,
      rpc: async (m, p) => m === 'eth_getBlockByNumber' && p[0] === hex(29950) ? { ...block(29950), transactions: a.canonical.transactions } : base(m, p),
      pageReader: async () => page([a.candidate, b.candidate]),
    });
    expect(result.status).toBe('partial'); expect(result.activities).toHaveLength(0); expect(result.checkedRanges).toEqual([]);
  });
  it('rejects an unrelated out-of-range record as a completion boundary', async () => {
    const old = fixture(29000); old.candidate.from.hash = PEER;
    const result = await readEthereumNative(scope, { now: NOW, rpc: rpcProvider(), pageReader: async () => page([old.candidate]) });
    expect(result.status).toBe('partial'); expect(result.checkedRanges).toEqual([]);
  });
  it.each([
    [null, { block_number: null, position: null, timestamp: null }],
    [null, { timestamp: new Date(NOW - 7200_000).toISOString() }],
    [{ url: 'https://other.example/' }, {}],
    [{ block_number: 29950, index: 8 }, {}],
  ])('does not turn pending, false timestamps or malformed cursors into success', async (cursor, change) => {
    const f = fixture();
    const result = await readEthereumNative(scope, { now: NOW, rpc: rpcProvider(), pageReader: async () => page([{ ...f.candidate, ...change }], cursor) });
    expect(result.status).toBe('partial'); expect(result.checkedRanges).toEqual([]);
  });
  it('reserves the final anchor request at the 100-request limit and keeps verified partial rows', async () => {
    const fixtures = Array.from({ length: 50 }, (_, i) => fixture(29950 - i, 0)); const rpc = rpcProvider(fixtures);
    const result = await readEthereumNative(scope, { now: NOW, rpc, pageReader: async () => page(fixtures.map((f) => f.candidate)) });
    expect(result.status).toBe('partial'); expect(result.activities.length).toBeGreaterThan(0); expect(result.activities.length).toBeLessThan(50);
    expect(result.checkedRanges).toEqual([]); expect(rpc.mock.calls.length + 1).toBeLessThanOrEqual(100);
    expect(rpc.mock.calls.at(-1)).toEqual(['eth_getBlockByNumber', [hex(HEAD), false]]);
  });
  it('reserves time for finality after a verified record when work time expires', async () => {
    let clock = 0; const a = fixture(); const b = fixture(undefined, 8); const base = rpcProvider([a, b]);
    const result = await readEthereumNative(scope, { now: NOW, clock: () => clock,
      rpc: async (m, p) => { const value = await base(m, p); if (m === 'eth_getTransactionReceipt') clock = 31000; return value; },
      pageReader: async () => page([a.candidate, b.candidate]),
    });
    expect(result.status).toBe('partial'); expect(result.activities).toHaveLength(1); expect(result.checkedRanges).toEqual([]);
  });
  it('clears rows if the final canonical anchor changes or cannot be revalidated', async () => {
    const base = rpcProvider();
    const result = await readEthereumNative(scope, { now: NOW, rpc: async (m, p) => m === 'eth_getBlockByNumber' && p[0] === hex(HEAD) ? { ...block(HEAD), hash: hash(7) } : base(m, p), pageReader: async () => page([fixture().candidate]) });
    expect(result.status).toBe('partial'); expect(result.activities).toEqual([]); expect(result.checkedRanges).toEqual([]);
  });
  it('clears rows when the final anchor returns a different timestamp with the same hash', async () => {
    const base = rpcProvider();
    const result = await readEthereumNative(scope, { now: NOW, rpc: async (m, p) => m === 'eth_getBlockByNumber' && p[0] === hex(HEAD) ? { ...block(HEAD), timestamp: hex(HEAD_TIME - 12) } : base(m, p), pageReader: async () => page([fixture().candidate]) });
    expect(result.status).toBe('partial'); expect(result.activities).toEqual([]);
  });
  it('marks the unfinalized tail partial and refuses stale finality/wrong chain', async () => {
    const result = await readEthereumNative({ ...scope, end: kstInputTime(NOW) }, { now: NOW, rpc: rpcProvider(), pageReader: async () => page([]) });
    expect(result.status).toBe('partial'); expect(result.pendingFinality).toBe(true);
    const base = rpcProvider();
    await expect(readEthereumNative(scope, { now: NOW, rpc: async (m, p) => m === 'eth_chainId' ? '0x89' : base(m, p) })).rejects.toThrow();
    await expect(readEthereumNative(scope, { now: NOW, rpc: async () => ({ ...block(HEAD), timestamp: hex(NOW / 1000 - 7200) }) })).rejects.toThrow();
  });
  it('carries scope/fee units/raw records and formula protection into CSV', async () => {
    const result = await readEthereumNative(scope, { now: NOW, rpc: rpcProvider(), pageReader: async () => page([fixture().candidate]) });
    result.reason = ' =HYPERLINK("example")'; const csv = nativeActivityCsv(result);
    for (const text of ['최상위', 'address_fee_wei', 'transaction_fee_wei', '21000000147000', '검증하지 않음', '세금 원장 반영', '"\' =HYPERLINK(']) expect(csv).toContain(text);
  });
});

describe('fixed public native page transport (mocked)', () => {
  it('sends only the documented block/index tuple, even with full returned cursor', async () => {
    const fetcher = vi.fn<typeof fetch>(async () => new Response(JSON.stringify(page([]))));
    await createNativePageReader(fetcher)(scope, { block_number: 29950, index: 9, items_count: 50, value: '0', hash: fixture().candidate.hash, inserted_at: '2026-09-09T01:00:00Z', fee: '1' });
    const url = new URL(String(fetcher.mock.calls[0][0]));
    expect(url.origin).toBe('https://eth.blockscout.com'); expect([...url.searchParams.keys()]).toEqual(['block_number', 'index']);
    expect(fetcher.mock.calls[0][1]).toMatchObject({ cache: 'no-store', redirect: 'error' });
  });
  it.each([403, 429, 500])('stops on HTTP %i without retry', async (status) => {
    const fetcher = vi.fn<typeof fetch>(async () => new Response('private provider detail', { status }));
    await expect(createNativePageReader(fetcher)(scope, { block_number: 1, index: 0 })).rejects.toThrow(); expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it('bounds each response to 512KB', async () => {
    const fetcher = vi.fn<typeof fetch>(async () => new Response(' '.repeat(512001)));
    await expect(createNativePageReader(fetcher)(scope, { block_number: 1, index: 0 })).rejects.toThrow();
  });
  it('accepts a nine-second page, then aborts a stalled page within the twelve-second budget without retry', async () => {
    vi.useFakeTimers();
    try {
      const delayed = vi.fn<typeof fetch>(() => new Promise(resolve => setTimeout(() => resolve(new Response(JSON.stringify(page([])))), 9000)));
      const pending = createNativePageReader(delayed)(scope, { block_number: 1, index: 0 });
      await vi.advanceTimersByTimeAsync(9000); await expect(pending).resolves.toEqual(page([]));
      const stalled = vi.fn<typeof fetch>((_url, init) => new Promise((_resolve, reject) => init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })));
      const failure = expect(createNativePageReader(stalled)(scope, { block_number: 1, index: 0 })).rejects.toThrow('조회 제공처');
      await vi.advanceTimersByTimeAsync(12000); await failure;
      expect(delayed).toHaveBeenCalledTimes(1); expect(stalled).toHaveBeenCalledTimes(1);
    } finally { vi.useRealTimers(); }
  });
});

describe('manual native continuation (synthetic public-provider responses)', () => {
  const many = () => Array.from({ length: 70 }, (_, n) => fixture(HEAD - 50, 100 - n));
  const reader = (fixtures: Fixture[]) => vi.fn(async (_scope: NativeScope, cursor: { block_number: number; index: number }) => {
    const eligible = fixtures.filter((f) => f.candidate.block_number < cursor.block_number || (f.candidate.block_number === cursor.block_number && f.candidate.position < cursor.index));
    const shown = eligible.slice(0, 50); const last = shown.at(-1);
    return page(shown.map((f) => f.candidate), eligible.length > shown.length && last ? { block_number: last.candidate.block_number, index: last.candidate.position } : null);
  });
  async function first() {
    const fixtures = many(); const pages = reader(fixtures);
    const result = await readEthereumNative(scope, { now: NOW, rpc: rpcProvider(fixtures), pageReader: pages });
    expect(result.checkpoint).not.toBeNull();
    return { fixtures, pages, result, checkpoint: result.checkpoint! };
  }
  it('moves through a partial first page within one block, then accumulates coverage without duplicate fees', async () => {
    const f = await first(); expect(f.result.activities.length).toBeLessThan(50); expect(f.result.checkedRanges).toEqual([]);
    expect(f.checkpoint.cursor.index).toBe(f.result.activities.at(-1)!.transactionIndex);
    const second = await readEthereumNative(scope, { now: NOW + 60_000, rpc: rpcProvider(f.fixtures), pageReader: f.pages, resume: f.checkpoint });
    expect(second.status).toBe('complete'); expect(second.checkpoint).toBeNull();
    const all = [...f.result.activities, ...second.activities];
    expect(all).toHaveLength(70); expect(new Set(all.map((a) => a.sourceId)).size).toBe(70);
    expect(all.reduce((v, a) => v + BigInt(a.addressFeeWei), 0n)).toBe(70n * 21000000147000n);
    expect(second.checkedRanges).toEqual([{ from: f.checkpoint.from, to: f.checkpoint.to }]);
  });
  it('does not skip a row whose receipt failed after an earlier row was committed', async () => {
    const fixtures = [fixture(HEAD - 50, 9), fixture(HEAD - 50, 8)]; const rpc = rpcProvider(fixtures); const pages = reader(fixtures);
    const first = await readEthereumNative(scope, { now: NOW, pageReader: pages, rpc: async (method, params) => {
      if (method === 'eth_getTransactionReceipt' && params[0] === fixtures[1].candidate.hash) throw new Error('timeout');
      return rpc(method, params);
    } });
    expect(first.activities).toHaveLength(1); expect(first.checkpoint!.cursor).toEqual({ block_number: HEAD - 50, index: 9 });
    const second = await readEthereumNative(scope, { now: NOW + 60_000, pageReader: pages, rpc: rpcProvider(fixtures), resume: first.checkpoint! });
    expect(second.activities.map((a) => a.transactionIndex)).toEqual([8]); expect(second.status).toBe('complete');
  });
  it('uses the original query clock at the 24-hour edge while enforcing continuation expiry', async () => {
    const range = { ...scope, start: kstInputTime(NOW - 24 * 3600_000), end: kstInputTime(NOW - 24 * 3600_000 + 60_000) };
    const fixtures = [fixture(22878, 9), fixture(22878, 8)]; const rpc = rpcProvider(fixtures); const pages = reader(fixtures);
    const first = await readEthereumNative(range, { now: NOW, pageReader: pages, rpc: async (m, p) => {
      if (m === 'eth_getTransactionReceipt' && p[0] === fixtures[1].candidate.hash) throw new Error('timeout'); return rpc(m, p);
    } });
    expect(first.checkpoint).not.toBeNull();
    const second = await readEthereumNative(range, { now: NOW + 60_000, pageReader: pages, rpc: rpcProvider(fixtures), resume: first.checkpoint! });
    expect(second.status).toBe('complete'); expect(second.activities).toHaveLength(1);
    await expect(readEthereumNative(range, { now: NOW + 1800_000, resume: first.checkpoint! })).rejects.toThrow('유효 시간');
  });
  it.each(['anchor-start', 'last-transaction', 'anchor-end'])('preserves prior data on transport failure at %s', async (stage) => {
    const f = await first(); const base = rpcProvider(f.fixtures); let anchors = 0;
    const rpc: WalletRpc = async (m, p) => {
      if (m === 'eth_getBlockByNumber' && p[0] === hex(HEAD)) {
        anchors++; if ((stage === 'anchor-start' && anchors === 1) || (stage === 'anchor-end' && anchors === 2)) throw new Error('temporary limit');
      }
      if (stage === 'last-transaction' && m === 'eth_getTransactionByHash') throw new Error('timeout');
      return base(m, p);
    };
    if (stage === 'anchor-end') {
      const result = await readEthereumNative(scope, { now: NOW + 1000, resume: f.checkpoint, rpc, pageReader: f.pages });
      expect(result.verificationFailed).toBe(true); expect(result.invalidated).toBe(false); expect(result.activities).toEqual([]); expect(result.checkpoint).toBeNull();
    } else {
      await expect(readEthereumNative(scope, { now: NOW + 1000, resume: f.checkpoint, rpc, pageReader: f.pages })).rejects.not.toBeInstanceOf(NativeInvalidationError);
    }
  });
  it.each(['anchor-start', 'last-fingerprint', 'anchor-end'])('invalidates only a demonstrated changed response at %s', async (stage) => {
    const f = await first(); const base = rpcProvider(f.fixtures); let anchors = 0;
    const rpc: WalletRpc = async (m, p) => {
      const value = await base(m, p);
      if (m === 'eth_getBlockByNumber' && p[0] === hex(HEAD)) {
        anchors++; if ((stage === 'anchor-start' && anchors === 1) || (stage === 'anchor-end' && anchors === 2)) return { ...(value as object), hash: hash(99) };
      }
      if (stage === 'last-fingerprint' && m === 'eth_getTransactionReceipt' && p[0] === f.checkpoint.last.candidate.hash) return { ...(value as object), effectiveGasPrice: '0x1' };
      return value;
    };
    if (stage === 'anchor-end') {
      const result = await readEthereumNative(scope, { now: NOW + 1000, resume: f.checkpoint, rpc, pageReader: f.pages });
      expect(result.invalidated).toBe(true); expect(result.activities).toEqual([]); expect(result.checkpoint).toBeNull();
    } else await expect(readEthereumNative(scope, { now: NOW + 1000, resume: f.checkpoint, rpc, pageReader: f.pages })).rejects.toBeInstanceOf(NativeInvalidationError);
  });
  it('rejects changed scope before provider calls and stops at cumulative limits', async () => {
    const f = await first(); const rpc = rpcProvider(f.fixtures);
    await expect(readEthereumNative({ ...scope, address: PEER }, { now: NOW, resume: f.checkpoint, rpc })).rejects.toThrow(); expect(rpc).not.toHaveBeenCalled();
    const result = await readEthereumNative(scope, { now: NOW, resume: { ...f.checkpoint, count: 999 }, rpc, pageReader: f.pages });
    expect(result.activities).toHaveLength(1); expect(result.status).toBe('partial'); expect(result.checkpoint).toBeNull(); expect(result.reason).toContain('누적 조회 한도');
    const finalRound = await readEthereumNative(scope, { now: NOW, resume: { ...f.checkpoint, rounds: 19 }, rpc: rpcProvider(f.fixtures), pageReader: reader(many().concat(Array.from({ length: 100 }, (_, n) => fixture(HEAD - 51, 100 - n)))) });
    expect(finalRound.checkpoint).toBeNull();
  });
});

describe('structurally unsafe partial pages never get a resumable cursor', () => {
  it.each(['order', 'malformed-row', 'cursor', 'fingerprint'])('keeps verified rows but disables continuation after %s', async (mode) => {
    const a = fixture(HEAD - 50, 9); const b = fixture(HEAD - 49, 8);
    const items: unknown[] = mode === 'order' ? [a.candidate, b.candidate] : mode === 'malformed-row' ? [a.candidate, { invalid: true }]
      : mode === 'fingerprint' ? [a.candidate, { ...a.candidate, created_contract: { hash: PEER } }] : [a.candidate];
    const result = await readEthereumNative(scope, { now: NOW, rpc: rpcProvider([a, b]), pageReader: async () => page(items, mode === 'cursor' ? { block_number: a.candidate.block_number, index: 8 } : null) });
    expect(result.status).toBe('partial'); expect(result.activities).toHaveLength(0); expect(result.checkpoint).toBeNull();
    expect(result.checkedRanges).toEqual([]); expect(result.reason).toContain('이어 조회는 중단');
  });
});

 it('checks an out-of-order unvisited page tail before issuing a budget-cut continuation', async () => {
    const fixtures = Array.from({ length: 49 }, (_, n) => fixture(HEAD - 50, 100 - n));
    const late = fixture(HEAD - 49, 1);
    const result = await readEthereumNative(scope, { now: NOW, rpc: rpcProvider([...fixtures, late]), pageReader: async () => page([...fixtures.map(f => f.candidate), late.candidate]) });
    expect(result.status).toBe('partial'); expect(result.checkpoint).toBeNull(); expect(result.activities).toEqual([]); expect(result.checkedRanges).toEqual([]);
  });
