import type { CcxtSpotFill } from './ccxt-spot-ledger';
import { fail, ledgerDecimal } from './spot-ledger-values';

const fields = new Set([
  'tid', 'order_id', 'client_order_id', 'symbol', 'price', 'amount',
  'timestamp', 'timestampms', 'type', 'aggressor', 'fee_currency', 'fee_amount',
  'exchange', 'is_auction_fill', 'is_clearing_fill', 'break',
]);
type Source = Record<string, string | boolean | null>;
const nativeId = /^\d{1,40}$/;
const currency = /^[A-Z0-9]{1,16}$/;
function text(raw: Source, key: string): string {
  const value = raw[key];
  if (!Object.hasOwn(raw, key) || typeof value !== 'string' || !value ||
      value.length > 256 || /[\u0000-\u001f\u007f]/.test(value)) return fail();
  return value;
}
function integerTime(value: string): number {
  if (!/^\d{1,16}$/.test(value)) return fail();
  const time = Number(value);
  if (!Number.isSafeInteger(time) || time < 0 || !Number.isFinite(new Date(time).getTime())) return fail();
  return time;
}

/** POST /v1/mytrades also serves perpetual accounts. The reader must first bind
 * an actual spot market; raw symbol is checked again because CCXT uses the
 * requested market in its projection and ignores the native symbol.
 * https://developer.gemini.com/trading/rest-api/orders/list-past-trades
 * Nonempty break values include full invalidations and manual reversals with
 * separate balance adjustments. Auction/clearing reconciliation is outside this
 * first subset. Omitted optional flags are not invented in the source row.
 * The explicit fee currency is retained; borrowing/funding coverage is unknown.
 * Gross is absent in the response and is explicitly derived by the caller. */
export function parseGeminiSpotFill(value: unknown, symbol: string): CcxtSpotFill {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return fail();
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return fail();
  for (const [key, item] of Object.entries(value)) {
    if (!fields.has(key) || (item !== null && typeof item !== 'string' && typeof item !== 'boolean')) return fail();
  }
  const raw = value as Source;
  if (typeof symbol !== 'string' || !/^[A-Z0-9]{1,16}\/[A-Z0-9]{1,16}$/.test(symbol)) return fail();
  const [base, quote] = symbol.split('/');
  const sourceSymbol = text(raw, 'symbol');
  if (base === quote || !/^[A-Za-z0-9]+$/.test(sourceSymbol) || sourceSymbol.toUpperCase() !== `${base}${quote}`) return fail();
  const tradeId = text(raw, 'tid'), orderId = text(raw, 'order_id');
  if (!nativeId.test(tradeId) || !nativeId.test(orderId) || BigInt(tradeId) === 0n || BigInt(orderId) === 0n) return fail();
  const time = integerTime(text(raw, 'timestampms'));
  if (Object.hasOwn(raw, 'timestamp')) {
    // The official timestamp type allows seconds or milliseconds. No clock is
    // used to guess a missing timestampms or to alter the original source row.
    const secondary = integerTime(text(raw, 'timestamp'));
    if (secondary !== time && secondary !== Math.floor(time / 1000)) return fail();
  }
  const side = text(raw, 'type');
  if (side !== 'Buy' && side !== 'Sell') return fail();
  if (Object.hasOwn(raw, 'break') && raw.break !== '') return fail();
  for (const key of ['is_auction_fill', 'is_clearing_fill']) {
    if (Object.hasOwn(raw, key) && raw[key] !== false) return fail();
  }
  if (Object.hasOwn(raw, 'aggressor') && typeof raw.aggressor !== 'boolean') return fail();
  if (Object.hasOwn(raw, 'exchange') && raw.exchange !== 'gemini') return fail();
  if (Object.hasOwn(raw, 'client_order_id') && (typeof raw.client_order_id !== 'string' ||
      raw.client_order_id.length > 256 || /[\u0000-\u001f\u007f]/.test(raw.client_order_id))) return fail();
  const price = text(raw, 'price'), amount = text(raw, 'amount');
  const fee = text(raw, 'fee_amount'), feeCurrency = text(raw, 'fee_currency');
  if (!currency.test(feeCurrency)) return fail();
  ledgerDecimal(price, true);
  ledgerDecimal(amount, true);
  ledgerDecimal(fee, false);
  return { tradeId, orderId, time, side: side === 'Buy' ? 'buy' : 'sell', price, amount, cost: null, fee, feeCurrency };
}
