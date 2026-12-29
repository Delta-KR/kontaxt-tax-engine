import { afterEach, describe, expect, it, vi } from 'vitest';
import { BITCOIN_PROVIDER, BITCOIN_WALLET_LIMITS, bitcoinWalletCsv, bitcoinWalletJson, bitcoinWalletRequestSchema, bitcoinWalletResultSchema, formatBitcoinSats } from '../bitcoin';
import { BitcoinWalletReadError, decodeBitcoinAddress, readBitcoinWallet } from '../bitcoin.server';

const NOW = Date.parse('2026-09-10T08:00:00Z');
const OWNER = '00000000-0000-4000-8000-000000000001';
const OTHER_OWNER = '00000000-0000-4000-8000-000000000002';
const ADDRESS = 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4';
const SCRIPT = '0014751e76e8199196d454941c45d1b3a323f1433bd6';
const OTHER_ADDRESS = '1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa';
const OTHER_SCRIPT = '76a91462e907b15cbf27d5425399ebf6f0fb50ebb88f1888ac';
const hash = (n: number) => n.toString(16).padStart(64, '0');
const request = { ownerId: OWNER, address: ADDRESS, network: 'bitcoin', brand: 'exodus' } as const;
const output = (value: number, ours = true) => ({ scriptpubkey: ours ? SCRIPT : OTHER_SCRIPT, scriptpubkey_address: ours ? ADDRESS : OTHER_ADDRESS, value });
function transaction(n = 1, confirmed = true) {
  return { txid: hash(n), fee: 500,
    vin: [{ txid: hash(900 + n), vout: 0, is_coinbase: false, prevout: output(10000) }, { txid: hash(800 + n), vout: 1, is_coinbase: false, prevout: output(5000, false) }],
    vout: [output(3000), output(11500, false)],
    status: confirmed ? { confirmed: true, block_height: 900000, block_hash: hash(99), block_time: NOW / 1000 - 1800 } : { confirmed: false },
  };
}
const stats = (funded = 20000, spent = 10000) => ({ tx_count: 3, funded_txo_count: 2, funded_txo_sum: funded, spent_txo_count: 1, spent_txo_sum: spent });
type Fixture = { chain?: unknown; mempool?: unknown; info?: unknown; changedTip?: boolean; hook?: (path: string, count: number) => Response | Promise<Response> | undefined };
function fakeProvider(config: Fixture = {}) {
  const calls: { url: string; init: RequestInit | undefined }[] = []; let tips = 0;
  const provider = vi.fn<typeof fetch>(async (input, init) => {
    const url = String(input); calls.push({ url, init }); const path = url.replace(BITCOIN_PROVIDER.baseUrl, '');
    const hooked = config.hook?.(path, calls.length); if (hooked !== undefined) return hooked;
    if (path === '/block-height/0') return new Response(BITCOIN_PROVIDER.genesisHash);
    if (path === '/blocks/tip/hash') return new Response(hash(++tips > 1 && config.changedTip ? 101 : 100));
    if (path === `/block/${hash(100)}`) return Response.json({ id: hash(100), height: 900001, timestamp: NOW / 1000 - 600 });
    if (path === `/address/${ADDRESS}`) return Response.json(config.info ?? { address: ADDRESS, chain_stats: stats(), mempool_stats: stats(500, 1000) });
    if (path === `/address/${ADDRESS}/txs/chain`) return Response.json(config.chain ?? [transaction()]);
    if (path === `/address/${ADDRESS}/txs/mempool`) return Response.json(config.mempool ?? [transaction(2, false)]);
    throw new Error('Unexpected fixed endpoint');
  });
  return { provider, calls };
}
const dependencies = (fetch: typeof globalThis.fetch) => ({ expectedOwnerId: OWNER, fetch, now: () => NOW });
afterEach(() => { vi.useRealTimers(); });

describe('mainnet address checksum and script identity', () => {
  // Exact valid mainnet vectors from BIP350, plus legacy Base58Check examples.
  it.each([
    [OTHER_ADDRESS, OTHER_SCRIPT, 'p2pkh', null],
    ['3J98t1WpEZ73CNmQviecrnyiWrnqRhWNLy', 'a914b472a266d0bd89c13706a4132ccfb16f7c3b9fcb87', 'p2sh', null],
    [ADDRESS.toUpperCase(), SCRIPT, 'witness', 0],
    ['bc1qrp33g0q5c5txsp9arysrx4k6zdkfs4nce4xj0gdcccefvpysxf3qccfmv3', '00201863143c14c5166804bd19203356da136c985678cd4d27a1b8c6329604903262', 'witness', 0],
    ['bc1pw508d6qejxtdg4y5r3zarvary0c5xw7kw508d6qejxtdg4y5r3zarvary0c5xw7kt5nd6y', '5128751e76e8199196d454941c45d1b3a323f1433bd6751e76e8199196d454941c45d1b3a323f1433bd6', 'witness', 1],
    ['BC1SW50QGDZ25J', '6002751e', 'witness', 16],
    ['bc1zw508d6qejxtdg4y5r3zarvaryvaxxpcs', '5210751e76e8199196d454941c45d1b3a323', 'witness', 2],
    ['bc1p0xlxvlhemja6c4dqv22uapctqupfhlxm9h8z3k2e72q4k9hcz7vqzk5jj0', '512079be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798', 'witness', 1],
  ])('decodes %s to the expected script', (address, scriptpubkey, type, witnessVersion) => {
    const decoded = decodeBitcoinAddress(address as string);
    expect(decoded).toMatchObject({ scriptpubkey, type, witnessVersion });
    expect(decoded.address).toBe(type === 'witness' ? (address as string).toLowerCase() : address);
  });

  it.each([
    'tc1p0xlxvlhemja6c4dqv22uapctqupfhlxm9h8z3k2e72q4k9hcz7vq5zuyut',
    'bc1p0xlxvlhemja6c4dqv22uapctqupfhlxm9h8z3k2e72q4k9hcz7vqh2y7hd',
    'tb1z0xlxvlhemja6c4dqv22uapctqupfhlxm9h8z3k2e72q4k9hcz7vqglt7rf',
    'BC1S0XLXVLHEMJA6C4DQV22UAPCTQUPFHLXM9H8Z3K2E72Q4K9HCZ7VQ54WELL',
    'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kemeawh',
    'tb1q0xlxvlhemja6c4dqv22uapctqupfhlxm9h8z3k2e72q4k9hcz7vq24jc47',
    'bc1p38j9r5y49hruaue7wxjce0updqjuyyx0kh56v8s25huc6995vvpql3jow4',
    'BC130XLXVLHEMJA6C4DQV22UAPCTQUPFHLXM9H8Z3K2E72Q4K9HCZ7VQ7ZWS8R',
    'bc1pw5dgrnzv',
    'bc1p0xlxvlhemja6c4dqv22uapctqupfhlxm9h8z3k2e72q4k9hcz7v8n0nx0muaewav253zgeav',
    'BC1QR508D6QEJXTDG4Y5R3ZARVARYV98GJ9P',
    'tb1p0xlxvlhemja6c4dqv22uapctqupfhlxm9h8z3k2e72q4k9hcz7vq47Zagq',
    'bc1p0xlxvlhemja6c4dqv22uapctqupfhlxm9h8z3k2e72q4k9hcz7v07qwwzcrf',
    'tb1p0xlxvlhemja6c4dqv22uapctqupfhlxm9h8z3k2e72q4k9hcz7vpggkg4j',
    'bc1gmk9yu', 'bC1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4',
    '1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNb', 'mipcBbFg9gMiCh81Kj8tqqdgoZub1ZJRfn',
    `1${OTHER_ADDRESS}`, 'https://blockstream.info/address/example', 'xpub-not-a-public-address', 'abandon '.repeat(12), 'a'.repeat(64),
  ])('rejects an invalid, wrong-network or non-address input %s', (address) => {
    expect(() => decodeBitcoinAddress(address)).toThrowError(BitcoinWalletReadError);
  });
});

describe('Bitcoin public address source reader, synthetic responses only', () => {
  it('keeps confirmed balance and signed mempool movement separate, with explicit evidence limits', async () => {
    const { provider, calls } = fakeProvider(); const budget = vi.fn(async () => ({ ok: true }));
    const result = await readBitcoinWallet(request, { ...dependencies(provider), requestBudget: budget });
    expect(result).toMatchObject({ ownerId: OWNER, scope: request, status: 'partial', ownership: 'not-verified', taxImport: false, valuation: null,
      address: { scriptpubkey: SCRIPT, checksum: 'validated' }, source: { proofVerification: 'not-performed', atomicity: 'not-atomic' },
      holdings: { confirmedSats: '10000', confirmedBtc: '0.0001', mempoolDeltaSats: '-500', mempoolDeltaBtc: '-0.000005', spendableSats: null },
      history: { completeness: 'unverified', coverage: 'one-address-first-pages', confirmedPage: { received: 1, accepted: 1, full: false }, mempoolPage: { received: 1, accepted: 1, full: false } }, stats: { requests: 7 } });
    expect(budget).toHaveBeenCalledTimes(7);
    expect(calls.map((call) => call.url)).toEqual(['/block-height/0', '/blocks/tip/hash', `/block/${hash(100)}`, `/address/${ADDRESS}`, `/address/${ADDRESS}/txs/chain`, `/address/${ADDRESS}/txs/mempool`, '/blocks/tip/hash'].map((path) => BITCOIN_PROVIDER.baseUrl + path));
    for (const { init } of calls) { expect(init).toMatchObject({ method: 'GET', redirect: 'error', cache: 'no-store' }); expect(init?.body).toBeUndefined(); expect(init?.headers).not.toHaveProperty('Authorization'); }
  });

  it('attributes exact script-matched inputs/outputs and leaves the whole multi-party fee unallocated', async () => {
    const { provider } = fakeProvider(); const result = await readBitcoinWallet(request, dependencies(provider));
    expect(result.history.transactions[0]).toMatchObject({ txid: hash(1), receivedSats: '3000', spentSats: '10000', netSats: '-7000', netBtc: '-0.00007', feeSats: '500', addressFeeSats: null, feeAttribution: 'whole-transaction-not-allocated', rawInputCount: 2, rawOutputCount: 2 });
    expect(result.history.transactions[0].legs).toEqual([
      { sourceId: `bitcoin:${hash(1)}:input:0`, direction: 'input', index: 0, valueSats: '10000', scriptpubkey: SCRIPT, previousTxid: hash(901), previousVout: '0' },
      { sourceId: `bitcoin:${hash(1)}:output:0`, direction: 'output', index: 0, valueSats: '3000', scriptpubkey: SCRIPT, previousTxid: null, previousVout: null },
    ]);
    expect(result.history.transactions[1].status).toEqual({ confirmed: false, blockHeight: null, blockHash: null, blockTime: null });
  });

  it('preserves unquoted cumulative integer tokens beyond Number precision', async () => {
    const exactInfo = `{"address":"${ADDRESS}","chain_stats":{"tx_count":9007199254740993,"funded_txo_count":3,"funded_txo_sum":9007199254740993123,"spent_txo_count":2,"spent_txo_sum":9007199254740993122},"mempool_stats":{"tx_count":1,"funded_txo_count":0,"funded_txo_sum":0,"spent_txo_count":1,"spent_txo_sum":1}}`;
    const { provider } = fakeProvider({ hook: (path) => path === `/address/${ADDRESS}` ? new Response(exactInfo) : undefined });
    const result = await readBitcoinWallet(request, dependencies(provider));
    expect(result.holdings).toMatchObject({ confirmedSats: '1', confirmedBtc: '0.00000001', mempoolDeltaSats: '-1', mempoolDeltaBtc: '-0.00000001', chainStats: { tx_count: '9007199254740993', funded_txo_sum: '9007199254740993123', spent_txo_sum: '9007199254740993122' } });
  });

  it('normalizes uppercase witness addresses only after validating their checksum and case', async () => {
    const { provider } = fakeProvider(); const result = await readBitcoinWallet({ ...request, address: ADDRESS.toUpperCase() }, dependencies(provider));
    expect(result.scope.address).toBe(ADDRESS);
  });

  it('shows a changed indexer tip without claiming an atomic or cryptographically verified snapshot', async () => {
    const { provider } = fakeProvider({ changedTip: true }); const result = await readBitcoinWallet(request, dependencies(provider));
    expect(result.tip).toMatchObject({ beforeHash: hash(100), afterHash: hash(101), changedDuringRead: true });
    expect(result.source.atomicity).toBe('not-atomic');
  });

  it.each([
    [900001, hash(99)], [900101, hash(99)], [900000, hash(100)],
  ])('excludes confirmed height %s / hash %s that contradicts an unchanged observed tip', async (height, blockHash) => {
    const tx = { ...transaction(), status: { ...transaction().status, block_height: height, block_hash: blockHash } };
    const { provider } = fakeProvider({ chain: [tx, transaction(3)], mempool: [] }); const result = await readBitcoinWallet(request, dependencies(provider));
    expect(result.tip.changedDuringRead).toBe(false); expect(result.history.transactions.map((item) => item.txid)).toEqual([hash(3)]);
    expect(result.history.confirmedPage).toEqual({ state: 'available', received: 2, accepted: 1, skipped: 1, full: false, issues: ['state-changed'] });
    expect(bitcoinWalletResultSchema.safeParse(result).success).toBe(true);
  });

  it('retains a matching tip block and older source blocks without claiming chain membership proof', async () => {
    const tx = { ...transaction(), status: { ...transaction().status, block_height: 900001, block_hash: hash(100) } };
    const { provider } = fakeProvider({ chain: [tx, transaction(3)], mempool: [] }); const result = await readBitcoinWallet(request, dependencies(provider));
    expect(result.history.confirmedPage).toMatchObject({ accepted: 2, skipped: 0, issues: [] });
    expect(result.source.proofVerification).toBe('not-performed'); expect(result.source.atomicity).toBe('not-atomic');
  });

  it('does not impose an old tip height after the observed tip changes', async () => {
    const tx = { ...transaction(), status: { ...transaction().status, block_height: 900101, block_hash: hash(101) } };
    const { provider } = fakeProvider({ changedTip: true, chain: [tx], mempool: [] }); const result = await readBitcoinWallet(request, dependencies(provider));
    expect(result.tip.changedDuringRead).toBe(true); expect(result.history.confirmedPage).toMatchObject({ accepted: 1, skipped: 0 });
    expect(result.history.transactions[0].status.blockHeight).toBe('900101'); expect(result.source.atomicity).toBe('not-atomic');
  });

  it('rejects stable-tip contradictions in exports while allowing explicitly changed-tip evidence', async () => {
    const { provider } = fakeProvider({ mempool: [] }); const result = await readBitcoinWallet(request, dependencies(provider));
    for (const [blockHeight, blockHash] of [['900001', hash(99)], ['900101', hash(99)], ['900000', hash(100)]]) {
      const forged = { ...result, history: { ...result.history, transactions: result.history.transactions.map((tx) => ({ ...tx, status: { ...tx.status, blockHeight, blockHash } })) } };
      expect(bitcoinWalletResultSchema.safeParse(forged).success).toBe(false); expect(() => bitcoinWalletJson(forged)).toThrow(); expect(() => bitcoinWalletCsv(forged)).toThrow();
      expect(bitcoinWalletResultSchema.safeParse({ ...forged, tip: { ...forged.tip, afterHash: hash(101), changedDuringRead: true } }).success).toBe(true);
    }
  });

  it('includes coinbase receipts without implying maturity or a spendable balance', async () => {
    const coinbase = { ...transaction(), fee: 0, vin: [{ txid: hash(0), vout: 4294967295, is_coinbase: true, prevout: null }], vout: [output(5000000000)] };
    const { provider } = fakeProvider({ chain: [coinbase], mempool: [] }); const result = await readBitcoinWallet(request, dependencies(provider));
    expect(result.history.transactions[0]).toMatchObject({ isCoinbase: true, spentSats: '0', receivedSats: '5000000000', netBtc: '50', feeSats: '0', addressFeeSats: null });
    expect(result.holdings.spendableSats).toBeNull();
  });

  it('returns at most first 25 confirmed and 50 mempool records and never follows pagination', async () => {
    const { provider, calls } = fakeProvider({ chain: Array.from({ length: 25 }, (_, i) => transaction(i + 1)), mempool: Array.from({ length: 50 }, (_, i) => transaction(i + 26, false)) });
    const result = await readBitcoinWallet(request, dependencies(provider));
    expect(result.history.transactions).toHaveLength(75); expect(result.history.confirmedPage.full).toBe(true); expect(result.history.mempoolPage.full).toBe(true);
    expect(result.history.completeness).toBe('unverified'); expect(calls).toHaveLength(7);
  });

  it('distinguishes a provider-reported empty page from a failed page', async () => {
    const { provider } = fakeProvider({ chain: [], hook: (path) => path.endsWith('/mempool') ? new Response('private-provider-error', { status: 503 }) : undefined });
    const result = await readBitcoinWallet(request, dependencies(provider));
    expect(result.history.confirmedPage).toMatchObject({ state: 'available', received: 0, skipped: 0, issues: [] });
    expect(result.history.mempoolPage).toMatchObject({ state: 'unavailable', received: 0, issues: ['provider-unavailable'] });
    expect(JSON.stringify(result)).not.toContain('private-provider-error');
  });

  it('omits incomplete prevouts rather than reporting an unknown spent amount as zero', async () => {
    const tx = transaction(); const { provider } = fakeProvider({ chain: [{ ...tx, vin: [{ ...tx.vin[0], prevout: null }, tx.vin[1]] }], mempool: [] });
    const result = await readBitcoinWallet(request, dependencies(provider));
    expect(result.history.transactions).toEqual([]); expect(result.history.confirmedPage).toMatchObject({ state: 'available', received: 1, accepted: 0, skipped: 1, issues: ['incomplete-prevouts'] });
  });

  it.each([
    ['unmatched scripts', () => ({ ...transaction(), vin: transaction().vin.map((input) => ({ ...input, prevout: output(input.prevout.value, false) })), vout: [output(14500, false)] }), 'address-not-observed'],
    ['wrong script label', () => ({ ...transaction(), vout: [{ ...output(3000), scriptpubkey: OTHER_SCRIPT }, output(11500, false)] }), 'invalid-response'],
    ['invalid fee equation', () => ({ ...transaction(), fee: 501 }), 'invalid-response'],
    ['fractional satoshis', () => ({ ...transaction(), fee: 0.5 }), 'invalid-response'],
    ['duplicate prevouts', () => ({ ...transaction(), vin: [transaction().vin[0], transaction().vin[0]] }), 'invalid-response'],
    ['out-of-range prevout index', () => ({ ...transaction(), vin: [{ ...transaction().vin[0], vout: 4294967296 }, transaction().vin[1]] }), 'invalid-response'],
    ['moved to mempool', () => transaction(1, false), 'state-changed'],
    ['pre-genesis time', () => ({ ...transaction(), status: { ...transaction().status, block_time: 0 } }), 'invalid-response'],
    ['excess supply', () => ({ ...transaction(), vout: [output(2100000000000001)] }), 'invalid-response'],
    ['false coinbase inputs', () => ({ ...transaction(), vin: [{ ...transaction().vin[0], is_coinbase: true }] }), 'invalid-response'],
  ] as const)('skips %s evidence without an inferred balance', async (_name, make, reason) => {
    const { provider } = fakeProvider({ chain: [make()], mempool: [] }); const result = await readBitcoinWallet(request, dependencies(provider));
    expect(result.history.transactions).toHaveLength(0); expect(result.history.confirmedPage).toMatchObject({ skipped: 1, issues: [reason] });
  });

  it('keeps a transaction once when it appears twice or across pages during a state change', async () => {
    const { provider } = fakeProvider({ chain: [transaction(), transaction()], mempool: [transaction(1, false)] }); const result = await readBitcoinWallet(request, dependencies(provider));
    expect(result.history.transactions).toHaveLength(1); expect(result.history.confirmedPage).toMatchObject({ accepted: 1, skipped: 1, issues: ['duplicate-transaction'] });
    expect(result.history.mempoolPage).toMatchObject({ accepted: 0, skipped: 1, issues: ['duplicate-transaction'] });
  });

  it('omits mempool records with stale block metadata', async () => {
    const { provider } = fakeProvider({ chain: [], mempool: [{ ...transaction(2, false), status: { ...transaction().status, confirmed: false } }] });
    const result = await readBitcoinWallet(request, dependencies(provider));
    expect(result.history.transactions).toHaveLength(0); expect(result.history.mempoolPage.issues).toEqual(['state-changed']);
  });

  it('rejects oversized pages and bounds per-transaction matched legs', async () => {
    const tx = { ...transaction(), fee: 0, vin: [{ ...transaction().vin[0], prevout: output(101) }], vout: Array.from({ length: 101 }, () => output(1)) };
    const { provider } = fakeProvider({ chain: [tx], mempool: Array.from({ length: 51 }, () => transaction(2, false)) });
    const result = await readBitcoinWallet(request, dependencies(provider));
    expect(result.history.transactions).toHaveLength(0); expect(result.history.confirmedPage.issues).toEqual(['record-limit']);
    expect(result.history.mempoolPage).toMatchObject({ state: 'unavailable', issues: ['invalid-response'] });
  });

  it.each([
    { address: OTHER_ADDRESS, chain_stats: stats(), mempool_stats: stats() },
    { address: ADDRESS, chain_stats: stats(), mempool_stats: null },
    { address: ADDRESS, chain_stats: stats(0, 1), mempool_stats: stats() },
    { address: ADDRESS, chain_stats: stats(2100000000000001, 0), mempool_stats: stats() },
  ])('fails rather than turning missing or inconsistent holdings into zero', async (info) => {
    const { provider } = fakeProvider({ info }); await expect(readBitcoinWallet(request, dependencies(provider))).rejects.toMatchObject({ code: 'invalid-response' });
  });

  it.each([
    { ...request, ownerId: OTHER_OWNER }, { ...request, address: `${ADDRESS.slice(0, -1)}q` },
    { ...request, address: `bC${ADDRESS.slice(2)}` }, { ...request, network: 'testnet' },
    { ...request, url: 'http://169.254.169.254' }, { ...request, seed: 'not-accepted' },
    { ...request, address: 'xpub-not-accepted' }, { ...request, privateKey: 'not-accepted' },
  ])('rejects invalid scope or extra credentials before network access', async (input) => {
    const { provider } = fakeProvider(); await expect(readBitcoinWallet(input, dependencies(provider))).rejects.toBeInstanceOf(BitcoinWalletReadError); expect(provider).not.toHaveBeenCalled();
  });

  it('requires an authenticated expected owner, even with a syntactically valid request', async () => {
    const { provider } = fakeProvider(); await expect(readBitcoinWallet(request, { ...dependencies(provider), expectedOwnerId: '' })).rejects.toMatchObject({ code: 'owner-mismatch' }); expect(provider).not.toHaveBeenCalled();
  });

  it('fails closed when the provider genesis or tip identity is not the requested mainnet', async () => {
    const genesis = fakeProvider({ hook: (path) => path === '/block-height/0' ? new Response(hash(7)) : undefined });
    await expect(readBitcoinWallet(request, dependencies(genesis.provider))).rejects.toMatchObject({ code: 'wrong-network' }); expect(genesis.calls).toHaveLength(1);
    const tip = fakeProvider({ hook: (path) => path === '/blocks/tip/hash' ? new Response('private malformed tip text') : undefined });
    await expect(readBitcoinWallet(request, dependencies(tip.provider))).rejects.toMatchObject({ code: 'invalid-response' });
  });

  it.each([
    () => new Response('[]', { headers: { 'content-length': '512001' } }),
    () => new Response(' '.repeat(512001)),
    () => new Response('[]', { headers: { 'content-length': 'not-numeric' } }),
  ])('stops history after a response byte limit and reserves the final tip observation', async (make) => {
    const { provider, calls } = fakeProvider({ hook: (path) => path.endsWith('/chain') ? make() : undefined }); const result = await readBitcoinWallet(request, dependencies(provider));
    expect(result.history.confirmedPage.issues).toEqual(['byte-limit']); expect(result.history.mempoolPage.issues).toEqual(['byte-limit']);
    expect(calls).toHaveLength(6); expect(calls.at(-1)?.url).toBe(`${BITCOIN_PROVIDER.baseUrl}/blocks/tip/hash`);
  });

  it('enforces a cumulative byte budget across otherwise permitted responses', async () => {
    const { provider } = fakeProvider({ hook: (path, count) => {
      if (count > 4) return undefined;
      const body = path === '/block-height/0' ? BITCOIN_PROVIDER.genesisHash : path === '/blocks/tip/hash' ? hash(100) : path.startsWith('/block/') ? JSON.stringify({ id: hash(100), height: 900001, timestamp: NOW / 1000 - 600 }) : JSON.stringify({ address: ADDRESS, chain_stats: stats(), mempool_stats: stats() });
      return new Response(body.padEnd(510000, ' '));
    } });
    await expect(readBitcoinWallet(request, dependencies(provider))).rejects.toMatchObject({ code: 'byte-limit' });
  });

  it.each([() => new Response('{"private":"truncated'), () => new Response(new Uint8Array([0xff])), () => { const response = Response.json([]); Object.defineProperty(response, 'redirected', { value: true }); return response; }])('rejects malformed JSON, UTF-8 and redirected history safely', async (make) => {
    const { provider } = fakeProvider({ hook: (path) => path.endsWith('/chain') ? make() : undefined }); const result = await readBitcoinWallet(request, dependencies(provider));
    expect(result.history.confirmedPage.state).toBe('unavailable'); expect(result.history.confirmedPage.issues).toHaveLength(1); expect(JSON.stringify(result)).not.toContain('truncated');
  });

  it('does not echo provider errors or retry after a provider rate limit', async () => {
    const { provider, calls } = fakeProvider({ hook: (path) => path.endsWith('/chain') ? new Response('private-provider-detail', { status: 429 }) : undefined });
    const result = await readBitcoinWallet(request, dependencies(provider)); expect(result.history.confirmedPage.issues).toEqual(['rate-limit']); expect(result.history.mempoolPage.issues).toEqual(['rate-limit']);
    expect(calls).toHaveLength(6); expect(JSON.stringify(result)).not.toContain('private-provider-detail');
  });

  it('consults the owner request budget before every actual HTTP request', async () => {
    const { provider, calls } = fakeProvider(); let count = 0; const result = await readBitcoinWallet(request, { ...dependencies(provider), requestBudget: async () => ({ ok: ++count !== 5 }) });
    expect(result.history.confirmedPage.issues).toEqual(['rate-limit']); expect(result.history.mempoolPage.issues).toEqual(['rate-limit']); expect(calls).toHaveLength(5); expect(count).toBe(6);
  });

  it('bounds an unresponsive fetch even when it ignores AbortSignal', async () => {
    vi.useFakeTimers(); const { provider } = fakeProvider({ hook: (path) => path === '/block-height/0' ? new Promise<Response>(() => {}) : undefined });
    const pending = expect(readBitcoinWallet(request, dependencies(provider))).rejects.toMatchObject({ code: 'time-limit' }); await vi.advanceTimersByTimeAsync(6001); await pending;
  });

  it('bounds an unresponsive quota call before any HTTP request', async () => {
    vi.useFakeTimers(); const { provider } = fakeProvider(); const pending = expect(readBitcoinWallet(request, { ...dependencies(provider), requestBudget: () => new Promise(() => {}) })).rejects.toMatchObject({ code: 'time-limit' });
    await vi.advanceTimersByTimeAsync(6001); await pending; expect(provider).not.toHaveBeenCalled();
  });

  it('cancels a stalled history body and still records a final tip', async () => {
    vi.useFakeTimers(); const cancel = vi.fn(); const { provider, calls } = fakeProvider({ hook: (path) => path.endsWith('/chain') ? new Response(new ReadableStream<Uint8Array>({ cancel })) : undefined });
    const pending = readBitcoinWallet(request, dependencies(provider)); await vi.advanceTimersByTimeAsync(6001); const result = await pending;
    expect(result.history.confirmedPage.issues).toEqual(['time-limit']); expect(result.history.mempoolPage.issues).toEqual(['time-limit']); expect(cancel).toHaveBeenCalled(); expect(calls).toHaveLength(6);
  });

  it('obeys the overall deadline and an already cancelled caller', async () => {
    const { provider } = fakeProvider(); const controller = new AbortController(); controller.abort();
    await expect(readBitcoinWallet(request, { ...dependencies(provider), signal: controller.signal })).rejects.toMatchObject({ code: 'aborted' }); expect(provider).not.toHaveBeenCalled();
    let time = NOW; const clocked = fakeProvider({ hook: (_path, count) => { if (count === 4) time += BITCOIN_WALLET_LIMITS.maxDurationMs; return undefined; } });
    await expect(readBitcoinWallet(request, { ...dependencies(clocked.provider), now: () => time })).rejects.toMatchObject({ code: 'time-limit' }); expect(clocked.calls).toHaveLength(4);
  });

  it('exports exact source evidence and rejects tampered account, amount, fee and coverage fields', async () => {
    const { provider } = fakeProvider(); const result = await readBitcoinWallet(request, dependencies(provider));
    expect(JSON.parse(bitcoinWalletJson(result))).toEqual(result); expect(bitcoinWalletCsv(result)).toContain(`"'-7000"`);
    const mutations = [
      { ...result, ownerId: OTHER_OWNER }, { ...result, taxImport: true }, { ...result, valuation: 0 },
      { ...result, holdings: { ...result.holdings, confirmedSats: '10001' } },
      { ...result, source: { ...result.source, proofVerification: 'verified' } },
      { ...result, history: { ...result.history, completeness: 'complete' } },
      { ...result, history: { ...result.history, transactions: result.history.transactions.map((tx) => ({ ...tx, addressFeeSats: '500' })) } },
      { ...result, history: { ...result.history, transactions: result.history.transactions.map((tx) => ({ ...tx, netSats: '0' })) } },
    ];
    for (const mutation of mutations) expect(bitcoinWalletResultSchema.safeParse(mutation).success).toBe(false);
    expect(bitcoinWalletRequestSchema.safeParse({ ...request, secret: 'not-permitted' }).success).toBe(false);
    expect(formatBitcoinSats('2100000000000000')).toBe('21000000'); expect(formatBitcoinSats('0')).toBe('0'); expect(() => formatBitcoinSats('-0')).toThrow();
  });

  it('preserves more than 15 significant digits and all-numeric identifiers in spreadsheet CSV imports', async () => {
    const received = 1999999999999999;
    const tx = { ...transaction(9), fee: 1, vin: [{ ...transaction().vin[0], prevout: output(2000000000000000, false) }], vout: [output(received)] };
    const { provider } = fakeProvider({ chain: [tx], mempool: [] }); const result = await readBitcoinWallet(request, dependencies(provider)); const csv = bitcoinWalletCsv(result);
    expect(result.history.transactions[0].receivedSats).toBe('1999999999999999');
    expect(csv).toContain(`"'1999999999999999"`); expect(csv).toContain(`"'${hash(9)}"`);
    expect(csv).toContain(`"'${OWNER}"`); expect(csv).toContain(`"'${result.fetchedAt}"`);
    expect(JSON.parse(bitcoinWalletJson(result)).history.transactions[0].receivedSats).toBe('1999999999999999');
  });
});
