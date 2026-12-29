import { FIRST_TAX_YEAR } from "@/lib/engine/constants";
import { Document, Page, Text, View, StyleSheet } from "@react-pdf/renderer";
import type {
  RealizedGainWire,
  TaxResultWire,
  UnifiedTransactionWire,
} from "@kontaxt/shared";
import { summarizeHistoricalCoins } from "./historical-totals";
import { reportColors as palette } from "./palette";

const styles = StyleSheet.create({
  page: {
    fontFamily: "Pretendard",
    fontSize: 9,
    color: palette.ink,
    padding: 36,
    paddingBottom: 58,
    backgroundColor: palette.canvas,
  },
  header: {
    borderBottomWidth: 2,
    borderBottomColor: palette.ink,
    paddingBottom: 14,
    marginBottom: 18,
  },
  eyebrow: { fontSize: 9, color: palette.muted, marginBottom: 7 },
  title: { fontSize: 24, fontWeight: 800 },
  meta: { fontSize: 9, color: palette.muted, marginTop: 9, lineHeight: 1.5 },
  notice: {
    padding: 12,
    backgroundColor: palette.surface,
    borderLeftWidth: 3,
    borderLeftColor: palette.ink,
    lineHeight: 1.5,
    marginBottom: 16,
  },
  section: { fontSize: 13, fontWeight: 700, marginTop: 18, marginBottom: 9 },
  cards: {
    flexDirection: "row",
    flexWrap: "wrap",
    borderWidth: 1,
    borderColor: palette.line,
    padding: 9,
  },
  card: { width: "33.33%", padding: 8 },
  label: { fontSize: 8, color: palette.muted, marginBottom: 5 },
  value: { fontSize: 13, fontWeight: 700 },
  row: {
    flexDirection: "row",
    borderBottomWidth: 1,
    borderBottomColor: palette.line,
    minHeight: 26,
  },
  tableHead: { backgroundColor: palette.surface, fontWeight: 700 },
  cell: { flex: 1, paddingVertical: 7, paddingHorizontal: 5, fontSize: 8 },
  right: { textAlign: "right" },
  note: {
    fontSize: 8.5,
    lineHeight: 1.6,
    color: palette.ink2,
    marginBottom: 7,
  },
  footer: {
    position: "absolute",
    left: 36,
    right: 36,
    bottom: 24,
    borderTopWidth: 1,
    borderTopColor: palette.line,
    paddingTop: 8,
    fontSize: 8,
    color: palette.muted,
  },
});
const money = (amount: number) =>
  `${amount < 0 ? "−" : ""}₩${Math.round(Math.abs(amount)).toLocaleString("ko-KR")}`;
const kstDate = (iso: string) =>
  new Date(Date.parse(iso) + 9 * 3_600_000).toISOString().slice(0, 10);

/** Fields this PDF reads. A full TaxResultWire also fits. */
export type HistoricalPnlResult = Pick<
  TaxResultWire,
  | "year"
  | "taxAmountKRW"
  | "incomeTaxKRW"
  | "localTaxKRW"
  | "deductionKRW"
  | "taxableIncomeKRW"
  | "netPnLKRW"
  | "totalGainKRW"
  | "totalLossKRW"
  | "summary"
  | "warnings"
> & { realizedGains: Omit<RealizedGainWire, "consumedLots">[] };

export interface HistoricalPnlReportProps {
  userName: string;
  year: number;
  result: HistoricalPnlResult;
  transactions: UnifiedTransactionWire[];
  realizedGainCount?: number;
  transactionCount?: number;
  /** Buy, sell and fee totals over every coin, when result.summary keeps only the rendered rows. Omitted: summed from summary. */
  summaryTotals?: { buyKRW: number; sellKRW: number; feeKRW: number };
  /** Coin count behind such a shortened summary. */
  summaryCoinCount?: number;
}

/** Historical trading records use actual costs, never a future deemed price or tax projection. */
export function HistoricalPnlReport({
  userName,
  year,
  result,
  transactions,
  realizedGainCount = result.realizedGains.length,
  transactionCount = transactions.length,
  summaryTotals,
  summaryCoinCount,
}: HistoricalPnlReportProps) {
  if (
    year < 2020 ||
    year >= FIRST_TAX_YEAR ||
    result.year !== year
  ) {
    throw new Error(
      "Historical report requires a 2020-2028 result",
    );
  }
  if (
    [
      result.taxAmountKRW,
      result.incomeTaxKRW,
      result.localTaxKRW,
      result.deductionKRW,
      result.taxableIncomeKRW,
    ].some((value) => value !== 0)
  ) {
    throw new Error("Historical report cannot contain tax calculations");
  }
  const summary = result.summary;
  const coinCount = summaryCoinCount ?? summary.length;
  const gains = result.realizedGains.slice(0, 100);
  const totals = summaryTotals
    ? {
        buy: summaryTotals.buyKRW,
        sell: summaryTotals.sellKRW,
        fees: summaryTotals.feeKRW,
      }
    : summarizeHistoricalCoins(summary);
  const cards = [
    ["실현 순손익", money(result.netPnLKRW)],
    ["이익 합계", money(result.totalGainKRW)],
    ["손실 합계", money(result.totalLossKRW)],
    ["매수 대금", money(totals.buy)],
    ["매도 대금", money(totals.sell)],
    ["거래 수수료", money(totals.fees)],
  ];
  return (
    <Document title={`${year}년 거래손익 정리자료`}>
      <Page size="A4" style={styles.page}>
        <View style={styles.header}>
          <Text style={styles.eyebrow}>KONTAXT · 거래 기록</Text>
          <Text style={styles.title}>{year}년 거래손익 정리자료</Text>
          <Text style={styles.meta}>
            {userName} · 한국 시간 기준 · 실제 취득금액 총평균
          </Text>
        </View>
        <View style={styles.notice}>
          <Text>
            본 자료는 입력한 매수·매도 내역을 정리한 손익 분석 자료이며 세무
            신고용 자료가 아닙니다. 의제취득가액, 세율, 기본공제를 적용하지
            않습니다. 미실현 평가손익과 입력하지 않은 거래는 포함되지 않습니다.
          </Text>
        </View>
        <View style={styles.cards}>
          {cards.map(([label, value]) => (
            <View key={label} style={styles.card}>
              <Text style={styles.label}>{label}</Text>
              <Text style={styles.value}>{value}</Text>
            </View>
          ))}
        </View>
        <Text style={styles.section}>계산 범위와 근거</Text>
        <Text style={styles.note}>
          {year}년 매도 {realizedGainCount.toLocaleString("ko-KR")}건의 손익을
          정리했습니다. 이월 취득 근거를 포함한 입력은 총{" "}
          {transactionCount.toLocaleString("ko-KR")}행입니다. 입력 행 수와 결제
          기준 거래 건수는 다를 수 있습니다.
        </Text>
        <Text style={styles.note}>
          연도별 평균 취득금액은 기초 보유 원가와 해당 연도 매수 대금·매수
          수수료를 합산해 산정합니다. 매도 대금에서 이 원가와 매도 수수료를 뺀
          금액이 실현손익입니다. 표의 거래 수수료에는 매수·매도 수수료가 함께
          들어 있으므로 실현손익에서 다시 차감하지 마십시오.
        </Text>
        <Text style={styles.note}>
          파일의 거래 식별자와 계산 과정을 확인한 결과입니다. 거래소가 거래
          전체의 진위나 완전성을 보증한 자료는 아닙니다. 누락 거래를 추가하면
          평균 취득금액과 손익이 달라질 수 있습니다.
        </Text>
        <Text style={styles.section}>코인별 실현손익</Text>
        <View style={[styles.row, styles.tableHead]}>
          <Text style={styles.cell}>코인</Text>
          <Text style={[styles.cell, styles.right]}>매수 대금</Text>
          <Text style={[styles.cell, styles.right]}>매도 대금</Text>
          <Text style={[styles.cell, styles.right]}>실현손익</Text>
        </View>
        {summary.slice(0, 50).map((coin) => (
          <View key={coin.coin} style={styles.row} wrap={false}>
            <Text style={styles.cell}>{coin.coin}</Text>
            <Text style={[styles.cell, styles.right]}>
              {money(coin.totalBuyKRW)}
            </Text>
            <Text style={[styles.cell, styles.right]}>
              {money(coin.totalSellKRW)}
            </Text>
            <Text style={[styles.cell, styles.right]}>
              {money(coin.realizedPnLKRW)}
            </Text>
          </View>
        ))}
        {coinCount > 50 && (
          <Text style={styles.note}>
            전체 {coinCount}개 코인 중 앞 50개를 표시합니다. 전체 매도 계산
            명세 CSV에서 모든 계산 행을 확인할 수 있습니다.
          </Text>
        )}
        {result.warnings.map((warning, index) => (
          <Text key={index} style={styles.note}>
            {warning}
          </Text>
        ))}
        <Text
          fixed
          style={styles.footer}
          render={({ pageNumber, totalPages }) =>
            `거래손익 분석 · 세무 신고용 자료가 아닙니다 · ${pageNumber} / ${totalPages}`
          }
        />
      </Page>
      <Page size="A4" style={styles.page}>
        <Text style={styles.section}>매도 계산 명세</Text>
        <Text style={styles.note}>
          전체 {realizedGainCount.toLocaleString("ko-KR")}건 중{" "}
          {gains.length.toLocaleString("ko-KR")}건을 표시합니다. 전체 행은 함께
          제공되는 계산 명세 CSV에서 확인할 수 있습니다.
        </Text>
        <View fixed style={[styles.row, styles.tableHead]}>
          <Text style={styles.cell}>매도일·코인</Text>
          <Text style={styles.cell}>거래소</Text>
          <Text style={[styles.cell, styles.right]}>매도 대금</Text>
          <Text style={[styles.cell, styles.right]}>취득금액</Text>
          <Text style={[styles.cell, styles.right]}>실현손익</Text>
        </View>
        {gains.map((gain) => (
          <View key={gain.id} style={styles.row} wrap={false}>
            <Text style={styles.cell}>
              {kstDate(gain.sellDate)}
              {"\n"}
              {gain.coin}
            </Text>
            <Text style={styles.cell}>{gain.exchange}</Text>
            <Text style={[styles.cell, styles.right]}>
              {money(gain.proceedsKRW)}
            </Text>
            <Text style={[styles.cell, styles.right]}>
              {money(gain.costBasisKRW)}
            </Text>
            <Text style={[styles.cell, styles.right]}>
              {money(gain.pnlKRW)}
            </Text>
          </View>
        ))}
        {!gains.length && (
          <Text style={styles.note}>
            선택한 연도에 계산된 매도 내역이 없습니다. 매수·보유 기록은 입력
            원장에서 확인할 수 있습니다.
          </Text>
        )}
        <Text
          fixed
          style={styles.footer}
          render={({ pageNumber, totalPages }) =>
            `거래손익 분석 · 세무 신고용 자료가 아닙니다 · ${pageNumber} / ${totalPages}`
          }
        />
      </Page>
    </Document>
  );
}
