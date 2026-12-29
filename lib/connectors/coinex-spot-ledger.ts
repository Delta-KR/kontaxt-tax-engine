import type { CcxtSpotFill } from './ccxt-spot-ledger';
import { fail, ledgerDecimal } from './spot-ledger-values';

const fields = new Set([
  'deal_id', 'order_id', 'created_at', 'market', 'margin_market',
  'side', 'price', 'amount', 'role', 'fee', 'fee_ccy',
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

/** CoinEx v2 /spot/user-deals, requested with market_type=SPOT.
 * Official contract: https://docs.coinex.com/api/v2/spot/deal/http/list-user-deals
 * The reader must retain native number lexemes and prove the fixed spot request;
 * the common converter checks raw JSON/pointers and normalized projections.
 * margin_market is documented as null for non-margin; the pinned CCXT source
 * also shows an empty string. Missing is not evidence of a cash execution.
 * No native gross quote amount is documented. Returning cost:null asks the
 * common converter for explicitly derived price × amount, before the fee. */
export function parseCoinexSpotFill(value: unknown, symbol: string): CcxtSpotFill {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return fail();
  const raw = value as Source;
  for (const [key, value] of Object.entries(raw)) {
    if (!fields.has(key) || (value !== null && typeof value !== 'string' && typeof value !== 'boolean')) return fail();
  }
  if (!/^[A-Z0-9]{1,16}\/[A-Z0-9]{1,16}$/.test(symbol)) return fail();
  const [base, quote] = symbol.split('/');
  if (base === quote || text(raw, 'market') !== base + quote) return fail();
  if (!Object.hasOwn(raw, 'margin_market') || (raw.margin_market !== null && raw.margin_market !== '')) return fail();
  const tradeId = text(raw, 'deal_id'), orderId = text(raw, 'order_id');
  if (!nativeId.test(tradeId) || !nativeId.test(orderId)) return fail();
  const timestamp = text(raw, 'created_at');
  if (!/^\d{1,16}$/.test(timestamp)) return fail();
  const time = Number(timestamp);
  if (!Number.isSafeInteger(time) || time < 0 || !Number.isFinite(new Date(time).getTime())) return fail();
  const side = text(raw, 'side');
  if (side !== 'buy' && side !== 'sell') return fail();
  if (Object.hasOwn(raw, 'role') && raw.role !== 'maker' && raw.role !== 'taker') return fail();
  const price = text(raw, 'price'), amount = text(raw, 'amount');
  const fee = text(raw, 'fee'), feeCurrency = text(raw, 'fee_ccy');
  if (!currency.test(feeCurrency)) return fail();
  ledgerDecimal(price, true);
  ledgerDecimal(amount, true);
  ledgerDecimal(fee, false);
  return { tradeId, orderId, time, side, price, amount, cost: null, fee, feeCurrency };
}
