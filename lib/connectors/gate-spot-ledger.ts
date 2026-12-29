import type { SpotHistoryResult } from './spot-history';
import type { SpotLedgerFill, SpotLedgerSource } from './spot-ledger-records';
import { assertGrossConsistent, fail, fillProduct, ledgerDecimal } from './spot-ledger-values';

export const GATE_TRADE_ID = /^(?:0|[1-9]\d{0,255})$/;
const decimal = /^(?:0|[1-9]\d*)(?:\.\d+)?$/;
const currency = /^[A-Z0-9]{1,16}$/;
const tradeFields = new Set(['id', 'create_time', 'create_time_ms', 'currency_pair', 'side', 'role', 'amount', 'price', 'order_id', 'fee', 'fee_currency', 'point_fee', 'gt_fee', 'amend_text', 'sequence_id', 'text', 'deal', 'trade_quote', 'account']);
const marketFields = new Set(['id', 'base', 'base_name', 'quote', 'quote_name', 'trade_quotes', 'fee', 'min_base_amount', 'min_quote_amount', 'max_base_amount', 'max_quote_amount', 'amount_precision', 'precision', 'trade_status', 'sell_start', 'buy_start', 'delisting_time', 'type', 'trade_url', 'st_tag', 'up_rate', 'down_rate', 'slippage', 'market_order_max_stock', 'market_order_max_money']);
const marketIntegers = new Set(['amount_precision', 'precision', 'sell_start', 'buy_start', 'delisting_time']);
const marketDecimals = new Set(['fee', 'min_base_amount', 'min_quote_amount', 'max_base_amount', 'max_quote_amount', 'up_rate', 'down_rate', 'slippage', 'market_order_max_stock', 'market_order_max_money']);
const nullableMarketDecimals = new Set(['min_base_amount', 'min_quote_amount', 'max_base_amount', 'max_quote_amount', 'market_order_max_stock', 'market_order_max_money']);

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
function settlementUnitPrice(total: string, amount: string): string {
  const [totalInteger, totalFraction = ''] = total.split('.');
  const [amountInteger, amountFraction = ''] = amount.split('.');
  let numerator = BigInt(totalInteger + totalFraction) * 10n ** BigInt(amountFraction.length);
  let denominator = BigInt(amountInteger + amountFraction) * 10n ** BigInt(totalFraction.length);
  let a = numerator, b = denominator;
  while (b) [a, b] = [b, a % b];
  numerator /= a; denominator /= a;
  let twos = 0, fives = 0;
  while (denominator % 2n === 0n) { denominator /= 2n; twos++; }
  while (denominator % 5n === 0n) { denominator /= 5n; fives++; }
  if (denominator !== 1n) return fail();
  const scale = Math.max(twos, fives);
  const coefficient = numerator * 2n ** BigInt(scale - twos) * 5n ** BigInt(scale - fives);
  return String(ledgerDecimal(`${coefficient}e-${scale}`, true));
}
type ExactTime = { coefficient: bigint; scale: number };
function timeParts(raw: SpotLedgerSource, key: string, seconds: boolean): ExactTime {
  const value = numberText(raw, key), [integer, fraction = ''] = value.split('.');
  return { coefficient: BigInt(integer + fraction), scale: fraction.length - (seconds ? 3 : 0) };
}
function atScale(value: ExactTime, scale: number): bigint {
  return value.scale > scale ? value.coefficient / 10n ** BigInt(value.scale - scale)
    : value.coefficient * 10n ** BigInt(scale - value.scale);
}
/** Native seconds can be less precise than create_time_ms. Compare only the
 * precision both sources actually report, then floor sub-millisecond digits.
 * No Number conversion takes place before the exact integer milliseconds. */
export function gateTradeTimestamp(raw: SpotLedgerSource): number {
  const seconds = raw.create_time === undefined ? undefined : timeParts(raw, 'create_time', true);
  const milliseconds = raw.create_time_ms === undefined ? undefined : timeParts(raw, 'create_time_ms', false);
  if (!seconds && !milliseconds) return fail();
  if (seconds && milliseconds) {
    const commonScale = Math.min(seconds.scale, milliseconds.scale);
    if (atScale(seconds, commonScale) !== atScale(milliseconds, commonScale)) return fail();
  }
  const exact = atScale(milliseconds ?? seconds!, 0);
  if (exact < BigInt(Date.UTC(2009, 0, 1)) || exact > 8_640_000_000_000_000n) return fail();
  return Number(exact);
}

export type GateSpotMarket = { id: string; base: string; quote: string; tradeQuotes?: readonly string[] };
/** This parser alone permits Gate's documented public trade_quotes array.
 * Fill rows keep the common flat-source restriction. Null explicitly denotes
 * a market without unified quote currencies; an absent field is legacy proof.
 * https://www.gate.com/docs/developers/apiv4/en/spot/#query-single-currency-pair-details */
export function gateMarketProof(result: SpotHistoryResult): GateSpotMarket {
  const evidence = result.gateEvidence;
  if (result.exchangeSlug !== 'gate' || result.scope.exchangeSlug !== 'gate' || result.adapterId !== 'gate' || !evidence) return fail();
  const source = evidence.market;
  if (new TextEncoder().encode(source.rawJson).byteLength > 65_536 || source.jsonNumberPaths.length > 2048) return fail();
  const raw: unknown = JSON.parse(source.rawJson);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || JSON.stringify(raw) !== source.rawJson) return fail();
  const market = raw as Record<string, unknown>;
  for (const [key, value] of Object.entries(market)) {
    if (!marketFields.has(key)) return fail();
    if (key === 'trade_quotes') {
      if (value === null) continue;
      if (!Array.isArray(value) || value.length > 128 || value.some(item => typeof item !== 'string' || !currency.test(item)) || new Set(value).size !== value.length) return fail();
    } else if (key === 'st_tag') {
      if (typeof value !== 'boolean') return fail();
    } else if (nullableMarketDecimals.has(key) && value === null) {
      continue;
    } else if (typeof value !== 'string' || value.length > 4096 || /\p{C}/u.test(value)) return fail();
    if (marketIntegers.has(key) && (typeof value !== 'string' || !/^(?:0|[1-9]\d*)$/.test(value) || value.length > 256)) return fail();
    if (marketDecimals.has(key) && value !== null && (typeof value !== 'string' || !decimal.test(value) || value.length > 256)) return fail();
  }
  const pointers = new Set(source.jsonNumberPaths);
  if (pointers.size !== source.jsonNumberPaths.length) return fail();
  for (const pointer of pointers) {
    if (!/^\/[A-Za-z][A-Za-z0-9_]*$/.test(pointer)) return fail();
    const key = pointer.slice(1);
    if ((!marketIntegers.has(key) && !marketDecimals.has(key)) || typeof market[key] !== 'string' || !decimal.test(market[key])) return fail();
  }
  const id = text(market, 'id'), base = text(market, 'base'), quote = text(market, 'quote');
  if (!currency.test(base) || !currency.test(quote) || base === quote || id !== `${base}_${quote}` ||
      result.scope.symbol !== `${base}/${quote}` || (market.type !== undefined && market.type !== 'normal')) return fail();
  const request = evidence.request;
  if (request.method !== 'GET' || request.path !== '/api/v4/spot/my_trades' || request.currencyPair !== id || request.page !== 1 || request.limit !== 100 ||
      request.from !== Math.floor(result.requestedRange.startTime / 1000) || request.to !== Math.floor(result.requestedRange.endTime / 1000)) return fail();
  return { id, base, quote, ...(Array.isArray(market.trade_quotes) ? { tradeQuotes: Object.freeze([...market.trade_quotes] as string[]) } : {}) };
}

/** Global Gate /spot/my_trades only. fee and fee_currency report the deducted
 * fee. Point/GT deductions and rebates lack a proven per-fill combination rule,
 * so those economics remain raw-only. Account borrowing mode is not a reason
 * to discard the spot execution itself.
 * https://github.com/gate/gateapi-python/blob/master/docs/Trade.md */
export function parseGateSpotFill(raw: SpotLedgerSource, market: GateSpotMarket): SpotLedgerFill {
  if (Object.keys(raw).some(key => !tradeFields.has(key)) || raw.currency_pair !== market.id || (raw.side !== 'buy' && raw.side !== 'sell')) return fail();
  const tradeId = text(raw, 'id'), orderId = text(raw, 'order_id');
  if (!GATE_TRADE_ID.test(tradeId) || !GATE_TRADE_ID.test(orderId) ||
      (raw.sequence_id !== undefined && !GATE_TRADE_ID.test(text(raw, 'sequence_id'))) ||
      (raw.role !== undefined && raw.role !== 'maker' && raw.role !== 'taker')) return fail();
  for (const key of ['text', 'amend_text']) {
    if (raw[key] !== undefined && (typeof raw[key] !== 'string' || raw[key].length > 4096 || /\p{C}/u.test(raw[key]))) return fail();
  }
  // The fixed native endpoint proves a spot execution; optional account
  // metadata does not establish whether its funding involved borrowing.
  if (raw.account !== undefined && raw.account !== null && (typeof raw.account !== 'string' || raw.account.length > 256 || /\p{C}/u.test(raw.account))) return fail();
  const explicitQuote = raw.trade_quote === undefined ? undefined : text(raw, 'trade_quote');
  const unified = (market.tradeQuotes?.length ?? 0) > 0;
  if (unified && explicitQuote === undefined) return fail();
  const quoteCurrency = explicitQuote ?? market.quote;
  if (!currency.test(quoteCurrency) || quoteCurrency === market.base || (quoteCurrency !== market.quote && !market.tradeQuotes?.includes(quoteCurrency))) return fail();
  const price = numberText(raw, 'price'), amount = numberText(raw, 'amount'), fee = numberText(raw, 'fee'), feeCurrency = text(raw, 'fee_currency');
  ledgerDecimal(price, true); ledgerDecimal(amount, true); ledgerDecimal(fee, false);
  if (!currency.test(feeCurrency) || ledgerDecimal(numberText(raw, 'point_fee'), false) !== 0 || ledgerDecimal(numberText(raw, 'gt_fee'), false) !== 0) return fail();
  let cost: string | null = null, settlementPrice: string | undefined;
  if (raw.deal !== undefined) {
    // Current reported value belongs to an explicit actual settlement currency.
    if (explicitQuote === undefined) return fail();
    cost = numberText(raw, 'deal'); ledgerDecimal(cost, true);
    if (unified) {
      // Unified order-book prices remain in USD, while transaction amounts are
      // displayed in the selected settlement asset. Preserve native price and
      // derive the settlement unit price from the reported consideration only.
      // https://www.gate.com/ja/announcements/article/101473
      settlementPrice = settlementUnitPrice(cost, amount);
      assertGrossConsistent(settlementPrice, amount, cost);
    } else assertGrossConsistent(price, amount, cost);
  } else {
    // Legacy rows contain no reported gross. Preserve that absence and derive
    // only after the actual quote is unambiguous and the product is exact.
    if (unified) return fail();
    fillProduct(price, amount);
  }
  return { tradeId, orderId, time: gateTradeTimestamp(raw), side: raw.side, price, amount, cost, fee, feeCurrency, quoteCurrency,
    ...(settlementPrice !== undefined && { settlementPrice }) };
}
