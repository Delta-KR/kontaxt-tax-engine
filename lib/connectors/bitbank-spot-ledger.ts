import type { CcxtSpotFill } from './ccxt-spot-ledger';
import { fail, ledgerDecimal } from './spot-ledger-values';

type Source = Record<string, string>;
const fields = new Set([
  'trade_id', 'order_id', 'pair', 'side', 'type', 'amount', 'price',
  'maker_taker', 'fee_amount_base', 'fee_amount_quote',
  'fee_occurred_amount_quote', 'executed_at',
]);
const nativeId = /^[1-9]\d{0,39}$/;
const cashOrderTypes = new Set(['limit', 'market', 'stop', 'stop_limit', 'take_profit', 'stop_loss']);

function text(raw: Source, key: string): string {
  if (!Object.hasOwn(raw, key)) return fail();
  const value = raw[key];
  if (typeof value !== 'string' || !value || value.length > 256) return fail();
  return value;
}

/** GET /v1/user/spot/trade_history also returns margin executions.
 * https://github.com/bitbankinc/bitbank-api-docs/blob/0badd68019646171826625b074cfef4235c3e713/rest-api_JP.md
 * The official table makes position_side margin-only and says spot's occurred
 * quote fee equals its paid quote fee. Refuse any margin/P&L/interest fields,
 * liquidation, rebates, and nonzero base fees (CCXT projects only quote fees).
 * Every documented fee amount is required even though the example omits the
 * newer fee_occurred_amount_quote field. Missing does not mean zero or cash.
 * Gross is explicitly derived from execution price × amount by the caller. */
export function parseBitbankSpotFill(raw: unknown, symbol: string): CcxtSpotFill {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return fail();
  for (const [key, value] of Object.entries(raw)) {
    if (!fields.has(key) || typeof value !== 'string') return fail();
  }
  const source = raw as Source;
  if (!/^[A-Z0-9]{1,16}\/[A-Z0-9]{1,16}$/.test(symbol)) return fail();
  const [base, quote] = symbol.split('/');
  if (base === quote || text(source, 'pair') !== `${base}_${quote}`.toLowerCase()) return fail();
  const tradeId = text(source, 'trade_id'), orderId = text(source, 'order_id');
  if (!nativeId.test(tradeId) || !nativeId.test(orderId)) return fail();
  const timestamp = text(source, 'executed_at');
  if (!/^\d{1,16}$/.test(timestamp)) return fail();
  const time = Number(timestamp);
  if (!Number.isSafeInteger(time) || time < 0 || !Number.isFinite(new Date(time).getTime())) return fail();
  const side = text(source, 'side');
  if (side !== 'buy' && side !== 'sell') return fail();
  if (!cashOrderTypes.has(text(source, 'type'))) return fail();
  const role = text(source, 'maker_taker');
  if (role !== 'maker' && role !== 'taker') return fail();
  const price = text(source, 'price'), amount = text(source, 'amount');
  ledgerDecimal(price, true);
  ledgerDecimal(amount, true);
  const fee = text(source, 'fee_amount_quote');
  const paidQuoteFee = ledgerDecimal(fee, false);
  if (ledgerDecimal(text(source, 'fee_amount_base'), false) !== 0 ||
      ledgerDecimal(text(source, 'fee_occurred_amount_quote'), false) !== paidQuoteFee) return fail();
  return { tradeId, orderId, time, side, price, amount, cost: null, fee, feeCurrency: quote };
}
