import type { SpotHistoryResult } from '@/lib/connectors/spot-history';

/** Invented BitoPro fill. No private endpoint, real account or credential is used. */
export function syntheticBitoproSpotHistory(
  ownerId: string,
  scope: { symbol?: string; startDate?: string; endDate?: string } = {},
): SpotHistoryResult {
  const symbol = scope.symbol ?? 'BTC/USDT', startDate = scope.startDate ?? '2026-09-08', endDate = scope.endDate ?? startDate;
  const [base, quote] = symbol.split('/');
  const timestamp = Date.parse(`${startDate}T12:00:00+09:00`);
  const endTime = Date.parse(`${endDate}T00:00:00+09:00`) + 86_400_000 - 1;
  const fetchedAt = new Date(endTime + 1).toISOString();
  const raw = {
    tradeId: '123456', orderId: '654321', price: '30000.00', action: 'BUY',
    baseAmount: '0.10000000', quoteAmount: '3000.00000000', fee: '0.01000000', feeSymbol: quote,
    isTaker: true, createdTimestamp: String(timestamp),
  };
  return {
    schemaVersion: 1, ownerId, exchangeSlug: 'bitopro', adapterId: 'bitopro', adapterVersion: '4.5.78',
    credentialFingerprint: 'a'.repeat(64), scope: { exchangeSlug: 'bitopro', symbol: `${base}/${quote}`, startDate, endDate },
    requestedRange: { startTime: Date.parse(`${startDate}T00:00:00+09:00`), endTime }, requestedAt: fetchedAt, fetchedAt,
    status: 'single-page', providerTimeFilter: 'from-to-requested-unverified', coverage: 'unverified', permissionVerification: 'not-verified',
    connectorValidation: 'synthetic-only', economicValidation: 'unverified', taxImport: false,
    numberEncoding: 'source-number-text-with-json-pointers', recordsReceived: 1, recordsOutsideRange: 0,
    records: [{ row: 0, id: raw.tradeId, orderId: raw.orderId, timestamp, symbol, side: 'buy', price: '30000', amount: '0.1', cost: '3000',
      fees: [{ currency: quote, cost: '0.01' }], normalization: 'ccxt-unverified', rawJson: JSON.stringify(raw),
      jsonNumberPaths: ['/createdTimestamp'], rawStatus: 'source-row' }],
  };
}
