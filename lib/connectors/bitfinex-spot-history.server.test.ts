import { createHmac } from 'node:crypto';
import { createRequire } from 'node:module';
import { describe, expect, it, vi } from 'vitest';
import Papa from 'papaparse';
import * as rateLimit from '@/lib/rate-limit';
import { readSpotHistoryRaw, type SpotHistoryAdapter, type SpotHistoryDependencies } from './spot-history.server';
import { spotHistoryCsv, spotHistoryJson, type SpotHistoryRequest } from './spot-history';
import { BITFINEX_CONFIG_KEYS } from './bitfinex-spot-ledger';

const request: SpotHistoryRequest = { ownerId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', exchangeSlug: 'bitfinex', symbol: 'BTC/USDT',
  startDate: '2026-09-28', endDate: '2026-09-28', credentials: { apiKey: 'synthetic-bitfinex-api-key', secret: 'synthetic-bitfinex-secret' }, readOnlyConfirmation: true };
const now = () => Date.parse('2026-09-29T01:00:00Z'), time = Date.parse('2026-09-28T03:00:00Z');
const start = Date.parse('2026-09-27T15:00:00Z'), end = Date.parse('2026-09-28T15:00:00Z') - 1;
const paths = { config: `/v2/conf/${BITFINEX_CONFIG_KEYS}`, account: '/v2/auth/r/info/user', permissions: '/v2/auth/r/permissions', trades: '/v2/auth/r/trades/tBTCUST/hist' };
const config = () => [['BTCUST', 'ETHUST', 'BTCUSD'], ['BTCF0:USTF0'], ['SEC:USD'], [['UST', 'USDt']], []];
const fill = (patch: Record<number, unknown> = {}): unknown[] => Object.assign(['9007199254740997', 'tBTCUST', time, '9007199254740998', '-0.1', '30000', 'EXCHANGE LIMIT', '30001', 1, '-0.01', 'UST', '9007199254740999'], patch);
const account = (patch: Record<number, unknown> = {}): unknown[] => Object.assign(Array.from({ length: 22 }, (_, i) => i === 0 ? '9007199254740000' : i === 1 ? 'private-email@example.invalid' : i === 2 ? 'private-account-name' : i === 21 ? 0 : null), patch);
const permissions = () => [['account', 1, 0], ['history', 1, 0], ['orders', 0, 0], ['withdraw', 0, 0]];
type Options = { config?: unknown; rows?: unknown; beforeAccount?: unknown; afterAccount?: unknown; beforePermissions?: unknown; afterPermissions?: unknown;
  text?: (path: string, init: RequestInit, count: number) => string | undefined;
  response?: (url: URL, init: RequestInit) => Response | Promise<Response>;
  mutate?: (adapter: SpotHistoryAdapter) => void; defaultAdapter?: boolean };
function setup(options: Options = {}) {
  let adapter: SpotHistoryAdapter | undefined, accountCount = 0, permissionsCount = 0;
  const fetchMock = vi.fn(async (value: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(value));
    if (options.response) return options.response(url, init!);
    const path = url.pathname;
    if (path === paths.account) accountCount++;
    if (path === paths.permissions) permissionsCount++;
    const data = path === paths.config ? options.config ?? config() : path === paths.account ? (accountCount === 1 ? options.beforeAccount : options.afterAccount) ?? account() :
      path === paths.permissions ? (permissionsCount === 1 ? options.beforePermissions : options.afterPermissions) ?? permissions() :
      path.startsWith('/v2/auth/r/trades/') ? options.rows ?? [fill()] : undefined;
    if (data === undefined) throw Error('UNEXPECTED_NETWORK');
    return new Response(options.text?.(path, init!, path === paths.account ? accountCount : permissionsCount) ?? JSON.stringify(data));
  });
  const budget = vi.fn(async () => ({ ok: true }));
  const dependencies: SpotHistoryDependencies = { now, fetch: fetchMock, requestBudget: budget };
  if (!options.defaultAdapter) dependencies.createAdapter = async (_id, input) => {
    const C = createRequire(import.meta.url)('ccxt').bitfinex;
    adapter = new C({ ...input.credentials, enableRateLimit: false }) as SpotHistoryAdapter;
    options.mutate?.(adapter); return adapter;
  };
  return { fetchMock, budget, dependencies, adapter: () => adapter };
}
const original = (row: unknown[]) => row.map(value => typeof value === 'number' ? String(value) : value);

describe('Bitfinex native collector using pinned actual CCXT transport', () => {
  it('uses exactly the public config and five signed private reads, exact range and monotonic valid HMAC', async () => {
    const f = setup(), result = await readSpotHistoryRaw(request, f.dependencies);
    expect(f.fetchMock.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual([paths.config, paths.account, paths.permissions, paths.trades, paths.account, paths.permissions]);
    expect(f.fetchMock.mock.calls[0][0]).toBe(`https://api-pub.bitfinex.com${paths.config}`);
    expect(f.fetchMock.mock.calls[0][1]?.headers).toBeUndefined();
    let previous = 0;
    for (const [url, init] of f.fetchMock.mock.calls.slice(1)) {
      const headers = new Headers(init?.headers), nonce = headers.get('bfx-nonce')!, body = init!.body as string;
      expect(init?.method).toBe('POST'); expect(new URL(String(url)).host).toBe('api.bitfinex.com');
      expect(Number(nonce)).toBeGreaterThan(previous); previous = Number(nonce);
      expect(Number.isSafeInteger(previous)).toBe(true);
      expect(headers.get('bfx-signature')).toBe(createHmac('sha384', request.credentials.secret!).update('/api' + new URL(String(url)).pathname + nonce + body).digest('hex'));
      expect(JSON.parse(body)).toEqual(new URL(String(url)).pathname === paths.trades ? { start, end, limit: 100, sort: -1 } : {});
    }
    expect(result.bitfinexEvidence).toMatchObject({ request: { method: 'POST', path: paths.trades, symbol: 'tBTCUST', startTime: start, endTime: end, limit: 100, sort: -1 },
      pageTradeIds: [String(fill()[0])], accountBefore: { id: String(account()[0]), paperTrading: false }, accountAfter: { id: String(account()[0]), paperTrading: false },
      permissionsBefore: permissions().map(row => row.map(String)), permissionsAfter: permissions().map(row => row.map(String)) });
    expect(JSON.parse(result.bitfinexEvidence!.market.rawJson)).toEqual(config());
    expect(result.records[0]).toMatchObject({ side: 'sell', amount: '0.1', price: '30000', cost: '3000', fees: [{ currency: 'USDT', cost: '0.01' }], rawStatus: 'source-row' });
    expect(JSON.parse(result.records[0].rawJson!)).toEqual(original(fill())); expect(result.records[0].jsonNumberPaths).toEqual(['/2', '/8']);
    expect(result).toMatchObject({ permissionVerification: 'read-only-verified', economicValidation: 'unverified', taxImport: false, coverage: 'unverified', providerTimeFilter: 'from-to-requested-unverified' });
    const csv = Papa.parse<string[]>(spotHistoryCsv(result)).data;
    expect(JSON.parse(csv.find(row => row[0] === 'bitfinex_evidence')![1])).toEqual(result.bitfinexEvidence);
    const exported = spotHistoryCsv(result) + spotHistoryJson(result);
    for (const privateValue of [request.credentials.apiKey!, request.credentials.secret!, 'private-email@example.invalid', 'private-account-name']) expect(exported).not.toContain(privateValue);
    for (const [, init] of f.fetchMock.mock.calls.slice(1)) expect(exported).not.toContain(new Headers(init?.headers).get('bfx-signature')!);
    expect(f.budget.mock.calls).toEqual(Array.from({ length: 6 }, () => ['bitfinex']));
  });
  it('also exercises the production adapter factory without a test constructor', async () => {
    expect((await readSpotHistoryRaw(request, setup({ defaultAdapter: true }).dependencies)).records).toHaveLength(1);
  });
  it('never calls unified market/trade methods and clears credentials while retaining caller input', async () => {
    const blocked = vi.fn(() => { throw Error('FORBIDDEN'); });
    const f = setup({ mutate: adapter => { adapter.loadMarkets = blocked; adapter.fetchMyTrades = blocked; } });
    await readSpotHistoryRaw(request, f.dependencies);
    expect(blocked).not.toHaveBeenCalled(); expect(f.adapter()).toMatchObject({ apiKey: '', secret: '', password: '', uid: '' });
    expect(request.credentials.secret).toBe('synthetic-bitfinex-secret');
  });
  it('preserves 256-digit numeric IDs, decimal precision, nested pointers and positional nulls', async () => {
    const id = '9'.repeat(256), text = JSON.stringify([...fill(), null, { x: [1.01] }]).replace('"9007199254740997"', id).replace('"-0.1"', '-0.1000000000000000001').replace('"-0.01"', '-0.000000000000000001');
    const result = await readSpotHistoryRaw(request, setup({ text: path => path === paths.trades ? `[${text}]` : undefined }).dependencies);
    expect(result.records[0]).toMatchObject({ id, amount: '0.1000000000000000001', cost: null, fees: [{ currency: 'USDT', cost: '0.000000000000000001' }] });
    expect(result.records[0].jsonNumberPaths).toEqual(['/0', '/2', '/4', '/8', '/9', '/13/x/0']);
    expect(JSON.parse(result.records[0].rawJson!)[13]).toEqual({ x: ['1.01'] });
  });
  it.each([[], [fill()]].map(rows => ({ rows })))('rechecks identity and permissions for partial or empty native history', async ({ rows }) => {
    const f = setup({ rows }), result = await readSpotHistoryRaw(request, f.dependencies);
    expect(f.fetchMock).toHaveBeenCalledTimes(6); expect(result.coverage).toBe('unverified');
  });
  it('keeps all native IDs and row indexes when applying the selected range locally', async () => {
    const rows = [fill({ 0: '1', 2: start - 1 }), fill({ 0: '2', 2: start }), fill({ 0: '3', 2: end }), fill({ 0: '4', 2: end + 1 })];
    const result = await readSpotHistoryRaw(request, setup({ rows }).dependencies);
    expect(result.recordsReceived).toBe(4); expect(result.recordsOutsideRange).toBe(2);
    expect(result.bitfinexEvidence!.pageTradeIds).toEqual(['1', '2', '3', '4']); expect(result.records.map(row => row.row)).toEqual([1, 2]);
  });
  it('accepts exactly100 rows and rejects101 before any truncation or post checks', async () => {
    const rows = Array.from({ length: 100 }, (_, i) => fill({ 0: String(i + 1) }));
    expect((await readSpotHistoryRaw(request, setup({ rows }).dependencies)).recordsReceived).toBe(100);
    const f = setup({ rows: [...rows, fill({ 0: '101' })] });
    await expect(readSpotHistoryRaw(request, f.dependencies)).rejects.toMatchObject({ code: 'size' }); expect(f.fetchMock).toHaveBeenCalledTimes(4);
  });
  it.each([{ 0: '01' }, { 0: '-1' }, { 0: '1e3' }, { 0: '1.2' }, { 0: '9'.repeat(257) }, { 0: null }, { 1: 'tETHUST' }, { 2: null }, { 2: '1e12' }, { 2: now() + 1 }, { 2: -1 }])(
    'rejects structural damage anywhere before local filters: %j', async patch => {
      await expect(readSpotHistoryRaw(request, setup({ rows: [fill(), fill({ 0: '2', 2: start - 1, ...patch })] }).dependencies)).rejects.toMatchObject({ code: 'invalid' });
    });
  it.each([{}, { 9: '-2' }])('rejects duplicated native IDs with same or changed economics', async patch => {
    await expect(readSpotHistoryRaw(request, setup({ rows: [fill(), fill(patch)] }).dependencies)).rejects.toMatchObject({ code: 'invalid' });
  });
  it.each([{}, [null], ['error', 10001, 'test'], [[1, 'tBTCUST']]].map(rows => ({ rows })))('rejects malformed native history rather than reporting zero rows: %j', async ({ rows }) => {
    await expect(readSpotHistoryRaw(request, setup({ rows }).dependencies)).rejects.toMatchObject({ code: 'invalid' });
  });
  it.each([{ 3: null }, { 3: 'bad' }, { 4: null }, { 4: 'broken' }, { 5: '-30000' }, { 9: null }, { 9: '0.01' }, { 9: '0' }, { 9: '-0' }, { 10: null }, { 10: 'unreviewed' }, { 6: 'NEW_ORDER_TYPE' }])(
    'preserves unsupported or incomplete economics as source: %j', async patch => {
      const row = fill(patch), result = await readSpotHistoryRaw(request, setup({ rows: [row] }).dependencies);
      expect(JSON.parse(result.records[0].rawJson!)).toEqual(original(row)); expect(result.economicValidation).toBe('unverified');
      if (patch[9] === '0.01') expect(result.records[0].fees[0].cost).toBe('-0.01');
    });
  it('keeps a truncated economic tuple without treating missing fee as zero', async () => {
    const result = await readSpotHistoryRaw(request, setup({ rows: [fill().slice(0, 9)] }).dependencies);
    expect(result.records[0].fees).toEqual([]); expect(JSON.parse(result.records[0].rawJson!)).toHaveLength(9);
  });
  it.each(['EXCHANGE LIMIT', 'LIMIT', null])('does not require a no-borrow certificate for factual spot type %j', async type => {
    expect((await readSpotHistoryRaw(request, setup({ rows: [fill({ 6: type })] }).dependencies)).records).toHaveLength(1);
  });
  it.each([{ 0: 'changed' }, { 0: '9007199254740001' }, { 21: 1 }, { 21: null }, { 21: undefined }])('fails on revoked/paper/changed identity after history: %j', async patch => {
    await expect(readSpotHistoryRaw(request, setup({ afterAccount: account(patch) }).dependencies)).rejects.toMatchObject({ code: 'credentials' });
  });
  it('permits exact numeric account ID beyond safe integer and omits master identity and PII', async () => {
    const id = '8'.repeat(64), f = setup({ text: path => path === paths.account ? JSON.stringify(account({ 16: 'other-master' })).replace('"9007199254740000"', id) : undefined });
    const result = await readSpotHistoryRaw(request, f.dependencies);
    expect(result.bitfinexEvidence!.accountBefore.id).toBe(id); expect(spotHistoryJson(result)).not.toContain('other-master');
  });
  it.each([[], [['history', 0, 0]], [['history', 1, 1]], [['history', 1, 0], ['history', 1, 0]], [['history', true, 0]], [['history', 1, 0, 0]], [['new_scope', 1, -1]], [['bad scope', 1, 0]]].map(beforePermissions => ({ beforePermissions })))(
    'rejects missing/non-readonly/malformed permissions: %j', async ({ beforePermissions }) => {
      const f = setup({ beforePermissions }); await expect(readSpotHistoryRaw(request, f.dependencies)).rejects.toMatchObject({ code: 'credentials' }); expect(f.fetchMock).toHaveBeenCalledTimes(3);
    });
  it('accepts a minimal granted read scope and all-write-disabled evidence, not an invented fixed permission list', async () => {
    const native = [['history', 1, 0]], result = await readSpotHistoryRaw(request, setup({ beforePermissions: native, afterPermissions: native }).dependencies);
    expect(result.permissionVerification).toBe('read-only-verified');
  });
  it('compares permission maps without requiring response order and rejects changed/revoked scopes', async () => {
    expect((await readSpotHistoryRaw(request, setup({ afterPermissions: permissions().reverse() }).dependencies)).permissionVerification).toBe('read-only-verified');
    for (const afterPermissions of [[['history', 1, 0]], [['history', 1, 1]], [['account', 0, 0]]])
      await expect(readSpotHistoryRaw(request, setup({ afterPermissions }).dependencies)).rejects.toMatchObject({ code: 'credentials' });
  });
  it.each([{ start: start + 1 }, { end: end + 1 }, { limit: 101 }, { sort: 1 }, { type: 'spot' }, { paginate: false }, { symbol: 'tETHUST' }])(
    'rejects private parameter changes before sending trade HTTP: %j', async patch => {
      const f = setup({ mutate: adapter => { const method = adapter.privatePostAuthRTradesSymbolHist!; adapter.privatePostAuthRTradesSymbolHist = params => method.call(adapter, { ...params, ...patch } as typeof params); } });
      await expect(readSpotHistoryRaw(request, f.dependencies)).rejects.toMatchObject({ code: 'transport' }); expect(f.fetchMock).toHaveBeenCalledTimes(3);
    });
  it('rejects extra account request params before private HTTP', async () => {
    const f = setup({ mutate: adapter => { const method = adapter.privatePostAuthRInfoUser!; adapter.privatePostAuthRInfoUser = () => method.call(adapter, { account: 'other' } as never); } });
    await expect(readSpotHistoryRaw(request, f.dependencies)).rejects.toMatchObject({ code: 'transport' }); expect(f.fetchMock).toHaveBeenCalledTimes(1);
  });
  it.each([[], {}, [[], [], [], [], []], [['BTCUST', 'BTCUST'], [], [], [['UST', 'USDT']], []], [['BTCUST'], ['BTCUST'], [], [['UST', 'USDT']], []],
    [['BTCUST'], [], ['BTCUST'], [['UST', 'USDT']], []], [['BTCUST'], [], [], [['UST', 'USD'], ['UST', 'USDT']], []],
    [['BTCUST', 'BTCUSDT:USDT'], [], [], [['UST', 'USDT'], ['BTCUSDT', 'BTC']], []]].map(configValue => ({ configValue })))('rejects invalid/ambiguous/nonspot market proof before private calls: %j', async ({ configValue }) => {
      const f = setup({ config: configValue }); await expect(readSpotHistoryRaw(request, f.dependencies)).rejects.toMatchObject({ code: Array.isArray(configValue) ? 'market' : 'invalid' }); expect(f.fetchMock).toHaveBeenCalledTimes(1);
    });
  it('preserves unit-bearing raw markets for economics review rather than rejecting their factual history', async () => {
    const native = config(); native[4] = [['BTC', 'Unreviewed BTC Unit']];
    expect((await readSpotHistoryRaw(request, setup({ config: native }).dependencies)).records).toHaveLength(1);
  });
  it('scrubs signed-header reflections from the full tuple without exporting them', async () => {
    const f = setup({ text: (path, init) => path === paths.trades ? JSON.stringify([[...fill(), { echo: new Headers(init.headers).get('bfx-signature') }]]) : undefined });
    const result = await readSpotHistoryRaw(request, f.dependencies);
    expect(result.records[0].rawStatus).toBe('unavailable'); expect(result.records[0].rawJson).toBeNull();
    expect(spotHistoryCsv(result) + spotHistoryJson(result)).not.toContain(new Headers(f.fetchMock.mock.calls[3][1]?.headers).get('bfx-signature')!);
  });
  it('scrubs credentials under unknown source fields', async () => {
    const result = await readSpotHistoryRaw(request, setup({ rows: [[...fill(), { session_token: 'not-an-actual-token' }]] }).dependencies);
    expect(result.records[0].rawStatus).toBe('unavailable');
  });
  it('rejects duplicate JSON keys inside unknown source objects', async () => {
    const text = JSON.stringify(fill()).replace(/\]$/, ',{"a":1,"\\u0061":2}]');
    await expect(readSpotHistoryRaw(request, setup({ text: path => path === paths.trades ? `[${text}]` : undefined }).dependencies)).rejects.toMatchObject({ code: 'invalid' });
  });
  it('retains credential ownership boundaries despite verified native account identity', async () => {
    const a = await readSpotHistoryRaw(request, setup().dependencies), b = await readSpotHistoryRaw({ ...request, ownerId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' }, setup().dependencies),
      c = await readSpotHistoryRaw({ ...request, credentials: { ...request.credentials, apiKey: 'rotated-bitfinex-key' } }, setup().dependencies);
    expect(a.credentialFingerprint).not.toBe(b.credentialFingerprint); expect(a.credentialFingerprint).not.toBe(c.credentialFingerprint);
    expect(a.bitfinexEvidence!.accountBefore).toEqual(c.bitfinexEvidence!.accountBefore);
  });
  it.each([401, 403, 429, 500])('never retries a failed public response %s', async status => {
    const f = setup({ response: () => new Response('{}', { status }) });
    await expect(readSpotHistoryRaw(request, f.dependencies)).rejects.toMatchObject({ code: status === 429 ? 'limit' : status === 500 ? 'unavailable' : 'credentials' }); expect(f.fetchMock).toHaveBeenCalledTimes(1);
  });
  it('shares the provider90/min limiter for public and private calls', async () => {
    const f = setup(), limiter = {} as ReturnType<typeof rateLimit.getBitfinexRequestRateLimit>;
    const spy = vi.spyOn(rateLimit, 'checkRateLimit').mockResolvedValue({ ok: false, reset: 123 } as never), helper = vi.spyOn(rateLimit, 'getBitfinexRequestRateLimit').mockReturnValue(limiter);
    delete f.dependencies.requestBudget;
    try { await expect(readSpotHistoryRaw(request, f.dependencies)).rejects.toMatchObject({ code: 'limit', retryAt: 123 }); expect(f.fetchMock).not.toHaveBeenCalled(); expect(helper).toHaveBeenCalled(); expect(spy).toHaveBeenCalledWith('exchange:spot:bitfinex:requests', limiter); }
    finally { spy.mockRestore(); helper.mockRestore(); }
  });
  it('stops before a private request when the shared budget is denied', async () => {
    const f = setup(); f.budget.mockResolvedValueOnce({ ok: true }).mockResolvedValueOnce({ ok: false });
    await expect(readSpotHistoryRaw(request, f.dependencies)).rejects.toMatchObject({ code: 'limit' }); expect(f.fetchMock).toHaveBeenCalledTimes(1);
  });
  it('stops immediately on abort without further HTTP', async () => {
    const controller = new AbortController(), f = setup({ response: () => { controller.abort(); return new Response('[]'); } }); f.dependencies.signal = controller.signal;
    await expect(readSpotHistoryRaw(request, f.dependencies)).rejects.toMatchObject({ code: 'timeout' }); expect(f.fetchMock).toHaveBeenCalledTimes(1);
  });
  it('cancels late response bodies after abort and never runs the next phase', async () => {
    const controller = new AbortController(), cancel = vi.fn(); let resolve!: (response: Response) => void;
    const f = setup({ response: () => new Promise<Response>(r => { resolve = r; }) }); f.dependencies.signal = controller.signal;
    const pending = readSpotHistoryRaw(request, f.dependencies); await vi.waitFor(() => expect(f.fetchMock).toHaveBeenCalledTimes(1)); controller.abort();
    await expect(pending).rejects.toMatchObject({ code: 'timeout' });
    resolve(new Response(new ReadableStream({ cancel }))); await vi.waitFor(() => expect(cancel).toHaveBeenCalledTimes(1)); expect(f.fetchMock).toHaveBeenCalledTimes(1);
  });
  it.each(['signature', 'nonce', 'header', 'private-host', 'public-header'])('rejects changed %s authentication material before HTTP', async mode => {
    const f = setup({ mutate: adapter => {
      const a = adapter as SpotHistoryAdapter & { sign: (...args: unknown[]) => { url: string; headers?: Record<string, string>; body?: string } };
      const originalSign = a.sign.bind(a);
      a.sign = (...args) => {
        const result = originalSign(...args);
        if (mode === 'public-header' && !result.headers) result.headers = { Authorization: 'injected' };
        else if (result.headers) {
          if (mode === 'signature') result.headers['bfx-signature'] = '0'.repeat(96);
          if (mode === 'nonce') result.headers['bfx-nonce'] = '0';
          if (mode === 'header') result.headers.Authorization = 'injected';
          if (mode === 'private-host') result.url = result.url.replace('api.bitfinex.com', 'api-pub.bitfinex.com');
        }
        return result;
      };
    } });
    await expect(readSpotHistoryRaw(request, f.dependencies)).rejects.toMatchObject({ code: 'transport' });
    expect(f.fetchMock).toHaveBeenCalledTimes(mode === 'public-header' ? 0 : 1);
  });
  it('rejects replayed nonce even with a correctly recomputed signature', async () => {
    const f = setup({ mutate: adapter => {
      const a = adapter as SpotHistoryAdapter & { sign: (...args: unknown[]) => { url: string; headers?: Record<string, string>; body: string } };
      const originalSign = a.sign.bind(a); let first: string | undefined;
      a.sign = (...args) => {
        const result = originalSign(...args);
        if (result.headers) {
          first ??= result.headers['bfx-nonce']; result.headers['bfx-nonce'] = first;
          result.headers['bfx-signature'] = createHmac('sha384', request.credentials.secret!).update('/api' + new URL(result.url).pathname + first + result.body).digest('hex');
        }
        return result;
      };
    } });
    await expect(readSpotHistoryRaw(request, f.dependencies)).rejects.toMatchObject({ code: 'transport' }); expect(f.fetchMock).toHaveBeenCalledTimes(2);
  });
  it('rejects changed public config path before any request', async () => {
    const f = setup({ mutate: adapter => { const method = adapter.publicGetConfConfig!; adapter.publicGetConfConfig = () => method.call(adapter, { config: 'pub:info:pair' }); } });
    await expect(readSpotHistoryRaw(request, f.dependencies)).rejects.toMatchObject({ code: 'transport' }); expect(f.fetchMock).not.toHaveBeenCalled();
  });
  it('preserves a valid config proof larger than a single native row budget', async () => {
    const native = config(); native[4] = Array.from({ length: 1000 }, (_, i) => [`X${i}`, 'Unit '.repeat(20)]);
    const result = await readSpotHistoryRaw(request, setup({ config: native }).dependencies);
    expect(result.bitfinexEvidence!.market.rawJson.length).toBeGreaterThan(65_536);
    expect(JSON.parse(result.bitfinexEvidence!.market.rawJson)).toEqual(native);
  });
  it('keeps rows but omits oversized market proof rather than inventing evidence', async () => {
    const native = config(); native[4] = Array.from({ length: 3000 }, (_, i) => [`X${i}`, 'U'.repeat(200)]);
    const result = await readSpotHistoryRaw(request, setup({ config: native }).dependencies);
    expect(result.bitfinexEvidence).toBeUndefined(); expect(result.permissionVerification).toBe('not-verified'); expect(result.records[0].rawStatus).toBe('source-row');
  });
  it('omits credential-reflecting market proof while retaining account rechecks and raw trades', async () => {
    const native = config(); native[4] = [['X', request.credentials.apiKey!]];
    const f = setup({ config: native }), result = await readSpotHistoryRaw(request, f.dependencies);
    expect(f.fetchMock).toHaveBeenCalledTimes(6); expect(result.bitfinexEvidence).toBeUndefined();
    expect(result.permissionVerification).toBe('not-verified'); expect(result.records[0].rawStatus).toBe('source-row');
    expect(spotHistoryJson(result)).not.toContain(request.credentials.apiKey!);
  });
  it('preserves documented trailing placeholders beyond12 fields and gracefully bounds oversized raw rows', async () => {
    const rows = [[...fill(), ...Array(300).fill(null)], [...fill({ 0: '2' }), 'x'.repeat(65_536)]];
    const result = await readSpotHistoryRaw(request, setup({ rows }).dependencies);
    expect(JSON.parse(result.records[0].rawJson!)).toHaveLength(312); expect(result.records[1].rawStatus).toBe('unavailable');
  });
  it('rejects result expansion beyond the2MiB output cap', async () => {
    const rows = Array.from({ length: 100 }, (_, i) => [...fill({ 0: String(i + 1) }), 'x'.repeat(22_000)]);
    await expect(readSpotHistoryRaw(request, setup({ rows }).dependencies)).rejects.toMatchObject({ code: 'size' });
  });
  it('rejects declared and streamed response size overflow and cancels the body', async () => {
    const cancel = vi.fn(), f = setup({ response: () => new Response(new ReadableStream({ start(c) { c.enqueue(new Uint8Array(3 * 1024 * 1024 + 1)); }, cancel })) });
    await expect(readSpotHistoryRaw(request, f.dependencies)).rejects.toMatchObject({ code: 'size' }); expect(cancel).toHaveBeenCalled();
    const declared = setup({ response: () => new Response('[]', { headers: { 'content-length': String(3 * 1024 * 1024 + 1) } }) });
    await expect(readSpotHistoryRaw(request, declared.dependencies)).rejects.toMatchObject({ code: 'size' });
  });
  it('enforces aggregate bytes even when each individual response is under the cap', async () => {
    const f = setup({ text: (path, _init, count) => {
      const data = path === paths.config ? config() : path === paths.account ? account() : path === paths.permissions ? permissions() : [fill()];
      return JSON.stringify(data) + ' '.repeat(1_100_000);
    } });
    await expect(readSpotHistoryRaw(request, f.dependencies)).rejects.toMatchObject({ code: 'size' }); expect(f.fetchMock).toHaveBeenCalledTimes(6);
  });
  it('decodes split multi-byte response chunks without losing original source text', async () => {
    const f = setup({ response: url => {
      const data = url.pathname === paths.config ? config() : url.pathname === paths.account ? account() : url.pathname === paths.permissions ? permissions() : [[...fill(), '한글']];
      const bytes = new TextEncoder().encode(JSON.stringify(data));
      return new Response(new ReadableStream({ start(c) { for (let i = 0; i < bytes.length; i++) c.enqueue(bytes.slice(i, i + 1)); c.close(); } }));
    } });
    expect(JSON.parse((await readSpotHistoryRaw(request, f.dependencies)).records[0].rawJson!)[12]).toBe('한글');
  });

});
