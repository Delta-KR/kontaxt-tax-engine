import { describe, expect, it } from 'vitest';
import { calculateTax } from '../tax-calculator';
import { VERIFY_SCENARIOS, type Scenario, type ScenarioExpected } from '@/lib/legal-review/scenarios';

// 세무사 검증 패키지 v0.1 회귀 — VERIFY_SCENARIOS(단일 소스) 를 실제 엔진으로 재계산해
// expected 와 일치하는지 자동 검증. 문서와 시험이 같은 데이터를 봐서
// drift 를 즉시 감지한다.

function assertExpected(
  scenario: Scenario,
  year: number,
  expected: ScenarioExpected,
) {
  const result = calculateTax({ ...scenario.input, year, confirmedLosses: scenario.extraRuns?.find(run => run.year === year)?.confirmedLosses });

  if (expected.realizedGainCount !== undefined) {
    expect(result.realizedGains).toHaveLength(expected.realizedGainCount);
  }
  if (expected.realizedPnLs !== undefined) {
    const pnls = result.realizedGains
      .map((g) => g.pnlKRW)
      .sort((a, b) => a - b);
    expect(pnls).toEqual(expected.realizedPnLs);
  }
  if (expected.netPnLKRW !== undefined) {
    expect(result.netPnLKRW).toBe(expected.netPnLKRW);
  }
  if (expected.lossDeductionKRW !== undefined) {
    expect(result.lossDeductionKRW).toBe(expected.lossDeductionKRW);
  }
  if (expected.taxableIncomeKRW !== undefined) {
    expect(result.taxableIncomeKRW).toBe(expected.taxableIncomeKRW);
  }
  if (expected.incomeTaxKRW !== undefined) {
    expect(result.incomeTaxKRW).toBe(expected.incomeTaxKRW);
  }
  if (expected.localTaxKRW !== undefined) {
    expect(result.localTaxKRW).toBe(expected.localTaxKRW);
  }
  if (expected.taxAmountKRW !== undefined) {
    expect(result.taxAmountKRW).toBe(expected.taxAmountKRW);
  }
  if (expected.hasOrphanWarning !== undefined) {
    // 매도 수량 > 보유량 orphan 경고 문자열은 tax-calculator 가 '보유량보다 많아요' 로 emit.
    const hit = result.warnings.some((w) => w.includes('보유량보다 많아요'));
    expect(hit).toBe(expected.hasOrphanWarning);
  }
}

describe('legal-review scenarios — 단일 소스(VERIFY_SCENARIOS) 회귀', () => {
  it('시나리오 10건 모두 정의돼 있어요', () => {
    expect(VERIFY_SCENARIOS).toHaveLength(10);
    // slug 중복·no 중복 없음(라우팅·anchor 무결성).
    const slugs = new Set(VERIFY_SCENARIOS.map((s) => s.slug));
    const nos = new Set(VERIFY_SCENARIOS.map((s) => s.no));
    expect(slugs.size).toBe(10);
    expect(nos.size).toBe(10);
  });

  for (const scenario of VERIFY_SCENARIOS) {
    describe(`#${scenario.no} ${scenario.title}`, () => {
      it('primary run — expected 값과 정확히 일치', () => {
        assertExpected(scenario, scenario.input.year, scenario.expected);
      });

      for (const extra of scenario.extraRuns ?? []) {
        it(`year=${extra.year} sub-run — expected 값과 정확히 일치`, () => {
          assertExpected(scenario, extra.year, extra.expected);
        });
      }
    });
  }
});
