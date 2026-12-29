import { afterEach, describe, expect, it, vi } from 'vitest';
import { readCurveSource } from './curve-source.server';
import { curveSourceJson, curveSourceCsv, curveSourceResultSchema, CURVE_EXCHANGE_TOPIC, CURVE_SOURCE_SELECTORS, CURVE_SOURCE_DEPLOYMENTS } from './curve-source';
import { EVM_DEX_NETWORKS, ERC20_TRANSFER_TOPIC } from './evm-deployments';

const NOW = Date.parse('2026-09-09T12:00:00Z');
const OWNER = '00000000-0000-4000-8000-000000000001';
const address = (n: number) => `0x${n.toString(16).padStart(40, '0')}`;
const hash = (n: number) => `0x${n.toString(16).padStart(64, '0')}`;
const hex = (n: number | bigint) => `0x${n.toString(16)}`;
const dynamic = (words: string[]) => abi(32) + abi(words.length).slice(2) + words.map((word) => word.slice(2)).join('');
const abi = (n: number | bigint) => `0x${BigInt.asUintN(256, BigInt(n)).toString(16).padStart(64, '0')}`;
const addressWord = (a: string) => `0x${a.slice(2).padStart(64, '0')}`;
const ADDRESS = address(999); const ROUTER = address(1000); const POOL = address(2000);
const request = { ownerId: OWNER, address: ADDRESS, network: 'ethereum', protocol: 'curve-stableswap-ng', transactionHashes: [hash(1000)] } as const;
type Call = { method: string; params: unknown[]; id: number; jsonrpc: string };
type Log = { address: string; topics: string[]; data: string; logIndex: string; transactionHash: string; blockHash: string; blockNumber: string; transactionIndex: string; removed: boolean };
function fixture(i = 0) {
  const blockNumber = 100 + i; const txHash = hash(1000 + i); const timestamp = Date.parse('2026-09-08T12:00:00Z') / 1000 + i * 12;
  const block = { number: hex(blockNumber), hash: hash(blockNumber), timestamp: hex(timestamp), transactions: [txHash] };
  const tx = { hash: txHash, blockHash: block.hash, blockNumber: block.number, transactionIndex: '0x0', from: ADDRESS, to: ROUTER as string | null, value: '0x0', gas: hex(1000000), type: '0x2' };
  const rc = { transactionHash: txHash, blockHash: block.hash, blockNumber: block.number, transactionIndex: '0x0', from: ADDRESS, to: ROUTER as string | null, status: '0x1', gasUsed: hex(21000), effectiveGasPrice: hex(1000000001), logs: [] as Log[], l1Fee: undefined as string | undefined };
  const candidate = { hash: txHash, block_number: blockNumber, position: 0, timestamp: new Date(timestamp * 1000).toISOString(), from: { hash: ADDRESS } };
  const baseLog = (index: number): Omit<Log, 'address' | 'topics' | 'data'> => ({ logIndex: hex(index), transactionHash: txHash, blockHash: block.hash, blockNumber: block.number, transactionIndex: '0x0', removed: false });
  const swap = (index = 0, pool = POOL, sold = 9007199254740993123456789n, bought = 123456789n): Log => ({ ...baseLog(index), address: pool, topics: [CURVE_EXCHANGE_TOPIC, addressWord(ROUTER)], data: '0x' + [0n, sold, 1n, bought].map((n) => abi(n).slice(2)).join('') });
  const transfer = (index: number, token: string, from: string, to: string, value: bigint): Log => ({ ...baseLog(index), address: token, topics: [ERC20_TRANSFER_TOPIC, addressWord(from), addressWord(to)], data: abi(value) });
  rc.logs = [swap(), transfer(1, address(1), ADDRESS, POOL, 100n), transfer(2, address(2), POOL, ADDRESS, 90n)];
  return { block, tx, rc, candidate, swap, transfer };
}
type Fixture = ReturnType<typeof fixture>;
const anchor = { number: '0x10000', hash: hash(65536), timestamp: hex(NOW / 1000 - 900), transactions: [] as string[] };
type Config = {
  fixtures?: Fixture[]; network?: 'ethereum' | 'base'; items?: unknown[]; more?: unknown;
  implementation?: string; meta?: string; nCoins?: string; coins?: unknown; assetTypes?: unknown; decimals?: unknown; chain?: unknown; failDecimals?: boolean;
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
    if (!calls.length) throw new Error('no address discovery API permitted');
    return Response.json(calls.map((call) => {
      let result: unknown; const key = call.method + JSON.stringify(call.params); const count = (counts.get(key) ?? 0) + 1; counts.set(key, count);
      const f = fixtures.find((f) => f.tx.hash === call.params[0]);
      if (call.method === 'eth_chainId') result = config.chain ?? hex(EVM_DEX_NETWORKS[config.network ?? 'ethereum'].chainId);
      else if (call.method === 'eth_getBlockByNumber') result = call.params[0] === 'finalized' || call.params[0] === anchor.number ? { ...anchor } : structuredClone(fixtures.find((f) => f.block.number === call.params[0])?.block ?? null);
      else if (call.method === 'eth_getTransactionByHash') result = f?.tx ?? null;
      else if (call.method === 'eth_getTransactionReceipt') result = f?.rc ?? null;
      else if (call.method === 'eth_call') {
        const { to, data } = call.params[0] as { to: string; data: string };
        const network = config.network ?? 'ethereum';
        if (to !== CURVE_SOURCE_DEPLOYMENTS[network].factory) throw new Error('unapproved call target');
        if (data.startsWith(CURVE_SOURCE_SELECTORS.implementation)) result = addressWord(config.implementation ?? CURVE_SOURCE_DEPLOYMENTS[network].plainImplementation);
        else if (data.startsWith(CURVE_SOURCE_SELECTORS.isMeta)) result = config.meta ?? abi(0);
        else if (data.startsWith(CURVE_SOURCE_SELECTORS.nCoins)) result = config.nCoins ?? abi(2);
        else if (data.startsWith(CURVE_SOURCE_SELECTORS.coins)) result = config.coins ?? dynamic([addressWord(address(1)), addressWord(address(2))]);
        else if (data.startsWith(CURVE_SOURCE_SELECTORS.assetTypes)) result = config.assetTypes ?? dynamic([abi(0), abi(0)]);
        else if (data.startsWith(CURVE_SOURCE_SELECTORS.decimals)) {
          if (config.failDecimals) return { id: call.id, jsonrpc: '2.0', error: { code: 3, message: 'untrusted provider detail' } };
          result = config.decimals ?? dynamic([abi(6), abi(6)]);
        } else throw new Error('unexpected calldata');
      } else throw new Error('unexpected RPC method');
      result = config.mutate ? config.mutate(call, structuredClone(result), count) : result;
      return { id: call.id, jsonrpc: '2.0', result };
    }).reverse());
  });
  return { fetch, observed };
}
const deps = (fetch: typeof globalThis.fetch) => ({ expectedOwnerId: OWNER, now: () => NOW, fetch });
afterEach(() => vi.useRealTimers());

describe('Curve StableSwap NG source evidence (synthetic fixtures)', () => {
  it.each(['ethereum', 'base'] as const)('verifies pinned %s plain-pool registration and preserves exact event amounts', async (network) => {
    const p = provider({ network }); const result = await readCurveSource({ ...request, network }, deps(p.fetch));
    const tx = result.transactions[0]; const event = tx.poolExchanges[0];
    expect(result).toMatchObject({ ownerId: OWNER, status: 'partial', taxImport: false, valuation: null, coverage: { selectedCount: 1, accountHistory: 'not-discovered', verifiedSwapCount: 1 } });
    expect(event).toMatchObject({ soldId: '0', boughtId: '1', soldToken: address(1), boughtToken: address(2), tokensSoldRaw: '9007199254740993123456789', tokensBoughtRaw: '123456789', tokensSold: '9007199254740993123.456789', tokensBought: '123.456789', buyer: ROUTER, buyerRole: 'pool-caller-not-recipient', receiver: null, fee: null });
    expect(event.registration).toMatchObject({ factory: CURVE_SOURCE_DEPLOYMENTS[network].factory, implementation: CURVE_SOURCE_DEPLOYMENTS[network].plainImplementation, isMeta: false, assetTypes: [0, 0], decimals: [6, 6], classification: 'factory-declared-standard-erc20' });
    expect(tx.walletTransfers.map((leg) => leg.rawAmount)).toEqual(['100', '90']);
    expect(tx.feeComponents).toMatchObject({ executionFeeWei: '21000000021000', totalFeeWei: null, payer: ADDRESS });
    for (const item of p.observed) {
      expect(item.url).toBe(EVM_DEX_NETWORKS[network].rpcUrl); expect(item.init).toMatchObject({ method: 'POST', redirect: 'error', cache: 'no-store' });
      for (const call of item.calls.filter((call) => call.method === 'eth_call')) {
        expect(call.params[1]).toEqual({ blockHash: fixture().block.hash, requireCanonical: true });
        expect((call.params[0] as { to: string }).to).toBe(CURVE_SOURCE_DEPLOYMENTS[network].factory);
      }
    }
  });

  it('does not require the pool buyer to equal the wallet or infer the output receiver', async () => {
    const f = fixture(); f.tx.from = address(77); f.rc.from = f.tx.from;
    const p = provider({ fixtures: [f] }); const result = await readCurveSource(request, deps(p.fetch));
    const tx = result.transactions[0]; expect(tx.relation).toBe('erc20-transfer-party');
    expect(tx.poolExchanges[0]).toMatchObject({ buyer: ROUTER, receiver: null, walletAllocation: 'not-attributed' });
    expect(tx.feeComponents.payer).toBe(address(77)); expect(tx.walletTransfers).toHaveLength(2);
  });

  it('does not treat a matching pool buyer alone as wallet activity when neither sender nor transfers match', async () => {
    const f = fixture(); f.tx.from = address(77); f.rc.from = f.tx.from; f.rc.logs = [{ ...f.swap(), topics: [CURVE_EXCHANGE_TOPIC, addressWord(ADDRESS)] }];
    const p = provider({ fixtures: [f] }); const result = await readCurveSource(request, deps(p.fetch));
    expect(result.transactions).toHaveLength(0); expect(result.unverifiedTransactions).toEqual([{ hash: f.tx.hash, reason: 'address-not-observed' }]);
    expect(p.observed.flatMap((item) => item.calls).some((call) => call.method === 'eth_call')).toBe(false);
  });

  it.each([
    ['unknown', { implementation: address(0) }, 'unregistered-pool'],
    ['old or replaced blueprint', { implementation: address(9) }, 'unsupported-pool'],
    ['meta', { meta: abi(1) }, 'unsupported-pool'],
    ['oracle', { assetTypes: dynamic([abi(0), abi(1)]) }, 'unsupported-pool'],
    ['rebasing', { assetTypes: dynamic([abi(0), abi(2)]) }, 'unsupported-pool'],
    ['ERC4626', { assetTypes: dynamic([abi(0), abi(3)]) }, 'unsupported-pool'],
    ['native marker', { coins: dynamic([addressWord(address(1)), addressWord('0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee')]) }, 'unsupported-pool'],
  ] as const)('leaves %s pools unverified without discarding wallet legs', async (_label, config, reason) => {
    const p = provider(config); const result = await readCurveSource(request, deps(p.fetch));
    expect(result.transactions[0].poolExchanges).toHaveLength(0); expect(result.transactions[0].walletTransfers).toHaveLength(2);
    expect(result.transactions[0].unverifiedSwapLogs[0].reason).toBe(reason); expect(result.coverage.noSwapCount).toBe(0);
  });

  it.each([
    { nCoins: abi(9) }, { nCoins: abi(1) }, { coins: addressWord(address(1)) + addressWord(address(2)).slice(2) },
    { coins: abi(64) + abi(2).slice(2) + addressWord(address(1)).slice(2) + addressWord(address(2)).slice(2) },
    { coins: dynamic([addressWord(address(1))]) }, { assetTypes: dynamic([abi(0), abi(0)]) + abi(0).slice(2) },
  ])('rejects malformed dynamic factory arrays %#', async (config) => {
    const p = provider(config); const result = await readCurveSource(request, deps(p.fetch));
    expect(result.transactions[0].poolExchanges).toHaveLength(0); expect(result.transactions[0].unverifiedSwapLogs[0].reason).toBe('invalid-response');
  });

  it('supports eight coins and exact uint256 amounts, including IDs beyond a two-coin pool', async () => {
    const f = fixture(); f.rc.logs[0].data = '0x' + [7n, 2n ** 256n - 1n, 6n, 2n ** 255n].map((n) => abi(n).slice(2)).join('');
    const p = provider({ fixtures: [f], nCoins: abi(8), coins: dynamic(Array.from({ length: 8 }, (_, i) => addressWord(address(i + 1)))), assetTypes: dynamic(Array(8).fill(abi(0))), decimals: dynamic(Array(8).fill(abi(0))) });
    const result = await readCurveSource(request, deps(p.fetch)); const event = result.transactions[0].poolExchanges[0];
    expect(event).toMatchObject({ soldId: '7', boughtId: '6', soldToken: address(8), boughtToken: address(7), tokensSold: (2n ** 256n - 1n).toString(), tokensBought: (2n ** 255n).toString() });
  });

  it.each([[-1n, 1n], [2n ** 128n, 1n], [0n, 0n], [0n, 2n]])('rejects invalid signed pool IDs %s/%s', async (sold, bought) => {
    const f = fixture(); f.rc.logs[0].data = '0x' + [sold, 5n, bought, 4n].map((n) => abi(n).slice(2)).join('');
    const p = provider({ fixtures: [f] }); const result = await readCurveSource(request, deps(p.fetch));
    expect(result.transactions[0].poolExchanges).toHaveLength(0); expect(result.transactions[0].unverifiedSwapLogs[0].reason).toBe('invalid-exchange-log');
  });

  it('excludes TokenExchangeUnderlying and malformed receipt event shapes', async () => {
    const f = fixture(); f.rc.logs[0].topics[0] = '0xd013ca23e77a65003c2c659c5442c00c805371b7fc1ebd4c206c41d1536bd90b';
    const p = provider({ fixtures: [f] }); const result = await readCurveSource(request, deps(p.fetch));
    expect(result.transactions[0].poolExchanges).toHaveLength(0); expect(result.coverage.noSwapCount).toBe(1);
    f.rc.logs[0] = { ...f.swap(), data: '0x' };
    const next = provider({ fixtures: [f] }); const invalid = await readCurveSource(request, deps(next.fetch));
    expect(invalid.transactions[0].unverifiedSwapLogs[0].reason).toBe('invalid-exchange-log');
  });

  it('keeps unavailable decimal metadata null and never labels missing data as zero', async () => {
    for (const config of [{ failDecimals: true }, { decimals: dynamic([abi(256), abi(256)]) }, { decimals: '0x' }]) {
      const p = provider(config); const result = await readCurveSource(request, deps(p.fetch));
      expect(result.transactions[0].poolExchanges[0]).toMatchObject({ soldDecimals: null, boughtDecimals: null, tokensSold: null, tokensBought: null, tokensSoldRaw: '9007199254740993123456789' });
      expect(result.transactions[0].walletTransfers[0].amount).toBeNull(); expect(result.coverage.reasons).toContain('metadata-unavailable');
      expect(JSON.stringify(result)).not.toContain('untrusted provider detail');
    }
  });

  it('preserves multihop events and wallet legs independently, with gas components only once', async () => {
    const f = fixture(); f.rc.logs.push(f.swap(3, address(2001), 101n, 99n)); f.rc.l1Fee = hex(12345);
    const p = provider({ fixtures: [f], network: 'base' }); const result = await readCurveSource({ ...request, network: 'base' }, deps(p.fetch));
    expect(result.transactions[0].poolExchanges).toHaveLength(2); expect(result.transactions[0].walletTransfers).toHaveLength(2);
    expect(result.transactions[0].feeComponents).toMatchObject({ executionFeeWei: '21000000021000', l1FeeWei: '12345', totalFeeWei: null });
    expect(result.transactions[0].poolExchanges.every((event) => event.fee === null)).toBe(true);
  });

  it('preserves failed and successful no-supported-exchange transactions', async () => {
    const failed = fixture(); failed.rc.status = '0x0'; failed.rc.logs = [];
    const other = fixture(1); other.rc.logs = [];
    const p = provider({ fixtures: [failed, other] }); const result = await readCurveSource({ ...request, transactionHashes: [failed.tx.hash, other.tx.hash] }, deps(p.fetch));
    expect(result.coverage).toMatchObject({ selectedCount: 2, failedCount: 1, noSwapCount: 1, verifiedSwapCount: 0 });
  });

  it('bounds pool checks and logical quota charges across three supplied hashes', async () => {
    const fixtures = [fixture(), fixture(1), fixture(2)]; fixtures[0].rc.logs.push(fixtures[0].swap(3, address(2001)));
    const p = provider({ fixtures }); const quota = vi.fn(async () => ({ ok: true }));
    const result = await readCurveSource({ ...request, transactionHashes: fixtures.map((f) => f.tx.hash) }, { ...deps(p.fetch), requestBudget: quota });
    expect(result.stats.rpcCalls).toBeLessThanOrEqual(40); expect(quota).toHaveBeenCalledTimes(result.stats.rpcCalls);
    expect(p.observed.flatMap((item) => item.calls)).toHaveLength(result.stats.rpcCalls);
    expect(result.transactions.flatMap((tx) => tx.poolExchanges)).toHaveLength(3); expect(result.coverage.reasons).toContain('pool-limit');
  });

  it.each([
    ['receipt block', (f: Fixture) => { f.rc.blockHash = hash(7); }],
    ['canonical membership', (f: Fixture) => { f.block.transactions = [hash(7)]; }],
    ['receipt sender', (f: Fixture) => { f.rc.from = address(7); }],
    ['removed log', (f: Fixture) => { f.rc.logs[0].removed = true; }],
    ['duplicate log', (f: Fixture) => { f.rc.logs[1].logIndex = f.rc.logs[0].logIndex; }],
    ['failed receipt with logs', (f: Fixture) => { f.rc.status = '0x0'; }],
    ['excess gas', (f: Fixture) => { f.rc.gasUsed = hex(1000001); }],
  ])('rejects inconsistent %s evidence', async (_label, mutate) => {
    const f = fixture(); mutate(f); const p = provider({ fixtures: [f] }); const result = await readCurveSource(request, deps(p.fetch));
    expect(result.transactions).toHaveLength(0); expect(result.unverifiedTransactions[0].reason).toBe('invalid-response');
  });

  it('discards reads whose receipt block or finalized anchor changes', async () => {
    for (const target of [fixture().block.number, anchor.number]) {
      const p = provider({ mutate: (call, result, count) => call.method === 'eth_getBlockByNumber' && call.params[0] === target && (target === anchor.number || count > 1) ? { ...(result as object), hash: hash(99) } : result });
      await expect(readCurveSource(request, deps(p.fetch))).rejects.toMatchObject({ code: 'snapshot-changed' });
    }
  });

  it('rejects invalid scope and foreign owner before network', async () => {
    const p = provider(); await expect(readCurveSource(request, { ...deps(p.fetch), expectedOwnerId: '00000000-0000-4000-8000-000000000002' })).rejects.toMatchObject({ code: 'owner-mismatch' });
    for (const change of [{ transactionHashes: [] }, { transactionHashes: [hash(1), hash(1)] }, { transactionHashes: [hash(1), hash(2), hash(3), hash(4)] }, { privateKey: 'never' }, { url: 'http://169.254.169.254' }, { network: 'optimism' }]) await expect(readCurveSource({ ...request, ...change }, deps(p.fetch))).rejects.toMatchObject({ code: 'invalid-request' });
    expect(p.fetch).not.toHaveBeenCalled();
  });

  it('refuses a wrong chain and stale finalized anchor', async () => {
    const wrong = provider({ chain: '0x2' }); await expect(readCurveSource(request, deps(wrong.fetch))).rejects.toMatchObject({ code: 'wrong-chain' });
    const old = provider({ mutate: (call, result) => call.method === 'eth_getBlockByNumber' ? { ...(result as object), timestamp: '0x1' } : result });
    await expect(readCurveSource(request, deps(old.fetch))).rejects.toMatchObject({ code: 'snapshot-unavailable' });
  });

  it('reports missing historical state without querying latest metadata', async () => {
    const p = provider({ intercept: (calls) => calls[0]?.method === 'eth_call' ? Response.json(calls.map((call) => ({ jsonrpc: '2.0', id: call.id, error: { code: -32000, message: 'missing trie node secret' } }))) : null });
    const result = await readCurveSource(request, deps(p.fetch)); expect(result.transactions[0].unverifiedSwapLogs[0].reason).toBe('historical-state-unavailable');
    expect(result.transactions[0].walletTransfers).toHaveLength(2); expect(JSON.stringify(result)).not.toContain('secret');
  });

  it.each([302, 429, 503])('does not follow redirects or retry initial HTTP %s', async (status) => {
    const p = provider({ intercept: () => new Response(null, { status, headers: { Location: 'http://169.254.169.254' } }) });
    await expect(readCurveSource(request, deps(p.fetch))).rejects.toMatchObject({ code: status === 429 ? 'rate-limit' : 'provider-unavailable' });
    expect(p.fetch).toHaveBeenCalledOnce();
  });

  it('stops on Base RPC rate limits but verifies the final snapshot', async () => {
    const p = provider({ network: 'base', intercept: (calls) => calls[0]?.method === 'eth_call' ? Response.json(calls.map((call) => ({ jsonrpc: '2.0', id: call.id, error: { code: -32016, message: 'over rate limit' } }))) : null });
    const result = await readCurveSource({ ...request, network: 'base' }, deps(p.fetch));
    expect(result.coverage.reasons).toContain('rate-limit'); expect(result.snapshot.hashRechecked).toBe(true);
    expect(p.observed.filter((item) => item.calls[0]?.method === 'eth_call')).toHaveLength(1);
  });

  it('bounds streamed and declared response sizes', async () => {
    for (const response of [() => new Response(' '.repeat(512001)), () => new Response('{}', { headers: { 'Content-Length': '512001' } })]) {
      const p = provider({ intercept: () => response() }); await expect(readCurveSource(request, deps(p.fetch))).rejects.toMatchObject({ code: 'byte-limit' });
    }
  });

  it('times out response bodies and quota hooks, and respects cancellation', async () => {
    vi.useFakeTimers(); const cancel = vi.fn();
    const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response(new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode('[{')); }, cancel })));
    const check = expect(readCurveSource(request, deps(fetch))).rejects.toMatchObject({ code: 'time-limit' }); await vi.advanceTimersByTimeAsync(6001); await check; expect(cancel).toHaveBeenCalledOnce();
    const p = provider(); const quotaCheck = expect(readCurveSource(request, { ...deps(p.fetch), requestBudget: () => new Promise(() => {}) })).rejects.toMatchObject({ code: 'time-limit' }); await vi.advanceTimersByTimeAsync(6001); await quotaCheck; expect(p.fetch).not.toHaveBeenCalled();
    const controller = new AbortController(); controller.abort(); await expect(readCurveSource(request, { ...deps(p.fetch), signal: controller.signal })).rejects.toMatchObject({ code: 'aborted' });
  });

  it('does not send partially approved quota batches or accept duplicate RPC IDs', async () => {
    const p = provider(); let calls = 0; await expect(readCurveSource(request, { ...deps(p.fetch), requestBudget: async () => ({ ok: ++calls < 2 }) })).rejects.toMatchObject({ code: 'rate-limit' }); expect(p.fetch).not.toHaveBeenCalled();
    const duplicate = provider({ intercept: (calls) => calls.length > 1 ? Response.json(calls.map(() => ({ jsonrpc: '2.0', id: calls[0].id, result: '0x1' }))) : null }); await expect(readCurveSource(request, deps(duplicate.fetch))).rejects.toMatchObject({ code: 'invalid-response' });
  });

  it('reserves final verification time after the collection deadline', async () => {
    const fixtures = [fixture(), fixture(1)]; const p = provider({ fixtures }); let clock = NOW;
    const fetch: typeof globalThis.fetch = async (input, init) => { const response = await p.fetch(input, init); if (JSON.parse(String(init?.body))[0].method === 'eth_getTransactionByHash') clock = NOW + 24_001; return response; };
    const result = await readCurveSource({ ...request, transactionHashes: fixtures.map((f) => f.tx.hash) }, { ...deps(fetch), now: () => clock });
    expect(result.transactions).toHaveLength(0); expect(result.unverifiedTransactions).toHaveLength(2); expect(result.coverage.reasons).toContain('time-limit'); expect(result.snapshot.hashRechecked).toBe(true);
  });

  it('reserves response bytes for final verification when individually valid replies exhaust collection capacity', async () => {
    const fixtures = [fixture(), fixture(1), fixture(2)]; const p = provider({ fixtures });
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const response = await p.fetch(input, init); const method = JSON.parse(String(init?.body))[0].method;
      return ['eth_getTransactionByHash', 'eth_call'].includes(method) ? new Response(await response.text() + ' '.repeat(480_000)) : response;
    };
    const result = await readCurveSource({ ...request, transactionHashes: fixtures.map((f) => f.tx.hash) }, deps(fetch));
    expect(result.coverage.reasons).toContain('byte-limit'); expect(result.stats.responseBytes).toBeLessThanOrEqual(2_000_000);
    expect(result.snapshot.hashRechecked).toBe(true); expect(result.transactions.flatMap((tx) => tx.poolExchanges)).toHaveLength(0);
  });

  it('exports source scope and rejects forged quantities, fees, ownership and pool identity', async () => {
    const p = provider(); const result = await readCurveSource(request, deps(p.fetch));
    expect(JSON.parse(curveSourceJson(result)).transactions[0].poolExchanges[0].tokensSoldRaw).toBe('9007199254740993123456789');
    expect(curveSourceCsv(result)).toContain('pool_exchange'); expect(curveSourceCsv(result)).toContain('wallet_transfer');
    for (const mutate of [
      (r: typeof result) => { r.transactions[0].poolExchanges[0].tokensSoldRaw = '1'; },
      (r: typeof result) => { r.transactions[0].poolExchanges[0].registration.implementation = address(9); },
      (r: typeof result) => { r.ownerId = '00000000-0000-4000-8000-000000000002'; },
      (r: typeof result) => { r.transactions[0].feeComponents.payer = address(9); },
      (r: typeof result) => { r.transactions[0].poolExchanges[0].registration.raw.isMeta = abi(1); },
      (r: typeof result) => { r.transactions[0].walletTransfers[0].rawAmount = '999'; },
    ]) { const forged = structuredClone(result); mutate(forged); expect(curveSourceResultSchema.safeParse(forged).success).toBe(false); }
    expect(curveSourceResultSchema.safeParse({ ...result, taxImport: true }).success).toBe(false);
  });
});
