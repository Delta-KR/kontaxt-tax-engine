import { bingxMarketProof, bingxSpotSource, parseBingxSpotFill } from "./bingx-spot-ledger";
import { bitfinexMarketProof, bitfinexTupleSource, parseBitfinexSpotFill } from "./bitfinex-spot-ledger";
import { coinbaseExchangeMarketProof, parseCoinbaseExchangeSpotFill } from "./coinbase-exchange-spot-ledger";
import { gateMarketProof, parseGateSpotFill } from "./gate-spot-ledger";
import { htxMarketProof, parseHtxSpotFill } from "./htx-spot-ledger";
import { cryptoComMarketProof, parseCryptoComSpotFill } from "./cryptocom-spot-ledger";
import type { ParsedTransaction } from "@/lib/engine/types";
import {
  spotHistoryResultSchema,
  SPOT_HISTORY_MAX_RESULT_BYTES,
} from "./spot-history";
import { DirectSpotLedgerError, fail } from "./spot-ledger-values";
import { parseCoinexSpotFill } from "./coinex-spot-ledger";
import { parseToobitSpotFill } from "./toobit-spot-ledger";
import { parseBitoproSpotFill } from "./bitopro-spot-ledger";
import { parseBitbankSpotFill } from "./bitbank-spot-ledger";
import { parseGeminiSpotFill } from "./gemini-spot-ledger";
import { parseWhitebitSpotFill } from "./whitebit-spot-ledger";
import { parseBitvavoSpotFill, bitvavoOrderSource } from "./bitvavo-spot-ledger";

export const CCXT_SPOT_LEDGER_PROVIDERS = [
  "bingx",
  "crypto-com-exchange",
  "bitfinex",
  "htx",
  "gate",
  "coinbase-exchange",
  "binance-us",
  "mexc",
  "coinex",
  "toobit",
  "bitbank",
  "bitopro",
  "gemini",
  "whitebit",
  "bitvavo",
] as const;
export type CcxtSpotLedgerProvider =
  (typeof CCXT_SPOT_LEDGER_PROVIDERS)[number];
export function isCcxtSpotLedgerProvider(
  value: unknown,
): value is CcxtSpotLedgerProvider {
  return (
    typeof value === "string" &&
    (CCXT_SPOT_LEDGER_PROVIDERS as readonly string[]).includes(value)
  );
}
export type { SpotLedgerFill as CcxtSpotFill } from "./spot-ledger-records";
import {
  spotLedgerSource,
  reviewSpotLedgerRecords,
  type SpotLedgerFill as CcxtSpotFill,
  type SpotLedgerSource as Source,
} from "./spot-ledger-records";
function text(raw: Source, key: string): string {
  const value = raw[key];
  if (
    typeof value !== "string" ||
    !value ||
    value.length > 256 ||
    /[\u0000-\u001f\u007f]/.test(value)
  )
    return fail();
  return value;
}

/** The fixed private spot endpoints for binanceus and mexc return the same
 * economic fields. Extra derivative/aggregate/fee representations are refused.
 * MEXC can fabricate a normalized ID when missing: raw id remains mandatory.
 * https://docs.binance.us/#get-trades
 * https://www.mexc.com/api-docs/spot-v3/spot-account-trade/account-trade-list */
function parseBinanceStyleFill(raw: Source, symbol: string): CcxtSpotFill {
  const allowed = [
    "symbol",
    "id",
    "orderId",
    "orderListId",
    "price",
    "qty",
    "quoteQty",
    "commission",
    "commissionAsset",
    "time",
    "isBuyer",
    "isMaker",
    "isBestMatch",
    "isSelfTrade",
    "clientOrderId",
    "origClientOrderId",
  ];
  if (Object.keys(raw).some((key) => !allowed.includes(key))) return fail();
  if (
    text(raw, "symbol") !== symbol.replace("/", "") ||
    typeof raw.isBuyer !== "boolean"
  )
    return fail();
  for (const key of ["isMaker", "isBestMatch", "isSelfTrade"]) {
    if (raw[key] !== undefined && typeof raw[key] !== "boolean") return fail();
  }
  if (raw.isSelfTrade === true) return fail();
  const timestamp = text(raw, "time");
  if (!/^\d+$/.test(timestamp) || !Number.isSafeInteger(Number(timestamp)))
    return fail();
  return {
    tradeId: text(raw, "id"),
    orderId: text(raw, "orderId"),
    time: Number(timestamp),
    side: raw.isBuyer ? "buy" : "sell",
    price: text(raw, "price"),
    amount: text(raw, "qty"),
    cost: text(raw, "quoteQty"),
    fee: text(raw, "commission"),
    feeCurrency: text(raw, "commissionAsset"),
  };
}
/** Pure economic review, not authentication. The server import action must bind
 * the complete original result to its owner with a signed result receipt.
 * A credential fingerprint identifies credential scope, never exchange identity. */
export function reviewCcxtSpotHistory(result: unknown): {
  exchange: string;
  transactions: ParsedTransaction[];
  derivedGross: boolean;
  derivedGrossTradeIds?: string[];
  derivedUnitPriceTradeIds?: string[];
} {
  try {
    if (
      new TextEncoder().encode(JSON.stringify(result)).byteLength >
      SPOT_HISTORY_MAX_RESULT_BYTES
    )
      return fail();
    const parsed = spotHistoryResultSchema.safeParse(result);
    if (!parsed.success || !isCcxtSpotLedgerProvider(parsed.data.exchangeSlug))
      return fail();
    const evidence = parsed.data;
    const coinbaseMarket = evidence.exchangeSlug === "coinbase-exchange" ? coinbaseExchangeMarketProof(evidence) : undefined;
    const gateMarket = evidence.exchangeSlug === "gate" ? gateMarketProof(evidence) : undefined;
    const htxMarket = evidence.exchangeSlug === "htx" ? htxMarketProof(evidence) : undefined;
    const cryptoComMarket = evidence.exchangeSlug === "crypto-com-exchange" ? cryptoComMarketProof(evidence) : undefined;
    const bingxMarket = evidence.exchangeSlug === "bingx" ? bingxMarketProof(evidence) : undefined;
    const bitfinexMarket = evidence.exchangeSlug === "bitfinex" ? bitfinexMarketProof(evidence) : undefined;
    let coinbaseAccount: string | undefined;
    return reviewSpotLedgerRecords(evidence, (row, symbol) => {
      if (bingxMarket) return parseBingxSpotFill(bingxSpotSource(row), bingxMarket);
      if (bitfinexMarket) return parseBitfinexSpotFill(bitfinexTupleSource(row), bitfinexMarket);
      const raw = spotLedgerSource(row, evidence.exchangeSlug === "toobit", evidence.exchangeSlug === "htx");
      switch (evidence.exchangeSlug) {
        case "crypto-com-exchange":
          if (raw.account_id !== evidence.cryptoComEvidence?.accountId) return fail();
          return parseCryptoComSpotFill(raw, cryptoComMarket!);
        case "htx":
          return parseHtxSpotFill(raw, htxMarket!);
        case "gate":
          return parseGateSpotFill(raw, gateMarket!);
        case "coinbase-exchange": {
          const fill = parseCoinbaseExchangeSpotFill(raw, coinbaseMarket!);
          const account = JSON.stringify([raw.user_id, raw.profile_id]);
          if (coinbaseAccount !== undefined && coinbaseAccount !== account) return fail();
          coinbaseAccount = account;
          return fill;
        }
        case "coinex":
          return parseCoinexSpotFill(raw, symbol);
        case "toobit":
          return parseToobitSpotFill(raw, symbol);
        case "bitopro":
          return parseBitoproSpotFill(raw, symbol);
        case "bitbank":
          return parseBitbankSpotFill(raw, symbol);
        case "gemini":
          return parseGeminiSpotFill(raw, symbol);
        case "whitebit":
          return parseWhitebitSpotFill(raw, symbol);
        case "bitvavo":
          return parseBitvavoSpotFill(raw, symbol, bitvavoOrderSource(row.orderEvidence));
        default:
          return parseBinanceStyleFill(raw, symbol);
      }
    }, evidence.bitfinexEvidence?.accountBefore.id ?? evidence.bingxEvidence?.accountBefore.id);
  } catch {
    throw new DirectSpotLedgerError();
  }
}
