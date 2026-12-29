import { describe, expect, it } from 'vitest';
import { syntheticKoreanSpotLedgerHistory } from '@/lib/testing/korean-spot-ledger-fixtures';
import { normalize } from '@/lib/engine/normalizer';
import { StaticExchangeRateProvider } from '@/lib/engine/exchange-rate';
import { previousParsedSchema } from '@/lib/validation/calculate';
import { parsedToWire, parsedFromWire } from '@/lib/engine/wire';
import { koreanSpotHistoryJson, koreanSpotHistoryCsv } from './korean-spot-history';
import { reviewKoreanSpotHistory } from './korean-spot-ledger';
import { reviewSpotLedgerHistory } from './reviewed-spot-ledger';

const owner = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
type Page = ReturnType<typeof syntheticKoreanSpotLedgerHistory>;
function order(page: Page, changes: Record<string, unknown>) {
  page.orders[0].rawJson = JSON.stringify({ ...JSON.parse(page.orders[0].rawJson), ...changes });
}
function fill(page: Page, changes: Record<string, unknown>) {
  page.records[0].rawJson = JSON.stringify({ ...JSON.parse(page.records[0].rawJson), ...changes });
}
describe.each(['upbit', 'bithumb'] as const)('%s complete order fee review', provider => {
  const page = () => syntheticKoreanSpotLedgerHistory(owner, provider);
  it('retains raw empty per-fill fees, derives shares and preserves the rounded whole KRW fee', async () => {
    const data = page(), original = JSON.stringify(data), review = reviewKoreanSpotHistory(data);
    expect(review.transactions.map(tx => tx.fee)).toEqual([0.4, 0.4]);
    expect(review.excludedOrders).toEqual([]);
    expect(review.transactions.every(tx => tx.source?.orderFeeAllocation?.version === 'quote-gross-v1')).toBe(true);
    const normalized = await normalize(review.transactions, new StaticExchangeRateProvider([]));
    expect(normalized.reduce((sum, tx) => sum + tx.feeKRW, 0)).toBe(1);
    expect(normalized.map(tx => tx.feeKRW)).toEqual([1, 0]);
    expect(JSON.stringify(data)).toBe(original);
    expect(JSON.parse(koreanSpotHistoryJson(data)).records.every((row: {fees: unknown[]}) => row.fees.length === 0)).toBe(true);
    expect(koreanSpotHistoryCsv(data)).toContain('paidFeeOrderTotal');
    expect(reviewSpotLedgerHistory(data)).toEqual(review);
  });
  it('preserves proof through actual wire validation and recalculation', async () => {
    const review = reviewKoreanSpotHistory(page());
    const restored = previousParsedSchema.parse(review.transactions.map(parsedToWire)).map(parsedFromWire);
    expect(restored).toEqual(review.transactions);
    const result = await normalize(restored, new StaticExchangeRateProvider([]));
    expect(result.reduce((sum, tx) => sum + tx.feeKRW, 0)).toBe(1);
  });
  it.each(['done', 'cancel'] as const)('accepts %s with unfilled volume and validates executions instead', state => {
    const data = page(); data.orders[0].observedState = state;
    order(data, { state, time_in_force: 'ioc', volume: '0.005', remaining_volume: '0.003' });
    expect(reviewKoreanSpotHistory(data).transactions).toHaveLength(2);
  });
  it('accepts market buy without requested volume/price and explicit zero paid fee', async () => {
    const data = page(); data.orders[0].paidFee = '0';
    order(data, { ord_type: 'price', volume: null, price: null, paid_fee: '0' });
    const rows = reviewKoreanSpotHistory(data).transactions;
    expect(rows.map(tx => tx.fee)).toEqual([0, 0]);
    expect((await normalize(rows, new StaticExchangeRateProvider([]))).map(tx => tx.feeKRW)).toEqual([0, 0]);
  });
  it('excludes open orders with an explicit reason', () => {
    const data = page(); data.orders[0].observedState = 'wait'; order(data, { state: 'wait' });
    const review = reviewKoreanSpotHistory(data);
    expect(review.transactions).toHaveLength(0);
    expect(review.excludedOrders).toEqual([{ orderId: data.orders[0].orderId, fills: 2, reason: 'open-order' }]);
  });
  it('excludes the entire order if a sibling execution is outside the requested dates', () => {
    const data = page(); data.records.pop(); data.recordsOutsideRange = 1; data.orders[0].recordRows = [0];
    expect(reviewKoreanSpotHistory(data)).toMatchObject({ transactions: [], excludedOrders: [{ reason: 'partial-order', fills: 1 }] });
  });
  it('excludes a truncated order response without pretending the visible subset paid all fees', () => {
    const data = page(); data.orders[0].reportedTradesCount = '3'; order(data, { trades_count: '3' });
    expect(reviewKoreanSpotHistory(data)).toMatchObject({ transactions: [], excludedOrders: [{ reason: 'partial-order' }] });
  });
  it('preserves unknown order fee instead of assuming zero', () => {
    const data = page(); data.orders[0].paidFee = null; order(data, { paid_fee: null });
    expect(reviewKoreanSpotHistory(data)).toMatchObject({ transactions: [], excludedOrders: [{ reason: 'missing-fee' }] });
  });
  it('excludes a genuinely empty closed order and rejects contradictory totals', () => {
    const data = page(); data.records = []; data.recordsReceived = 0;
    Object.assign(data.orders[0], { recordRows: [], returnedTradesCount: 0, reportedTradesCount: '0', paidFee: '0' });
    order(data, { trades_count: '0', executed_volume: '0', executed_funds: '0', paid_fee: '0' });
    expect(reviewKoreanSpotHistory(data)).toMatchObject({ transactions: [], excludedOrders: [{ reason: 'no-fills', fills: 0 }] });
    for (const field of ['executed_volume', 'executed_funds', 'paid_fee']) {
      const changed = structuredClone(data); order(changed, { [field]: '1' });
      if (field === 'paid_fee') changed.orders[0].paidFee = '1';
      expect(() => reviewKoreanSpotHistory(changed)).toThrow('체결 원문');
    }
  });
  it('preserves independent complete orders beside an excluded open order', () => {
    const data = page(), copy = structuredClone(data.orders[0]); copy.orderId = 'open-order'; copy.observedState = 'wait'; copy.recordRows = []; copy.returnedTradesCount = 0; copy.reportedTradesCount = '0';
    copy.rawJson = JSON.stringify({ ...JSON.parse(copy.rawJson), uuid: copy.orderId, state: 'wait', trades_count: '0', executed_volume: '0', executed_funds: '0' });
    data.orders.push(copy);
    const review = reviewKoreanSpotHistory(data);
    expect(review.transactions).toHaveLength(2); expect(review.excludedOrders[0].reason).toBe('open-order');
  });
  it('proves decimal volume sums without binary rounding errors', () => {
    const data = page();
    data.records.forEach((row, i) => { row.amount = String((i + 1) / 10); row.cost = String((i + 1) * 10000); row.rawJson = JSON.stringify({ ...JSON.parse(row.rawJson), volume: row.amount, funds: row.cost }); });
    order(data, { executed_volume: '0.3', executed_funds: '30000' });
    expect(reviewKoreanSpotHistory(data).transactions).toHaveLength(2);
  });
  it.each([
    ['wrong order ID', (data: Page) => order(data, { uuid: 'other' })],
    ['wrong order side', (data: Page) => order(data, { side: 'ask' })],
    ['wrong fill side', (data: Page) => fill(data, { side: 'ask' })],
    ['wrong fill market', (data: Page) => fill(data, { market: 'KRW-ETH' })],
    ['wrong projected fee', (data: Page) => { data.orders[0].paidFee = '0.9'; }],
    ['negative fee', (data: Page) => { data.orders[0].paidFee = '-0.8'; order(data, { paid_fee: '-0.8' }); }],
    ['missing execution volume', (data: Page) => order(data, { executed_volume: null })],
    ['execution volume mismatch', (data: Page) => order(data, { executed_volume: '0.003' })],
    ['execution funds mismatch', (data: Page) => order(data, { executed_funds: '201' })],
    ['projected gross mismatch', (data: Page) => { data.records[0].cost = '101'; }],
    ['source gross mismatch', (data: Page) => { data.records[0].cost = '101'; fill(data, { funds: '101' }); }],
    ['count contradicts returned fills', (data: Page) => { data.orders[0].reportedTradesCount = '1'; order(data, { trades_count: '1' }); }],
    ['undocumented raw field', (data: Page) => fill(data, { unexpected: 'value' })],
    ['fake number pointer', (data: Page) => { data.records[0].jsonNumberPaths = ['/funds']; }],
    ['order number pointer stripped', (data: Page) => { data.orders[0].jsonNumberPaths = []; }],
    ['duplicate native fill identity', (data: Page) => { data.records[1].id = data.records[0].id; data.records[1].rawJson = JSON.stringify({ ...JSON.parse(data.records[1].rawJson), uuid: data.records[0].id }); }],
  ] as const)('atomically rejects %s', (_name, mutate) => {
    const data = page(); mutate(data); expect(() => reviewKoreanSpotHistory(data)).toThrow('체결 원문');
  });
});
