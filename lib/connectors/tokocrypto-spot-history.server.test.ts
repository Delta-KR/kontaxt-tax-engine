import { createHmac } from 'node:crypto';
import { createRequire } from 'node:module';
import Papa from 'papaparse';
import { describe, expect, it, vi } from 'vitest';
import * as rates from '@/lib/rate-limit';
import { readSpotHistoryRaw, type SpotHistoryAdapter, type SpotHistoryDependencies } from './spot-history.server';
import { spotHistoryCsv, spotHistoryJson, type SpotHistoryRequest } from './spot-history';

const request: SpotHistoryRequest = { ownerId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', exchangeSlug: 'tokocrypto', symbol: 'BTC/USDT',
  startDate: '2026-09-28', endDate: '2026-09-28', credentials: { apiKey: 'synthetic-tokocrypto-key', secret: 'synthetic-tokocrypto-secret' }, readOnlyConfirmation: true };
const now = () => Date.parse('2026-09-29T01:00:00Z'), time = Date.parse('2026-09-28T03:00:00Z');
const start = Date.parse('2026-09-27T15:00:00Z'), end = Date.parse('2026-09-28T15:00:00Z') - 1;
const paths = { market: '/open/v1/common/symbols', trades: '/open/v1/orders/trades' };
const market = (patch: Record<string, unknown> = {}) => ({ type: 1, symbol: 'BTC_USDT', baseAsset: 'BTC', basePrecision: 8,
  quoteAsset: 'USDT', quotePrecision: 8, spotTradingEnable: 1, marginTradingEnable: 0,
  filters: [{ filterType: 'PRICE_FILTER', applyToMarket: false, multiplierUp: 5 }], ...patch });
const fill = (patch: Record<string, unknown> = {}) => ({ tradeId: '9007199254740997', orderId: '9007199254740998', matchId: '123', symbol: 'BTC_USDT',
  price: '30000.000000000000001', qty: '0.1', quoteQty: '3000.0000000000000001', commission: '0.0001', commissionAsset: 'BTC',
  isBuyer: 1, isMaker: 0, time, taxAmount: '0.21', taxRate: '0.0021', rebateStatus: 10, ...patch });
type Options = { markets?: unknown; fills?: unknown; text?: (path: string) => string | undefined;
  response?: (url: URL, init: RequestInit) => Response | Promise<Response>; mutate?: (adapter: SpotHistoryAdapter) => void; defaultAdapter?: boolean };
function setup(options: Options = {}) {
  let adapter: SpotHistoryAdapter | undefined;
  const fetchMock = vi.fn(async (value: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(value));
    if (url.hostname !== 'www.tokocrypto.com' || !Object.values(paths).includes(url.pathname)) throw Error('NETWORK_FORBIDDEN');
    if (options.response) return options.response(url, init!);
    const list = url.pathname === paths.market ? options.markets ?? [market()] : options.fills ?? [fill()];
    return new Response(options.text?.(url.pathname) ?? JSON.stringify({ code: 0, msg: 'success', data: { list }, timestamp: now() }));
  });
  const budget = vi.fn(async () => ({ ok: true }));
  const dependencies: SpotHistoryDependencies = { now, fetch: fetchMock, requestBudget: budget };
  if (!options.defaultAdapter) dependencies.createAdapter = async (_id, input) => {
    const C = createRequire(import.meta.url)('ccxt').tokocrypto;
    adapter = new C({ ...input.credentials, enableRateLimit: false }) as SpotHistoryAdapter;
    options.mutate?.(adapter); return adapter;
  };
  return { fetchMock, budget, dependencies, adapter: () => adapter };
}

describe('Tokocrypto native raw collector using actual pinned CCXT', () => {
  it('uses exactly two native GETs with unsigned public identity and exact signed time bounds', async () => {
    const f = setup(), result = await readSpotHistoryRaw(request, f.dependencies);
    expect(f.fetchMock.mock.calls.map(([value]) => new URL(String(value)).pathname)).toEqual([paths.market, paths.trades]);
    const [publicUrl, publicInit] = f.fetchMock.mock.calls[0], [privateUrl, privateInit] = f.fetchMock.mock.calls[1];
    expect(new URL(String(publicUrl)).search).toBe(''); expect(publicInit?.headers).toBeUndefined();
    for (const [, init] of f.fetchMock.mock.calls) expect(init).toMatchObject({ method: 'GET', redirect: 'error', cache: 'no-store' });
    expect(privateInit?.body).toBeUndefined();
    const url = new URL(String(privateUrl)), params = Object.fromEntries(url.searchParams), signature = params.signature; delete params.signature;
    expect(params).toEqual({ timestamp: String(now()), symbol: 'BTC_USDT', startTime: String(start), endTime: String(end), limit: '100', recvWindow: '5000' });
    expect(signature).toBe(createHmac('sha256', request.credentials.secret!).update(url.search.slice(1).replace(/&signature=[^&]*$/, '')).digest('hex'));
    expect(new Headers(privateInit?.headers).get('x-mbx-apikey')).toBe(request.credentials.apiKey);
    expect(result.tokocryptoEvidence).toMatchObject({ market: { symbol: 'BTC_USDT', base: 'BTC', quote: 'USDT' },
      request: { method: 'GET', path: paths.trades, symbol: 'BTC_USDT', startTime: start, endTime: end, limit: 100 }, pageTradeIds: [fill().tradeId] });
    expect(result.records[0]).toMatchObject({ side: 'buy', id: fill().tradeId, orderId: fill().orderId, amount: '0.1', price: fill().price, cost: fill().quoteQty,
      fees: [{ currency: 'BTC', cost: '0.0001' }], normalization: 'ccxt-unverified', rawStatus: 'source-row' });
    expect(result).toMatchObject({ permissionVerification: 'not-verified', economicValidation: 'unverified', coverage: 'unverified', taxImport: false });
    expect(JSON.parse(spotHistoryJson(result))).toEqual(result);
    const csv = Papa.parse<string[]>(spotHistoryCsv(result)).data;
    expect(JSON.parse(csv.find(row => row[0] === 'tokocrypto_evidence')![1])).toEqual(result.tokocryptoEvidence);
    const serialized = spotHistoryJson(result) + spotHistoryCsv(result);
    for (const secret of [signature, request.credentials.apiKey!, request.credentials.secret!]) expect(serialized).not.toContain(secret);
    expect(f.budget.mock.calls).toEqual([['tokocrypto'], ['tokocrypto']]);
  });
  it('uses the production constructor without other exchange market requests', async () => {
    const f = setup({ defaultAdapter: true }); expect((await readSpotHistoryRaw(request, f.dependencies)).records).toHaveLength(1); expect(f.fetchMock).toHaveBeenCalledTimes(2);
  });
  it('never calls loadMarkets/fetchMyTrades and clears credentials without changing caller input', async () => {
    const blocked = vi.fn(() => { throw Error('NO_GENERIC'); });
    const f = setup({ mutate: a => { a.loadMarkets = blocked; a.fetchMyTrades = blocked; } });
    await readSpotHistoryRaw(request, f.dependencies); expect(blocked).not.toHaveBeenCalled();
    expect(f.adapter()).toMatchObject({ apiKey: '', secret: '', password: '', uid: '' }); expect(request.credentials.apiKey).toBe('synthetic-tokocrypto-key');
  });
  it('preserves large numeric IDs, exact decimals, tax/rebate metadata and nested numeric pointers', async () => {
    const id = '9'.repeat(256), wire = JSON.stringify({ code: 0, data: { list: [fill({ nested: { numbers: [1.25] } })] } })
      .replace('"9007199254740997"', id).replace('"3000.0000000000000001"', '3000.0000000000000001');
    const result = await readSpotHistoryRaw(request, setup({ text: p => p === paths.trades ? wire : undefined }).dependencies), row = result.records[0];
    expect(row.id).toBe(id); expect(row.cost).toBe('3000.0000000000000001');
    expect(row.jsonNumberPaths).toEqual(expect.arrayContaining(['/tradeId', '/quoteQty', '/isBuyer', '/time', '/rebateStatus', '/nested/numbers/0']));
    expect(JSON.parse(row.rawJson!)).toMatchObject({ taxAmount: '0.21', taxRate: '0.0021', rebateStatus: '10', isBuyer: '1' });
    expect(result.tokocryptoEvidence!.market.jsonNumberPaths).toContain('/filters/0/multiplierUp');
  });
  it.each([[0, 'sell'], [1, 'buy'], [true, null], [false, null], ['1', null], ['0', null], [2, null], [null, null], [undefined, null]])('keeps unsupported buyer flags raw: %j', async (isBuyer, side) => {
    const result = await readSpotHistoryRaw(request, setup({ fills: [fill({ isBuyer })] }).dependencies); expect(result.records[0].side).toBe(side); expect(result.records[0].rawStatus).toBe('source-row');
  });
  it.each([undefined, null, '', 'wrong'])('does not derive an absent/invalid gross: %j', async quoteQty => {
    const result = await readSpotHistoryRaw(request, setup({ fills: [fill({ quoteQty })] }).dependencies); expect(result.records[0].cost).toBeNull();
  });
  it.each(['-0.001', '0', '+1.25e-4', null, undefined, 'bad'])('preserves signed/unknown fees without absolute-value conversion: %j', async commission => {
    const result = await readSpotHistoryRaw(request, setup({ fills: [fill({ commission })] }).dependencies);
    expect(result.records[0].fees).toEqual(commission === undefined ? [] : [{ currency: 'BTC', cost: commission === 'bad' ? null : commission }]);
  });
  it.each([0, 1, 2, 3])('does not exclude historical fills by current routing or enabled flags: %i', async type => {
    const result = await readSpotHistoryRaw(request, setup({ markets: [market({ type, spotTradingEnable: 0, marginTradingEnable: 1 })] }).dependencies);
    expect(result.records).toHaveLength(1); expect(JSON.parse(result.tokocryptoEvidence!.market.rawJson!).type).toBe(String(type));
  });
  it('validates the full page before half-open KST local filtering and retains provider ID order', async () => {
    const fills = [fill({ tradeId: '3', time: start - 1 }), fill({ tradeId: '1', time: start }), fill({ tradeId: '9', time: end }), fill({ tradeId: '2', time: end + 1 })];
    const result = await readSpotHistoryRaw(request, setup({ fills }).dependencies);
    expect(result.recordsReceived).toBe(4); expect(result.recordsOutsideRange).toBe(2); expect(result.records.map(x => x.id)).toEqual(['1', '9']);
    expect(result.tokocryptoEvidence!.pageTradeIds).toEqual(['3', '1', '9', '2']);
  });
  it.each([0, 1, 100])('keeps %i source rows incomplete, including empty and full pages', async count => {
    const result = await readSpotHistoryRaw(request, setup({ fills: Array.from({ length: count }, (_, i) => fill({ tradeId: String(i + 1) })) }).dependencies);
    expect(result.recordsReceived).toBe(count); expect(result.coverage).toBe('unverified');
  });
  it.each([{}, 'bad', [fill(), fill()], Array.from({ length: 101 }, (_, i) => fill({ tradeId: String(i + 1) }))])('rejects malformed, duplicate or oversized pages before slicing: %j', async fills => {
    await expect(readSpotHistoryRaw(request, setup({ fills }).dependencies)).rejects.toBeDefined();
  });
  it.each([{ tradeId: null }, { tradeId: '01' }, { tradeId: '-1' }, { tradeId: '1e5' }, { tradeId: '9'.repeat(257) }, { orderId: null }, { matchId: '1.1' },
    { symbol: 'ETH_USDT' }, { time: null }, { time: '1790553600000.1' }, { time: '1e12' }, { time: Date.UTC(2008, 0, 1) }, { time: now() + 1 }])('rejects structural row damage before local filtering: %j', async patch => {
    await expect(readSpotHistoryRaw(request, setup({ fills: [fill(patch)] }).dependencies)).rejects.toMatchObject({ code: 'invalid' });
  });
  it('does not infer an absent order/matching ID', async () => {
    const result = await readSpotHistoryRaw(request, setup({ fills: [fill({ orderId: undefined, matchId: undefined })] }).dependencies); expect(result.records[0].orderId).toBeNull();
  });
  it('does not silently accept a damaged row that would be filtered out by date', async () => {
    await expect(readSpotHistoryRaw(request, setup({ fills: [fill(), fill({ tradeId: '2', symbol: 'ETH_USDT', time: start - 1 })] }).dependencies))
      .rejects.toMatchObject({ code: 'invalid' });
  });
  it('keeps large public catalogs but caps selected market and fill proof in UTF8 bytes', async () => {
    const markets = [market(), ...Array.from({ length: 841 }, (_, i) => market({ symbol: `S${i}_USDT`, baseAsset: `S${i}`, metadata: 'x'.repeat(1300) }))];
    expect(JSON.stringify(markets).length).toBeGreaterThan(1_290_937);
    const result = await readSpotHistoryRaw(request, setup({ markets }).dependencies); expect(result.records).toHaveLength(1);
    const tooLarge = await readSpotHistoryRaw(request, setup({ markets: [market({ metadata: '한'.repeat(22_000) })], fills: [fill({ metadata: '한'.repeat(22_000) })] }).dependencies);
    expect(tooLarge.tokocryptoEvidence!.market.rawJson).toBeNull(); expect(tooLarge.records[0].rawStatus).toBe('unavailable');
  });
  it('enforces the aggregate 2MiB serialized result limit after preserving each bounded native row', async () => {
    const fills = Array.from({ length: 100 }, (_, i) => fill({ tradeId: String(i + 1), metadata: 'x'.repeat(23_000) }));
    await expect(readSpotHistoryRaw(request, setup({ fills }).dependencies)).rejects.toMatchObject({ code: 'size' });
  });
  it('rejects invalid owner and unconfirmed key access before adapter creation', async () => {
    const f = setup();
    for (const patch of [{ ownerId: 'other-owner' }, { readOnlyConfirmation: false }])
      await expect(readSpotHistoryRaw({ ...request, ...patch }, f.dependencies)).rejects.toMatchObject({ code: 'input' });
    expect(f.fetchMock).not.toHaveBeenCalled();
  });
  it.each([[], {}, [market({ baseAsset: 'ETH' })], [market({ quoteAsset: 'USD' })], [market({ symbol: 'BTCUSDT' })], [market(), market()]])('requires unambiguous native market identity: %j', async markets => {
    const f = setup({ markets }); await expect(readSpotHistoryRaw(request, f.dependencies)).rejects.toBeDefined(); expect(f.fetchMock).toHaveBeenCalledTimes(1);
  });
  it.each([paths.market, paths.trades])('rejects duplicate JSON keys before CCXT parsing: %s', async target => {
    const f = setup({ text: p => p === target ? '{"code":9,"code":0,"data":{"list":[]}}' : undefined });
    await expect(readSpotHistoryRaw(request, f.dependencies)).rejects.toMatchObject({ code: 'invalid' });
  });
  it.each([{ symbol: 'ETH_USDT' }, { startTime: start + 1 }, { endTime: end - 1 }, { limit: 101 }, { recvWindow: 60000 }, { type: 'spot' }, { paginate: false }, { fromId: '1' }])('rejects changed native query before private HTTP: %j', async patch => {
    const f = setup({ mutate: a => { const method = a.privateGetOpenV1OrdersTrades!; a.privateGetOpenV1OrdersTrades = params => method.call(a, { ...params, ...patch } as typeof params); } });
    await expect(readSpotHistoryRaw(request, f.dependencies)).rejects.toMatchObject({ code: 'transport' }); expect(f.fetchMock).toHaveBeenCalledTimes(1);
  });
  it.each(['host', 'method', 'body', 'public-header', 'duplicate-query', 'signature', 'key-header'])('rejects %s tampering at signed HTTP boundary', async mutation => {
    const f = setup({ mutate: adapter => {
      const a = adapter as SpotHistoryAdapter & { sign: (...args: unknown[]) => { url: string; method: string; headers?: Record<string, string>; body?: string } }, sign = a.sign;
      a.sign = function (...args) {
        const result = sign.apply(this, args), privateCall = new URL(result.url).pathname === paths.trades;
        if (mutation === 'host') result.url = result.url.replace('www.tokocrypto.com', 'api.binance.com');
        if (mutation === 'method') result.method = 'POST';
        if (mutation === 'body') result.body = '{}';
        if (mutation === 'public-header' && !privateCall) result.headers = { 'X-MBX-APIKEY': request.credentials.apiKey! };
        if (mutation === 'duplicate-query') result.url += '&symbol=BTC_USDT';
        if (mutation === 'signature' && privateCall) result.url = result.url.replace(/signature=[^&]*/, 'signature=' + '0'.repeat(64));
        if (mutation === 'key-header' && privateCall) result.headers = { 'X-MBX-APIKEY': 'other-key' };
        return result;
      };
    } });
    await expect(readSpotHistoryRaw(request, f.dependencies)).rejects.toMatchObject({ code: 'transport' });
    expect(f.fetchMock).toHaveBeenCalledTimes(['signature', 'key-header'].includes(mutation) ? 1 : 0);
  });
  it('scrubs reflected signed values and explicit sensitive fields while keeping projected raw-only results', async () => {
    let signature = '';
    const f = setup({ response: url => {
      if (url.pathname === paths.market) return new Response(JSON.stringify({ code: 0, data: { list: [market({ note: request.credentials.apiKey })] } }));
      signature = url.searchParams.get('signature')!;
      return new Response(JSON.stringify({ code: 0, data: { list: [fill({ providerNote: signature }), fill({ tradeId: '2', nested: { access_token: 'private' } })] } }));
    } });
    const result = await readSpotHistoryRaw(request, f.dependencies); expect(result.records.every(r => r.rawStatus === 'unavailable')).toBe(true);
    expect(result.tokocryptoEvidence!.market.rawJson).toBeNull(); expect(result.tokocryptoEvidence!.market.jsonNumberPaths).toEqual([]);
    expect(spotHistoryJson(result) + spotHistoryCsv(result)).not.toContain(signature);
  });
  it('charges exactly two of the shared 100/minute request budget without unnecessary interval waits', async () => {
    const f = setup(), limit = {} as ReturnType<typeof rates.getExchangeRequestRateLimit>;
    const helper = vi.spyOn(rates, 'getExchangeRequestRateLimit').mockReturnValue(limit);
    let consumed = 98;
    const budget = vi.spyOn(rates, 'checkRateLimit').mockImplementation(async () => ({ ok: ++consumed <= 100, reset: now() + 60000, limit: 100, remaining: Math.max(0, 100 - consumed) }));
    try {
      await readSpotHistoryRaw(request, { ...f.dependencies, requestBudget: undefined }); expect(consumed).toBe(100); expect(f.fetchMock).toHaveBeenCalledTimes(2);
      await expect(readSpotHistoryRaw(request, { ...f.dependencies, requestBudget: undefined })).rejects.toMatchObject({ code: 'limit' }); expect(f.fetchMock).toHaveBeenCalledTimes(2);
      expect(budget).toHaveBeenCalledWith('exchange:spot:tokocrypto:requests', limit);
    } finally { helper.mockRestore(); budget.mockRestore(); }
  });
  it('halts before private HTTP when the second budget is denied', async () => {
    const f = setup(); f.budget.mockResolvedValueOnce({ ok: true }).mockResolvedValueOnce({ ok: false });
    await expect(readSpotHistoryRaw(request, f.dependencies)).rejects.toMatchObject({ code: 'limit' }); expect(f.fetchMock).toHaveBeenCalledTimes(1); expect(f.adapter()?.secret).toBe('');
  });
  it.each([401, 403, 429, 503])('does not retry HTTP %i', async status => {
    const f = setup({ response: () => new Response('{}', { status }) }); await expect(readSpotHistoryRaw(request, f.dependencies)).rejects.toBeDefined(); expect(f.fetchMock).toHaveBeenCalledOnce();
  });
  it('rejects oversized declared or streamed bytes and cancels the body', async () => {
    for (const declared of [true, false]) {
      const cancel = vi.fn(), body = new ReadableStream({ start(c) { if (!declared) c.enqueue(new Uint8Array(3 * 1024 * 1024 + 1)); }, cancel });
      const f = setup({ response: () => new Response(body, { headers: declared ? { 'content-length': String(3 * 1024 * 1024 + 1) } : undefined }) });
      await expect(readSpotHistoryRaw(request, f.dependencies)).rejects.toMatchObject({ code: 'size' }); expect(cancel).toHaveBeenCalledOnce();
    }
  });
  it('cleans up a stalled body at the 8-second request deadline', async () => {
    vi.useFakeTimers(); const cancel = vi.fn(), f = setup({ response: () => new Response(new ReadableStream({ cancel })) });
    const spy = vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => { const c = new AbortController(); setTimeout(() => c.abort(), ms); return c.signal; });
    try {
      const pending = readSpotHistoryRaw(request, f.dependencies), rejected = expect(pending).rejects.toMatchObject({ code: 'timeout' });
      await vi.advanceTimersByTimeAsync(8001); await rejected; expect(cancel).toHaveBeenCalledOnce(); expect(f.fetchMock).toHaveBeenCalledOnce(); expect(f.adapter()?.secret).toBe('');
    } finally { spy.mockRestore(); vi.useRealTimers(); }
  });
  it('does not send any request after cancellation and cancels a late body', async () => {
    const c = new AbortController(); c.abort(); const early = setup();
    await expect(readSpotHistoryRaw(request, { ...early.dependencies, signal: c.signal })).rejects.toMatchObject({ code: 'timeout' }); expect(early.fetchMock).not.toHaveBeenCalled();
    let resolve!: (response: Response) => void; const late = setup({ response: () => new Promise(r => { resolve = r; }) }), controller = new AbortController();
    const pending = readSpotHistoryRaw(request, { ...late.dependencies, signal: controller.signal }); const rejected = expect(pending).rejects.toMatchObject({ code: 'timeout' });
    await vi.waitFor(() => expect(late.fetchMock).toHaveBeenCalledOnce()); controller.abort(); await rejected;
    const cancel = vi.fn(); resolve(new Response(new ReadableStream({ cancel }))); await vi.waitFor(() => expect(cancel).toHaveBeenCalledOnce()); expect(late.fetchMock).toHaveBeenCalledOnce();
  });
});
