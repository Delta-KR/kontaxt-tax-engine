import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { createHmac } from 'node:crypto';
vi.mock('server-only', () => ({}));
vi.mock('@/lib/rate-limit', () => ({ checkRateLimit: vi.fn(async () => ({ ok: true })), getExchangeRequestRateLimit: vi.fn(() => ({})) }));
import { importBybitSpotTrades, bybitDecimal, signBybit } from './bybit';
import { bybitScopeSchema, bybitTimeRange, DAY_MS } from './bybit-input';
import { assertCompatibleImportSources } from './import-scope';
import { checkRateLimit } from '@/lib/rate-limit';
const T = Date.parse('2026-09-08T00:00:00+09:00');
const OWNER = 'a13e6b70-e0af-4ab1-9764-60b69dc04a86';
const input = { apiKey: 'syntheticApiKey123456', apiSecret: 'synthetic-only-secret-32-bytes-ok', ownerId: OWNER, symbol: 'BTCUSDT', startTime: T, endTime: T + DAY_MS - 1 };
const fill = (changes = {}) => ({ execId: 'E-SYNTHETIC', orderId: 'O-SYNTHETIC', symbol: 'BTCUSDT', side: 'Buy', orderType: 'Limit', execTime: String(T + 123), execPrice: '60000.12345678', execQty: '0.1', execValue: '6000.01234567', execFee: '0.00000300', feeCurrency: 'BTC', execType: 'Trade', extraFees: '', blockTradeId: '', closedSize: '', stopOrderType: 'UNKNOWN', ...changes });
const order = (changes = {}) => ({ orderId: 'O-SYNTHETIC', symbol: 'BTCUSDT', side: 'Buy', orderType: 'Limit', isLeverage: '0', orderStatus: 'Filled', blockTradeId: '', stopOrderType: 'UNKNOWN', extraFees: '', ...changes });
let keyChanges: Record<string, unknown>, marketChanges: Record<string, unknown>, orderChanges: Record<string, unknown>;
let accountStatus: number;
let history: (params: URLSearchParams) => { list: unknown[]; nextPageCursor: string };
let calls: Array<{ url: URL; init: RequestInit }>;
let respond: (url: URL, init: RequestInit) => Response;
const envelope = (result: unknown) => new Response(JSON.stringify({ retCode: 0, result }));
function defaults(url: URL, init: RequestInit): Response {
  if (url.pathname.endsWith('query-api')) return envelope({ apiKey: new Headers(init.headers).get('X-BAPI-API-KEY'), userID: 1234, readOnly: 1, permissions: { Spot: ['SpotTrade'] }, uta: 1, type: 1, rsaPublicKey: '', isMaster: true, parentUid: '0', isFixApi: false, ...keyChanges });
  if (url.pathname.endsWith('/account/info')) return envelope({ unifiedMarginStatus: accountStatus });
  if (url.pathname.endsWith('instruments-info')) return envelope({ category: 'spot', list: [{ symbol: 'BTCUSDT', baseCoin: 'BTC', quoteCoin: 'USDT', status: 'Trading', symbolType: '', ...marketChanges }] });
  if (url.pathname.endsWith('/execution/list')) return envelope({ category: 'spot', ...history(url.searchParams) });
  return envelope({ category: 'spot', list: [order({ orderId: url.searchParams.get('orderId'), ...orderChanges })], nextPageCursor: '' });
}
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(T + DAY_MS + 9 * 3_600_000);
  keyChanges = {}; marketChanges = {}; orderChanges = {}; accountStatus = 5; calls = [];
  history = () => ({ list: [fill()], nextPageCursor: '' }); respond = defaults;
  vi.mocked(checkRateLimit).mockResolvedValue({ ok: true, remaining: 99, limit: 100, reset: 0 });
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => { const parsed = new URL(url); calls.push({ url: parsed, init }); return respond(parsed, init); }));
});
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });
describe('Bybit official field contracts with explicitly synthetic account responses', () => {
  it('signs only fixed GET reads, preserves actual execution decimals/fee currency and never returns credentials', async () => {
    const [tx] = await importBybitSpotTrades(input);
    expect(tx).toMatchObject({ date: new Date(T + 123), coin: 'BTC', type: 'BUY', total: 6000.01234567, fee: 0.000003, feeCurrency: 'BTC', source: { kind: 'api', tradeId: 'E-SYNTHETIC', orderId: 'O-SYNTHETIC', market: 'BTC/USDT' } });
    for (const { url, init } of calls) {
      expect(url.origin).toBe('https://api.bybit.com'); expect(init).toMatchObject({ method: 'GET', cache: 'no-store', redirect: 'error' }); expect(init.body).toBeUndefined();
      if (url.pathname.endsWith('instruments-info')) expect(init.headers).toBeUndefined();
      else {
        const h = new Headers(init.headers), timestamp = h.get('X-BAPI-TIMESTAMP')!;
        expect(h.get('X-BAPI-SIGN')).toBe(createHmac('sha256', input.apiSecret).update(timestamp + input.apiKey + '5000' + url.search.slice(1)).digest('hex'));
        expect(url.toString()).not.toContain(input.apiKey); expect(url.toString()).not.toContain(input.apiSecret);
      }
    }
    expect(JSON.stringify(tx)).not.toContain(input.apiKey); expect(JSON.stringify(tx)).not.toContain(input.apiSecret);
  });
  it('signing helper uses byte-exact query including encoded cursor', () => {
    const query = 'category=spot&cursor=a%3Ab%252C';
    expect(signBybit('12345678', 'syntheticKey', query, Buffer.from('syntheticSecret'))).toBe(createHmac('sha256', 'syntheticSecret').update('12345678syntheticKey5000' + query).digest('hex'));
    expect(calls).toHaveLength(0);
  });
  it('uses own UID across key rotation and separates owner and sibling subaccounts', async () => {
    const [a] = await importBybitSpotTrades(input);
    const [rotated] = await importBybitSpotTrades({ ...input, apiKey: 'anotherSyntheticKey', apiSecret: 'anotherSyntheticSecret' }); expect(rotated.id).toBe(a.id);
    const [b] = await importBybitSpotTrades({ ...input, ownerId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' }); expect(b.id).not.toBe(a.id);
    keyChanges = { userID: 111, isMaster: false, parentUid: '1234' }; const [subA] = await importBybitSpotTrades(input);
    keyChanges.userID = 112; const [subB] = await importBybitSpotTrades(input); expect(subB.id).not.toBe(subA.id);
  });
  it.each([{ readOnly: 0 }, { readOnly: undefined }, { permissions: { Spot: [] } }, { apiKey: 'wrong' }, { userID: Number.MAX_SAFE_INTEGER + 1 }, { userID: undefined }, { type: 2 }, { uta: 0 }, { rsaPublicKey: 'public-rsa-key' }, { isFixApi: true }, { isMaster: false, parentUid: '0' }])('rejects invalid identity/permissions before reading trades', async (changes) => {
    keyChanges = changes; await expect(importBybitSpotTrades(input)).rejects.toBeDefined(); expect(calls).toHaveLength(1);
  });
  it.each([1, 3, 4, 7])('rejects unsupported account mode %i', async (status) => { accountStatus = status; await expect(importBybitSpotTrades(input)).rejects.toMatchObject({ code: 'identity' }); });
  it('accepts UTA2 Pro and known read-only permission group labels', async () => { accountStatus = 6; keyChanges.permissions = { Spot: ['SpotTrade'], Wallet: ['AccountTransfer'] }; expect(await importBybitSpotTrades(input)).toHaveLength(1); });
  it.each([{ isLeverage: '' }, { isLeverage: '1' }, { isLeverage: undefined }, { orderStatus: 'Deactivated' }, { stopOrderType: 'StopLoss' }, { extraFees: 'GST' }, { blockTradeId: 'block' }])('never imports a fill whose order is not proved ordinary and non-borrowing', async (changes) => { orderChanges = changes; await expect(importBybitSpotTrades(input)).rejects.toBeDefined(); });
  it.each([{ orderId: 'other' }, { symbol: 'ETHUSDT' }, { side: 'Sell' }])('rejects an unrelated returned order', async (changes) => { orderChanges = changes; await expect(importBybitSpotTrades(input)).rejects.toMatchObject({ code: 'incomplete' }); });
  it('falls back to realtime only if history returned no matching order', async () => {
    respond = (url, init) => url.pathname.endsWith('/order/history') ? envelope({ category: 'spot', list: [], nextPageCursor: '' }) : defaults(url, init);
    orderChanges.orderStatus = 'PartiallyFilled'; expect(await importBybitSpotTrades(input)).toHaveLength(1);
    expect(calls.some(({ url }) => url.pathname.endsWith('/order/realtime'))).toBe(true);
  });
  it('refuses all records when both order sources lack an order, including restarted closed-order cache', async () => {
    respond = (url, init) => url.pathname.includes('/order/') ? envelope({ category: 'spot', list: [], nextPageCursor: '' }) : defaults(url, init);
    await expect(importBybitSpotTrades(input)).rejects.toMatchObject({ code: 'incomplete' });
  });
  it.each([{ execType: 'FutureSpread' }, { execFee: '-0.1' }, { execFee: undefined }, { feeCurrency: '' }, { extraFees: 'GST' }, { extraFees: undefined }, { execFeeV2: '1' }, { blockTradeId: 'B' }, { closedSize: '1' }, { stopOrderType: 'StopLoss' }, { execQty: '0' }, { execTime: String(T - 2) }, { execTime: String(T + DAY_MS + 1) }, { symbol: 'ETHUSDT' }, { feeCurrency: input.apiKey }, { execFee: '0.123456789123456789' }])('rejects unhandled or malformed fill without partial save', async (changes) => {
    history = () => ({ list: [fill(changes)], nextPageCursor: '' }); await expect(importBybitSpotTrades(input)).rejects.toBeDefined();
  });
  it('preserves MNT discount denomination without inferring a fiat equivalent', async () => { history = () => ({ list: [fill({ feeCurrency: 'MNT', execFee: '0.01' })], nextPageCursor: '' }); expect((await importBybitSpotTrades(input))[0]).toMatchObject({ fee: 0.01, feeCurrency: 'MNT' }); });
  it('reads 200 fills through opaque cursor, keeps 50 orders, and accepts equal-time head reordering', async () => {
    let initial = 0;
    history = (params) => {
      const second = params.has('cursor'); if (!second) initial++;
      const list = Array.from({ length: 100 }, (_, i) => { const n = (second ? 100 : 0) + i; return fill({ execId: `E-${n}`, orderId: `O-${n % 50}`, execTime: String(T + 100) }); });
      return { list: initial > 1 && !second ? list.reverse() : list, nextPageCursor: second ? '' : 'opaque:token%2C' };
    };
    const rows = await importBybitSpotTrades(input); expect(rows).toHaveLength(200);
    expect(calls.filter(({ url }) => url.pathname.endsWith('/order/history'))).toHaveLength(50);
    expect(calls.some(({ url }) => url.searchParams.get('cursor') === 'opaque:token%2C')).toBe(true);
  });
  it.each(['cursor-repeat', 'empty-more', 'duplicate-fill', 'overflow', '51-orders', 'head-changed', 'head-coverage-changed', 'time-ascending'])('rejects incomplete paging: %s', async (failure) => {
    let count = 0;
    history = (params) => {
      count++;
      if (failure === 'cursor-repeat') return { list: [fill({ execId: `E-${count}` })], nextPageCursor: 'same' };
      if (failure === 'empty-more') return { list: [], nextPageCursor: 'more' };
      if (failure === 'duplicate-fill') return { list: [fill(), fill()], nextPageCursor: '' };
      if (failure === 'overflow') return { list: Array.from({ length: 100 }, (_, i) => fill({ execId: `E-${count}-${i}` })), nextPageCursor: `page${count}` };
      if (failure === '51-orders') return { list: Array.from({ length: 51 }, (_, i) => fill({ execId: `E-${i}`, orderId: `O-${i}` })), nextPageCursor: '' };
      if (failure === 'time-ascending') return { list: [fill({ execId: 'A', execTime: String(T + 1) }), fill({ execId: 'B', execTime: String(T + 2) })], nextPageCursor: '' };
      return { list: [fill({ execFee: failure === 'head-changed' && count > 1 ? '1' : '0.1' })], nextPageCursor: failure === 'head-coverage-changed' && count > 1 ? 'more' : '' };
    };
    await expect(importBybitSpotTrades(input)).rejects.toMatchObject({ code: 'incomplete' });
  });
  it('pads daily query boundaries but only imports exact app milliseconds', async () => {
    history = (params) => {
      expect(params.get('startTime')).toBe(String(T - 1)); expect(params.get('endTime')).toBe(String(T + DAY_MS));
      return { list: [T + DAY_MS, T + DAY_MS - 1, T, T - 1].map((time, i) => fill({ execId: `E-${i}`, execTime: String(time) })), nextPageCursor: '' };
    };
    expect((await importBybitSpotTrades(input)).map((tx) => tx.date.getTime())).toEqual([T, T + DAY_MS - 1]);
  });
  it('queries seven completed dates separately without losing same-ID adjacent boundary rows', async () => {
    const startTime = T - 6 * DAY_MS;
    history = (params) => {
      const low = Number(params.get('startTime')), high = Number(params.get('endTime'));
      const list = [T, T - DAY_MS].filter((t) => t >= low && t <= high).map((time) => fill({ execId: `E-${time}`, execTime: String(time) }));
      return { list, nextPageCursor: '' };
    };
    expect(await importBybitSpotTrades({ ...input, startTime })).toHaveLength(2);
    expect(calls.filter(({ url }) => url.pathname.endsWith('/execution/list'))).toHaveLength(14);
  });
  it('rechecks empty provider pages and key identity before returning empty', async () => { history = () => ({ list: [], nextPageCursor: '' }); expect(await importBybitSpotTrades(input)).toEqual([]); expect(calls).toHaveLength(7); });
  it('refuses changed key identity and account mode at the end', async () => {
    let keys = 0;
    respond = (url, init) => { if (url.pathname.endsWith('query-api') && ++keys > 1) keyChanges.userID = 999; return defaults(url, init); };
    await expect(importBybitSpotTrades(input)).rejects.toMatchObject({ code: 'identity' });
  });
  it.each([401, 403, 418, 429, 500])('stops on HTTP %i without automatic retries or credential echo', async (status) => { respond = () => new Response(input.apiSecret, { status }); await expect(importBybitSpotTrades(input)).rejects.not.toThrow(input.apiSecret); expect(calls).toHaveLength(1); });
  it.each([10002, 10003, 10004, 10005, 10006, 10429, 99999])('does not echo arbitrary provider retMsg for code %i', async (retCode) => { respond = () => new Response(JSON.stringify({ retCode, retMsg: input.apiSecret })); await expect(importBybitSpotTrades(input)).rejects.not.toThrow(input.apiSecret); expect(calls).toHaveLength(1); });
  it('handles 403 as an access denial with minimum wait guidance', async () => {
    respond = () => new Response('403, access too frequent', { status: 403 });
    await expect(importBybitSpotTrades(input)).rejects.toMatchObject({ code: 'access_denied', message: expect.stringContaining('최소 10분') });
    expect(calls).toHaveLength(1);
  });
  it('caps total received bytes across otherwise valid small responses', async () => {
    history = () => ({ list: Array.from({ length: 20 }, (_, i) => fill({ execId: `E-${i}`, orderId: `O-${i}` })), nextPageCursor: '' });
    respond = (url, init) => {
      const regular = defaults(url, init);
      if (!url.pathname.includes('/order/')) return regular;
      return new Response(JSON.stringify({ retCode: 0, padding: 'x'.repeat(480000), result: { category: 'spot', list: [order({ orderId: url.searchParams.get('orderId') })], nextPageCursor: '' } }));
    };
    await expect(importBybitSpotTrades(input)).rejects.toMatchObject({ code: 'incomplete' });
    expect(calls.length).toBeLessThan(25);
  });
  it('caps request count when every order needs a fallback', async () => {
    history = () => ({ list: Array.from({ length: 50 }, (_, i) => fill({ execId: `E-${i}`, orderId: `O-${i}` })), nextPageCursor: '' });
    respond = (url, init) => url.pathname.endsWith('/order/history') ? envelope({ category: 'spot', list: [], nextPageCursor: '' }) : defaults(url, init);
    await expect(importBybitSpotTrades(input)).rejects.toMatchObject({ code: 'incomplete' }); expect(calls).toHaveLength(90);
  });
  it('caps streamed bytes independently of content-length', async () => { respond = () => new Response('x'.repeat(512 * 1024 + 1)); await expect(importBybitSpotTrades(input)).rejects.toMatchObject({ code: 'incomplete' }); });
  it('bounds the whole operation and does not resume after timeout', async () => { respond = (url, init) => { const result = defaults(url, init); vi.setSystemTime(Date.now() + 41000); return result; }; await expect(importBybitSpotTrades(input)).rejects.toMatchObject({ code: 'timeout' }); expect(calls).toHaveLength(1); });
  it('preserves prior state on local rate limit', async () => { vi.mocked(checkRateLimit).mockResolvedValue({ ok: false, limit: 100, remaining: 0, reset: 0 }); await expect(importBybitSpotTrades(input)).rejects.toMatchObject({ code: 'rate_limit' }); expect(calls).toHaveLength(0); });
  it.each(['0', '0.000000000000000001', '001.2300', '900719925474099.1'])('round-trips exact decimal %s', (value) => expect(bybitDecimal(value)).toBe(Number(value)));
  it.each(['1e-3', '+1', '1,000', 'NaN', '1.000000000000000001', '9007199254740993', '1' + '0'.repeat(78)])('refuses unsafe decimal %s', (value) => expect(() => bybitDecimal(value)).toThrow());
  it('accepts only completed recent KST days and four explicit pairs', () => {
    const s = { symbol: 'BTCUSDT', startDate: '2026-09-02', endDate: '2026-09-08' };
    expect(bybitTimeRange(s)).toEqual({ startTime: T - 6 * DAY_MS, endTime: T + DAY_MS - 1 });
    expect(bybitTimeRange({ ...s, startDate: '2026-09-01' })).toBeNull(); expect(bybitTimeRange({ ...s, endDate: '2026-09-09' })).toBeNull();
    expect(bybitScopeSchema.safeParse({ ...s, symbol: 'ETHUSDT' }).success).toBe(true); expect(bybitScopeSchema.safeParse({ ...s, symbol: 'MNTUSDT' }).success).toBe(false);
  });
  it('retains existing shared file/API rejection in both orderings for Bybit', async () => {
    const [tx] = await importBybitSpotTrades(input); const legacy = { ...tx, source: undefined, exchange: ' bYbIt ' };
    expect(() => assertCompatibleImportSources([tx, legacy])).toThrow('파일과 API'); expect(() => assertCompatibleImportSources([legacy, tx])).toThrow('파일과 API');
  });
});
