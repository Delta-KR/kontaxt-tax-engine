import { FIAT_LIKE_QUOTES, type ParsedTransaction } from '@/lib/engine/types';
import { getSpotExchange } from '@/lib/exchanges/spot-catalog';
import {
  DIRECT_SPOT_HISTORY_MAX_RESULT_BYTES,
  directSpotHistoryResultSchema,
  type DirectSpotHistoryProvider,
  type DirectSpotHistoryRecord,
} from './direct-spot-history.types';

import { DirectSpotLedgerError, fail, ledgerDecimal, fillProduct, assertGrossConsistent } from './spot-ledger-values';
export { DirectSpotLedgerError } from './spot-ledger-values';

const jsonNumber = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/;
const identifier = /^[A-Za-z0-9_-]{1,256}$/;
const currency = /^[A-Z0-9]{1,16}$/;

const pionexFields = [
  'id',
  'orderId',
  'symbol',
  'side',
  'role',
  'price',
  'size',
  'fee',
  'feeCoin',
  'timestamp',
] as const;
const binanceFields = [
  'symbol',
  'id',
  'tradeId',
  'orderId',
  'price',
  'qty',
  'quoteQty',
  'commission',
  'commissionAsset',
  'time',
  'isBuyer',
  'isMaker',
  'isBestMatch',
  'isSelfTrade',
] as const;
type SourceObject = Record<string, string | boolean | null>;
function sourceObject(
  row: DirectSpotHistoryRecord,
  provider: DirectSpotHistoryProvider,
): SourceObject {
  let raw: unknown;
  try {
    raw = JSON.parse(row.rawJson);
  } catch {
    return fail();
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return fail();
  // The native reader serializes a flat, selected-field object using JSON.stringify.
  // Requiring that representation also rejects duplicate JSON keys and numbers
  // parsed without the reader's exact source-number encoding.
  if (JSON.stringify(raw) !== row.rawJson) return fail();
  const allowed: readonly string[] = provider === 'pionex' ? pionexFields : binanceFields;
  for (const [key, value] of Object.entries(raw)) {
    if (
      !allowed.includes(key) ||
      (value !== null && typeof value !== 'string' && typeof value !== 'boolean')
    )
      return fail();
  }
  const result = raw as SourceObject;
  const pointers = new Set(row.jsonNumberPaths);
  if (pointers.size !== row.jsonNumberPaths.length) return fail();
  for (const pointer of pointers) {
    // Selected native fields have no arrays, nesting or escaped pointer segments.
    if (!/^\/[A-Za-z][A-Za-z0-9]*$/.test(pointer)) return fail();
    const value = result[pointer.slice(1)];
    if (typeof value !== 'string' || value.length > 256 || !jsonNumber.test(value)) return fail();
  }
  return result;
}
function sourceText(raw: SourceObject, key: string): string {
  const value = raw[key];
  if (
    typeof value !== 'string' ||
    !value ||
    value.length > 256 ||
    /[\u0000-\u001f\u007f]/.test(value)
  )
    return fail();
  return value;
}
function sourceId(raw: SourceObject, key: string): string {
  const value = sourceText(raw, key);
  if (!identifier.test(value)) return fail();
  return value;
}
function flag(value: unknown): boolean {
  if (value === true || value === '1') return true;
  if (value === false || value === '0') return false;
  return fail();
}

/** Pure review of a native source-reader result. This checks economic projection,
 * not authenticity: the import action must separately verify its owner-bound
 * result receipt. Coverage/permission/account identity remain unverified.
 *
 * Binance TR/TH and Ourbit retain the reported quoteQty. Pionex documents price
 * and size as a single fill's price and quantity, with fee/feeCoin separately:
 * https://pionex-doc.gitbook.io/apidocs/restful/orders/get-fills
 * Its price × size is a derived gross quote value, not a reported settlement
 * amount or a claim about provider rounding. No fee is added to that product. */
export function reviewDirectSpotHistory(result: unknown): {
  exchange: string;
  transactions: ParsedTransaction[];
} {
  try {
    if (
      new TextEncoder().encode(JSON.stringify(result)).byteLength >
      DIRECT_SPOT_HISTORY_MAX_RESULT_BYTES
    )
      return fail();
    const parsed = directSpotHistoryResultSchema.safeParse(result);
    if (!parsed.success) return fail();
    const evidence = parsed.data,
      provider = evidence.exchangeSlug;
    const exchange = getSpotExchange(provider)?.exportName;
    if (!exchange || exchange.length > 32) return fail();
    const [base, quote] = evidence.scope.symbol.split('/');
    if (!currency.test(base) || !currency.test(quote) || base === quote) return fail();
    const nativeSymbol = [base, quote].join(
      provider === 'binance-tr' || provider === 'pionex' ? '_' : '',
    );
    const accountId = `credential:${evidence.credentialFingerprint}`;
    const ids = new Set<string>();
    let previousPosition = -1;
    const transactions: ParsedTransaction[] = [];
    for (const row of evidence.records) {
      if (row.row <= previousPosition || row.row >= evidence.recordsReceived) return fail();
      previousPosition = row.row;
      const raw = sourceObject(row, provider),
        pionex = provider === 'pionex';
      const idField = provider === 'binance-tr' ? 'tradeId' : 'id';
      // A different native identifier field is not an alternate fill identity.
      if (!pionex && Object.hasOwn(raw, provider === 'binance-tr' ? 'id' : 'tradeId'))
        return fail();
      const tradeId = sourceId(raw, idField),
        orderId = sourceId(raw, 'orderId');
      const timestamp = sourceText(raw, pionex ? 'timestamp' : 'time');
      if (!/^\d+$/.test(timestamp) || !Number.isSafeInteger(Number(timestamp))) return fail();
      const time = Number(timestamp);
      let side: 'buy' | 'sell';
      if (pionex) {
        if (raw.side !== 'BUY' && raw.side !== 'SELL') return fail();
        side = raw.side === 'BUY' ? 'buy' : 'sell';
        if (raw.role !== undefined && raw.role !== 'MAKER' && raw.role !== 'TAKER') return fail();
      } else {
        if (
          provider === 'binance-tr'
            ? typeof raw.isBuyer !== 'string'
            : typeof raw.isBuyer !== 'boolean'
        )
          return fail();
        side = flag(raw.isBuyer) ? 'buy' : 'sell';
        for (const key of ['isMaker', 'isBestMatch', 'isSelfTrade']) {
          if (raw[key] === undefined) continue;
          const enabled = flag(raw[key]);
          if (key === 'isSelfTrade' && enabled) return fail();
        }
      }
      const price = sourceText(raw, 'price'),
        amount = sourceText(raw, pionex ? 'size' : 'qty');
      const cost = pionex ? null : sourceText(raw, 'quoteQty');
      const fee = sourceText(raw, pionex ? 'fee' : 'commission');
      const feeCurrency = sourceText(raw, pionex ? 'feeCoin' : 'commissionAsset');
      if (
        !currency.test(feeCurrency) ||
        sourceText(raw, 'symbol') !== nativeSymbol ||
        tradeId !== row.id ||
        orderId !== row.orderId ||
        time !== row.timestamp ||
        side !== row.side ||
        price !== row.price ||
        amount !== row.amount ||
        cost !== row.cost ||
        fee !== row.fees[0].cost ||
        feeCurrency !== row.fees[0].currency
      )
        return fail();
      const ledgerId = `${provider}:${evidence.scope.symbol}:${tradeId}`;
      if (ledgerId.length > 64 || ids.has(tradeId)) return fail();
      ids.add(tradeId);
      const pricePerUnit = ledgerDecimal(price, true),
        quantity = ledgerDecimal(amount, true);
      const total = cost === null ? fillProduct(price, amount) : ledgerDecimal(cost, true);
      const feeValue = ledgerDecimal(fee, false);
      if (cost !== null) assertGrossConsistent(price, amount, cost);
      transactions.push({
        id: ledgerId,
        date: new Date(time),
        type: side === 'buy' ? 'BUY' : 'SELL',
        coin: base,
        amount: quantity,
        pricePerUnit,
        total,
        fee: feeValue,
        feeCurrency,
        quoteCurrency: quote,
        exchange,
        source: {
          kind: 'api',
          accountId,
          market: evidence.scope.symbol,
          tradeId,
          orderId,
        },
        ...(!FIAT_LIKE_QUOTES.includes(quote) && { isSwap: true }),
      });
    }
    return {
      exchange,
      transactions: transactions.sort(
        (a, b) => a.date.getTime() - b.date.getTime() || a.id.localeCompare(b.id),
      ),
    };
  } catch {
    throw new DirectSpotLedgerError();
  }
}
