import type { SpotHistoryResult } from '@/lib/connectors/spot-history';

/** Invented private fills for contract tests; public market shape follows the
 * unsigned 2026-09-29 CCY_PAIR capture. This is not an account export. `fee` is
 * the native signed fees field, not a pre-normalized expense. */
export function makeCryptoComSpotLedgerResult(ownerId: string, options: {
  symbol?: string; startDate?: string; endDate?: string; side?: 'buy' | 'sell'; feeCurrency?: string;
  fee?: string; feeCredits?: string; timestampKind?: 'execution' | 'record-creation';
} = {}): SpotHistoryResult {
  const symbol = options.symbol ?? 'BTC/USD', startDate = options.startDate ?? '2026-09-27', endDate = options.endDate ?? startDate;
  const [base, quote] = symbol.split('/'), nativeSymbol = `${base}_${quote}`, side = options.side ?? 'buy';
  const startTime = Date.parse(`${startDate}T00:00:00+09:00`), endTime = Date.parse(`${endDate}T00:00:00+09:00`) + 86_400_000 - 1;
  const executionTime = Date.parse(`${startDate}T12:00:00+09:00`), creationTime = executionTime + 3;
  const execution = options.timestampKind !== 'record-creation', timestamp = execution ? executionTime : creationTime;
  const requestedAt = new Date(endTime + 60_001).toISOString(), accountId = 'synthetic-exchange-account';
  const feeCurrency = options.feeCurrency ?? quote, fees = options.fee ?? '-1.50000000';
  const raw = { account_id: accountId, event_date: startDate, journal_type: 'TRADING',
    traded_quantity: '0.10000000', traded_price: '30000.00000000', fees, fee_credits: options.feeCredits ?? '0',
    order_id: '900719925474099312345678901234567890',
    trade_id: '900719925474099312345678901234567890123456789012345678901234567890', trade_match_id: '4611686018455978480',
    client_oid: 'synthetic-client-oid', taker_side: 'MAKER', side: side.toUpperCase(), instrument_name: nativeSymbol,
    fee_instrument_name: feeCurrency, create_time: String(creationTime), create_time_ns: String(BigInt(creationTime) * 1_000_000n + 987_654n),
    match_count: '1', match_index: '0', isolation_id: '', isolation_type: '',
    ...(execution && { transact_time_ns: String(BigInt(executionTime) * 1_000_000n + 123_456n) }) };
  const market = { symbol: nativeSymbol, inst_type: 'CCY_PAIR', display_name: symbol, base_ccy: base, quote_ccy: quote,
    quote_decimals: '2', quantity_decimals: '5', price_tick_size: '0.01', qty_tick_size: '0.00001', max_leverage: '50',
    tradable: true, expiry_timestamp_ms: '0', beta_product: false, product_type: 'DIGITAL_CURRENCIES',
    margin_buy_enabled: true, margin_sell_enabled: true };
  return { schemaVersion: 1, ownerId, exchangeSlug: 'crypto-com-exchange', adapterId: 'cryptocom', adapterVersion: '4.5.78',
    credentialFingerprint: 'a'.repeat(64), scope: { exchangeSlug: 'crypto-com-exchange', symbol, startDate, endDate },
    requestedRange: { startTime, endTime }, requestedAt, fetchedAt: requestedAt, status: 'single-page',
    providerTimeFilter: 'from-to-requested-unverified', coverage: 'unverified', permissionVerification: 'not-verified', connectorValidation: 'synthetic-only',
    economicValidation: 'unverified', taxImport: false, numberEncoding: 'source-number-text-with-json-pointers', recordsReceived: 1, recordsOutsideRange: 0,
    cryptoComEvidence: { market: { rawJson: JSON.stringify(market), jsonNumberPaths: ['/quote_decimals', '/quantity_decimals', '/expiry_timestamp_ms'] },
      request: { method: 'POST', path: '/exchange/v1/private/get-trades', instrumentName: nativeSymbol, startTime, endTime: endTime + 1, limit: 100 },
      pageTradeIds: [raw.trade_id], accountId },
    records: [{ row: 0, id: raw.trade_id, orderId: raw.order_id, timestamp, symbol, side, price: raw.traded_price, amount: raw.traded_quantity, cost: '3000',
      fees: [{ currency: feeCurrency, cost: fees.startsWith('-') ? fees.slice(1) : fees }], normalization: 'ccxt-unverified', rawStatus: 'source-row', rawJson: JSON.stringify(raw),
      jsonNumberPaths: ['/trade_id', '/order_id', '/trade_match_id', '/create_time', '/create_time_ns', '/match_count', '/match_index', ...(execution ? ['/transact_time_ns'] : [])] }] };
}
