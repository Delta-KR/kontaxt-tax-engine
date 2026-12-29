import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('./https-source-transport.server', async importOriginal => ({
  ...await importOriginal<typeof import('./https-source-transport.server')>(), fetchSourceHttps: vi.fn(),
}));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: vi.fn(async () => ({ ok: true })),
  getExchangeRequestRateLimit: () => ({}), getBinanceFundingRateLimit: () => ({}),
}));
import { fetchSourceHttps, HttpsSourceTransportError } from './https-source-transport.server';
import { readBiconomyHotcoinHistoryRaw } from './biconomy-hotcoin-history.server';
import { readExtendedSpotHistoryRaw } from './extended-spot-history.server';
import { importBinanceSpotTrades } from './binance';
import { readBinanceFunding } from './binance-funding.server';
import { fundingPermissions } from '@/lib/testing/binance-funding-fixtures';

const NOW = Date.parse('2026-09-09T09:00:00Z');
const input = () => ({
  ownerId: '11111111-1111-4111-8111-111111111111', symbol: 'BTC/USDT',
  startDate: '2026-09-08', endDate: '2026-09-08',
  credentials: { apiKey: 'synthetic-api-key', secret: 'synthetic-api-secret' },
  readOnlyConfirmation: true,
});
const binanceInput = () => ({
  ...input(), apiKey: 'synthetic-api-key', apiSecret: 'synthetic-api-secret',
  symbol: 'BTCUSDT', coin: 'BTC', startTime: NOW - 86_400_000, endTime: NOW - 1,
});
const dependencies = { now: () => NOW, requestBudget: async () => ({ ok: true }) };
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), {
  status, headers: { 'content-type': 'application/json' },
});
const native = vi.mocked(fetchSourceHttps);
beforeEach(() => {
  native.mockReset().mockImplementation(async () => json({}, 401));
  vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('Unexpected Next/global fetch'); }));
});
afterEach(() => { vi.unstubAllGlobals(); });

describe('credentialed source transport isolation', () => {
  it.each(['biconomy', 'hotcoin-global'] as const)('%s never puts a private request into Next fetch instrumentation', async exchangeSlug => {
    await expect(readBiconomyHotcoinHistoryRaw({ ...input(), exchangeSlug }, dependencies))
      .rejects.toMatchObject({ code: 'credentials' });
    expect(globalThis.fetch).not.toHaveBeenCalled();
    expect(native).toHaveBeenCalledTimes(1);
    const url = new URL(native.mock.calls[0][0]);
    if (exchangeSlug === 'hotcoin-global') {
      expect(url.searchParams.get('AccessKeyId')).toBe('synthetic-api-key');
      expect(url.searchParams.get('Signature')).toBeTruthy();
    } else expect(url.hostname).toBe('api.biconomy.com');
  });
  it('keeps Echobit signed history out of global fetch', async () => {
    await expect(readExtendedSpotHistoryRaw({ ...input(), exchangeSlug: 'echobit' }, dependencies))
      .rejects.toMatchObject({ code: 'credentials' });
    expect(globalThis.fetch).not.toHaveBeenCalled();
    const url = new URL(native.mock.calls[0][0]);
    expect(url.pathname).toBe('/uapi/spot/v1/order/history/trades');
    expect(url.searchParams.get('signature')).toBeTruthy();
  });
  it('keeps existing dependency-injected fetch mocks for either native source reader', async () => {
    const fetch = vi.fn(async () => json({}, 401));
    await expect(readBiconomyHotcoinHistoryRaw({ ...input(), exchangeSlug: 'hotcoin-global' }, { ...dependencies, fetch }))
      .rejects.toMatchObject({ code: 'credentials' });
    await expect(readExtendedSpotHistoryRaw({ ...input(), exchangeSlug: 'echobit' }, { ...dependencies, fetch }))
      .rejects.toMatchObject({ code: 'credentials' });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(native).not.toHaveBeenCalled();
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });
  it('keeps Bitunix public market discovery on its existing transport and private requests on HTTPS', async () => {
    vi.mocked(globalThis.fetch).mockResolvedValue(json({ code: 0, data: [{ base: 'BTC', quote: 'USDT', symbol: 'btcusdt' }] }));
    await expect(readExtendedSpotHistoryRaw({ ...input(), exchangeSlug: 'bitunix' }, dependencies))
      .rejects.toMatchObject({ code: 'credentials' });
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    const [url, init] = vi.mocked(globalThis.fetch).mock.calls[0];
    expect(new URL(String(url)).pathname).toBe('/api/spot/v1/common/coin_pair/list');
    expect(new Headers(init?.headers).has('api-key')).toBe(false);
    expect(native).toHaveBeenCalledTimes(1);
  });
  it('uses HTTPS for all Binance permission/account/trade reads and preserves public metadata fetch', async () => {
    native.mockImplementation(async value => {
      const url = new URL(value);
      if (url.pathname.endsWith('apiRestrictions')) return json(fundingPermissions);
      if (url.pathname.endsWith('account')) return json({ uid: '123456' });
      return json([]);
    });
    vi.mocked(globalThis.fetch).mockResolvedValue(json({ symbols: [{ symbol: 'BTCUSDT', baseAsset: 'BTC', quoteAsset: 'USDT' }] }));
    expect(await importBinanceSpotTrades(binanceInput())).toEqual([]);
    expect(native).toHaveBeenCalledTimes(3);
    for (const [value] of native.mock.calls) expect(new URL(value).searchParams.get('signature')).toBeTruthy();
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    const [publicUrl, init] = vi.mocked(globalThis.fetch).mock.calls[0];
    expect(new URL(String(publicUrl)).pathname).toBe('/api/v3/exchangeInfo');
    expect(new URL(String(publicUrl)).searchParams.has('signature')).toBe(false);
    expect(init?.headers).toBeUndefined();
  });
  it('uses HTTPS for all four Binance funding reads', async () => {
    native.mockImplementation(async value => {
      const url = new URL(value);
      if (url.pathname.endsWith('apiRestrictions')) return json(fundingPermissions);
      if (url.pathname.endsWith('account')) return json({ uid: '123456' });
      return json([]);
    });
    const result = await readBinanceFunding(binanceInput());
    expect(result.deposits.records).toEqual([]);
    expect(result.withdrawals.records).toEqual([]);
    expect(globalThis.fetch).not.toHaveBeenCalled();
    expect(native).toHaveBeenCalledTimes(4);
    for (const [value] of native.mock.calls) expect(new URL(value).searchParams.get('signature')).toBeTruthy();
  });
  it.each(['size', 'timeout', 'transport', 'unavailable'] as const)('preserves fixed public error categories for native %s failures', async code => {
    native.mockRejectedValue(new HttpsSourceTransportError(code));
    await expect(readBiconomyHotcoinHistoryRaw({ ...input(), exchangeSlug: 'hotcoin-global' }, dependencies))
      .rejects.toMatchObject({ code });
    await expect(readExtendedSpotHistoryRaw({ ...input(), exchangeSlug: 'echobit' }, dependencies))
      .rejects.toMatchObject({ code });
    await expect(importBinanceSpotTrades(binanceInput()))
      .rejects.toMatchObject({ code: code === 'size' ? 'too_large' : code === 'timeout' ? 'timeout' : 'unavailable' });
    await expect(readBinanceFunding(binanceInput()))
      .rejects.toMatchObject({ code: code === 'size' ? 'size' : code === 'timeout' ? 'timeout' : 'unavailable' });
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });
});
