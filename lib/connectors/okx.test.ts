import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHmac } from 'node:crypto';
vi.mock('server-only', () => ({}));
vi.mock('node:timers/promises', () => ({ setTimeout: vi.fn(async () => undefined) }));
vi.mock('@/lib/rate-limit', () => ({ checkRateLimit: vi.fn(async () => ({ ok: true })), getExchangeRequestRateLimit: vi.fn(() => ({})) }));
import { checkRateLimit } from '@/lib/rate-limit';
import { importOkxSpotTrades, okxDecimal, okxTotal, signOkx } from './okx';
import { okxTimeRange } from './okx-input';

const NOW = Date.parse('2026-09-09T12:00:00Z');
const scope = { symbol: 'BTC-USDT' as const, startDate: '2026-09-01', endDate: '2026-09-02' };
const range = okxTimeRange(scope, NOW)!;
const input = { ...range, symbol: scope.symbol, ownerId: 'a13e6b70-e0af-4ab1-9764-60b69dc04a86',
  apiKey: 'synthetic-key-123456', apiSecret: 'synthetic-secret-1234567890', passphrase: 'Synthetic-Pass-123' };
const config = { uid: '123456', mainUid: '123456', perm: 'read_only', acctLv: '1', type: '0' };
const instrument = { instType: 'SPOT', instId: 'BTC-USDT', baseCcy: 'BTC', quoteCcy: 'USDT', state: 'live' };
const fill = (n = 1) => ({ instType: 'SPOT', instId: 'BTC-USDT', tradeId: String(n), ordId: '500', billId: String(10000 - n),
  subType: '1', side: 'buy', fillSz: '0.1', fillPx: '0.2', fee: '-0.001', feeCcy: 'BTC', fillPnl: '0',
  fillTime: String(range.startTime + n), ts: String(range.startTime + n), execType: 'T', tradeQuoteCcy: 'USDT' });
const order = { instType: 'SPOT', instId: 'BTC-USDT', ordId: '500', side: 'buy', tdMode: 'cash', category: 'normal',
  ordType: 'limit', state: 'filled', accFillSz: '100', rebate: '0', tradeQuoteCcy: 'USDT', algoId: '', source: '' };
const envelope = (data: unknown) => Response.json({ code: '0', msg: '', data });
type Options = { rows?: unknown[]; config?: Record<string, unknown>; finalConfig?: Record<string, unknown>;
  instrument?: Record<string, unknown>; order?: Record<string, unknown>; finalHead?: unknown[];
  page?: (after: string | null) => unknown[]; response?: (url: URL, call: number) => Response | undefined };
function provider(options: Options = {}) {
  let heads = 0, configs = 0;
  const rows = options.rows ?? [fill()];
  const fetcher = vi.fn(async (raw: string | URL | Request, _init?: RequestInit) => {
    const url = new URL(String(raw));
    const special = options.response?.(url, fetcher.mock.calls.length);
    if (special) return special;
    if (url.pathname.endsWith('/config')) return envelope([++configs === 1 ? options.config ?? config : options.finalConfig ?? options.config ?? config]);
    if (url.pathname.endsWith('/instruments')) return envelope([options.instrument ?? instrument]);
    if (url.pathname.endsWith('/order')) return envelope([options.order ?? order]);
    if (url.pathname.endsWith('/fills-history')) {
      const after = url.searchParams.get('after');
      if (!after && ++heads > 1 && options.finalHead) return envelope(options.finalHead);
      if (options.page) return envelope(options.page(after));
      if (!after) return envelope(rows.slice(0, 100));
      const index = rows.findIndex((row) => (row as { billId: string }).billId === after);
      return envelope(rows.slice(index + 1, index + 101));
    }
    throw new Error('unexpected request');
  });
  vi.stubGlobal('fetch', fetcher);
  return fetcher;
}
beforeEach(() => { vi.clearAllMocks(); vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(NOW); vi.mocked(checkRateLimit).mockResolvedValue({ ok: true, limit: 100, remaining: 99, reset: 0 }); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe('OKX decimal and date contracts', () => {
  it('signs the entire fixed request path with raw UTF8 secret, not decoded base64', () => {
    const timestamp = '2026-09-09T12:00:00.000Z', path = '/api/v5/trade/fills-history?instId=BTC-USDT&after=123';
    expect(signOkx(timestamp, path, Buffer.from(input.apiSecret))).toBe(createHmac('sha256', input.apiSecret).update(timestamp + 'GET' + path).digest('base64'));
  });
  it('multiplies decimals before conversion: 0.1 × 0.2 is 0.02', () => {
    expect(okxTotal('0.1', '0.2')).toBe(0.02); expect(okxTotal('0.00192834', '51858')).toBe(99.99985572);
    expect(okxTotal('2.00', '50.000')).toBe(100); expect(okxTotal('0', '1')).toBe(0);
  });
  it.each(['0.123456789012345678', '1000000000000001', '1e-8', '', '-1', 'NaN'])('rejects irreversible ledger precision or invalid decimal %s', (value) => expect(() => okxDecimal(value)).toThrow());
  it('rejects precision lost only by multiplication', () => expect(() => okxTotal('1.23456789', '1.23456789')).toThrow());
  it('uses inclusive KST day boundaries and at least 72 elapsed hours', () => {
    expect(range.startTime).toBe(Date.parse('2026-08-31T15:00:00Z')); expect(range.endTime).toBe(Date.parse('2026-09-02T14:59:59.999Z'));
    const boundary = range.endTime + 72 * 3_600_000;
    expect(okxTimeRange(scope, boundary)).not.toBeNull(); expect(okxTimeRange(scope, boundary - 1)).toBeNull();
  });
  it.each([{ startDate: '2026-08-01' }, { startDate: '2026-09-03' }, { endDate: '2026-09-09' }, { endDate: '2026-09-08' }, { endDate: '2026-09-31' }, { startDate: '2026-08-25', endDate: '2026-09-02' }])('rejects unsupported date interval', (change) => expect(okxTimeRange({ ...scope, ...change }, NOW)).toBeNull());
});

describe('OKX synthetic transport and normalization (no actual account calls)', () => {
  it('imports validated BUY/SELL with exact total and separate fee currency', async () => {
    const fetcher = provider(); const result = await importOkxSpotTrades(input);
    expect(result.transactions[0]).toMatchObject({ type: 'BUY', amount: 0.1, pricePerUnit: 0.2, total: 0.02, fee: 0.001, feeCurrency: 'BTC', quoteCurrency: 'USDT', exchange: 'OKX', source: { kind: 'api', tradeId: '1', orderId: '500', market: 'BTC/USDT' } });
    expect(result.timing).toEqual({ fillStart: range.startTime + 1, fillEnd: range.startTime + 1, outOfRangeFillCount: 0 });
    expect(fetcher).toHaveBeenCalledTimes(7);
    for (const [raw, init] of fetcher.mock.calls) {
      const url = new URL(String(raw)); expect(url.origin).toBe('https://openapi.okx.com');
      expect(init).toMatchObject({ method: 'GET', cache: 'no-store', redirect: 'error' });
      expect(url.search).not.toContain('subType');
      if (url.pathname.endsWith('/instruments')) expect(init?.headers).toBeUndefined();
      else {
        const headers = init?.headers as Record<string, string>;
        expect(headers['OK-ACCESS-SIGN']).toBe(signOkx(headers['OK-ACCESS-TIMESTAMP'], url.pathname + url.search, Buffer.from(input.apiSecret)));
        expect(headers['OK-ACCESS-PASSPHRASE']).toBe(input.passphrase);
      }
    }
    provider({ rows: [{ ...fill(), side: 'sell', subType: '2', feeCcy: 'USDT', fee: '0' }], order: { ...order, side: 'sell', state: 'canceled' } });
    expect((await importOkxSpotTrades(input)).transactions[0]).toMatchObject({ type: 'SELL', fee: 0, feeCurrency: 'USDT' });
  });
  it('keeps fillTime outside generation dates and reports the difference', async () => {
    provider({ rows: [{ ...fill(), fillTime: String(range.startTime - 86400000) }] });
    const result = await importOkxSpotTrades(input);
    expect(result.transactions).toHaveLength(1); expect(result.transactions[0].date.getTime()).toBe(range.startTime - 86400000);
    expect(result.timing).toMatchObject({ fillStart: range.startTime - 86400000, outOfRangeFillCount: 1 });
  });
  it('always requests the empty terminal page, including after a short page', async () => {
    const fetcher = provider({ rows: Array.from({ length: 101 }, (_, index) => fill(index + 1)) });
    expect((await importOkxSpotTrades(input)).transactions).toHaveLength(101);
    const pages = fetcher.mock.calls.map(([url]) => new URL(String(url))).filter((url) => url.pathname.endsWith('/fills-history'));
    expect(pages.map((url) => url.searchParams.get('after'))).toEqual([null, '9900', '9899', null]);
    expect(pages.every((url) => url.searchParams.get('begin') === String(range.startTime) && url.searchParams.get('end') === String(range.endTime))).toBe(true);
  });
  it('allows exactly 200 fills and refuses 201 without partial results', async () => {
    provider({ rows: Array.from({ length: 200 }, (_, index) => fill(index + 1)) });
    expect((await importOkxSpotTrades(input)).transactions).toHaveLength(200);
    provider({ rows: Array.from({ length: 201 }, (_, index) => fill(index + 1)) });
    await expect(importOkxSpotTrades(input)).rejects.toMatchObject({ code: 'incomplete' });
  });
  it('rejects 51 orders before making order calls', async () => {
    const fetcher = provider({ rows: Array.from({ length: 51 }, (_, index) => ({ ...fill(index + 1), ordId: String(500 + index) })) });
    await expect(importOkxSpotTrades(input)).rejects.toMatchObject({ code: 'incomplete' });
    expect(fetcher.mock.calls.some(([url]) => String(url).includes('/trade/order'))).toBe(false);
  });
  it.each([{ tradeId: '1' }, { billId: '9999' }, { billId: '10001' }])('rejects duplicate IDs or cursor order regression', async (change) => {
    provider({ rows: [fill(1), { ...fill(2), ...change }] }); await expect(importOkxSpotTrades(input)).rejects.toMatchObject({ code: 'incomplete' });
  });
  it('rejects a provider that repeats the same page', async () => {
    provider({ page: () => [fill()] }); await expect(importOkxSpotTrades(input)).rejects.toMatchObject({ code: 'incomplete' });
  });
  it('detects changed head but permits identical ID/value rows reordered on recheck', async () => {
    provider({ finalHead: [{ ...fill(), fee: '-0.002' }] }); await expect(importOkxSpotTrades(input)).rejects.toMatchObject({ code: 'incomplete' });
    provider({ rows: [fill(), fill(2)], finalHead: [fill(2), fill()] }); expect((await importOkxSpotTrades(input)).transactions).toHaveLength(2);
  });
  it.each([{ perm: 'read_only,trade' }, { perm: 'read_only,withdraw' }, { perm: '' }])('rejects keys with unknown or write permissions', async (change) => {
    provider({ config: { ...config, ...change } }); await expect(importOkxSpotTrades(input)).rejects.toMatchObject({ code: 'read_only' });
  });
  it.each([{ uid: '999' }, { acctLv: '2' }, { type: '1', mainUid: '999' }, { perm: 'trade' }])('rejects identity/mode/permission changes at final check', async (change) => {
    provider({ finalConfig: { ...config, ...change } }); await expect(importOkxSpotTrades(input)).rejects.toThrow();
  });
  it('keys rotate without changing own UID identity, siblings and owners stay separate', async () => {
    provider(); const first = (await importOkxSpotTrades(input)).transactions[0];
    provider(); const rotated = (await importOkxSpotTrades({ ...input, apiKey: 'another-synthetic-key' })).transactions[0];
    expect(first.source?.accountId).toBe(rotated.source?.accountId); expect(first.id).toBe(rotated.id);
    provider({ config: { ...config, uid: '999', type: '1' } }); const sibling = (await importOkxSpotTrades(input)).transactions[0];
    expect(sibling.source?.accountId).not.toBe(first.source?.accountId);
    provider(); const other = (await importOkxSpotTrades({ ...input, ownerId: 'ac374f68-30f4-4d21-8aba-cee88e33494e' })).transactions[0];
    expect(other.source?.accountId).not.toBe(first.source?.accountId);
  });
  it.each([{ instType: 'MARGIN' }, { instId: 'ETH-USDT' }, { fee: '0.00001' }, { fee: '' }, { fee: null }, { fee: undefined }, { feeCcy: 'OKB' }, { fillPnl: '1' }, { tradeId: '-1' }, { subType: '100' }, { subType: '2' }, { execType: 'X' }, { tradeQuoteCcy: 'USD' }, { ts: String(range.endTime + 1) }, { fillTime: String(NOW + 1) }, { fillSz: '0' }, { fillPx: '0' }, { fee: '-0.123456789012345678' }])('refuses an unsupported fill instead of filtering it out', async (change) => {
    provider({ rows: [{ ...fill(), ...change }] }); await expect(importOkxSpotTrades(input)).rejects.toThrow();
  });
  it.each([{ tdMode: 'cross' }, { category: 'twap' }, { category: 'auto_conversion' }, { state: 'live' }, { ordId: '501' }, { side: 'sell' }, { algoId: '123' }, { source: '7' }, { rebate: '0.01' }, { rebate: '-0.01' }, { rebate: null }, { rebate: undefined }, { rebate: 0 }, { accFillSz: '0.09' }])('refuses unsupported or incomplete orders', async (change) => {
    provider({ order: { ...order, ...change } }); await expect(importOkxSpotTrades(input)).rejects.toThrow();
  });
  it('sums selected fills exactly against cumulative base quantity, accepts a period subset', async () => {
    provider({ rows: [fill(), fill(2)], order: { ...order, accFillSz: '0.2' } }); expect((await importOkxSpotTrades(input)).transactions).toHaveLength(2);
    provider({ rows: [fill(), fill(2)], order: { ...order, accFillSz: '0.19999999999999999' } }); await expect(importOkxSpotTrades(input)).rejects.toThrow();
    provider({ order: { ...order, accFillSz: '0.3' } }); expect((await importOkxSpotTrades(input)).transactions).toHaveLength(1);
  });
  it('maker sell requires an explicit zero rebate; ordinary taker no-rebate may be blank', async () => {
    provider({ order: { ...order, rebate: '' } }); expect((await importOkxSpotTrades(input)).transactions).toHaveLength(1);
    const sale = { ...fill(), side: 'sell', subType: '2', execType: 'M', feeCcy: 'USDT' };
    provider({ rows: [sale], order: { ...order, side: 'sell', rebate: '' } }); await expect(importOkxSpotTrades(input)).rejects.toMatchObject({ code: 'type' });
    provider({ rows: [sale], order: { ...order, side: 'sell', rebate: '0.000' } }); expect((await importOkxSpotTrades(input)).transactions).toHaveLength(1);
  });
  it('an empty response still rechecks head and account and has null fill range', async () => {
    const fetcher = provider({ rows: [] }); expect(await importOkxSpotTrades(input)).toEqual({ transactions: [], timing: { fillStart: null, fillEnd: null, outOfRangeFillCount: 0 } });
    expect(fetcher).toHaveBeenCalledTimes(5);
    provider({ rows: [], finalConfig: { ...config, uid: '999' } }); await expect(importOkxSpotTrades(input)).rejects.toThrow();
  });
  it.each([401, 403, 418, 429, 500])('returns only safe errors for HTTP %s', async (status) => {
    provider({ response: () => new Response(input.apiSecret, { status, headers: { 'retry-after': '120' } }) });
    try { await importOkxSpotTrades(input); expect.unreachable(); } catch (error) {
      expect(String(error)).not.toContain(input.apiSecret);
      expect(error).toMatchObject({ code: status === 401 ? 'credentials' : status === 403 ? 'access_denied' : status === 500 ? 'unavailable' : 'rate_limit' });
      if (status === 429) expect(error).toMatchObject({ retryAt: NOW + 120000 });
    }
  });
  it.each(['50011', '50013', '50102', '99999'])('handles OKX error envelopes returned with HTTP200 without echo', async (code) => {
    provider({ response: () => Response.json({ code, msg: input.passphrase, data: [] }) });
    await expect(importOkxSpotTrades(input)).rejects.not.toThrow(input.passphrase);
  });
  it('bounds declared and streaming response size, invalid encoding and malformed JSON', async () => {
    for (const response of [new Response('{}', { headers: { 'content-length': String(512 * 1024 + 1) } }), new Response('x'.repeat(512 * 1024 + 1)), new Response(new Uint8Array([0xff])), new Response('{')]) {
      provider({ response: () => response }); await expect(importOkxSpotTrades(input)).rejects.toMatchObject({ code: 'incomplete' });
    }
  });
  it('stops on the total deadline and rate gate before returning any results', async () => {
    provider({ response: (_url, call) => { if (call === 4) vi.setSystemTime(NOW + 40001); return undefined; } });
    await expect(importOkxSpotTrades(input)).rejects.toMatchObject({ code: 'timeout' });
    vi.setSystemTime(NOW); const fetcher = provider(); vi.mocked(checkRateLimit).mockResolvedValue({ ok: false, limit: 1, remaining: 0, reset: 0 });
    await expect(importOkxSpotTrades(input)).rejects.toMatchObject({ code: 'rate_limit' }); expect(fetcher).not.toHaveBeenCalled();
  });
  it('maps aborted requests safely and rejects credential injection before requests', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new DOMException(input.apiSecret, 'AbortError'); }));
    await expect(importOkxSpotTrades(input)).rejects.toMatchObject({ code: 'timeout' });
    const fetcher = provider(); await expect(importOkxSpotTrades({ ...input, passphrase: 'test\r\nheader' })).rejects.toMatchObject({ code: 'credentials' }); expect(fetcher).not.toHaveBeenCalled();
  });
});
