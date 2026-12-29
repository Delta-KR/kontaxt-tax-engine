import { createRequire } from 'node:module';
import { describe, expect, it, vi } from 'vitest';
import { parseCoinexSpotFill } from './coinex-spot-ledger';
import { DirectSpotLedgerError } from './spot-ledger-values';
import { readSpotHistoryRaw, type SpotHistoryAdapter } from './spot-history.server';
import { reviewCcxtSpotHistory } from './ccxt-spot-ledger';

// Synthetic documented execution only; no private API response or credentials.
const when = Date.parse('2026-09-08T03:00:00Z');
function raw(overrides: Record<string, unknown> = {}) {
  return { deal_id: '9007199254740993', order_id: '9007199254740995',
    created_at: String(when), market: 'BTCUSDT', margin_market: '', side: 'buy',
    price: '100.000', amount: '0.500', role: 'taker', fee: '0.010', fee_ccy: 'CET',
    ...overrides } as Record<string, string | boolean | null>;
}
describe('strict CoinEx cash execution fields', () => {
  it.each(['', null])('preserves source values and third-asset fee with non-margin marker %j', margin_market => {
    const source = raw({ margin_market }), before = structuredClone(source);
    expect(parseCoinexSpotFill(source, 'BTC/USDT')).toEqual({
      tradeId: '9007199254740993', orderId: '9007199254740995', time: when,
      side: 'buy', price: '100.000', amount: '0.500', cost: null, fee: '0.010', feeCurrency: 'CET',
    });
    expect(source).toEqual(before);
  });
  it('retains sell direction and requires no maker role to infer values', () => {
    const source = raw({ side: 'sell', fee: '0', fee_ccy: 'USDT' }); delete source.role;
    expect(parseCoinexSpotFill(source, 'BTC/USDT')).toMatchObject({ side: 'sell', fee: '0', feeCurrency: 'USDT', cost: null });
  });
  it('retains tiny/scientific exact decimals rather than computing gross as a float', () => {
    expect(parseCoinexSpotFill(raw({ price: '1e-8', amount: '.5', fee: '+0' }), 'BTC/USDT')).toMatchObject({ price: '1e-8', amount: '.5', fee: '+0', cost: null });
  });
  it.each(['deal_id', 'order_id', 'created_at', 'market', 'margin_market', 'side', 'price', 'amount', 'fee', 'fee_ccy'])('rejects missing %s rather than inventing it', field => {
    const source = raw(); delete source[field];
    expect(() => parseCoinexSpotFill(source, 'BTC/USDT')).toThrow(DirectSpotLedgerError);
  });
  it.each([
    ['margin_market', 'BTCUSDT'], ['margin_market', false], ['margin_market', 'null'], ['margin_market', ' '],
    ['market', 'BTC_USDT'], ['market', 'ETHUSDT'], ['market', 'btcusdt'],
    ['side', 'BUY'], ['side', 'bid'], ['side', null], ['role', 'unknown'], ['role', null],
    ['deal_id', '0'], ['deal_id', '1e3'], ['deal_id', '+1'], ['deal_id', '1.0'], ['order_id', '-1'], ['order_id', 'a'.repeat(41)],
    ['created_at', '1788793200000.1'], ['created_at', '1e12'], ['created_at', '-1'], ['created_at', '9007199254740992'],
    ['fee_ccy', null], ['fee_ccy', ''], ['fee_ccy', 'usdt'], ['fee_ccy', 'A/B'],
  ])('rejects unsupported %s=%j', (field, value) => {
    expect(() => parseCoinexSpotFill(raw({ [field]: value }), 'BTC/USDT')).toThrow(DirectSpotLedgerError);
  });
  it.each(['price', 'amount', 'fee'])('rejects malformed, negative or lossy %s', field => {
    for (const value of ['1junk','1.2.3','1,000','-0.1','Infinity','NaN',' ','','0x10','1000000000000001','1e-9999','0.100000000000000000001',true,null,1]) {
      expect(() => parseCoinexSpotFill(raw({ [field]: value }), 'BTC/USDT'), `${field}=${String(value)}`).toThrow(DirectSpotLedgerError);
    }
  });
  it.each(['price', 'amount'])('rejects zero %s', field => {
    expect(() => parseCoinexSpotFill(raw({ [field]: '0' }), 'BTC/USDT')).toThrow(DirectSpotLedgerError);
  });
  it.each(['deal_money','account_type','discount_fee','fee_discount','extra'])('rejects undocumented %s rather than silently dropping economic fields', field => {
    expect(() => parseCoinexSpotFill(raw({ [field]: '0' }), 'BTC/USDT')).toThrow(DirectSpotLedgerError);
  });
  it.each(['BTCUSDT','btc/USDT','BTC/USDT/JUNK','BTC/BTC','/USDT'])('rejects invalid requested symbol %s', symbol => {
    expect(() => parseCoinexSpotFill(raw(), symbol)).toThrow(DirectSpotLedgerError);
  });
});

const library = createRequire(import.meta.url)('ccxt') as typeof import('ccxt').default;
async function capturedPage(changes: Record<string, unknown>[] = [{}]) {
  const adapter = new library.coinex({ enableRateLimit: false, apiKey: 'synthetic-only-key', secret: 'synthetic-only-secret' });
  adapter.setMarkets([{
    id: 'BTCUSDT', symbol: 'BTC/USDT', base: 'BTC', quote: 'USDT', baseId: 'BTC', quoteId: 'USDT',
    type: 'spot', spot: true, margin: false, contract: false, swap: false, future: false, option: false,
    active: true, precision: { amount: 8, price: 2 }, limits: { amount: {}, price: {}, cost: {} }, info: {},
  }]);
  adapter.loadMarkets = async () => adapter.markets!;
  const rows = changes.map((change, index) => ({
    deal_id: String(index + 1), order_id: '2', created_at: when, market: 'BTCUSDT', margin_market: '',
    side: 'buy', price: '0.3', amount: '0.6', role: 'taker', fee: '0.01', fee_ccy: 'CET', ...change,
  }));
  const body = JSON.stringify({ code: 0, data: rows, pagination: { has_next: true }, message: 'OK' })
    // Literal numeric IDs test actual transport parsing, not a prebuilt projection.
    .replaceAll('"deal_id":"1"', '"deal_id":9007199254740993')
    .replaceAll('"order_id":"2"', '"order_id":9007199254740995');
  const fetcher = vi.fn(async () => new Response(body, { headers: { 'content-type': 'application/json' } }));
  const page = await readSpotHistoryRaw({
    ownerId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', exchangeSlug: 'coinex', symbol: 'BTC/USDT',
    startDate: '2026-09-08', endDate: '2026-09-08', readOnlyConfirmation: true,
    credentials: { apiKey: 'synthetic-only-key', secret: 'synthetic-only-secret' },
  }, { now: () => Date.parse('2026-09-09T12:00:00Z'), createAdapter: async () => adapter as unknown as SpotHistoryAdapter,
    fetch: fetcher, requestBudget: async () => ({ ok: true }) });
  return { page, fetcher };
}

describe('actual pinned CoinEx adapter → raw reader → common ledger converter', () => {
  it('requests only official spot params and preserves native number identity with derived gross', async () => {
    expect(library.version).toBe('4.5.78');
    const { page, fetcher } = await capturedPage();
    expect(fetcher).toHaveBeenCalledTimes(1);
    const [url, options] = fetcher.mock.calls[0] as unknown as [string, RequestInit];
    const request = new URL(url);
    expect(request.origin + request.pathname).toBe('https://api.coinex.com/v2/spot/user-deals');
    expect(Object.fromEntries(request.searchParams)).toEqual({ market: 'BTCUSDT', market_type: 'SPOT', limit: '100', start_time: String(page.requestedRange.startTime) });
    expect(options.method).toBe('GET');
    expect(page.records[0].jsonNumberPaths).toEqual(expect.arrayContaining(['/deal_id','/order_id','/created_at']));
    expect(JSON.parse(page.records[0].rawJson!)).toMatchObject({ deal_id: '9007199254740993', order_id: '9007199254740995', margin_market: '' });
    const snapshot = JSON.stringify(page), reviewed = reviewCcxtSpotHistory(page);
    expect(reviewed).toMatchObject({ exchange: 'CoinEx', derivedGross: true });
    expect(reviewed.transactions[0]).toMatchObject({ amount: 0.6, pricePerUnit: 0.3, total: 0.18, fee: 0.01, feeCurrency: 'CET', source: { kind: 'api', tradeId: '9007199254740993', orderId: '9007199254740995', market: 'BTC/USDT', accountId: `credential:${page.credentialFingerprint}` } });
    expect(page.coverage).toBe('unverified');
    expect(JSON.stringify(page)).toBe(snapshot);
  });
  it('accepts explicit null cash marker and preserves distinct fills with equal amounts', async () => {
    const { page } = await capturedPage([{ margin_market: null }, { margin_market: null }]);
    const reviewed = reviewCcxtSpotHistory(page);
    expect(reviewed.transactions).toHaveLength(2);
    expect(new Set(reviewed.transactions.map(tx => tx.source!.tradeId)).size).toBe(2);
  });
  it.each([
    { margin_market: 'BTCUSDT' }, { margin_market: undefined },
    { fee: undefined }, { fee_ccy: undefined }, { fee: '-0.01' },
    { deal_money: '0.18' }, { amount: '0.100000000000000000001' },
  ])('rejects an entire page with valid prefix and unsupported native execution %j', async change => {
    const { page } = await capturedPage([{}, change]);
    const before = JSON.stringify(page);
    expect(page.records).toHaveLength(2);
    expect(() => reviewCcxtSpotHistory(page)).toThrow(DirectSpotLedgerError);
    expect(JSON.stringify(page)).toBe(before);
  });
  it('rejects conflicting normalized values and repeated native IDs', async () => {
    const { page } = await capturedPage();
    const changed = structuredClone(page); changed.records[0].cost = '0.19';
    expect(() => reviewCcxtSpotHistory(changed)).toThrow(DirectSpotLedgerError);
    const duplicated = await capturedPage([{}, { deal_id: '1' }]);
    expect(() => reviewCcxtSpotHistory(duplicated.page)).toThrow(DirectSpotLedgerError);
  });
});
