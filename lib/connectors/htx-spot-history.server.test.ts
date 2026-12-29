import { createHmac } from 'node:crypto';
import { createRequire } from 'node:module';
import Papa from 'papaparse';
import { describe, expect, it, vi } from 'vitest';
import { readSpotHistoryRaw, type SpotHistoryAdapter, type SpotHistoryDependencies } from './spot-history.server';
import { spotHistoryCsv, spotHistoryJson, type SpotHistoryRequest } from './spot-history';

const request: SpotHistoryRequest = { ownerId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', exchangeSlug: 'htx', symbol: 'BTC/USDT',
  startDate: '2026-09-28', endDate: '2026-09-28', credentials: { apiKey: 'synthetic-htx-api-key', secret: 'synthetic-htx-secret' }, readOnlyConfirmation: true };
const now = () => Date.parse('2026-09-29T01:00:00Z');
const time = Date.parse('2026-09-28T03:00:00Z');
const start = Date.parse('2026-09-27T15:00:00Z'), end = Date.parse('2026-09-28T14:59:59.999Z');
const market = () => ({ symbol: 'btcusdt', 'base-currency': 'btc', 'quote-currency': 'usdt', 'price-precision': 2,
  'amount-precision': 8, 'symbol-partition': 'main', state: 'online', 'value-precision': 8, 'min-order-value': 5,
  'leverage-ratio': 3, 'super-margin-leverage-ratio': 5 });
const fill = (patch: Record<string, unknown> = {}) => ({ id: '9007199254740997', 'trade-id': '9007199254740993',
  'order-id': '9007199254740995', 'match-id': '5014', symbol: 'btcusdt', 'created-at': time, type: 'buy-market',
  source: 'spot-web', role: 'maker', price: '30000.00000000', 'filled-amount': '0.10000000', 'filled-fees': '0.0001',
  'fee-currency': 'btc', 'filled-points': '0', 'fee-deduct-currency': '', 'fee-deduct-state': 'done', ...patch });
type Options = { markets?: unknown; rows?: unknown; publicText?: string; privateText?: string;
  response?: (url: URL, init: RequestInit) => Response | Promise<Response>; mutate?: (adapter: SpotHistoryAdapter) => void };
function setup(options: Options = {}) {
  let adapter: SpotHistoryAdapter | undefined;
  const fetchMock = vi.fn(async (value: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(value));
    if (options.response) return options.response(url, init!);
    if (url.pathname === '/v1/common/symbols') return new Response(options.publicText ?? JSON.stringify({ status: 'ok', data: options.markets ?? [market()] }));
    if (url.pathname === '/v1/order/matchresults') return new Response(options.privateText ?? JSON.stringify({ status: 'ok', data: options.rows ?? [fill()] }));
    throw new Error('UNEXPECTED_NETWORK');
  });
  const budget = vi.fn(async () => ({ ok: true }));
  const dependencies: SpotHistoryDependencies = { now, fetch: fetchMock, requestBudget: budget };
  if (options.mutate) dependencies.createAdapter = async (_id, input) => {
    const C = createRequire(import.meta.url)('ccxt').htx;
    adapter = new C({ ...input.credentials, enableRateLimit: false }) as SpotHistoryAdapter;
    options.mutate!(adapter); return adapter;
  };
  return { fetchMock, budget, dependencies, adapter: () => adapter };
}
const source = (native: ReturnType<typeof fill>) => JSON.parse(JSON.stringify({ ...native, 'created-at': String(native['created-at']) }));

describe('HTX native record collection through actual frozen CCXT', () => {
  it('uses only native spot symbols and signed matchresults, preserving request, market and page identities', async () => {
    const f = setup(), result = await readSpotHistoryRaw(request, f.dependencies);
    expect(f.fetchMock).toHaveBeenCalledTimes(2);
    expect(f.fetchMock.mock.calls[0][0]).toBe('https://api.huobi.pro/v1/common/symbols');
    expect(Object.keys(f.fetchMock.mock.calls[0][1]?.headers ?? {})).toHaveLength(0);
    const url = new URL(String(f.fetchMock.mock.calls[1][0]));
    expect(url.hostname).toBe('api.huobi.pro'); expect(url.pathname).toBe('/v1/order/matchresults');
    expect(Object.fromEntries([...url.searchParams].filter(([key]) => !['AccessKeyId', 'SignatureMethod', 'SignatureVersion', 'Timestamp', 'Signature'].includes(key))))
      .toEqual({ symbol: 'btcusdt', 'start-time': String(start), 'end-time': String(end), size: '100', direct: 'next' });
    expect(url.searchParams.get('AccessKeyId')).toBe(request.credentials.apiKey);
    expect(url.searchParams.get('SignatureMethod')).toBe('HmacSHA256'); expect(url.searchParams.get('SignatureVersion')).toBe('2');
    const unsigned = url.search.slice(1).split('&').filter(part => !part.startsWith('Signature=')).join('&');
    expect(url.searchParams.get('Signature')).toBe(createHmac('sha256', request.credentials.secret!).update(['GET', url.hostname, url.pathname, unsigned].join('\n')).digest('base64'));
    expect(result.htxEvidence).toMatchObject({ request: { method: 'GET', path: '/v1/order/matchresults', symbol: 'btcusdt', startTime: start, endTime: end, size: 100, direct: 'next' },
      pageRecordIds: [fill().id], pagination: { nextFrom: fill().id, state: 'next-page-available' } });
    expect(result.records[0]).toMatchObject({ id: fill().id, orderId: fill()['order-id'], timestamp: time, side: 'buy', price: '30000.00000000', amount: '0.10000000', cost: '3000', fees: [{ currency: 'BTC', cost: '0.0001' }] });
    expect(JSON.parse(result.records[0].rawJson!)).toEqual(source(fill()));
    expect(result.records[0].jsonNumberPaths).toEqual(['/created-at']);
    expect(result).toMatchObject({ providerTimeFilter: 'from-to-requested-unverified', status: 'single-page', coverage: 'unverified', taxImport: false, economicValidation: 'unverified', permissionVerification: 'not-verified' });
    expect(result.htxEvidence!.market.jsonNumberPaths).toContain('/leverage-ratio');
    expect(f.budget).toHaveBeenNthCalledWith(1, 'htx'); expect(f.budget).toHaveBeenNthCalledWith(2, 'htx');
    const csv = Papa.parse<string[]>(spotHistoryCsv(result)).data;
    expect(JSON.parse(csv.find(row => row[0] === 'htx_evidence')![1])).toEqual(result.htxEvidence);
    expect(JSON.parse(spotHistoryJson(result)).records[0].id).toBe(fill().id);
  });
  it('never discovers derivatives or calls normalized trade conversion, and clears adapter keys', async () => {
    const load = vi.fn(() => { throw Error('FORBIDDEN'); }), trades = vi.fn(() => { throw Error('FORBIDDEN'); });
    const f = setup({ mutate: adapter => { adapter.loadMarkets = load; adapter.fetchMyTrades = trades; } });
    await readSpotHistoryRaw(request, f.dependencies);
    expect(load).not.toHaveBeenCalled(); expect(trades).not.toHaveBeenCalled();
    expect(f.adapter()).toMatchObject({ apiKey: '', secret: '', password: '', uid: '' });
    expect(request.credentials.secret).toBe('synthetic-htx-secret');
  });
  it('replays the actual public BTC/USDT market shape without treating leverage capability as a non-spot trade', async () => {
    // Public unsigned /v1/common/symbols captured 2026-09-29; no account data.
    const btc = '{"base-currency":"btc","quote-currency":"usdt","price-precision":2,"amount-precision":6,"symbol-partition":"main","symbol":"btcusdt","state":"online","value-precision":8,"min-order-amt":0.00001,"max-order-amt":1000,"min-order-value":1,"limit-order-min-order-amt":0.00001,"limit-order-max-order-amt":1000,"limit-order-max-buy-amt":1000,"limit-order-max-sell-amt":1000,"buy-limit-must-less-than":1.1,"sell-limit-must-greater-than":0.9,"sell-market-min-order-amt":0.00001,"sell-market-max-order-amt":17,"buy-market-max-order-value":1500000,"market-sell-order-rate-must-less-than":0.01,"market-buy-order-rate-must-less-than":0.01,"leverage-ratio":5,"super-margin-leverage-ratio":3,"funding-leverage-ratio":3,"api-trading":"enabled","tags":"activities"}';
    const result = await readSpotHistoryRaw(request, setup({ publicText: `{"status":"ok","data":[${btc}]}` }).dependencies);
    expect(JSON.parse(result.htxEvidence!.market.rawJson)).toMatchObject({ 'min-order-amt': '0.00001', 'leverage-ratio': '5', 'funding-leverage-ratio': '3', 'api-trading': 'enabled' });
    expect(result.htxEvidence!.market.jsonNumberPaths).toContain('/funding-leverage-ratio'); expect(result.records).toHaveLength(1);
  });
  it('does not reject selected BTC because the same public catalogue contains native Unicode symbols', async () => {
    const markets = ['人生k线', '龙虾', '我踏马来了', '牛来', '老子', '币安人生'].map(base => ({ ...market(), symbol: `${base}usdt`, 'base-currency': base }));
    const result = await readSpotHistoryRaw(request, setup({ markets: [...markets, market()] }).dependencies);
    expect(JSON.parse(result.htxEvidence!.market.rawJson).symbol).toBe('btcusdt'); expect(result.records).toHaveLength(1);
  });
  it('preserves 256-digit numeric record IDs and exact decimal tokens before any Number projection', async () => {
    const id = '9'.repeat(256), text = JSON.stringify(fill()).replace('"9007199254740997"', id)
      .replace('"0.10000000"', '0.1000000000000000001').replace('"0.0001"', '-0.000000000000000001');
    const result = await readSpotHistoryRaw(request, setup({ privateText: `{"status":"ok","data":[${text}]}` }).dependencies);
    expect(result.records[0]).toMatchObject({ id, amount: '0.1000000000000000001', cost: null, fees: [{ currency: 'BTC', cost: '-0.000000000000000001' }] });
    expect(result.records[0].jsonNumberPaths).toEqual(['/id', '/created-at', '/filled-amount', '/filled-fees']);
    expect(result.htxEvidence!.pageRecordIds).toEqual([id]); expect(result.htxEvidence!.pagination.nextFrom).toBe(id);
  });
  it.each([undefined, '1', '999999999999999999999999999'])('keeps record id distinct from optional trade-id %s', async tradeId => {
    const result = await readSpotHistoryRaw(request, setup({ rows: [fill({ 'trade-id': tradeId })] }).dependencies);
    expect(result.records[0].id).toBe(fill().id); expect(result.htxEvidence!.pagination.nextFrom).toBe(fill().id);
  });
  it.each(['spot-web', 'margin-api', 'super-margin-api', 'unknown'])('preserves factual fills with source %s without an account borrowing filter', async value => {
    const result = await readSpotHistoryRaw(request, setup({ rows: [fill({ source: value })] }).dependencies);
    expect(JSON.parse(result.records[0].rawJson!).source).toBe(value); expect(result.records[0].side).toBe('buy');
  });
  it.each([null, '', '0', '0.0000'])('projects a completed HT deduction using its actual fee leg when ordinary fees are explicitly %j', async ordinary => {
    const native = fill({ 'filled-fees': ordinary, 'fee-currency': '', 'filled-points': '0.0123', 'fee-deduct-currency': 'ht', 'fee-deduct-state': 'done' });
    const result = await readSpotHistoryRaw(request, setup({ rows: [native] }).dependencies);
    expect(result.records[0].fees).toEqual([{ currency: 'HT', cost: '0.0123' }]); expect(JSON.parse(result.records[0].rawJson!)).toEqual(source(native));
  });
  it('keeps a missing ordinary fee field distinct from an explicit empty leg during HT deduction', async () => {
    const native = fill({ 'filled-fees': undefined, 'filled-points': '0.0123', 'fee-deduct-currency': 'ht', 'fee-deduct-state': 'done' });
    const result = await readSpotHistoryRaw(request, setup({ rows: [native] }).dependencies);
    expect(result.records[0].fees).toEqual([]); expect(JSON.parse(result.records[0].rawJson!)).toEqual(source(native));
  });
  it.each([
    { 'filled-fees': undefined }, { 'filled-fees': null }, { 'filled-fees': '-0.0001' }, { 'filled-fees': 'broken' },
    { 'filled-fees': '0', 'filled-points': '0.1', 'fee-deduct-currency': 'ht', 'fee-deduct-state': 'ongoing' },
    { 'filled-fees': '0', 'filled-points': '0.1', 'fee-deduct-currency': 'hbpoint', 'fee-deduct-state': 'done' },
    { 'filled-points': '0.1', 'fee-deduct-currency': 'ht', 'fee-deduct-state': 'done' },
    { 'filled-amount': '-0.1' }, { 'filled-amount': 'broken' }, { price: null }, { type: 'other' }, { 'order-id': null },
  ])('retains unsupported economics for raw-only review without guessing: %j', async patch => {
    const native = fill(patch), result = await readSpotHistoryRaw(request, setup({ rows: [native] }).dependencies);
    expect(JSON.parse(result.records[0].rawJson!)).toEqual(source(native)); expect(result.taxImport).toBe(false);
  });
  it('does not present ongoing HT or HBPOINT deductions as settled HT expenses', async () => {
    for (const patch of [{ 'fee-deduct-currency': 'ht', 'fee-deduct-state': 'ongoing' }, { 'fee-deduct-currency': 'hbpoint', 'fee-deduct-state': 'done' }]) {
      const result = await readSpotHistoryRaw(request, setup({ rows: [fill({ 'filled-fees': '0', 'filled-points': '0.1', ...patch })] }).dependencies);
      expect(result.records[0].fees).toEqual([{ currency: 'BTC', cost: '0' }]);
    }
  });
  it('uses the last native response ID without numeric sorting or a trade-id substitute', async () => {
    const f = setup({ rows: ['99', '3', '71'].map(id => fill({ id, 'trade-id': '555' })) });
    const result = await readSpotHistoryRaw({ ...request, htxFrom: '7' }, f.dependencies);
    expect(new URL(String(f.fetchMock.mock.calls[1][0])).searchParams.get('from')).toBe('7');
    expect(result.htxEvidence).toMatchObject({ pageRecordIds: ['99', '3', '71'], request: { from: '7' }, pagination: { nextFrom: '71', state: 'next-page-available' } });
    expect(result.records.map(row => row.id)).toEqual(['99', '3', '71']);
  });
  it.each([{ rows: [], from: undefined, state: 'empty-page', next: null }, { rows: [], from: '5', state: 'empty-page', next: null },
    { rows: [fill({ id: '5' })], from: '5', state: 'stalled', next: null }, { rows: [fill({ id: '5' })], from: undefined, state: 'next-page-available', next: '5' }])(
    'distinguishes empty, repeated and partial pages without a completeness claim: %j', async ({ rows, from, state, next }) => {
      const result = await readSpotHistoryRaw({ ...request, ...(from ? { htxFrom: from } : {}) }, setup({ rows }).dependencies);
      expect(result.htxEvidence!.pagination).toEqual({ nextFrom: next, state }); expect(result.coverage).toBe('unverified');
    },
  );
  it('validates and counts out-of-range records before filtering, and uses the last raw record for continuation', async () => {
    const rows = [fill({ id: '9', 'created-at': start - 1 }), fill({ id: '2', 'created-at': start }), fill({ id: '8', 'created-at': end }), fill({ id: '1', 'created-at': end + 1 })];
    const result = await readSpotHistoryRaw(request, setup({ rows }).dependencies);
    expect(result.recordsReceived).toBe(4); expect(result.recordsOutsideRange).toBe(2); expect(result.records.map(row => [row.row, row.id])).toEqual([[1, '2'], [2, '8']]);
    expect(result.htxEvidence!.pageRecordIds).toEqual(['9', '2', '8', '1']); expect(result.htxEvidence!.pagination.nextFrom).toBe('1');
  });
  it.each([
    { id: undefined }, { id: '01' }, { id: '-1' }, { id: '1e3' }, { id: '1.0' }, { id: '9'.repeat(257) },
    { symbol: 'ethusdt' }, { symbol: undefined }, { 'created-at': undefined }, { 'created-at': null }, { 'created-at': '1e12' },
    { 'created-at': `${time}.1` }, { 'created-at': '-1' }, { 'created-at': '9007199254740993' }, { 'created-at': now() + 1 },
  ])('rejects damaged identities and record timestamps before any source row is hidden: %j', async patch => {
    await expect(readSpotHistoryRaw(request, setup({ rows: [fill(), fill({ id: '2', ...patch })] }).dependencies)).rejects.toMatchObject({ code: 'invalid' });
  });
  it.each([{ status: 'error', data: [] }, { data: [] }, { status: 'ok', data: {} }, { status: 'ok', data: [null] }, []].map(payload => ({ payload })))('rejects malformed native history envelopes: %j', async ({ payload }) => {
    await expect(readSpotHistoryRaw(request, setup({ privateText: JSON.stringify(payload) }).dependencies)).rejects.toMatchObject({ code: 'invalid' });
  });
  it.each([{ rows: [fill(), fill()] }, { rows: [fill(), fill({ 'filled-fees': '2' })] }])('rejects duplicate native record IDs even when economic values differ', async ({ rows }) => {
    await expect(readSpotHistoryRaw(request, setup({ rows }).dependencies)).rejects.toMatchObject({ code: 'invalid' });
  });
  it('accepts exactly 100 source rows and rejects 101 before any native slice', async () => {
    const rows = Array.from({ length: 100 }, (_, i) => fill({ id: String(i + 1) }));
    expect((await readSpotHistoryRaw(request, setup({ rows }).dependencies)).recordsReceived).toBe(100);
    await expect(readSpotHistoryRaw(request, setup({ rows: [...rows, fill({ id: '101' })] }).dependencies)).rejects.toMatchObject({ code: 'size' });
  });
  it.each(['market', 'history'])('rejects decoded duplicate JSON keys in %s', async phase => {
    const duplicate = phase === 'market' ? `{"status":"ok","data":[${JSON.stringify(market()).replace('"symbol":"btcusdt"', '"symbol":"ethusdt","\\u0073ymbol":"btcusdt"')}]}`
      : `{"status":"ok","data":[${JSON.stringify(fill()).replace('"filled-fees":"0.0001"', '"filled-fees":"1","filled-fees":"0.0001"')}]}`;
    await expect(readSpotHistoryRaw(request, setup(phase === 'market' ? { publicText: duplicate } : { privateText: duplicate }).dependencies)).rejects.toMatchObject({ code: 'invalid' });
  });
  it.each([{ markets: [] }, { markets: [market(), market()] }, { markets: [market(), { ...market(), symbol: '' }] }, { markets: [market(), { ...market(), symbol: 'bad\u0000' }] },
    { markets: [{ ...market(), 'base-currency': 'eth' }] }, { markets: [{ ...market(), 'quote-currency': 'usd' }] }])('rejects missing or contradictory market proof before private authentication: %j', async options => {
    const f = setup(options); await expect(readSpotHistoryRaw(request, f.dependencies)).rejects.toMatchObject({ code: 'market' }); expect(f.fetchMock).toHaveBeenCalledTimes(1);
  });
  it.each([{ account: 'spot' }, { direct: 'prev' }, { size: 101 }, { 'start-time': start + 1 }, { 'end-time': end - 1 }, { symbol: 'ethusdt' }, { from: '1' }])('blocks changed native query before private HTTP: %j', async patch => {
    const f = setup({ mutate: adapter => { const original = adapter.spotPrivateGetV1OrderMatchresults!;
      adapter.spotPrivateGetV1OrderMatchresults = params => original.call(adapter, { ...params, ...patch } as typeof params); } });
    await expect(readSpotHistoryRaw(request, f.dependencies)).rejects.toMatchObject({ code: 'transport' }); expect(f.fetchMock).toHaveBeenCalledTimes(1);
  });
  it('suppresses decoded and URL-encoded signature echoes without exposing signed query strings', async () => {
    const f = setup({ response: url => new Response(JSON.stringify({ status: 'ok', data: url.pathname === '/v1/common/symbols' ? [market()]
      : [fill({ id: '1', text: url.searchParams.get('Signature') }), fill({ id: '2', text: encodeURIComponent(url.searchParams.get('Signature')!) })] })) });
    const result = await readSpotHistoryRaw(request, f.dependencies), url = new URL(String(f.fetchMock.mock.calls[1][0]));
    expect(result.records.map(row => row.rawStatus)).toEqual(['unavailable', 'unavailable']);
    const exported = spotHistoryCsv(result) + spotHistoryJson(result);
    for (const secret of [url.searchParams.get('Signature')!, encodeURIComponent(url.searchParams.get('Signature')!), request.credentials.apiKey!, request.credentials.secret!]) expect(exported).not.toContain(secret);
  });
  it('keeps owner and rotated key credential scopes separate without claiming exchange UID proof', async () => {
    const first = await readSpotHistoryRaw(request, setup().dependencies);
    const other = await readSpotHistoryRaw({ ...request, ownerId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' }, setup().dependencies);
    const rotated = await readSpotHistoryRaw({ ...request, credentials: { ...request.credentials, apiKey: 'another-synthetic-key' } }, setup().dependencies);
    expect(first.credentialFingerprint).not.toBe(other.credentialFingerprint); expect(first.credentialFingerprint).not.toBe(rotated.credentialFingerprint); expect(first).not.toHaveProperty('accountId');
  });
  it.each([{ startDate: '2026-09-26' }, { startDate: '2026-05-30', endDate: '2026-05-30' }, { htxFrom: '01' }, { htxFrom: '1e9' }, { htxFrom: '9'.repeat(257) }])('rejects invalid date/cursor input before any network call: %j', async patch => {
    const f = setup(); await expect(readSpotHistoryRaw({ ...request, ...patch }, f.dependencies)).rejects.toMatchObject({ code: 'input' }); expect(f.fetchMock).not.toHaveBeenCalled();
  });
  it('accepts two full KST days and signs their exact millisecond endpoints', async () => {
    const f = setup(); const result = await readSpotHistoryRaw({ ...request, startDate: '2026-09-27' }, f.dependencies);
    expect(result.htxEvidence!.request.startTime).toBe(start - 86_400_000); expect(result.htxEvidence!.request.endTime).toBe(end);
    expect(new URL(String(f.fetchMock.mock.calls[1][0])).searchParams.get('start-time')).toBe(String(start - 86_400_000));
  });
  it.each([
    ['https://api.huobi.pro/v1/common/symbols?AccessKeyId=synthetic-htx-api-key', 'GET', undefined],
    ['https://api.huobi.pro/v1/common/symbols', 'POST', undefined],
    ['https://api.huobi.pro/v1/common/symbols', 'GET', { Authorization: 'synthetic-htx-api-key' }],
    ['https://api.hbdm.vn/linear-swap-api/v1/swap_contract_info', 'GET', undefined],
  ] as const)('blocks changed public path/method/auth before networking: %s', async (url, method, headers) => {
    const f = setup({ mutate: adapter => { adapter.spotPublicGetV1CommonSymbols = () => adapter.fetch(url, method, headers); } });
    await expect(readSpotHistoryRaw(request, f.dependencies)).rejects.toMatchObject({ code: 'transport' }); expect(f.fetchMock).not.toHaveBeenCalled();
  });
  it('rejects a second native history request instead of silently joining pages', async () => {
    const f = setup({ mutate: adapter => { const original = adapter.spotPrivateGetV1OrderMatchresults!;
      adapter.spotPrivateGetV1OrderMatchresults = async params => { await original.call(adapter, params); return original.call(adapter, params); }; } });
    await expect(readSpotHistoryRaw(request, f.dependencies)).rejects.toMatchObject({ code: 'transport' }); expect(f.fetchMock).toHaveBeenCalledTimes(2);
  });
  it.each([[401, 'credentials'], [403, 'credentials'], [429, 'limit'], [302, 'transport'], [500, 'unavailable']] as const)(
    'scrubs library credentials when native HTTP %s fails', async (status, code) => {
      const f = setup({ mutate: () => {}, response: () => new Response(request.credentials.secret, { status }) });
      await expect(readSpotHistoryRaw(request, f.dependencies)).rejects.toMatchObject({ code }); expect(f.adapter()).toMatchObject({ apiKey: '', secret: '' });
    },
  );
  it('honors provider budget and declared response bytes before parsing a native source', async () => {
    const rate = setup(); rate.budget.mockResolvedValue({ ok: false });
    await expect(readSpotHistoryRaw(request, rate.dependencies)).rejects.toMatchObject({ code: 'limit' }); expect(rate.fetchMock).not.toHaveBeenCalled();
    const size = setup({ response: () => new Response('{}', { headers: { 'content-length': String(3 * 1024 * 1024 + 1) } }) });
    await expect(readSpotHistoryRaw(request, size.dependencies)).rejects.toMatchObject({ code: 'size' });
  });
  it('cancels a late public response after abort without sending a signed private query', async () => {
    const controller = new AbortController(); let resolve!: (value: Response) => void, started!: () => void, cancelled = false;
    const entered = new Promise<void>(done => { started = done; });
    const f = setup({ mutate: () => {}, response: () => { started(); return new Promise<Response>(done => { resolve = done; }); } });
    const read = readSpotHistoryRaw(request, { ...f.dependencies, signal: controller.signal }), rejected = expect(read).rejects.toMatchObject({ code: 'timeout' });
    await entered; controller.abort(); await rejected;
    resolve(new Response(new ReadableStream({ start(stream) { stream.enqueue(new TextEncoder().encode('{')); }, cancel() { cancelled = true; } })));
    await new Promise(done => setTimeout(done, 0)); expect(cancelled).toBe(true); expect(f.fetchMock).toHaveBeenCalledTimes(1);
    expect(f.adapter()).toMatchObject({ apiKey: '', secret: '' });
  });
});
