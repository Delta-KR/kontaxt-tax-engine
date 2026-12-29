import {
  COINONE_SPOT_PROVIDERS, COINONE_SPOT_VERSION, coinoneSpotHistoryTimeRange,
  type CoinoneSpotHistoryResult,
} from '@/lib/connectors/coinone-spot-history';

/** Invented native v2.1 execution. No exchange account or live key is used.
 * The optional clock lets browser fixtures obey the completed-KST-day rule. */
export function syntheticCoinoneSpotLedgerHistory(
  ownerId: string,
  scope: { symbol?: string; startDate?: string; endDate?: string } = {},
  now?: number,
): CoinoneSpotHistoryResult {
  const symbol = scope.symbol ?? 'BTC/KRW', startDate = scope.startDate ?? '2026-09-21', endDate = scope.endDate ?? startDate;
  const pinnedScope = { exchangeSlug: 'coinone' as const, symbol, startDate, endDate };
  const requestedTime = now ?? Date.parse(`${endDate}T12:00:00+09:00`) + 86_400_000;
  const requestedRange = coinoneSpotHistoryTimeRange(pinnedScope, requestedTime);
  if (!requestedRange) throw new Error('Synthetic Coinone scope is outside the supported time range.');
  const timestamp = Date.parse(`${startDate}T12:00:00+09:00`), requestedAt = new Date(requestedTime).toISOString();
  const [target, quote] = symbol.split('/');
  const raw = {
    trade_id: '0e2bb80f-1e4d-11e9-9ec7-00e04c3600d1', order_id: '0e30219d-1e4d-11e9-9ec7-00e04c3600d7',
    quote_currency: quote, target_currency: target, order_type: 'LIMIT', is_ask: false, is_maker: true,
    price: '100000000.00000000', qty: '0.00100000', timestamp: String(timestamp),
    fee_rate: '0.0002', fee: '20.00000000', fee_currency: quote,
  };
  const providerBytes = new TextEncoder().encode(JSON.stringify({ result: 'success', error_code: '0', completed_orders: [{ ...raw, timestamp }] })).byteLength;
  return {
    schemaVersion: 1, ownerId, exchangeSlug: 'coinone', adapterId: 'native:coinone', adapterVersion: COINONE_SPOT_VERSION,
    credentialFingerprint: 'a'.repeat(64), scope: pinnedScope, requestedRange, requestedAt, fetchedAt: requestedAt,
    status: 'single-page', rangeStatus: 'full-kst-days', providerTimeFilter: 'from-to-requested-unverified',
    providerReceipt: { endpoint: '/v2.1/order/completed_orders', metadata: { result: 'success', errorCode: '0', requestedSize: 100, cursor: 'not-requested' } },
    sourceUnit: 'execution', timeBasis: 'trade-executed', coverage: 'unverified', permissionVerification: 'not-verified',
    connectorValidation: 'synthetic-only', economicValidation: 'unverified', taxImport: false,
    numberEncoding: 'source-number-text-with-json-pointers', requestsMade: 1, providerBytes,
    constraints: [...COINONE_SPOT_PROVIDERS.coinone.constraints], recordsReceived: 1, recordsOutsideRange: 0, pageLimitReached: false,
    records: [{ row: 0, id: raw.trade_id, orderId: raw.order_id, timestamp, symbol, side: 'buy', price: raw.price, amount: raw.qty,
      cost: null, fees: [{ currency: quote, cost: raw.fee }], sourceUnit: 'execution', timeBasis: 'trade-executed',
      normalization: 'source-fields-unverified', rawJson: JSON.stringify(raw), jsonNumberPaths: ['/timestamp'], rawStatus: 'source-row' }],
  };
}
