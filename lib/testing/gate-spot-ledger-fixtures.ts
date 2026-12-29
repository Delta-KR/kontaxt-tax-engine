import type { SpotHistoryResult } from '@/lib/connectors/spot-history';

/** Invented global Gate fixtures; never downloaded private trade evidence. */
export function syntheticGateSpotHistory(ownerId: string, options: {
  symbol?: string; startDate?: string; endDate?: string; tradeQuote?: string; tradeQuotes?: string[] | null; legacy?: boolean;
} = {}): SpotHistoryResult {
  const symbol = options.symbol ?? 'BTC/USDT', startDate = options.startDate ?? '2026-09-27', endDate = options.endDate ?? startDate;
  const [base, quote] = symbol.split('/'), id = `${base}_${quote}`, tradeQuote = options.tradeQuote ?? quote;
  const startTime = Date.parse(`${startDate}T00:00:00+09:00`), endTime = Date.parse(`${endDate}T00:00:00+09:00`) + 86_400_000 - 1;
  const timestamp = Date.parse(`${startDate}T12:00:00+09:00`), requestedAt = new Date(endTime + 60_001).toISOString();
  const raw = { id: '900719925474099312345678901234567890123456789012345678901234567890', order_id: '900719925474099312345678901234567890',
    create_time: String(timestamp / 1000), create_time_ms: `${timestamp}.456`, currency_pair: id, side: 'buy', role: 'taker',
    amount: '0.10000000', price: '30000.00', fee: '1.50000000', fee_currency: tradeQuote, point_fee: '0', gt_fee: '0',
    sequence_id: '123456', text: 'apiv4', amend_text: '', ...(!options.legacy && { deal: '3000.000000', trade_quote: tradeQuote }) };
  const market = { id, base, base_name: base, quote, quote_name: quote,
    ...(!options.legacy && { trade_quotes: options.tradeQuotes === undefined ? (tradeQuote === quote ? null : [tradeQuote]) : options.tradeQuotes }),
    fee: '0.2', min_base_amount: '0.00001', min_quote_amount: '1', max_base_amount: null, max_quote_amount: null,
    amount_precision: '8', precision: '6', trade_status: 'tradable', sell_start: '1516378650', buy_start: '1516378650', delisting_time: '0',
    type: 'normal', st_tag: false, up_rate: '0.05', down_rate: '0.02', slippage: '0.05', market_order_max_stock: null, market_order_max_money: '0' };
  return { schemaVersion: 1, ownerId, exchangeSlug: 'gate', adapterId: 'gate', adapterVersion: '4.5.78',
    credentialFingerprint: 'a'.repeat(64), scope: { exchangeSlug: 'gate', symbol, startDate, endDate },
    requestedRange: { startTime, endTime }, requestedAt, fetchedAt: requestedAt, status: 'single-page',
    providerTimeFilter: 'from-to-requested-unverified', coverage: 'unverified', permissionVerification: 'not-verified', connectorValidation: 'synthetic-only',
    economicValidation: 'unverified', taxImport: false, numberEncoding: 'source-number-text-with-json-pointers', recordsReceived: 1, recordsOutsideRange: 0,
    gateEvidence: { market: { rawJson: JSON.stringify(market), jsonNumberPaths: ['/amount_precision', '/precision', '/sell_start', '/buy_start', '/delisting_time'] },
      request: { method: 'GET', path: '/api/v4/spot/my_trades', currencyPair: id, from: Math.floor(startTime / 1000), to: Math.floor(endTime / 1000), page: 1, limit: 100 } },
    records: [{ row: 0, id: raw.id, orderId: raw.order_id, timestamp, symbol, side: 'buy', price: raw.price, amount: raw.amount, cost: '3000',
      fees: [{ currency: tradeQuote, cost: raw.fee }], normalization: 'ccxt-unverified', rawStatus: 'source-row', rawJson: JSON.stringify(raw), jsonNumberPaths: ['/id', '/create_time'] }] };
}
