import { describe, expect, it } from 'vitest';
import type { TaxResult, UnifiedTransaction } from '../types';
import { resultToWire, toYearSummaryWires, unifiedFromWire, unifiedToWire } from '../wire';

const buyDate = new Date('2029-01-15T01:30:00.000Z');
const sellDate = new Date('2029-06-01T01:30:00.000Z');

describe('엔진 결과와 JSON 타입 변환', () => {
  it('거래의 날짜만 ISO 문자열로 바꾸고 되돌린다', () => {
    const tx = { id: 't1', date: buyDate, type: 'BUY', coin: 'BTC', amount: 1, pricePerUnitKRW: 100, totalKRW: 100, feeKRW: 1, exchange: 'Upbit', originalCurrency: 'KRW' } as UnifiedTransaction;
    expect(unifiedToWire(tx)).toEqual({ ...tx, date: '2029-01-15T01:30:00.000Z' });
    expect(unifiedFromWire(unifiedToWire(tx))).toEqual(tx);
  });

  it('결과에 든 매도일·매수일·잔량 날짜를 모두 문자열로 바꾼다', () => {
    const wire = resultToWire({
      year: 2029, warnings: [], summary: [], summaryByExchange: [],
      realizedGains: [{ id: 'g1', sellDate, consumedLots: [{ lotId: 'l1', buyDate }, { lotId: 'l2' }] }],
      holdingsAfter: { BTC: [{ id: 'l1', date: buyDate }] },
    } as unknown as TaxResult);
    expect(wire.realizedGains[0].sellDate).toBe('2029-06-01T01:30:00.000Z');
    expect(wire.realizedGains[0].consumedLots.map((lot) => lot.buyDate)).toEqual(['2029-01-15T01:30:00.000Z', undefined]);
    expect(wire.holdingsAfter.BTC[0].date).toBe('2029-01-15T01:30:00.000Z');
    expect(() => JSON.stringify(wire)).not.toThrow();
  });

  it('연도별 요약의 숫자를 그대로 옮긴다', () => {
    const summaries = [
      { year: 2029, netPnLKRW: 20_000_000, taxableKRW: 17_500_000, taxKRW: 3_850_000, transactionCount: 4 },
      { year: 2030, netPnLKRW: -5_000_000, taxableKRW: 0, taxKRW: 0, transactionCount: 2 },
    ];
    expect(toYearSummaryWires(summaries)).toEqual(summaries);
  });
});
