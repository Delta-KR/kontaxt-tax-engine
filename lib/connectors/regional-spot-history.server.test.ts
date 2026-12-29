import { createHmac } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
  REGIONAL_SPOT_HISTORY_CAPABILITIES, REGIONAL_SPOT_HISTORY_MAX_BYTES,
  isRegionalSpotHistoryProvider, regionalSpotHistoryCsv, regionalSpotHistoryJson,
  regionalSpotHistoryRequestSchema, regionalSpotHistoryResultSchema, regionalSpotHistoryTimeRange,
  type RegionalSpotHistoryProvider, type RegionalSpotHistoryRequest,
} from './regional-spot-history';
import { readRegionalSpotHistoryRaw, RegionalSpotHistoryReadError } from './regional-spot-history.server';

const NOW = Date.parse('2026-09-09T12:00:00Z');
const TRADED = Date.parse('2026-09-08T03:45:00Z');
const KEY = 'test-access-key-12345';
const SECRET = 'test-secret-only-56789';
function input(provider: RegionalSpotHistoryProvider = 'max-exchange'): RegionalSpotHistoryRequest {
  return {
    ownerId: '12345678-1234-4234-8234-123456789012', exchangeSlug: provider,
    symbol: 'BTC/USDT', startDate: '2026-09-08', endDate: '2026-09-08',
    credentials: { apiKey: KEY, secret: SECRET, ...(provider === 'okcoin-japan' ? { password: 'test-passphrase-123' } : {}) },
    readOnlyConfirmation: true, ...(provider !== 'max-exchange' ? { accessConfirmation: true as const } : {}),
  };
}
function market(provider: RegionalSpotHistoryProvider) {
  if (provider === 'max-exchange') return [{ id: 'btcusdt', base_unit: 'btc', quote_unit: 'usdt' }];
  if (provider === 'okcoin-japan') return { code: '0', data: [{ instType: 'SPOT', instId: 'BTC-USDT', baseCcy: 'BTC', quoteCcy: 'USDT' }] };
  return { site: 'hk', symbols: [{ symbol: 'BTCUSDT', baseAsset: 'BTC', quoteAsset: 'USDT' }], contracts: [{ symbol: 'BTCUSDT-PERPETUAL' }] };
}
function row(provider: RegionalSpotHistoryProvider): Record<string, unknown> {
  if (provider === 'max-exchange') return {
    id: '68444', order_id: '87', wallet_type: 'spot', price: '21499.00000', volume: '0.2658',
    funds: '5714.4', market: 'btcusdt', market_name: 'BTC/USDT', side: 'bid',
    fee: '0.00001', fee_currency: 'usdt', fee_discounted: false, liquidity: 'taker', created_at: TRADED,
  };
  if (provider === 'okcoin-japan') return {
    side: 'sell', fillSz: '0.00192834', fillPx: '51858', fee: '-0.00000192834', ordId: '680800019749904384',
    instType: 'SPOT', instId: 'BTC-USDT', billId: '680800019754098688', fillTime: String(TRADED),
    tradeId: '744876980', feeCcy: 'BTC', ts: String(TRADED + 1), execType: 'T',
  };
  return {
    id: '2000868574042843648', ticketId: '4625196823998763008', symbol: 'BTCUSDT',
    orderId: '2000868573824739840', price: '120001.01', qty: '0.001',
    commission: '0.000002', commissionAsset: 'BTC', time: String(TRADED), isBuyer: true, isMaker: false,
    fee: { feeCoinId: 'BTC', fee: '0.000002', originFee: '0.000003', originCoinId: 'BTC' },
    feeCoinId: 'BTC', feeAmount: '0.000002', feeSupplementaryAmount: '0.00000634', makerRebate: '0',
    accountId: '1816094214250944000', hskDeduct: false, hskDeductPrice: '',
  };
}
function history(provider: RegionalSpotHistoryProvider, rows: unknown[] = [row(provider)]) {
  return provider === 'okcoin-japan' ? { code: '0', data: rows } : rows;
}
function json(value: unknown) { return new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } }); }
function harness(provider: RegionalSpotHistoryProvider = 'max-exchange', privateResponse?: Response, publicResponse?: Response) {
  const calls: { url: URL; init: RequestInit }[] = [];
  const fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: new URL(String(url)), init: init! });
    return calls.length === 1 ? publicResponse ?? json(market(provider)) : privateResponse ?? json(history(provider));
  }) as unknown as typeof globalThis.fetch;
  return { fetch, calls, now: () => NOW };
}

describe('regional source-only contract', () => {
  it.each(['max-exchange', 'okcoin-japan', 'hashkey-exchange'] as const)('reads one bounded spot page for %s', async (provider) => {
    const h = harness(provider);
    const result = await readRegionalSpotHistoryRaw(input(provider), h);
    expect(h.calls).toHaveLength(2);
    expect(result).toMatchObject({ status: 'single-page', coverage: 'unverified', taxImport: false, connectorValidation: 'synthetic-only', recordsReceived: 1 });
    expect(result.records[0]).toMatchObject({ symbol: 'BTC/USDT', timestamp: TRADED, feeStatus: 'source-components-not-totalled', normalization: 'source-fields-unverified' });
    expect(regionalSpotHistoryResultSchema.safeParse(result).success).toBe(true);
    expect(h.calls.every(({ init }) => init.method === 'GET' && init.redirect === 'error' && init.cache === 'no-store' && !init.body)).toBe(true);
    expect(JSON.stringify(h.calls[0].init.headers)).not.toContain(KEY);
    expect(JSON.stringify(result)).not.toContain(KEY);
    expect(JSON.stringify(result)).not.toContain(SECRET);
  });
  it('signs MAX payload and sends precisely the same typed parameters in query', async () => {
    const h = harness(); await readRegionalSpotHistoryRaw(input(), h);
    const { url, init } = h.calls[1]; const headers = new Headers(init.headers);
    expect(url.origin + url.pathname).toBe('https://max-api.maicoin.com/api/v3/wallet/spot/trades');
    const payload = headers.get('X-MAX-PAYLOAD')!;
    const signed = JSON.parse(Buffer.from(payload, 'base64').toString());
    expect(signed).toEqual({ market: 'btcusdt', timestamp: Date.parse('2026-09-07T15:00:00Z'), order: 'asc', limit: 100, nonce: Number(url.searchParams.get('nonce')), path: url.pathname });
    for (const [key, value] of Object.entries(signed)) if (key !== 'path') expect(url.searchParams.get(key)).toBe(String(value));
    expect(headers.get('X-MAX-SIGNATURE')).toBe(createHmac('sha256', SECRET).update(payload).digest('hex'));
    expect(headers.get('X-Sub-Account')).toBe('main');
    expect(url.searchParams.has('from_id')).toBe(false);
  });
  it('uses unique MAX nonces for repeated reads in one millisecond', async () => {
    const a = harness(), b = harness();
    await readRegionalSpotHistoryRaw(input(), a); await readRegionalSpotHistoryRaw(input(), b);
    expect(Number(b.calls[1].url.searchParams.get('nonce'))).toBeGreaterThan(Number(a.calls[1].url.searchParams.get('nonce')));
  });
  it('signs OKJ ISO timestamp plus method, path and query on the Japanese host', async () => {
    const h = harness('okcoin-japan'); await readRegionalSpotHistoryRaw(input('okcoin-japan'), h);
    const { url, init } = h.calls[1]; const headers = new Headers(init.headers);
    expect(url.origin).toBe('https://api.okj.com'); expect(url.pathname).toBe('/api/v5/trade/fills-history');
    expect(url.searchParams.get('instType')).toBe('SPOT'); expect(url.searchParams.get('limit')).toBe('100');
    expect(headers.get('OK-ACCESS-PASSPHRASE')).toBe('test-passphrase-123');
    expect(headers.get('OK-ACCESS-SIGN')).toBe(createHmac('sha256', SECRET).update(`${new Date(NOW).toISOString()}GET${url.pathname}${url.search}`).digest('base64'));
    expect(url.searchParams.has('timestamp')).toBe(false);
  });
  it('signs HashKey HK query and validates the HK spot metadata collection', async () => {
    const h = harness('hashkey-exchange'); await readRegionalSpotHistoryRaw(input('hashkey-exchange'), h);
    const { url, init } = h.calls[1]; const signature = url.searchParams.get('signature'); url.searchParams.delete('signature');
    expect(url.origin).toBe('https://api-pro.hashkey.com'); expect(url.pathname).toBe('/api/v1/account/trades');
    expect(signature).toBe(createHmac('sha256', SECRET).update(url.searchParams.toString()).digest('hex'));
    expect(new Headers(init.headers).get('X-APIKEY')).toBe(KEY);
    expect(h.calls[0].url.searchParams.get('site')).toBe('HK');
  });
  it('retains HashKey overlapping fees without summing and without assuming missing currencies', async () => {
    const result = await readRegionalSpotHistoryRaw(input('hashkey-exchange'), harness('hashkey-exchange'));
    expect(result.records[0].cost).toBeNull();
    expect(result.records[0].fees).toHaveLength(6);
    expect(result.records[0].fees.find((f) => f.sourceField === 'feeSupplementaryAmount')).toEqual({ sourceField: 'feeSupplementaryAmount', currency: null, cost: '0.00000634', semantics: 'component-unverified' });
    expect(result.records[0].fees.find((f) => f.sourceField === 'fee.originFee')?.cost).toBe('0.000003');
  });
  it.each(['-0.010', '0.010'])('preserves OKJ charge/rebate sign %s', async (fee) => {
    const r = row('okcoin-japan'); r.fee = fee;
    const result = await readRegionalSpotHistoryRaw(input('okcoin-japan'), harness('okcoin-japan', json(history('okcoin-japan', [r]))));
    expect(result.records[0].fees[0]).toEqual({ sourceField: 'fee', cost: fee, currency: 'BTC', semantics: 'charge-negative-rebate-positive' });
    expect(result.records[0].id).toBe(r.billId); expect(result.records[0].cost).toBeNull();
  });
  it('preserves MAX self-trade as one source record with both fee legs and exact order IDs', async () => {
    const r = row('max-exchange'); Object.assign(r, { side: 'self-trade', self_trade_bid_order_id: '90071992547409930001', self_trade_bid_fee: '0.00009', self_trade_bid_fee_currency: 'btc' });
    const result = await readRegionalSpotHistoryRaw(input(), harness('max-exchange', json([r])));
    expect(result.records).toHaveLength(1); expect(result.records[0].side).toBe('self-trade');
    expect(result.records[0].fees).toHaveLength(2);
    expect(JSON.parse(result.records[0].rawJson).self_trade_bid_order_id).toBe('90071992547409930001');
  });
  it('keeps null fee unknown, distinct from explicit zero', async () => {
    const r = row('max-exchange'); r.fee = null; r.fee_currency = null;
    const result = await readRegionalSpotHistoryRaw(input(), harness('max-exchange', json([r])));
    expect(result.records[0].fees[0]).toMatchObject({ cost: null, currency: null });
  });
  it('retains nullable MAX self-trade fields without fabricating a second order or zero fee', async () => {
    const r = { ...row('max-exchange'), side: 'self-trade', self_trade_bid_order_id: null, self_trade_bid_fee: null, self_trade_bid_fee_currency: null };
    const result = await readRegionalSpotHistoryRaw(input(), harness('max-exchange', json([r])));
    expect(JSON.parse(result.records[0].rawJson).self_trade_bid_order_id).toBeNull();
    expect(result.records[0].fees[1]).toMatchObject({ cost: null, currency: null });
  });
  it('preserves JSON numeric source tokens including unsafe IDs and extreme decimals', async () => {
    const text = JSON.stringify([row('max-exchange')]).replace('"68444"', '9007199254740993123456789').replace('"87"', '9007199254740993123456790').replace('"21499.00000"', '0.123456789012345678901234');
    const result = await readRegionalSpotHistoryRaw(input(), harness('max-exchange', new Response(text, { headers: { 'content-type': 'application/json' } })));
    expect(result.records[0].id).toBe('9007199254740993123456789');
    expect(result.records[0].price).toBe('0.123456789012345678901234');
    expect(result.records[0].jsonNumberPaths).toEqual(['/id', '/order_id', '/price', '/created_at']);
  });
  it('preserves nested HashKey numeric source pointers', async () => {
    const r = row('hashkey-exchange'); r.fee = { feeCoinId: 'BTC', fee: 0.12 };
    const result = await readRegionalSpotHistoryRaw(input('hashkey-exchange'), harness('hashkey-exchange', json([r])));
    expect(result.records[0].jsonNumberPaths).toContain('/fee/fee');
    expect(JSON.parse(result.records[0].rawJson).fee.fee).toBe('0.12');
  });
  it('filters outside-range rows but retains their count', async () => {
    const r = row('max-exchange'); r.created_at = TRADED + 2 * 86_400_000;
    const result = await readRegionalSpotHistoryRaw(input(), harness('max-exchange', json([r])));
    expect(result).toMatchObject({ recordsReceived: 1, recordsOutsideRange: 1, records: [] });
  });
  it('does not treat an empty response as complete history', async () => {
    const result = await readRegionalSpotHistoryRaw(input(), harness('max-exchange', json([])));
    expect(result.coverage).toBe('unverified'); expect(result.records).toHaveLength(0);
  });
});

describe('regional input and transport boundaries', () => {
  it('keeps Bit2Me visibly disabled and rejects it before network access', async () => {
    expect(REGIONAL_SPOT_HISTORY_CAPABILITIES.bit2me.status).toBe('auth-contract-unresolved');
    expect(isRegionalSpotHistoryProvider('bit2me')).toBe(false);
    const h = harness(); await expect(readRegionalSpotHistoryRaw({ ...input(), exchangeSlug: 'bit2me' }, h)).rejects.toMatchObject({ code: 'input' });
    expect(h.calls).toHaveLength(0);
  });
  it.each([
    { readOnlyConfirmation: false }, { url: 'https://attacker.test' }, { params: { orderId: 1 } },
    { ownerId: 'bad' }, { symbol: 'BTC/USDT?path=x' }, { symbol: 'BTC/BTC' },
    { startDate: '2026-02-30' }, { exchangeSlug: 'hashkey' },
  ])('rejects untrusted request options %j', async (patch) => {
    const h = harness(); await expect(readRegionalSpotHistoryRaw({ ...input(), ...patch }, h)).rejects.toBeInstanceOf(RegionalSpotHistoryReadError);
    expect(h.calls).toHaveLength(0);
  });
  it('requires API access confirmations and the OKJ passphrase', async () => {
    for (const provider of ['hashkey-exchange', 'okcoin-japan'] as const) {
      const r = input(provider); delete r.accessConfirmation;
      expect(regionalSpotHistoryRequestSchema.safeParse(r).success).toBe(false);
    }
    const r = input('okcoin-japan'); delete r.credentials.password;
    expect(regionalSpotHistoryRequestSchema.safeParse(r).success).toBe(false);
    expect(regionalSpotHistoryRequestSchema.safeParse({ ...input(), credentials: { ...input().credentials, password: 'unused-secret' } }).success).toBe(false);
  });
  it('enforces past KST dates, reversed intervals and provider range bounds', () => {
    expect(regionalSpotHistoryTimeRange({ ...input(), startDate: '2026-09-09', endDate: '2026-09-09' }, NOW)).toBeNull();
    expect(regionalSpotHistoryTimeRange({ ...input(), startDate: '2026-09-08', endDate: '2026-09-07' }, NOW)).toBeNull();
    expect(regionalSpotHistoryTimeRange({ ...input(), startDate: '2026-08-01', endDate: '2026-09-08' }, NOW)).toBeNull();
    expect(regionalSpotHistoryTimeRange({ ...input('hashkey-exchange'), startDate: '2026-08-01', endDate: '2026-08-29' }, NOW)).toBeNull();
  });
  it.each(['hashkey-exchange', 'okcoin-japan'] as const)('enforces retention before private calls %s', async (provider) => {
    const h = harness(provider); await expect(readRegionalSpotHistoryRaw({ ...input(provider), startDate: '2026-01-01', endDate: '2026-01-02' }, h)).rejects.toMatchObject({ code: 'retention' });
    expect(h.calls).toHaveLength(0);
  });
  it('rejects a wrong HK site even if symbols match', async () => {
    const m = market('hashkey-exchange') as Record<string, unknown>; m.site = 'mena';
    const h = harness('hashkey-exchange', undefined, json(m));
    await expect(readRegionalSpotHistoryRaw(input('hashkey-exchange'), h)).rejects.toMatchObject({ code: 'market' });
    expect(h.calls).toHaveLength(1);
  });
  it.each(['wrong', 'ambiguous'])('requires unambiguous market metadata: %s', async (mode) => {
    const m = mode === 'wrong' ? [{ id: 'btcusdt', base_unit: 'btc', quote_unit: 'usd' }] : [...market('max-exchange') as unknown[], ...market('max-exchange') as unknown[]];
    const h = harness('max-exchange', undefined, json(m));
    await expect(readRegionalSpotHistoryRaw(input(), h)).rejects.toMatchObject({ code: 'market' }); expect(h.calls).toHaveLength(1);
  });
  it.each([401, 403, 429, 500])('redacts upstream HTTP %i bodies', async (status) => {
    const h = harness('max-exchange', new Response(`${KEY} ${SECRET}`, { status, headers: { 'retry-after': '20' } }));
    await expect(readRegionalSpotHistoryRaw(input(), h)).rejects.toMatchObject({ code: status === 429 ? 'rate-limit' : status === 500 ? 'transport' : 'auth', ...(status === 429 ? { retryAt: NOW + 20_000 } : {}) });
  });
  it('redacts network exceptions including credential-bearing URLs', async () => {
    const fetch = vi.fn(async () => { throw new Error(`${KEY} ${SECRET}`); }) as unknown as typeof globalThis.fetch;
    try { await readRegionalSpotHistoryRaw(input(), { fetch, now: () => NOW }); throw Error('should fail'); }
    catch (error) { expect(error).toBeInstanceOf(RegionalSpotHistoryReadError); expect(String(error)).not.toContain(KEY); expect(String(error)).not.toContain(SECRET); }
  });
  it('honors an aborted request without making a network call', async () => {
    const h = harness(); await expect(readRegionalSpotHistoryRaw(input(), { ...h, signal: AbortSignal.abort() })).rejects.toMatchObject({ code: 'timeout' });
    expect(h.calls).toHaveLength(0);
  });
  it('aborts a hanging fetch even when the fetcher ignores the signal', async () => {
    const control = new AbortController();
    const fetch = vi.fn(() => new Promise<Response>(() => undefined)) as unknown as typeof globalThis.fetch;
    const promise = readRegionalSpotHistoryRaw(input(), { fetch, now: () => NOW, signal: control.signal });
    control.abort(); await expect(promise).rejects.toMatchObject({ code: 'timeout' });
  });
  it('checks the per-provider budget before each request', async () => {
    const h = harness(); const budget = vi.fn().mockResolvedValueOnce({ ok: true }).mockResolvedValueOnce({ ok: false, reset: NOW + 5000 });
    await expect(readRegionalSpotHistoryRaw(input(), { ...h, requestBudget: budget })).rejects.toMatchObject({ code: 'rate-limit', retryAt: NOW + 5000 });
    expect(h.calls).toHaveLength(1); expect(budget).toHaveBeenNthCalledWith(2, 'direct:max-exchange');
  });
  it.each([
    new Response('[]', { headers: { 'content-type': 'text/html' } }),
    new Response('[]', { headers: { 'content-type': 'application/json', 'content-length': String(REGIONAL_SPOT_HISTORY_MAX_BYTES + 1) } }),
    new Response(' '.repeat(REGIONAL_SPOT_HISTORY_MAX_BYTES + 1), { headers: { 'content-type': 'application/json' } }),
    new Response('{"__proto__":{"bad":true}}', { headers: { 'content-type': 'application/json' } }),
    new Response('[invalid', { headers: { 'content-type': 'application/json' } }),
    new Response(new Uint8Array([0xff, 0xfe]), { headers: { 'content-type': 'application/json' } }),
  ])('rejects unsafe response format/size without exporting partial data %#', async (response) => {
    await expect(readRegionalSpotHistoryRaw(input(), harness('max-exchange', response))).rejects.toMatchObject({ code: 'response' });
  });
  it('rejects redirects and foreign response origins', async () => {
    const response = json([]); Object.defineProperty(response, 'url', { value: 'https://attacker.test/history' });
    await expect(readRegionalSpotHistoryRaw(input(), harness('max-exchange', response))).rejects.toMatchObject({ code: 'transport' });
  });
  it('rejects a 101-record response instead of truncating', async () => {
    const rows = Array.from({ length: 101 }, (_, i) => ({ ...row('max-exchange'), id: String(i) }));
    await expect(readRegionalSpotHistoryRaw(input(), harness('max-exchange', json(rows)))).rejects.toMatchObject({ code: 'response' });
  });
  it.each([
    { wallet_type: 'm' }, { market: 'ethusdt' }, { side: 'unknown' }, { price: 'NaN' },
    { created_at: 9007199254740992 }, { fee_currency: 'BAD/TOKEN' }, { id: KEY }, { id: { bad: 'shape' } },
  ])('rejects invalid or secret-reflecting source fields %j', async (patch) => {
    await expect(readRegionalSpotHistoryRaw(input(), harness('max-exchange', json([{ ...row('max-exchange'), ...patch }])))).rejects.toMatchObject({ code: 'response' });
  });
  it('validates malformed rows outside the requested range', async () => {
    const r = { ...row('max-exchange'), created_at: TRADED + 86_400_000, fee_currency: 'BAD/TOKEN' };
    await expect(readRegionalSpotHistoryRaw(input(), harness('max-exchange', json([r])))).rejects.toMatchObject({ code: 'response' });
  });
  it('rejects duplicate source identities', async () => {
    await expect(readRegionalSpotHistoryRaw(input(), harness('max-exchange', json([row('max-exchange'), row('max-exchange')])))).rejects.toMatchObject({ code: 'response' });
  });
  it('drops unselected fields instead of exporting echoed secrets', async () => {
    const r = { ...row('max-exchange'), secret: SECRET, apiKey: KEY, debug: { url: 'private' } };
    const result = await readRegionalSpotHistoryRaw(input(), harness('max-exchange', json([r])));
    expect(JSON.stringify(result)).not.toContain(SECRET); expect(JSON.stringify(result)).not.toContain('debug');
  });
  it('scopes fingerprints to owner and provider and rejects tampered exports', async () => {
    const a = await readRegionalSpotHistoryRaw(input(), harness());
    const b = await readRegionalSpotHistoryRaw({ ...input(), ownerId: '22345678-1234-4234-8234-123456789012' }, harness());
    expect(a.credentialFingerprint).not.toBe(b.credentialFingerprint);
    expect(regionalSpotHistoryResultSchema.safeParse({ ...a, exchangeSlug: 'okcoin-japan' }).success).toBe(false);
    expect(regionalSpotHistoryResultSchema.safeParse({ ...a, recordsReceived: 2 }).success).toBe(false);
    expect(regionalSpotHistoryResultSchema.safeParse({ ...a, taxImport: true }).success).toBe(false);
  });
  it('exports exact JSON and spreadsheet-safe CSV with source limitations', async () => {
    const r = row('max-exchange'); r.id = '=HYPERLINK("https://example.test")';
    const result = await readRegionalSpotHistoryRaw(input(), harness('max-exchange', json([r])));
    expect(JSON.parse(regionalSpotHistoryJson(result)).records[0].id).toBe(r.id);
    const csv = regionalSpotHistoryCsv(result);
    expect(csv).toContain("'=HYPERLINK"); expect(csv).toContain('Do not total or allocate'); expect(csv).toContain('"tax_import","false"');
  });
});
