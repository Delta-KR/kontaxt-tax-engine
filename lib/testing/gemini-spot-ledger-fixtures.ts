import type { SpotHistoryResult } from '@/lib/connectors/spot-history';

/** Invented ordinary spot fill only; no exchange account, key or API response. */
export function syntheticGeminiSpotHistory(
  ownerId: string,
  scope: { symbol?: string; startDate?: string; endDate?: string } = {},
): SpotHistoryResult {
  const symbol = scope.symbol ?? 'BTC/USD';
  const startDate = scope.startDate ?? '2026-09-21', endDate = scope.endDate ?? startDate;
  const timestamp = Date.parse(`${startDate}T12:00:00+09:00`);
  const endTime = Date.parse(`${endDate}T00:00:00+09:00`) + 86_400_000 - 1;
  const requestedAt = new Date(endTime + 1).toISOString();
  const raw = {
    price: '100.00', amount: '0.500', timestamp: String(timestamp / 1000), timestampms: String(timestamp),
    type: 'Buy', aggressor: true, fee_currency: symbol.split('/')[1], fee_amount: '0.10',
    tid: '9007199254740993', order_id: '9007199254740995', exchange: 'gemini',
    is_auction_fill: false, is_clearing_fill: false, symbol: symbol.replace('/', ''),
  };
  return {
    schemaVersion: 1, ownerId, exchangeSlug: 'gemini', adapterId: 'gemini', adapterVersion: '4.5.78',
    credentialFingerprint: 'a'.repeat(64), scope: { exchangeSlug: 'gemini', symbol, startDate, endDate },
    requestedRange: { startTime: Date.parse(`${startDate}T00:00:00+09:00`), endTime }, requestedAt, fetchedAt: requestedAt,
    status: 'single-page', providerTimeFilter: 'since-requested-unverified', coverage: 'unverified',
    permissionVerification: 'not-verified', connectorValidation: 'synthetic-only', economicValidation: 'unverified',
    taxImport: false, numberEncoding: 'source-number-text-with-json-pointers', recordsReceived: 1, recordsOutsideRange: 0,
    records: [{ row: 0, id: raw.tid, orderId: raw.order_id, timestamp, symbol, side: 'buy',
      price: '100', amount: '0.5', cost: '50', fees: [{ currency: raw.fee_currency, cost: '0.1' }],
      normalization: 'ccxt-unverified', rawJson: JSON.stringify(raw),
      jsonNumberPaths: ['/timestamp', '/timestampms', '/tid'], rawStatus: 'source-row' }],
  };
}
