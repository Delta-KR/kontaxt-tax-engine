import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  zebpaySourceHistoryRequestSchema, zebpaySourceHistoryResultSchema, zebpaySourceHistoryTimeRange,
  zebpaySourceHistoryMatchesRequest, zebpaySourceHistoryJson, zebpaySourceHistoryCsv,
  type ZebpaySourceHistoryRequest,
} from './zebpay-source-history';
import { readZebpaySourceHistory as read, type ZebpaySourceHistoryDependencies } from './zebpay-source-history.server';
import { fetchSourceHttps, HttpsSourceTransportError } from './https-source-transport.server';
import { checkRateLimit } from '@/lib/rate-limit';
vi.mock('./https-source-transport.server', async original => ({ ...await original<typeof import('./https-source-transport.server')>(), fetchSourceHttps: vi.fn() }));
vi.mock('@/lib/rate-limit', () => ({ checkRateLimit: vi.fn(async () => ({ ok: true })), getExchangeRequestRateLimit: vi.fn(() => 'test-rate-limit') }));
const OWNER = '11111111-1111-4111-8111-111111111111', OTHER = '22222222-2222-4222-8222-222222222222', NOW = 1789430400000;
const request = (): ZebpaySourceHistoryRequest => ({ ownerId: OWNER, exchangeSlug: 'zebpay', symbol: 'BTC-INR', startDate: '2026-09-01', endDate: '2026-09-09', orderStatus: 'FILLED', credentials: { apiKey: 'zebpay-fixture-api-key', secret: 'zebpay-fixture-api-secret' }, readOnlyConfirmation: true });
// Synthetic response syntax follows pinned official REST docs. Deliberately use
// unsafe integers, trailing zeros and separate source fee/tax/TDS fields.
const ORDER = '{"orderId":9007199254740993123,"clientOrderId":"demo-order","symbol":"BTC-INR","side":"BUY","type":"LIMIT","amount":1.000000000000000001,"price":"533340.000000001","timeInForce":"GTC","filled":"0.00000001","remaining":"0.00000002","status":"FILLED","quoteOrderAmount":"0","feeCurrency":"INR","fees":"1.10","tax":"0.20","tds":"0.30","avgExecutedPrice":"533340","timestamp":1788901234000}';
const FILL = '{"amount":0.000000000000000001,"price":"9007199254740993.123456789","cost":1.000000000000000000,"fees":"0.01","intradayFees":"0.02","tax":"0.03","tds":"0.04","totalFees":"0.08","feeCurrency":"INR","createdAt":1788901234567,"isMaker":true}';
const alterOrder = (patch: Record<string, unknown>) => JSON.stringify({ ...JSON.parse(ORDER), orderId: '9007199254740993123', ...patch });
const alterFill = (patch: Record<string, unknown>) => JSON.stringify({ ...JSON.parse(FILL), ...patch });
const list = (rows = [ORDER], page = '"currentPage":1,"pageSize":20,"totalNum":1,"totalPage":1') => `{"statusCode":200,"statusDescription":"Success","data":{${page}${page ? ',' : ''}"items":[${rows.join(',')}]}}`;
const detail = (order = ORDER, fills: string[] | null | 'missing' = [FILL]) => `{"statusCode":200,"data":{${order.slice(1, -1)}${fills === 'missing' ? '' : `,"fills":${fills === null ? 'null' : `[${fills.join(',')}]`}`}}}`;
function harness(responses: (string | Response | Error)[] = [list(), detail()]) {
  const calls: { url: string; headers: Headers; init: RequestInit }[] = [], live: RequestInit[] = [];
  const fetchMock = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(url), headers: new Headers(init?.headers), init: { ...init } }); live.push(init!);
    const response = responses[calls.length - 1]; if (response instanceof Error) throw response;
    if (response === undefined) throw new Error('unexpected request');
    return typeof response === 'string' ? new Response(response) : response;
  });
  const budget = vi.fn(async () => ({ ok: true }));
  const deps: ZebpaySourceHistoryDependencies = { authenticatedOwnerId: OWNER, fetch: fetchMock as typeof fetch, requestBudget: budget, now: () => NOW };
  return { calls, live, fetchMock, budget, deps };
}
const code = (promise: Promise<unknown>, expected: string) => expect(promise).rejects.toMatchObject({ name: 'ZebpaySourceHistoryReadError', code: expected });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); vi.mocked(fetchSourceHttps).mockReset(); vi.mocked(checkRateLimit).mockClear(); });

describe('ZebPay canonical private REST contract', () => {
  it('signs the exact one-time query and sends production GET endpoints only', async () => {
    const h = harness(), input = request(), result = await read(input, h.deps);
    expect(h.calls).toHaveLength(2);
    expect(h.calls[0].url).toBe('https://sapi.zebpay.com/api/v2/ex/orders?symbol=BTC-INR&status=FILLED&currentPage=1&pageSize=20&startTime=1788188400000&endTime=1788965999999&timestamp=1789430400000');
    expect(h.calls[0].headers.get('x-auth-apikey')).toBe(input.credentials.apiKey);
    // Independently computed Python hmac.sha256 fixture.
    expect(h.calls[0].headers.get('x-auth-signature')).toBe('a646d0af6c76773dae2d43ac36737abe0844ba3f35a7ac7319802ac558f1125f');
    expect(h.calls[1].url).toBe('https://sapi.zebpay.com/api/v2/ex/order/fills?orderId=9007199254740993123&timestamp=1789430400000');
    expect(h.calls.every(c => c.init.method === 'GET' && c.init.redirect === 'error' && c.init.cache === 'no-store' && !c.init.body)).toBe(true);
    expect(h.budget).toHaveBeenCalledTimes(2); expect(h.budget).toHaveBeenNthCalledWith(1, 'zebpay');
    expect(h.live.every(init => init.signal?.aborted && Object.keys(init.headers ?? {}).length === 0)).toBe(true);
    expect(input.credentials.secret).toBe('zebpay-fixture-api-secret');
    expect(result.requestsMade).toBe(2);
  });
  it('never routes production private calls through patched global fetch', async () => {
    const spy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('must not run'));
    vi.mocked(fetchSourceHttps).mockResolvedValueOnce(new Response(list())).mockResolvedValueOnce(new Response(detail()));
    const h = harness(); delete h.deps.fetch;
    expect((await read(request(), h.deps)).records).toHaveLength(1);
    expect(fetchSourceHttps).toHaveBeenCalledTimes(2); expect(spy).not.toHaveBeenCalled();
  });
  it('uses provider budgets by default before each call', async () => {
    const h = harness(); delete h.deps.requestBudget;
    await read(request(), h.deps);
    expect(checkRateLimit).toHaveBeenCalledTimes(2); expect(checkRateLimit).toHaveBeenCalledWith('exchange:zebpay', 'test-rate-limit');
  });
  it('retains source numeric lexemes, not inferred costs, timestamps or fee sums', async () => {
    const r = await read(request(), harness().deps), row = r.records[0], fill = row.fills![0];
    expect(row).toMatchObject({ sourceUnit: 'order', orderId: '9007199254740993123', orderAmount: '1.000000000000000001', orderPrice: '533340.000000001', filledAmount: '0.00000001', remainingAmount: '0.00000002', fees: '1.10', tax: '0.20', tds: '0.30', sourceTimeRaw: '1788901234000', timestamp: null });
    expect(row.jsonNumberPaths).toEqual(['/orderId', '/amount', '/timestamp']);
    expect(fill).toMatchObject({ sourceUnit: 'execution', amount: '0.000000000000000001', price: '9007199254740993.123456789', cost: '1.000000000000000000', fees: '0.01', intradayFees: '0.02', tax: '0.03', tds: '0.04', totalFees: '0.08', sourceTimeRaw: '1788901234567', timestamp: null, isMaker: true, exchangeFillId: null });
    expect(fill.jsonNumberPaths).toEqual(['/amount', '/cost', '/createdAt']);
    expect(r.coverage).toMatchObject({ complete: false, detailsRequested: 1, detailsRead: 1, detailsUnknown: 0, fillsReceived: 1, fillsReturned: 1, fillsTruncated: false });
    expect(r).toMatchObject({ economicValidation: 'unverified', connectorValidation: 'synthetic-only', taxImport: false });
    expect(r.providerBytes).toBe(Buffer.byteLength(list()) + Buffer.byteLength(detail()));
  });
  it('keeps detail order snapshot separate when fees or status changed', async () => {
    const r = await read(request(), harness([list(), detail(alterOrder({ fees: '2.25', tax: '0.22', status: 'COMPLETED' }))]).deps);
    expect(r.records[0].fees).toBe('1.10'); expect(r.records[0].detail).toMatchObject({ fees: '2.25', tax: '0.22', statusRaw: 'COMPLETED' });
  });
  it.each(['missing', null, []] as const)('does not conflate absent/null fill arrays with confirmed empty: %s', async fills => {
    const r = await read(request(), harness([list(), detail(ORDER, fills as string[] | null | 'missing')]).deps);
    expect(r.records[0].fills).toEqual(Array.isArray(fills) ? [] : null);
    expect(r.coverage.detailsUnknown).toBe(Array.isArray(fills) ? 0 : 1);
    expect(r.records[0].detailStatus).toBe('read');
  });
  it('keeps absent economics and explicit null as null with missing-field provenance', async () => {
    const minimal = '{"orderId":"1","symbol":"BTC-INR","side":"SELL","price":null}';
    const r = await read(request(), harness([list([minimal]), detail(minimal, ['{"cost":null}'])]).deps);
    expect(r.records[0]).toMatchObject({ orderAmount: null, orderPrice: null, fees: null, sourceTimeRaw: null, side: 'sell' });
    expect(r.records[0].missingFields).toContain('amount'); expect(r.records[0].missingFields).not.toContain('price');
    expect(r.records[0].fills![0]).toMatchObject({ amount: null, cost: null, fees: null, totalFees: null, isMaker: null, timestamp: null });
  });
  it('omits unknown response fields, including provider diagnostics', async () => {
    const r = await read(request(), harness([list([alterOrder({ diagnostic: { apiKey: 'something' } })]), detail(ORDER)]).deps);
    expect(r.records[0].omittedFieldCount).toBe(1); expect(zebpaySourceHistoryJson(r)).not.toContain('diagnostic');
  });
  it('binds document-scoped fill identity to owner, key, response and pointer', async () => {
    const a = await read(request(), harness().deps), b = await read({ ...request(), ownerId: OTHER }, { ...harness().deps, authenticatedOwnerId: OTHER });
    const c = await read({ ...request(), credentials: { ...request().credentials, apiKey: 'different-api-key' } }, harness().deps);
    const d = await read(request(), harness([list(), detail(ORDER, [FILL, FILL])]).deps);
    expect(new Set([a,b,c,d].map(r => r.records[0].fills![0].sourceId)).size).toBe(4);
    expect(d.records[0].fills![0].sourceId).not.toBe(d.records[0].fills![1].sourceId);
    expect(a.records[0].fills![0].identityBasis).toBe('response-document-and-pointer-not-persistent-deduplication');
  });
  it('preserves unknown or old source timestamps without claiming period membership', async () => {
    const r = await read(request(), harness([list([alterOrder({ timestamp: '2010-01-01' })]), detail(alterOrder({ timestamp: null }), [alterFill({ createdAt: 'not-a-known-time-unit' })])]).deps);
    expect(r.records[0].sourceTimeRaw).toBe('2010-01-01'); expect(r.records[0].fills![0].timestamp).toBeNull();
    expect(r.coverage.timeFilter).toBe('provider-query-only-event-time-unverified');
  });
});

describe('ZebPay pagination, detail retention and scope failures', () => {
  it('limits to one order page, five details and 100 fills per detail', async () => {
    const orders = Array.from({ length: 20 }, (_, i) => alterOrder({ orderId: String(i + 1) }));
    const h = harness([list(orders, '"currentPage":1,"pageSize":20,"totalNum":41,"totalPage":3'), ...orders.slice(0,5).map(o => detail(o, Array.from({ length: 101 }, () => FILL)))]);
    const r = await read(request(), h.deps);
    expect(h.calls).toHaveLength(6); expect(r.records).toHaveLength(20);
    expect(r.coverage).toMatchObject({ ordersReceived: 20, pageLimitReached: true, providerHasMore: true, detailsRequested: 5, detailsRead: 5, detailsNotRequested: 15, fillsReceived: 505, fillsReturned: 500, fillsTruncated: true, complete: false });
    expect(r.records[5]).toMatchObject({ detailStatus: 'not-requested', detail: null, fills: null });
  });
  it('reserves aggregate response capacity and retains earlier details on exhaustion', async () => {
    const orders = Array.from({ length: 5 }, (_, i) => alterOrder({ orderId: String(i + 1) }));
    const largeDetails = orders.map(o => detail(o).replace('"statusCode":200', '"ignoredPadding":"' + 'x'.repeat(899_000) + '","statusCode":200'));
    const h = harness([list(orders, '"totalNum":5'), ...largeDetails]);
    const r = await read(request(), h.deps);
    expect(h.calls).toHaveLength(5);
    expect(r.records).toHaveLength(5);
    expect(r.coverage).toMatchObject({ detailsRequested: 4, detailsRead: 4, detailsUnknown: 0, detailsNotRequested: 1, stoppedReason: 'size', fillsReturned: 4 });
    expect(r.providerBytes).toBeLessThanOrEqual(4_000_000);
    expect(r.records[4]).toMatchObject({ detailStatus: 'not-requested', detail: null, fills: null });
  });
  it.each([new Error('secret provider internal error'), new Response('sensitive', { status: 503 }), new Response('sensitive', { status: 429 }), new Response('sensitive', { status: 401 })])('preserves list and successful detail after a later unavailable detail', async failure => {
    const second = alterOrder({ orderId: '2' }), third = alterOrder({ orderId: '3' });
    const h = harness([list([ORDER, second, third], '"totalNum":3'), detail(), failure]);
    const r = await read(request(), h.deps);
    expect(r.records).toHaveLength(3); expect(h.calls).toHaveLength(3);
    expect(r.records[0].fills).toHaveLength(1); expect(r.records[1]).toMatchObject({ detailStatus: 'unavailable', fills: null }); expect(r.records[2].detailStatus).toBe('not-requested');
    expect(r.coverage).toMatchObject({ detailsRequested: 2, detailsRead: 1, detailsUnknown: 1, detailsNotRequested: 1 });
    expect(zebpaySourceHistoryJson(r)).not.toContain('sensitive'); expect(zebpaySourceHistoryJson(r)).not.toContain('secret provider');
  });
  it.each([{ orderId: '9' }, { symbol: 'ETH-INR' }, { side: 'SELL' }, { side: null }])('rejects all records on detail scope mismatch %j', async patch => {
    const h = harness([list(), detail(alterOrder(patch))]); await code(read(request(), h.deps), 'invalid');
  });
  it.each([{ symbol: 'ETH-INR' }, { orderId: null }, { amount: true }, { fees: 'n/a' }, { timestamp: {} }])('validates whole order page before any detail calls %j', async patch => {
    const h = harness([list([alterOrder(patch)])]); await code(read(request(), h.deps), 'invalid'); expect(h.calls).toHaveLength(1);
  });
  it('rejects duplicate order IDs before detail expansion', async () => {
    const h = harness([list([ORDER, ORDER], '"totalNum":2')]); await code(read(request(), h.deps), 'invalid'); expect(h.calls).toHaveLength(1);
  });
  it('rejects oversized order page rather than silently hiding records', async () => {
    const h = harness([list(Array.from({ length: 21 }, (_, i) => alterOrder({ orderId: String(i) })), '"totalNum":21')]); await code(read(request(), h.deps), 'size'); expect(h.calls).toHaveLength(1);
  });
  it.each(['"currentPage":2', '"pageSize":100', '"totalNum":0', '"totalPage":0', '"totalNum":-1', '"totalPage":"nan"'])('rejects inconsistent page metadata %s', async page => {
    const h = harness([list([ORDER], page)]); await code(read(request(), h.deps), 'invalid'); expect(h.calls).toHaveLength(1);
  });
  it.each(['{}', '{"statusCode":500,"data":{"items":[]}}', '{"statusCode":200,"data":[]}', '{"statusCode":200,"data":{"items":{}}}', 'not json'])('rejects malformed/error list envelope %s', async body => {
    await code(read(request(), harness([body]).deps), 'invalid');
  });
  it('preserves unknown pagination metadata without claiming all-history completion', async () => {
    const r = await read(request(), harness([list([], '')]).deps);
    expect(r.coverage).toMatchObject({ ordersReceived: 0, providerHasMore: null, reportedTotal: null, reportedPages: null, complete: false }); expect(r.requestsMade).toBe(1);
  });
  it.each([{ amount: true }, { totalFees: 'unknown' }, { isMaker: 'true' }, { createdAt: {} }])('rejects malformed retained fill source %j', async patch => {
    await code(read(request(), harness([list(), detail(ORDER, [alterFill(patch)])]).deps), 'invalid');
  });
});

describe('ZebPay credentials, budgets, cancellation and exports', () => {
  it.each([{ symbol: 'BTC/INR' }, { symbol: 'BTC-BTC' }, { symbol: 'BTC-INR&x=y' }, { exchangeSlug: 'other' }, { orderStatus: 'ALL' }, { orderStatus: 'OPEN' }, { ownerId: 'bad' }, { startDate: '2026-08-01' }, { startDate: '2026-09-10' }, { endDate: '2026-09-15' }, { startDate: '2026-02-30' }, { url: 'https://example.com' }, { currentPage: 2 }, { readOnlyConfirmation: false }, { credentials: { apiKey: 'test-key', secret: 'test-secret', jwt: 'forbidden' } }])('rejects unsupported request before any call %j', async patch => {
    const h = harness(); await code(read({ ...request(), ...patch }, h.deps), 'input'); expect(h.fetchMock).not.toHaveBeenCalled(); expect(h.budget).not.toHaveBeenCalled();
  });
  it.each([OTHER, '', undefined])('requires authenticated owner %s', async owner => {
    const h = harness(); await code(read(request(), { ...h.deps, authenticatedOwnerId: owner } as ZebpaySourceHistoryDependencies), 'owner'); expect(h.calls).toHaveLength(0);
  });
  it('checks 31 completed Korean days inclusively', () => {
    expect(zebpaySourceHistoryTimeRange({ ...request(), startDate: '2026-08-10' }, NOW)).not.toBeNull();
    expect(zebpaySourceHistoryTimeRange({ ...request(), startDate: '2026-08-09' }, NOW)).toBeNull();
    expect(zebpaySourceHistoryRequestSchema.safeParse(request()).success).toBe(true);
  });
  it('never contacts provider when first budget is denied', async () => {
    const h = harness(); h.budget.mockResolvedValue({ ok: false }); await code(read(request(), h.deps), 'rate'); expect(h.calls).toHaveLength(0);
  });
  it('retains the page when the detail budget is denied', async () => {
    const h = harness(); h.budget.mockResolvedValueOnce({ ok: true }).mockResolvedValueOnce({ ok: false });
    const r = await read(request(), h.deps); expect(h.calls).toHaveLength(1); expect(r.coverage).toMatchObject({ detailsRequested: 0, detailsRead: 0, detailsUnknown: 0, detailsNotRequested: 1, stoppedReason: 'rate' });
  });
  it('rejects pre-aborted and in-flight explicitly aborted requests', async () => {
    const pre = new AbortController(); pre.abort(); const h = harness(); await code(read(request(), { ...h.deps, signal: pre.signal }), 'aborted'); expect(h.calls).toHaveLength(0);
    const controller = new AbortController(), h2 = harness(); h2.deps.fetch = async () => { controller.abort(); return new Response(list()); };
    await code(read(request(), { ...h2.deps, signal: controller.signal }), 'aborted');
  });
  it('bounds an injected fetch that ignores cancellation and scrubs captured headers', async () => {
    vi.useFakeTimers(); const h = harness(); let init: RequestInit | undefined;
    h.deps.fetch = (_u, i) => { init = i; return new Promise(() => {}); };
    const pending = read(request(), h.deps); const assertion = code(pending, 'timeout');
    await vi.advanceTimersByTimeAsync(8_001); await assertion;
    expect(init?.headers).toEqual({}); expect(init?.signal?.aborted).toBe(true);
  });
  it('bounds stalled response streams', async () => {
    vi.useFakeTimers(); const cancel = vi.fn(); const h = harness([new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('{')); }, cancel }))]);
    const assertion = code(read(request(), h.deps), 'timeout'); await vi.advanceTimersByTimeAsync(8_001); await assertion; expect(cancel).toHaveBeenCalled();
  });
  it('cancels a returned body when the elapsed clock expires at fetch completion', async () => {
    const h = harness(), cancel = vi.fn(); let clock = NOW;
    h.deps.now = () => clock;
    h.deps.fetch = async () => { clock += 30_000; return new Response(new ReadableStream({ cancel })); };
    await code(read(request(), h.deps), 'timeout');
    expect(cancel).toHaveBeenCalled();
  });
  it('retains earlier responses on total-deadline overshoot with an accurate snapshot timestamp', async () => {
    const orders = Array.from({ length: 5 }, (_, i) => alterOrder({ orderId: String(i + 1) }));
    const h = harness(); let clock = NOW, calls = 0;
    h.deps.now = () => clock;
    h.deps.fetch = async url => {
      calls++; clock += 7_000;
      return new Response(calls === 1 ? list(orders, '"totalNum":5') : detail(alterOrder({ orderId: new URL(String(url)).searchParams.get('orderId') })));
    };
    const r = await read(request(), h.deps);
    expect(calls).toBe(5);
    expect(r.coverage).toMatchObject({ detailsRequested: 4, detailsRead: 3, detailsUnknown: 1, detailsNotRequested: 1, stoppedReason: 'timeout' });
    expect(r.timestampBasis).toBe('last-successful-source-response');
    expect(r.fetchedAt).toBe(new Date(NOW + 28_000).toISOString());
    expect(r.durationMs).toBe(28_000);
    expect(clock).toBe(NOW + 35_000);
  });
  it.each([401, 403, 429, 500, 302])('sanitizes first-response HTTP status %s', async status => {
    await code(read(request(), harness([new Response('api-key-secret', { status })]).deps), status === 401 || status === 403 ? 'credentials' : status === 429 ? 'rate' : 'unavailable');
  });
  it.each(['1000001', 'invalid', '-1'])('bounds declared body size %s', async length => {
    await code(read(request(), harness([new Response(list(), { headers: { 'content-length': length } })]).deps), 'size');
  });
  it('bounds streamed body size without trusting content-length', async () => {
    await code(read(request(), harness([new Response(' '.repeat(1_000_001))]).deps), 'size');
  });
  it('rejects redirects or response host changes without following them', async () => {
    const response = new Response(list()); Object.defineProperty(response, 'url', { value: 'https://foreign.example/account' });
    await code(read(request(), harness([response]).deps), 'unavailable');
  });
  it('classifies native transport limits without exposing causes', async () => {
    const h = harness(); h.deps.fetch = async () => { throw new HttpsSourceTransportError('size'); };
    await code(read(request(), h.deps), 'size');
  });
  it.each(['apiKey', 'secret'] as const)('rejects escaped credential echo in source fields %s', async field => {
    const input = request(); input.credentials[field] = 'test-"escaped\\secret';
    await code(read(input, harness([list([alterOrder({ clientOrderId: input.credentials[field] })])]).deps), 'invalid');
  });
  it('rejects signature echoes in selected fill source', async () => {
    const h = harness(); h.deps.fetch = async (url, init) => new Response(String(url).includes('/order/fills?') ? detail(ORDER, [alterFill({ createdAt: new Headers(init?.headers).get('x-auth-signature') })]) : list());
    await code(read(request(), h.deps), 'invalid');
  });
  it('exports both source units with precise numbers and formula neutralization', async () => {
    const r = await read(request(), harness([list([alterOrder({ clientOrderId: '=cmd' })]), detail()]).deps);
    const csv = zebpaySourceHistoryCsv(r), json = zebpaySourceHistoryJson(r);
    expect(csv.startsWith('\uFEFF')).toBe(true); expect(csv).toContain('"execution"'); expect(csv).toContain('"order"');
    expect(csv).toContain("'0.000000000000000001"); expect(csv).toContain("'9007199254740993123");
    expect(json).toContain('1.000000000000000000'); expect(json).not.toContain(request().credentials.apiKey);
  });
  it.each([{ symbol: 'ETH-INR' }, { startDate: '2026-09-02' }, { endDate: '2026-09-08' }, { orderStatus: 'CANCELLED' }, { ownerId: OTHER }])('rejects mismatched scope after a valid response %j', async patch => {
    const input = request(), r = await read(input, harness().deps);
    expect(zebpaySourceHistoryMatchesRequest(r, input)).toBe(true);
    expect(zebpaySourceHistoryMatchesRequest(r, { ...input, ...patch } as ZebpaySourceHistoryRequest)).toBe(false);
  });
  it('rejects tampered raw projection and fills count before export', async () => {
    const r = await read(request(), harness().deps);
    const a = structuredClone(r); a.records[0].orderAmount = '0'; expect(zebpaySourceHistoryResultSchema.safeParse(a).success).toBe(false);
    const b = structuredClone(r); b.coverage.fillsReturned = 0; expect(zebpaySourceHistoryResultSchema.safeParse(b).success).toBe(false);
    const c = structuredClone(r); c.records[0].fills![0].documentHash = '0'.repeat(64); expect(zebpaySourceHistoryResultSchema.safeParse(c).success).toBe(false);
    expect(() => zebpaySourceHistoryCsv(b)).toThrow();
  });
});
