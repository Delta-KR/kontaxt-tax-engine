import type { UnifiedTransaction } from './types';
import { TAX_CONSTANTS, TAX_START_KST_MS } from './constants';

export function isPreDeemedDate(date: Date): boolean {
  return date.getTime() < TAX_START_KST_MS;
}

export interface DeemedCostResult {
  pricePerUnitKRW: number;
  isDeemedCost: boolean;
  warning?: string;
}

export function applyDeemedCost(
  tx: UnifiedTransaction,
  snapshotPrices?: Map<string, number>,
): DeemedCostResult {
  if (tx.type !== 'BUY' || !isPreDeemedDate(tx.date)) {
    return { pricePerUnitKRW: tx.pricePerUnitKRW, isDeemedCost: false };
  }

  // The recorded total is authoritative, including legacy normalized rows
  // whose unit price was rounded to whole won. Never compare that rounded unit.
  const actualUnitCost = tx.amount > 0 ? tx.totalKRW / tx.amount : tx.pricePerUnitKRW;
  const snapshot = snapshotPrices?.get(tx.coin);
  if (snapshot === undefined) {
    return {
      pricePerUnitKRW: actualUnitCost,
      isDeemedCost: false,
      warning: `${tx.coin}의 ${TAX_CONSTANTS.DEEMED_COST_DATE} 기준 시가 누락, 실매수가로 처리`,
    };
  }

  return {
    pricePerUnitKRW: Math.max(actualUnitCost, snapshot),
    isDeemedCost: true,
  };
}
