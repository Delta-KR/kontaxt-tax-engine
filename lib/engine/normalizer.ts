import { v4 as uuid } from 'uuid';
import { isCryptoQuote } from './types';
import type {
  ParsedTransaction,
  RateMeta,
  UnifiedTransaction,
} from './types';
import type {
  ExchangeRateProvider,
  RateResolution,
} from './exchange-rate';
import { roundKRW } from './constants';
import { normalizeOrderFeeAllocations } from './order-fee-allocation';

// quoteCurrency가 KRW면 환율 적용 없음 → rateMeta=undefined.
function toRateMeta(
  quoteCurrency: string,
  resolution: RateResolution,
): RateMeta | undefined {
  if (quoteCurrency === 'KRW') return undefined;
  return {
    rateKRW: resolution.rate,
    sourceDate: resolution.sourceDate,
    source: resolution.source,
    sourceName: resolution.sourceName,
  };
}

export interface NormalizeOptions {
  /** Value base-asset fees at the daily fee-asset rate instead of the execution price. */
  dailyRateBaseAssetFees?: boolean;
}

export async function normalize(
  parsed: ParsedTransaction[],
  rates: ExchangeRateProvider,
  options: NormalizeOptions = {},
): Promise<UnifiedTransaction[]> {
  const allocatedFees = await normalizeOrderFeeAllocations(parsed, rates);
  const result: UnifiedTransaction[] = [];

  for (const tx of parsed) {
    const quoteRes = await rates.getRateWithMeta(
      tx.date,
      tx.quoteCurrency,
      'KRW',
    );
    const baseKRWPerUnit = tx.pricePerUnit * quoteRes.rate;
    // A zero fee needs no asset valuation; missing prices still fail for paid fees.
    // When the fee is paid in the traded asset, this execution already provides
    // its value. A separate daily price may be unavailable after delisting or
    // disagree with the execution price. Unrelated fee assets still need a rate.
    // Zero-cost acquisition rows do not establish the asset's market value.
    const feeUsesExecutionPrice = !options.dailyRateBaseAssetFees && tx.feeCurrency === tx.coin
      && Number.isFinite(tx.pricePerUnit) && tx.pricePerUnit > 0;
    const feeKRW = allocatedFees.get(tx) ?? (tx.fee === 0 ? 0 : roundKRW(
      tx.fee * (feeUsesExecutionPrice
        ? baseKRWPerUnit
        : tx.feeCurrency === tx.quoteCurrency
          ? quoteRes.rate
          : (await rates.getRateWithMeta(tx.date, tx.feeCurrency, 'KRW')).rate),
    ));

    // Persisted sessions and API imports may carry the former stablecoin
    // isSwap=false policy. Derive the accounting treatment from the quote.
    if (isCryptoQuote(tx.quoteCurrency)) {
      const quoteKRW = quoteRes.rate;
      const rateMeta = toRateMeta(tx.quoteCurrency, quoteRes);
      const baseTotalKRW = roundKRW(tx.amount * baseKRWPerUnit);
      const quoteTotalKRW = roundKRW(tx.total * quoteKRW);

      if (tx.type === 'SELL') {
        result.push({
          id: uuid(),
          source: tx.source,
          incomeKind: tx.incomeKind,
          date: tx.date,
          type: 'SELL',
          accountingRole: 'source',
          coin: tx.coin,
          amount: tx.amount,
          pricePerUnitKRW: baseKRWPerUnit,
          totalKRW: baseTotalKRW,
          feeKRW,
          exchange: tx.exchange,
          originalCurrency: tx.quoteCurrency,
          rateMeta,
        });
        result.push({
          id: uuid(),
          source: tx.source,
          incomeKind: tx.incomeKind,
          date: tx.date,
          type: 'BUY',
          accountingRole: 'generated',
          coin: tx.quoteCurrency,
          amount: tx.total,
          pricePerUnitKRW: quoteKRW,
          totalKRW: quoteTotalKRW,
          feeKRW: 0,
          exchange: tx.exchange,
          originalCurrency: tx.quoteCurrency,
          rateMeta,
        });
      } else {
        result.push({
          id: uuid(),
          source: tx.source,
          incomeKind: tx.incomeKind,
          date: tx.date,
          type: 'SELL',
          accountingRole: 'source',
          coin: tx.quoteCurrency,
          amount: tx.total,
          pricePerUnitKRW: quoteKRW,
          totalKRW: quoteTotalKRW,
          feeKRW,
          exchange: tx.exchange,
          originalCurrency: tx.quoteCurrency,
          rateMeta,
        });
        result.push({
          id: uuid(),
          source: tx.source,
          incomeKind: tx.incomeKind,
          date: tx.date,
          type: 'BUY',
          accountingRole: 'generated',
          coin: tx.coin,
          amount: tx.amount,
          pricePerUnitKRW: baseKRWPerUnit,
          totalKRW: baseTotalKRW,
          feeKRW: 0,
          exchange: tx.exchange,
          originalCurrency: tx.quoteCurrency,
          rateMeta,
        });
      }
    } else {
      result.push({
        id: uuid(),
        source: tx.source,
        accountingRole: 'source',
        date: tx.date,
        type: tx.type,
        coin: tx.coin,
        amount: tx.amount,
        pricePerUnitKRW: baseKRWPerUnit,
        totalKRW: roundKRW(tx.total * quoteRes.rate),
        feeKRW,
        exchange: tx.exchange,
        originalCurrency: tx.quoteCurrency,
        rateMeta: toRateMeta(tx.quoteCurrency, quoteRes),
        incomeKind: tx.incomeKind,
      });
    }
  }

  result.sort((a, b) => {
    const da = a.date.getTime();
    const db = b.date.getTime();
    if (da !== db) return da - db;
    if (a.type !== b.type) return a.type === 'BUY' ? -1 : 1;
    return 0;
  });

  return result;
}
