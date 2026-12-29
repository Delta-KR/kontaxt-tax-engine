import { describe, expect, it } from "vitest";
import { renderToBuffer } from "@react-pdf/renderer";
import type { TaxResultWire } from "@kontaxt/shared";
import { HistoricalPnlReport } from "../historical-pnl-report";
import { ensureFontRegistered } from "../font-config";
import { summarizeHistoricalCoins } from "../historical-totals";
import { calculationDetailToCsv } from "../calculation-detail";

function result(count = 1): TaxResultWire {
  return {
    year: 2026,
    totalGainKRW: 970 * count,
    totalLossKRW: 0,
    netPnLKRW: 970 * count,
    deductionKRW: 0,
    taxableIncomeKRW: 0,
    incomeTaxKRW: 0,
    localTaxKRW: 0,
    taxAmountKRW: 0,
    realizedGains: Array.from({ length: count }, (_, i) => ({
      id: `original-sale-${i}`,
      coin: "BTC",
      sellDate: "2026-05-10T01:00:00Z",
      sellAmount: 1,
      proceedsKRW: 2_000,
      costBasisKRW: 1_010,
      sellFeeKRW: 20,
      buyFeeKRW: 0,
      pnlKRW: 970,
      exchange: "Upbit",
      consumedLots: [],
    })),
    summary: [
      {
        coin: "BTC",
        totalBuyKRW: 1_000 * count,
        totalSellKRW: 2_000 * count,
        totalFeeKRW: 30 * count,
        transactionCount: count * 2,
        realizedPnLKRW: 970 * count,
      },
    ],
    summaryByExchange: [],
    holdingsAfter: {},
    warnings: [],
  };
}

describe("Historical trading report", () => {
  it("renders actual trading results without a tax bill and preserves the complete CSV", async () => {
    ensureFontRegistered();
    const value = result(123);
    const buffer = await renderToBuffer(
      HistoricalPnlReport({
        userName: "가상 검증 계정",
        year: 2026,
        result: { ...value, realizedGains: value.realizedGains.slice(0, 100) },
        transactions: [],
        realizedGainCount: 123,
        transactionCount: 0,
      }),
    );
    const { default: parsePdf } = await import("pdf-parse");
    const pdf = await parsePdf(buffer);
    expect(buffer.subarray(0, 4).toString()).toBe("%PDF");
    expect(pdf.numpages).toBeGreaterThanOrEqual(3);
    const text = pdf.text.replace(/\s+/g, " ");
    expect(text).toContain("2026년 거래손익 정리자료");
    expect(text).toContain("세무 신고용 자료가 아닙니다");
    expect(text).toContain("₩119,310");
    expect(text).toContain("전체 123건 중 100건");
    expect(text).not.toContain("납부세액");
    expect(text).not.toContain("종합소득세 신고");
    const csv = calculationDetailToCsv(value, "historical-pnl");
    expect(csv).toContain("original-sale-122");
    expect(csv).toContain("세무 신고용 자료가 아닙니다");
    expect(csv).not.toContain("본 자료는 신고 참고자료");
    if (process.env.KONTAXT_PDF_QA_OUTPUT) {
      const fs = await import("node:fs/promises");
      await fs.writeFile(process.env.KONTAXT_PDF_QA_OUTPUT, buffer);
    }
  });

  it("renders the same statement from the first rows plus totals as from the full result", async () => {
    ensureFontRegistered();
    const full = result(150);
    full.summary = Array.from({ length: 60 }, (_, i) => ({
      coin: `C${i}`,
      totalBuyKRW: 1_000.1 + i,
      totalSellKRW: 1_500.2 + i * 2,
      totalFeeKRW: 3.3,
      transactionCount: 2,
      realizedPnLKRW: 500 + i,
    }));
    full.warnings = ["합성 경고 문장"];
    const totals = summarizeHistoricalCoins(full.summary);
    const { default: parsePdf } = await import("pdf-parse");
    const fromFullResult = await parsePdf(
      await renderToBuffer(
        HistoricalPnlReport({
          userName: "가상 검증 계정",
          year: 2026,
          result: { ...full, realizedGains: full.realizedGains.slice(0, 100) },
          transactions: [],
          realizedGainCount: 150,
          transactionCount: 120,
        }),
      ),
    );
    const fromRows = await parsePdf(
      await renderToBuffer(
        HistoricalPnlReport({
          userName: "가상 검증 계정",
          year: 2026,
          result: { ...full, realizedGains: full.realizedGains.slice(0, 100), summary: full.summary.slice(0, 50) },
          transactions: [],
          realizedGainCount: 150,
          transactionCount: 120,
          summaryTotals: { buyKRW: totals.buy, sellKRW: totals.sell, feeKRW: totals.fees },
          summaryCoinCount: 60,
        }),
      ),
    );
    expect(fromRows.text).toBe(fromFullResult.text);
    expect(fromRows.text.replace(/\s+/g, " ")).toContain(
      "전체 60개 코인 중 앞 50개를 표시합니다",
    );
  });

  it("rejects results containing tax calculations", () => {
    expect(() =>
      HistoricalPnlReport({
        userName: "검증",
        year: 2026,
        result: { ...result(), deductionKRW: 2_500_000 },
        transactions: [],
      }),
    ).toThrow();
  });
});
