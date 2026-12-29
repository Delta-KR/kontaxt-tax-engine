import { describe, expect, it } from 'vitest';
import { calculateTax, type TaxMethod } from '../tax-calculator';
import { resultToWire } from '../wire';
import type { UnifiedTransaction } from '../types';

const methods: TaxMethod[] = ['totalAverage', 'fifo', 'avg'];
const sale = (totalKRW: number, index = 0): UnifiedTransaction => ({
  id: `sale-${index}`, date: new Date('2029-06-01T00:00:00+09:00'),
  type: 'SELL', coin: 'BTC', amount: 1, pricePerUnitKRW: totalKRW, totalKRW,
  feeKRW: 0, exchange: 'Test', originalCurrency: 'KRW',
});

describe.each(methods)('imputed-expense output totals (%s)', (method) => {
  it.each([[5_000_099], [1_666_699, 1_666_699, 1_666_701]])('preserves detail/summary/wire equality for proceeds %j', (...proceeds) => {
    const result = calculateTax({ transactions: proceeds.map(sale), year: 2029, method,
      imputedExpenseCoins: new Set(['BTC']), imputedExpenseEligibility: new Map([['BTC', {
        acquiredOn: '2029-01-01', reason: 'outside_vasp_without_records', confirmed: true,
      }]]) });
    const detailedIncome = result.realizedGains.reduce((sum, gain) => sum + gain.pnlKRW, 0);
    expect(detailedIncome).toBe(2_500_049.5);
    expect(result).toMatchObject({ totalGainKRW: detailedIncome, totalLossKRW: 0, netPnLKRW: detailedIncome,
      taxableIncomeKRW: 49.5, incomeTaxKRW: 0, localTaxKRW: 0, taxAmountKRW: 0 });
    expect(result.summary[0].realizedPnLKRW).toBe(detailedIncome);
    expect(result.summaryByExchange[0].realizedPnLKRW).toBe(detailedIncome);
    expect(resultToWire(result)).toMatchObject({ totalGainKRW: detailedIncome, netPnLKRW: detailedIncome });
  });
});

it('preserves fractional average prices and their full remaining acquisition values', () => {
  const result = calculateTax({ year: 2029, transactions: [
    { ...sale(4_000_000), id: 'shib-buy', type: 'BUY', coin: 'SHIB', date: new Date('2028-06-01T00:00:00+09:00'), amount: 200_000_000, pricePerUnitKRW: 0.02 },
    { ...sale(10_000_000), coin: 'SHIB', amount: 100_000_000, pricePerUnitKRW: 0.1 },
    { ...sale(3), id: 'micro-buy', type: 'BUY', coin: 'MICRO', amount: 100_000_000, pricePerUnitKRW: 0.00000003 },
  ], deemedCostPrices: new Map([['SHIB', 0.04]]) });
  expect(result.holdingsAfter.SHIB[0]).toMatchObject({ amount: 100_000_000, pricePerUnitKRW: 0.04, totalCostKRW: 4_000_000 });
  expect(result.holdingsAfter.MICRO[0]).toMatchObject({ amount: 100_000_000, pricePerUnitKRW: 0.00000003, totalCostKRW: 3 });
  expect(result).toMatchObject({ totalGainKRW: 6_000_000, netPnLKRW: 6_000_000, taxAmountKRW: 770_000 });
});
