import { describe, expect, it, vi } from 'vitest';
import { parseBitoproSpotFill } from './bitopro-spot-ledger';
import { DirectSpotLedgerError } from './spot-ledger-values';
import { readSpotHistoryRaw, SpotHistoryReadError } from './spot-history.server';
import { spotHistoryResultSchema } from './spot-history';
import { syntheticBitoproSpotHistory } from '@/lib/testing/bitopro-spot-ledger-fixtures';

const OWNER = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
function source() { return JSON.parse(syntheticBitoproSpotHistory(OWNER).records[0].rawJson!) as Record<string, unknown>; }

describe('BitoPro native spot fill contract', () => {
  it.each(['BUY', 'SELL'] as const)('preserves native gross, explicit third-token fee and long IDs for %s', action => {
    const raw = { ...source(), action, tradeId: '900719925474099312345', feeSymbol: 'BITO' };
    expect(parseBitoproSpotFill(raw, 'BTC/USDT')).toEqual({
      tradeId: raw.tradeId, orderId: '654321', time: 1788836400000, side: action === 'BUY' ? 'buy' : 'sell',
      price: '30000.00', amount: '0.10000000', cost: '3000.00000000', fee: '0.01000000', feeCurrency: 'BITO',
    });
  });
  it('uses the successor timestamp and permits an exact optional path-pair match', () => {
    const raw = source(); delete raw.timestamp;
    expect(parseBitoproSpotFill({ ...raw, pair: 'btc_usdt', fee: '0' }, 'BTC/USDT')).toMatchObject({ time: Number(raw.createdTimestamp), fee: '0' });
  });
  it('preserves a reported quote within the existing gross consistency tolerance', () => {
    expect(parseBitoproSpotFill({ ...source(), price: '1.234567891', baseAmount: '1', quoteAmount: '1.23456789' }, 'BTC/USDT').cost).toBe('1.23456789');
  });
  it.each(['tradeId', 'orderId', 'action', 'price', 'baseAmount', 'quoteAmount', 'fee', 'feeSymbol', 'createdTimestamp'])('refuses missing %s instead of synthesizing it', field => {
    const raw = source(); delete raw[field];
    expect(() => parseBitoproSpotFill(raw, 'BTC/USDT')).toThrow(DirectSpotLedgerError);
  });
  it.each([
    { tradeId: '0' }, { tradeId: '1.0' }, { orderId: 'order-1' },
    { action: 'sell' }, { action: 'SHORT' }, { pair: 'eth_usdt' }, { pair: null },
    { feeSymbol: '' }, { feeSymbol: 'usdt' }, { fee: '-0.01' }, { fee: null },
    { price: '0' }, { baseAmount: '0' }, { baseAmount: '-0.1' }, { quoteAmount: '0' },
    { quoteAmount: '3000.01' }, { quoteAmount: '2999.99' }, { price: '30000junk' },
    { fee: '1.00000000000000001' }, { quoteAmount: '1e400' },
    { timestamp: '1788836400001' }, { createdTimestamp: '1788836400000.1' },
    { createdTimestamp: '1e12' }, { createdTimestamp: '9007199254740992' },
    { isTaker: 'false' }, { timestamp: 1788836400000 }, { funds: { usdt: '3000' } },
    { margin: false }, { borrow: '0' }, { leverage: '1' }, { positionId: null },
  ])('refuses ambiguous or inconsistent native fields %j', mutation => {
    expect(() => parseBitoproSpotFill({ ...source(), ...mutation }, 'BTC/USDT')).toThrow(DirectSpotLedgerError);
  });
  it.each([null, [], 'fill', 1, Object.create({ tradeId: '1' })])('refuses a non-source object %j', raw => {
    expect(() => parseBitoproSpotFill(raw, 'BTC/USDT')).toThrow(DirectSpotLedgerError);
  });
  it.each(['BTC/BTC', 'btc/USDT', 'BTC/USDT:USDT', 'BTC/USDT/USDC'])('refuses non-spot scope %s', symbol => {
    expect(() => parseBitoproSpotFill(source(), symbol)).toThrow(DirectSpotLedgerError);
  });
  it('shares a valid source fixture with canonical scope and numeric pointers', () => {
    const fixture = spotHistoryResultSchema.parse(syntheticBitoproSpotHistory(OWNER, { symbol: 'BTC/TWD' }));
    const raw = JSON.parse(fixture.records[0].rawJson!);
    expect(parseBitoproSpotFill(raw, fixture.scope.symbol)).toMatchObject({ feeCurrency: 'TWD', cost: '3000.00000000' });
    expect(fixture.records[0].jsonNumberPaths).toEqual(['/createdTimestamp']);
  });
});

/** Real installed CJS adapter + real reader/source capture + native converter.
 * The only replacement is HTTP. No test can reach a private provider. */
function transport(transform: (text: string) => string = text => text) {
  const fixture = syntheticBitoproSpotHistory(OWNER, { symbol: 'BTC/TWD' });
  const raw = JSON.parse(fixture.records[0].rawJson!);
  raw.createdTimestamp = Number(raw.createdTimestamp);
  const requests: { host: string; path: string; query: Record<string, string> }[] = [];
  const fetch = vi.fn<typeof globalThis.fetch>(async input => {
    const url = new URL(String(input));
    requests.push({ host: url.hostname, path: url.pathname, query: Object.fromEntries(url.searchParams) });
    const body = url.hostname !== 'api.bitopro.com' ? null
      : url.pathname === '/v3/provisioning/trading-pairs'
        ? JSON.stringify({ data: [{ pair: 'btc_twd', base: 'btc', quote: 'twd', basePrecision: '8', quotePrecision: '6',
          minLimitBaseAmount: '0.00001', maxLimitBaseAmount: '1000', maintain: false }] })
        : url.pathname === '/v3/orders/trades/btc_twd' ? transform(JSON.stringify({ data: [raw] })) : null;
    if (body === null) throw new Error('Unexpected synthetic BitoPro endpoint');
    return new Response(body, { headers: { 'content-type': 'application/json' } });
  });
  return { fixture, requests, fetch, now: () => Date.parse(fixture.fetchedAt), requestBudget: async () => ({ ok: true }) };
}
async function actual(deps: ReturnType<typeof transport>) {
  return readSpotHistoryRaw({ ...deps.fixture.scope, ownerId: OWNER,
    credentials: { apiKey: 'synthetic-bitopro-key', secret: 'synthetic-bitopro-secret' }, readOnlyConfirmation: true }, deps);
}
describe('installed BitoPro adapter through bounded source reader', () => {
  it('captures exact native IDs and numeric source locations before conversion', async () => {
    const deps = transport(text => text.replace('"tradeId":"123456"', '"tradeId":900719925474099312345'));
    const result = await actual(deps);
    expect(deps.requests.map(request => request.path)).toEqual(['/v3/provisioning/trading-pairs', '/v3/orders/trades/btc_twd']);
    expect(result.adapterVersion).toBe('4.5.78');
    expect(result.records).toHaveLength(1);
    const row = result.records[0], fill = parseBitoproSpotFill(JSON.parse(row.rawJson!), result.scope.symbol);
    expect(fill).toMatchObject({ tradeId: '900719925474099312345', side: 'buy', cost: '3000.00000000', feeCurrency: 'TWD' });
    expect(row.id).toBe(fill.tradeId);
    expect(row.jsonNumberPaths).toEqual(['/tradeId', '/createdTimestamp']);
    expect(row.rawStatus).toBe('source-row');
    expect(row.cost).toBe('3000');
    expect(JSON.stringify(result)).not.toContain('synthetic-bitopro');
  });
  it('rejects a native quote mismatch even though CCXT normalized cost ignores it', async () => {
    const result = await actual(transport(text => text.replace('"quoteAmount":"3000.00000000"', '"quoteAmount":"1"')));
    expect(result.records[0].cost).toBe('3000');
    expect(() => parseBitoproSpotFill(JSON.parse(result.records[0].rawJson!), result.scope.symbol)).toThrow(DirectSpotLedgerError);
  });
  it('rejects conflicting clocks before a page can be exposed or reviewed', async () => {
    const deps = transport(text => {
      const data = JSON.parse(text);
      data.data[0].timestamp = data.data[0].createdTimestamp;
      data.data[0].createdTimestamp += 1;
      return JSON.stringify(data);
    });
    await expect(actual(deps)).rejects.toThrow(SpotHistoryReadError);
  });
});
