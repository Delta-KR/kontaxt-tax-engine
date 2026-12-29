import { createRequire } from 'node:module';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseGeminiSpotFill } from './gemini-spot-ledger';
import { DirectSpotLedgerError } from './spot-ledger-values';
import { readSpotHistoryRaw, type SpotHistoryAdapter } from './spot-history.server';
import { reviewCcxtSpotHistory } from './ccxt-spot-ledger';
import { syntheticGeminiSpotHistory } from '@/lib/testing/gemini-spot-ledger-fixtures';

const when = Date.parse('2026-09-21T03:00:00.123Z');
function raw(overrides: Record<string, unknown> = {}) {
  return {
    price: '100.000', amount: '0.500', timestamp: String(Math.floor(when / 1000)), timestampms: String(when),
    type: 'Buy', aggressor: true, fee_currency: 'USD', fee_amount: '0.100',
    tid: '9007199254740993', order_id: '0009007199254740995', exchange: 'gemini',
    is_auction_fill: false, is_clearing_fill: false, symbol: 'BTCUSD', ...overrides,
  } as Record<string, unknown>;
}

describe('Gemini native ordinary spot fills', () => {
  it('preserves exact IDs and decimals; leaves source gross absent and does not mutate input', () => {
    const input = raw(), before = structuredClone(input);
    expect(parseGeminiSpotFill(input, 'BTC/USD')).toEqual({
      tradeId: '9007199254740993', orderId: '0009007199254740995', time: when,
      side: 'buy', price: '100.000', amount: '0.500', cost: null, fee: '0.100', feeCurrency: 'USD',
    });
    expect(input).toEqual(before);
  });
  it('supports explicit zero fees, base-currency fees, lowercase native symbols and sell direction', () => {
    expect(parseGeminiSpotFill(raw({ type: 'Sell', symbol: 'btcusd', fee_currency: 'BTC', fee_amount: '0' }), 'BTC/USD'))
      .toMatchObject({ side: 'sell', fee: '0', feeCurrency: 'BTC' });
  });
  it('retains scientific decimal values and a documented high precision executed amount', () => {
    expect(parseGeminiSpotFill(raw({ price: '1e2', amount: '1e-10', fee_amount: '.00000000001' }), 'BTC/USD'))
      .toMatchObject({ price: '1e2', amount: '1e-10', fee: '.00000000001' });
  });
  it.each(['timestamp', 'aggressor', 'exchange', 'is_auction_fill', 'is_clearing_fill'])('permits omitted optional %s without inventing it', key => {
    const source = raw(); delete source[key];
    expect(parseGeminiSpotFill(source, 'BTC/USD').tradeId).toBe(source.tid);
    expect(Object.hasOwn(source, key)).toBe(false);
  });
  it('accepts a same-millisecond secondary timestamp and explicit empty break', () => {
    expect(parseGeminiSpotFill(raw({ timestamp: String(when), break: '', client_order_id: '' }), 'BTC/USD').time).toBe(when);
  });
  it.each(['tid', 'order_id', 'symbol', 'timestampms', 'type', 'price', 'amount', 'fee_currency', 'fee_amount'])('requires native %s', key => {
    const source = raw(); delete source[key];
    expect(() => parseGeminiSpotFill(source, 'BTC/USD')).toThrow(DirectSpotLedgerError);
  });
  it.each(['full', 'manual', 'trade', 'correct', 'trade correct', ' ', null, false])('refuses ambiguous or broken trade %j', value => {
    expect(() => parseGeminiSpotFill(raw({ break: value }), 'BTC/USD')).toThrow(DirectSpotLedgerError);
  });
  it.each(['is_auction_fill', 'is_clearing_fill'])('refuses %s true and malformed representations', key => {
    for (const value of [true, 'false', 'true', '0', null]) {
      expect(() => parseGeminiSpotFill(raw({ [key]: value }), 'BTC/USD')).toThrow(DirectSpotLedgerError);
    }
  });
  it.each([
    ['tid', '1e3'], ['tid', '0'], ['tid', '-1'], ['tid', '1'.repeat(41)], ['order_id', '1.0'],
    ['order_id', '1\n'], ['timestampms', '1e12'], ['timestampms', '1789969200123.1'],
    ['timestampms', '9007199254740992'], ['timestampms', '-1'], ['timestamp', String(when + 1)],
    ['timestamp', String(Math.floor(when / 1000) - 1)], ['symbol', 'ETHUSD'], ['symbol', 'BTCUSDPERP'],
    ['symbol', 'BTC/USD'], ['symbol', 'btcusd '], ['type', 'buy'], ['type', 'SELL'], ['type', 'bid'],
    ['exchange', 'other'], ['fee_currency', 'usd'], ['fee_currency', ''], ['aggressor', 'false'],
  ])('refuses unsupported %s=%j', (key, value) => {
    expect(() => parseGeminiSpotFill(raw({ [key]: value }), 'BTC/USD')).toThrow(DirectSpotLedgerError);
  });
  it.each(['price', 'amount', 'fee_amount'])('refuses malformed, negative or lossy %s', key => {
    for (const value of ['1junk', '1.2.3', '1,000', '-0.1', 'Infinity', 'NaN', ' ', '', '0x10', '1e-9999', '1000000000000001', '0.100000000000000000001', null, 1, true]) {
      expect(() => parseGeminiSpotFill(raw({ [key]: value }), 'BTC/USD'), `${key}=${String(value)}`).toThrow(DirectSpotLedgerError);
    }
  });
  it.each(['price', 'amount'])('refuses zero %s', key => {
    expect(() => parseGeminiSpotFill(raw({ [key]: '0' }), 'BTC/USD')).toThrow(DirectSpotLedgerError);
  });
  it.each(['cost', 'gross', 'fee', 'fees', 'settlement', 'position', 'unknown'])('refuses undocumented %s, including zero/empty values', key => {
    expect(() => parseGeminiSpotFill(raw({ [key]: '0' }), 'BTC/USD')).toThrow(DirectSpotLedgerError);
  });
  it.each([null, [], false, 1, 'row', new Date(when)])('refuses non-native row %j', value => {
    expect(() => parseGeminiSpotFill(value, 'BTC/USD')).toThrow(DirectSpotLedgerError);
  });
  it.each(['BTCUSD', 'BTC/USD:USD', 'BTC/USD/JUNK', 'btc/USD', 'BTC/BTC', '/USD'])('refuses unsupported requested market %s', symbol => {
    expect(() => parseGeminiSpotFill(raw(), symbol)).toThrow(DirectSpotLedgerError);
  });
});

const library = createRequire(import.meta.url)('ccxt') as typeof import('ccxt').default;
async function capturedPage(changes: Record<string, unknown>[] = [{}], options: { symbols?: string[]; stringTokens?: boolean; responseBody?: string; details?: Record<string, unknown> } = {}) {
  const adapter = new library.gemini({ enableRateLimit: false, apiKey: 'account-synthetic-only-key', secret: 'synthetic-only-secret' });
  const rows = changes.map((change, index) => ({
    ...raw({ tid: String(index + 1), order_id: '0009007199254740995', price: '0.3', amount: '0.6', fee_amount: '0.01' }),
    ...change,
  }));
  let body = JSON.stringify(rows);
  if (!options.stringTokens) {
    body = body.replaceAll('"tid":"1"', '"tid":9007199254740993')
      .replaceAll(`"timestamp":"${Math.floor(when / 1000)}"`, `"timestamp":${Math.floor(when / 1000)}`)
      .replaceAll(`"timestampms":"${when}"`, `"timestampms":${when}`);
  }
  const fetcher = vi.fn(async (url: string, _init: RequestInit) => {
    const path = new URL(url).pathname;
    if (path === '/v1/symbols') return new Response(JSON.stringify(options.symbols ?? ['btcusd', 'ethbtc', 'btcusdperp']), { headers: { 'content-type': 'application/json' } });
    if (path === '/v1/symbols/details/btcusd') return new Response(JSON.stringify({ symbol: 'BTCUSD', base_currency: 'BTC', quote_currency: 'USD', product_type: 'spot', contract_type: 'vanilla', contract_price_currency: 'USD', ...options.details }), { headers: { 'content-type': 'application/json' } });
    if (path === '/v1/mytrades') return new Response(options.responseBody ?? body, { headers: { 'content-type': 'application/json' } });
    throw new Error(`Unexpected injected route ${path}`);
  });
  const page = await readSpotHistoryRaw({
    ownerId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', exchangeSlug: 'gemini', symbol: 'BTC/USD',
    startDate: '2026-09-21', endDate: '2026-09-21', readOnlyConfirmation: true,
    credentials: { apiKey: 'account-synthetic-only-key', secret: 'synthetic-only-secret' },
  }, { now: () => Date.parse('2026-09-22T12:00:00Z'), createAdapter: async () => adapter as unknown as SpotHistoryAdapter,
    fetch: fetcher as unknown as typeof fetch, requestBudget: async () => ({ ok: true }) });
  return { page, fetcher };
}

describe('pinned Gemini public markets → private source reader → shared ledger review', () => {
  beforeEach(() => vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('Unexpected non-injected network'); })));
  afterEach(() => { expect(fetch).not.toHaveBeenCalled(); vi.unstubAllGlobals(); });
  it('uses official request fields only and preserves numeric trade ID, string order ID, source decimals and gross derivation', async () => {
    expect(library.version).toBe('4.5.78');
    const { page, fetcher } = await capturedPage();
    expect(fetcher).toHaveBeenCalledTimes(3);
    expect(fetcher.mock.calls[0][0]).toBe('https://api.gemini.com/v1/symbols');
    expect(fetcher.mock.calls[1][0]).toBe('https://api.gemini.com/v1/symbols/details/btcusd');
    const detailHeaders = new Headers(fetcher.mock.calls[1][1].headers);
    expect([...detailHeaders.keys()].some(key => key.startsWith('x-gemini-'))).toBe(false);
    const [url, request] = fetcher.mock.calls[2];
    expect(url).toBe('https://api.gemini.com/v1/mytrades'); expect(request.method).toBe('POST');
    const headers = new Headers(request.headers), encoded = headers.get('X-GEMINI-PAYLOAD')!;
    const payload = JSON.parse(Buffer.from(encoded, 'base64').toString());
    expect(payload).toEqual({ request: '/v1/mytrades', nonce: expect.any(String), symbol: 'btcusd', limit_trades: 100, timestamp: page.requestedRange.startTime / 1000 });
    const row = page.records[0], source = JSON.parse(row.rawJson!);
    expect(row.jsonNumberPaths).toEqual(expect.arrayContaining(['/tid', '/timestamp', '/timestampms']));
    expect(row.jsonNumberPaths).not.toContain('/order_id');
    expect(source).toMatchObject({ tid: '9007199254740993', order_id: '0009007199254740995', price: '0.3', amount: '0.6', fee_amount: '0.01' });
    expect(source).not.toHaveProperty('cost');
    const before = JSON.stringify(page), reviewed = reviewCcxtSpotHistory(page);
    expect(reviewed).toMatchObject({ exchange: 'Gemini', derivedGross: true });
    expect(reviewed.transactions[0]).toMatchObject({ amount: 0.6, pricePerUnit: 0.3, total: 0.18, fee: 0.01, feeCurrency: 'USD', quoteCurrency: 'USD',
      source: { kind: 'api', accountId: `credential:${page.credentialFingerprint}`, market: 'BTC/USD', tradeId: '9007199254740993', orderId: '0009007199254740995' } });
    expect(JSON.stringify(page)).toBe(before);
    expect(page.coverage).toBe('unverified');
  });
  it('preserves string timestamps/IDs without inventing numeric pointer provenance', async () => {
    const { page } = await capturedPage([{}], { stringTokens: true });
    expect(page.records[0].jsonNumberPaths).toEqual([]);
    expect(reviewCcxtSpotHistory(page).transactions[0].source?.tradeId).toBe('1');
  });
  it('retains economically identical distinct fills and explicit zero/base-currency fee', async () => {
    const { page } = await capturedPage([{}, {}, { type: 'Sell', fee_amount: '0', fee_currency: 'BTC' }]);
    const rows = reviewCcxtSpotHistory(page).transactions;
    expect(rows).toHaveLength(3); expect(new Set(rows.map(row => row.source?.tradeId)).size).toBe(3);
    expect(rows.filter(row => row.type === 'BUY').map(row => row.total)).toEqual([0.18, 0.18]);
    expect(rows.find(row => row.type === 'SELL')).toMatchObject({ fee: 0, feeCurrency: 'BTC' });
  });
  it.each([
    { break: 'full' }, { break: 'manual' }, { break: 'correct' }, { is_clearing_fill: true }, { is_auction_fill: true },
    { symbol: 'ETHUSD' }, { symbol: 'BTCUSDPERP' }, { fee_amount: undefined }, { fee_currency: undefined },
    { fee_amount: '-0.01' }, { order_id: undefined }, { tid: undefined }, { exchange: 'other' },
    { amount: '0.100000000000000000001' }, { gross: '0.18' },
  ])('rejects the entire retained page when a valid prefix is followed by %j', async change => {
    const { page } = await capturedPage([{}, change]), before = JSON.stringify(page);
    expect(page.records).toHaveLength(2);
    expect(() => reviewCcxtSpotHistory(page)).toThrow(DirectSpotLedgerError);
    expect(JSON.stringify(page)).toBe(before);
  });
  it('detects ignored source symbol, secondary clock, repeated native ID and projected economic tampering', async () => {
    const wrong = await capturedPage([{ symbol: 'ETHUSD' }]);
    expect(wrong.page.records[0].symbol).toBe('BTC/USD');
    expect(() => reviewCcxtSpotHistory(wrong.page)).toThrow(DirectSpotLedgerError);
    const clock = await capturedPage([{ timestamp: String(Math.floor(when / 1000) + 1) }]);
    expect(() => reviewCcxtSpotHistory(clock.page)).toThrow(DirectSpotLedgerError);
    const repeated = await capturedPage([{}, { tid: '1' }]);
    expect(() => reviewCcxtSpotHistory(repeated.page)).toThrow(DirectSpotLedgerError);
    for (const key of ['price', 'amount', 'cost'] as const) {
      const { page } = await capturedPage(); page.records[0][key] = '99';
      expect(() => reviewCcxtSpotHistory(page)).toThrow(DirectSpotLedgerError);
    }
    const { page } = await capturedPage(); page.records[0].fees[0].currency = 'BTC';
    expect(() => reviewCcxtSpotHistory(page)).toThrow(DirectSpotLedgerError);
  });
  it('retains empty and full first pages without claiming period completeness', async () => {
    const empty = await capturedPage([]); expect(reviewCcxtSpotHistory(empty.page).transactions).toEqual([]);
    const full = await capturedPage(Array.from({ length: 100 }, () => ({})));
    expect(reviewCcxtSpotHistory(full.page).transactions).toHaveLength(100);
    expect(full.page).toMatchObject({ status: 'single-page', coverage: 'unverified', recordsReceived: 100 });
  });
  it.each(['{}', '{"trades":[]}', 'null'])('refuses malformed native envelope %s before CCXT normalization', async responseBody => {
    await expect(capturedPage([], { responseBody })).rejects.toThrow();
  });
  it('refuses 101 native rows before CCXT silently limits to 100', async () => {
    await expect(capturedPage(Array.from({ length: 101 }, () => ({})))).rejects.toThrow();
  });
  it('counts older source rows before applying the requested range locally', async () => {
    const previous = when - 86_400_000;
    const { page } = await capturedPage([{}, { timestampms: String(previous), timestamp: String(Math.floor(previous / 1000)) }]);
    expect(page).toMatchObject({ recordsReceived: 2, recordsOutsideRange: 1 });
    expect(page.records).toHaveLength(1);
    expect(reviewCcxtSpotHistory(page).transactions[0].source?.tradeId).toBe('9007199254740993');
  });
  it.each([undefined, null, '', 'bad', '1e12', '1.1', when + 0.5, '9007199254740992', String(Date.parse('2026-09-23T00:00:00Z'))])('rejects a missing/non-numeric native clock %j without hiding the row', async timestampms => {
    await expect(capturedPage([{}, { timestampms }])).rejects.toThrow();
  });
  it.each([
    { product_type: undefined }, { product_type: 'swap' }, { contract_type: 'linear' },
    { contract_price_currency: 'BTC' }, { base_currency: 'ETH' }, { symbol: 'ETHUSD' },
  ])('refuses incompatible selected native market detail %j', async details => {
    await expect(capturedPage([{}], { details })).rejects.toThrow();
  });
  it('rejects a non-spot market before any private request', async () => {
    await expect(capturedPage([{}], { symbols: ['btcusdperp'] })).rejects.toThrow();
  });
  it('keeps the shared fixture importable, synthetic and immutable with no native cost', () => {
    const page = syntheticGeminiSpotHistory('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
    const before = JSON.stringify(page), reviewed = reviewCcxtSpotHistory(page);
    expect(reviewed).toMatchObject({ exchange: 'Gemini', derivedGross: true });
    expect(reviewed.transactions[0]).toMatchObject({ coin: 'BTC', amount: 0.5, total: 50, fee: 0.1, feeCurrency: 'USD' });
    expect(JSON.parse(page.records[0].rawJson!)).not.toHaveProperty('cost');
    expect(page).toMatchObject({ coverage: 'unverified', connectorValidation: 'synthetic-only', taxImport: false });
    expect(JSON.stringify(page)).toBe(before);
  });
});
