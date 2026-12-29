import { describe, expect, it, vi } from 'vitest';
import { syntheticCcxtSpotHistory } from '@/lib/testing/ccxt-spot-ledger-fixtures';
import {
  CCXT_SPOT_LEDGER_PROVIDERS,
  isCcxtSpotLedgerProvider,
  reviewCcxtSpotHistory,
} from './ccxt-spot-ledger';
import { DirectSpotLedgerError } from './spot-ledger-values';
import { readSpotHistoryRaw } from './spot-history.server';
import type { SpotHistoryResult } from './spot-history';

const OWNER = '00000000-0000-4000-8000-000000000001';
const NOW = Date.parse('2026-09-09T12:00:00Z');
const fixture = (provider: 'binance-us' | 'mexc' = 'binance-us') =>
  syntheticCcxtSpotHistory(OWNER, provider);
function source(result: SpotHistoryResult, patch: Record<string, unknown>, sync = true, index = 0) {
  const row = result.records[index];
  const raw = { ...JSON.parse(row.rawJson!), ...patch };
  row.rawJson = JSON.stringify(raw);
  if (sync)
    Object.assign(row, {
      id: raw.id,
      orderId: raw.orderId,
      timestamp: Number(raw.time),
      side: raw.isBuyer ? 'buy' : 'sell',
      price: raw.price,
      amount: raw.qty,
      cost: raw.quoteQty,
      fees: [{ cost: raw.commission, currency: raw.commissionAsset }],
    });
  return result;
}
const reject = (value: unknown) =>
  expect(() => reviewCcxtSpotHistory(value)).toThrow(DirectSpotLedgerError);
function twice(result: SpotHistoryResult) {
  result.records.push({ ...structuredClone(result.records[0]), row: 1 });
  result.recordsReceived = 2;
  return source(result, { id: '123457' }, true, 1);
}

describe('CCXT source-native spot ledger review', () => {
  it('routes CoinEx cash fills through its native parser and labels the gross quote as derived', () => {
    const evidence = syntheticCcxtSpotHistory(OWNER, 'coinex');
    const before = structuredClone(evidence);
    expect(reviewCcxtSpotHistory(evidence)).toMatchObject({
      derivedGross: true,
      transactions: [
        {
          id: 'coinex:BTC/USDT:123456',
          type: 'BUY',
          total: 3000,
          fee: 0.01,
          source: {
            tradeId: '123456',
            orderId: '654321',
            accountId: `credential:${'a'.repeat(64)}`,
          },
        },
      ],
    });
    expect(evidence).toEqual(before);
  });
  it('derives CoinEx quote with exact decimal multiplication and checks the normalized projection', () => {
    const result = syntheticCcxtSpotHistory(OWNER, 'coinex');
    const row = result.records[0];
    row.rawJson = JSON.stringify({ ...JSON.parse(row.rawJson!), price: '0.1', amount: '0.2' });
    row.price = '0.100';
    row.amount = '0.2000';
    row.cost = '0.02000';
    expect(reviewCcxtSpotHistory(result).transactions[0].total).toBe(0.02);
    row.cost = String(0.1 * 0.2);
    reject(result);
    row.cost = null;
    reject(result);
  });
  it.each([
    { margin_market: 'BTCUSDT' },
    { margin_market: undefined },
    { fee: undefined },
    { fee_ccy: null },
    { deal_id: undefined },
    { deal_money: '3000' },
  ])('rejects CoinEx margin, missing source economics or unreviewed gross fields %j', (patch) => {
    const result = syntheticCcxtSpotHistory(OWNER, 'coinex');
    result.records[0].rawJson = JSON.stringify({
      ...JSON.parse(result.records[0].rawJson!),
      ...patch,
    });
    reject(result);
  });
  it('rejects duplicate CoinEx native executions even if the second row has another order', () => {
    const result = syntheticCcxtSpotHistory(OWNER, 'coinex');
    result.records.push({ ...structuredClone(result.records[0]), row: 1 });
    result.recordsReceived = 2;
    reject(result);
  });
  it.each(['binance-us', 'mexc'] as const)(
    'reviews %s native fields, with credential and market scope',
    (provider) => {
      const evidence = fixture(provider),
        before = structuredClone(evidence);
      const result = reviewCcxtSpotHistory(evidence);
      expect(result.derivedGross).toBe(false);
      expect(result.transactions).toEqual([
        {
          id: `${provider}:BTC/USDT:123456`,
          date: new Date('2026-09-08T03:00:00Z'),
          type: 'BUY',
          coin: 'BTC',
          amount: 0.1,
          pricePerUnit: 30000,
          total: 3000,
          fee: 0.01,
          feeCurrency: 'USDT',
          quoteCurrency: 'USDT',
          exchange: result.exchange,
          source: {
            kind: 'api',
            accountId: `credential:${'a'.repeat(64)}`,
            market: 'BTC/USDT',
            tradeId: '123456',
            orderId: '654321',
          },
        },
      ]);
      expect(evidence).toEqual(before);
      expect(evidence).toMatchObject({
        economicValidation: 'unverified',
        taxImport: false,
        coverage: 'unverified',
      });
    },
  );
  it.each(['binance-us', 'mexc'] as const)(
    'preserves %s sells and third-asset fees without assuming quote fees',
    (provider) => {
      expect(
        reviewCcxtSpotHistory(source(fixture(provider), { isBuyer: false, commissionAsset: 'BNB' }))
          .transactions[0],
      ).toMatchObject({ type: 'SELL', feeCurrency: 'BNB', fee: 0.01, total: 3000 });
    },
  );
  it('accepts decimal notation changes only when the exact numeric values agree', () => {
    const result = source(
      fixture(),
      { price: '3e4', qty: '+.100', quoteQty: '3.000e3', commission: '0.0100' },
      false,
    );
    expect(reviewCcxtSpotHistory(result).transactions[0].total).toBe(3000);
    result.records[0].price = '30000.000000000001';
    reject(result);
  });
  it('preserves source quote rounding only within both decimal tolerance limits', () => {
    expect(
      reviewCcxtSpotHistory(
        source(fixture(), { price: '1.000000001', qty: '1', quoteQty: '1.00000000' }),
      ).transactions[0].total,
    ).toBe(1);
    reject(source(fixture(), { quoteQty: '1' }));
    reject(source(fixture(), { price: '1.000000006', qty: '1', quoteQty: '1.00000000' }));
  });
  it('does not merge same-price/time/quantity fills with distinct native IDs', () => {
    const result = twice(fixture());
    expect(reviewCcxtSpotHistory(result).transactions).toHaveLength(2);
    source(result, { id: '123456', orderId: 'other-order' }, true, 1);
    reject(result);
  });
  it('preserves string leading zeros and binds a different fingerprint separately', () => {
    const result = source(fixture(), {
      id: '0001234567890123456789',
      orderId: '0001234567890123456788',
    });
    expect(reviewCcxtSpotHistory(result).transactions[0].source?.tradeId).toBe(
      '0001234567890123456789',
    );
    result.credentialFingerprint = 'b'.repeat(64);
    expect(reviewCcxtSpotHistory(result).transactions[0].source?.accountId).toBe(
      `credential:${'b'.repeat(64)}`,
    );
  });
  it('keeps crypto quote assets as swaps and an empty page empty', () => {
    const result = syntheticCcxtSpotHistory(OWNER, 'mexc', { symbol: 'ETH/BTC' });
    expect(reviewCcxtSpotHistory(result).transactions[0]).toMatchObject({
      coin: 'ETH',
      quoteCurrency: 'BTC',
      isSwap: true,
    });
    result.records = [];
    result.recordsReceived = 0;
    expect(reviewCcxtSpotHistory(result)).toMatchObject({ transactions: [], derivedGross: false });
  });
  it('retains reader-filtered row positions while refusing reversed or impossible page positions', () => {
    const result = fixture();
    result.records[0].row = 2;
    result.recordsReceived = 3;
    result.recordsOutsideRange = 2;
    expect(reviewCcxtSpotHistory(result).transactions).toHaveLength(1);
    result.records[0].row = 3;
    reject(result);
    const reversed = twice(fixture());
    reversed.records.reverse();
    reject(reversed);
  });
  it('refuses unreviewed CCXT providers despite otherwise compatible source fields', () => {
    for (const provider of ['bitrue', 'lbank', 'gate-eu', null, {}, 'MEXC'])
      expect(isCcxtSpotLedgerProvider(provider)).toBe(false);
    expect(CCXT_SPOT_LEDGER_PROVIDERS).toEqual(expect.arrayContaining(['binance-us', 'mexc']));
    const result = fixture();
    result.exchangeSlug = 'toobit';
    result.adapterId = 'toobit';
    result.scope.exchangeSlug = 'toobit';
    reject(result);
  });
});

describe('whole-page failure instead of inferred or rounded economics', () => {
  it.each([
    'id',
    'orderId',
    'symbol',
    'price',
    'qty',
    'quoteQty',
    'commission',
    'commissionAsset',
    'time',
    'isBuyer',
  ])('requires native %s even when the normalized projection supplies it', (key) => {
    for (const value of [null, undefined]) reject(source(fixture('mexc'), { [key]: value }, false));
  });
  it.each([
    { id: 'new-id' },
    { orderId: 'new-order' },
    { symbol: 'ETHUSDT' },
    { price: '30001' },
    { qty: '0.2' },
    { quoteQty: '3001' },
    { commission: '0.02' },
    { commissionAsset: 'BNB' },
    { time: '1788836400001' },
    { isBuyer: false },
  ])('rejects projection/source mismatch %j', (patch) => reject(source(fixture(), patch, false)));
  it.each([
    '0',
    '-0',
    '-1',
    '1e-9999',
    '1e9999',
    '1.00000000000000001',
    '1000000000000001',
    'NaN',
    'Infinity',
    '',
    ' 1',
  ])('rejects unsupported numeric value %s', (value) => {
    for (const key of ['price', 'qty', 'quoteQty']) reject(source(fixture(), { [key]: value }));
  });
  it.each(['-0', '-0.01', '0.00000001234567890123456789', '1e-9999', '1000000000000001'])(
    'rejects rebate, underflow or rounded fee %s',
    (commission) => reject(source(fixture(), { commission })),
  );
  it('accepts explicit zero fees, never substitutes zero for absent fees', () => {
    expect(
      reviewCcxtSpotHistory(source(fixture(), { commission: '0.0000' })).transactions[0].fee,
    ).toBe(0);
    const result = fixture();
    result.records[0].fees = [];
    reject(result);
    result.records[0].fees = [{ currency: 'USDT', cost: null }];
    reject(result);
    result.records[0].fees = [
      { currency: 'USDT', cost: '0.01' },
      { currency: 'USDT', cost: '0.01' },
    ];
    reject(result);
  });
  it.each([
    { isBuyer: 'true' },
    { isSelfTrade: true },
    { isSelfTrade: 'false' },
    { isMaker: null },
    { isBestMatch: 'true' },
    { positionMode: '1' },
    { isIsolated: false },
    { marginAsset: 'USDT' },
    { side: 'SELL' },
    { m: true },
    { isBuyerMaker: true },
    { fee: '0.01' },
    { fees: [] },
    { rebate: '0' },
    { tradeId: 'alternate' },
  ])('rejects derivative, aggregate, alternate fee or ambiguous side fields %j', (patch) =>
    reject(source(fixture('mexc'), patch, false)),
  );
  it.each(['x'.repeat(64), 'id:collision', '../id', 'a b', 'a\n'])(
    'rejects unsafe or overlong IDs %s',
    (id) => reject(source(fixture(), { id })),
  );
  it.each([
    { pointers: ['/time', '/time'] },
    { pointers: ['/missing'] },
    { pointers: ['/isBuyer'] },
    { pointers: ['/time/0'] },
    { pointers: ['time'] },
  ])('checks exact numeric pointers %j', ({ pointers }) => {
    const result = fixture();
    result.records[0].jsonNumberPaths = pointers;
    reject(result);
  });
  it('rejects missing raw data, duplicate JSON keys, JS numeric conversion and nested/margin objects', () => {
    const result = fixture();
    result.records[0].rawStatus = 'unavailable';
    result.records[0].rawJson = null;
    result.records[0].jsonNumberPaths = [];
    reject(result);
    for (const raw of ['{"id":"a","id":"b"}', '[]', 'null', '{"__proto__":{}}', '{']) {
      const r = fixture();
      r.records[0].rawJson = raw;
      reject(r);
    }
    reject(source(fixture(), { price: 30000 }, false));
    reject(source(fixture(), { extra: { margin: false } }, false));
  });
  it('refuses mismatched scope, range, version, owner and native market symbol', () => {
    for (const patch of [
      { ownerId: 'anonymous' },
      { adapterVersion: '4.5.79' },
      { taxImport: true },
      { credentialFingerprint: 'x' },
      { recordsReceived: 2 },
    ])
      reject({ ...fixture(), ...patch });
    const result = fixture();
    result.scope.symbol = 'ETH/USDT';
    reject(result);
    const range = fixture();
    range.requestedRange.endTime++;
    reject(range);
  });
  it('atomically rejects an invalid final row among 100 without changing the original', () => {
    const result = fixture();
    result.records = Array.from({ length: 100 }, (_, row) => ({
      ...structuredClone(result.records[0]),
      row,
    }));
    result.recordsReceived = 100;
    for (let row = 0; row < 100; row++) source(result, { id: `fill-${row}` }, true, row);
    expect(reviewCcxtSpotHistory(result).transactions).toHaveLength(100);
    source(result, { commission: '-0.1' }, true, 99);
    const before = structuredClone(result);
    reject(result);
    expect(result).toEqual(before);
    result.records.push({ ...result.records[0], row: 100 });
    result.recordsReceived++;
    reject(result);
  });
  it('returns safe errors for malformed or oversized input without copying source payloads', () => {
    const result = source(fixture(), { id: 'private-source-value' }, false);
    try {
      reviewCcxtSpotHistory(result);
      expect.fail('must fail');
    } catch (error) {
      expect(error).toBeInstanceOf(DirectSpotLedgerError);
      expect(String(error)).not.toContain('private-source-value');
      expect((error as Error).cause).toBeUndefined();
    }
    reject({ ...fixture(), extra: 'x'.repeat(2 * 1024 * 1024) });
    const cyclic: Record<string, unknown> = {};
    cyclic.a = cyclic;
    reject(cyclic);
    expect(JSON.stringify(reviewCcxtSpotHistory(fixture()))).not.toMatch(
      /rawJson|jsonNumberPaths|secret/,
    );
  });
});

/** Uses the installed CJS 4.5.78 adapter, real loadMarkets/fetchMyTrades,
 * real signing/parseTrade and the production raw capture. Only HTTP is mocked. */
function nativeTransport(
  provider: 'binance-us' | 'mexc',
  result = fixture(provider),
  transform = (text: string) => text,
) {
  const raw = JSON.parse(result.records[0].rawJson!);
  for (const path of result.records[0].jsonNumberPaths)
    raw[path.slice(1)] = Number(raw[path.slice(1)]);
  const market = {
    symbol: 'BTCUSDT',
    status: provider === 'mexc' ? '1' : 'TRADING',
    baseAsset: 'BTC',
    quoteAsset: 'USDT',
    baseAssetPrecision: 8,
    quoteAssetPrecision: 8,
    isSpotTradingAllowed: true,
    isMarginTradingAllowed: false,
    permissions: ['SPOT'],
    permissionSets: [['SPOT']],
    orderTypes: ['LIMIT', 'MARKET'],
    filters: [
      { filterType: 'PRICE_FILTER', minPrice: '0.01', maxPrice: '1000000', tickSize: '0.01' },
      { filterType: 'LOT_SIZE', minQty: '0.000001', maxQty: '1000', stepSize: '0.000001' },
    ],
  };
  const fetch = vi.fn<typeof globalThis.fetch>(async (input) => {
    const url = new URL(String(input));
    const data =
      url.pathname === '/api/v3/exchangeInfo'
        ? JSON.stringify({ timezone: 'UTC', serverTime: NOW, symbols: [market] })
        : url.pathname === '/api/v1/contract/detail'
          ? JSON.stringify({ success: true, code: 0, data: [] })
          : url.pathname === '/api/v3/myTrades'
            ? transform(JSON.stringify([raw]))
            : null;
    if (data === null) throw Error('Unexpected synthetic endpoint');
    return new Response(data, { headers: { 'content-type': 'application/json' } });
  });
  return { fetch, now: () => NOW, requestBudget: async () => ({ ok: true }) };
}
async function actual(provider: 'binance-us' | 'mexc', deps: ReturnType<typeof nativeTransport>) {
  return readSpotHistoryRaw(
    {
      ...fixture(provider).scope,
      ownerId: OWNER,
      credentials: { apiKey: 'synthetic-api-key', secret: 'synthetic-api-secret' },
      readOnlyConfirmation: true,
    },
    deps,
  );
}
describe('installed CCXT source-capture roundtrip', () => {
  it.each(['binance-us', 'mexc'] as const)(
    '%s sends only its fixed spot private contract and preserves source fields',
    async (provider) => {
      const deps = nativeTransport(provider);
      const result = await actual(provider, deps);
      const calls = deps.fetch.mock.calls;
      expect(calls).toHaveLength(provider === 'mexc' ? 3 : 2);
      const history = calls.filter(([url]) => new URL(String(url)).pathname === '/api/v3/myTrades');
      expect(history).toHaveLength(1);
      const [url, options] = history[0];
      const u = new URL(String(url));
      expect(u.origin).toBe(
        provider === 'mexc' ? 'https://api.mexc.com' : 'https://api.binance.us',
      );
      expect(options?.method).toBe('GET');
      expect(u.searchParams.get('symbol')).toBe('BTCUSDT');
      expect(u.searchParams.get('limit')).toBe('100');
      expect(u.searchParams.has('type')).toBe(false);
      expect(u.searchParams.has('paginate')).toBe(false);
      expect(u.searchParams.has('endTime')).toBe(false); // only since is requested; no completeness assertion
      expect(JSON.parse(result.records[0].rawJson!)).toEqual(
        JSON.parse(fixture(provider).records[0].rawJson!),
      );
      expect(result.records[0].jsonNumberPaths).toEqual(['/orderListId', '/time']);
      expect(reviewCcxtSpotHistory(result).transactions[0]).toMatchObject({
        total: 3000,
        fee: 0.01,
        source: { tradeId: '123456', accountId: `credential:${result.credentialFingerprint}` },
      });
    },
  );
  it('retains exact numeric source lexemes even when the normalized numeric value cannot be imported', async () => {
    const deps = nativeTransport('mexc', fixture('mexc'), (text) =>
      text.replace('"price":"30000.00"', '"price":30000.00000000000000001'),
    );
    const result = await actual('mexc', deps);
    expect(JSON.parse(result.records[0].rawJson!).price).toBe('30000.00000000000000001');
    expect(result.records[0].jsonNumberPaths).toContain('/price');
    reject(result);
  });
  it('refuses MEXC normalized fallback IDs when the raw source omitted id', async () => {
    const deps = nativeTransport('mexc', fixture('mexc'), (text) =>
      text.replace('"id":"123456",', ''),
    );
    const result = await actual('mexc', deps);
    expect(result.records[0].id).toBeTruthy();
    expect(JSON.parse(result.records[0].rawJson!).id).toBeUndefined();
    reject(result);
  });
});
