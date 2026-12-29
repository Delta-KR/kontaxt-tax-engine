import { describe, expect, it } from 'vitest';
import { bingxMarketProof, bingxRecordTimestamp, bingxSpotSource, parseBingxSpotFill } from './bingx-spot-ledger';
import { reviewCcxtSpotHistory } from './ccxt-spot-ledger';
import { spotHistoryResultSchema, type SpotHistoryResult } from './spot-history';
import { DirectSpotLedgerError } from './spot-ledger-values';
import { makeBingxSpotLedgerResult } from '@/lib/testing/bingx-spot-ledger-fixtures';
import { dedupeParsedTransactions } from '@/lib/engine/dedupe';

const owner = '00000000-0000-4000-8000-000000000001';
const fixture = () => makeBingxSpotLedgerResult(owner);
type Native = Record<string, string | boolean | null>;
function editRaw(result: SpotHistoryResult, change: (raw: Native) => void) {
  const raw = JSON.parse(result.records[0].rawJson!) as Native;
  change(raw); result.records[0].rawJson = JSON.stringify(raw);
  return result;
}
function editMarket(result: SpotHistoryResult, change: (raw: Native) => void) {
  const market = result.bingxEvidence!.market;
  const raw = JSON.parse(market.rawJson!) as Native;
  change(raw); market.rawJson = JSON.stringify(raw);
  return result;
}
function fill(result: SpotHistoryResult) {
  return parseBingxSpotFill(bingxSpotSource(result.records[0]), bingxMarketProof(result));
}
function fails(result: SpotHistoryResult) { expect(() => reviewCcxtSpotHistory(result)).toThrow(DirectSpotLedgerError); }

describe('BingX native spot economics', () => {
  it.each(['BTC/USDT', 'ETH/BTC', 'XAUT/USDT', 'PAXG/USDT', 'AVAX/USDT', 'AUCTION/USDT'])('preserves native identity for %s without suffix guesses', symbol => {
    for (const side of ['buy', 'sell'] as const) {
      const result = makeBingxSpotLedgerResult(owner, { symbol, side });
      const before = JSON.stringify(result), review = reviewCcxtSpotHistory(result), tx = review.transactions[0];
      expect(spotHistoryResultSchema.safeParse(result).success).toBe(true);
      expect(review.derivedGross).toBe(false);
      expect(tx).toMatchObject({ coin: symbol.split('/')[0], quoteCurrency: symbol.split('/')[1], amount: 0.1,
        pricePerUnit: 30000, total: 3000, fee: side === 'buy' ? 0.0001 : 3, type: side.toUpperCase(),
        feeCurrency: side === 'buy' ? symbol.split('/')[0] : symbol.split('/')[1] });
      expect(JSON.stringify(result)).toBe(before);
    }
  });
  it.each(['0', '-0', '0.0000', '-0.0000', '0e-8', '-0e+8'])('explicit zero fee %s needs no invented debit asset', commission => {
    const result = makeBingxSpotLedgerResult(owner, { commission, commissionAsset: 'BNB' });
    expect(reviewCcxtSpotHistory(result).transactions[0]).toMatchObject({ fee: 0, feeCurrency: 'BNB' });
  });
  it('preserves a representable exponent fee as a separate debit', () => {
    const result = makeBingxSpotLedgerResult(owner, { commission: '-1e-18' });
    expect(fill(result).fee).toBe('1e-18');
    expect(reviewCcxtSpotHistory(result).transactions[0].fee).toBe(1e-18);
  });
  it.each([true, false])('maker %s never changes buyer direction', isMaker => {
    const result = editRaw(fixture(), raw => { raw.isMaker = isMaker; });
    expect(fill(result).side).toBe('buy');
  });
  it.each(['true', 'false', '0', '1'])('does not coerce boolean text %s', value => {
    for (const key of ['isBuyer', 'isMaker']) fails(editRaw(fixture(), raw => { raw[key] = value; }));
  });
  it('preserves reported rounded gross within the existing application tolerance', () => {
    const result = fixture();
    editRaw(result, raw => { raw.price = '123456.789'; raw.qty = '1'; raw.quoteQty = '123456.79'; });
    Object.assign(result.records[0], { price: '123456.789', amount: '1', cost: '123456.79' });
    expect(reviewCcxtSpotHistory(result).transactions[0].total).toBe(123456.79);
  });
  it.each(['symbol', 'id', 'orderId', 'price', 'qty', 'quoteQty', 'commission', 'commissionAsset', 'time', 'isBuyer', 'isMaker'])('does not synthesize missing %s', key => {
    const result = editRaw(fixture(), raw => { delete raw[key]; });
    result.records[0].jsonNumberPaths = result.records[0].jsonNumberPaths.filter(pointer => pointer !== `/${key}`);
    fails(result);
  });
  it.each(['symbol', 'id', 'orderId', 'price', 'qty', 'quoteQty', 'commission', 'commissionAsset', 'time', 'isBuyer', 'isMaker'])('rejects null %s without destroying raw evidence', key => {
    const result = editRaw(fixture(), raw => { raw[key] = null; }), before = JSON.stringify(result);
    fails(result); expect(JSON.stringify(result)).toBe(before);
  });
  it.each(['0.1', '1e-18', '-0.100000000000000001', '-1e-999', '-1e999', '-1', '--1', 'NaN', 'Infinity', '+0', ' 0', ''])('keeps unsupported commission %s raw-only', commission => {
    const result = editRaw(fixture(), raw => { raw.commission = commission; });
    // Even source/projection agreement cannot make positive or lossy fees valid.
    result.records[0].fees[0].cost = commission.startsWith('-') ? commission.slice(1) : `-${commission}`;
    if (commission === '-1') { result.records[0].fees[0].currency = 'USDT'; editRaw(result, raw => { raw.commissionAsset = 'USDT'; }); }
    fails(result);
  });
  it.each(['USDT', 'BNB', 'btc', 'BTC ', 'BTC\u200b', 'INVALID!', ''])('does not guess a nonzero buying fee in %s', commissionAsset => {
    const result = makeBingxSpotLedgerResult(owner, { commissionAsset }); fails(result);
  });
  it.each(['BTC', 'BNB'])('does not reinterpret selling fee in %s', commissionAsset => {
    fails(makeBingxSpotLedgerResult(owner, { side: 'sell', commissionAsset }));
  });
  it.each(['feeCurrency', 'feeRate', 'rebate', 'netQty', 'fundingFee', 'contractSize', 'positionSide'])('refuses unknown economic field %s', key => {
    fails(editRaw(fixture(), raw => { raw[key] = '0'; }));
  });
  it.each(['price', 'qty', 'quoteQty'])('rejects nonpositive or lossy %s', key => {
    for (const value of ['0', '-1', '0.100000000000000001', '1e999', '1e-999']) {
      fails(editRaw(fixture(), raw => { raw[key] = value; }));
    }
  });
  it.each(['3003', '2997', '3000.0000002'])('does not mistake fee-adjusted or inconsistent total %s for gross', quoteQty => {
    const result = editRaw(fixture(), raw => { raw.quoteQty = quoteQty; }); result.records[0].cost = quoteQty; fails(result);
  });
  it.each(['01', '-1', '1.0', '1e3', '', '9'.repeat(257)])('rejects invalid native trade/order ID %s', id => {
    for (const field of ['id', 'orderId']) fails(editRaw(fixture(), raw => { raw[field] = id; }));
  });
  it('preserves all 256 native ID digits and hashes only ledger identity', () => {
    const result = fixture(), id = '9'.repeat(256);
    editRaw(result, raw => { raw.id = id; raw.orderId = id; });
    Object.assign(result.records[0], { id, orderId: id }); result.bingxEvidence!.pageTradeIds = [id];
    const tx = reviewCcxtSpotHistory(result).transactions[0];
    expect(tx.source).toMatchObject({ tradeId: id, orderId: id }); expect(tx.id).toMatch(/^[a-f0-9]{64}$/);
  });
  it.each(['0', String(Date.UTC(2008, 11, 31)), '9007199254740993', '8640000000000001', '1e12', '1700000000000.1', '01700000000000'])('rejects noncanonical or unsafe time %s', time => {
    expect(() => bingxRecordTimestamp({ time })).toThrow(DirectSpotLedgerError);
  });
  it('retains millisecond day boundaries and lets the result schema reject range changes', () => {
    const result = fixture();
    for (const time of [result.requestedRange.startTime, result.requestedRange.endTime]) {
      editRaw(result, raw => { raw.time = String(time); }); result.records[0].timestamp = time;
      expect(reviewCcxtSpotHistory(result).transactions[0].date.getTime()).toBe(time);
    }
    result.records[0].timestamp++; editRaw(result, raw => { raw.time = String(result.records[0].timestamp); }); fails(result);
  });
});

describe('BingX raw provenance and market evidence', () => {
  it.each(['/commissionAsset', '/isBuyer', '/isMaker', '/symbol', '/missing', '/commission/nested', '/01', 'commission', '/__proto__'])('refuses numeric pointer %s', pointer => {
    const result = fixture(); result.records[0].jsonNumberPaths.push(pointer); fails(result);
  });
  it('rejects duplicate pointers, malformed JSON, noncanonical JSON and nested data', () => {
    for (const rawJson of ['{', '[]', ` ${fixture().records[0].rawJson}`, '{"symbol":"BTC-USDT","symbol":"BTC-USDT"}', '{"__proto__":{"id":"1"}}']) {
      const result = fixture(); result.records[0].rawJson = rawJson; fails(result);
    }
    const result = fixture(); result.records[0].jsonNumberPaths.push('/id'); fails(result);
    fails(editRaw(fixture(), raw => { (raw as Record<string, unknown>).price = 30000; }));
  });
  it('enforces raw size and provenance bounds independently of the envelope', () => {
    const row = fixture().records[0];
    expect(() => bingxSpotSource({ ...row, rawJson: JSON.stringify({ value: 'x'.repeat(65_536) }) })).toThrow(DirectSpotLedgerError);
    expect(() => bingxSpotSource({ ...row, jsonNumberPaths: Array(2049).fill('/id') })).toThrow(DirectSpotLedgerError);
    expect(() => bingxSpotSource({ ...row, rawStatus: 'unavailable' })).toThrow(DirectSpotLedgerError);
  });
  it.each(['id', 'orderId', 'timestamp', 'symbol', 'side', 'price', 'amount', 'cost', 'fee', 'feeCurrency'])('cross-checks projected %s against native source', key => {
    const result = fixture(), row = result.records[0];
    if (key === 'fee') row.fees[0].cost = '0';
    else if (key === 'feeCurrency') row.fees[0].currency = 'USDT';
    else Object.assign(row, { [key]: key === 'timestamp' ? row.timestamp! + 1 : key === 'side' ? 'sell' : key === 'symbol' ? 'ETH/USDT' : '1' });
    fails(result);
  });
  it('keeps displayName, current offline status and blocked ordering flags separate from historical identity', () => {
    const result = editMarket(fixture(), market => { market.displayName = 'GOLD-USDT'; market.status = '30'; market.apiStateBuy = false; market.apiStateSell = false; market.maxMarketNotional = '-1'; });
    expect(bingxMarketProof(result)).toEqual({ symbol: 'BTC-USDT', base: 'BTC', quote: 'USDT' });
    expect(reviewCcxtSpotHistory(result).transactions[0].coin).toBe('BTC');
  });
  it('accepts the complete captured public XMR market with an inactive notional limit', () => {
    // Public /common/symbols on 2026-09-29; private fills remain synthetic.
    const result = makeBingxSpotLedgerResult(owner, { symbol: 'XMR/USDT' });
    const raw = { symbol: 'XMR-USDT', minQty: '0.03305', maxQty: '1983.33995', minNotional: '5', maxNotional: '100000',
      maxMarketNotional: '-1', status: '0', tickSize: '0.01', stepSize: '0.00001', apiStateSell: true, apiStateBuy: true,
      timeOnline: '1668153600000', offTime: '0', maintainTime: '0', displayName: 'XMR-USDT' };
    result.bingxEvidence!.market.rawJson = JSON.stringify(raw);
    expect(bingxMarketProof(result)).toEqual({ symbol: 'XMR-USDT', base: 'XMR', quote: 'USDT' });
  });
  it.each(['NVDAX', 'AAPLON', 'SLVON', 'SPCXX'])('keeps officially identified security %s raw-only', asset => {
    fails(makeBingxSpotLedgerResult(owner, { symbol: `${asset}/USDT` }));
    fails(makeBingxSpotLedgerResult(owner, { symbol: `BTC/${asset}`, side: 'sell' }));
    fails(makeBingxSpotLedgerResult(owner, { commission: '0', commissionAsset: asset }));
  });
  it.each(['BTC_USDT', 'btc-USDT', 'BTC-USDT-USD', 'BTC-BTC', 'BTC-USD', 'BTC-USDT\u200b'])('rejects public market identity %s', symbol => {
    fails(editMarket(fixture(), raw => { raw.symbol = symbol; }));
  });
  it.each(['tickSize', 'stepSize', 'status', 'apiStateBuy', 'apiStateSell', 'displayName'])('validates public field %s type', key => {
    fails(editMarket(fixture(), raw => { raw[key] = null; }));
  });
  it('does not accept unknown public economic fields or numeric display names', () => {
    fails(editMarket(fixture(), raw => { raw.contractSize = '1000'; }));
    const result = editMarket(fixture(), raw => { raw.displayName = '123'; }); result.bingxEvidence!.market.jsonNumberPaths.push('/displayName'); fails(result);
  });
  it('requires full canonical public source evidence', () => {
    for (const rawJson of [null, '{}', '[]', ' {}', '{"symbol":"BTC-USDT","symbol":"BTC-USDT"}']) {
      const result = fixture(); result.bingxEvidence!.market.rawJson = rawJson; fails(result);
    }
    const result = fixture(); result.bingxEvidence!.market.jsonNumberPaths.push('/tickSize'); fails(result);
  });
  it.each(['symbol', 'startTime', 'endTime', 'path', 'method', 'limit'])('binds the observed request %s', key => {
    const result = fixture(); Object.assign(result.bingxEvidence!.request, { [key]: key.endsWith('Time') ? 0 : key === 'limit' ? 99 : 'wrong' }); fails(result);
  });
  it.each(['account', 'permission', 'page-id', 'market-id', 'exchange'])('checks envelope %s before conversion', change => {
    const result = fixture(), evidence = result.bingxEvidence!;
    if (change === 'account') evidence.accountAfter.id = '2';
    if (change === 'permission') Object.assign(evidence, { permissionsBefore: ['1', '2'] });
    if (change === 'page-id') evidence.pageTradeIds[0] = '2';
    if (change === 'market-id') evidence.market.symbol = 'ETH-USDT';
    if (change === 'exchange') result.exchangeSlug = 'bitfinex';
    fails(result);
  });
  it('does not merge duplicate native IDs or accept rows outside the received page', () => {
    const result = fixture(); result.recordsReceived = 2; result.records.push({ ...result.records[0], row: 1 });
    result.bingxEvidence!.pageTradeIds.push(result.records[0].id!); fails(result);
    const other = fixture(); other.records[0].row = 1; fails(other);
  });
  it('uses verified UID across key rotation while separating accounts and native markets', () => {
    const first = reviewCcxtSpotHistory(fixture()).transactions[0], rotated = fixture(); rotated.credentialFingerprint = 'b'.repeat(64);
    const second = reviewCcxtSpotHistory(rotated).transactions[0];
    expect(second.id).toBe(first.id); expect(second.source?.accountId).toBe(first.source?.accountId);
    expect(dedupeParsedTransactions([first, second]).unique).toHaveLength(1);
    const account = reviewCcxtSpotHistory(makeBingxSpotLedgerResult(owner, { accountId: '2' })).transactions[0];
    const market = reviewCcxtSpotHistory(makeBingxSpotLedgerResult(owner, { symbol: 'ETH/USDT' })).transactions[0];
    expect(account.id).not.toBe(first.id); expect(market.id).not.toBe(first.id);
  });
});
