import type { SpotHistoryResult } from '@/lib/connectors/spot-history';

/** Invented settled cash fill only; no exchange account, key or API response. */
export function syntheticBitbankSpotHistory(
  ownerId: string,
  scope: { symbol?: string; startDate?: string; endDate?: string } = {},
): SpotHistoryResult {
  const symbol = scope.symbol ?? 'BTC/JPY';
  const startDate = scope.startDate ?? '2026-09-08', endDate = scope.endDate ?? startDate;
  const timestamp = Date.parse(`${startDate}T12:00:00+09:00`);
  const endTime = Date.parse(`${endDate}T00:00:00+09:00`) + 86_400_000 - 1;
  const requestedAt = new Date(endTime + 1).toISOString();
  const raw = {
    trade_id: '123456', order_id: '654321', pair: symbol.replace('/', '_').toLowerCase(),
    side: 'buy', type: 'limit', amount: '0.10000000', price: '3000000.00',
    maker_taker: 'taker', fee_amount_base: '0.00000000', fee_amount_quote: '360.00',
    fee_occurred_amount_quote: '360.00', executed_at: String(timestamp),
  };
  return {
    schemaVersion: 1, ownerId, exchangeSlug: 'bitbank', adapterId: 'bitbank', adapterVersion: '4.5.78',
    credentialFingerprint: 'a'.repeat(64), scope: { exchangeSlug: 'bitbank', symbol, startDate, endDate },
    requestedRange: { startTime: Date.parse(`${startDate}T00:00:00+09:00`), endTime }, requestedAt, fetchedAt: requestedAt,
    status: 'single-page', providerTimeFilter: 'since-requested-unverified', coverage: 'unverified',
    permissionVerification: 'not-verified', connectorValidation: 'synthetic-only', economicValidation: 'unverified',
    taxImport: false, numberEncoding: 'source-number-text-with-json-pointers', recordsReceived: 1, recordsOutsideRange: 0,
    records: [{ row: 0, id: raw.trade_id, orderId: raw.order_id, timestamp, symbol, side: 'buy',
      price: '3000000', amount: '0.1', cost: '300000', fees: [{ currency: symbol.split('/')[1], cost: '360' }],
      normalization: 'ccxt-unverified', rawJson: JSON.stringify(raw),
      jsonNumberPaths: ['/trade_id', '/order_id', '/executed_at'], rawStatus: 'source-row' }],
  };
}
