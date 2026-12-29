import type { CcxtSpotFill } from './ccxt-spot-ledger';
import { assertGrossConsistent, fail, ledgerDecimal } from './spot-ledger-values';

const fields = new Set([
  'tradeId', 'orderId', 'price', 'action', 'baseAmount', 'quoteAmount',
  'fee', 'feeSymbol', 'isTaker', 'timestamp', 'createdTimestamp', 'pair',
]);
const nativeId = /^[1-9]\d{0,39}$/;
const currency = /^[A-Z0-9]{1,16}$/;
type Source = Record<string, string | boolean | null>;
function text(raw: Source, key: string): string {
  if (!Object.hasOwn(raw, key)) return fail();
  const value = raw[key];
  if (typeof value !== 'string' || !value || value.length > 256) return fail();
  return value;
}
function milliseconds(value: string): number {
  if (!/^\d{1,16}$/.test(value)) return fail();
  const time = Number(value);
  if (!Number.isSafeInteger(time) || time < 0 || !Number.isFinite(new Date(time).getTime())) return fail();
  return time;
}

/** BitoPro v3 GET /orders/trades/{pair}, the regular spot order-fill endpoint.
 * https://github.com/bitoex/bitopro-official-api-docs/blob/master/api/v3/private/get_trades_data.md
 * Pair is bound by the fixed request path and owner-signed receipt; documented
 * rows omit it. CCXT reads an optional pair, so require an exact match if present.
 * Reject unrecognized margin/borrow/position fields instead of inferring cash
 * scope from CCXT's generic type=spot flag (which this adapter forwards).
 * quoteAmount is native gross; pinned CCXT instead computes normalized cost.
 * createdTimestamp supersedes timestamp; conflicting clocks are not imported. */
export function parseBitoproSpotFill(value: unknown, symbol: string): CcxtSpotFill {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return fail();
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return fail();
  for (const [key, item] of Object.entries(value)) {
    if (!fields.has(key) || (item !== null && typeof item !== 'string' && typeof item !== 'boolean')) return fail();
  }
  const raw = value as Source;
  if (typeof symbol !== 'string' || !/^[A-Z0-9]{1,16}\/[A-Z0-9]{1,16}$/.test(symbol)) return fail();
  const [base, quote] = symbol.split('/');
  if (base === quote || (Object.hasOwn(raw, 'pair') && raw.pair !== `${base}_${quote}`.toLowerCase())) return fail();
  const tradeId = text(raw, 'tradeId'), orderId = text(raw, 'orderId');
  if (!nativeId.test(tradeId) || !nativeId.test(orderId)) return fail();
  const action = text(raw, 'action');
  if (action !== 'BUY' && action !== 'SELL') return fail();
  if (Object.hasOwn(raw, 'isTaker') && typeof raw.isTaker !== 'boolean') return fail();
  const time = milliseconds(text(raw, 'createdTimestamp'));
  if (Object.hasOwn(raw, 'timestamp') && milliseconds(text(raw, 'timestamp')) !== time) return fail();
  const price = text(raw, 'price'), amount = text(raw, 'baseAmount'), cost = text(raw, 'quoteAmount');
  const fee = text(raw, 'fee'), feeCurrency = text(raw, 'feeSymbol');
  if (!currency.test(feeCurrency)) return fail();
  ledgerDecimal(price, true);
  ledgerDecimal(amount, true);
  ledgerDecimal(cost, true);
  ledgerDecimal(fee, false);
  assertGrossConsistent(price, amount, cost);
  return { tradeId, orderId, time, side: action === 'BUY' ? 'buy' : 'sell', price, amount, cost, fee, feeCurrency };
}
