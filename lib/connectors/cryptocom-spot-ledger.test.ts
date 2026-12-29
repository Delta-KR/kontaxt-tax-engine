import { describe, expect, it } from 'vitest';
import Papa from 'papaparse';
import { makeCryptoComSpotLedgerResult } from '@/lib/testing/cryptocom-spot-ledger-fixtures';
import { CRYPTO_COM_TRADE_ID, cryptoComMarketProof, cryptoComRecordTimestamp, parseCryptoComSpotFill } from './cryptocom-spot-ledger';
import { reviewSpotLedgerRecords, spotLedgerSource, type SpotLedgerSource } from './spot-ledger-records';
import { DirectSpotLedgerError, fail } from './spot-ledger-values';
import { spotHistoryCsv, spotHistoryJson, spotHistoryResultSchema } from './spot-history';
import { reviewCcxtSpotHistory } from './ccxt-spot-ledger';

const OWNER = '00000000-0000-4000-8000-000000000001';
const fixture = () => makeCryptoComSpotLedgerResult(OWNER);
type Result = ReturnType<typeof fixture>;
const source = (result = fixture()) => JSON.parse(result.records[0].rawJson!) as SpotLedgerSource;
function rawPatch(patch: Record<string, unknown>, result = fixture()): Result {
  result.records[0].rawJson = JSON.stringify({ ...source(result), ...patch }); return result;
}
function marketPatch(patch: Record<string, unknown>, result = fixture()): Result {
  result.cryptoComEvidence!.market.rawJson = JSON.stringify({ ...JSON.parse(result.cryptoComEvidence!.market.rawJson), ...patch }); return result;
}
function review(input: unknown) {
  const checked = spotHistoryResultSchema.safeParse(input); if (!checked.success) return fail();
  const result = checked.data, market = cryptoComMarketProof(result);
  return reviewSpotLedgerRecords(result, row => parseCryptoComSpotFill(spotLedgerSource(row), market));
}
const reject = (result: unknown) => expect(() => review(result)).toThrow();
function setId(id: string, result = fixture()) {
  rawPatch({ trade_id: id }, result); result.records[0].id = id; result.cryptoComEvidence!.pageTradeIds[0] = id; return result;
}

describe('Crypto.com native timestamps and exact identity', () => {
  it('uses execution ns while retaining a later, independently consistent creation clock', () => {
    const result = fixture(), raw = source(result), parsed = parseCryptoComSpotFill(raw, cryptoComMarketProof(result));
    expect(parsed.time).toBe(Number(BigInt(raw.transact_time_ns as string) / 1_000_000n));
    expect(parsed.time).toBe(Number(raw.create_time) - 3);
    expect(parsed.cryptoCom?.timestampKind).toBe('execution');
  });
  it.each(['create_time', 'create_time_ns', 'both'] as const)('falls back to creation time using %s', clock => {
    const result = makeCryptoComSpotLedgerResult(OWNER, { timestampKind: 'record-creation' });
    if (clock !== 'both') {
      const absent = clock === 'create_time' ? 'create_time_ns' : 'create_time';
      rawPatch({ [absent]: undefined }, result); result.records[0].jsonNumberPaths = result.records[0].jsonNumberPaths.filter(p => p !== `/${absent}`);
    }
    expect(review(result).transactions[0].source?.cryptoCom).toMatchObject({ timestampKind: 'record-creation' });
    expect(cryptoComRecordTimestamp(source(result))).toBe(result.records[0].timestamp);
  });
  it('does not require a creation clock when an explicit execution clock exists', () => {
    const raw = source(); delete raw.create_time; delete raw.create_time_ns;
    expect(cryptoComRecordTimestamp(raw)).toBe(fixture().records[0].timestamp);
  });
  it('floors final nanoseconds within a KST day without rounding to tomorrow', () => {
    const result = fixture(), end = result.requestedRange.endTime;
    rawPatch({ transact_time_ns: String(BigInt(end) * 1_000_000n + 999_999n) }, result); result.records[0].timestamp = end;
    expect(review(result).transactions[0].date.getTime()).toBe(end);
  });
  it.each(['create_time', 'create_time_ns', 'transact_time_ns'])('rejects invalid explicit %s even when another clock is usable', key => {
    for (const value of [undefined, null, '', true, '-1', '0', '01', '1.0', '1e18', ' 123', '9'.repeat(256), 1790000000000]) {
      expect(() => cryptoComRecordTimestamp({ ...source(), [key]: value } as SpotLedgerSource)).toThrow(DirectSpotLedgerError);
    }
  });
  it('rejects inconsistent creation clocks and wholly missing clocks', () => {
    expect(() => cryptoComRecordTimestamp({ ...source(), create_time_ns: String(BigInt(source().create_time as string) * 1_000_000n + 1_000_000n) })).toThrow();
    expect(() => cryptoComRecordTimestamp({})).toThrow();
  });
  it.each(['0', '1', '9007199254740993', '9'.repeat(256)])('keeps native ID %s and hashes the transaction ID', id => {
    expect(CRYPTO_COM_TRADE_ID.test(id)).toBe(true);
    const tx = review(setId(id)).transactions[0]; expect(tx.id).toMatch(/^[a-f0-9]{64}$/); expect(tx.source?.tradeId).toBe(id);
  });
  it.each(['', '-1', '+1', '01', '1.0', '1e3', ' 1', '1 ', '9'.repeat(257)])('rejects noncanonical trade ID %j', id => {
    expect(CRYPTO_COM_TRADE_ID.test(id)).toBe(false); reject(setId(id));
  });
  it('requires order ID but does not invent an absent optional match ID', () => {
    const result = rawPatch({ trade_match_id: undefined }); result.records[0].jsonNumberPaths = result.records[0].jsonNumberPaths.filter(p => p !== '/trade_match_id');
    expect(review(result).transactions).toHaveLength(1); expect(source(result)).not.toHaveProperty('trade_match_id');
    reject(rawPatch({ order_id: undefined }));
  });
  it.each(['order_id', 'trade_match_id'])('rejects an explicit malformed %s', key => {
    for (const value of [null, '', '-1', '01', '1.1', '1e10', '9'.repeat(257)]) reject(rawPatch({ [key]: value }));
  });
  it('preserves opaque account context but does not make it the stable API key identity', () => {
    const result = rawPatch({ account_id: 'provider/account:α-42' }); result.cryptoComEvidence!.accountId = 'provider/account:α-42';
    expect(review(result).transactions[0].source?.accountId).toBe(`credential:${result.credentialFingerprint}`);
    expect(source(result).account_id).toBe('provider/account:α-42');
  });
  it('binds the source account to page evidence', () => {
    reject(rawPatch({ account_id: 'other-account' }));
    for (const accountId of [null, '', ' ', 'bad\u0000id']) { const result = fixture(); result.cryptoComEvidence!.accountId = accountId; reject(result); }
  });
  it('hashes credential and market scope separately from the native ID', () => {
    const a = fixture(), b = fixture(), c = makeCryptoComSpotLedgerResult(OWNER, { symbol: 'ETH/USD' }); b.credentialFingerprint = 'b'.repeat(64);
    expect(new Set([a,b,c].map(result => review(result).transactions[0].id)).size).toBe(3);
  });
});

describe('Crypto.com spot amounts, actual fees and separate credits', () => {
  it.each(['buy', 'sell'] as const)('retains native %s direction and derives gross separately from fees', side => {
    const result = makeCryptoComSpotLedgerResult(OWNER, { side }), before = structuredClone(result);
    expect(review(result)).toMatchObject({ derivedGross: true, transactions: [{ type: side.toUpperCase(), coin: 'BTC', amount: 0.1,
      pricePerUnit: 30000, total: 3000, fee: 1.5, feeCurrency: 'USD', quoteCurrency: 'USD', source: { cryptoCom: {
        timestampKind: 'execution', feeCredits: '0', quoteCurrencyKind: 'usd-bundle', feeCurrencyKind: 'usd-bundle' } } }] });
    expect(result).toEqual(before); expect(source(result).fees).toBe('-1.50000000');
  });
  it.each(['MAKER', 'TAKER'])('does not reverse a BUY when taker_side is %s', taker_side => {
    expect(review(rawPatch({ taker_side })).transactions[0].type).toBe('BUY');
  });
  it.each(['USD', 'USDC', 'BTC', 'CRO'])('keeps actual fee currency %s independently of USD quote', feeCurrency => {
    const tx = review(makeCryptoComSpotLedgerResult(OWNER, { feeCurrency })).transactions[0];
    expect(tx.feeCurrency).toBe(feeCurrency); expect(tx.source?.cryptoCom?.quoteCurrencyKind).toBe('usd-bundle');
    expect(tx.source?.cryptoCom?.feeCurrencyKind).toBe(feeCurrency === 'USD' ? 'usd-bundle' : undefined);
  });
  it('adds a USD fee marker even when quote is another crypto asset', () => {
    const tx = review(makeCryptoComSpotLedgerResult(OWNER, { symbol: 'ETH/BTC', feeCurrency: 'USD' })).transactions[0];
    expect(tx).toMatchObject({ quoteCurrency: 'BTC', feeCurrency: 'USD', isSwap: true });
    expect(tx.source?.cryptoCom).not.toHaveProperty('quoteCurrencyKind'); expect(tx.source?.cryptoCom?.feeCurrencyKind).toBe('usd-bundle');
  });
  it.each(['0', '-0', '-0.0000', '0e-10'])('retains explicit zero fees %s without fabricating a paid expense', fee => {
    expect(review(makeCryptoComSpotLedgerResult(OWNER, { fee, feeCurrency: 'CRO' })).transactions[0].fee).toBe(0);
  });
  it.each(['0', '-0.00', '-1.25', '-0.100000000000000001', '-1e-18', '-1e4000'])('keeps exact consumed credits %s separate from expense', feeCredits => {
    const tx = review(makeCryptoComSpotLedgerResult(OWNER, { feeCredits })).transactions[0];
    expect(tx.fee).toBe(1.5); expect(tx.total).toBe(3000); expect(tx.source?.cryptoCom?.feeCredits).toBe(feeCredits);
  });
  it('allows absent fee credits without inventing a zero', () => {
    const tx = review(rawPatch({ fee_credits: undefined })).transactions[0]; expect(tx.source?.cryptoCom).not.toHaveProperty('feeCredits');
  });
  it.each([
    { fees: undefined }, { fees: null }, { fees: '' }, { fees: '1.5' }, { fees: '+0' }, { fees: '-0.100000000000000001' },
    { fee_instrument_name: undefined }, { fee_instrument_name: null }, { fee_instrument_name: '' }, { fee_instrument_name: 'usd' },
    { fee_instrument_name: 'BTC/USD' }, { fee_credits: null }, { fee_credits: '' }, { fee_credits: '1' }, { fee_credits: '1e-9999' },
    { fee_credits: 'NaN' }, { side: 'buy' }, { side: 'SELL_LONG' }, { journal_type: 'FUNDING' }, { taker_side: 'BUY' },
  ])('leaves unsupported economic evidence raw-only: %j', patch => {
    const result = rawPatch(patch), before = structuredClone(result); reject(result); expect(result).toEqual(before);
  });
  it('allows isolated/margin metadata without inventing account funding or blocking the fill', () => {
    const result = rawPatch({ isolation_id: 'isolated-position-42', isolation_type: 'ISOLATED_MARGIN' });
    expect(review(result).transactions).toHaveLength(1); expect(source(result).isolation_type).toBe('ISOLATED_MARGIN');
  });
  it.each(['rebate', 'funding_fee', 'liquidation_fee', 'contract_value', 'settlement_currency', 'quote_quantity'])('rejects unknown economic extension %s', key => reject(rawPatch({ [key]: '1' })));
  it('uses exact decimal multiplication and supports exact exponent source notation', () => {
    const result = rawPatch({ traded_price: '1e-1', traded_quantity: '0.2', fees: '-1e-3' });
    Object.assign(result.records[0], { price: '0.1', amount: '0.2', cost: '0.02', fees: [{ currency: 'USD', cost: '0.001' }] });
    expect(review(result).transactions[0]).toMatchObject({ total: 0.02, fee: 0.001 });
    result.records[0].cost = String(0.1 * 0.2); reject(result);
  });
  it.each(['traded_price', 'traded_quantity'])('refuses invalid or lossy %s', key => {
    for (const value of ['0', '-1', null, '', '0.100000000000000001', '1000000000000001', '1e-9999']) reject(rawPatch({ [key]: value }));
  });
  it('refuses a lossy product of individually representable factors', () => {
    const result = rawPatch({ traded_price: '0.123456789', traded_quantity: '0.987654321' });
    Object.assign(result.records[0], { price: '0.123456789', amount: '0.987654321', cost: '0.12193263111263527' }); reject(result);
  });
});

describe('Crypto.com official instrument and request proof', () => {
  it('replays every field from the public BTC_USD spot record with margin enabled', () => {
    const result = fixture(); expect(cryptoComMarketProof(result)).toEqual({ id: 'BTC_USD', base: 'BTC', quote: 'USD', accountId: 'synthetic-exchange-account' });
    expect(JSON.parse(result.cryptoComEvidence!.market.rawJson)).toMatchObject({ max_leverage: '50', margin_buy_enabled: true, margin_sell_enabled: true });
    expect(review(result).transactions[0]).not.toHaveProperty('isSwap');
  });
  it('keeps historical fills when current tradable/beta metadata changes', () => {
    expect(review(marketPatch({ tradable: false, beta_product: true, margin_buy_enabled: false })).transactions).toHaveLength(1);
  });
  it('supports documented optional metadata without using it as funding proof', () => {
    expect(review(marketPatch({ underlying_symbol: '', contract_size: '1', last_updated_time: '1790463600000000000', event_details: null })).transactions).toHaveLength(1);
  });
  it.each([
    { symbol: 'ETH_USD' }, { base_ccy: 'ETH' }, { quote_ccy: 'USDC' }, { inst_type: 'PERPETUAL_SWAP' },
    { product_type: 'EQUITY' }, { product_type: undefined }, { base_ccy: 'btc' }, { quote_ccy: 'usd' },
    { quote_decimals: 2 }, { quote_decimals: '-1' }, { quantity_decimals: '1.1' }, { margin_buy_enabled: 'true' },
    { max_leverage: '-1' }, { expiry_timestamp_ms: '1790463600000' }, { contract_size: '100' },
    { fee_instrument_name: 'USDC' }, { event_details: { outcome: 'yes' } }, { display_name: 'BTC\u0000/USD' },
  ])('rejects incompatible instrument evidence %j', patch => reject(marketPatch(patch)));
  it('does not reinterpret a future USD base bundle as a standalone crypto asset', () => {
    reject(makeCryptoComSpotLedgerResult(OWNER, { symbol: 'USD/USDT' }));
    expect(review(makeCryptoComSpotLedgerResult(OWNER, { symbol: 'USDT/USD' })).transactions[0].coin).toBe('USDT');
  });
  it.each(['method', 'path', 'instrumentName', 'startTime', 'endTime', 'limit'])('binds observed request %s exactly', key => {
    const result = fixture(), request = result.cryptoComEvidence!.request as unknown as Record<string, unknown>;
    request[key] = typeof request[key] === 'number' ? Number(request[key]) + 1 : 'invalid'; reject(result);
  });
  it('uses next-day midnight as the exclusive request end', () => {
    const result = fixture(); expect(result.cryptoComEvidence!.request.endTime).toBe(result.requestedRange.endTime + 1);
    expect(new Date(result.cryptoComEvidence!.request.endTime).toISOString()).toBe('2026-09-27T15:00:00.000Z');
  });
  it.each(['/symbol', '/unknown', '/__proto__', '/quote_decimals/0', '/quote~1decimals'])('rejects invalid public numeric pointer %s', pointer => {
    const result = fixture(); result.cryptoComEvidence!.market.jsonNumberPaths.push(pointer); reject(result);
  });
  it('rejects duplicate public pointers, duplicate keys, proto keys and noncanonical JSON', () => {
    const a = fixture(); a.cryptoComEvidence!.market.jsonNumberPaths.push('/quote_decimals'); reject(a);
    const b = fixture(); b.cryptoComEvidence!.market.rawJson = b.cryptoComEvidence!.market.rawJson.replace('"quote_ccy":"USD"', '"quote_ccy":"USDC","quote_ccy":"USD"'); reject(b);
    const c = fixture(); c.cryptoComEvidence!.market.rawJson = c.cryptoComEvidence!.market.rawJson.replace('{', '{"__proto__":"x",'); reject(c);
    const d = fixture(); d.cryptoComEvidence!.market.rawJson += ' '; reject(d);
  });
  it('rejects oversized, malformed and non-object public JSON', () => {
    for (const text of ['invalid', '[]', JSON.stringify({ symbol: 'BTC_USD', display_name: 'x'.repeat(65_536) })]) {
      const result = fixture(); result.cryptoComEvidence!.market.rawJson = text; reject(result);
    }
  });
});

describe('Crypto.com projection, native provenance and exports', () => {
  it('dispatches through the actual registered reviewer with the same validated result', () => {
    const result = fixture(); expect(reviewCcxtSpotHistory(result)).toEqual(review(result));
  });
  it.each(['id', 'orderId', 'timestamp', 'side', 'symbol', 'price', 'amount', 'cost'])('rejects tampered projected %s', key => {
    const result = fixture(), row = result.records[0] as unknown as Record<string, unknown>;
    row[key] = key === 'timestamp' ? Number(row[key]) + 1 : key === 'side' ? 'sell' : '2'; reject(result);
  });
  it('rejects fee projection mismatch and extra fee legs', () => {
    const value = fixture(); value.records[0].fees[0].cost = '1.6'; reject(value);
    const currency = fixture(); currency.records[0].fees[0].currency = 'USDC'; reject(currency);
    const extra = fixture(); extra.records[0].fees.push({ currency: 'USD', cost: '0' }); reject(extra);
  });
  it.each(['/create_time/0', '/fees~1x', '/missing', '/instrument_name', '/__proto__'])('rejects invalid native numeric pointer %s', pointer => {
    const result = fixture(); result.records[0].jsonNumberPaths.push(pointer); reject(result);
  });
  it('rejects numeric values already rounded by JSON.parse, duplicate keys, nested economics and duplicate pointers', () => {
    reject(rawPatch({ trade_id: 9007199254740992 })); reject(rawPatch({ fees: -1.5 })); reject(rawPatch({ fees: { amount: '-1.5' } }));
    const duplicate = fixture(); duplicate.records[0].rawJson = duplicate.records[0].rawJson!.replace('"fees":"-1.50000000"', '"fees":"-20","fees":"-1.50000000"'); reject(duplicate);
    const paths = fixture(); paths.records[0].jsonNumberPaths.push('/trade_id'); reject(paths);
  });
  it('imports all 100 native rows with exact page IDs without sorting away evidence', () => {
    const result = fixture(); result.records = Array.from({ length: 100 }, (_, row) => ({ ...structuredClone(result.records[0]), row, id: String(100 - row),
      rawJson: JSON.stringify({ ...source(result), trade_id: String(100 - row) }) }));
    result.recordsReceived = 100; result.cryptoComEvidence!.pageTradeIds = result.records.map(r => r.id!);
    expect(review(result).transactions).toHaveLength(100); expect(JSON.parse(spotHistoryJson(result)).records).toHaveLength(100);
  });
  it('rejects duplicate IDs and mismatched page IDs', () => {
    const result = fixture(); result.records.push({ ...structuredClone(result.records[0]), row: 1 }); result.recordsReceived = 2;
    result.cryptoComEvidence!.pageTradeIds.push(result.records[0].id!); reject(result);
    const changed = fixture(); changed.cryptoComEvidence!.pageTradeIds[0] = '2'; reject(changed);
  });
  it('retains the source page even when every row falls outside the selected range', () => {
    const result = fixture(); result.records = []; result.recordsOutsideRange = 1;
    expect(review(result).transactions).toHaveLength(0); expect(spotHistoryResultSchema.parse(result).cryptoComEvidence!.pageTradeIds).toHaveLength(1);
  });
  it('does not turn an empty page into proof of complete history', () => {
    const result = fixture(); result.records = []; result.recordsReceived = 0; result.cryptoComEvidence!.pageTradeIds = []; result.cryptoComEvidence!.accountId = null;
    expect(review(result).transactions).toHaveLength(0); expect(result.coverage).toBe('unverified');
  });
  it('rejects an execution outside the range even when the projection is changed to match', () => {
    for (const timestamp of [fixture().requestedRange.startTime - 1, fixture().requestedRange.endTime + 1]) {
      const result = rawPatch({ transact_time_ns: String(BigInt(timestamp) * 1_000_000n) }); result.records[0].timestamp = timestamp; reject(result);
    }
  });
  it('exports all original fees, credits, ns clocks, account context and request evidence without changing them', () => {
    const result = makeCryptoComSpotLedgerResult(OWNER, { feeCredits: '-1.2500' }), saved = structuredClone(result), json = JSON.parse(spotHistoryJson(result));
    expect(json.records[0].rawJson).toBe(result.records[0].rawJson); expect(json.cryptoComEvidence).toEqual(result.cryptoComEvidence);
    const csv = Papa.parse<string[]>(spotHistoryCsv(result)).data;
    expect(csv.find(row => row[0] === 'cryptocom_evidence')?.[1]).toBe(JSON.stringify(result.cryptoComEvidence));
    const header = csv.findIndex(row => row[0] === 'row'); expect(csv[header+1][csv[header].indexOf('rawJson')]).toBe(result.records[0].rawJson);
    review(result); expect(result).toEqual(saved);
  });
});
