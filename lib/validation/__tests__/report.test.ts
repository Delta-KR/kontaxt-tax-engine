import { describe, expect, it } from 'vitest';
import { reportRequestSchema } from '../report';

// 테스트 입력을 unknown으로 받아 partial mutation을 허용 (강한 타입 추론으로 인한 never[] 회피).
function validBody(): Record<string, unknown> {
  return {
    year: 2027,
    result: {
      year: 2027,
      totalGainKRW: 10_000_000,
      totalLossKRW: -2_000_000,
      netPnLKRW: 8_000_000,
      deductionKRW: 2_500_000,
      taxableIncomeKRW: 5_500_000,
      taxAmountKRW: 1_210_000,
      incomeTaxKRW: 1_100_000,
      localTaxKRW: 110_000,
      realizedGains: [] as unknown[],
      holdingsAfter: {} as Record<string, unknown>,
      summary: [] as unknown[],
      warnings: [] as unknown[],
    } as Record<string, unknown>,
    transactions: [] as unknown[],
  };
}

describe('reportRequestSchema', () => {
  it('accepts a minimal valid payload', () => {
    const r = reportRequestSchema.safeParse(validBody());
    expect(r.success).toBe(true);
  });

  // z.object 는 모르는 키를 지운다. 연도별 요약이 검증을 거치며 사라지지 않는지 본다.
  it('다년 carryover 필드(yearSummaries)를 보존', () => {
    const body = validBody();
    const yearSummaries = [
      {
        year: 2027,
        netPnLKRW: 8_000_000,
        taxableKRW: 5_500_000,
        taxKRW: 1_210_000,
        transactionCount: 42,
      },
      {
        year: 2028,
        netPnLKRW: -1_000_000,
        taxableKRW: 0,
        taxKRW: 0,
        transactionCount: 7,
      },
    ];
    Object.assign(body.result as Record<string, unknown>, { yearSummaries });
    const r = reportRequestSchema.safeParse(body);
    expect(r.success).toBe(true);
    if (r.success) {
      expect(r.data.result.yearSummaries).toEqual(yearSummaries);
    }
  });

  it('rejects yearSummaries length > 20', () => {
    const body = validBody();
    (body.result as Record<string, unknown>).yearSummaries = Array.from(
      { length: 21 },
      (_, i) => ({
        year: 2027,
        netPnLKRW: i,
        taxableKRW: 0,
        taxKRW: 0,
        transactionCount: 0,
      }),
    );
    expect(reportRequestSchema.safeParse(body).success).toBe(false);
  });

  it('rejects NaN money', () => {
    const body = validBody();
    (body.result as Record<string, unknown>).totalGainKRW = Number.NaN;
    expect(reportRequestSchema.safeParse(body).success).toBe(false);
  });

  it('rejects Infinity', () => {
    const body = validBody();
    (body.result as Record<string, unknown>).taxAmountKRW = Number.POSITIVE_INFINITY;
    expect(reportRequestSchema.safeParse(body).success).toBe(false);
  });

  it('rejects summary length > 500', () => {
    const body = validBody();
    (body.result as Record<string, unknown>).summary = Array.from(
      { length: 501 },
      (_, i) => ({
        coin: `C${i}`,
        totalBuyKRW: 0,
        totalSellKRW: 0,
        realizedPnLKRW: 0,
        totalFeeKRW: 0,
        transactionCount: 0,
      }),
    );
    expect(reportRequestSchema.safeParse(body).success).toBe(false);
  });

  it('rejects transactions length > 10000', () => {
    const body = validBody();
    body.transactions = Array.from({ length: 10_001 }, (_, i) => ({
      id: String(i),
      date: '2027-01-01T00:00:00+09:00',
      type: 'BUY',
      coin: 'BTC',
      amount: 1,
      pricePerUnitKRW: 1,
      totalKRW: 1,
      feeKRW: 0,
      exchange: 'X',
      originalCurrency: 'KRW',
    }));
    expect(reportRequestSchema.safeParse(body).success).toBe(false);
  });

  it('rejects coin name longer than 16 chars', () => {
    const body = validBody();
    (body.result as Record<string, unknown>).summary = [
      {
        coin: 'VERYLONGCOINNAME12345',
        totalBuyKRW: 0,
        totalSellKRW: 0,
        realizedPnLKRW: 0,
        totalFeeKRW: 0,
        transactionCount: 0,
      },
    ];
    expect(reportRequestSchema.safeParse(body).success).toBe(false);
  });

  it('rejects coin name with disallowed characters', () => {
    const body = validBody();
    (body.result as Record<string, unknown>).summary = [
      {
        coin: 'BTC<script>',
        totalBuyKRW: 0,
        totalSellKRW: 0,
        realizedPnLKRW: 0,
        totalFeeKRW: 0,
        transactionCount: 0,
      },
    ];
    expect(reportRequestSchema.safeParse(body).success).toBe(false);
  });

  // 파서 입력 위생(calculate.ts coinName = /^[A-Za-z0-9]+$/)과
  // wire 스키마를 정합. `_`·`-` 는 FAKE_COIN·UNKNOWN-123 같은 가짜 티커 주입 통로라 차단.
  it('rejects coin name with underscore or hyphen', () => {
    for (const fake of ['FAKE_COIN', 'UNKNOWN-123', 'BTC-PERP']) {
      const body = validBody();
      (body.result as Record<string, unknown>).summary = [
        {
          coin: fake,
          totalBuyKRW: 0,
          totalSellKRW: 0,
          realizedPnLKRW: 0,
          totalFeeKRW: 0,
          transactionCount: 0,
        },
      ];
      expect(reportRequestSchema.safeParse(body).success).toBe(false);
    }
  });

  // 선행 숫자 티커(1000FLOKI 등)는 영숫자라 계속 허용 — 정합 후 boundary 회귀 방지.
  it('accepts coin ticker with leading digits', () => {
    const body = validBody();
    (body.result as Record<string, unknown>).summary = [
      {
        coin: '1000FLOKI',
        totalBuyKRW: 0,
        totalSellKRW: 0,
        realizedPnLKRW: 0,
        totalFeeKRW: 0,
        transactionCount: 0,
      },
    ];
    expect(reportRequestSchema.safeParse(body).success).toBe(true);
  });

  it('rejects holdingsAfter with more than 500 coin keys', () => {
    const body = validBody();
    const big: Record<string, unknown[]> = {};
    for (let i = 0; i < 501; i++) big[`C${i}`] = [];
    (body.result as Record<string, unknown>).holdingsAfter = big;
    expect(reportRequestSchema.safeParse(body).success).toBe(false);
  });

  it('rejects malformed ISO date in transactions', () => {
    const body = validBody();
    body.transactions = [
      {
        id: '1',
        date: '2027-01-01',
        type: 'BUY',
        coin: 'BTC',
        amount: 1,
        pricePerUnitKRW: 1,
        totalKRW: 1,
        feeKRW: 0,
        exchange: 'X',
        originalCurrency: 'KRW',
      },
    ];
    expect(reportRequestSchema.safeParse(body).success).toBe(false);
  });

  it('accepts prior supported years and rejects out-of-range values', () => {
    const body = validBody();
    body.year = 2019;
    expect(reportRequestSchema.safeParse(body).success).toBe(false);
    for (const year of [2031, 2032]) {
      body.year = year;
      (body.result as Record<string, unknown>).year = year;
      expect(reportRequestSchema.safeParse(body).success).toBe(true);
    }
    body.year = 9999;
    expect(reportRequestSchema.safeParse(body).success).toBe(false);
  });

  it('rejects fractional transactionCount', () => {
    const body = validBody();
    (body.result as Record<string, unknown>).summary = [
      {
        coin: 'BTC',
        totalBuyKRW: 0,
        totalSellKRW: 0,
        realizedPnLKRW: 0,
        totalFeeKRW: 0,
        transactionCount: 1.5,
      },
    ];
    expect(reportRequestSchema.safeParse(body).success).toBe(false);
  });
});
