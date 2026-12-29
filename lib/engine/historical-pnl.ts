import { v5 as uuidv5 } from 'uuid';
import type { UnifiedTransactionWire } from '@kontaxt/shared';
import type { CoinSummary, ExchangeCoinSummary, RealizedGain, TaxResult, UnifiedTransaction } from './types';
import { sourceIdentity } from './transaction-identity';
import { ledgerSourceIssues } from './ledger-source-integrity';
import { roundKRW } from './constants';

export const HISTORICAL_PNL_DISCLAIMER = '실제 거래금액으로 계산한 매매 손익 참고 자료입니다. 세액 산출·납세 신고용 자료가 아닙니다.';

export interface HistoricalPnlDiagnostic {
  code: 'missing_acquisition' | 'excess_disposal' | 'invalid_transaction' | 'unsupported_type' | 'ambiguous_source';
  transactionId: string;
  coin: string;
  date: string | null;
  year: number | null;
  amount?: number;
  availableAmount?: number;
  missingAmount?: number;
}

export interface HistoricalPnlResult extends TaxResult {
  purpose: 'historical-pnl';
  disclaimer: typeof HISTORICAL_PNL_DISCLAIMER;
  /** False means some sales could not be valued; totals include resolved sales only. */
  complete: boolean;
  diagnostics: HistoricalPnlDiagnostic[];
}

type InputTransaction = UnifiedTransaction | UnifiedTransactionWire;
type HistoricalTransaction = UnifiedTransaction & { stableId: string; calendarYear: number };
interface Balance { amount: number; purchaseCost: number; purchaseFees: number }

const KST_OFFSET = 9 * 60 * 60 * 1000;
const emptyBalance = (): Balance => ({ amount: 0, purchaseCost: 0, purchaseFees: 0 });
const quantityTolerance = (a: number, b: number) => Number.EPSILON * 32 * Math.max(Math.abs(a), Math.abs(b), Number.MIN_VALUE);

function dateOf(value: Date | string): Date {
  if (value instanceof Date) return new Date(value.getTime());
  // A timezone-free wire date must not change meaning with the browser's locale.
  return typeof value === 'string' && /(?:Z|[+-]\d{2}:\d{2})$/i.test(value)
    ? new Date(value) : new Date(NaN);
}

/**
 * Actual-trade annual weighted-average PnL for 2020–2028. This never calls the
 * tax calculator, deemed-cost prices, deductions, or a rate service. Inputs must
 * already be normalized to KRW; each swap must be represented by its two legs.
 * All acquisitions before the selected year establish opening inventory, while
 * transactions after its KST year-end affect neither cost nor holdings.
 */
export function calculateHistoricalPnl(
  transactions: readonly InputTransaction[],
  year: number,
): HistoricalPnlResult {
  if (!Number.isInteger(year) || year < 2020 || year > 2028) {
    throw new RangeError('Historical PnL supports calendar years 2020 through 2028.');
  }
  const diagnostics: HistoricalPnlDiagnostic[] = [];
  const sourceIssues = ledgerSourceIssues(transactions, year).filter((issue) => issue.code !== 'invalid_date');
  const ambiguousCoins = new Set(sourceIssues.map((issue) => transactions[issue.index].coin));
  for (const issue of sourceIssues) {
    const tx = transactions[issue.index];
    const date = dateOf(tx.date);
    diagnostics.push({ code: 'ambiguous_source', transactionId: tx.id, coin: tx.coin,
      date: Number.isFinite(date.getTime()) ? date.toISOString() : null,
      year: Number.isFinite(date.getTime()) ? new Date(date.getTime() + KST_OFFSET).getUTCFullYear() : null });
  }
  const valid: HistoricalTransaction[] = [];
  for (const tx of transactions) {
    const date = dateOf(tx.date);
    const calendarYear = new Date(date.getTime() + KST_OFFSET).getUTCFullYear();
    if (calendarYear > year) continue;
    // The conflicting coin's entire basis is unresolved, including prior carry.
    if (ambiguousCoins.has(tx.coin)) continue;
    const diagnostic = {
      transactionId: String(tx.id ?? ''), coin: String(tx.coin ?? ''),
      date: Number.isFinite(date.getTime()) ? date.toISOString() : null,
      year: Number.isFinite(calendarYear) ? calendarYear : null,
    };
    if (!Number.isFinite(calendarYear) || typeof tx.id !== 'string' || !tx.id.trim() ||
        typeof tx.coin !== 'string' || !tx.coin.trim() || typeof tx.exchange !== 'string' || !tx.exchange.trim() ||
        ![tx.amount, tx.totalKRW, tx.feeKRW, tx.pricePerUnitKRW].every(Number.isFinite) ||
        !Number.isSafeInteger(roundKRW(tx.totalKRW) + roundKRW(tx.feeKRW)) ||
        tx.amount <= 0 || tx.totalKRW < 0 || tx.feeKRW < 0 || tx.pricePerUnitKRW < 0) {
      diagnostics.push({ ...diagnostic, code: 'invalid_transaction' });
      continue;
    }
    if ((tx.type !== 'BUY' && tx.type !== 'SELL') || ('incomeKind' in tx && tx.incomeKind)) {
      diagnostics.push({ ...diagnostic, code: 'unsupported_type' });
      continue;
    }
    const identity = sourceIdentity(tx) ?? tx.id;
    valid.push({
      ...tx, date, coin: tx.coin.trim().toUpperCase(), calendarYear,
      stableId: uuidv5(`kontaxt:historical-pnl:${identity}:${tx.coin.trim().toUpperCase()}:${tx.type}`, uuidv5.URL),
    });
  }
  valid.sort((a, b) => a.date.getTime() - b.date.getTime() || a.stableId.localeCompare(b.stableId));

  const years = new Map<number, HistoricalTransaction[]>();
  for (const tx of valid) {
    const list = years.get(tx.calendarYear) ?? [];
    list.push(tx);
    years.set(tx.calendarYear, list);
  }
  if (!years.has(year)) years.set(year, []);
  const carry = new Map<string, Balance>();
  const realizedGains: RealizedGain[] = [];

  for (const calendarYear of [...years.keys()].sort((a, b) => a - b)) {
    const byCoin = new Map<string, { buys: HistoricalTransaction[]; sells: HistoricalTransaction[] }>();
    for (const tx of years.get(calendarYear)!) {
      const coin = byCoin.get(tx.coin) ?? { buys: [], sells: [] };
      (tx.type === 'BUY' ? coin.buys : coin.sells).push(tx);
      byCoin.set(tx.coin, coin);
    }
    for (const [coin, { buys, sells }] of byCoin) {
      const opening = carry.get(coin) ?? emptyBalance();
      const amount = opening.amount + buys.reduce((sum, tx) => sum + tx.amount, 0);
      const purchaseCost = roundKRW(opening.purchaseCost + buys.reduce((sum, tx) => sum + tx.totalKRW, 0));
      const purchaseFees = roundKRW(opening.purchaseFees + buys.reduce((sum, tx) => sum + tx.feeKRW, 0));
      if (!Number.isFinite(amount) || !Number.isSafeInteger(purchaseCost + purchaseFees) ||
          (amount > 0 && !Number.isFinite((purchaseCost + purchaseFees) / amount))) {
        for (const tx of [...buys, ...sells]) diagnostics.push({
          code: 'invalid_transaction', transactionId: tx.id, coin,
          date: tx.date.toISOString(), year: calendarYear,
        });
        carry.delete(coin);
        continue;
      }
      const allocatedCost = (quantity: number) => amount > 0 ? roundKRW(quantity / amount * purchaseCost) : 0;
      const allocatedFee = (quantity: number) => amount > 0 ? roundKRW(quantity / amount * purchaseFees) : 0;
      let consumed = 0;
      for (const sell of sells) {
        const available = Math.max(0, amount - consumed);
        if (sell.amount > available + quantityTolerance(amount, sell.amount)) {
          diagnostics.push({
            code: amount === 0 ? 'missing_acquisition' : 'excess_disposal',
            transactionId: sell.id, coin, date: sell.date.toISOString(), year: calendarYear,
            amount: sell.amount, availableAmount: available, missingAmount: sell.amount - available,
          });
          // Missing basis is not zero-cost profit. Consume the known quantity so
          // it cannot be reused by a later sale, and omit this unresolved gain.
          consumed = amount;
          continue;
        }
        const nextConsumed = Math.min(amount, consumed + sell.amount);
        // Cumulative rounding preserves cost/fee totals when one sale is split
        // into multiple executions, including fractional KRW average prices.
        const costBasisKRW = allocatedCost(nextConsumed) - allocatedCost(consumed);
        const buyFeeKRW = allocatedFee(nextConsumed) - allocatedFee(consumed);
        consumed = nextConsumed;
        if (calendarYear !== year) continue;
        const proceedsKRW = roundKRW(sell.totalKRW);
        const sellFeeKRW = roundKRW(sell.feeKRW);
        realizedGains.push({
          id: sell.stableId, coin, sellDate: sell.date, sellAmount: sell.amount,
          proceedsKRW, costBasisKRW, buyFeeKRW, sellFeeKRW,
          pnlKRW: proceedsKRW - costBasisKRW - buyFeeKRW - sellFeeKRW,
          exchange: sell.exchange, consumedLots: [],
        });
      }
      const remainder = Math.max(0, amount - consumed);
      carry.set(coin, remainder <= quantityTolerance(amount, consumed) ? emptyBalance() : {
        // Carry the unallocated won, not a fresh rounded fractional average.
        // Otherwise a 5-won purchase sold over three years can deduct 6 won.
        amount: remainder, purchaseCost: purchaseCost - allocatedCost(consumed),
        purchaseFees: purchaseFees - allocatedFee(consumed),
      });
    }
  }

  const summaries = new Map<string, CoinSummary>();
  const exchangeSummaries = new Map<string, ExchangeCoinSummary>();
  const getSummary = (coin: string, exchange: string) => {
    const row = summaries.get(coin) ?? { coin, totalBuyKRW: 0, totalSellKRW: 0, realizedPnLKRW: 0, totalFeeKRW: 0, transactionCount: 0 };
    const key = JSON.stringify([exchange, coin]);
    const exchangeRow = exchangeSummaries.get(key) ?? { ...row, exchange, totalBuyKRW: 0, totalSellKRW: 0, realizedPnLKRW: 0, totalFeeKRW: 0, transactionCount: 0 };
    summaries.set(coin, row);
    exchangeSummaries.set(key, exchangeRow);
    return [row, exchangeRow];
  };
  for (const tx of years.get(year)!) {
    for (const row of getSummary(tx.coin, tx.exchange)) {
      if (tx.type === 'BUY') row.totalBuyKRW += roundKRW(tx.totalKRW);
      else row.totalSellKRW += roundKRW(tx.totalKRW);
      row.totalFeeKRW += roundKRW(tx.feeKRW);
      row.transactionCount++;
    }
  }
  for (const gain of realizedGains) {
    for (const row of getSummary(gain.coin, gain.exchange)) row.realizedPnLKRW += gain.pnlKRW;
  }
  const holdingsAfter: TaxResult['holdingsAfter'] = {};
  for (const [coin, balance] of [...carry].sort(([a], [b]) => a.localeCompare(b))) {
    if (!balance.amount) continue;
    const cost = balance.purchaseCost + balance.purchaseFees;
    holdingsAfter[coin] = [{
      id: uuidv5(`kontaxt:historical-pnl:holding:${year}:${coin}`, uuidv5.URL),
      coin, amount: balance.amount, originalAmount: balance.amount,
      pricePerUnitKRW: roundKRW(cost / balance.amount), totalCostKRW: roundKRW(cost),
      feeKRW: 0, date: new Date(`${year}-12-31T23:59:59.999+09:00`), exchange: '통합', isDeemedCost: false,
    }];
  }
  const totalGainKRW = realizedGains.reduce((sum, gain) => sum + Math.max(0, gain.pnlKRW), 0);
  const totalLossKRW = realizedGains.reduce((sum, gain) => sum + Math.max(0, -gain.pnlKRW), 0);
  const warnings = [HISTORICAL_PNL_DISCLAIMER];
  if (diagnostics.length) {
    warnings.push(`${year}년 손익의 기초가 되는 거래 ${diagnostics.length}건을 확인하지 못했어요. 취득 내역이 부족하거나 지원하지 않는 거래는 손익 합계에서 제외했어요. 이전 연도를 포함한 원본 내역을 확인해 주세요.`);
  }
  return {
    purpose: 'historical-pnl', disclaimer: HISTORICAL_PNL_DISCLAIMER, complete: diagnostics.length === 0, diagnostics,
    year, totalGainKRW, totalLossKRW, netPnLKRW: totalGainKRW - totalLossKRW,
    deductionKRW: 0, taxableIncomeKRW: 0, taxAmountKRW: 0, incomeTaxKRW: 0, localTaxKRW: 0,
    realizedGains, holdingsAfter, warnings,
    summary: [...summaries.values()].sort((a, b) => a.coin.localeCompare(b.coin)),
    summaryByExchange: [...exchangeSummaries.values()].sort((a, b) => a.exchange.localeCompare(b.exchange) || a.coin.localeCompare(b.coin)),
  };
}
