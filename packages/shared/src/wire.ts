// 엔진 입력과 결과를 JSON 으로 주고받을 때 쓰는 타입. 날짜는 ISO 문자열이다.

/** Source identifiers are copied from an export/API response, never inferred from price/time.
 * accountId is an opaque connector account key, not a credential or account holder name.
 * A documentId + row proves an exact document re-import, not overlap between different exports.
 */
/** Derived allocation policy, not provider authentication or per-fill fee evidence. */
export interface OrderFeeAllocationProof {
  version: "quote-gross-v1";
  groupDigest: string;
  evidenceDigest: string;
  totalFee: string;
  currency: string;
  fillCount: number;
  weight: string;
  weightTotal: string;
}

export interface TransactionSource {
  kind: "file" | "api" | "manual";
  accountId?: string;
  market?: string;
  tradeId?: string;
  orderId?: string;
  documentId?: string;
  row?: number;
  orderFeeAllocation?: OrderFeeAllocationProof;
  /** Native Crypto.com meaning, never a USD/USDC constituent allocation. */
  cryptoCom?: {
    timestampKind: "execution" | "record-creation";
    feeCredits?: string;
    quoteCurrencyKind?: "usd-bundle";
    feeCurrencyKind?: "usd-bundle";
  };
}

export type IncomeKindWire = "lending" | "staking" | "airdrop" | "hardfork" | "mining";

export interface ParsedTransactionWire {
  id: string;
  date: string;
  type: "BUY" | "SELL";
  coin: string;
  amount: number;
  pricePerUnit: number;
  total: number;
  fee: number;
  exchange: string;
  quoteCurrency: string;
  feeCurrency: string;
  isSwap?: boolean;
  incomeKind?: IncomeKindWire;
  source?: TransactionSource;
}

// 거래별 환율 출처. quoteCurrency=KRW면 undefined.
export interface RateMetaWire {
  rateKRW: number;
  sourceDate: string; // YYYY-MM-DD (KST)
  source: "db" | "static";
  sourceName: string;
}

export interface UnifiedTransactionWire {
  id: string;
  date: string;
  type: "BUY" | "SELL" | "SWAP";
  coin: string;
  amount: number;
  pricePerUnitKRW: number;
  totalKRW: number;
  feeKRW: number;
  exchange: string;
  originalCurrency: string;
  rateMeta?: RateMetaWire;
  incomeKind?: IncomeKindWire;
  source?: TransactionSource;
  /** A swap's additional accounting entry is not an additional billable trade. */
  accountingRole?: "source" | "generated";
}

export interface RealizedGainWire {
  id: string;
  coin: string;
  sellDate: string;
  sellAmount: number;
  proceedsKRW: number;
  costBasisKRW: number;
  sellFeeKRW: number;
  buyFeeKRW: number;
  pnlKRW: number;
  exchange: string;
  consumedLots: Array<{
    lotId: string;
    amount: number;
    pricePerUnitKRW: number;
    costKRW: number;
    // FIFO에서만 채워짐. MA의 avg entry는 undefined.
    buyDate?: string;
    exchange?: string;
    isDeemedCost: boolean;
  }>;
}

export interface LotWire {
  id: string;
  coin: string;
  amount: number;
  originalAmount: number;
  pricePerUnitKRW: number;
  totalCostKRW: number;
  feeKRW: number;
  date: string;
  exchange: string;
  isDeemedCost: boolean;
}

export interface CoinSummaryWire {
  coin: string;
  totalBuyKRW: number;
  totalSellKRW: number;
  realizedPnLKRW: number;
  totalFeeKRW: number;
  transactionCount: number;
}

// 거래소 × 코인 매트릭스.
export interface ExchangeCoinSummaryWire {
  exchange: string;
  coin: string;
  totalBuyKRW: number;
  totalSellKRW: number;
  realizedPnLKRW: number;
  totalFeeKRW: number;
  transactionCount: number;
}

export interface RateSourceInfoWire {
  primary: string; // 환율 출처 (예: 'Upbit (KRW market daily close)')
  fallbackUsed: boolean; // 정적 fallback이 한 건이라도 사용됐는지
  lastFetchedAt: string | null; // ISO timestamp
  fallbackName: string;
}

// 의제취득가액 시가 source 분포 .
export interface DeemedCostSourceWire {
  realCoins: string[]; // 2028-12-31 실측 (source_type='real')
  estimateCoins: string[]; // 추정치 (source_type='estimate')
  userOverrideCoins: string[]; // 사용자 수동 입력 (source_type='user_override')
  missingCoins: string[]; // pre-2029 매수 있는데 시가 자료에 없음 → 의제 미적용 (실가 사용)
  deemedDate: string; // 'YYYY-MM-DD' — 기본 '2028-12-31'
}

// 과세연도별 실현 손익 요약. 거래가 있는 과세연도마다 엔진을 한 번씩 부른 결과다.
export interface YearSummaryWire {
  year: number;
  netPnLKRW: number;
  taxableKRW: number;
  taxKRW: number;
  transactionCount: number;
}

/** Informational calculation outcomes that do not require source-data repair. */
export interface TaxNotice {
  code: "imputed_expense";
  message: string;
  coins: string[];
}

export interface TaxResultWire {
  year: number;
  totalGainKRW: number;
  totalLossKRW: number;
  netPnLKRW: number;
  deductionKRW: number;
  confirmedLosses?: { year: number; amountKRW: number }[];
  lossDeductionKRW?: number;
  lossApplications?: { year: number; usedKRW: number; remainingKRW: number; expiresAfter: number }[];
  taxableIncomeKRW: number;
  taxAmountKRW: number;
  incomeTaxKRW: number;
  localTaxKRW: number;
  realizedGains: RealizedGainWire[];
  holdingsAfter: Record<string, LotWire[]>;
  summary: CoinSummaryWire[];
  summaryByExchange: ExchangeCoinSummaryWire[];
  warnings: string[];
  notices?: TaxNotice[];
  rateSource?: RateSourceInfoWire;
  deemedCostSource?: DeemedCostSourceWire;
  // 연도별 요약. 한 해만 계산하면 없다.
  yearSummaries?: YearSummaryWire[];
}

export type TaxMethodWire = "totalAverage" | "fifo" | "avg";

export interface CalculatePayload {
  calculationPipelineVersion?: string;
  newParsed: ParsedTransactionWire[];
  allParsed: ParsedTransactionWire[];
  allUnified: UnifiedTransactionWire[];
  result: TaxResultWire;
  year: number;
  method: TaxMethodWire;
}

/** Uploaded and normalized records, with tax calculation explicitly pending. */
export interface ImportPayload extends Omit<CalculatePayload, "result"> {
  result: null;
}

