import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CEXIO_SOURCE_LIMITS, cexioSourceHistoryRequestSchema, cexioSourceHistoryResultSchema,
  cexioSourceHistoryJson, cexioSourceHistoryCsv, type CexioSourceHistoryRequest,
} from './cexio-source-history';
import { readCexioSourceHistory as read, type CexioSourceHistoryDependencies } from './cexio-source-history.server';
import { fetchSourceHttps, HttpsSourceTransportError } from './https-source-transport.server';

vi.mock('./https-source-transport.server', async importOriginal => ({
  ...await importOriginal<typeof import('./https-source-transport.server')>(), fetchSourceHttps: vi.fn(),
}));
const OWNER = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const NOW = 1789060000000;
let sequence = 0;
const request = (): CexioSourceHistoryRequest => ({
  ownerId: OWNER, exchangeSlug: 'cex-io', symbol: 'BTC/USD',
  credentials: { apiKey: `cexio-test-api-key-${++sequence}`, secret: 'cexio-fixture-api-secret', userId: 'up105393824' },
  readOnlyConfirmation: true,
});
// Synthetic values follow the documented FullOrder layout. Number tokens must
// retain precision, trailing zeroes, exponent spelling and original JSON type.
const ROW = '{"id":9007199254740993123,"orderId":"9007199254740993123","type":"buy","status":"cd","symbol1":"BTC","symbol2":"USD","amount":1.000000000000000001,"price":"564","remains":"0.36219371","time":"2016-08-04T09:27:40.316Z","lastTxTime":1470302867527,"lastTx":9007199254740993124,"fa:USD":"0.00","ta:USD":"359.72","tfa:USD":1.128000000000000000,"a:BTC:cds":"0.63780629","a:USD:cds":"565.13","f:USD:cds":0E-18,"tradingFeeMaker":"0","tradingFeeTaker":"0.2"}';
const body = (rows = [ROW]) => `[${rows.join(',')}]`;
const change = (patch: Record<string, unknown>) => JSON.stringify({ ...JSON.parse(ROW), id: '42', orderId: '42', ...patch });
function harness(response: string | Response = body()) {
  const calls: { url: string; init: RequestInit; headers: Headers; body: Record<string, unknown> }[] = [];
  const live: RequestInit[] = [];
  const fetchMock = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(url), init: { ...init }, headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) });
    live.push(init!); return typeof response === 'string' ? new Response(response) : response;
  });
  const budget = vi.fn(async () => ({ ok: true }));
  const deps: CexioSourceHistoryDependencies = { authenticatedOwnerId: OWNER, fetch: fetchMock as typeof fetch, requestBudget: budget, now: () => NOW };
  return { calls, live, fetchMock, budget, deps };
}
const expectCode = async (promise: Promise<unknown>, code: string) => expect(promise).rejects.toMatchObject({ name: 'CexioSourceHistoryReadError', code });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); vi.mocked(fetchSourceHttps).mockReset(); });

describe('CEX.IO archived order contract', () => {
  it('signs exactly nonce + userId + key with uppercase HMAC and a fixed private POST', async () => {
    const input = request(); input.credentials.apiKey = 'cexio-fixture-api-key';
    const h = harness(); const result = await read(input, h.deps);
    expect(h.calls).toHaveLength(1); expect(h.budget).toHaveBeenCalledExactlyOnceWith('cex-io');
    expect(h.calls[0].url).toBe('https://cex.io/api/archived_orders/BTC/USD');
    expect(h.calls[0].init).toMatchObject({ method: 'POST', cache: 'no-store', redirect: 'error' });
    expect(h.calls[0].headers.get('Content-Type')).toBe('application/json');
    // Independent Python hmac digest; no timestamp/status/page fields added.
    expect(h.calls[0].body).toEqual({ key: input.credentials.apiKey, nonce: String(NOW), limit: 100,
      signature: 'E092A55C5296E3691C0C0D40C88D44045205881CDE46ECF70E71CAF459F9B3E6' });
    expect(result.scope).toEqual({ exchangeSlug: 'cex-io', symbol: 'BTC/USD', apiUserId: 'up105393824', limit: 100 });
    expect(h.live[0].body).toBeUndefined(); expect(h.live[0].headers).toEqual({}); expect(h.live[0].signal?.aborted).toBe(true);
    expect(input.credentials.secret).toBe('cexio-fixture-api-secret'); expect(input.credentials.userId).toBe('up105393824');
  });
  it('uses native HTTPS by default so credentials cannot traverse patched global fetch', async () => {
    const globalFetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('must not run'));
    vi.mocked(fetchSourceHttps).mockResolvedValue(new Response(body()));
    const h = harness(); delete h.deps.fetch;
    expect((await read(request(), h.deps)).records).toHaveLength(1);
    expect(fetchSourceHttps).toHaveBeenCalledOnce(); expect(globalFetch).not.toHaveBeenCalled();
    expect(vi.mocked(fetchSourceHttps).mock.calls[0][0]).toBe('https://cex.io/api/archived_orders/BTC/USD');
  });
  it('retains an injected transport without using native or global fetch', async () => {
    const globalFetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('must not run'));
    await read(request(), harness().deps);
    expect(fetchSourceHttps).not.toHaveBeenCalled(); expect(globalFetch).not.toHaveBeenCalled();
  });
  it('preserves number lexemes and timestamps without inventing executions or fee totals', async () => {
    const h = harness(), result = await read(request(), h.deps), record = result.records[0];
    expect(record).toMatchObject({ id: '9007199254740993123', orderId: '9007199254740993123', lastTransactionId: '9007199254740993124',
      orderAmount: '1.000000000000000001', orderPrice: '564', remainingAmount: '0.36219371',
      sourceTimeRaw: '2016-08-04T09:27:40.316Z', lastTxTimeRaw: '1470302867527', timeUnit: 'unverified', timestamp: null,
      makerFeeRatePercent: '0', takerFeeRatePercent: '0.2', fee: null, feeCurrency: null,
      sourceAmountUnits: 'unverified', executedAmount: null, executedCost: null, sourceUnit: 'order', side: 'buy' });
    expect(record.sourceFeeFields).toEqual([
      { field: 'fa:USD', currency: 'USD', amount: '0.00' },
      { field: 'tfa:USD', currency: 'USD', amount: '1.128000000000000000' },
      { field: 'f:USD:cds', currency: 'USD', amount: '0E-18' },
    ]);
    expect(JSON.parse(record.rawJson)).toMatchObject({ 'a:BTC:cds': '0.63780629', 'ta:USD': '359.72', 'f:USD:cds': '0E-18' });
    expect(record.jsonNumberPaths).toEqual(['/id', '/amount', '/lastTxTime', '/lastTx', '/tfa:USD', '/f:USD:cds']);
    expect(result.providerBytes).toBe(Buffer.byteLength(body()));
    expect(result).toMatchObject({ coverage: 'incomplete', archiveOnly: true, activeOrdersIncluded: false, sourceUnit: 'order',
      dateFilter: 'not-applied', providerHasMore: null, retention: null, taxImport: false, permissionVerification: 'not-verified',
      source: { nonceCoordination: 'single-process-only', responseSymbolScope: 'response-pair-validated' } });
  });
  it('keeps scaled symbol1Amount/symbol2Amount and mixed raw times without assigning units', async () => {
    const result = await read(request(), harness(body([change({ symbol1Amount: '19970000', symbol2Amount: '10000', time: 1506615736816, lastTxTime: '2017-09-28T17:42:16.816Z' })])).deps);
    expect(result.records[0]).toMatchObject({ symbol1Amount: '19970000', symbol2Amount: '10000', sourceAmountUnits: 'unverified', executedAmount: null, executedCost: null,
      sourceTimeRaw: '1506615736816', lastTxTimeRaw: '2017-09-28T17:42:16.816Z', timestamp: null });
  });
  it('preserves source null separately from missing fields and does not infer fees as zero', async () => {
    const result = await read(request(), harness(body(['{"orderId":"001","symbol1":"BTC","symbol2":"USD","price":null}'])).deps);
    const row = result.records[0]; expect(row).toMatchObject({ id: null, orderId: '001', orderPrice: null, orderAmount: null, side: null, fee: null, apiUserId: null, sourceFeeFields: [] });
    expect(row.missingFields).toContain('amount'); expect(row.missingFields).not.toContain('price');
  });
  it('preserves third-currency source fee fields, rebates and rate percentages separately', async () => {
    const result = await read(request(), harness(body([change({ 'fa:BTC': '-1.000000e-18', 'tfa:USD': null, tradingFeeMaker: '-0.010' })])).deps);
    expect(result.records[0].sourceFeeFields).toContainEqual({ field: 'fa:BTC', currency: 'BTC', amount: '-1.000000e-18' });
    expect(result.records[0].sourceFeeFields).toContainEqual({ field: 'tfa:USD', currency: 'USD', amount: null });
    expect(result.records[0]).toMatchObject({ makerFeeRatePercent: '-0.010', fee: null, feeCurrency: null });
  });
  it('binds the credential fingerprint to owner, userId and API key', async () => {
    const input = request(), a = await read(input, harness().deps);
    const b = await read({ ...input, ownerId: OTHER }, { ...harness().deps, authenticatedOwnerId: OTHER });
    const c = await read({ ...input, credentials: { ...input.credentials, userId: 'upAnother' } }, harness().deps);
    const d = await read(request(), harness().deps);
    expect(new Set([a,b,c,d].map(result => result.credentialFingerprint)).size).toBe(4);
    expect(new Set([a,b,c,d].map(result => result.records[0].sourceId)).size).toBe(4);
  });
  it('validates an explicit provider userId case-sensitively', async () => {
    expect((await read(request(), harness(body([change({ user: 'up105393824' })])).deps)).records[0].apiUserId).toBe('up105393824');
    await expectCode(read(request(), harness(body([change({ user: 'UP105393824' })])).deps), 'invalid');
  });
  it.each(['d','c','cd'])('keeps archive status %s without interpreting it as one fill', async status => {
    expect((await read(request(), harness(body([change({ status, type: 'sell' })])).deps)).records[0]).toMatchObject({ statusRaw: status, side: 'sell', sourceUnit: 'order' });
  });
  it('keeps unrecognized source side raw without economic classification', async () => {
    expect((await read(request(), harness(body([change({ type: 'other' })])).deps)).records[0]).toMatchObject({ sideRaw: 'other', side: null });
  });
  it('retains no hidden response fields, credentials or provider diagnostics', async () => {
    const input = request(), result = await read(input, harness(body([change({ trace: { secret: input.credentials.secret, apiKey: input.credentials.apiKey } })])).deps);
    expect(result.records[0].omittedFieldCount).toBe(1);
    const exported = cexioSourceHistoryJson(result); expect(exported).not.toContain('trace'); expect(exported).not.toContain(input.credentials.secret); expect(exported).not.toContain(input.credentials.apiKey);
  });
  it.each(['apiKey','secret'] as const)('rejects an escaped credential echo in selected fields: %s', async field => {
    const input = request(); input.credentials[field] = 'quoted-"credential\\123';
    await expectCode(read(input, harness(body([change({ time: input.credentials[field] })])).deps), 'invalid');
  });
  it('rejects a signature echo without leaking it in the resulting error', async () => {
    const input = request(), h = harness();
    h.deps.fetch = async (_url, init) => new Response(body([change({ time: JSON.parse(String(init?.body)).signature })]));
    await expectCode(read(input, h.deps), 'invalid');
  });
  it('does not claim either an empty or full 100-order page is all history', async () => {
    expect(await read(request(), harness('[]').deps)).toMatchObject({ records: [], recordsReceived: 0, pageLimitReached: false, coverage: 'incomplete', providerHasMore: null });
    const rows = Array.from({ length: 100 }, (_, i) => change({ id: String(i), orderId: String(i) }));
    expect(await read(request(), harness(body(rows)).deps)).toMatchObject({ recordsReceived: 100, pageLimitReached: true, coverage: 'incomplete', providerHasMore: null });
    await expectCode(read(request(), harness(body([...rows, change({ id: '100', orderId: '100' })])).deps), 'size');
  });
});

describe('CEX.IO strict boundary and nonce ordering', () => {
  it.each([
    { symbol: 'btcusd' }, { symbol: 'BTC/BTC' }, { symbol: 'BTC/USD/other' }, { symbol: 'BTC/US D' },
    { symbol: '../USD' }, { startDate: '2026-09-01' }, { status: 'd' }, { limit: 10 }, { url: 'https://other.test' }, { params: {} },
    { readOnlyConfirmation: false }, { exchangeSlug: 'other' }, { ownerId: 'invalid' },
    { credentials: { apiKey: 'valid-key', secret: 'valid-secret', userId: 'up\n1' } },
    { credentials: { apiKey: 'valid-key', secret: 'valid-secret', userId: 'up1', password: 'extra' } },
    { credentials: { apiKey: 'valid-key', secret: 'valid-secret', userId: 'valid-key' } },
  ])('rejects unsupported request shape %# before credentials or network', async patch => {
    const h = harness(); await expectCode(read({ ...request(), ...patch }, h.deps), 'input');
    expect(h.fetchMock).not.toHaveBeenCalled(); expect(h.budget).not.toHaveBeenCalled();
  });
  it.each([OTHER, '', undefined])('requires authenticatedOwnerId %s before networking', async authenticatedOwnerId => {
    const h = harness(); await expectCode(read(request(), { ...h.deps, authenticatedOwnerId } as CexioSourceHistoryDependencies), 'owner'); expect(h.fetchMock).not.toHaveBeenCalled();
  });
  it('requires all three exact credential fields and keeps user ID casing', () => {
    const input = request(); delete (input.credentials as Partial<typeof input.credentials>).userId;
    expect(cexioSourceHistoryRequestSchema.safeParse(input).success).toBe(false);
    expect(cexioSourceHistoryRequestSchema.parse({ ...request(), credentials: { ...request().credentials, userId: 'UP000123' } }).credentials.userId).toBe('UP000123');
  });
  it('consumes the shared budget before creating a request', async () => {
    const h = harness(); h.budget.mockResolvedValue({ ok: false }); await expectCode(read(request(), h.deps), 'rate'); expect(h.fetchMock).not.toHaveBeenCalled();
  });
  it('increases nonce for repeated requests at the same millisecond without sending numbers', async () => {
    const input = request(), a = harness(), b = harness(); await read(input, a.deps); await read(input, b.deps);
    expect(a.calls[0].body.nonce).toBe(String(NOW)); expect(b.calls[0].body.nonce).toBe(String(NOW + 1));
    expect(a.calls[0].body.signature).not.toBe(b.calls[0].body.signature);
  });
  it('rejects overlapping same-key requests even for another local owner', async () => {
    const input = request(), a = harness(); let resolve!: (response: Response) => void;
    a.deps.fetch = vi.fn(() => new Promise<Response>(done => { resolve = done; }));
    const first = read(input, a.deps); await Promise.resolve();
    const b = harness(); await expectCode(read({ ...input, ownerId: OTHER }, { ...b.deps, authenticatedOwnerId: OTHER }), 'nonce'); expect(b.fetchMock).not.toHaveBeenCalled();
    resolve(new Response('[]')); await first;
    await read(input, b.deps); expect(b.fetchMock).toHaveBeenCalledOnce();
  });
  it('separates nonce streams by API user ID as well as key', async () => {
    const input = request(), a = harness(), b = harness(); await read(input, a.deps);
    await read({ ...input, credentials: { ...input.credentials, userId: 'another-user' } }, b.deps);
    expect(a.calls[0].body.nonce).toBe(String(NOW)); expect(b.calls[0].body.nonce).toBe(String(NOW));
    expect(a.calls[0].body.signature).not.toBe(b.calls[0].body.signature);
  });
  it('rejects a significant clock rollback instead of reusing old nonce state', async () => {
    const input = request(); await read(input, harness().deps); const h = harness();
    await expectCode(read(input, { ...h.deps, now: () => NOW - 6000 }), 'nonce'); expect(h.fetchMock).not.toHaveBeenCalled();
  });
  it('does not retry a provider nonce rejection or expose its text', async () => {
    const input = request(), h = harness(JSON.stringify({ error: `Nonce must be greater: ${input.credentials.secret}` }));
    const error = await read(input, h.deps).catch(error => error);
    expect(error).toMatchObject({ code: 'nonce' }); expect(error.message).not.toContain(input.credentials.secret); expect(error.cause).toBeUndefined(); expect(h.calls).toHaveLength(1);
  });
  it.each([
    'not-json', '{}', '{"data":[]}', '[null]', '[{"id":true}]',
    body([change({ id: '1', orderId: '2' })]), body([ROW, ROW]), body([change({ symbol1: 'ETH' })]),
    body([change({ symbol2: null })]), body([change({ user: 'wrong-user' })]), body([change({ status: 'a' })]),
    body([change({ amount: 'NaN' })]), body([change({ 'fa:USD': 'bad' })]), body([change({ time: 'bad\nline' })]),
    '[{"id":"1","symbol1":"BTC","symbol2":"USD","__proto__":{}}]',
  ])('rejects ambiguous or conflicting source evidence %#', async response => {
    await expectCode(read(request(), harness(response).deps), 'invalid');
  });
  it.each([[401,'credentials'],[403,'credentials'],[429,'rate'],[500,'unavailable']] as const)('maps HTTP %s to a safe local error', async (status, code) => {
    const h = harness(new Response('private-provider-diagnostic', { status })); await expectCode(read(request(), h.deps), code); expect(h.live[0].body).toBeUndefined();
  });
  it.each(['size','timeout','transport','unavailable'] as const)('sanitizes native HTTPS %s errors', async code => {
    const h = harness(); delete h.deps.fetch; vi.mocked(fetchSourceHttps).mockRejectedValue(new HttpsSourceTransportError(code));
    await expectCode(read(request(), h.deps), code === 'size' || code === 'timeout' ? code : 'unavailable');
  });
  it('does not accept a response from a redirected or different URL', async () => {
    for (const property of ['url','redirected']) {
      const response = new Response(body()); Object.defineProperty(response, property, { value: property === 'url' ? 'https://other.test' : true });
      await expectCode(read(request(), harness(response).deps), 'unavailable');
    }
  });
});

describe('CEX.IO resource limits, cancellation and exports', () => {
  it.each(['1000001','bad','-1'])('rejects an invalid declared response length %s', async length => {
    await expectCode(read(request(), harness(new Response(body(), { headers: { 'Content-Length': length } })).deps), 'size');
  });
  it('bounds actual bytes despite an underreported length', async () => {
    await expectCode(read(request(), harness(new Response(new Uint8Array(CEXIO_SOURCE_LIMITS.maxResponseBytes + 1), { headers: { 'Content-Length': '1' } })).deps), 'size');
  });
  it('does not replace invalid UTF-8 in financial source data', async () => {
    await expectCode(read(request(), harness(new Response(new Uint8Array([255]))).deps), 'unavailable');
  });
  it('cancels without networking when already aborted', async () => {
    const h = harness(), signal = AbortSignal.abort(); await expectCode(read(request(), { ...h.deps, signal }), 'aborted'); expect(h.fetchMock).not.toHaveBeenCalled();
  });
  it('bounds a stalled request budget and does not resume private work after timeout', async () => {
    vi.useFakeTimers(); const h = harness(); let release!: (value: { ok: boolean }) => void;
    h.deps.requestBudget = () => new Promise(done => { release = done; });
    const check = expectCode(read(request(), h.deps), 'timeout'); await vi.advanceTimersByTimeAsync(30000); await check;
    release({ ok: true }); await vi.advanceTimersByTimeAsync(0); expect(h.fetchMock).not.toHaveBeenCalled();
  });
  it('clears signed request holders on timeout but retains nonce lock until underlying transport settles', async () => {
    vi.useFakeTimers(); const input = request(), h = harness(); let release!: (response: Response) => void, held: RequestInit | undefined;
    h.deps.fetch = async (_url, init) => { held = init; return new Promise(done => { release = done; }); };
    const check = expectCode(read(input, h.deps), 'timeout'); await vi.advanceTimersByTimeAsync(30000); await check;
    expect(held?.body).toBeUndefined(); expect(held?.headers).toEqual({});
    const second = harness(); await expectCode(read(input, second.deps), 'nonce'); expect(second.fetchMock).not.toHaveBeenCalled();
    const cancel = vi.fn(); release(new Response(new ReadableStream({ cancel }))); await vi.advanceTimersByTimeAsync(0); expect(cancel).toHaveBeenCalledOnce();
    await read(input, second.deps); expect(second.fetchMock).toHaveBeenCalledOnce();
  });
  it('cancels a stalled body stream at its overall deadline', async () => {
    vi.useFakeTimers(); const cancel = vi.fn(), h = harness(new Response(new ReadableStream({ cancel })));
    const check = expectCode(read(request(), h.deps), 'timeout'); await vi.advanceTimersByTimeAsync(30000); await check; expect(cancel).toHaveBeenCalledOnce();
  });
  it('honors explicit cancellation while waiting for headers', async () => {
    const controller = new AbortController(), h = harness(); h.deps.fetch = async () => new Promise(() => {});
    const check = expectCode(read(request(), { ...h.deps, signal: controller.signal }), 'aborted'); await Promise.resolve(); controller.abort(); await check;
  });
  it('bounds source object keys without copying unknown properties', async () => {
    const extras = Object.fromEntries(Array.from({ length: 1001 }, (_, i) => [`extra${i}`, null]));
    await expectCode(read(request(), harness(body([change(extras)])).deps), 'size');
  });
  it('bounds projected result bytes separately from the smaller provider body', async () => {
    const fees = Object.fromEntries(Array.from({ length: 60 }, (_, index) => [`fa:X${index}`, '1'.repeat(128)]));
    const response = body(Array.from({ length: 100 }, (_, index) => change({ ...fees, id: String(index), orderId: String(index) })));
    expect(Buffer.byteLength(response)).toBeLessThan(CEXIO_SOURCE_LIMITS.maxResponseBytes);
    await expectCode(read(request(), harness(response).deps), 'size');
  });
  it('round-trips valid JSON and rejects tampered projection, counts, fee rates, scope and number pointers', async () => {
    const result = await read(request(), harness(body([change({ user: 'up105393824' })])).deps);
    expect(cexioSourceHistoryResultSchema.parse(JSON.parse(cexioSourceHistoryJson(result)))).toEqual(result);
    const invalid = [
      { ...result, recordsReceived: 99 }, { ...result, pageLimitReached: true }, { ...result, source: { ...result.source, endpoint: 'https://other.test' } },
      { ...result, scope: { ...result.scope, symbol: 'BTC/EUR' } }, { ...result, scope: { ...result.scope, apiUserId: 'other' } },
      { ...result, records: [{ ...result.records[0], makerFeeRatePercent: '25' }] },
      { ...result, records: [{ ...result.records[0], sourceFeeFields: [] }] },
      { ...result, records: [{ ...result.records[0], jsonNumberPaths: ['/missing'] }] },
      { ...result, records: [{ ...result.records[0], id: '5' }] },
    ];
    for (const changed of invalid) expect(cexioSourceHistoryResultSchema.safeParse(changed).success).toBe(false);
  });
  it('exports exact large numbers, numeric user IDs and formula-like cells as text', async () => {
    const input = request(); input.credentials.userId = '1999999999999999';
    const result = await read(input, harness(body([change({ amount: '1999999999999999', status: '=1+1' })])).deps);
    const csv = cexioSourceHistoryCsv(result);
    expect(csv.startsWith('\uFEFF')).toBe(true); expect(csv).toContain('"api_user_id","\'1999999999999999"');
    expect(csv).toContain('"\'=1+1"'); expect(csv).toContain('"\'1999999999999999"');
    expect(csv).toContain('"coverage","incomplete"'); expect(csv).toContain('"source_unit","order"');
    expect(csv).not.toContain(input.credentials.apiKey); expect(csv).not.toContain(input.credentials.secret);
  });
});
