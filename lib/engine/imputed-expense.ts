import { FIRST_TAX_YEAR, TAX_CONSTANTS } from './constants';

/** User confirmation of Income Tax Act 37(6) and Enforcement Decree 88(4)(1).
 * Missing uploaded purchases do not disprove an acquisition outside a VASP. */
export interface ImputedExpenseEligibility {
  acquiredOn: string;
  reason: 'outside_vasp_without_records';
  confirmed: true;
}

export function isImputedExpenseEligibility(value: unknown): value is ImputedExpenseEligibility {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Record<string, unknown>;
  if (candidate.reason !== 'outside_vasp_without_records' || candidate.confirmed !== true ||
      typeof candidate.acquiredOn !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(candidate.acquiredOn) ||
      candidate.acquiredOn < TAX_CONSTANTS.TAX_START_DATE) return false;
  const date = new Date(`${candidate.acquiredOn}T00:00:00.000Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === candidate.acquiredOn;
}

export function eligibleImputedExpenseCoins(
  selected: ReadonlySet<string> | undefined,
  eligibility: ReadonlyMap<string, ImputedExpenseEligibility> | undefined,
  year: number,
  relevantCoins: ReadonlySet<string>,
): { coins: Set<string>; warnings: string[] } {
  const coins = new Set<string>();
  const rejected: string[] = [];
  for (const coin of selected ?? []) {
    if (!relevantCoins.has(coin)) continue;
    const confirmed = eligibility?.get(coin);
    if (isImputedExpenseEligibility(confirmed) && Number.isInteger(year) && year >= FIRST_TAX_YEAR &&
        Number(confirmed.acquiredOn.slice(0, 4)) <= year) {
      coins.add(coin);
    } else {
      rejected.push(coin);
    }
  }
  if (rejected.length === 0) return { coins, warnings: [] };
  const sorted = rejected.sort();
  const names = sorted.length <= 3 ? sorted.join(', ') : `${sorted.slice(0, 3).join(', ')} 외 ${sorted.length - 3}개`;
  return {
    coins,
    warnings: [`필요경비 의제 50% 미적용: ${names}. ${year}년까지의 취득일(${FIRST_TAX_YEAR}년 이후)과 사업자 외 취득·증빙 불가 사유를 다시 확인해 주세요.`],
  };
}
