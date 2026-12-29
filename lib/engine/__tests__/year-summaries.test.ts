import { describe, it, expect } from 'vitest';
import { buildYearSummaries } from '../year-summaries';
import type { UnifiedTransaction } from '../types';
import { VERIFY_SCENARIOS } from '@/lib/legal-review/scenarios';

// 다년 carryover 비교 — allUnified(전 연도 거래)에서 과세연도별 요약을 만든다.
// 엔진 코어(total-average.ts)는 수정하지 않고 연도별로 calculateTax 를 *호출*만 한다.
// 총평균법은 연도 간 보유 수량·평균취득가를 승계한다. 미신고 손실은 자동 공제하지 않는다.

function tx(opts: {
  date: string;
  type: 'BUY' | 'SELL';
  coin: string;
  amount: number;
  pricePerUnitKRW: number;
}): UnifiedTransaction {
  return {
    id: Math.random().toString(36).slice(2),
    date: new Date(opts.date),
    type: opts.type,
    coin: opts.coin,
    amount: opts.amount,
    pricePerUnitKRW: opts.pricePerUnitKRW,
    totalKRW: opts.amount * opts.pricePerUnitKRW,
    feeKRW: 0,
    exchange: 'upbit',
    originalCurrency: 'KRW',
  };
}

describe('buildYearSummaries — 과세연도 검출', () => {
  it('거래가 없으면 빈 배열', () => {
    expect(buildYearSummaries([])).toEqual([]);
  });

  it('단일 과세연도(2029)만 있으면 요약 1건', () => {
    const txs: UnifiedTransaction[] = [
      tx({ date: '2029-01-10T00:00:00.000Z', type: 'BUY', coin: 'BTC', amount: 1, pricePerUnitKRW: 30_000_000 }),
      tx({ date: '2029-06-10T00:00:00.000Z', type: 'SELL', coin: 'BTC', amount: 1, pricePerUnitKRW: 50_000_000 }),
    ];
    const summaries = buildYearSummaries(txs);
    expect(summaries).toHaveLength(1);
    expect(summaries[0].year).toBe(2029);
    expect(summaries[0].netPnLKRW).toBe(20_000_000);
    expect(summaries[0].transactionCount).toBe(2);
  });

  it('시행 전(pre-2029) 거래는 과세연도로 노출하지 않음 (비과세)', () => {
    const txs: UnifiedTransaction[] = [
      tx({ date: '2028-05-10T00:00:00.000Z', type: 'BUY', coin: 'BTC', amount: 1, pricePerUnitKRW: 20_000_000 }),
      tx({ date: '2029-06-10T00:00:00.000Z', type: 'SELL', coin: 'BTC', amount: 1, pricePerUnitKRW: 50_000_000 }),
    ];
    const summaries = buildYearSummaries(txs);
    expect(summaries.map((s) => s.year)).toEqual([2029]);
  });
});

describe('buildYearSummaries — 다년 carryover', () => {
  // 2029: BTC 2개 매수(@30,000,000) → 1개 매도(@50,000,000). 1개 이월.
  // 2030: 이월 1개(평단 30,000,000) → 매도(@70,000,000). carryover 평단이 정확해야 한다.
  const txs: UnifiedTransaction[] = [
    tx({ date: '2029-02-01T00:00:00.000Z', type: 'BUY', coin: 'BTC', amount: 2, pricePerUnitKRW: 30_000_000 }),
    tx({ date: '2029-08-01T00:00:00.000Z', type: 'SELL', coin: 'BTC', amount: 1, pricePerUnitKRW: 50_000_000 }),
    tx({ date: '2030-08-01T00:00:00.000Z', type: 'SELL', coin: 'BTC', amount: 1, pricePerUnitKRW: 70_000_000 }),
  ];

  it('두 과세연도 모두 검출 (정렬: 오름차순)', () => {
    const summaries = buildYearSummaries(txs);
    expect(summaries.map((s) => s.year)).toEqual([2029, 2030]);
  });

  it('2029 손익 = 50M − 30M = 20M', () => {
    const s = buildYearSummaries(txs).find((x) => x.year === 2029)!;
    expect(s.netPnLKRW).toBe(20_000_000);
  });

  it('2030 손익 = 70M − 30M(이월 평단) = 40M — carryover 평단 보존', () => {
    const s = buildYearSummaries(txs).find((x) => x.year === 2030)!;
    // 이월 lot 의 평균단가가 30,000,000 으로 유지돼야 손익이 40M.
    expect(s.netPnLKRW).toBe(40_000_000);
  });

  it('연도별 호출이 전체 1회 호출과 동일한 손익을 낸다 (회귀 가드)', () => {
    const summaries = buildYearSummaries(txs);
    const total = summaries.reduce((sum, s) => sum + s.netPnLKRW, 0);
    expect(total).toBe(60_000_000); // 20M + 40M
  });

  it('각 연도 transactionCount 는 그 해 거래만 카운트', () => {
    const summaries = buildYearSummaries(txs);
    expect(summaries.find((x) => x.year === 2029)!.transactionCount).toBe(2);
    expect(summaries.find((x) => x.year === 2030)!.transactionCount).toBe(1);
  });
});

describe('buildYearSummaries — 세액/과세표준', () => {
  it('손실 연도의 보유 수량·평균취득가는 승계하지만 손실은 다음 해에 공제하지 않는다', () => {
    const txs: UnifiedTransaction[] = [
      tx({ date: '2029-02-01T00:00:00.000Z', type: 'BUY', coin: 'BTC', amount: 2, pricePerUnitKRW: 30_000_000 }),
      tx({ date: '2029-08-01T00:00:00.000Z', type: 'SELL', coin: 'BTC', amount: 1, pricePerUnitKRW: 20_000_000 }),
      tx({ date: '2030-02-01T00:00:00.000Z', type: 'BUY', coin: 'BTC', amount: 1, pricePerUnitKRW: 50_000_000 }),
      tx({ date: '2030-08-01T00:00:00.000Z', type: 'SELL', coin: 'BTC', amount: 2, pricePerUnitKRW: 50_000_000 }),
    ];

    // 2030 평균취득가: (승계 1개 × 3,000만원 + 매수 1개 × 5,000만원) ÷ 2개 = 4,000만원.
    // 이익 2,000만원에서 기본공제 250만원만 차감한다. 전년 손실 1,000만원은 차감하지 않는다.
    expect(buildYearSummaries(txs)).toEqual([
      { year: 2029, netPnLKRW: -10_000_000, taxableKRW: 0, taxKRW: 0, transactionCount: 2 },
      { year: 2030, netPnLKRW: 20_000_000, taxableKRW: 17_500_000, taxKRW: 3_850_000, transactionCount: 2 },
    ]);
  });

  it('시나리오 5의 연도별 세액은 손실 이월 없이 합계 987,140원이다', () => {
    const scenario = VERIFY_SCENARIOS.find((item) => item.no === 5)!;
    const summaries = buildYearSummaries(scenario.input.transactions, {
      method: scenario.input.method,
    });

    expect(summaries).toEqual([
      { year: 2029, netPnLKRW: -3_013_000, taxableKRW: 0, taxKRW: 0, transactionCount: 2 },
      { year: 2030, netPnLKRW: 1_491_500, taxableKRW: 0, taxKRW: 0, transactionCount: 2 },
      { year: 2031, netPnLKRW: 6_987_000, taxableKRW: 4_487_000, taxKRW: 987_140, transactionCount: 2 },
    ]);
    expect(summaries.reduce((sum, row) => sum + row.taxKRW, 0)).toBe(987_140);
  });

  it('250만 공제 후 세액 = 과세표준 × 22%', () => {
    const txs: UnifiedTransaction[] = [
      tx({ date: '2029-02-01T00:00:00.000Z', type: 'BUY', coin: 'BTC', amount: 1, pricePerUnitKRW: 10_000_000 }),
      tx({ date: '2029-08-01T00:00:00.000Z', type: 'SELL', coin: 'BTC', amount: 1, pricePerUnitKRW: 40_000_000 }),
    ];
    const s = buildYearSummaries(txs)[0];
    expect(s.netPnLKRW).toBe(30_000_000);
    expect(s.taxableKRW).toBe(27_500_000); // 30M − 2.5M
    expect(s.taxKRW).toBe(Math.round(27_500_000 * 0.22)); // 22% (소득세 20% + 지방세 2%)
  });

  it('손실 연도는 세액 0, 과세표준 0', () => {
    const txs: UnifiedTransaction[] = [
      tx({ date: '2029-02-01T00:00:00.000Z', type: 'BUY', coin: 'BTC', amount: 1, pricePerUnitKRW: 50_000_000 }),
      tx({ date: '2029-08-01T00:00:00.000Z', type: 'SELL', coin: 'BTC', amount: 1, pricePerUnitKRW: 30_000_000 }),
    ];
    const s = buildYearSummaries(txs)[0];
    expect(s.netPnLKRW).toBe(-20_000_000);
    expect(s.taxableKRW).toBe(0);
    expect(s.taxKRW).toBe(0);
  });

  it('보유분의 평균취득가는 승계하지만 확인되지 않은 전년도 손실은 이월 공제하지 않는다', () => {
    // 2029: 평균취득가 5천만원인 BTC 2개 중 1개를 3천만원에 매도해 2천만원 손실.
    // 2030: 남은 1개를 7천만원에 매도해 2천만원 이익. 전년도 손실은 차감하지 않는다.
    const summaries = buildYearSummaries([
      tx({ date: '2029-02-01T00:00:00.000Z', type: 'BUY', coin: 'BTC', amount: 1, pricePerUnitKRW: 40_000_000 }),
      tx({ date: '2029-03-01T00:00:00.000Z', type: 'BUY', coin: 'BTC', amount: 1, pricePerUnitKRW: 60_000_000 }),
      tx({ date: '2029-08-01T00:00:00.000Z', type: 'SELL', coin: 'BTC', amount: 1, pricePerUnitKRW: 30_000_000 }),
      tx({ date: '2030-08-01T00:00:00.000Z', type: 'SELL', coin: 'BTC', amount: 1, pricePerUnitKRW: 70_000_000 }),
    ]);

    expect(summaries).toEqual([
      { year: 2029, netPnLKRW: -20_000_000, taxableKRW: 0, taxKRW: 0, transactionCount: 3 },
      // (2천만원 - 기본공제 250만원) × (소득세 20% + 지방소득세 2%).
      { year: 2030, netPnLKRW: 20_000_000, taxableKRW: 17_500_000, taxKRW: 3_850_000, transactionCount: 1 },
    ]);
  });
});
