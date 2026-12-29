import { LIMITED_SPOT_PROVIDERS, LIMITED_SPOT_VERSION, limitedSpotHistoryTimeRange, type LimitedSpotHistoryResult } from '@/lib/connectors/limited-spot-history';

/** Invented execution; no exchange account, network request or real key.
 * Tests default to noon on the selected end date. A browser harness supplies
 * its current time so previous-day and current-day ranges follow the reader. */
export function syntheticKorbitSpotHistory(
  ownerId: string,
  scope: { symbol?: string; startDate?: string; endDate?: string; accountSeq?: string } = {},
  now?: number,
): LimitedSpotHistoryResult {
  const symbol = scope.symbol ?? 'BTC/KRW', startDate = scope.startDate ?? '2026-09-22', endDate = scope.endDate ?? startDate;
  const accountSeq = scope.accountSeq ?? '1', requestedTime = now ?? Date.parse(`${endDate}T12:00:00+09:00`);
  const pinnedScope = { exchangeSlug: 'korbit' as const, symbol, startDate, endDate, accountSeq };
  const requestedRange = limitedSpotHistoryTimeRange(pinnedScope, requestedTime);
  if (!requestedRange) throw new Error('Synthetic Korbit scope is outside the supported time range.');
  const timestamp = Math.min(Date.parse(`${startDate}T06:00:00+09:00`), requestedRange.endTime);
  const requestedAt = new Date(requestedTime).toISOString();
  const raw = {
    symbol: symbol.replace('/', '_').toLowerCase(), tradeId: '9007199254740993123', orderId: '9007199254740993124',
    side: 'buy', price: '100000000.00000000', qty: '0.00100000', amt: '100000.00000000',
    tradedAt: String(timestamp), isTaker: true, feeCurrency: symbol.split('/')[1].toLowerCase(), feeQty: '50.00000000',
  };
  return {
    schemaVersion: 1, ownerId, exchangeSlug: 'korbit', adapterId: 'native:korbit', adapterVersion: LIMITED_SPOT_VERSION,
    // Synthetic account labels are distinct; real fingerprints are server-made.
    credentialFingerprint: accountSeq === '1' ? 'a'.repeat(64) : accountSeq.padStart(64, 'b'),
    scope: pinnedScope, requestedRange,
    requestedAt, fetchedAt: requestedAt, status: 'single-page',
    rangeStatus: requestedRange.endTime < Date.parse(`${endDate}T23:59:59.999+09:00`) ? 'current-kst-day-partial' : 'full-kst-days',
    coverage: 'unverified', permissionVerification: 'not-verified', connectorValidation: 'synthetic-only', economicValidation: 'unverified', taxImport: false,
    numberEncoding: 'source-number-text-with-json-pointers', requestsMade: 1, constraints: [...LIMITED_SPOT_PROVIDERS.korbit.constraints],
    recordsReceived: 1, recordsOutsideRange: 0,
    records: [{ row: 0, id: raw.tradeId, orderId: raw.orderId, timestamp, symbol, side: 'buy', price: raw.price, amount: raw.qty, cost: raw.amt,
      fees: [{ currency: raw.feeCurrency, cost: raw.feeQty }], normalization: 'source-fields-unverified', rawJson: JSON.stringify(raw),
      jsonNumberPaths: ['/tradeId', '/orderId', '/tradedAt'], rawStatus: 'source-row' }],
  };
}
