import { spotHistoryProviderTimeFilter, type SpotHistoryResult } from '@/lib/connectors/spot-history';

/** Synthetic maker fill plus its native parent order; no real account data. */
export function syntheticBitvavoSpotHistory(
  ownerId: string,
  scope: { symbol?: string; startDate?: string; endDate?: string } = {},
): SpotHistoryResult {
  const symbol = scope.symbol ?? 'BTC/EUR';
  const startDate = scope.startDate ?? '2026-09-08', endDate = scope.endDate ?? startDate;
  const timestamp = Date.parse(`${startDate}T12:00:00+09:00`);
  const endTime = Date.parse(`${endDate}T00:00:00+09:00`) + 86_400_000 - 1;
  const requestedAt = new Date(endTime + 1).toISOString(), quote = symbol.split('/')[1];
  const raw = { id: '108c3633-0276-4480-a902-17a01829deae', orderId: '1d671998-3d44-4df4-965f-0d48bd129a1b', operatorId: '543462', timestamp: String(timestamp), market: symbol.replace('/', '-'), side: 'sell', amount: '0.10000000', price: '30000.00', taker: false, settled: true, fee: '0.01000000', feeCurrency: quote };
  const order = { orderId: raw.orderId, market: raw.market, created: String(timestamp - 1000), updated: String(timestamp), status: 'filled', side: 'buy', orderType: 'limit', amount: '0.1', amountRemaining: '0', price: '30000', filledAmount: '0.1', filledAmountQuote: '3000', feePaid: '0.01', feeCurrency: quote, fills: [{ id: raw.id, timestamp: raw.timestamp, amount: raw.amount, price: raw.price, taker: raw.taker, settled: true, fee: raw.fee, feeCurrency: quote }], visible: false, postOnly: true, timeInForce: 'GTC', selfTradePrevention: 'decrementAndCancel' };
  return {
    schemaVersion: 1, ownerId, exchangeSlug: 'bitvavo', adapterId: 'bitvavo', adapterVersion: '4.5.78',
    credentialFingerprint: 'a'.repeat(64), scope: { exchangeSlug: 'bitvavo', symbol, startDate, endDate },
    requestedRange: { startTime: Date.parse(`${startDate}T00:00:00+09:00`), endTime }, requestedAt, fetchedAt: requestedAt,
    status: 'single-page', providerTimeFilter: spotHistoryProviderTimeFilter('bitvavo'), coverage: 'unverified',
    permissionVerification: 'not-verified', connectorValidation: 'synthetic-only', economicValidation: 'unverified',
    taxImport: false, numberEncoding: 'source-number-text-with-json-pointers', recordsReceived: 1, recordsOutsideRange: 0,
    records: [{ row: 0, id: raw.id, orderId: raw.orderId, timestamp, symbol, side: 'buy', price: '30000', amount: '0.1', cost: '3000', fees: [{ currency: quote, cost: '0.01' }], normalization: 'ccxt-unverified', rawJson: JSON.stringify(raw), jsonNumberPaths: ['/operatorId', '/timestamp'], rawStatus: 'source-row', orderEvidence: { rawJson: JSON.stringify(order), jsonNumberPaths: ['/created', '/updated', '/fills/0/timestamp'] } }],
  };
}
