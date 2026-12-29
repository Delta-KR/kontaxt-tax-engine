import { describe, expect, it } from 'vitest';
import { bitvavoOrderSource, parseBitvavoSpotFill } from './bitvavo-spot-ledger';
import { DirectSpotLedgerError } from './spot-ledger-values';
import { spotHistoryResultSchema } from './spot-history';
import { syntheticBitvavoSpotHistory } from '@/lib/testing/bitvavo-spot-ledger-fixtures';

type Raw = Record<string, unknown>;
const owner = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
function sources() {
  const page = syntheticBitvavoSpotHistory(owner), row = page.records[0];
  const trade = JSON.parse(row.rawJson!) as Raw;
  const order = bitvavoOrderSource(row.orderEvidence) as Raw;
  return { page, row, trade, order, fill: (order.fills as Raw[])[0] };
}
function parse(trade: Raw, order: Raw, symbol = 'BTC/EUR') {
  return parseBitvavoSpotFill(trade, symbol, order);
}
function encoded(value: unknown, jsonNumberPaths: string[] = []) {
  return { rawJson: JSON.stringify(value), jsonNumberPaths };
}

describe('Bitvavo selected native fill joined to its parent order', () => {
  it('takes maker direction from the parent while retaining unchanged trade/order sources and derived gross', () => {
    const { trade, order } = sources(), before = structuredClone({ trade, order });
    expect(parse(trade, order)).toEqual({
      tradeId: trade.id, orderId: trade.orderId, time: Number(trade.timestamp),
      side: 'buy', price: '30000.00', amount: '0.10000000', cost: null,
      fee: '0.01000000', feeCurrency: 'EUR',
    });
    expect({ trade, order }).toEqual(before);
    expect(trade.side).toBe('sell');
  });
  it.each(['buy', 'sell'])('supports maker parent %s for both documented trade-side interpretations', side => {
    const { trade, order } = sources(); order.side = side;
    for (const reported of ['buy', 'sell']) {
      trade.side = reported;
      expect(parse(trade, order).side).toBe(side);
    }
  });
  it.each(['buy', 'sell'])('accepts matching taker %s and rejects a different parent direction', side => {
    const { trade, order, fill } = sources();
    trade.taker = fill.taker = true; trade.side = order.side = side;
    expect(parse(trade, order).side).toBe(side);
    order.side = side === 'buy' ? 'sell' : 'buy';
    expect(() => parse(trade, order)).toThrow(DirectSpotLedgerError);
  });
  it('joins the unique selected ID rather than the first fill or order totals', () => {
    const { trade, order, fill } = sources();
    order.fills = [
      { id: 'other-unsettled', timestamp: '1', amount: '999999', price: '7', taker: false, settled: false },
      { ...fill, id: 'other-rebate', amount: '50', fee: '-1' },
      fill,
    ];
    order.filledAmount = '12345.987654321'; order.filledAmountQuote = '9000';
    order.feePaid = '-0.99'; order.feeCurrency = 'BTC';
    expect(parse(trade, order)).toMatchObject({ amount: trade.amount, fee: trade.fee, feeCurrency: 'EUR' });
  });
  it('permits absent fee fields on a separate unsettled native fill', () => {
    const { trade, order, fill } = sources();
    const unsettled: Raw = { ...fill, id: 'pending-fill', settled: false };
    delete unsettled.fee; delete unsettled.feeCurrency;
    (order.fills as Raw[]).push(unsettled);
    const captured = bitvavoOrderSource(encoded(order, ['/created', '/updated', '/fills/0/timestamp', '/fills/1/timestamp'])) as Raw;
    expect(parse(trade, captured).tradeId).toBe(trade.id);
  });
  it('does not demand aggregate equality or order updated time after the selected fill', () => {
    const { trade, order } = sources();
    order.created = String(Number(trade.timestamp) + 10);
    order.updated = String(Number(trade.timestamp) - 4);
    order.filledAmount = '0'; order.filledAmountQuote = '0'; order.feePaid = '0';
    expect(parse(trade, order).time).toBe(Number(trade.timestamp));
  });
  it.each(['filled', 'partiallyFilled', 'canceled', 'expired'])('uses a settled fill on a %s parent', status => {
    const { trade, order } = sources(); order.status = status;
    expect(parse(trade, order).tradeId).toBe(trade.id);
  });
  it('accepts equivalent exact decimals without replacing native representations', () => {
    const { trade, order, fill } = sources();
    trade.price = '3e4'; fill.price = '30000'; trade.amount = '.1'; fill.amount = '0.100';
    trade.fee = '+0'; fill.fee = '0.000'; trade.feeCurrency = fill.feeCurrency = 'BTC';
    expect(parse(trade, order)).toMatchObject({ price: '3e4', amount: '.1', fee: '+0', feeCurrency: 'BTC' });
  });
  it('preserves long IDs and optional exact operator and nanosecond metadata', () => {
    const { trade, order, fill } = sources();
    trade.id = fill.id = '900719925474099312345'; trade.orderId = order.orderId = 'order-with_256-digits';
    trade.operatorId = order.operatorId = '9223372036854775807';
    order.createdNs = '1752139200000000000'; order.updatedNs = '1752139200000000123';
    expect(parse(trade, order).tradeId).toBe('900719925474099312345');
  });
  it.each(['id', 'orderId', 'timestamp', 'market', 'side', 'amount', 'price', 'taker', 'fee', 'feeCurrency', 'settled'])('requires trade %s', key => {
    const { trade, order } = sources(); delete trade[key];
    expect(() => parse(trade, order)).toThrow(DirectSpotLedgerError);
  });
  it.each(['orderId', 'market', 'side', 'status', 'fills'])('requires parent %s', key => {
    const { trade, order } = sources(); delete order[key];
    expect(() => parse(trade, order)).toThrow(DirectSpotLedgerError);
  });
  it.each(['id', 'timestamp', 'amount', 'price', 'taker', 'fee', 'feeCurrency', 'settled'])('requires joined fill %s', key => {
    const { trade, order, fill } = sources(); delete fill[key];
    expect(() => parse(trade, order)).toThrow(DirectSpotLedgerError);
  });
  it.each([
    ['orderId', 'different-order'], ['market', 'BTC-USD'], ['side', 'BUY'], ['side', null],
    ['status', 'new'], ['status', 'awaitingTrigger'], ['status', 'unknown'], ['fills', []], ['fills', null],
  ])('rejects mismatching parent %s=%j', (key, value) => {
    const { trade, order } = sources(); order[key] = value;
    expect(() => parse(trade, order)).toThrow(DirectSpotLedgerError);
  });
  it.each([
    ['id', 'different-fill'], ['timestamp', '1'], ['amount', '0.2'], ['price', '30001'],
    ['fee', '0.010001'], ['feeCurrency', 'BTC'], ['taker', true], ['taker', 'false'], ['settled', false], ['settled', 'true'],
  ])('rejects mismatching joined fill %s=%j', (key, value) => {
    const { trade, order, fill } = sources(); fill[key] = value;
    expect(() => parse(trade, order)).toThrow(DirectSpotLedgerError);
  });
  it('refuses two parent fills with the selected ID even when economic fields agree', () => {
    const { trade, order, fill } = sources(); (order.fills as Raw[]).push({ ...fill });
    expect(() => parse(trade, order)).toThrow(DirectSpotLedgerError);
  });
  it.each(['amount', 'price', 'fee'])('refuses lossy, negative or malformed %s even if both sources agree', key => {
    for (const value of ['-0.01', '0.10000000000000000001', '1e-9999', '1e9999', '1000000000000001', '0x10', '1,000', '', ' ', 'NaN', '1junk', 1, null, true]) {
      const { trade, order, fill } = sources(); trade[key] = fill[key] = value;
      expect(() => parse(trade, order), `${key}=${String(value)}`).toThrow(DirectSpotLedgerError);
    }
  });
  it.each(['amount', 'price'])('refuses zero %s', key => {
    const { trade, order, fill } = sources(); trade[key] = fill[key] = '0';
    expect(() => parse(trade, order)).toThrow(DirectSpotLedgerError);
  });
  it('refuses an inexact or overflowing derived gross despite individually exact source numbers', () => {
    const { trade, order, fill } = sources();
    trade.price = fill.price = '1.000000000000001'; trade.amount = fill.amount = '1.000000000000001';
    expect(() => parse(trade, order)).toThrow(DirectSpotLedgerError);
    trade.price = fill.price = '1e15'; trade.amount = fill.amount = '2';
    expect(() => parse(trade, order)).toThrow(DirectSpotLedgerError);
  });
  it.each(['1e12', '1000.0', '-1', '8640000000000001', '9007199254740993', '1'.repeat(17), 1, null])('refuses timestamp lexeme %j even if both sources agree', value => {
    const { trade, order, fill } = sources(); trade.timestamp = fill.timestamp = value;
    expect(() => parse(trade, order)).toThrow(DirectSpotLedgerError);
  });
  it.each([
    ['id', ''], ['id', 'a/b'], ['id', 'a'.repeat(257)], ['market', 'btc-eur'], ['market', 'BTC/EUR'],
    ['side', 'bid'], ['taker', 'false'], ['settled', false], ['settled', 'true'], ['feeCurrency', 'eur'],
    ['feeCurrency', ''], ['feeCurrency', 'BTC\n'], ['operatorId', '1e10'], ['clientOrderId', ''],
  ])('refuses unsupported trade %s=%j', (key, value) => {
    const { trade, order } = sources(); trade[key] = value;
    expect(() => parse(trade, order)).toThrow(DirectSpotLedgerError);
  });
  it.each(['BTC-EUR', 'btc/EUR', 'BTC/EUR:EUR', 'BTC/BTC', 'BTC/EUR/JUNK'])('refuses unsupported symbol %s', symbol => {
    const { trade, order } = sources(); expect(() => parse(trade, order, symbol)).toThrow(DirectSpotLedgerError);
  });
  it.each(['trade', 'order', 'fill'])('refuses undocumented fields on the %s', target => {
    const { trade, order, fill } = sources(); ({ trade, order, fill })[target as 'trade' | 'order' | 'fill'].funding = '0';
    expect(() => parse(trade, order)).toThrow(DirectSpotLedgerError);
  });
  it.each([null, [], 1, false, 'row', new Date(0)])('refuses non-native object %j', value => {
    const { trade, order } = sources();
    expect(() => parseBitvavoSpotFill(value, 'BTC/EUR', order)).toThrow(DirectSpotLedgerError);
    expect(() => parseBitvavoSpotFill(trade, 'BTC/EUR', value)).toThrow(DirectSpotLedgerError);
  });
  it.each([
    ['created', '1e12'], ['updated', '1.0'], ['createdNs', '1.1'], ['updatedNs', '1'.repeat(25)],
    ['filledAmount', '-1'], ['feePaid', '--1'], ['onHoldCurrency', 'eur'], ['visible', 'true'],
    ['postOnly', 1], ['disableMarketProtection', null], ['orderType', ''],
  ])('refuses malformed preserved parent %s=%j', (key, value) => {
    const { trade, order } = sources(); order[key] = value;
    expect(() => parse(trade, order)).toThrow(DirectSpotLedgerError);
  });
});

describe('Bitvavo parent source-number capture', () => {
  it('retains exact numeric text, pointer provenance and input without rewriting parent evidence', () => {
    const { row, order } = sources(), evidence = structuredClone(row.orderEvidence!);
    expect(bitvavoOrderSource(evidence)).toEqual(order);
    expect(evidence).toEqual(row.orderEvidence);
  });
  it('accepts exact int64/nanoseconds without conversion through Number', () => {
    const { order } = sources(); order.operatorId = '9223372036854775807'; order.createdNs = '1752139200000000001';
    expect(bitvavoOrderSource(encoded(order, ['/operatorId', '/createdNs']))).toMatchObject({
      operatorId: '9223372036854775807', createdNs: '1752139200000000001',
    });
  });
  it.each([undefined, { rawJson: '{', jsonNumberPaths: [] }, encoded(null), encoded([]), encoded('row'), encoded({ timestamp: 9007199254740992 })])('rejects missing, malformed or already coerced evidence %j', evidence => {
    expect(() => bitvavoOrderSource(evidence)).toThrow(DirectSpotLedgerError);
  });
  it.each([
    ['/created', '/created'], ['/missing'], ['/fills/99/timestamp'], ['/fills/00/timestamp'],
    ['/fills/-1/timestamp'], ['/fills/0'], ['/fills/0/settled'], ['/market'], ['/__proto__'],
    ['created'], ['/fills/0/timestamp/extra'], ['/fills/0/timestamp~1'],
  ].map(pointers => ({ pointers })))('rejects invalid JSON numeric pointers $pointers', ({ pointers }) => {
    const { order } = sources(); expect(() => bitvavoOrderSource(encoded(order, pointers))).toThrow(DirectSpotLedgerError);
  });
  it.each(['01', '+1', '1.', '.1', '1e', 'NaN', 'Infinity'])('rejects invalid JSON numeric token %s', value => {
    expect(() => bitvavoOrderSource(encoded({ created: value }, ['/created']))).toThrow(DirectSpotLedgerError);
  });
  it('rejects duplicate or noncanonical JSON and prototype pollution keys', () => {
    for (const rawJson of ['{"side":"buy","side":"sell"}', '{ "side": "buy" }', '{"__proto__":{}}', '{"constructor":"x"}', '{"fills":[{"prototype":"x"}]}']) {
      expect(() => bitvavoOrderSource({ rawJson, jsonNumberPaths: [] })).toThrow(DirectSpotLedgerError);
    }
  });
  it('bounds source bytes, generic tree nodes, depth, individual text and pointer count', () => {
    for (const value of [
      { fills: Array.from({ length: 1000 }, () => ({ id: 'x', a: '1', b: '1', c: '1', d: '1' })) },
      { fills: Array.from({ length: 350 }, () => ({ id: 'x'.repeat(200) })) },
      { fills: [{ a: { b: { c: 'x' } } }] }, { id: 'x'.repeat(257) }, { id: 'x\n' },
    ]) expect(() => bitvavoOrderSource(encoded(value))).toThrow(DirectSpotLedgerError);
    expect(() => bitvavoOrderSource(encoded({}, Array(2049).fill('/created')))).toThrow(DirectSpotLedgerError);
  });
  it('rejects nonstring pointer entries without leaking native input in its error', () => {
    const evidence = { rawJson: '{"secret":"do-not-expose"}', jsonNumberPaths: [null] };
    expect(() => bitvavoOrderSource(evidence as unknown as Parameters<typeof bitvavoOrderSource>[0])).toThrow(DirectSpotLedgerError);
    try { bitvavoOrderSource(evidence as unknown as Parameters<typeof bitvavoOrderSource>[0]); }
    catch (error) { expect(String(error)).not.toContain('do-not-expose'); }
  });
  it('provides a valid bounded synthetic page on the shared default date and custom market scope', () => {
    const { page } = sources();
    expect(spotHistoryResultSchema.safeParse(page).success).toBe(true);
    expect(page.scope.startDate).toBe('2026-09-08');
    const scoped = syntheticBitvavoSpotHistory(owner, { symbol: 'ETH/EUR', startDate: '2026-09-21' });
    expect(spotHistoryResultSchema.safeParse(scoped).success).toBe(true);
    expect(JSON.parse(scoped.records[0].rawJson!).market).toBe('ETH-EUR');
    expect(scoped.taxImport).toBe(false);
    expect(scoped.coverage).toBe('unverified');
  });
});
