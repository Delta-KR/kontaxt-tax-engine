import { describe, expect, it } from 'vitest';
import Papa from 'papaparse';
import { syntheticGateSpotHistory } from '@/lib/testing/gate-spot-ledger-fixtures';
import { reviewCcxtSpotHistory } from './ccxt-spot-ledger';
import { gateMarketProof, gateTradeTimestamp, parseGateSpotFill } from './gate-spot-ledger';
import { spotLedgerSource, type SpotLedgerSource } from './spot-ledger-records';
import { DirectSpotLedgerError } from './spot-ledger-values';
import { spotHistoryCsv, spotHistoryJson, spotHistoryResultSchema } from './spot-history';

const OWNER = '00000000-0000-4000-8000-000000000001';
const fixture = () => syntheticGateSpotHistory(OWNER);
type Result = ReturnType<typeof fixture>;
function rawPatch(patch: Record<string, unknown>, result = fixture()): Result {
  result.records[0].rawJson = JSON.stringify({ ...JSON.parse(result.records[0].rawJson!), ...patch }); return result;
}
function marketPatch(patch: Record<string, unknown>, result = fixture()): Result {
  result.gateEvidence!.market.rawJson = JSON.stringify({ ...JSON.parse(result.gateEvidence!.market.rawJson), ...patch }); return result;
}
const reject = (result: unknown) => expect(() => reviewCcxtSpotHistory(result)).toThrow(DirectSpotLedgerError);

describe('Gate exact native timestamps', () => {
  const time = Date.parse('2026-09-27T14:59:59.999Z');
  it.each([
    { create_time_ms: `${time}.999999999999999999` },
    { create_time: `${Math.floor(time / 1000)}.999999999999999999` },
    { create_time: String(Math.floor(time / 1000)), create_time_ms: `${time}.999` },
    { create_time: `${Math.floor(time / 1000)}.999`, create_time_ms: `${time}.123` },
    { create_time: `${Math.floor(time / 1000)}.999123`, create_time_ms: `${time}.123` },
  ])('floors sub-ms without rounding into tomorrow: %j', raw => expect(gateTradeTimestamp(raw as SpotLedgerSource)).toBe(time));
  it.each([
    {}, { create_time: null }, { create_time_ms: null }, { create_time_ms: '0' }, { create_time: '-1' },
    { create_time: '1e9' }, { create_time_ms: '9007199254740991' }, { create_time_ms: '1'.repeat(257) },
    { create_time: '01' }, { create_time: '123 ' }, { create_time_ms: true },
    { create_time: '1790517598', create_time_ms: `${time}.999` },
    { create_time: '1790517599.999124', create_time_ms: `${time}.123` },
    { create_time: '1790517599.99', create_time_ms: `${time - 10}.123` },
  ])('rejects missing, impossible, inconsistent or lossy timestamp: %j', raw => expect(() => gateTradeTimestamp(raw as SpotLedgerSource)).toThrow(DirectSpotLedgerError));
});

describe('Gate native economic contract', () => {
  it.each(['USDT', 'USDC', 'USD', 'EUR', 'BTC'])('preserves %s native quote gross and explicit positive fee', quote => {
    const result = syntheticGateSpotHistory(OWNER, { symbol: `ETH/${quote}` }), before = structuredClone(result);
    expect(reviewCcxtSpotHistory(result)).toMatchObject({ exchange: 'Gate', derivedGross: false, transactions: [{
      id: expect.stringMatching(/^[a-f0-9]{64}$/), coin: 'ETH', type: 'BUY', quoteCurrency: quote, amount: 0.1,
      pricePerUnit: 30000, total: 3000, fee: 1.5, feeCurrency: quote,
      source: { accountId: `credential:${'a'.repeat(64)}`, market: `ETH/${quote}`, tradeId: result.records[0].id },
      ...(quote === 'BTC' && { isSwap: true }),
    }] });
    expect(result).toEqual(before);
  });
  it.each(['maker', 'taker', undefined])('allows buy/sell independently of %s role or absent account mode', role => {
    const result = rawPatch({ side: 'sell', role, fee: '0', text: 'pm_liquidate' });
    result.records[0].side = 'sell'; result.records[0].fees[0].cost = '0';
    expect(reviewCcxtSpotHistory(result).transactions[0]).toMatchObject({ type: 'SELL', fee: 0 });
  });
  it.each(['spot', 'margin', 'unified', 'cross_margin', 'unknown', null])('does not infer execution type or reject economics from account metadata %s', account => {
    const result = rawPatch({ account });
    expect(reviewCcxtSpotHistory(result).transactions[0]).toMatchObject({ type: 'BUY', total: 3000, fee: 1.5 });
  });
  it('uses reported gross without adding or subtracting the fee', () => {
    const result = rawPatch({ deal: '3001.5' }); result.records[0].cost = '3001.5'; reject(result);
    const net = rawPatch({ deal: '2998.5' }); net.records[0].cost = '2998.5'; reject(net);
  });
  it('keeps fee currency independent of trade quote or base', () => {
    const result = rawPatch({ fee_currency: 'GT' }); result.records[0].fees[0].currency = 'GT';
    expect(reviewCcxtSpotHistory(result).transactions[0].feeCurrency).toBe('GT');
  });
  it('derives exact legacy gross only when actual quote is unambiguous', () => {
    const result = syntheticGateSpotHistory(OWNER, { legacy: true });
    expect(reviewCcxtSpotHistory(result)).toMatchObject({ derivedGross: true, transactions: [{ total: 3000, quoteCurrency: 'USDT' }] });
    expect(JSON.parse(result.records[0].rawJson!)).not.toHaveProperty('deal');
    const source = rawPatch({ price: '0.1', amount: '0.2', deal: undefined, trade_quote: undefined }, result);
    Object.assign(source.records[0], { price: '0.1', amount: '0.2', cost: '0.02' });
    expect(reviewCcxtSpotHistory(source).transactions[0].total).toBe(0.02);
    source.records[0].cost = String(0.1 * 0.2); reject(source);
  });
  it('derives actual settlement unit price while preserving the USD order-book price', () => {
    for (const symbol of ['BTC/USD', 'BTC/USDT']) {
      const result = syntheticGateSpotHistory(OWNER, { symbol, tradeQuote: 'USDC' });
      expect(gateMarketProof(result).tradeQuotes).toEqual(['USDC']);
      rawPatch({ deal: '2999' }, result); result.records[0].cost = '2999';
      expect(reviewCcxtSpotHistory(result).transactions[0]).toMatchObject({ total: 2999, pricePerUnit: 29990, quoteCurrency: 'USDC' });
      expect(JSON.parse(result.records[0].rawJson!).price).toBe('30000.00');
      expect(JSON.parse(spotHistoryJson(result)).records[0].rawJson).toBe(result.records[0].rawJson);
    }
  });
  it.each([['USDC'], ['USDT', 'USDC']].map(trade_quotes => ({ trade_quotes })))('requires explicit quote when unified alternatives are %j', ({ trade_quotes }) => {
    const result = marketPatch({ trade_quotes });
    expect(reviewCcxtSpotHistory(result).transactions[0].quoteCurrency).toBe('USDT');
    rawPatch({ trade_quote: undefined, deal: undefined }, result); reject(result);
  });
  it.each([null, [], undefined].map(trade_quotes => ({ trade_quotes })))('allows unambiguous legacy calculation with non-unified metadata %j', ({ trade_quotes }) => {
    const result = marketPatch({ trade_quotes }); rawPatch({ trade_quote: undefined, deal: undefined }, result);
    expect(reviewCcxtSpotHistory(result)).toMatchObject({ derivedGross: true, transactions: [{ total: 3000, quoteCurrency: 'USDT' }] });
  });
  it.each(['USDC', 'USD'])('requires actual reported consideration for unified %s settlement', tradeQuote => {
    const result = syntheticGateSpotHistory(OWNER, { symbol: 'BTC/USD', tradeQuote, tradeQuotes: ['USDC', 'USD'] });
    rawPatch({ deal: undefined }, result); reject(result);
  });
  it.each([
    { amount: '8', deal: '1', expected: 0.125 }, { amount: '0.1', deal: '2999', expected: 29990 },
    { amount: '1000000', deal: '0.000000001', expected: 1e-15 },
  ])('divides exact decimal settlement amounts without binary rounding: %j', ({ amount, deal, expected }) => {
    const result = syntheticGateSpotHistory(OWNER, { symbol: 'BTC/USD', tradeQuote: 'USDC' });
    rawPatch({ amount, deal }, result); Object.assign(result.records[0], { amount, cost: deal });
    expect(reviewCcxtSpotHistory(result).transactions[0].pricePerUnit).toBe(expected);
  });
  it.each([
    { amount: '3', deal: '1' }, { amount: '0.3', deal: '0.1' },
    { amount: '999999999999999', deal: '999999999999998' }, { amount: '0.00000001', deal: '1000000000000000' },
    { amount: '131072', deal: '123456789012345' },
  ])('leaves nonterminating or unrepresentable unit prices raw-only: %j', patch => {
    const result = syntheticGateSpotHistory(OWNER, { symbol: 'BTC/USD', tradeQuote: 'USDC' });
    rawPatch(patch, result); Object.assign(result.records[0], { amount: patch.amount, cost: patch.deal }); reject(result);
  });
  it.each([
    { fee: undefined }, { fee: null }, { fee: '-0.01' }, { fee: '-0' }, { fee: '1e-3' }, { fee: true },
    { fee_currency: undefined }, { fee_currency: null }, { fee_currency: 'usdt' }, { fee_currency: '' },
    { point_fee: undefined }, { point_fee: null }, { point_fee: '0.01' }, { point_fee: '-0.01' },
    { gt_fee: undefined }, { gt_fee: null }, { gt_fee: '0.01' }, { gt_fee: '-0.01' },
    { price: '0' }, { amount: '0' }, { amount: '-1' }, { deal: null }, { deal: '0' },
    { trade_quote: undefined }, { trade_quote: null }, { trade_quote: 'EUR' }, { trade_quote: 'BTC' },
    { currency_pair: 'ETH_USDT' }, { order_id: undefined }, { order_id: null }, { side: 'BUY' },
    { id: '-1' }, { id: '1.0' }, { id: '1e20' }, { id: '01' }, { id: '1'.repeat(257) },
    { order_id: '01' }, { sequence_id: '1e10' }, { role: 'M' }, { text: { side: 'sell' } },
    { fee: '0.100000000000000001' }, { price: '30000.000000000001' }, { amount: '0.10000000000000001' },
    { tax: '0' }, { rebated_fee: '0.1' }, { rebate: '1' }, { settle_currency: 'USDC' }, { contract: 'BTC_USDT' },
  ])('retains unsupported economics as raw-only: %j', patch => {
    const result = rawPatch(patch), raw = result.records[0].rawJson; reject(result); expect(result.records[0].rawJson).toBe(raw);
  });
  it.each(['id', 'orderId', 'side', 'price', 'amount', 'cost', 'timestamp'] as const)('rejects tampered %s projection', key => {
    const result = fixture(); Object.assign(result.records[0], { [key]: key === 'timestamp' ? result.records[0].timestamp + 1 : '2' }); reject(result);
  });
  it('rejects fee projection mismatch, missing fee and multiple fees', () => {
    const result = fixture(); result.records[0].fees[0].currency = 'BTC'; reject(result);
    result.records[0].fees[0].currency = 'USDT'; result.records[0].fees[0].cost = '1.6'; reject(result);
    result.records[0].fees = []; reject(result);
    result.records[0].fees = [{ currency: 'USDT', cost: '1.5' }, { currency: 'USDT', cost: '0' }]; reject(result);
  });
  it('preserves 256-digit IDs and produces stable native-market/credential-scoped transaction IDs', () => {
    const result = rawPatch({ id: '9'.repeat(256), order_id: '8'.repeat(256) });
    result.records[0].id = '9'.repeat(256); result.records[0].orderId = '8'.repeat(256);
    const first = reviewCcxtSpotHistory(result).transactions[0];
    expect(first.id).toHaveLength(64); expect(first.source?.tradeId).toBe('9'.repeat(256));
    expect(first.source?.orderId).toBe('8'.repeat(256));
    expect(reviewCcxtSpotHistory(structuredClone(result)).transactions[0].id).toBe(first.id);
    result.credentialFingerprint = 'b'.repeat(64); expect(reviewCcxtSpotHistory(result).transactions[0].id).not.toBe(first.id);
  });
  it.each([false, true])('rejects duplicate IDs even when economics differ: %s', altered => {
    const result = fixture(), second = structuredClone(result.records[0]); second.row = 1;
    if (altered) second.rawJson = JSON.stringify({ ...JSON.parse(second.rawJson!), fee: '3' });
    result.records.push(second); result.recordsReceived = 2; reject(result);
  });
});

describe('Gate native public market and provenance', () => {
  it.each(['USDT', 'USD'])('replays the full public BTC_%s metadata shape captured on 2026-09-29', quote => {
    // Public GET /api/v4/spot/currency_pairs/BTC_{USDT,USD} captures supplied by
    // the parent task; all trades combined with this public proof are invented.
    const native = { id: `BTC_${quote}`, base: 'BTC', base_name: 'Bitcoin', quote, quote_name: quote === 'USD' ? 'US Dollar' : 'Tether',
      trade_quotes: quote === 'USD' ? ['RLUSD', 'USD', 'USD1', 'USDC'] : [], fee: '0.2', min_base_amount: '0.000001',
      min_quote_amount: quote === 'USD' ? '1' : '3', max_base_amount: '100', max_quote_amount: '5000000', amount_precision: 6, precision: 1,
      trade_status: 'tradable', sell_start: 0, buy_start: 0, type: 'normal', trade_url: `https://www.gate.com/trade/BTC_${quote}`,
      st_tag: false, up_rate: '0.08', down_rate: '0.08', slippage: '0.03', market_order_max_stock: quote === 'USD' ? '76' : '65', market_order_max_money: '5000000' };
    const result = syntheticGateSpotHistory(OWNER, { symbol: `BTC/${quote}`, tradeQuote: quote === 'USD' ? 'USDC' : quote });
    const pointers: string[] = [];
    const rawJson = JSON.stringify(native, (key, value) => {
      if (typeof value === 'number') { pointers.push(`/${key}`); return String(value); } return value;
    });
    result.gateEvidence!.market = { rawJson, jsonNumberPaths: pointers };
    expect(reviewCcxtSpotHistory(result).transactions[0]).toMatchObject({ total: 3000, quoteCurrency: quote === 'USD' ? 'USDC' : 'USDT' });
  });
  it('accepts complete public schema with null limits and numeric token pointers', () => {
    const result = marketPatch({ trade_url: 'https://www.gate.com/trade/BTC_USDT', trade_status: 'untradable' });
    expect(gateMarketProof(result)).toEqual({ id: 'BTC_USDT', base: 'BTC', quote: 'USDT' });
    expect(reviewCcxtSpotHistory(result).transactions).toHaveLength(1);
  });
  it.each([
    { base: 'ETH' }, { quote: 'USDC' }, { id: 'RENAMED_USDT' }, { id: 'BTC/USDT' }, { type: 'premarket' },
    { trade_quotes: 'USDC' }, { trade_quotes: ['USDC', 'USDC'] }, { trade_quotes: ['usdc'] },
    { trade_quotes: [null] }, { trade_quotes: { quote: 'USDC' } }, { fee_currency: 'USDC' },
    { st_tag: 'false' }, { amount_precision: 8 }, { amount_precision: '-1' }, { min_base_amount: {} },
  ])('rejects malformed market or unknown economics: %j', patch => reject(marketPatch(patch)));
  it.each([
    { method: 'POST' }, { path: '/spot/my_trades' }, { currencyPair: 'ETH_USDT' }, { from: 0 }, { to: 0 }, { page: 2 }, { limit: 101 },
  ])('binds observed native query to exact requested scope: %j', patch => {
    const result = fixture(); Object.assign(result.gateEvidence!.request, patch); reject(result);
  });
  it('requires Gate proof on the Gate global adapter only', () => {
    const result = fixture(); result.gateEvidence = undefined; reject(result);
    for (const slug of ['gate-us', 'gate-eu', 'gate-tr', 'mexc']) {
      const wrong = fixture(); wrong.exchangeSlug = wrong.scope.exchangeSlug = slug; reject(wrong);
    }
    const wrong = fixture(); wrong.adapterId = 'gateio'; reject(wrong);
  });
  it.each([
    ['duplicate key', '{"id":"BTC_USDT","id":"BTC_USDT"}'],
    ['prototype key', '{"__proto__":{"id":"BTC_USDT"}}'],
    ['noncanonical whitespace', ' {"id":"BTC_USDT"}'],
    ['oversize source', JSON.stringify({ id: 'x'.repeat(65_536) })],
  ])('rejects %s in market evidence', (_, rawJson) => {
    const result = fixture(); result.gateEvidence!.market.rawJson = rawJson; reject(result);
  });
  it.each([['/precision', '/precision'], ['/missing'], ['/base'], ['/trade_quotes/0'], ['/precision/x'], ['precision']].map(pointers => ({ pointers })))('rejects inconsistent market numeric pointers %j', ({ pointers }) => {
    const result = fixture(); result.gateEvidence!.market.jsonNumberPaths = pointers; reject(result);
  });
  it.each([['/id', '/id'], ['/missing'], ['/side'], ['/fee/nested']].map(pointers => ({ pointers })))('rejects inconsistent fill numeric pointers %j', ({ pointers }) => {
    const result = fixture(); result.records[0].jsonNumberPaths = pointers; reject(result);
  });
  it('rejects source duplicates, unavailable source and altered time range', () => {
    const result = fixture(); result.records[0].rawJson = '{"fee":"1","fee":"2"}'; reject(result);
    const missing = fixture(); missing.records[0].rawStatus = 'unavailable'; missing.records[0].rawJson = null; missing.records[0].jsonNumberPaths = []; reject(missing);
    const range = fixture(); range.requestedRange.startTime = Number.MAX_SAFE_INTEGER; expect(spotHistoryResultSchema.safeParse(range).success).toBe(false);
  });
  it('retains full native economics, market array and numeric origin in JSON and CSV', () => {
    const result = marketPatch({ trade_quotes: ['USDC', 'RLUSD'] });
    expect(JSON.parse(spotHistoryJson(result))).toEqual(result);
    const rows = Papa.parse<string[]>(spotHistoryCsv(result)).data;
    expect(JSON.parse(rows.find(row => row[0] === 'gate_evidence')![1])).toEqual(result.gateEvidence);
    const index = rows.findIndex(row => row[0] === 'row');
    expect(rows[index + 1][rows[index].indexOf('rawJson')]).toBe(result.records[0].rawJson);
    expect(JSON.parse(rows[index + 1][rows[index].indexOf('jsonNumberPaths')])).toEqual(['/id', '/create_time']);
  });
  it('pure parsing checks positive native values before the shared projection reviewer', () => {
    const result = fixture(), market = gateMarketProof(result);
    const raw = spotLedgerSource(result.records[0]);
    expect(parseGateSpotFill(raw, market)).toMatchObject({ cost: '3000.000000', quoteCurrency: 'USDT', fee: '1.50000000' });
    expect(() => parseGateSpotFill({ ...raw, price: '0' }, market)).toThrow(DirectSpotLedgerError);
  });
});
