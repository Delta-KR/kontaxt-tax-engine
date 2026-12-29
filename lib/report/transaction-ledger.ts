// 거래 명세 원장(CSV).
//
// PDF 리포트는 가독성을 위해 거래 명세를 최근 50건으로 캡한다(tax-report.tsx).
// 세무사 검토·세무조사 대응에는 전체 거래 원장이 필요하므로, 같은 입력
// transactions(UnifiedTransactionWire)에서 전체 원장 CSV를 생성한다.
//
// 세금 계산 결과가 아니라 "입력 거래 자체"라 서버 재계산이 필요 없다(위조할 세액 없음).
// 거래별 환율·시세 출처(RateMeta)를 함께 실어 audit trail을 남긴다.

import type { UnifiedTransactionWire } from '@kontaxt/shared';
import { toKSTDateStr } from '@/lib/engine/exchange-rate';
import { cryptoComCurrencyLabel, cryptoComSourceLabel } from '@/lib/engine/crypto-com-source';

export interface LedgerRow {
  date: string; // YYYY-MM-DD (KST)
  exchange: string;
  type: string; // 매수 | 매도 | 스왑
  coin: string;
  amount: number;
  pricePerUnitKRW: number;
  totalKRW: number;
  feeKRW: number;
  rateSource: string; // 환율·시세 출처 (원화 거래면 환산 없음)
  feeAllocationBasis?: string;
  providerInterpretation?: string;
}

const TYPE_LABEL: Record<string, string> = {
  BUY: '매수',
  SELL: '매도',
  SWAP: '스왑',
};

// 거래별 환율 출처 설명. rateMeta 부재는 '원화 거래'가 아니라 환산 데이터 없음을 뜻하므로
// originalCurrency 로 분기한다 — KRW 면 환산 없음, 그 외면 '환율 정보 없음(확인 필요)'으로
// 데이터 결함을 드러내 audit 가치를 높인다. rateMeta 가 있으면 출처·환율·기준일을 풀어쓴다.
export function rateSourceLabel(tx: UnifiedTransactionWire): string {
  if (!tx.rateMeta) {
    return tx.originalCurrency === 'KRW'
      ? '원화 거래 (환산 없음)'
      : '환율 정보 없음 (확인 필요)';
  }
  const { sourceName, rateKRW, sourceDate, source } = tx.rateMeta;
  // 정적 fallback 은 실환율이 아닌 분기별 추정치 — 비전문가도 즉시 알도록 경고 표기.
  const fallbackTag = source === 'static' ? ' · ⚠ 추정 환율(분기별 fallback)' : '';
  const rate = rateKRW.toLocaleString('ko-KR', { maximumFractionDigits: 4 });
  return `${sourceName} · 1 ${cryptoComCurrencyLabel(tx.originalCurrency, tx.source?.cryptoCom?.quoteCurrencyKind)}=${rate}원 (${sourceDate} 기준)${fallbackTag}`;
}

/** One text cell keeps exact decimal proof strings and their source IDs intact.
 * This describes saved allocation evidence; it does not attest client data. */
export function feeAllocationBasis(tx: UnifiedTransactionWire): string | undefined {
  const proof = tx.source?.orderFeeAllocation;
  if (!proof) return undefined;
  return `주문 수수료 배분; 기준=${proof.version}; 주문 ID=${tx.source?.orderId ?? '미제공'}; 주문 전체 수수료=${proof.totalFee} ${proof.currency}; 체결 수=${proof.fillCount}; 체결 대금 비중=${proof.weight}/${proof.weightTotal}; 그룹=${proof.groupDigest}; 근거=${proof.evidenceDigest}`;
}

// 전체 거래를 시간순(오름차순)으로 정렬한 원장. 세무사는 보통 시간순 검토를 한다.
export function buildTransactionLedger(
  transactions: UnifiedTransactionWire[],
): LedgerRow[] {
  return [...transactions]
    .sort((a, b) => a.date.localeCompare(b.date))
    .map((tx) => ({
      date: toKSTDateStr(new Date(tx.date)),
      exchange: tx.exchange,
      type: TYPE_LABEL[tx.type] ?? tx.type,
      coin: tx.coin,
      amount: tx.amount,
      pricePerUnitKRW: tx.pricePerUnitKRW,
      totalKRW: tx.totalKRW,
      feeKRW: tx.feeKRW,
      rateSource: rateSourceLabel(tx),
      ...(tx.source?.orderFeeAllocation && { feeAllocationBasis: feeAllocationBasis(tx) }),
      ...(tx.source?.cryptoCom && { providerInterpretation: cryptoComSourceLabel(tx.source) }),
    }));
}

const CSV_HEADERS = [
  '거래일(KST)',
  '거래소',
  '유형',
  '코인',
  '수량',
  '단가(KRW)',
  '거래금액(KRW)',
  '수수료(KRW)',
  '환율·시세 출처',
  '수수료 배분 기준',
];

// CSV 면책 고지 — PDF 푸터와 대칭. '#' 선행 메타 행이라 데이터 합산에 섞이지 않는다.
const LEDGER_DISCLAIMER =
  '# 본 파일은 사용자가 넣은 거래내역 기반 자기신고용 참고자료이며, 이 프로그램은 거래소 원본을 검증하지 않습니다. 최종 신고 시 거래소 원본 대조를 권장합니다.';

// RFC 4180 escaping — 쉼표·큰따옴표·줄바꿈 포함 값은 따옴표로 감싸고 내부 따옴표는 이중화.
function csvEscape(value: string): string {
  if (/[",\n\r]/.test(value)) {
    return `"${value.replace(/"/g, '""')}"`;
  }
  return value;
}

// CSV/스프레드시트 수식 주입 방지. exchange·rateMeta.sourceName 은 charset 제한이
// 없어(검증 스키마 참조) '=','+','-','@' 로 시작하면 엑셀이 수식으로 실행할 수 있다.
// 선행 공백·개행·탭·CR 을 트림한 뒤 첫 실문자가 위험문자면 가드 — 일부 임포터가
// 선행 화이트스페이스를 트림한 뒤 파싱해 ' =CMD' / '\n=CMD' 로 우회되는 것을 막는다.
// 위험 시 작은따옴표를 붙여 텍스트로 강제. 숫자 셀에는 적용하지 않는다(합계 가능 유지).
function guardFormula(s: string): string {
  return /^\s*[=+\-@]/.test(s) ? `'${s}` : s;
}

// 텍스트 셀: 수식 가드 + RFC 4180 escaping. 증빙 매니페스트(evidence-bundle)도 재사용.
export function textCell(s: string): string {
  return csvEscape(guardFormula(s));
}

// UTF-8 BOM — 한글 Windows 엑셀 호환. 증빙 패키지의 다른 CSV(매니페스트)도 공유.
export const CSV_BOM = '\uFEFF';

// 자산마다 소수점 단위가 다르므로 원장 수량을 8자리로 자르지 않는다.
// 이미 숫자로 정규화된 값을 추가 반올림 없이 고정 소수점으로 출력한다.
// 원본 문자열의 정밀도를 복원하는 처리는 아니다.
function amountCell(n: number): string {
  if (!Number.isFinite(n)) return '0';
  const text = String(n);
  const parts = /^(-?)(\d+)(?:\.(\d+))?e([+-]?\d+)$/.exec(text);
  if (!parts) return text;
  const [, sign, whole, fraction = '', exponent] = parts;
  const digits = whole + fraction, point = whole.length + Number(exponent);
  if (point <= 0) return `${sign}0.${'0'.repeat(-point)}${digits}`;
  if (point >= digits.length) return sign + digits + '0'.repeat(point - digits.length);
  return `${sign}${digits.slice(0, point)}.${digits.slice(point)}`;
}

// KRW 값은 정수 반올림(엔진이 이미 roundKRW). 콤마 없이 숫자 셀.
function krwCell(n: number): string {
  if (!Number.isFinite(n)) return '0';
  return String(Math.round(n));
}

export function ledgerToCsv(rows: LedgerRow[]): string {
  const lines: string[] = [];
  const hasInterpretation = rows.some(row => row.providerInterpretation);
  const headers = [...CSV_HEADERS, ...(hasInterpretation ? ['거래소 원문 해석'] : [])];
  lines.push(headers.map(textCell).join(','));
  for (const r of rows) {
    lines.push(
      [
        textCell(r.date),
        textCell(r.exchange),
        textCell(r.type),
        textCell(r.coin),
        // 숫자 셀: 수식 가드·escaping 없이 원시 숫자 (엑셀이 숫자로 인식·합계 가능).
        amountCell(r.amount),
        krwCell(r.pricePerUnitKRW),
        krwCell(r.totalKRW),
        krwCell(r.feeKRW),
        textCell(r.rateSource),
        textCell(r.feeAllocationBasis ?? ''),
        ...(hasInterpretation ? [textCell(r.providerInterpretation ?? '')] : []),
      ].join(','),
    );
  }
  // 면책 고지 행 — 마지막에 '#' 메타 1줄(나머지 셀 공란). 데이터 합산을 방해하지 않는다.
  lines.push(
    [
      textCell(LEDGER_DISCLAIMER),
      ...Array(headers.length - 1).fill(''),
    ].join(','),
  );
  if (rows.some(row => row.feeAllocationBasis)) lines.push([
    textCell('# 주문 전체 수수료는 각 체결에 반복 표시한 배분 근거입니다. 합산할 때는 수수료(KRW) 열을 사용하고, 주문 전체 수수료를 다시 더하지 않습니다.'),
    ...Array(headers.length - 1).fill(''),
  ].join(','));
  // UTF-8 BOM — 한글 Windows 엑셀 호환. CRLF 줄바꿈 — 엑셀 호환.
  return CSV_BOM + lines.join('\r\n') + '\r\n';
}
