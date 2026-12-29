import type { CcxtSpotFill } from './ccxt-spot-ledger';
import { assertGrossConsistent, fail, ledgerDecimal } from './spot-ledger-values';

const fields = new Set(['id', 'orderId', 'clientOrderId', 'time', 'side', 'role', 'amount', 'price', 'deal', 'fee', 'feeAsset']);
const nativeId = /^[1-9]\d{0,39}$/;
const currency = /^[A-Z0-9]{1,16}$/;
type Source = Record<string, string>;

function text(raw: Source, key: string): string {
  if (!Object.hasOwn(raw, key)) return fail();
  const value = raw[key];
  if (typeof value !== 'string' || !value || value.length > 256 || /[\u0000-\u001f\u007f]/.test(value)) return fail();
  return value;
}

/** Native time is Unix seconds with up to microsecond precision. The ledger
 * stores milliseconds; floor exactly while retaining the full source string. */
function milliseconds(value: string): number {
  const match = /^(0|[1-9]\d{0,12})(?:\.(\d{1,6}))?$/.exec(value);
  if (!match) return fail();
  const timestamp = BigInt(match[1]) * 1000n + BigInt((match[2] ?? '').padEnd(3, '0').slice(0, 3));
  if (timestamp > 8_640_000_000_000_000n) return fail();
  return Number(timestamp);
}

/** POST /api/v4/trade-account/executed-history includes multiple products.
 * The reader must bind its explicit market request to native market.type=spot;
 * CCXT's fallback spot classification alone is insufficient. Rows omit market.
 * Collateral funding does not change these factual asset buy/sell quantities;
 * borrowing, interest and repayments are separate, unverified source coverage.
 * https://docs.whitebit.com/api-reference/trading/query-executed-order-history
 * https://docs.whitebit.com/concepts/markets
 * deal is reported quote gross; feeAsset names the explicit fee currency. */
export function parseWhitebitSpotFill(value: unknown, symbol: string): CcxtSpotFill {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return fail();
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return fail();
  for (const [key, item] of Object.entries(value)) {
    if (!fields.has(key) || typeof item !== 'string') return fail();
  }
  const raw = value as Source;
  if (typeof symbol !== 'string' || !/^[A-Z0-9]{1,16}\/[A-Z0-9]{1,16}$/.test(symbol)) return fail();
  const [base, quote] = symbol.split('/');
  if (base === quote) return fail();
  const tradeId = text(raw, 'id'), orderId = text(raw, 'orderId');
  if (!nativeId.test(tradeId) || !nativeId.test(orderId)) return fail();
  if (Object.hasOwn(raw, 'clientOrderId') &&
      (raw.clientOrderId.length > 256 || /[\u0000-\u001f\u007f]/.test(raw.clientOrderId))) return fail();
  const side = text(raw, 'side');
  if (side !== 'buy' && side !== 'sell') return fail();
  const role = text(raw, 'role');
  if (role !== '1' && role !== '2') return fail();
  const time = milliseconds(text(raw, 'time'));
  const price = text(raw, 'price'), amount = text(raw, 'amount'), cost = text(raw, 'deal');
  const fee = text(raw, 'fee'), feeCurrency = text(raw, 'feeAsset');
  if (!currency.test(feeCurrency)) return fail();
  ledgerDecimal(price, true);
  ledgerDecimal(amount, true);
  ledgerDecimal(cost, true);
  ledgerDecimal(fee, false);
  assertGrossConsistent(price, amount, cost);
  return { tradeId, orderId, time, side, price, amount, cost, fee, feeCurrency };
}
