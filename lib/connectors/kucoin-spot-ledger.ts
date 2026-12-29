import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import { z } from 'zod';
import { FIAT_LIKE_QUOTES, type ParsedTransaction } from '@/lib/engine/types';
import {
  KUCOIN_HISTORY_MAX_RECORDS, KUCOIN_HISTORY_MAX_RESULT_BYTES, KUCOIN_HISTORY_PAGE_SIZE, KUCOIN_NUMERIC_FIELDS, kucoinHistoryRawSchema,
  kucoinHistoryRecordSchema, kucoinHistoryResultObjectSchema, kucoinHistoryResultSchema, kucoinIntegerTextSchema,
  type KucoinHistoryResult,
} from './kucoin-history';
import { DirectSpotLedgerError, assertGrossConsistent, fail, ledgerDecimal } from './spot-ledger-values';

const text = z.string().max(256).refine(value => !/[\u0000-\u001f\u007f]/.test(value));
const currency = /^[A-Z0-9]{1,16}$/;
const rowSchema = kucoinHistoryRecordSchema.extend({ id: kucoinIntegerTextSchema });

/** Full native evidence plus the shared preview discriminants. Shape validation
 * does not replace economic review or the server's owner-bound receipt. */
export const kucoinSpotLedgerResultSchema = kucoinHistoryResultObjectSchema.extend({
  exchangeSlug: z.literal('kucoin'),
  records: z.array(rowSchema).max(KUCOIN_HISTORY_MAX_RECORDS),
}).strict().superRefine((result, ctx) => {
  const { exchangeSlug: _slug, ...source } = result;
  void _slug;
  const checked = kucoinHistoryResultSchema.safeParse({ ...source,
    records: result.records.map(({ id: _id, ...row }) => { void _id; return row; }),
  });
  if (!checked.success || result.records.length > (result.pagesRead - 1) * KUCOIN_HISTORY_PAGE_SIZE ||
      (result.records.length === 0 && result.pagesRead !== 1) ||
      new TextEncoder().encode(JSON.stringify(result)).byteLength > KUCOIN_HISTORY_MAX_RESULT_BYTES) {
    ctx.addIssue({ code: 'custom', message: 'Invalid native KuCoin evidence scope.' });
  }
});
export type KucoinSpotLedgerResult = z.infer<typeof kucoinSpotLedgerResultSchema>;
type Row = KucoinSpotLedgerResult['records'][number];
type Market = NonNullable<KucoinSpotLedgerResult['marketEvidence']>;
type Raw = Record<string, unknown>;
const dangerous = new Set(['__proto__', 'constructor', 'prototype']);
const jsonNumber = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/;
const fillFields = Object.keys(kucoinHistoryRawSchema.shape);
const marketTextFields = new Set(['symbol', 'name', 'baseCurrency', 'quoteCurrency', 'feeCurrency', 'market', 'baseMinSize', 'quoteMinSize', 'baseMaxSize', 'quoteMaxSize', 'baseIncrement', 'quoteIncrement', 'priceIncrement', 'priceLimitRate', 'minFunds', 'makerFeeCoefficient', 'takerFeeCoefficient', 'callauctionPriceFloor', 'callauctionPriceCeiling']);
const marketBooleanFields = new Set(['isMarginEnabled', 'enableTrading', 'st', 'callauctionIsEnabled']);
const marketIntegerFields = new Set(['feeCategory', 'callauctionFirstStageStartTime', 'callauctionSecondStageStartTime', 'callauctionThirdStageStartTime', 'tradingStartTime']);
// The current public BTC-USDT response uses null when no call auction is set.
const nullableMarketFields = new Set(['callauctionPriceFloor', 'callauctionPriceCeiling', 'callauctionFirstStageStartTime', 'callauctionSecondStageStartTime', 'callauctionThirdStageStartTime', 'tradingStartTime']);
const unknownMarketEconomics = /fee|tax|fund|price|amount|size|quantity|margin|lever|contract|settle|deliver|multiplier|base|quote|currency|symbol|underlying|reality|rwa|type|category|instrument|product/i;

function object(value: unknown): Raw {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(value))) return fail();
  return value as Raw;
}
/** Numbers are encoded as exact text with JSON pointers by the source reader.
 * Canonical reserialization rejects ambiguous duplicate keys and altered escapes;
 * the bounded tree rejects JS numeric values and prototype-shaped payloads. */
function sourceObject(evidence: { rawJson: string; jsonNumberPaths: string[] }): Raw {
  if (new TextEncoder().encode(evidence.rawJson).byteLength > 65_536) return fail();
  let decoded: unknown;
  try { decoded = JSON.parse(evidence.rawJson); } catch { return fail(); }
  const raw = object(decoded);
  if (JSON.stringify(raw) !== evidence.rawJson) return fail();
  let nodes = 0;
  const walk = (value: unknown, depth: number): void => {
    if (++nodes > 4096 || depth > 12) return fail();
    if (value === null || typeof value === 'boolean') return;
    if (typeof value === 'string') { if (!text.safeParse(value).success) return fail(); return; }
    if (Array.isArray(value)) { for (const item of value) walk(item, depth + 1); return; }
    for (const [key, child] of Object.entries(object(value))) {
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
function marketIdentity(market: Market, symbol: string) {
  const raw = sourceObject(market);
  for (const [key, value] of Object.entries(raw)) {
    if (value === null && nullableMarketFields.has(key)) continue;
    if (marketTextFields.has(key)) { if (typeof value !== 'string') return fail(); }
    else if (marketBooleanFields.has(key)) { if (typeof value !== 'boolean') return fail(); }
    else if (marketIntegerFields.has(key)) {
      if (typeof value !== 'string' || !/^(?:0|[1-9]\d{0,15})$/.test(value) || !Number.isSafeInteger(Number(value))) return fail();
    } else if (unknownMarketEconomics.test(key)) return fail();
  }
  for (const pointer of market.jsonNumberPaths) {
    const field = pointer.slice(1);
    if (marketTextFields.has(field) || marketBooleanFields.has(field)) return fail();
  }
  for (const key of ['symbol', 'baseCurrency', 'quoteCurrency'] as const)
    if (raw[key] !== market[key]) return fail();
  if (market.symbol !== symbol || !currency.test(market.baseCurrency) || !currency.test(market.quoteCurrency) ||
      market.baseCurrency === market.quoteCurrency) return fail();
  // The immutable native symbol can differ from the renamed public name. Only
  // explicit base/quote fields identify assets. Current trading availability,
  // margin capability, fee coefficients and order limits do not alter this fill.
  return { base: market.baseCurrency, quote: market.quoteCurrency };
}
function nativeFill(row: Row, result: KucoinSpotLedgerResult) {
  const raw = sourceObject(row);
  const fill = kucoinHistoryRawSchema.parse(raw); // all twenty fields, no unknown economics
  for (const key of fillFields) if (raw[key] !== row.raw[key as keyof typeof row.raw]) return fail();
  const expectedPointers = new Set(row.jsonNumberFields.map(field => `/${field}`));
  if (row.jsonNumberPaths.length !== expectedPointers.size ||
      row.jsonNumberPaths.some(pointer => !expectedPointers.has(pointer)) ||
      row.jsonNumberFields.some(field => !KUCOIN_NUMERIC_FIELDS.includes(field))) return fail();
  if (row.id !== fill.tradeId || fill.symbol !== result.scope.symbol || fill.stop !== '') return fail();
  const time = Number(fill.createdAt);
  if (!Number.isSafeInteger(time) || time < Date.UTC(2009, 0, 1) ||
      time < result.requestedRange.startTime || time > result.requestedRange.endTime) return fail();
  // feeCurrency denotes the calculation denomination, not necessarily the
  // asset actually debited (KCS deduction/refund rows have no reliable fill join).
  // Retain these fields as reported and support only an explicit zero-cost case.
  if (!currency.test(fill.feeCurrency)) return fail();
  for (const field of ['fee', 'feeRate', 'tax', 'taxRate'] as const)
    if (!/^\+?0+(?:\.0+)?$/.test(fill[field])) return fail();
  const pricePerUnit = ledgerDecimal(fill.price, true), amount = ledgerDecimal(fill.size, true), total = ledgerDecimal(fill.funds, true);
  assertGrossConsistent(fill.price, fill.size, fill.funds);
  return { ...fill, time, pricePerUnit, amount, total };
}

/** Retains both native identities: raw.id is the detail-row ID; the common
 * preview id is the symbol-scoped tradeId. No native source fields are removed. */
export function toKucoinSpotLedgerResult(raw: KucoinHistoryResult): KucoinSpotLedgerResult {
  try {
    if (Object.hasOwn(raw, 'exchangeSlug') || raw.records.some(row => Object.hasOwn(row, 'id'))) return fail();
    return kucoinSpotLedgerResultSchema.parse({ ...raw, exchangeSlug: 'kucoin',
      records: raw.records.map(row => ({ ...row, id: row.raw.tradeId })),
    });
  } catch { throw new DirectSpotLedgerError(); }
}

/** Pure review, not authenticity proof or a full-history claim. The server must
 * verify an owner-bound receipt before import. Native size is base quantity and
 * funds is reported quote gross, with the zero fees/taxes retained separately.
 * https://www.kucoin.com/docs-new/rest/spot-trading/orders/get-trade-history
 * https://www.kucoin.com/docs-new/rest/spot-trading/market-data/get-symbol */
export function reviewKucoinSpotHistory(input: unknown): {
  exchange: 'KuCoin'; transactions: ParsedTransaction[]; derivedGross: false;
} {
  try {
    if (new TextEncoder().encode(JSON.stringify(input)).byteLength > KUCOIN_HISTORY_MAX_RESULT_BYTES) return fail();
    const result = kucoinSpotLedgerResultSchema.parse(input);
    if (result.marketEvidenceStatus !== 'available' || !result.marketEvidence) return fail();
    const market = marketIdentity(result.marketEvidence, result.scope.symbol);
    const accountId = `kucoin-classic:${result.accountId}`;
    const transactions = result.records.map(row => {
      const fill = nativeFill(row, result);
      const id = bytesToHex(sha256(JSON.stringify(['kontaxt:kucoin-classic-fill:v1', accountId, fill.symbol, fill.tradeId])));
      const transaction: ParsedTransaction = { id, date: new Date(fill.time), type: fill.side === 'buy' ? 'BUY' : 'SELL',
        coin: market.base, amount: fill.amount, pricePerUnit: fill.pricePerUnit, total: fill.total,
        // Zero has no debit asset. Quote is the scalar ledger's zero-cost unit;
        // the native calculation denomination remains untouched in the evidence.
        fee: 0, feeCurrency: market.quote, quoteCurrency: market.quote, exchange: 'KuCoin',
        source: { kind: 'api', accountId, market: fill.symbol, tradeId: fill.tradeId, orderId: fill.orderId },
        ...(!FIAT_LIKE_QUOTES.includes(market.quote) && { isSwap: true }),
      };
      return transaction;
    });
    return { exchange: 'KuCoin', derivedGross: false, transactions: transactions.sort((a, b) =>
      a.date.getTime() - b.date.getTime() || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)) };
  } catch { throw new DirectSpotLedgerError(); }
}
