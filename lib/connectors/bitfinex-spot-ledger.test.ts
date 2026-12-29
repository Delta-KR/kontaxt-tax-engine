import { describe, expect, it } from 'vitest';
import { makeBitfinexSpotLedgerResult } from '@/lib/testing/bitfinex-spot-ledger-fixtures';
import { BITFINEX_CONFIG_KEYS, BITFINEX_TRADE_ID, bitfinexMarketProof, bitfinexTradeTimestamp, bitfinexTupleSource,
  parseBitfinexSpotFill, resolveBitfinexCurrency, resolveBitfinexMarket } from './bitfinex-spot-ledger';
import { reviewCcxtSpotHistory } from './ccxt-spot-ledger';
import { spotHistoryCsv, spotHistoryJson, spotHistoryResultSchema } from './spot-history';
import { DirectSpotLedgerError } from './spot-ledger-values';

const OWNER = '00000000-0000-4000-8000-000000000001';
const fixture = () => makeBitfinexSpotLedgerResult(OWNER);
type Result = ReturnType<typeof fixture>;
const tuple = (result = fixture()): unknown[] => JSON.parse(result.records[0].rawJson!);
const config = (result = fixture()): unknown[][] => JSON.parse(result.bitfinexEvidence!.market.rawJson);
const review = (result = fixture()) => reviewCcxtSpotHistory(result);
const reject = (result: Result) => expect(() => review(result)).toThrow(DirectSpotLedgerError);
function patch(index: number, value: unknown, result = fixture()): Result {
  const raw = tuple(result); raw[index] = value; result.records[0].rawJson = JSON.stringify(raw); return result;
}
function proof(data: unknown, result = fixture()): Result { result.bitfinexEvidence!.market.rawJson = JSON.stringify(data); return result; }
function changeId(id: string, result = fixture()): Result {
  patch(0, id, result); result.records[0].id = id; result.bitfinexEvidence!.pageTradeIds[0] = id; return result;
}

describe('Bitfinex native tuple execution and economics', () => {
  it.each(['buy', 'sell'] as const)('uses execution fields for %s without order-price substitution', side => {
    const result = makeBitfinexSpotLedgerResult(OWNER, { side }), output = review(result), tx = output.transactions[0];
    expect(spotHistoryResultSchema.safeParse(result).success).toBe(true);
    expect(output.derivedGross).toBe(true);
    expect(tx).toMatchObject({ exchange: 'Bitfinex', type: side.toUpperCase(), coin: 'BTC', amount: 0.1,
      pricePerUnit: 30000, total: 3000, fee: 1.5, feeCurrency: 'USD', quoteCurrency: 'USD' });
    expect(tuple(result)[7]).toBe('29900.00000000');
    expect(tx.id).toMatch(/^[a-f0-9]{64}$/);
    expect(tx.source).toMatchObject({ kind: 'api', market: 'BTC/USD', tradeId: tuple(result)[0], orderId: tuple(result)[3] });
  });
  it.each(['0', '-0', '0.00000000', '-0e-8', '-1.5', '-1e-18', '-0.10000000000000000'])('converts explicit signed debit/zero %s exactly', fee => {
    const result = makeBitfinexSpotLedgerResult(OWNER, { fee });
    expect(review(result).transactions[0].fee).toBe(Math.abs(Number(fee)));
    expect(tuple(result)[9]).toBe(fee);
  });
  it.each(['1.5', '1e-18', '-0.100000000000000001', '-1e-4000', '-1e4000', '', '+0', 'NaN', null])('retains unsupported native fee %j as raw evidence', fee => {
    const result = patch(9, fee), before = result.records[0].rawJson;
    reject(result); expect(result.records[0].rawJson).toBe(before);
  });
  it('does not infer a missing fee, actual fee currency, or trade amount', () => {
    for (const index of [4, 5, 9, 10]) reject(patch(index, null));
  });
  it.each(['UST', 'UDC', 'BTC', 'ETH', 'USD', 'EUR'])('uses exact native fee currency %s instead of the quote', native => {
    const result = makeBitfinexSpotLedgerResult(OWNER, { feeCurrency: native });
    expect(review(result).transactions[0].feeCurrency).toBe(({ UST: 'USDT', UDC: 'USDC' } as Record<string, string>)[native] ?? native);
    expect(tuple(result)[10]).toBe(native);
  });
  it.each(['DOG', 'IOT', 'UNKNOWN!', 'usd', '', null])('refuses unsupported or malformed fee currency %j', native => reject(patch(10, native)));
  it.each(['LIMIT', 'MARKET', 'STOP', 'STOP LIMIT', 'TRAILING STOP', 'FOK', 'IOC'])('accepts factual spot %s with and without EXCHANGE prefix', type => {
    for (const value of [type, `EXCHANGE ${type}`]) expect(review(patch(6, value)).transactions).toHaveLength(1);
  });
  it('allows the documented missing historical order type without inventing an economic mode', () => {
    const result = patch(6, null); expect(review(result).transactions).toHaveLength(1); expect(tuple(result)[6]).toBeNull();
  });
  it.each(['', 'limit', 'FUNDING', 'EXCHANGE EXCHANGE LIMIT', 'SWAP', true, 'LIMIT '])('refuses unknown non-null order type %j', type => reject(patch(6, type)));
  it.each([null, '0', '1e-1000', '9999999999999999999999999'])('does not confuse metadata order price %j with execution price', price => {
    const result = patch(7, price); if (price === null) result.records[0].jsonNumberPaths = result.records[0].jsonNumberPaths.filter(p => p !== '/7');
    expect(review(result).transactions[0].pricePerUnit).toBe(30000);
  });
  it.each([null, '1', '-1'])('accepts documented maker metadata %j without reversing account direction', maker => {
    const result = patch(8, maker); if (maker === null) result.records[0].jsonNumberPaths = result.records[0].jsonNumberPaths.filter(p => p !== '/8');
    expect(review(result).transactions[0].type).toBe('BUY');
  });
  it.each(['0', true, '2'])('refuses undocumented maker value %j', value => reject(patch(8, value)));
  it('preserves optional CID and trailing null placeholders or their omission', () => {
    for (const raw of [tuple().slice(0, 11), [...tuple(), null, null], [...tuple().slice(0, 11), '9'.repeat(256)]]) {
      const result = fixture(); result.records[0].rawJson = JSON.stringify(raw);
      expect(review(result).transactions).toHaveLength(1); expect(tuple(result)).toEqual(raw);
    }
  });
  it.each(['0', '2', false, {}, []])('refuses unknown non-null tuple extension %j', extra => {
    const result = fixture(); result.records[0].rawJson = JSON.stringify([...tuple(result), extra]); reject(result);
  });
  it.each(['0', '-0', '-0.0', '0e4', '1e-4000', '0.100000000000000001', true, null])('rejects zero/unrepresentable/malformed amount %j', amount => reject(patch(4, amount)));
  it.each(['0', '-1', '1e-4000', '0.100000000000000001', true, null])('rejects unsafe execution price %j', price => reject(patch(5, price)));
});

describe('Bitfinex native identity, provenance, and chronology', () => {
  it.each(['0', '1', '9007199254740993', '9'.repeat(256)])('keeps exact native ID %s beyond Number precision', id => {
    expect(BITFINEX_TRADE_ID.test(id)).toBe(true);
    const tx = review(changeId(id)).transactions[0]; expect(tx.source?.tradeId).toBe(id); expect(tx.id).toHaveLength(64);
  });
  it.each(['', '-1', '+1', '01', '1.0', '1e3', ' 1', '9'.repeat(257)])('rejects noncanonical ID %j', id => {
    expect(BITFINEX_TRADE_ID.test(id)).toBe(false); reject(changeId(id));
  });
  it.each([null, '01', '-1', '1e3', 123])('requires an exact order ID %j', id => reject(patch(3, id)));
  it.each([null, '0', '01', '1.1', '1e12', '-1', '9'.repeat(256), 1790000000000])('rejects unsafe timestamp %j', value => {
    expect(() => bitfinexTradeTimestamp(tuple(patch(2, value)))).toThrow(DirectSpotLedgerError);
  });
  it('accepts the last requested millisecond and rejects time outside the selected range', () => {
    const result = fixture(), end = result.requestedRange.endTime; patch(2, String(end), result); result.records[0].timestamp = end;
    expect(review(result).transactions[0].date.getTime()).toBe(end);
    for (const timestamp of [result.requestedRange.startTime - 1, end + 1]) {
      const other = patch(2, String(timestamp)); other.records[0].timestamp = timestamp; reject(other);
    }
  });
  it.each([' ', '\n', '{}', '[1]', '{"__proto__":null}', '["1",{"x":"2"}]'])('rejects noncanonical or nonflat raw JSON %j', rawJson => {
    const result = fixture(); result.records[0].rawJson = rawJson; reject(result);
  });
  it.each(['/00', '/01', '/-1', '/1', '/6', '/10', '/12', '/0/x', '/__proto__', '/2~1x', '', '0'])('rejects invalid numeric pointer %j', path => {
    const result = fixture(); result.records[0].jsonNumberPaths = [path]; reject(result);
  });
  it('rejects duplicate pointers, numeric raw tokens, missing raw, and numeric provenance over null', () => {
    const a = fixture(); a.records[0].jsonNumberPaths.push('/0'); reject(a);
    reject(patch(0, 9007199254740992));
    const b = fixture(); b.records[0].rawStatus = 'unavailable'; b.records[0].rawJson = null; reject(b);
    const c = fixture(); c.records[0].jsonNumberPaths.push('/11'); reject(c);
  });
  it('rejects oversized tuples and strings before economic promotion', () => {
    const a = fixture(); a.records[0].rawJson = JSON.stringify([...tuple(), ...Array(4096).fill(null)]); reject(a);
    const b = patch(11, '1'.repeat(65_536)); reject(b);
  });
  it.each(['id', 'orderId', 'timestamp', 'symbol', 'side', 'price', 'amount', 'cost', 'fee', 'feeCurrency'] as const)('binds the %s projection to the original tuple', field => {
    const result = fixture(), row = result.records[0];
    if (field === 'timestamp') row.timestamp += 1;
    else if (field === 'fee') row.fees[0].cost = '2';
    else if (field === 'feeCurrency') row.fees[0].currency = 'USDT';
    else if (field === 'side') row.side = 'sell';
    else if (field === 'symbol') row.symbol = 'ETH/USD';
    else row[field] = '123';
    reject(result);
  });
  it('binds complete page IDs and rejects duplicates without losing rows', () => {
    const result = fixture(); result.recordsReceived = 2; result.records.push({ ...result.records[0], row: 1 });
    result.bitfinexEvidence!.pageTradeIds.push(result.records[0].id!); reject(result);
    const changed = fixture(); changed.bitfinexEvidence!.pageTradeIds[0] = '2'; reject(changed);
  });
  it('keeps the same account identity across API keys and distinguishes other accounts and markets', () => {
    const a = fixture(), b = fixture(), c = makeBitfinexSpotLedgerResult(OWNER, { accountId: '2' }), d = makeBitfinexSpotLedgerResult(OWNER, { symbol: 'ETH/USD' });
    b.credentialFingerprint = 'b'.repeat(64);
    expect(review(a).transactions[0]).toEqual(review(b).transactions[0]);
    expect(new Set([a,c,d].map(r => review(r).transactions[0].id)).size).toBe(3);
    expect(review(a).transactions[0].source?.accountId).toMatch(/^bitfinex-account:[a-f0-9]{64}$/);
  });
});

describe('Bitfinex native config evidence and asset units', () => {
  it.each(['BTC/USD', 'ETH/USDT', 'SOL/USDC', 'AAVE/USD', 'DOGE/USD', 'LTC/BTC', 'XAUT/USDT'])('supports proven native asset scope %s without a narrow coin allowlist', symbol => {
    const result = makeBitfinexSpotLedgerResult(OWNER, { symbol }); expect(review(result).transactions[0].source?.market).toBe(symbol);
    const market = bitfinexMarketProof(result); expect(`${market.canonicalBase}/${market.canonicalQuote}`).toBe(symbol);
    expect(market.id).toBe(tuple(result)[1]);
  });
  it.each(['MDOGE/USD', 'IOTA/USD', 'BTC/MDOGE', 'BTC/IOTA'])('preserves but does not relabel an unproven amount unit in %s', symbol => {
    const result = makeBitfinexSpotLedgerResult(OWNER, { symbol }), before = JSON.stringify(result);
    expect(resolveBitfinexMarket(config(result), symbol).id).toBe(tuple(result)[1]); reject(result); expect(JSON.stringify(result)).toBe(before);
  });
  it('rejects declared units in base, quote and unrelated fee currency without blocking unrelated rows', () => {
    for (const unit of ['BTC', 'USD', 'ETH']) {
      const result = makeBitfinexSpotLedgerResult(OWNER, { feeCurrency: unit === 'ETH' ? 'ETH' : 'USD' }), data = config(result);
      data[4].push([unit, 'm|milliunit']); proof(data, result); reject(result);
    }
    const result = fixture(), data = config(result); data[4].push(['ETH', 'm|milliunit']); expect(review(proof(data, result)).transactions).toHaveLength(1);
  });
  it('requires actual symbol-map proof for UST and UDC canonical aliases', () => {
    for (const symbol of ['BTC/USDT', 'BTC/USDC']) {
      const result = makeBitfinexSpotLedgerResult(OWNER, { symbol }), data = config(result); data[3] = []; reject(proof(data, result));
    }
  });
  it('uses literal asset identity without arbitrary suffix parsing or namespace guesses', () => {
    const result = makeBitfinexSpotLedgerResult(OWNER, { symbol: 'AAVE/USDT' });
    expect(bitfinexMarketProof(result).id).toBe('tAAVE:UST');
    const data = config(result); data[0] = ['AAVEUST']; reject(proof(data, result));
  });
  it.each([1, 2])('rejects selected native pairs also classified in config group %i', group => {
    const data = config(); data[group].push('BTCUSD'); reject(proof(data));
  });
  it('refuses ambiguous canonical joins instead of picking the first matching native pair', () => {
    const result = makeBitfinexSpotLedgerResult(OWNER, { symbol: 'BTC/USDT' }), data = config(result);
    data[0].push('BTC:USDT'); reject(proof(data, result));
  });
  it.each([0, 1, 2, 3, 4])('rejects malformed/duplicate config group %i', group => {
    const a = config(); a[group] = [null]; reject(proof(a));
    const b = config(); b[group].push(b[group][0]); reject(proof(b));
  });
  it.each(['config', 'symbol', 'path', 'startTime', 'endTime', 'limit', 'sort'] as const)('binds market/request proof field %s', field => {
    const result = fixture(), evidence = result.bitfinexEvidence!;
    if (field === 'config') Object.assign(evidence.market, { config: BITFINEX_CONFIG_KEYS + ',pub:list:pair:margin' });
    else if (field === 'symbol') evidence.request.symbol = 'tETHUSD';
    else if (field === 'path') evidence.request.path = '/v2/auth/r/trades/tETHUSD/hist';
    else Object.assign(evidence.request, { [field]: 1 });
    reject(result);
  });
  it('rejects malformed public numeric provenance, extra config groups and missing evidence', () => {
    const a = fixture(); a.bitfinexEvidence!.market.jsonNumberPaths = ['/0/0']; reject(a);
    const b = config(); b.push([]); reject(proof(b));
    const c = fixture(); delete c.bitfinexEvidence; reject(c);
  });
  it('does not impose the per-row 64KiB cap on the bounded full public config', () => {
    const data = config(); data[0].push(...Array.from({ length: 6000 }, (_, i) => `COIN${i}:USD`));
    const result = proof(data); expect(result.bitfinexEvidence!.market.rawJson.length).toBeGreaterThan(65_536);
    expect(review(result).transactions).toHaveLength(1);
  });
  it('keeps raw aliases distinct from canonical fee projection', () => {
    const result = makeBitfinexSpotLedgerResult(OWNER, { symbol: 'BTC/USDT', feeCurrency: 'UDC' });
    const market = resolveBitfinexMarket(config(result), result.scope.symbol);
    expect(market.quote).toBe('UST'); expect(market.canonicalQuote).toBe('USDT');
    expect(resolveBitfinexCurrency(market, 'UDC')).toBe('USDC');
    expect(parseBitfinexSpotFill(bitfinexTupleSource(result.records[0]), market).feeCurrency).toBe('USDC');
  });
});

describe('Bitfinex account proof and raw exports', () => {
  it.each(['account', 'paper', 'writable', 'no-read', 'changed-permission', 'duplicate-scope', 'missing-permissions'] as const)('refuses %s evidence before ledger promotion', kind => {
    const result = fixture(), evidence = result.bitfinexEvidence!;
    if (kind === 'account') evidence.accountAfter.id = '2';
    if (kind === 'paper') Object.assign(evidence.accountBefore, { paperTrading: true });
    if (kind === 'writable') Object.assign(evidence.permissionsBefore[0], { 2: '1' });
    if (kind === 'no-read') for (const rows of [evidence.permissionsBefore, evidence.permissionsAfter]) for (const row of rows) row[1] = '0';
    if (kind === 'changed-permission') evidence.permissionsAfter[0][1] = '0';
    if (kind === 'duplicate-scope') evidence.permissionsBefore.push([...evidence.permissionsBefore[0]]);
    if (kind === 'missing-permissions') evidence.permissionsAfter = [];
    reject(result);
  });
  it('does not require an undocumented permission scope count, order, or borrowed certificate', () => {
    const result = fixture(), evidence = result.bitfinexEvidence!;
    evidence.permissionsBefore = [['custom_scope', '1', '0']]; evidence.permissionsAfter = [['custom_scope', '1', '0']];
    expect(review(result).transactions).toHaveLength(1);
    const reordered = fixture(); reordered.bitfinexEvidence!.permissionsAfter.reverse(); expect(review(reordered).transactions).toHaveLength(1);
  });
  it('exports original tuple/decimal pointers, full public config and pre/post proof without normalizing originals', () => {
    const result = makeBitfinexSpotLedgerResult(OWNER, { side: 'sell', symbol: 'BTC/USDT', feeCurrency: 'UDC' });
    const original = JSON.stringify(result); const json = spotHistoryJson(result), csv = spotHistoryCsv(result);
    expect(JSON.parse(json)).toEqual(result); expect(JSON.stringify(result)).toBe(original);
    for (const value of ['bitfinex_evidence', 'tBTCUST', '-0.10000000', '-1.5', 'UDC', '/9']) expect(csv).toContain(value);
    expect(review(result).transactions[0]).toMatchObject({ quoteCurrency: 'USDT', feeCurrency: 'USDC', amount: 0.1, fee: 1.5 });
  });
});
