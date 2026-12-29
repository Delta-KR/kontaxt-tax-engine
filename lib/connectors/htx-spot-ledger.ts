import type { SpotHistoryResult } from './spot-history';
import type { SpotLedgerFill, SpotLedgerSource } from './spot-ledger-records';
import { fail, fillProduct, ledgerDecimal } from './spot-ledger-values';

/** HTX record IDs are opaque decimal identifiers, explicitly not sequential. */
export const HTX_RECORD_ID = /^(?:0|[1-9]\d{0,255})$/;
const decimal = /^(?:0|[1-9]\d*)(?:\.\d+)?$/;
const sourceNumber = /^(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/;
const nativeCurrency = /^[a-z0-9]{1,16}$/;
const tradeFields = new Set(['id', 'order-id', 'trade-id', 'match-id', 'symbol', 'type', 'price', 'filled-amount',
  'created-at', 'filled-fees', 'fee-currency', 'filled-points', 'fee-deduct-currency', 'fee-deduct-state', 'source', 'role']);
const orderTypes = new Set(['market', 'limit', 'ioc', 'limit-maker', 'stop-limit', 'limit-fok', 'stop-limit-fok']
  .flatMap(type => [`buy-${type}`, `sell-${type}`]));
const marketIntegers = new Set(['price-precision', 'amount-precision', 'value-precision']);
const marketNumbers = new Set(['min-order-amt', 'max-order-amt', 'min-order-value', 'max-order-value',
  'limit-order-min-order-amt', 'limit-order-max-order-amt', 'limit-order-max-buy-amt', 'limit-order-max-sell-amt',
  'buy-limit-must-less-than', 'sell-limit-must-greater-than', 'sell-market-min-order-amt', 'sell-market-max-order-amt',
  'buy-market-max-order-value', 'market-sell-order-rate-must-less-than', 'market-buy-order-rate-must-less-than',
  'leverage-ratio', 'super-margin-leverage-ratio', 'funding-leverage-ratio', 'mgmt-fee-rate', 'rebal-threshold', 'init-nav']);
const marketFields = new Set(['base-currency', 'quote-currency', 'symbol-partition', 'symbol', 'state',
  'underlying', 'charge-time', 'rebal-time', 'api-trading', 'tags', 'ca-state', ...marketIntegers, ...marketNumbers]);

function text(raw: Record<string, unknown>, key: string): string {
  const value = raw[key];
  if (!Object.hasOwn(raw, key) || typeof value !== 'string' || !value || value.length > 256 || /\p{C}/u.test(value)) return fail();
  return value;
}
function numberText(raw: Record<string, unknown>, key: string): string {
  const value = text(raw, key);
  if (!decimal.test(value)) return fail();
  return value;
}
const empty = (value: unknown) => value === undefined || value === null || value === '';

/** This is record creation time, documented as slightly later than execution.
 * Do not present it as a separately verified exchange execution timestamp. */
export function htxRecordTimestamp(raw: SpotLedgerSource): number {
  const value = text(raw, 'created-at');
  if (!/^(?:0|[1-9]\d{0,15})$/.test(value)) return fail();
  const time = Number(value);
  if (!Number.isSafeInteger(time) || time < Date.UTC(2009, 0, 1) || time > 8_640_000_000_000_000) return fail();
  return time;
}

export type HtxSpotMarket = { id: string; base: string; quote: string };
/** Public /v1/common/symbols identifies the base and quote explicitly. Margin
 * eligibility, leverage ratios and current trading status are provenance;
 * they do not negate a historical spot execution.
 * https://huobiapi.github.io/docs/spot/v1/en/#get-all-supported-trading-symbol-v1-deprecated */
export function htxMarketProof(result: SpotHistoryResult): HtxSpotMarket {
  const evidence = result.htxEvidence;
  if (result.exchangeSlug !== 'htx' || result.scope.exchangeSlug !== 'htx' || result.adapterId !== 'htx' || !evidence) return fail();
  const source = evidence.market;
  if (new TextEncoder().encode(source.rawJson).byteLength > 65_536 || source.jsonNumberPaths.length > 2048) return fail();
  let raw: unknown;
  try { raw = JSON.parse(source.rawJson); } catch { return fail(); }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || JSON.stringify(raw) !== source.rawJson) return fail();
  const market = raw as Record<string, unknown>;
  for (const [key, value] of Object.entries(market)) {
    if (!marketFields.has(key) || typeof value !== 'string' || value.length > 4096 || /\p{C}/u.test(value)) return fail();
    if (marketIntegers.has(key) && (!/^(?:0|[1-9]\d*)$/.test(value) || value.length > 256)) return fail();
    if (marketNumbers.has(key) && (!sourceNumber.test(value) || value.length > 256)) return fail();
  }
  const pointers = new Set(source.jsonNumberPaths);
  if (pointers.size !== source.jsonNumberPaths.length) return fail();
  for (const pointer of pointers) {
    if (!/^\/[a-z][a-z0-9-]*$/.test(pointer)) return fail();
    const key = pointer.slice(1);
    if ((!marketIntegers.has(key) && !marketNumbers.has(key)) || typeof market[key] !== 'string' || !sourceNumber.test(market[key])) return fail();
  }
  const id = text(market, 'symbol'), base = text(market, 'base-currency'), quote = text(market, 'quote-currency');
  if (!nativeCurrency.test(base) || !nativeCurrency.test(quote) || base === quote || id !== `${base}${quote}` ||
      result.scope.symbol !== `${base.toUpperCase()}/${quote.toUpperCase()}`) return fail();
  const request = evidence.request;
  if (request.method !== 'GET' || request.path !== '/v1/order/matchresults' || request.symbol !== id || request.size !== 100 || request.direct !== 'next' ||
      request.startTime !== result.requestedRange.startTime || request.endTime !== result.requestedRange.endTime ||
      (request.from !== undefined && !HTX_RECORD_ID.test(request.from))) return fail();
  return { id, base, quote };
}

/** Chinese match-results defines price as execution price and describes both
 * fee legs. The English limit-price wording conflicts with that description.
 * Gross is our exact product, not an exchange-reported consideration.
 * https://huobiapi.github.io/docs/spot/v1/cn/ (当前和历史成交; 常见问题 Q4)
 * https://huobiapi.github.io/docs/spot/v1/en/#search-match-results */
export function parseHtxSpotFill(raw: SpotLedgerSource, market: HtxSpotMarket): SpotLedgerFill {
  if (Object.keys(raw).some(key => !tradeFields.has(key)) || raw.symbol !== market.id) return fail();
  const tradeId = text(raw, 'id'), orderId = text(raw, 'order-id'), type = text(raw, 'type');
  if (!HTX_RECORD_ID.test(tradeId) || !HTX_RECORD_ID.test(orderId) || !orderTypes.has(type)) return fail();
  // trade-id is optional. Neither it nor match-id replaces the required record
  // ID, and two different records may share an optional matching identifier.
  for (const key of ['trade-id', 'match-id']) {
    if (raw[key] !== undefined && !HTX_RECORD_ID.test(text(raw, key))) return fail();
  }
  if (raw.role !== undefined && raw.role !== 'maker' && raw.role !== 'taker') return fail();
  if (raw.source !== undefined) text(raw, 'source');
  const side = type.startsWith('buy-') ? 'buy' : 'sell';
  const price = numberText(raw, 'price'), amount = numberText(raw, 'filled-amount');
  ledgerDecimal(price, true); ledgerDecimal(amount, true); fillProduct(price, amount);
  if (!Object.hasOwn(raw, 'filled-points')) return fail();
  const points = empty(raw['filled-points']) ? null : numberText(raw, 'filled-points');
  const deduction = points === null ? 0 : ledgerDecimal(points, false);
  let fee: string, feeCurrency: string;
  if (deduction > 0) {
    if (raw['fee-deduct-currency'] !== 'ht' || raw['fee-deduct-state'] !== 'done') return fail();
    if (!Object.hasOwn(raw, 'filled-fees') || (!empty(raw['filled-fees']) && ledgerDecimal(numberText(raw, 'filled-fees'), false) !== 0)) return fail();
    fee = points!; feeCurrency = 'HT';
  } else {
    if ((!empty(raw['fee-deduct-currency']) && raw['fee-deduct-currency'] !== 'ht') ||
        (!empty(raw['fee-deduct-state']) && raw['fee-deduct-state'] !== 'done')) return fail();
    fee = numberText(raw, 'filled-fees');
    const value = ledgerDecimal(fee, false), nativeFee = text(raw, 'fee-currency');
    if (!nativeCurrency.test(nativeFee) || (value > 0 && nativeFee !== (side === 'buy' ? market.base : market.quote))) return fail();
    feeCurrency = nativeFee.toUpperCase();
  }
  return { tradeId, orderId, time: htxRecordTimestamp(raw), side, price, amount, cost: null, fee, feeCurrency };
}
