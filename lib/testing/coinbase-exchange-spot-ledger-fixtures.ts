import type { SpotHistoryResult } from '@/lib/connectors/spot-history';

/** Invented Exchange fixtures only; never private customer evidence. */
export function syntheticCoinbaseExchangeSpotHistory(ownerId: string, scope: { symbol?: string; startDate?: string; endDate?: string } = {}): SpotHistoryResult {
  const symbol = scope.symbol ?? 'BTC/USD', startDate = scope.startDate ?? '2026-09-27', endDate = scope.endDate ?? startDate;
  const [base, quote] = symbol.split('/'), productId = `${base}-${quote}`;
  const startTime = Date.parse(`${startDate}T00:00:00+09:00`), endTime = Date.parse(`${endDate}T00:00:00+09:00`) + 86_400_000 - 1;
  const timestamp = Date.parse(`${startDate}T12:00:00+09:00`), requestedAt = new Date(endTime + 60_001).toISOString();
  const raw = { trade_id: '900719925474099312345678901234567890123456789012345678901234567890',
    product_id: productId, order_id: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
    user_id: '5cf6e115aaf44503db300f1e', profile_id: '11111111-2222-4333-8444-555555555555',
    created_at: new Date(timestamp).toISOString().replace('.000Z', '.000123Z'),
    price: '30000.00', size: '0.10000000', fee: '1.50000000', side: 'buy',
    funding_currency: quote, settled: true, liquidity: 'T', usd_volume: '3000.00', market_type: 'spot' };
  return { schemaVersion: 1, ownerId, exchangeSlug: 'coinbase-exchange', adapterId: 'coinbaseexchange', adapterVersion: '4.5.78',
    credentialFingerprint: 'a'.repeat(64), scope: { exchangeSlug: 'coinbase-exchange', symbol, startDate, endDate },
    requestedRange: { startTime, endTime }, requestedAt, fetchedAt: requestedAt,
    status: 'single-page', providerTimeFilter: 'from-to-requested-unverified', coverage: 'unverified', permissionVerification: 'not-verified',
    connectorValidation: 'synthetic-only', economicValidation: 'unverified', taxImport: false, numberEncoding: 'source-number-text-with-json-pointers',
    recordsReceived: 1, recordsOutsideRange: 0,
    coinbaseExchangeEvidence: { product: { rawJson: JSON.stringify({ id: productId, base_currency: base, quote_currency: quote,
      base_increment: '0.00000001', quote_increment: '0.01', display_name: symbol, min_market_funds: '1', margin_enabled: false,
      post_only: false, limit_only: false, cancel_only: false, status: 'online', status_message: '', auction_mode: false }), jsonNumberPaths: [] },
      request: { method: 'GET', path: '/fills', productId, marketType: 'spot', startDate: new Date(startTime).toISOString(), endDate: new Date(endTime + 1).toISOString(), limit: 100 } },
    records: [{ row: 0, id: raw.trade_id, orderId: raw.order_id, timestamp, symbol, side: 'buy', price: '30000', amount: '0.1', cost: '3000',
      fees: [{ currency: quote, cost: '1.5' }], normalization: 'ccxt-unverified', rawStatus: 'source-row', rawJson: JSON.stringify(raw), jsonNumberPaths: ['/trade_id'] }] };
}
