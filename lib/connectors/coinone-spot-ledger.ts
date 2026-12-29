import { COINONE_SPOT_MAX_RESULT_BYTES, coinoneSpotHistoryResultSchema } from './coinone-spot-history';
import { reviewSpotLedgerRecords, spotLedgerSource, type SpotLedgerFill } from './spot-ledger-records';
import { DirectSpotLedgerError, fail, fillProduct } from './spot-ledger-values';

const fields = new Set([
  'trade_id', 'order_id', 'quote_currency', 'target_currency', 'order_type',
  'is_ask', 'is_maker', 'price', 'qty', 'timestamp', 'fee_rate', 'fee', 'fee_currency',
]);
const decimalText = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d{1,4})?$/;
const orderTypes = new Set(['LIMIT', 'MARKET', 'STOP_LIMIT']);

/** Native v2.1 completed_orders rows are individual executions. The endpoint
 * reports price and gross quantity, with separate fee quantity/currency, but
 * no gross quote amount. Derive that amount only in the review copy. A funding
 * source or complete acquisition history cannot be inferred from these rows.
 * https://docs.coinone.co.kr/reference/find-completed-orders */
export function reviewCoinoneSpotHistory(result: unknown) {
  try {
    if (new TextEncoder().encode(JSON.stringify(result)).byteLength > COINONE_SPOT_MAX_RESULT_BYTES) return fail();
    const checked = coinoneSpotHistoryResultSchema.safeParse(result);
    if (!checked.success) return fail();
    const evidence = checked.data;
    const [base, quote] = evidence.scope.symbol.split('/');
    const fills = new Map<number, SpotLedgerFill>();
    const records = evidence.records.map(row => {
      const raw = spotLedgerSource(row);
      if (Object.keys(raw).some(key => !fields.has(key))
        || row.jsonNumberPaths.length !== 1 || row.jsonNumberPaths[0] !== '/timestamp') return fail();
      const text = (key: string): string => {
        const value = raw[key];
        if (typeof value !== 'string' || !value || value.length > 256 || /[\u0000-\u001f\u007f]/.test(value)) return fail();
        return value;
      };
      if (raw.target_currency !== base || raw.quote_currency !== quote
        || !orderTypes.has(text('order_type')) || typeof raw.is_ask !== 'boolean'
        || typeof raw.is_maker !== 'boolean') return fail();
      const tradeId = text('trade_id'), orderId = text('order_id'), timestamp = text('timestamp');
      // Response IDs are documented strings with UUID examples, unlike the
      // explicitly UUID-constrained request nonce. Shared storage limits apply.
      if (!/^\d{1,16}$/.test(timestamp)
        || !Number.isSafeInteger(Number(timestamp))) return fail();
      const price = text('price'), amount = text('qty');
      // The reported fee is authoritative. An optional fee_rate stays source
      // metadata: check its documented string grammar without Number rounding,
      // sign-based fee inference or requiring a rate to reconstruct a fee.
      if (Object.hasOwn(raw, 'fee_rate') && !decimalText.test(text('fee_rate'))) return fail();
      fills.set(row.row, {
        tradeId, orderId, time: Number(timestamp), side: raw.is_ask ? 'sell' : 'buy',
        price, amount, cost: null, fee: text('fee'), feeCurrency: text('fee_currency'),
      });
      return { ...row, cost: String(fillProduct(price, amount)) };
    });
    return { ...reviewSpotLedgerRecords({ ...evidence, records }, row => fills.get(row.row) ?? fail()), derivedGross: true };
  } catch {
    throw new DirectSpotLedgerError();
  }
}
