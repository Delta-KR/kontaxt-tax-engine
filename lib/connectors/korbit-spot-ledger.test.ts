import { describe, expect, it, vi } from 'vitest';
import { syntheticKorbitSpotHistory } from '@/lib/testing/korbit-spot-ledger-fixtures';
import { reviewKorbitSpotHistory } from './korbit-spot-ledger';
import { DirectSpotLedgerError } from './spot-ledger-values';
import { readLimitedSpotHistoryRaw } from './limited-spot-history.server';
import { limitedSpotHistoryResultSchema } from './limited-spot-history';
import { dedupeParsedTransactions } from '@/lib/engine/dedupe';

const owner = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const fixture = () => syntheticKorbitSpotHistory(owner);
function changed(patch: Record<string, unknown>, sync = false) {
  const result = fixture(), row = result.records[0], raw = { ...JSON.parse(row.rawJson), ...patch };
  row.rawJson = JSON.stringify(raw);
  if (sync) Object.assign(row, { id: raw.tradeId, orderId: raw.orderId, timestamp: Number(raw.tradedAt), side: raw.side,
    price: raw.price, amount: raw.qty, cost: raw.amt, fees: [{ currency: raw.feeCurrency, cost: raw.feeQty }] });
  return result;
}
const reject = (result: unknown) => expect(() => reviewKorbitSpotHistory(result)).toThrow(DirectSpotLedgerError);

describe('Korbit synthetic observation time', () => {
  it('keeps an early-morning current-day execution inside the observed partial range', () => {
    const now = Date.parse('2026-09-22T01:00:00+09:00');
    const source = syntheticKorbitSpotHistory(owner, {}, now);
    expect(source.requestedAt).toBe(new Date(now).toISOString());
    expect(source.rangeStatus).toBe('current-kst-day-partial');
    expect(source.records[0].timestamp).toBe(now - 1);
    expect(reviewKorbitSpotHistory(source).transactions).toHaveLength(1);
  });
  it('preserves a completed previous KST day within the real 36-hour window', () => {
    const source = syntheticKorbitSpotHistory(owner, {}, Date.parse('2026-09-23T06:00:00+09:00'));
    expect(source.rangeStatus).toBe('full-kst-days');
    expect(source.requestedRange.endTime).toBe(Date.parse('2026-09-22T23:59:59.999+09:00'));
    expect(reviewKorbitSpotHistory(source).transactions).toHaveLength(1);
  });
  it('refuses a historical day whose midnight falls outside the retention window', () => {
    expect(() => syntheticKorbitSpotHistory(owner, {}, Date.parse('2026-09-23T12:00:00.001+09:00'))).toThrow();
  });
});

describe('Korbit native execution review', () => {
  it('preserves exact IDs, reported gross and account scope without mutating the source currency', () => {
    const source = fixture(), before = structuredClone(source);
    expect(limitedSpotHistoryResultSchema.safeParse(source).success).toBe(true);
    expect(reviewKorbitSpotHistory(source)).toMatchObject({ exchange: 'Korbit', derivedGross: false, transactions: [{
      id: 'korbit:BTC/KRW:9007199254740993123', type: 'BUY', coin: 'BTC', amount: 0.001, pricePerUnit: 100000000,
      total: 100000, fee: 50, feeCurrency: 'KRW', quoteCurrency: 'KRW', source: { kind: 'api', market: 'BTC/KRW',
        accountId: `credential:${source.credentialFingerprint}`, tradeId: '9007199254740993123', orderId: '9007199254740993124' },
    }] });
    expect(source).toEqual(before);
    expect(source.records[0].fees[0].currency).toBe('krw');
  });
  it('keeps gross base quantity when the actual fee is paid in base, and accepts explicit zero fees', () => {
    expect(reviewKorbitSpotHistory(changed({ feeCurrency: 'btc', feeQty: '0.000001' }, true)).transactions[0])
      .toMatchObject({ amount: 0.001, total: 100000, fee: 0.000001, feeCurrency: 'BTC' });
    expect(reviewKorbitSpotHistory(changed({ side: 'sell', isTaker: false, feeQty: '0' }, true)).transactions[0])
      .toMatchObject({ type: 'SELL', amount: 0.001, total: 100000, fee: 0 });
  });
  it('uses market and credential account identity when native trade IDs repeat across scopes', () => {
    const a = reviewKorbitSpotHistory(fixture()).transactions;
    const market = reviewKorbitSpotHistory(syntheticKorbitSpotHistory(owner, { symbol: 'ETH/KRW' })).transactions;
    const account = reviewKorbitSpotHistory(syntheticKorbitSpotHistory(owner, { accountSeq: '2' })).transactions;
    const all = dedupeParsedTransactions([...a, ...market, ...account, ...a]);
    expect(all.unique).toHaveLength(3); expect(all.duplicates).toBe(1); expect(all.identityConflicts).toBe(0);
  });
  it('checks an optional echoed account selector against the pinned request', () => {
    const a = changed({ accountSeq: '1' }); a.records[0].jsonNumberPaths.push('/accountSeq');
    expect(reviewKorbitSpotHistory(a).transactions).toHaveLength(1);
    const wrong = changed({ accountSeq: '2' }); wrong.records[0].jsonNumberPaths.push('/accountSeq'); reject(wrong);
    reject(changed({ accountSeq: '1' }));
  });
  it.each(['symbol', 'tradeId', 'orderId', 'side', 'price', 'qty', 'amt', 'tradedAt', 'isTaker', 'feeQty', 'feeCurrency'])
    ('requires native %s independently of the projection', key => reject(changed({ [key]: undefined })));
  it.each([
    { tradeId: '9007199254740993125' }, { orderId: '9007199254740993125' }, { side: 'sell' },
    { price: '100000001' }, { qty: '0.002' }, { amt: '200000' }, { tradedAt: '1790024400001' },
    { feeQty: '51' }, { feeCurrency: 'btc' }, { symbol: 'eth_krw' },
  ])('rejects native/projection disagreement %j', patch => reject(changed(patch)));
  it.each([
    { feeQty: null }, { feeCurrency: null }, { feeQty: '-1' }, { feeCurrency: 'KRW' }, { feeCurrency: '' },
    { price: '0' }, { qty: '0' }, { qty: '-0.001' }, { amt: '0' }, { amt: '99950' },
    { feeQty: '1.00000000000000001' }, { qty: '0.00100000000000000001' }, { price: '1e999' },
    { amt: '1e-999' }, { feeQty: '1junk' }, { tradeId: '0' }, { tradeId: '1.5' },
    { tradeId: '1e3' }, { tradeId: '0'.repeat(20) }, { tradeId: '1'.repeat(41) },
    { orderId: '0' }, { tradedAt: '9007199254740992' }, { tradedAt: '1.5' }, { tradedAt: '1e12' },
    { side: 'short' }, { isTaker: 'true' }, { price: 100000000 }, { tradeId: 9007199254740992 },
  ])('rejects missing, non-native or nonrepresentable values %j', patch => reject(changed(patch, true)));
  it.each([{ feeRate: '0.0005' }, { netQty: '0.000999' }, { funds: {} }, { positionId: '1' }, { fee: '50' }])
    ('does not guess semantics for unreviewed extra fields %j', patch => reject(changed(patch)));
  it('rejects future/out-of-range raw clocks and a missing account scope', () => {
    const source = fixture();
    for (const tradedAt of [String(source.requestedRange.endTime + 1), String(source.requestedRange.startTime - 1)]) reject(changed({ tradedAt }, true));
    reject({ ...source, scope: { ...source.scope, accountSeq: undefined } });
    reject({ ...source, exchangeSlug: 'indodax' });
  });
  it('requires original numeric locations without accepting duplicates or fabricated pointers', () => {
    for (const pointers of [[], ['/tradeId', '/orderId'], ['/tradeId', '/orderId', '/tradedAt', '/tradedAt'],
      ['/tradeId', '/orderId', '/tradedAt', '/missing'], ['/tradeId', '/orderId', '/tradedAt', '/price'], ['tradeId']]) {
      const source = fixture(); source.records[0].jsonNumberPaths = pointers; reject(source);
    }
    for (const rawJson of ['null', '[]', '{', '{"tradeId":"1","tradeId":"2"}', '{"__proto__":{}}']) {
      const source = fixture(); source.records[0].rawJson = rawJson; reject(source);
    }
  });
  it('rejects the whole page on duplicate IDs or any invalid later fill', () => {
    const source = fixture(); source.recordsReceived = 2; source.records.push({ ...structuredClone(source.records[0]), row: 1 });
    reject(source);
    const second = source.records[1], raw = JSON.parse(second.rawJson); raw.tradeId = '9007199254740993125';
    second.id = raw.tradeId; second.rawJson = JSON.stringify(raw);
    expect(reviewKorbitSpotHistory(source).transactions).toHaveLength(2);
    raw.feeQty = '-1'; second.rawJson = JSON.stringify(raw);
    const before = structuredClone(source); reject(source); expect(source).toEqual(before);
  });
  it('keeps empty pages incomplete and does not invent transactions or fee defaults', () => {
    const source = fixture(); source.records = []; source.recordsReceived = 0;
    expect(reviewKorbitSpotHistory(source).transactions).toEqual([]);
    expect(source.coverage).toBe('unverified'); expect(source.taxImport).toBe(false);
    const noFee = fixture(); noFee.records[0].fees = []; reject(noFee);
  });
  it('returns only a sanitized contract error for malformed or oversized input', () => {
    for (const input of [undefined, null, [], {}, 'x'.repeat(2 * 1024 * 1024 + 1)]) reject(input);
  });
});

/** The actual native reader receives synthetic bytes through an injected
 * transport. It cannot issue a request to a provider in these tests. */
async function fromReader(patch: (raw: Record<string, unknown>) => void = () => {}, accountSeq = '1') {
  const fixture = syntheticKorbitSpotHistory(owner, { accountSeq });
  const raw = JSON.parse(fixture.records[0].rawJson) as Record<string, unknown>;
  patch(raw);
  // Reconstruct only documented numeric fields as native JSON number tokens,
  // without ever converting the two long identity strings through Number.
  let row = JSON.stringify(raw);
  for (const key of ['tradeId', 'orderId', 'tradedAt', 'accountSeq']) {
    const value = raw[key];
    if (typeof value === 'string' && /^[1-9]\d*$/.test(value)) row = row.replace(`"${key}":"${value}"`, `"${key}":${value}`);
  }
  const calls: { path: string; query: Record<string, string> }[] = [];
  const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname !== '/v2/myTrades') throw new Error('Unexpected synthetic route');
    const query = Object.fromEntries(url.searchParams); delete query.signature;
    calls.push({ path: url.pathname, query });
    expect(init?.method).toBe('GET'); expect(init?.redirect).toBe('error');
    return new Response(`{"success":true,"data":[${row}]}`, { headers: { 'content-type': 'application/json' } });
  });
  const result = await readLimitedSpotHistoryRaw({ ...fixture.scope, ownerId: owner,
    credentials: { apiKey: 'synthetic-korbit-key', secret: 'synthetic-korbit-secret' }, readOnlyConfirmation: true },
    { fetch, now: () => Date.parse(fixture.fetchedAt), requestBudget: async () => ({ ok: true }) });
  return { result, calls };
}
describe('Korbit actual native reader to review', () => {
  it('retains long numeric IDs and lowercase fee evidence while using pinned account and exact bounds', async () => {
    const { result, calls } = await fromReader(() => {}, '2');
    expect(calls).toHaveLength(1);
    expect(calls[0].query).toMatchObject({ symbol: 'btc_krw', accountSeq: '2', limit: '100',
      startTime: String(result.requestedRange.startTime), endTime: String(result.requestedRange.endTime + 1) });
    expect(result.records[0].jsonNumberPaths).toEqual(['/tradeId', '/orderId', '/tradedAt']);
    const tx = reviewKorbitSpotHistory(result).transactions[0];
    expect(tx.source).toMatchObject({ tradeId: '9007199254740993123', orderId: '9007199254740993124', market: 'BTC/KRW', accountId: `credential:${result.credentialFingerprint}` });
    expect(tx.total).toBe(100000); expect(tx.feeCurrency).toBe('KRW');
    expect(JSON.stringify(result)).not.toContain('synthetic-korbit');
  });
  it('keeps missing optional fees in raw results but refuses to invent them for the ledger', async () => {
    const { result } = await fromReader(raw => { delete raw.feeQty; delete raw.feeCurrency; });
    expect(result.records[0].fees).toEqual([]); reject(result);
  });
  it('rejects a source gross mismatch and preserves the source result for raw export', async () => {
    const { result } = await fromReader(raw => { raw.amt = '99950'; });
    expect(result.records[0].cost).toBe('99950');
    const before = structuredClone(result); reject(result); expect(result).toEqual(before);
  });
  it('keeps different account selectors in different credential identities', async () => {
    const first = (await fromReader()).result, second = (await fromReader(() => {}, '2')).result;
    expect(first.credentialFingerprint).not.toBe(second.credentialFingerprint);
    const rows = [first, second].flatMap(page => reviewKorbitSpotHistory(page).transactions);
    expect(dedupeParsedTransactions(rows).unique).toHaveLength(2);
  });
});
