import { afterEach, describe, expect, it, vi } from 'vitest';
import * as native from './https-source-transport.server';
import { readDirectSpotHistoryRaw } from './direct-spot-history';
import { readRegionalSpotHistoryRaw } from './regional-spot-history.server';
import { readLimitedSpotHistoryRaw } from './limited-spot-history.server';

const NOW = Date.parse('2026-09-09T09:00:00Z');
const KEY = 'synthetic-routing-key', SECRET = 'synthetic-routing-secret';
const CASES = [
  ['binance-tr', 'https://www.binance.tr/open/v1/orders/trades', '/open/v1/common/symbols', 'X-MBX-APIKEY'],
  ['binance-th', 'https://api.binance.th/api/v1/userTrades', '/api/v1/exchangeInfo', 'X-MBX-APIKEY'],
  ['ourbit', 'https://api.ourbit.com/api/v3/myTrades', '/api/v3/exchangeInfo', 'X-OURBIT-APIKEY'],
  ['pionex', 'https://api.pionex.com/api/v1/trade/fills', '/api/v1/common/symbols', 'PIONEX-KEY'],
  ['max-exchange', 'https://max-api.maicoin.com/api/v3/wallet/spot/trades', '/api/v3/markets', 'X-MAX-ACCESSKEY'],
  ['okcoin-japan', 'https://api.okj.com/api/v5/trade/fills-history', '/api/v5/public/instruments', 'OK-ACCESS-KEY'],
  ['hashkey-exchange', 'https://api-pro.hashkey.com/api/v1/account/trades', '/api/v1/exchangeInfo', 'X-APIKEY'],
  ['korbit', 'https://api.digitalx.miraeasset.com/v2/myTrades', null, 'X-KAPI-KEY'],
  ['indodax', 'https://api.indodax.com/api/v2/myTrades', null, 'X-APIKEY'],
  ['koinbay', 'https://openapi.koinbay.com/sapi/v1/myTrades', '/sapi/v1/symbols', 'X-CH-APIKEY'],
] as const;
type Provider = typeof CASES[number][0];
type Dependencies = { fetch?: typeof globalThis.fetch; now?: () => number; requestBudget?: () => Promise<{ ok: boolean }> };
function request(exchangeSlug: Provider) {
  return {
    ownerId: '11111111-1111-4111-8111-111111111111', exchangeSlug,
    credentials: { apiKey: KEY, secret: SECRET, ...(exchangeSlug === 'okcoin-japan' ? { password: 'synthetic-passphrase' } : {}) },
    symbol: exchangeSlug === 'korbit' ? 'BTC/KRW' : exchangeSlug === 'indodax' ? 'BTC/IDR' : 'BTC/USDT',
    startDate: exchangeSlug === 'korbit' ? '2026-09-09' : '2026-09-08', endDate: exchangeSlug === 'korbit' ? '2026-09-09' : '2026-09-08',
    readOnlyConfirmation: true, ...(['hashkey-exchange', 'okcoin-japan'].includes(exchangeSlug) ? { accessConfirmation: true } : {}),
  };
}
function read(provider: Provider, deps: Dependencies = {}) {
  const dependencies = { now: () => NOW, requestBudget: async () => ({ ok: true }), ...deps };
  if (['max-exchange', 'okcoin-japan', 'hashkey-exchange'].includes(provider)) return readRegionalSpotHistoryRaw(request(provider), dependencies);
  if (['korbit', 'indodax', 'koinbay'].includes(provider)) return readLimitedSpotHistoryRaw(request(provider), dependencies);
  return readDirectSpotHistoryRaw(request(provider), dependencies);
}
function publicData(provider: Provider, padding = ''): unknown {
  if (provider === 'max-exchange') return [{ id: 'btcusdt', base_unit: 'btc', quote_unit: 'usdt', padding }];
  if (provider === 'okcoin-japan') return { code: '0', data: [{ instType: 'SPOT', instId: 'BTC-USDT', baseCcy: 'BTC', quoteCcy: 'USDT' }], padding };
  if (provider === 'hashkey-exchange') return { site: 'hk', symbols: [{ symbol: 'BTCUSDT', baseAsset: 'BTC', quoteAsset: 'USDT' }], padding };
  if (provider === 'binance-tr') return { code: 0, data: { list: [{ symbol: 'BTC_USDT', baseAsset: 'BTC', quoteAsset: 'USDT' }] }, padding };
  if (provider === 'pionex') return { result: true, data: { symbols: [{ symbol: 'BTC_USDT', baseCurrency: 'BTC', quoteCurrency: 'USDT', type: 'SPOT' }] }, padding };
  return { symbols: [{ symbol: 'BTCUSDT', baseAsset: 'BTC', quoteAsset: 'USDT' }], padding };
}
function history(provider: Provider) {
  if (provider === 'binance-tr') return { code: 0, data: { list: [] } };
  if (provider === 'pionex') return { result: true, data: { fills: [] } };
  if (provider === 'okcoin-japan') return { code: '0', data: [] };
  if (provider === 'korbit') return { success: true, data: [] };
  if (provider === 'indodax') return { data: [] };
  if (provider === 'koinbay') return { list: [] };
  return [];
}
function json(value: unknown) { return new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } }); }
function transports(provider: Provider, padding = '') {
  const item = CASES.find(row => row[0] === provider)!;
  const publicCalls: { url: URL; headers: Headers }[] = [], privateCalls: { url: URL; headers: Headers }[] = [];
  const publicFetch = vi.fn<typeof fetch>(async (url, init) => {
    const parsed = new URL(String(url));
    expect(parsed.pathname).toBe(item[2]); expect(parsed.searchParams.has('signature')).toBe(false);
    expect(parsed.href).not.toContain(KEY); expect(parsed.href).not.toContain(SECRET);
    publicCalls.push({ url: parsed, headers: new Headers(init?.headers) });
    return json(publicData(provider, padding));
  });
  vi.stubGlobal('fetch', publicFetch);
  const https = vi.spyOn(native, 'fetchSourceHttps').mockImplementation(async (url, init) => {
    const parsed = new URL(url); expect(parsed.origin + parsed.pathname).toBe(item[1]);
    privateCalls.push({ url: parsed, headers: new Headers(init?.headers) });
    expect(init).toMatchObject({ method: 'GET', cache: 'no-store', redirect: 'error' }); expect(init?.body).toBeUndefined();
    return json(history(provider));
  });
  return { publicFetch, https, publicCalls, privateCalls };
}
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('authenticated history transport routing', () => {
  it.each(CASES)('%s never exposes its signed history request to patched global fetch', async (provider, _endpoint, publicPath, keyHeader) => {
    const h = transports(provider); const result = await read(provider);
    expect(result.records).toHaveLength(0); expect(h.https).toHaveBeenCalledOnce(); expect(h.publicFetch).toHaveBeenCalledTimes(publicPath === null ? 0 : 1);
    expect(h.privateCalls[0].headers.get(keyHeader)).toBe(KEY);
    if (['binance-tr', 'binance-th', 'ourbit', 'hashkey-exchange', 'korbit'].includes(provider)) expect(h.privateCalls[0].url.searchParams.get('signature')).toMatch(/^[a-f0-9]{64}$/);
    else expect(['PIONEX-SIGNATURE', 'X-MAX-SIGNATURE', 'OK-ACCESS-SIGN', 'Sign', 'X-CH-SIGN'].some(header => h.privateCalls[0].headers.has(header))).toBe(true);
    // TH requires its API-key header on unsigned market metadata; the URL remains public and unsigned.
    if (provider === 'binance-th') expect(h.publicCalls[0].headers.get('X-MBX-APIKEY')).toBe(KEY);
    expect(JSON.stringify(result)).not.toContain(KEY); expect(JSON.stringify(result)).not.toContain(SECRET);
  });
  it.each(CASES)('%s keeps dependency-injected fetch for both request classes', async (provider, _endpoint, publicPath) => {
    const h = transports(provider); const injected = vi.fn<typeof fetch>(async url => new URL(String(url)).pathname === publicPath ? json(publicData(provider)) : json(history(provider)));
    expect((await read(provider, { fetch: injected })).records).toHaveLength(0);
    expect(injected).toHaveBeenCalledTimes(publicPath === null ? 1 : 2); expect(h.publicFetch).not.toHaveBeenCalled(); expect(h.https).not.toHaveBeenCalled();
  });
  it.each(['binance-tr', 'binance-th', 'ourbit', 'pionex', 'max-exchange', 'okcoin-japan', 'hashkey-exchange'] as const)('%s keeps public metadata above the native helper 3 MiB cap', async provider => {
    const h = transports(provider, 'x'.repeat(3 * 1024 * 1024 + 1));
    expect((await read(provider)).records).toHaveLength(0); expect(h.publicFetch).toHaveBeenCalledOnce(); expect(h.https).toHaveBeenCalledOnce();
  });
  it.each(['binance-tr', 'hashkey-exchange'] as const)('%s still rejects public metadata above its original 8 MiB limit', async provider => {
    const h = transports(provider, 'x'.repeat(8 * 1024 * 1024));
    await expect(read(provider)).rejects.toMatchObject({ code: 'response' }); expect(h.https).not.toHaveBeenCalled();
  });
  it.each(['ourbit', 'hashkey-exchange', 'korbit'] as const)('%s reports native timeout without retaining request details', async provider => {
    const h = transports(provider); h.https.mockRejectedValueOnce(new native.HttpsSourceTransportError('timeout'));
    const error = await read(provider).catch(value => value); expect(error.code).toBe('timeout'); expect(error.message).not.toContain(KEY); expect(error.cause).toBeUndefined();
    expect(h.https).toHaveBeenCalledOnce();
  });
  it.each(['ourbit', 'hashkey-exchange', 'korbit'] as const)('%s maps the native byte cap to its existing response/size failure', async provider => {
    const h = transports(provider); h.https.mockRejectedValueOnce(new native.HttpsSourceTransportError('size'));
    await expect(read(provider)).rejects.toMatchObject({ code: provider === 'korbit' ? 'size' : 'response' });
  });
  it.each(['ourbit', 'hashkey-exchange', 'korbit'] as const)('%s does not retry a failed native request through global fetch', async provider => {
    const h = transports(provider); h.https.mockRejectedValueOnce(new Error(`transport ${KEY} ${SECRET}`));
    const error = await read(provider).catch(value => value); expect(error.message).not.toContain(KEY); expect(error.message).not.toContain(SECRET); expect(error.cause).toBeUndefined();
    expect(h.https).toHaveBeenCalledOnce(); expect(h.publicFetch).toHaveBeenCalledTimes(provider === 'korbit' ? 0 : 1);
  });
});
