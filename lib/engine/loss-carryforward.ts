import { FIRST_TAX_YEAR, TAX_CONSTANTS, truncatePayableTaxKRW } from './constants';

import { parseConfirmedLosses, LOSS_YEARS, type ConfirmedLoss } from '@kontaxt/shared';
export { parseConfirmedLosses, LOSS_YEARS, type ConfirmedLoss };

export function readConfirmedLosses(data: FormData, year: number): ConfirmedLoss[] | null {
  const values = data.getAll('confirmedLosses');
  if (values.length === 0) return [];
  const value = values[0];
  if (values.length !== 1 || typeof value !== 'string' || value.length > 512) return null;
  try {
    return parseConfirmedLosses(JSON.parse(value), year);
  } catch {
    return null;
  }
}

export function assessAnnualIncome(year: number, net: number, balances?: ConfirmedLoss[]) {
  const confirmedLosses = parseConfirmedLosses(balances, year);
  if (!confirmedLosses) throw new RangeError('Invalid opening loss balances');
  let income = year >= FIRST_TAX_YEAR ? Math.max(0, net) : 0;
  const lossApplications = confirmedLosses.map(({ year: origin, amountKRW }) => {
    const usedKRW = Math.min(amountKRW, income);
    income -= usedKRW;
    return { year: origin, usedKRW, remainingKRW: amountKRW - usedKRW, expiresAfter: origin + LOSS_YEARS };
  });
  const lossDeductionKRW = lossApplications.reduce((sum, row) => sum + row.usedKRW, 0);
  const taxableIncomeKRW = Math.max(0, income - TAX_CONSTANTS.DEDUCTION_KRW);
  const incomeTaxKRW = truncatePayableTaxKRW(taxableIncomeKRW * TAX_CONSTANTS.INCOME_TAX_RATE);
  const localTaxKRW = truncatePayableTaxKRW(taxableIncomeKRW * TAX_CONSTANTS.LOCAL_TAX_RATE);
  return {
    ...(confirmedLosses.length ? { confirmedLosses, lossApplications, lossDeductionKRW } : {}),
    deductionKRW: TAX_CONSTANTS.DEDUCTION_KRW,
    taxableIncomeKRW, incomeTaxKRW, localTaxKRW, taxAmountKRW: incomeTaxKRW + localTaxKRW,
  };
}
