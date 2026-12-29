import { createRequire } from 'node:module';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseBitbankSpotFill } from './bitbank-spot-ledger';
import { DirectSpotLedgerError } from './spot-ledger-values';
import { readSpotHistoryRaw, type SpotHistoryAdapter } from './spot-history.server';
import { reviewCcxtSpotHistory } from './ccxt-spot-ledger';
import { syntheticBitbankSpotHistory } from '@/lib/testing/bitbank-spot-ledger-fixtures';

const when = Date.parse('2026-09-08T03:00:00Z');
function raw(overrides: Record<string, unknown> = {}) {
  return {
    trade_id: '9007199254740993', order_id: '9007199254740995', pair: 'btc_jpy',
    side: 'buy', type: 'limit', amount: '0.500', price: '100.000', maker_taker: 'taker',
    fee_amount_base: '0.000', fee_amount_quote: '0.010', fee_occurred_amount_quote: '.01',
    executed_at: String(when), ...overrides,
  } as Record<string, unknown>;
}

describe('strict Bitbank cash execution subset', () => {
  it('preserves execution identity, source decimals and explicit quote fee without mutation', () => {
    const source = raw(), before = structuredClone(source);
    expect(parseBitbankSpotFill(source, 'BTC/JPY')).toEqual({
      tradeId: '9007199254740993', orderId: '9007199254740995', time: when,
      side: 'buy', price: '100.000', amount: '0.500', cost: null, fee: '0.010', feeCurrency: 'JPY',
    });
    expect(source).toEqual(before);
  });
  it.each(['limit', 'market', 'stop', 'stop_limit', 'take_profit', 'stop_loss'])('retains sell direction and zero maker fee for %s', type => {
    expect(parseBitbankSpotFill(raw({ type, side: 'sell', maker_taker: 'maker', fee_amount_quote: '0', fee_occurred_amount_quote: '0' }), 'BTC/JPY'))
      .toMatchObject({ side: 'sell', fee: '0', feeCurrency: 'JPY' });
  });
  it('uses the native pair quote for fee currency and preserves scientific exact values', () => {
    expect(parseBitbankSpotFill(raw({ pair: 'eth_btc', price: '1e-8', amount: '.5', fee_amount_quote: '1e-9', fee_occurred_amount_quote: '.000000001' }), 'ETH/BTC'))
      .toMatchObject({ price: '1e-8', amount: '.5', cost: null, fee: '1e-9', feeCurrency: 'BTC' });
  });
  it.each(Object.keys(raw()))('requires documented %s rather than assuming zero/cash', field => {
    const source = raw(); delete source[field];
    expect(() => parseBitbankSpotFill(source, 'BTC/JPY')).toThrow(DirectSpotLedgerError);
  });
  it.each(['position_side', 'profit_loss', 'interest', 'fee_currency', 'cost', 'extra'])('rejects %s even if empty or zero', field => {
    for (const value of ['long', 'short', '0', '', null, undefined]) {
      expect(() => parseBitbankSpotFill(raw({ [field]: value }), 'BTC/JPY')).toThrow(DirectSpotLedgerError);
    }
  });
  it.each([
    ['pair', 'BTC_JPY'], ['pair', 'eth_jpy'], ['pair', 'btc/jpy'],
    ['side', 'BUY'], ['side', 'bid'], ['type', 'losscut'], ['type', 'unknown'], ['maker_taker', 'unknown'],
    ['trade_id', '0'], ['trade_id', '1e3'], ['trade_id', '+1'], ['trade_id', '1.0'], ['trade_id', '01'],
    ['order_id', '-1'], ['order_id', '1'.repeat(41)],
    ['executed_at', '1788836400000.1'], ['executed_at', '1e12'], ['executed_at', '-1'], ['executed_at', '9007199254740992'],
    ['fee_amount_base', '0.00000001'], ['fee_amount_quote', '-0.1'], ['fee_occurred_amount_quote', '0.011'],
  ])('rejects unsupported %s=%j', (field, value) => {
    expect(() => parseBitbankSpotFill(raw({ [field]: value }), 'BTC/JPY')).toThrow(DirectSpotLedgerError);
  });
  it.each(['price', 'amount', 'fee_amount_base', 'fee_amount_quote', 'fee_occurred_amount_quote'])('rejects malformed or lossy %s', field => {
    for (const value of ['1junk', '1.2.3', '1,000', '-0.1', 'Infinity', 'NaN', ' ', '', '0x10', '1000000000000001', '1e-9999', '0.100000000000000000001', 1, true, null]) {
      expect(() => parseBitbankSpotFill(raw({ [field]: value }), 'BTC/JPY'), `${field}=${String(value)}`).toThrow(DirectSpotLedgerError);
    }
  });
  it.each(['price', 'amount'])('refuses zero %s', field => {
    expect(() => parseBitbankSpotFill(raw({ [field]: '0' }), 'BTC/JPY')).toThrow(DirectSpotLedgerError);
  });
  it.each([null, [], 'row', 1, true])('refuses non-row input %j', source => {
    expect(() => parseBitbankSpotFill(source, 'BTC/JPY')).toThrow(DirectSpotLedgerError);
  });
  it.each(['BTCJPY', 'btc/JPY', 'BTC/JPY/JUNK', 'BTC/BTC', '/JPY'])('refuses mismatched requested symbol %s', symbol => {
    expect(() => parseBitbankSpotFill(raw(), symbol)).toThrow(DirectSpotLedgerError);
  });
});

const library = createRequire(import.meta.url)('ccxt') as typeof import('ccxt').default;
async function capturedPage(changes: Record<string, unknown>[] = [{}]) {
  const adapter = new library.bitbank({ enableRateLimit: false, apiKey: 'synthetic-only-key', secret: 'synthetic-only-secret' });
  adapter.setMarkets([{
    id: 'btc_jpy', symbol: 'BTC/JPY', base: 'BTC', quote: 'JPY', baseId: 'btc', quoteId: 'jpy',
    type: 'spot', spot: true, margin: false, contract: false, swap: false, future: false, option: false,
    active: true, precision: { amount: 8, price: 2 }, limits: { amount: {}, price: {}, cost: {} }, info: {},
  }]);
  adapter.loadMarkets = async () => adapter.markets!;
  const rows = changes.map((change, index) => ({
    trade_id: String(index + 1), order_id: '2', pair: 'btc_jpy', side: 'buy', type: 'market',
    amount: '0.6', price: '0.3', maker_taker: 'taker', fee_amount_base: '0',
    fee_amount_quote: '0.01', fee_occurred_amount_quote: '0.01', executed_at: when, ...change,
  }));
  const body = JSON.stringify({ success: 1, data: { trades: rows } })
    .replaceAll('"trade_id":"1"', '"trade_id":9007199254740993')
    .replaceAll('"order_id":"2"', '"order_id":9007199254740995');
  const fetcher = vi.fn(async () => new Response(body, { headers: { 'content-type': 'application/json' } }));
  const page = await readSpotHistoryRaw({
    ownerId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', exchangeSlug: 'bitbank', symbol: 'BTC/JPY',
    startDate: '2026-09-08', endDate: '2026-09-08', readOnlyConfirmation: true,
    credentials: { apiKey: 'synthetic-only-key', secret: 'synthetic-only-secret' },
  }, { now: () => Date.parse('2026-09-09T12:00:00Z'), createAdapter: async () => adapter as unknown as SpotHistoryAdapter,
    fetch: fetcher, requestBudget: async () => ({ ok: true }) });
  return { page, fetcher };
}

describe('actual pinned Bitbank adapter → reader → common ledger converter', () => {
  beforeEach(() => vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('Unexpected non-injected network'); })));
  afterEach(() => { expect(fetch).not.toHaveBeenCalled(); vi.unstubAllGlobals(); });
  it('uses official millisecond bounds, excludes generic params and retains exact numeric IDs', async () => {
    expect(library.version).toBe('4.5.78');
    const { page, fetcher } = await capturedPage();
    expect(fetcher).toHaveBeenCalledOnce();
    const [url, options] = fetcher.mock.calls[0] as unknown as [string, RequestInit];
    const request = new URL(url);
    expect(request.origin + request.pathname).toBe('https://api.bitbank.cc/v1/user/spot/trade_history');
    expect(Object.fromEntries(request.searchParams)).toEqual({ pair: 'btc_jpy', count: '100', since: String(page.requestedRange.startTime), end: String(page.requestedRange.endTime) });
    expect(options.method).toBe('GET');
    expect(page.records[0].jsonNumberPaths).toEqual(expect.arrayContaining(['/trade_id', '/order_id', '/executed_at']));
    expect(JSON.parse(page.records[0].rawJson!)).toMatchObject({ trade_id: '9007199254740993', order_id: '9007199254740995', fee_amount_base: '0' });
    const before = JSON.stringify(page), reviewed = reviewCcxtSpotHistory(page);
    expect(reviewed).toMatchObject({ exchange: 'Bitbank', derivedGross: true });
    expect(reviewed.transactions[0]).toMatchObject({ amount: 0.6, pricePerUnit: 0.3, total: 0.18, fee: 0.01, feeCurrency: 'JPY', source: {
      kind: 'api', tradeId: '9007199254740993', orderId: '9007199254740995', market: 'BTC/JPY', accountId: `credential:${page.credentialFingerprint}`,
    } });
    expect(page.coverage).toBe('unverified'); expect(JSON.stringify(page)).toBe(before);
  });
  it('keeps distinct native fills with equal values and accepts an explicit zero maker fee', async () => {
    const { page } = await capturedPage([{}, {}, { side: 'sell', maker_taker: 'maker', fee_amount_quote: '0', fee_occurred_amount_quote: '0' }]);
    const rows = reviewCcxtSpotHistory(page).transactions;
    expect(rows).toHaveLength(3); expect(new Set(rows.map(tx => tx.source!.tradeId)).size).toBe(3);
    expect(rows.filter(tx => tx.type === 'BUY').map(tx => [tx.amount, tx.total, tx.fee])).toEqual([[0.6, 0.18, 0.01], [0.6, 0.18, 0.01]]);
    expect(rows.find(tx => tx.type === 'SELL')).toMatchObject({ amount: 0.6, total: 0.18, fee: 0, feeCurrency: 'JPY' });
  });
  it.each([
    { position_side: 'long' }, { position_side: null }, { profit_loss: '0' }, { interest: '0' }, { type: 'losscut' },
    { fee_amount_base: '0.01' }, { fee_amount_base: undefined }, { fee_amount_quote: undefined },
    { fee_occurred_amount_quote: undefined }, { fee_occurred_amount_quote: '0.02' }, { fee_amount_quote: '-0.01' },
    { amount: '0.100000000000000000001' },
  ])('rejects a whole page with valid prefix and unsupported execution %j', async change => {
    const { page } = await capturedPage([{}, change]), before = JSON.stringify(page);
    expect(page.records).toHaveLength(2);
    expect(() => reviewCcxtSpotHistory(page)).toThrow(DirectSpotLedgerError);
    expect(JSON.stringify(page)).toBe(before);
  });
  it('rejects an ignored base fee, contradictory projected amounts and repeated native IDs', async () => {
    const ignored = await capturedPage([{ fee_amount_base: '0.01' }]);
    expect(ignored.page.records[0].fees).toEqual([{ currency: 'JPY', cost: '0.01' }]);
    expect(JSON.parse(ignored.page.records[0].rawJson!).fee_amount_base).toBe('0.01');
    expect(() => reviewCcxtSpotHistory(ignored.page)).toThrow(DirectSpotLedgerError);
    const { page } = await capturedPage(); page.records[0].cost = '0.19';
    expect(() => reviewCcxtSpotHistory(page)).toThrow(DirectSpotLedgerError);
    const repeated = await capturedPage([{}, { trade_id: '1' }]);
    expect(() => reviewCcxtSpotHistory(repeated.page)).toThrow(DirectSpotLedgerError);
  });
  it('keeps the shared fixture canonical and importable without inventing complete coverage', () => {
    const page = syntheticBitbankSpotHistory('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
    const reviewed = reviewCcxtSpotHistory(page);
    expect(reviewed.transactions[0]).toMatchObject({ coin: 'BTC', amount: 0.1, total: 300000, fee: 360, feeCurrency: 'JPY' });
    expect(page).toMatchObject({ coverage: 'unverified', connectorValidation: 'synthetic-only', taxImport: false });
  });
});
