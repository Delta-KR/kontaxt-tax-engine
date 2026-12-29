import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  COINSTORE_SOURCE_ENDPOINT, COINSTORE_SOURCE_LIMITS, coinstoreSourceHistoryRequestSchema,
  coinstoreSourceHistoryResultSchema, coinstoreSourceHistoryJson, coinstoreSourceHistoryCsv,
  type CoinstoreSourceHistoryRequest, type CoinstoreSourceHistoryResult,
} from './coinstore-source-history';
import { readCoinstoreSourceHistory as read, type CoinstoreSourceHistoryDependencies } from './coinstore-source-history.server';

const OWNER = '11111111-1111-4111-8111-111111111111';
const OTHER_OWNER = '22222222-2222-4222-8222-222222222222';
const NOW = 1789060000000;
const request = (): CoinstoreSourceHistoryRequest => ({ ownerId: OWNER, exchangeSlug: 'coinstore', symbol: 'btcusdt', credentials: { apiKey: 'test-api-key-123456', secret: 'test-secret-123456' }, readOnlyConfirmation: true });
// Official accountMatches field layout, with synthetic IDs above Number.MAX_SAFE_INTEGER.
const ROW = '{"id":9007199254740993123,"remainingQty":0E-18,"matchRole":1,"feeCurrencyId":44,"acturalFeeRate":0.002000000000000000,"role":1,"accountId":1138204,"instrumentId":15,"baseCurrencyId":44,"quoteCurrencyId":30,"execQty":40.900000000000000000,"orderState":50,"matchId":258338866,"orderId":17173843950960651,"side":1,"execAmt":8.887161000000000000,"selfDealingQty":0E-18,"tradeId":11523732,"fee":0.081800000000000000,"matchTime":1637825389,"seq":null}';
const envelope = (rows: string[] = [ROW]) => `{"code":0,"msg":"success","data":[${rows.join(',')}]}`;
function harness(body: string | Response = envelope()) {
  const calls: { url: string; init: RequestInit; headers: Headers }[] = [];
  const liveHeaders: Record<string, string>[] = [];
  const fetchMock = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(url), init: { ...init }, headers: new Headers(init?.headers) });
    liveHeaders.push(init!.headers as Record<string, string>);
    return typeof body === 'string' ? new Response(body) : body;
  });
  const budget = vi.fn(async () => ({ ok: true }));
  const deps: CoinstoreSourceHistoryDependencies = { authenticatedOwnerId: OWNER, fetch: fetchMock as typeof fetch, requestBudget: budget, now: () => NOW };
  return { calls, liveHeaders, fetchMock, budget, deps };
}
const changed = (fields: Record<string, unknown>) => JSON.stringify({ ...JSON.parse(ROW), ...fields });
const expectCode = async (promise: Promise<unknown>, code: string) => expect(promise).rejects.toMatchObject({ name: 'CoinstoreSourceHistoryReadError', code });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe('Coinstore source execution evidence', () => {
  it('signs the exact one-page GET using the documented hex-text intermediate key', async () => {
    const h = harness(), input = request(); const result = await read(input, h.deps);
    expect(h.calls).toHaveLength(1); expect(h.budget).toHaveBeenCalledExactlyOnceWith('coinstore');
    const { url, init, headers } = h.calls[0];
    expect(url).toBe(`${COINSTORE_SOURCE_ENDPOINT}?symbol=btcusdt&pageNum=1&pageSize=20`);
    expect(init).toMatchObject({ method: 'GET', cache: 'no-store', redirect: 'error' }); expect(init.body).toBeUndefined();
    expect(headers.get('X-CS-APIKEY')).toBe(input.credentials.apiKey); expect(headers.get('X-CS-EXPIRES')).toBe(String(NOW));
    // Independently generated with Python hmac; using the first digest's raw bytes produces another signature.
    expect(headers.get('X-CS-SIGN')).toBe('b6f2f86594e393a3fbe2d2a2dee669a3739b32a9471be5ebc0bc49a5d4d01046');
    expect(h.liveHeaders[0]).toEqual({}); expect(input.credentials).toEqual(request().credentials);
    expect(result.requestsMade).toBe(1); expect(init.signal?.aborted).toBe(true);
  });
  it('keeps exact quantity, fee and ID lexemes without a guessed timestamp or currency', async () => {
    const result = await read(request(), harness().deps); const record = result.records[0];
    expect(record).toMatchObject({ id: '9007199254740993123', orderId: '17173843950960651', execQty: '40.900000000000000000', execAmt: '8.887161000000000000', fee: '0.081800000000000000', feeCurrencyId: '44', feeCurrency: null, matchTimeRaw: '1637825389', matchTimeUnit: 'unverified', timestamp: null, sideRaw: '1', side: 'buy', sourcePointer: '/data/0', sourceUnit: 'execution' });
    expect(JSON.parse(record.rawJson)).toMatchObject({ remainingQty: '0E-18', acturalFeeRate: '0.002000000000000000', seq: null });
    expect(record.jsonNumberPaths).toContain('/id'); expect(record.jsonNumberPaths).toContain('/execQty'); expect(record.jsonNumberPaths).not.toContain('/seq');
    expect(result).toMatchObject({ sourceUnit: 'execution', timeBasis: 'source-time-unit-unverified', dateFilter: 'not-applied', taxImport: false, coverage: 'unverified', retention: null, providerHasMore: null, permissionVerification: 'not-verified', economicValidation: 'unverified', connectorValidation: 'synthetic-only', source: { responseSymbolScope: 'request-only-unverified' } });
    expect(result.providerBytes).toBe(new TextEncoder().encode(envelope()).byteLength);
    expect(coinstoreSourceHistoryResultSchema.safeParse(result).success).toBe(true);
  });
  it('distinguishes quoted numeric fields from actual JSON number tokens', async () => {
    const result = await read(request(), harness(envelope(['{"id":"000000000000000000123","execQty":"1.000000000000000001","matchTime":"001637825389","fee":0}'])).deps);
    expect(result.records[0]).toMatchObject({ id: '000000000000000000123', execQty: '1.000000000000000001', matchTimeRaw: '001637825389', fee: '0', feeCurrency: null, feeCurrencyId: null, jsonNumberPaths: ['/fee'] });
  });
  it('keeps missing fields null and distinguishes a source null from an omitted field', async () => {
    const result = await read(request(), harness(envelope(['{"tradeId":"123","fee":null}'])).deps); const row = result.records[0];
    expect(row).toMatchObject({ id: null, tradeId: '123', execQty: null, execAmt: null, matchTimeRaw: null, fee: null, side: null });
    expect(row.missingFields).toContain('execQty'); expect(row.missingFields).not.toContain('fee'); expect(row.sourceId.endsWith(':tradeId:123')).toBe(true);
  });
  it('retains raw signed/scientific decimals without arithmetic or tax-side inference', async () => {
    const result = await read(request(), harness(envelope(['{"id":1,"execQty":1.230000e-18,"execAmt":"+3.500","fee":-0.000100,"side":99}'])).deps);
    expect(result.records[0]).toMatchObject({ execQty: '1.230000e-18', execAmt: '+3.500', fee: '-0.000100', sideRaw: '99', side: null });
  });
  it('maps only the documented side -1 while retaining source fields', async () => {
    expect((await read(request(), harness(envelope([changed({ side: -1, role: 'MAKER' })])).deps)).records[0]).toMatchObject({ side: 'sell', sideRaw: '-1' });
  });
  it('does not infer the requested symbol from the instrument or currency IDs', async () => {
    const input = { ...request(), symbol: 'TIPUSDT' }; const result = await read(input, harness().deps);
    expect(result.scope.symbol).toBe('tipusdt'); expect(result.records[0]).toMatchObject({ instrumentId: '15', baseCurrencyId: '44', quoteCurrencyId: '30', feeCurrencyId: '44', feeCurrency: null, symbolAttribution: 'request-only-unverified' });
  });
  it('allows a matching explicit provider symbol but rejects conflicts', async () => {
    expect((await read(request(), harness(envelope([changed({ symbol: 'BTCUSDT' })])).deps)).records).toHaveLength(1);
    await expectCode(read(request(), harness(envelope([changed({ symbol: 'ethusdt' })])).deps), 'invalid');
    await expectCode(read(request(), harness(envelope([changed({ symbolCode: 'BTC/USDT' })])).deps), 'invalid');
  });
  it.each(['accountId', 'instrumentId', 'baseCurrencyId', 'quoteCurrencyId'])('rejects conflicting %s values in one requested scope', async key => {
    await expectCode(read(request(), harness(envelope([ROW, changed({ id: '2', [key]: '999' })])).deps), 'invalid');
  });
  it('rejects identical base and quote currency IDs', async () => {
    await expectCode(read(request(), harness(envelope([changed({ quoteCurrencyId: '44' })])).deps), 'invalid');
  });
  it('rejects duplicate source identities instead of silently deduplicating', async () => {
    await expectCode(read(request(), harness(envelope([ROW, ROW])).deps), 'invalid');
  });
  it('does not claim an empty page is complete history', async () => {
    expect(await read(request(), harness(envelope([])).deps)).toMatchObject({ records: [], recordsReceived: 0, pageLimitReached: false, providerHasMore: null, coverage: 'unverified' });
  });
  it('caps a full page at 20 without inventing a next cursor or hasMore value', async () => {
    const rows = Array.from({ length: 20 }, (_, index) => changed({ id: String(index + 1) }));
    expect(await read(request(), harness(envelope(rows)).deps)).toMatchObject({ recordsReceived: 20, pageLimitReached: true, providerHasMore: null });
    await expectCode(read(request(), harness(envelope([...rows, changed({ id: '21' })])).deps), 'size');
  });
  it('scopes the one-way API-key fingerprint to the owner', async () => {
    const one = await read(request(), harness().deps);
    const other = await read({ ...request(), ownerId: OTHER_OWNER }, { ...harness().deps, authenticatedOwnerId: OTHER_OWNER });
    const changedKey = await read({ ...request(), credentials: { ...request().credentials, apiKey: 'different-api-key-123' } }, harness().deps);
    expect(one.credentialFingerprint).not.toBe(other.credentialFingerprint); expect(one.credentialFingerprint).not.toBe(changedKey.credentialFingerprint);
    expect(one.records[0].sourceId).not.toBe(other.records[0].sourceId); expect(coinstoreSourceHistoryJson(one)).not.toContain(request().credentials.apiKey);
  });
  it('omits unrecognized response fields and their values', async () => {
    const result = await read(request(), harness(envelope([changed({ debug: { apiKey: request().credentials.apiKey, secret: request().credentials.secret } })])).deps);
    expect(result.records[0].omittedFieldCount).toBe(1); expect(coinstoreSourceHistoryJson(result)).not.toContain('debug'); expect(coinstoreSourceHistoryJson(result)).not.toContain(request().credentials.secret);
  });
  it.each(['apiKey', 'secret'] as const)('rejects an echoed %s even when JSON escaping changes its spelling', async key => {
    const input = request(); input.credentials[key] = 'test-"quoted\\credential';
    await expectCode(read(input, harness(envelope([changed({ role: input.credentials[key] })])).deps), 'invalid');
  });
  it('rejects an echoed signature from allowed source fields', async () => {
    await expectCode(read(request(), harness(envelope([changed({ role: 'b6f2f86594e393a3fbe2d2a2dee669a3739b32a9471be5ebc0bc49a5d4d01046' })])).deps), 'invalid');
  });
});

describe('Coinstore read boundary', () => {
  it.each([
    { symbol: 'BTC/USDT' }, { symbol: 'btc usdt' }, { symbol: 'btc&side=1' }, { symbol: 'https://other.test' },
    { startDate: '2026-09-09' }, { endDate: '2026-09-09' }, { pageNum: 2 }, { params: {} }, { url: 'https://other.test' },
    { readOnlyConfirmation: false }, { exchangeSlug: 'other' }, { ownerId: 'not-an-owner' },
    { credentials: { ...request().credentials, password: 'unrequested' } }, { credentials: { ...request().credentials, secret: 'header\r\ninjection' } },
  ])('rejects unsupported or unsafe request %j before any network call', async patch => {
    const h = harness(); await expectCode(read({ ...request(), ...patch }, h.deps), 'input'); expect(h.fetchMock).not.toHaveBeenCalled(); expect(h.budget).not.toHaveBeenCalled();
  });
  it('normalizes native code casing only, preserving the native-code contract', () => {
    expect(coinstoreSourceHistoryRequestSchema.parse({ ...request(), symbol: ' BTCUSDT ' }).symbol).toBe('btcusdt');
    expect(coinstoreSourceHistoryRequestSchema.safeParse({ ...request(), symbol: 'BTC/USDT' }).success).toBe(false);
  });
  it.each([OTHER_OWNER, '', undefined])('requires authenticated owner identity %s before credentials are used', async authenticatedOwnerId => {
    const h = harness(); await expectCode(read(request(), { ...h.deps, authenticatedOwnerId } as CoinstoreSourceHistoryDependencies), 'owner'); expect(h.fetchMock).not.toHaveBeenCalled();
  });
  it('checks a shared request budget before signing or networking', async () => {
    const h = harness(); h.budget.mockResolvedValue({ ok: false }); await expectCode(read(request(), h.deps), 'rate'); expect(h.fetchMock).not.toHaveBeenCalled();
  });
  it.each([[401, 'credentials'], [403, 'credentials'], [429, 'rate'], [500, 'unavailable']] as const)('reports a safe error for HTTP %s', async (status, code) => {
    const h = harness(new Response(request().credentials.secret, { status })); await expectCode(read(request(), h.deps), code); expect(h.liveHeaders[0]).toEqual({});
  });
  it.each([['401', 'credentials'], ['1401', 'credentials'], ['3005', 'credentials'], ['3011', 'input'], ['9999', 'unavailable']] as const)('maps documented provider error %s without exposing messages', async (code, expected) => {
    const h = harness(JSON.stringify({ code, msg: request().credentials.secret }));
    const error = await read(request(), h.deps).catch(value => value); expect(error.code).toBe(expected); expect(error.message).not.toContain(request().credentials.secret);
  });
  it.each(['{}', '{"code":null,"data":[]}', '{"code":0,"data":{}}', '{"code":0,"data":[null]}', 'not-json', '{"code":0,"data":[{"id":true}]}', '{"code":0,"data":[{"id":"1","execQty":{}}]}', '{"code":0,"data":[{"execQty":1}]}', '{"code":0,"data":[{"id":"1","fee":"NaN"}]}', '{"code":0,"data":[{"id":-1}]}', '{"code":0,"data":[{"id":"1","matchTime":1.5}]}', '{"code":0,"data":[{"id":"1","role":"bad\\nline"}]}', '{"code":0,"data":[{"id":"1","__proto__":{}}]}'])('fails closed on malformed or unsupported source shape %#', async body => {
    await expectCode(read(request(), harness(body).deps), 'invalid');
  });
  it('accepts the documented numeric or quoted success code', async () => {
    expect((await read(request(), harness(envelope().replace('"code":0', '"code":"0"')).deps)).records).toHaveLength(1);
  });
  it('does not follow or accept a redirected credential destination', async () => {
    const response = new Response(envelope()); Object.defineProperty(response, 'url', { value: 'https://other.test/api' });
    await expectCode(read(request(), harness(response).deps), 'unavailable');
  });
  it.each(['512001', 'malformed', '-1'])('rejects oversized or invalid declared body size %s', async contentLength => {
    await expectCode(read(request(), harness(new Response(envelope(), { headers: { 'Content-Length': contentLength } })).deps), 'size');
  });
  it('enforces actual byte size even when content length underreports', async () => {
    const body = new Uint8Array(COINSTORE_SOURCE_LIMITS.maxResponseBytes + 1).fill(32);
    await expectCode(read(request(), harness(new Response(body, { headers: { 'Content-Length': '1' } })).deps), 'size');
  });
  it('rejects invalid UTF-8 instead of altering source text', async () => {
    await expectCode(read(request(), harness(new Response(new Uint8Array([0xff, 0xff]))).deps), 'unavailable');
  });
  it('cancels before fetch for an already aborted request', async () => {
    const h = harness(), controller = new AbortController(); controller.abort();
    await expectCode(read(request(), { ...h.deps, signal: controller.signal }), 'aborted'); expect(h.fetchMock).not.toHaveBeenCalled();
  });
  it('bounds a hanging budget by the overall deadline', async () => {
    vi.useFakeTimers(); const h = harness(); h.deps.requestBudget = () => new Promise(() => {});
    const check = expectCode(read(request(), h.deps), 'timeout'); await vi.advanceTimersByTimeAsync(30_000); await check; expect(h.fetchMock).not.toHaveBeenCalled();
  });
  it('bounds a hanging fetch and cleans the request header holder', async () => {
    vi.useFakeTimers(); const h = harness(); let headers: HeadersInit | undefined;
    h.deps.fetch = async (_url, init) => { headers = init?.headers; return new Promise(() => {}); };
    const check = expectCode(read(request(), h.deps), 'timeout'); await vi.advanceTimersByTimeAsync(30_000); await check; expect(headers).toEqual({});
  });
  it('cancels a body from a fetch that resolves after timeout', async () => {
    vi.useFakeTimers(); const h = harness(); let resolve!: (response: Response) => void;
    h.deps.fetch = () => new Promise<Response>(done => { resolve = done; }); const cancel = vi.fn();
    const check = expectCode(read(request(), h.deps), 'timeout'); await vi.advanceTimersByTimeAsync(30_000); await check;
    resolve(new Response(new ReadableStream({ cancel }))); await vi.advanceTimersByTimeAsync(0); expect(cancel).toHaveBeenCalledOnce();
  });
  it('cancels a stalled response stream at the overall deadline', async () => {
    vi.useFakeTimers(); const cancel = vi.fn(); const h = harness(new Response(new ReadableStream({ cancel })));
    const check = expectCode(read(request(), h.deps), 'timeout'); await vi.advanceTimersByTimeAsync(30_000); await check; expect(cancel).toHaveBeenCalledOnce();
  });
  it('honors owner action cancellation during fetch', async () => {
    const h = harness(), controller = new AbortController(); h.deps.fetch = async () => new Promise(() => {});
    const check = expectCode(read(request(), { ...h.deps, signal: controller.signal }), 'aborted'); await Promise.resolve(); controller.abort(); await check;
  });
  it('rejects a backwards clock instead of emitting an impossible source duration', async () => {
    const h = harness(); let calls = 0; h.deps.now = () => calls++ === 0 ? NOW : NOW - 1;
    await expectCode(read(request(), h.deps), 'timeout'); expect(h.fetchMock).not.toHaveBeenCalled();
  });
});

describe('Coinstore client validation and exports', () => {
  it.each([
    (r: CoinstoreSourceHistoryResult) => { r.records[0].execQty = '99'; },
    (r: CoinstoreSourceHistoryResult) => { r.records[0].sourceId += ':other'; },
    (r: CoinstoreSourceHistoryResult) => { r.records[0].sourcePointer = '/data/1'; },
    (r: CoinstoreSourceHistoryResult) => { r.records[0].missingFields = []; },
    (r: CoinstoreSourceHistoryResult) => { r.records[0].jsonNumberPaths.push('/missing'); },
    (r: CoinstoreSourceHistoryResult) => { r.recordsReceived = 0; },
    (r: CoinstoreSourceHistoryResult) => { r.pageLimitReached = true; },
    (r: CoinstoreSourceHistoryResult) => { r.fetchedAt = new Date(NOW + 31000).toISOString(); },
    (r: CoinstoreSourceHistoryResult) => { r.credentialFingerprint = 'a'.repeat(64); },
  ])('rejects inconsistent source or scope metadata %#', async mutate => {
    const result = await read(request(), harness().deps); mutate(result);
    expect(coinstoreSourceHistoryResultSchema.safeParse(result).success).toBe(false);
    expect(() => coinstoreSourceHistoryJson(result)).toThrow(); expect(() => coinstoreSourceHistoryCsv(result)).toThrow();
  });
  it.each([{ taxImport: true }, { coverage: 'complete' }, { dateFilter: 'applied' }, { permissionVerification: 'verified' }, { providerHasMore: false }])('rejects invented validation claims %j', async patch => {
    const result = await read(request(), harness().deps); expect(coinstoreSourceHistoryResultSchema.safeParse({ ...result, ...patch }).success).toBe(false);
  });
  it('rejects invented ISO timestamps and fee tickers', async () => {
    const result = await read(request(), harness().deps);
    for (const patch of [{ timestamp: '2021-11-25T09:29:49Z' }, { feeCurrency: 'BTC' }, { matchTimeUnit: 'seconds' }]) expect(coinstoreSourceHistoryResultSchema.safeParse({ ...result, records: [{ ...result.records[0], ...patch }] }).success).toBe(false);
  });
  it('keeps Excel from rounding numeric identifiers and exact decimal cells', async () => {
    const result = await read(request(), harness().deps); const csv = coinstoreSourceHistoryCsv(result);
    expect(csv).toContain('"\'9007199254740993123"'); expect(csv).toContain('"\'17173843950960651"'); expect(csv).toContain('"\'40.900000000000000000"'); expect(csv).toContain('"\'1637825389"'); expect(csv).toContain('"\'44"');
    expect(csv).toContain('"unverified"'); expect(csv).not.toContain(request().credentials.apiKey); expect(csv).not.toContain(request().credentials.secret);
    const json = coinstoreSourceHistoryJson(result); expect(JSON.parse(json).records[0].id).toBe('9007199254740993123');
  });
});
