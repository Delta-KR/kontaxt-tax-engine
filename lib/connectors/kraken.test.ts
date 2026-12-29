import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
vi.mock('server-only', () => ({}));
vi.mock('@/lib/rate-limit', () => ({ checkRateLimit: vi.fn(async () => ({ ok: true })), getExchangeRequestRateLimit: vi.fn(() => ({})) }));
import { importKrakenSpotTrades, krakenDecimal, signKraken } from './kraken';
import { krakenScopeSchema, krakenTimeRange, DAY_MS } from './kraken-input';
import { checkRateLimit } from '@/lib/rate-limit';
const T = Date.parse('2026-08-01T00:00:00Z');
const SECRET = Buffer.from('synthetic-only-secret-32-bytes-ok').toString('base64');
const input = { apiKey: 'syntheticApiKey123456', apiSecret: SECRET, ownerId: 'a13e6b70-e0af-4ab1-9764-60b69dc04a86', symbol: 'XBTUSD', startTime: T, endTime: T + DAY_MS - 1 };
const trade = (changes = {}) => ({ ordertxid: 'O-SYNTHETIC', postxid: 'P-SYNTHETIC', pair: 'XXBTZUSD', time: T / 1000 + 123.125, type: 'buy', ordertype: 'limit', price: '60000.12345678', cost: '6000.01234567', fee: '0.00000300', vol: '0.1', margin: '0.0000', misc: '', trade_id: 123, maker: true, aclass: 'forex', ...changes });
let keyChanges: Record<string, unknown>, marketChanges: Record<string, unknown>;
let history: (params: URLSearchParams) => unknown;
let calls: Array<{ url: URL; init: RequestInit }>;
let respond: (url: URL, init: RequestInit) => Response;
const envelope = (result: unknown) => new Response(JSON.stringify({ error: [], result }));
function defaults(url: URL, init: RequestInit): Response {
  if (url.pathname.endsWith('GetApiKeyInfo')) return envelope({ apiKey: new Headers(init.headers).get('API-Key'), iban: 'AA88 N84G WOAK NMOI', permissions: ['query-closed-trades'], nonce: '0', validUntil: '0', queryFrom: '0', queryTo: '0', ...keyChanges });
  if (url.pathname.endsWith('AssetPairs')) return envelope({ 'BTC/USD': { altname: 'XBTUSD', base: 'BTC', quote: 'USD', aclass_base: 'currency', aclass_quote: 'currency', ...marketChanges } });
  return envelope(history(new URLSearchParams(String(init.body))));
}
beforeEach(() => {
  keyChanges = {}; marketChanges = {}; calls = []; history = () => ({ count: 1, trades: { 'T-SYNTHETIC': trade() } }); respond = defaults;
  vi.mocked(checkRateLimit).mockResolvedValue({ ok: true, remaining: 99, limit: 100, reset: 0 });
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => { const parsed = new URL(url); calls.push({ url: parsed, init }); return respond(parsed, init); }));
});
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });
describe('Kraken official contract, synthetic responses only', () => {
  it('matches the official signature vector without sending its order', () => {
    const secret = Buffer.from('kQH5HW/8p1uGOVjbgWA7FunAmGO8lsSUXNsu3eow76sz84Q18fWxnyRzBHCd3pd5nE9qa99HAZtuZuj6F1huXg==', 'base64');
    expect(signKraken('/0/private/AddOrder', '1616492376594', 'nonce=1616492376594&ordertype=limit&pair=XBTUSD&price=37500&type=buy&volume=1.25', secret)).toBe('4/dpxb3iT4tp/ZCVEwSnEsLxx0bqyhLpdfOpc6fn7OR8+UClSV5n9E6aSS8MPtnRfp32bAb0nmbRn6H8ndwLUQ==');
    expect(calls).toHaveLength(0);
  });
  it('signs fixed read-only POSTs, leaves AssetPairs public, normalizes fee quote and fractional UTC time', async () => {
    const [tx] = await importKrakenSpotTrades(input);
    expect(tx).toMatchObject({ date: new Date(T + 123125), coin: 'BTC', type: 'BUY', total: 6000.01234567, fee: 0.000003, feeCurrency: 'USD', source: { kind: 'api', tradeId: 'T-SYNTHETIC', market: 'BTC/USD' } });
    let lastNonce = 0n;
    for (const { url, init } of calls) {
      expect(url.origin).toBe('https://api.kraken.com'); expect(init).toMatchObject({ cache: 'no-store', redirect: 'error' });
      if (url.pathname.endsWith('AssetPairs')) { expect(init.method).toBe('GET'); expect(init.headers).toBeUndefined(); expect(init.body).toBeUndefined(); expect(url.searchParams.get('assetVersion')).toBe('1'); }
      else {
        expect(['/0/private/GetApiKeyInfo', '/0/private/TradesHistory']).toContain(url.pathname); expect(init.method).toBe('POST'); expect(url.search).toBe('');
        const body = String(init.body); const params = new URLSearchParams(body); const nonce = params.get('nonce')!;
        expect(BigInt(nonce)).toBeGreaterThan(lastNonce); lastNonce = BigInt(nonce);
        expect(new Headers(init.headers).get('API-Sign')).toBe(signKraken(url.pathname, nonce, body, Buffer.from(SECRET, 'base64')));
        expect(body).not.toContain(SECRET); expect(body).not.toContain(input.apiKey);
        if (url.pathname.endsWith('TradesHistory')) { expect(params.get('consolidate_taker')).toBe('false'); expect(params.get('type')).toBe('no position'); expect(params.get('start')).toBe(String(T / 1000 - 1)); }
      }
    }
    const serialized = JSON.stringify(tx); expect(serialized).not.toContain(input.apiKey); expect(serialized).not.toContain(SECRET); expect(serialized).not.toContain('AA88');
  });
  it('reads both official documented trades without aclass; only count is supplied synthetically', async () => {
    // Official example: get-trades-history.md, 2026-09-09. Not an account API response.
    const base = { ordertxid: 'OQCLML-BW3P3-BUCMWZ', postxid: 'TKH2SE-M7IF5-CFI7LT', pair: 'XXBTZUSD', type: 'buy', ordertype: 'limit', price: '30010.00000', fee: '0.00000', margin: '0.00000', misc: '', maker: true };
    history = () => ({ count: 2, trades: {
      'THVRQM-33VKH-UCI7BS': { ...base, time: 1688667796.8802, cost: '600.20000', vol: '0.02000000', trade_id: 40274859 },
      'TCWJEG-FL4SZ-3FKGH6': { ...base, time: 1688667769.6396, cost: '300.10000', vol: '0.01000000', trade_id: 39482674 },
    } });
    const rows = await importKrakenSpotTrades({ ...input, startTime: 1688660000000, endTime: 1688670000000 });
    expect(rows).toHaveLength(2); expect(rows[0].amount).toBe(0.01); expect(rows[1].amount).toBe(0.02);
  });
  it('uses IIBAN across key rotation, separates accounts and owners', async () => {
    const [a] = await importKrakenSpotTrades(input);
    const [rotated] = await importKrakenSpotTrades({ ...input, apiKey: 'syntheticRotatedKey123456', apiSecret: Buffer.from('a different synthetic secret').toString('base64') });
    expect(rotated.id).toBe(a.id);
    const [owner] = await importKrakenSpotTrades({ ...input, ownerId: 'another-owner' }); expect(owner.id).not.toBe(a.id);
    keyChanges.iban = 'AA99 N84G WOAK NMOI'; const [account] = await importKrakenSpotTrades(input); expect(account.id).not.toBe(a.id);
  });
  it.each(['withdraw-funds', 'add-funds', 'earn-funds', 'modify-trades', 'close-trades', 'export-data', 'create-ws-token', 'add-withdraw-address', 'update-withdraw-address', 'unknown'])('refuses non-query or unknown permission %s before history', async (permission) => {
    keyChanges.permissions = ['query-closed-trades', permission]; await expect(importKrakenSpotTrades(input)).rejects.toMatchObject({ code: 'read_only' }); expect(calls).toHaveLength(1);
  });
  it.each([{ permissions: [] }, { permissions: ['query-funds'] }, { iban: '' }, { iban: '            ' }, { iban: undefined }, { apiKey: 'otherKey' }, { queryTo: undefined }, { nonce: '-1' }])('refuses missing/mismatched identity or permissions', async (changes) => { keyChanges = changes; await expect(importKrakenSpotTrades(input)).rejects.toBeDefined(); expect(calls).toHaveLength(1); });
  it.each([{ validUntil: '1' }, { queryFrom: String(T / 1000) }, { queryTo: String((T + DAY_MS) / 1000 - 1) }])('rejects restricted query dates rather than reporting a shortened page complete', async (changes) => { keyChanges = changes; await expect(importKrakenSpotTrades(input)).rejects.toMatchObject({ code: 'scope' }); });
  it.each(['not base64%%%here', SECRET.slice(0, -1), 'YQ==', 'Zh=='.repeat(8)])('strictly rejects malformed or too short secrets', async (apiSecret) => { await expect(importKrakenSpotTrades({ ...input, apiSecret })).rejects.toMatchObject({ code: 'credentials' }); expect(calls).toHaveLength(0); });
  it.each([{ margin: '1' }, { leverage: '2' }, { leverage: 'none' }, { misc: 'closing' }, { misc: 'liquidation' }, { ordertype: 'settle-position' }, { ordertype: 'liquidation' }, { posstatus: 'closed' }, { cfee: '0' }, { trades: [] }, { tradeordertype: 'new-type' }])('refuses position and unknown execution details', async (changes) => { history = () => ({ count: 1, trades: { T: trade(changes) } }); await expect(importKrakenSpotTrades(input)).rejects.toMatchObject({ code: 'type' }); });
  it.each([{ type: 'future' }, { aclass: 'equity_pair' }, { fee: undefined }, { fee: '-1' }, { time: T / 1000 - 1 }, { time: (T + DAY_MS) / 1000 + 1 }, { pair: 'ETHUSD' }, { vol: '0' }, { fee: '1.1234567890123456789' }])('rejects malformed fills without partial transactions', async (changes) => { history = () => ({ count: 1, trades: { T: trade(changes) } }); await expect(importKrakenSpotTrades(input)).rejects.toBeDefined(); });
  it('accepts exactly 500 distinct fills through five pages plus an unchanged first page', async () => {
    history = (params) => { const offset = Number(params.get('ofs')); return { count: 500, trades: Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`T-${offset + i}`, trade({ trade_id: offset + i, time: T / 1000 + 600 - offset - i })])) }; };
    expect(await importKrakenSpotTrades(input)).toHaveLength(500); expect(calls).toHaveLength(8);
  });
  it.each(['overflow', 'missing-count', 'short', 'count-change', 'duplicate-page', 'reversed-time', 'duplicate-numeric-id', 'changed-first'])('never accepts incomplete or stale pages: %s', async (failure) => {
    let historyCalls = 0;
    history = (params) => {
      historyCalls++; const offset = Number(params.get('ofs'));
      const count = failure === 'overflow' ? 501 : failure === 'missing-count' ? undefined : failure === 'count-change' && offset > 0 ? 101 : 102;
      const length = offset ? 2 : failure === 'short' ? 99 : 100;
      return { count, trades: Object.fromEntries(Array.from({ length }, (_, i) => {
        const index = failure === 'duplicate-page' && offset ? i : offset + i;
        return [`T-${index}`, trade({ trade_id: failure === 'duplicate-numeric-id' ? 1 : index, time: T / 1000 + 600 - (failure === 'reversed-time' ? -index : index), fee: failure === 'changed-first' && historyCalls === 3 ? '9' : '0.1' })];
      })) };
    };
    await expect(importKrakenSpotTrades(input)).rejects.toMatchObject({ code: 'incomplete' });
  });
  it('counts expanded-second boundary rows before filtering and preserves inclusive app times', async () => {
    history = () => ({ count: 4, trades: Object.fromEntries([T + DAY_MS - 0.5, T + DAY_MS - 1, T, T - 0.5].map((time, i) => [`T-${i}`, trade({ time: time / 1000, trade_id: i })])) });
    expect(await importKrakenSpotTrades(input)).toHaveLength(2);
  });
  it('rechecks an empty page before returning empty', async () => { history = () => ({ count: 0, trades: {} }); expect(await importKrakenSpotTrades(input)).toEqual([]); expect(calls).toHaveLength(4); });
  it('reports an invalid nonce without automatic escalation or retry', async () => {
    respond = () => new Response(JSON.stringify({ error: ['EAPI:Invalid nonce'] }));
    await expect(importKrakenSpotTrades(input)).rejects.toMatchObject({ code: 'nonce' }); expect(calls).toHaveLength(1);
  });
  it.each([418, 429])('stops on HTTP %s without retry', async (status) => { respond = () => new Response('', { status }); await expect(importKrakenSpotTrades(input)).rejects.toMatchObject({ code: 'rate_limit' }); expect(calls).toHaveLength(1); });
  it.each(['EAPI:Rate limit exceeded', 'EService: Throttled: 1800000000', 'EService:Throttled: 1800000000'])('does not retry a provider rate error', async (error) => { respond = () => new Response(JSON.stringify({ error: [error] })); await expect(importKrakenSpotTrades(input)).rejects.toMatchObject({ code: 'rate_limit' }); expect(calls).toHaveLength(1); });
  it('caps actual streamed response bytes and does not echo arbitrary provider errors', async () => {
    respond = () => new Response('x'.repeat(512 * 1024 + 1)); await expect(importKrakenSpotTrades(input)).rejects.toMatchObject({ code: 'incomplete' });
    respond = () => new Response(JSON.stringify({ error: [SECRET] })); await expect(importKrakenSpotTrades(input)).rejects.not.toThrow(SECRET);
  });
  it('stops when the whole operation deadline elapses between reads', async () => {
    vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(T + DAY_MS);
    respond = (url, init) => { const result = defaults(url, init); vi.setSystemTime(Date.now() + 41000); return result; };
    await expect(importKrakenSpotTrades(input)).rejects.toMatchObject({ code: 'timeout' }); expect(calls).toHaveLength(1);
  });
  it('maps per-request timeout without exposing its exception text', async () => {
    respond = () => { throw new DOMException(SECRET, 'TimeoutError'); };
    await expect(importKrakenSpotTrades(input)).rejects.toMatchObject({ code: 'timeout' }); expect(calls).toHaveLength(1);
  });
  it('stops at local shared rate limits', async () => { vi.mocked(checkRateLimit).mockResolvedValue({ ok: false, remaining: 0, limit: 100, reset: 0 }); await expect(importKrakenSpotTrades(input)).rejects.toMatchObject({ code: 'rate_limit' }); expect(calls).toHaveLength(0); });
  it.each(['0', '0.000000000000000001', '001.2300', '900719925474099.1'])('round-trips supported decimals %s', (value) => expect(krakenDecimal(value)).toBe(Number(value)));
  it.each(['1e-3', '+1', '1,000', 'NaN', '1.000000000000000001', '9007199254740993', '1' + '0'.repeat(78)])('refuses malformed or lost precision %s', (value) => expect(() => krakenDecimal(value)).toThrow());
  it('validates KST ranges, supported aliases and 31-day cap', () => {
    const scope = { symbol: 'XBTUSD', startDate: '2026-08-01', endDate: '2026-08-31' };
    expect(krakenTimeRange(scope, Date.parse('2026-09-09'))).toMatchObject({ startTime: Date.parse('2026-07-31T15:00:00Z') });
    expect(krakenTimeRange({ ...scope, startDate: '2026-07-31' })).toBeNull();
    expect(krakenScopeSchema.safeParse({ ...scope, symbol: 'XBT/USD' }).success).toBe(true);
    expect(krakenScopeSchema.safeParse({ ...scope, symbol: 'UNKNOWN' }).success).toBe(false);
  });
});
