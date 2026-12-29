import { afterEach, describe, expect, it, vi } from 'vitest';
import { readWalletHoldings, WalletHoldingsReadError } from '../holdings.server';
import { formatHoldingAmount, WALLET_HOLDINGS_NETWORKS, walletHoldingsCsv, walletHoldingsJson, walletHoldingsRequestSchema, walletHoldingsResultSchema, type WalletHoldingsNetwork } from '../holdings';
import { WALLET_BRANDS } from '../brands';

const NOW = Date.parse('2026-09-09T12:00:00Z');
const OWNER = '00000000-0000-4000-8000-000000000001';
const OTHER_OWNER = '00000000-0000-4000-8000-000000000002';
const ADDRESS = `0x${'a'.repeat(40)}`;
const hash = (n: number) => `0x${n.toString(16).padStart(64, '0')}`;
const contract = (n: number) => `0x${n.toString(16).padStart(40, '0')}`;
const hex = (n: number | bigint) => `0x${n.toString(16)}`;
const abi = (n: number | bigint) => `0x${n.toString(16).padStart(64, '0')}`;
const block = { number: '0x100', hash: hash(256), timestamp: hex(NOW / 1000 - 900) };
const request = { ownerId: OWNER, brand: 'metamask', network: 'ethereum', address: ADDRESS } as const;
const candidate = (n: number) => ({ token: { address_hash: contract(n), type: 'ERC-20', name: 'Token', symbol: 'SAME', decimals: '6', exchange_rate: '99999', icon_url: 'https://malicious.invalid/image' }, value: '99999999999999999999999999999999999' });
type Call = { id: number; jsonrpc: string; method: string; params: unknown[] };
type MockConfig = {
  network?: WalletHoldingsNetwork; items?: unknown[]; more?: unknown; native?: unknown;
  balance?: unknown; decimals?: unknown; changeBlock?: boolean; timestamp?: string; chain?: string;
  indexResponse?: () => Response; rpcHook?: (calls: Call[]) => Response | null;
};
function fakeProvider(config: MockConfig = {}) {
  const observed: { url: string; init: RequestInit | undefined; calls: Call[] }[] = [];
  const provider = vi.fn<typeof fetch>(async (input, init) => {
    const url = String(input);
    const calls: Call[] = init?.body ? JSON.parse(String(init.body)) : [];
    observed.push({ url, init, calls });
    if (!calls.length) return config.indexResponse?.() ?? Response.json({ items: config.items ?? [candidate(1)], next_page_params: config.more ?? null });
    const hook = config.rpcHook?.(calls);
    if (hook) return hook;
    return Response.json(calls.map((call) => {
      let result: unknown;
      if (call.method === 'eth_chainId') result = config.chain ?? hex(WALLET_HOLDINGS_NETWORKS[config.network ?? 'ethereum'].chainId);
      else if (call.method === 'eth_getBlockByNumber') result = { ...block, timestamp: config.timestamp ?? block.timestamp, ...(config.changeBlock && call.params[0] !== 'finalized' ? { hash: hash(99) } : {}) };
      else if (call.method === 'eth_getBalance') result = config.native ?? hex(9007199254740993123456789n);
      else if (call.method === 'eth_call') result = (call.params[0] as { data: string }).data === '0x313ce567' ? (config.decimals ?? abi(6)) : (config.balance ?? abi(9007199254740993123456789n));
      else throw new Error('unexpected method');
      return { id: call.id, jsonrpc: '2.0', result };
    }).reverse());
  });
  return { provider, observed };
}
const dependencies = (fetch: typeof globalThis.fetch) => ({ expectedOwnerId: OWNER, now: () => NOW, fetch });
afterEach(() => { vi.useRealTimers(); });

describe('public wallet holdings (synthetic responses, no account or live network)', () => {
  it.each(Object.keys(WALLET_HOLDINGS_NETWORKS) as WalletHoldingsNetwork[])('pins %s native and ERC-20 calls to a rechecked finalized block hash', async (network) => {
    const { provider, observed } = fakeProvider({ network });
    const result = await readWalletHoldings({ ...request, network }, dependencies(provider));
    expect(result).toMatchObject({ ownerId: OWNER, scope: { network, ownerId: OWNER }, status: 'snapshot', ownership: 'not-verified', valuation: null, taxImport: false, snapshot: { number: '256', hash: block.hash, ageMs: 900_000, hashRechecked: true }, discovery: { completeness: 'unverified', coverage: 'indexed-candidates-only', status: 'first-page' } });
    expect(result.assets[0]).toMatchObject({ rawAmount: '9007199254740993123456789', amount: '9007199.254740993123456789', decimals: 18 });
    expect(result.assets[1]).toMatchObject({ rawAmount: '9007199254740993123456789', amount: '9007199254740993123.456789', decimals: 6, raw: { indexedBalance: '99999999999999999999999999999999999' } });
    expect(result.assets[1].assetId).toBe(`${WALLET_HOLDINGS_NETWORKS[network].chainId}:erc20:${contract(1)}`);
    expect(JSON.stringify(result)).not.toMatch(/exchange_rate|icon_url|malicious/);
    for (const entry of observed) {
      expect(entry.init).toMatchObject({ cache: 'no-store', redirect: 'error' });
      expect([WALLET_HOLDINGS_NETWORKS[network].rpcUrl, `${WALLET_HOLDINGS_NETWORKS[network].indexerUrl}/api/v2/addresses/${ADDRESS}/tokens?type=ERC-20`]).toContain(entry.url);
      expect(entry.init?.headers).not.toHaveProperty('Authorization');
      for (const call of entry.calls.filter((call) => ['eth_getBalance', 'eth_call'].includes(call.method))) expect(call.params[1]).toEqual({ blockHash: block.hash, requireCanonical: true });
    }
    expect(observed.at(-1)?.calls[0]).toMatchObject({ method: 'eth_getBlockByNumber', params: ['0x100', false] });
    expect(result.stats.httpRequests).toBe(5);
  });

  it('bounds discovery to 20 contracts and never follows an untrusted next-page URL', async () => {
    const { provider, observed } = fakeProvider({ items: Array.from({ length: 30 }, (_, i) => candidate(i + 1)), more: { url: 'http://169.254.169.254/latest/meta-data' } });
    const result = await readWalletHoldings(request, dependencies(provider));
    expect(result.discovery).toMatchObject({ status: 'truncated', pageItems: 30, candidateCount: 30, selectedCount: 20, hasMore: true });
    expect(result.status).toBe('partial'); expect(result.assets).toHaveLength(21); expect(result.stats.httpRequests).toBe(24);
    expect(observed.filter((entry) => !entry.calls.length)).toHaveLength(1);
    expect(observed.every((entry) => entry.url.startsWith('https://'))).toBe(true);
    expect(result.assets.filter((asset) => asset.symbol === 'SAME')).toHaveLength(20);
  });

  it('keeps distinct contracts with equal symbols and skips duplicate, NFT, and invalid candidates', async () => {
    const items = [candidate(1), candidate(2), candidate(1), { token: { ...candidate(3).token, type: 'ERC-721' } }, { token: { ...candidate(4).token, address_hash: 'http://bad.invalid' } }];
    const { provider } = fakeProvider({ items });
    const result = await readWalletHoldings(request, dependencies(provider));
    expect(result.assets).toHaveLength(3);
    expect(result.discovery).toMatchObject({ candidateCount: 2, skippedItems: 3, selectedCount: 2 });
    expect(result.status).toBe('partial');
  });

  it('treats empty discovery as an unverified first page and includes confirmed zero native balance', async () => {
    const { provider } = fakeProvider({ items: [], native: '0x0' });
    const result = await readWalletHoldings(request, dependencies(provider));
    expect(result.assets).toHaveLength(1); expect(result.assets[0]).toMatchObject({ rawAmount: '0', amount: '0', balanceStatus: 'rpc-confirmed' });
    expect(result.discovery).toMatchObject({ status: 'first-page', completeness: 'unverified', candidateCount: 0 });
  });

  it('keeps a known raw balance when optional decimals() reverts and never substitutes the indexer decimals', async () => {
    const { provider } = fakeProvider({ rpcHook: (calls) => calls[0].method === 'eth_call' ? Response.json([
      { jsonrpc: '2.0', id: calls[0].id, result: abi(12345678901234567890n) },
      { jsonrpc: '2.0', id: calls[1].id, error: { code: 3, message: 'execution reverted: secret text should not appear' } },
    ]) : null });
    const result = await readWalletHoldings(request, dependencies(provider));
    expect(result.assets[1]).toMatchObject({ rawAmount: '12345678901234567890', amount: null, decimals: null, balanceStatus: 'rpc-confirmed', metadataStatus: 'unavailable', metadataIssue: 'rpc-error' });
    expect(JSON.stringify(result)).not.toContain('secret text'); expect(result.status).toBe('partial');
  });

  it.each(['0x', '0x01', abi(256), 18, '18'])('does not turn malformed ERC-20 metadata %s into zero', async (decimals) => {
    const { provider } = fakeProvider({ decimals });
    const result = await readWalletHoldings(request, dependencies(provider));
    expect(result.assets[1]).toMatchObject({ rawAmount: '9007199254740993123456789', decimals: null, amount: null, metadataStatus: 'unavailable' });
  });

  it('does not turn a failed balance into zero, even when decimals are known', async () => {
    const { provider } = fakeProvider({ native: '0x00', balance: '0x' });
    const result = await readWalletHoldings(request, dependencies(provider));
    expect(result.assets.map((asset) => asset.rawAmount)).toEqual([null, null]);
    expect(result.assets.map((asset) => asset.amount)).toEqual([null, null]);
    expect(result.assets[1].decimals).toBe(6);
  });

  it('ignores numeric index balances and nulls missing or control-character metadata', async () => {
    const item = candidate(1);
    const { provider } = fakeProvider({ items: [{ ...item, token: { ...item.token, symbol: '\u0000FAKE', name: null }, value: 9007199254740993000 }] });
    const result = await readWalletHoldings(request, dependencies(provider));
    expect(result.assets[1]).toMatchObject({ symbol: null, name: null, raw: { indexedBalance: null }, rawAmount: '9007199254740993123456789' });
  });

  it.each(['0x2', '1', 1])('fails before balances if the provider chain is wrong or malformed (%s)', async (chain) => {
    const { provider } = fakeProvider({ chain: chain as string });
    await expect(readWalletHoldings(request, dependencies(provider))).rejects.toMatchObject({ code: 'wrong-chain' });
    expect(provider).toHaveBeenCalledTimes(1);
  });

  it.each([NOW / 1000 - 3601, NOW / 1000 + 31, 2n ** 255n])('rejects stale, future, or overflowing finalized timestamps (%s)', async (timestamp) => {
    const { provider } = fakeProvider({ timestamp: hex(timestamp) });
    await expect(readWalletHoldings(request, dependencies(provider))).rejects.toMatchObject({ code: 'snapshot-unavailable' });
    expect(provider).toHaveBeenCalledTimes(1);
  });

  it('discards the entire result if the anchor changes after balance reads', async () => {
    const { provider } = fakeProvider({ changeBlock: true });
    await expect(readWalletHoldings(request, dependencies(provider))).rejects.toMatchObject({ code: 'snapshot-changed' });
  });

  it('binds expected server owner before any public network request', async () => {
    const { provider } = fakeProvider();
    await expect(readWalletHoldings(request, { ...dependencies(provider), expectedOwnerId: OTHER_OWNER })).rejects.toMatchObject({ code: 'owner-mismatch' });
    await expect(readWalletHoldings(request, { ...dependencies(provider), expectedOwnerId: '' })).rejects.toMatchObject({ code: 'owner-mismatch' });
    expect(provider).not.toHaveBeenCalled();
  });

  it.each([{ privateKey: 'not-allowed' }, { seedPhrase: 'not-allowed' }, { rpcUrl: 'https://malicious.invalid' }, { credentials: { apiKey: 'not-allowed' } }, { url: 'file:///etc/passwd' }, { network: 'solana' }, { address: 'name.eth' }])('rejects credential, URL, and unsupported scope input %j', async (extra) => {
    const { provider } = fakeProvider();
    await expect(readWalletHoldings({ ...request, ...extra }, dependencies(provider))).rejects.toMatchObject({ code: 'invalid-request' });
    expect(provider).not.toHaveBeenCalled();
  });

  it('makes wallet brands labels without requiring provider access or ownership signatures', () => {
    for (const brand of WALLET_BRANDS) expect(walletHoldingsRequestSchema.parse({ ...request, brand: brand.id }).brand).toBe(brand.id);
    expect(walletHoldingsRequestSchema.parse({ ...request, address: ADDRESS.toUpperCase().replace('0X', '0x') }).address).toBe(ADDRESS);
  });

  it('rejects duplicate or missing JSON-RPC response IDs', async () => {
    const { provider } = fakeProvider({ rpcHook: (calls) => Response.json(calls.map(() => ({ jsonrpc: '2.0', id: calls[0].id, result: '0x1' }))) });
    await expect(readWalletHoldings(request, dependencies(provider))).rejects.toMatchObject({ code: 'invalid-response' });
  });

  it('returns native evidence when the discovery index is unavailable, without claiming zero token holdings', async () => {
    const { provider } = fakeProvider({ indexResponse: () => new Response('provider error with user text', { status: 503 }) });
    const result = await readWalletHoldings(request, dependencies(provider));
    expect(result).toMatchObject({ status: 'partial', discovery: { status: 'unavailable', reason: 'provider-unavailable', hasMore: null } });
    expect(result.assets).toHaveLength(1); expect(result.assets[0].balanceStatus).toBe('rpc-confirmed');
  });

  it('blocks redirects and never fetches the redirect target', async () => {
    const { provider, observed } = fakeProvider({ indexResponse: () => new Response(null, { status: 302, headers: { Location: 'http://169.254.169.254/' } }) });
    const result = await readWalletHoldings(request, dependencies(provider));
    expect(result.discovery.status).toBe('unavailable'); expect(observed).toHaveLength(4);
    expect(observed.some((entry) => entry.url.includes('169.254'))).toBe(false);
  });

  it('does not retry rate-limited collection and still requires the separate final anchor check', async () => {
    const { provider, observed } = fakeProvider({ items: Array.from({ length: 20 }, (_, i) => candidate(i + 1)), rpcHook: (calls) => calls[0].method === 'eth_call' ? new Response(null, { status: 429 }) : null });
    const result = await readWalletHoldings(request, dependencies(provider));
    expect(result.status).toBe('partial'); expect(result.assets.slice(1).every((asset) => asset.rawAmount === null)).toBe(true);
    expect(observed.filter((entry) => entry.calls[0]?.method === 'eth_call').length).toBeLessThanOrEqual(4);
    expect(observed.at(-1)?.calls[0].method).toBe('eth_getBlockByNumber');
  });

  it('calls the shared quota before every request and stops before fetch when denied', async () => {
    const { provider } = fakeProvider();
    const budget = vi.fn(async () => ({ ok: false }));
    await expect(readWalletHoldings(request, { ...dependencies(provider), requestBudget: budget })).rejects.toMatchObject({ code: 'rate-limit' });
    expect(budget).toHaveBeenCalledWith('ethereum'); expect(provider).not.toHaveBeenCalled();
    const allowed = vi.fn(async () => ({ ok: true }));
    const result = await readWalletHoldings(request, { ...dependencies(provider), requestBudget: allowed });
    expect(allowed).toHaveBeenCalledTimes(result.stats.httpRequests);
  });

  it('caps declared and streamed response bytes and discards oversized discovery without fabricating holdings', async () => {
    for (const indexResponse of [
      () => new Response('{}', { headers: { 'Content-Length': '512001' } }),
      () => new Response(' '.repeat(512001)),
    ]) {
      const { provider } = fakeProvider({ indexResponse });
      const result = await readWalletHoldings(request, dependencies(provider));
      expect(result.discovery).toMatchObject({ status: 'unavailable', reason: 'byte-limit' });
      expect(result.assets).toHaveLength(1);
    }
  });

  it('enforces the combined byte cap across individually valid response sizes', async () => {
    const { provider } = fakeProvider({ items: Array.from({ length: 20 }, (_, i) => candidate(i + 1)), rpcHook: (calls) => {
      if (calls[0].method !== 'eth_call') return null;
      return new Response(JSON.stringify(calls.map((call, i) => ({ jsonrpc: '2.0', id: call.id, result: i === 0 ? abi(1) : abi(18) }))) + ' '.repeat(490_000));
    } });
    const result = await readWalletHoldings(request, dependencies(provider));
    expect(result.status).toBe('partial');
    expect(result.stats.responseBytes).toBeLessThanOrEqual(2_000_000);
    expect(result.stats.httpRequests).toBeLessThanOrEqual(8);
    expect(result.assets.slice(1).some((asset) => asset.balanceIssue === 'byte-limit')).toBe(true);
  });

  it('fails closed when in-flight responses exhaust the final verification byte reserve', async () => {
    const { provider } = fakeProvider({ items: Array.from({ length: 20 }, (_, i) => candidate(i + 1)), rpcHook: (calls) => {
      if (calls[0].method !== 'eth_call') return null;
      return new Response(JSON.stringify(calls.map((call, i) => ({ jsonrpc: '2.0', id: call.id, result: i === 0 ? abi(1) : abi(18) }))) + ' '.repeat(510_000));
    } });
    await expect(readWalletHoldings(request, dependencies(provider))).rejects.toMatchObject({ code: 'byte-limit' });
  });

  it('reserves final verification time and marks unqueried tokens unknown', async () => {
    let time = NOW;
    const { provider, observed } = fakeProvider({ items: Array.from({ length: 20 }, (_, i) => candidate(i + 1)) });
    const fetcher: typeof fetch = async (input, init) => {
      const response = await provider(input, init);
      if (!init?.body) time = NOW + 24_001;
      return response;
    };
    const result = await readWalletHoldings(request, { ...dependencies(fetcher), now: () => time });
    expect(result.assets.slice(1).every((asset) => asset.rawAmount === null && asset.balanceIssue === 'time-limit')).toBe(true);
    expect(result.snapshot.hashRechecked).toBe(true);
    expect(observed.filter((entry) => entry.calls[0]?.method === 'eth_call')).toHaveLength(0);
  });

  it('rejects a hanging fetch at the per-request deadline', async () => {
    vi.useFakeTimers();
    const provider = vi.fn<typeof fetch>(() => new Promise(() => {}));
    const pending = readWalletHoldings(request, dependencies(provider));
    const check = expect(pending).rejects.toMatchObject({ code: 'time-limit' });
    await vi.advanceTimersByTimeAsync(6001); await check;
  });

  it('cancels a response body that stops streaming before valid JSON completes', async () => {
    vi.useFakeTimers();
    const cancel = vi.fn();
    const provider = vi.fn<typeof fetch>(async () => new Response(new ReadableStream({
      start(controller) { controller.enqueue(new TextEncoder().encode('[{"jsonrpc":"2.0"')); }, cancel,
    })));
    const pending = readWalletHoldings(request, dependencies(provider));
    const check = expect(pending).rejects.toMatchObject({ code: 'time-limit' });
    await vi.advanceTimersByTimeAsync(6001); await check;
    expect(cancel).toHaveBeenCalledOnce();
  });

  it('bounds a hanging quota hook and exits immediately on caller cancellation', async () => {
    vi.useFakeTimers();
    const { provider } = fakeProvider();
    const hanging = readWalletHoldings(request, { ...dependencies(provider), requestBudget: () => new Promise(() => {}) });
    const check = expect(hanging).rejects.toMatchObject({ code: 'time-limit' });
    await vi.advanceTimersByTimeAsync(6001); await check;
    expect(provider).not.toHaveBeenCalled();
    const controller = new AbortController(); controller.abort();
    await expect(readWalletHoldings(request, { ...dependencies(provider), signal: controller.signal })).rejects.toMatchObject({ code: 'aborted' });
  });

  it('never returns provider errors, payloads or network exception details', async () => {
    const provider = vi.fn<typeof fetch>(async () => { throw new Error('https://private.example?apiKey=secret'); });
    try { await readWalletHoldings(request, dependencies(provider)); expect.unreachable(); }
    catch (error) { expect(error).toBeInstanceOf(WalletHoldingsReadError); expect(String(error)).not.toMatch(/secret|private.example/); }
  });

  it('formats uint256 and optional uint8 metadata without floating point', () => {
    expect(formatHoldingAmount((2n ** 256n - 1n).toString(), 0)).toBe((2n ** 256n - 1n).toString());
    expect(formatHoldingAmount('1', 255)).toBe(`0.${'0'.repeat(254)}1`);
    expect(formatHoldingAmount('0', 255)).toBe('0'); expect(formatHoldingAmount('1000000', 6)).toBe('1');
    for (const raw of ['001', '-1', '1e9', (2n ** 256n).toString()]) expect(() => formatHoldingAmount(raw, 18)).toThrow();
  });

  it('validates exports, preserves exact numbers as text, and defuses indexer formula labels', async () => {
    const item = candidate(1); item.token.symbol = '=HYPERLINK("https://bad.invalid")';
    const { provider } = fakeProvider({ items: [item] });
    const result = await readWalletHoldings(request, dependencies(provider));
    const json = JSON.parse(walletHoldingsJson(result));
    expect(json.assets[1].rawAmount).toBe('9007199254740993123456789');
    const csv = walletHoldingsCsv(result);
    expect(csv).toContain("'9007199254740993123456789"); expect(csv).toContain("'=HYPERLINK");
    expect(csv).toContain('indexed-candidates-only'); expect(csv).toContain('not-provided'); expect(csv).toContain(block.hash);
    for (const tampered of [
      { ...result, ownerId: OTHER_OWNER }, { ...result, valuation: 0 },
      { ...result, assets: [] },
      { ...result, source: { ...result.source, rpcUrl: 'https://bad.invalid' } },
      { ...result, assets: [{ ...result.assets[0], rawAmount: null, amount: '0' }, ...result.assets.slice(1)] },
      { ...result, assets: [{ ...result.assets[0], rawAmount: 'NaN' }, ...result.assets.slice(1)] },
      { ...result, assets: [{ ...result.assets[0], amount: '9999' }, ...result.assets.slice(1)] },
    ]) expect(walletHoldingsResultSchema.safeParse(tampered).success).toBe(false);
  });
});
