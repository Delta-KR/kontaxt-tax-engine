import { createHash, createHmac } from 'node:crypto';
import { createRequire } from 'node:module';
import { describe, expect, it, vi } from 'vitest';
import Papa from 'papaparse';
import { readSpotHistoryRaw, type SpotHistoryAdapter, type SpotHistoryDependencies } from './spot-history.server';
import { spotHistoryCsv, spotHistoryJson, type SpotHistoryRequest } from './spot-history';

const request: SpotHistoryRequest = {
  ownerId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', exchangeSlug: 'gate', symbol: 'BTC/USDT',
  startDate: '2026-09-27', endDate: '2026-09-27', readOnlyConfirmation: true,
  credentials: { apiKey: 'gate-synthetic-key-only', secret: 'gate-synthetic-secret-only' },
};
const now = () => Date.parse('2026-09-28T01:00:00Z');
const timestamp = Date.parse('2026-09-27T03:00:00Z');
const from = Date.parse('2026-09-26T15:00:00Z') / 1000;
const to = Date.parse('2026-09-27T14:59:59Z') / 1000;
const market = () => ({ id: 'BTC_USDT', base: 'BTC', quote: 'USDT', trade_quotes: ['USDT', 'USDC'],
  amount_precision: 8, precision: 2, min_quote_amount: '3', trade_status: 'tradable' });
const fill = (patch: Record<string, unknown> = {}) => ({ id: '9007199254740993', order_id: '98765432109876543210',
  currency_pair: 'BTC_USDT', create_time: String(timestamp / 1000), create_time_ms: `${timestamp}.456`,
  side: 'buy', role: 'taker', amount: '2.000', price: '3.000', deal: '6.000', trade_quote: 'USDT',
  fee: '0.006', fee_currency: 'USDT', point_fee: '0', gt_fee: '0', ...patch });

type Setup = { marketBody?: unknown; historyBody?: unknown; historyText?: string; marketText?: string;
  response?: (url: URL, init: RequestInit) => Response | Promise<Response>; mutate?: (adapter: SpotHistoryAdapter) => void };
function setup(options: Setup = {}) {
  let adapter: SpotHistoryAdapter | undefined;
  const fetchMock = vi.fn(async (value: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(value));
    if (options.response) return options.response(url, init!);
    if (url.pathname === '/api/v4/spot/currency_pairs/BTC_USDT')
      return new Response(options.marketText ?? JSON.stringify(options.marketBody ?? market()));
    if (url.pathname === '/api/v4/spot/my_trades')
      return new Response(options.historyText ?? JSON.stringify(options.historyBody ?? [fill()]));
    throw new Error('UNEXPECTED_NETWORK_REQUEST');
  });
  const budget = vi.fn(async () => ({ ok: true }));
  const dependencies: SpotHistoryDependencies = { now, fetch: fetchMock, requestBudget: budget };
  if (options.mutate) dependencies.createAdapter = async (_id, input) => {
    const C = createRequire(import.meta.url)('ccxt').gate;
    adapter = new C({ ...input.credentials, enableRateLimit: false }) as SpotHistoryAdapter;
    options.mutate!(adapter);
    return adapter;
  };
  return { fetchMock, budget, dependencies, adapter: () => adapter };
}

describe('Gate native methods over the frozen CCXT transport', () => {
  it('uses only selected public market and one signed native page with exact native query/evidence', async () => {
    const f = setup(); const result = await readSpotHistoryRaw(request, f.dependencies);
    expect(f.fetchMock).toHaveBeenCalledTimes(2);
    const [publicUrl, publicInit] = f.fetchMock.mock.calls[0];
    expect(publicUrl).toBe('https://api.gateio.ws/api/v4/spot/currency_pairs/BTC_USDT');
    expect(publicInit).toMatchObject({ method: 'GET', cache: 'no-store', redirect: 'error' });
    expect(Object.keys(publicInit?.headers ?? {})).toHaveLength(0);
    const [privateUrl, privateInit] = f.fetchMock.mock.calls[1];
    const url = new URL(String(privateUrl));
    expect(Object.fromEntries(url.searchParams)).toEqual({ currency_pair: 'BTC_USDT', from: String(from), to: String(to), page: '1', limit: '100' });
    const headers = privateInit?.headers as Record<string, string>;
    expect(headers.KEY).toBe(request.credentials.apiKey);
    const signing = ['GET', url.pathname, url.search.slice(1), createHash('sha512').update('').digest('hex'), headers.Timestamp].join('\n');
    expect(headers.SIGN).toBe(createHmac('sha512', request.credentials.secret!).update(signing).digest('hex'));
    expect(result.gateEvidence).toEqual({ market: { rawJson: JSON.stringify({ ...market(), amount_precision: '8', precision: '2' }), jsonNumberPaths: ['/amount_precision', '/precision'] },
      request: { method: 'GET', path: '/api/v4/spot/my_trades', currencyPair: 'BTC_USDT', from, to, page: 1, limit: 100 } });
    expect(result.records[0]).toMatchObject({ id: fill().id, orderId: fill().order_id, timestamp, side: 'buy', price: '3.000', amount: '2.000', cost: '6.000', fees: [{ currency: 'USDT', cost: '0.006' }], normalization: 'ccxt-unverified' });
    expect(result).toMatchObject({ recordsReceived: 1, recordsOutsideRange: 0, status: 'single-page', coverage: 'unverified', permissionVerification: 'not-verified', economicValidation: 'unverified', taxImport: false, providerTimeFilter: 'from-to-requested-unverified' });
    expect(f.budget).toHaveBeenNthCalledWith(1, 'gate'); expect(f.budget).toHaveBeenNthCalledWith(2, 'gate');
    expect(spotHistoryJson(result)).toContain('trade_quotes'); expect(spotHistoryCsv(result)).toContain('gate_evidence');
  });
  it('never calls loadMarkets/fetchMyTrades and clears transient keys on success', async () => {
    const load = vi.fn(() => { throw Error('FORBIDDEN'); }), trades = vi.fn(() => { throw Error('FORBIDDEN'); });
    const f = setup({ mutate: adapter => { adapter.loadMarkets = load; adapter.fetchMyTrades = trades; } });
    await readSpotHistoryRaw(request, f.dependencies);
    expect(load).not.toHaveBeenCalled(); expect(trades).not.toHaveBeenCalled();
    expect(f.adapter()).toMatchObject({ apiKey: '', secret: '', password: '', uid: '' });
    expect(request.credentials.apiKey).toBe('gate-synthetic-key-only');
  });
  it('keeps numeric 256-digit IDs, decimals, nested pointers and microseconds before CCXT can round or rewrite them', async () => {
    const id = '9'.repeat(256);
    const raw = JSON.stringify(fill()).replace('"9007199254740993"', id).replace('"2.000"', '2.0000000000000000001')
      .replace('"0.006"', '-0.000000000000000001').replace('"3.000"', '3.0000000000000000001').replace('"6.000"', '6.0000000000000000002')
      .replace(/}$/, ',"unknown":{"value":12345678901234567890.123,"list":[1.2300]}}');
    const result = await readSpotHistoryRaw(request, setup({ historyText: `[${raw}]` }).dependencies);
    const row = result.records[0]; expect(row.id).toBe(id); expect(row.amount).toBe('2.0000000000000000001');
    expect(row.price).toBe('3.0000000000000000001'); expect(row.cost).toBe('6.0000000000000000002'); expect(row.fees[0].cost).toBe('-0.000000000000000001');
    expect(row.jsonNumberPaths).toEqual(['/id', '/amount', '/price', '/deal', '/fee', '/unknown/value', '/unknown/list/0']);
    expect(JSON.parse(row.rawJson!).unknown).toEqual({ value: '12345678901234567890.123', list: ['1.2300'] });
    expect(row.timestamp).toBe(timestamp);
  });
  it.each(['spot', 'unified', 'margin', 'cross_margin', 'unknown'])('does not discard spot fills because native account metadata says %s', async account => {
    const result = await readSpotHistoryRaw(request, setup({ historyBody: [fill({ account })] }).dependencies);
    expect(JSON.parse(result.records[0].rawJson!).account).toBe(account); expect(result.recordsReceived).toBe(1);
  });
  it.each([
    { fee: undefined }, { fee: null }, { fee: '-0.01' }, { fee: 'not-a-decimal' }, { fee_currency: '' }, { fee_currency: '\u0000' },
    { amount: '-2' }, { amount: null }, { amount: 'broken' }, { price: 'broken' }, { side: undefined }, { side: 'other' },
    { point_fee: '1' }, { gt_fee: '0.1', fee_currency: 'GT' }, { order_id: undefined }, { order_id: null },
  ])('preserves economically unsupported native fields for raw-only review: %j', async patch => {
    const native = fill(patch), result = await readSpotHistoryRaw(request, setup({ historyBody: [native] }).dependencies);
    expect(JSON.parse(result.records[0].rawJson!)).toEqual(JSON.parse(JSON.stringify(native)));
    expect(result.economicValidation).toBe('unverified'); expect(result.taxImport).toBe(false);
  });
  it.each([
    [{ deal: undefined }, '6'], [{ deal: null }, null], [{ deal: '5.5' }, '5.5'],
    [{ deal: undefined, amount: '2.0000000000000000001' }, null], [{ deal: undefined, amount: '-2' }, null],
  ])('uses native gross when present and derives only representable absent gross: %j', async (patch, expected) => {
    const result = await readSpotHistoryRaw(request, setup({ marketBody: { ...market(), trade_quotes: [] }, historyBody: [fill(patch as Record<string, unknown>)] }).dependencies);
    expect(result.records[0].cost).toBe(expected);
  });
  it.each([undefined, null, []].flatMap(trade_quotes => [undefined, 'USDT'].map(trade_quote => ({ trade_quotes, trade_quote }))))(
    'derives legacy missing gross only with preserved same-quote proof: %j', async ({ trade_quotes, trade_quote }) => {
      const native = fill({ deal: undefined, trade_quote });
      const result = await readSpotHistoryRaw(request, setup({ marketBody: { ...market(), trade_quotes }, historyBody: [native] }).dependencies);
      expect(result.records[0].cost).toBe('6');
      expect(JSON.parse(result.records[0].rawJson!)).toEqual(JSON.parse(JSON.stringify(native)));
    },
  );
  it.each(['USDC', null, '', ' USDT', 1].map(trade_quote => ({ trade_quote })))('does not derive gross from an ambiguous or different native quote: %j', async ({ trade_quote }) => {
    const native = fill({ deal: undefined, trade_quote });
    const result = await readSpotHistoryRaw(request, setup({ marketBody: { ...market(), trade_quotes: [] }, historyBody: [native] }).dependencies);
    expect(result.records[0].cost).toBeNull();
    expect(JSON.parse(result.records[0].rawJson!)).toEqual(JSON.parse(JSON.stringify({ ...native, trade_quote: typeof trade_quote === 'number' ? String(trade_quote) : trade_quote })));
    expect(result.records[0].jsonNumberPaths).toEqual(typeof trade_quote === 'number' ? ['/trade_quote'] : []);
  });
  it.each([['USDT'], ['USDT', 'USDC'], 'unknown', 1, {}].map(trade_quotes => ({ trade_quotes })))('does not derive missing gross from unified or malformed public quote evidence: %j', async ({ trade_quotes }) => {
    const native = fill({ deal: undefined });
    const result = await readSpotHistoryRaw(request, setup({ marketBody: { ...market(), trade_quotes }, historyBody: [native] }).dependencies);
    expect(result.records[0].cost).toBeNull(); expect(JSON.parse(result.records[0].rawJson!)).toEqual(JSON.parse(JSON.stringify(native)));
  });
  it('preserves a unified USD-priced USDC fill without inventing its missing settlement gross in raw exports', async () => {
    const nativeMarket = { ...market(), id: 'BTC_USD', quote: 'USD', trade_quotes: ['RLUSD', 'USD', 'USD1', 'USDC'] };
    const native = fill({ currency_pair: 'BTC_USD', price: '30000', amount: '0.1', deal: undefined, trade_quote: 'USDC', fee_currency: 'USDC' });
    const f = setup({ response: url => new Response(JSON.stringify(url.pathname.includes('/currency_pairs/') ? nativeMarket : [native])) });
    const result = await readSpotHistoryRaw({ ...request, symbol: 'BTC/USD' }, f.dependencies);
    expect(result.records[0]).toMatchObject({ price: '30000', amount: '0.1', cost: null });
    expect(JSON.parse(result.records[0].rawJson!)).toEqual(JSON.parse(JSON.stringify(native)));
    expect(JSON.parse(spotHistoryJson(result)).records[0].cost).toBeNull();
    const csv = Papa.parse<string[]>(spotHistoryCsv(result)).data;
    const header = csv.findIndex(row => row[0] === 'row');
    expect(csv[header + 1][csv[header].indexOf('cost')]).toBe('');
    expect(JSON.parse(csv[header + 1][csv[header].indexOf('rawJson')])).toEqual(JSON.parse(JSON.stringify(native)));
  });
  it('does not derive legacy gross when its market source evidence is unavailable', async () => {
    const result = await readSpotHistoryRaw(request, setup({ marketBody: { ...market(), trade_quotes: [], text: request.credentials.apiKey }, historyBody: [fill({ deal: undefined })] }).dependencies);
    expect(result.gateEvidence).toBeUndefined(); expect(result.records[0].cost).toBeNull(); expect(result.records[0].rawStatus).toBe('source-row');
  });
  it('validates all native rows before local execution-time filtering, retaining original page positions', async () => {
    const at = (ms: number, id: string) => fill({ id, create_time: String(ms / 1000), create_time_ms: String(ms) });
    const result = await readSpotHistoryRaw(request, setup({ historyBody: [at(from * 1000 - 1, '1'), at(from * 1000, '2'), at(to * 1000 + 999, '3'), at((to + 1) * 1000, '4')] }).dependencies);
    expect(result.recordsReceived).toBe(4); expect(result.recordsOutsideRange).toBe(2);
    expect(result.records.map(row => [row.row, row.id])).toEqual([[1, '2'], [2, '3']]);
  });
  it.each([[], Array.from({ length: 100 }, (_, i) => fill({ id: String(i + 1) }))].map(historyBody => ({ historyBody })))('never asserts complete history for an empty or full native page', async ({ historyBody }) => {
    const result = await readSpotHistoryRaw(request, setup({ historyBody }).dependencies);
    expect(result.recordsReceived).toBe(historyBody.length); expect(result.coverage).toBe('unverified'); expect(result).not.toHaveProperty('nextCursor');
  });
  it.each([
    { id: undefined }, { id: '01' }, { id: '-1' }, { id: '1e3' }, { id: '1.0' }, { id: '9'.repeat(257) },
    { order_id: 'not-id' }, { currency_pair: 'ETH_USDT' }, { currency_pair: undefined }, { create_time: null },
    { create_time: '1e9' }, { create_time: '-1' }, { create_time_ms: null }, { create_time_ms: `${timestamp + 1000}` },
    { create_time: undefined, create_time_ms: undefined }, { create_time: String(now() / 1000 + 1), create_time_ms: undefined },
  ])('rejects damaged identity or timestamp before returning any page: %j', async patch => {
    await expect(readSpotHistoryRaw(request, setup({ historyBody: [fill(), fill({ id: '2', ...patch })] }).dependencies)).rejects.toMatchObject({ code: 'invalid' });
  });
  it.each([
    [fill(), fill()], [fill(), fill({ fee: '2' })], { data: [fill()] }, [null],
  ].map(historyBody => ({ historyBody })))('rejects duplicate IDs or a non-array/non-object native page: %j', async ({ historyBody }) => {
    await expect(readSpotHistoryRaw(request, setup({ historyBody }).dependencies)).rejects.toMatchObject({ code: 'invalid' });
  });
  it('rejects 101 native rows without allowing CCXT to cap the array', async () => {
    await expect(readSpotHistoryRaw(request, setup({ historyBody: Array.from({ length: 101 }, (_, i) => fill({ id: String(i + 1) })) }).dependencies)).rejects.toMatchObject({ code: 'size' });
  });
  it.each(['market', 'history'])('rejects decoded duplicate JSON object keys in %s', async phase => {
    const f = setup(phase === 'market' ? { marketText: '{"id":"WRONG","\\u0069d":"BTC_USDT","base":"BTC","quote":"USDT"}' }
      : { historyText: `[${JSON.stringify(fill()).replace('"fee":"0.006"', '"fee":"1","\\u0066ee":"0.006"')}]` });
    await expect(readSpotHistoryRaw(request, f.dependencies)).rejects.toMatchObject({ code: 'invalid' });
  });
  it.each([[market()], { ...market(), id: 'ETH_USDT' }, { ...market(), base: 'ETH' }, { ...market(), quote: 'USD' }].map(marketBody => ({ marketBody })))('rejects wrong public identity before sending private credentials', async ({ marketBody }) => {
    const f = setup({ marketBody }); await expect(readSpotHistoryRaw(request, f.dependencies)).rejects.toMatchObject({ code: 'market' });
    expect(f.fetchMock).toHaveBeenCalledTimes(1);
  });
  it.each([undefined, null, [], ['USDT', 'USDC'], 'unknown'].map(trade_quotes => ({ trade_quotes })))('preserves public trade_quotes without interpreting economics: %j', async ({ trade_quotes }) => {
    const result = await readSpotHistoryRaw(request, setup({ marketBody: { ...market(), trade_quotes } }).dependencies);
    expect(JSON.parse(result.gateEvidence!.market.rawJson)).toEqual(JSON.parse(JSON.stringify({ ...market(), amount_precision: '8', precision: '2', trade_quotes })));
  });
  it.each([{ account: 'spot' }, { page: 2 }, { limit: 101 }, { from: from + 1 }, { to: to + 1 }, { currency_pair: 'ETH_USDT' }])('rejects native query mutation before private fetch: %j', async patch => {
    const f = setup({ mutate: adapter => { const original = adapter.privateSpotGetMyTrades!; adapter.privateSpotGetMyTrades = params => original.call(adapter, { ...params, ...patch } as typeof params); } });
    await expect(readSpotHistoryRaw(request, f.dependencies)).rejects.toMatchObject({ code: 'transport' }); expect(f.fetchMock).toHaveBeenCalledTimes(1);
  });
  it('binds fingerprints to the app owner and key without interpreting the fingerprint as a native UID', async () => {
    const first = await readSpotHistoryRaw(request, setup().dependencies);
    const second = await readSpotHistoryRaw({ ...request, ownerId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' }, setup().dependencies);
    const rotated = await readSpotHistoryRaw({ ...request, credentials: { ...request.credentials, apiKey: 'rotated-synthetic-key' } }, setup().dependencies);
    expect(first.credentialFingerprint).not.toBe(second.credentialFingerprint); expect(first.credentialFingerprint).not.toBe(rotated.credentialFingerprint);
    expect(first).not.toHaveProperty('accountId');
  });
  it('suppresses reflected native auth signatures in raw rows and market evidence', async () => {
    const f = setup({ response: (url, init) => new Response(JSON.stringify(url.pathname.includes('/currency_pairs/')
      ? { ...market(), text: request.credentials.apiKey }
      : [fill({ text: (init.headers as Record<string, string>).SIGN })])) });
    const result = await readSpotHistoryRaw(request, f.dependencies);
    expect(result.gateEvidence).toBeUndefined(); expect(result.records[0].rawStatus).toBe('unavailable');
    const exported = spotHistoryJson(result) + spotHistoryCsv(result);
    const signature = (f.fetchMock.mock.calls[1][1]!.headers as Record<string, string>).SIGN;
    expect(exported).not.toContain(signature); expect(exported).not.toContain(request.credentials.apiKey);
  });
  it('rejects a 31-day scope before any public or private request', async () => {
    const f = setup(); await expect(readSpotHistoryRaw({ ...request, startDate: '2026-08-28' }, f.dependencies)).rejects.toMatchObject({ code: 'input' });
    expect(f.fetchMock).not.toHaveBeenCalled();
  });
  it('stops before networking when the provider request budget rejects', async () => {
    const f = setup(); f.budget.mockResolvedValue({ ok: false });
    await expect(readSpotHistoryRaw(request, f.dependencies)).rejects.toMatchObject({ code: 'limit' }); expect(f.fetchMock).not.toHaveBeenCalled();
  });
  it.each([
    ['https://api.gateio.ws/api/v4/spot/currency_pairs', 'GET', undefined],
    ['https://api.gateio.ws/api/v4/spot/currency_pairs/BTC_USDT?currency_pair=BTC_USDT', 'GET', undefined],
    ['https://api.gateio.ws/api/v4/spot/currency_pairs/BTC_USDT', 'POST', undefined],
    ['https://api.gateio.ws/api/v4/spot/currency_pairs/BTC_USDT', 'GET', { KEY: 'gate-synthetic-key-only' }],
    ['https://api.gateio.ws.evil.example/api/v4/spot/currency_pairs/BTC_USDT', 'GET', undefined],
  ] as const)('rejects changed public endpoint/auth before networking: %s %s', async (url, method, headers) => {
    const f = setup({ mutate: adapter => { adapter.publicSpotGetCurrencyPairsCurrencyPair = () => adapter.fetch(url, method, headers); } });
    await expect(readSpotHistoryRaw(request, f.dependencies)).rejects.toMatchObject({ code: 'transport' }); expect(f.fetchMock).not.toHaveBeenCalled();
    expect(f.adapter()).toMatchObject({ apiKey: '', secret: '' });
  });
  it('rejects an extra native history request instead of silently concatenating pages', async () => {
    const f = setup({ mutate: adapter => { const original = adapter.privateSpotGetMyTrades!;
      adapter.privateSpotGetMyTrades = async params => { await original.call(adapter, params); return original.call(adapter, params); };
    } });
    await expect(readSpotHistoryRaw(request, f.dependencies)).rejects.toMatchObject({ code: 'transport' }); expect(f.fetchMock).toHaveBeenCalledTimes(2);
  });
  it.each([[401, 'credentials'], [403, 'credentials'], [429, 'limit'], [418, 'limit'], [500, 'unavailable'], [302, 'transport']] as const)(
    'suppresses provider HTTP %s contents and clears the adapter credentials', async (status, code) => {
      const f = setup({ mutate: () => {}, response: () => new Response(request.credentials.secret, { status }) });
      await expect(readSpotHistoryRaw(request, f.dependencies)).rejects.toMatchObject({ code });
      expect(f.adapter()).toMatchObject({ apiKey: '', secret: '' });
    },
  );
  it('enforces declared and streamed byte limits before parsing the native source', async () => {
    const declared = setup({ response: () => new Response('{}', { headers: { 'content-length': String(3 * 1024 * 1024 + 1) } }) });
    await expect(readSpotHistoryRaw(request, declared.dependencies)).rejects.toMatchObject({ code: 'size' });
    let cancelled = false;
    const streamed = setup({ response: () => new Response(new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array(3 * 1024 * 1024 + 1)); }, cancel() { cancelled = true; } })) });
    await expect(readSpotHistoryRaw(request, streamed.dependencies)).rejects.toMatchObject({ code: 'size' }); expect(cancelled).toBe(true);
  });
  it('does not continue to the private endpoint when a public response resolves after abort', async () => {
    const controller = new AbortController();
    let cancelled = false;
    let release!: (response: Response) => void, started!: () => void;
    const entered = new Promise<void>(resolve => { started = resolve; });
    const f = setup({ mutate: () => {}, response: () => { started(); return new Promise<Response>(resolve => { release = resolve; }); } });
    const result = readSpotHistoryRaw(request, { ...f.dependencies, signal: controller.signal });
    const rejected = expect(result).rejects.toMatchObject({ code: 'timeout' });
    await entered; controller.abort(); await rejected;
    release(new Response(new ReadableStream({ start(stream) { stream.enqueue(new TextEncoder().encode(JSON.stringify(market()))); }, cancel() { cancelled = true; } })));
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(cancelled).toBe(true); expect(f.fetchMock).toHaveBeenCalledTimes(1); expect(f.adapter()).toMatchObject({ apiKey: '', secret: '' });
  });
  it('cancels an unfinished private response body on abort and never exposes partial rows', async () => {
    const controller = new AbortController();
    let started!: () => void, cancelled = false;
    const entered = new Promise<void>(resolve => { started = resolve; });
    const f = setup({ mutate: () => {}, response: url => url.pathname.includes('/currency_pairs/') ? new Response(JSON.stringify(market()))
      : new Response(new ReadableStream({ start(stream) { stream.enqueue(new TextEncoder().encode('[')); }, pull() { started(); return new Promise(() => {}); }, cancel() { cancelled = true; } })) });
    const result = readSpotHistoryRaw(request, { ...f.dependencies, signal: controller.signal });
    const rejected = expect(result).rejects.toMatchObject({ code: 'timeout' });
    await entered; controller.abort(); await rejected; await new Promise(resolve => setTimeout(resolve, 0));
    expect(cancelled).toBe(true); expect(f.adapter()).toMatchObject({ apiKey: '', secret: '' });
  });
});
