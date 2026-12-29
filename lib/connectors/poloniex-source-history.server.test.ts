import { createHash, createHmac } from 'node:crypto';
import Papa from 'papaparse';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readPoloniexSourceHistory, type PoloniexSourceHistoryDependencies } from './poloniex-source-history.server';
import { POLONIEX_SOURCE_LIMITS, poloniexSourceHistoryJson, poloniexSourceHistoryCsv, poloniexSourceHistoryResultSchema, poloniexSourceHistoryRequestSchema, poloniexSourceHistoryMatchesRequest, poloniexSourceHistoryTimeRange, poloniexSourceHistoryEarliestStartDate } from './poloniex-source-history';
import * as transport from './https-source-transport.server';
import * as rates from '@/lib/rate-limit';

const owner = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', other = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const NOW = 1790647200000, TIME = Date.parse('2026-09-28T03:00:00Z'), DAY = 86_400_000;
const request = () => ({ ownerId: owner, exchangeSlug: 'poloniex' as const, symbol: 'BTC/USDT', startDate: '2026-09-01', endDate: '2026-09-28', credentials: { apiKey: 'invented-key', secret: 'invented-secret' }, readOnlyConfirmation: true as const });
// Exact BTC market shape in the unsigned 2026-09-29 capture (private data synthetic).
const market = (patch: Record<string, unknown> = {}) => ({ symbol: 'BTC_USDT', baseCurrencyName: 'BTC', quoteCurrencyName: 'USDT', displayName: 'BTC/USDT', state: 'NORMAL',
  visibleStartTime: 1659018819512, tradableStartTime: 1659018819512,
  symbolTradeLimit: { symbol: 'BTC_USDT', priceScale: 2, quantityScale: 6, amountScale: 2, minQuantity: '0.000001', minAmount: '1', maxQuantity: '20', maxAmount: '2000000', highestBid: '0', lowestAsk: '0' },
  crossMargin: { supportCrossMargin: true, maxLeverage: 3 }, ...patch });
const row = (patch: Record<string, unknown> = {}) => ({ id: '62561238', symbol: 'BTC_USDT', accountType: 'SPOT', orderId: '32164923987566592', side: 'BUY', type: 'LIMIT', matchRole: 'MAKER', createTime: TIME,
  price: '30000.000000000000001', quantity: '0.01', amount: '300.00000000000000001', feeCurrency: 'BTC', feeAmount: '0.00001', pageId: '32164924331503616', clientOrderId: '', ...patch });
const paths = { market: '/markets/BTC_USDT', records: '/trades' };
type Options = { rows?: unknown; markets?: unknown; text?: (privateRequest: boolean, init: RequestInit) => string | undefined;
  response?: (url: URL, init: RequestInit, body: Uint8Array) => Response | Promise<Response> };
function setup(options: Options = {}) {
  const calls: { url: URL; init: RequestInit; headers: Record<string,string>; body: BodyInit | null | undefined }[] = [];
  const fetcher = vi.fn(async (value: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(value));
    if (url.origin !== 'https://api.poloniex.com' || (!url.pathname.startsWith('/markets/') && url.pathname !== paths.records)) throw Error('NETWORK_FORBIDDEN');
    calls.push({ url, init: init!, headers: Object.fromEntries(new Headers(init!.headers)), body: init!.body });
    const privateRequest = url.pathname === paths.records;
    const body = Buffer.from(options.text?.(privateRequest, init!) ?? JSON.stringify(privateRequest ? options.rows ?? [row()] : options.markets ?? [market()]));
    return options.response ? options.response(url, init!, body) : new Response(new Uint8Array(body), { headers: { 'Content-Type': 'application/json' } });
  });
  const budget = vi.fn(async () => ({ ok: true }));
  const deps: PoloniexSourceHistoryDependencies = { authenticatedOwnerId: owner, now: () => NOW, fetch: fetcher, requestBudget: budget };
  return { calls, fetcher, budget, deps };
}
beforeEach(() => {
  vi.spyOn(transport, 'fetchSourceHttps').mockRejectedValue(new Error('REAL_HTTP_FORBIDDEN'));
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('REAL_HTTP_FORBIDDEN')));
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); });

describe('Poloniex native source contract', () => {
  it('matches the executed official SDK HMAC golden and exact symbols/start/end query through actual reader', async () => {
    const h = setup(), q = request(), r = await readPoloniexSourceHistory(q, h.deps);
    expect(h.calls.map(c => c.url.pathname)).toEqual(Object.values(paths));
    expect(h.calls[0].headers).toEqual({ accept: 'application/json' }); expect(h.calls[0].url.search).toBe('');
    const c = h.calls[1];
    expect(c.url.search).toBe('?symbols=BTC_USDT&startTime=1788188400000&endTime=1790607599999&limit=100');
    expect(c.headers).toEqual({ accept: 'application/json', key: 'invented-key', signtimestamp: '1790647200000', signature: 'nbt465HAcCjE+/4I1EHdEcBTL32RnJEy///li7amWhQ=' });
    // Official poloniex/polo-sdk-python c2f7c623 pure _get_sig_header fixture;
    // native query uses /trades (not the stale wrapper's /trades/).
    const canonical = 'GET\n/trades\nendTime=1790607599999&limit=100&signTimestamp=1790647200000&startTime=1788188400000&symbols=BTC_USDT';
    expect(c.headers.signature).toBe(createHmac('sha256', q.credentials.secret).update(canonical).digest('base64'));
    expect(h.calls.every(call => call.init.method === 'GET' && call.body === undefined && call.init.cache === 'no-store' && call.init.redirect === 'error')).toBe(true);
    expect(h.budget.mock.calls).toEqual([['poloniex'], ['poloniex']]); expect(r.requestsMade).toBe(2);
    expect(r.credentialFingerprint).toBe(createHash('sha256').update(JSON.stringify([owner, 'poloniex', q.credentials.apiKey])).digest('hex'));
    expect(r).toMatchObject({ coverage: 'incomplete', sourceUnit: 'execution', permissionVerification: 'not-verified', taxImport: false, providerHasMore: null, timeBasis: 'native-create-time', retention: 'rolling-180-days', recordsOutsideRange: 0, recordsUnknownTime: 0 });
    expect(r.records[0]).toMatchObject({ timestamp: TIME, sourceTimeRaw: String(TIME), amount: row().quantity, quoteAmount: row().amount, price: row().price, fee: row().feeAmount, feeCurrency: 'BTC', pageId: row().pageId, side: 'buy', makerTakerRaw: 'MAKER', accountTypeRaw: 'SPOT' });
    expect(c.init.headers).toEqual({}); expect(c.init.body).toBeUndefined(); expect(q.credentials).toEqual({ apiKey: 'invented-key', secret: 'invented-secret' });
    expect(poloniexSourceHistoryMatchesRequest(r, q)).toBe(true); expect(fetch).not.toHaveBeenCalled();
  });
  it('uses native HTTPS and explicit HMAC even for long secrets, without loadMarkets or derivative discovery', async () => {
    const h = setup(); delete h.deps.fetch; vi.mocked(transport.fetchSourceHttps).mockImplementation(h.fetcher);
    const q = request(); q.credentials.secret = 'HmacSyntheticSecret'.repeat(20);
    await readPoloniexSourceHistory(q, h.deps);
    expect(transport.fetchSourceHttps).toHaveBeenCalledTimes(2);
    const c = h.calls[1], params = { ...Object.fromEntries(c.url.searchParams), signTimestamp: c.headers.signtimestamp };
    const canonical = 'GET\n/trades\n' + Object.keys(params).sort().map(k => `${k}=${encodeURIComponent(params[k as keyof typeof params])}`).join('&');
    expect(c.headers.signature).toBe(createHmac('sha256', q.credentials.secret).update(canonical).digest('base64'));
  });
  it('preserves actual Unicode market identity and signs its UTF-8 encoded query without a display-name guess', async () => {
    const q = request(); q.symbol = '哈基米/USDT';
    const native = market({ symbol: '哈基米_USDT', baseCurrencyName: '哈基米', displayName: 'untrusted display', visibleStartTime: 1760331600000, tradableStartTime: 1760342400000,
      symbolTradeLimit: { symbol: '哈基米_USDT', priceScale: 5, quantityScale: 3, amountScale: 5, minQuantity: '0.001', minAmount: '1', maxQuantity: '0', maxAmount: '0', highestBid: '0', lowestAsk: '0' }, crossMargin: { supportCrossMargin: false, maxLeverage: 1 } });
    const h = setup({ markets: [native], rows: [row({ symbol: '哈基米_USDT' })] }), r = await readPoloniexSourceHistory(q, h.deps);
    expect(h.calls[0].url.pathname).toBe('/markets/%E5%93%88%E5%9F%BA%E7%B1%B3_USDT');
    expect(h.calls[1].url.searchParams.get('symbols')).toBe('哈基米_USDT'); expect(r.market.base).toBe('哈基米');
    const canonical = `GET\n/trades\nendTime=1790607599999&limit=100&signTimestamp=${NOW}&startTime=1788188400000&symbols=%E5%93%88%E5%9F%BA%E7%B1%B3_USDT`;
    expect(h.calls[1].headers.signature).toBe(createHmac('sha256', q.credentials.secret).update(canonical).digest('base64'));
  });
  it.each([{}, null, true, '[]', { data: [] }, { code: 200, data: [] }].map(value => [value]))('rejects a non-array private envelope %j', async value => {
    await expect(readPoloniexSourceHistory(request(), setup({ text: p => p ? JSON.stringify(value) : undefined }).deps)).rejects.toMatchObject({ code: 'invalid' });
  });
  it.each(['BUY', 'SELL', 'buy', 'UNKNOWN', null, undefined])('projects side only from exact native meanings: %j', async side => {
    const r = await readPoloniexSourceHistory(request(), setup({ rows: [row({ side })] }).deps);
    expect(r.records[0]).toMatchObject({ sideRaw: side ?? null, side: side === 'BUY' ? 'buy' : side === 'SELL' ? 'sell' : null });
  });
  it.each([undefined, null, '-1.23', '0', '+1e-3'])('preserves missing/null/signed economics without deriving or absolute values: %j', async value => {
    const r = await readPoloniexSourceHistory(request(), setup({ rows: [row({ quantity: value, amount: value, price: value, feeAmount: value, feeCurrency: null, createTime: null, orderId: undefined, pageId: null })] }).deps);
    expect(r.records[0]).toMatchObject({ amount: value ?? null, quoteAmount: value ?? null, price: value ?? null, fee: value ?? null, feeCurrency: null, orderId: null, pageId: null, sourceTimeRaw: null, timestamp: null });
    expect(r.recordsUnknownTime).toBe(1);
    if (value === undefined) expect(r.records[0].missingFields).toEqual(expect.arrayContaining(['quantity', 'amount', 'price', 'feeAmount', 'orderId']));
  });
  it.each([['quantity', ''], ['amount', 'broken'], ['price', true], ['feeAmount', {}], ['side', []], ['side', 123], ['type', 123], ['matchRole', 123], ['accountType', 123], ['feeCurrency', 123], ['clientOrderId', 123], ['matchRole', false], ['accountType', {}], ['feeCurrency', []], ['feeCurrency', ''], ['feeCurrency', 'BTC\u0000'], ['createTime', {}], ['createTime', []], ['createTime', 'not-time'], ['createTime', true], ['createTime', '-1'], ['createTime', '1790647200000.0'], ['createTime', '9007199254740993'], ['createTime', NOW + 1], ['orderId', {}], ['pageId', []], ['pageId', '0'], ['clientOrderId', false]])('rejects malformed supplied known %s=%j', async (field, value) => {
    await expect(readPoloniexSourceHistory(request(), setup({ rows: [row({ [String(field)]: value })] }).deps)).rejects.toMatchObject({ code: 'invalid' });
  });
  it('retains the full unfiltered native page and reports known outside times and unknown times separately', async () => {
    const { startTime, endTime } = poloniexSourceHistoryTimeRange(request(), NOW);
    const times = [startTime - 1, startTime, endTime, endTime + 1, null, undefined];
    const r = await readPoloniexSourceHistory(request(), setup({ rows: times.map((createTime, i) => row({ createTime, id: String(i + 1), pageId: String(i + 10) })) }).deps);
    expect(r.records).toHaveLength(6); expect(r.recordsReceived).toBe(6); expect(r.recordsOutsideRange).toBe(2); expect(r.recordsUnknownTime).toBe(2);
    expect(r.records.map(x => x.timestamp)).toEqual(times.map(x => x ?? null));
  });
  it('preserves exact numeric IDs, decimal tokens and nested market/record pointers in JSON and CSV', async () => {
    const id = '9'.repeat(256), source = JSON.stringify(row({ id, orderId: id, pageId: id, extra: { 'a/b~c': ['1.234567890123456789e-8'] } })).replaceAll(`"${id}"`, id).replace('"30000.000000000000001"', '30000.000000000000001').replace('"1.234567890123456789e-8"', '1.234567890123456789e-8');
    const r = await readPoloniexSourceHistory(request(), setup({ text: p => p ? `[${source}]` : undefined }).deps), record = r.records[0];
    expect(record.tradeId).toBe(id); expect(record.orderId).toBe(id); expect(record.pageId).toBe(id); expect(record.price).toBe('30000.000000000000001');
    expect(record.jsonNumberPaths).toEqual(expect.arrayContaining(['/id', '/orderId', '/pageId', '/createTime', '/price', '/extra/a~1b~0c/0']));
    expect(r.market.jsonNumberPaths).toEqual(expect.arrayContaining(['/visibleStartTime', '/symbolTradeLimit/priceScale', '/crossMargin/maxLeverage']));
    expect(JSON.parse(poloniexSourceHistoryJson(r))).toEqual(r);
    const csv = Papa.parse<string[]>(poloniexSourceHistoryCsv(r)).data, header = csv.findIndex(x => x[0] === 'source_id');
    expect(csv[header + 1][16]).toBe(record.rawJson); expect(csv[header + 1][1]).toBe(`'${id}`);
  });
  it.each([0, 1, 99, 100])('preserves a complete native page of %i records without completion/cursor claims', async count => {
    const r = await readPoloniexSourceHistory(request(), setup({ rows: Array.from({ length: count }, (_, i) => row({ id: String(i + 1), pageId: String(i + 101) })) }).deps);
    expect(r.recordsReceived).toBe(count); expect(r.records).toHaveLength(count); expect(r.pageLimitReached).toBe(count === 100); expect(r.providerHasMore).toBeNull(); expect(r.coverage).toBe('incomplete');
  });
  it('rejects 101 native rows before filtering, truncation or row projection', async () => {
    await expect(readPoloniexSourceHistory(request(), setup({ rows: Array.from({ length: 101 }, (_, i) => row({ id: String(i + 1), pageId: String(i + 101), symbol: 'ETH_USDT' })) }).deps)).rejects.toMatchObject({ code: 'size' });
  });
  it.each([null, [], { symbol: 'BTC_USDT' }, row({ id: '' }), row({ id: '0' }), row({ id: '01' }), row({ id: '1e9' }), row({ symbol: 'ETH_USDT' }), row({ symbol: 'btc_usdt' })].map(value => [value]))('rejects malformed identity or wrong market: %j', async value => {
    await expect(readPoloniexSourceHistory(request(), setup({ rows: [value] }).deps)).rejects.toMatchObject({ code: 'invalid' });
  });
  it.each(['id', 'pageId'])('rejects duplicate native %s independently of economics', async field => {
    const second = row({ id: '2', pageId: '3', feeAmount: '99', [field]: row()[field as 'id' | 'pageId'] });
    await expect(readPoloniexSourceHistory(request(), setup({ rows: [row(), second] }).deps)).rejects.toMatchObject({ code: 'invalid' });
  });
  it.each(['id', 'feeAmount', 'side'])('rejects duplicate native JSON key %s', async key => {
    const text = `[${JSON.stringify(row()).slice(0, -1)},"${key}":"99"}]`;
    await expect(readPoloniexSourceHistory(request(), setup({ text: p => p ? text : undefined }).deps)).rejects.toMatchObject({ code: 'invalid' });
  });
  it.each([[], [market(), market()], [market(), market({ symbol: 'ETH_USDT' })], [market({ symbol: 'ETH_USDT' })], [null], [market({ baseCurrencyName: 'ETH' })], [market({ quoteCurrencyName: 'BTC' })], [market({ baseCurrencyName: null })]].map(markets => [markets]))('rejects absent/extra/mismatched public evidence: %j', async markets => {
    const h = setup({ markets }); await expect(readPoloniexSourceHistory(request(), h.deps)).rejects.toMatchObject({ code: 'invalid' }); expect(h.calls).toHaveLength(1);
  });
  it('rejects numeric-token public identity before private dispatch even when its text matches scope', async () => {
    const q = request(); q.symbol = '123/USDT';
    const h = setup({ markets: [market({ symbol: '123_USDT', baseCurrencyName: 123 })] });
    await expect(readPoloniexSourceHistory(q, h.deps)).rejects.toMatchObject({ code: 'invalid' }); expect(h.calls).toHaveLength(1);
  });
  it('does not classify SPOT/margin capability or a leveraged name as ordinary tax-ready crypto', async () => {
    const q = request(); q.symbol = 'XRPBULL/USDT';
    const r = await readPoloniexSourceHistory(q, setup({ markets: [market({ symbol: 'XRPBULL_USDT', baseCurrencyName: 'XRPBULL', state: 'PAUSE', product_type: 'leveraged' })], rows: [row({ symbol: 'XRPBULL_USDT', accountType: 'CROSS_MARGIN' })] }).deps);
    expect(JSON.parse(r.market.rawJson).product_type).toBe('leveraged'); expect(r.records[0].accountTypeRaw).toBe('CROSS_MARGIN'); expect(r.taxImport).toBe(false); expect(r.economicValidation).toBe('unverified');
  });
  it.each(['key', 'secret', 'signature', 'encoded-signature', 'percent-lower', 'percent-mixed', 'percent-partial', 'percent-all', 'percent-key', 'signature-key'])('rejects echoed sensitive %s, including the generated Base64 signature', async kind => {
    const h = setup({ text: (p, init) => {
      if (!p) return undefined; const signature = new Headers(init.headers).get('signature')!;
      const encoded = encodeURIComponent(signature);
      const percent = kind === 'percent-all' ? [...signature].map(char => '%' + char.charCodeAt(0).toString(16)).join('') : kind === 'percent-partial' ? '%' + signature.charCodeAt(0).toString(16) + signature.slice(1) : kind === 'percent-mixed' ? encoded.replace(/%[0-9A-F]{2}/g, (match, i: number) => i % 2 ? match.toLowerCase() : match) : encoded.replace(/%[0-9A-F]{2}/g, match => match.toLowerCase());
      const value = kind === 'key' ? request().credentials.apiKey : kind === 'secret' ? request().credentials.secret : kind === 'encoded-signature' ? encoded : kind.startsWith('percent-') ? percent : signature;
      return JSON.stringify([row(kind === 'signature-key' || kind === 'percent-key' ? { [value]: 1 } : { extra: { memo: value } })]);
    } });
    await expect(readPoloniexSourceHistory(request(), h.deps)).rejects.toMatchObject({ code: 'invalid' });
  });
  it.each(['key', 'api_key', 'secret', 'signature', 'authorization', 'refresh_token', '__proto__', 'constructor', 'prototype'])('rejects unsafe native key %s', async key => {
    const h = setup({ text: p => p ? `[${JSON.stringify(row()).slice(0, -1)},"${key}":"synthetic"}]` : undefined });
    await expect(readPoloniexSourceHistory(request(), h.deps)).rejects.toMatchObject({ code: 'invalid' });
  });
  it('validates owner, consent and exact request shape before HTTP', async () => {
    const h = setup();
    for (const q of [{ ...request(), ownerId: other }, { ...request(), readOnlyConfirmation: false }, { ...request(), from: '123' }, { ...request(), signatureMethod: 'RSA' }, { ...request(), startDate: '2026-02-30' }])
      await expect(readPoloniexSourceHistory(q, h.deps)).rejects.toMatchObject({ code: q.ownerId === other ? 'owner' : 'input' });
    expect(h.fetcher).not.toHaveBeenCalled();
  });
  it.each(['BTC/USDT/ETH', '../USDT', 'BTC_USDT', 'BTC/USDT?x', 'BTC/USDT\n', 'BTC/BTC', 'BTC/USDT%20'])('rejects unsafe scope %j', async symbol => {
    const h = setup(); await expect(readPoloniexSourceHistory({ ...request(), symbol }, h.deps)).rejects.toMatchObject({ code: 'input' }); expect(h.fetcher).not.toHaveBeenCalled();
  });
  it.each([{ startDate: '2026-08-28' }, { startDate: '2026-09-29', endDate: '2026-09-29' }, { startDate: '2026-09-29' }, { startDate: '2025-12-01', endDate: '2025-12-01' }, { startDate: '2026-02-30' }])('rejects invalid, future, archived or >31-day range %j before HTTP', async patch => {
    const h = setup(); await expect(readPoloniexSourceHistory({ ...request(), ...patch }, h.deps)).rejects.toMatchObject({ code: 'input' }); expect(h.fetcher).not.toHaveBeenCalled();
  });
  it('accepts 31 days across months and distinguishes history cutoff from interval limit', async () => {
    const q = { ...request(), startDate: '2026-08-29', endDate: '2026-09-28' }, h = setup(), r = await readPoloniexSourceHistory(q, h.deps);
    expect(r.scope.endTime - r.scope.startTime + 1).toBe(31 * DAY); expect(h.calls[1].url.searchParams.get('startTime')).toBe(String(Date.parse('2026-08-29T00:00:00+09:00')));
    const earlyDate = poloniexSourceHistoryEarliestStartDate(NOW); expect(() => poloniexSourceHistoryTimeRange({ startDate: earlyDate, endDate: earlyDate }, NOW)).not.toThrow();
    const priorDate = new Date(Date.parse(`${earlyDate}T00:00:00Z`) - DAY).toISOString().slice(0, 10);
    expect(() => poloniexSourceHistoryTimeRange({ startDate: priorDate, endDate: priorDate }, NOW)).toThrow();
  });
  it('aligns the earliest full KST day at exact midnight and rolls forward one millisecond later', () => {
    const start = Date.parse('2026-04-02T00:00:00+09:00'), midnight = start + 180 * DAY;
    expect(poloniexSourceHistoryEarliestStartDate(midnight)).toBe('2026-04-02'); expect(poloniexSourceHistoryEarliestStartDate(midnight + 1)).toBe('2026-04-03');
    expect(() => poloniexSourceHistoryTimeRange({ startDate: '2026-04-02', endDate: '2026-04-02' }, midnight)).not.toThrow();
    expect(() => poloniexSourceHistoryTimeRange({ startDate: '2026-04-02', endDate: '2026-04-02' }, midnight + 1)).toThrow();
    expect(() => poloniexSourceHistoryEarliestStartDate(NaN)).toThrow();
  });
  it('rechecks the rolling 180-day bound after public response and before private dispatch', async () => {
    const start = Date.parse('2026-04-02T00:00:00+09:00'), midnight = start + 180 * DAY;
    const q = { ...request(), startDate: '2026-04-02', endDate: '2026-04-02' }, h = setup();
    h.deps.now = () => h.calls.length ? midnight + 1 : midnight;
    await expect(readPoloniexSourceHistory(q, h.deps)).rejects.toMatchObject({ code: 'input' }); expect(h.calls).toHaveLength(1);
  });
  it('fails closed on both budgets and uses the shared provider limiter without a seam', async () => {
    for (const failAt of [0, 1]) { const h = setup(); let i = 0; h.deps.requestBudget = async () => ({ ok: i++ !== failAt }); await expect(readPoloniexSourceHistory(request(), h.deps)).rejects.toMatchObject({ code: 'rate' }); expect(h.calls).toHaveLength(failAt); }
    const h = setup(); delete h.deps.requestBudget;
    const limiter = {} as ReturnType<typeof rates.getExchangeRequestRateLimit>; vi.spyOn(rates, 'getExchangeRequestRateLimit').mockReturnValue(limiter);
    const limit = vi.spyOn(rates, 'checkRateLimit').mockResolvedValue({ ok: true, remaining: 1, reset: 0, limit: 1 });
    await readPoloniexSourceHistory(request(), h.deps); expect(limit.mock.calls).toEqual([['exchange:poloniex', limiter], ['exchange:poloniex', limiter]]);
  });
  it.each([[401, 'credentials'], [403, 'credentials'], [429, 'rate'], [500, 'unavailable'], [302, 'unavailable']])('sanitizes HTTP %i as %s', async (status, code) => {
    const h = setup({ response: (_url, _init, body) => new Response(new Uint8Array(body), { status: Number(status) }) });
    await expect(readPoloniexSourceHistory(request(), h.deps)).rejects.toMatchObject({ code });
  });
  it('rejects redirected/differently attributed responses and bounds response bytes with strict UTF-8', async () => {
    for (const patch of [{ redirected: true }, { url: 'https://other.test/markets/BTC_USDT' }]) {
      const h = setup({ response: (_url, _init, body) => { const r = new Response(new Uint8Array(body)); for (const [k, v] of Object.entries(patch)) Object.defineProperty(r, k, { value: v }); return r; } });
      await expect(readPoloniexSourceHistory(request(), h.deps)).rejects.toMatchObject({ code: 'unavailable' });
    }
    for (const variant of ['declared', 'streamed', 'utf8']) {
      const h = setup({ response: () => variant === 'declared' ? new Response('[]', { headers: { 'content-length': String(POLONIEX_SOURCE_LIMITS.maxResponseBytes + 1) } }) : new Response(variant === 'streamed' ? new Uint8Array(POLONIEX_SOURCE_LIMITS.maxResponseBytes + 1) : new Uint8Array([0xff])) });
      await expect(readPoloniexSourceHistory(request(), h.deps)).rejects.toMatchObject({ code: variant === 'utf8' ? 'invalid' : 'size' });
    }
  });
  it('bounds raw nodes, depths, individual records and aggregate results without partial export', async () => {
    for (const extra of ['x'.repeat(16385), Array.from({ length: 4100 }, () => 'x'), Array.from({ length: 2049 }, (_, i) => i)]) {
      await expect(readPoloniexSourceHistory(request(), setup({ rows: [row({ extra })] }).deps)).rejects.toMatchObject({ code: 'size' });
    }
    const big = { a: 'x'.repeat(16000), b: 'x'.repeat(16000), c: 'x'.repeat(16000), d: 'x'.repeat(16000), e: 'x'.repeat(16000) };
    await expect(readPoloniexSourceHistory(request(), setup({ rows: [row({ big })] }).deps)).rejects.toMatchObject({ code: 'size' });
    await expect(readPoloniexSourceHistory(request(), setup({ rows: Array.from({ length: 100 }, (_, i) => row({ id: String(i + 1), pageId: String(i + 101), extra: ['x'.repeat(12000), 'x'.repeat(12000)] })) }).deps)).rejects.toMatchObject({ code: 'size' });
    let nested: unknown = 'leaf'; for (let i = 0; i < 18; i++) nested = { nested };
    await expect(readPoloniexSourceHistory(request(), setup({ rows: [row({ nested })] }).deps)).rejects.toMatchObject({ code: 'invalid' });
  });
  it('cancels before dispatch and cancels an active response body', async () => {
    const early = new AbortController(); early.abort(); const h = setup(); h.deps.signal = early.signal;
    await expect(readPoloniexSourceHistory(request(), h.deps)).rejects.toMatchObject({ code: 'aborted' }); expect(h.fetcher).not.toHaveBeenCalled();
    const active = new AbortController(), cancel = vi.fn();
    const s = setup({ response: () => new Response(new ReadableStream({ start(c) { c.enqueue(new Uint8Array([91])); queueMicrotask(() => active.abort()); }, cancel })) }); s.deps.signal = active.signal;
    await expect(readPoloniexSourceHistory(request(), s.deps)).rejects.toMatchObject({ code: 'aborted' }); expect(cancel).toHaveBeenCalled();
  });
  it('times out late responses, cancels their body and erases retained signed headers', async () => {
    vi.useFakeTimers(); let resolve!: (r: Response) => void;
    const h = setup({ response: (url, _init, body) => url.pathname === paths.market ? new Response(new Uint8Array(body)) : new Promise<Response>(done => { resolve = done; }) });
    const pending = readPoloniexSourceHistory(request(), h.deps), check = expect(pending).rejects.toMatchObject({ code: 'timeout' });
    await vi.advanceTimersByTimeAsync(30_000); await check;
    expect(h.calls[1].init.headers).toEqual({}); expect(h.calls[1].init.body).toBeUndefined();
    const cancel = vi.fn(); resolve(new Response(new ReadableStream({ cancel }))); await Promise.resolve(); await Promise.resolve(); expect(cancel).toHaveBeenCalled(); expect(vi.getTimerCount()).toBe(0);
  });
  it('sanitizes transport exceptions and clock changes before signing', async () => {
    const h = setup(); h.deps.fetch = async () => { throw Error('signed URL invented-secret'); };
    const e = await readPoloniexSourceHistory(request(), h.deps).catch(e => e); expect(e.code).toBe('unavailable'); expect(e.message).not.toMatch(/invented-secret|signed URL/); expect(e.cause).toBeUndefined();
    const c = setup(); let n = 0; c.deps.now = () => n++ === 0 ? NOW : NOW - 1;
    await expect(readPoloniexSourceHistory(request(), c.deps)).rejects.toMatchObject({ code: 'timeout' }); expect(c.fetcher).not.toHaveBeenCalled();
  });
  it.each(['symbol', 'range', 'pair', 'asset', 'price', 'side', 'time', 'unit', 'pointer', 'number-pointer', 'missing', 'duplicate', 'outside', 'unknown', 'pageId'])('blocks %s export/projection tampering', async kind => {
    const r = await readPoloniexSourceHistory(request(), setup().deps);
    if (kind === 'symbol') r.scope.symbol = 'ETH/USDT';
    if (kind === 'range') r.scope.endTime--;
    if (kind === 'pair') r.market.symbol = 'ETH_USDT';
    if (kind === 'asset') r.market.base = 'ETH';
    if (kind === 'price') r.records[0].price = '1';
    if (kind === 'side') r.records[0].side = 'sell';
    if (kind === 'time') r.records[0].timestamp = NOW;
    if (kind === 'unit') r.records[0].feeCurrency = 'USDT';
    if (kind === 'pointer') r.records[0].sourcePointer = '/99';
    if (kind === 'number-pointer') r.records[0].jsonNumberPaths.push('/symbol');
    if (kind === 'missing') r.records[0].missingFields.push('price');
    if (kind === 'duplicate') { r.records.push(structuredClone(r.records[0])); r.recordsReceived = 2; }
    if (kind === 'outside') r.recordsOutsideRange = 1;
    if (kind === 'unknown') r.recordsUnknownTime = 1;
    if (kind === 'pageId') r.records[0].pageId = r.records[0].tradeId;
    expect(poloniexSourceHistoryResultSchema.safeParse(r).success).toBe(false); expect(() => poloniexSourceHistoryJson(r)).toThrow(); expect(() => poloniexSourceHistoryCsv(r)).toThrow();
  });
  it('binds source matching to owner/scope and blocks credential-bearing scope without HTTP', async () => {
    const r = await readPoloniexSourceHistory(request(), setup().deps); r.ownerId = other;
    expect(poloniexSourceHistoryMatchesRequest(r, request())).toBe(false);
    const q = request(); q.credentials.apiKey = q.ownerId; expect(poloniexSourceHistoryRequestSchema.safeParse(q).success).toBe(false);
    const h = setup(); await expect(readPoloniexSourceHistory(q, h.deps)).rejects.toMatchObject({ code: 'input' }); expect(h.fetcher).not.toHaveBeenCalled();
  });
});
