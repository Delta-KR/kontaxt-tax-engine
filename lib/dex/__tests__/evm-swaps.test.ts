import { afterEach, describe, expect, it, vi } from 'vitest';
import { readEvmSwaps } from '../evm-swaps.server';
import { evmSwapsCsv, evmSwapsDateRange, evmSwapsJson, evmSwapsResultSchema, formatSignedSwapAmount } from '../evm-swaps';
import { EVM_DEX_NETWORKS, EVM_V3_DEPLOYMENTS, ERC20_TRANSFER_TOPIC, PANCAKE_V3_SWAP_TOPIC, SLIPSTREAM_READ_SELECTORS, V3_READ_SELECTORS, V3_SWAP_TOPIC } from '../evm-deployments';
import { WALLET_HOLDINGS_NETWORKS } from '../../wallet/holdings';

const NOW = Date.parse('2026-09-09T12:00:00Z');
const OWNER = '00000000-0000-4000-8000-000000000001';
const address = (n: number) => `0x${n.toString(16).padStart(40, '0')}`;
const hash = (n: number) => `0x${n.toString(16).padStart(64, '0')}`;
const hex = (n: number | bigint) => `0x${n.toString(16)}`;
const abi = (n: number | bigint) => `0x${BigInt.asUintN(256, BigInt(n)).toString(16).padStart(64, '0')}`;
const addressWord = (a: string) => `0x${a.slice(2).padStart(64, '0')}`;
const ADDRESS = address(999); const ROUTER = address(1000); const POOL = address(2000);
const request = { ownerId: OWNER, address: ADDRESS, network: 'ethereum', protocol: 'uniswap-v3', startDate: '2026-09-08', endDate: '2026-09-08' } as const;
type Call = { method: string; params: unknown[]; id: number; jsonrpc: string };
type Log = { address: string; topics: string[]; data: string; logIndex: string; transactionHash: string; blockHash: string; blockNumber: string; transactionIndex: string; removed: boolean };
function fixture(i = 0) {
  const blockNumber = 100 + i; const txHash = hash(1000 + i); const timestamp = Date.parse('2026-09-08T12:00:00Z') / 1000 + i * 12;
  const block = { number: hex(blockNumber), hash: hash(blockNumber), timestamp: hex(timestamp), transactions: [txHash] };
  const tx = { hash: txHash, blockHash: block.hash, blockNumber: block.number, transactionIndex: '0x0', from: ADDRESS, to: ROUTER as string | null, value: '0x0', gas: hex(1000000), type: '0x2' };
  const rc = { transactionHash: txHash, blockHash: block.hash, blockNumber: block.number, transactionIndex: '0x0', from: ADDRESS, to: ROUTER as string | null, status: '0x1', gasUsed: hex(21000), effectiveGasPrice: hex(1000000001), logs: [] as Log[], l1Fee: undefined as string | undefined };
  const candidate = { hash: txHash, block_number: blockNumber, position: 0, timestamp: new Date(timestamp * 1000).toISOString(), from: { hash: ADDRESS } };
  const baseLog = (index: number): Omit<Log, 'address' | 'topics' | 'data'> => ({ logIndex: hex(index), transactionHash: txHash, blockHash: block.hash, blockNumber: block.number, transactionIndex: '0x0', removed: false });
  const swap = (index = 0, pool = POOL, amount0: bigint = 9007199254740993123456789n, amount1 = -123456789n): Log => ({ ...baseLog(index), address: pool, topics: [V3_SWAP_TOPIC, addressWord(ROUTER), addressWord(ADDRESS)], data: '0x' + [amount0, amount1, 2n ** 96n, 123456n, -1n].map((n) => abi(n).slice(2)).join('') });
  const transfer = (index: number, token: string, from: string, to: string, value: bigint): Log => ({ ...baseLog(index), address: token, topics: [ERC20_TRANSFER_TOPIC, addressWord(from), addressWord(to)], data: abi(value) });
  rc.logs = [swap(), transfer(1, address(1), ADDRESS, POOL, 100n), transfer(2, address(2), POOL, ADDRESS, 90n)];
  return { block, tx, rc, candidate, swap, transfer };
}
type Fixture = ReturnType<typeof fixture>;
const anchor = { number: '0x10000', hash: hash(65536), timestamp: hex(NOW / 1000 - 900), transactions: [] as string[] };
type Config = {
  fixtures?: Fixture[]; network?: 'ethereum' | 'base'; items?: unknown[]; more?: unknown;
  factoryResult?: string; chain?: unknown; decimals?: unknown; failDecimals?: boolean; fee?: number; tickSpacing?: string; poolFactory?: string;
  mutate?: (call: Call, result: unknown, count: number) => unknown;
  intercept?: (calls: Call[], index: boolean) => Response | null;
};
function provider(config: Config = {}) {
  const fixtures = config.fixtures ?? [fixture()];
  const observed: { url: string; init?: RequestInit; calls: Call[] }[] = []; const counts = new Map<string, number>();
  const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
    const url = String(input); const calls: Call[] = init?.body ? JSON.parse(String(init.body)) : [];
    observed.push({ url, init, calls });
    const intercepted = config.intercept?.(calls, calls.length === 0); if (intercepted) return intercepted;
    if (!calls.length) return Response.json({ items: config.items ?? fixtures.map((f) => f.candidate), next_page_params: config.more ?? null });
    return Response.json(calls.map((call) => {
      let result: unknown; const key = call.method + JSON.stringify(call.params); const count = (counts.get(key) ?? 0) + 1; counts.set(key, count);
      const f = fixtures.find((f) => f.tx.hash === call.params[0]);
      if (call.method === 'eth_chainId') result = config.chain ?? hex(EVM_DEX_NETWORKS[config.network ?? 'ethereum'].chainId);
      else if (call.method === 'eth_getBlockByNumber') result = call.params[0] === 'finalized' || call.params[0] === anchor.number ? { ...anchor } : structuredClone(fixtures.find((f) => f.block.number === call.params[0])?.block ?? null);
      else if (call.method === 'eth_getTransactionByHash') result = f?.tx ?? null;
      else if (call.method === 'eth_getTransactionReceipt') result = f?.rc ?? null;
      else if (call.method === 'eth_call') {
        const { to, data } = call.params[0] as { to: string; data: string };
        const index = to === POOL ? 0 : to === address(2001) ? 1 : 2;
        if (data === V3_READ_SELECTORS.token0) result = addressWord(address(index + 1));
        else if (data === V3_READ_SELECTORS.token1) result = addressWord(address(index + 2));
        else if (data === V3_READ_SELECTORS.fee) result = abi(config.fee ?? 3000);
        else if (data === SLIPSTREAM_READ_SELECTORS.tickSpacing) result = config.tickSpacing ?? abi(100);
        else if (data === SLIPSTREAM_READ_SELECTORS.factory) result = addressWord(config.poolFactory ?? EVM_V3_DEPLOYMENTS.base['aerodrome-slipstream'].factories[0]);
        else if (data.startsWith(V3_READ_SELECTORS.getPool) || data.startsWith(SLIPSTREAM_READ_SELECTORS.getPool)) {
          const token0 = BigInt(`0x${data.slice(10, 74)}`); result = addressWord(config.factoryResult ?? address(1999 + Number(token0)));
        } else if (data === V3_READ_SELECTORS.decimals) {
          if (config.failDecimals) return { id: call.id, jsonrpc: '2.0', error: { code: 3, message: 'untrusted secret provider text' } };
          result = config.decimals ?? abi(6);
        } else throw new Error('unexpected calldata');
      } else throw new Error('unexpected RPC method');
      result = config.mutate ? config.mutate(call, structuredClone(result), count) : result;
      return { id: call.id, jsonrpc: '2.0', result };
    }).reverse());
  });
  return { fetch, observed };
}
function pancakeSwap(f: Fixture, index = 0, pool = POOL, fee0 = 17n, fee1 = 0n): Log {
  const log = f.swap(index, pool);
  return { ...log, topics: [PANCAKE_V3_SWAP_TOPIC, ...log.topics.slice(1)], data: log.data + abi(fee0).slice(2) + abi(fee1).slice(2) };
}
const deps = (fetch: typeof globalThis.fetch) => ({ expectedOwnerId: OWNER, now: () => NOW, fetch });
afterEach(() => vi.useRealTimers());

describe('Uniswap v3 source evidence (synthetic fixtures only)', () => {
  it.each(['ethereum', 'base'] as const)('verifies %s factory registration at the exact receipt block and preserves signed pool deltas', async (network) => {
    const p = provider({ network }); const result = await readEvmSwaps({ ...request, network }, deps(p.fetch));
    expect(result).toMatchObject({ ownerId: OWNER, status: 'partial', valuation: null, taxImport: false, ownership: 'not-verified', coverage: { completeness: 'unverified', atomicity: 'per-transaction-not-atomic', verifiedSwapCount: 1 } });
    const tx = result.transactions[0];
    expect(tx.poolSwaps[0]).toMatchObject({ factory: EVM_V3_DEPLOYMENTS[network]['uniswap-v3'].factory, amount0Raw: '9007199254740993123456789', amount1Raw: '-123456789', amount0: '9007199254740993123.456789', amount1: '-123.456789', tick: -1, amountsRepresent: 'pool-balance-deltas', protocol: 'uniswap-v3', protocolFees: null });
    expect(tx.walletTransfers.map((leg) => leg.rawAmount)).toEqual(['100', '90']);
    expect(tx.walletLegAlignment).toBe('not-attributed-to-pools');
    expect(tx.feeComponents).toMatchObject({ executionFeeWei: '21000000021000', totalFeeWei: null, basis: 'receipt-components-only' });
    for (const observed of p.observed) {
      expect(observed.init).toMatchObject({ cache: 'no-store', redirect: 'error' });
      expect(observed.url.startsWith(EVM_DEX_NETWORKS[network].rpcUrl) || observed.url.startsWith(EVM_DEX_NETWORKS[network].indexerUrl)).toBe(true);
      for (const call of observed.calls.filter((call) => call.method === 'eth_call')) expect(call.params[1]).toEqual({ blockHash: fixture().block.hash, requireCanonical: true });
    }
    const factoryCalls = p.observed.flatMap((item) => item.calls).filter((call) => call.method === 'eth_call' && (call.params[0] as { data: string }).data.startsWith(V3_READ_SELECTORS.getPool));
    expect(factoryCalls).toHaveLength(1); expect((factoryCalls[0].params[0] as { to: string }).to).toBe(EVM_V3_DEPLOYMENTS[network]['uniswap-v3'].factory);
  });

  it('keeps multihop pool events and unrelated wallet legs separate, with gas charged once per transaction', async () => {
    const f = fixture();
    f.rc.logs = [f.swap(0, POOL, 100n, -95n), f.swap(1, address(2001), 95n, -90n),
      f.transfer(2, address(1), ADDRESS, POOL, 100n), f.transfer(3, address(2), POOL, address(2001), 95n),
      f.transfer(4, address(3), address(2001), ADDRESS, 90n), f.transfer(5, address(99), ADDRESS, address(50), 7n)];
    f.rc.l1Fee = hex(12345);
    const p = provider({ fixtures: [f], network: 'base' }); const result = await readEvmSwaps({ ...request, network: 'base' }, deps(p.fetch));
    const tx = result.transactions[0]; expect(tx.poolSwaps).toHaveLength(2); expect(tx.walletTransfers).toHaveLength(3);
    expect(tx.walletTransfers[2]).toMatchObject({ token: address(99), decimals: null, amount: null, attribution: 'not-attributed-to-pools' });
    expect(tx.feeComponents).toMatchObject({ executionFeeWei: '21000000021000', l1FeeWei: '12345', totalFeeWei: null });
    expect(tx.poolSwaps.every((swap) => !('feeWei' in swap))).toBe(true);
  });

  it('refuses a spoofed Swap emitter even when token/fee functions imitate a genuine pool', async () => {
    const p = provider({ factoryResult: address(7777) }); const result = await readEvmSwaps(request, deps(p.fetch));
    expect(result.transactions[0]).toMatchObject({ poolSwaps: [], swapStatus: 'unverified', unverifiedSwapLogs: [{ pool: POOL, reason: 'unregistered-pool' }] });
    expect(result.coverage.noSwapCount).toBe(0); expect(result.coverage.verifiedSwapCount).toBe(0);
    expect(result.transactions[0].walletTransfers).toHaveLength(2);
  });

  it('labels unavailable historical state without replacing it with latest-state pool metadata', async () => {
    const p = provider({ intercept: (calls) => calls[0]?.method === 'eth_call' ? Response.json(calls.map((call) => ({ jsonrpc: '2.0', id: call.id, error: { code: -32000, message: 'historical state secret-provider-detail is not available' } }))) : null });
    const result = await readEvmSwaps(request, deps(p.fetch));
    expect(result.transactions[0].unverifiedSwapLogs[0].reason).toBe('historical-state-unavailable');
    expect(result.transactions[0].poolSwaps).toHaveLength(0); expect(result.transactions[0].walletTransfers).toHaveLength(2);
    expect(JSON.stringify(result)).not.toContain('secret-provider-detail');
    expect(p.observed.flatMap((item) => item.calls).filter((call) => call.method === 'eth_call').every((call) => typeof call.params[1] === 'object')).toBe(true);
  });

  it('retains failed and successful non-swap transactions in counts', async () => {
    const failed = fixture(0); failed.rc.status = '0x0'; failed.rc.logs = [];
    const other = fixture(1); other.rc.logs = [];
    const p = provider({ fixtures: [failed, other] }); const result = await readEvmSwaps(request, deps(p.fetch));
    expect(result.coverage).toMatchObject({ failedCount: 1, noSwapCount: 1, selectedCount: 2, verifiedSwapCount: 0 });
    expect(result.transactions).toHaveLength(2); expect(result.transactions.find((tx) => tx.executionStatus === 'failed')?.feeComponents.executionFeeWei).toBe('21000000021000');
  });

  it('caps selection at five latest outgoing transactions and never follows untrusted cursors', async () => {
    const fixtures = Array.from({ length: 8 }, (_, i) => { const f = fixture(i); f.rc.logs = []; return f; });
    const p = provider({ fixtures, more: { url: 'http://169.254.169.254' } }); const result = await readEvmSwaps(request, deps(p.fetch));
    expect(result.coverage).toMatchObject({ pageItems: 8, matchingCandidates: 8, selectedCount: 5, hasMore: true });
    expect(result.transactions.map((tx) => tx.hash)).toEqual(fixtures.slice(3).reverse().map((f) => f.tx.hash));
    expect(p.observed.filter((item) => item.calls.length === 0)).toHaveLength(1);
  });

  it('limits pool/block lookups and logical RPC calls while preserving unverified logs', async () => {
    const fixtures = Array.from({ length: 5 }, (_, i) => fixture(i));
    const p = provider({ fixtures }); const quota = vi.fn(async () => ({ ok: true }));
    const result = await readEvmSwaps(request, { ...deps(p.fetch), requestBudget: quota });
    expect(result.stats.rpcCalls).toBeLessThanOrEqual(40);
    expect(p.observed.flatMap((item) => item.calls)).toHaveLength(result.stats.rpcCalls);
    expect(quota).toHaveBeenCalledTimes(result.stats.rpcCalls + 1);
    expect(result.transactions.flatMap((tx) => tx.poolSwaps)).toHaveLength(3);
    expect(result.transactions.flatMap((tx) => tx.unverifiedSwapLogs).some((log) => log.reason === 'pool-limit')).toBe(true);
    expect(result.transactions).toHaveLength(5);
  });

  it('uses local date filtering on the latest page and does not call older-page absence complete history', async () => {
    const f = fixture(); const p = provider({ items: [{ ...f.candidate, timestamp: '2026-09-09T01:00:00.000Z' }], more: { block_number: 99, index: 0 } });
    const result = await readEvmSwaps(request, deps(p.fetch));
    expect(result.coverage).toMatchObject({ outsideWindow: 1, matchingCandidates: 0, selectedCount: 0, completeness: 'unverified', hasMore: true });
    expect(result.transactions).toHaveLength(0); expect(result.status).toBe('partial');
  });

  it('filters non-outgoing, malformed and duplicate index candidates without swallowing counts', async () => {
    const f = fixture(); const p = provider({ items: [f.candidate, f.candidate, { ...f.candidate, from: { hash: address(8) } }, { ...f.candidate, block_number: 9007199254740992 }] });
    const result = await readEvmSwaps(request, deps(p.fetch)); expect(result.coverage).toMatchObject({ pageItems: 4, skippedItems: 3, matchingCandidates: 1 });
  });

  it.each([
    ['receipt block hash', (f: Fixture) => { f.rc.blockHash = hash(7); }],
    ['canonical membership', (f: Fixture) => { f.block.transactions = [hash(7)]; }],
    ['owner', (f: Fixture) => { f.tx.from = address(7); }],
    ['timestamp', (f: Fixture) => { f.block.timestamp = hex(Number(BigInt(f.block.timestamp)) + 1); }],
    ['removed log', (f: Fixture) => { f.rc.logs[0].removed = true; }],
    ['duplicate log index', (f: Fixture) => { f.rc.logs[1].logIndex = f.rc.logs[0].logIndex; }],
    ['failed receipt logs', (f: Fixture) => { f.rc.status = '0x0'; }],
    ['gas exceeds limit', (f: Fixture) => { f.rc.gasUsed = hex(1000001); }],
  ])('marks inconsistent %s unverified rather than a no-swap transaction', async (_label, mutate) => {
    const f = fixture(); mutate(f); const p = provider({ fixtures: [f] }); const result = await readEvmSwaps(request, deps(p.fetch));
    expect(result.transactions).toHaveLength(0); expect(result.unverifiedCandidates).toEqual([{ hash: f.tx.hash, reason: 'invalid-response' }]);
    expect(result.coverage.noSwapCount).toBe(0);
  });

  it('discards the whole read on a receipt-block reorg after pool/metadata queries', async () => {
    const p = provider({ mutate: (call, value, count) => call.method === 'eth_getBlockByNumber' && call.params[0] === fixture().block.number && count > 1 ? { ...(value as object), hash: hash(9999) } : value });
    await expect(readEvmSwaps(request, deps(p.fetch))).rejects.toMatchObject({ code: 'snapshot-changed' });
  });

  it('discards the whole read when the finalized anchor changes', async () => {
    const p = provider({ mutate: (call, value) => call.method === 'eth_getBlockByNumber' && call.params[0] === anchor.number ? { ...(value as object), hash: hash(9999) } : value });
    await expect(readEvmSwaps(request, deps(p.fetch))).rejects.toMatchObject({ code: 'snapshot-changed' });
  });

  it('leaves unknown optional metadata null while preserving exact pool and wallet raw amounts', async () => {
    const p = provider({ failDecimals: true }); const result = await readEvmSwaps(request, deps(p.fetch));
    expect(result.transactions[0].poolSwaps[0]).toMatchObject({ amount0Raw: '9007199254740993123456789', decimals0: null, decimals1: null, amount0: null, amount1: null });
    expect(result.transactions[0].walletTransfers[0]).toMatchObject({ rawAmount: '100', decimals: null, amount: null });
    expect(JSON.stringify(result)).not.toContain('secret provider text');
  });

  it.each(['0x', 6, abi(256)])('does not turn invalid metadata %s into zero', async (decimals) => {
    const p = provider({ decimals }); const result = await readEvmSwaps(request, deps(p.fetch));
    expect(result.transactions[0].poolSwaps[0].amount0).toBeNull(); expect(result.transactions[0].poolSwaps[0].decimals0).toBeNull();
  });

  it('supports zero decimals and int256 limits exactly', async () => {
    const f = fixture(); f.rc.logs = [f.swap(0, POOL, -(2n ** 255n), 2n ** 255n - 1n)];
    const p = provider({ fixtures: [f], decimals: abi(0) }); const result = await readEvmSwaps(request, deps(p.fetch));
    expect(result.transactions[0].poolSwaps[0]).toMatchObject({ amount0: (-(2n ** 255n)).toString(), amount1: (2n ** 255n - 1n).toString(), decimals0: 0 });
    expect(formatSignedSwapAmount('-1', 255)).toBe(`-0.${'0'.repeat(254)}1`);
  });

  it('rejects malformed Swap ABI without requesting pool metadata', async () => {
    const f = fixture(); f.rc.logs = [{ ...f.swap(), data: '0x' + [1n, -1n, 2n ** 160n, 1n, 1n].map((n) => abi(n).slice(2)).join('') }];
    const p = provider({ fixtures: [f] }); const result = await readEvmSwaps(request, deps(p.fetch));
    expect(result.transactions[0].unverifiedSwapLogs[0].reason).toBe('invalid-swap-log');
    expect(p.observed.flatMap((item) => item.calls).some((call) => call.method === 'eth_call')).toBe(false);
  });

  it('excludes NFT Transfer events and labels malformed wallet transfer logs partial', async () => {
    const f = fixture();
    f.rc.logs.push({ ...f.transfer(3, address(5), ADDRESS, POOL, 2n), topics: [ERC20_TRANSFER_TOPIC, addressWord(ADDRESS), addressWord(POOL), hash(7)], data: '0x' });
    f.rc.logs.push({ ...f.transfer(4, address(6), ADDRESS, POOL, 2n), data: '0x' });
    const p = provider({ fixtures: [f] }); const result = await readEvmSwaps(request, deps(p.fetch));
    expect(result.transactions[0].walletTransfers).toHaveLength(2); expect(result.transactions[0].transferCoverage).toBe('partial-invalid-logs');
  });

  it('fails before discovery on wrong chain or stale finalized anchors', async () => {
    for (const config of [{ chain: '0x2' }, { mutate: (call: Call, value: unknown) => call.method === 'eth_getBlockByNumber' ? { ...(value as object), timestamp: '0x1' } : value }]) {
      const p = provider(config); await expect(readEvmSwaps(request, deps(p.fetch))).rejects.toMatchObject({ code: 'chain' in config ? 'wrong-chain' : 'snapshot-unavailable' }); expect(p.fetch).toHaveBeenCalledTimes(1);
    }
  });

  it('rejects owner mismatch, wallet keys, arbitrary URLs and invalid date scope before network', async () => {
    const p = provider();
    await expect(readEvmSwaps(request, { ...deps(p.fetch), expectedOwnerId: '00000000-0000-4000-8000-000000000002' })).rejects.toMatchObject({ code: 'owner-mismatch' });
    for (const extra of [{ privateKey: 'never' }, { url: 'https://bad.invalid' }, { network: 'optimism' }, { protocol: 'curve' }, { endDate: '2026-09-09' }, { startDate: '2026-08-01' }, { startDate: '2026-02-30' }]) await expect(readEvmSwaps({ ...request, ...extra }, deps(p.fetch))).rejects.toMatchObject({ code: 'invalid-request' });
    expect(p.fetch).not.toHaveBeenCalled(); expect(evmSwapsDateRange(request, NOW)).toEqual({ start: Date.parse('2026-09-07T15:00:00Z'), end: Date.parse('2026-09-08T15:00:00Z') });
  });

  it('returns explicit unavailable discovery and requires final anchor verification on provider errors', async () => {
    const p = provider({ intercept: (_calls, index) => index ? new Response('secret', { status: 503 }) : null });
    const result = await readEvmSwaps(request, deps(p.fetch));
    expect(result.coverage).toMatchObject({ hasMore: null, reasons: ['provider-unavailable'], selectedCount: 0 });
    expect(result.snapshot.hashRechecked).toBe(true); expect(result.transactions).toHaveLength(0);
  });

  it('does not follow redirects or retry rate-limited discovery', async () => {
    for (const status of [302, 429]) {
      const p = provider({ intercept: (_calls, index) => index ? new Response(null, { status, headers: { Location: 'http://169.254.169.254' } }) : null });
      const result = await readEvmSwaps(request, deps(p.fetch));
      expect(result.coverage.reasons).toContain(status === 429 ? 'rate-limit' : 'provider-unavailable');
      expect(p.observed.filter((item) => !item.calls.length)).toHaveLength(1);
      expect(p.observed.some((item) => item.url.includes('169.254'))).toBe(false);
    }
  });

  it('bounds streamed and declared response bytes', async () => {
    for (const response of [() => new Response(' '.repeat(512001)), () => new Response('{}', { headers: { 'Content-Length': '512001' } })]) {
      const p = provider({ intercept: (_calls, index) => index ? response() : null }); const result = await readEvmSwaps(request, deps(p.fetch));
      expect(result.coverage.reasons).toContain('byte-limit'); expect(result.transactions).toHaveLength(0);
    }
  });

  it('times out a hanging response body and stops on caller cancellation', async () => {
    vi.useFakeTimers(); const cancel = vi.fn();
    const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response(new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode('[{')); }, cancel })));
    const check = expect(readEvmSwaps(request, deps(fetch))).rejects.toMatchObject({ code: 'time-limit' });
    await vi.advanceTimersByTimeAsync(6001); await check; expect(cancel).toHaveBeenCalledOnce();
    const abort = new AbortController(); abort.abort(); const p = provider();
    await expect(readEvmSwaps(request, { ...deps(p.fetch), signal: abort.signal })).rejects.toMatchObject({ code: 'aborted' }); expect(p.fetch).not.toHaveBeenCalled();
  });

  it('uses quotas per logical RPC and does not send a partially approved batch', async () => {
    const p = provider(); let calls = 0;
    await expect(readEvmSwaps(request, { ...deps(p.fetch), requestBudget: async () => ({ ok: ++calls < 2 }) })).rejects.toMatchObject({ code: 'rate-limit' });
    expect(calls).toBe(2); expect(p.fetch).not.toHaveBeenCalled();
  });

  it('bounds a hanging quota hook before any network request', async () => {
    vi.useFakeTimers(); const p = provider();
    const check = expect(readEvmSwaps(request, { ...deps(p.fetch), requestBudget: () => new Promise(() => {}) })).rejects.toMatchObject({ code: 'time-limit' });
    await vi.advanceTimersByTimeAsync(6001); await check; expect(p.fetch).not.toHaveBeenCalled();
  });

  it('reserves final verification time after stopping candidate collection', async () => {
    const fixtures = [fixture(), fixture(1)]; const p = provider({ fixtures }); let clock = NOW;
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const response = await p.fetch(input, init);
      if (!init?.body) clock = NOW + 24_001;
      return response;
    };
    const result = await readEvmSwaps(request, { ...deps(fetch), now: () => clock });
    expect(result.transactions).toHaveLength(0); expect(result.unverifiedCandidates).toHaveLength(2);
    expect(result.unverifiedCandidates.every((candidate) => candidate.reason === 'time-limit')).toBe(true);
    expect(result.snapshot.hashRechecked).toBe(true);
  });

  it('rejects ambiguous JSON-RPC batch IDs', async () => {
    const p = provider({ intercept: (calls) => calls.length > 1 ? Response.json(calls.map(() => ({ jsonrpc: '2.0', id: calls[0].id, result: '0x1' }))) : null });
    await expect(readEvmSwaps(request, deps(p.fetch))).rejects.toMatchObject({ code: 'invalid-response' });
  });

  it('fails closed if individually bounded replies exhaust the total byte budget before the anchor can be rechecked', async () => {
    const fixtures = Array.from({ length: 5 }, (_, i) => fixture(i));
    const p = provider({ fixtures, intercept: (calls) => {
      if (calls[0]?.method !== 'eth_getTransactionByHash') return null;
      const f = fixtures.find((item) => item.tx.hash === calls[0].params[0])!;
      return new Response(JSON.stringify(calls.map((call) => ({ jsonrpc: '2.0', id: call.id, result: call.method === 'eth_getTransactionByHash' ? f.tx : f.rc }))) + ' '.repeat(480_000));
    } });
    const result = await readEvmSwaps(request, deps(p.fetch));
    expect(result.stats.responseBytes).toBeLessThanOrEqual(2_000_000);
    expect(result.coverage.reasons).toContain('byte-limit');
    expect(result.unverifiedCandidates.length).toBeGreaterThan(0);
    expect(result.transactions.flatMap((tx) => tx.poolSwaps)).toHaveLength(0);
    expect(result.snapshot.hashRechecked).toBe(true);
  });

  it('preserves scope and exact records in exports and rejects forged ownership or tax flags', async () => {
    const p = provider(); const result = await readEvmSwaps(request, deps(p.fetch));
    const json = JSON.parse(evmSwapsJson(result)); expect(json.transactions[0].poolSwaps[0].amount1Raw).toBe('-123456789');
    const csv = evmSwapsCsv(result); expect(csv).toContain('pool_swap'); expect(csv).toContain('wallet_transfer'); expect(csv).toContain('not-attributed-to-pools'); expect(csv).toContain('receipt-components-only');
    for (const change of [{ ...result, ownerId: '00000000-0000-4000-8000-000000000002' }, { ...result, taxImport: true }, { ...result, status: 'complete' }, { ...result, source: { ...result.source, factory: address(77) } }]) expect(evmSwapsResultSchema.safeParse(change).success).toBe(false);
  });
});

describe('PancakeSwap v3 source evidence and fixed historical RPC', () => {
  const pancakeRequest = { ...request, protocol: 'pancakeswap-v3' } as const;

  it.each(['ethereum', 'base'] as const)('verifies the official %s Pancake factory with the seven-word event', async (network) => {
    const f = fixture(); f.rc.logs[0] = pancakeSwap(f, 0, POOL, 2n ** 128n - 1n);
    const p = provider({ fixtures: [f], network, fee: 2500 });
    const result = await readEvmSwaps({ ...pancakeRequest, network }, deps(p.fetch));
    const tx = result.transactions[0]; const swap = tx.poolSwaps[0];
    expect(swap).toMatchObject({ protocol: 'pancakeswap-v3', feePips: 2500, factory: EVM_V3_DEPLOYMENTS[network]['pancakeswap-v3'].factory,
      amount0Raw: '9007199254740993123456789', amount1Raw: '-123456789',
      protocolFees: { token0Raw: '340282366920938463463374607431768211455', token1Raw: '0', amountsRepresent: 'pool-protocol-fees', walletAllocation: 'not-attributed' } });
    expect(swap.raw.data).toBe(f.rc.logs[0].data); expect(swap.raw.topics[0]).toBe(PANCAKE_V3_SWAP_TOPIC);
    expect(tx.walletTransfers.map((leg) => leg.rawAmount)).toEqual(['100', '90']);
    expect(tx.feeComponents).toMatchObject({ executionFeeWei: '21000000021000', totalFeeWei: null });
    const calls = p.observed.flatMap((item) => item.calls).filter((call) => call.method === 'eth_call');
    expect(calls.every((call) => JSON.stringify(call.params[1]) === JSON.stringify({ blockHash: f.block.hash, requireCanonical: true }))).toBe(true);
    const factory = calls.find((call) => (call.params[0] as { data: string }).data.startsWith(V3_READ_SELECTORS.getPool))!;
    expect(factory.params[0]).toEqual({ to: EVM_V3_DEPLOYMENTS[network]['pancakeswap-v3'].factory, gas: '0x30d40',
      data: V3_READ_SELECTORS.getPool + addressWord(address(1)).slice(2) + addressWord(address(2)).slice(2) + abi(2500).slice(2) });
    expect(JSON.parse(evmSwapsJson(result)).transactions[0].poolSwaps[0].protocolFees).toEqual(swap.protocolFees);
    expect(evmSwapsCsv(result)).toContain('pool-protocol-fees');
  });

  it('preserves each pool protocol fee without allocating it to wallet legs or gas in a multihop transaction', async () => {
    const f = fixture();
    f.rc.logs = [pancakeSwap(f, 0, POOL, 13n, 0n), pancakeSwap(f, 1, address(2001), 0n, 19n),
      f.transfer(2, address(1), ADDRESS, POOL, 100n), f.transfer(3, address(2), POOL, address(2001), 95n),
      f.transfer(4, address(3), address(2001), ADDRESS, 90n)];
    const p = provider({ fixtures: [f], fee: 2500 }); const result = await readEvmSwaps(pancakeRequest, deps(p.fetch));
    const tx = result.transactions[0];
    expect(tx.poolSwaps.map((swap) => [swap.protocolFees?.token0Raw, swap.protocolFees?.token1Raw])).toEqual([['13', '0'], ['0', '19']]);
    expect(tx.walletTransfers.map((leg) => leg.rawAmount)).toEqual(['100', '90']);
    expect(tx.feeComponents.executionFeeWei).toBe('21000000021000'); expect(tx.feeComponents.totalFeeWei).toBeNull();
    expect(tx.walletLegAlignment).toBe('not-attributed-to-pools'); expect(result.taxImport).toBe(false);
  });

  it.each(['uniswap-v3', 'pancakeswap-v3'] as const)('only verifies the selected %s event topic in mixed-protocol receipts', async (protocol) => {
    const f = fixture(); f.rc.logs = [f.swap(), pancakeSwap(f, 3), ...f.rc.logs.slice(1)];
    const p = provider({ fixtures: [f] }); const result = await readEvmSwaps({ ...request, protocol }, deps(p.fetch));
    expect(result.transactions[0].poolSwaps).toHaveLength(1); expect(result.transactions[0].poolSwaps[0].protocol).toBe(protocol);
    expect(result.transactions[0].walletTransfers).toHaveLength(2);
    expect(result.transactions[0].unverifiedSwapLogs).toHaveLength(0);
  });

  it('keeps a receipt containing only another protocol as no selected v3 swap', async () => {
    const p = provider(); const result = await readEvmSwaps(pancakeRequest, deps(p.fetch));
    expect(result.transactions[0]).toMatchObject({ swapStatus: 'no-v3-swap', poolSwaps: [] });
    expect(result.transactions[0].walletTransfers).toHaveLength(2); expect(result.coverage.noSwapCount).toBe(1);
  });

  it.each(['missing words', 'extra words', 'uint128 overflow'] as const)('rejects Pancake %s without checking a pool', async (variant) => {
    const f = fixture(); const log = pancakeSwap(f);
    if (variant === 'missing words') log.data = f.swap().data;
    if (variant === 'extra words') log.data += abi(0).slice(2);
    if (variant === 'uint128 overflow') log.data = pancakeSwap(f, 0, POOL, 2n ** 128n).data;
    f.rc.logs[0] = log; const p = provider({ fixtures: [f] }); const result = await readEvmSwaps(pancakeRequest, deps(p.fetch));
    expect(result.transactions[0].poolSwaps).toHaveLength(0);
    expect(result.transactions[0].unverifiedSwapLogs[0].reason).toBe('invalid-swap-log');
    expect(p.observed.flatMap((item) => item.calls).some((call) => call.method === 'eth_call')).toBe(false);
  });

  it('does not accept the seven-word payload under the Uniswap event topic', async () => {
    const f = fixture(); f.rc.logs[0] = { ...pancakeSwap(f), topics: f.swap().topics };
    const p = provider({ fixtures: [f] }); const result = await readEvmSwaps(request, deps(p.fetch));
    expect(result.transactions[0].unverifiedSwapLogs[0].reason).toBe('invalid-swap-log');
    expect(result.transactions[0].poolSwaps).toHaveLength(0);
  });

  it('rejects a pool registered only in another factory and never queries a fallback factory', async () => {
    const f = fixture(); f.rc.logs[0] = pancakeSwap(f);
    const p = provider({ fixtures: [f], mutate: (call, value) => {
      const target = call.params[0] as { to?: string; data?: string };
      return call.method === 'eth_call' && target.data?.startsWith(V3_READ_SELECTORS.getPool)
        && target.to !== EVM_V3_DEPLOYMENTS.ethereum['uniswap-v3'].factory ? addressWord(address(0)) : value;
    } });
    const result = await readEvmSwaps(pancakeRequest, deps(p.fetch));
    expect(result.transactions[0].unverifiedSwapLogs[0].reason).toBe('unregistered-pool');
    const factoryCalls = p.observed.flatMap((item) => item.calls).filter((call) => call.method === 'eth_call' && (call.params[0] as { data: string }).data.startsWith(V3_READ_SELECTORS.getPool));
    expect(factoryCalls).toHaveLength(1); expect((factoryCalls[0].params[0] as { to: string }).to).toBe(EVM_V3_DEPLOYMENTS.ethereum['pancakeswap-v3'].factory);
  });

  it('rejects forged protocol labels or fee allocation in downloadable evidence', async () => {
    const f = fixture(); f.rc.logs[0] = pancakeSwap(f);
    const p = provider({ fixtures: [f] }); const result = await readEvmSwaps(pancakeRequest, deps(p.fetch));
    for (const mutate of [
      (swap: Record<string, unknown>) => { swap.protocol = 'uniswap-v3'; },
      (swap: Record<string, unknown>) => { swap.protocolFees = null; },
      (swap: Record<string, unknown>) => { (swap.protocolFees as Record<string, unknown>).token0Raw = '18'; },
      (swap: Record<string, unknown>) => { (swap.protocolFees as Record<string, unknown>).walletAllocation = 'additional-wallet-fee'; },
    ]) {
      const forged = structuredClone(result); mutate(forged.transactions[0].poolSwaps[0]);
      expect(evmSwapsResultSchema.safeParse(forged).success).toBe(false);
    }
  });

  it('uses the DEX-only Ethereum archive provider for every fixed read method and preserves holdings configuration', async () => {
    const p = provider(); await readEvmSwaps(request, deps(p.fetch));
    const rpc = p.observed.filter((item) => item.calls.length > 0);
    expect(new Set(rpc.map((item) => item.url))).toEqual(new Set(['https://eth.drpc.org']));
    expect(WALLET_HOLDINGS_NETWORKS.ethereum.rpcUrl).not.toBe(EVM_DEX_NETWORKS.ethereum.rpcUrl);
    expect(new Set(rpc.flatMap((item) => item.calls).map((call) => call.method))).toEqual(new Set(['eth_chainId', 'eth_getBlockByNumber', 'eth_getTransactionByHash', 'eth_getTransactionReceipt', 'eth_call']));
    for (const item of rpc) expect(item.init).toMatchObject({ method: 'POST', redirect: 'error', cache: 'no-store' });
  });

  it('does not retry or switch RPC providers when the fixed archive provider fails', async () => {
    const p = provider({ intercept: () => new Response('private provider text', { status: 503 }) });
    await expect(readEvmSwaps(request, deps(p.fetch))).rejects.toMatchObject({ code: 'provider-unavailable' });
    expect(p.fetch).toHaveBeenCalledOnce(); expect(p.observed[0].url).toBe('https://eth.drpc.org');
  });
});

describe('Aerodrome Slipstream factory registration', () => {
  const slipstreamRequest = { ...request, protocol: 'aerodrome-slipstream', network: 'base' } as const;
  const factories = EVM_V3_DEPLOYMENTS.base['aerodrome-slipstream'].factories;

  it.each(factories)('verifies the official factory %s using int24 tick spacing at the receipt block', async (factory) => {
    const p = provider({ network: 'base', poolFactory: factory, tickSpacing: abi(200) });
    const result = await readEvmSwaps(slipstreamRequest, deps(p.fetch)); const swap = result.transactions[0].poolSwaps[0];
    expect(swap).toMatchObject({ protocol: 'aerodrome-slipstream', factory, tickSpacing: 200, feePips: null, protocolFees: null,
      amount0Raw: '9007199254740993123456789', amount1Raw: '-123456789' });
    expect(result.source).toMatchObject({ factory: null, factories: [...factories] });
    const calls = p.observed.flatMap((item) => item.calls).filter((call) => call.method === 'eth_call');
    const registration = calls.filter((call) => (call.params[0] as { data: string }).data.startsWith(SLIPSTREAM_READ_SELECTORS.getPool));
    expect(registration).toHaveLength(1);
    expect(registration[0].params).toEqual([{ to: factory, gas: '0x30d40', data: SLIPSTREAM_READ_SELECTORS.getPool + addressWord(address(1)).slice(2) + addressWord(address(2)).slice(2) + abi(200).slice(2) }, { blockHash: fixture().block.hash, requireCanonical: true }]);
    expect(calls.every((call) => JSON.stringify(call.params[1]) === JSON.stringify({ blockHash: fixture().block.hash, requireCanonical: true }))).toBe(true);
    expect(calls.some((call) => (call.params[0] as { data: string }).data === V3_READ_SELECTORS.fee)).toBe(false);
    expect(result.transactions[0].walletTransfers.map((leg) => leg.rawAmount)).toEqual(['100', '90']);
    expect(result.transactions[0].feeComponents.executionFeeWei).toBe('21000000021000');
  });

  it('never calls an untrusted pool-provided factory or tries every configured factory', async () => {
    const maliciousFactory = address(9999); const p = provider({ network: 'base', poolFactory: maliciousFactory });
    const result = await readEvmSwaps(slipstreamRequest, deps(p.fetch));
    expect(result.transactions[0].poolSwaps).toHaveLength(0);
    expect(result.transactions[0].unverifiedSwapLogs[0].reason).toBe('unregistered-pool');
    const calls = p.observed.flatMap((item) => item.calls).filter((call) => call.method === 'eth_call');
    expect(calls.some((call) => (call.params[0] as { to: string }).to === maliciousFactory)).toBe(false);
    expect(calls.some((call) => (call.params[0] as { data: string }).data.startsWith(SLIPSTREAM_READ_SELECTORS.getPool))).toBe(false);
  });

  it('does not trust a pool claiming an official factory when the factory has no matching registration', async () => {
    const p = provider({ network: 'base', poolFactory: factories[2], factoryResult: address(0) });
    const result = await readEvmSwaps(slipstreamRequest, deps(p.fetch));
    expect(result.transactions[0].unverifiedSwapLogs[0].reason).toBe('unregistered-pool');
    expect(result.coverage.verifiedSwapCount).toBe(0); expect(result.coverage.noSwapCount).toBe(0);
    expect(result.transactions[0].walletTransfers).toHaveLength(2);
  });

  it.each([abi(0), abi(-1), abi(16384), abi(2n ** 24n), '0x01'])('rejects invalid or noncanonical tick spacing %s before registry lookup', async (tickSpacing) => {
    const p = provider({ network: 'base', tickSpacing }); const result = await readEvmSwaps(slipstreamRequest, deps(p.fetch));
    expect(result.transactions[0].poolSwaps).toHaveLength(0); expect(result.transactions[0].unverifiedSwapLogs[0].reason).toBe('unregistered-pool');
    expect(p.observed.flatMap((item) => item.calls).some((call) => call.method === 'eth_call' && (call.params[0] as { data: string }).data.startsWith(SLIPSTREAM_READ_SELECTORS.getPool))).toBe(false);
  });

  it('does not confuse Uniswap emitters with Slipstream when their event signature is identical', async () => {
    const p = provider({ network: 'base', poolFactory: EVM_V3_DEPLOYMENTS.base['uniswap-v3'].factory });
    const result = await readEvmSwaps(slipstreamRequest, deps(p.fetch));
    expect(result.transactions[0].poolSwaps).toHaveLength(0); expect(result.transactions[0].unverifiedSwapLogs[0].reason).toBe('unregistered-pool');
  });

  it('rejects Slipstream on Ethereum before fetching anything', async () => {
    const p = provider(); await expect(readEvmSwaps({ ...slipstreamRequest, network: 'ethereum' }, deps(p.fetch))).rejects.toMatchObject({ code: 'invalid-request' });
    expect(p.fetch).not.toHaveBeenCalled();
  });

  it('preserves multiple official factory registrations in one receipt while charging transaction gas once', async () => {
    const f = fixture(); f.rc.logs = [f.swap(), f.swap(3, address(2001)), ...f.rc.logs.slice(1)];
    const p = provider({ fixtures: [f], network: 'base', mutate: (call, value) => {
      const target = call.params[0] as { to?: string; data?: string };
      return call.method === 'eth_call' && target.data === SLIPSTREAM_READ_SELECTORS.factory && target.to === address(2001) ? addressWord(factories[2]) : value;
    } });
    const result = await readEvmSwaps(slipstreamRequest, deps(p.fetch)); const tx = result.transactions[0];
    expect(tx.poolSwaps.map((swap) => swap.factory)).toEqual([factories[0], factories[2]]);
    expect(tx.poolSwaps.every((swap) => swap.feePips === null && swap.protocolFees === null)).toBe(true);
    expect(tx.feeComponents.executionFeeWei).toBe('21000000021000'); expect(tx.walletTransfers.map((leg) => leg.rawAmount)).toEqual(['100', '90']);
    expect(tx.walletLegAlignment).toBe('not-attributed-to-pools');
  });

  it('keeps five-candidate reads under the same request budget with the extra factory lookup', async () => {
    const p = provider({ network: 'base', fixtures: Array.from({ length: 5 }, (_, i) => fixture(i)) });
    const quota = vi.fn(async () => ({ ok: true })); const result = await readEvmSwaps(slipstreamRequest, { ...deps(p.fetch), requestBudget: quota });
    expect(result.stats.rpcCalls).toBeLessThanOrEqual(40); expect(quota).toHaveBeenCalledTimes(result.stats.rpcCalls + 1);
    expect(result.transactions).toHaveLength(5); expect(result.snapshot.hashRechecked).toBe(true);
    expect(result.transactions.flatMap((tx) => tx.poolSwaps)).toHaveLength(3);
    expect(result.transactions.flatMap((tx) => tx.unverifiedSwapLogs).some((log) => log.reason === 'pool-limit')).toBe(true);
  });

  it('keeps historical verification failure distinct from missing activity without querying current state', async () => {
    const p = provider({ network: 'base', intercept: (calls) => calls[0]?.method === 'eth_call' ? Response.json(calls.map((call) => ({ jsonrpc: '2.0', id: call.id, error: { code: -32000, message: 'missing trie node' } }))) : null });
    const result = await readEvmSwaps(slipstreamRequest, deps(p.fetch));
    expect(result.transactions[0].unverifiedSwapLogs[0].reason).toBe('historical-state-unavailable');
    expect(result.coverage.noSwapCount).toBe(0); expect(result.transactions[0].walletTransfers).toHaveLength(2);
  });

  it('stops collection on the observed Base JSON-RPC rate limit while preserving final hash checks', async () => {
    const p = provider({ network: 'base', fixtures: [fixture(), fixture(1)], intercept: (calls) => calls[0]?.method === 'eth_call'
      ? Response.json(calls.map((call) => ({ jsonrpc: '2.0', id: call.id, error: { code: -32016, message: 'over rate limit' } }))) : null });
    const result = await readEvmSwaps(slipstreamRequest, deps(p.fetch));
    expect(result.coverage.reasons).toContain('rate-limit'); expect(result.snapshot.hashRechecked).toBe(true);
    expect(result.transactions.flatMap((tx) => tx.poolSwaps)).toHaveLength(0);
    expect(p.observed.filter((item) => item.calls[0]?.method === 'eth_call')).toHaveLength(1);
    expect(result.transactions.every((tx) => tx.walletTransfers.length === 2)).toBe(true);
  });

  it('exports exact pool spacing and unknown fees, rejecting invented fees and tampered factory scope', async () => {
    const p = provider({ network: 'base' }); const result = await readEvmSwaps(slipstreamRequest, deps(p.fetch));
    const exported = JSON.parse(evmSwapsJson(result)); expect(exported.transactions[0].poolSwaps[0]).toMatchObject({ tickSpacing: 100, feePips: null, protocolFees: null });
    expect(evmSwapsCsv(result)).toContain('aerodrome-slipstream');
    for (const change of [
      (r: typeof result) => { r.transactions[0].poolSwaps[0].feePips = 500; },
      (r: typeof result) => { r.transactions[0].poolSwaps[0].tickSpacing = null; },
      (r: typeof result) => { r.transactions[0].poolSwaps[0].factory = address(8888); },
      (r: typeof result) => { r.source.factories = [factories[0]]; },
      (r: typeof result) => { r.source.factory = factories[0]; },
    ]) {
      const forged = structuredClone(result); change(forged); expect(evmSwapsResultSchema.safeParse(forged).success).toBe(false);
    }
  });
});
