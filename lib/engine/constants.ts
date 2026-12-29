import { TAX_START_DATE } from '@kontaxt/shared';
export { FIRST_TAX_YEAR } from '@kontaxt/shared';

// 소득세법 제64조의3 제2항 — 분리과세 가상자산 기타소득의 세율 20%, 기본공제 250만원.
// 개인지방소득세(지방세법 제93조제18항): 가상자산소득은 과세표준(기타소득금액 − 250만)에 1천분의 20
// (= 2%)을 직접 적용한다 — 소득세 산출세액 × 10% 부가세 방식이 아니라 과세표준 직접세율
// 제93조제18항의 별도 세율로 계산하며 국세와 각각 신고·납부.
// 납부세액은 국고금 관리법 제47조제1항·지방세기본법 제59조에 따라 세목별 10원 미만 절사.
// UI/리포트에서는 22% 단일 표기 대신 소득세 20% + 지방세 2%로 분리 노출.
// 공포 확인 전까지 아래 날짜는 의결안 모의계산에만 적용한다.
export const TAX_CONSTANTS = {
  DEDUCTION_KRW: 2_500_000,
  INCOME_TAX_RATE: 0.20,
  LOCAL_TAX_RATE: 0.02, // 지방세법 제93조 — 과세표준 × 2% (1천분의 20) 직접 적용
  TOTAL_TAX_RATE: 0.22,
  DEEMED_COST_DATE: '2028-12-31',
  TAX_START_DATE,
} as const;

// 국회 의결안 제2223414호 모의계산 전용. 공포본·후속 시행령 확인 후 재검토한다.
export const TAX_START_KST_MS = new Date(`${TAX_CONSTANTS.TAX_START_DATE}T00:00:00+09:00`).getTime();

export const COIN_PRECISION = 8;
const COIN_FACTOR = 10 ** COIN_PRECISION;

export function roundCoin(x: number): number {
  return Math.round(x * COIN_FACTOR) / COIN_FACTOR;
}

export function roundKRW(x: number): number {
  return Math.round(x);
}

// Apply only to the final amount payable, not prices, cost bases or gains.
// Truncate the unrounded assessment so 9.9 won never rounds up to 10 won.
export function truncatePayableTaxKRW(assessedTax: number): number {
  return Math.floor(Math.max(0, assessedTax) / 10) * 10;
}
