import { createHash, createHmac } from 'node:crypto';
import { createRequire } from 'node:module';
import Papa from 'papaparse';
import * as rateLimit from '@/lib/rate-limit';
import { describe, expect, it, vi } from 'vitest';
import { readSpotHistoryRaw, type SpotHistoryAdapter, type SpotHistoryDependencies } from './spot-history.server';
import { spotHistoryCsv, spotHistoryJson, type SpotHistoryRequest } from './spot-history';

const request: SpotHistoryRequest = { ownerId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', exchangeSlug: 'crypto-com-exchange', symbol: 'BTC/USDT',
  startDate: '2026-09-28', endDate: '2026-09-28', credentials: { apiKey: 'synthetic-cryptocom-api-key', secret: 'synthetic-cryptocom-secret' }, readOnlyConfirmation: true };
const now = () => Date.parse('2026-09-29T01:00:00Z'), time = Date.parse('2026-09-28T03:00:00Z');
const start = Date.parse('2026-09-27T15:00:00Z'), end = Date.parse('2026-09-28T15:00:00Z');
// Native BTC_USDT instrument shape from unsigned public response, 2026-09-29.
const market = (patch: Record<string, unknown> = {}) => ({ symbol: 'BTC_USDT', inst_type: 'CCY_PAIR', display_name: 'BTC/USDT', base_ccy: 'BTC', quote_ccy: 'USDT',
  quote_decimals: 2, quantity_decimals: 5, price_tick_size: '0.01', qty_tick_size: '0.00001', max_leverage: '50', tradable: true,
  expiry_timestamp_ms: 0, beta_product: false, product_type: 'DIGITAL_CURRENCIES', margin_buy_enabled: true, margin_sell_enabled: true, ...patch });
const ns = (ms: number) => String(BigInt(ms) * 1_000_000n);
const fill = (patch: Record<string, unknown> = {}) => ({ account_id: 'opaque-exchange-account', event_date: '2026-09-28', journal_type: 'TRADING',
  side: 'BUY', instrument_name: 'BTC_USDT', fees: '-0.0001', fee_credits: '0', trade_id: '6142909898247428343', trade_match_id: '4611686018455978480',
  create_time: time, traded_price: '30000.00000000', traded_quantity: '0.10000000', fee_instrument_name: 'BTC', client_oid: 'synthetic-client-order',
  taker_side: 'MAKER', order_id: '6142909895036331486', create_time_ns: String(BigInt(time) * 1_000_000n + 123456n), transact_time_ns: ns(time), ...patch });
type Options = { markets?: unknown; rows?: unknown; publicText?: string; privateText?: (body: Record<string, unknown>) => string;
  response?: (url: URL, init: RequestInit) => Response | Promise<Response>; mutate?: (adapter: SpotHistoryAdapter) => void };
function setup(options: Options = {}) {
  let adapter: SpotHistoryAdapter | undefined;
  const fetchMock = vi.fn(async (value: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(value));
    if (options.response) return options.response(url, init!);
    if (url.pathname === '/exchange/v1/public/get-instruments') return new Response(options.publicText ?? JSON.stringify({ id: -1, method: 'public/get-instruments', code: 0, result: { data: options.markets ?? [market()] } }));
    if (url.pathname === '/exchange/v1/private/get-trades') {
      const body = JSON.parse(init!.body as string);
      return new Response(options.privateText?.(body) ?? JSON.stringify({ id: body.id, method: body.method, code: 0, result: { data: options.rows ?? [fill()] } }));
    }
    throw new Error('UNEXPECTED_NETWORK');
  });
  const budget = vi.fn(async () => ({ ok: true }));
  const dependencies: SpotHistoryDependencies = { now, fetch: fetchMock, requestBudget: budget };
  if (options.mutate) dependencies.createAdapter = async (_id, input) => {
    const C = createRequire(import.meta.url)('ccxt').cryptocom;
    adapter = new C({ ...input.credentials, enableRateLimit: false }) as SpotHistoryAdapter;
    options.mutate!(adapter); return adapter;
  };
  return { fetchMock, budget, dependencies, adapter: () => adapter };
}
const source = (native: ReturnType<typeof fill>) => JSON.parse(JSON.stringify({ ...native, create_time: native.create_time === undefined ? undefined : String(native.create_time) }));
const privateBody = (f: ReturnType<typeof setup>) => JSON.parse(f.fetchMock.mock.calls[1][1]!.body as string);

describe('Crypto.com Exchange native collection through frozen actual CCXT', () => {
  it('uses only native v1 methods, binds the exact range and verifies HMAC without exporting credentials', async () => {
    const f = setup(), result = await readSpotHistoryRaw(request, f.dependencies);
    expect(f.fetchMock).toHaveBeenCalledTimes(2);
    expect(f.fetchMock.mock.calls[0][0]).toBe('https://api.crypto.com/exchange/v1/public/get-instruments');
    expect(Object.keys(f.fetchMock.mock.calls[0][1]?.headers ?? {})).toHaveLength(0);
    expect(f.fetchMock.mock.calls[1][0]).toBe('https://api.crypto.com/exchange/v1/private/get-trades');
    const body = privateBody(f);
    expect(body.params).toEqual({ instrument_name: 'BTC_USDT', start_time: start, end_time: end, limit: 100 });
    expect(body.method).toBe('private/get-trades'); expect(body.api_key).toBe(request.credentials.apiKey); expect(body.nonce).toBe(body.id);
    const parameterString = Object.entries(body.params).sort(([a], [b]) => a.localeCompare(b)).map(([key, value]) => key + value).join('');
    expect(body.sig).toBe(createHmac('sha256', request.credentials.secret!).update(body.method + body.id + body.api_key + parameterString + body.nonce).digest('hex'));
    expect(result.cryptoComEvidence).toMatchObject({ request: { method: 'POST', path: '/exchange/v1/private/get-trades', instrumentName: 'BTC_USDT', startTime: start, endTime: end, limit: 100 },
      pageTradeIds: [fill().trade_id], accountId: fill().account_id });
    expect(result.records[0]).toMatchObject({ id: fill().trade_id, orderId: fill().order_id, timestamp: time, side: 'buy', price: '30000.00000000', amount: '0.10000000', cost: '3000', fees: [{ currency: 'BTC', cost: '0.0001' }] });
    expect(JSON.parse(result.records[0].rawJson!)).toEqual(source(fill())); expect(result.records[0].jsonNumberPaths).toEqual(['/create_time']);
    expect(result).toMatchObject({ providerTimeFilter: 'from-to-requested-unverified', status: 'single-page', coverage: 'unverified', taxImport: false, economicValidation: 'unverified', permissionVerification: 'not-verified' });
    const csv = Papa.parse<string[]>(spotHistoryCsv(result)).data;
    expect(JSON.parse(csv.find(row => row[0] === 'cryptocom_evidence')![1])).toEqual(result.cryptoComEvidence);
    expect(JSON.parse(spotHistoryJson(result)).records[0].id).toBe(fill().trade_id);
    for (const secret of [body.sig, request.credentials.apiKey!, request.credentials.secret!]) expect(spotHistoryCsv(result) + spotHistoryJson(result)).not.toContain(secret);
    expect(f.budget).toHaveBeenNthCalledWith(1, 'cryptocom'); expect(f.budget).toHaveBeenNthCalledWith(2, 'cryptocom:private'); expect(f.budget).toHaveBeenNthCalledWith(3, 'cryptocom');
  });
  it('never uses loadMarkets/fetchMyTrades, and clears adapter keys after use', async () => {
    const load = vi.fn(() => { throw Error('FORBIDDEN'); }), trades = vi.fn(() => { throw Error('FORBIDDEN'); });
    const f = setup({ mutate: adapter => { adapter.loadMarkets = load; adapter.fetchMyTrades = trades; } });
    await readSpotHistoryRaw(request, f.dependencies); expect(load).not.toHaveBeenCalled(); expect(trades).not.toHaveBeenCalled();
    expect(f.adapter()).toMatchObject({ apiKey: '', secret: '', password: '', uid: '' }); expect(request.credentials.secret).toBe('synthetic-cryptocom-secret');
  });
  it('preserves nonsequential native order, all page IDs and mixed execution range provenance', async () => {
    const rows = [fill({ trade_id: '99', transact_time_ns: ns(start - 1) }), fill({ trade_id: '3', transact_time_ns: ns(start) }), fill({ trade_id: '71', transact_time_ns: ns(end - 1) }), fill({ trade_id: '2', transact_time_ns: ns(end) })];
    const result = await readSpotHistoryRaw(request, setup({ rows }).dependencies);
    expect(result.recordsReceived).toBe(4); expect(result.recordsOutsideRange).toBe(2); expect(result.records.map(row => [row.row, row.id])).toEqual([[1, '3'], [2, '71']]);
    expect(result.cryptoComEvidence!.pageTradeIds).toEqual(['99', '3', '71', '2']);
  });
  it.each([[], [fill()]].map(rows => ({ rows })))('does not claim complete history on an empty/partial page', async ({ rows }) => {
    const result = await readSpotHistoryRaw(request, setup({ rows }).dependencies);
    expect(result.coverage).toBe('unverified'); expect(result.cryptoComEvidence!.accountId).toBe(rows.length ? fill().account_id : null);
    expect(result.cryptoComEvidence!.pageTradeIds).toEqual(rows.map(row => row.trade_id));
  });
  it('preserves 256-digit numeric trade IDs, sub-ms timestamps and decimal tokens losslessly', async () => {
    const id = '9'.repeat(256), row = JSON.stringify(fill()).replace('"6142909898247428343"', id).replace('"0.10000000"', '0.1000000000000000001').replace('"-0.0001"', '-0.000000000000000001').replace('"' + ns(time) + '"', ns(time));
    const result = await readSpotHistoryRaw(request, setup({ privateText: body => `{"id":"${body.id}","method":"private/get-trades","code":0,"result":{"data":[${row}]}}` }).dependencies);
    expect(result.records[0]).toMatchObject({ id, timestamp: time, amount: '0.1000000000000000001', cost: null, fees: [{ currency: 'BTC', cost: '0.000000000000000001' }] });
    expect(result.records[0].jsonNumberPaths).toEqual(['/fees', '/trade_id', '/create_time', '/traded_quantity', '/transact_time_ns']);
    expect(result.cryptoComEvidence!.pageTradeIds).toEqual([id]);
  });
  it.each([{ transact_time_ns: undefined }, { transact_time_ns: undefined, create_time_ns: undefined }, { transact_time_ns: undefined, create_time: undefined }, { transact_time_ns: ns(time - 1) }])('uses execution time or explicit creation fallback without equating them: %j', async patch => {
    const result = await readSpotHistoryRaw(request, setup({ rows: [fill(patch)] }).dependencies);
    expect(result.records[0].timestamp).toBe(patch.transact_time_ns === ns(time - 1) ? time - 1 : time);
  });
  it.each([{ fees: undefined }, { fees: null }, { fees: 'broken' }, { fees: '0.01' }, { fees: '-0.01', fee_credits: '-2' },
    { fee_credits: '1' }, { fee_instrument_name: null }, { traded_quantity: '-1' }, { traded_price: null }, { side: 'other' }, { order_id: undefined }])(
    'retains unsupported economics and separate credit units in full raw: %j', async patch => {
      const row = fill(patch), result = await readSpotHistoryRaw(request, setup({ rows: [row] }).dependencies);
      expect(JSON.parse(result.records[0].rawJson!)).toEqual(source(row)); expect(result.economicValidation).toBe('unverified');
      if (patch.fees === '0.01') expect(result.records[0].fees[0].cost).toBe('-0.01');
      if (patch.fee_credits === '-2') expect(result.records[0].fees).toEqual([{ currency: 'BTC', cost: '0.01' }]);
    });
  it.each(['ISOLATED_MARGIN', 'cross-margin', undefined])('does not reject a factual CCY_PAIR execution based on margin metadata: %j', async isolation_type => {
    expect((await readSpotHistoryRaw(request, setup({ rows: [fill({ isolation_type })] }).dependencies)).records).toHaveLength(1);
  });
  it.each(['CURRENCIES', 'UNREVIEWED_PRODUCT'])('preserves factual CCY_PAIR raw history for product_type %s while economics decides ledger support', async product_type => {
    const result = await readSpotHistoryRaw(request, setup({ markets: [market({ product_type })] }).dependencies);
    expect(result.records).toHaveLength(1); expect(JSON.parse(result.cryptoComEvidence!.market.rawJson).product_type).toBe(product_type);
  });
  it('retains native USD without inventing fiat or USDC legs', async () => {
    const result = await readSpotHistoryRaw({ ...request, symbol: 'BTC/USD' }, setup({ markets: [market({ symbol: 'BTC_USD', quote_ccy: 'USD' })], rows: [fill({ instrument_name: 'BTC_USD', fee_instrument_name: 'USD' })] }).dependencies);
    expect(result.records[0].fees[0].currency).toBe('USD'); expect(JSON.parse(result.cryptoComEvidence!.market.rawJson).quote_ccy).toBe('USD');
  });
  it.each([{ trade_id: undefined }, { trade_id: '01' }, { trade_id: '1e3' }, { trade_id: '-1' }, { trade_id: '1.1' }, { trade_id: '9'.repeat(257) },
    { order_id: 'bad' }, { trade_match_id: null }, { instrument_name: 'ETH_USDT' }, { instrument_name: undefined }, { account_id: undefined }, { account_id: '' }, { account_id: '   ' }, { account_id: 'other' }, { account_id: 'a\u0000' }, { account_id: 'x'.repeat(257) },
    { create_time: null }, { create_time_ns: '1e18' }, { create_time_ns: ns(time + 1) }, { transact_time_ns: null }, { transact_time_ns: '1.1' }, { transact_time_ns: ns(now() + 1) },
    { create_time: now() + 1, create_time_ns: ns(now() + 1) }])('rejects native identity/time damage anywhere in the page before filtering: %j', async patch => {
    await expect(readSpotHistoryRaw(request, setup({ rows: [fill(), fill({ trade_id: '2', ...patch })] }).dependencies)).rejects.toMatchObject({ code: 'invalid' });
  });
  it.each([{}, { fees: '-2' }])('rejects duplicated native trade IDs including changed economics', async patch => {
    await expect(readSpotHistoryRaw(request, setup({ rows: [fill(), fill(patch)] }).dependencies)).rejects.toMatchObject({ code: 'invalid' });
  });
  it('accepts exactly100 records and rejects101 before projection can slice them', async () => {
    const rows = Array.from({ length: 100 }, (_, i) => fill({ trade_id: String(i + 1) }));
    expect((await readSpotHistoryRaw(request, setup({ rows }).dependencies)).recordsReceived).toBe(100);
    await expect(readSpotHistoryRaw(request, setup({ rows: [...rows, fill({ trade_id: '101' })] }).dependencies)).rejects.toMatchObject({ code: 'size' });
  });
  it.each([{ data: {} }, { data: [null] }, {}, { data: false }])('rejects malformed native result rather than treating it as an empty page: %j', async result => {
    await expect(readSpotHistoryRaw(request, setup({ privateText: body => JSON.stringify({ id: body.id, method: body.method, code: 0, result }) }).dependencies)).rejects.toMatchObject({ code: 'invalid' });
  });
  it.each([{ id: '1' }, { method: 'private/get-order-history' }, { code: 1 }, { result: undefined }])('rejects mismatched response envelope: %j', async patch => {
    await expect(readSpotHistoryRaw(request, setup({ privateText: body => JSON.stringify({ id: body.id, method: body.method, code: 0, result: { data: [fill()] }, ...patch }) }).dependencies)).rejects.toMatchObject({ code: 'invalid' });
  });
  it.each(['market', 'history'])('rejects decoded duplicate JSON keys in %s', async phase => {
    const text = JSON.stringify(phase === 'market' ? market() : fill()).replace(phase === 'market' ? '"symbol":"BTC_USDT"' : '"fees":"-0.0001"', phase === 'market' ? '"symbol":"ETH_USDT","\\u0073ymbol":"BTC_USDT"' : '"fees":"-1","fees":"-0.0001"');
    const options = phase === 'market' ? { publicText: `{"id":-1,"method":"public/get-instruments","code":0,"result":{"data":[${text}]}}` }
      : { privateText: (body: Record<string, unknown>) => `{"id":"${body.id}","method":"private/get-trades","code":0,"result":{"data":[${text}]}}` };
    await expect(readSpotHistoryRaw(request, setup(options).dependencies)).rejects.toMatchObject({ code: 'invalid' });
  });
  it.each([[], [market(), market()], [market({ base_ccy: 'ETH' })], [market({ quote_ccy: 'USD' })], [market({ inst_type: 'PERPETUAL_SWAP' })], [market({ product_type: 123 })]].map(markets => ({ markets })))(
    'rejects contradictory/nonspot selected market before sending private credentials: %j', async ({ markets }) => {
      const f = setup({ markets }); await expect(readSpotHistoryRaw(request, f.dependencies)).rejects.toMatchObject({ code: 'market' }); expect(f.fetchMock).toHaveBeenCalledTimes(1);
    });
  it.each([{ type: 'spot' }, { limit: 101 }, { start_time: start + 1 }, { end_time: end - 1 }, { instrument_name: 'ETH_USDT' }, { isolation_id: 'forced' }])('blocks changed native parameters before private HTTP: %j', async patch => {
    const f = setup({ mutate: adapter => { const native = adapter.v1PrivatePostPrivateGetTrades!;
      adapter.v1PrivatePostPrivateGetTrades = params => native.call(adapter, { ...params, ...patch } as typeof params); } });
    await expect(readSpotHistoryRaw(request, f.dependencies)).rejects.toMatchObject({ code: 'transport' }); expect(f.fetchMock).toHaveBeenCalledTimes(1);
  });
  it('scrubs actual body signature reflections under innocent raw keys', async () => {
    const f = setup({ response: (url, init) => {
      if (url.pathname.endsWith('public/get-instruments')) return new Response(JSON.stringify({ id: -1, method: 'public/get-instruments', code: 0, result: { data: [market()] } }));
      const body = JSON.parse(init.body as string); return new Response(JSON.stringify({ id: body.id, method: body.method, code: 0, result: { data: [fill({ echoed_value: body.sig })] } }));
    } });
    const result = await readSpotHistoryRaw(request, f.dependencies);
    expect(result.records[0].rawStatus).toBe('unavailable'); expect(spotHistoryCsv(result) + spotHistoryJson(result)).not.toContain(privateBody(f).sig);
  });
  it('separates owner and rotated credentials without asserting verified UID continuity', async () => {
    const first = await readSpotHistoryRaw(request, setup().dependencies), other = await readSpotHistoryRaw({ ...request, ownerId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' }, setup().dependencies);
    const rotated = await readSpotHistoryRaw({ ...request, credentials: { ...request.credentials, apiKey: 'rotated-synthetic-key' } }, setup().dependencies);
    expect(first.credentialFingerprint).not.toBe(other.credentialFingerprint); expect(first.credentialFingerprint).not.toBe(rotated.credentialFingerprint);
    expect(first.cryptoComEvidence!.accountId).toBe(rotated.cryptoComEvidence!.accountId);
  });
  it.each(['0', '-0', '0.0000', '-0.0000', '0e-100'])('projects an explicit zero fee without a negative-zero ledger artifact: %s', async fees => {
    const result = await readSpotHistoryRaw(request, setup({ rows: [fill({ fees })] }).dependencies);
    expect(result.records[0].fees).toEqual([{ currency: 'BTC', cost: '0' }]); expect(JSON.parse(result.records[0].rawJson!).fees).toBe(fees);
  });
  it.each(['extra-query', 'derivative-host', 'wrong-path', 'public-auth', 'changed-signature', 'extra-body-key'])('rejects transport mutation %s before affected HTTP', async mutation => {
    const f = setup({ mutate: adapter => {
      const publicMethod = adapter.v1PublicGetPublicGetInstruments!, privateMethod = adapter.v1PrivatePostPrivateGetTrades!;
      const wrap = async (run: () => Promise<unknown>) => {
        const transport = adapter.fetch;
        adapter.fetch = async (url, method, headers, body) => {
          if (mutation === 'extra-query') url += '?unexpected=1';
          if (mutation === 'derivative-host') url = url.replace('api.crypto.com', 'deriv-api.crypto.com');
          if (mutation === 'wrong-path') url = url.replace('get-trades', 'get-order-history');
          if (mutation === 'public-auth') headers = { 'X-API-Key': 'unexpected' };
          if (body && mutation === 'changed-signature') { const value = JSON.parse(body); value.sig = '0'.repeat(64); body = JSON.stringify(value); }
          if (body && mutation === 'extra-body-key') { const value = JSON.parse(body); value.type = 'spot'; body = JSON.stringify(value); }
          return transport(url, method, headers, body);
        };
        return run();
      };
      if (mutation === 'public-auth') adapter.v1PublicGetPublicGetInstruments = () => wrap(() => publicMethod.call(adapter));
      else adapter.v1PrivatePostPrivateGetTrades = params => wrap(() => privateMethod.call(adapter, params));
    } });
    await expect(readSpotHistoryRaw(request, f.dependencies)).rejects.toMatchObject({ code: 'transport' });
    expect(f.fetchMock).toHaveBeenCalledTimes(mutation === 'public-auth' ? 0 : 1);
  });
  it.each([401, 403, 429, 500])('bounds provider HTTP failure %i without returning provider text', async status => {
    const f = setup({ response: () => new Response('synthetic-cryptocom-secret', { status }) });
    await expect(readSpotHistoryRaw(request, f.dependencies)).rejects.toMatchObject({ code: status === 401 || status === 403 ? 'credentials' : status === 429 ? 'limit' : 'unavailable' });
    expect(f.fetchMock).toHaveBeenCalledTimes(1);
  });
  it('rejects a too-large response before parsing its body', async () => {
    const f = setup({ response: () => new Response('{}', { headers: { 'content-length': String(3 * 1024 * 1024 + 1) } }) });
    await expect(readSpotHistoryRaw(request, f.dependencies)).rejects.toMatchObject({ code: 'size' }); expect(f.fetchMock).toHaveBeenCalledTimes(1);
  });
  it('does not start HTTP after caller cancellation', async () => {
    const f = setup(), controller = new AbortController(); controller.abort();
    await expect(readSpotHistoryRaw(request, { ...f.dependencies, signal: controller.signal })).rejects.toMatchObject({ code: 'timeout' }); expect(f.fetchMock).not.toHaveBeenCalled();
  });
  it('closes a late response body after cancellation without starting private HTTP', async () => {
    const controller = new AbortController(), cancel = vi.fn();
    let complete: ((value: Response) => void) | undefined;
    const f = setup({ response: () => new Promise<Response>(resolve => { complete = resolve; }) });
    const task = readSpotHistoryRaw(request, { ...f.dependencies, signal: controller.signal });
    await vi.waitFor(() => expect(f.fetchMock).toHaveBeenCalledTimes(1)); controller.abort();
    await expect(task).rejects.toMatchObject({ code: 'timeout' });
    complete!(new Response(new ReadableStream({ cancel })));
    await vi.waitFor(() => expect(cancel).toHaveBeenCalledTimes(1)); expect(f.fetchMock).toHaveBeenCalledTimes(1);
  });
  it.each([{ startDate: '2026-08-28' }, { startDate: '2026-03-29', endDate: '2026-03-29' }, { startDate: '2026-09-29', endDate: '2026-09-29' }])('rejects oversized/out-of-retention/uncompleted date selections before HTTP: %j', async patch => {
    const f = setup(); await expect(readSpotHistoryRaw({ ...request, ...patch }, f.dependencies)).rejects.toMatchObject({ code: 'input' }); expect(f.fetchMock).not.toHaveBeenCalled();
  });
  it.each([{ startDate: '2026-08-29', endDate: '2026-09-28' }, { startDate: '2026-03-30', endDate: '2026-03-30' }])('sends exact dates for the31-day and calendar-six-month boundaries: %j', async patch => {
    const f = setup(); await readSpotHistoryRaw({ ...request, ...patch }, f.dependencies);
    expect(privateBody(f).params).toEqual({ instrument_name: 'BTC_USDT', start_time: Date.parse(patch.startDate + 'T00:00:00+09:00'), end_time: Date.parse(patch.endDate + 'T00:00:00+09:00') + 86400000, limit: 100 });
  });
  it('uses a one-way key-only shared private budget across owners without passing raw keys to the limiter', async () => {
    const marker = {} as ReturnType<typeof rateLimit.getCryptoComTradesRateLimit>;
    const general = vi.spyOn(rateLimit, 'getExchangeRequestRateLimit').mockReturnValue(marker);
    const privateLimit = vi.spyOn(rateLimit, 'getCryptoComTradesRateLimit').mockReturnValue(marker);
    const check = vi.spyOn(rateLimit, 'checkRateLimit').mockResolvedValue({ ok: true, limit: 1, remaining: 0, reset: now() + 1000 });
    try {
      for (const input of [request, { ...request, ownerId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' }, { ...request, credentials: { ...request.credentials, apiKey: 'rotated-synthetic-key' } }]) {
        const f = setup(); await readSpotHistoryRaw(input, { now, fetch: f.fetchMock });
      }
      const keys = check.mock.calls.map(([key]) => key).filter(key => key.startsWith('exchange:cryptocom:trades:'));
      const expected = 'exchange:cryptocom:trades:' + createHash('sha256').update(request.credentials.apiKey!).digest('hex');
      expect(keys).toHaveLength(3); expect(keys[0]).toBe(expected); expect(keys[1]).toBe(expected); expect(keys[2]).not.toBe(expected);
      expect(JSON.stringify(check.mock.calls)).not.toContain(request.credentials.apiKey); expect(JSON.stringify(check.mock.calls)).not.toContain(request.ownerId);
      expect(privateLimit).toHaveBeenCalledTimes(3); expect(general).toHaveBeenCalledTimes(6);
    } finally { check.mockRestore(); general.mockRestore(); privateLimit.mockRestore(); }
  });
  it('denies the dedicated private budget before private HTTP while public discovery consumes only the general budget', async () => {
    const f = setup(); f.budget.mockResolvedValueOnce({ ok: true }).mockResolvedValueOnce({ ok: false });
    await expect(readSpotHistoryRaw(request, f.dependencies)).rejects.toMatchObject({ code: 'limit' }); expect(f.fetchMock).toHaveBeenCalledTimes(1);
    expect(f.budget.mock.calls).toEqual([['cryptocom'], ['cryptocom:private']]);
  });
});
