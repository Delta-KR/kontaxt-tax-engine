import { describe, expect, it } from 'vitest';
import Papa from 'papaparse';
import { syntheticHtxSpotHistory } from '@/lib/testing/htx-spot-ledger-fixtures';
import { reviewCcxtSpotHistory } from './ccxt-spot-ledger';
import { HTX_RECORD_ID, htxMarketProof, htxRecordTimestamp, parseHtxSpotFill } from './htx-spot-ledger';
import { spotLedgerSource, type SpotLedgerSource } from './spot-ledger-records';
import { DirectSpotLedgerError } from './spot-ledger-values';
import { spotHistoryCsv, spotHistoryJson, spotHistoryResultSchema } from './spot-history';

const OWNER = '00000000-0000-4000-8000-000000000001';
const fixture = () => syntheticHtxSpotHistory(OWNER);
type Result = ReturnType<typeof fixture>;
function rawPatch(patch: Record<string, unknown>, result = fixture()): Result {
  result.records[0].rawJson = JSON.stringify({ ...JSON.parse(result.records[0].rawJson!), ...patch }); return result;
}
function marketPatch(patch: Record<string, unknown>, result = fixture()): Result {
  result.htxEvidence!.market.rawJson = JSON.stringify({ ...JSON.parse(result.htxEvidence!.market.rawJson), ...patch }); return result;
}
const reject = (result: unknown) => expect(() => reviewCcxtSpotHistory(result)).toThrow(DirectSpotLedgerError);
const parse = (result: Result) => parseHtxSpotFill(spotLedgerSource(result.records[0], false, true), htxMarketProof(result));
function recordId(result: Result, id: string) {
  rawPatch({ id }, result); result.records[0].id = id; result.htxEvidence!.pageRecordIds[0] = id;
  result.htxEvidence!.pagination.nextFrom = id;
  return result;
}

describe('HTX native record identity and time', () => {
  it.each(['0', '1', '9007199254740993', '9'.repeat(256)])('keeps exact record ID %s', id => {
    expect(HTX_RECORD_ID.test(id)).toBe(true);
    const result = recordId(fixture(), id), tx = reviewCcxtSpotHistory(result).transactions[0];
    expect(tx.id).toMatch(/^[a-f0-9]{64}$/); expect(tx.source?.tradeId).toBe(id);
    expect(JSON.parse(result.records[0].rawJson!)['trade-id']).toBe('1085');
  });
  it.each(['', '-1', '+1', '01', '1.0', '1e3', ' 1', '1 ', '9'.repeat(257)])('rejects noncanonical ID %j', id => {
    expect(HTX_RECORD_ID.test(id)).toBe(false); reject(recordId(fixture(), id));
  });
  it('accepts absent optional trade-id and match-id without inventing them', () => {
    const result = rawPatch({ 'trade-id': undefined, 'match-id': undefined });
    result.records[0].jsonNumberPaths = ['/id', '/order-id', '/created-at'];
    expect(reviewCcxtSpotHistory(result).transactions[0].source?.tradeId).toBe(result.records[0].id);
    expect(JSON.parse(result.records[0].rawJson!)).not.toHaveProperty('trade-id');
  });
  it.each(['trade-id', 'match-id', 'order-id'])('validates %s when present', key => {
    for (const value of [null, '', '-2', '1e3', '01', 'true', '9'.repeat(257)]) reject(rawPatch({ [key]: value }));
  });
  it('preserves 256-digit order and optional trade IDs', () => {
    const result = rawPatch({ 'order-id': '8'.repeat(256), 'trade-id': '7'.repeat(256) });
    result.records[0].orderId = '8'.repeat(256);
    expect(reviewCcxtSpotHistory(result).transactions[0].source?.orderId).toBe('8'.repeat(256));
  });
  it('does not merge distinct record IDs sharing optional trade-id or match-id', () => {
    const result = fixture(), second = structuredClone(result.records[0]);
    second.row = 1; second.id = '2'; second.rawJson = JSON.stringify({ ...JSON.parse(second.rawJson!), id: '2' });
    result.records.push(second); result.recordsReceived = 2;
    result.htxEvidence!.pageRecordIds.push('2'); result.htxEvidence!.pagination.nextFrom = '2';
    const ids = reviewCcxtSpotHistory(result).transactions.map(tx => tx.id);
    expect(ids).toHaveLength(2); expect(new Set(ids).size).toBe(2);
  });
  it('keeps nonsequential native page order and last-record continuation', () => {
    const result = fixture(); result.records = ['100', '2', '70'].map((id, row) => ({ ...structuredClone(result.records[0]), row, id,
      rawJson: JSON.stringify({ ...JSON.parse(result.records[0].rawJson!), id }) }));
    result.recordsReceived = 3; result.htxEvidence!.pageRecordIds = ['100', '2', '70']; result.htxEvidence!.pagination.nextFrom = '70';
    expect(reviewCcxtSpotHistory(result).transactions).toHaveLength(3);
  });
  it('binds stable IDs to credential and market while preserving record source ID', () => {
    const original = reviewCcxtSpotHistory(fixture()).transactions[0];
    const changedCredential = fixture(); changedCredential.credentialFingerprint = 'b'.repeat(64);
    const credentialTx = reviewCcxtSpotHistory(changedCredential).transactions[0];
    const otherMarket = reviewCcxtSpotHistory(syntheticHtxSpotHistory(OWNER, { symbol: 'ETH/USDT' })).transactions[0];
    expect(new Set([original.id, credentialTx.id, otherMarket.id]).size).toBe(3);
    expect(original.source?.tradeId).toBe(credentialTx.source?.tradeId);
  });
  it('uses the reported integer millisecond record creation time unchanged', () => {
    const timestamp = Date.parse('2026-09-27T14:59:59.999Z');
    expect(htxRecordTimestamp({ 'created-at': String(timestamp) })).toBe(timestamp);
    const result = rawPatch({ 'created-at': String(timestamp) }); result.records[0].timestamp = timestamp;
    expect(reviewCcxtSpotHistory(result).transactions[0].date.getTime()).toBe(timestamp);
  });
  it.each([undefined, null, '', true, '0', '-1', '01790517599999', '1790517599999.1', '1790517599999.0',
    '1.790517599999e12', '9007199254740991', '8640000000000001', '9'.repeat(256)])('rejects invalid created-at %j', value => {
    expect(() => htxRecordTimestamp({ 'created-at': value } as SpotLedgerSource)).toThrow(DirectSpotLedgerError);
  });
});

describe('HTX execution economics', () => {
  it.each(['buy', 'sell'] as const)('derives %s gross and preserves ordinary received-asset fee', side => {
    const result = syntheticHtxSpotHistory(OWNER, { side }), before = structuredClone(result);
    expect(reviewCcxtSpotHistory(result)).toMatchObject({ exchange: 'HTX', derivedGross: true, transactions: [{ coin: 'BTC',
      type: side.toUpperCase(), amount: 0.1, pricePerUnit: 30000, total: 3000, fee: side === 'buy' ? 0.0002 : 1.5,
      feeCurrency: side === 'buy' ? 'BTC' : 'USDT', quoteCurrency: 'USDT', source: { market: 'BTC/USDT', tradeId: result.records[0].id } }] });
    expect(parse(result).cost).toBeNull(); expect(result).toEqual(before);
  });
  it.each(['market', 'limit', 'ioc', 'limit-maker', 'stop-limit', 'limit-fok', 'stop-limit-fok'])('accepts fixed order type %s in both directions', suffix => {
    for (const side of ['buy', 'sell'] as const) {
      const result = rawPatch({ type: `${side}-${suffix}`, role: 'maker' }, syntheticHtxSpotHistory(OWNER, { side }));
      expect(reviewCcxtSpotHistory(result).transactions[0].type).toBe(side.toUpperCase());
    }
  });
  it.each(['buy', 'sell', 'BUY-LIMIT', 'buy-stop-market', 'buy-unknown', 'buy-limit '])('rejects ambiguous order type %s', type => reject(rawPatch({ type })));
  it.each(['spot-api', 'margin-api', 'super-margin-api', 'grid', 'future-source'])('does not infer funding from source metadata %s', source => {
    expect(reviewCcxtSpotHistory(rawPatch({ source })).transactions).toHaveLength(1);
  });
  it('supports a crypto quote without guessing its economic direction', () => {
    const result = syntheticHtxSpotHistory(OWNER, { symbol: 'ETH/BTC', side: 'sell' });
    expect(reviewCcxtSpotHistory(result).transactions[0]).toMatchObject({ coin: 'ETH', quoteCurrency: 'BTC', feeCurrency: 'BTC', isSwap: true });
  });
  it('multiplies decimals exactly rather than leaking binary product rounding', () => {
    const result = rawPatch({ price: '0.1', 'filled-amount': '0.2' });
    Object.assign(result.records[0], { price: '0.1', amount: '0.2', cost: '0.02' });
    expect(reviewCcxtSpotHistory(result).transactions[0].total).toBe(0.02);
    result.records[0].cost = String(0.1 * 0.2); reject(result);
  });
  it.each(['price', 'filled-amount'])('rejects invalid or unrepresentable %s without rounding', key => {
    for (const value of [null, '', '-1', '0', '1e-8', '0.100000000000000001', '1'.repeat(257), '1000000000000001']) reject(rawPatch({ [key]: value }));
  });
  it('rejects an unrepresentable exact product even if both factors are representable', () => {
    const result = rawPatch({ price: '0.123456789', 'filled-amount': '0.987654321' });
    Object.assign(result.records[0], { price: '0.123456789', amount: '0.987654321', cost: '0.12193263111263527' }); reject(result);
  });
  it.each([null, '', '0', '0.00000000'])('uses completed HT deduction with ordinary leg %j', ordinary => {
    const result = rawPatch({ 'filled-fees': ordinary, 'fee-currency': '' }, syntheticHtxSpotHistory(OWNER, { feeMode: 'ht' }));
    expect(reviewCcxtSpotHistory(result).transactions[0]).toMatchObject({ fee: 0.01, feeCurrency: 'HT', total: 3000 });
    expect(JSON.parse(result.records[0].rawJson!)['filled-fees']).toBe(ordinary);
  });
  it.each([null, '', '0', '0.00000000'])('allows an explicitly inactive deduction leg %j for an ordinary fee', points => {
    expect(reviewCcxtSpotHistory(rawPatch({ 'filled-points': points })).transactions[0]).toMatchObject({ feeCurrency: 'BTC', fee: 0.0002 });
  });
  it.each(['buy', 'sell'] as const)('keeps completed HT fee separate from %s gross', side => {
    expect(reviewCcxtSpotHistory(syntheticHtxSpotHistory(OWNER, { side, feeMode: 'ht' })).transactions[0]).toMatchObject({ feeCurrency: 'HT', fee: 0.01, total: 3000 });
  });
  it.each(['btc', 'usdt', 'ht'])('keeps explicit zero fee denomination %s without inventing a rate', currency => {
    const result = rawPatch({ 'filled-fees': '0', 'fee-currency': currency });
    result.records[0].fees = [{ currency: currency.toUpperCase(), cost: '0' }];
    expect(reviewCcxtSpotHistory(result).transactions[0]).toMatchObject({ fee: 0, feeCurrency: currency.toUpperCase() });
  });
  it.each([
    { 'filled-fees': undefined }, { 'filled-fees': null }, { 'filled-fees': '' }, { 'filled-fees': '-0.01' }, { 'filled-fees': '-0' },
    { 'filled-fees': '0.100000000000000001' }, { 'filled-points': undefined },
    { 'filled-points': '-0.01' }, { 'filled-points': '0.01' }, { 'fee-currency': undefined }, { 'fee-currency': null },
    { 'fee-currency': '' }, { 'fee-currency': 'BTC' }, { 'fee-currency': 'usdt' }, { 'fee-currency': 'invalid!' },
    { 'fee-deduct-state': 'ongoing' }, { 'fee-deduct-state': 'unknown' }, { 'fee-deduct-currency': 'hbpoint' },
    { 'fee-deduct-currency': 'usdt' },
  ])('preserves unsupported ordinary fee evidence as raw-only: %j', patch => {
    const result = rawPatch(patch), before = structuredClone(result); reject(result); expect(result).toEqual(before);
  });
  it.each([
    { 'filled-fees': undefined }, { 'filled-fees': '0.1' }, { 'filled-fees': '-0.1' }, { 'filled-fees': '-0' },
    { 'fee-deduct-currency': 'hbpoint' }, { 'fee-deduct-currency': 'HT' }, { 'fee-deduct-currency': undefined },
    { 'fee-deduct-state': undefined }, { 'fee-deduct-state': null }, { 'fee-deduct-state': '' }, { 'fee-deduct-state': 'ongoing' },
    { 'filled-points': '0' }, { 'filled-points': '0.100000000000000001' },
  ])('refuses incomplete, credited, dual or lossy HT deduction: %j', patch => {
    reject(rawPatch(patch, syntheticHtxSpotHistory(OWNER, { feeMode: 'ht' })));
  });
  it.each(['rebate', 'fee', 'deal', 'filled-cash-amount', 'contract-size', 'funding-fee'])('refuses unknown financial extension %s', key => reject(rawPatch({ [key]: '1' })));
});

describe('HTX native market proof and provenance', () => {
  it('replays the complete current public BTC/USDT record including leverage metadata', () => {
    // api.huobi.pro/v1/common/symbols, unauthenticated capture 2026-09-29.
    const publicMarket = { 'base-currency': 'btc', 'quote-currency': 'usdt', 'price-precision': 2, 'amount-precision': 6,
      'symbol-partition': 'main', symbol: 'btcusdt', state: 'online', 'value-precision': 8, 'min-order-amt': 0.00001,
      'max-order-amt': 1000, 'min-order-value': 1, 'limit-order-min-order-amt': 0.00001, 'limit-order-max-order-amt': 1000,
      'limit-order-max-buy-amt': 1000, 'limit-order-max-sell-amt': 1000, 'buy-limit-must-less-than': 1.1,
      'sell-limit-must-greater-than': 0.9, 'sell-market-min-order-amt': 0.00001, 'sell-market-max-order-amt': 17,
      'buy-market-max-order-value': 1500000, 'market-sell-order-rate-must-less-than': 0.01, 'market-buy-order-rate-must-less-than': 0.01,
      'leverage-ratio': 5, 'super-margin-leverage-ratio': 3, 'funding-leverage-ratio': 3, 'api-trading': 'enabled', tags: 'activities' };
    const result = fixture();
    result.htxEvidence!.market = { rawJson: JSON.stringify(Object.fromEntries(Object.entries(publicMarket).map(([k, v]) => [k, String(v)]))),
      jsonNumberPaths: Object.entries(publicMarket).filter(([, v]) => typeof v === 'number').map(([k]) => `/${k}`) };
    expect(htxMarketProof(result)).toEqual({ id: 'btcusdt', base: 'btc', quote: 'usdt' });
    expect(reviewCcxtSpotHistory(result).transactions).toHaveLength(1);
  });
  it.each(['offline', 'suspend', 'pre-online'])('does not erase a historical fill because market state is %s', state => {
    expect(reviewCcxtSpotHistory(marketPatch({ state, 'api-trading': 'disabled', 'leverage-ratio': '20' })).transactions).toHaveLength(1);
  });
  it('accepts documented optional market metadata without changing asset identity', () => {
    const result = marketPatch({ underlying: 'btcusdt', 'mgmt-fee-rate': '0.035', 'charge-time': '23:55:00', 'rebal-time': '00:00:00',
      'rebal-threshold': '4', 'init-nav': '16.3568', 'ca-state': 'ca_1', 'max-order-value': '2500', 'min-order-amt': '1e-8' });
    expect(htxMarketProof(result)).toEqual({ id: 'btcusdt', base: 'btc', quote: 'usdt' });
  });
  it.each([
    { symbol: 'ethusdt' }, { 'base-currency': 'eth' }, { 'quote-currency': 'usdc' }, { 'base-currency': 'BTC' },
    { 'base-currency': 'btc/usdt' }, { 'quote-currency': null }, { 'price-precision': 2 }, { 'price-precision': '2.5' },
    { 'leverage-ratio': '-1' }, { 'fee-currency': 'btc' }, { 'settlement-currency': 'usdc' }, { 'contract-size': '100' },
    { tags: ['activities'] }, { state: 'online\u0000' },
  ])('refuses mismatched or unsupported public proof: %j', patch => reject(marketPatch(patch)));
  it.each(['/symbol', '/missing', '/__proto__', '/price~1precision', '/price-precision/0'])('rejects invalid market number pointer %s', pointer => {
    const result = fixture(); result.htxEvidence!.market.jsonNumberPaths.push(pointer); reject(result);
  });
  it('rejects duplicate market pointers and noncanonical JSON', () => {
    const duplicate = fixture(); duplicate.htxEvidence!.market.jsonNumberPaths.push('/price-precision'); reject(duplicate);
    const whitespace = fixture(); whitespace.htxEvidence!.market.rawJson += ' '; reject(whitespace);
    const duplicateKey = fixture(); duplicateKey.htxEvidence!.market.rawJson = duplicateKey.htxEvidence!.market.rawJson.replace('"symbol":"btcusdt"', '"symbol":"ethusdt","symbol":"btcusdt"'); reject(duplicateKey);
    const proto = fixture(); proto.htxEvidence!.market.rawJson = proto.htxEvidence!.market.rawJson.replace('{', '{"__proto__":"btc",'); reject(proto);
  });
  it.each(['method', 'path', 'symbol', 'startTime', 'endTime', 'size', 'direct', 'from'])('binds market proof to native request %s', field => {
    const result = fixture(), request = result.htxEvidence!.request as unknown as Record<string, unknown>;
    request[field] = typeof request[field] === 'number' ? Number(request[field]) + 1 : 'invalid'; reject(result);
  });
  it('rejects oversized or malformed public proof', () => {
    const result = fixture(); result.htxEvidence!.market.rawJson = JSON.stringify({ symbol: 'btcusdt', tags: 'x'.repeat(65_536) }); reject(result);
    result.htxEvidence!.market.rawJson = 'invalid'; expect(() => htxMarketProof(result)).toThrow(DirectSpotLedgerError);
    result.htxEvidence!.market.rawJson = '[]'; reject(result);
  });
});

describe('HTX common projection, source and pagination boundaries', () => {
  it.each(['id', 'orderId', 'timestamp', 'side', 'price', 'amount', 'cost', 'symbol'])('rejects changed projected %s', field => {
    const result = fixture(), row = result.records[0] as unknown as Record<string, unknown>;
    row[field] = field === 'timestamp' ? Number(row.timestamp) + 1 : field === 'side' ? 'sell' : '1'; reject(result);
  });
  it('rejects projected fee currency, value, or extra fee leg', () => {
    const currency = fixture(); currency.records[0].fees[0].currency = 'USDT'; reject(currency);
    const value = fixture(); value.records[0].fees[0].cost = '1.5'; reject(value);
    const extra = fixture(); extra.records[0].fees.push({ currency: 'HT', cost: '0' }); reject(extra);
  });
  it.each(['/created-at/0', '/filled~1amount', '/missing', '/source', '/__proto__'])('rejects invalid native pointer %s', pointer => {
    const result = fixture(); result.records[0].jsonNumberPaths.push(pointer); reject(result);
  });
  it('rejects source numeric precision loss, duplicate keys, nesting and duplicate pointers', () => {
    reject(rawPatch({ id: 9007199254740992 })); reject(rawPatch({ price: 30000 })); reject(rawPatch({ source: { mode: 'margin-api' } }));
    const duplicate = fixture(); duplicate.records[0].rawJson = duplicate.records[0].rawJson!.replace('"price":"30000.00"', '"price":"20000","price":"30000.00"'); reject(duplicate);
    const pointers = fixture(); pointers.records[0].jsonNumberPaths.push('/id'); reject(pointers);
  });
  it('allows native hyphen pointers only in the HTX-specific source mode', () => {
    const row = fixture().records[0];
    expect(() => spotLedgerSource(row)).toThrow(DirectSpotLedgerError);
    expect(spotLedgerSource(row, false, true)['created-at']).toBe(String(row.timestamp));
  });
  it('rejects duplicate IDs, missing page provenance and a tampered continuation', () => {
    const result = fixture(); result.records.push({ ...structuredClone(result.records[0]), row: 1 }); result.recordsReceived = 2;
    result.htxEvidence!.pageRecordIds.push(result.records[0].id!); reject(result);
    const missing = fixture(); delete missing.htxEvidence; reject(missing);
    const next = fixture(); next.htxEvidence!.pagination.nextFrom = '3'; reject(next);
    const ids = fixture(); ids.htxEvidence!.pageRecordIds[0] = '3'; reject(ids);
  });
  it('retains unfiltered page IDs and cursor even with zero in-range records', () => {
    const result = fixture(); result.records = []; result.recordsOutsideRange = 1;
    expect(spotHistoryResultSchema.parse(result).htxEvidence!.pagination.nextFrom).toBe(result.htxEvidence!.pageRecordIds[0]);
    expect(spotHistoryJson(result)).toContain('next-page-available');
  });
  it('rejects out-of-range native records even when projection is changed to match', () => {
    for (const timestamp of [fixture().requestedRange.startTime - 1, fixture().requestedRange.endTime + 1]) {
      const result = rawPatch({ 'created-at': String(timestamp) }); result.records[0].timestamp = timestamp; reject(result);
    }
  });
  it('exports exact source IDs, fees, optional identifiers and public/request evidence', () => {
    const result = syntheticHtxSpotHistory(OWNER, { feeMode: 'ht' }), json = JSON.parse(spotHistoryJson(result));
    expect(json.records[0].rawJson).toBe(result.records[0].rawJson); expect(json.htxEvidence).toEqual(result.htxEvidence);
    const csv = Papa.parse<string[]>(spotHistoryCsv(result)).data;
    expect(csv.find(row => row[0] === 'htx_evidence')?.[1]).toBe(JSON.stringify(result.htxEvidence));
    const header = csv.findIndex(row => row[0] === 'row'), data = csv[header + 1];
    expect(data[csv[header].indexOf('id')]).toBe(`'${result.records[0].id}`);
    expect(data[csv[header].indexOf('rawJson')]).toBe(result.records[0].rawJson);
  });
});
