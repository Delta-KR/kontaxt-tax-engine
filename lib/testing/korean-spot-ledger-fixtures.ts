import { BITHUMB_SPOT_HISTORY_VERSION, KOREAN_SPOT_HISTORY_VERSION, koreanSpotHistoryResultSchema, koreanSpotHistoryTimeRange, type KoreanSpotHistoryScope } from '@/lib/connectors/korean-spot-history';

/** Invented account data; this is not a live exchange export. */
export function syntheticKoreanSpotLedgerHistory(ownerId: string, exchangeSlug: 'upbit' | 'bithumb' = 'upbit', scope: Partial<KoreanSpotHistoryScope> = {}, now = Date.parse('2026-09-22T03:00:00Z')) {
  const request = { exchangeSlug, symbol: 'BTC/KRW', startDate: '2026-09-21', endDate: '2026-09-21', ...scope };
  const range = koreanSpotHistoryTimeRange(request, now);
  if (!range) throw new Error('Invalid synthetic scope');
  const market = request.symbol.split('/').reverse().join('-'), orderId = 'order-complete-1';
  const createdAt = new Date(range.startTime + 3600000).toISOString();
  const records = [0, 1].map(row => {
    const timestamp = range.startTime + 3600000 * (row + 2), id = `fill-complete-${row + 1}`;
    const raw = { market, uuid: id, price: '100000', volume: '0.001', funds: '100', created_at: new Date(timestamp).toISOString(), side: 'bid' };
    return { row, id, orderId, timestamp, symbol: request.symbol, side: 'buy', price: raw.price, amount: raw.volume, cost: raw.funds,
      fees: [], feeStatus: 'order-only-not-allocated', normalization: 'source-fields-unverified', rawStatus: 'source-row', rawJson: JSON.stringify(raw), jsonNumberPaths: [] };
  });
  const raw = { uuid: orderId, market, side: 'bid', ord_type: 'limit', state: 'done', created_at: createdAt,
    price: '100000', volume: '0.002', remaining_volume: '0', executed_volume: '0.002', executed_funds: '200',
    reserved_fee: '0.8', remaining_fee: '0', paid_fee: '0.8', locked: '0', trades_count: '2' };
  const discovery = exchangeSlug === 'upbit'
    ? { pageSize: 5, orderPages: ['done', 'cancel', 'wait'].map((state, index) => ({ state, recordsReceived: index === 0 ? 1 : 0, saturated: false })), closedTimeBasis: 'order-created-at', openTimeBasis: 'latest-order-pages', excludedStates: ['watch'], snapshots: 'non-atomic', closedOrdersCreatedBeforeRangeExcluded: true }
    : { pageSize: 5, strategy: 'bithumb-v2-history-cursor', closedPages: [{ pageIndex: 1, recordsReceived: 1, hasNext: false }], closedStopReason: 'provider-end', waitPage: { state: 'wait', recordsReceived: 0, saturated: false }, closedTimeBasis: 'provider-window-requested-unverified', openTimeBasis: 'latest-order-pages', excludedStates: ['watch'], snapshots: 'non-atomic', closedOrdersCreatedBeforeRangeExcluded: null };
  return koreanSpotHistoryResultSchema.parse({ schemaVersion: 1, ownerId, exchangeSlug, adapterId: `direct:${exchangeSlug}`,
    adapterVersion: exchangeSlug === 'upbit' ? KOREAN_SPOT_HISTORY_VERSION : BITHUMB_SPOT_HISTORY_VERSION,
    credentialFingerprint: 'a'.repeat(64), scope: request, requestedRange: range, requestedAt: new Date(now).toISOString(), fetchedAt: new Date(now).toISOString(),
    status: 'order-page-samples', coverage: 'unverified', permissionVerification: 'not-verified', connectorValidation: 'synthetic-only', economicValidation: 'unverified', taxImport: false, numberEncoding: 'source-number-text-with-json-pointers', discovery,
    orders: [{ orderId, market, createdAt, discoveredStates: ['done'], observedState: 'done', reportedTradesCount: '2', returnedTradesCount: 2, paidFee: '0.8', feeCurrency: null, feeScope: 'entire-order-not-allocated', recordRows: [0, 1], rawStatus: 'source-row', rawJson: JSON.stringify(raw), jsonNumberPaths: ['/trades_count'] }], recordsReceived: 2, recordsOutsideRange: 0, records });
}
