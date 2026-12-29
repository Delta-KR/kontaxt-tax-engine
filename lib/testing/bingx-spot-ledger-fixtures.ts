import type { SpotHistoryResult } from '@/lib/connectors/spot-history';

/** Invented native rows for tests, never a private account export. Commission
 * is the signed native field; its raw value survives the fee projection. */
export function makeBingxSpotLedgerResult(ownerId: string, options: {
  symbol?: string; startDate?: string; endDate?: string; side?: 'buy' | 'sell';
  commission?: string; commissionAsset?: string; accountId?: string;
} = {}): SpotHistoryResult {
  const symbol = options.symbol ?? 'BTC/USDT', startDate = options.startDate ?? '2026-09-27', endDate = options.endDate ?? startDate;
  const [base, quote] = symbol.split('/'), nativeSymbol = `${base}-${quote}`, side = options.side ?? 'buy';
  const commission = options.commission ?? (side === 'buy' ? '-0.0001' : '-3'), commissionAsset = options.commissionAsset ?? (side === 'buy' ? base : quote);
  const fee = /^-?0(?:\.0+)?(?:[eE][+-]?\d{1,4})?$/.test(commission) ? '0' : commission.startsWith('-') ? commission.slice(1) : `-${commission}`;
  const startTime = Date.parse(`${startDate}T00:00:00+09:00`), endTime = Date.parse(`${endDate}T00:00:00+09:00`) + 86_400_000 - 1;
  const timestamp = Date.parse(`${startDate}T12:00:00+09:00`), requestedAt = new Date(endTime + 60_001).toISOString();
  const raw = { symbol: nativeSymbol, id: '900719925474099312345678901234567890123456789012345678901234567890',
    orderId: '900719925474099312345678901234567890', price: '30000.00000000', qty: '0.10000000', quoteQty: '3000.00000000',
    commission, commissionAsset, time: String(timestamp), isBuyer: side === 'buy', isMaker: false };
  const market = { symbol: nativeSymbol, minQty: '0.0001826', maxQty: '18.2663756', minNotional: '0.5',
    maxNotional: '7588825.16352942', maxMarketNotional: '7588825.16352942', status: '1', tickSize: '0.01', stepSize: '0.000001',
    apiStateSell: true, apiStateBuy: true, timeOnline: '0', offTime: '0', maintainTime: '0', displayName: nativeSymbol };
  const account = { id: options.accountId ?? '987654321' };
  return { schemaVersion: 1, ownerId, exchangeSlug: 'bingx', adapterId: 'bingx', adapterVersion: '4.5.78',
    credentialFingerprint: 'a'.repeat(64), scope: { exchangeSlug: 'bingx', symbol, startDate, endDate },
    requestedRange: { startTime, endTime }, requestedAt, fetchedAt: requestedAt, status: 'single-page',
    providerTimeFilter: 'from-to-requested-unverified', coverage: 'unverified', permissionVerification: 'read-only-verified', connectorValidation: 'synthetic-only',
    economicValidation: 'unverified', taxImport: false, numberEncoding: 'source-number-text-with-json-pointers', recordsReceived: 1, recordsOutsideRange: 0,
    bingxEvidence: { market: { symbol: nativeSymbol, rawJson: JSON.stringify(market),
      jsonNumberPaths: ['/minQty', '/maxQty', '/minNotional', '/maxNotional', '/maxMarketNotional', '/status', '/tickSize', '/stepSize', '/timeOnline', '/offTime', '/maintainTime'] },
      request: { method: 'GET', path: '/openApi/spot/v1/trade/myTrades', symbol: nativeSymbol, startTime, endTime, limit: 100 },
      pageTradeIds: [raw.id], accountBefore: { ...account }, accountAfter: { ...account }, permissionsBefore: ['2'], permissionsAfter: ['2'] },
    records: [{ row: 0, id: raw.id, orderId: raw.orderId, timestamp, symbol, side, price: raw.price, amount: raw.qty, cost: raw.quoteQty,
      fees: [{ currency: commissionAsset, cost: fee }], normalization: 'ccxt-unverified', rawStatus: 'source-row', rawJson: JSON.stringify(raw),
      jsonNumberPaths: ['/id', '/orderId', '/commission', '/time'] }] };
}
