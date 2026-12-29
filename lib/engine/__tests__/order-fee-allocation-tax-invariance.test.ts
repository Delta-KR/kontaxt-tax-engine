import { describe, expect, it } from 'vitest';
import { applyOrderFeeAllocation } from '../order-fee-allocation';
import { normalize } from '../normalizer';
import { StaticExchangeRateProvider, kstYearOf } from '../exchange-rate';
import { calculateTax, type TaxCalculatorInput } from '../tax-calculator';
import type { ParsedTransaction, TaxResult, UnifiedTransaction } from '../types';

// The per-fill split of a Korean order fee is our disclosed policy, not a
// provider value. Under the resident total-average method it must not change
// what is filed, as long as every fill of the order falls in one tax year.
const rates = new StaticExchangeRateProvider([]);
const account = 'credential:' + 'b'.repeat(64);
type Order = { id: string; type: 'BUY' | 'SELL'; coin: string; start: number; fills: { amount: number; total: number }[]; fee: string };

function prng(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function orderRows(order: Order): ParsedTransaction[] {
  const rows = order.fills.map((fill, index): ParsedTransaction => ({
    id: `${order.id}-${index}`, date: new Date(order.start + index * 1_000), type: order.type, coin: order.coin,
    amount: fill.amount, pricePerUnit: fill.total / fill.amount, total: fill.total, fee: 0,
    exchange: 'Bithumb', quoteCurrency: 'KRW', feeCurrency: 'KRW',
    source: { kind: 'api', accountId: account, market: `${order.coin}/KRW`, tradeId: `${order.id}-${index}`, orderId: order.id },
  }));
  return applyOrderFeeAllocation(rows, { totalFee: order.fee, currency: 'KRW', evidenceDigest: 'c'.repeat(64), weights: rows.map(row => String(row.total)) });
}
function scenario(seed: number, years: number[]): Order[] {
  const random = prng(seed), coins = ['BTC', 'ETH', 'XRP'], held = new Map<string, number>(), orders: Order[] = [];
  for (const year of years) {
    const count = 4 + Math.floor(random() * 10);
    for (let index = 0; index < count; index++) {
      const coin = coins[Math.floor(random() * coins.length)];
      const type = (held.get(coin) ?? 0) > 0 && random() < 0.5 ? 'SELL' : 'BUY';
      const fills = Array.from({ length: 1 + Math.floor(random() * 6) }, () => ({
        amount: Number((0.0001 + random() * 2).toFixed(6)), total: 1_000 + Math.floor(random() * 5_000_000),
      }));
      const gross = fills.reduce((sum, fill) => sum + fill.total, 0);
      const fee = random() < 0.1 ? '0' : (Math.round(gross * 4 * (0.5 + random())) / 10_000).toFixed(4);
      const amount = fills.reduce((sum, fill) => sum + fill.amount, 0);
      held.set(coin, (held.get(coin) ?? 0) + (type === 'BUY' ? amount : -amount));
      orders.push({ id: `${year}-${index}`, type, coin, fee, fills, start: Date.UTC(year, 0, 2, 3) + index * 20 * 86_400_000 });
    }
  }
  return orders;
}
/** Move each order's whole-KRW fee between its own fills. The order total is untouched. */
function redistribute(rows: UnifiedTransaction[], split: (total: number, count: number) => number[]): UnifiedTransaction[] {
  const groups = new Map<string, UnifiedTransaction[]>();
  for (const row of rows) groups.set(row.source!.orderId!, [...(groups.get(row.source!.orderId!) ?? []), row]);
  const next = new Map<UnifiedTransaction, number>();
  for (const group of groups.values()) {
    const fees = split(group.reduce((sum, row) => sum + row.feeKRW, 0), group.length);
    group.forEach((row, index) => next.set(row, fees[index]));
  }
  return rows.map(row => ({ ...row, feeKRW: next.get(row)! }));
}
const allOnFirst = (total: number, count: number) => Array.from({ length: count }, (_, index) => (index === 0 ? total : 0));
const allOnLast = (total: number, count: number) => Array.from({ length: count }, (_, index) => (index === count - 1 ? total : 0));
function randomSplit(seed: number) {
  const random = prng(seed);
  return (total: number, count: number) => {
    const fees = Array.from({ length: count }, () => 0);
    for (let won = 0; won < total; won++) fees[Math.floor(random() * count)]++;
    return fees;
  };
}
function filed(result: TaxResult) {
  return {
    netPnLKRW: result.netPnLKRW, taxableIncomeKRW: result.taxableIncomeKRW, taxAmountKRW: result.taxAmountKRW,
    incomeTaxKRW: result.incomeTaxKRW, localTaxKRW: result.localTaxKRW,
    holdings: Object.entries(result.holdingsAfter).map(([coin, [lot]]) => [coin, lot.amount, lot.totalCostKRW]),
  };
}
const tax = (transactions: UnifiedTransaction[], year: number, method?: TaxCalculatorInput['method']) =>
  calculateTax({ transactions, year, ...(method && { method }) });

describe('order fee allocation under the total-average method', () => {
  it('files the same tax for 300 random Bithumb KRW ledgers however each order fee is split', async () => {
    let gainLossSplits = 0;
    for (let seed = 1; seed <= 300; seed++) {
      const years = seed % 3 === 0 ? [2029, 2030] : [2029];
      const allocated = await normalize(scenario(seed, years).flatMap(orderRows), rates);
      for (const variant of [allOnFirst, allOnLast, randomSplit(seed)]) {
        const moved = redistribute(allocated, variant);
        for (const year of years) {
          const base = tax(allocated, year), other = tax(moved, year);
          expect(filed(other), `seed ${seed} year ${year}`).toEqual(filed(base));
          if (other.totalGainKRW !== base.totalGainKRW) gainLossSplits++;
        }
      }
    }
    // Gross gain and loss totals may move between each other; their sum may not.
    expect(gainLossSplits).toBeGreaterThan(0);
  });

  it('can move tax between years when one order straddles a KST year end', async () => {
    const order: Order = { id: 'cross', type: 'SELL', coin: 'BTC', fee: '2000', start: Date.UTC(2029, 11, 31, 14, 59, 59),
      fills: [{ amount: 0.5, total: 2_500_000 }, { amount: 0.5, total: 2_500_000 }] };
    const buy: Order = { id: 'buy', type: 'BUY', coin: 'BTC', fee: '0', start: Date.UTC(2029, 0, 5), fills: [{ amount: 1, total: 4_000_000 }] };
    const allocated = await normalize([...orderRows(buy), ...orderRows(order)], rates);
    expect(allocated.filter(row => row.source?.orderId === 'cross').map(row => kstYearOf(row.date))).toEqual([2029, 2030]);
    const moved = redistribute(allocated, allOnLast);
    expect(tax(moved, 2029).netPnLKRW).not.toBe(tax(allocated, 2029).netPnLKRW);
    expect(tax(moved, 2029).netPnLKRW + tax(moved, 2030).netPnLKRW)
      .toBe(tax(allocated, 2029).netPnLKRW + tax(allocated, 2030).netPnLKRW);
  });
});
