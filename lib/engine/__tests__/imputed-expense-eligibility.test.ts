import { describe, expect, it } from 'vitest';
import { calculateTax, type TaxMethod } from '../tax-calculator';
import { buildYearSummaries } from '../year-summaries';
import { isImputedExpenseEligibility, type ImputedExpenseEligibility } from '../imputed-expense';
import type { UnifiedTransaction } from '../types';

const confirmed: ImputedExpenseEligibility = {
  acquiredOn: '2029-01-01', reason: 'outside_vasp_without_records', confirmed: true,
};
function tx(overrides: Partial<UnifiedTransaction> = {}): UnifiedTransaction {
  return {
    id: 'tx', coin: 'BTC', type: 'SELL', date: new Date('2029-06-01T00:00:00+09:00'),
    amount: 1, pricePerUnitKRW: 120_000_000, totalKRW: 120_000_000,
    feeKRW: 0, exchange: 'Test', originalCurrency: 'KRW', ...overrides,
  };
}
const oldHolding = [
  tx({ type: 'BUY', date: new Date('2028-12-01T00:00:00+09:00'), pricePerUnitKRW: 80_000_000, totalKRW: 80_000_000 }),
  tx(),
];
const methods: TaxMethod[] = ['totalAverage', 'fifo', 'avg'];

describe('statutory imputed-expense confirmation', () => {
  it.each(['2029-01-01', '2029-12-31', '2032-02-29'])('accepts a real qualifying acquisition date %s', acquiredOn => {
    expect(isImputedExpenseEligibility({ ...confirmed, acquiredOn })).toBe(true);
  });

  it.each(['2028-12-31', '2029-02-29', '2029-04-31', '2029-13-01', '2029-00-01', '2029-01-00', '2029-1-1', '2029-01-01T00:00:00Z', '2029-01-01 ', '20270101'])('rejects an ineligible or noncanonical date %s', acquiredOn => {
    expect(isImputedExpenseEligibility({ ...confirmed, acquiredOn })).toBe(false);
  });

  it.each([null, undefined, {}, { ...confirmed, confirmed: false }, { ...confirmed, confirmed: 'true' }, { ...confirmed, reason: 'missing_csv' }])('rejects incomplete or unsupported eligibility %j', value => {
    expect(isImputedExpenseEligibility(value)).toBe(false);
  });

  it.each(methods)('keeps pre-2029 holdings on deemed cost when a legacy selection has no confirmation (%s)', method => {
    const result = calculateTax({ transactions: oldHolding, year: 2029, method,
      deemedCostPrices: new Map([['BTC', 100_000_000]]), imputedExpenseCoins: new Set(['BTC']) });
    expect(result.realizedGains[0].costBasisKRW).toBe(100_000_000);
    expect(result.taxAmountKRW).toBe(3_850_000);
    expect(result.warnings.some(w => w.startsWith('필요경비 의제 50% 미적용: BTC'))).toBe(true);
    expect(result.notices).toBeUndefined();
  });

  it.each(['2028-12-31', '2029-02-29', '2030-01-01'])('falls back when the confirmation date %s is invalid or outside the selected year', acquiredOn => {
    const result = calculateTax({ transactions: oldHolding, year: 2029,
      deemedCostPrices: new Map([['BTC', 100_000_000]]), imputedExpenseCoins: new Set(['BTC']),
      imputedExpenseEligibility: new Map([['BTC', { ...confirmed, acquiredOn }]]) });
    expect(result.taxAmountKRW).toBe(3_850_000);
    expect(result.warnings.some(w => w.includes('다시 확인'))).toBe(true);
  });

  it.each(methods)('accepts a confirmed outside-VASP acquisition even if the purchase is absent from uploaded data (%s)', method => {
    const result = calculateTax({ transactions: [tx()], year: 2029, method,
      imputedExpenseCoins: new Set(['BTC']), imputedExpenseEligibility: new Map([['BTC', confirmed]]) });
    expect(result.realizedGains[0].costBasisKRW).toBe(60_000_000);
    expect(result.taxAmountKRW).toBe(12_650_000);
    expect(result.notices).toMatchObject([{ code: 'imputed_expense', coins: ['BTC'] }]);
    expect(result.warnings).toEqual([]);
    expect(result.warnings.some(w => w.includes('매수 기록'))).toBe(false);
  });

  it('applies to the whole species when a post-launch qualifying acquisition is confirmed', () => {
    const result = calculateTax({ transactions: oldHolding, year: 2029,
      deemedCostPrices: new Map([['BTC', 100_000_000]]), imputedExpenseCoins: new Set(['BTC']),
      imputedExpenseEligibility: new Map([['BTC', confirmed]]) });
    expect(result.taxAmountKRW).toBe(12_650_000);
  });

  it('does not activate an unselected coin just because its confirmation exists', () => {
    const result = calculateTax({ transactions: oldHolding, year: 2029,
      deemedCostPrices: new Map([['BTC', 100_000_000]]), imputedExpenseEligibility: new Map([['BTC', confirmed]]) });
    expect(result.taxAmountKRW).toBe(3_850_000);
  });

  it('forwards confirmation to year summaries and evaluates its acquisition year separately', () => {
    const summaries = buildYearSummaries([
      ...oldHolding, tx({ date: new Date('2030-06-01T00:00:00+09:00') }),
    ], { deemedCostPrices: new Map([['BTC', 100_000_000]]), imputedExpenseCoins: new Set(['BTC']),
      imputedExpenseEligibility: new Map([['BTC', { ...confirmed, acquiredOn: '2030-01-01' }]]) });
    expect(summaries.map(s => [s.year, s.taxKRW])).toEqual([[2029, 3_850_000], [2030, 12_650_000]]);
  });

  it.each(methods)('does not warn about legacy selections absent from the ledger through the calculation year (%s)', method => {
    const result = calculateTax({ transactions: [
      ...oldHolding, tx({ coin: 'ETH', date: new Date('2030-01-01T00:00:00+09:00') }),
    ], year: 2029, method, deemedCostPrices: new Map([['BTC', 100_000_000]]),
      imputedExpenseCoins: new Set(['ETH', 'USDT']) });
    expect(result.taxAmountKRW).toBe(3_850_000);
    expect(result.warnings.some(w => w.includes('필요경비 의제'))).toBe(false);
  });

  it('permits the last day of the calculation year but rejects the first day of the following year', () => {
    const run = (acquiredOn: string) => calculateTax({ transactions: oldHolding, year: 2029,
      deemedCostPrices: new Map([['BTC', 100_000_000]]), imputedExpenseCoins: new Set(['BTC']),
      imputedExpenseEligibility: new Map([['BTC', { ...confirmed, acquiredOn }]]) });
    expect(run('2029-12-31').taxAmountKRW).toBe(12_650_000);
    expect(run('2030-01-01').taxAmountKRW).toBe(3_850_000);
  });
});
