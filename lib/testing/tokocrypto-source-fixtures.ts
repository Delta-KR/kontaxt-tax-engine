import type { SpotHistoryResult } from '@/lib/connectors/spot-history';

/** Invented private source rows. No real account or completed accounting claim. */
export function makeTokocryptoSourceResult(ownerId: string, options: {
  symbol?: string; startDate?: string; endDate?: string; side?: 'buy' | 'sell';
  commission?: string; commissionAsset?: string; missingQuoteQty?: boolean;
} = {}): SpotHistoryResult {
  const symbol = options.symbol ?? 'BTC/USDT', startDate = options.startDate ?? '2026-09-27', endDate = options.endDate ?? startDate;
  const [base, quote] = symbol.split('/'), nativeSymbol = `${base}_${quote}`;
  const side = options.side ?? 'buy', startTime = Date.parse(`${startDate}T00:00:00+09:00`), endTime = Date.parse(`${endDate}T00:00:00+09:00`) + 86_400_000 - 1;
  const timestamp = Date.parse(`${startDate}T12:00:00+09:00`), requestedAt = new Date(endTime + 60_001).toISOString();
  const raw = { tradeId: '90071992547409931234567890', orderId: '90071992547409931234567', matchId: '12345',
    symbol: nativeSymbol, price: '30000.00000000', qty: '0.10000000',
    ...(options.missingQuoteQty ? {} : { quoteQty: '3000.00000000' }),
    commission: options.commission ?? '0.25000000', commissionAsset: options.commissionAsset ?? 'TKO',
    isBuyer: side === 'buy' ? '1' : '0', isMaker: '1', isBestMatch: '1',
    taxAmount: '0.0942900000000000', taxRate: '0.0021000000000000', rebateStatus: '10', time: String(timestamp) };
  const market = { symbol: nativeSymbol, baseAsset: base, quoteAsset: quote, type: '1', spotTradingEnable: '1',
    filters: [{ filterType: 'PRICE_FILTER', minPrice: '0.01', tickSize: '0.01' }] };
  return { schemaVersion: 1, ownerId, exchangeSlug: 'tokocrypto', adapterId: 'tokocrypto', adapterVersion: '4.5.78',
    credentialFingerprint: 'a'.repeat(64), scope: { exchangeSlug: 'tokocrypto', symbol, startDate, endDate },
    requestedRange: { startTime, endTime }, requestedAt, fetchedAt: requestedAt, status: 'single-page',
    providerTimeFilter: 'from-to-requested-unverified', coverage: 'unverified', permissionVerification: 'not-verified', connectorValidation: 'synthetic-only',
    economicValidation: 'unverified', taxImport: false, numberEncoding: 'source-number-text-with-json-pointers', recordsReceived: 1, recordsOutsideRange: 0,
    tokocryptoEvidence: { market: { symbol: nativeSymbol, base, quote, rawJson: JSON.stringify(market), jsonNumberPaths: ['/type', '/spotTradingEnable'] },
      request: { method: 'GET', path: '/open/v1/orders/trades', symbol: nativeSymbol, startTime, endTime, limit: 100 }, pageTradeIds: [raw.tradeId] },
    records: [{ row: 0, id: raw.tradeId, orderId: raw.orderId, timestamp, symbol, side, price: raw.price, amount: raw.qty, cost: raw.quoteQty ?? null,
      fees: [{ currency: raw.commissionAsset, cost: raw.commission }], normalization: 'ccxt-unverified', rawStatus: 'source-row', rawJson: JSON.stringify(raw),
      jsonNumberPaths: ['/isBuyer', '/isMaker', '/isBestMatch', '/rebateStatus'] }] };
}
