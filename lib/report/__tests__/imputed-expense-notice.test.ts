import { describe, expect, it } from 'vitest';
import { renderToBuffer } from '@react-pdf/renderer';
import { TaxReport } from '../tax-report';
import { ensureFontRegistered } from '../font-config';
import { calculateTax } from '@/lib/engine/tax-calculator';
import { resultToWire } from '@/lib/engine/wire';

describe('50% expense application notice in the generated PDF', () => {
  it('prints the real engine notice while keeping unresolved warnings empty', async () => {
    const result = resultToWire(calculateTax({ year: 2029, transactions: [{ id: 'sale', coin: 'ETH', type: 'SELL', date: new Date('2029-06-01T12:00:00+09:00'), amount: 1, pricePerUnitKRW: 10_000_000, totalKRW: 10_000_000, feeKRW: 0, exchange: 'Upbit', originalCurrency: 'KRW' }], imputedExpenseCoins: new Set(['ETH']), imputedExpenseEligibility: new Map([['ETH', { acquiredOn: '2029-01-01', reason: 'outside_vasp_without_records', confirmed: true }]]) }));
    expect(result.warnings).toEqual([]);
    ensureFontRegistered();
    const pdf = await renderToBuffer(TaxReport({ userName: '검증', year: 2029, result, transactions: [], method: 'totalAverage' }));
    const { default: parsePdf } = await import('pdf-parse');
    const text = (await parsePdf(pdf)).text.replace(/\s+/g, '');
    expect(text).toContain('계산적용안내');
    expect(text).toContain(result.notices![0].message.replace(/\s+/g, ''));
  });
});
