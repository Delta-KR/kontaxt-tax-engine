import { createHmac } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
vi.mock('server-only', () => ({}));
import {
  ZAIF_ZOOMEX_HISTORY_CAPABILITIES, ZAIF_ZOOMEX_HISTORY_MAX_BYTES,
  zaifZoomexHistoryRequestSchema, zaifZoomexHistoryResultSchema, zaifZoomexHistoryTimeRange,
  zaifZoomexHistoryJson, zaifZoomexHistoryCsv, isZaifZoomexHistoryProvider,
  type ZaifZoomexHistoryProvider, type ZaifZoomexHistoryRequest,
} from './zaif-zoomex-history';
import { readZaifZoomexHistoryRaw, ZaifZoomexHistoryReadError } from './zaif-zoomex-history.server';

const NOW = Date.parse('2026-09-09T10:00:00Z');
const TIME = Date.parse('2026-09-08T00:00:00Z');
const ID = '900719925474099312345';
const ORDER_ID = '900719925474099398765';
const credentials = { apiKey: 'synthetic-only-key', secret: 'synthetic-only-secret' };
const ownerId = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa';
function input(provider: ZaifZoomexHistoryProvider): ZaifZoomexHistoryRequest {
  return { ownerId, exchangeSlug: provider, symbol: provider === 'zaif' ? 'BTC/JPY' : 'BTC/USDT',
    startDate: '2026-09-08', endDate: '2026-09-08', credentials: { ...credentials }, readOnlyConfirmation: true };
}
const zaifSource = `{"currency_pair":"btc_jpy","action":"bid","your_action":"ask","amount":0.1234567890123456789,"price":12345678.0000000001,"fee":0,"fee_amount":0.000000000000000001,"bonus":-1.234567890123456789e-20,"timestamp":${TIME / 1000}}`;
const zoomexSource = `{"symbol":"BTCUSDT","orderId":${ORDER_ID},"side":"Buy","orderPrice":"999","orderQty":"999","execFee":0.000000000000000001,"execId":${ID},"execPrice":"123.4567890123456789","execType":"","execValue":"","execTime":${TIME},"isMaker":false}`;
function history(provider: ZaifZoomexHistoryProvider, source?: string): string {
  return provider === 'zaif' ? `{"success":1,"return":{"${ID}":${source ?? zaifSource}}}` :
    `{"retCode":0,"result":{"category":"spot","list":[${source ?? zoomexSource}],"nextPageCursor":"next-page-not-read"}}`;
}
function market(provider: ZaifZoomexHistoryProvider) {
  return provider === 'zaif' ? '[{"name":"BTC/JPY","currency_pair":"btc_jpy","is_token":false}]' :
    '{"retCode":0,"result":{"category":"spot","list":[{"symbol":"BTCUSDT","baseCoin":"BTC","quoteCoin":"USDT","status":"Trading"}]}}';
}
function fixture(provider: ZaifZoomexHistoryProvider, options: { body?: string; market?: string; response?: Response; fetchError?: Error } = {}) {
  const fetch = vi.fn(async (_url: string | URL | Request, _init?: RequestInit): Promise<Response> => {
    if (options.fetchError) throw options.fetchError;
    const isHistory = fetch.mock.calls.length === 2;
    if (isHistory && options.response) return options.response;
    return new Response(isHistory ? options.body ?? history(provider) : options.market ?? market(provider), { headers: { 'Content-Type': 'application/json' } });
  });
  const requestBudget = vi.fn(async (_provider: string): Promise<{ ok: boolean; reset?: number }> => ({ ok: true }));
  const deps = { fetch: fetch as typeof globalThis.fetch, now: () => NOW, requestBudget };
  return { fetch, requestBudget, deps };
}

describe('Zaif source execution history', () => {
  it('retains map IDs and all exact number tokens, uses your_action, and does not allocate fees', async () => {
    const f = fixture('zaif'), request = input('zaif');
    const result = await readZaifZoomexHistoryRaw(request, f.deps);
    expect(result).toMatchObject({ status: 'single-page', coverage: 'unverified', taxImport: false,
      permissionVerification: 'not-verified', connectorValidation: 'synthetic-only', economicValidation: 'unverified', recordsReceived: 1, recordsOutsideRange: 0 });
    const row = result.records[0];
    expect(row).toMatchObject({ id: ID, orderId: null, side: 'sell', timestamp: TIME,
      amount: '0.1234567890123456789', price: '12345678.0000000001', cost: null, feeStatus: 'source-components-not-totalled' });
    expect(row.fees).toEqual([
      { sourceField: 'fee', cost: '0', currency: null, semantics: 'component-unverified' },
      { sourceField: 'fee_amount', cost: '0.000000000000000001', currency: null, semantics: 'component-unverified' },
      { sourceField: 'bonus', cost: '-1.234567890123456789e-20', currency: null, semantics: 'component-unverified' },
    ]);
    const raw = JSON.parse(row.rawJson)[ID];
    expect(raw.amount).toBe('0.1234567890123456789');
    expect(raw.price).toBe('12345678.0000000001');
    expect(row.jsonNumberPaths).toEqual([`/${ID}/amount`, `/${ID}/price`, `/${ID}/fee`, `/${ID}/fee_amount`, `/${ID}/bonus`, `/${ID}/timestamp`]);
    expect(request.credentials).toEqual(credentials);
    expect(zaifZoomexHistoryJson(result)).not.toContain(credentials.apiKey);
    expect(zaifZoomexHistoryJson(result)).not.toContain(credentials.secret);
    expect(f.fetch).toHaveBeenCalledTimes(2);
    expect(result).not.toHaveProperty('nextCursor');
  });
  it('signs the exact encoded POST body, with a seconds nonce and only the trade_history method', async () => {
    const f = fixture('zaif'); await readZaifZoomexHistoryRaw(input('zaif'), f.deps);
    const [url, init] = f.fetch.mock.calls[1];
    expect(url).toBe('https://api.zaif.jp/tapi');
    expect(init).toMatchObject({ method: 'POST', redirect: 'error', cache: 'no-store' });
    const body = String(init?.body), params = new URLSearchParams(body), headers = new Headers(init?.headers);
    expect(params.get('method')).toBe('trade_history');
    expect(params.get('currency_pair')).toBe('btc_jpy');
    expect(params.get('count')).toBe('100');
    expect(params.get('since')).toBe(String(Date.parse('2026-09-07T15:00:00Z') / 1000));
    expect(params.get('end')).toBe(String(Date.parse('2026-09-08T15:00:00Z') / 1000));
    expect(params.get('order')).toBe('ASC');
    expect(params.get('nonce')).toMatch(/^\d{10}\.\d{3}$/);
    expect(headers.get('key')).toBe(credentials.apiKey);
    expect(headers.get('sign')).toBe(createHmac('sha512', credentials.secret).update(body).digest('hex'));
    expect(headers.get('content-type')).toBe('application/x-www-form-urlencoded');
    const [, publicInit] = f.fetch.mock.calls[0];
    expect(new Headers(publicInit?.headers).get('key')).toBeNull();
    expect(publicInit?.body).toBeUndefined();
  });
  it('uses increasing nonces for requests at the same clock value', async () => {
    const f1 = fixture('zaif'), f2 = fixture('zaif');
    await readZaifZoomexHistoryRaw(input('zaif'), f1.deps);
    await readZaifZoomexHistoryRaw(input('zaif'), f2.deps);
    const nonce = (f: ReturnType<typeof fixture>) => Number(new URLSearchParams(String(f.fetch.mock.calls[1][1]?.body)).get('nonce'));
    expect(nonce(f2)).toBeGreaterThan(nonce(f1));
  });
  it('preserves self-trade as one source row', async () => {
    const f = fixture('zaif', { body: history('zaif', zaifSource.replace('"your_action":"ask"', '"your_action":"both"')) });
    const result = await readZaifZoomexHistoryRaw(input('zaif'), f.deps);
    expect(result.records).toHaveLength(1); expect(result.records[0].side).toBe('self-trade');
  });
  it('does not convert missing fees to zero or use the quote as fee currency', async () => {
    const data = JSON.parse(zaifSource); delete data.fee; delete data.fee_amount; delete data.bonus;
    const result = await readZaifZoomexHistoryRaw(input('zaif'), fixture('zaif', { body: history('zaif', JSON.stringify(data)) }).deps);
    expect(result.records[0].fees).toEqual([{ sourceField: 'fee', currency: null, cost: null, semantics: 'component-unverified' }]);
  });
  it('converts fractional seconds exactly and retains the final millisecond', async () => {
    const end = Date.parse('2026-09-08T14:59:59.999Z');
    const source = zaifSource.replace(String(TIME / 1000), `${Math.floor(end / 1000)}.999`);
    const result = await readZaifZoomexHistoryRaw(input('zaif'), fixture('zaif', { body: history('zaif', source) }).deps);
    expect(result.records[0].timestamp).toBe(end);
  });
  it.each(['unknown', 'BUY', ''])('rejects unrecognized account side %s', async (side) => {
    await expect(readZaifZoomexHistoryRaw(input('zaif'), fixture('zaif', { body: history('zaif', zaifSource.replace('"your_action":"ask"', `"your_action":"${side}"`)) }).deps)).rejects.toMatchObject({ code: 'response' });
  });
  it.each(['0.0001', '1e9', '9007199254740993', '-1'])('does not guess or round unsupported execution seconds %s', async (time) => {
    const source = zaifSource.replace(String(TIME / 1000), time);
    await expect(readZaifZoomexHistoryRaw(input('zaif'), fixture('zaif', { body: history('zaif', source) }).deps)).rejects.toMatchObject({ code: 'response' });
  });
  it('rejects duplicate execution map keys, including equivalent escaped keys', async () => {
    for (const key of [ID, '\\u0039' + ID.slice(1)]) {
      const body = `{"success":1,"return":{"${ID}":${zaifSource},"${key}":${zaifSource}}}`;
      await expect(readZaifZoomexHistoryRaw(input('zaif'), fixture('zaif', { body }).deps)).rejects.toMatchObject({ code: 'response' });
    }
  });
  it('rejects nested duplicate source fields instead of silently overwriting a fee', async () => {
    const source = zaifSource.replace('"fee":0', '"fee":0,"fee":999');
    await expect(readZaifZoomexHistoryRaw(input('zaif'), fixture('zaif', { body: history('zaif', source) }).deps)).rejects.toMatchObject({ code: 'response' });
  });
});

describe('Zoomex spot execution source history', () => {
  it('uses source IDs exactly and leaves missing execution values and fee currency unknown', async () => {
    const f = fixture('zoomex');
    const result = await readZaifZoomexHistoryRaw(input('zoomex'), f.deps);
    expect(result.records[0]).toMatchObject({ id: ID, orderId: ORDER_ID, timestamp: TIME, side: 'buy', amount: null, cost: null,
      price: '123.4567890123456789', fees: [{ sourceField: 'execFee', cost: '0.000000000000000001', currency: null }] });
    expect(JSON.parse(result.records[0].rawJson)).toMatchObject({ execId: ID, orderId: ORDER_ID, orderQty: '999' });
    expect(result.records[0].jsonNumberPaths).toEqual(['/orderId', '/execFee', '/execId', '/execTime']);
    expect(f.fetch).toHaveBeenCalledTimes(2); expect(result).not.toHaveProperty('nextCursor');
  });
  it('signs the fixed production query and makes no derivative or cursor request', async () => {
    const f = fixture('zoomex'); await readZaifZoomexHistoryRaw(input('zoomex'), f.deps);
    const [target, init] = f.fetch.mock.calls[1], url = new URL(String(target)), headers = new Headers(init?.headers);
    expect(url.origin + url.pathname).toBe('https://openapi.zoomex.com/cloud/trade/v3/execution/list');
    expect(url.searchParams.get('category')).toBe('spot'); expect(url.searchParams.get('symbol')).toBe('BTCUSDT');
    expect(url.searchParams.get('limit')).toBe('100'); expect(url.searchParams.has('cursor')).toBe(false);
    expect(init).toMatchObject({ method: 'GET', redirect: 'error', cache: 'no-store' }); expect(init?.body).toBeUndefined();
    expect(headers.get('X-BAPI-SIGN')).toBe(createHmac('sha256', credentials.secret).update(String(NOW) + credentials.apiKey + '5000' + url.search.slice(1)).digest('hex'));
    expect(headers.get('X-BAPI-SIGN-TYPE')).toBe('2'); expect(headers.get('X-BAPI-TIMESTAMP')).toBe(String(NOW));
    expect(new Headers(f.fetch.mock.calls[0][1]?.headers).get('X-BAPI-API-KEY')).toBeNull();
  });
  it.each(['linear', 'inverse', ''])('rejects non-spot category %s before a private request', async (category) => {
    const f = fixture('zoomex', { market: market('zoomex').replace('"category":"spot"', `"category":"${category}"`) });
    await expect(readZaifZoomexHistoryRaw(input('zoomex'), f.deps)).rejects.toMatchObject({ code: 'response' });
    expect(f.fetch).toHaveBeenCalledTimes(1);
  });
  it('rejects a derivative history response even when public market validation succeeded', async () => {
    const f = fixture('zoomex', { body: history('zoomex').replace('"category":"spot"', '"category":"linear"') });
    await expect(readZaifZoomexHistoryRaw(input('zoomex'), f.deps)).rejects.toMatchObject({ code: 'response' });
  });
  it.each(['Funding', 'AdlTrade', 'Settlement'])('rejects non-spot execution types %s', async (kind) => {
    const f = fixture('zoomex', { body: history('zoomex', zoomexSource.replace('"execType":""', `"execType":"${kind}"`)) });
    await expect(readZaifZoomexHistoryRaw(input('zoomex'), f.deps)).rejects.toMatchObject({ code: 'response' });
  });
  it('preserves explicit execution quantity/cost and signed fee values without computing them', async () => {
    const source = zoomexSource.replace('"execValue":""', '"execValue":"789","execQty":"0.00001"').replace('"execFee":0.000000000000000001', '"execFee":"-0.2"');
    const result = await readZaifZoomexHistoryRaw(input('zoomex'), fixture('zoomex', { body: history('zoomex', source) }).deps);
    expect(result.records[0]).toMatchObject({ amount: '0.00001', cost: '789', fees: [{ cost: '-0.2', currency: null }] });
  });
  it('rejects duplicate fill IDs even when the duplicate lies outside the requested range', async () => {
    const body = `{"retCode":0,"result":{"category":"spot","list":[${zoomexSource},${zoomexSource.replace(String(TIME), String(TIME - 7 * 86400000))}]}}`;
    await expect(readZaifZoomexHistoryRaw(input('zoomex'), fixture('zoomex', { body }).deps)).rejects.toMatchObject({ code: 'response' });
  });
});

describe.each(['zaif', 'zoomex'] as const)('%s transport and scope boundaries', (provider) => {
  it('accepts an empty source page without claiming complete history', async () => {
    const body = provider === 'zaif' ? '{"success":1,"return":{}}' : '{"retCode":0,"result":{"category":"spot","list":[]}}';
    const result = await readZaifZoomexHistoryRaw(input(provider), fixture(provider, { body }).deps);
    expect(result).toMatchObject({ records: [], recordsReceived: 0, coverage: 'unverified', taxImport: false });
  });
  it('counts outside-range rows and never invents activity for an empty filtered page', async () => {
    const raw = provider === 'zaif' ? zaifSource.replace(String(TIME / 1000), String(TIME / 1000 - 7 * 86400)) : zoomexSource.replace(String(TIME), String(TIME - 7 * 86400000));
    const result = await readZaifZoomexHistoryRaw(input(provider), fixture(provider, { body: history(provider, raw) }).deps);
    expect(result).toMatchObject({ records: [], recordsReceived: 1, recordsOutsideRange: 1 });
  });
  it('rejects a different market before reading account history', async () => {
    const f = fixture(provider, { market: market(provider).replaceAll('BTC', 'ETH').replaceAll('btc', 'eth') });
    await expect(readZaifZoomexHistoryRaw(input(provider), f.deps)).rejects.toMatchObject({ code: 'market' });
    expect(f.fetch).toHaveBeenCalledTimes(1);
  });
  it('rejects a source row from another symbol', async () => {
    const body = history(provider).replaceAll('btc_jpy', 'eth_jpy').replaceAll('BTCUSDT', 'ETHUSDT');
    await expect(readZaifZoomexHistoryRaw(input(provider), fixture(provider, { body }).deps)).rejects.toMatchObject({ code: 'response' });
  });
  it('rejects 101 rows without truncating the page', async () => {
    const many = Array.from({ length: 101 }, (_, i) => provider === 'zaif' ? `"${i + 1}":${zaifSource}` : zoomexSource.replace(ID, String(i + 1))).join(',');
    const body = provider === 'zaif' ? `{"success":1,"return":{${many}}}` : `{"retCode":0,"result":{"category":"spot","list":[${many}]}}`;
    await expect(readZaifZoomexHistoryRaw(input(provider), fixture(provider, { body }).deps)).rejects.toMatchObject({ code: 'response' });
  });
  it('safely returns exactly 100 records with an explicitly incomplete status', async () => {
    const many = Array.from({ length: 100 }, (_, i) => provider === 'zaif' ? `"${i + 1}":${zaifSource}` : zoomexSource.replace(ID, String(i + 1))).join(',');
    const body = provider === 'zaif' ? `{"success":1,"return":{${many}}}` : `{"retCode":0,"result":{"category":"spot","list":[${many}],"nextPageCursor":"more"}}`;
    const result = await readZaifZoomexHistoryRaw(input(provider), fixture(provider, { body }).deps);
    expect(result.records).toHaveLength(100); expect(result.coverage).toBe('unverified');
  });
  it('rejects unknown request fields, arbitrary hosts and unconfirmed permissions without network access', async () => {
    for (const override of [{ endpoint: 'https://example.com' }, { params: { category: 'linear' } }, { readOnlyConfirmation: false }, { credentials: { ...credentials, password: 'unexpected-secret' } }]) {
      const f = fixture(provider);
      await expect(readZaifZoomexHistoryRaw({ ...input(provider), ...override }, f.deps)).rejects.toMatchObject({ code: 'input' });
      expect(f.fetch).not.toHaveBeenCalled();
    }
  });
  it('budgets each request and makes no private request when its budget is denied', async () => {
    const f = fixture(provider); f.requestBudget.mockResolvedValueOnce({ ok: true }).mockResolvedValueOnce({ ok: false, reset: NOW + 5000 });
    await expect(readZaifZoomexHistoryRaw(input(provider), f.deps)).rejects.toMatchObject({ code: 'rate-limit', retryAt: NOW + 5000 });
    expect(f.fetch).toHaveBeenCalledTimes(1); expect(f.requestBudget).toHaveBeenNthCalledWith(2, provider);
  });
  it('stops an aborted request before reading the public market', async () => {
    const f = fixture(provider), cancellation = new AbortController(); cancellation.abort();
    await expect(readZaifZoomexHistoryRaw(input(provider), { ...f.deps, signal: cancellation.signal })).rejects.toMatchObject({ code: 'timeout' });
    expect(f.fetch).not.toHaveBeenCalled();
  });
  it('aborts a stalled transport without exposing request credentials', async () => {
    const f = fixture(provider), cancellation = new AbortController();
    f.fetch.mockImplementation(async () => { cancellation.abort(); return new Promise<Response>(() => undefined); });
    await expect(readZaifZoomexHistoryRaw(input(provider), { ...f.deps, signal: cancellation.signal })).rejects.toMatchObject({ code: 'timeout' });
  });
  it('returns only safe errors when transport exceptions contain signed material', async () => {
    const f = fixture(provider, { fetchError: new Error(credentials.secret + ' ' + credentials.apiKey) });
    const error = await readZaifZoomexHistoryRaw(input(provider), f.deps).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ZaifZoomexHistoryReadError); expect(String(error)).not.toContain(credentials.secret); expect(String(error)).not.toContain(credentials.apiKey);
  });
  it.each([301, 401, 403, 429, 500])('rejects HTTP %s and never follows a redirect', async (status) => {
    const response = new Response('untrusted error ' + credentials.apiKey, { status, headers: { 'Retry-After': '12', Location: 'https://example.com' } });
    const error = await readZaifZoomexHistoryRaw(input(provider), fixture(provider, { response }).deps).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: status === 429 ? 'rate-limit' : [401, 403].includes(status) ? 'auth' : 'transport' });
    if (status === 429) expect(error).toHaveProperty('retryAt', NOW + 12000);
    expect(String(error)).not.toContain(credentials.apiKey);
  });
  it('rejects HTML, malformed JSON, duplicate envelope fields and prototype keys', async () => {
    for (const body of ['<html>error</html>', '{', '{"retCode":0,"retCode":0}', '{"__proto__":{}}']) {
      await expect(readZaifZoomexHistoryRaw(input(provider), fixture(provider, { body }).deps)).rejects.toMatchObject({ code: 'response' });
    }
  });
  it('rejects excessive nesting without overflowing the call stack', async () => {
    const body = '['.repeat(34) + '0' + ']'.repeat(34);
    await expect(readZaifZoomexHistoryRaw(input(provider), fixture(provider, { body }).deps)).rejects.toMatchObject({ code: 'response' });
  });
  it('rejects oversized declared and streamed response bodies', async () => {
    for (const response of [new Response('{}', { headers: { 'content-type': 'application/json', 'content-length': String(ZAIF_ZOOMEX_HISTORY_MAX_BYTES + 1) } }), new Response(' '.repeat(ZAIF_ZOOMEX_HISTORY_MAX_BYTES + 1), { headers: { 'content-type': 'application/json' } })]) {
      await expect(readZaifZoomexHistoryRaw(input(provider), fixture(provider, { response }).deps)).rejects.toMatchObject({ code: 'response' });
    }
  });
  it('rejects invalid UTF-8 and non-JSON content types', async () => {
    for (const response of [new Response(new Uint8Array([0xc3, 0x28])), new Response('{}', { headers: { 'content-type': 'text/html' } })]) {
      await expect(readZaifZoomexHistoryRaw(input(provider), fixture(provider, { response }).deps)).rejects.toMatchObject({ code: 'response' });
    }
  });
  it('rejects credential echoes in selected source fields and omits unrelated account fields', async () => {
    const source = provider === 'zaif' ? zaifSource : zoomexSource;
    const field = provider === 'zaif' ? 'price' : 'execPrice';
    const row = JSON.parse(source); row[field] = credentials.secret;
    await expect(readZaifZoomexHistoryRaw(input(provider), fixture(provider, { body: history(provider, JSON.stringify(row)) }).deps)).rejects.toMatchObject({ code: 'response' });
    row[field] = '100'; row.email = 'personal@example.com'; row.comment = '=HYPERLINK("x")';
    const result = await readZaifZoomexHistoryRaw(input(provider), fixture(provider, { body: history(provider, JSON.stringify(row)) }).deps);
    expect(zaifZoomexHistoryJson(result)).not.toContain('personal@example.com'); expect(zaifZoomexHistoryJson(result)).not.toContain('HYPERLINK');
  });
});

describe('Zaif/Zoomex client-safe request and evidence contracts', () => {
  it('exposes explicit per-provider limits and excludes aliases or unknown providers', () => {
    expect(ZAIF_ZOOMEX_HISTORY_CAPABILITIES.zaif.maxDays).toBe(31); expect(ZAIF_ZOOMEX_HISTORY_CAPABILITIES.zoomex.maxDays).toBe(7);
    expect(isZaifZoomexHistoryProvider('zaif')).toBe(true); expect(isZaifZoomexHistoryProvider('zoomex')).toBe(true);
    for (const name of ['bybit', 'Zaif', '__proto__', null]) expect(isZaifZoomexHistoryProvider(name)).toBe(false);
  });
  it('validates completed KST dates and rejects impossible, reversed or overlong scopes', () => {
    expect(zaifZoomexHistoryTimeRange({ ...input('zoomex'), startDate: '2026-09-02' }, NOW)).not.toBeNull();
    expect(zaifZoomexHistoryTimeRange({ ...input('zoomex'), startDate: '2026-09-01' }, NOW)).toBeNull();
    expect(zaifZoomexHistoryTimeRange({ ...input('zaif'), startDate: '2026-08-09' }, NOW)).not.toBeNull();
    expect(zaifZoomexHistoryTimeRange({ ...input('zaif'), startDate: '2026-08-08' }, NOW)).toBeNull();
    for (const fields of [{ startDate: '2026-02-30' }, { startDate: '2026-09-09' }, { endDate: '2026-09-09' }])
      expect(zaifZoomexHistoryTimeRange({ ...input('zaif'), ...fields }, NOW)).toBeNull();
  });
  it('rejects malformed keys and non-spot symbols', () => {
    for (const symbol of ['BTC/USDT:USDT', 'BTC/BTC', 'BTC/USDT?host=x', '../USDT', 'BTCUSDT'])
      expect(zaifZoomexHistoryRequestSchema.safeParse({ ...input('zoomex'), symbol }).success).toBe(false);
    for (const apiKey of ['short', 'api\r\nInjected: value', '12345678\0'])
      expect(zaifZoomexHistoryRequestSchema.safeParse({ ...input('zaif'), credentials: { ...credentials, apiKey } }).success).toBe(false);
  });
  it('enforces result scope, identity, fee and provider semantics before export', async () => {
    const result = await readZaifZoomexHistoryRaw(input('zaif'), fixture('zaif').deps);
    for (const value of [
      { ...result, taxImport: true }, { ...result, adapterId: 'direct:zoomex' }, { ...result, recordsReceived: 2 },
      { ...result, records: [{ ...result.records[0], orderId: 'invented' }] },
      { ...result, records: [{ ...result.records[0], timestamp: 0 }] },
      { ...result, records: [{ ...result.records[0], fees: [{ sourceField: 'fee', cost: '0', currency: 'JPY', semantics: 'component-unverified' }] }] },
    ]) expect(zaifZoomexHistoryResultSchema.safeParse(value).success).toBe(false);
  });
  it('exports exact JSON and spreadsheet-protected evidence CSV without calling it an import file', async () => {
    const result = await readZaifZoomexHistoryRaw(input('zoomex'), fixture('zoomex').deps);
    const csv = zaifZoomexHistoryCsv(result), json = zaifZoomexHistoryJson(result);
    expect(csv).toContain(`"'${ID}"`); expect(csv).toContain('"tax_import","false"'); expect(csv).toContain('Not complete history or an import template');
    expect(json).toContain(ID); expect(json).toContain('"amount": null');
    const formula = { ...result, records: [{ ...result.records[0], id: '=HYPERLINK("x")' }] };
    expect(zaifZoomexHistoryCsv(formula)).toContain('"\'=HYPERLINK(""x"")"');
  });
});
