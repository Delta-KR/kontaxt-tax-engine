import { FIAT_CURRENCY_CODES } from './fiat-currencies';
import type { TransactionSource, TaxNotice } from '@kontaxt/shared';
export type { TransactionSource } from '@kontaxt/shared';

export type TxType = 'BUY' | 'SELL' | 'SWAP';

// 국세청 고시(세법개정안 후 별도 공개 예정) 대비 소득유형 seam.
// 대여·스테이킹·에어드랍·하드포크·채굴 취득분은 매매와 과세 기준이 갈릴 수 있어
// 파서가 원천 데이터의 유형을 보존한다. 미지정(undefined) = 매매(양도·취득).
// 고시 확정 전까지 세액 계산은 이 필드를 참조하지 않는다.
// 원본 식별자가 같아도 소득유형이 다르면 dedupe가 충돌로 보존한다.
export type IncomeKind =
  | 'lending'
  | 'staking'
  | 'airdrop'
  | 'hardfork'
  | 'mining';

export type Currency = string;

export const FIAT_QUOTES: readonly string[] = [
  ...FIAT_CURRENCY_CODES,
  'BGN', 'HRK', // Historical fiat codes for earlier trade records.
];

// Legacy import/proof classification; FX valuation is handled by the rate provider.
// Never suppress a crypto disposal using this list: Enforcement Decree 88(3)(2).
export const FIAT_LIKE_QUOTES: readonly string[] = [
  ...FIAT_QUOTES,
  'USDT', 'USDC', 'BUSD', 'FDUSD',
];

export function isCryptoQuote(currency: Currency): boolean {
  return !FIAT_QUOTES.includes(currency);
}

export interface ParsedTransaction {
  id: string;
  date: Date;
  type: 'BUY' | 'SELL';
  coin: string;
  amount: number;
  pricePerUnit: number;
  total: number;
  fee: number;
  exchange: string;
  quoteCurrency: Currency;
  feeCurrency: Currency;
  isSwap?: boolean;
  incomeKind?: IncomeKind;
  source?: TransactionSource;
}

// 거래별 환율 출처.
// quoteCurrency → KRW 변환에 사용된 환율 + 데이터 출처. quoteCurrency=KRW면 undefined.
export interface RateMeta {
  rateKRW: number;
  sourceDate: string; // YYYY-MM-DD (KST) — 실제 데이터 기준일 (거래일과 다를 수 있음)
  source: 'db' | 'static';
  sourceName: string; // 'Upbit', 'Static fallback' 등
}

export interface UnifiedTransaction {
  id: string;
  date: Date;
  type: TxType;
  coin: string;
  amount: number;
  pricePerUnitKRW: number;
  totalKRW: number;
  feeKRW: number;
  exchange: string;
  originalCurrency: Currency;
  rateMeta?: RateMeta;
  swapToCoin?: string;
  swapToAmount?: number;
  incomeKind?: IncomeKind;
  source?: TransactionSource;
  accountingRole?: 'source' | 'generated';
}

export interface Lot {
  id: string;
  coin: string;
  amount: number;
  originalAmount: number;
  pricePerUnitKRW: number;
  totalCostKRW: number;
  feeKRW: number;
  date: Date;
  exchange: string;
  isDeemedCost: boolean;
}

export interface ConsumedLot {
  lotId: string;
  amount: number;
  pricePerUnitKRW: number;
  costKRW: number;
  // FIFO: 항상 채움. MA: avg entry라 undefined (혼합 매수의 의미가 없으므로).
  buyDate?: Date;
  exchange?: string;
  // FIFO: lot 그대로. MA: underlying lots 중 하나라도 의제면 true (OR).
  isDeemedCost: boolean;
}

export interface RealizedGain {
  id: string;
  coin: string;
  sellDate: Date;
  sellAmount: number;
  proceedsKRW: number;
  costBasisKRW: number;
  sellFeeKRW: number;
  buyFeeKRW: number;
  pnlKRW: number;
  exchange: string;
  consumedLots: ConsumedLot[];
}

export interface CoinSummary {
  coin: string;
  totalBuyKRW: number;
  totalSellKRW: number;
  realizedPnLKRW: number;
  totalFeeKRW: number;
  transactionCount: number;
}

// 거래소 × 코인 매트릭스. 세무사 전달 시 거래소별 정리에 유용.
// realizedPnLKRW는 매도가 일어난 거래소 기준 (`RealizedGain.exchange`).
export interface ExchangeCoinSummary {
  exchange: string;
  coin: string;
  totalBuyKRW: number;
  totalSellKRW: number;
  realizedPnLKRW: number;
  totalFeeKRW: number;
  transactionCount: number;
}

export interface TaxResult {
  year: number;
  totalGainKRW: number;
  totalLossKRW: number;
  netPnLKRW: number;
  deductionKRW: number;
  confirmedLosses?: { year: number; amountKRW: number }[];
  lossDeductionKRW?: number;
  lossApplications?: { year: number; usedKRW: number; remainingKRW: number; expiresAfter: number }[];
  taxableIncomeKRW: number;
  // Estimated amounts payable: truncate each tax separately below KRW 10.
  taxAmountKRW: number;
  incomeTaxKRW: number;
  localTaxKRW: number;
  realizedGains: RealizedGain[];
  holdingsAfter: Record<string, Lot[]>;
  summary: CoinSummary[];
  summaryByExchange: ExchangeCoinSummary[];
  warnings: string[];
  notices?: TaxNotice[];
}

export interface ExchangeRate {
  date: string;
  usdToKrw: number;
  usdtToKrw: number;
}
