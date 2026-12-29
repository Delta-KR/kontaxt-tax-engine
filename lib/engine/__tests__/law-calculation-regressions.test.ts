import { describe, expect, it } from 'vitest';
import { normalize } from '../normalizer';
import { calculateTax, type TaxMethod } from '../tax-calculator';
import { StaticExchangeRateProvider } from '../exchange-rate';
import { truncatePayableTaxKRW } from '../constants';
import { isCryptoQuote, type ParsedTransaction, type UnifiedTransaction } from '../types';
import { parseText as parseUpbit } from '@/lib/parsers/upbit.parser';
import { parseText as parseBinance } from '@/lib/parsers/binance-spot.parser';

function raw(overrides: Partial<ParsedTransaction> = {}): ParsedTransaction {
  return {
    id: 'raw', date: new Date('2029-01-01T12:00:00+09:00'), type: 'BUY',
    coin: 'BTC', amount: 1, pricePerUnit: 100, total: 100, fee: 0,
    exchange: 'Test', quoteCurrency: 'KRW', feeCurrency: 'KRW', ...overrides,
  };
}
function unified(overrides: Partial<UnifiedTransaction> = {}): UnifiedTransaction {
  return {
    id: 'tx', date: new Date('2029-01-01T12:00:00+09:00'), type: 'BUY',
    coin: 'BTC', amount: 1, pricePerUnitKRW: 1_000_000, totalKRW: 1_000_000,
    feeKRW: 0, exchange: 'Test', originalCurrency: 'KRW', ...overrides,
  };
}

describe('stablecoin accounting (Income Tax Act Enforcement Decree 88(3))', () => {
  it.each(['USDT', 'USDC', 'BUSD', 'FDUSD'])('treats %s as crypto rather than legal tender', coin => {
    expect(isCryptoQuote(coin)).toBe(true);
  });

  it.each(['KRW', 'USD', 'EUR', 'JPY', 'BGN', 'HRK'])('keeps %s cash trades as a single leg', async quote => {
    const rates = new StaticExchangeRateProvider(quote === 'KRW' ? [] : [['2029-01-01', quote, 'KRW', 1]]);
    const result = await normalize([raw({ quoteCurrency: quote, isSwap: true })], rates);
    expect(result).toHaveLength(1);
    expect(result[0].coin).toBe('BTC');
  });

  it.each([undefined, false, true])('repairs the quote disposal for stored isSwap=%s without duplicating it', async isSwap => {
    const rates = new StaticExchangeRateProvider([['2029-01-01', 'USDT', 'KRW', 1_500]]);
    const result = await normalize([raw({ quoteCurrency: 'USDT', feeCurrency: 'USDT', fee: 1, isSwap })], rates);
    expect(result).toHaveLength(2);
    expect(result.find(t => t.coin === 'USDT')).toMatchObject({ type: 'SELL', amount: 100, totalKRW: 150_000, feeKRW: 1_500 });
    expect(result.find(t => t.coin === 'BTC')).toMatchObject({ type: 'BUY', amount: 1, totalKRW: 150_000, feeKRW: 0 });
    expect(result.reduce((sum, t) => sum + t.feeKRW, 0)).toBe(1_500);
  });

  it('records stablecoins received on a base sale and allocates the fee only once', async () => {
    const rates = new StaticExchangeRateProvider([['2029-01-01', 'USDC', 'KRW', 1_500]]);
    const result = await normalize([raw({ type: 'SELL', quoteCurrency: 'USDC', feeCurrency: 'USDC', fee: 1 })], rates);
    expect(result).toHaveLength(2);
    expect(result.find(t => t.coin === 'BTC')).toMatchObject({ type: 'SELL', feeKRW: 1_500 });
    expect(result.find(t => t.coin === 'USDC')).toMatchObject({ type: 'BUY', amount: 100, totalKRW: 150_000, feeKRW: 0 });
  });

  it('realizes KRW 50m gain and KRW 10.45m tax when Upbit USDT is spent on Binance BTC', async () => {
    const buys = parseUpbit('2029.01.01\n12:00\nUSDTKRW매수100000USDT1000KRW100000000KRW0KRW');
    const trades = parseBinance('Time,Pair,Side,Price,Executed,Amount,Fee\n29-02-01 12:00:00,BTCUSDT,BUY,100000,1BTC,100000USDT,0USDT');
    expect(trades[0].isSwap).toBe(true);
    const normalized = await normalize([...buys, ...trades], new StaticExchangeRateProvider([['2029-02-01', 'USDT', 'KRW', 1_500]]));
    const result = calculateTax({ transactions: normalized, year: 2029 });
    expect(result.netPnLKRW).toBe(50_000_000);
    expect(result.taxAmountKRW).toBe(10_450_000);
    expect(result.holdingsAfter.USDT).toBeUndefined();
    expect(result.holdingsAfter.BTC[0].totalCostKRW).toBe(150_000_000);
    expect(result.warnings).toEqual([]);
  });
});

describe('fractional deemed acquisition value (Income Tax Act 37(5))', () => {
  it.each([
    { actual: 0.04, snapshot: 0.03, cost: 4_000_000, tax: 770_000 },
    { actual: 0.04, snapshot: 0.05, cost: 5_000_000, tax: 550_000 },
    { actual: 0.04, snapshot: 0.04, cost: 4_000_000, tax: 770_000 },
  ])('selects max(actual=$actual, snapshot=$snapshot) without rounding the unit price', async ({ actual, snapshot, cost, tax }) => {
    const normalized = await normalize([
      raw({ coin: 'SHIB', date: new Date('2028-12-01T12:00:00+09:00'), amount: 100_000_000, pricePerUnit: actual, total: 100_000_000 * actual }),
      raw({ coin: 'SHIB', type: 'SELL', amount: 100_000_000, pricePerUnit: 0.1, total: 10_000_000 }),
    ], new StaticExchangeRateProvider([]));
    expect(normalized[0].pricePerUnitKRW).toBe(actual);
    const result = calculateTax({ transactions: normalized, year: 2029, deemedCostPrices: new Map([['SHIB', snapshot]]) });
    expect(result.realizedGains[0].costBasisKRW).toBe(cost);
    expect(result.taxAmountKRW).toBe(tax);
  });

  it.each([
    { rounded: 0, actual: 4_000_000, snapshot: 0.03, expected: 4_000_000 },
    { rounded: 1, actual: 60_000_000, snapshot: 0.8, expected: 80_000_000 },
  ])('uses recorded totals for a legacy rounded unit price of $rounded', ({ rounded, actual, snapshot, expected }) => {
    const result = calculateTax({ transactions: [
      unified({ coin: 'SHIB', date: new Date('2028-12-31T23:59:59+09:00'), amount: 100_000_000, pricePerUnitKRW: rounded, totalKRW: actual }),
      unified({ coin: 'SHIB', type: 'SELL', amount: 100_000_000, pricePerUnitKRW: 1, totalKRW: 100_000_000 }),
    ], year: 2029, deemedCostPrices: new Map([['SHIB', snapshot]]) });
    expect(result.realizedGains[0].costBasisKRW).toBe(expected);
  });

  it('does not apply a snapshot to an acquisition at the KST launch boundary', () => {
    const result = calculateTax({ transactions: [
      unified({ date: new Date('2028-12-31T15:00:00Z'), coin: 'SHIB', amount: 100_000_000, pricePerUnitKRW: 0.04, totalKRW: 4_000_000 }),
      unified({ coin: 'SHIB', type: 'SELL', amount: 100_000_000, pricePerUnitKRW: 0.1, totalKRW: 10_000_000 }),
    ], year: 2029, deemedCostPrices: new Map([['SHIB', 0.08]]) });
    expect(result.realizedGains[0].costBasisKRW).toBe(4_000_000);
  });
});

describe('final payable tax truncation (Treasury Funds Act 47; Local Tax Basic Act 59)', () => {
  it.each([[0, 0], [9.99, 0], [10, 10], [19.99, 10], [20, 20], [-1, 0]])('truncates %s assessed won to %s payable won', (assessment, payable) => {
    expect(truncatePayableTaxKRW(assessment)).toBe(payable);
  });

  const methods: TaxMethod[] = ['totalAverage', 'fifo', 'avg'];
  it.each(methods)('truncates national and local tax separately in %s', method => {
    const result = calculateTax({ transactions: [
      unified(), unified({ type: 'SELL', date: new Date('2029-02-01T12:00:00+09:00'), totalKRW: 4_500_053, pricePerUnitKRW: 4_500_053 }),
    ], year: 2029, method });
    expect(result.taxableIncomeKRW).toBe(1_000_053);
    expect(result.incomeTaxKRW).toBe(200_010);
    expect(result.localTaxKRW).toBe(20_000);
    expect(result.taxAmountKRW).toBe(220_010);
  });

  it.each([[0, 0, 0], [49, 0, 0], [50, 10, 0], [499, 90, 0], [500, 100, 10]])('handles taxable base %s at the ten-won boundaries', (taxable, income, local) => {
    const result = calculateTax({ transactions: [
      unified(), unified({ type: 'SELL', date: new Date('2029-02-01T12:00:00+09:00'), totalKRW: 3_500_000 + taxable, pricePerUnitKRW: 3_500_000 + taxable }),
    ], year: 2029 });
    expect(result.incomeTaxKRW).toBe(income);
    expect(result.localTaxKRW).toBe(local);
    expect(result.taxAmountKRW).toBe(income + local);
  });
});
