import { describe, expect, it } from 'vitest';
import { syntheticKucoinLedgerHistory } from '@/lib/testing/kucoin-spot-ledger-fixtures';
import { dedupeParsedTransactions } from '@/lib/engine/dedupe';
import { kucoinHistoryRawSchema, kucoinHistorySourceId } from './kucoin-history';
import { kucoinSpotLedgerResultSchema, reviewKucoinSpotHistory, toKucoinSpotLedgerResult, type KucoinSpotLedgerResult } from './kucoin-spot-ledger';
import { DirectSpotLedgerError } from './spot-ledger-values';

type Raw = Record<string, unknown>;
const ownerId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const fixture = (scope: { symbol?: string; startDate?: string; endDate?: string } = {}) =>
  toKucoinSpotLedgerResult(syntheticKucoinLedgerHistory(ownerId, scope));
const fields = Object.keys(kucoinHistoryRawSchema.shape);
// Independently rebuild the selected projection after changing the native row.
// This distinguishes malformed native data from a projection-only alteration.
function native(result: KucoinSpotLedgerResult, change: (raw: Raw) => void, index = 0) {
  const record = result.records[index], raw = JSON.parse(record.rawJson) as Raw;
  change(raw);
  result.records[index] = { ...record, id: raw.tradeId, rawJson: JSON.stringify(raw),
    sourceId: kucoinHistorySourceId(result.accountId, String(raw.symbol), String(raw.tradeId)),
    raw: Object.fromEntries(fields.filter(key => Object.hasOwn(raw, key)).map(key => [key, raw[key]])),
  } as KucoinSpotLedgerResult['records'][number];
}
function market(result: KucoinSpotLedgerResult, change: (raw: Raw) => void) {
  const row = result.marketEvidence!, raw = JSON.parse(row.rawJson) as Raw;
  change(raw);
  result.marketEvidence = { ...row, symbol: raw.symbol, baseCurrency: raw.baseCurrency,
    quoteCurrency: raw.quoteCurrency, rawJson: JSON.stringify(raw) } as NonNullable<KucoinSpotLedgerResult['marketEvidence']>;
}
const failReview = (input: unknown) => expect(() => reviewKucoinSpotHistory(input)).toThrow(DirectSpotLedgerError);

describe('KuCoin Classic native zero-fee economics', () => {
  it('retains full source evidence and separates detail ID from symbol-scoped trade ID', () => {
    const raw = syntheticKucoinLedgerHistory(ownerId), before = structuredClone(raw);
    const result = toKucoinSpotLedgerResult(raw), reviewed = reviewKucoinSpotHistory(result);
    expect(raw).toEqual(before);
    expect(result).toEqual({ ...before, exchangeSlug: 'kucoin', records: before.records.map(row => ({ ...row, id: row.raw.tradeId })) });
    expect(result.records[0].id).not.toBe(result.records[0].raw.id);
    expect(reviewed).toMatchObject({ exchange: 'KuCoin', derivedGross: false, transactions: [{
      id: expect.stringMatching(/^[a-f0-9]{64}$/), date: new Date('2026-09-27T03:00:00Z'), type: 'BUY', coin: 'BTC',
      amount: 0.1, pricePerUnit: 30000, total: 3000, fee: 0, feeCurrency: 'USDT', quoteCurrency: 'USDT', exchange: 'KuCoin',
      source: { kind: 'api', accountId: `kucoin-classic:${raw.accountId}`, market: 'BTC-USDT',
        tradeId: raw.records[0].raw.tradeId, orderId: 'synthetic-order-1' },
    }] });
    expect(result.coverageBasis).toBe('unverified');
    expect(result).not.toHaveProperty('adapterVersion');
    expect(result).not.toHaveProperty('apiKey');
    expect(reviewed.transactions[0]).not.toHaveProperty('isSwap');
  });
  it.each(['buy', 'sell'])('supports %s fills for limit and market orders, maker and taker', side => {
    for (const type of ['limit', 'market']) for (const liquidity of ['maker', 'taker']) {
      const result = fixture(); native(result, raw => { raw.side = side; raw.type = type; raw.liquidity = liquidity; raw.forceTaker = liquidity === 'taker'; });
      expect(reviewKucoinSpotHistory(result).transactions[0].type).toBe(side === 'buy' ? 'BUY' : 'SELL');
    }
  });
  it.each(['BTC', 'USDT', 'KCS'])('preserves zero calculation fee denomination %s without claiming an actual debit', feeCurrency => {
    const result = fixture(); native(result, raw => { raw.feeCurrency = feeCurrency; });
    const before = structuredClone(result);
    expect(reviewKucoinSpotHistory(result).transactions[0]).toMatchObject({ fee: 0, feeCurrency: 'USDT', amount: 0.1, total: 3000 });
    expect(result.records[0].raw.feeCurrency).toBe(feeCurrency); expect(result).toEqual(before);
  });
  it.each(['0', '0.00000000', '+0.0', '000'])('accepts explicit mathematical zero %s for fee and tax fields', value => {
    const result = fixture(); native(result, raw => { for (const key of ['fee', 'feeRate', 'tax', 'taxRate']) raw[key] = value; });
    expect(reviewKucoinSpotHistory(result).transactions[0].fee).toBe(0);
  });
  it('uses explicit public assets after rename while preserving immutable symbol identity', () => {
    const result = fixture({ symbol: 'BCHSV-USDT' });
    market(result, raw => { raw.name = 'BSV-USDT'; raw.baseCurrency = 'BSV'; });
    expect(reviewKucoinSpotHistory(result).transactions[0]).toMatchObject({ coin: 'BSV', quoteCurrency: 'USDT', source: { market: 'BCHSV-USDT' } });
    const first = reviewKucoinSpotHistory(result).transactions[0].id;
    market(result, raw => { raw.name = 'ANOTHER-DISPLAY-NAME'; });
    expect(reviewKucoinSpotHistory(result).transactions[0].id).toBe(first);
  });
  it('accepts reported gross within both exact-decimal application tolerances', () => {
    const result = fixture(); native(result, raw => { raw.price = '3.000000001'; raw.size = '1'; raw.funds = '3.00000000'; });
    expect(reviewKucoinSpotHistory(result).transactions[0]).toMatchObject({ total: 3, pricePerUnit: 3.000000001 });
  });
  it('preserves 64-digit numeric detail and trade IDs without Number conversion or truncation', () => {
    const result = fixture(), tradeId = '9'.repeat(64), detailId = '8'.repeat(64);
    native(result, raw => { raw.tradeId = tradeId; raw.id = detailId; });
    const tx = reviewKucoinSpotHistory(result).transactions[0];
    expect(tx.source?.tradeId).toBe(tradeId); expect(tx.id).toMatch(/^[a-f0-9]{64}$/);
    expect(result.records[0].raw.id).toBe(detailId);
    expect(reviewKucoinSpotHistory(structuredClone(result)).transactions[0].id).toBe(tx.id);
  });
  it('also retains native string identifiers and timestamps with an empty numeric marker set', () => {
    const result = fixture(); result.records[0].jsonNumberFields = []; result.records[0].jsonNumberPaths = [];
    expect(reviewKucoinSpotHistory(result).transactions).toHaveLength(1);
  });
  it('deduplicates overlapping reads for the same stable verified UID', () => {
    const one = fixture(), two = fixture(); two.requestedAt = two.fetchedAt = '2026-09-28T03:00:00.000Z';
    const a = reviewKucoinSpotHistory(one).transactions, b = reviewKucoinSpotHistory(two).transactions;
    expect(a[0].source?.accountId).toBe(b[0].source?.accountId);
    expect(dedupeParsedTransactions([...a, ...b])).toMatchObject({ unique: a, duplicates: 1, identityConflicts: 0 });
  });
  it('keeps identical trade IDs separate for different UID hashes and native markets', () => {
    const one = fixture(), two = fixture(), three = fixture({ symbol: 'ETH-BTC' });
    two.accountId = 'b'.repeat(64); native(two, () => undefined);
    native(three, raw => { raw.price = '0.04'; raw.size = '2'; raw.funds = '0.08'; });
    const a = reviewKucoinSpotHistory(one).transactions, b = reviewKucoinSpotHistory(two).transactions, c = reviewKucoinSpotHistory(three).transactions;
    expect(new Set([a[0].id, b[0].id, c[0].id]).size).toBe(3);
    expect(c[0]).toMatchObject({ coin: 'ETH', quoteCurrency: 'BTC', isSwap: true, total: 0.08, source: { market: 'ETH-BTC' } });
    expect(dedupeParsedTransactions([...a, ...b, ...c])).toMatchObject({ duplicates: 0, identityConflicts: 0 });
  });
  it('reports economic or order identity conflicts across separately reviewed reads', () => {
    const one = fixture(), two = fixture(), three = fixture();
    native(two, raw => { raw.price = '31000'; raw.funds = '3100'; });
    native(three, raw => { raw.orderId = 'different-order'; });
    const a = reviewKucoinSpotHistory(one).transactions;
    for (const result of [two, three]) expect(dedupeParsedTransactions([...a, ...reviewKucoinSpotHistory(result).transactions]))
      .toMatchObject({ duplicates: 0, identityConflicts: 1 });
  });
  it('sorts execution timestamps and preserves two fills from one order', () => {
    const result = fixture(); result.records.push(structuredClone(result.records[0]));
    native(result, raw => { raw.id = '22'; raw.tradeId = '23'; raw.createdAt = String(result.requestedRange.startTime); }, 1);
    const txs = reviewKucoinSpotHistory(result).transactions;
    expect(txs).toHaveLength(2); expect(txs[0].source?.tradeId).toBe('23');
  });
  it('can review an observed empty page without claiming complete history', () => {
    const result = fixture(); result.records = []; result.pagesRead = 1;
    expect(reviewKucoinSpotHistory(result)).toEqual({ exchange: 'KuCoin', derivedGross: false, transactions: [] });
    expect(result.coverageBasis).toBe('unverified');
  });
});

describe('native fees, taxes and financial boundaries', () => {
  it.each(['fee', 'feeRate', 'tax', 'taxRate'])('requires explicit zero %s and preserves rejected evidence', key => {
    for (const value of ['0.00000001', '-0.00000001', '-0', '-0.000', '1', '0e0', '', ' ', null, undefined, 0, false]) {
      const result = fixture(); native(result, raw => { if (value === undefined) delete raw[key]; else raw[key] = value; });
      const before = structuredClone(result); failReview(result); expect(result).toEqual(before);
    }
  });
  it.each(['price', 'size', 'funds'])('rejects lossy, nonpositive or invalid %s', key => {
    for (const value of ['0.10000000000000000001', '1000000000000001', '1e9999', '1e-9999', '-1', '0', 'NaN', 'Infinity', '', ' ', '0x10', '1,000', true, null, 1]) {
      const result = fixture(); native(result, raw => { raw[key] = value; }); failReview(result);
    }
  });
  it.each(['2997', '3003', '3000.0001', '0.1'])('rejects inconsistent or netted funds %s instead of replacing reported gross', funds => {
    const result = fixture(); native(result, raw => { raw.funds = funds; }); failReview(result);
  });
  it.each(['discount', 'deduction', 'borrowAmount', 'isMargin', 'funding', 'execType', 'settlementAmount', 'feeDiscount', 'extraFee'])('refuses unknown native financial or product field %s', key => {
    const result = fixture(); native(result, raw => { raw[key] = '0'; }); failReview(result);
  });
  it.each(fields)('requires native %s, independently of its selected projection', key => {
    const result = fixture(); native(result, raw => { delete raw[key]; }); failReview(result);
  });
  it.each([
    ['side', 'BUY'], ['side', 'bid'], ['type', 'liquidation'], ['liquidity', 'unknown'], ['forceTaker', 'false'],
    ['symbol', 'btc-usdt'], ['tradeType', 'MARGIN_TRADE'], ['stop', 'loss'], ['feeCurrency', 'kcs'], ['feeCurrency', ''],
    ['id', '0'], ['id', '01'], ['id', '1e18'], ['id', '1'.repeat(65)], ['id', null], ['tradeId', '1.0'],
    ['orderId', 'with/slash'], ['counterOrderId', ''], ['createdAt', '1.790e12'], ['createdAt', '1790478000'],
    ['createdAt', '9007199254740993'], ['createdAt', '1790478000000.0'], ['createdAt', 1790478000000],
  ])('rejects native %s=%j even with a matching projection', (key, value) => {
    const result = fixture(); native(result, raw => { raw[key] = value; }); failReview(result);
  });
  it.each(['startTime', 'endTime'] as const)('rejects fills just outside requested %s', edge => {
    const result = fixture(); native(result, raw => { raw.createdAt = String(result.requestedRange[edge] + (edge === 'startTime' ? -1 : 1)); }); failReview(result);
  });
});

describe('exact projection and public market evidence', () => {
  it('replays the full public BTC-USDT response including inactive call-auction nulls', () => {
    // https://api.kucoin.com/api/v2/symbols/BTC-USDT, 2026-09-28T12:40:53Z
    // SHA256 5c25cd1f1b5a3b866a90d039c17e6c2ef97c9edf2663c8f8bdda85ae504f6545
    // Public market data only; the associated fill remains synthetic.
    const publicBody = '{"code":"200000","data":{"symbol":"BTC-USDT","name":"BTC-USDT","baseCurrency":"BTC","quoteCurrency":"USDT","feeCurrency":"USDT","market":"USDS","baseMinSize":"0.00001","quoteMinSize":"0.1","baseMaxSize":"10000000000","quoteMaxSize":"99999999","baseIncrement":"0.00000001","quoteIncrement":"0.000001","priceIncrement":"0.1","priceLimitRate":"0.01","minFunds":"0.1","isMarginEnabled":true,"enableTrading":true,"feeCategory":1,"makerFeeCoefficient":"1.00","takerFeeCoefficient":"1.00","st":false,"callauctionIsEnabled":false,"callauctionPriceFloor":null,"callauctionPriceCeiling":null,"callauctionFirstStageStartTime":null,"callauctionSecondStageStartTime":null,"callauctionThirdStageStartTime":null,"tradingStartTime":null}}';
    const { data } = JSON.parse(publicBody) as { data: Raw };
    const result = fixture(); result.marketEvidence!.rawJson = JSON.stringify({ ...data, feeCategory: String(data.feeCategory) });
    result.marketEvidence!.jsonNumberPaths = ['/feeCategory'];
    expect(result.marketEvidence!.rawJson).toBe(syntheticKucoinLedgerHistory(ownerId).marketEvidence!.rawJson);
    expect(reviewKucoinSpotHistory(result).transactions[0]).toMatchObject({ coin: 'BTC', quoteCurrency: 'USDT', fee: 0 });
  });
  it.each(fields)('detects selected-only or native-only %s tampering', key => {
    for (const target of ['selected', 'native']) {
      const result = fixture();
      if (target === 'selected') (result.records[0].raw as unknown as Raw)[key] = key === 'forceTaker' ? true : 'ALTERED';
      else { const raw = JSON.parse(result.records[0].rawJson) as Raw; raw[key] = key === 'forceTaker' ? true : 'ALTERED'; result.records[0].rawJson = JSON.stringify(raw); }
      failReview(result);
    }
  });
  it.each(['symbol', 'baseCurrency', 'quoteCurrency'] as const)('detects selected-only market %s tampering', key => {
    const result = fixture(); result.marketEvidence![key] = 'OTHER'; failReview(result);
  });
  it('does not infer a base asset from either native symbol or display name', () => {
    const result = fixture(); market(result, raw => { delete raw.baseCurrency; raw.name = 'BTC-USDT'; }); failReview(result);
  });
  it('requires the native public symbol to match the exact request', () => {
    const result = fixture(); market(result, raw => { raw.symbol = 'ETH-USDT'; }); failReview(result);
  });
  it.each([
    ['baseCurrency', 'btc'], ['baseCurrency', 'A'.repeat(17)], ['baseCurrency', ''], ['quoteCurrency', 'BTC'],
    ['quoteCurrency', 'usd-t'], ['symbol', null], ['enableTrading', 'true'], ['isMarginEnabled', 'false'],
    ['feeCategory', '1.1'], ['feeCategory', '9007199254740993'], ['makerFeeCoefficient', 1], ['tradingStartTime', '-1'],
    ['category', 'FUTURES'], ['contractType', 'perpetual'], ['settlementCurrency', 'BTC'], ['marginMode', 'cross'],
  ])('rejects contradictory or malformed market %s=%j', (key, value) => {
    const result = fixture(); market(result, raw => { raw[key] = value; }); failReview(result);
  });
  it('does not turn current trading limits, margin capability or fee coefficients into historical fees', () => {
    const result = fixture(); market(result, raw => { raw.enableTrading = false; raw.isMarginEnabled = true; raw.st = true;
      raw.callauctionIsEnabled = true; raw.baseMinSize = '100'; raw.makerFeeCoefficient = '7'; raw.takerFeeCoefficient = '0';
      raw.tradingStartTime = '1740474000000'; raw.newOperationalNote = { note: 'Maintenance' }; });
    result.marketEvidence!.jsonNumberPaths.push('/tradingStartTime');
    expect(reviewKucoinSpotHistory(result).transactions[0]).toMatchObject({ amount: 0.1, fee: 0 });
  });
  it('keeps unavailable public evidence raw-only', () => {
    const result = fixture(); result.marketEvidenceStatus = 'unavailable'; result.marketEvidence = null;
    expect(kucoinSpotLedgerResultSchema.safeParse(result).success).toBe(true); failReview(result);
  });
  it('rejects internally contradictory market availability', () => {
    for (const preserveMarket of [true, false]) {
      const result = fixture(); if (preserveMarket) result.marketEvidenceStatus = 'unavailable'; else result.marketEvidence = null;
      failReview(result);
    }
  });
});

describe('canonical source, number provenance and envelope limits', () => {
  it.each([
    [], ['/id'], ['/id', '/tradeId', '/createdAt', '/price'], ['/id', '/tradeId', '/createdAt', '/createdAt'],
    ['/id', '/tradeId', '/fee'], ['/id', '/tradeId', '/missing'], ['/id', '/tradeId', '/forceTaker'],
    ['/id', '/tradeId', '/__proto__'], ['/id', '/tradeId', 'createdAt'],
  ].map(paths => ({ paths })))('rejects inconsistent fill numeric pointers $paths', ({ paths }) => {
    const result = fixture(); result.records[0].jsonNumberPaths = paths; failReview(result);
  });
  it('accepts reordered numeric markers without changing their meaning', () => {
    const result = fixture(); result.records[0].jsonNumberPaths.reverse(); result.records[0].jsonNumberFields.reverse();
    expect(reviewKucoinSpotHistory(result).transactions).toHaveLength(1);
  });
  it.each([
    [], ['id'], ['id', 'tradeId', 'createdAt', 'price'], ['id', 'tradeId', 'tradeId'],
  ].map(markers => ({ markers })))('rejects mismatched legacy number markers $markers', ({ markers }) => {
    const result = fixture(); (result.records[0] as unknown as Raw).jsonNumberFields = markers; failReview(result);
  });
  it.each([
    ['/feeCategory', '/feeCategory'], ['/feeCategory', '/baseMinSize'], ['/feeCategory', '/enableTrading'],
    ['/feeCategory', '/missing'], ['/feeCategory', '/__proto__'],
  ].map(paths => ({ paths })))('rejects invalid market numeric pointers $paths', ({ paths }) => {
    const result = fixture(); result.marketEvidence!.jsonNumberPaths = paths; failReview(result);
  });
  it.each(['fill', 'market'])('rejects ambiguous or malicious canonical %s source', target => {
    for (const change of [
      (raw: string) => ` ${raw}`,
      (raw: string) => raw.slice(0, -1) + ',"id":"1","id":"2"}',
      (raw: string) => raw.slice(0, -1) + ',"__proto__":{"polluted":true}}',
      (raw: string) => raw.slice(0, -1) + ',"constructor":"x"}',
      (raw: string) => raw.slice(0, -1) + ',"newValue":1}',
      () => '[]', () => 'null', () => '{invalid}',
    ]) {
      const result = fixture(), row = target === 'fill' ? result.records[0] : result.marketEvidence!;
      row.rawJson = change(row.rawJson); failReview(result);
    }
  });
  it('rejects source trees beyond depth, node, text and byte bounds', () => {
    for (const extra of [Array.from({ length: 4100 }, () => null), 'x'.repeat(257), 'x'.repeat(65_537),
      Array.from({ length: 14 }).reduce<unknown>(child => ({ nest: child }), null)]) {
      const result = fixture(); market(result, raw => { raw.newOperationalNote = extra; }); failReview(result);
    }
  });
  it.each(['id', 'sourceId'] as const)('rejects altered common row %s', key => {
    const result = fixture(); result.records[0][key] = '1'; failReview(result);
  });
  it('rejects duplicate detail IDs or trade IDs, including byte-identical rows', () => {
    for (const changed of ['neither', 'id', 'tradeId']) {
      const result = fixture(); result.records.push(structuredClone(result.records[0]));
      native(result, raw => { if (changed !== 'neither') raw[changed] = '2'; }, 1); failReview(result);
    }
  });
  it.each([
    ['schemaVersion', 1], ['sourceVersion', undefined], ['sourceVersion', 'other'], ['numberEncoding', 'number'],
    ['accountMode', 'UNIFIED'], ['accountRole', 'sub'], ['coverageBasis', 'complete'], ['status', 'partial'],
    ['connectorValidation', 'live-validated'], ['ownerId', 'not-uuid'], ['accountId', 'c'.repeat(63)], ['exchangeSlug', 'other'],
    ['pagesRead', 1], ['pagesRead', 17], ['requestedAt', '2026-09-27T14:59:59.000Z'],
    ['requestedAt', '2026-10-10T00:00:00.000Z'], ['fetchedAt', '2026-09-27T15:02:31.001Z'],
    ['fetchedAt', '2026-09-27T15:01:59.000Z'], ['extraField', true],
  ])('rejects altered envelope %s=%j', (key, value) => {
    const result = fixture(); (result as unknown as Raw)[key] = value; failReview(result);
  });
  it('rejects reversed ranges, mismatched requested milliseconds and overlong ranges', () => {
    const one = fixture(); one.scope.endDate = '2026-09-26'; failReview(one);
    const two = fixture(); two.requestedRange.startTime++; failReview(two);
    expect(() => fixture({ startDate: '2026-09-20', endDate: '2026-09-27' })).toThrow(DirectSpotLedgerError);
  });
  it('rejects overlarge row counts and impossible empty-page pagination', () => {
    const one = fixture(); one.records = Array.from({ length: 501 }, () => structuredClone(one.records[0])); one.pagesRead = 7; failReview(one);
    const two = fixture(); two.records = []; two.pagesRead = 2; failReview(two);
  });
  it.each(['slug', 'rowId', 'unknown'])('does not silently overwrite or strip an existing %s source field', kind => {
    const result = syntheticKucoinLedgerHistory(ownerId);
    if (kind === 'slug') (result as unknown as Raw).exchangeSlug = 'elsewhere';
    if (kind === 'rowId') (result.records[0] as unknown as Raw).id = '99';
    if (kind === 'unknown') (result as unknown as Raw).newSourceField = true;
    expect(() => toKucoinSpotLedgerResult(result)).toThrow(DirectSpotLedgerError);
  });
  it.each([null, undefined, [], {}, 1, 'raw'])('fails safely for non-envelopes %j', input => failReview(input));
});
