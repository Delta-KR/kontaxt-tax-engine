import { sha256 } from "@noble/hashes/sha256";
import { bytesToHex } from "@noble/hashes/utils";
import { FIAT_LIKE_QUOTES, type ParsedTransaction, type TransactionSource } from "@/lib/engine/types";
import { getSpotExchange } from "@/lib/exchanges/spot-catalog";
import type { SpotHistoryRecord } from "./spot-history";
import {
  fail,
  ledgerDecimal,
  fillProduct,
  assertGrossConsistent,
} from "./spot-ledger-values";

export type SpotLedgerFill = {
  tradeId: string;
  orderId: string;
  time: number;
  side: "buy" | "sell";
  price: string;
  amount: string;
  cost: string | null;
  fee: string;
  feeCurrency: string;
  // Gate unified markets explicitly identify the actual settlement quote.
  quoteCurrency?: string;
  // Settlement-denominated unit price derived from explicit native deal/amount.
  // The source price remains separately checked against its raw projection.
  settlementPrice?: string;
  cryptoCom?: TransactionSource["cryptoCom"];
};
export type SpotLedgerSource = Record<
  string,
  string | boolean | null | Record<string, string>
>;
type LedgerRecord = Pick<
  SpotHistoryRecord,
  | "row"
  | "id"
  | "orderId"
  | "timestamp"
  | "symbol"
  | "side"
  | "price"
  | "amount"
  | "cost"
  | "fees"
  | "rawStatus"
  | "rawJson"
  | "jsonNumberPaths"
  | "orderEvidence"
>;
type LedgerEvidence = {
  exchangeSlug: string;
  credentialFingerprint: string;
  scope: { symbol: string };
  recordsReceived: number;
  records: LedgerRecord[];
};
const currency = /^[A-Z0-9]{1,16}$/;
const identifier = /^[A-Za-z0-9_-]{1,256}$/;
const sourceNumber = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/;

/** Read exact source-number text. Only Toobit's documented fee object may be
 * nested; other providers retain their flat-row restriction. */
export function spotLedgerSource(
  row: Pick<LedgerRecord, "rawStatus" | "rawJson" | "jsonNumberPaths">,
  allowToobitFee = false,
  allowHtxFields = false,
): SpotLedgerSource {
  if (row.rawStatus !== "source-row" || row.rawJson === null) return fail();
  const raw: unknown = JSON.parse(row.rawJson);
  if (
    !raw ||
    typeof raw !== "object" ||
    Array.isArray(raw) ||
    JSON.stringify(raw) !== row.rawJson
  )
    return fail();
  for (const [key, value] of Object.entries(raw)) {
    if (["__proto__", "prototype", "constructor"].includes(key)) return fail();
    if (allowToobitFee && key === "fee") {
      if (!value || typeof value !== "object" || Array.isArray(value))
        return fail();
      for (const [nestedKey, nested] of Object.entries(value)) {
        if (
          !["feeCoinId", "feeCoinName", "fee"].includes(nestedKey) ||
          typeof nested !== "string"
        )
          return fail();
      }
    } else if (
      value !== null &&
      typeof value !== "string" &&
      typeof value !== "boolean"
    )
      return fail();
  }
  const result = raw as SpotLedgerSource;
  const pointers = new Set(row.jsonNumberPaths);
  if (pointers.size !== row.jsonNumberPaths.length) return fail();
  for (const path of pointers) {
    let value: unknown;
    if (allowToobitFee && path === "/fee/fee") {
      value =
        typeof result.fee === "object" && result.fee !== null
          ? result.fee.fee
          : undefined;
    } else {
      const fieldPath = allowHtxFields
        ? /^\/[A-Za-z][A-Za-z0-9_-]*$/
        : /^\/[A-Za-z][A-Za-z0-9_]*$/;
      if (!fieldPath.test(path)) return fail();
      value = result[path.slice(1)];
    }
    if (
      typeof value !== "string" ||
      value.length > 256 ||
      !sourceNumber.test(value)
    )
      return fail();
  }
  return result;
}
function compareDecimal(
  projected: string | null,
  source: string,
  positive: boolean,
): number {
  const value = ledgerDecimal(source, positive);
  if (projected === null || ledgerDecimal(projected, positive) !== value)
    return fail();
  return value;
}

/** Call only after the provider-specific result schema has validated scope,
 * owner, limits, timestamps and provenance. This checks each projected field
 * against the native fill and returns nothing if any row fails. */
export function reviewSpotLedgerRecords(
  evidence: LedgerEvidence,
  parseFill: (row: LedgerRecord, symbol: string) => SpotLedgerFill,
  nativeAccountId?: string,
): {
  exchange: string;
  transactions: ParsedTransaction[];
  derivedGross: boolean;
  derivedGrossTradeIds?: string[];
  derivedUnitPriceTradeIds?: string[];
} {
  const exchange = getSpotExchange(evidence.exchangeSlug)?.exportName;
  if (!exchange || exchange.length > 32) return fail();
  const [base, quote] = evidence.scope.symbol.split("/");
  if (!currency.test(base) || !currency.test(quote) || base === quote)
    return fail();
  if (nativeAccountId !== undefined && (!["bitfinex", "bingx"].includes(evidence.exchangeSlug) || !/^(?:0|[1-9]\d{0,255})$/.test(nativeAccountId))) return fail();
  const accountId = nativeAccountId === undefined ? `credential:${evidence.credentialFingerprint}`
    : `${evidence.exchangeSlug}-account:${bytesToHex(sha256(`${evidence.exchangeSlug}-account:v1:${nativeAccountId}`))}`;
  const ids = new Set<string>();
  let previousPosition = -1,
    derivedGross = false;
  const transactions: ParsedTransaction[] = [];
  const derivedGrossTradeIds: string[] = [], derivedUnitPriceTradeIds: string[] = [];
  for (const row of evidence.records) {
    if (row.row <= previousPosition || row.row >= evidence.recordsReceived)
      return fail();
    previousPosition = row.row;
    const fill = parseFill(row, evidence.scope.symbol);
    const settlementQuote = fill.quoteCurrency ?? quote;
    if (
      !identifier.test(fill.tradeId) ||
      !identifier.test(fill.orderId) ||
      !currency.test(fill.feeCurrency) ||
      !currency.test(settlementQuote) || settlementQuote === base ||
      (fill.quoteCurrency !== undefined && evidence.exchangeSlug !== "gate") ||
      (fill.settlementPrice !== undefined && (evidence.exchangeSlug !== "gate" || fill.cost === null || fill.quoteCurrency === undefined)) ||
      row.id !== fill.tradeId ||
      row.orderId !== fill.orderId ||
      row.timestamp !== fill.time ||
      row.side !== fill.side ||
      row.fees.length !== 1 ||
      row.fees[0].currency !== fill.feeCurrency ||
      new Date(fill.time).getUTCFullYear() < 2009
    )
      return fail();
    const id = ["coinbase-exchange", "gate", "htx", "crypto-com-exchange", "bitfinex", "bingx"].includes(evidence.exchangeSlug)
      ? bytesToHex(sha256(JSON.stringify([`kontaxt:${evidence.exchangeSlug}-fill:v1`, accountId, evidence.scope.symbol, fill.tradeId])))
      : `${evidence.exchangeSlug}:${evidence.scope.symbol}:${fill.tradeId}`;
    if (id.length > 64 || ids.has(fill.tradeId)) return fail();
    ids.add(fill.tradeId);
    const sourcePrice = compareDecimal(row.price, fill.price, true);
    const pricePerUnit = fill.settlementPrice === undefined ? sourcePrice : ledgerDecimal(fill.settlementPrice, true);
    if (fill.settlementPrice !== undefined) derivedUnitPriceTradeIds.push(fill.tradeId);
    const amount = compareDecimal(row.amount, fill.amount, true);
    const fee = compareDecimal(row.fees[0].cost, fill.fee, false);
    let total: number;
    if (fill.cost === null) {
      total = fillProduct(fill.price, fill.amount);
      if (row.cost === null || ledgerDecimal(row.cost, true) !== total)
        return fail();
      derivedGross = true;
      derivedGrossTradeIds.push(fill.tradeId);
    } else {
      total = compareDecimal(row.cost, fill.cost, true);
      assertGrossConsistent(fill.settlementPrice ?? fill.price, fill.amount, fill.cost);
    }
    transactions.push({
      id,
      date: new Date(fill.time),
      type: fill.side === "buy" ? "BUY" : "SELL",
      coin: base,
      amount,
      pricePerUnit,
      total,
      fee,
      feeCurrency: fill.feeCurrency,
      quoteCurrency: settlementQuote,
      exchange,
      source: {
        kind: "api",
        accountId,
        market: evidence.scope.symbol,
        tradeId: fill.tradeId,
        orderId: fill.orderId,
        ...(fill.cryptoCom ? { cryptoCom: fill.cryptoCom } : {}),
      },
      ...(!FIAT_LIKE_QUOTES.includes(settlementQuote) && { isSwap: true }),
    });
  }
  return {
    exchange,
    transactions: transactions.sort(
      (a, b) => a.date.getTime() - b.date.getTime() || a.id.localeCompare(b.id),
    ),
    derivedGross,
    ...(evidence.exchangeSlug === "gate" && { derivedGrossTradeIds, derivedUnitPriceTradeIds }),
  };
}
