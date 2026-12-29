import {
  DIRECT_SPOT_HISTORY_VERSION,
  type DirectSpotHistoryProvider,
  type DirectSpotHistoryResult,
} from '@/lib/connectors/direct-spot-history.types';

/** Invented source records for local tests and previews; never contacts a provider. */
export function syntheticDirectSpotHistory(
  ownerId: string,
  exchangeSlug: DirectSpotHistoryProvider = 'ourbit',
  scope: { symbol?: string; startDate?: string; endDate?: string } = {},
): DirectSpotHistoryResult {
  const symbol = scope.symbol ?? 'BTC/USDT';
  const startDate = scope.startDate ?? '2026-09-08';
  const endDate = scope.endDate ?? startDate;
  const timestamp = Date.parse(`${startDate}T12:00:00+09:00`);
  const requestedAt = new Date(Date.parse(`${endDate}T00:00:00+09:00`) + 86_400_000).toISOString();
  const nativeSymbol = symbol.replace(
    '/',
    exchangeSlug === 'binance-tr' || exchangeSlug === 'pionex' ? '_' : '',
  );
  const raw =
    exchangeSlug === 'pionex'
      ? {
          id: 'fill-1',
          orderId: 'order-1',
          symbol: nativeSymbol,
          side: 'BUY',
          role: 'TAKER',
          price: '30000',
          size: '0.1',
          fee: '0.01',
          feeCoin: 'USDT',
          timestamp: String(timestamp),
        }
      : {
          symbol: nativeSymbol,
          [exchangeSlug === 'binance-tr' ? 'tradeId' : 'id']: 'fill-1',
          orderId: 'order-1',
          price: '30000',
          qty: '0.1',
          quoteQty: '3000',
          commission: '0.01',
          commissionAsset: 'USDT',
          time: String(timestamp),
          isBuyer: exchangeSlug === 'binance-tr' ? '1' : true,
          isMaker: false,
          isSelfTrade: false,
        };
  return {
    schemaVersion: 1,
    ownerId,
    exchangeSlug,
    adapterId: `direct:${exchangeSlug}`,
    adapterVersion: DIRECT_SPOT_HISTORY_VERSION,
    credentialFingerprint: 'a'.repeat(64),
    scope: { exchangeSlug, symbol, startDate, endDate },
    requestedRange: {
      startTime: Date.parse(`${startDate}T00:00:00+09:00`),
      endTime: Date.parse(`${endDate}T00:00:00+09:00`) + 86_400_000 - 1,
    },
    requestedAt,
    fetchedAt: requestedAt,
    status: 'single-page',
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
        id: 'fill-1',
        orderId: 'order-1',
        timestamp,
        symbol,
        side: 'buy',
        price: '30000',
        amount: '0.1',
        cost: exchangeSlug === 'pionex' ? null : '3000',
        fees: [{ cost: '0.01', currency: 'USDT' }],
        normalization: 'source-fields-unverified',
        rawStatus: 'source-row',
        rawJson: JSON.stringify(raw),
        jsonNumberPaths:
          exchangeSlug === 'pionex'
            ? ['/timestamp']
            : exchangeSlug === 'binance-tr'
              ? ['/time', '/isBuyer']
              : ['/time'],
      },
    ],
  };
}
