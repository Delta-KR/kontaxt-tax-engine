import { spotHistoryProviderTimeFilter, type SpotHistoryResult } from '@/lib/connectors/spot-history';

/** Invented asset fill on a verified spot market; no private account response.
 * Funding/borrowing coverage is not inferred from this synthetic trade. */
export function syntheticWhitebitSpotHistory(
  ownerId: string,
  scope: { symbol?: string; startDate?: string; endDate?: string } = {},
): SpotHistoryResult {
  const symbol = scope.symbol ?? 'BTC/USDT';
  const startDate = scope.startDate ?? '2026-09-08', endDate = scope.endDate ?? startDate;
  const second = Date.parse(`${startDate}T12:00:00+09:00`) / 1000;
  const timestamp = second * 1000 + 123;
  const endTime = Date.parse(`${endDate}T00:00:00+09:00`) + 86_400_000 - 1;
  const requestedAt = new Date(endTime + 1).toISOString();
  const quote = symbol.split('/')[1];
  const raw = {
    id: '123456', orderId: '654321', clientOrderId: '', time: `${second}.123456`,
    side: 'buy', role: '2', amount: '0.10000000', price: '30000.00',
    deal: '3000.00000000', fee: '0.01000000', feeAsset: quote,
  };
  return {
    schemaVersion: 1, ownerId, exchangeSlug: 'whitebit', adapterId: 'whitebit', adapterVersion: '4.5.78',
    credentialFingerprint: 'a'.repeat(64), scope: { exchangeSlug: 'whitebit', symbol, startDate, endDate },
    requestedRange: { startTime: Date.parse(`${startDate}T00:00:00+09:00`), endTime }, requestedAt, fetchedAt: requestedAt,
    status: 'single-page', providerTimeFilter: spotHistoryProviderTimeFilter('whitebit'), coverage: 'unverified',
    permissionVerification: 'not-verified', connectorValidation: 'synthetic-only', economicValidation: 'unverified',
    taxImport: false, numberEncoding: 'source-number-text-with-json-pointers', recordsReceived: 1, recordsOutsideRange: 0,
    records: [{ row: 0, id: raw.id, orderId: raw.orderId, timestamp, symbol, side: 'buy',
      price: '30000', amount: '0.1', cost: '3000', fees: [{ currency: quote, cost: '0.01' }],
      normalization: 'ccxt-unverified', rawJson: JSON.stringify(raw),
      jsonNumberPaths: ['/id', '/orderId', '/time', '/role'], rawStatus: 'source-row' }],
  };
}
