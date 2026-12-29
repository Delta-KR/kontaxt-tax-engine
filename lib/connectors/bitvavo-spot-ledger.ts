import type { CcxtSpotFill } from './ccxt-spot-ledger';
import { fail, fillProduct, ledgerDecimal } from './spot-ledger-values';

type Raw = Record<string, unknown>;
const tradeFields = new Set(['id', 'orderId', 'clientOrderId', 'operatorId', 'timestamp', 'market', 'side', 'amount', 'price', 'taker', 'fee', 'feeCurrency', 'settled']);
const fillFields = new Set(['id', 'timestamp', 'amount', 'price', 'taker', 'fee', 'feeCurrency', 'settled']);
const orderFields = new Set(['orderId', 'clientOrderId', 'operatorId', 'market', 'created', 'updated', 'createdNs', 'updatedNs', 'status', 'side', 'orderType', 'amount', 'amountRemaining', 'price', 'amountQuote', 'amountQuoteRemaining', 'onHold', 'onHoldCurrency', 'triggerPrice', 'triggerAmount', 'triggerType', 'triggerReference', 'filledAmount', 'filledAmountQuote', 'feePaid', 'feeCurrency', 'fills', 'selfTradePrevention', 'visible', 'timeInForce', 'postOnly', 'disableMarketProtection', 'restatementReason']);
const identifier = /^[A-Za-z0-9_-]{1,256}$/;
const currency = /^[A-Z0-9]{1,16}$/;
const decimal = /^[+]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d{1,4})?$/;
const jsonNumber = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/;
const dangerous = new Set(['__proto__', 'prototype', 'constructor']);

function object(value: unknown, fields: Set<string>): Raw {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return fail();
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return fail();
  if (Object.keys(value).some(key => !fields.has(key) || dangerous.has(key))) return fail();
  return value as Raw;
}
function text(raw: Raw, key: string, empty = false): string {
  const value = raw[key];
  if (typeof value !== 'string' || (!empty && !value) || value.length > 256 || /[\u0000-\u001f\u007f]/.test(value)) return fail();
  return value;
}
function id(raw: Raw, key: string): string {
  const value = text(raw, key);
  if (!identifier.test(value)) return fail();
  return value;
}
function time(raw: Raw, key: string): number {
  const value = text(raw, key), number = Number(value);
  if (!/^\d{1,16}$/.test(value) || !Number.isSafeInteger(number) || number > 8_640_000_000_000_000) return fail();
  return number;
}
function direction(raw: Raw): 'buy' | 'sell' {
  const value = text(raw, 'side');
  if (value !== 'buy' && value !== 'sell') return fail();
  return value;
}
function optionalMetadata(raw: Raw): void {
  if ('clientOrderId' in raw) id(raw, 'clientOrderId');
  if ('operatorId' in raw && !/^\d{1,20}$/.test(text(raw, 'operatorId'))) return fail();
}
function sameDecimal(a: string, b: string, positive: boolean): void {
  if (ledgerDecimal(a, positive) !== ledgerDecimal(b, positive)) return fail();
}

/** The source capture encodes JSON numbers as strings with exact pointers.
 * This parent envelope is separate from the unchanged, flat /trades row. */
export function bitvavoOrderSource(evidence: { rawJson: string; jsonNumberPaths: string[] } | undefined): unknown {
  if (!evidence || typeof evidence.rawJson !== 'string' ||
      new TextEncoder().encode(evidence.rawJson).byteLength > 65_536 ||
      !Array.isArray(evidence.jsonNumberPaths) || evidence.jsonNumberPaths.length > 2048) return fail();
  let raw: unknown;
  try { raw = JSON.parse(evidence.rawJson); } catch { return fail(); }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || JSON.stringify(raw) !== evidence.rawJson) return fail();
  let nodes = 0;
  const walk = (value: unknown, depth: number): void => {
    if (++nodes > 4096 || depth > 4) return fail();
    if (value === null || typeof value === 'boolean') return;
    if (typeof value === 'string') {
      if (value.length > 256 || /[\u0000-\u001f\u007f]/.test(value)) return fail();
      return;
    }
    if (!value || typeof value !== 'object') return fail();
    if (Array.isArray(value)) { for (const item of value) walk(item, depth + 1); return; }
    for (const [key, item] of Object.entries(value)) {
      if (!/^[A-Za-z][A-Za-z0-9_]{0,127}$/.test(key) || dangerous.has(key)) return fail();
      walk(item, depth + 1);
    }
  };
  walk(raw, 0);
  const pointers = new Set<string>();
  for (const pointer of evidence.jsonNumberPaths) {
    if (typeof pointer !== 'string' || pointers.has(pointer) ||
        !/^\/(?:[A-Za-z][A-Za-z0-9_]*|fills\/(?:0|[1-9]\d*)\/[A-Za-z][A-Za-z0-9_]*)$/.test(pointer)) return fail();
    pointers.add(pointer);
    let value: unknown = raw;
    for (const key of pointer.slice(1).split('/')) {
      if (!value || typeof value !== 'object' || !Object.hasOwn(value, key)) return fail();
      value = (value as Raw)[key];
    }
    if (typeof value !== 'string' || !jsonNumber.test(value)) return fail();
  }
  return raw;
}

/** /trades currently describes taker-side, while private fill events describe
 * order-side. Resolve the user's direction from GET /order, never by guessing
 * or reversing a maker row. Join the selected native fill, not order totals.
 * https://docs.bitvavo.com/docs/rest-api/get-trade-history/
 * https://docs.bitvavo.com/docs/rest-api/get-order/
 * Unselected fills, aggregate rounding and funding history are not imported. */
export function parseBitvavoSpotFill(value: unknown, symbol: string, orderValue: unknown): CcxtSpotFill {
  const raw = object(value, tradeFields), order = object(orderValue, orderFields);
  if (typeof symbol !== 'string' || !/^[A-Z0-9]{1,16}\/[A-Z0-9]{1,16}$/.test(symbol)) return fail();
  const [base, quote] = symbol.split('/');
  if (base === quote || text(raw, 'market') !== `${base}-${quote}` || text(order, 'market') !== `${base}-${quote}`) return fail();
  const tradeId = id(raw, 'id'), orderId = id(raw, 'orderId');
  if (id(order, 'orderId') !== orderId) return fail();
  optionalMetadata(raw); optionalMetadata(order);
  const reportedSide = direction(raw);
  const side = direction(order);
  if (!['filled', 'canceled', 'expired', 'partiallyFilled'].includes(text(order, 'status'))) return fail();
  if (!Array.isArray(order.fills) || !order.fills.length) return fail();
  const matches: Raw[] = [];
  for (const candidate of order.fills) {
    const fill = object(candidate, fillFields);
    if (id(fill, 'id') === tradeId) matches.push(fill);
  }
  if (matches.length !== 1) return fail();
  const fill = matches[0];
  const timestamp = time(raw, 'timestamp');
  if (time(fill, 'timestamp') !== timestamp || typeof raw.taker !== 'boolean' ||
      fill.taker !== raw.taker || raw.settled !== true || fill.settled !== true) return fail();
  if (raw.taker && reportedSide !== side) return fail();
  const price = text(raw, 'price'), amount = text(raw, 'amount'), fee = text(raw, 'fee');
  const feeCurrency = text(raw, 'feeCurrency');
  if (!currency.test(feeCurrency) || text(fill, 'feeCurrency') !== feeCurrency) return fail();
  sameDecimal(price, text(fill, 'price'), true);
  sameDecimal(amount, text(fill, 'amount'), true);
  sameDecimal(fee, text(fill, 'fee'), false);
  fillProduct(price, amount);
  // Optional parent metadata is preserved but never substitutes for a fill.
  for (const key of ['created', 'updated']) if (key in order) time(order, key);
  for (const key of ['createdNs', 'updatedNs'])
    if (key in order && !/^\d{1,24}$/.test(text(order, key))) return fail();
  for (const key of ['amount', 'amountRemaining', 'price', 'amountQuote', 'amountQuoteRemaining', 'onHold', 'triggerPrice', 'triggerAmount', 'filledAmount', 'filledAmountQuote', 'feePaid']) {
    if (key in order) {
      const amountText = text(order, key);
      if (!decimal.test(key === 'feePaid' ? amountText.replace(/^-/, '') : amountText)) return fail();
    }
  }
  for (const key of ['onHoldCurrency', 'feeCurrency'])
    if (key in order && !currency.test(text(order, key))) return fail();
  for (const key of ['visible', 'postOnly', 'disableMarketProtection'])
    if (key in order && typeof order[key] !== 'boolean') return fail();
  for (const key of ['orderType', 'triggerType', 'triggerReference', 'selfTradePrevention', 'timeInForce', 'restatementReason'])
    if (key in order) text(order, key);
  return { tradeId, orderId, time: timestamp, side, price, amount, cost: null, fee, feeCurrency };
}
