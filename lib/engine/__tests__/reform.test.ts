import { describe, expect, it } from 'vitest';
import { assessAnnualIncome, parseConfirmedLosses, readConfirmedLosses } from '../loss-carryforward';
import { calculateTax } from '../tax-calculator';
import { buildYearSummaries } from '../year-summaries';
import { VERIFY_SCENARIOS } from '../../legal-review/scenarios';
import { resultToWire } from '../wire';

const loss = (year: number, amountKRW: number) => ({ year, amountKRW });
const transactions = VERIFY_SCENARIOS.find(item => item.no === 5)!.input.transactions;

describe('의안 제2223414호 모의계산', () => {
  it.each(['totalAverage', 'fifo', 'avg'] as const)('keeps gains before 2029 outside %s tax', method => {
    for (const year of [2027, 2028]) {
      const past = transactions.slice(-2).map(tx => ({ ...tx, date: new Date(tx.date.toISOString().replace('2031', String(year))) }));
      expect(calculateTax({ transactions: past, year, method })).toMatchObject({
        taxAmountKRW: 0, netPnLKRW: 0, realizedGains: [],
      });
      expect(buildYearSummaries(past, { method })).toEqual([]);
    }
  });

  it('uses the oldest confirmed balance first, no more than positive income before the allowance', () => {
    const balances = [loss(2031, 3_000_000), loss(2029, 2_000_000), loss(2030, 1_000_000)];
    expect(assessAnnualIncome(2032, 2_600_000, balances)).toMatchObject({
      lossDeductionKRW: 2_600_000, taxableIncomeKRW: 0,
      lossApplications: [
        { year: 2029, usedKRW: 2_000_000, remainingKRW: 0, expiresAfter: 2032 },
        { year: 2030, usedKRW: 600_000, remainingKRW: 400_000 },
        { year: 2031, usedKRW: 0, remainingKRW: 3_000_000 },
      ],
    });
    expect(assessAnnualIncome(2032, -300, balances).lossDeductionKRW).toBe(0);
    expect(assessAnnualIncome(2032, 10_000_000, balances)).toMatchObject({
      taxableIncomeKRW: 1_500_000, incomeTaxKRW: 300_000, localTaxKRW: 30_000,
    });
  });

  it('requires eligible whole-won balances, rejects repeats and use after the third year', () => {
    for (const value of [null, {}, [loss(2028, 1)], [loss(2032, 1)], [loss(2031, 1), loss(2031, 2)],
      [loss(2030, -1)], [loss(2030, 1.5)], [loss(2030, 2 ** 53)]]) {
      expect(parseConfirmedLosses(value, 2032)).toBeNull();
    }
    expect(parseConfirmedLosses([loss(2028, 1)], 2029)).toBeNull();
    expect(parseConfirmedLosses([loss(2029, 1)], 2033)).toBeNull();
    expect(parseConfirmedLosses([loss(2032, 1)], 2035)).toEqual([loss(2032, 1)]);
    expect(parseConfirmedLosses([loss(2032, 1)], 2036)).toBeNull();
    const data = new FormData();
    data.set('confirmedLosses', JSON.stringify([loss(2029, 10)]));
    expect(readConfirmedLosses(data, 2030)).toEqual([loss(2029, 10)]);
    data.append('confirmedLosses', '[]');
    expect(readConfirmedLosses(data, 2030)).toBeNull();
  });

  it('does not infer filing from trades or reuse opening balances for another year', () => {
    const balances = [loss(2029, 1_521_500)];
    const input = { year: 2031, transactions, method: 'totalAverage' as const };
    const actual = { ...input, confirmedLosses: balances };
    expect(calculateTax(input).taxAmountKRW).toBe(987_140);
    expect(resultToWire(calculateTax(actual))).toMatchObject({
      taxAmountKRW: 652_410, confirmedLosses: balances, lossDeductionKRW: 1_521_500,
    });
    expect(buildYearSummaries(transactions, { openingLosses: { year: 2031, balances } })
      .map(row => row.taxKRW)).toEqual([0, 0, 652_410]);
  });
});
