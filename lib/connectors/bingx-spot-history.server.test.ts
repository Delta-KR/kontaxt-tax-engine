import { createHmac } from 'node:crypto';
import { createRequire } from 'node:module';
import { describe, expect, it, vi } from 'vitest';
import Papa from 'papaparse';
import * as rateLimit from '@/lib/rate-limit';
import { readSpotHistoryRaw, type SpotHistoryAdapter, type SpotHistoryDependencies } from './spot-history.server';
import { spotHistoryCsv, spotHistoryJson, type SpotHistoryRequest } from './spot-history';

const request: SpotHistoryRequest = { ownerId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', exchangeSlug: 'bingx', symbol: 'BTC/USDT',
  startDate: '2026-09-28', endDate: '2026-09-28', credentials: { apiKey: 'synthetic-bingx-key', secret: 'synthetic-bingx-secret' }, readOnlyConfirmation: true };
const now = () => Date.parse('2026-09-29T01:00:00Z'), time = Date.parse('2026-09-28T03:00:00Z');
const start = Date.parse('2026-09-27T15:00:00Z'), end = Date.parse('2026-09-28T15:00:00Z') - 1;
const paths = { market: '/openApi/spot/v1/common/symbols', uid: '/openApi/account/v1/uid', permissions: '/openApi/v1/account/apiPermissions', trades: '/openApi/spot/v1/trade/myTrades' };
const market = (patch: Record<string, unknown> = {}) => ({ symbol: 'BTC-USDT', minQty: 0.0001826, maxQty: 18.2663756, minNotional: 0.5,
  maxNotional: 7588825.16352942, maxMarketNotional: 7588825.16352942, status: 1, tickSize: 0.01, stepSize: 0.000001,
  apiStateSell: true, apiStateBuy: true, timeOnline: 0, offTime: 0, maintainTime: 0, displayName: 'BTC-USDT', ...patch });
const fill = (patch: Record<string, unknown> = {}) => ({ symbol: 'BTC-USDT', id: '9007199254740997', orderId: '9007199254740998',
  price: '30000.000000000000001', qty: '0.1', quoteQty: '3000.0000000000000001', commission: '-0.0001', commissionAsset: 'BTC', time, isBuyer: true, isMaker: false, ...patch });
const uid = (id: unknown = '9007199254740000') => ({ code: 0, data: { uid: id } });
const permissions = (values: unknown = [2]) => ({ apiKey: request.credentials.apiKey, permissions: values, ipAddresses: ['192.0.2.1'], note: 'private-test-note' });
type Options = { market?: unknown; fills?: unknown; beforeUid?: unknown; afterUid?: unknown; beforePermissions?: unknown; afterPermissions?: unknown;
  text?: (path: string, init: RequestInit, index: number) => string | undefined; response?: (url: URL, init: RequestInit) => Response | Promise<Response>;
  mutate?: (adapter: SpotHistoryAdapter) => void; defaultAdapter?: boolean };
function setup(options: Options = {}) {
  let adapter: SpotHistoryAdapter | undefined, uidCount = 0, permissionCount = 0;
  const fetchMock = vi.fn(async (value: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(value)), path = url.pathname;
    if (options.response) return options.response(url, init!);
    if (path === paths.uid) uidCount++;
    if (path === paths.permissions) permissionCount++;
    const data = path === paths.market ? options.market ?? { code: 0, data: { symbols: [market()] } } :
      path === paths.uid ? (uidCount === 1 ? options.beforeUid : options.afterUid) ?? uid() :
      path === paths.permissions ? (permissionCount === 1 ? options.beforePermissions : options.afterPermissions) ?? permissions() :
      path === paths.trades ? { code: 0, data: { fills: options.fills ?? [fill()] } } : undefined;
    if (url.host !== 'open-api.bingx.com' || data === undefined) throw Error('NETWORK_FORBIDDEN');
    return new Response(options.text?.(path, init!, path === paths.uid ? uidCount : permissionCount) ?? JSON.stringify(data));
  });
  const budget = vi.fn(async () => ({ ok: true }));
  let elapsed = 0;
  const dependencies: SpotHistoryDependencies = { now, requestClock: () => (elapsed += 1001), fetch: fetchMock, requestBudget: budget };
  if (!options.defaultAdapter) dependencies.createAdapter = async (_id, input) => {
    const C = createRequire(import.meta.url)('ccxt').bingx;
    adapter = new C({ ...input.credentials, enableRateLimit: false }) as SpotHistoryAdapter;
    options.mutate?.(adapter); return adapter;
  };
  return { fetchMock, budget, dependencies, adapter: () => adapter };
}

describe('BingX native collector using actual pinned CCXT', () => {
  it('makes one unsigned selected-market request and five exact signed read requests', async () => {
    const f = setup(), result = await readSpotHistoryRaw(request, f.dependencies);
    expect(f.fetchMock.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual([paths.market, paths.uid, paths.permissions, paths.trades, paths.uid, paths.permissions]);
    for (const [value, init] of f.fetchMock.mock.calls) {
      const url = new URL(String(value)); expect(url.hostname).toBe('open-api.bingx.com'); expect(init?.method).toBe('GET'); expect(init?.body).toBeUndefined();
      expect(url.searchParams.get('timestamp')).toBe(String(now()));
      if (url.pathname === paths.market) {
        expect(init?.headers).toBeUndefined(); expect(Object.fromEntries(url.searchParams)).toEqual({ symbol: 'BTC-USDT', timestamp: String(now()) });
      } else {
        const headers = new Headers(init?.headers); expect(headers.get('x-bx-apikey')).toBe(request.credentials.apiKey);
        const signature = url.searchParams.get('signature')!, signed = url.search.slice(1).replace(/&signature=[^&]*$/, '');
        expect(signature).toBe(createHmac('sha256', request.credentials.secret!).update(signed).digest('hex'));
        const params = Object.fromEntries(url.searchParams); delete params.signature;
        expect(params).toEqual({ timestamp: String(now()), ...(url.pathname === paths.trades ? { symbol: 'BTC-USDT', startTime: String(start), endTime: String(end), limit: '100' } : {}) });
      }
    }
    expect(result.bingxEvidence).toMatchObject({ market: { symbol: 'BTC-USDT' }, request: { method: 'GET', path: paths.trades, symbol: 'BTC-USDT', startTime: start, endTime: end, limit: 100 },
      pageTradeIds: [fill().id], accountBefore: { id: '9007199254740000' }, accountAfter: { id: '9007199254740000' }, permissionsBefore: ['2'], permissionsAfter: ['2'] });
    expect(result.permissionVerification).toBe('read-only-verified'); expect(result.taxImport).toBe(false);
    expect(result.records[0]).toMatchObject({ id: fill().id, orderId: fill().orderId, price: fill().price, amount: '0.1', cost: fill().quoteQty,
      side: 'buy', fees: [{ currency: 'BTC', cost: '0.0001' }], rawStatus: 'source-row' });
    expect(JSON.parse(spotHistoryJson(result))).toEqual(result);
    const csv = Papa.parse<string[]>(spotHistoryCsv(result)).data;
    expect(JSON.parse(csv.find(row => row[0] === 'bingx_evidence')![1])).toEqual(result.bingxEvidence);
    const serialized = spotHistoryJson(result) + spotHistoryCsv(result);
    for (const value of [request.credentials.apiKey!, request.credentials.secret!, '192.0.2.1', 'private-test-note']) expect(serialized).not.toContain(value);
    for (const [url] of f.fetchMock.mock.calls.slice(1)) expect(serialized).not.toContain(new URL(String(url)).searchParams.get('signature')!);
    expect(f.budget.mock.calls).toEqual(Array.from({ length: 6 }, () => ['bingx']));
  });
  it('uses the production constructor and never needs derivative discovery', async () => {
    const f = setup({ defaultAdapter: true }); expect((await readSpotHistoryRaw(request, f.dependencies)).records).toHaveLength(1);
    expect(f.fetchMock).toHaveBeenCalledTimes(6);
  });
  it('never calls generic methods and clears adapter credentials without mutating caller input', async () => {
    const blocked = vi.fn(() => { throw Error('NO_GENERIC_METHOD'); });
    const f = setup({ mutate: adapter => { adapter.loadMarkets = blocked; adapter.fetchMyTrades = blocked; } });
    await readSpotHistoryRaw(request, f.dependencies); expect(blocked).not.toHaveBeenCalled();
    expect(f.adapter()).toMatchObject({ apiKey: '', secret: '', password: '', uid: '' }); expect(request.credentials.secret).toBe('synthetic-bingx-secret');
  });
  it('preserves exact numeric IDs, signed fee exponents and nested source pointers', async () => {
    const id = '9'.repeat(256), native = { ...fill(), nested: { numbers: [1.25] } };
    const wire = JSON.stringify({ code: 0, data: { fills: [native] } }).replace('"9007199254740997"', id).replace('"-0.0001"', '-1.000000000000000001e-4');
    const f = setup({ text: path => path === paths.trades ? wire : path === paths.uid ? '{"code":0,"data":{"uid":9007199254740000123456789}}' : undefined });
    const result = await readSpotHistoryRaw(request, f.dependencies), row = result.records[0];
    expect(row.id).toBe(id); expect(row.fees).toEqual([{ currency: 'BTC', cost: '1.000000000000000001e-4' }]);
    expect(row.jsonNumberPaths).toEqual(['/id', '/commission', '/time', '/nested/numbers/0']);
    expect(JSON.parse(row.rawJson!)).toMatchObject({ id, commission: '-1.000000000000000001e-4', nested: { numbers: ['1.25'] } });
    expect(result.bingxEvidence!.accountBefore.id).toBe('9007199254740000123456789');
  });
  it.each([[], [fill()]].map(fills => ({ fills })))('rechecks account and permission for empty or partial pages', async ({ fills }) => {
    const f = setup({ fills }), result = await readSpotHistoryRaw(request, f.dependencies);
    expect(f.fetchMock).toHaveBeenCalledTimes(6); expect(result.coverage).toBe('unverified'); expect(result.status).toBe('single-page');
    expect(result.bingxEvidence!.pageTradeIds).toEqual(fills.map(row => row.id));
  });
  it('preserves native page order and IDs before local inclusive date filtering', async () => {
    const rows = [fill({ id: '9', time: start - 1 }), fill({ id: '1', time: start }), fill({ id: '7', time: end }), fill({ id: '3', time: end + 1 })];
    const result = await readSpotHistoryRaw(request, setup({ fills: rows }).dependencies);
    expect(result.recordsReceived).toBe(4); expect(result.recordsOutsideRange).toBe(2);
    expect(result.records.map(row => row.row)).toEqual([1, 2]); expect(result.bingxEvidence!.pageTradeIds).toEqual(['9', '1', '7', '3']);
  });
  it('accepts100 but rejects101 native rows before hiding any source data', async () => {
    const rows = Array.from({ length: 100 }, (_, i) => fill({ id: String(i + 1) }));
    expect((await readSpotHistoryRaw(request, setup({ fills: rows }).dependencies)).recordsReceived).toBe(100);
    const f = setup({ fills: [...rows, fill({ id: '101' })] }); await expect(readSpotHistoryRaw(request, f.dependencies)).rejects.toMatchObject({ code: 'size' }); expect(f.fetchMock).toHaveBeenCalledTimes(4);
  });
  it.each([{ symbol: 'ETH-USDT' }, { id: '01' }, { id: '1e3' }, { id: '-1' }, { id: null }, { id: '9'.repeat(257) },
    { time: null }, { time: '1e12' }, { time: -1 }, { time: now() + 1 }, { time: '9007199254740993' }])('rejects structural damage even outside the chosen range: %j', async patch => {
    await expect(readSpotHistoryRaw(request, setup({ fills: [fill(), fill({ id: '2', time: start - 1, ...patch })] }).dependencies)).rejects.toMatchObject({ code: 'invalid' });
  });
  it.each([{}, { commission: '-2' }])('rejects duplicate IDs with unchanged or changed economics', async patch => {
    await expect(readSpotHistoryRaw(request, setup({ fills: [fill(), fill(patch)] }).dependencies)).rejects.toMatchObject({ code: 'invalid' });
  });
  it.each([{}, null, 'wrong'].map(fills => ({ fills })))('rejects malformed native fills shape: %j', async ({ fills }) => {
    const f = setup({ text: path => path === paths.trades ? JSON.stringify({ code: 0, data: { fills } }) : undefined });
    await expect(readSpotHistoryRaw(request, f.dependencies)).rejects.toMatchObject({ code: 'invalid' });
  });
  it('rejects duplicated economic JSON keys before last-value-wins', async () => {
    const text = JSON.stringify({ code: 0, data: { fills: [fill()] } }).replace('"commission":"-0.0001"', '"commission":"-1","commission":"-0.0001"');
    await expect(readSpotHistoryRaw(request, setup({ text: path => path === paths.trades ? text : undefined }).dependencies)).rejects.toMatchObject({ code: 'invalid' });
  });
  it.each([{ quoteQty: undefined }, { quoteQty: null }, { quoteQty: 'bad' }, { qty: '-1' }, { price: 'bad' }, { isBuyer: null }, { commission: undefined }, { commission: null }, { commission: '0.1' }, { commission: '0' }, { commission: '-0' }, { commissionAsset: undefined }, { orderId: undefined }])('retains unsupported economics without inventing missing amounts or fees: %j', async patch => {
    const result = await readSpotHistoryRaw(request, setup({ fills: [fill(patch)] }).dependencies), row = result.records[0];
    expect(row.rawStatus).toBe('source-row'); expect(result.economicValidation).toBe('unverified'); expect(result.taxImport).toBe(false);
    if ('quoteQty' in patch) expect(row.cost).toBeNull();
    if (patch.commission === '0.1') expect(row.fees[0].cost).toBe('-0.1');
    if ('commission' in patch && patch.commission === undefined) expect(row.fees).toEqual([]);
  });
  it('keeps tokenized-market source data available for the separate economic review', async () => {
    const input = { ...request, symbol: 'AAPLON/USDT' }, f = setup({ market: { code: 0, data: { symbols: [market({ symbol: 'AAPLON-USDT' })] } }, fills: [fill({ symbol: 'AAPLON-USDT' })] });
    expect((await readSpotHistoryRaw(input, f.dependencies)).records).toHaveLength(1);
  });
  it.each([[], [market(), market()], [market({ symbol: 'ETH-USDT' })], {}].map(symbols => ({ symbols })))('rejects ambiguous or mismatched selected public markets: %j', async ({ symbols }) => {
    const f = setup({ market: { code: 0, data: { symbols } } }); await expect(readSpotHistoryRaw(request, f.dependencies)).rejects.toMatchObject({ code: 'market' }); expect(f.fetchMock).toHaveBeenCalledTimes(1);
  });
  it.each([[], [1, 2], [2, 3], [2, 4], [2, 5], [2, 7], [2, 99], [2, 2], ['02'], [true], [null], {}])('requires exactly native read-only permission2: %j', async values => {
    const f = setup({ beforePermissions: permissions(values) }); await expect(readSpotHistoryRaw(request, f.dependencies)).rejects.toMatchObject({ code: 'credentials' }); expect(f.fetchMock).toHaveBeenCalledTimes(3);
  });
  it.each([null, '', '01', '-1', '1e3', '9'.repeat(257)])('rejects invalid authenticated UID: %j', async id => {
    await expect(readSpotHistoryRaw(request, setup({ beforeUid: uid(id) }).dependencies)).rejects.toMatchObject({ code: 'credentials' });
  });
  it('rejects changed UID, revoked permissions and an unrelated echoed API key after collecting fills', async () => {
    for (const options of [{ afterUid: uid('9007199254740001') }, { afterPermissions: permissions([]) }, { afterPermissions: { ...permissions(), apiKey: 'other-key' } }])
      await expect(readSpotHistoryRaw(request, setup(options).dependencies)).rejects.toMatchObject({ code: 'credentials' });
  });
  it('does not infer the permissions from a generic code/data wrapper', async () => {
    await expect(readSpotHistoryRaw(request, setup({ beforePermissions: { code: 0, data: permissions() } }).dependencies)).rejects.toMatchObject({ code: 'credentials' });
  });
  it.each([{ symbol: 'ETH-USDT' }, { startTime: start + 1 }, { endTime: end - 1 }, { limit: 101 }, { type: 'spot' }, { paginate: false }, { fromId: '1' }])('rejects altered private scope before sending history HTTP: %j', async patch => {
    const f = setup({ mutate: adapter => { const method = adapter.spotV1PrivateGetTradeMyTrades!; adapter.spotV1PrivateGetTradeMyTrades = params => method.call(adapter, { ...params, ...patch } as typeof params); } });
    await expect(readSpotHistoryRaw(request, f.dependencies)).rejects.toMatchObject({ code: 'transport' }); expect(f.fetchMock).toHaveBeenCalledTimes(3);
  });
  it('does not send HTTP after cancelled operation or a denied request budget', async () => {
    const controller = new AbortController(); controller.abort(); const f = setup();
    await expect(readSpotHistoryRaw(request, { ...f.dependencies, signal: controller.signal })).rejects.toMatchObject({ code: 'timeout' }); expect(f.fetchMock).not.toHaveBeenCalled();
    const denied = setup(); denied.budget.mockResolvedValueOnce({ ok: true }).mockResolvedValueOnce({ ok: false });
    await expect(readSpotHistoryRaw(request, denied.dependencies)).rejects.toMatchObject({ code: 'limit' }); expect(denied.fetchMock).toHaveBeenCalledTimes(1);
  });
  it('rejects dates outside the documented rolling retention before any HTTP', async () => {
    const f = setup(); await expect(readSpotHistoryRaw({ ...request, startDate: '2026-09-22', endDate: '2026-09-22' }, f.dependencies)).rejects.toMatchObject({ code: 'input' }); expect(f.fetchMock).not.toHaveBeenCalled();
    expect((await readSpotHistoryRaw({ ...request, startDate: '2026-09-23', endDate: '2026-09-23' }, setup({ fills: [] }).dependencies)).coverage).toBe('unverified');
  });
  it('revalidates the rolling7day boundary after account checks and immediately before sending fills', async () => {
    let clock = Date.parse('2026-09-29T15:00:00Z');
    const f = setup({ response: url => {
      if (url.pathname === paths.market) return new Response(JSON.stringify({ code: 0, data: { symbols: [market()] } }));
      if (url.pathname === paths.uid) return new Response(JSON.stringify(uid()));
      if (url.pathname === paths.permissions) { clock += 1; return new Response(JSON.stringify(permissions())); }
      throw Error('EXPIRED_RANGE_MUST_NOT_SEND_FILLS');
    } });
    await expect(readSpotHistoryRaw({ ...request, startDate: '2026-09-23', endDate: '2026-09-23' }, { ...f.dependencies, now: () => clock }))
      .rejects.toMatchObject({ code: 'input' });
    expect(f.fetchMock.mock.calls.map(([value]) => new URL(String(value)).pathname)).toEqual([paths.market, paths.uid, paths.permissions]);
  });
  it('redacts reflected signatures and keeps public raw evidence unavailable without exporting key metadata', async () => {
    let signature = '';
    const f = setup({ response: (url, init) => {
      signature = url.searchParams.get('signature') ?? signature;
      const data = url.pathname === paths.market ? { code: 0, data: { symbols: [market({ note: request.credentials.apiKey })] } } :
        url.pathname === paths.uid ? uid() : url.pathname === paths.permissions ? permissions() : { code: 0, data: { fills: [fill({ echo: signature })] } };
      return new Response(JSON.stringify(data));
    } });
    const result = await readSpotHistoryRaw(request, f.dependencies); expect(result.records[0].rawStatus).toBe('unavailable');
    expect(result.bingxEvidence!.market.rawJson).toBeNull(); expect(result.bingxEvidence!.market.jsonNumberPaths).toEqual([]);
    expect(spotHistoryJson(result)).not.toContain(signature); expect(spotHistoryJson(result)).not.toContain(request.credentials.apiKey!);
  });

  it.each([401, 403, 429, 503])('never retries blocked or failed provider HTTP%s', async status => {
    const f = setup({ response: () => new Response('{}', { status }) });
    await expect(readSpotHistoryRaw(request, f.dependencies)).rejects.toBeDefined(); expect(f.fetchMock).toHaveBeenCalledTimes(1);
  });
  it('rejects a declared oversized response without consuming the response body', async () => {
    const cancel = vi.fn(), body = new ReadableStream({ cancel });
    const f = setup({ response: () => new Response(body, { headers: { 'content-length': String(3 * 1024 * 1024 + 1) } }) });
    await expect(readSpotHistoryRaw(request, f.dependencies)).rejects.toMatchObject({ code: 'size' }); expect(cancel).toHaveBeenCalledOnce();
  });
  it('rejects oversized streamed bytes and cancels unfinished source bodies', async () => {
    const cancel = vi.fn(), body = new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array(3 * 1024 * 1024 + 1)); }, cancel });
    const f = setup({ response: () => new Response(body) });
    await expect(readSpotHistoryRaw(request, f.dependencies)).rejects.toMatchObject({ code: 'size' }); expect(cancel).toHaveBeenCalledOnce();
  });
  it('closes a response arriving after cancellation and never starts a private read', async () => {
    let resolve!: (response: Response) => void;
    const deferred = new Promise<Response>(done => { resolve = done; });
    const f = setup({ response: () => deferred }), controller = new AbortController(), cancel = vi.fn();
    const promise = readSpotHistoryRaw(request, { ...f.dependencies, signal: controller.signal });
    await vi.waitFor(() => expect(f.fetchMock).toHaveBeenCalledOnce()); controller.abort();
    await expect(promise).rejects.toMatchObject({ code: 'timeout' });
    resolve(new Response(new ReadableStream({ cancel }))); await vi.waitFor(() => expect(cancel).toHaveBeenCalledOnce());
    expect(f.fetchMock).toHaveBeenCalledTimes(1); expect(f.adapter()?.apiKey).toBe('');
  });
  it('limits a stalled HTTP body to the existing request deadline', async () => {
    vi.useFakeTimers();
    const cancel = vi.fn(), f = setup({ response: () => new Response(new ReadableStream({ cancel })) });
    const realTimeout = AbortSignal.timeout;
    const spy = vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => { const controller = new AbortController(); setTimeout(() => controller.abort(), ms); return controller.signal; });
    try {
      const pending = readSpotHistoryRaw(request, f.dependencies); const rejected = expect(pending).rejects.toMatchObject({ code: 'timeout' });
      await vi.advanceTimersByTimeAsync(8001); await rejected; expect(cancel).toHaveBeenCalledOnce(); expect(f.fetchMock).toHaveBeenCalledTimes(1);
    } finally { spy.mockRestore(); vi.useRealTimers(); expect(AbortSignal.timeout).toBe(realTimeout); }
  });
  it.each(['host', 'method', 'body', 'public-header', 'duplicate-query', 'signature', 'key-header'])('rejects %s request tampering at the actual transport boundary', async mutation => {
    const f = setup({ mutate: adapter => {
      const native = adapter as SpotHistoryAdapter & { sign: (...args: unknown[]) => { url: string; method: string; headers?: Record<string, string>; body?: string } };
      const sign = native.sign;
      native.sign = function (...args) {
        const value = sign.apply(this, args), url = new URL(value.url), isPrivate = url.pathname !== paths.market;
        if (mutation === 'host') value.url = value.url.replace('open-api.bingx.com', 'different.example');
        if (mutation === 'method') value.method = 'POST';
        if (mutation === 'body') value.body = '{}';
        if (mutation === 'public-header' && !isPrivate) value.headers = { 'X-BX-APIKEY': request.credentials.apiKey! };
        if (mutation === 'duplicate-query') value.url += '&timestamp=' + now();
        if (mutation === 'signature' && isPrivate) value.url = value.url.replace(/signature=[^&]+/, 'signature=' + '0'.repeat(64));
        if (mutation === 'key-header' && isPrivate) value.headers = { ...value.headers, 'X-BX-APIKEY': 'other-key' };
        return value;
      };
    } });
    await expect(readSpotHistoryRaw(request, f.dependencies)).rejects.toMatchObject({ code: 'transport' });
    expect(f.fetchMock).toHaveBeenCalledTimes(['signature', 'key-header'].includes(mutation) ? 1 : 0);
  });
  it('never accepts identity or permission evidence with duplicate JSON keys', async () => {
    for (const target of [paths.uid, paths.permissions]) {
      const f = setup({ text: path => path !== target ? undefined : path === paths.uid ? '{"code":0,"data":{"uid":123,"uid":456}}' : '{"permissions":[1,2],"permissions":[2]}' });
      await expect(readSpotHistoryRaw(request, f.dependencies)).rejects.toMatchObject({ code: 'invalid' });
    }
  });
  it('paces six native requests at least one second apart even with CCXT throttling disabled', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'performance'] });
    const f = setup(), budgets: number[] = [];
    try {
      const pending = readSpotHistoryRaw(request, { ...f.dependencies, requestClock: () => performance.now(), requestBudget: async () => {
        const at = performance.now(), allowed = budgets.length === 0 || at - budgets.at(-1)! >= 1000;
        budgets.push(at); return { ok: allowed };
      } });
      await vi.advanceTimersByTimeAsync(4999); expect(f.fetchMock).toHaveBeenCalledTimes(5);
      await vi.advanceTimersByTimeAsync(6); expect((await pending).records).toHaveLength(1);
      expect(budgets).toEqual([0, 1001, 2002, 3003, 4004, 5005]); expect(f.fetchMock).toHaveBeenCalledTimes(6);
    } finally { vi.useRealTimers(); }
  });
  it('cancels the provider pacing timer before the next request and clears credentials', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'performance'] });
    const f = setup(), controller = new AbortController();
    try {
      const pending = readSpotHistoryRaw(request, { ...f.dependencies, requestClock: () => performance.now(), signal: controller.signal });
      const rejected = expect(pending).rejects.toMatchObject({ code: 'timeout' });
      await vi.advanceTimersByTimeAsync(500); expect(f.fetchMock).toHaveBeenCalledOnce(); controller.abort(); await rejected;
      await vi.advanceTimersByTimeAsync(2000); expect(f.fetchMock).toHaveBeenCalledOnce(); expect(f.adapter()?.apiKey).toBe('');
    } finally { vi.useRealTimers(); }
  });
  it('uses the shared conservative BingX provider budget by default', async () => {
    const f = setup(), limiter = vi.spyOn(rateLimit, 'checkRateLimit').mockResolvedValue({ ok: false, reset: 123, limit: 1, remaining: 0 });
    const limit = {} as ReturnType<typeof rateLimit.getBingxRequestRateLimit>;
    const helper = vi.spyOn(rateLimit, 'getBingxRequestRateLimit').mockReturnValue(limit);
    try {
      await expect(readSpotHistoryRaw(request, { ...f.dependencies, requestBudget: undefined })).rejects.toMatchObject({ code: 'limit', retryAt: 123 });
      expect(limiter).toHaveBeenCalledWith('exchange:spot:bingx:requests', limit); expect(helper).toHaveBeenCalledOnce(); expect(f.fetchMock).not.toHaveBeenCalled();
    } finally { limiter.mockRestore(); helper.mockRestore(); }
  });
});
