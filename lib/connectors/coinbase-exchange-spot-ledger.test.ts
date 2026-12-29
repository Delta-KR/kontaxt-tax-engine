import { describe, expect, it } from 'vitest';
import { syntheticCoinbaseExchangeSpotHistory } from '@/lib/testing/coinbase-exchange-spot-ledger-fixtures';
import { reviewCcxtSpotHistory } from './ccxt-spot-ledger';
import { DirectSpotLedgerError } from './spot-ledger-values';
import { coinbaseExchangeTimestamp } from './coinbase-exchange-spot-ledger';
import { spotHistoryCsv, spotHistoryJson, spotHistoryResultSchema } from './spot-history';
import { assertUniqueJsonKeys } from './json-unique-keys';
import Papa from 'papaparse';
const OWNER = '00000000-0000-4000-8000-000000000001';
const fixture = () => syntheticCoinbaseExchangeSpotHistory(OWNER);
function rawPatch(patch: Record<string, unknown>, result = fixture()) {
  result.records[0].rawJson = JSON.stringify({ ...JSON.parse(result.records[0].rawJson!), ...patch });
  return result;
}
const reject = (result: unknown) => expect(() => reviewCcxtSpotHistory(result)).toThrow(DirectSpotLedgerError);

describe('Coinbase Exchange native spot economics', () => {
  it.each(['USD', 'USDT', 'USDC', 'EUR', 'GBP', 'BTC'])('supports native %s quote, explicit positive fee and exact derived gross', quote => {
    const result = syntheticCoinbaseExchangeSpotHistory(OWNER, { symbol: `ETH/${quote}` }), before = structuredClone(result);
    expect(reviewCcxtSpotHistory(result)).toMatchObject({ exchange: 'Coinbase Exchange', derivedGross: true, transactions: [{
      id: expect.stringMatching(/^[a-f0-9]{64}$/), type: 'BUY', coin: 'ETH', amount: 0.1, total: 3000, pricePerUnit: 30000,
      quoteCurrency: quote, fee: 1.5, feeCurrency: quote, source: { tradeId: result.records[0].id, accountId: `credential:${'a'.repeat(64)}` },
    }] });
    expect(result).toEqual(before);
  });
  it.each(['M', 'T', 'O'])('supports official liquidity enum %s without guessing maker direction', liquidity => {
    const result = rawPatch({ liquidity, side: 'sell', fee: '0' });
    result.records[0].side = 'sell'; result.records[0].fees[0].cost = '0';
    expect(reviewCcxtSpotHistory(result).transactions[0]).toMatchObject({ type: 'SELL', fee: 0 });
  });
  it('uses native product identity rather than splitting an instrument identifier', () => {
    const result = rawPatch({ product_id: 'BTCAUCTION-USD' });
    const product = result.coinbaseExchangeEvidence!.product;
    product.rawJson = JSON.stringify({ ...JSON.parse(product.rawJson), id: 'BTCAUCTION-USD' });
    result.coinbaseExchangeEvidence!.request.productId = 'BTCAUCTION-USD';
    expect(reviewCcxtSpotHistory(result).transactions[0].coin).toBe('BTC');
  });
  it('treats margin-enabled public metadata as a capability, while requiring the observed spot query', () => {
    const result = fixture(), product = result.coinbaseExchangeEvidence!.product;
    product.rawJson = JSON.stringify({ ...JSON.parse(product.rawJson), margin_enabled: true });
    expect(reviewCcxtSpotHistory(result).transactions).toHaveLength(1);
    result.coinbaseExchangeEvidence = undefined; reject(result);
  });
  it('does not require optional USD reporting volume or explicit row market_type when the fixed spot query proves it', () => {
    const result = rawPatch({ usd_volume: undefined, market_type: undefined });
    expect(reviewCcxtSpotHistory(result).transactions[0].total).toBe(3000);
    expect(reviewCcxtSpotHistory(rawPatch({ usd_volume: '99999999999' })).transactions[0].total).toBe(3000);
  });
  it.each([
    { fee: undefined }, { fee: null }, { fee: '-0.01' }, { fee: '1e-3' }, { fee: {} },
    { funding_currency: 'USDC' }, { funding_currency: undefined }, { settled: false }, { settled: 'true' },
    { market_type: 'rfq' }, { product_id: 'ETH-USD' }, { order_id: undefined }, { order_id: 'not-uuid' },
    { trade_id: '-1' }, { trade_id: '1.0' }, { trade_id: '1e20' }, { trade_id: '01' }, { trade_id: '1'.repeat(257) },
    { user_id: undefined }, { user_id: 'bad id' }, { profile_id: undefined }, { profile_id: 'not-uuid' },
    { liquidity: 'maker' }, { side: 'BUY' }, { usd_volume: true }, { usd_volume: null },
    { fill_fees: '1.5' }, { usd_value: '3000' }, { debt: '1' }, { margin: true }, { fee_currency: 'USD' },
    { tax: '0.1' }, { rebate: '1' }, { fee: '0.100000000000000001' },
    { price: '30000.000000000001' }, { size: '0.10000000000000001' },
  ])('preserves unsupported or ambiguous economics as raw-only: %j', patch => reject(rawPatch(patch)));
  it.each(['id', 'orderId', 'side', 'price', 'amount', 'cost', 'timestamp'] as const)('rejects altered CCXT %s projection', key => {
    const result = fixture(); Object.assign(result.records[0], { [key]: key === 'timestamp' ? result.records[0].timestamp + 1 : '2' }); reject(result);
  });
  it('checks fee amount and native quote denomination, including exact decimal multiplication', () => {
    const result = rawPatch({ price: '0.1', size: '0.2', fee: '0.0001' });
    Object.assign(result.records[0], { price: '0.100', amount: '0.200', cost: '0.0200', fees: [{ currency: 'USD', cost: '0.00010' }] });
    expect(reviewCcxtSpotHistory(result).transactions[0].total).toBe(0.02);
    result.records[0].cost = String(0.1 * 0.2); reject(result);
    result.records[0].cost = '0.02'; result.records[0].fees[0].currency = 'USDC'; reject(result);
    result.records[0].fees[0].currency = 'USD'; result.records[0].fees.push({ currency: 'USD', cost: '0' }); reject(result);
  });
  it('preserves 256-digit source IDs while generating stable account-scoped 64-character ledger IDs', () => {
    const result = rawPatch({ trade_id: '9'.repeat(256) }); result.records[0].id = '9'.repeat(256);
    const first = reviewCcxtSpotHistory(result).transactions[0];
    expect(first.id).toHaveLength(64); expect(first.source?.tradeId).toBe('9'.repeat(256));
    expect(reviewCcxtSpotHistory(structuredClone(result)).transactions[0].id).toBe(first.id);
    result.credentialFingerprint = 'b'.repeat(64);
    expect(reviewCcxtSpotHistory(result).transactions[0].id).not.toBe(first.id);
  });
  it.each(['user_id', 'profile_id', 'trade_id'])('rejects cross-row identity conflict or duplicate %s', key => {
    const result = fixture(), second = structuredClone(result.records[0]); second.row = 1;
    const native = JSON.parse(second.rawJson!); native.trade_id = '123456'; second.id = '123456';
    native[key] = key === 'trade_id' ? result.records[0].id : 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    if (key === 'trade_id') second.id = native.trade_id;
    second.rawJson = JSON.stringify(native); result.records.push(second); result.recordsReceived = 2; reject(result);
  });
  it.each([
    { method: 'POST' }, { path: '/orders' }, { productId: 'ETH-USD' }, { marketType: 'rfq' }, { limit: 101 },
    { startDate: '2026-09-27T00:00:00Z' }, { endDate: '2026-09-27T14:59:59.999Z' },
  ])('rejects altered native query proof %j', patch => {
    const result = fixture(); Object.assign(result.coinbaseExchangeEvidence!.request, patch); reject(result);
  });
  it.each([{ base_currency: 'ETH' }, { quote_currency: 'USDC' }, { type: 'future' }, { margin_enabled: 'false' }, { contract: true }])('rejects malformed or unsupported product proof %j', patch => {
    const result = fixture(), product = result.coinbaseExchangeEvidence!.product;
    product.rawJson = JSON.stringify({ ...JSON.parse(product.rawJson), ...patch }); reject(result);
  });
  it('binds proofs to Exchange, not Advanced Trade or another CCXT source', () => {
    const result = fixture(); result.exchangeSlug = result.scope.exchangeSlug = 'coinbase-advanced'; result.adapterId = 'coinbase'; reject(result);
    const other = fixture(); other.exchangeSlug = other.scope.exchangeSlug = 'mexc'; other.adapterId = 'mexc'; reject(other);
  });
  it('retains original product/fill numeric provenance in JSON and CSV', () => {
    const result = fixture(); expect(JSON.parse(spotHistoryJson(result))).toEqual(result);
    const rows = Papa.parse<string[]>(spotHistoryCsv(result)).data;
    const metadata = rows.find(row => row[0] === 'coinbase_exchange_evidence')!;
    expect(JSON.parse(metadata[1])).toEqual(result.coinbaseExchangeEvidence);
    const columns = rows.findIndex(row => row[0] === 'row');
    expect(rows[columns + 1][rows[columns].indexOf('rawJson')]).toBe(result.records[0].rawJson);
    expect(JSON.parse(rows[columns + 1][rows[columns].indexOf('jsonNumberPaths')])).toEqual(['/trade_id']);
  });
  it('rejects impossible numeric range evidence without throwing out of schema validation', () => {
    const result = fixture(); result.requestedRange.startTime = Number.MAX_SAFE_INTEGER;
    expect(spotHistoryResultSchema.safeParse(result).success).toBe(false);
  });
  it('rejects duplicate/raw numeric provenance and product canonicalization tampering', () => {
    const result = fixture(); result.records[0].jsonNumberPaths.push('/trade_id'); reject(result);
    const product = fixture(); product.coinbaseExchangeEvidence!.product.rawJson = '{"id":"BTC-USD","id":"BTC-USD"}'; reject(product);
    const missing = fixture(); missing.records[0].rawStatus = 'unavailable'; missing.records[0].rawJson = null; missing.records[0].jsonNumberPaths = []; reject(missing);
  });
});

describe('Coinbase native microseconds and duplicate JSON objects', () => {
  it.each(['2026-09-27T14:59:59.999999Z', '2026-09-27T23:59:59.999999+09:00'])('floors %s without moving it across the selected day', value => {
    expect(coinbaseExchangeTimestamp(value)).toBe(Date.parse('2026-09-27T14:59:59.999Z'));
  });
  it.each(['2026-02-30T00:00:00Z', '2026-09-27T24:00:00Z', '2026-09-27T00:00:60Z', '2026-09-27T00:00:00.1234567Z', '2026-09-27', '2026-09-27T00:00:00+24:00'])('rejects invalid native timestamp %s', value => expect(() => coinbaseExchangeTimestamp(value)).toThrow());
  it.each(['{"fee":1,"fee":2}', '{"fee":1,"f\\u0065e":2}', '{"a":[{"id":1,"id":2}]}', '{"a":1,"a":2}'])('rejects duplicate source keys before JSON.parse %s', value => expect(() => assertUniqueJsonKeys(value)).toThrow());
  it.each(['[{"id":1},{"id":2}]', '{"a":{"id":1},"b":{"id":2}}', '{"text":"{\\\"id\\\":1}","id":2}'])('allows keys in distinct objects and quoted braces %s', value => expect(() => assertUniqueJsonKeys(value)).not.toThrow());
});
