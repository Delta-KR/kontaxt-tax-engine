import { describe, expect, it } from 'vitest';
import { calculateTax, type TaxMethod } from '../tax-calculator';
import type { ImputedExpenseEligibility } from '../imputed-expense';
import type { UnifiedTransaction } from '../types';

const eligibility: ImputedExpenseEligibility = {
  acquiredOn: '2029-01-01', reason: 'outside_vasp_without_records', confirmed: true,
};
const methods: TaxMethod[] = ['totalAverage', 'fifo', 'avg'];
function calculate(proceeds: number[], method: TaxMethod) {
  const transactions: UnifiedTransaction[] = proceeds.map((totalKRW, index) => ({
    id: `sale-${index}`, date: new Date(`2029-06-${String(index + 1).padStart(2, '0')}T00:00:00+09:00`),
    type: 'SELL', coin: 'BTC', amount: 1, pricePerUnitKRW: totalKRW, totalKRW,
    feeKRW: 17, exchange: 'Test', originalCurrency: 'KRW',
  }));
  return calculateTax({ transactions, year: 2029, method,
    imputedExpenseCoins: new Set(['BTC']), imputedExpenseEligibility: new Map([['BTC', eligibility]]) });
}

describe.each(methods)('50% imputed-expense precision (%s)', (method) => {
  it.each([
    { proceeds: 5_000_099, cost: 2_500_049.5, taxable: 49.5, income: 0, local: 0 },
    { proceeds: 5_000_100, cost: 2_500_050, taxable: 50, income: 10, local: 0 },
    { proceeds: 5_000_999, cost: 2_500_499.5, taxable: 499.5, income: 90, local: 0 },
    { proceeds: 5_001_000, cost: 2_500_500, taxable: 500, income: 100, local: 10 },
  ])('preserves half-won cost and income at proceeds $proceeds', ({ proceeds, cost, taxable, income, local }) => {
    const result = calculate([proceeds], method);
    const gain = result.realizedGains[0];
    expect(gain).toMatchObject({ proceedsKRW: proceeds, costBasisKRW: cost, pnlKRW: cost,
      sellFeeKRW: 0, buyFeeKRW: 0 });
    expect(gain.costBasisKRW + gain.pnlKRW).toBe(proceeds);
    expect(result.taxableIncomeKRW).toBe(taxable);
    expect(result.incomeTaxKRW).toBe(income);
    expect(result.localTaxKRW).toBe(local);
    expect(result.taxAmountKRW).toBe(income + local);
  });

  it.each([
    { proceeds: [2_500_049, 2_500_049], cost: 2_500_049, taxable: 49, income: 0, local: 0 },
    { proceeds: [1_666_699, 1_666_699, 1_666_701], cost: 2_500_049.5, taxable: 49.5, income: 0, local: 0 },
    { proceeds: [2_500_499, 2_500_499], cost: 2_500_499, taxable: 499, income: 90, local: 0 },
  ])('aggregates odd sales before payable-tax truncation: $proceeds', ({ proceeds, cost, taxable, income, local }) => {
    const result = calculate(proceeds, method);
    const combined = calculate([proceeds.reduce((sum, value) => sum + value, 0)], method);
    expect(result.realizedGains.reduce((sum, gain) => sum + gain.costBasisKRW, 0)).toBe(cost);
    expect(result.realizedGains.reduce((sum, gain) => sum + gain.pnlKRW, 0)).toBe(cost);
    for (const gain of result.realizedGains) {
      expect(gain.costBasisKRW + gain.pnlKRW).toBe(gain.proceedsKRW);
    }
    expect(result.summary[0].realizedPnLKRW).toBe(cost);
    expect(result.taxableIncomeKRW).toBe(taxable);
    expect(result.taxAmountKRW).toBe(combined.taxAmountKRW);
    expect(result.incomeTaxKRW).toBe(income);
    expect(result.localTaxKRW).toBe(local);
    expect(result.taxAmountKRW).toBe(income + local);
  });
});
