// 엔진 타입과 JSON 타입 사이의 변환. Date 와 ISO 문자열만 바뀐다.

import type { ParsedTransaction, TaxResult, UnifiedTransaction } from "./types";
import type {
  DeemedCostSourceWire,
  ParsedTransactionWire,
  TaxResultWire,
  UnifiedTransactionWire,
  YearSummaryWire,
} from "@kontaxt/shared";
import type { YearSummary } from "./year-summaries";

export function parsedToWire(tx: ParsedTransaction): ParsedTransactionWire {
  return { ...tx, date: tx.date.toISOString() };
}

export function parsedFromWire(w: ParsedTransactionWire): ParsedTransaction {
  return { ...w, date: new Date(w.date) };
}

export function unifiedToWire(tx: UnifiedTransaction): UnifiedTransactionWire {
  return { ...tx, date: tx.date.toISOString() };
}

export function unifiedFromWire(w: UnifiedTransactionWire): UnifiedTransaction {
  return { ...w, date: new Date(w.date) };
}

export function resultToWire(r: TaxResult): TaxResultWire {
  return {
    ...r,
    realizedGains: r.realizedGains.map((g) => ({
      ...g,
      sellDate: g.sellDate.toISOString(),
      consumedLots: g.consumedLots.map((cl) => ({
        ...cl,
        buyDate: cl.buyDate ? cl.buyDate.toISOString() : undefined,
      })),
    })),
    holdingsAfter: Object.fromEntries(
      Object.entries(r.holdingsAfter).map(([k, lots]) => [
        k,
        lots.map((l) => ({ ...l, date: l.date.toISOString() })),
      ]),
    ),
  };
}

/** 의제취득가액을 어떤 시가로 정했는지. prices 는 코인별 시가(원)다. */
export interface DeemedCostResolution {
  prices: Map<string, number>;
  realCoins: string[];
  estimateCoins: string[];
  userOverrideCoins: string[];
  missingCoins: string[];
  deemedDate: string;
}

export function buildDeemedCostWire(
  deemedRes: DeemedCostResolution,
): DeemedCostSourceWire {
  return {
    realCoins: deemedRes.realCoins,
    estimateCoins: deemedRes.estimateCoins,
    userOverrideCoins: deemedRes.userOverrideCoins,
    missingCoins: deemedRes.missingCoins,
    deemedDate: deemedRes.deemedDate,
  };
}

/** 연도별 요약을 JSON 타입으로 옮긴다. */
export function toYearSummaryWires(summaries: YearSummary[]): YearSummaryWire[] {
  return summaries.map((s) => ({
    year: s.year,
    netPnLKRW: s.netPnLKRW,
    taxableKRW: s.taxableKRW,
    taxKRW: s.taxKRW,
    transactionCount: s.transactionCount,
  }));
}
