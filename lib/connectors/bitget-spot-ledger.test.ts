import { describe, expect, it } from 'vitest';
import { syntheticBitgetLedgerHistory } from '@/lib/testing/bitget-spot-ledger-fixtures';
import { dedupeParsedTransactions } from '@/lib/engine/dedupe';
import { bitgetSpotLedgerResultSchema, reviewBitgetSpotHistory, toBitgetSpotLedgerResult, type BitgetSpotLedgerResult } from './bitget-spot-ledger';
import { DirectSpotLedgerError } from './spot-ledger-values';

type Raw = Record<string, unknown>;
const ownerId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const selected = ['orderId', 'symbol', 'side', 'orderType', 'execPrice', 'execQty', 'execValue', 'createdTime', 'updatedTime', 'feeDetail'];
const fixture = () => toBitgetSpotLedgerResult(syntheticBitgetLedgerHistory(ownerId));
const presence = (row: Raw, fields: string[]) => ({
  missingFields: fields.filter(key => !Object.hasOwn(row, key)), nullFields: fields.filter(key => row[key] === null),
});
// Re-project the native fields without the converter, so corruptions can be
// tested both in isolation and after the native/projection pair agree.
function native(result: BitgetSpotLedgerResult, change: (raw: Raw) => void, index = 0) {
  const row = result.records[index], raw = JSON.parse(row.rawJson) as Raw;
  change(raw);
  const projected: Raw = { ...row, execId: raw.execId, id: raw.execId, category: raw.category,
    sourceId: `bitget:${result.accountId}:UTA:SPOT:${raw.execId}`, rawJson: JSON.stringify(raw), ...presence(raw, selected) };
  for (const key of selected) projected[key] = raw[key] ?? null;
  if (Array.isArray(raw.feeDetail)) projected.feeDetail = raw.feeDetail.map(value => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
    const fee = value as Raw;
    return { feeCoin: fee.feeCoin ?? null, fee: fee.fee ?? null, ...presence(fee, ['feeCoin', 'fee']) };
  });
  result.records[index] = projected as BitgetSpotLedgerResult['records'][number];
}
function market(result: BitgetSpotLedgerResult, change: (raw: Raw) => void, index = 0) {
  const row = result.marketEvidence[index], raw = JSON.parse(row.rawJson) as Raw;
  change(raw);
  const projected: Raw = { ...row, rawJson: JSON.stringify(raw) };
  for (const key of ['symbol', 'category', 'baseCoin', 'quoteCoin', 'symbolType', 'isReality', 'isRwa']) {
    if (Object.hasOwn(raw, key)) projected[key] = raw[key]; else delete projected[key];
  }
  result.marketEvidence[index] = projected as BitgetSpotLedgerResult['marketEvidence'][number];
}
function failReview(result: unknown) { expect(() => reviewBitgetSpotHistory(result)).toThrow(DirectSpotLedgerError); }

describe('native Bitget UTA spot ledger economics', () => {
  it('retains the entire source envelope and reports quote gross independently of positive fees', () => {
    const raw = syntheticBitgetLedgerHistory(ownerId), before = structuredClone(raw);
    const result = toBitgetSpotLedgerResult(raw), reviewed = reviewBitgetSpotHistory(result);
    expect(raw).toEqual(before);
    expect(result).toEqual({ ...before, exchangeSlug: 'bitget', scope: { ...before.scope, symbol: 'ALL_SPOT' },
      records: before.records.map(row => ({ ...row, id: row.execId })) });
    expect(reviewed).toMatchObject({ exchange: 'Bitget', derivedGross: false, transactions: [{
      id: expect.stringMatching(/^[a-f0-9]{64}$/), date: new Date('2026-09-27T03:00:00Z'), type: 'BUY', coin: 'BTC',
      amount: 0.1, pricePerUnit: 30000, total: 3000, fee: 3, feeCurrency: 'USDT', quoteCurrency: 'USDT', exchange: 'Bitget',
      source: { kind: 'api', accountId: `bitget-uta:${raw.accountId}`, market: 'BTC/USDT',
        tradeId: '131111111111111111', orderId: '121111111111111111' },
    }] });
    expect(result.coverageBasis).toBe('unverified');
    expect(result).not.toHaveProperty('adapterVersion');
    expect(result).not.toHaveProperty('apiKey');
    expect(reviewed.transactions[0]).not.toHaveProperty('isSwap');
  });
  it.each(['buy', 'sell'])('uses native %s for both limit and market fills', side => {
    for (const orderType of ['limit', 'market']) {
      const result = fixture(); native(result, raw => { raw.side = side; raw.orderType = orderType; });
      expect(reviewBitgetSpotHistory(result).transactions[0].type).toBe(side === 'buy' ? 'BUY' : 'SELL');
    }
  });
  it.each(['BTC', 'USDT', 'BGB'])('retains explicit %s fee currency without changing quantity or applying a discount', feeCoin => {
    const result = fixture(); native(result, raw => { raw.feeDetail = [{ feeCoin, fee: '0.01000000' }]; });
    expect(reviewBitgetSpotHistory(result).transactions[0]).toMatchObject({ fee: 0.01, feeCurrency: feeCoin, amount: 0.1, total: 3000 });
  });
  it('accepts explicit zero expense with its source currency', () => {
    const result = fixture(); native(result, raw => { raw.feeDetail = [{ feeCoin: 'BTC', fee: '0' }]; });
    expect(reviewBitgetSpotHistory(result).transactions[0]).toMatchObject({ fee: 0, feeCurrency: 'BTC' });
  });
  it('joins multiple markets exactly and sorts actual fills by time', () => {
    const result = fixture(); result.records.push(structuredClone(result.records[0]));
    result.marketEvidence.push(structuredClone(result.marketEvidence[0]));
    native(result, raw => { raw.execId = '222'; raw.symbol = 'ETHBTC'; raw.side = 'sell'; raw.execPrice = '0.04';
      raw.execQty = '2'; raw.execValue = '0.08'; raw.createdTime = raw.updatedTime = String(result.requestedRange.startTime);
      raw.feeDetail = [{ feeCoin: 'ETH', fee: '0.0005' }]; }, 1);
    market(result, raw => { raw.symbol = 'ETHBTC'; raw.baseCoin = 'ETH'; raw.quoteCoin = 'BTC'; }, 1);
    const transactions = reviewBitgetSpotHistory(result).transactions;
    expect(transactions).toHaveLength(2);
    expect(transactions[0]).toMatchObject({ type: 'SELL', coin: 'ETH', quoteCurrency: 'BTC', isSwap: true, total: 0.08, source: { market: 'ETH/BTC', tradeId: '222' } });
    expect(transactions[1]).toMatchObject({ coin: 'BTC', quoteCurrency: 'USDT', total: 3000 });
  });
  it('uses the explicit market assets even when a native symbol has no concatenation convention', () => {
    const result = fixture(); native(result, raw => { raw.symbol = 'SPOT123'; }); market(result, raw => { raw.symbol = 'SPOT123'; });
    expect(reviewBitgetSpotHistory(result).transactions[0].source?.market).toBe('BTC/USDT');
  });
  it('accepts a reported rounded gross within both existing application tolerances', () => {
    const result = fixture(); native(result, raw => { raw.execPrice = '3.000000001'; raw.execQty = '1'; raw.execValue = '3.00000000'; });
    expect(reviewBitgetSpotHistory(result).transactions[0]).toMatchObject({ total: 3, pricePerUnit: 3.000000001 });
  });
  it('preserves a 64-digit native numeric ID and produces a deterministic 64-character ledger ID', () => {
    const result = fixture(), id = '9'.repeat(64); native(result, raw => { raw.execId = raw.orderId = id; });
    result.records[0].jsonNumberPaths = ['/execId', '/orderId', '/execQty', '/feeDetail/0/fee', '/createdTime', '/updatedTime'];
    const tx = reviewBitgetSpotHistory(result).transactions[0];
    expect(tx.id).toHaveLength(64); expect(tx.source).toMatchObject({ tradeId: id, orderId: id });
    expect(reviewBitgetSpotHistory(structuredClone(result)).transactions[0].id).toBe(tx.id);
  });
  it('deduplicates overlapping reads for one verified UID despite changed request metadata', () => {
    const one = fixture(), two = fixture(); two.requestedAt = two.fetchedAt = '2026-09-28T03:00:00.000Z';
    const a = reviewBitgetSpotHistory(one).transactions, b = reviewBitgetSpotHistory(two).transactions;
    expect(a[0].source?.accountId).toBe(b[0].source?.accountId);
    expect(dedupeParsedTransactions([...a, ...b])).toMatchObject({ unique: a, duplicates: 1, identityConflicts: 0 });
  });
  it('keeps different UID hashes separate even when their fill IDs and economics match', () => {
    const one = fixture(), two = fixture(); two.accountId = 'c'.repeat(64); native(two, () => undefined);
    const a = reviewBitgetSpotHistory(one).transactions, b = reviewBitgetSpotHistory(two).transactions;
    expect(a[0].id).not.toBe(b[0].id);
    expect(dedupeParsedTransactions([...a, ...b])).toMatchObject({ duplicates: 0, identityConflicts: 0 });
  });
  it('reports an economic identity conflict across separately reviewed reads', () => {
    const one = fixture(), two = fixture(); native(two, raw => { raw.feeDetail = [{ feeCoin: 'USDT', fee: '4' }]; });
    expect(dedupeParsedTransactions([...reviewBitgetSpotHistory(one).transactions, ...reviewBitgetSpotHistory(two).transactions]))
      .toMatchObject({ duplicates: 0, identityConflicts: 1 });
  });
  it('handles an empty returned page without claiming complete history', () => {
    const result = fixture(); result.records = []; result.marketEvidence = []; result.status = 'pages-returned'; result.stopReason = 'empty-page';
    expect(reviewBitgetSpotHistory(result)).toEqual({ exchange: 'Bitget', derivedGross: false, transactions: [] });
    expect(result.coverageBasis).toBe('unverified');
  });
});

describe('native fee and product boundaries', () => {
  it.each([
    undefined, null, [], [{ feeCoin: 'USDT', fee: '-3' }], [{ feeCoin: 'USDT', fee: '-0' }],
    [{ feeCoin: 'USDT', fee: null }], [{ feeCoin: 'USDT' }], [{ fee: '3' }], [{ feeCoin: '', fee: '0' }],
    [{ feeCoin: 'usdt', fee: '3' }], [{ feeCoin: 'USDT', fee: '0.10000000000000000001' }],
    [{ feeCoin: 'USDT', fee: '3', discount: '0.8' }],
    [{ feeCoin: 'USDT', fee: '3' }, { feeCoin: 'USDT', fee: '1' }],
    [{ feeCoin: 'USDT', fee: '3' }, { feeCoin: 'BGB', fee: '1' }],
    [{ feeCoin: 'USDT', fee: '3' }, { feeCoin: 'USDT', fee: '-1' }],
    [{ feeCoin: 'USDT', fee: '3' }, { feeCoin: 'USDT', fee: '0' }],
  ].map(fees => ({ fees })))('retains unsupported fee details $fees and refuses scalar conversion', ({ fees }) => {
    const result = fixture(); native(result, raw => { if (fees === undefined) delete raw.feeDetail; else raw.feeDetail = fees; });
    const before = structuredClone(result); failReview(result); expect(result).toEqual(before);
  });
  it.each(['PAXG', 'XAUT'])('recognizes the documented %s spot token with metal classification', base => {
    for (const isRwa of [undefined, 'NO', 'YES']) {
      const result = fixture(); native(result, raw => { raw.symbol = `${base}USDT`; });
      market(result, raw => { raw.symbol = `${base}USDT`; raw.baseCoin = base; raw.symbolType = 'metal';
        if (isRwa === undefined) delete raw.isRwa; else raw.isRwa = isRwa; });
      expect(reviewBitgetSpotHistory(result).transactions[0]).toMatchObject({ coin: base, source: { market: `${base}/USDT` } });
    }
  });
  it.each([
    ['symbolType', 'stock'], ['symbolType', 'commodity'], ['symbolType', 'metal'], ['symbolType', 'Crypto'],
    ['symbolType', null], ['symbolType', undefined], ['isReality', 'yes'], ['isReality', 'NO'], ['isReality', undefined],
    ['isRwa', 'YES'], ['isRwa', 'no'], ['category', 'MARGIN'], ['category', 'USDT-FUTURES'],
    ['baseCoin', 'btc'], ['quoteCoin', 'usdt'], ['quoteCoin', 'BTC'], ['baseCoin', ''], ['baseCoin', 'A'.repeat(17)],
    ['type', 'perpetual'], ['deliveryPeriod', 'this_quarter'], ['status', 1], ['pricePrecision', null],
  ])('rejects unsupported or contradictory native instrument %s=%j', (key, value) => {
    const result = fixture(); market(result, raw => { if (value === undefined) delete raw[key]; else raw[key] = value; }); failReview(result);
  });
  it('does not identify undocumented metals or Reality stock tokens by familiar symbols', () => {
    const result = fixture(); native(result, raw => { raw.symbol = 'GOLDUSDT'; });
    market(result, raw => { raw.baseCoin = 'GOLD'; raw.symbol = 'GOLDUSDT'; raw.symbolType = 'metal'; }); failReview(result);
    native(result, raw => { raw.symbol = 'PAXGUSDT'; }); market(result, raw => { raw.baseCoin = 'PAXG'; raw.symbol = 'PAXGUSDT'; raw.isReality = 'yes'; }); failReview(result);
  });
  it.each(['online', 'limit_open', 'limit_close', 'offline', 'restrictedAPI'])('does not turn present instrument status %s into a historical fill condition', status => {
    const result = fixture(); market(result, raw => { raw.status = status; raw.maxOrderQty = '0'; raw.maxPositionNum = '200';
      raw.maintainTime = ''; raw.maxProductOrderNum = '400'; raw.areaSymbol = 'YES'; raw.newOperationalNote = 'maintenance window'; });
    expect(reviewBitgetSpotHistory(result).transactions).toHaveLength(1);
  });
  it.each(['category', 'side', 'symbol', 'orderType', 'execId', 'orderId', 'execPrice', 'execQty', 'execValue', 'createdTime', 'updatedTime'])('requires native %s even when its selected projection also lacks it', key => {
    const result = fixture(); native(result, raw => { delete raw[key]; }); failReview(result);
  });
  it.each([
    ['category', 'spot'], ['category', 'MARGIN'], ['side', 'BUY'], ['side', 'bid'], ['symbol', 'btcusdt'], ['orderType', 'liquidation'],
    ['execId', '1e8'], ['orderId', ''], ['orderId', null], ['execId', '1'.repeat(65)], ['clientOid', 'with/slash'],
    ['tradeScope', 'unknown'], ['tradeScope', null], ['tradeSide', 'liquidation'], ['tradeSide', 'delivery'], ['tradeSide', null],
    ['execPnl', '0.001'], ['execPnl', '-0.001'], ['execPnl', null], ['isRPI', 'YES'], ['isRPI', true],
  ])('rejects unsupported native fill metadata %s=%j', (key, value) => {
    const result = fixture(); native(result, raw => { raw[key] = value; }); failReview(result);
  });
  it('accepts documented optional metadata without using it as amounts or side', () => {
    const result = fixture(); native(result, raw => { raw.tradeSide = 'close'; raw.tradeScope = 'maker'; raw.isRPI = 'yes'; raw.execPnl = '-0.000'; raw.clientOid = ''; });
    expect(reviewBitgetSpotHistory(result).transactions[0]).toMatchObject({ type: 'BUY', amount: 0.1, fee: 3 });
    native(result, raw => { for (const key of ['execLinkId', 'clientOid', 'tradeScope', 'tradeSide', 'execPnl', 'isRPI']) delete raw[key]; });
    expect(reviewBitgetSpotHistory(result).transactions).toHaveLength(1);
  });
  it.each(['discount', 'deduction', 'borrowAmount', 'isMargin', 'funding', 'execType', 'settlementAmount', 'feeDiscount'])('refuses unknown economic/product fill field %s', key => {
    const result = fixture(); native(result, raw => { raw[key] = '0'; }); failReview(result);
  });
});

describe('complete evidence join, precision and limits', () => {
  it.each(['execPrice', 'execQty', 'execValue'])('rejects lossy, invalid, negative and zero %s', key => {
    for (const value of ['0.10000000000000000001', '1000000000000001', '1e9999', '1e-9999', '-1', '0', 'NaN', 'Infinity', '', ' ', '0x10', '1,000', true, null, 1]) {
      const result = fixture(); native(result, raw => { raw[key] = value; }); failReview(result);
    }
  });
  it('rejects fee-netted or inconsistent quote value instead of replacing it with price times quantity', () => {
    for (const value of ['2997', '3003', '3000.0001', '0.1']) {
      const result = fixture(); native(result, raw => { raw.execValue = value; }); failReview(result);
    }
  });
  it.each(['createdTime', 'updatedTime'])('rejects unsupported timestamp encoding for %s', key => {
    for (const value of ['1790468400', '1.7904684e12', '1790468400000.0', '9007199254740993', '-1', '0', '8640000000000001', null, 1790478000000]) {
      const result = fixture(); native(result, raw => { raw[key] = value; }); failReview(result);
    }
  });
  it('rejects fill timestamps outside the request without truncating the row set', () => {
    for (const time of [fixture().requestedRange.startTime - 1, fixture().requestedRange.endTime + 1]) {
      const result = fixture(); native(result, raw => { raw.createdTime = raw.updatedTime = String(time); }); failReview(result);
    }
  });
  it('checks the source update time against its fill and the fetch observation', () => {
    const result = fixture(); native(result, raw => { raw.updatedTime = String(Number(raw.createdTime) - 1); }); failReview(result);
    native(result, raw => { raw.updatedTime = String(Date.parse(result.fetchedAt) + 1); }); failReview(result);
  });
  it.each(['id', 'execId', 'orderId', 'symbol', 'side', 'orderType', 'execPrice', 'execQty', 'execValue', 'createdTime', 'updatedTime', 'sourceId'])('rejects a tampered selected %s', key => {
    const result = fixture(); (result.records[0] as unknown as Raw)[key] = key === 'id' || key === 'execId' ? '999' : 'changed'; failReview(result);
  });
  it.each(['symbol', 'category', 'baseCoin', 'quoteCoin', 'symbolType', 'isReality', 'isRwa'])('rejects tampered market projection %s', key => {
    const result = fixture(); (result.marketEvidence[0] as unknown as Raw)[key] = 'changed'; failReview(result);
  });
  it('matches fee projections and missing/null distinctions exactly', () => {
    for (const change of [
      (r: BitgetSpotLedgerResult) => { r.records[0].feeDetail![0].fee = '4'; },
      (r: BitgetSpotLedgerResult) => { r.records[0].feeDetail![0].feeCoin = 'BGB'; },
      (r: BitgetSpotLedgerResult) => { r.records[0].missingFields = ['symbol']; },
      (r: BitgetSpotLedgerResult) => { r.records[0].nullFields = ['feeDetail']; },
      (r: BitgetSpotLedgerResult) => { r.records[0].feeDetail![0].missingFields = ['fee']; },
      (r: BitgetSpotLedgerResult) => { r.records[0].feeDetail![0].nullFields = ['fee']; },
    ]) { const result = fixture(); change(result); failReview(result); }
  });
  it.each([
    '[]', 'null', '{}', 'false', '{"execId":"1","execId":"2"}',
    '{"__proto__":{"polluted":true}}', '{"constructor":"x"}', '{"a":1}', '{"a":"line\\nend"}',
  ])('refuses malformed or ambiguous source %s', rawJson => {
    const result = fixture(); result.records[0].rawJson = rawJson; failReview(result);
    const instrument = fixture(); instrument.marketEvidence[0].rawJson = rawJson; failReview(instrument);
  });
  it.each([
    ['/missing'], ['/execId', '/execId'], ['/side'], ['execId'], ['/feeDetail/00/fee'], ['/feeDetail/1/fee'],
    ['/feeDetail'], ['/feeDetail/0/feeCoin'], ['/__proto__'], ['/execId/extra'],
  ].map(pointers => ({ pointers })))('refuses invalid native number pointers $pointers', ({ pointers }) => {
    const result = fixture(); result.records[0].jsonNumberPaths = pointers; failReview(result);
  });
  it('rejects whitespace-reserialized source and source-tree overflows', () => {
    const result = fixture(); result.records[0].rawJson = JSON.stringify(JSON.parse(result.records[0].rawJson), null, 2); failReview(result);
    const long = fixture(); market(long, raw => { raw.note = 'x'.repeat(257); }); failReview(long);
    const wide = fixture(); market(wide, raw => { raw.operationalMetadata = Array.from({ length: 4096 }, () => ''); }); failReview(wide);
    const deep = fixture(); market(deep, raw => { raw.operationalMetadata = [[[[[[['']]]]]]]; }); failReview(deep);
    const bytes = fixture(); bytes.records[0].rawJson = ' '.repeat(65_537); failReview(bytes);
  });
  it.each([
    ['sourceVersion', undefined], ['sourceVersion', 'bitget-classic'], ['numberEncoding', undefined], ['numberEncoding', 'ccxt'],
    ['coverageBasis', 'complete'], ['connectorValidation', 'verified'], ['accountId', 'uid123'], ['ownerId', 'owner'],
    ['marketEvidenceStatus', undefined], ['marketEvidenceStatus', 'unavailable'], ['marketEvidence', undefined],
    ['exchangeSlug', 'binance'], ['pagesRead', 0], ['pagesRead', 11], ['status', 'complete'], ['stopReason', 'limit-reached'],
    ['stopReason', 'cursor-repeated'], ['stopReason', 'empty-page'], ['requestedAt', '2026-09-27T02:00:00.000Z'],
    ['fetchedAt', '2026-09-27T02:00:00.000Z'],
  ])('rejects missing or inconsistent envelope %s=%j', (key, value) => {
    const result = fixture(); (result as unknown as Raw)[key] = value; failReview(result);
  });
  it('binds exact date boundaries, source account and full record count', () => {
    const range = fixture(); range.requestedRange.startTime++; failReview(range);
    const scope = fixture(); scope.scope.startDate = '2026-08-01'; failReview(scope);
    const account = fixture(); account.accountId = 'c'.repeat(64); failReview(account);
    const tooMany = fixture(); tooMany.records = Array.from({ length: 101 }, () => structuredClone(tooMany.records[0])); failReview(tooMany);
  });
  it('refuses duplicate/conflicting native IDs, duplicate markets and incomplete or extra market evidence', () => {
    const duplicate = fixture(); duplicate.records.push(structuredClone(duplicate.records[0])); failReview(duplicate);
    native(duplicate, raw => { raw.side = 'sell'; }, 1); failReview(duplicate);
    const duplicateMarket = fixture(); duplicateMarket.marketEvidence.push(structuredClone(duplicateMarket.marketEvidence[0])); failReview(duplicateMarket);
    const missingMarket = fixture(); missingMarket.marketEvidence = []; failReview(missingMarket);
    const extraMarket = fixture(); extraMarket.marketEvidence.push(structuredClone(extraMarket.marketEvidence[0]));
    market(extraMarket, raw => { raw.symbol = 'ETHUSDT'; raw.baseCoin = 'ETH'; }, 1); failReview(extraMarket);
  });
  it('refuses an older fee-sign regime even with otherwise valid historical scope', () => {
    const result = toBitgetSpotLedgerResult(syntheticBitgetLedgerHistory(ownerId, { startDate: '2026-03-10' })); failReview(result);
  });
  it('requires every original source property to fit the strict envelope, without silently stripping extras', () => {
    const raw = syntheticBitgetLedgerHistory(ownerId); (raw as unknown as Raw).newEconomicFlag = 'borrowed';
    expect(() => toBitgetSpotLedgerResult(raw)).toThrow(DirectSpotLedgerError);
    const result = fixture(); (result.records[0] as unknown as Raw).newSelectedFee = '1';
    expect(bitgetSpotLedgerResultSchema.safeParse(result).success).toBe(false);
  });
  it('does not overwrite unexpected source fields with common preview discriminants', () => {
    const raw = syntheticBitgetLedgerHistory(ownerId); (raw as unknown as Raw).exchangeSlug = 'other';
    expect(() => toBitgetSpotLedgerResult(raw)).toThrow(DirectSpotLedgerError);
    delete (raw as unknown as Raw).exchangeSlug; (raw.scope as unknown as Raw).symbol = 'BTCUSDT';
    expect(() => toBitgetSpotLedgerResult(raw)).toThrow(DirectSpotLedgerError);
    delete (raw.scope as unknown as Raw).symbol; (raw.records[0] as unknown as Raw).id = 'other';
    expect(() => toBitgetSpotLedgerResult(raw)).toThrow(DirectSpotLedgerError);
  });
  it('requires native capture on old raw results instead of manufacturing source evidence', () => {
    const raw = syntheticBitgetLedgerHistory(ownerId); delete raw.records[0].rawJson; delete raw.records[0].jsonNumberPaths;
    expect(() => toBitgetSpotLedgerResult(raw)).toThrow(DirectSpotLedgerError);
  });
  it('does not mutate a deeply frozen envelope', () => {
    const result = fixture();
    const freeze = (value: unknown): void => { if (value && typeof value === 'object') { for (const child of Object.values(value)) freeze(child); Object.freeze(value); } };
    freeze(result); expect(reviewBitgetSpotHistory(result).transactions).toHaveLength(1);
  });
});
