import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { renderToBuffer } from '@react-pdf/renderer';
import { TaxReport } from '../tax-report';
import { ensureFontRegistered } from '../font-config';
import { calculateTax } from '@/lib/engine/tax-calculator';
import { resultToWire, unifiedToWire } from '@/lib/engine/wire';
import type { UnifiedTransaction } from '@/lib/engine/types';

async function extractPdf(name: string, pdf: Buffer) {
  const { default: parsePdf } = await import('pdf-parse');
  const pages: string[] = [];
  await parsePdf(pdf, { pagerender: async (page) => {
    const { items } = await page.getTextContent() as { items: { str: string }[] };
    const text = items.map((item) => item.str).join(' ');
    pages.push(text);
    return text;
  } });
  // Opt-in external artifacts for visual verification; CI only renders in memory.
  const output = process.env.KONTAXT_TEST_PDF_OUTPUT;
  if (output) {
    await mkdir(output, { recursive: true });
    await writeFile(path.join(output, `${name}.pdf`), pdf);
    await writeFile(path.join(output, `${name}.pages.json`), JSON.stringify(pages, null, 2));
  }
  return { text: pages.join(' ').replace(/\s+/g, ''), pages };
}

const tx = (overrides: Partial<UnifiedTransaction> = {}): UnifiedTransaction => ({
  id: 'sale', date: new Date('2029-06-01T00:00:00+09:00'), type: 'SELL', coin: 'BTC',
  amount: 1, pricePerUnitKRW: 5_000_099, totalKRW: 5_000_099, feeKRW: 0,
  exchange: 'Upbit', originalCurrency: 'KRW', ...overrides,
});

describe('tax report numeric precision in actual PDF text', () => {
  it('prints 5,000,099 as 2,500,049.5 expense plus 2,500,049.5 income without rounding the summaries', async () => {
    const transactions = [tx()];
    const result = resultToWire(calculateTax({ year: 2029, transactions,
      imputedExpenseCoins: new Set(['BTC']), imputedExpenseEligibility: new Map([['BTC', {
        acquiredOn: '2029-01-01', reason: 'outside_vasp_without_records', confirmed: true,
      }]]) }));
    ensureFontRegistered();
    const pdf = await renderToBuffer(TaxReport({ userName: '정밀도 검증', year: 2029, result,
      transactions: transactions.map(unifiedToWire), method: 'totalAverage' }));
    const { text, pages } = await extractPdf('imputed-half-won', pdf);
    expect(text).toContain('매도₩5,000,099');
    expect(text).toContain('필요경비₩2,500,049.5');
    expect(text).toContain('+₩2,500,049.5');
    expect(text.match(/₩2,500,049\.5/g)!.length).toBeGreaterThanOrEqual(5);
    expect(text).toContain('₩49.5');
    expect(text).toContain('소득세₩0+지방소득세₩0');
    expect(text).not.toContain('₩2,500,050');
    expect(text).not.toContain('₩5,000,099.0');
    const detail = pages.find((page) => page.includes('매도 손익 명세'))!.replace(/\s+/g, '');
    expect(detail).toContain('필요경비의제50%');
    expect(detail).toContain('매도가액의50%');
    expect(detail).toContain('필요경비의제50%적용거래는평균단가대신');
    expect(detail).not.toContain('총평균법(연평균단가)');
    expect(detail).not.toContain('평균단가₩2,500,049.5');
    expect(detail).not.toContain('취득₩2,500,049.5');
  });

  it('prints fractional SHIB and smaller unit prices while retaining integer amount formatting', async () => {
    const transactions = [
      tx({ id: 'shib-buy', type: 'BUY', coin: 'SHIB', date: new Date('2026-06-01T00:00:00+09:00'),
        amount: 200_000_000, pricePerUnitKRW: 0.02, totalKRW: 4_000_000 }),
      tx({ coin: 'SHIB', amount: 100_000_000, pricePerUnitKRW: 0.1, totalKRW: 10_000_000 }),
      tx({ id: 'micro-buy', type: 'BUY', coin: 'MICRO', amount: 100_000_000, pricePerUnitKRW: 0.00000003, totalKRW: 3 }),
    ];
    const result = resultToWire(calculateTax({ year: 2029, transactions,
      deemedCostPrices: new Map([['SHIB', 0.04]]) }));
    ensureFontRegistered();
    const pdf = await renderToBuffer(TaxReport({ userName: '정밀도 검증', year: 2029, result,
      transactions: transactions.map(unifiedToWire), method: 'totalAverage' }));
    const { text } = await extractPdf('fractional-unit-prices', pdf);
    expect(text).toContain('평균단가₩0.04');
    expect(text).toContain('총평균법(연평균단가)');
    expect(text).toContain('총100,000,000SHIB·합산취득₩4,000,000');
    expect(text.match(/₩0\.00000003/g)!.length).toBeGreaterThanOrEqual(2);
    expect(text).toContain('₩770,000');
    expect(text).not.toContain('₩770,000.0');
    expect(text).not.toContain('₩4,000,000.0');
  });
});
