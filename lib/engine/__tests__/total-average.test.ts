import { describe, expect, it } from 'vitest';
import { calculateTax } from '../tax-calculator';
import type { UnifiedTransaction } from '../types';

function tx(overrides: Partial<UnifiedTransaction>): UnifiedTransaction {
  return {
    id: 'tx-' + Math.random().toString(36).slice(2),
    date: new Date('2029-06-01T00:00:00+09:00'),
    type: 'BUY',
    coin: 'BTC',
    amount: 1,
    pricePerUnitKRW: 50_000_000,
    totalKRW: 50_000_000,
    feeKRW: 0,
    exchange: 'Upbit',
    originalCurrency: 'KRW',
    ...overrides,
  };
}

describe('TotalAverageEngine (시행령 제88조 제1항 · 제92조 제2항 제4호)', () => {
  describe('과세기간 전체 평균단가 산출', () => {
    it('여러 매수 → 단일 매도: 평균단가 = 총취득가 / 총수량', () => {
      const result = calculateTax({
        transactions: [
          tx({
            type: 'BUY',
            date: new Date('2029-01-15T00:00:00+09:00'),
            pricePerUnitKRW: 80_000_000,
            amount: 0.5,
            totalKRW: 40_000_000,
          }),
          tx({
            type: 'BUY',
            date: new Date('2029-03-15T00:00:00+09:00'),
            pricePerUnitKRW: 100_000_000,
            amount: 0.5,
            totalKRW: 50_000_000,
          }),
          tx({
            type: 'SELL',
            date: new Date('2029-06-01T00:00:00+09:00'),
            pricePerUnitKRW: 120_000_000,
            amount: 0.5,
            totalKRW: 60_000_000,
          }),
        ],
        year: 2029,
        method: 'totalAverage',
      });
      // 평균단가 = 90,000,000원/BTC
      // 매도 0.5 → 취득가 = 0.5 × 90,000,000 = 45,000,000
      // 손익 = 60,000,000 - 45,000,000 = 15,000,000
      expect(result.realizedGains).toHaveLength(1);
      expect(result.realizedGains[0].costBasisKRW).toBe(45_000_000);
      expect(result.realizedGains[0].pnlKRW).toBe(15_000_000);
    });

    it('FIFO와 결과가 다름 — 같은 거래에서 lot별 매칭이 아닌 평균단가 적용', () => {
      const transactions = [
        tx({
          type: 'BUY',
          date: new Date('2029-01-15T00:00:00+09:00'),
          pricePerUnitKRW: 80_000_000,
          amount: 0.5,
          totalKRW: 40_000_000,
        }),
        tx({
          type: 'BUY',
          date: new Date('2029-03-15T00:00:00+09:00'),
          pricePerUnitKRW: 100_000_000,
          amount: 0.5,
          totalKRW: 50_000_000,
        }),
        tx({
          type: 'SELL',
          date: new Date('2029-06-01T00:00:00+09:00'),
          pricePerUnitKRW: 120_000_000,
          amount: 0.7,
          totalKRW: 84_000_000,
        }),
      ];
      const ta = calculateTax({ transactions, year: 2029, method: 'totalAverage' });
      const fifo = calculateTax({ transactions, year: 2029, method: 'fifo' });
      // TA: 평균 90M, 매도 0.7 → 취득가 63M, 손익 21M
      // FIFO: 0.5 × 80M + 0.2 × 100M = 60M, 손익 24M
      expect(ta.realizedGains[0].costBasisKRW).toBe(63_000_000);
      expect(fifo.realizedGains[0].costBasisKRW).toBe(60_000_000);
      expect(ta.realizedGains[0].pnlKRW).not.toBe(fifo.realizedGains[0].pnlKRW);
    });
  });

  describe('연 단위 carry-over (다년치 처리)', () => {
    it('2029 연말 잔량이 2030 기초 보유로 이월', () => {
      const result = calculateTax({
        transactions: [
          tx({
            type: 'BUY',
            date: new Date('2029-03-01T00:00:00+09:00'),
            pricePerUnitKRW: 50_000_000,
            amount: 1,
            totalKRW: 50_000_000,
          }),
          tx({
            type: 'SELL',
            date: new Date('2029-09-01T00:00:00+09:00'),
            pricePerUnitKRW: 60_000_000,
            amount: 0.4,
            totalKRW: 24_000_000,
          }),
          // 2030 매수 추가
          tx({
            type: 'BUY',
            date: new Date('2030-03-01T00:00:00+09:00'),
            pricePerUnitKRW: 80_000_000,
            amount: 0.4,
            totalKRW: 32_000_000,
          }),
          // 2030 매도
          tx({
            type: 'SELL',
            date: new Date('2030-09-01T00:00:00+09:00'),
            pricePerUnitKRW: 100_000_000,
            amount: 0.5,
            totalKRW: 50_000_000,
          }),
        ],
        year: 2030,
        method: 'totalAverage',
      });
      // 2029 처리: 매수 1 @ 50M, 매도 0.4 @ 60M
      //   2029 평균 = 50M
      //   2029 매도 손익 = 0.4 × (60M − 50M) = 4M (but year=2030 검사라 realizedGains 미포함)
      //   2029 연말 잔량: 0.6, 가액 = 0.6 × 50M = 30M
      // 2030 처리:
      //   기초 보유: 0.6 @ 평균 50M = 30M
      //   매수: 0.4 @ 80M = 32M
      //   2030 평균 = (30M + 32M) / 1.0 = 62M
      //   매도 0.5 → 취득가 31M, 손익 = 50M − 31M = 19M
      expect(result.realizedGains).toHaveLength(1);
      expect(result.realizedGains[0].costBasisKRW).toBe(31_000_000);
      expect(result.realizedGains[0].pnlKRW).toBe(19_000_000);
    });
  });

  describe('의제취득가액 결합 (시행 전 보유 → 시행 후 매도)', () => {
    it('Max(실매수, 시가) 적용 후 2029 평균 산출', () => {
      const result = calculateTax({
        transactions: [
          // 2028 매수 (시행 전): 실 매수가 40M, 의제 시가 70M → 의제 적용 (70M)
          tx({
            type: 'BUY',
            date: new Date('2028-08-01T00:00:00+09:00'),
            pricePerUnitKRW: 40_000_000,
            amount: 1,
            totalKRW: 40_000_000,
          }),
          // 2029 매수: 실 매수가 80M
          tx({
            type: 'BUY',
            date: new Date('2029-03-01T00:00:00+09:00'),
            pricePerUnitKRW: 80_000_000,
            amount: 1,
            totalKRW: 80_000_000,
          }),
          // 2029 매도
          tx({
            type: 'SELL',
            date: new Date('2029-06-01T00:00:00+09:00'),
            pricePerUnitKRW: 100_000_000,
            amount: 1,
            totalKRW: 100_000_000,
          }),
        ],
        year: 2029,
        deemedCostPrices: new Map([['BTC', 70_000_000]]),
        method: 'totalAverage',
      });
      // 시행 전: 의제 가액 70M × 1 = 70M (carry)
      // 2029 평균 = (70M + 80M) / 2 = 75M
      // 매도 1 → 취득가 75M, 손익 = 100M − 75M = 25M
      expect(result.realizedGains[0].costBasisKRW).toBe(75_000_000);
      expect(result.realizedGains[0].pnlKRW).toBe(25_000_000);
    });

    it('실 매수가가 의제 시가보다 큰 경우: 실 매수가 사용 (Max)', () => {
      const result = calculateTax({
        transactions: [
          // 2028 매수: 실 매수가 90M, 의제 시가 70M → 실 매수가 적용
          tx({
            type: 'BUY',
            date: new Date('2028-08-01T00:00:00+09:00'),
            pricePerUnitKRW: 90_000_000,
            amount: 1,
            totalKRW: 90_000_000,
          }),
          tx({
            type: 'SELL',
            date: new Date('2029-06-01T00:00:00+09:00'),
            pricePerUnitKRW: 100_000_000,
            amount: 1,
            totalKRW: 100_000_000,
          }),
        ],
        year: 2029,
        deemedCostPrices: new Map([['BTC', 70_000_000]]),
        method: 'totalAverage',
      });
      // carry: 90M × 1 (의제 미적용)
      // 2029 평균 = 90M
      // 매도 손익 = 100M − 90M = 10M
      expect(result.realizedGains[0].costBasisKRW).toBe(90_000_000);
      expect(result.realizedGains[0].pnlKRW).toBe(10_000_000);
    });
  });

  describe('거주자별 통합 (시행령 제88조 제1항)', () => {
    it('여러 거래소 매수·매도가 코인 단위로 통합 평균', () => {
      const result = calculateTax({
        transactions: [
          tx({
            type: 'BUY',
            exchange: 'Upbit',
            date: new Date('2029-01-15T00:00:00+09:00'),
            pricePerUnitKRW: 80_000_000,
            amount: 0.5,
            totalKRW: 40_000_000,
          }),
          tx({
            type: 'BUY',
            exchange: 'Binance',
            date: new Date('2029-02-15T00:00:00+09:00'),
            pricePerUnitKRW: 100_000_000,
            amount: 0.5,
            totalKRW: 50_000_000,
          }),
          tx({
            type: 'SELL',
            exchange: 'Bithumb',
            date: new Date('2029-06-01T00:00:00+09:00'),
            pricePerUnitKRW: 120_000_000,
            amount: 0.7,
            totalKRW: 84_000_000,
          }),
        ],
        year: 2029,
        method: 'totalAverage',
      });
      // 거래소 통합 평균 = (40M + 50M) / 1 = 90M
      // 매도 0.7 (Bithumb) → 취득가 = 0.7 × 90M = 63M
      // 손익 = 84M − 63M = 21M
      // 거래소 cross 매칭이 법정 요구사항 (제88조 제1항 "거주자별로")
      expect(result.realizedGains[0].costBasisKRW).toBe(63_000_000);
      expect(result.realizedGains[0].pnlKRW).toBe(21_000_000);
    });
  });

  describe('orphan 매도 (보유량 초과)', () => {
    it('매도량이 보유량 초과 시 손익 0 + warning 누적', () => {
      const result = calculateTax({
        transactions: [
          tx({
            type: 'BUY',
            date: new Date('2029-01-15T00:00:00+09:00'),
            pricePerUnitKRW: 50_000_000,
            amount: 0.1,
            totalKRW: 5_000_000,
          }),
          tx({
            type: 'SELL',
            date: new Date('2029-06-01T00:00:00+09:00'),
            pricePerUnitKRW: 60_000_000,
            amount: 1, // 보유량 0.1 초과
            totalKRW: 60_000_000,
          }),
        ],
        year: 2029,
        method: 'totalAverage',
      });
      // 보유량(0.1) < 매도량(1) → orphan 처리, costBasis = sellTotal (손익 0)
      expect(result.realizedGains).toHaveLength(1);
      expect(result.realizedGains[0].costBasisKRW).toBe(60_000_000);
      expect(result.realizedGains[0].pnlKRW).toBe(0);
      expect(result.warnings.some((w) => w.includes('보유량보다 많아요'))).toBe(true);
    });
  });

  describe('연 매도 없음 (잔량만)', () => {
    it('해당 연도 매도 없으면 realizedGains 빈 배열, holdingsAfter는 잔량', () => {
      const result = calculateTax({
        transactions: [
          tx({
            type: 'BUY',
            date: new Date('2029-03-01T00:00:00+09:00'),
            pricePerUnitKRW: 50_000_000,
            amount: 1,
            totalKRW: 50_000_000,
          }),
        ],
        year: 2029,
        method: 'totalAverage',
      });
      expect(result.realizedGains).toHaveLength(0);
      expect(result.taxAmountKRW).toBe(0);
      expect(result.holdingsAfter.BTC).toBeDefined();
      expect(result.holdingsAfter.BTC[0].amount).toBe(1);
      expect(result.holdingsAfter.BTC[0].pricePerUnitKRW).toBe(50_000_000);
    });
  });

  describe('세액 계산', () => {
    it('손익 통산 + 250만원 공제 + 소득세 20% + 지방세 2%', () => {
      const result = calculateTax({
        transactions: [
          tx({
            type: 'BUY',
            date: new Date('2029-01-15T00:00:00+09:00'),
            pricePerUnitKRW: 80_000_000,
            amount: 1,
            totalKRW: 80_000_000,
          }),
          tx({
            type: 'SELL',
            date: new Date('2029-06-01T00:00:00+09:00'),
            pricePerUnitKRW: 90_000_000,
            amount: 1,
            totalKRW: 90_000_000,
          }),
        ],
        year: 2029,
        method: 'totalAverage',
      });
      // 손익 10M, 공제 2.5M, 과세표준 7.5M
      // 소득세 7.5M × 0.20 = 1,500,000
      // 지방세 7.5M × 0.02 = 150,000
      expect(result.netPnLKRW).toBe(10_000_000);
      expect(result.taxableIncomeKRW).toBe(7_500_000);
      expect(result.incomeTaxKRW).toBe(1_500_000);
      expect(result.localTaxKRW).toBe(150_000);
      expect(result.taxAmountKRW).toBe(1_650_000);
    });

    it('순손실 시 세액 0', () => {
      const result = calculateTax({
        transactions: [
          tx({
            type: 'BUY',
            date: new Date('2029-01-15T00:00:00+09:00'),
            pricePerUnitKRW: 90_000_000,
            amount: 1,
            totalKRW: 90_000_000,
          }),
          tx({
            type: 'SELL',
            date: new Date('2029-06-01T00:00:00+09:00'),
            pricePerUnitKRW: 70_000_000,
            amount: 1,
            totalKRW: 70_000_000,
          }),
        ],
        year: 2029,
        method: 'totalAverage',
      });
      expect(result.netPnLKRW).toBe(-20_000_000);
      expect(result.taxableIncomeKRW).toBe(0);
      expect(result.taxAmountKRW).toBe(0);
    });
  });

  describe('과세기간 분리 (year filter)', () => {
    it('input.year의 매도만 realizedGains에 포함', () => {
      const result = calculateTax({
        transactions: [
          tx({
            type: 'BUY',
            date: new Date('2029-03-01T00:00:00+09:00'),
            pricePerUnitKRW: 50_000_000,
            amount: 2,
            totalKRW: 100_000_000,
          }),
          // 2029 매도
          tx({
            type: 'SELL',
            date: new Date('2029-09-01T00:00:00+09:00'),
            pricePerUnitKRW: 60_000_000,
            amount: 1,
            totalKRW: 60_000_000,
          }),
          // 2030 매도 — input.year=2029이라 제외
          tx({
            type: 'SELL',
            date: new Date('2030-03-01T00:00:00+09:00'),
            pricePerUnitKRW: 80_000_000,
            amount: 1,
            totalKRW: 80_000_000,
          }),
        ],
        year: 2029,
        method: 'totalAverage',
      });
      // 2029만: 1 매도. 평균 50M, 취득가 50M, 손익 10M
      expect(result.realizedGains).toHaveLength(1);
      expect(result.realizedGains[0].pnlKRW).toBe(10_000_000);
    });
  });
});

// =============================================================================
// 엣지 케이스와 성질 검증
//
// 시행령 제88조(2025-02-28 개정)의 총평균법이 입력 순서와 크기에 흔들리지 않는지 본다.
//
// 13 신규 케이스 = 엣지 6 + Property-based 2 + 시나리오 5
// =============================================================================

describe('엣지 케이스 회귀', () => {
  it('Dust 매도 (1e-9 수량) — 부동소수점 정밀도', () => {
    // 매수 1 BTC, 1e-9 만큼 매도. 평균단가 50M, costBasis ≈ 0.05원.
    // 부동소수점 정밀도로 매도가 - costBasis 계산 시 -1 ~ +1원 범위 OK.
    const result = calculateTax({
      transactions: [
        tx({
          type: 'BUY',
          date: new Date('2029-01-15T00:00:00+09:00'),
          amount: 1,
          pricePerUnitKRW: 50_000_000,
          totalKRW: 50_000_000,
        }),
        tx({
          type: 'SELL',
          date: new Date('2029-06-01T00:00:00+09:00'),
          amount: 1e-9,
          pricePerUnitKRW: 60_000_000,
          totalKRW: 60_000_000 * 1e-9, // ≈ 0.06원
        }),
      ],
      year: 2029,
      method: 'totalAverage',
    });
    expect(result.realizedGains).toHaveLength(1);
    // costBasis ≈ 1e-9 × 50M = 0.05, pnlKRW ≈ 0 (반올림)
    expect(Math.abs(result.realizedGains[0].pnlKRW)).toBeLessThanOrEqual(1);
    // 잔량 = 1 - 1e-9 ≈ 1 (dust 빠진 후)
    const btcHoldings = result.holdingsAfter.BTC;
    expect(btcHoldings).toBeDefined();
    expect(btcHoldings![0].amount).toBeGreaterThan(0.99);
  });

  it('동일 timestamp 다중 거래 — sort 안정성', () => {
    // 같은 timestamp 에 10 BUY + 1 SELL — sort 가 BUY 먼저 처리해야 평균단가 OK
    const sameTime = new Date('2029-03-15T00:00:00+09:00');
    const buys = Array.from({ length: 10 }, (_, i) =>
      tx({
        type: 'BUY',
        date: sameTime,
        amount: 0.1,
        pricePerUnitKRW: 50_000_000 + i * 1_000_000, // 50M, 51M, ..., 59M
        totalKRW: (50_000_000 + i * 1_000_000) * 0.1,
      }),
    );
    const result = calculateTax({
      transactions: [
        ...buys,
        tx({
          type: 'SELL',
          date: sameTime,
          amount: 0.5,
          pricePerUnitKRW: 60_000_000,
          totalKRW: 30_000_000,
        }),
      ],
      year: 2029,
      method: 'totalAverage',
    });
    // 총 BUY = 1 BTC, 총가 = 545M, 평균 = 54.5M
    // 매도 0.5 → 취득가 = 27.25M, 손익 = 30M - 27.25M = 2.75M
    expect(result.realizedGains).toHaveLength(1);
    expect(result.realizedGains[0].costBasisKRW).toBe(27_250_000);
    expect(result.realizedGains[0].pnlKRW).toBe(2_750_000);
  });

  it('의제+실가 mix — 한 결과에 두 코인 다른 처리', () => {
    // ETH 는 의제 50% 코인, BTC 는 평균법
    const result = calculateTax({
      transactions: [
        // BTC 평균법 — 손익 5M
        tx({
          type: 'BUY',
          coin: 'BTC',
          date: new Date('2029-01-15T00:00:00+09:00'),
          amount: 1,
          pricePerUnitKRW: 50_000_000,
          totalKRW: 50_000_000,
        }),
        tx({
          type: 'SELL',
          coin: 'BTC',
          date: new Date('2029-06-01T00:00:00+09:00'),
          amount: 1,
          pricePerUnitKRW: 55_000_000,
          totalKRW: 55_000_000,
        }),
        // ETH 의제 50% — 매수는 무시, 매도가액 × 50% = 손익
        tx({
          type: 'BUY',
          coin: 'ETH',
          date: new Date('2029-02-15T00:00:00+09:00'),
          amount: 10,
          pricePerUnitKRW: 3_000_000,
          totalKRW: 30_000_000,
        }),
        tx({
          type: 'SELL',
          coin: 'ETH',
          date: new Date('2029-07-01T00:00:00+09:00'),
          amount: 5,
          pricePerUnitKRW: 4_000_000,
          totalKRW: 20_000_000,
        }),
      ],
      year: 2029,
      method: 'totalAverage',
      imputedExpenseCoins: new Set(['ETH']),
      imputedExpenseEligibility: new Map([['ETH', { acquiredOn: '2029-01-01', reason: 'outside_vasp_without_records', confirmed: true }]]),
    });
    // BTC: 손익 5M
    // ETH 의제 50%: 매도가 20M × 50% = 손익 10M
    // 통산 = 15M
    expect(result.realizedGains).toHaveLength(2);
    const btcGain = result.realizedGains.find((g) => g.coin === 'BTC')!;
    const ethGain = result.realizedGains.find((g) => g.coin === 'ETH')!;
    expect(btcGain.pnlKRW).toBe(5_000_000);
    expect(ethGain.costBasisKRW).toBe(10_000_000); // 매도가 × 50%
    expect(ethGain.pnlKRW).toBe(10_000_000);
    expect(result.netPnLKRW).toBe(15_000_000);
  });

  it('KST 경계 BUY (2029-01-01 00:00 KST) — 시행 후 분류', () => {
    // 2029-01-01 00:00 KST = 2028-12-31 15:00 UTC. 시행 후 (>= 2029-01-01) 분류.
    const result = calculateTax({
      transactions: [
        tx({
          type: 'BUY',
          date: new Date('2029-01-01T00:00:00+09:00'), // KST 자정 = 시행 첫 순간
          amount: 1,
          pricePerUnitKRW: 50_000_000,
          totalKRW: 50_000_000,
        }),
        tx({
          type: 'SELL',
          date: new Date('2029-06-01T00:00:00+09:00'),
          amount: 1,
          pricePerUnitKRW: 60_000_000,
          totalKRW: 60_000_000,
        }),
      ],
      year: 2029,
      method: 'totalAverage',
    });
    // 의제취득가액 적용 X (시행 후 매수라 실 매수가 사용)
    expect(result.realizedGains).toHaveLength(1);
    expect(result.realizedGains[0].costBasisKRW).toBe(50_000_000);
    expect(result.realizedGains[0].pnlKRW).toBe(10_000_000);
  });

  it('KST 경계 SELL (2029-12-31 23:59:59 KST) — 해당 연도 포함', () => {
    // 2029-12-31 23:59:59 KST = 2029-12-31 14:59:59 UTC. year=2029 매도로 분류.
    const result = calculateTax({
      transactions: [
        tx({
          type: 'BUY',
          date: new Date('2029-01-15T00:00:00+09:00'),
          amount: 1,
          pricePerUnitKRW: 50_000_000,
          totalKRW: 50_000_000,
        }),
        tx({
          type: 'SELL',
          date: new Date('2029-12-31T23:59:59+09:00'), // 연도 마지막 1초
          amount: 1,
          pricePerUnitKRW: 60_000_000,
          totalKRW: 60_000_000,
        }),
      ],
      year: 2029,
      method: 'totalAverage',
    });
    // 2029 매도로 잡혀야 함
    expect(result.realizedGains).toHaveLength(1);
    expect(result.realizedGains[0].pnlKRW).toBe(10_000_000);
  });

  it('orphan SELL 다거래소 — warning 거래소별 분리', () => {
    // 매수 없이 SELL 2건 (Upbit, Binance) → 각각 orphan 손익 0, warning 거래소 모두 명시
    const result = calculateTax({
      transactions: [
        tx({
          type: 'SELL',
          coin: 'XRP',
          date: new Date('2029-06-01T00:00:00+09:00'),
          amount: 1000,
          pricePerUnitKRW: 1000,
          totalKRW: 1_000_000,
          feeKRW: 1000,
          exchange: 'Upbit',
        }),
        tx({
          type: 'SELL',
          coin: 'XRP',
          date: new Date('2029-07-01T00:00:00+09:00'),
          amount: 500,
          pricePerUnitKRW: 1100,
          totalKRW: 550_000,
          feeKRW: 500,
          exchange: 'Binance',
        }),
      ],
      year: 2029,
      method: 'totalAverage',
    });
    // 2 orphan: 손익 0 - sellFee = 음수 (수수료만 손실)
    expect(result.realizedGains).toHaveLength(2);
    for (const g of result.realizedGains) {
      expect(g.pnlKRW).toBeLessThanOrEqual(0); // 수수료 만큼 손실
    }
    // warning 에 두 거래소 모두 등장
    const warningStr = result.warnings.join(' ');
    expect(warningStr).toContain('Upbit');
    expect(warningStr).toContain('Binance');
  });
});

describe('Property-based invariant', () => {
  it('totalGain + totalLoss === netPnL — 손익 통산 invariant', () => {
    // 다양한 매수·매도 mix. gain·loss·zero 모두 포함.
    const result = calculateTax({
      transactions: [
        // BTC: 손익 +20M
        tx({
          type: 'BUY',
          coin: 'BTC',
          date: new Date('2029-01-15T00:00:00+09:00'),
          amount: 1,
          pricePerUnitKRW: 50_000_000,
          totalKRW: 50_000_000,
        }),
        tx({
          type: 'SELL',
          coin: 'BTC',
          date: new Date('2029-06-01T00:00:00+09:00'),
          amount: 1,
          pricePerUnitKRW: 70_000_000,
          totalKRW: 70_000_000,
        }),
        // ETH: 손익 -5M
        tx({
          type: 'BUY',
          coin: 'ETH',
          date: new Date('2029-02-15T00:00:00+09:00'),
          amount: 10,
          pricePerUnitKRW: 4_000_000,
          totalKRW: 40_000_000,
        }),
        tx({
          type: 'SELL',
          coin: 'ETH',
          date: new Date('2029-07-01T00:00:00+09:00'),
          amount: 10,
          pricePerUnitKRW: 3_500_000,
          totalKRW: 35_000_000,
        }),
      ],
      year: 2029,
      method: 'totalAverage',
    });
    // totalGain - totalLoss 부호 정규화 후 합 = netPnL
    // (totalLossKRW 는 절댓값 양수로 저장, netPnLKRW 가 부호 있는 값)
    expect(result.totalGainKRW).toBe(20_000_000);
    expect(result.totalLossKRW).toBe(5_000_000);
    expect(result.netPnLKRW).toBe(15_000_000);
    // invariant: totalGain - totalLoss === netPnL
    expect(result.totalGainKRW - result.totalLossKRW).toBe(result.netPnLKRW);
  });

  it('holdingsAfter 잔량 === Σ(BUY) − Σ(SELL) — 잔량 invariant', () => {
    // BTC: BUY 3, SELL 1 → 잔량 2
    // ETH: BUY 20, SELL 5 → 잔량 15
    const result = calculateTax({
      transactions: [
        tx({
          type: 'BUY',
          coin: 'BTC',
          date: new Date('2029-01-15T00:00:00+09:00'),
          amount: 2,
          pricePerUnitKRW: 50_000_000,
          totalKRW: 100_000_000,
        }),
        tx({
          type: 'BUY',
          coin: 'BTC',
          date: new Date('2029-03-15T00:00:00+09:00'),
          amount: 1,
          pricePerUnitKRW: 60_000_000,
          totalKRW: 60_000_000,
        }),
        tx({
          type: 'SELL',
          coin: 'BTC',
          date: new Date('2029-06-01T00:00:00+09:00'),
          amount: 1,
          pricePerUnitKRW: 70_000_000,
          totalKRW: 70_000_000,
        }),
        tx({
          type: 'BUY',
          coin: 'ETH',
          date: new Date('2029-02-15T00:00:00+09:00'),
          amount: 20,
          pricePerUnitKRW: 4_000_000,
          totalKRW: 80_000_000,
        }),
        tx({
          type: 'SELL',
          coin: 'ETH',
          date: new Date('2029-07-01T00:00:00+09:00'),
          amount: 5,
          pricePerUnitKRW: 4_500_000,
          totalKRW: 22_500_000,
        }),
      ],
      year: 2029,
      method: 'totalAverage',
    });
    // 잔량 invariant: BTC 2, ETH 15
    const btcAmount = result.holdingsAfter.BTC?.reduce(
      (s, l) => s + l.amount,
      0,
    );
    const ethAmount = result.holdingsAfter.ETH?.reduce(
      (s, l) => s + l.amount,
      0,
    );
    expect(btcAmount).toBeCloseTo(2, 8);
    expect(ethAmount).toBeCloseTo(15, 8);
  });
});

describe('회귀 시나리오', () => {
  it('의제 50% 코인 단일 매도 — costBasis = totalKRW × 50% (제88조 제4항·제5항)', () => {
    const result = calculateTax({
      transactions: [
        tx({
          type: 'SELL',
          coin: 'OBSCURE',
          date: new Date('2029-06-01T00:00:00+09:00'),
          amount: 1000,
          pricePerUnitKRW: 100_000,
          totalKRW: 100_000_000, // 1억
        }),
      ],
      year: 2029,
      method: 'totalAverage',
      imputedExpenseCoins: new Set(['OBSCURE']),
      imputedExpenseEligibility: new Map([['OBSCURE', { acquiredOn: '2029-01-01', reason: 'outside_vasp_without_records', confirmed: true }]]),
    });
    // 의제 50%: costBasis = 1억 × 50% = 5천만, pnl = 1억 - 5천만 = 5천만
    expect(result.realizedGains).toHaveLength(1);
    expect(result.realizedGains[0].costBasisKRW).toBe(50_000_000);
    expect(result.realizedGains[0].pnlKRW).toBe(50_000_000);
    // 부대비용 불인정 — sellFeeKRW = 0
    expect(result.realizedGains[0].sellFeeKRW).toBe(0);
  });

  it('의제 50% + 평균법 코인 동시 — 통산·세액 정확', () => {
    const result = calculateTax({
      transactions: [
        // BTC 평균법 — 손익 10M
        tx({
          type: 'BUY',
          coin: 'BTC',
          date: new Date('2029-01-15T00:00:00+09:00'),
          amount: 1,
          pricePerUnitKRW: 50_000_000,
          totalKRW: 50_000_000,
        }),
        tx({
          type: 'SELL',
          coin: 'BTC',
          date: new Date('2029-06-01T00:00:00+09:00'),
          amount: 1,
          pricePerUnitKRW: 60_000_000,
          totalKRW: 60_000_000,
        }),
        // ALT 의제 50% — 매도가 20M × 50% = 10M
        tx({
          type: 'SELL',
          coin: 'ALT',
          date: new Date('2029-07-01T00:00:00+09:00'),
          amount: 100,
          pricePerUnitKRW: 200_000,
          totalKRW: 20_000_000,
        }),
      ],
      year: 2029,
      method: 'totalAverage',
      imputedExpenseCoins: new Set(['ALT']),
      imputedExpenseEligibility: new Map([['ALT', { acquiredOn: '2029-01-01', reason: 'outside_vasp_without_records', confirmed: true }]]),
    });
    // 통산 = 10M + 10M = 20M, 과세표준 = 20M - 250만 = 17.5M
    // 소득세 17.5M × 20% = 3.5M, 지방세 17.5M × 2% = 350K, 총 3.85M
    expect(result.netPnLKRW).toBe(20_000_000);
    expect(result.taxableIncomeKRW).toBe(17_500_000);
    expect(result.incomeTaxKRW).toBe(3_500_000);
    expect(result.localTaxKRW).toBe(350_000);
    expect(result.taxAmountKRW).toBe(3_850_000);
  });

  it('부분 매도 후 다음 해 carry → 동일 평균단가 유지', () => {
    // 2029: 매수 2 BTC @ 50M, 매도 1 BTC @ 70M. 잔량 1 BTC, 평균 50M carry-over.
    // 2030: 매수 1 BTC @ 100M, 매도 1 BTC @ 90M.
    //   2030 평균 = (1×50M + 1×100M) / 2 = 75M. 손익 = 90M - 75M = 15M.
    const result2030 = calculateTax({
      transactions: [
        tx({
          type: 'BUY',
          date: new Date('2029-01-15T00:00:00+09:00'),
          amount: 2,
          pricePerUnitKRW: 50_000_000,
          totalKRW: 100_000_000,
        }),
        tx({
          type: 'SELL',
          date: new Date('2029-06-01T00:00:00+09:00'),
          amount: 1,
          pricePerUnitKRW: 70_000_000,
          totalKRW: 70_000_000,
        }),
        tx({
          type: 'BUY',
          date: new Date('2030-02-15T00:00:00+09:00'),
          amount: 1,
          pricePerUnitKRW: 100_000_000,
          totalKRW: 100_000_000,
        }),
        tx({
          type: 'SELL',
          date: new Date('2030-06-01T00:00:00+09:00'),
          amount: 1,
          pricePerUnitKRW: 90_000_000,
          totalKRW: 90_000_000,
        }),
      ],
      year: 2030,
      method: 'totalAverage',
    });
    // 2030 만 결과
    expect(result2030.realizedGains).toHaveLength(1);
    expect(result2030.realizedGains[0].costBasisKRW).toBe(75_000_000);
    expect(result2030.realizedGains[0].pnlKRW).toBe(15_000_000);
  });

  it('손실만 (모든 매도 손실) — 세액 0 + netPnL 음수', () => {
    const result = calculateTax({
      transactions: [
        tx({
          type: 'BUY',
          date: new Date('2029-01-15T00:00:00+09:00'),
          amount: 1,
          pricePerUnitKRW: 100_000_000,
          totalKRW: 100_000_000,
        }),
        tx({
          type: 'SELL',
          date: new Date('2029-06-01T00:00:00+09:00'),
          amount: 1,
          pricePerUnitKRW: 60_000_000,
          totalKRW: 60_000_000,
        }),
      ],
      year: 2029,
      method: 'totalAverage',
    });
    // 손익 = 60M - 100M = -40M (손실)
    expect(result.realizedGains[0].pnlKRW).toBe(-40_000_000);
    expect(result.totalGainKRW).toBe(0);
    expect(result.totalLossKRW).toBe(40_000_000);
    expect(result.netPnLKRW).toBe(-40_000_000);
    // 세액 0 (손실은 공제 없이 0 처리)
    expect(result.taxableIncomeKRW).toBe(0);
    expect(result.taxAmountKRW).toBe(0);
    expect(result.incomeTaxKRW).toBe(0);
    expect(result.localTaxKRW).toBe(0);
  });

  it('대규모 거래 (50건) — perf + 정확성 sanity', () => {
    // 50 BUY @ 평균 50M, 1 SELL 25 BTC @ 70M
    const transactions: UnifiedTransaction[] = [];
    for (let i = 0; i < 50; i++) {
      transactions.push(
        tx({
          type: 'BUY',
          date: new Date(`2029-01-${String((i % 28) + 1).padStart(2, '0')}T00:00:00+09:00`),
          amount: 1,
          pricePerUnitKRW: 50_000_000,
          totalKRW: 50_000_000,
        }),
      );
    }
    transactions.push(
      tx({
        type: 'SELL',
        date: new Date('2029-06-01T00:00:00+09:00'),
        amount: 25,
        pricePerUnitKRW: 70_000_000,
        totalKRW: 1_750_000_000,
      }),
    );
    const start = Date.now();
    const result = calculateTax({
      transactions,
      year: 2029,
      method: 'totalAverage',
    });
    const elapsed = Date.now() - start;
    // perf: 50 거래는 100ms 안에 처리 (충분한 margin)
    expect(elapsed).toBeLessThan(100);
    // 정확성: 평균 50M, 매도 25 → costBasis 1.25B, 손익 0.5B
    expect(result.realizedGains).toHaveLength(1);
    expect(result.realizedGains[0].costBasisKRW).toBe(1_250_000_000);
    expect(result.realizedGains[0].pnlKRW).toBe(500_000_000);
    // 잔량 25 BTC
    const btcAmount = result.holdingsAfter.BTC?.reduce(
      (s, l) => s + l.amount,
      0,
    );
    expect(btcAmount).toBeCloseTo(25, 8);
  });
});

// 2028-06-21 종합 검증 후속 — 감사에서 확인된 정합·견고성 회귀 가드.
describe('감사 후속 회귀 가드 (2028-06-21)', () => {
  // C1: 지방세법 제93조 — 가상자산소득 개인지방소득세 = 과세표준 × 1천분의 20(2%) 직접 적용.
  // 과세표준 직접 세율을 적용한 뒤 국고금 관리법 제47조에 따라 세목별 10원 미만 절사.
  it('세목별 세율 적용 후 10원 미만 납부세액을 버림 (C1)', () => {
    const result = calculateTax({
      transactions: [
        tx({
          type: 'BUY',
          date: new Date('2029-01-10T00:00:00+09:00'),
          coin: 'ETH',
          amount: 1,
          pricePerUnitKRW: 1_000_000,
          totalKRW: 1_000_000,
        }),
        tx({
          type: 'SELL',
          date: new Date('2029-02-10T00:00:00+09:00'),
          coin: 'ETH',
          amount: 1,
          pricePerUnitKRW: 3_500_023,
          totalKRW: 3_500_023,
          feeKRW: 0,
        }),
      ],
      year: 2029,
    });
    // pnl = 3,500,023 − 1,000,000 = 2,500,023 → 과세표준 23
    expect(result.taxableIncomeKRW).toBe(23);
    expect(result.incomeTaxKRW).toBe(0); // 23 × 20% = 4.6원 → 10원 미만 버림
    // §93 직접세율: 23 × 2% = 0.46원 → 10원 미만 버림.
    expect(result.localTaxKRW).toBe(0);
    expect(result.taxAmountKRW).toBe(0);
  });

  // #5: 시행 전 실취득가 매수는 totalKRW(실체결액)로 누적 — 단가×수량 반올림 비대칭 제거.
  it('시행 전 실취득가 매수는 totalKRW 로 누적 (단가×수량 아님) (#5)', () => {
    const result = calculateTax({
      transactions: [
        // 단가×수량 = 100×3 = 300 이지만 실제 체결액 totalKRW = 305
        tx({
          type: 'BUY',
          date: new Date('2028-06-01T00:00:00+09:00'),
          coin: 'XRP',
          amount: 3,
          pricePerUnitKRW: 100,
          totalKRW: 305,
        }),
        tx({
          type: 'SELL',
          date: new Date('2029-03-01T00:00:00+09:00'),
          coin: 'XRP',
          amount: 3,
          pricePerUnitKRW: 200,
          totalKRW: 600,
          feeKRW: 0,
        }),
      ],
      year: 2029,
      // deemedCostPrices 미지정 → 의제 미적용(실취득가)
    });
    // 취득가 = 305(totalKRW), 매도 600 → pnl = 295 (구버전은 단가×수량 300 → 300)
    expect(result.realizedGains[0].costBasisKRW).toBe(305);
    expect(result.realizedGains[0].pnlKRW).toBe(295);
  });

  // 제37조 제5항 의제취득가액 Max — *시가가 채택*(시가 > 실매수가)되면 시가×수량.
  it('의제취득가액 — 시가 > 실매수가면 시가×수량 채택 (#6)', () => {
    const result = calculateTax({
      transactions: [
        // 실매수 단가 40M < 시가 50M → 시가 채택
        tx({
          type: 'BUY',
          date: new Date('2028-06-01T00:00:00+09:00'),
          coin: 'BTC',
          amount: 1,
          pricePerUnitKRW: 40_000_000,
          totalKRW: 40_000_000,
        }),
        tx({
          type: 'SELL',
          date: new Date('2029-06-01T00:00:00+09:00'),
          coin: 'BTC',
          amount: 1,
          pricePerUnitKRW: 80_000_000,
          totalKRW: 80_000_000,
          feeKRW: 0,
        }),
      ],
      year: 2029,
      deemedCostPrices: new Map([['BTC', 50_000_000]]),
    });
    // 취득가 = 시가 50M × 1 = 50M → pnl = 30M
    expect(result.realizedGains[0].costBasisKRW).toBe(50_000_000);
    expect(result.realizedGains[0].pnlKRW).toBe(30_000_000);
  });

  // 제37조 제5항 의제취득가액 Max — *실매수가가 채택*(실가 > 시가)되면 실체결액 totalKRW (단가×수량 아님).
  it('의제취득가액 — 실매수가 > 시가면 실체결액 totalKRW 채택 (#5 의제분기)', () => {
    const result = calculateTax({
      transactions: [
        // 실매수단가 100 > 시가 90 → 실가 채택. 단가×수량 = 300 이지만 실체결액 305 사용.
        tx({
          type: 'BUY',
          date: new Date('2028-06-01T00:00:00+09:00'),
          coin: 'XRP',
          amount: 3,
          pricePerUnitKRW: 100,
          totalKRW: 305,
        }),
        tx({
          type: 'SELL',
          date: new Date('2029-03-01T00:00:00+09:00'),
          coin: 'XRP',
          amount: 3,
          pricePerUnitKRW: 200,
          totalKRW: 600,
          feeKRW: 0,
        }),
      ],
      year: 2029,
      deemedCostPrices: new Map([['XRP', 90]]),
    });
    // 취득가 = 실체결액 305 (단가×수량 300 아님) → pnl = 295
    expect(result.realizedGains[0].costBasisKRW).toBe(305);
    expect(result.realizedGains[0].pnlKRW).toBe(295);
  });

  // #6: 시행 전 매수 시가 누락 → 실취득가 처리 + 경고.
  it('시행 전 매수 시가 누락 시 실취득가 처리 + 경고 (#6)', () => {
    const result = calculateTax({
      transactions: [
        tx({
          type: 'BUY',
          date: new Date('2028-06-01T00:00:00+09:00'),
          coin: 'ETH',
          amount: 1,
          pricePerUnitKRW: 2_000_000,
          totalKRW: 2_000_000,
        }),
        tx({
          type: 'SELL',
          date: new Date('2029-06-01T00:00:00+09:00'),
          coin: 'ETH',
          amount: 1,
          pricePerUnitKRW: 5_000_000,
          totalKRW: 5_000_000,
          feeKRW: 0,
        }),
      ],
      year: 2029,
      deemedCostPrices: new Map(), // ETH 시가 누락
    });
    expect(result.realizedGains[0].costBasisKRW).toBe(2_000_000);
    expect(result.realizedGains[0].pnlKRW).toBe(3_000_000);
    expect(result.warnings.some((w) => w.includes('시가 누락'))).toBe(true);
  });

  // #6: 순손실 연도는 과세표준·세액 모두 0 (신고 여부는 거래내역만으로 판단하지 않음).
  it('순손실 연도는 과세표준·세액 모두 0 (#6)', () => {
    const result = calculateTax({
      transactions: [
        tx({
          type: 'BUY',
          date: new Date('2029-01-10T00:00:00+09:00'),
          coin: 'BTC',
          amount: 1,
          pricePerUnitKRW: 50_000_000,
          totalKRW: 50_000_000,
        }),
        tx({
          type: 'SELL',
          date: new Date('2029-06-10T00:00:00+09:00'),
          coin: 'BTC',
          amount: 1,
          pricePerUnitKRW: 30_000_000,
          totalKRW: 30_000_000,
          feeKRW: 0,
        }),
      ],
      year: 2029,
    });
    expect(result.netPnLKRW).toBe(-20_000_000);
    expect(result.taxableIncomeKRW).toBe(0);
    expect(result.incomeTaxKRW).toBe(0);
    expect(result.localTaxKRW).toBe(0);
    expect(result.taxAmountKRW).toBe(0);
  });
});
