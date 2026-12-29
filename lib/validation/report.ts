import { isReportYear, FIRST_REPORT_YEAR, latestSupportedYear, LOSS_YEARS } from '@kontaxt/shared';
import { FIRST_TAX_YEAR } from "@/lib/engine/constants";
import { z } from "zod";
import { transactionSourceSchema, validCryptoComSourceContext } from "./transaction-source";
import { incomeKindSchema } from "./income-kind";
import { boundedArray } from "./bounded-array";

// 한국 양도소득 신고 데이터의 합리적 상한. NaN/Infinity 차단 + 메모리·CPU 폭주 방어.
// 모든 monetary 값은 KRW; ±1e15는 1,000조 - 어떤 실제 거래도 넘을 수 없음.
const moneyKRW = z.number().finite().min(-1e15).max(1e15);

// 코인 티커: 영문 대소문자·숫자만. 1~16자 (1000FLOKI 같은 선행 숫자도 영숫자라 허용).
// calculate.ts 파서와 동일 charset - `_`·`-` 는 FAKE_COIN·UNKNOWN-123 같은 가짜 티커를
// wire 로 주입하는 통로라 차단.
const coinName = z
  .string()
  .min(1)
  .max(16)
  .regex(/^[A-Za-z0-9]+$/);

const exchangeName = z.string().min(1).max(32);

// Wire 포맷의 date는 ISO 8601 문자열.
const isoDate = z.string().datetime({ offset: true });

const lotSchema = z.object({
  id: z.string().min(1).max(64),
  coin: coinName,
  amount: z.number().finite().min(0),
  originalAmount: z.number().finite().min(0),
  pricePerUnitKRW: moneyKRW,
  totalCostKRW: moneyKRW,
  feeKRW: moneyKRW,
  date: isoDate,
  exchange: exchangeName,
  isDeemedCost: z.boolean(),
});

const consumedLotSchema = z.object({
  lotId: z.string().min(1).max(64),
  amount: z.number().finite().min(0),
  pricePerUnitKRW: moneyKRW,
  costKRW: moneyKRW,
  buyDate: isoDate.optional(),
  exchange: exchangeName.optional(),
  isDeemedCost: z.boolean(),
});

const realizedGainSchema = z.object({
  id: z.string().min(1).max(64),
  coin: coinName,
  sellDate: isoDate,
  sellAmount: z.number().finite().min(0),
  proceedsKRW: moneyKRW,
  costBasisKRW: moneyKRW,
  sellFeeKRW: moneyKRW,
  buyFeeKRW: moneyKRW,
  pnlKRW: moneyKRW,
  exchange: exchangeName,
  consumedLots: boundedArray(consumedLotSchema, { max: 1_000 }),
});

const coinSummarySchema = z.object({
  coin: coinName,
  totalBuyKRW: moneyKRW,
  totalSellKRW: moneyKRW,
  realizedPnLKRW: moneyKRW,
  totalFeeKRW: moneyKRW,
  transactionCount: z.number().int().min(0).max(100_000),
});

const exchangeCoinSummarySchema = z.object({
  exchange: exchangeName,
  coin: coinName,
  totalBuyKRW: moneyKRW,
  totalSellKRW: moneyKRW,
  realizedPnLKRW: moneyKRW,
  totalFeeKRW: moneyKRW,
  transactionCount: z.number().int().min(0).max(100_000),
});

const rateSourceSchema = z
  .object({
    primary: z.string().max(128),
    fallbackUsed: z.boolean(),
    lastFetchedAt: z.string().max(64).nullable(),
    fallbackName: z.string().max(256),
  })
  .optional();

const deemedCostSourceSchema = z
  .object({
    realCoins: z.array(coinName).max(500),
    estimateCoins: z.array(coinName).max(500),
    userOverrideCoins: z.array(coinName).max(500),
    missingCoins: z.array(coinName).max(500),
    deemedDate: z.string().max(16),
  })
  .optional();

// 다년 carryover 연도별 요약 (YearSummaryWire - packages/shared/src/wire.ts).
const yearSummarySchema = z.object({
  year: z.number().int().refine(isReportYear),
  netPnLKRW: moneyKRW,
  taxableKRW: moneyKRW,
  taxKRW: moneyKRW,
  transactionCount: z.number().int().min(0).max(100_000),
});

export const taxResultSchema = z.object({
  year: z.number().int().refine(isReportYear),
  totalGainKRW: moneyKRW,
  totalLossKRW: moneyKRW,
  netPnLKRW: moneyKRW,
  deductionKRW: moneyKRW,
  lossDeductionKRW: moneyKRW.nonnegative().optional(),
  confirmedLosses: boundedArray(z.object({
    year: z.number().int().min(FIRST_TAX_YEAR).refine(year => year < latestSupportedYear()),
    amountKRW: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  }).strict(), { max: LOSS_YEARS }).optional(),
  lossApplications: boundedArray(z.object({
    year: z.number().int().min(FIRST_TAX_YEAR).refine(year => year < latestSupportedYear()),
    usedKRW: moneyKRW.nonnegative(),
    remainingKRW: z.number().finite().nonnegative().max(Number.MAX_SAFE_INTEGER),
    expiresAfter: z.number().int().min(FIRST_TAX_YEAR + LOSS_YEARS).refine(year => year < latestSupportedYear() + LOSS_YEARS),
  }).strict(), { max: LOSS_YEARS }).optional(),
  taxableIncomeKRW: moneyKRW,
  taxAmountKRW: moneyKRW,
  incomeTaxKRW: moneyKRW,
  localTaxKRW: moneyKRW,
  realizedGains: boundedArray(realizedGainSchema, { max: 10_000 }),
  // holdingsAfter: 최대 500개 코인 × 코인당 2,000 lots.
  // 코인 수를 먼저 확인한 뒤 lot 을 검사한다. 값을 다 검사한 다음 키 수를 세면 상한이 늦다.
  holdingsAfter: z
    .record(z.string(), z.unknown())
    .refine((rec) => Object.keys(rec).length <= 500, {
      message: "holdingsAfter exceeds 500 keys",
    })
    .pipe(z.record(coinName, boundedArray(lotSchema, { max: 2_000 }))),
  summary: boundedArray(coinSummarySchema, { max: 500 }),
  // 거래소 × 코인 매트릭스 - 거래소 20개 × 코인 500개 상한.
  // 구버전 세션 호환: 누락 시 빈 배열 default.
  summaryByExchange: boundedArray(exchangeCoinSummarySchema, { max: 10_000 }).default([]),
  warnings: z.array(z.string().max(500)).max(50),
  notices: z.array(z.object({
    code: z.literal("imputed_expense"),
    message: z.string().max(500),
    coins: z.array(coinName).max(500),
  })).max(50).optional(),
  rateSource: rateSourceSchema,
  deemedCostSource: deemedCostSourceSchema,
  // 다년 carryover 연도별 요약. optional: 단년·구버전 세션 하위호환 (wire 정합).
  // 구버전의 20개 허용 범위를 보존하고 긴 원장은 연도 수만큼 허용한다.
  yearSummaries: z.array(yearSummarySchema).refine(rows => rows.length <= Math.max(20, latestSupportedYear() - FIRST_REPORT_YEAR + 1)).optional(),
});

const rateMetaSchema = z
  .object({
    rateKRW: z.number().finite().min(0).max(1e9),
    sourceDate: z.string().max(16),
    source: z.enum(["db", "static"]),
    sourceName: z.string().min(1).max(128),
  })
  .optional();

// 클라이언트가 unified.totalKRW 만 0 으로 바꿔 ₩0 세액 PDF 를 만드는
// 공격을 차단. 반올림으로 설명되는 폭(아래 roundingSlack)을 넘는 차이는 0.5% 까지만 받고,
// 그 이상은 위변조로 본다. (5% 면 공격자가 신고 세액을 5% 깎을 수 있어 의미 없음.)
// 자료 견적·다운로드는 서버가 파싱한 원장의 해시 대조(lib/pricing/report-ledger.ts)도 거친다.
const UNIFIED_TX_RELATIVE_TOLERANCE = 0.005;

// 금액 정합 검사 전의 거래 객체. 이 객체를 확장하는 스키마(거래 모음 백업)가 쓴다.
export const unifiedTransactionObjectSchema = z
  .object({
    id: z.string().min(1).max(64),
    date: isoDate,
    type: z.enum(["BUY", "SELL", "SWAP"]),
    coin: coinName,
    amount: z.number().finite(),
    pricePerUnitKRW: moneyKRW,
    totalKRW: moneyKRW,
    feeKRW: moneyKRW,
    exchange: exchangeName,
    originalCurrency: z.string().min(1).max(16),
    rateMeta: rateMetaSchema,
    incomeKind: incomeKindSchema.optional(),
    source: transactionSourceSchema.optional(),
    accountingRole: z.enum(["source", "generated"]).optional(),
  });

export const unifiedTransactionSchema = unifiedTransactionObjectSchema
  .refine(
    (tx) => {
      if (!validCryptoComSourceContext(tx)) return false;
      if (tx.amount === 0) {
        return tx.totalKRW === 0 && tx.pricePerUnitKRW === 0;
      }
      const expected = tx.amount * tx.pricePerUnitKRW;
      const diff = Math.abs(tx.totalKRW - expected);
      // normalize() 는 단가와 총액을 각각 원 단위로 반올림한다. 단가 반올림이 만드는 차이는
      // 최대 |amount| × 0.5, 총액 반올림은 최대 0.5 다. 단가 ₩100 미만 코인(VET·SHIB·PEPE 등)은
      // 이 차이가 0.5% 를 넘으므로, 반올림으로 설명되는 폭은 위변조로 보지 않는다.
      const roundingSlack = (Math.abs(tx.amount) * 0.5 + 0.5) * (1 + 1e-9);
      if (diff <= roundingSlack) return true;
      const denom = Math.max(Math.abs(tx.totalKRW), Math.abs(expected), 1);
      return diff / denom < UNIFIED_TX_RELATIVE_TOLERANCE;
    },
    {
      message:
        "totalKRW = amount × pricePerUnitKRW 불일치. 거래 데이터가 손상됐거나 위변조됐을 수 있습니다.",
    },
  );

// 통합 원장 상한. 스왑은 거래 1건이 2건으로 펼쳐지므로 원본 거래 상한과 따로 둔다.
export const REPORT_TRANSACTION_LIMIT = 10_000;

export const reportRequestSchema = z.object({
  calculationPipelineVersion: z.string().max(64).optional(),
  year: z.number().int().refine(isReportYear),
  result: taxResultSchema,
  // 계산 결과와 따로 받는 연초 결손금 잔액.
  confirmedLosses: z.unknown().optional(),
  transactions: boundedArray(unifiedTransactionSchema, { max: REPORT_TRANSACTION_LIMIT }),
  // 없으면 총평균법으로 본다.
  // 시행령 제88조 제1항 거주자 총평균법.
  method: z.enum(["totalAverage", "fifo", "avg"]).optional(),
  // 출력 포맷. 미지정 시 PDF. 'csv'는 증빙 패키지용 전체 거래 원장.
  format: z.enum(["pdf", "csv", "calculation-csv"]).optional(),
});

export type ReportRequest = z.infer<typeof reportRequestSchema>;
