import { createHmac } from 'node:crypto';
import Papa from 'papaparse';
import { describe, expect, it, vi } from 'vitest';
import { readDirectSpotHistoryRaw, DirectSpotHistoryReadError } from './direct-spot-history';
import {
  directSpotHistoryCsv, directSpotHistoryJson, directSpotHistoryRequestSchema, directSpotHistoryResultSchema,
  directSpotHistoryTimeRange, type DirectSpotHistoryProvider, type DirectSpotHistoryRequest,
} from './direct-spot-history.types';

// Synthetic official-contract fixtures only. No private API or credential is used.
const NOW = Date.parse('2026-09-09T12:00:00Z');
const WHEN = Date.parse('2026-09-08T03:00:00Z');
const scope = { symbol: 'BTC/USDT', startDate: '2026-09-08', endDate: '2026-09-08' };
const input = (exchangeSlug: DirectSpotHistoryProvider): DirectSpotHistoryRequest => ({
  ...scope, exchangeSlug, ownerId: '00000000-0000-4000-8000-000000000001',
  credentials: { apiKey: 'synthetic-api-key', secret: 'synthetic-api-secret' }, readOnlyConfirmation: true,
});
const native = (provider: DirectSpotHistoryProvider) => provider === 'pionex' || provider === 'binance-tr' ? 'BTC_USDT' : 'BTCUSDT';
const info = (provider: DirectSpotHistoryProvider, override = {}) => ({
  symbol: native(provider), baseAsset: 'BTC', quoteAsset: 'USDT', baseCurrency: 'BTC', quoteCurrency: 'USDT', type: 'SPOT', ...override,
});
function metadata(provider: DirectSpotHistoryProvider, override = {}) {
  const row = info(provider, override);
  if (provider === 'binance-tr') return { code: 0, data: { list: [row] } };
  if (provider === 'pionex') return { result: true, data: { symbols: [row] } };
  return { symbols: [row] };
}
function trade(provider: DirectSpotHistoryProvider, override = {}) {
  return provider === 'pionex'
    ? { id: 'fill-1', orderId: 'order-1', symbol: 'BTC_USDT', side: 'BUY', role: 'TAKER', price: '100.00000000000000000001', size: '0.1', fee: '0.01', feeCoin: 'USDT', timestamp: WHEN, ...override }
    : { [provider === 'binance-tr' ? 'tradeId' : 'id']: 'fill-1', orderId: 'order-1', symbol: native(provider), price: '100.00000000000000000001', qty: '0.1', quoteQty: '10.000000000000000000001', commission: '0.01', commissionAsset: 'USDT', time: WHEN, isBuyer: provider === 'binance-tr' ? 1 : true, isMaker: false, ...override };
}
function envelope(provider: DirectSpotHistoryProvider, rows: unknown[]) {
  if (provider === 'binance-tr') return { code: 0, data: { list: rows } };
  if (provider === 'pionex') return { result: true, data: { fills: rows } };
  return rows;
}
const response = (value: unknown) => new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } });
function fake(provider: DirectSpotHistoryProvider, rows = [trade(provider)]) {
  const fetcher = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(response(metadata(provider)))
    .mockResolvedValueOnce(response(envelope(provider, rows)));
  return { fetch: fetcher, now: () => NOW };
}

describe('direct official private history requests', () => {
  it.each([
    ['binance-tr', 'https://www.binance.tr/open/v1/orders/trades', 'X-MBX-APIKEY'],
    ['binance-th', 'https://api.binance.th/api/v1/userTrades', 'X-MBX-APIKEY'],
    ['ourbit', 'https://api.ourbit.com/api/v3/myTrades', 'X-OURBIT-APIKEY'],
    ['pionex', 'https://api.pionex.com/api/v1/trade/fills', 'PIONEX-KEY'],
  ] as const)('signs %s against its exact fixed account-history endpoint', async (provider, endpoint, keyHeader) => {
    const deps = fake(provider);
    const result = await readDirectSpotHistoryRaw(input(provider), deps);
    expect(deps.fetch).toHaveBeenCalledTimes(2);
    const [requestUrl, options] = deps.fetch.mock.calls[1];
    const url = new URL(String(requestUrl));
    expect(`${url.origin}${url.pathname}`).toBe(endpoint);
    expect(url.searchParams.get('symbol')).toBe(native(provider));
    expect(url.searchParams.get('startTime')).toBe(String(Date.parse('2026-09-07T15:00:00Z')));
    expect(url.searchParams.get('endTime')).toBe(String(Date.parse('2026-09-08T14:59:59.999Z')));
    expect(url.searchParams.get('timestamp')).toBe(String(NOW));
    expect(options).toMatchObject({ method: 'GET', redirect: 'error', cache: 'no-store', headers: { [keyHeader]: 'synthetic-api-key' } });
    const signature = provider === 'pionex' ? (options?.headers as Record<string, string>)['PIONEX-SIGNATURE'] : url.searchParams.get('signature');
    url.searchParams.delete('signature');
    const query = url.searchParams.toString();
    const signed = provider === 'pionex' ? `GET${url.pathname}?${query}` : query;
    expect(signature).toBe(createHmac('sha256', 'synthetic-api-secret').update(signed).digest('hex'));
    expect(url.searchParams.get('limit')).toBe(provider === 'pionex' ? null : '100');
    expect(url.searchParams.get('recvWindow')).toBe(provider === 'pionex' ? null : '5000');
    expect(result).toMatchObject({ status: 'single-page', coverage: 'unverified', taxImport: false, permissionVerification: 'not-verified', connectorValidation: 'synthetic-only', economicValidation: 'unverified', recordsReceived: 1, recordsOutsideRange: 0 });
    expect(result.records[0]).toMatchObject({ id: 'fill-1', side: 'buy', price: '100.00000000000000000001', cost: provider === 'pionex' ? null : '10.000000000000000000001', fees: [{ currency: 'USDT', cost: '0.01' }], normalization: 'source-fields-unverified' });
    expect(JSON.stringify(result)).not.toContain('synthetic-api-key');
    expect(JSON.stringify(result)).not.toContain('synthetic-api-secret');
    expect(directSpotHistoryResultSchema.safeParse(result).success).toBe(true);
  });

  it('preserves raw numeric ID tokens larger than Number.MAX_SAFE_INTEGER', async () => {
    const deps = fake('binance-th');
    const raw = JSON.stringify(envelope('binance-th', [trade('binance-th')]))
      .replace('"id":"fill-1"', '"id":900719925474099312345')
      .replace('"orderId":"order-1"', '"orderId":900719925474099312346')
      .replace('"price":"100.00000000000000000001"', '"price":100.00000000000000000001');
    deps.fetch.mockReset().mockResolvedValueOnce(response(metadata('binance-th'))).mockResolvedValueOnce(new Response(raw, { headers: { 'content-type': 'application/json' } }));
    const [row] = (await readDirectSpotHistoryRaw(input('binance-th'), deps)).records;
    expect(row.id).toBe('900719925474099312345');
    expect(row.orderId).toBe('900719925474099312346');
    expect(row.price).toBe('100.00000000000000000001');
    expect(JSON.parse(row.rawJson)).toMatchObject({ id: row.id, orderId: row.orderId, price: row.price, time: String(WHEN) });
    expect(row.jsonNumberPaths).toEqual(expect.arrayContaining(['/id', '/orderId', '/price', '/time']));
  });

  it('preserves string leading zeros and equal fills without deduping self trades', async () => {
    const rows = [trade('pionex', { id: '000012345', orderId: '0009', role: 'TAKER' }), trade('pionex', { id: '000012345', orderId: '0009', role: 'MAKER' })];
    const result = await readDirectSpotHistoryRaw(input('pionex'), fake('pionex', rows));
    expect(result.records.map((row) => [row.row, row.id])).toEqual([[0, '000012345'], [1, '000012345']]);
    expect(result.records.map((row) => JSON.parse(row.rawJson).role)).toEqual(['TAKER', 'MAKER']);
  });

  it('does not emit arbitrary response fields, credentials, or error envelopes', async () => {
    const row = trade('ourbit', { debugKey: 'synthetic-api-key', accessToken: 'private-token', arbitrary: { password: 'p' } });
    const result = await readDirectSpotHistoryRaw(input('ourbit'), fake('ourbit', [row]));
    expect(result.records[0].rawJson).not.toMatch(/debugKey|accessToken|arbitrary|private-token|password/);
    await expect(readDirectSpotHistoryRaw(input('ourbit'), fake('ourbit', [trade('ourbit', { id: 'synthetic-api-key' })]))).rejects.toMatchObject({ code: 'response' });
  });

  it('reports records outside the selected range and preserves their page positions', async () => {
    const deps = fake('ourbit', [trade('ourbit', { time: WHEN - 3 * 86_400_000 }), trade('ourbit')]);
    const result = await readDirectSpotHistoryRaw(input('ourbit'), deps);
    expect(result).toMatchObject({ recordsReceived: 2, recordsOutsideRange: 1 });
    expect(result.records[0].row).toBe(1);
  });

  it('keeps a full page explicitly unverified and rejects an over-limit response', async () => {
    const result = await readDirectSpotHistoryRaw(input('pionex'), fake('pionex', Array.from({ length: 100 }, () => trade('pionex'))));
    expect(result.records).toHaveLength(100);
    expect(result.coverage).toBe('unverified');
    await expect(readDirectSpotHistoryRaw(input('pionex'), fake('pionex', Array.from({ length: 101 }, () => trade('pionex'))))).rejects.toMatchObject({ code: 'response' });
  });
});

describe('request, response and network boundaries', () => {
  it.each([
    { exchangeSlug: 'binance' }, { symbol: 'BTCUSDT' }, { symbol: 'BTC/USDT?url=https://evil.test' },
    { symbol: 'BTC/BTC' }, { readOnlyConfirmation: false }, { ownerId: 'anonymous' },
    { credentials: { apiKey: 'valid-key\r\nHeader: evil', secret: 'valid-secret' } },
    { credentials: { apiKey: 'valid-key', secret: 'valid-secret', password: 'unexpected' } },
    { url: 'https://evil.test' }, { params: { limit: 10_000 } },
  ])('rejects untrusted request fields before any fetch: %j', async (override) => {
    const deps = fake('ourbit');
    await expect(readDirectSpotHistoryRaw({ ...input('ourbit'), ...override }, deps)).rejects.toBeInstanceOf(DirectSpotHistoryReadError);
    expect(deps.fetch).not.toHaveBeenCalled();
  });

  it('requires past complete KST days and enforces Ourbit retention without silently clamping', async () => {
    expect(directSpotHistoryTimeRange({ ...scope, exchangeSlug: 'pionex', startDate: '2026-02-30' }, NOW)).toBeNull();
    for (const dates of [{ startDate: '2026-08-01', endDate: '2026-09-08' }, { startDate: '2026-09-09', endDate: '2026-09-09' }, { startDate: '2026-09-08', endDate: '2026-09-07' }]) {
      const deps = fake('pionex');
      await expect(readDirectSpotHistoryRaw({ ...input('pionex'), ...dates }, deps)).rejects.toMatchObject({ code: 'range' });
      expect(deps.fetch).not.toHaveBeenCalled();
    }
    const deps = fake('ourbit');
    await expect(readDirectSpotHistoryRaw({ ...input('ourbit'), startDate: '2026-08-10', endDate: '2026-08-10' }, deps)).rejects.toMatchObject({ code: 'retention' });
    expect(deps.fetch).not.toHaveBeenCalled();
  });

  it('does not send credentials to an unconfirmed or ambiguous market', async () => {
    for (const provider of ['ourbit', 'pionex'] as const) {
      const deps = fake(provider);
      deps.fetch.mockReset().mockResolvedValueOnce(response(metadata(provider, { baseAsset: 'WRONG', baseCurrency: 'WRONG' })));
      await expect(readDirectSpotHistoryRaw(input(provider), deps)).rejects.toMatchObject({ code: 'market' });
      expect(deps.fetch).toHaveBeenCalledTimes(1);
      expect(deps.fetch.mock.calls[0][1]?.headers).toEqual({ Accept: 'application/json' });
    }
    const deps = fake('pionex');
    deps.fetch.mockReset().mockResolvedValueOnce(response(metadata('pionex', { type: 'PERP' })));
    await expect(readDirectSpotHistoryRaw(input('pionex'), deps)).rejects.toMatchObject({ code: 'market' });
  });

  it.each([
    { symbol: 'ETHUSDT' }, { id: '' }, { orderId: null }, { isBuyer: 1 }, { time: '9007199254740993' },
    { price: 'NaN' }, { qty: undefined }, { commission: undefined }, { commissionAsset: null }, { quoteQty: '' },
  ])('rejects malformed official source rows rather than guessing fields: %j', async (override) => {
    await expect(readDirectSpotHistoryRaw(input('ourbit'), fake('ourbit', [trade('ourbit', override)]))).rejects.toMatchObject({ code: 'response' });
  });

  it('returns neutral errors for provider authentication, rate limit and network failures', async () => {
    for (const [status, code] of [[401, 'auth'], [403, 'auth'], [429, 'rate-limit'], [418, 'rate-limit'], [500, 'transport']] as const) {
      const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response('synthetic-api-secret', { status, headers: { 'Retry-After': '12' } }));
      await expect(readDirectSpotHistoryRaw(input('binance-tr'), { fetch: fetcher, now: () => NOW })).rejects.toMatchObject({ code, ...(code === 'rate-limit' ? { retryAt: NOW + 12_000 } : {}) });
      expect(fetcher).toHaveBeenCalledTimes(1);
    }
    const fetcher = vi.fn<typeof fetch>().mockRejectedValue(new Error('URL contains synthetic-api-key and synthetic-api-secret'));
    try { await readDirectSpotHistoryRaw(input('ourbit'), { fetch: fetcher, now: () => NOW }); } catch (error) {
      expect(String(error)).not.toMatch(/synthetic-api-key|synthetic-api-secret|URL contains/);
      expect((error as Error).cause).toBeUndefined();
    }
  });

  it('refuses redirects and honors caller cancellation even when fetch ignores abort', async () => {
    const redirected = response(metadata('ourbit'));
    Object.defineProperty(redirected, 'redirected', { value: true });
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(redirected);
    await expect(readDirectSpotHistoryRaw(input('ourbit'), { fetch: fetcher, now: () => NOW })).rejects.toMatchObject({ code: 'transport' });
    const controller = new AbortController();
    const hanging = vi.fn<typeof fetch>().mockImplementation(() => new Promise(() => undefined));
    const pending = readDirectSpotHistoryRaw(input('ourbit'), { fetch: hanging, now: () => NOW, signal: controller.signal });
    controller.abort();
    await expect(pending).rejects.toMatchObject({ code: 'timeout' });
  });

  it('bounds streaming bodies and rejects malformed or unsafe JSON', async () => {
    for (const body of ['<html>bad</html>', '{"__proto__":{"polluted":true}}', '{', JSON.stringify({ code: 401, message: 'synthetic-api-secret' })]) {
      const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(body, { headers: { 'content-type': 'application/json' } }));
      await expect(readDirectSpotHistoryRaw(input('binance-tr'), { fetch: fetcher, now: () => NOW })).rejects.toMatchObject({ code: 'response' });
    }
    const deps = fake('ourbit');
    deps.fetch.mockReset().mockResolvedValueOnce(response(metadata('ourbit'))).mockResolvedValueOnce(new Response('x'.repeat(2 * 1024 * 1024 + 1), { headers: { 'content-type': 'application/json' } }));
    await expect(readDirectSpotHistoryRaw(input('ourbit'), deps)).rejects.toMatchObject({ code: 'response' });
    expect({}.hasOwnProperty('polluted')).toBe(false);
  });

  it('checks the shared provider budget before each request and never retries', async () => {
    const deps = fake('ourbit');
    const requestBudget = vi.fn().mockResolvedValueOnce({ ok: true }).mockResolvedValueOnce({ ok: false, reset: NOW + 60_000 });
    await expect(readDirectSpotHistoryRaw(input('ourbit'), { ...deps, requestBudget })).rejects.toMatchObject({ code: 'rate-limit', retryAt: NOW + 60_000 });
    expect(deps.fetch).toHaveBeenCalledTimes(1);
    expect(requestBudget.mock.calls).toEqual([['direct:ourbit'], ['direct:ourbit']]);
  });
});

describe('evidence exports', () => {
  it('binds the credential fingerprint to user, provider and key, never the secret', async () => {
    const a = await readDirectSpotHistoryRaw(input('ourbit'), fake('ourbit'));
    const b = await readDirectSpotHistoryRaw({ ...input('ourbit'), ownerId: '00000000-0000-4000-8000-000000000002' }, fake('ourbit'));
    const c = await readDirectSpotHistoryRaw({ ...input('ourbit'), credentials: { ...input('ourbit').credentials, secret: 'rotated-secret' } }, fake('ourbit'));
    expect(a.credentialFingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect(a.credentialFingerprint).not.toBe(b.credentialFingerprint);
    expect(a.credentialFingerprint).toBe(c.credentialFingerprint);
  });

  it('preserves JSON evidence and prevents numeric precision loss/formulas in CSV', async () => {
    const result = await readDirectSpotHistoryRaw(input('pionex'), fake('pionex', [trade('pionex', { id: '=HYPERLINK("https://example.com")', orderId: '0009007199254740993' })]));
    const restored = JSON.parse(directSpotHistoryJson(result));
    expect(restored).toEqual(result);
    const data = Papa.parse<string[]>(directSpotHistoryCsv(result)).data;
    const header = data.findIndex((row) => row[0] === 'row');
    expect(data[header + 1][1]).toBe('\'=HYPERLINK("https://example.com")');
    expect(data[header + 1][2]).toBe("'0009007199254740993");
    expect(data[header + 1][8]).toBe('');
    expect(data.some((row) => row[0] === 'coverage' && row[1] === 'unverified')).toBe(true);
    expect(() => directSpotHistoryJson({ ...result, taxImport: true } as unknown as typeof result)).toThrow();
    expect(directSpotHistoryResultSchema.safeParse({ ...result, adapterId: 'direct:ourbit' }).success).toBe(false);
    expect(directSpotHistoryRequestSchema.safeParse(input('pionex')).success).toBe(true);
  });
});
