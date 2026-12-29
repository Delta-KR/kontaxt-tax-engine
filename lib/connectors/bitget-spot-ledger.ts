import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import { z } from 'zod';
import { FIAT_LIKE_QUOTES, type ParsedTransaction } from '@/lib/engine/types';
import {
  BITGET_HISTORY_MAX_RECORDS,
  BITGET_HISTORY_MAX_RESULT_BYTES,
  BITGET_HISTORY_PAGE_SIZE,
  bitgetHistoryTimeRange,
  type BitgetHistoryResult,
} from './bitget-history';
import { DirectSpotLedgerError, assertGrossConsistent, fail, ledgerDecimal } from './spot-ledger-values';

const text = z.string().max(256).refine(value => !/[\u0000-\u001f\u007f]/.test(value));
const nativeId = z.string().regex(/^\d{1,64}$/);
const currency = /^[A-Z0-9]{1,16}$/;
const evidenceFields = {
  rawJson: z.string().min(2).max(65_536),
  jsonNumberPaths: z.array(z.string().max(1024)).max(2048),
};
const presenceFields = {
  missingFields: z.array(text).max(11),
  nullFields: z.array(text).max(11),
};
const feeSchema = z.object({ feeCoin: text.nullable(), fee: text.nullable(), ...presenceFields }).strict();
const rowSchema = z.object({
  sourceId: z.string().max(160), id: nativeId, execId: nativeId, category: z.literal('SPOT'),
  orderId: text.nullable(), symbol: text.nullable(), side: text.nullable(), orderType: text.nullable(),
  execPrice: text.nullable(), execQty: text.nullable(), execValue: text.nullable(),
  createdTime: text.nullable(), updatedTime: text.nullable(),
  feeDetail: z.array(feeSchema).max(20).nullable(), ...presenceFields, ...evidenceFields,
}).strict();
const marketSchema = z.object({
  symbol: text, category: z.literal('SPOT'), baseCoin: text, quoteCoin: text,
  symbolType: text, isReality: text, isRwa: text.optional(), ...evidenceFields,
}).strict();

/** The native source envelope is retained in full, including unverified coverage.
 * This shape check is not the economic review or the owner-bound receipt check. */
export const bitgetSpotLedgerResultSchema = z.object({
  ownerId: z.string().guid(), accountId: z.string().regex(/^[a-f0-9]{64}$/),
  exchangeSlug: z.literal('bitget'),
  scope: z.object({ symbol: z.literal('ALL_SPOT'), startDate: z.string().date(), endDate: z.string().date() }).strict(),
  requestedRange: z.object({ startTime: z.number().int().safe(), endTime: z.number().int().safe() }).strict(),
  requestedAt: z.string().datetime(), fetchedAt: z.string().datetime(), source: z.literal('Bitget UTA SPOT'),
  sourceVersion: z.literal('bitget-uta-native-v1'), numberEncoding: z.literal('source-number-text-with-json-pointers'),
  marketEvidenceStatus: z.enum(['available', 'unavailable']), marketEvidence: z.array(marketSchema).max(BITGET_HISTORY_MAX_RECORDS),
  status: z.enum(['pages-returned', 'partial']), coverageBasis: z.literal('unverified'),
  stopReason: z.enum(['empty-page', 'cursor-unverified', 'cursor-repeated', 'limit-reached']),
  pagesRead: z.number().int().min(1).max(10), records: z.array(rowSchema).max(BITGET_HISTORY_MAX_RECORDS),
  connectorValidation: z.literal('synthetic-only'),
}).strict().superRefine((result, ctx) => {
  const range = bitgetHistoryTimeRange({ startDate: result.scope.startDate, endDate: result.scope.endDate }, Date.parse(result.requestedAt));
  const emptyPage = result.stopReason === 'empty-page';
  if (!range || range.startTime !== result.requestedRange.startTime || range.endTime !== result.requestedRange.endTime ||
      Date.parse(result.fetchedAt) < Date.parse(result.requestedAt) ||
      result.status !== (emptyPage ? 'pages-returned' : 'partial') ||
      result.records.length > (result.pagesRead - (emptyPage ? 1 : 0)) * BITGET_HISTORY_PAGE_SIZE ||
      (result.records.length === 0 && (!emptyPage || result.pagesRead !== 1)) ||
      (result.stopReason === 'cursor-repeated' && result.pagesRead < 2) ||
      (result.stopReason === 'limit-reached' && result.pagesRead !== 10) ||
      new TextEncoder().encode(JSON.stringify(result)).byteLength > BITGET_HISTORY_MAX_RESULT_BYTES) {
    ctx.addIssue({ code: 'custom', message: 'Invalid native Bitget evidence scope.' });
  }
});
export type BitgetSpotLedgerResult = z.infer<typeof bitgetSpotLedgerResultSchema>;
type Row = BitgetSpotLedgerResult['records'][number];
type Market = BitgetSpotLedgerResult['marketEvidence'][number];
type Raw = Record<string, unknown>;
const dangerous = new Set(['__proto__', 'constructor', 'prototype']);
const jsonNumber = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/;
const fillFields = new Set(['execId', 'execLinkId', 'orderId', 'clientOid', 'category', 'symbol', 'orderType', 'execPrice', 'execQty', 'execValue', 'feeDetail', 'side', 'tradeScope', 'tradeSide', 'createdTime', 'updatedTime', 'execPnl', 'isRPI']);
const selectedFields = ['orderId', 'symbol', 'side', 'orderType', 'execPrice', 'execQty', 'execValue', 'createdTime', 'updatedTime', 'feeDetail'] as const;
// Full current instruments schema, including fields irrelevant to an executed
// spot fill. Trading status and today's order limits do not alter a past fill.
const marketTextFields = new Set(['category', 'symbol', 'isRwa', 'isReality', 'baseCoin', 'quoteCoin', 'buyLimitPriceRatio', 'sellLimitPriceRatio', 'feeRateUpRatio', 'makerFeeRate', 'takerFeeRate', 'openCostUpRatio', 'minOrderQty', 'maxOrderQty', 'pricePrecision', 'quantityPrecision', 'quotePrecision', 'priceMultiplier', 'quantityMultiplier', 'type', 'minOrderAmount', 'maxSymbolOrderNum', 'maxProductOrderNum', 'maxPositionNum', 'status', 'offTime', 'limitOpenTime', 'deliveryTime', 'deliveryStartTime', 'deliveryPeriod', 'launchTime', 'fundInterval', 'minLeverage', 'maxLeverage', 'maintainTime', 'symbolType', 'maxMarketOrderQty', 'isIsolatedBaseBorrowable', 'isIsolatedQuotedBorrowable', 'warningRiskRatio', 'liquidationRiskRatio', 'maxCrossedLeverage', 'maxIsolatedLeverage', 'userMinBorrow', 'areaSymbol']);

function object(value: unknown): Raw {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return fail();
  if (![Object.prototype, null].includes(Object.getPrototypeOf(value))) return fail();
  return value as Raw;
}
/** The reader encodes every native JSON number as exact text plus a pointer.
 * Requiring its canonical serialization rejects duplicate keys, JS numbers and
 * an incomplete, ambiguous pointer projection before any decimal conversion. */
function sourceObject(evidence: { rawJson: string; jsonNumberPaths: string[] }): Raw {
  if (new TextEncoder().encode(evidence.rawJson).byteLength > 65_536) return fail();
  let decoded: unknown;
  try { decoded = JSON.parse(evidence.rawJson); } catch { return fail(); }
  const raw = object(decoded);
  if (JSON.stringify(raw) !== evidence.rawJson) return fail();
  let nodes = 0;
  const walk = (value: unknown, depth: number): void => {
    if (++nodes > 4096 || depth > 6) return fail();
    if (value === null || typeof value === 'boolean') return;
    if (typeof value === 'string') {
      if (!text.safeParse(value).success) return fail();
      return;
    }
    if (Array.isArray(value)) { for (const item of value) walk(item, depth + 1); return; }
    const row = object(value);
    for (const [key, child] of Object.entries(row)) {
      if (!/^[A-Za-z][A-Za-z0-9_]{0,127}$/.test(key) || dangerous.has(key)) return fail();
      walk(child, depth + 1);
    }
  };
  walk(raw, 0);
  const seen = new Set<string>();
  for (const pointer of evidence.jsonNumberPaths) {
    if (!/^\/(?:[A-Za-z][A-Za-z0-9_]*|0|[1-9]\d*)(?:\/(?:[A-Za-z][A-Za-z0-9_]*|0|[1-9]\d*))*$/.test(pointer) || seen.has(pointer)) return fail();
    seen.add(pointer);
    let value: unknown = raw;
    for (const key of pointer.slice(1).split('/')) {
      if (!value || typeof value !== 'object' || !Object.hasOwn(value, key) || dangerous.has(key)) return fail();
      value = (value as Raw)[key];
    }
    if (typeof value !== 'string' || !jsonNumber.test(value)) return fail();
  }
  return raw;
}
function sourceText(raw: Raw, key: string): string {
  const value = raw[key];
  if (typeof value !== 'string' || !value || !text.safeParse(value).success) return fail();
  return value;
}
function sourceId(raw: Raw, key: string): string {
  const value = sourceText(raw, key);
  if (!nativeId.safeParse(value).success) return fail();
  return value;
}
function timestamp(raw: Raw, key: string): number {
  const value = sourceText(raw, key), time = Number(value);
  if (!/^\d{13,16}$/.test(value) || !Number.isSafeInteger(time) || time < Date.UTC(2009, 0, 1) || time > 8_640_000_000_000_000) return fail();
  return time;
}
function samePresence(raw: Raw, projected: { missingFields: string[]; nullFields: string[] }, fields: readonly string[]) {
  if (JSON.stringify(projected.missingFields) !== JSON.stringify(fields.filter(key => !Object.hasOwn(raw, key))) ||
      JSON.stringify(projected.nullFields) !== JSON.stringify(fields.filter(key => raw[key] === null))) return fail();
}
function marketIdentity(market: Market) {
  const raw = sourceObject(market);
  for (const [key, value] of Object.entries(raw)) {
    if (marketTextFields.has(key) && typeof value !== 'string') return fail();
  }
  for (const key of ['symbol', 'category', 'baseCoin', 'quoteCoin', 'symbolType', 'isReality'] as const)
    if (sourceText(raw, key) !== market[key]) return fail();
  if (raw.isRwa !== market.isRwa || (market.isRwa !== undefined && !['NO', 'YES'].includes(market.isRwa))) return fail();
  const { symbol, baseCoin: base, quoteCoin: quote } = market;
  if (!/^[A-Z0-9]{1,64}$/.test(symbol) || !currency.test(base) || !currency.test(quote) || base === quote ||
      raw.category !== 'SPOT' || raw.isReality !== 'no') return fail();
  // Bitget lists the PAXG/XAUT spot ERC-20 tokens as metal. Their native asset
  // identity is documented separately; a metal label alone is not that proof.
  // https://www.bitget.com/price/pax-gold
  // https://www.bitget.com/support/articles/12560603777024
  const documentedMetalToken = (base === 'PAXG' || base === 'XAUT') && ['crypto', 'metal'].includes(market.symbolType);
  if (!documentedMetalToken && (market.symbolType !== 'crypto' || (market.isRwa !== undefined && market.isRwa !== 'NO'))) return fail();
  // A contradictory derivative identity cannot be ignored as an order limit.
  for (const key of ['type', 'deliveryPeriod']) if (raw[key] !== undefined && raw[key] !== '') return fail();
  return { base, quote, symbol: `${base}/${quote}` };
}
function nativeFill(row: Row, result: BitgetSpotLedgerResult) {
  const raw = sourceObject(row);
  if (Object.keys(raw).some(key => !fillFields.has(key))) return fail();
  const tradeId = sourceId(raw, 'execId'), orderId = sourceId(raw, 'orderId');
  if (raw.category !== 'SPOT' || row.execId !== tradeId || row.id !== tradeId ||
      row.sourceId !== `bitget:${result.accountId}:UTA:SPOT:${tradeId}`) return fail();
  samePresence(raw, row, selectedFields);
  for (const key of selectedFields) {
    if (key !== 'feeDetail' && (raw[key] ?? null) !== row[key]) return fail();
  }
  if (!['buy', 'sell'].includes(sourceText(raw, 'side')) || !['limit', 'market'].includes(sourceText(raw, 'orderType'))) return fail();
  for (const key of ['execLinkId', 'clientOid']) {
    if (raw[key] !== undefined && (typeof raw[key] !== 'string' || !/^[A-Za-z0-9_-]{0,256}$/.test(raw[key]))) return fail();
  }
  if (raw.tradeScope !== undefined && !['maker', 'taker'].includes(String(raw.tradeScope))) return fail();
  // The official SPOT order-info example includes tradeSide=open. Liquidation,
  // delivery and other special execution enums require a separate contract.
  if (raw.tradeSide !== undefined && !['', 'open', 'close'].includes(String(raw.tradeSide))) return fail();
  if (raw.isRPI !== undefined && !['yes', 'no'].includes(String(raw.isRPI))) return fail();
  if (raw.execPnl !== undefined && raw.execPnl !== '' &&
      (typeof raw.execPnl !== 'string' || !/^[+-]?0+(?:\.0+)?$/.test(raw.execPnl))) return fail();
  const time = timestamp(raw, 'createdTime'), updated = timestamp(raw, 'updatedTime');
  if (time < result.requestedRange.startTime || time > result.requestedRange.endTime ||
      updated < time || updated > Date.parse(result.fetchedAt)) return fail();
  // 2026-03-11 changed this endpoint to positive costs / negative rebates.
  // Older windows require their historical sign contract, never a guess.
  if (time < Date.UTC(2026, 2, 12)) return fail();
  if (!Array.isArray(raw.feeDetail) || !Array.isArray(row.feeDetail) || raw.feeDetail.length !== row.feeDetail.length) return fail();
  for (let index = 0; index < raw.feeDetail.length; index++) {
    const fee = object(raw.feeDetail[index]), projected = row.feeDetail[index];
    if (Object.keys(fee).some(key => key !== 'feeCoin' && key !== 'fee')) return fail();
    samePresence(fee, projected, ['feeCoin', 'fee']);
    if ((fee.feeCoin ?? null) !== projected.feeCoin || (fee.fee ?? null) !== projected.fee) return fail();
    // Inspect every entry before the scalar-ledger cardinality check. Preserve
    // all components; never take the first, infer zero, net a rebate or abs it.
    if (!currency.test(sourceText(fee, 'feeCoin'))) return fail();
    ledgerDecimal(sourceText(fee, 'fee'), false);
  }
  // The docs give an array but no duplicate/split-component contract. Multiple
  // components remain raw-only until the ledger can represent them explicitly.
  if (raw.feeDetail.length !== 1) return fail();
  const fee = object(raw.feeDetail[0]);
  const price = sourceText(raw, 'execPrice'), amount = sourceText(raw, 'execQty'), gross = sourceText(raw, 'execValue');
  const pricePerUnit = ledgerDecimal(price, true), quantity = ledgerDecimal(amount, true), total = ledgerDecimal(gross, true);
  assertGrossConsistent(price, amount, gross);
  return { tradeId, orderId, time, side: raw.side, nativeSymbol: sourceText(raw, 'symbol'), pricePerUnit, quantity, total,
    fee: ledgerDecimal(sourceText(fee, 'fee'), false), feeCurrency: sourceText(fee, 'feeCoin') };
}

/** Only adds the common preview discriminants. It never strips provider fields,
 * translates native IDs, pretends to be CCXT, or marks the history complete. */
export function toBitgetSpotLedgerResult(raw: BitgetHistoryResult): BitgetSpotLedgerResult {
  try {
    if (Object.hasOwn(raw, 'exchangeSlug') || Object.hasOwn(raw.scope, 'symbol') ||
        raw.records.some(row => Object.hasOwn(row, 'id'))) return fail();
    return bitgetSpotLedgerResultSchema.parse({ ...raw, exchangeSlug: 'bitget',
      scope: { ...raw.scope, symbol: 'ALL_SPOT' }, records: raw.records.map(row => ({ ...row, id: row.execId })) });
  } catch { throw new DirectSpotLedgerError(); }
}

/** Pure economic review, not proof of authenticity. The caller verifies
 * the owner-bound receipt over this entire envelope before importing.
 * execQty is base quantity and execValue is reported quote value, gross of the
 * separately returned fee. The current endpoint's positive fee is a cost:
 * https://www.bitget.com/docs/catalog/trading/order-management
 * https://www.bitget.com/legacy-docs/uta/changelog#march-11-2026-fee-sign-adjustment-for-the-get-trade-fills-api */
export function reviewBitgetSpotHistory(input: unknown): {
  exchange: 'Bitget'; transactions: ParsedTransaction[]; derivedGross: false;
} {
  try {
    if (new TextEncoder().encode(JSON.stringify(input)).byteLength > BITGET_HISTORY_MAX_RESULT_BYTES) return fail();
    const result = bitgetSpotLedgerResultSchema.parse(input);
    if (result.marketEvidenceStatus !== 'available') return fail();
    const markets = new Map<string, ReturnType<typeof marketIdentity>>();
    for (const market of result.marketEvidence) {
      if (markets.has(market.symbol)) return fail();
      markets.set(market.symbol, marketIdentity(market));
    }
    const ids = new Set<string>(), usedMarkets = new Set<string>();
    const accountId = `bitget-uta:${result.accountId}`;
    const transactions: ParsedTransaction[] = [];
    for (const row of result.records) {
      const fill = nativeFill(row, result), market = markets.get(fill.nativeSymbol);
      if (!market || ids.has(fill.tradeId)) return fail();
      ids.add(fill.tradeId); usedMarkets.add(fill.nativeSymbol);
      // Native IDs may be 64 digits. A complete domain-separated SHA-256 fits
      // the ledger ID limit without truncating either the ID or the digest.
      const id = bytesToHex(sha256(JSON.stringify(['kontaxt:bitget-uta-fill:v1', accountId, market.symbol, fill.tradeId])));
      transactions.push({ id, date: new Date(fill.time), type: fill.side === 'buy' ? 'BUY' : 'SELL',
        coin: market.base, amount: fill.quantity, pricePerUnit: fill.pricePerUnit, total: fill.total,
        fee: fill.fee, feeCurrency: fill.feeCurrency, quoteCurrency: market.quote, exchange: 'Bitget',
        source: { kind: 'api', accountId, market: market.symbol, tradeId: fill.tradeId, orderId: fill.orderId },
        ...(!FIAT_LIKE_QUOTES.includes(market.quote) && { isSwap: true }),
      });
    }
    if (usedMarkets.size !== markets.size) return fail();
    return { exchange: 'Bitget', derivedGross: false, transactions: transactions.sort((a, b) =>
      a.date.getTime() - b.date.getTime() || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)) };
  } catch { throw new DirectSpotLedgerError(); }
}
