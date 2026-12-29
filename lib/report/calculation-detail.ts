import type { TaxResultWire } from "@kontaxt/shared";
import { kstYearOf } from "@/lib/engine/exchange-rate";
import { CSV_BOM, textCell } from "./transaction-ledger";

/** 엔진 결과 전체를 매도 한 건에 한 줄씩 적는다. */
export function calculationDetailToCsv(
  result: TaxResultWire,
  purpose: "tax" | "historical-pnl" = "tax",
): string {
  const gains = [...result.realizedGains].sort(
    (a, b) =>
      Date.parse(a.sellDate) - Date.parse(b.sellDate) ||
      a.id.localeCompare(b.id),
  );
  const rows = gains.map((gain) => {
    const date = new Date(gain.sellDate);
    if (!Number.isFinite(date.getTime()) || kstYearOf(date) !== result.year) {
      throw new Error(
        "Calculation detail contains a sale outside the selected year",
      );
    }
    const amounts = [
      gain.sellAmount,
      gain.proceedsKRW,
      gain.costBasisKRW,
      gain.sellFeeKRW,
      gain.buyFeeKRW,
      gain.pnlKRW,
    ];
    if (amounts.some((value) => !Number.isFinite(value))) {
      throw new Error("Calculation detail contains a non-finite amount");
    }
    return [
      String(result.year),
      textCell(gain.id),
      textCell(
        new Date(date.getTime() + 9 * 3_600_000)
          .toISOString()
          .replace("Z", "+09:00"),
      ),
      textCell(gain.exchange),
      textCell(gain.coin),
      ...amounts.map(String),
    ].join(",");
  });
  return (
    CSV_BOM +
    [
      `# ${result.year}년 전체 매도 계산 명세 · ${purpose === "historical-pnl" ? "실제 취득금액 총평균" : "총평균법"}`,
      "# 입력 거래원장과 구분되는 서버 재계산 결과입니다. 금액 단위는 원이며 반올림 전 계산값을 표시합니다.",
      "# 취득가액과 매수 수수료는 엔진이 산정한 각 항목입니다. 총평균 취득가액에 반영된 수수료를 중복 차감하지 마십시오.",
      purpose === "historical-pnl"
        ? "# 본 자료는 실제 거래손익 분석 자료이며 세무 신고용 자료가 아닙니다. 의제취득가액·세율·기본공제를 적용하지 않습니다."
        : "# 본 자료는 국회 의결안 제2223414호 기준 모의 계산입니다. 원본 내역과 계산 경고를 확인한 뒤 사용하십시오.",
      `# 전체 매도 명세 수,${gains.length}`,
      `# 연간 순손익(KRW),${result.netPnLKRW}`,
      ...(purpose === "tax" ? [
        `# 이월결손금 공제액(KRW),${result.lossDeductionKRW ?? 0}`,
        ...(result.lossApplications ?? []).map((row) =>
          `# 사용자 입력 기준 ${row.year}년 결손금 공제 후 잔액(KRW),${row.remainingKRW},공제 가능 마지막 연도,${row.expiresAfter}`),
      ] : []),
      ...result.warnings.map((warning) => `# 계산 경고,${textCell(warning)}`),
      `${purpose === "historical-pnl" ? "거래연도" : "과세연도"},계산행ID,매도시각(KST),거래소,코인,매도수량,매도대금(KRW),취득가액(KRW),매도수수료(KRW),매수수수료(KRW),실현손익(KRW)`,
      ...rows,
      "",
    ].join("\r\n")
  );
}

export const calculationDetailFilename = (year: number) =>
  `계산명세_전체_${year}.csv`;
