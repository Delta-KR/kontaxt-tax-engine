import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Papa from 'papaparse';
vi.mock('@/lib/rate-limit', () => ({ checkRateLimit: vi.fn(async () => ({ ok: true })),
  getExchangeRequestRateLimit: vi.fn(() => ({})), getBitgetHistoryRateLimit: vi.fn(() => ({})) }));
import { readBitgetHistoryRaw } from './bitget-history.server';
import { BITGET_HISTORY_MAX_RESULT_BYTES, bitgetHistoryCsv } from './bitget-history';

// Synthetic native HTTP responses. No real exchange account, API key or data.
const input = { ownerId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', apiKey: 'bg_syntheticKey123456',
  apiSecret: 'syntheticSecret123456', passphrase: 'syntheticPass123', startDate: '2026-09-01', endDate: '2026-09-01',
  startTime: 1788188400000, endTime: 1788274799999 };
const fill = { execId: '90071992547409931234', orderId: '90071992547409930000', category: 'SPOT', symbol: 'BTCUSDT',
  side: 'buy', orderType: 'market', execQty: '0.5', execValue: '50', execPrice: '100', createdTime: '1788188400000',
  feeDetail: [{ feeCoin: 'USDT', fee: '0.10', feeRate: '0.002', deduction: { coin: 'BGB', amount: '-0.000001' } }],
  clientOid: 'synthetic-client-reference', execType: 'Trade', liquidation: false };
const market = { symbol: 'BTCUSDT', category: 'SPOT', baseCoin: 'BTC', quoteCoin: 'USDT',
  symbolType: 'crypto', isReality: 'no', status: 'limit_open', quantityPrecision: '8', futureNativeField: { exact: null } };
const response = (data: unknown) => new Response(JSON.stringify({ code: '00000', data }));
let calls: { url: URL; init: RequestInit }[];
let fills: unknown[], markets: unknown[], fillBody: string | undefined, marketBody: string | undefined;
let marketStatus: number;
let respond: (url: URL) => Response | Promise<Response>;
function normal(url: URL) {
  if (url.pathname.endsWith('/info')) return response({ userId: '123456', parentId: '', permType: 'read-only', permissions: ['uta_mgt', 'uta_trade'] });
  if (url.pathname.endsWith('/settings')) return response({ uid: '123456', accountMode: 'unified', accountLevel: 'basic' });
  if (url.pathname.endsWith('/instruments')) return new Response(marketBody ?? JSON.stringify({ code: '00000', data: markets }), { status: marketStatus });
  return fillBody === undefined ? response({ list: fills, cursor: null }) : new Response(fillBody);
}
beforeEach(() => {
  vi.clearAllMocks(); vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(new Date('2026-09-09T00:00:00Z'));
  calls = []; fills = [structuredClone(fill)]; markets = [structuredClone(market)];
  fillBody = undefined; marketBody = undefined; marketStatus = 200; respond = normal;
  vi.stubGlobal('fetch', vi.fn(async (raw: string, init: RequestInit) => {
    const url = new URL(raw); calls.push({ url, init }); return respond(url);
  }));
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.useRealTimers(); });

describe('Bitget complete native source and exact JSON numeric evidence', () => {
  it('retains the full row and all fee fields while keeping the existing selected projection', async () => {
    const result = await readBitgetHistoryRaw(input), row = result.records[0];
    expect(result).toMatchObject({ sourceVersion: 'bitget-uta-native-v1', numberEncoding: 'source-number-text-with-json-pointers',
      marketEvidenceStatus: 'available' });
    expect(JSON.parse(row.rawJson!)).toEqual(fill); expect(row.jsonNumberPaths).toEqual([]);
    expect(row.feeDetail).toEqual([{ feeCoin: 'USDT', fee: '0.10', missingFields: [], nullFields: [] }]);
    expect(row).not.toHaveProperty('clientOid'); expect(row.sourceId).toContain(fill.execId);
    expect(result.marketEvidence).toHaveLength(1);
    expect(JSON.parse(result.marketEvidence![0].rawJson)).toEqual(market);
  });

  it('captures large numeric IDs, negative zero, fractional tokens and escaped JSON pointers before rounding', async () => {
    fillBody = '{"code":"00000","data":{"list":[{"execId":90071992547409931234,"orderId":90071992547409930000,"category":"SPOT","symbol":"BTCUSDT","createdTime":1788188400000,"execValue":50.0000,"feeDetail":[{"feeCoin":"USDT","fee":-0.00,"extra":1.2300000000000000000001}],"native/amount":{"~quoted":1e-400}}],"cursor":null}}';
    const row = (await readBitgetHistoryRaw(input)).records[0];
    expect(row).toMatchObject({ execId: '90071992547409931234', orderId: '90071992547409930000',
      createdTime: '1788188400000', execValue: '50.0000', feeDetail: [{ fee: '-0.00' }] });
    expect(JSON.parse(row.rawJson!)).toMatchObject({ feeDetail: [{ extra: '1.2300000000000000000001' }], 'native/amount': { '~quoted': '1e-400' } });
    expect(row.jsonNumberPaths).toEqual(['/execId', '/orderId', '/createdTime', '/execValue', '/feeDetail/0/fee', '/feeDetail/0/extra', '/native~1amount/~0quoted']);
  });

  it.each(['1.1', '1e3', '-1', '1'.repeat(65)])('rejects an unsupported numeric execution ID token %s', async token => {
    fillBody = `{"code":"00000","data":{"list":[{"execId":${token},"category":"SPOT"}],"cursor":null}}`;
    await expect(readBitgetHistoryRaw(input)).rejects.toMatchObject({ code: 'invalid' });
  });

  it('retains missing, null, blank, literal zero and fee-array distinctions in native evidence', async () => {
    fills = [{ execId: '1', category: 'SPOT', symbol: 'BTCUSDT', execQty: '', execValue: null,
      feeDetail: [{ fee: '', feeCoin: null, unselected: null }, {}, { fee: '0', feeCoin: '' }] }];
    const row = (await readBitgetHistoryRaw(input)).records[0], raw = JSON.parse(row.rawJson!);
    expect(raw).toEqual(fills[0]); expect(raw).not.toHaveProperty('execPrice');
    expect(row.missingFields).toContain('execPrice'); expect(row.nullFields).toEqual(['execValue']); expect(row.execQty).toBe('');
    expect(row.feeDetail).toEqual([{ fee: '', feeCoin: null, missingFields: [], nullFields: ['feeCoin'] },
      { fee: null, feeCoin: null, missingFields: ['feeCoin', 'fee'], nullFields: [] }, { fee: '0', feeCoin: '', missingFields: [], nullFields: [] }]);
  });

  it.each(['unknown-value', 'unknown-key', 'nested-fee', 'escaped-json', 'numeric-token', 'sensitive-name'] as const)
    ('refuses credential echoes in %s instead of returning a partial source row', async variant => {
      let request = input;
      const row: Record<string, unknown> = structuredClone(fill);
      if (variant === 'unknown-value') row.unselected = input.apiSecret;
      if (variant === 'unknown-key') row[input.apiKey] = 'some value';
      if (variant === 'nested-fee') row.feeDetail = [{ feeCoin: 'USDT', fee: '0', nested: { freeText: input.passphrase } }];
      if (variant === 'sensitive-name') row.apiKey = 'a different untrusted credential';
      if (variant === 'escaped-json') fillBody = JSON.stringify({ code: '00000', data: { list: [{ ...fill, note: input.apiSecret }], cursor: null } }).replace(input.apiSecret, '\\u0073yntheticSecret123456');
      if (variant === 'numeric-token') {
        request = { ...input, apiKey: '90071992547409931234' };
        fillBody = '{"code":"00000","data":{"list":[{"execId":90071992547409931234,"category":"SPOT"}],"cursor":null}}';
      }
      fills = [row];
      await expect(readBitgetHistoryRaw(request)).rejects.toMatchObject({ code: 'invalid' });
    });

  it.each(['duplicate', 'escaped-duplicate', 'prototype'] as const)('refuses %s keys before original fields can be lost', async variant => {
    const fragment = variant === 'duplicate' ? '"extra":1,"extra":2' : variant === 'escaped-duplicate' ? '"extra":1,"ex\\u0074ra":2' : '"__proto__":{"polluted":true}';
    fillBody = `{"code":"00000","data":{"list":[{"execId":"1","category":"SPOT",${fragment}}],"cursor":null}}`;
    await expect(readBitgetHistoryRaw(input)).rejects.toMatchObject({ code: 'invalid' });
    expect(Object.prototype).not.toHaveProperty('polluted');
  });

  it.each(['row-bytes', 'multibyte-row', 'nodes', 'pointers', 'depth'] as const)('bounds complete raw %s', async variant => {
    const row: Record<string, unknown> = structuredClone(fill);
    if (variant === 'row-bytes') row.large = 'x'.repeat(65_536);
    if (variant === 'multibyte-row') row.large = '한'.repeat(22_000);
    if (variant === 'nodes') row.many = Array(4096).fill(null);
    if (variant === 'pointers') row.many = Array(2049).fill(1);
    if (variant === 'depth') { let nested: unknown = 'deep'; for (let i = 0; i < 13; i++) nested = { child: nested }; row.extra = nested; }
    fills = [row]; await expect(readBitgetHistoryRaw(input)).rejects.toMatchObject({ code: 'size' });
  });

  it('enforces the serialized 3.8 MiB result cap across pages before returning escaped raw JSON', async () => {
    let page = 0;
    respond = url => url.pathname.endsWith('/fills') ? response({ list: Array.from({ length: 100 }, (_, index) => ({ ...fill,
      execId: String(10000 - page * 100 - index), note: '\\'.repeat(10_000) })), cursor: String(10000 - (++page) * 100) }) : normal(url);
    await expect(readBitgetHistoryRaw(input)).rejects.toMatchObject({ code: 'size' });
    expect(BITGET_HISTORY_MAX_RESULT_BYTES).toBe(Math.floor(3.8 * 1024 * 1024));
  });

  it('detects conflicting native-only fields on an otherwise identical repeated execution ID', async () => {
    fills = [{ ...fill, nativeFeeDiscount: '0.1' }, { ...fill, nativeFeeDiscount: '0.2' }];
    await expect(readBitgetHistoryRaw(input)).rejects.toMatchObject({ code: 'conflict' });
  });

  it('retains a numeric cursor as unverified rather than widening the old pagination contract', async () => {
    fillBody = JSON.stringify({ code: '00000', data: { list: [fill], cursor: 900 } });
    const result = await readBitgetHistoryRaw(input);
    expect(result).toMatchObject({ pagesRead: 1, stopReason: 'cursor-unverified' });
    expect(calls.filter(call => call.url.pathname.endsWith('/fills'))).toHaveLength(1);
  });

  it('round trips the whole native row and market proof through actual CSV parsing', async () => {
    const result = await readBitgetHistoryRaw(input), csv = bitgetHistoryCsv(result);
    const [metadataText, rowsText] = csv.split('\r\n\r\n');
    const row = Papa.parse<Record<string, string>>(rowsText, { header: true }).data[0];
    expect(JSON.parse(row.rawJson)).toEqual(fill); expect(JSON.parse(row.jsonNumberPaths)).toEqual([]);
    const metadata = Papa.parse<string[]>(metadataText).data;
    expect(metadata.find(row => row[0] === 'source_version')?.[1]).toBe('bitget-uta-native-v1');
    expect(JSON.parse(metadata.find(row => row[0] === 'market_evidence')![1])).toEqual(result.marketEvidence);
    expect(csv).not.toContain(input.apiSecret); expect(csv).not.toContain(input.ownerId);
  });
});

describe('Bitget separate bounded public market evidence', () => {
  it('queries the official SPOT catalog without credentials and selects all exact seen symbols', async () => {
    fills.push({ ...fill, execId: '2', symbol: '1INCHUSDT' });
    markets.push({ ...market, symbol: '1INCHUSDT', baseCoin: '1INCH' }, { ...market, symbol: 'UNSELECTEDUSDT', baseCoin: 'UNSELECTED' });
    const result = await readBitgetHistoryRaw(input), call = calls.find(call => call.url.pathname.endsWith('/instruments'))!;
    expect(call.url.toString()).toBe('https://api.bitget.com/api/v3/market/instruments?category=SPOT');
    expect(new Headers(call.init.headers).has('ACCESS-KEY')).toBe(false);
    expect(new Headers(call.init.headers).has('ACCESS-SIGN')).toBe(false);
    expect(new Headers(call.init.headers).has('ACCESS-PASSPHRASE')).toBe(false);
    expect(result.marketEvidence?.map(row => row.symbol)).toEqual(['BTCUSDT', '1INCHUSDT']);
    expect(result.marketEvidenceStatus).toBe('available');
    expect(calls.slice(-2).map(call => call.url.pathname)).toEqual(['/api/v3/account/info', '/api/v3/account/settings']);
  });

  it('preserves stock, RWA and closed-market identity without falsely labelling it crypto', async () => {
    markets = [{ ...market, symbolType: 'stock', isReality: 'yes', isRwa: 'YES', status: 'closed' }];
    const result = await readBitgetHistoryRaw(input);
    expect(result.marketEvidenceStatus).toBe('available');
    expect(result.marketEvidence![0]).toMatchObject({ symbolType: 'stock', isReality: 'yes', isRwa: 'YES' });
    expect(JSON.parse(result.marketEvidence![0].rawJson).status).toBe('closed');
  });

  it.each(['missing', 'duplicate', 'wrong-category', 'missing-base', 'missing-type', 'object', 'oversized', '403', 'malformed', 'sensitive'] as const)
    ('preserves fill evidence when the optional public proof is %s', async variant => {
      if (variant === 'missing') markets = [];
      if (variant === 'duplicate') markets.push(structuredClone(market));
      if (variant === 'wrong-category') markets = [{ ...market, category: 'USDT-FUTURES' }];
      if (variant === 'missing-base') { const { baseCoin: _omit, ...other } = market; markets = [other]; }
      if (variant === 'missing-type') { const { symbolType: _omit, ...other } = market; markets = [other]; }
      if (variant === 'object') marketBody = '{"code":"00000","data":{}}';
      if (variant === 'oversized') markets = Array(5001).fill({ symbol: 'UNSELECTED' });
      if (variant === '403') marketStatus = 403;
      if (variant === 'malformed') marketBody = '{';
      if (variant === 'sensitive') markets = [{ ...market, extra: input.passphrase }];
      const result = await readBitgetHistoryRaw(input);
      expect(result).toMatchObject({ marketEvidenceStatus: 'unavailable', marketEvidence: [] });
      expect(JSON.parse(result.records[0].rawJson!)).toEqual(fill);
      expect(calls.slice(-2).map(call => call.url.pathname)).toEqual(['/api/v3/account/info', '/api/v3/account/settings']);
    });

  it('retains exact numeric market fields alongside their numeric pointers', async () => {
    marketBody = '{"code":"00000","data":[{"symbol":"BTCUSDT","category":"SPOT","baseCoin":"BTC","quoteCoin":"USDT","symbolType":"crypto","isReality":"no","quantityMultiplier":0.000000000000000001,"opaqueId":90071992547409931234}]}';
    const evidence = (await readBitgetHistoryRaw(input)).marketEvidence![0];
    expect(JSON.parse(evidence.rawJson)).toMatchObject({ quantityMultiplier: '0.000000000000000001', opaqueId: '90071992547409931234' });
    expect(evidence.jsonNumberPaths).toEqual(['/quantityMultiplier', '/opaqueId']);
  });

  it('does not request a public catalog for an empty fill result', async () => {
    fills = []; const result = await readBitgetHistoryRaw(input);
    expect(result).toMatchObject({ marketEvidenceStatus: 'available', marketEvidence: [], records: [] });
    expect(calls.some(call => call.url.pathname.endsWith('/instruments'))).toBe(false);
  });

  it('keeps fill evidence after the public request timeout when final account checks can still complete', async () => {
    vi.useFakeTimers();
    vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => {
      const controller = new AbortController(); setTimeout(() => controller.abort(), ms); return controller.signal;
    });
    respond = url => url.pathname.endsWith('/instruments') ? new Promise(() => undefined) : normal(url);
    const pending = readBitgetHistoryRaw(input);
    await vi.advanceTimersByTimeAsync(8001);
    expect(await pending).toMatchObject({ marketEvidenceStatus: 'unavailable', records: [{ execId: fill.execId }] });
    expect(calls.slice(-2).map(call => call.url.pathname)).toEqual(['/api/v3/account/info', '/api/v3/account/settings']);
  });

  it('does not send final account requests after a public read crosses the entire operation deadline', async () => {
    vi.useFakeTimers();
    vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => {
      const controller = new AbortController(); setTimeout(() => controller.abort(), ms); return controller.signal;
    });
    let page = 0;
    respond = url => {
      if (url.pathname.endsWith('/instruments')) return new Promise(() => undefined);
      const data = url.pathname.endsWith('/fills') ? response({ list: ++page === 3 ? [] : [{ ...fill, execId: String(900 - page) }], cursor: String(900 - page) }) : normal(url);
      return new Promise(resolve => setTimeout(() => resolve(data), 7000));
    };
    const pending = readBitgetHistoryRaw(input).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(40001);
    expect(await pending).toMatchObject({ code: 'timeout' });
    expect(calls).toHaveLength(6); expect(calls.at(-1)?.url.pathname).toBe('/api/v3/market/instruments');
  });
});
