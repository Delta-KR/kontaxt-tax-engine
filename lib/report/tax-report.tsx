import {
  Document,
  Page,
  Text,
  View,
  StyleSheet,
} from '@react-pdf/renderer';
import type {
  TaxResultWire,
  UnifiedTransactionWire,
} from '@kontaxt/shared';
import { toKSTDateStr } from '@/lib/engine/exchange-rate';
import { TAX_CONSTANTS } from '@/lib/engine/constants';
import { LEGACY_BASIS_ROWS, LEGACY_FILING_STEPS, LEGAL_BASIS_ROWS, FILING_STEPS } from './legal-basis';
import { buildAuditInfoRows } from './audit-info';

import { reportColors as palette } from './palette';

const styles = StyleSheet.create({
  page: {
    fontFamily: 'Pretendard',
    fontSize: 10,
    color: palette.ink,
    paddingHorizontal: 40,
    paddingTop: 36,
    paddingBottom: 62,
    backgroundColor: palette.canvas,
  },
  header: {
    borderBottomWidth: 2,
    borderBottomColor: palette.ink,
    paddingBottom: 14,
    marginBottom: 18,
  },
  eyebrow: {
    fontSize: 9,
    color: palette.muted,
    textTransform: 'uppercase',
    letterSpacing: 1.2,
    marginBottom: 4,
  },
  title: {
    fontSize: 20,
    fontWeight: 800,
    color: palette.ink,
    letterSpacing: -0.3,
  },
  metaRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    marginTop: 6,
  },
  metaText: {
    fontSize: 9,
    color: palette.muted,
  },
  sectionTitle: {
    fontSize: 12,
    fontWeight: 700,
    color: palette.ink,
    marginTop: 18,
    marginBottom: 8,
  },
  summaryBox: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    borderWidth: 1,
    borderColor: palette.line,
    borderRadius: 4,
    padding: 12,
    backgroundColor: palette.surface,
  },
  summaryCell: {
    width: '33.33%',
    paddingVertical: 8,
    paddingHorizontal: 4,
  },
  summaryLabel: {
    fontSize: 9,
    color: palette.muted,
    marginBottom: 3,
  },
  summaryValue: {
    fontSize: 13,
    fontWeight: 700,
    color: palette.ink,
  },
  summaryValueEmphasis: {
    fontSize: 13,
    fontWeight: 800,
    color: palette.ink,
  },
  taxBox: {
    marginTop: 12,
    borderRadius: 4,
    backgroundColor: palette.ink,
    padding: 14,
  },
  taxLabel: {
    fontSize: 9,
    color: palette.inverseMuted,
    marginBottom: 4,
  },
  taxValue: {
    fontSize: 22,
    fontWeight: 800,
    color: palette.inverse,
  },
  table: {
    borderWidth: 1,
    borderColor: palette.line,
    borderRadius: 4,
    overflow: 'hidden',
  },
  tr: {
    flexDirection: 'row',
    borderBottomWidth: 1,
    borderBottomColor: palette.line,
  },
  trLast: {
    flexDirection: 'row',
  },
  th: {
    fontSize: 9,
    fontWeight: 700,
    color: palette.muted,
    paddingVertical: 8,
    paddingHorizontal: 8,
    backgroundColor: palette.surface,
    flex: 1,
  },
  td: {
    fontSize: 10,
    color: palette.ink,
    paddingVertical: 7,
    paddingHorizontal: 8,
    flex: 1,
  },
  tdRight: {
    textAlign: 'right',
  },
  pnlPositive: {
    color: palette.good,
    fontWeight: 700,
  },
  pnlNegative: {
    color: palette.bad,
    fontWeight: 700,
  },
  footer: {
    position: 'absolute',
    bottom: 24,
    left: 40,
    right: 40,
    fontSize: 8,
    color: palette.muted,
    textAlign: 'center',
    borderTopWidth: 1,
    borderTopColor: palette.line,
    paddingTop: 10,
  },
  warnBox: {
    marginTop: 10,
    padding: 10,
    backgroundColor: palette.warningSurface,
    borderRadius: 4,
    borderLeftWidth: 3,
    borderLeftColor: palette.warningBorder,
  },
  warnText: {
    fontSize: 9,
    color: palette.warningInk,
    lineHeight: 1.4,
  },
  // self-declared worksheet disclaimer: 첫 페이지 header 와 Summary 사이에 1회만.
  disclaimerBox: {
    marginTop: 12,
    marginBottom: 6,
    padding: 11,
    backgroundColor: palette.surface,
    borderRadius: 4,
    borderLeftWidth: 3,
    borderLeftColor: palette.muted,
  },
  disclaimerTitle: {
    fontSize: 9,
    fontWeight: 700,
    color: palette.ink,
    marginBottom: 4,
  },
  disclaimerText: {
    fontSize: 8.5,
    color: palette.ink2,
    lineHeight: 1.45,
  },
});

function formatKRW(n: number): string {
  if (!Number.isFinite(n)) return '₩0';
  const sign = n < 0 ? '−' : '';
  // Imputed expenses can contain half won; integer amounts keep their original display.
  return `${sign}₩${Math.abs(n).toLocaleString('ko-KR', { maximumFractionDigits: 1 })}`;
}

function formatUnitPriceKRW(n: number): string {
  if (!Number.isFinite(n)) return '₩0';
  const sign = n < 0 ? '−' : '';
  return `${sign}₩${Math.abs(n).toLocaleString('ko-KR', { maximumFractionDigits: 8 })}`;
}

function formatDate(iso: string): string {
  // KST 기준: 서버 시간대와 관계없이 같은 결과를 낸다.
  // 'YYYY-MM-DD' 그대로 사용 (toKSTDateStr).
  return toKSTDateStr(new Date(iso));
}

function formatNumber(n: number, digits = 8): string {
  return n.toLocaleString('ko-KR', { maximumFractionDigits: digits });
}

interface TaxReportProps {
  legacyBasis?: boolean;
  userName: string;
  year: number;
  result: TaxResultWire;
  transactions: UnifiedTransactionWire[];
  method?: 'totalAverage' | 'fifo' | 'avg';
  /** 일부 행만 넘길 때 쓰는 전체 건수. */
  realizedGainCount?: number;
  transactionCount?: number;
}

function formatFetchedAt(iso: string | null | undefined): string {
  if (!iso) return '';
  return new Date(iso).toLocaleDateString('ko-KR', {
    year: 'numeric',
    month: 'long',
    day: 'numeric',
  });
}

export function TaxReport({
  userName,
  legacyBasis = false,
  year,
  result,
  transactions,
  method = 'totalAverage',
  realizedGainCount = result.realizedGains.length,
  transactionCount = transactions.length,
}: TaxReportProps) {
  const legalRows = legacyBasis ? LEGACY_BASIS_ROWS : LEGAL_BASIS_ROWS;
  const filingSteps = legacyBasis ? LEGACY_FILING_STEPS : FILING_STEPS;
  const generatedAt = new Date().toLocaleDateString('ko-KR', {
    year: 'numeric',
    month: 'long',
    day: 'numeric',
  });
  const sortedTxs = [...transactions]
    .sort((a, b) => b.date.localeCompare(a.date))
    .slice(0, 50);
  const imputedExpenseCoins = new Set(
    result.notices?.filter((notice) => notice.code === 'imputed_expense').flatMap((notice) => notice.coins) ?? [],
  );

  return (
    <Document title={`${year}년 양도소득 신고 자료`}>
      <Page size="A4" style={styles.page}>
        {/* Header */}
        <View style={styles.header}>
          <Text style={styles.eyebrow}>
            KONTAXT · 가상자산 양도소득 자기 신고 자료
          </Text>
          <Text style={styles.title}>{year}년 귀속 양도소득 신고 자료</Text>
          <View style={styles.metaRow}>
            <Text style={styles.metaText}>사용자: {userName}</Text>
            <Text style={styles.metaText}>발행일: {generatedAt}</Text>
          </View>
        </View>

        {/* 첫 장 고지 */}
        <View style={styles.disclaimerBox}>
          <Text style={styles.disclaimerTitle}>{legacyBasis ? '개정 전 기준 보관본 · 재발급' : '국회 의결안 제2223414호 기준 모의 계산 · 신고 전 공포본과 시행령 확인 필요'}</Text>
          <Text style={styles.disclaimerText}>
            본 자료는 사용자가 넣은 거래 내역을 총평균법(시행령 제88조 제1항)으로 계산한 자기 신고용 참고자료입니다. 이 프로그램은 거래내역의 진위를 검증하지 않습니다. 거래내역의 진위·완전성은 사용자 본인이 책임지며, 신고와 증빙에 필요한 원본 파일은 사용자가 직접 보관해야 합니다. 최종 신고 시 거래소 원본 대조, 홈택스 직접 입력, 또는 자격자 검토를 통한 교차 확인을 권장합니다.
          </Text>
        </View>

        {/* Summary */}
        <Text style={styles.sectionTitle}>연간 손익 요약</Text>
        <View style={styles.summaryBox}>
          <View style={styles.summaryCell}>
            <Text style={styles.summaryLabel}>총 양도차익</Text>
            <Text style={styles.summaryValue}>
              {formatKRW(result.totalGainKRW)}
            </Text>
          </View>
          <View style={styles.summaryCell}>
            <Text style={styles.summaryLabel}>총 양도손실</Text>
            <Text style={styles.summaryValue}>
              {formatKRW(result.totalLossKRW)}
            </Text>
          </View>
          <View style={styles.summaryCell}>
            <Text style={styles.summaryLabel}>순손익</Text>
            <Text
              style={
                result.netPnLKRW >= 0
                  ? styles.summaryValueEmphasis
                  : styles.summaryValue
              }
            >
              {formatKRW(result.netPnLKRW)}
            </Text>
          </View>
          <View style={styles.summaryCell}>
            <Text style={styles.summaryLabel}>기본공제 (250만원)</Text>
            <Text style={styles.summaryValue}>
              {formatKRW(-result.deductionKRW)}
            </Text>
          </View>
          <View style={styles.summaryCell}>
            <Text style={styles.summaryLabel}>과세표준</Text>
            <Text style={styles.summaryValue}>
              {formatKRW(result.taxableIncomeKRW)}
            </Text>
          </View>
          <View style={styles.summaryCell}>
            <Text style={styles.summaryLabel}>세율</Text>
            <Text style={styles.summaryValue}>소득세 20% + 지방세 2%</Text>
          </View>
        </View>

        {!legacyBasis && (
          <Text style={{ fontSize: 9, color: palette.muted, marginBottom: 6, lineHeight: 1.4 }}>
            기본공제 전 이월결손금 공제액 {formatKRW(result.lossDeductionKRW ?? 0)} · 사용자 입력 잔액(신고·결정 내역 별도 확인){' '}
            {result.confirmedLosses?.map(({ year, amountKRW }) => `${year}년 ${formatKRW(amountKRW)}`).join(', ') || '없음'}
          </Text>
        )}

        {/* Tax amount box */}
        <View style={styles.taxBox}>
          <Text style={styles.taxLabel}>
            {year + 1}년 5월 종합소득세 신고 시 예상 납부세액
          </Text>
          <Text style={styles.taxValue}>{formatKRW(result.taxAmountKRW)}</Text>
          <Text
            style={{ fontSize: 9, color: palette.inverseMuted, marginTop: 4 }}
          >
            소득세 {formatKRW(result.incomeTaxKRW)} + 지방소득세{' '}
            {formatKRW(result.localTaxKRW)}
          </Text>
          <Text style={{ fontSize: 8, color: palette.inverseMuted, marginTop: 4 }}>
            국세·지방세 각각 세율을 적용한 금액에서 10원 미만을 버렸습니다.
          </Text>
        </View>

        {/* 적용 법령·규칙 근거 (증빙 P2): 조문은 law guide §10 검증 테이블 기준 */}
        <Text style={styles.sectionTitle}>적용 법령·규칙 근거</Text>
        <Text style={{ fontSize: 8, color: palette.muted, marginBottom: 6, lineHeight: 1.4 }}>
          본 세액 산출에 적용된 한국 세법 조문입니다. 운영 시점의 최신 시행본 재확인을 권장합니다.
        </Text>
        <View style={styles.table}>
          <View style={styles.tr}>
            <Text style={[styles.th, { flex: 1 }]}>항목</Text>
            <Text style={[styles.th, { flex: 1.7 }]}>적용 내용</Text>
            <Text style={[styles.th, { flex: 1.9 }]}>근거 조문</Text>
          </View>
          {legalRows.map((r, i) => (
            <View
              key={r.item}
              wrap={false}
              style={i === legalRows.length - 1 ? styles.trLast : styles.tr}
            >
              <Text style={[styles.td, { flex: 1, fontWeight: 700, fontSize: 9 }]}>
                {r.item}
              </Text>
              <Text style={[styles.td, { flex: 1.7, fontSize: 9 }]}>{r.detail}</Text>
              <Text style={[styles.td, { flex: 1.9, fontSize: 8, color: palette.muted }]}>
                {r.article}
              </Text>
            </View>
          ))}
        </View>

        {/* 신고 항목 안내: 대응 항목만 안내 */}
        <Text style={styles.sectionTitle}>신고 항목 안내</Text>
        <Text style={{ fontSize: 8, color: palette.muted, marginBottom: 6, lineHeight: 1.4 }}>
          계산 결과가 신고 시 대응하는 항목입니다. 이 프로그램은 신고서를 대신 작성·제출하지 않습니다.
        </Text>
        <View style={styles.table}>
          <View style={styles.tr}>
            <Text style={[styles.th, { flex: 1 }]}>계산 단계</Text>
            <Text style={[styles.th, { flex: 2.2 }]}>신고 항목</Text>
          </View>
          {filingSteps.map((s, i) => (
            <View
              key={s.step}
              wrap={false}
              style={i === filingSteps.length - 1 ? styles.trLast : styles.tr}
            >
              <Text style={[styles.td, { flex: 1, fontWeight: 700, fontSize: 9 }]}>
                {s.step}
              </Text>
              <Text style={[styles.td, { flex: 2.2, fontSize: 9 }]}>{s.label}</Text>
            </View>
          ))}
        </View>

        {/* Per-coin breakdown */}
        {result.summary.length > 0 && (
          <>
            <Text style={styles.sectionTitle}>코인별 손익 명세</Text>
            <View style={styles.table}>
              <View style={styles.tr}>
                <Text style={[styles.th, { flex: 1.2 }]}>코인</Text>
                <Text style={[styles.th, styles.tdRight]}>매수 총액</Text>
                <Text style={[styles.th, styles.tdRight]}>매도 총액</Text>
                <Text style={[styles.th, styles.tdRight]}>실현손익</Text>
                <Text style={[styles.th, styles.tdRight, { flex: 0.7 }]}>
                  수수료
                </Text>
                <Text style={[styles.th, styles.tdRight, { flex: 0.6 }]}>
                  거래 수
                </Text>
              </View>
              {result.summary.map((c, i) => (
                <View
                  key={c.coin}
                  style={i === result.summary.length - 1 ? styles.trLast : styles.tr}
                >
                  <Text style={[styles.td, { flex: 1.2, fontWeight: 700 }]}>
                    {c.coin}
                  </Text>
                  <Text style={[styles.td, styles.tdRight]}>
                    {formatKRW(c.totalBuyKRW)}
                  </Text>
                  <Text style={[styles.td, styles.tdRight]}>
                    {formatKRW(c.totalSellKRW)}
                  </Text>
                  <Text
                    style={[
                      styles.td,
                      styles.tdRight,
                      c.realizedPnLKRW >= 0
                        ? styles.pnlPositive
                        : styles.pnlNegative,
                    ]}
                  >
                    {formatKRW(c.realizedPnLKRW)}
                  </Text>
                  <Text style={[styles.td, styles.tdRight, { flex: 0.7 }]}>
                    {formatKRW(c.totalFeeKRW)}
                  </Text>
                  <Text style={[styles.td, styles.tdRight, { flex: 0.6 }]}>
                    {c.transactionCount}
                  </Text>
                </View>
              ))}
            </View>
          </>
        )}

        {/* 거래소별 손익: 거래소 × 코인 매트릭스 */}
        {result.summaryByExchange && result.summaryByExchange.length > 0 && (
          <>
            <Text style={styles.sectionTitle}>거래소별 손익 명세</Text>
            <Text style={{ fontSize: 8, color: palette.muted, marginBottom: 6, lineHeight: 1.4 }}>
              신고 시 정렬에 유용. 실현손익은 매도가 일어난 거래소 기준.
            </Text>
            <View style={styles.table}>
              <View style={styles.tr}>
                <Text style={[styles.th, { flex: 1 }]}>거래소</Text>
                <Text style={[styles.th, { flex: 0.8 }]}>코인</Text>
                <Text style={[styles.th, styles.tdRight]}>매수</Text>
                <Text style={[styles.th, styles.tdRight]}>매도</Text>
                <Text style={[styles.th, styles.tdRight]}>실현손익</Text>
                <Text style={[styles.th, styles.tdRight, { flex: 0.6 }]}>
                  거래 수
                </Text>
              </View>
              {result.summaryByExchange.map((r, i) => {
                const isFirst =
                  i === 0 ||
                  result.summaryByExchange[i - 1].exchange !== r.exchange;
                const isLast = i === result.summaryByExchange.length - 1;
                return (
                  <View
                    key={`${r.exchange}|${r.coin}`}
                    style={isLast ? styles.trLast : styles.tr}
                  >
                    <Text
                      style={[
                        styles.td,
                        { flex: 1, fontWeight: 700, color: isFirst ? palette.ink : palette.muted },
                      ]}
                    >
                      {isFirst ? r.exchange : ''}
                    </Text>
                    <Text style={[styles.td, { flex: 0.8, fontWeight: 700 }]}>
                      {r.coin}
                    </Text>
                    <Text style={[styles.td, styles.tdRight, { fontSize: 9 }]}>
                      {formatKRW(r.totalBuyKRW)}
                    </Text>
                    <Text style={[styles.td, styles.tdRight, { fontSize: 9 }]}>
                      {formatKRW(r.totalSellKRW)}
                    </Text>
                    <Text
                      style={[
                        styles.td,
                        styles.tdRight,
                        r.realizedPnLKRW >= 0
                          ? styles.pnlPositive
                          : styles.pnlNegative,
                      ]}
                    >
                      {formatKRW(r.realizedPnLKRW)}
                    </Text>
                    <Text
                      style={[styles.td, styles.tdRight, { flex: 0.6 }]}
                    >
                      {r.transactionCount}
                    </Text>
                  </View>
                );
              })}
            </View>
          </>
        )}

        {(result.notices?.length ?? 0) > 0 && (
          <View style={styles.warnBox}>
            <Text style={[styles.warnText, { fontWeight: 700, marginBottom: 3 }]}>계산 적용 안내</Text>
            {result.notices?.map((notice, index) => (
              <Text key={`${notice.code}-${index}`} style={styles.warnText}>· {notice.message}</Text>
            ))}
          </View>
        )}

        {/* Warnings */}
        {result.warnings.length > 0 && (
          <View style={styles.warnBox}>
            <Text style={[styles.warnText, { fontWeight: 700, marginBottom: 3 }]}>
              ⚠ 안내
            </Text>
            {result.warnings.map((w, i) => (
              <Text key={i} style={styles.warnText}>
                · {w}
              </Text>
            ))}
          </View>
        )}

        {/* 감사 정보: 산출 환경·무결성·수동 입력 */}
        <Text style={styles.sectionTitle}>감사 정보</Text>
        <View style={styles.table}>
          {buildAuditInfoRows({
            year,
            method,
            generatedAt,
            userOverrideCoins: result.deemedCostSource?.userOverrideCoins,
          }).map((r, i, arr) => (
            <View
              key={r.label}
              wrap={false}
              style={i === arr.length - 1 ? styles.trLast : styles.tr}
            >
              <Text style={[styles.td, { flex: 1, fontWeight: 700, fontSize: 9 }]}>
                {r.label}
              </Text>
              <Text
                style={[
                  styles.td,
                  { flex: 2.6, fontSize: 9, color: palette.ink, fontWeight: r.emphasize ? 700 : 400 },
                ]}
              >
                {r.value}
              </Text>
            </View>
          ))}
        </View>

        {/* 환율 출처 + 의제취득가액 시가 출처 */}
        {(result.rateSource || result.deemedCostSource) && (
          <View
            style={{
              marginTop: 14,
              padding: 10,
              borderRadius: 4,
              borderWidth: 1,
              borderColor: palette.line,
              backgroundColor: palette.surface,
            }}
          >
            <Text minPresenceAhead={40} style={{ fontSize: 9, fontWeight: 700, color: palette.ink, marginBottom: 3 }}>
              데이터 출처 (신뢰성 검증용)
            </Text>
            {result.rateSource && (
              <>
                <Text style={{ fontSize: 9, color: palette.muted, lineHeight: 1.5 }}>
                  · 일별 환율·시세: {result.rateSource.primary}
                  {result.rateSource.lastFetchedAt
                    ? ` (마지막 갱신: ${formatFetchedAt(result.rateSource.lastFetchedAt)})`
                    : ''}
                </Text>
                {result.rateSource.fallbackUsed && (
                  <Text style={{ fontSize: 9, color: palette.warningInk, lineHeight: 1.5, marginTop: 2 }}>
                    ⚠ 일부 거래에 정적 분기별 fallback 환율 사용. 시세 갱신 후 재계산 권장.
                  </Text>
                )}
              </>
            )}
            {result.deemedCostSource && (
              <>
                <Text style={{ fontSize: 9, color: palette.muted, lineHeight: 1.5, marginTop: 4 }}>
                  · 의제취득가액 시가 ({result.deemedCostSource.deemedDate} 기준):
                </Text>
                {result.deemedCostSource.realCoins.length > 0 && (
                  <Text style={{ fontSize: 9, color: palette.good, lineHeight: 1.5, marginLeft: 6 }}>
                    ✓ 법정 시가: {result.deemedCostSource.realCoins.join(', ')} (고시 거래소 0시 평균)
                  </Text>
                )}
                {result.deemedCostSource.userOverrideCoins.length > 0 && (
                  <Text style={{ fontSize: 9, color: palette.muted, lineHeight: 1.5, marginLeft: 6 }}>
                    ✓ 사용자 수동: {result.deemedCostSource.userOverrideCoins.join(', ')}
                  </Text>
                )}
                {result.deemedCostSource.estimateCoins.length > 0 && (
                  <Text style={{ fontSize: 9, color: palette.warningInk, lineHeight: 1.5, marginLeft: 6 }}>
                    ⚠ 추정치: {result.deemedCostSource.estimateCoins.join(', ')} (법정 시가 확정 후 재계산 권장)
                  </Text>
                )}
                {result.deemedCostSource.missingCoins.length > 0 && (
                  <Text style={{ fontSize: 9, color: palette.bad, lineHeight: 1.5, marginLeft: 6 }}>
                    ⚠ 시가 없음 → 실가 처리: {result.deemedCostSource.missingCoins.join(', ')}
                  </Text>
                )}
              </>
            )}
          </View>
        )}

        <Text
          style={styles.footer}
          render={({ pageNumber, totalPages }) =>
            `사용자 거래내역 기반 자기 신고용 참고자료 · 거래소 원본 미검증 · 최종 신고는 홈택스 직접 · 필요시 자격자 검토   ·   페이지 ${pageNumber} / ${totalPages}`
          }
          fixed
        />
      </Page>

      {/* 매도-매수 매칭 페이지 */}
      {realizedGainCount > 0 && (
        <Page size="A4" style={styles.page}>
          <Text style={styles.sectionTitle}>
            매도 손익 명세 ({method === 'totalAverage' ? '총평균법' : method === 'fifo' ? '선입선출법 FIFO' : '이동평균법 MA'})
          </Text>
          <Text style={{ fontSize: 9, color: palette.muted, marginBottom: 8, lineHeight: 1.5 }}>
            {method === 'totalAverage'
              ? '각 매도에 적용된 연 단위 총평균 단가입니다. 시행령 제88조 제1항·제92조 제2항 제4호에 따라 과세기간(1.1~12.31) 개시일 보유분 + 연내 매수분의 총가액 ÷ 총수량으로 평균단가를 산출합니다. lot 단위 추적이 없어 별도 매칭 정보는 표시되지 않습니다. 필요경비 의제 50% 적용 거래는 평균단가 대신 매도가액의 50%를 필요경비로 표시합니다.'
              : method === 'fifo'
              ? '각 매도가 어떤 매수 lot과 페어됐는지 (선입선출 순). lot 단위로 매수일·거래소·의제 여부를 표시합니다.'
              : '각 매도에 적용된 평균 단가입니다. 의제 여부는 underlying 매수 중 하나라도 의제면 "의제 포함"으로 표시.'}
          </Text>

          {result.realizedGains.slice(0, 100).map((g) => (
            <View
              key={g.id}
              wrap={false}
              style={{
                marginBottom: 10,
                borderWidth: 1,
                borderColor: palette.line,
                borderRadius: 3,
              }}
            >
              {/* 매도 거래 헤더 */}
              <View
                style={{
                  flexDirection: 'row',
                  alignItems: 'center',
                  paddingVertical: 6,
                  paddingHorizontal: 8,
                  backgroundColor: palette.surface,
                  borderBottomWidth: 1,
                  borderBottomColor: palette.line,
                }}
              >
                <Text style={{ fontSize: 9, color: palette.muted, width: 60 }}>
                  {formatDate(g.sellDate)}
                </Text>
                <Text style={{ fontSize: 10, fontWeight: 700, width: 50 }}>
                  {g.coin}
                </Text>
                <Text style={{ fontSize: 9, color: palette.muted, width: 60 }}>
                  {g.exchange}
                </Text>
                <Text style={{ fontSize: 9, color: palette.muted, flex: 1 }}>
                  {formatNumber(g.sellAmount)} {g.coin}
                </Text>
                <Text style={{ fontSize: 9, color: palette.ink, width: 90, textAlign: 'right' }}>
                  매도 {formatKRW(g.proceedsKRW)}
                </Text>
                <Text
                  style={{
                    fontSize: 10,
                    fontWeight: 700,
                    width: 90,
                    textAlign: 'right',
                    color: g.pnlKRW >= 0 ? palette.good : palette.bad,
                  }}
                >
                  {g.pnlKRW >= 0 ? '+' : ''}
                  {formatKRW(g.pnlKRW)}
                </Text>
              </View>

              {/* totalAverage 는 consumedLots 가 비어있음: 평균 단가는 costBasisKRW/sellAmount 로 도출. */}
              {imputedExpenseCoins.has(g.coin) ? (
                <View
                  style={{
                    paddingVertical: 6,
                    paddingHorizontal: 8,
                    flexDirection: 'row',
                    alignItems: 'center',
                  }}
                >
                  <Text style={{ fontSize: 9, color: palette.ink, flex: 1 }}>
                    필요경비 의제 50%
                  </Text>
                  <Text style={{ fontSize: 9, color: palette.muted, width: 110, textAlign: 'right' }}>
                    매도가액의 50%
                  </Text>
                  <Text style={{ fontSize: 9, color: palette.ink, width: 150, textAlign: 'right' }}>
                    필요경비 {formatKRW(g.costBasisKRW)}
                  </Text>
                </View>
              ) : method === 'totalAverage' ? (
                <View
                  style={{
                    paddingVertical: 6,
                    paddingHorizontal: 8,
                    flexDirection: 'row',
                    alignItems: 'center',
                  }}
                >
                  <Text style={{ fontSize: 9, color: palette.ink, flex: 1 }}>
                    총평균법 (연 평균 단가)
                  </Text>
                  <Text style={{ fontSize: 9, color: palette.muted, width: 110, textAlign: 'right' }}>
                    평균 단가{' '}
                    {formatUnitPriceKRW(g.sellAmount > 0 ? g.costBasisKRW / g.sellAmount : 0)}
                  </Text>
                  <Text style={{ fontSize: 9, color: palette.ink, width: 110, textAlign: 'right' }}>
                    취득 {formatKRW(g.costBasisKRW)}
                  </Text>
                </View>
              ) : method === 'avg' ? (
                <View
                  style={{
                    paddingVertical: 6,
                    paddingHorizontal: 8,
                    flexDirection: 'row',
                    alignItems: 'center',
                  }}
                >
                  <Text style={{ fontSize: 9, color: palette.ink, flex: 1 }}>
                    이동평균 (혼합 매수){' '}
                    {g.consumedLots[0]?.isDeemedCost ? '· ⚖ 의제 포함' : ''}
                  </Text>
                  <Text style={{ fontSize: 9, color: palette.muted, width: 110, textAlign: 'right' }}>
                    평균 단가{' '}
                    {formatUnitPriceKRW(g.consumedLots[0]?.pricePerUnitKRW ?? 0)}
                  </Text>
                  <Text style={{ fontSize: 9, color: palette.ink, width: 110, textAlign: 'right' }}>
                    취득 {formatKRW(g.costBasisKRW)}
                  </Text>
                </View>
              ) : (
                <>
                  <View
                    style={{
                      flexDirection: 'row',
                      backgroundColor: palette.canvas,
                      borderBottomWidth: 1,
                      borderBottomColor: palette.line,
                    }}
                  >
                    <Text style={{ fontSize: 8, color: palette.muted, fontWeight: 700, width: 60, paddingVertical: 4, paddingHorizontal: 8 }}>
                      매수일
                    </Text>
                    <Text style={{ fontSize: 8, color: palette.muted, fontWeight: 700, width: 60, paddingVertical: 4, paddingHorizontal: 4 }}>
                      거래소
                    </Text>
                    <Text style={{ fontSize: 8, color: palette.muted, fontWeight: 700, flex: 1, paddingVertical: 4, paddingHorizontal: 4, textAlign: 'right' }}>
                      사용 수량
                    </Text>
                    <Text style={{ fontSize: 8, color: palette.muted, fontWeight: 700, width: 90, paddingVertical: 4, paddingHorizontal: 4, textAlign: 'right' }}>
                      단가
                    </Text>
                    <Text style={{ fontSize: 8, color: palette.muted, fontWeight: 700, width: 90, paddingVertical: 4, paddingHorizontal: 4, textAlign: 'right' }}>
                      취득가액
                    </Text>
                    <Text style={{ fontSize: 8, color: palette.muted, fontWeight: 700, width: 40, paddingVertical: 4, paddingHorizontal: 4 }}>
                      의제
                    </Text>
                  </View>
                  {g.consumedLots.map((cl, i) => (
                    <View
                      key={cl.lotId + i}
                      style={{
                        flexDirection: 'row',
                        borderBottomWidth: i === g.consumedLots.length - 1 ? 0 : 1,
                        borderBottomColor: palette.line,
                      }}
                    >
                      <Text style={{ fontSize: 8, color: palette.ink, width: 60, paddingVertical: 4, paddingHorizontal: 8 }}>
                        {cl.buyDate ? formatDate(cl.buyDate) : '–'}
                      </Text>
                      <Text style={{ fontSize: 8, color: palette.muted, width: 60, paddingVertical: 4, paddingHorizontal: 4 }}>
                        {cl.exchange ?? '–'}
                      </Text>
                      <Text style={{ fontSize: 8, color: palette.ink, flex: 1, paddingVertical: 4, paddingHorizontal: 4, textAlign: 'right' }}>
                        {formatNumber(cl.amount)}
                      </Text>
                      <Text style={{ fontSize: 8, color: palette.muted, width: 90, paddingVertical: 4, paddingHorizontal: 4, textAlign: 'right' }}>
                        {formatUnitPriceKRW(cl.pricePerUnitKRW)}
                      </Text>
                      <Text style={{ fontSize: 8, color: palette.ink, fontWeight: 700, width: 90, paddingVertical: 4, paddingHorizontal: 4, textAlign: 'right' }}>
                        {formatKRW(cl.costKRW)}
                      </Text>
                      <Text style={{ fontSize: 8, color: palette.warningInk, fontWeight: 700, width: 40, paddingVertical: 4, paddingHorizontal: 4 }}>
                        {cl.isDeemedCost ? '⚖' : ''}
                      </Text>
                    </View>
                  ))}
                </>
              )}
            </View>
          ))}

          {realizedGainCount > 100 && (
            <Text style={{ fontSize: 8, color: palette.muted, marginTop: 6 }}>
              · 상위 100건만 표시 (전체 {realizedGainCount}건 중). 추가 매칭 데이터가 필요하면 문의해주세요.
            </Text>
          )}

          <Text
            style={styles.footer}
            render={({ pageNumber, totalPages }) =>
              `사용자 거래내역 기반 자기 신고용 참고자료 · 거래소 원본 미검증 · 최종 신고는 홈택스 직접 · 필요시 자격자 검토   ·   페이지 ${pageNumber} / ${totalPages}`
            }
            fixed
          />
        </Page>
      )}

      {/* 이월 보유 자산 페이지: 내년 신고 시작점 */}
      {(() => {
        const holdingsEntries = Object.entries(result.holdingsAfter ?? {})
          .map(([coin, lots]) => ({
            coin,
            lots: (lots ?? []).filter((l) => l.amount > 0),
          }))
          .filter((h) => h.lots.length > 0)
          .sort((a, b) => a.coin.localeCompare(b.coin));

        if (holdingsEntries.length === 0) return null;

        return (
          <Page size="A4" style={styles.page}>
            <Text style={styles.sectionTitle}>
              이월 보유 자산 ({year + 1}년 신고 시작점)
            </Text>
            <Text style={{ fontSize: 9, color: palette.muted, marginBottom: 8, lineHeight: 1.5 }}>
              {method === 'totalAverage'
                ? `${year}년 종료 시점 잔여 보유분. 다음 해 총평균 단가의 기초 보유분으로 이월됩니다 (시행령 제92조 제2항 제4호). 각 lot의 매수일·거래소·의제 여부는 추적이 유지됩니다.`
                : method === 'fifo'
                ? `${year}년 종료 시점 잔여 lots. 다음 해 매도 시 이 lot들이 우선 소비됩니다 (FIFO). 각 lot의 매수일·거래소·의제 여부는 매도 발생 후에도 추적이 유지됩니다.`
                : `${year}년 종료 시점 잔여 lots. 다음 해 매도 시 이 lot들의 평균 단가가 기준이 됩니다 (이동평균). 각 lot의 매수일·거래소·의제 여부는 추적이 유지됩니다.`}
            </Text>

            {holdingsEntries.map((h) => {
              const totalAmount = h.lots.reduce((s, l) => s + l.amount, 0);
              const totalCost = h.lots.reduce(
                (s, l) => s + l.amount * l.pricePerUnitKRW,
                0,
              );
              return (
                <View
                  key={h.coin}
                  wrap={false}
                  style={{
                    marginBottom: 10,
                    borderWidth: 1,
                    borderColor: palette.line,
                    borderRadius: 3,
                  }}
                >
                  <View
                    style={{
                      flexDirection: 'row',
                      alignItems: 'center',
                      paddingVertical: 6,
                      paddingHorizontal: 8,
                      backgroundColor: palette.surface,
                      borderBottomWidth: 1,
                      borderBottomColor: palette.line,
                    }}
                  >
                    <Text style={{ fontSize: 11, fontWeight: 700, color: palette.ink, flex: 1 }}>
                      {h.coin}
                    </Text>
                    <Text style={{ fontSize: 9, color: palette.muted }}>
                      총 {formatNumber(totalAmount)} {h.coin} · 합산 취득{' '}
                      {formatKRW(totalCost)}
                    </Text>
                  </View>
                  <View
                    style={{
                      flexDirection: 'row',
                      backgroundColor: palette.canvas,
                      borderBottomWidth: 1,
                      borderBottomColor: palette.line,
                    }}
                  >
                    <Text style={{ fontSize: 8, color: palette.muted, fontWeight: 700, width: 65, paddingVertical: 4, paddingHorizontal: 8 }}>
                      매수일
                    </Text>
                    <Text style={{ fontSize: 8, color: palette.muted, fontWeight: 700, width: 65, paddingVertical: 4, paddingHorizontal: 4 }}>
                      거래소
                    </Text>
                    <Text style={{ fontSize: 8, color: palette.muted, fontWeight: 700, flex: 1, paddingVertical: 4, paddingHorizontal: 4, textAlign: 'right' }}>
                      잔량 / 원수량
                    </Text>
                    <Text style={{ fontSize: 8, color: palette.muted, fontWeight: 700, width: 90, paddingVertical: 4, paddingHorizontal: 4, textAlign: 'right' }}>
                      단가
                    </Text>
                    <Text style={{ fontSize: 8, color: palette.muted, fontWeight: 700, width: 90, paddingVertical: 4, paddingHorizontal: 4, textAlign: 'right' }}>
                      취득가액
                    </Text>
                    <Text style={{ fontSize: 8, color: palette.muted, fontWeight: 700, width: 40, paddingVertical: 4, paddingHorizontal: 4 }}>
                      의제
                    </Text>
                  </View>
                  {h.lots.map((lot, i) => (
                    <View
                      key={lot.id + i}
                      style={{
                        flexDirection: 'row',
                        borderBottomWidth: i === h.lots.length - 1 ? 0 : 1,
                        borderBottomColor: palette.line,
                      }}
                    >
                      <Text style={{ fontSize: 8, color: palette.ink, width: 65, paddingVertical: 4, paddingHorizontal: 8 }}>
                        {formatDate(lot.date)}
                      </Text>
                      <Text style={{ fontSize: 8, color: palette.muted, width: 65, paddingVertical: 4, paddingHorizontal: 4 }}>
                        {lot.exchange}
                      </Text>
                      <Text style={{ fontSize: 8, color: palette.ink, flex: 1, paddingVertical: 4, paddingHorizontal: 4, textAlign: 'right' }}>
                        {formatNumber(lot.amount)} / {formatNumber(lot.originalAmount)}
                      </Text>
                      <Text style={{ fontSize: 8, color: palette.muted, width: 90, paddingVertical: 4, paddingHorizontal: 4, textAlign: 'right' }}>
                        {formatUnitPriceKRW(lot.pricePerUnitKRW)}
                      </Text>
                      <Text style={{ fontSize: 8, color: palette.ink, fontWeight: 700, width: 90, paddingVertical: 4, paddingHorizontal: 4, textAlign: 'right' }}>
                        {formatKRW(lot.amount * lot.pricePerUnitKRW)}
                      </Text>
                      <Text style={{ fontSize: 8, color: palette.warningInk, fontWeight: 700, width: 40, paddingVertical: 4, paddingHorizontal: 4 }}>
                        {lot.isDeemedCost ? '⚖' : ''}
                      </Text>
                    </View>
                  ))}
                </View>
              );
            })}

            <Text style={{ fontSize: 8, color: palette.muted, marginTop: 6 }}>
              · 표시된 취득가액은 단가 × 잔량 기준. 매도 시점 시가는 별도 확인 필요.
              {' '}· ⚖ 표시는 {legacyBasis ? '2026-12-31' : TAX_CONSTANTS.DEEMED_COST_DATE} 의제취득가액이 적용된 매수 lot.
            </Text>

            <Text
              style={styles.footer}
              render={({ pageNumber, totalPages }) =>
                `사용자 거래내역 기반 자기 신고용 참고자료 · 거래소 원본 미검증 · 최종 신고는 홈택스 직접 · 필요시 자격자 검토   ·   페이지 ${pageNumber} / ${totalPages}`
              }
              fixed
            />
          </Page>
        );
      })()}

      {/* Transactions page (if any) */}
      {sortedTxs.length > 0 && (
        <Page size="A4" style={styles.page}>
          <Text style={styles.sectionTitle}>
            거래 명세 (최근 {sortedTxs.length}건
            {transactionCount > sortedTxs.length
              ? ` / 전체 ${transactionCount}건`
              : ''}
            )
          </Text>
          <Text style={{ fontSize: 8, color: palette.muted, marginBottom: 6, lineHeight: 1.4 }}>
            비-KRW 거래는 단가 하단에 적용 환율·출처·데이터 기준일 표시. ⚠ 표시는 정적 fallback 환율 적용.
          </Text>
          {transactionCount > sortedTxs.length && (
            <Text style={{ fontSize: 8, color: palette.muted, marginBottom: 6, lineHeight: 1.4 }}>
              본 표는 최근 {sortedTxs.length}건만 표시합니다. 전체 {transactionCount}건의 거래 내역은 리포트 화면에서 별도로 내려받는 거래명세 CSV 파일에서 확인할 수 있습니다.
            </Text>
          )}
          <View style={styles.table}>
            <View style={styles.tr}>
              <Text style={[styles.th, { flex: 1 }]}>일자</Text>
              <Text style={[styles.th, { flex: 0.8 }]}>거래소</Text>
              <Text style={[styles.th, { flex: 0.7 }]}>코인</Text>
              <Text style={[styles.th, { flex: 0.6 }]}>구분</Text>
              <Text style={[styles.th, styles.tdRight, { flex: 1 }]}>
                수량
              </Text>
              <Text style={[styles.th, styles.tdRight, { flex: 1.4 }]}>
                단가 / 환율
              </Text>
              <Text style={[styles.th, styles.tdRight, { flex: 1.2 }]}>
                총액 (KRW)
              </Text>
            </View>
            {sortedTxs.map((tx, i) => (
              <View
                key={tx.id}
                style={i === sortedTxs.length - 1 ? styles.trLast : styles.tr}
              >
                <Text style={[styles.td, { flex: 1, fontSize: 9 }]}>
                  {formatDate(tx.date)}
                </Text>
                <Text style={[styles.td, { flex: 0.8, fontSize: 9 }]}>
                  {tx.exchange}
                </Text>
                <Text style={[styles.td, { flex: 0.7, fontWeight: 700 }]}>
                  {tx.coin}
                </Text>
                <Text
                  style={[
                    styles.td,
                    { flex: 0.6 },
                    tx.type === 'BUY' ? styles.pnlPositive : styles.pnlNegative,
                  ]}
                >
                  {tx.type === 'BUY' ? '매수' : tx.type === 'SELL' ? '매도' : 'SWAP'}
                </Text>
                <Text style={[styles.td, styles.tdRight, { flex: 1, fontSize: 9 }]}>
                  {formatNumber(tx.amount)}
                </Text>
                <View
                  style={{
                    flex: 1.4,
                    paddingVertical: 7,
                    paddingHorizontal: 8,
                  }}
                >
                  <Text style={{ fontSize: 9, color: palette.ink, textAlign: 'right' }}>
                    {formatUnitPriceKRW(tx.pricePerUnitKRW)}
                  </Text>
                  {tx.rateMeta && tx.originalCurrency !== 'KRW' ? (
                    <Text
                      style={{
                        fontSize: 7,
                        color: tx.rateMeta.source === 'static' ? palette.warningInk : palette.muted,
                        textAlign: 'right',
                        marginTop: 1,
                      }}
                    >
                      {tx.rateMeta.source === 'static' ? '⚠ ' : ''}
                      1 {tx.originalCurrency} = ₩
                      {tx.rateMeta.rateKRW.toLocaleString('ko-KR', {
                        maximumFractionDigits: 2,
                      })}{' '}
                      ({tx.rateMeta.sourceDate})
                    </Text>
                  ) : tx.originalCurrency === 'KRW' ? (
                    <Text
                      style={{
                        fontSize: 7,
                        color: palette.muted,
                        textAlign: 'right',
                        marginTop: 1,
                      }}
                    >
                      원화 직접거래
                    </Text>
                  ) : null}
                </View>
                <Text style={[styles.td, styles.tdRight, { flex: 1.2, fontSize: 9 }]}>
                  {formatKRW(tx.totalKRW)}
                </Text>
              </View>
            ))}
          </View>
          <Text
            style={styles.footer}
            render={({ pageNumber, totalPages }) =>
              `사용자 거래내역 기반 자기 신고용 참고자료 · 거래소 원본 미검증 · 최종 신고는 홈택스 직접 · 필요시 자격자 검토   ·   페이지 ${pageNumber} / ${totalPages}`
            }
            fixed
          />
        </Page>
      )}
    </Document>
  );
}
