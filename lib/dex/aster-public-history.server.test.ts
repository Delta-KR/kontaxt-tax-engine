import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ASTER_PUBLIC_EARLIEST_MS, ASTER_PUBLIC_INFO_URL, ASTER_PUBLIC_MAX_BYTES, ASTER_PUBLIC_SOURCE_LABEL,
  asterPublicCsv, asterPublicJson, asterPublicRequestSchema, asterPublicResultSchema, asterPublicTimeRange,
} from './aster-public-history';
import { AsterPublicReadError, readAsterPublicHistory } from './aster-public-history.server';

const ownerId = '11111111-1111-4111-8111-111111111111';
const otherOwnerId = '22222222-2222-4222-8222-222222222222';
const address = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const now = () => Date.parse('2026-09-10T03:00:00Z');
const request = { ownerId, address, startDate: '2026-09-01', endDate: '2026-09-07' };
const range = asterPublicTimeRange(request, now())!;
const fill = { symbol: 'ASTERUSDT', side: 'BUY', price: '0.350000001', qty: '100.000000000000000001', time: range.startTime + 1000 };
const payload = (values: Record<string, unknown> = {}) => ({ jsonrpc: '2.0', id: 1, result: { address, accountPrivacy: 'disabled', startTime: range.startTime, endTime: range.endTime, fills: [fill], ...values } });
function deps(body: unknown = payload()) {
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(typeof body === 'string' ? body : JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } }));
  return { expectedOwnerId: ownerId, now, fetch };
}
afterEach(() => vi.useRealTimers());

describe('Aster public request and network boundary', () => {
  it('sends exactly one fixed spot-only public request without credentials', async () => {
    const d = deps(), output = await readAsterPublicHistory(request, d);
    expect(d.fetch).toHaveBeenCalledTimes(1);
    const [url, init] = d.fetch.mock.calls[0];
    expect(url).toBe(ASTER_PUBLIC_INFO_URL);
    expect(init).toMatchObject({ method: 'POST', credentials: 'omit', cache: 'no-store', redirect: 'error', headers: { 'Content-Type': 'application/json' } });
    expect(JSON.parse(init!.body as string)).toEqual({ jsonrpc: '2.0', id: 1, method: 'aster_spotUserFills', params: [address, null, range.startTime, range.endTime, 'latest'] });
    expect(output).toMatchObject({ ownerId, provider: 'aster', sourceLabel: ASTER_PUBLIC_SOURCE_LABEL, networkChainId: null, coverage: 'single-response-public-subset-unverified', sourceIdentity: 'request-snapshot-row-only', ownership: 'not-verified', sourceValidation: 'synthetic-only', taxImport: false });
    expect(output.records[0]).toMatchObject({ symbol: 'ASTERUSDT', side: 'buy', price: fill.price, amount: fill.qty, timestamp: fill.time, id: null, orderId: null, fee: null, feeCurrency: null, base: null, quote: null });
  });
  it('supports an exact native symbol without deriving base or quote', async () => {
    const d = deps(payload({ fills: [{ ...fill, symbol: 'A.B_USD1' }] }));
    const output = await readAsterPublicHistory({ ...request, symbol: 'A.B_USD1' }, d);
    expect(JSON.parse(d.fetch.mock.calls[0][1]!.body as string).params[1]).toBe('A.B_USD1');
    expect(output.records[0]).toMatchObject({ symbol: 'A.B_USD1', base: null, quote: null });
  });
  it('normalizes address casing while binding the returned address', async () => {
    const d = deps(payload({ address: address.toUpperCase().replace('0X', '0x') }));
    const output = await readAsterPublicHistory({ ...request, address: address.toUpperCase().replace('0X', '0x') }, d);
    expect(output.scope.address).toBe(address);
  });
  it.each([
    { ownerId: otherOwnerId }, { address: 'https://example.com' }, { apiKey: 'never-send-this' },
    { secret: 'never-send-this' }, { endpoint: 'https://example.com' }, { symbol: 'BTC/USDT' }, { symbol: '' },
  ])('rejects untrusted request data before dispatch %j', async (extra) => {
    const d = deps();
    await expect(readAsterPublicHistory({ ...request, ...extra }, d)).rejects.toBeInstanceOf(AsterPublicReadError);
    expect(d.fetch).not.toHaveBeenCalled();
  });
  it('requires a trusted expected owner', async () => {
    const d = deps();
    await expect(readAsterPublicHistory(request, { ...d, expectedOwnerId: otherOwnerId })).rejects.toThrow();
    expect(d.fetch).not.toHaveBeenCalled();
  });
  it('rejects provider substitution of a different account', async () => {
    await expect(readAsterPublicHistory(request, deps(payload({ address: '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' })))).rejects.toThrow();
  });
  it('keeps caller data unchanged', async () => {
    const input = Object.freeze({ ...request });
    await readAsterPublicHistory(input, deps());
    expect(input).toEqual(request);
  });
});

describe('Aster date boundaries', () => {
  it('uses complete KST calendar days and exactly seven days', () => {
    expect(range).toEqual({ startTime: Date.parse('2026-08-31T15:00:00Z'), endTime: Date.parse('2026-09-07T14:59:59.999Z') });
    expect(range.endTime - range.startTime).toBe(7 * 86_400_000 - 1);
  });
  it.each([
    ['2026-09-01', '2026-09-08'], ['2026-09-08', '2026-09-07'], ['2026-09-10', '2026-09-10'],
    ['2026-09-11', '2026-09-11'], ['2026-03-05', '2026-03-05'], ['2026-02-29', '2026-03-01'],
    ['2026-04-31', '2026-05-01'], ['2026-01-01', '2026-01-02'],
  ])('rejects unsupported, impossible, or unfinished range %s %s', async (startDate, endDate) => {
    const d = deps();
    await expect(readAsterPublicHistory({ ...request, startDate, endDate }, d)).rejects.toThrow();
    expect(d.fetch).not.toHaveBeenCalled();
  });
  it('exposes the genesis cutoff and accepts its first full KST day', () => {
    const first = asterPublicTimeRange({ address, startDate: '2026-03-06', endDate: '2026-03-06' }, now());
    expect(first!.startTime).toBeGreaterThan(ASTER_PUBLIC_EARLIEST_MS);
    expect(first!.startTime - ASTER_PUBLIC_EARLIEST_MS).toBeLessThan(86_400_000);
  });
  it.each([NaN, Infinity, 1.5])('rejects an invalid clock %s', (badNow) => {
    expect(asterPublicTimeRange(request, badNow)).toBeNull();
  });
  it.each([
    { startTime: range.startTime - 1 }, { endTime: range.endTime + 1 },
    { startTime: range.endTime, endTime: range.startTime },
  ])('rejects a provider range outside the request or reversed %j', async (value) => {
    await expect(readAsterPublicHistory(request, deps(payload({ fills: [], ...value })))).rejects.toThrow();
  });
  it('preserves a narrower actual range separately', async () => {
    const actual = { startTime: range.startTime + 500, endTime: range.endTime - 500 };
    expect((await readAsterPublicHistory(request, deps(payload(actual)))).actualRange).toEqual(actual);
  });
});

describe('Public visibility and unavailable source values', () => {
  it.each(['enabled', 'disabled'])('keeps returned historical public rows with privacy %s', async (privacy) => {
    const output = await readAsterPublicHistory(request, deps(payload({ accountPrivacy: privacy })));
    expect(output.accountPrivacy).toBe(privacy);
    expect(output.records).toHaveLength(1);
    expect(output.coverage).toBe('single-response-public-subset-unverified');
  });
  it.each([null, undefined])('does not convert missing fills into zero trades (%s)', async (fills) => {
    const output = await readAsterPublicHistory(request, deps(payload({ fills, accountPrivacy: 'enabled' })));
    expect(output).toMatchObject({ recordsAvailable: false, records: [], recordsReceived: null, recordsReturned: 0, displayLimitExcluded: null, providerLimitReached: null });
  });
  it('distinguishes an explicit empty array', async () => {
    const output = await readAsterPublicHistory(request, deps(payload({ fills: [] })));
    expect(output).toMatchObject({ recordsAvailable: true, recordsReceived: 0, recordsReturned: 0, displayLimitExcluded: 0, providerLimitReached: false });
  });
  it('keeps unavailable documented fields null, without manufacturing fees or identities', async () => {
    const output = await readAsterPublicHistory(request, deps(payload({ startTime: null, endTime: null, accountPrivacy: null, fills: [{}] })));
    expect(output.actualRange).toEqual({ startTime: null, endTime: null });
    expect(output.records[0]).toMatchObject({ symbol: null, side: null, timestamp: null, price: null, amount: null, id: null, orderId: null, fee: null, feeCurrency: null, rawJson: '{}' });
  });
  it('preserves explicit source zero without assuming zero in missing fields', async () => {
    const output = await readAsterPublicHistory(request, deps(payload({ fills: [{ ...fill, price: '0', qty: '0.0000' }] })));
    expect(output.records[0]).toMatchObject({ price: '0', amount: '0.0000', fee: null });
  });
  it('retains identical fills as distinct snapshot rows', async () => {
    const output = await readAsterPublicHistory(request, deps(payload({ fills: [fill, fill] })));
    expect(output.records).toHaveLength(2);
    expect(output.records[0].sourceId).not.toBe(output.records[1].sourceId);
    expect(output.records.map((r) => r.sourceRow)).toEqual([0, 1]);
  });
  it('changes snapshot identity for another request scope or observation', async () => {
    const first = await readAsterPublicHistory(request, deps());
    const otherScope = await readAsterPublicHistory({ ...request, symbol: 'ASTERUSDT' }, deps());
    const later = await readAsterPublicHistory(request, { ...deps(), now: () => now() + 1 });
    expect(new Set([first.sourceDocumentId, otherScope.sourceDocumentId, later.sourceDocumentId]).size).toBe(3);
  });
  it.each([
    { side: 'LONG' }, { side: '' }, { price: '' }, { qty: '-1' }, { price: 'NaN' },
    { price: '1e-18' }, { time: '17700000000000000000' }, { time: 1.25 },
    { time: range.startTime - 1 }, { symbol: '=COMMAND()' }, { qty: {} },
  ])('rejects malformed non-null fields %j', async (bad) => {
    await expect(readAsterPublicHistory(request, deps(payload({ fills: [{ ...fill, ...bad }] })))).rejects.toThrow();
  });
  it('checks an exact symbol mismatch', async () => {
    await expect(readAsterPublicHistory({ ...request, symbol: 'BTCUSDT' }, deps())).rejects.toThrow();
  });
  it('selects only documented source fields, not arbitrary provider personal data', async () => {
    const output = await readAsterPublicHistory(request, deps(payload({ fills: [{ ...fill, email: 'someone@example.test', apiKey: 'untrusted-secret', fees: { estimated: 0 } }] })));
    expect(JSON.stringify(output)).not.toMatch(/someone@|untrusted-secret|estimated/);
    expect(Object.keys(JSON.parse(output.records[0].rawJson))).toEqual(['symbol', 'side', 'price', 'qty', 'time']);
  });
});

describe('Exact JSON and bounded source output', () => {
  it('preserves numeric source tokens before JavaScript rounding', async () => {
    const body = JSON.stringify(payload()).replace('"0.350000001"', '12345678901234567890123456789.000000000000000001').replace('"100.000000000000000001"', '9007199254740993');
    const row = (await readAsterPublicHistory(request, deps(body))).records[0];
    expect(row.price).toBe('12345678901234567890123456789.000000000000000001');
    expect(row.amount).toBe('9007199254740993');
    expect(row.jsonNumberPaths).toEqual(['/price', '/qty', '/time']);
    expect(JSON.parse(row.rawJson).qty).toBe('9007199254740993');
  });
  it('caps 1000 supplied rows at 500 and reports every omitted row', async () => {
    const output = await readAsterPublicHistory(request, deps(payload({ fills: Array.from({ length: 1000 }, () => fill) })));
    expect(output).toMatchObject({ recordsReceived: 1000, recordsReturned: 500, displayLimitExcluded: 500, providerLimitReached: true });
    expect(output.records).toHaveLength(500);
    expect(output.records[499].sourceRow).toBe(499);
    expect(new TextEncoder().encode(JSON.stringify(output)).byteLength).toBeLessThanOrEqual(ASTER_PUBLIC_MAX_BYTES);
  });
  it('validates omitted rows too', async () => {
    const fills = Array.from({ length: 501 }, () => ({ ...fill })); fills[500].side = 'MARGIN';
    await expect(readAsterPublicHistory(request, deps(payload({ fills })))).rejects.toThrow();
  });
  it('rejects an undocumented record count above 1000', async () => {
    await expect(readAsterPublicHistory(request, deps(payload({ fills: Array(1001).fill(fill) })))).rejects.toThrow();
  });
  it.each([
    '{"jsonrpc":"2.0","id":1,"result":{},"result":{}}',
    '{"jsonrpc":"2.0","id":1,"result":{},"res\\u0075lt":{}}',
    '{"jsonrpc":"2.0","id":1,"result":{"__proto__":{}}}',
    '{"jsonrpc":"2.0","id":1,"result":{"constructor":{}}}',
    '{"jsonrpc":"2.0","id":1,"result":{"prototype":{}}}',
    '{"jsonrpc":"2.0","id":1,"result":{},}',
    '{"jsonrpc":"2.0","id":1,"result":{}} trailing',
    '{"jsonrpc":"2.0","id":01,"result":{}}',
  ])('rejects ambiguous or invalid JSON %s', async (body) => {
    await expect(readAsterPublicHistory(request, deps(body))).rejects.toThrow();
  });
  it('rejects excessive JSON nesting', async () => {
    const body = JSON.stringify(payload({ extra: JSON.parse('['.repeat(20) + '0' + ']'.repeat(20)) }));
    await expect(readAsterPublicHistory(request, deps(body))).rejects.toThrow();
  });
  it('rejects an oversized body before parsing', async () => {
    await expect(readAsterPublicHistory(request, deps(' '.repeat(ASTER_PUBLIC_MAX_BYTES + 1)))).rejects.toThrow(/한도/);
  });
  it('rejects malformed UTF-8 rather than replacing bytes', async () => {
    const d = deps(); d.fetch.mockResolvedValue(new Response(new Uint8Array([0xff, 0xfe])));
    await expect(readAsterPublicHistory(request, d)).rejects.toThrow();
  });
  it.each([
    { jsonrpc: '1.0', id: 1, result: {} }, { jsonrpc: '2.0', id: 2, result: {} },
    { jsonrpc: '2.0', id: '1', result: payload().result },
    { jsonrpc: '2.0', id: 1, error: { code: -1, message: 'private-information' }, result: payload().result },
    { jsonrpc: '2.0', id: 1, result: [] },
  ])('rejects invalid JSON-RPC envelopes without revealing messages %j', async (body) => {
    await expect(readAsterPublicHistory(request, deps(body))).rejects.not.toThrow(/private-information/);
  });
});

describe('Transport and export integrity', () => {
  it.each([302, 401, 403, 429, 500])('does not retry or expose an HTTP %s body', async (status) => {
    const d = deps(); d.fetch.mockResolvedValue(new Response('private-information', { status }));
    await expect(readAsterPublicHistory(request, d)).rejects.toThrow(/공개 자료/);
    expect(d.fetch).toHaveBeenCalledTimes(1);
  });
  it('checks request budget before network access', async () => {
    const d = deps(), requestBudget = vi.fn().mockResolvedValue({ ok: false });
    await expect(readAsterPublicHistory(request, { ...d, requestBudget })).rejects.toThrow(/1분/);
    expect(requestBudget).toHaveBeenCalledOnce(); expect(d.fetch).not.toHaveBeenCalled();
  });
  it('accepts the actual zero-address public envelope as unavailable, not empty history', async () => {
    // Public no-key connectivity probe only; never a user's account fixture.
    const zero = '0x0000000000000000000000000000000000000000';
    const body = { result: { address: zero, accountPrivacy: 'enabled', startTime: range.startTime, endTime: range.endTime }, id: 1, jsonrpc: '2.0' };
    const output = await readAsterPublicHistory({ ...request, address: zero }, deps(body));
    expect(output).toMatchObject({ recordsAvailable: false, recordsReceived: null, accountPrivacy: 'enabled', records: [] });
  });
  it('cancels before dispatch on an aborted parent signal', async () => {
    const d = deps(), controller = new AbortController(); controller.abort();
    await expect(readAsterPublicHistory(request, { ...d, signal: controller.signal })).rejects.toThrow(/시간/);
    expect(d.fetch).not.toHaveBeenCalled();
  });
  it('bounds a fetch implementation that ignores its abort signal', async () => {
    vi.useFakeTimers(); const d = deps(); d.fetch.mockImplementation(() => new Promise(() => {}));
    const task = readAsterPublicHistory(request, d), check = expect(task).rejects.toThrow(/시간/);
    await vi.advanceTimersByTimeAsync(15_001); await check;
    expect(vi.getTimerCount()).toBe(0);
  });
  it('bounds a hanging response stream and cancels it', async () => {
    vi.useFakeTimers(); const d = deps(), cancel = vi.fn();
    d.fetch.mockResolvedValue(new Response(new ReadableStream({ pull: () => new Promise(() => {}), cancel })));
    const task = readAsterPublicHistory(request, d), check = expect(task).rejects.toThrow(/시간/);
    await vi.advanceTimersByTimeAsync(15_001); await check;
    expect(cancel).toHaveBeenCalled(); expect(vi.getTimerCount()).toBe(0);
  });
  it('bounds a hanging budget function without dispatch', async () => {
    vi.useFakeTimers(); const d = deps();
    const task = readAsterPublicHistory(request, { ...d, requestBudget: () => new Promise(() => {}) });
    const check = expect(task).rejects.toThrow(/시간/); await vi.advanceTimersByTimeAsync(15_001); await check;
    expect(d.fetch).not.toHaveBeenCalled();
  });
  it('exports source scope, privacy, unavailable values and exact source numbers', async () => {
    const output = await readAsterPublicHistory(request, deps());
    expect(JSON.parse(asterPublicJson(output))).toEqual(output);
    const csv = asterPublicCsv(output);
    expect(csv).toContain('Aster Chain public RPC');
    expect(csv).toContain('single-response-public-subset-unverified');
    expect(csv).toContain('Unavailable source fields, not zero');
    expect(csv).toContain('"\'100.000000000000000001"');
    expect(csv).toContain('"tax_import","false"');
    expect(csv.startsWith('\uFEFF')).toBe(true);
  });
  it('does not export unavailable private data as a zero count', async () => {
    const csv = asterPublicCsv(await readAsterPublicHistory(request, deps(payload({ fills: null }))));
    expect(csv).toContain('"records_received","unavailable"');
  });
  it('rejects changed counts, synthetic fees and source identities in exports', async () => {
    const output = await readAsterPublicHistory(request, deps());
    expect(asterPublicResultSchema.safeParse({ ...output, recordsReceived: 0 }).success).toBe(false);
    expect(asterPublicResultSchema.safeParse({ ...output, records: [{ ...output.records[0], fee: '0' }] }).success).toBe(false);
    expect(asterPublicResultSchema.safeParse({ ...output, records: [{ ...output.records[0], sourceId: 'global-trade-id' }] }).success).toBe(false);
    expect(asterPublicRequestSchema.safeParse({ ...request, signature: 'not-allowed' }).success).toBe(false);
  });
});
