// 계산 예제 10건. legal-review-scenarios.test.ts 가 같은 데이터를 엔진으로 다시 계산해 expected 와 맞는지 본다.
// 사람이 읽는 정리는 docs/examples.md 에 있다. 모든 거래는 지어낸 것이다.

import type { UnifiedTransaction } from '@/lib/engine/types';
import type { TaxCalculatorInput } from '@/lib/engine/tax-calculator';

// 검증 대상 값 — 시나리오별 selection subset.
// realizedPnLs 는 정렬 순서 무관 검증을 위해 오름차순 정렬한 배열.
export interface ScenarioExpected {
  realizedGainCount?: number;
  realizedPnLs?: number[]; // 정렬된 pnl 배열
  netPnLKRW?: number;
  lossDeductionKRW?: number;
  taxableIncomeKRW?: number;
  incomeTaxKRW?: number;
  localTaxKRW?: number;
  taxAmountKRW?: number;
  hasOrphanWarning?: boolean; // 매도 수량 > 보유량 경고 유무
}

export interface Scenario {
  slug: string; // URL·anchor: '01-basic-buy-sell'
  no: number; // 1~10
  title: string; // '단일 거래소 단순 매수·매도'
  summary: string; // 한 줄 소개 (해요체·마침표·! 금지)
  checkpoint: string; // 검증 포인트 (해요체·마침표·! 금지)
  articles: string[]; // 적용 조문 (legal-basis 인용 형식과 정합)
  input: TaxCalculatorInput;
  expected: ScenarioExpected;
  // 다년 시나리오는 여러 년도별 sub-run 을 검증한다.
  extraRuns?: Array<{ year: number; confirmedLosses?: TaxCalculatorInput['confirmedLosses']; expected: ScenarioExpected }>;
}

// 기본 tx factory — 필수 필드 채우고 override 병합.
// 참고: id 는 정렬·매칭에 영향 없어 결정론적 slug 로 부여(테스트·페이지 hydration 일치).
function tx(seq: number, overrides: Partial<UnifiedTransaction>): UnifiedTransaction {
  return {
    id: `verify-${seq}`,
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

// ─────────────────────────────────────────────────────────────────
// 시나리오 #1 — 단일 거래소 단순 매수·매도 (BTC)
// ─────────────────────────────────────────────────────────────────
const scenario1: Scenario = {
  slug: '01-basic-buy-sell',
  no: 1,
  title: '단일 거래소 단순 매수·매도',
  summary: '거주자 1명이 Upbit 단일 계좌에서 BTC 만 매수·매도한 가장 단순한 케이스예요.',
  checkpoint: '거주자 총평균법 단가 산출과 분할 매도, 매수·매도 수수료 처리가 정확한지 검증해요.',
  articles: [
    '소득세법 시행령 제88조 제1항',
    '시행령 제92조 제2항 제4호',
    '소득세법 제64조의3 제2항',
    '지방세법 제93조',
  ],
  input: {
    transactions: [
      tx(101, { date: new Date('2029-01-15T10:30:00+09:00'), type: 'BUY',  amount: 0.10, pricePerUnitKRW: 50_000_000, totalKRW: 5_000_000, feeKRW: 5_000 }),
      tx(102, { date: new Date('2029-03-20T14:15:00+09:00'), type: 'BUY',  amount: 0.05, pricePerUnitKRW: 60_000_000, totalKRW: 3_000_000, feeKRW: 3_000 }),
      tx(103, { date: new Date('2029-06-10T09:45:00+09:00'), type: 'BUY',  amount: 0.05, pricePerUnitKRW: 70_000_000, totalKRW: 3_500_000, feeKRW: 3_500 }),
      tx(104, { date: new Date('2029-09-15T16:20:00+09:00'), type: 'SELL', amount: 0.10, pricePerUnitKRW: 80_000_000, totalKRW: 8_000_000, feeKRW: 8_000 }),
      tx(105, { date: new Date('2029-11-30T11:00:00+09:00'), type: 'SELL', amount: 0.05, pricePerUnitKRW: 90_000_000, totalKRW: 4_500_000, feeKRW: 4_500 }),
    ],
    year: 2029,
    method: 'totalAverage',
  },
  expected: {
    realizedGainCount: 2,
    realizedPnLs: [1_617_625, 2_236_250],
    netPnLKRW: 3_853_875,
    taxableIncomeKRW: 1_353_875,
    incomeTaxKRW: 270_770,
    localTaxKRW: 27_070,
    taxAmountKRW: 297_840,
  },
};

// ─────────────────────────────────────────────────────────────────
// 시나리오 #2 — 필요경비 의제 50% (BTC 일반 + ETH 의제)
// ─────────────────────────────────────────────────────────────────
const scenario2: Scenario = {
  slug: '02-imputed-expense',
  no: 2,
  title: '필요경비 의제 50% 적용',
  summary: 'ETH에 2029년 1월 1일 이후 취득과 법정 확인곤란 사유 등 적용 요건이 충족됐다고 가정하고, 필요경비 의제 50% 산식을 검산해요.',
  checkpoint: '사업자 미경유 취득으로 장부·증명서류에서 실제 취득가액을 확인할 수 없거나 국세청 고시 사유가 있다는 전제예요. ETH 매수행의 가격·거래소는 산식 비교용 가상 입력이며, 요건을 입증하는 자료가 아니에요. 같은 종류 전체에 50%를 적용하고 부대비용을 더하지 않는지 확인해요. 실제 납세자의 적용 자격을 판정하는 검증은 아니에요.',
  articles: [
    '소득세법 제37조 제6항',
    '시행령 제88조 제4항 · 제88조 제5항',
    '시행령 제88조 제1항',
    '제64조의3 제2항',
  ],
  input: {
    transactions: [
      tx(201, { date: new Date('2029-01-15T10:30:00+09:00'), type: 'BUY',  coin: 'BTC', amount: 0.10, pricePerUnitKRW: 50_000_000, totalKRW:  5_000_000, feeKRW: 5_000 }),
      tx(202, { date: new Date('2029-02-10T11:00:00+09:00'), type: 'BUY',  coin: 'ETH', amount: 1,    pricePerUnitKRW:  4_000_000, totalKRW:  4_000_000, feeKRW: 4_000 }),
      tx(203, { date: new Date('2029-03-20T14:15:00+09:00'), type: 'BUY',  coin: 'BTC', amount: 0.05, pricePerUnitKRW: 60_000_000, totalKRW:  3_000_000, feeKRW: 3_000 }),
      tx(204, { date: new Date('2029-05-15T09:00:00+09:00'), type: 'BUY',  coin: 'ETH', amount: 2,    pricePerUnitKRW:  5_000_000, totalKRW: 10_000_000, feeKRW: 10_000 }),
      tx(205, { date: new Date('2029-07-10T16:20:00+09:00'), type: 'SELL', coin: 'BTC', amount: 0.10, pricePerUnitKRW: 80_000_000, totalKRW:  8_000_000, feeKRW: 8_000 }),
      tx(206, { date: new Date('2029-09-20T11:00:00+09:00'), type: 'SELL', coin: 'ETH', amount: 2,    pricePerUnitKRW:  6_000_000, totalKRW: 12_000_000, feeKRW: 12_000 }),
      tx(207, { date: new Date('2029-11-15T13:30:00+09:00'), type: 'SELL', coin: 'ETH', amount: 1,    pricePerUnitKRW:  7_000_000, totalKRW:  7_000_000, feeKRW: 7_000 }),
    ],
    year: 2029,
    method: 'totalAverage',
    imputedExpenseCoins: new Set(['ETH']),
    imputedExpenseEligibility: new Map([
      ['ETH', { acquiredOn: '2029-02-10', reason: 'outside_vasp_without_records', confirmed: true }],
    ]),
  },
  expected: {
    realizedGainCount: 3,
    realizedPnLs: [2_653_333, 3_500_000, 6_000_000],
    netPnLKRW: 12_153_333,
    taxableIncomeKRW: 9_653_333,
    incomeTaxKRW: 1_930_660,
    localTaxKRW: 193_060,
    taxAmountKRW: 2_123_720,
  },
};

// ─────────────────────────────────────────────────────────────────
// 시나리오 #3 — 시행 전 보유분 의제취득가액
// ─────────────────────────────────────────────────────────────────
const scenario3: Scenario = {
  slug: '03-deemed-cost',
  no: 3,
  title: '시행 전 보유분 의제취득가액',
  summary: '2029-01-01 전 매수분은 Max(2028-12-31 시가, 실제취득가액) 을 취득가로 봐요.',
  checkpoint: '시행 전 매수의 의제취득가액이 총평균법 평균단가에 정확히 반영되는지 검증해요.',
  articles: [
    '소득세법 제37조 제5항',
    '시행령 제88조 제2항',
    '시행령 제88조 제1항',
    '제64조의3 제2항',
  ],
  input: {
    transactions: [
      tx(301, { date: new Date('2028-03-15T10:30:00+09:00'), type: 'BUY',  amount: 0.10, pricePerUnitKRW: 40_000_000, totalKRW: 4_000_000, feeKRW: 4_000 }),
      tx(302, { date: new Date('2028-09-20T14:15:00+09:00'), type: 'BUY',  amount: 0.05, pricePerUnitKRW: 50_000_000, totalKRW: 2_500_000, feeKRW: 2_500 }),
      tx(303, { date: new Date('2029-02-15T09:00:00+09:00'), type: 'BUY',  amount: 0.05, pricePerUnitKRW: 70_000_000, totalKRW: 3_500_000, feeKRW: 3_500 }),
      tx(304, { date: new Date('2029-08-10T16:20:00+09:00'), type: 'SELL', amount: 0.10, pricePerUnitKRW: 80_000_000, totalKRW: 8_000_000, feeKRW: 8_000 }),
      tx(305, { date: new Date('2029-12-15T11:00:00+09:00'), type: 'SELL', amount: 0.05, pricePerUnitKRW: 90_000_000, totalKRW: 4_500_000, feeKRW: 4_500 }),
    ],
    year: 2029,
    method: 'totalAverage',
    deemedCostPrices: new Map([['BTC', 60_000_000]]),
  },
  expected: {
    realizedGainCount: 2,
    realizedPnLs: [1_368_000, 1_737_000],
    netPnLKRW: 3_105_000,
    taxableIncomeKRW: 605_000,
    incomeTaxKRW: 121_000,
    localTaxKRW: 12_100,
    taxAmountKRW: 133_100,
  },
};

// ─────────────────────────────────────────────────────────────────
// 시나리오 #4 — 해외 거래소 USDT 거래 (KRW 환산 후)
// ─────────────────────────────────────────────────────────────────
const scenario4: Scenario = {
  slug: '04-fx-conversion',
  no: 4,
  title: '해외 거래소 일별 환율 환산',
  summary: 'Binance USDT 매매를 파서 단계에서 KRW 로 환산한 뒤 총평균법을 적용해요.',
  checkpoint: 'KRW 환산 값이 그대로 총평균 단가에 흡수되는지, 라운딩이 정확한지 봐요.',
  articles: [
    '소득세법 시행령 제88조 제3항',
    '시행령 제88조 제1항',
    '제64조의3 제2항',
  ],
  input: {
    transactions: [
      tx(401, { date: new Date('2029-02-10T10:30:00+09:00'), type: 'BUY',  amount: 0.10, pricePerUnitKRW: 52_000_000, totalKRW: 5_200_000, feeKRW: 5_200, exchange: 'Binance', originalCurrency: 'USDT' }),
      tx(402, { date: new Date('2029-06-15T14:15:00+09:00'), type: 'BUY',  amount: 0.05, pricePerUnitKRW: 67_500_000, totalKRW: 3_375_000, feeKRW: 3_375, exchange: 'Binance', originalCurrency: 'USDT' }),
      tx(403, { date: new Date('2029-10-20T16:20:00+09:00'), type: 'SELL', amount: 0.10, pricePerUnitKRW: 98_000_000, totalKRW: 9_800_000, feeKRW: 9_800, exchange: 'Binance', originalCurrency: 'USDT' }),
    ],
    year: 2029,
    method: 'totalAverage',
  },
  expected: {
    realizedGainCount: 1,
    realizedPnLs: [4_067_817],
    netPnLKRW: 4_067_817,
    taxableIncomeKRW: 1_567_817,
    incomeTaxKRW: 313_560,
    localTaxKRW: 31_350,
    taxAmountKRW: 344_910,
  },
};

// ─────────────────────────────────────────────────────────────────
// 시나리오 #5. 신고가 확인된 결손금의 연도별 공제와 잔액.
const scenario5Txs: UnifiedTransaction[] = [
  tx(501, { date: new Date('2029-03-15T10:00:00+09:00'), type: 'BUY',  amount: 0.10, pricePerUnitKRW:  80_000_000, totalKRW:  8_000_000, feeKRW: 8_000 }),
  tx(502, { date: new Date('2029-10-20T10:00:00+09:00'), type: 'SELL', amount: 0.10, pricePerUnitKRW:  50_000_000, totalKRW:  5_000_000, feeKRW: 5_000 }),
  tx(503, { date: new Date('2030-04-10T10:00:00+09:00'), type: 'BUY',  amount: 0.05, pricePerUnitKRW:  70_000_000, totalKRW:  3_500_000, feeKRW: 3_500 }),
  tx(504, { date: new Date('2030-11-15T10:00:00+09:00'), type: 'SELL', amount: 0.05, pricePerUnitKRW: 100_000_000, totalKRW:  5_000_000, feeKRW: 5_000 }),
  tx(505, { date: new Date('2031-05-20T10:00:00+09:00'), type: 'BUY',  amount: 0.05, pricePerUnitKRW:  60_000_000, totalKRW:  3_000_000, feeKRW: 3_000 }),
  tx(506, { date: new Date('2031-12-10T10:00:00+09:00'), type: 'SELL', amount: 0.05, pricePerUnitKRW: 200_000_000, totalKRW: 10_000_000, feeKRW: 10_000 }),
];
const scenario5: Scenario = {
  slug: '05-carry-over',
  no: 5,
  title: '신고한 가상자산결손금의 3년 이월공제',
  summary: '2029년 결손금 301만 3천원을 신고한 경우를 가정해요. 2030년 소득 149만 1,500원을 공제한 뒤 남은 152만 1,500원만 2031년 소득에서 빼요.',
  checkpoint: '신고·결정 등으로 확인된 미공제 잔액만 다음 3년간 발생 순서대로 소득 한도까지 차감하고, 이후 연 250만원을 공제하는지 확인해요.',
  articles: ['소득세법 제46조의3·제70조', '소득세법 제64조의3 제2항'],
  input: {
    transactions: scenario5Txs,
    year: 2029,
    method: 'totalAverage',
  },
  expected: {
    realizedGainCount: 1,
    realizedPnLs: [-3_013_000],
    netPnLKRW: -3_013_000,
  },
  extraRuns: [
    {
      year: 2030,
      confirmedLosses: [{ year: 2029, amountKRW: 3_013_000 }],
      expected: {
        lossDeductionKRW: 1_491_500,
        taxableIncomeKRW: 0,
        realizedGainCount: 1,
        realizedPnLs: [1_491_500],
        netPnLKRW: 1_491_500,
      },
    },
    {
      year: 2031,
      confirmedLosses: [{ year: 2029, amountKRW: 1_521_500 }],
      expected: {
        lossDeductionKRW: 1_521_500,
        taxableIncomeKRW: 2_965_500,
        taxAmountKRW: 652_410,
        realizedGainCount: 1,
        realizedPnLs: [6_987_000],
        netPnLKRW: 6_987_000,
      },
    },
  ],
};

// ─────────────────────────────────────────────────────────────────
// 시나리오 #6 — 다거래소 + orphan 매도 (Upbit BUY + Bithumb 누락 매도)
// ─────────────────────────────────────────────────────────────────
const scenario6: Scenario = {
  slug: '06-multi-exchange-orphan',
  no: 6,
  title: '다거래소 + 누락 매도(orphan)',
  summary: '한 거래소 매도의 원본 매수분이 파일에 없을 때(파일 누락) 어떻게 처리되는지 보여줘요.',
  checkpoint: '거주자별 통합 평균단가가 다른 거래소 매도에 적용되고, orphan 매도는 수수료 손실만 남기며 경고를 띄우는지 확인해요.',
  articles: [
    '소득세법 시행령 제88조 제1항',
    '제64조의3 제2항',
  ],
  input: {
    transactions: [
      tx(601, { date: new Date('2029-02-15T10:30:00+09:00'), type: 'BUY',  amount: 0.10, pricePerUnitKRW: 50_000_000, totalKRW: 5_000_000, feeKRW: 5_000, exchange: 'Upbit' }),
      tx(602, { date: new Date('2029-05-20T14:15:00+09:00'), type: 'SELL', amount: 0.10, pricePerUnitKRW: 80_000_000, totalKRW: 8_000_000, feeKRW: 8_000, exchange: 'Upbit' }),
      tx(603, { date: new Date('2029-08-10T16:20:00+09:00'), type: 'SELL', amount: 0.05, pricePerUnitKRW: 90_000_000, totalKRW: 4_500_000, feeKRW: 4_500, exchange: 'Bithumb' }),
    ],
    year: 2029,
    method: 'totalAverage',
  },
  expected: {
    realizedGainCount: 2,
    realizedPnLs: [-4_500, 2_987_000],
    netPnLKRW: 2_982_500,
    taxableIncomeKRW: 482_500,
    incomeTaxKRW: 96_500,
    localTaxKRW: 9_650,
    taxAmountKRW: 106_150,
    hasOrphanWarning: true,
  },
};

// ─────────────────────────────────────────────────────────────────
// 시나리오 #7 — KST 경계 거래 (시행 전·후 판정)
// ─────────────────────────────────────────────────────────────────
const scenario7: Scenario = {
  slug: '07-kst-boundary',
  no: 7,
  title: 'KST 기준 시행일 경계',
  summary: '2028-12-31 23:30 KST 매수는 시행 전, 2029-01-01 00:30 KST 매수는 시행 후로 판정해요.',
  checkpoint: 'UTC 가 아닌 KST 를 기준으로 시행 전(의제취득가액)·시행 후(실가) 를 정확히 나누는지 봐요.',
  articles: [
    '소득세법 제37조 제5항',
    '시행령 제88조 제2항 · 제88조 제1항',
    '제64조의3 제2항',
    '부칙 (시행일 2029-01-01, KST 기준)',
  ],
  input: {
    transactions: [
      // KST 2028-12-31 23:30 = UTC 2028-12-31 14:30 → 시행 전
      tx(701, { date: new Date('2028-12-31T23:30:00+09:00'), type: 'BUY',  amount: 0.05, pricePerUnitKRW:  50_000_000, totalKRW:  2_500_000, feeKRW: 5_000 }),
      // KST 2029-01-01 00:30 = UTC 2028-12-31 15:30 → 시행 후
      tx(702, { date: new Date('2029-01-01T00:30:00+09:00'), type: 'BUY',  amount: 0.05, pricePerUnitKRW:  55_000_000, totalKRW:  2_750_000, feeKRW: 5_500 }),
      tx(703, { date: new Date('2029-06-15T14:00:00+09:00'), type: 'SELL', amount: 0.10, pricePerUnitKRW: 100_000_000, totalKRW: 10_000_000, feeKRW: 10_000 }),
    ],
    year: 2029,
    method: 'totalAverage',
    deemedCostPrices: new Map([['BTC', 60_000_000]]),
  },
  expected: {
    realizedGainCount: 1,
    realizedPnLs: [4_229_500],
    netPnLKRW: 4_229_500,
    taxableIncomeKRW: 1_729_500,
    incomeTaxKRW: 345_900,
    localTaxKRW: 34_590,
    taxAmountKRW: 380_490,
  },
};

// ─────────────────────────────────────────────────────────────────
// 시나리오 #8 — 동일 timestamp 5건 합산
// ─────────────────────────────────────────────────────────────────
const scenario8SameTime = new Date('2029-03-10T14:00:00+09:00');
const scenario8: Scenario = {
  slug: '08-same-timestamp',
  no: 8,
  title: '동일 timestamp 여러 건 합산',
  summary: '같은 시각에 체결된 매수 5건을 합산한 평균 단가로 계산해요.',
  checkpoint: '공개된 입력 순서에서 총평균 단가와 계산 결과가 예상값과 일치하는지 확인해요.',
  articles: [
    '소득세법 시행령 제88조 제1항',
    '제64조의3 제2항',
  ],
  input: {
    transactions: [
      tx(801, { date: scenario8SameTime, type: 'BUY', amount: 0.02, pricePerUnitKRW: 50_000_000, totalKRW: 1_000_000, feeKRW: 1_000 }),
      tx(802, { date: scenario8SameTime, type: 'BUY', amount: 0.02, pricePerUnitKRW: 51_000_000, totalKRW: 1_020_000, feeKRW: 1_000 }),
      tx(803, { date: scenario8SameTime, type: 'BUY', amount: 0.02, pricePerUnitKRW: 52_000_000, totalKRW: 1_040_000, feeKRW: 1_000 }),
      tx(804, { date: scenario8SameTime, type: 'BUY', amount: 0.02, pricePerUnitKRW: 53_000_000, totalKRW: 1_060_000, feeKRW: 1_000 }),
      tx(805, { date: scenario8SameTime, type: 'BUY', amount: 0.02, pricePerUnitKRW: 54_000_000, totalKRW: 1_080_000, feeKRW: 1_000 }),
      tx(806, { date: new Date('2029-10-15T11:00:00+09:00'), type: 'SELL', amount: 0.10, pricePerUnitKRW: 150_000_000, totalKRW: 15_000_000, feeKRW: 15_000 }),
    ],
    year: 2029,
    method: 'totalAverage',
  },
  expected: {
    realizedGainCount: 1,
    realizedPnLs: [9_780_000],
    netPnLKRW: 9_780_000,
    taxableIncomeKRW: 7_280_000,
    incomeTaxKRW: 1_456_000,
    localTaxKRW: 145_600,
    taxAmountKRW: 1_601_600,
  },
};

// ─────────────────────────────────────────────────────────────────
// 시나리오 #9 — 거래소 간 이동 (통합 평균)
// ─────────────────────────────────────────────────────────────────
const scenario9: Scenario = {
  slug: '09-cross-exchange-transfer',
  no: 9,
  title: '거래소 간 이동 후 매도',
  summary: 'Upbit 에서 매수한 BTC 를 Bithumb 으로 옮겨 매도해도 거주자별 통합 평균으로 계산돼요.',
  checkpoint: '거래소가 달라져도 거주자별 총평균 단가 하나가 매도에 그대로 적용되는지 검증해요.',
  articles: [
    '소득세법 시행령 제88조 제1항',
    '제92조 제2항 제4호 (거주자별 계산단위)',
    '제64조의3 제2항',
  ],
  input: {
    transactions: [
      tx(901, { date: new Date('2029-02-15T10:30:00+09:00'), type: 'BUY',  amount: 0.10, pricePerUnitKRW: 50_000_000, totalKRW: 5_000_000, feeKRW: 5_000, exchange: 'Upbit' }),
      // transfer 라인은 input 에 없음 (파서가 자동 제외).
      tx(902, { date: new Date('2029-08-10T16:20:00+09:00'), type: 'SELL', amount: 0.10, pricePerUnitKRW: 80_000_000, totalKRW: 8_000_000, feeKRW: 8_000, exchange: 'Bithumb' }),
    ],
    year: 2029,
    method: 'totalAverage',
  },
  expected: {
    realizedGainCount: 1,
    realizedPnLs: [2_987_000],
    netPnLKRW: 2_987_000,
    taxableIncomeKRW: 487_000,
    incomeTaxKRW: 97_400,
    localTaxKRW: 9_740,
    taxAmountKRW: 107_140,
  },
};

// ─────────────────────────────────────────────────────────────────
// 시나리오 #10 — 다중 처리 mix (BTC 시행전+실가 · ETH·DOGE 의제 50%)
// ─────────────────────────────────────────────────────────────────
const scenario10: Scenario = {
  slug: '10-mixed-treatment',
  no: 10,
  title: '의제취득가액 + 필요경비 의제 mix',
  summary: 'ETH·DOGE에 2029년 1월 1일 이후 취득과 법정 확인곤란 사유 등 적용 요건이 충족됐다고 가정해요. BTC의 의제취득가액과 다른 코인의 필요경비 의제 50% 산식을 함께 검산해요.',
  checkpoint: 'ETH·DOGE는 사업자 미경유 취득으로 장부·증명서류에서 실제 취득가액을 확인할 수 없거나 국세청 고시 사유가 있다는 전제예요. 해당 매수행의 가격·거래소는 산식 비교용 가상 입력이며, 요건을 입증하는 자료가 아니에요. 같은 종류 전체에 50%를 적용하고 부대비용을 더하지 않는지 확인해요. 실제 납세자의 적용 자격을 판정하는 검증은 아니에요.',
  articles: [
    '소득세법 제37조 제5항 · 제37조 제6항',
    '시행령 제88조 제1항 · 제88조 제2항 · 제88조 제4항 · 제88조 제5항',
    '제64조의3 제2항',
  ],
  input: {
    transactions: [
      tx(1001, { date: new Date('2028-09-15T10:30:00+09:00'), type: 'BUY',  coin: 'BTC',  amount: 0.05, pricePerUnitKRW: 40_000_000, totalKRW: 2_000_000, feeKRW: 4_000 }),
      tx(1002, { date: new Date('2029-02-10T11:00:00+09:00'), type: 'BUY',  coin: 'ETH',  amount: 1,    pricePerUnitKRW:  4_000_000, totalKRW: 4_000_000, feeKRW: 4_000 }),
      tx(1003, { date: new Date('2029-04-20T14:15:00+09:00'), type: 'BUY',  coin: 'BTC',  amount: 0.05, pricePerUnitKRW: 70_000_000, totalKRW: 3_500_000, feeKRW: 3_500 }),
      tx(1004, { date: new Date('2029-06-15T09:00:00+09:00'), type: 'BUY',  coin: 'DOGE', amount: 100,  pricePerUnitKRW:      1_000, totalKRW:   100_000, feeKRW:   100 }),
      tx(1005, { date: new Date('2029-09-10T16:20:00+09:00'), type: 'SELL', coin: 'BTC',  amount: 0.10, pricePerUnitKRW: 90_000_000, totalKRW: 9_000_000, feeKRW: 9_000 }),
      tx(1006, { date: new Date('2029-11-20T11:00:00+09:00'), type: 'SELL', coin: 'ETH',  amount: 1,    pricePerUnitKRW:  6_000_000, totalKRW: 6_000_000, feeKRW: 6_000 }),
      tx(1007, { date: new Date('2029-12-15T13:30:00+09:00'), type: 'SELL', coin: 'DOGE', amount: 100,  pricePerUnitKRW:      1_500, totalKRW:   150_000, feeKRW:   150 }),
    ],
    year: 2029,
    method: 'totalAverage',
    deemedCostPrices: new Map([['BTC', 60_000_000]]),
    imputedExpenseCoins: new Set(['ETH', 'DOGE']),
    imputedExpenseEligibility: new Map([
      ['ETH', { acquiredOn: '2029-02-10', reason: 'outside_vasp_without_records', confirmed: true }],
      ['DOGE', { acquiredOn: '2029-06-15', reason: 'outside_vasp_without_records', confirmed: true }],
    ]),
  },
  expected: {
    realizedGainCount: 3,
    realizedPnLs: [75_000, 2_483_500, 3_000_000],
    netPnLKRW: 5_558_500,
    taxableIncomeKRW: 3_058_500,
    incomeTaxKRW: 611_700,
    localTaxKRW: 61_170,
    taxAmountKRW: 672_870,
  },
};

export const VERIFY_SCENARIOS: readonly Scenario[] = [
  scenario1, scenario2, scenario3, scenario4, scenario5,
  scenario6, scenario7, scenario8, scenario9, scenario10,
] as const;
