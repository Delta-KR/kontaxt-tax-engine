/**
 * Upbit 거래내역 PDF 의 형식을 흉내내는 React PDF 컴포넌트.
 *
 * 실제 Upbit 의 PDF 는 사용자가 웹사이트에서 "거래내역" 페이지를 브라우저
 * 인쇄 다이얼로그로 PDF 저장한 것입니다 (Skia/PDF, Chrome). 이 저장소의 `upbit.parser.ts`
 * 가 인식하는 키워드 패턴 (`업비트`, `체결시간`, `주문시간`, `거래수량`, `거래단가`,
 * `거래금액`) 과 데이터 구조를 그대로 따라갑니다.
 *
 * ⚠️ 파서 정합이 최우선: 한 거래를 가로 표(셀)로 그리면 pdf-parse 추출 시 셀 내부 공백이
 * 보존되거나(`0.05 BTC`) 인접 셀이 엉켜(`…KRW2027.11.30`) `upbit.parser.ts` 의
 * `NUMBER_UNIT_GLOBAL`(공백 없는 `0.05BTC` 만 매칭) 을 통과 못 합니다. 그래서 한 거래를
 * **세로로 쌓인 블록**(체결일·체결시각·거래행·주문일·주문시각)으로 렌더해 실제 Upbit PDF 의
 * pdf-parse 추출 형식(`lib/parsers/__tests__/fixtures/upbit-sample.txt`)과 일치시킵니다.
 * 가로 컬럼 정렬은 일부 희생되지만, 만든 PDF 를 파서가 그대로 읽는 것이 더 중요합니다.
 *
 * 라운드트립 회귀 테스트: `lib/parsers/__tests__/parsers.test.ts`
 *   ("Upbit PDF 라운드트립 (UpbitStatement → PDF → 파싱)").
 *
 * 실제 계정 자료 없이 파서를 시험할 가상의 Upbit PDF 를 만들 때 사용합니다.
 */

import {
  Document,
  Page,
  Text,
  View,
  StyleSheet,
} from '@react-pdf/renderer';

const HEADER_FONT = 7;
const TABLE_FONT = 7;
const ROW_GAP = 4;

const styles = StyleSheet.create({
  page: {
    fontFamily: 'Pretendard',
    fontSize: TABLE_FONT,
    paddingHorizontal: 18,
    paddingVertical: 22,
    color: '#1F2937',
  },
  header: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    fontSize: HEADER_FONT,
    color: '#6B7280',
    marginBottom: 14,
  },
  columnHeader: {
    fontSize: TABLE_FONT,
    fontWeight: 'bold',
    color: '#111827',
    borderBottomWidth: 1,
    borderBottomColor: '#D1D5DB',
    paddingBottom: 4,
    marginBottom: 6,
  },
  // 한 거래 = 체결일·체결시각·거래행·주문일·주문시각이 세로로 쌓인 블록.
  // 세로 스택이라 pdf-parse 가 각 줄을 별도 라인으로 추출 → 파서의 DATE/TIME/ROW 패턴과 정합.
  txGroup: {
    paddingVertical: ROW_GAP,
    borderBottomWidth: 0.5,
    borderBottomColor: '#F3F4F6',
  },
  metaLine: {
    fontSize: TABLE_FONT,
    color: '#6B7280',
    lineHeight: 1.3,
  },
  dataLine: {
    fontSize: TABLE_FONT,
    color: '#1F2937',
    lineHeight: 1.4,
  },
  footer: {
    position: 'absolute',
    bottom: 16,
    left: 18,
    right: 18,
    flexDirection: 'row',
    justifyContent: 'space-between',
    fontSize: HEADER_FONT,
    color: '#6B7280',
  },
});

export type UpbitTxType = '매수' | '매도' | '입금' | '출금';

export interface UpbitTransactionRow {
  executedAt: Date; // 체결시간
  coin: string; // 코인 (BTC, ETH, USDT, DOGE, KRW)
  market: string | null; // 마켓 (KRW, "-" for 입출금)
  type: UpbitTxType;
  amount: number; // 거래수량
  amountUnit: string; // 단위 표기 (BTC, USDT, KRW)
  pricePerUnitKRW: number; // 거래단가
  totalKRW: number; // 거래금액
  feeKRW: number; // 수수료
  settlementKRW: number; // 정산금액
  orderedAt: Date | null; // 주문시간 (입출금은 null)
}

export interface UpbitStatementProps {
  rows: UpbitTransactionRow[];
  printedAt?: Date; // 헤더 좌측 인쇄 일시
  pageUrl?: string; // 푸터 좌측 URL — 기본 "/investments/history"
}

// 한국식 datetime 표시 — 헤더용 ("26. 5. 12. 오전 10:10")
function formatHeaderDateTime(d: Date): string {
  const kst = new Date(d.getTime() + 9 * 3600 * 1000);
  const yy = String(kst.getUTCFullYear()).slice(2);
  const m = kst.getUTCMonth() + 1;
  const day = kst.getUTCDate();
  const h = kst.getUTCHours();
  const min = String(kst.getUTCMinutes()).padStart(2, '0');
  const ampm = h < 12 ? '오전' : '오후';
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${yy}. ${m}. ${day}. ${ampm} ${h12}:${min}`;
}

// 표 데이터 — 날짜 (YYYY.MM.DD) — 파서의 DATE_LINE 과 정합
function formatDate(d: Date): string {
  const kst = new Date(d.getTime() + 9 * 3600 * 1000);
  const y = kst.getUTCFullYear();
  const m = String(kst.getUTCMonth() + 1).padStart(2, '0');
  const day = String(kst.getUTCDate()).padStart(2, '0');
  return `${y}.${m}.${day}`;
}

// 표 데이터 — 시간 (HH:MM) — 파서의 TIME_LINE 과 정합
function formatTime(d: Date): string {
  const kst = new Date(d.getTime() + 9 * 3600 * 1000);
  const h = String(kst.getUTCHours()).padStart(2, '0');
  const min = String(kst.getUTCMinutes()).padStart(2, '0');
  return `${h}:${min}`;
}

// 천 단위 콤마 + 소수점 보존
function formatNumber(n: number, maxFractionDigits = 8): string {
  return n.toLocaleString('ko-KR', {
    maximumFractionDigits: maxFractionDigits,
    minimumFractionDigits: 0,
  });
}

// 거래수량 — 코인 (BTC, ETH 등) 은 소수점 8자리, KRW 는 0자리 (단위 표기 제외 — 순수 숫자)
function formatAmountValue(amount: number, unit: string): string {
  return unit === 'KRW' ? formatNumber(amount, 0) : formatNumber(amount, 8);
}

// 거래단가 — 소수점 1자리까지 (sample 형식 "1,488.0") — 단위 표기 제외
function formatPriceValue(n: number): string {
  return n.toLocaleString('ko-KR', {
    minimumFractionDigits: 1,
    maximumFractionDigits: 1,
  });
}

/**
 * 한 거래의 데이터 행을 **공백 없는 단일 텍스트**로 조립.
 *
 * 실제 Upbit PDF 의 pdf-parse 추출 형식을 모사 — 단위가 숫자에 바로 붙고 셀 사이 공백이 없다:
 *   {coin}{market}{종류}{수량}{단위}{단가}KRW{거래금액}KRW{수수료}KRW{정산}KRW
 * 예) "BTCKRW매도0.05BTC178,000,000.0KRW8,900,000KRW4,450KRW8,895,550KRW"
 *
 * `upbit.parser.ts` 의 ROW_REGEX(`{coin}{market}{종류}{rest}`) + NUMBER_UNIT_GLOBAL
 * (`/(\d[\d,.]*)([A-Z]+)/g`, 공백 없는 숫자-단위 쌍) 와 정합. 입금/출금은 파서가 스킵하므로
 * 수수료는 "0" 으로 둔다 (실제 Upbit 입출금 행과 동일).
 */
function buildDataLine(row: UpbitTransactionRow): string {
  const market = row.market ?? '-';
  const isTrade = row.type === '매수' || row.type === '매도';
  const amount = formatAmountValue(row.amount, row.amountUnit);
  const price = formatPriceValue(row.pricePerUnitKRW);
  const total = formatNumber(row.totalKRW, 2);
  const fee = isTrade ? formatNumber(row.feeKRW, 2) : '0';
  const settlement = formatNumber(row.settlementKRW, 2);
  return `${row.coin}${market}${row.type}${amount}${row.amountUnit}${price}KRW${total}KRW${fee}KRW${settlement}KRW`;
}

// ─────────────────────────────────────────────────────────────
// 메인 컴포넌트
// ─────────────────────────────────────────────────────────────

export function UpbitStatement({
  rows,
  printedAt,
  pageUrl,
}: UpbitStatementProps) {
  const printedDt =
    printedAt ??
    new Date(
      (rows[rows.length - 1]?.executedAt ?? new Date()).getTime() +
        7 * 24 * 3600 * 1000,
    );
  const url = pageUrl ?? 'https://www.upbit.com/investments/history';

  // 최근 거래가 위로 (실제 Upbit 정렬 — desc by executedAt)
  const sortedRows = [...rows].sort(
    (a, b) => b.executedAt.getTime() - a.executedAt.getTime(),
  );

  return (
    <Document
      title="업비트 | 가장 신뢰받는 디지털 자산 거래소"
      creator="Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.0.0 Safari/537.36"
      producer="Sample (Upbit-style)"
    >
      <Page size="A4" orientation="landscape" style={styles.page}>
        {/* Header (브라우저 인쇄 자동 삽입) */}
        <View style={styles.header}>
          <Text>{formatHeaderDateTime(printedDt)}</Text>
          <Text>업비트 | 가장 신뢰받는 디지털 자산 거래소</Text>
        </View>

        {/* 컬럼 헤더 (한 줄로 추출 — 파서는 데이터 행이 아니므로 무시, 시그니처 키워드 제공) */}
        <Text style={styles.columnHeader}>
          체결시간코인마켓종류거래수량거래단가거래금액수수료정산금액주문시간
        </Text>

        {/* 거래 블록 — 한 거래당 세로로 쌓인 5줄(입출금은 3줄) */}
        {sortedRows.map((row, idx) => (
          <View key={idx} style={styles.txGroup}>
            <Text style={styles.metaLine}>{formatDate(row.executedAt)}</Text>
            <Text style={styles.metaLine}>{formatTime(row.executedAt)}</Text>
            <Text style={styles.dataLine}>{buildDataLine(row)}</Text>
            {row.orderedAt ? (
              <>
                <Text style={styles.metaLine}>
                  {formatDate(row.orderedAt)}
                </Text>
                <Text style={styles.metaLine}>
                  {formatTime(row.orderedAt)}
                </Text>
              </>
            ) : null}
          </View>
        ))}

        {/* Footer (브라우저 인쇄 자동 삽입) */}
        <View style={styles.footer} fixed>
          <Text>{url}</Text>
          <Text
            render={({ pageNumber, totalPages }) =>
              `${pageNumber}/${totalPages}`
            }
          />
        </View>
      </Page>
    </Document>
  );
}
