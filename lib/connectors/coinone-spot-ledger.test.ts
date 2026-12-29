import { describe, expect, it, vi } from 'vitest';
import { createHmac } from 'node:crypto';
import { syntheticCoinoneSpotLedgerHistory } from '@/lib/testing/coinone-spot-ledger-fixtures';
import { dedupeParsedTransactions } from '@/lib/engine/dedupe';
import { reviewCoinoneSpotHistory } from './coinone-spot-ledger';
import { coinoneSpotHistoryResultSchema } from './coinone-spot-history';
import { readCoinoneSpotHistoryRaw } from './coinone-spot-history.server';
import { DirectSpotLedgerError } from './spot-ledger-values';

const owner = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const fixture = () => syntheticCoinoneSpotLedgerHistory(owner);
const reject = (value: unknown) => expect(() => reviewCoinoneSpotHistory(value)).toThrow(DirectSpotLedgerError);
function changed(patch: Record<string, unknown>, sync = false) {
  const result = fixture(), row = result.records[0], raw = { ...JSON.parse(row.rawJson), ...patch };
  row.rawJson = JSON.stringify(raw);
  if (sync) Object.assign(row, {
    id: raw.trade_id, orderId: raw.order_id, timestamp: Number(raw.timestamp),
    side: typeof raw.is_ask === 'boolean' ? raw.is_ask ? 'sell' : 'buy' : null,
    price: raw.price, amount: raw.qty, fees: [{ currency: raw.fee_currency, cost: raw.fee }],
  });
  return result;
}

describe('Coinone native execution review', () => {
  it('preserves UUID identities, raw cost:null, and separate fees while explicitly deriving gross', () => {
    const source = fixture(), before = structuredClone(source);
    expect(coinoneSpotHistoryResultSchema.safeParse(source).success).toBe(true);
    expect(reviewCoinoneSpotHistory(source)).toMatchObject({ exchange: 'Coinone', derivedGross: true, transactions: [{
      id: 'coinone:BTC/KRW:0e2bb80f-1e4d-11e9-9ec7-00e04c3600d1', type: 'BUY', coin: 'BTC', amount: 0.001,
      pricePerUnit: 100000000, total: 100000, fee: 20, feeCurrency: 'KRW', quoteCurrency: 'KRW',
      source: { kind: 'api', market: 'BTC/KRW', accountId: `credential:${source.credentialFingerprint}`,
        tradeId: '0e2bb80f-1e4d-11e9-9ec7-00e04c3600d1', orderId: '0e30219d-1e4d-11e9-9ec7-00e04c3600d7' },
    }] });
    expect(source).toEqual(before); expect(source.records[0].cost).toBeNull();
  });
  it.each(['LIMIT', 'MARKET', 'STOP_LIMIT'])('maps explicit SELL on documented %s executions', order_type => {
    const tx = reviewCoinoneSpotHistory(changed({ order_type, is_ask: true, is_maker: false }, true)).transactions[0];
    expect(tx.type).toBe('SELL'); expect(tx.amount).toBe(0.001); expect(tx.total).toBe(100000);
  });
  it('preserves base-asset fees and explicit zero without deducting either from gross quantity', () => {
    expect(reviewCoinoneSpotHistory(changed({ fee_currency: 'BTC', fee: '0.0000002' }, true)).transactions[0])
      .toMatchObject({ amount: 0.001, total: 100000, fee: 0.0000002, feeCurrency: 'BTC' });
    expect(reviewCoinoneSpotHistory(changed({ fee: '0', fee_rate: '0' }, true)).transactions[0].fee).toBe(0);
  });
  it('does not replace an explicit fee using fee_rate, even when the reported amount differs', () => {
    const source = changed({ fee: '7', fee_rate: '0.002' }, true);
    expect(reviewCoinoneSpotHistory(source).transactions[0]).toMatchObject({ total: 100000, fee: 7 });
  });
  it('preserves safe string identifiers without mistaking UUID examples for a response requirement', () => {
    for (const trade_id of ['native-fill_ABC-123', '9007199254740993123', '00000000-0000-0000-0000-000000000000']) {
      const tx = reviewCoinoneSpotHistory(changed({ trade_id, order_id: 'native-order_123' }, true)).transactions[0];
      expect(tx.source).toMatchObject({ tradeId: trade_id, orderId: 'native-order_123' });
    }
  });
  it('does not require unused fee-rate metadata or round it through the ledger numeric type', () => {
    for (const fee_rate of [undefined, '0.00000000000000000000000123456789', '-0.0002']) {
      const source = changed({ fee_rate }, true), before = structuredClone(source);
      expect(reviewCoinoneSpotHistory(source).transactions[0]).toMatchObject({ fee: 20, feeCurrency: 'KRW' });
      expect(source).toEqual(before);
    }
  });
  it('derives decimal products exactly instead of multiplying floating-point operands', () => {
    const tx = reviewCoinoneSpotHistory(changed({ price: '0.1', qty: '0.2', fee: '0' }, true)).transactions[0];
    expect(tx.total).toBe(0.02); expect(tx.total).not.toBe(0.1 * 0.2);
    reject(changed({ price: '1.000000000000001', qty: '1.000000000000001' }, true));
    reject(changed({ price: '1000000000000000', qty: '10' }, true));
  });
  it('keeps individual partial fills of the same order distinct and uses account/market identity', () => {
    const source = fixture(), second = structuredClone(source.records[0]), raw = JSON.parse(second.rawJson);
    raw.trade_id = '0e2bb80f-1e4d-11e9-9ec7-00e04c3600d2';
    second.row = 1; second.id = raw.trade_id; second.rawJson = JSON.stringify(raw); source.records.push(second); source.recordsReceived = 2;
    expect(reviewCoinoneSpotHistory(source).transactions).toHaveLength(2);
    const otherAccount = fixture(); otherAccount.credentialFingerprint = 'b'.repeat(64);
    const a = reviewCoinoneSpotHistory(fixture()).transactions;
    const b = reviewCoinoneSpotHistory(otherAccount).transactions;
    const c = reviewCoinoneSpotHistory(syntheticCoinoneSpotLedgerHistory(owner, { symbol: 'ETH/KRW' })).transactions;
    const result = dedupeParsedTransactions([...a, ...b, ...c, ...a]);
    expect(result.unique).toHaveLength(3); expect(result.duplicates).toBe(1); expect(result.identityConflicts).toBe(0);
  });
  it.each(['trade_id', 'order_id', 'quote_currency', 'target_currency', 'order_type', 'is_ask', 'is_maker', 'price', 'qty', 'timestamp', 'fee', 'fee_currency'])
    ('requires native %s independently of normalized projections', key => reject(changed({ [key]: undefined })));
  it.each([
    { trade_id: '0e2bb80f-1e4d-11e9-9ec7-00e04c3600d2' }, { order_id: '0e30219d-1e4d-11e9-9ec7-00e04c3600d8' },
    { target_currency: 'ETH' }, { quote_currency: 'USDT' }, { is_ask: true }, { price: '100000001' }, { qty: '0.002' },
    { timestamp: String(Date.parse('2026-09-21T12:00:00.001+09:00')) }, { fee: '21' }, { fee_currency: 'BTC' },
  ])('rejects source/projection conflict %j', patch => reject(changed(patch)));
  it.each([
    { fee: null }, { fee_currency: null }, { fee: '-1' }, { fee_rate: false }, { fee_currency: 'krw' },
    { price: '0' }, { price: '-1' }, { qty: '0' }, { qty: '-0.001' }, { price: '1e999' }, { qty: '1e-999' },
    { fee: '1.00000000000000001' }, { qty: '0.00100000000000000001' }, { fee: '1junk' }, { fee_rate: '1junk' },
    { trade_id: 'native/id' }, { trade_id: 'native id' }, { order_id: '' }, { order_id: null },
    { trade_id: 'x'.repeat(49) }, { timestamp: '9007199254740992' }, { timestamp: '1.5' }, { timestamp: '1e12' },
    { order_type: 'STOP_MARKET' }, { is_ask: 'false' }, { is_maker: null }, { price: 100000000 }, { qty: 0.001 },
  ])('rejects unsupported native types or unsafe economic values %j', patch => reject(changed(patch, true)));
  it.each([{ cost: '100000' }, { net_qty: '0.0009998' }, { tradeId: 'other' }, { margin: true }, { fee: { currency: 'KRW', amount: '20' } }])
    ('refuses unknown raw contracts rather than inferring their semantics %j', patch => reject(changed(patch)));
  it('rejects rows outside the pinned period and a projected gross that the native endpoint never returned', () => {
    const source = fixture();
    for (const timestamp of [source.requestedRange.startTime - 1, source.requestedRange.endTime + 1, Date.parse(source.requestedAt) + 1])
      reject(changed({ timestamp: String(timestamp) }, true));
    reject({ ...source, records: [{ ...source.records[0], cost: '100000' }] });
  });
  it('requires the timestamp numeric token and native string economics without fabricated pointers', () => {
    for (const pointers of [[], ['/timestamp', '/timestamp'], ['/price', '/timestamp'], ['/trade_id', '/timestamp'], ['/timestamp', '/missing'], ['timestamp']]) {
      const source = fixture(); source.records[0].jsonNumberPaths = pointers; reject(source);
    }
    for (const rawJson of ['null', '[]', '{', '{"trade_id":"a","trade_id":"b"}', '{"__proto__":{}}']) {
      const source = fixture(); source.records[0].rawJson = rawJson; reject(source);
    }
  });
  it('returns no partial page when a duplicate identity or invalid final record appears', () => {
    const source = fixture(); source.records.push({ ...structuredClone(source.records[0]), row: 1 }); source.recordsReceived = 2;
    reject(source);
    const second = source.records[1], raw = JSON.parse(second.rawJson); raw.trade_id = '0e2bb80f-1e4d-11e9-9ec7-00e04c3600d2'; raw.fee = '-1';
    second.id = raw.trade_id; second.rawJson = JSON.stringify(raw);
    const before = structuredClone(source); reject(source); expect(source).toEqual(before);
  });
  it('keeps empty pages unverified and sanitizes malformed/oversized evidence errors', () => {
    const source = fixture(); source.records = []; source.recordsReceived = 0;
    expect(reviewCoinoneSpotHistory(source)).toMatchObject({ transactions: [], derivedGross: true });
    expect(source.coverage).toBe('unverified'); expect(source.taxImport).toBe(false);
    for (const input of [undefined, null, [], {}, 'x'.repeat(2 * 1024 * 1024 + 1)]) reject(input);
  });
});

describe('Coinone ledger fixture time contract', () => {
  it('observes complete previous days, including old history within a 90-day interval', () => {
    const now = Date.parse('2026-09-22T00:00:00+09:00');
    const source = syntheticCoinoneSpotLedgerHistory(owner, {}, now);
    expect(source.requestedRange.endTime).toBe(now - 1);
    expect(source.requestedAt).toBe(new Date(now).toISOString());
    expect(reviewCoinoneSpotHistory(source).transactions).toHaveLength(1);
    expect(reviewCoinoneSpotHistory(syntheticCoinoneSpotLedgerHistory(owner, { startDate: '2020-01-01', endDate: '2020-03-30' }, now)).transactions).toHaveLength(1);
  });
  it('does not create evidence for today, future dates or more than 90 days', () => {
    const now = Date.parse('2026-09-22T12:00:00+09:00');
    for (const scope of [{ startDate: '2026-09-22' }, { startDate: '2026-09-23' }, { startDate: '2020-01-01', endDate: '2020-03-31' }])
      expect(() => syntheticCoinoneSpotLedgerHistory(owner, scope, now)).toThrow();
  });
});

/** Inject every transport operation. No real key, network request or account. */
async function fromReader(patch: (raw: Record<string, unknown>) => void = () => {}) {
  const source = fixture(), raw = JSON.parse(source.records[0].rawJson) as Record<string, unknown>;
  raw.timestamp = source.records[0].timestamp; patch(raw);
  const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
    expect(String(input)).toBe('https://api.coinone.co.kr/v2.1/order/completed_orders');
    expect(init).toMatchObject({ method: 'POST', redirect: 'error', cache: 'no-store' });
    const headers = new Headers(init?.headers), payload = headers.get('X-COINONE-PAYLOAD')!;
    expect(Buffer.from(payload, 'base64').toString()).toBe(init?.body);
    expect(headers.get('X-COINONE-SIGNATURE')).toBe(createHmac('sha512', 'synthetic-coinone-secret').update(payload).digest('hex'));
    const body = JSON.parse(String(init?.body));
    expect(body).toEqual({ access_token: 'synthetic-coinone-key', nonce: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      quote_currency: 'KRW', target_currency: 'BTC', size: 100, from_ts: source.requestedRange.startTime, to_ts: source.requestedRange.endTime });
    return new Response(JSON.stringify({ result: 'success', error_code: '0', completed_orders: [raw] }), { headers: { 'content-type': 'application/json' } });
  });
  const result = await readCoinoneSpotHistoryRaw({ ...source.scope, ownerId: owner,
    credentials: { apiKey: 'synthetic-coinone-key', secret: 'synthetic-coinone-secret' }, readOnlyConfirmation: true },
    { fetch, now: () => Date.parse(source.fetchedAt), uuid: () => 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', requestBudget: async () => ({ ok: true }) });
  return { result, fetch };
}
describe('Coinone actual native reader to ledger', () => {
  it('retains native UUID/time types and raw cost while deriving only the accepted transaction gross', async () => {
    const { result, fetch } = await fromReader(), before = structuredClone(result);
    expect(fetch).toHaveBeenCalledTimes(1); expect(result.records[0].jsonNumberPaths).toEqual(['/timestamp']);
    expect(reviewCoinoneSpotHistory(result)).toMatchObject({ derivedGross: true, transactions: [{ total: 100000, fee: 20, feeCurrency: 'KRW' }] });
    expect(result).toEqual(before); expect(result.records[0].cost).toBeNull();
    expect(JSON.stringify(result)).not.toContain('synthetic-coinone');
  });
  it('keeps missing fees available as raw evidence without inventing a ledger fee', async () => {
    const { result } = await fromReader(raw => { delete raw.fee; delete raw.fee_currency; });
    expect(result.records[0].fees).toEqual([]); reject(result);
  });
  it('rejects a string clock that raw collection accepts but the native schema documents as a number', async () => {
    const { result } = await fromReader(raw => { raw.timestamp = String(raw.timestamp); });
    expect(result.records[0].jsonNumberPaths).toEqual([]); reject(result);
  });
  it('rejects numeric economic tokens even after lossless capture and accepts explicit SELL fees', async () => {
    const { result } = await fromReader(raw => { raw.price = 100000000; });
    expect(result.records[0].jsonNumberPaths).toContain('/price'); reject(result);
    const sell = (await fromReader(raw => { raw.is_ask = true; raw.order_type = 'MARKET'; raw.fee_currency = 'BTC'; raw.fee = '0.0000002'; })).result;
    expect(reviewCoinoneSpotHistory(sell).transactions[0]).toMatchObject({ type: 'SELL', amount: 0.001, fee: 0.0000002, feeCurrency: 'BTC' });
  });
});
