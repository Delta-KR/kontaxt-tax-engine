import { createHmac } from 'node:crypto';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
vi.mock('server-only', () => ({}));
vi.mock('./https-source-transport.server', async importOriginal => ({
  ...await importOriginal<typeof import('./https-source-transport.server')>(), fetchSourceHttps: vi.fn(),
}));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: vi.fn(async () => ({ ok: true })),
  getExchangeRequestRateLimit: vi.fn(() => ({})),
}));
import { checkRateLimit } from '@/lib/rate-limit';
import { importBinanceSpotTrades } from './binance';
import { fetchSourceHttps } from './https-source-transport.server';
import { binanceScopeSchema, binanceTimeRange, DAY_MS } from './binance-input';

const T = Date.parse('2026-08-01T00:00:00Z');
const input = {
  apiKey: 'testOnlyApiKey123456', apiSecret: 'testOnlySecret123456',
  ownerId: 'a13e6b70-e0af-4ab1-9764-60b69dc04a86', symbol: 'BTCUSDT', startTime: T, endTime: T + DAY_MS - 1,
};
const readOnly = {
  enableReading: true, enableFixReadOnly: true, ipRestrict: false,
  enableWithdrawals: false, enableInternalTransfer: false, enableMargin: false,
  enableFutures: false, permitsUniversalTransfer: false, enableVanillaOptions: false,
  enableFixApiTrade: false, enableSpotAndMarginTrading: false, enablePortfolioMarginTrading: false,
};
const trade = (changes = {}) => ({
  symbol: 'BTCUSDT', id: 123, orderId: 45, price: '60000.12345678', qty: '0.10000000',
  quoteQty: '6000.01234567', commission: '0.00000300', commissionAsset: 'BNB',
  time: T + 123, isBuyer: true, ...changes,
});
let calls: Array<{ url: URL; init?: RequestInit }>;
let responder: (url: URL) => Response | Promise<Response>;
const json = (data: unknown, init?: ResponseInit) => new Response(JSON.stringify(data), { status: 200, ...init });
function defaults(url: URL): Response {
  if (url.pathname.endsWith('apiRestrictions')) return json(readOnly);
  if (url.pathname.endsWith('account')) return json({ uid: 354937868, canTrade: true, canWithdraw: true });
  if (url.pathname.endsWith('exchangeInfo')) return json({ symbols: [{ symbol: 'BTCUSDT', baseAsset: 'BTC', quoteAsset: 'USDT' }] });
  return json([trade()]);
}
beforeEach(() => {
  calls = [];
  responder = defaults;
  vi.mocked(checkRateLimit).mockResolvedValue({ ok: true, remaining: 99, limit: 100, reset: 0 });
  const syntheticTransport = vi.fn(async (url: string, init?: RequestInit) => {
    const parsed = new URL(url); calls.push({ url: parsed, init }); return responder(parsed);
  });
  vi.stubGlobal('fetch', syntheticTransport);
  vi.mocked(fetchSourceHttps).mockReset().mockImplementation(syntheticTransport);
});
afterEach(() => vi.unstubAllGlobals());

describe('Binance one-shot spot import', () => {
  it('signs only fixed-origin reads, leaves the public symbol lookup unauthenticated, preserves UTC fills and fee currency', async () => {
    const [tx] = await importBinanceSpotTrades(input);
    expect(tx).toMatchObject({ date: new Date(T + 123), type: 'BUY', coin: 'BTC', amount: 0.1,
      total: 6000.01234567, fee: 0.000003, feeCurrency: 'BNB', quoteCurrency: 'USDT',
      source: { kind: 'api', tradeId: '123', orderId: '45', market: 'BTC/USDT' } });
    expect(tx.source?.accountId).toMatch(/^[a-f0-9]{64}$/);
    expect(tx.id).toHaveLength(64);
    expect(tx.isSwap).toBeUndefined();
    for (const { url, init } of calls) {
      expect(url.origin).toBe('https://api.binance.com');
      expect(init).toMatchObject({ method: 'GET', cache: 'no-store', redirect: 'error' });
      if (url.pathname.endsWith('exchangeInfo')) {
        expect(init?.headers).toBeUndefined();
        expect(url.searchParams.has('signature')).toBe(false);
      } else {
        expect(init?.headers).toEqual({ 'X-MBX-APIKEY': input.apiKey });
        const signature = url.searchParams.get('signature');
        url.searchParams.delete('signature');
        expect(signature).toBe(createHmac('sha256', input.apiSecret).update(url.searchParams.toString()).digest('hex'));
      }
    }
    expect(JSON.stringify(tx)).not.toContain(input.apiKey);
    expect(JSON.stringify(tx)).not.toContain('354937868');
  });

  it('retains account identity after key rotation and separates different accounts', async () => {
    const first = await importBinanceSpotTrades(input);
    const rotated = await importBinanceSpotTrades({ ...input, apiKey: 'aRotatedApiKey123456', apiSecret: 'aRotatedSecret123456' });
    expect(rotated[0].id).toBe(first[0].id);
    responder = (url) => url.pathname.endsWith('account') ? json({ uid: 999 }) : defaults(url);
    const other = await importBinanceSpotTrades(input);
    expect(other[0].source?.accountId).not.toBe(first[0].source?.accountId);
    expect(other[0].id).not.toBe(first[0].id);
  });

  it.each(Object.keys(readOnly).filter((key) => key.startsWith('enable') && !['enableReading', 'enableFixReadOnly'].includes(key)).concat('permitsUniversalTransfer'))('rejects the write permission %s before accessing account data', async (permission) => {
    responder = () => json({ ...readOnly, [permission]: true });
    await expect(importBinanceSpotTrades(input)).rejects.toMatchObject({ code: 'read_only' });
    expect(calls).toHaveLength(1);
  });
  it.each([{ ...readOnly, enableReading: false }, { enableReading: true }, { ...readOnly, enableNewTrading: true }])('rejects disabled reading, missing permission checks and unknown enabled permissions', async (permissions) => {
    responder = () => json(permissions);
    await expect(importBinanceSpotTrades(input)).rejects.toMatchObject({ code: 'read_only' });
  });

  it('splits saturated time pages into disjoint ranges without fromId and keeps different same-time fills', async () => {
    responder = (url) => {
      if (!url.pathname.endsWith('myTrades')) return defaults(url);
      const start = Number(url.searchParams.get('startTime'));
      const end = Number(url.searchParams.get('endTime'));
      expect(url.searchParams.has('fromId')).toBe(false);
      expect(end - start).toBeLessThan(DAY_MS);
      if (end - start === DAY_MS - 1) return json(Array.from({ length: 1000 }, (_, id) => trade({ id })));
      return start === T ? json([trade({ id: 1 }), trade({ id: 2 })]) : json([trade({ id: 3, time: start })]);
    };
    const result = await importBinanceSpotTrades(input);
    expect(result.map((tx) => tx.source?.tradeId).sort()).toEqual(['1', '2', '3']);
    expect(result.every((tx) => tx.source?.orderId === '45')).toBe(true);
    const pages = calls.filter(({ url }) => url.pathname.endsWith('myTrades'));
    expect(pages).toHaveLength(3);
    expect(Number(pages[2].url.searchParams.get('startTime'))).toBe(Number(pages[1].url.searchParams.get('endTime')) + 1);
  });

  it('rejects a saturated single millisecond instead of silently truncating it', async () => {
    responder = (url) => url.pathname.endsWith('myTrades')
      ? json(Array.from({ length: 1000 }, (_, id) => trade({ id, time: T }))) : defaults(url);
    await expect(importBinanceSpotTrades({ ...input, endTime: T })).rejects.toMatchObject({ code: 'too_large' });
  });

  it('makes separate windows across days and returns empty only after every window succeeds', async () => {
    responder = (url) => url.pathname.endsWith('myTrades') ? json([]) : defaults(url);
    expect(await importBinanceSpotTrades({ ...input, endTime: T + DAY_MS })).toEqual([]);
    expect(calls.filter(({ url }) => url.pathname.endsWith('myTrades')).map(({ url }) => [url.searchParams.get('startTime'), url.searchParams.get('endTime')]))
      .toEqual([[String(T), String(T + DAY_MS - 1)], [String(T + DAY_MS), String(T + DAY_MS)]]);
  });

  it.each([
    { price: 'NaN' }, { qty: '0' }, { quoteQty: 'Infinity' }, { commission: '-1' },
    { commissionAsset: '' }, { id: Number.MAX_SAFE_INTEGER + 1 }, { orderId: Number.MAX_SAFE_INTEGER + 1 },
    { orderId: undefined }, { time: T - 1 }, { symbol: 'ETHUSDT' },
  ])('rejects malformed or out-of-scope fills', async (changes) => {
    responder = (url) => url.pathname.endsWith('myTrades') ? json([trade(changes)]) : defaults(url);
    await expect(importBinanceSpotTrades(input)).rejects.toMatchObject({ code: 'invalid_response' });
  });

  it('does not misidentify a crypto quote as fiat', async () => {
    responder = (url) => {
      if (url.pathname.endsWith('exchangeInfo')) return json({ symbols: [{ symbol: 'ETHBTC', baseAsset: 'ETH', quoteAsset: 'BTC' }] });
      if (url.pathname.endsWith('myTrades')) return json([trade({ symbol: 'ETHBTC', isBuyer: false })]);
      return defaults(url);
    };
    expect((await importBinanceSpotTrades({ ...input, symbol: 'ETHBTC' }))[0]).toMatchObject({ coin: 'ETH', type: 'SELL', quoteCurrency: 'BTC', isSwap: true });
  });

  it.each([[429, 'rate_limit'], [418, 'rate_limit'], [403, 'restricted'], [451, 'restricted'], [503, 'unavailable']] as const)('sanitizes HTTP %s errors without exposing provider content', async (status, code) => {
    responder = () => json({ msg: `${input.apiKey}:${input.apiSecret}` }, { status });
    await expect(importBinanceSpotTrades(input)).rejects.toMatchObject({ code });
    await expect(importBinanceSpotTrades(input)).rejects.not.toThrow(input.apiSecret);
  });
  it('rejects throttled later pages rather than returning earlier partial fills', async () => {
    responder = (url) => {
      if (url.pathname.endsWith('myTrades') && Number(url.searchParams.get('startTime')) > T) return json({}, { status: 429 });
      return defaults(url);
    };
    await expect(importBinanceSpotTrades({ ...input, endTime: T + DAY_MS })).rejects.toMatchObject({ code: 'rate_limit' });
  });
  it('fails closed before network access when the shared request limiter fails', async () => {
    vi.mocked(checkRateLimit).mockResolvedValue({ ok: false, remaining: 0, limit: 100, reset: 0 });
    await expect(importBinanceSpotTrades(input)).rejects.toMatchObject({ code: 'rate_limit' });
    expect(calls).toHaveLength(0);
  });
  it('bounds response bytes and sanitizes fetch failures including timeout', async () => {
    responder = () => json(readOnly, { headers: { 'content-length': String(3 * 1024 * 1024) } });
    await expect(importBinanceSpotTrades(input)).rejects.toMatchObject({ code: 'too_large' });
    responder = () => { throw new DOMException('sensitive transport detail', 'TimeoutError'); };
    await expect(importBinanceSpotTrades(input)).rejects.toMatchObject({ code: 'timeout' });
  });
});

describe('Korean calendar import bounds', () => {
  it('validates a symbol and maps inclusive Korean dates to UTC milliseconds', () => {
    const scope = binanceScopeSchema.parse({ symbol: ' btcusdt ', startDate: '2026-08-01', endDate: '2026-08-31' });
    expect(scope.symbol).toBe('BTCUSDT');
    expect(binanceTimeRange(scope, Date.parse('2026-09-08T00:00:00Z'))).toEqual({
      startTime: Date.parse('2026-07-31T15:00:00Z'), endTime: Date.parse('2026-08-31T14:59:59.999Z'),
    });
  });
  it('rejects reversed, future and over-31-day ranges and clamps today', () => {
    const now = Date.parse('2026-09-08T03:30:00Z');
    const range = (startDate: string, endDate: string) => binanceTimeRange({ symbol: 'BTCUSDT', startDate, endDate }, now);
    expect(range('2026-08-01', '2026-09-01')).toBeNull();
    expect(range('2026-09-02', '2026-09-01')).toBeNull();
    expect(range('2026-09-08', '2026-09-09')).toBeNull();
    expect(range('2026-09-08', '2026-09-08')?.endTime).toBe(now);
  });
});
