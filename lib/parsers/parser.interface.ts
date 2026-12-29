import type { ParsedTransaction } from '@/lib/engine/types';
import type { ExchangeId } from '@/lib/exchanges/manifest';
import { MAX_TRANSACTION_ENTRIES } from '@/lib/validation/transaction-limits';

// Read one extra CSV record to distinguish an exact-limit file from truncation.
export const CSV_PREVIEW_ROWS = MAX_TRANSACTION_ENTRIES + 1;

export function assertTransactionLimit(count: number): void {
  if (count > MAX_TRANSACTION_ENTRIES) {
    throw new ParseError('거래는 누적 1만 건까지 계산할 수 있어요. 파일과 기존 거래의 건수를 확인해 주세요.', undefined, 'ledger_limit');
  }
}

export interface ExchangeParser {
  readonly id: string;
  /** 정규 거래소 키 (ExchangeId). 파서 .id('binance-spot')와 별개 — manifest 불변식·
   *  라벨·parseFileAs 강제 라우팅이 이 필드를 쓴다. */
  readonly exchangeId: ExchangeId;
  readonly name: string;
  readonly extensions: readonly string[];
  canParse(filename: string, sample: string): boolean;
  parse(file: File): Promise<ParsedTransaction[]>;
}

/** UnsupportedFileError 의 세부 사유 — UI 폴백 분기를 가른다.
 *  - 'unidentified': 어느 파서도 못 알아봄 → 사용자 수동 거래소 지정(picker) 폴백 가능.
 *  - 'wrong_export': 알려진 거래소지만 잘못된 export(선물·주문내역) → 수동 지정 무의미, 고정 안내. */
export type UnsupportedKind = 'unidentified' | 'wrong_export';

export class UnsupportedFileError extends Error {
  readonly kind: UnsupportedKind;
  constructor(message: string, kind: UnsupportedKind = 'unidentified') {
    super(message);
    this.name = 'UnsupportedFileError';
    this.kind = kind;
  }
}

/**
 * 파일을 읽지 못한 것이 아니라 장부 조건에 걸린 ParseError 를 나누는 기계 판독 코드. 응답 errorCode 로 나가며
 * (lib/calc/run-calculate.ts mapCalculateError), 없으면 'parse_failed'(파일을 읽지 못함)다.
 *   · ledger_limit: 거래 수·정리 내역이 장부 처리 한도를 넘음
 *   · order_fee_mismatch: 주문 수수료를 배분한 체결 내역이 서로 맞지 않음 (API 체결 누락·원본 변경)
 */
export type ParseErrorCode = 'ledger_limit' | 'order_fee_mismatch';

export class ParseError extends Error {
  constructor(
    message: string,
    public readonly cause?: unknown,
    public readonly code?: ParseErrorCode,
  ) {
    super(message);
    this.name = 'ParseError';
  }
}

/** 수치 셀(수량·금액·단가·수수료) 최대 길이. 실제 거래소 export의 어떤 수치 셀도
 *  이 길이를 넘지 않는다. 초과 = 조작된 입력 → 파서 정규식이 super-linear 백트래킹
 *  (ReDoS)으로 이벤트 루프를 장시간 점유하는 것을 매칭 전에 원천 차단한다.
 *  파일 크기 상한(lib/validation/calculate.ts, 10MB)만으로는 부족하다: 단일 셀이
 *  수백만 자에 이를 수 있어 O(n²) 백트래킹이 서버리스 인스턴스를 분 단위로 마비시킨다. */
export const MAX_CELL_CHARS = 64;

export function assertCellLength(value: string): void {
  if (value.length > MAX_CELL_CHARS) {
    // 값 자체는 에러 메시지·로그에 싣지 않는다(초대형 문자열 방지).
    throw new ParseError(
      '수치 값이 너무 길어요. 거래소에서 받은 원본 CSV인지 확인해주세요.',
    );
  }
}

/** 파서 출력의 수치 무결성 가드 — 음수·NaN·Infinity 가 세금 계산식으로 유입되는 것 차단.
 *  거래수량은 양수, 단가·금액·수수료는 음수 불가 + 모두 유한값이어야 한다.
 *  각 파서가 ParsedTransaction push 직전에 호출한다. */
export function assertValidTradeNumbers(
  fields: { amount: number; pricePerUnit: number; total: number; fee: number },
  exchange: string,
): void {
  const checks: { label: string; value: number; ok: boolean }[] = [
    { label: '거래수량', value: fields.amount, ok: fields.amount > 0 },
    { label: '단가', value: fields.pricePerUnit, ok: fields.pricePerUnit >= 0 },
    { label: '거래금액', value: fields.total, ok: fields.total >= 0 },
    { label: '수수료', value: fields.fee, ok: fields.fee >= 0 },
  ];
  for (const { label, value, ok } of checks) {
    if (!Number.isFinite(value)) {
      throw new ParseError(
        `${exchange} 거래의 ${label} 값이 올바르지 않아요 (값: ${value}). 원본 거래내역 파일이 손상되지 않았는지 확인해주세요.`,
      );
    }
    if (!ok) {
      throw new ParseError(
        `${exchange} 거래에 올바르지 않은 ${label}(${value})가 있어요. 원본 거래내역 파일인지 확인해주세요.`,
      );
    }
  }
}
