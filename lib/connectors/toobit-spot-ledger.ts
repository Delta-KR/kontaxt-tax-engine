import type { CcxtSpotFill } from './ccxt-spot-ledger';
import { fail, ledgerDecimal } from './spot-ledger-values';

const fields = new Set([
  'id',
  'symbol',
  'symbolName',
  'orderId',
  'matchOrderId',
  'price',
  'qty',
  'commission',
  'commissionAsset',
  'time',
  'isBuyer',
  'isMaker',
  'fee',
  'feeCoinId',
  'feeAmount',
  'makerRebate',
  'ticketId',
]);
const feeFields = new Set(['feeCoinId', 'feeCoinName', 'fee']);
const nativeId = /^[1-9]\d{0,39}$/;
const currency = /^[A-Z0-9]{1,16}$/;
type Source = Record<string, unknown>;

function object(value: unknown): Source {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return fail();
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return fail();
  return value as Source;
}
function text(raw: Source, key: string): string {
  if (!Object.hasOwn(raw, key)) return fail();
  const value = raw[key];
  if (typeof value !== 'string' || !value || value.length > 256) return fail();
  return value;
}
function id(raw: Source, key: string): string {
  const value = text(raw, key);
  if (!nativeId.test(value)) return fail();
  return value;
}

/** Toobit GET /api/v1/account/trades (the private spot route).
 * https://api-docs.toobit.com/api/spot-account-and-trading#account-trade-list-user-data
 * Accept only a narrow documented shape: all three fee copies agree, including
 * their currency identifiers/name, and makerRebate is explicitly zero. These
 * aliases are one fee, never three charges. Missing isBuyer must not inherit
 * CCXT's default sell direction. The common converter verifies original JSON,
 * numeric-token pointers and CCXT projections; source numbers arrive as text.
 * No gross quote amount is documented. cost:null requests derived price × qty,
 * before the separate fee; it does not claim the exchange's settlement amount. */
export function parseToobitSpotFill(value: unknown, symbol: string): CcxtSpotFill {
  const raw = object(value);
  for (const [key, entry] of Object.entries(raw)) {
    if (!fields.has(key)) return fail();
    if (key !== 'fee' && typeof entry !== 'string' && typeof entry !== 'boolean') return fail();
  }
  if (!/^[A-Z0-9]{1,16}\/[A-Z0-9]{1,16}$/.test(symbol)) return fail();
  const [base, quote] = symbol.split('/');
  if (base === quote || text(raw, 'symbol') !== base + quote) return fail();
  if (Object.hasOwn(raw, 'symbolName') && text(raw, 'symbolName') !== base + quote) return fail();
  if (!Object.hasOwn(raw, 'isBuyer') || typeof raw.isBuyer !== 'boolean') return fail();
  if (Object.hasOwn(raw, 'isMaker') && typeof raw.isMaker !== 'boolean') return fail();
  const tradeId = id(raw, 'id'),
    orderId = id(raw, 'orderId');
  for (const key of ['matchOrderId', 'ticketId']) {
    if (Object.hasOwn(raw, key)) id(raw, key);
  }
  const timestamp = text(raw, 'time');
  if (!/^\d{1,16}$/.test(timestamp)) return fail();
  const time = Number(timestamp);
  if (!Number.isSafeInteger(time) || time < 0 || !Number.isFinite(new Date(time).getTime()))
    return fail();
  const price = text(raw, 'price'),
    amount = text(raw, 'qty');
  ledgerDecimal(price, true);
  ledgerDecimal(amount, true);

  const nested = object(raw.fee);
  if (Object.keys(nested).some((key) => !feeFields.has(key))) return fail();
  const fee = text(raw, 'commission'),
    feeCurrency = text(raw, 'commissionAsset');
  if (!currency.test(feeCurrency)) return fail();
  // feeCoinName is not assumed to always equal an ID. This initial supported
  // subset requires equality, so unfamiliar aliases cannot change fee currency.
  if (
    text(raw, 'feeCoinId') !== feeCurrency ||
    text(nested, 'feeCoinId') !== feeCurrency ||
    text(nested, 'feeCoinName') !== feeCurrency
  )
    return fail();
  const commission = ledgerDecimal(fee, false);
  if (
    ledgerDecimal(text(raw, 'feeAmount'), false) !== commission ||
    ledgerDecimal(text(nested, 'fee'), false) !== commission ||
    ledgerDecimal(text(raw, 'makerRebate'), false) !== 0
  )
    return fail();

  return {
    tradeId,
    orderId,
    time,
    side: raw.isBuyer ? 'buy' : 'sell',
    price,
    amount,
    cost: null,
    fee,
    feeCurrency,
  };
}
