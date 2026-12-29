import type { SpotHistoryResult } from '@/lib/connectors/spot-history';
import { BITFINEX_CONFIG_KEYS } from '@/lib/connectors/bitfinex-spot-ledger';

/** Invented config and authenticated tuples, not a live export. `fee` and
 * `feeCurrency` are native signed values/code, before fee normalization. */
export function makeBitfinexSpotLedgerResult(ownerId: string, options: {
  symbol?: string; startDate?: string; endDate?: string; side?: 'buy' | 'sell';
  fee?: string; feeCurrency?: string; accountId?: string;
} = {}): SpotHistoryResult {
  const symbol = options.symbol ?? 'BTC/USD', startDate = options.startDate ?? '2026-09-27', endDate = options.endDate ?? startDate;
  const aliases: [string, string][] = [['UST', 'USDt'], ['UDC', 'USDC'], ['DOG', 'MDOGE'], ['IOT', 'IOTA']];
  const native = (value: string) => aliases.find(([, canonical]) => canonical.toUpperCase() === value)?.[0] ?? value;
  const [base, quote] = symbol.split('/').map(native);
  const pair = base.length === 3 && quote.length === 3 ? base + quote : `${base}:${quote}`, nativeSymbol = `t${pair}`;
  const side = options.side ?? 'buy', fee = options.fee ?? '-1.5', feeCurrency = options.feeCurrency ?? quote;
  const canonicalFee = (aliases.find(([key]) => key === feeCurrency)?.[1] ?? feeCurrency).toUpperCase();
  const zeroFee = /^-?0(?:\.0+)?(?:[eE][+-]?\d{1,4})?$/.test(fee);
  const feeCost = zeroFee ? '0' : fee.startsWith('-') ? fee.slice(1) : `-${fee}`;
  const startTime = Date.parse(`${startDate}T00:00:00+09:00`), endTime = Date.parse(`${endDate}T00:00:00+09:00`) + 86_400_000 - 1;
  const timestamp = Date.parse(`${startDate}T12:00:00+09:00`), requestedAt = new Date(endTime + 60_001).toISOString();
  const tradeId = '900719925474099312345678901234567890123456789012345678901234567890';
  const orderId = '900719925474099312345678901234567890';
  const tuple = [tradeId, nativeSymbol, String(timestamp), orderId, side === 'buy' ? '0.10000000' : '-0.10000000',
    '30000.00000000', 'EXCHANGE LIMIT', '29900.00000000', '1', fee, feeCurrency, null];
  const account = { id: options.accountId ?? '987654321', paperTrading: false as const };
  const permissions: [string, '0' | '1', '0'][] = [['account', '1', '0'], ['history', '1', '0']];
  return { schemaVersion: 1, ownerId, exchangeSlug: 'bitfinex', adapterId: 'bitfinex', adapterVersion: '4.5.78',
    credentialFingerprint: 'a'.repeat(64), scope: { exchangeSlug: 'bitfinex', symbol, startDate, endDate },
    requestedRange: { startTime, endTime }, requestedAt, fetchedAt: requestedAt, status: 'single-page',
    providerTimeFilter: 'from-to-requested-unverified', coverage: 'unverified', permissionVerification: 'read-only-verified', connectorValidation: 'synthetic-only',
    economicValidation: 'unverified', taxImport: false, numberEncoding: 'source-number-text-with-json-pointers', recordsReceived: 1, recordsOutsideRange: 0,
    bitfinexEvidence: { market: { config: BITFINEX_CONFIG_KEYS, rawJson: JSON.stringify([[pair], ['BTCF0:USTF0'], ['AAPL:USD'], aliases, [['IOT', 'Mi|MegaIOTA']]]), jsonNumberPaths: [] },
      request: { method: 'POST', path: `/v2/auth/r/trades/${nativeSymbol}/hist`, symbol: nativeSymbol, startTime, endTime, limit: 100, sort: -1 },
      pageTradeIds: [tradeId], accountBefore: { ...account }, accountAfter: { ...account }, permissionsBefore: permissions.map(row => [...row]), permissionsAfter: permissions.map(row => [...row]) },
    records: [{ row: 0, id: tradeId, orderId, timestamp, symbol, side, price: '30000.00000000', amount: '0.10000000', cost: '3000',
      fees: [{ currency: canonicalFee, cost: feeCost }], normalization: 'ccxt-unverified', rawStatus: 'source-row', rawJson: JSON.stringify(tuple),
      jsonNumberPaths: ['/0', '/2', '/3', '/4', '/5', '/7', '/8', '/9'] }] };
}
