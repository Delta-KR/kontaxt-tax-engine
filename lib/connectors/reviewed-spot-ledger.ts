import { exmoSpotHistoryResultSchema } from "./exmo-spot-history";
import { reviewExmoSpotHistory } from "./exmo-spot-ledger";
import { limitedSpotHistoryResultSchema } from "./limited-spot-history";
import { reviewKorbitSpotHistory } from "./korbit-spot-ledger";
import { coinoneSpotHistoryResultSchema } from "./coinone-spot-history";
import { reviewCoinoneSpotHistory } from "./coinone-spot-ledger";
import { koreanSpotHistoryResultSchema } from "./korean-spot-history";
import { reviewKoreanSpotHistory } from "./korean-spot-ledger";
import { z } from "zod";
import { isExcludedSpotExchange } from "@/lib/exchanges/support-policy";
import { kucoinSpotLedgerResultSchema, reviewKucoinSpotHistory } from "./kucoin-spot-ledger";
import { bitgetSpotLedgerResultSchema, reviewBitgetSpotHistory } from "./bitget-spot-ledger";
import {
  directSpotHistoryResultSchema,
  isDirectSpotHistoryProvider,
} from "./direct-spot-history.types";
import { reviewDirectSpotHistory } from "./direct-spot-ledger";
import { spotHistoryResultSchema } from "./spot-history";
import {
  isCcxtSpotLedgerProvider,
  reviewCcxtSpotHistory,
} from "./ccxt-spot-ledger";

/** Being a raw-history provider does not by itself make a page importable.
 * Only source contracts reviewed by a dedicated converter enter this union. */
export const reviewedSpotLedgerResultSchema = z.union([
  kucoinSpotLedgerResultSchema,
  bitgetSpotLedgerResultSchema,
  directSpotHistoryResultSchema,
  exmoSpotHistoryResultSchema,
  coinoneSpotHistoryResultSchema,
  koreanSpotHistoryResultSchema,
  limitedSpotHistoryResultSchema.refine((result) => result.exchangeSlug === "korbit"),
  spotHistoryResultSchema.refine((result) =>
    isCcxtSpotLedgerProvider(result.exchangeSlug),
  ),
]);
export type ReviewedSpotLedgerResult = z.infer<
  typeof reviewedSpotLedgerResultSchema
>;

/** Ledger import is offered only for exchanges in current support. */
export function isSpotLedgerProvider(slug: string): boolean {
  if (isExcludedSpotExchange(slug)) return false;
  return (
    slug === "kucoin" || slug === "bitget" || slug === "exmo" || slug === "korbit" || slug === "coinone" || slug === "upbit" || slug === "bithumb" ||
    isDirectSpotHistoryProvider(slug) ||
    isCcxtSpotLedgerProvider(slug)
  );
}

/** Pure economic review, distinct from the server's owner-bound receipt. */
export function reviewSpotLedgerHistory(result: unknown) {
  const kucoin = kucoinSpotLedgerResultSchema.safeParse(result);
  if (kucoin.success) return reviewKucoinSpotHistory(kucoin.data);
  const bitget = bitgetSpotLedgerResultSchema.safeParse(result);
  if (bitget.success) return reviewBitgetSpotHistory(bitget.data);
  const direct = directSpotHistoryResultSchema.safeParse(result);
  if (direct.success)
    return {
      ...reviewDirectSpotHistory(direct.data),
      derivedGross: direct.data.exchangeSlug === "pionex",
    };
  const exmo = exmoSpotHistoryResultSchema.safeParse(result);
  if (exmo.success) return reviewExmoSpotHistory(exmo.data);
  const coinone = coinoneSpotHistoryResultSchema.safeParse(result);
  if (coinone.success) return reviewCoinoneSpotHistory(coinone.data);
  const korean = koreanSpotHistoryResultSchema.safeParse(result);
  if (korean.success) return reviewKoreanSpotHistory(korean.data);
  const limited = limitedSpotHistoryResultSchema.safeParse(result);
  if (limited.success && limited.data.exchangeSlug === "korbit")
    return reviewKorbitSpotHistory(limited.data);
  return reviewCcxtSpotHistory(result);
}
