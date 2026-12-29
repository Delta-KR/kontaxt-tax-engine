import { isSupportedTaxYear } from '@kontaxt/shared';
// 다년 carryover 비교 — allUnified(전 연도 거래)에서 과세연도별 요약을 만든다.
//
// 왜 연도별 호출인가:
// - 총평균법(total-average.ts)은 이미 시행 후 거래를 연도별로 그룹화하고, 연말 잔량·평균단가를
//   다음 해 기초 보유로 이월한다. 다만 realizedGains·summary·세액은 input.year 한 해만 산출한다.
// - 따라서 같은 거래 집합으로 year 만 바꿔 calculateTax 를 N번 호출하면, 각 연도의 손익이
//   carryover(이전 연도 매수 lot 의 평균단가)를 그대로 반영한 채 나온다.
// - 결손금은 확인한 연초 잔액이 있는 해당 연도에만 적용한다.

import { calculateTax, type TaxMethod } from './tax-calculator';
import { kstYearOf } from './exchange-rate';
import { isPreDeemedDate } from './deemed-cost';
import type { UnifiedTransaction } from './types';
import type { ImputedExpenseEligibility } from './imputed-expense';

// 시행일(TAX_CONSTANTS.TAX_START_DATE) 이전은 비과세 영역이라 과세연도로 노출하지 않는다.

export interface YearSummary {
  year: number;
  netPnLKRW: number;
  taxableKRW: number;
  taxKRW: number;
  transactionCount: number;
}

export interface BuildYearSummariesOptions {
  deemedCostPrices?: Map<string, number>;
  method?: TaxMethod;
  openingLosses?: { year: number; balances: import('./loss-carryforward').ConfirmedLoss[] };
  imputedExpenseCoins?: Set<string>;
  imputedExpenseEligibility?: ReadonlyMap<string, ImputedExpenseEligibility>;
}

/**
 * 지원 범위에 속하는 거래 연도별로 요약을 만든다.
 * 각 연도마다 엔진(calculateTax)을 호출 — 코어 변경 없이 정확성 보존.
 */
export function buildYearSummaries(
  unified: UnifiedTransaction[],
  options: BuildYearSummariesOptions = {},
): YearSummary[] {
  // 과세연도 후보 = 시행 후 거래가 존재하는 연도(≥FIRST_TAX_YEAR). 시행 전 거래만 있는 코인은
  // 비과세라 연도로 잡지 않는다. 각 거래의 Date 는 wire 복원 시 이미 Date 객체.
  const taxYears = new Set<number>();
  for (const tx of unified) {
    if (isPreDeemedDate(tx.date)) continue;
    const y = kstYearOf(tx.date);
    if (isSupportedTaxYear(y)) taxYears.add(y);
  }

  const sortedYears = [...taxYears].sort((a, b) => a - b);

  return sortedYears.map((year) => {
    const result = calculateTax({
      transactions: unified,
      confirmedLosses: options.openingLosses?.year === year ? options.openingLosses.balances : undefined,
      year,
      deemedCostPrices: options.deemedCostPrices,
      method: options.method,
      imputedExpenseCoins: options.imputedExpenseCoins,
      imputedExpenseEligibility: options.imputedExpenseEligibility,
    });
    return {
      year,
      netPnLKRW: result.netPnLKRW,
      taxableKRW: result.taxableIncomeKRW,
      taxKRW: result.taxAmountKRW,
      transactionCount: result.summary.reduce(
        (sum, s) => sum + s.transactionCount,
        0,
      ),
    };
  });
}
