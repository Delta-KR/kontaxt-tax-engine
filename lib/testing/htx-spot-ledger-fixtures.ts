import type { SpotHistoryResult } from '@/lib/connectors/spot-history';

/** Invented HTX records for contract tests, never a private account export. */
export function syntheticHtxSpotHistory(ownerId: string, options: {
  symbol?: string; startDate?: string; endDate?: string; side?: 'buy' | 'sell'; feeMode?: 'ordinary' | 'ht' | 'zero'; from?: string;
} = {}): SpotHistoryResult {
  const symbol = options.symbol ?? 'BTC/USDT', startDate = options.startDate ?? '2026-09-27', endDate = options.endDate ?? startDate;
  const [base, quote] = symbol.toLowerCase().split('/'), nativeSymbol = `${base}${quote}`, side = options.side ?? 'buy';
  const startTime = Date.parse(`${startDate}T00:00:00+09:00`), endTime = Date.parse(`${endDate}T00:00:00+09:00`) + 86_400_000 - 1;
  const timestamp = Date.parse(`${startDate}T12:00:00+09:00`), requestedAt = new Date(endTime + 60_001).toISOString();
  const feeMode = options.feeMode ?? 'ordinary', nativeFee = side === 'buy' ? base : quote;
  const raw = { id: '900719925474099312345678901234567890123456789012345678901234567890',
    'order-id': '900719925474099312345678901234567890', 'match-id': '5014', 'trade-id': '1085', symbol: nativeSymbol,
    type: `${side}-market`, price: '30000.00', 'filled-amount': '0.10000000', 'created-at': String(timestamp),
    'filled-fees': feeMode === 'ht' ? '' : feeMode === 'zero' ? '0' : side === 'buy' ? '0.00020000' : '1.50000000',
    'fee-currency': nativeFee, 'filled-points': feeMode === 'ht' ? '0.01000000' : '0',
    'fee-deduct-currency': feeMode === 'ht' ? 'ht' : '', 'fee-deduct-state': feeMode === 'ht' ? 'done' : '', source: 'spot-api', role: 'taker' };
  const market = { 'base-currency': base, 'quote-currency': quote, 'price-precision': '2', 'amount-precision': '6',
    'symbol-partition': 'main', symbol: nativeSymbol, state: 'online', 'value-precision': '8', 'min-order-amt': '0.00001',
    'max-order-amt': '1000', 'min-order-value': '5', 'limit-order-min-order-amt': '0.00001', 'limit-order-max-order-amt': '1000',
    'limit-order-max-buy-amt': '1000', 'limit-order-max-sell-amt': '1000', 'buy-limit-must-less-than': '1.1',
    'sell-limit-must-greater-than': '0.9', 'sell-market-min-order-amt': '0.00001', 'sell-market-max-order-amt': '1000',
    'buy-market-max-order-value': '1000000', 'market-sell-order-rate-must-less-than': '0.1', 'market-buy-order-rate-must-less-than': '0.1',
    'leverage-ratio': '10', 'super-margin-leverage-ratio': '5', 'api-trading': 'enabled', tags: '' };
  return { schemaVersion: 1, ownerId, exchangeSlug: 'htx', adapterId: 'htx', adapterVersion: '4.5.78',
    credentialFingerprint: 'a'.repeat(64), scope: { exchangeSlug: 'htx', symbol, startDate, endDate },
    requestedRange: { startTime, endTime }, requestedAt, fetchedAt: requestedAt, status: 'single-page',
    providerTimeFilter: 'from-to-requested-unverified', coverage: 'unverified', permissionVerification: 'not-verified', connectorValidation: 'synthetic-only',
    economicValidation: 'unverified', taxImport: false, numberEncoding: 'source-number-text-with-json-pointers', recordsReceived: 1, recordsOutsideRange: 0,
    htxEvidence: { market: { rawJson: JSON.stringify(market), jsonNumberPaths: ['/price-precision', '/amount-precision', '/value-precision', '/leverage-ratio'] },
      request: { method: 'GET', path: '/v1/order/matchresults', symbol: nativeSymbol, startTime, endTime, size: 100, direct: 'next',
        ...(options.from === undefined ? {} : { from: options.from }) }, pageRecordIds: [raw.id],
      pagination: { nextFrom: raw.id === options.from ? null : raw.id, state: raw.id === options.from ? 'stalled' : 'next-page-available' } },
    records: [{ row: 0, id: raw.id, orderId: raw['order-id'], timestamp, symbol, side, price: raw.price, amount: raw['filled-amount'], cost: '3000',
      fees: [{ currency: feeMode === 'ht' ? 'HT' : nativeFee.toUpperCase(), cost: feeMode === 'ht' ? raw['filled-points'] : raw['filled-fees'] }],
      normalization: 'ccxt-unverified', rawStatus: 'source-row', rawJson: JSON.stringify(raw), jsonNumberPaths: ['/id', '/order-id', '/created-at', '/match-id', '/trade-id'] }] };
}
