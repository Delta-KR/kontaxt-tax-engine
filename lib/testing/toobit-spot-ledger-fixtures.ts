import type { SpotHistoryResult } from '@/lib/connectors/spot-history';

/** Invented documented shapes only; no private response or real credentials. */
export function syntheticToobitSpotHistory(
  ownerId: string,
  scope: { symbol?: string; startDate?: string; endDate?: string } = {},
): SpotHistoryResult {
  const symbol = scope.symbol ?? 'BTC/USDT',
    startDate = scope.startDate ?? '2026-09-08',
    endDate = scope.endDate ?? startDate;
  const timestamp = Date.parse(`${startDate}T12:00:00+09:00`);
  const endTime = Date.parse(`${endDate}T00:00:00+09:00`) + 86_400_000 - 1;
  const requestedAt = new Date(endTime + 1).toISOString();
  const raw = {
    id: '123456',
    symbol: symbol.replace('/', ''),
    symbolName: symbol.replace('/', ''),
    orderId: '654321',
    matchOrderId: '654322',
    price: '30000.00',
    qty: '0.10000000',
    commission: '0.01000000',
    commissionAsset: 'USDT',
    time: String(timestamp),
    isBuyer: true,
    isMaker: false,
    fee: { feeCoinId: 'USDT', feeCoinName: 'USDT', fee: '0.0100' },
    feeCoinId: 'USDT',
    feeAmount: '0.01',
    makerRebate: '0',
    ticketId: '654323',
  };
  return {
    schemaVersion: 1,
    ownerId,
    exchangeSlug: 'toobit',
    adapterId: 'toobit',
    adapterVersion: '4.5.78',
    credentialFingerprint: 'a'.repeat(64),
    scope: { exchangeSlug: 'toobit', symbol, startDate, endDate },
    requestedRange: { startTime: Date.parse(`${startDate}T00:00:00+09:00`), endTime },
    requestedAt,
    fetchedAt: requestedAt,
    status: 'single-page',
    providerTimeFilter: 'since-requested-unverified',
    coverage: 'unverified',
    permissionVerification: 'not-verified',
    connectorValidation: 'synthetic-only',
    economicValidation: 'unverified',
    taxImport: false,
    numberEncoding: 'source-number-text-with-json-pointers',
    recordsReceived: 1,
    recordsOutsideRange: 0,
    records: [
      {
        row: 0,
        id: '123456',
        orderId: '654321',
        timestamp,
        symbol,
        side: 'buy',
        price: '30000',
        amount: '0.1',
        cost: '3000',
        fees: [{ currency: 'USDT', cost: '0.01' }],
        normalization: 'ccxt-unverified',
        rawJson: JSON.stringify(raw),
        jsonNumberPaths: ['/time'],
        rawStatus: 'source-row',
      },
    ],
  };
}
