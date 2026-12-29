import { describe, expect, it, vi } from 'vitest';
import { syntheticDirectSpotHistory } from '@/lib/testing/direct-spot-ledger-fixtures';
import { reviewDirectSpotHistory, DirectSpotLedgerError } from './direct-spot-ledger';
import { readDirectSpotHistoryRaw } from './direct-spot-history';
import {
  DIRECT_SPOT_HISTORY_PROVIDERS,
  type DirectSpotHistoryProvider,
  type DirectSpotHistoryResult,
} from './direct-spot-history.types';

const OWNER = '00000000-0000-4000-8000-000000000001';
const NOW = Date.parse('2026-09-09T12:00:00Z');
const fixture = (provider: DirectSpotHistoryProvider = 'ourbit') =>
  syntheticDirectSpotHistory(OWNER, provider);
const review = (provider: DirectSpotHistoryProvider = 'ourbit') =>
  reviewDirectSpotHistory(fixture(provider));

/** Change a synthetic source and its projection together to exercise economics,
 * not just the source/projection mismatch guard. No actual provider data. */
function changeSource(
  result: DirectSpotHistoryResult,
  patch: Record<string, unknown>,
  position = 0,
) {
  const row = result.records[position];
  const raw = { ...JSON.parse(row.rawJson), ...patch };
  row.rawJson = JSON.stringify(raw);
  const pionex = result.exchangeSlug === 'pionex';
  Object.assign(row, {
    id: raw[result.exchangeSlug === 'binance-tr' ? 'tradeId' : 'id'],
    orderId: raw.orderId,
    timestamp: Number(raw[pionex ? 'timestamp' : 'time']),
    side: pionex
      ? raw.side === 'BUY'
        ? 'buy'
        : 'sell'
      : raw.isBuyer === true || raw.isBuyer === '1'
        ? 'buy'
        : 'sell',
    price: raw.price,
    amount: raw[pionex ? 'size' : 'qty'],
    cost: pionex ? null : raw.quoteQty,
    fees: [
      {
        cost: raw[pionex ? 'fee' : 'commission'],
        currency: raw[pionex ? 'feeCoin' : 'commissionAsset'],
      },
    ],
  });
  return result;
}
function rawOnly(result: DirectSpotHistoryResult, patch: Record<string, unknown>) {
  const row = result.records[0];
  row.rawJson = JSON.stringify({ ...JSON.parse(row.rawJson), ...patch });
  return result;
}
function additionalRow(result: DirectSpotHistoryResult, id = 'fill-2') {
  result.records.push(structuredClone(result.records[0]));
  result.records[1].row = 1;
  result.recordsReceived = 2;
  return changeSource(result, { [result.exchangeSlug === 'binance-tr' ? 'tradeId' : 'id']: id }, 1);
}
function rejected(result: unknown) {
  expect(() => reviewDirectSpotHistory(result)).toThrow(DirectSpotLedgerError);
}

describe('direct source history ledger review', () => {
  it.each(DIRECT_SPOT_HISTORY_PROVIDERS)(
    'converts %s fills with credential, market and source identities',
    (provider) => {
      const result = fixture(provider);
      const before = structuredClone(result);
      const converted = reviewDirectSpotHistory(result);
      expect(converted.transactions).toEqual([
        {
          id: `${provider}:BTC/USDT:fill-1`,
          date: new Date('2026-09-08T03:00:00Z'),
          type: 'BUY',
          coin: 'BTC',
          amount: 0.1,
          pricePerUnit: 30000,
          total: 3000,
          fee: 0.01,
          feeCurrency: 'USDT',
          quoteCurrency: 'USDT',
          exchange: converted.exchange,
          source: {
            kind: 'api',
            accountId: `credential:${'a'.repeat(64)}`,
            market: 'BTC/USDT',
            tradeId: 'fill-1',
            orderId: 'order-1',
          },
        },
      ]);
      expect(converted.exchange).toBe(
        {
          'binance-tr': 'Binance TR',
          'binance-th': 'Binance TH',
          ourbit: 'Ourbit',
          pionex: 'Pionex',
        }[provider],
      );
      expect(result).toEqual(before);
      expect(result).toMatchObject({
        taxImport: false,
        coverage: 'unverified',
        economicValidation: 'unverified',
      });
    },
  );

  it.each(DIRECT_SPOT_HISTORY_PROVIDERS)(
    'retains a %s sell and third-asset fee without folding it into quote amount',
    (provider) => {
      const result = changeSource(
        fixture(provider),
        provider === 'pionex'
          ? { side: 'SELL', feeCoin: 'BNB' }
          : {
              isBuyer: provider === 'binance-tr' ? '0' : false,
              commissionAsset: 'BNB',
            },
      );
      expect(reviewDirectSpotHistory(result).transactions[0]).toMatchObject({
        type: 'SELL',
        total: 3000,
        fee: 0.01,
        feeCurrency: 'BNB',
      });
    },
  );

  it('marks crypto-quoted fills as swaps while preserving both asset symbols', () => {
    const result = syntheticDirectSpotHistory(OWNER, 'ourbit', {
      symbol: 'ETH/BTC',
    });
    expect(reviewDirectSpotHistory(result).transactions[0]).toMatchObject({
      coin: 'ETH',
      quoteCurrency: 'BTC',
      isSwap: true,
    });
    expect(review().transactions[0].isSwap).toBeUndefined();
  });

  it('preserves reported quoteQty within both decimal rounding limits', () => {
    const result = changeSource(fixture(), {
      price: '1.000000001',
      qty: '1',
      quoteQty: '1.00000000',
    });
    expect(reviewDirectSpotHistory(result).transactions[0]).toMatchObject({
      pricePerUnit: 1.000000001,
      total: 1,
    });
  });

  it.each([
    { price: '30000', qty: '0.1', quoteQty: '1' },
    { price: '1.000000006', qty: '1', quoteQty: '1.00000000' },
    { price: '1.000000011', qty: '1', quoteQty: '1' },
    { price: '0.0000000011', qty: '1', quoteQty: '0.000000001' },
    { price: '1.000000001', qty: '1', quoteQty: '1.0000000000' },
  ])('rejects inconsistent price × amount versus quoteQty: %j', (patch) =>
    rejected(changeSource(fixture(), patch)),
  );

  it('accepts exactly half the displayed quote unit and exact relative threshold', () => {
    expect(
      reviewDirectSpotHistory(
        changeSource(fixture(), {
          price: '1.000000005',
          qty: '1',
          quoteQty: '1.00000000',
        }),
      ).transactions[0].total,
    ).toBe(1);
    expect(
      reviewDirectSpotHistory(
        changeSource(fixture(), {
          price: '1.00000001',
          qty: '1',
          quoteQty: '1',
        }),
      ).transactions[0].total,
    ).toBe(1);
  });

  it('derives Pionex gross quote exactly, never using binary multiplication or adding fees', () => {
    const result = changeSource(fixture('pionex'), {
      price: '0.1',
      size: '0.2',
    });
    expect(reviewDirectSpotHistory(result).transactions[0]).toMatchObject({
      total: 0.02,
      fee: 0.01,
    });
    expect(result.records[0].cost).toBeNull();
    expect(0.1 * 0.2).not.toBe(0.02);
  });

  it('rejects a Pionex derived product that cannot retain its decimal digits in Number', () => {
    rejected(
      changeSource(fixture('pionex'), {
        price: '0.1234567890123456',
        size: '0.1234567890123456',
      }),
    );
  });

  it('preserves same-economics Pionex maker/taker executions when their fill IDs differ', () => {
    const result = additionalRow(fixture('pionex'));
    changeSource(result, { role: 'MAKER' }, 1);
    const transactions = reviewDirectSpotHistory(result).transactions;
    expect(transactions).toHaveLength(2);
    expect(transactions.map((row) => row.source?.tradeId)).toEqual(['fill-1', 'fill-2']);
  });

  it.each(DIRECT_SPOT_HISTORY_PROVIDERS)(
    'atomically rejects duplicate %s fill IDs regardless of side/order/role',
    (provider) => {
      const result = additionalRow(fixture(provider), 'fill-1');
      changeSource(
        result,
        provider === 'pionex'
          ? { role: 'MAKER', side: 'SELL', orderId: 'other' }
          : { orderId: 'other' },
        1,
      );
      rejected(result);
    },
  );

  it('preserves long numeric IDs and leading zeros without treating an order ID as a fill ID', () => {
    const result = changeSource(fixture(), {
      id: '000900719925474099312345',
      orderId: '000900719925474099312346',
    });
    expect(reviewDirectSpotHistory(result).transactions[0].source).toMatchObject({
      tradeId: '000900719925474099312345',
      orderId: '000900719925474099312346',
    });
    rejected(changeSource(fixture(), { id: 'f'.repeat(64) }));
  });

  it('retains one order with multiple independently identified fills', () => {
    expect(reviewDirectSpotHistory(additionalRow(fixture())).transactions).toHaveLength(2);
  });

  it('binds identity to the credential fingerprint and market without claiming exchange account identity', () => {
    const a = fixture(),
      b = fixture();
    b.credentialFingerprint = 'b'.repeat(64);
    expect(reviewDirectSpotHistory(a).transactions[0].source?.accountId).not.toBe(
      reviewDirectSpotHistory(b).transactions[0].source?.accountId,
    );
    const c = syntheticDirectSpotHistory(OWNER, 'ourbit', {
      symbol: 'ETH/USDT',
    });
    expect(reviewDirectSpotHistory(a).transactions[0].id).not.toBe(
      reviewDirectSpotHistory(c).transactions[0].id,
    );
  });

  it('keeps provider range filtering gaps and returns no fabricated rows for an empty page', () => {
    const result = fixture();
    result.records[0].row = 2;
    result.recordsReceived = 3;
    result.recordsOutsideRange = 2;
    expect(reviewDirectSpotHistory(result).transactions).toHaveLength(1);
    result.records = [];
    result.recordsReceived = 0;
    result.recordsOutsideRange = 0;
    expect(reviewDirectSpotHistory(result).transactions).toEqual([]);
  });

  it('sorts by execution time and native ID without changing source row order', () => {
    const result = additionalRow(fixture(), 'fill-0');
    const before = structuredClone(result);
    expect(reviewDirectSpotHistory(result).transactions.map((row) => row.source?.tradeId)).toEqual([
      'fill-0',
      'fill-1',
    ]);
    expect(result).toEqual(before);
  });
});

describe('atomic economic and source shape rejection', () => {
  it.each([
    '0',
    '-1',
    '-0',
    '1e-9999',
    '1e9999',
    '1000000000000001',
    '1.00000000000000001',
    'NaN',
    'Infinity',
    '',
    ' 1',
    '0x10',
  ])('rejects unsupported positive economic text %s', (value) => {
    for (const field of ['price', 'qty', 'quoteQty'])
      rejected(changeSource(fixture(), { [field]: value }));
  });

  it.each([
    '-0',
    '-0.01',
    '1e-9999',
    '1e9999',
    '1000000000000001',
    '0.00000001234567890123456789',
    '',
    'NaN',
  ])('rejects missing, rebate, rounded or unsafe fee %s', (value) => {
    rejected(changeSource(fixture(), { commission: value }));
    rejected(changeSource(fixture('pionex'), { fee: value }));
  });

  it('accepts an explicit zero fee and value-preserving exponent/trailing zero notation', () => {
    const result = changeSource(fixture(), {
      price: '3e4',
      qty: '+.1000',
      quoteQty: '3.000e3',
      commission: '0.000e-9999',
    });
    expect(reviewDirectSpotHistory(result).transactions[0]).toMatchObject({
      pricePerUnit: 30000,
      amount: 0.1,
      total: 3000,
      fee: 0,
    });
  });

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
  ])('rejects a missing or null source field %s', (field) => {
    for (const value of [undefined, null]) rejected(rawOnly(fixture(), { [field]: value }));
  });

  it.each([
    { id: 'other-fill' },
    { orderId: 'other-order' },
    { symbol: 'ETHUSDT' },
    { price: '30000.0' },
    { qty: '0.10' },
    { quoteQty: '3000.0' },
    { commission: '0.010' },
    { commissionAsset: 'BNB' },
    { time: String(Date.parse('2026-09-08T03:00:00.001Z')) },
    { isBuyer: false },
  ])('rejects source/projection disagreement: %j', (patch) => rejected(rawOnly(fixture(), patch)));

  it.each([
    { price: '30000.0' },
    { size: '0.10' },
    { fee: '0.010' },
    { feeCoin: 'BNB' },
    { timestamp: String(Date.parse('2026-09-08T03:00:00.001Z')) },
    { side: 'SELL' },
  ])('rejects Pionex source/projection disagreement: %j', (patch) =>
    rejected(rawOnly(fixture('pionex'), patch)),
  );

  it.each([
    { isSelfTrade: true },
    { isSelfTrade: '1' },
    { isMaker: 'yes' },
    { isBestMatch: 1 },
    { isBuyer: '1' },
    { accountType: 'margin' },
    { isMargin: false },
    { tradeId: 'alternate' },
  ])('rejects ambiguous account or flags: %j', (patch) => rejected(rawOnly(fixture(), patch)));

  it.each([{ side: 'buy' }, { role: 'OTHER' }, { quoteQty: '3000' }, { accountType: 'margin' }])(
    'rejects unsupported Pionex fields: %j',
    (patch) => rejected(rawOnly(fixture('pionex'), patch)),
  );

  it('requires the TR numeric-text buyer contract and rejects an alternate fill identity', () => {
    rejected(rawOnly(fixture('binance-tr'), { isBuyer: true }));
    rejected(rawOnly(fixture('binance-tr'), { id: 'alternate' }));
  });

  it.each(['usdt', '', 'TOO_LONG_ASSET_SYMBOL', 'BTC/USDT', 'USDT\n'])(
    'rejects invalid source fee currency %s',
    (value) => rejected(changeSource(fixture(), { commissionAsset: value })),
  );

  it.each(['../id', 'id:collision', 'contains space', 'id\n', ''])(
    'rejects unsafe source IDs %s',
    (value) => rejected(changeSource(fixture(), { id: value })),
  );

  it.each([
    { pointers: ['/time', '/time'] },
    { pointers: ['/missing'] },
    { pointers: ['/id'] },
    { pointers: ['/time/0'] },
    { pointers: ['time'] },
    { pointers: ['/isBuyer'] },
    { pointers: ['/constructor'] },
  ])('rejects inconsistent source-number pointers %j', ({ pointers }) => {
    const result = fixture();
    result.records[0].jsonNumberPaths = pointers;
    rejected(result);
  });

  it.each(['null', '[]', '{', '{"constructor":"bad"}', '{"price":1}', '{"id":"a","id":"b"}'])(
    'rejects non-reader raw JSON %s',
    (rawJson) => {
      const result = fixture();
      result.records[0].rawJson = rawJson;
      rejected(result);
    },
  );

  it('rejects nested fields, numeric values without exact source encoding and noncanonical raw JSON', () => {
    rejected(rawOnly(fixture(), { price: { value: '30000' } }));
    rejected(rawOnly(fixture(), { price: 30000 }));
    const result = fixture();
    result.records[0].rawJson = ` ${result.records[0].rawJson}`;
    rejected(result);
  });

  it.each([
    { exchangeSlug: 'binance' },
    { schemaVersion: 2 },
    { taxImport: true },
    { economicValidation: 'verified' },
    { ownerId: 'anonymous' },
    { adapterId: 'direct:pionex' },
    { credentialFingerprint: 'secret' },
    { recordsReceived: 2 },
    { recordsOutsideRange: 1 },
  ])('rejects incompatible reader evidence %j', (patch) => rejected({ ...fixture(), ...patch }));

  it('rejects mismatching scope, range, row metadata and a non-null Pionex projected cost', () => {
    const scope = fixture();
    scope.scope.symbol = 'ETH/USDT';
    rejected(scope);
    const range = fixture();
    range.requestedRange.endTime++;
    rejected(range);
    const position = fixture();
    position.records[0].row = 1;
    rejected(position);
    const order = additionalRow(fixture());
    order.records.reverse();
    rejected(order);
    const date = fixture();
    date.records[0].timestamp = NOW;
    rejected(date);
    const fees = fixture();
    fees.records[0].fees.push({ cost: '0', currency: 'BTC' });
    rejected(fees);
    const pionex = fixture('pionex');
    pionex.records[0].cost = '3000';
    rejected(pionex);
  });

  it('rejects an invalid final row atomically and leaves all 100 source rows unchanged', () => {
    const result = fixture();
    result.records = Array.from({ length: 100 }, (_, row) => ({
      ...structuredClone(result.records[0]),
      row,
    }));
    result.recordsReceived = 100;
    for (let row = 0; row < 100; row++) changeSource(result, { id: `fill-${row}` }, row);
    expect(reviewDirectSpotHistory(result).transactions).toHaveLength(100);
    changeSource(result, { commission: '-0.01' }, 99);
    const before = structuredClone(result);
    rejected(result);
    expect(result).toEqual(before);
    result.records.push({ ...result.records[0], row: 100 });
    result.recordsReceived = 101;
    rejected(result);
  });

  it('redacts exception messages, refuses oversize/cyclic objects and never copies raw source into the ledger', () => {
    const result = rawOnly(fixture(), { id: 'sensitive-source-value' });
    try {
      reviewDirectSpotHistory(result);
      expect.fail('must reject');
    } catch (error) {
      expect(error).toBeInstanceOf(DirectSpotLedgerError);
      expect(String(error)).not.toContain('sensitive-source-value');
      expect((error as Error).cause).toBeUndefined();
    }
    rejected({ ...fixture(), extra: 'x'.repeat(2 * 1024 * 1024) });
    const cycle: Record<string, unknown> = {};
    cycle.cycle = cycle;
    rejected(cycle);
    expect(JSON.stringify(review())).not.toMatch(/rawJson|jsonNumberPaths|private|secret/);
  });
});

describe('native reader to ledger integration without network', () => {
  it.each(DIRECT_SPOT_HISTORY_PROVIDERS)(
    'round-trips the actual %s reader using only synthetic fetch responses',
    async (provider) => {
      const synthetic = fixture(provider);
      const raw: Record<string, unknown> = JSON.parse(synthetic.records[0].rawJson);
      for (const path of synthetic.records[0].jsonNumberPaths)
        raw[path.slice(1)] = Number(raw[path.slice(1)]);
      const market = {
        symbol: raw.symbol,
        baseAsset: 'BTC',
        quoteAsset: 'USDT',
        baseCurrency: 'BTC',
        quoteCurrency: 'USDT',
        type: 'SPOT',
      };
      const metadata =
        provider === 'binance-tr'
          ? { code: 0, data: { list: [market] } }
          : provider === 'pionex'
            ? { result: true, data: { symbols: [market] } }
            : { symbols: [market] };
      const history =
        provider === 'binance-tr'
          ? { code: 0, data: { list: [raw] } }
          : provider === 'pionex'
            ? { result: true, data: { fills: [raw] } }
            : [raw];
      const response = (data: unknown) =>
        new Response(JSON.stringify(data), {
          headers: { 'content-type': 'application/json' },
        });
      const fetch = vi
        .fn<typeof globalThis.fetch>()
        .mockResolvedValueOnce(response(metadata))
        .mockResolvedValueOnce(response(history));
      const result = await readDirectSpotHistoryRaw(
        {
          ...synthetic.scope,
          ownerId: OWNER,
          readOnlyConfirmation: true,
          credentials: {
            apiKey: 'synthetic-api-key',
            secret: 'synthetic-api-secret',
          },
        },
        { fetch, now: () => NOW },
      );
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(result.records).toEqual(synthetic.records);
      expect(reviewDirectSpotHistory(result).transactions[0]).toMatchObject({
        total: 3000,
        fee: 0.01,
        source: {
          kind: 'api',
          tradeId: 'fill-1',
          accountId: `credential:${result.credentialFingerprint}`,
        },
      });
    },
  );
});
