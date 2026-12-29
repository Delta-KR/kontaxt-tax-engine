import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseWhitebitSpotFill } from './whitebit-spot-ledger';
import { DirectSpotLedgerError } from './spot-ledger-values';
import { reviewSpotLedgerRecords, spotLedgerSource } from './spot-ledger-records';
import { readSpotHistoryRaw, SpotHistoryReadError } from './spot-history.server';
import { spotHistoryResultSchema, type SpotHistoryResult } from './spot-history';
import { syntheticWhitebitSpotHistory } from '@/lib/testing/whitebit-spot-ledger-fixtures';

const OWNER = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const source = () => JSON.parse(syntheticWhitebitSpotHistory(OWNER).records[0].rawJson!) as Record<string, string>;
const review = (value: SpotHistoryResult) => {
  const result = spotHistoryResultSchema.parse(value);
  return reviewSpotLedgerRecords(result, (row, symbol) => parseWhitebitSpotFill(spotLedgerSource(row), symbol));
};
afterEach(() => { vi.unstubAllGlobals(); });

describe('WhiteBIT native spot execution economics', () => {
  it.each(['buy', 'sell'] as const)('preserves gross and explicit third-asset fee for %s', side => {
    const raw = { ...source(), side, id: '9007199254740993123', feeAsset: 'WBT' };
    const before = structuredClone(raw);
    expect(parseWhitebitSpotFill(raw, 'BTC/USDT')).toEqual({
      tradeId: raw.id, orderId: '654321', time: 1788836400123, side, price: '30000.00',
      amount: '0.10000000', cost: '3000.00000000', fee: '0.01000000', feeCurrency: 'WBT',
    });
    expect(raw).toEqual(before);
  });
  it.each(['1', '2'])('keeps own order direction independent of maker/taker role %s', role => {
    expect(parseWhitebitSpotFill({ ...source(), side: 'sell', role, fee: '0' }, 'BTC/USDT')).toMatchObject({ side: 'sell', fee: '0' });
  });
  it.each([
    ['1788836400', 1788836400000], ['1788836400.1', 1788836400100],
    ['1788836400.000999', 1788836400000], ['1788836400.123456', 1788836400123],
    ['1788836400.999999', 1788836400999],
  ])('floors native microseconds exactly: %s', (time, expected) => {
    expect(parseWhitebitSpotFill({ ...source(), time: String(time) }, 'BTC/USDT').time).toBe(expected);
  });
  it('does not require an optional custom order ID or invent a market echo', () => {
    const raw = source(); delete raw.clientOrderId;
    expect(parseWhitebitSpotFill(raw, 'BTC/USDT').tradeId).toBe(raw.id);
    expect(raw).not.toHaveProperty('market');
  });
  it.each(['id', 'orderId', 'time', 'side', 'role', 'amount', 'price', 'deal', 'fee', 'feeAsset'])('refuses missing %s', field => {
    const raw = source(); delete raw[field];
    expect(() => parseWhitebitSpotFill(raw, 'BTC/USDT')).toThrow(DirectSpotLedgerError);
  });
  it.each([
    { id: '0' }, { id: '-1' }, { id: '1.5' }, { id: '1e3' }, { orderId: 'order-1' }, { id: '1'.repeat(41) },
    { side: 'BUY' }, { side: 'short' }, { role: '0' }, { role: '3' }, { role: 'maker' },
    { time: '1e9' }, { time: '-1' }, { time: '1788836400.1234567' }, { time: '1788836400.' },
    { time: '8640000000001' }, { time: '1788836400Z' }, { time: '01788836400' },
    { fee: '-0.01' }, { fee: '1junk' }, { fee: '1.00000000000000001' }, { fee: '1e-400' },
    { feeAsset: '' }, { feeAsset: 'usdt' }, { feeAsset: 'USDT:USDT' },
    { price: '0' }, { amount: '0' }, { amount: '-0.1' }, { price: 'NaN' }, { price: '1e400' },
    { deal: '0' }, { deal: '2999.99' }, { deal: '3000.01' }, { clientOrderId: 'bad\nidentifier' },
    { feeRate: '0.001' }, { market: 'BTC_PERP' }, { positionId: '1' }, { funding: '0' },
  ])('refuses unsupported or inconsistent fields %j', mutation => {
    expect(() => parseWhitebitSpotFill({ ...source(), ...mutation }, 'BTC/USDT')).toThrow(DirectSpotLedgerError);
  });
  it.each([null, [], 'trade', 1, Object.create({ id: '1' }), { ...source(), fee: null }, { ...source(), time: 1788836400 }])('refuses non-source representations %j', raw => {
    expect(() => parseWhitebitSpotFill(raw, 'BTC/USDT')).toThrow(DirectSpotLedgerError);
  });
  it.each(['BTC/BTC', 'btc/USDT', 'BTC/USDT:USDT', 'BTC/USDT/USDC', 'BTC_PERP'])('refuses unsupported scope %s', symbol => {
    expect(() => parseWhitebitSpotFill(source(), symbol)).toThrow(DirectSpotLedgerError);
  });
  it('preserves native gross and source IDs through the shared review without mutation', () => {
    const result = syntheticWhitebitSpotHistory(OWNER), before = structuredClone(result);
    const converted = review(result);
    expect(converted.derivedGross).toBe(false);
    expect(converted.transactions[0]).toMatchObject({ exchange: 'WhiteBIT', type: 'BUY', amount: 0.1,
      total: 3000, fee: 0.01, feeCurrency: 'USDT', source: { kind: 'api', tradeId: '123456', orderId: '654321', market: 'BTC/USDT' } });
    expect(result).toEqual(before);
  });
  it.each(['id', 'orderId', 'timestamp', 'side', 'cost', 'price', 'amount', 'fees'] as const)('rejects projection tampering in %s', field => {
    const result = syntheticWhitebitSpotHistory(OWNER), row = result.records[0];
    if (field === 'timestamp') row.timestamp++;
    else if (field === 'side') row.side = 'sell';
    else if (field === 'fees') row.fees = [{ currency: 'BTC', cost: '0.01' }];
    else row[field] = '999';
    expect(() => review(result)).toThrow();
  });
  it('rejects duplicate native IDs and a malformed second row atomically', () => {
    for (const invalidFee of [false, true]) {
      const result = syntheticWhitebitSpotHistory(OWNER);
      const second = structuredClone(result.records[0]); second.row = 1;
      if (invalidFee) {
        const raw = JSON.parse(second.rawJson!); raw.id = '123457'; delete raw.feeAsset;
        second.id = raw.id; second.rawJson = JSON.stringify(raw);
      }
      result.records.push(second); result.recordsReceived++;
      const before = structuredClone(result);
      expect(() => review(result)).toThrow(DirectSpotLedgerError);
      expect(result).toEqual(before);
    }
  });
});

/** Real installed CJS markets + fetchMyTrades + parseTrade + source capture.
 * All HTTP is injected; unrelated endpoints and real global fetch fail. */
function transport(options: { market?: Record<string, unknown>; raw?: string } = {}) {
  const fixture = syntheticWhitebitSpotHistory(OWNER);
  let raw = fixture.records[0].rawJson!;
  for (const path of fixture.records[0].jsonNumberPaths) {
    const key = path.slice(1), value = source()[key];
    raw = raw.replace(`${JSON.stringify(key)}:${JSON.stringify(value)}`, `${JSON.stringify(key)}:${value}`);
  }
  const market = { name: 'BTC_USDT', stock: 'BTC', money: 'USDT', stockPrec: '8', moneyPrec: '2', feePrec: '8',
    makerFee: '0.1', takerFee: '0.1', minAmount: '0.00001', minTotal: '1', maxTotal: '1000000000',
    tradesEnabled: true, isCollateral: true, type: 'spot', isTradFiFutures: false, ...options.market };
  const requests: { path: string; method?: string; body?: Record<string, unknown> }[] = [];
  const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
    const url = new URL(String(input));
    requests.push({ path: url.pathname, method: init?.method, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    const body = url.hostname !== 'whitebit.com' ? null : url.pathname === '/api/v4/public/markets'
      ? JSON.stringify([market]) : url.pathname === '/api/v4/trade-account/executed-history'
        ? options.raw ?? `[${raw}]` : null;
    if (body === null) throw new Error('Unexpected synthetic WhiteBIT endpoint');
    return new Response(body, { headers: { 'content-type': 'application/json' } });
  });
  return { fixture, raw, requests, fetch, now: () => Date.parse(fixture.fetchedAt), requestBudget: async () => ({ ok: true }) };
}
async function actual(deps: ReturnType<typeof transport>) {
  vi.stubGlobal('fetch', () => { throw new Error('Unexpected real network'); });
  return readSpotHistoryRaw({ ...deps.fixture.scope, ownerId: OWNER,
    credentials: { apiKey: 'synthetic-whitebit-key', secret: 'synthetic-whitebit-secret' }, readOnlyConfirmation: true }, deps);
}

describe('WhiteBIT installed adapter and reader boundary', () => {
  it('binds explicit native spot scope, outgoing period and reported economics through shared review', async () => {
    const deps = transport(), result = await actual(deps), converted = review(result);
    expect(converted).toMatchObject({ exchange: 'WhiteBIT', derivedGross: false });
    expect(converted.transactions[0]).toMatchObject({ total: 3000, fee: 0.01, date: new Date(1788836400123) });
    expect(result.records[0].rawJson).toBe(deps.fixture.records[0].rawJson);
    expect(result.records[0].jsonNumberPaths).toEqual(['/id', '/orderId', '/time', '/role']);
    const body = deps.requests.find(item => item.path.endsWith('/executed-history'))!.body!;
    expect(body).toMatchObject({ market: 'BTC_USDT', limit: 100, offset: 0,
      startDate: Math.floor(result.requestedRange.startTime / 1000), endDate: Math.ceil(result.requestedRange.endTime / 1000) });
    expect(body).not.toHaveProperty('type'); expect(body).not.toHaveProperty('paginate');
    expect(result.providerTimeFilter).toBe('from-to-requested-unverified');
  });
  it.each([
    { type: 'unknown-product' }, { type: undefined }, { type: 'futures' }, { type: 'tradfiFutures' },
    { isTradFiFutures: true }, { stock: 'ETH' }, { money: 'EUR' }, { name: 'BTC_PERP' },
  ])('does not query fills for a mismatched native market %j', async market => {
    const deps = transport({ market });
    await expect(actual(deps)).rejects.toThrow(SpotHistoryReadError);
    expect(deps.requests.every(item => !item.path.endsWith('/executed-history'))).toBe(true);
  });
  it('preserves large numeric and string source IDs without using rounded ID fallbacks', async () => {
    for (const nativeNumber of [true, false]) {
      const deps = transport();
      const token = nativeNumber ? '9007199254740993123' : '"9007199254740993123"';
      const changed = transport({ raw: `[${deps.raw.replace('"id":123456', `"id":${token}`)}]` });
      const result = await actual(changed);
      expect(review(result).transactions[0].source?.tradeId).toBe('9007199254740993123');
      expect(result.records[0].jsonNumberPaths.includes('/id')).toBe(nativeNumber);
    }
  });
  it('keeps the whole raw page when review rejects a later unknown fee', async () => {
    const deps = transport(), malformed = deps.raw.replace('"id":123456', '"id":123457').replace(',"feeAsset":"USDT"', '');
    const result = await actual(transport({ raw: `[${deps.raw},${malformed}]` }));
    expect(result.records).toHaveLength(2);
    expect(() => review(result)).toThrow(DirectSpotLedgerError);
  });
});
