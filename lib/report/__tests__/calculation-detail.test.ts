import { describe, expect, it } from "vitest";
import { calculateTax } from "@/lib/engine/tax-calculator";
import { resultToWire } from "@/lib/engine/wire";
import type { UnifiedTransaction } from "@/lib/engine/types";
import { calculationDetailToCsv } from "../calculation-detail";

function tx(
  id: string,
  type: "BUY" | "SELL",
  amount: number,
): UnifiedTransaction {
  return {
    id,
    type,
    amount,
    date: new Date("2029-01-01T01:00:00+09:00"),
    coin: "BTC",
    exchange: "Upbit",
    pricePerUnitKRW: type === "BUY" ? 1000 : 1500,
    totalKRW: amount * (type === "BUY" ? 1000 : 1500),
    feeKRW: amount,
    originalCurrency: "KRW",
  };
}

function result(sales = 120) {
  return resultToWire(
    calculateTax({
      year: 2029,
      method: "totalAverage",
      transactions: [
        tx("buy", "BUY", sales),
        ...Array.from({ length: sales }, (_, i) => tx(`sell-${i}`, "SELL", 1)),
      ],
    }),
  );
}

describe("전체 계산 명세", () => {
  it("PDF 표시 상한을 넘는 전체 매도행을 보존하고 합계가 엔진 결과와 일치한다", () => {
    const value = result();
    const csv = calculationDetailToCsv(value);
    const rows = csv.split("\r\n").filter((row) => row.startsWith("2029,"));
    expect(rows).toHaveLength(120);
    expect(rows.some((row) => row.includes(value.realizedGains[119].id))).toBe(
      true,
    );
    const total = rows.reduce(
      (sum, row) => sum + Number(row.split(",").at(-1)),
      0,
    );
    expect(total).toBeCloseTo(value.netPnLKRW, 7);
    expect(csv).toContain("2029-01-01T01:00:00.000+09:00");
  });
  it("다른 연도의 매도를 완성된 자료로 내보내지 않는다", () => {
    const value = result(1);
    value.realizedGains[0].sellDate = "2028-12-31T14:59:59Z";
    expect(() => calculationDetailToCsv(value)).toThrow(
      "outside the selected year",
    );
  });
  it("거래소 이름과 경고에 포함된 수식을 실행 가능한 셀로 내보내지 않는다", () => {
    const value = result(1);
    value.realizedGains[0].exchange = '=HYPERLINK("https://example.com")';
    value.warnings = ["=1+1"];
    const csv = calculationDetailToCsv(value);
    expect(csv).toContain("'=HYPERLINK");
    expect(csv).toContain("# 계산 경고,'=1+1");
  });
  it("1만 건 입력의 명세가 누락되지 않는다", () => {
    const value = result(9_999);
    const rows = calculationDetailToCsv(value)
      .split("\r\n")
      .filter((row) => row.startsWith("2029,"));
    expect(rows).toHaveLength(9_999);
  });
});
