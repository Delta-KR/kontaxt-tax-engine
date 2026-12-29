import { assessAnnualIncome, type ConfirmedLoss } from './loss-carryforward';
import { v4 as uuid } from 'uuid';
import type { TaxNotice } from '@kontaxt/shared';
import type {
  CoinSummary,
  ConsumedLot,
  ExchangeCoinSummary,
  Lot,
  RealizedGain,
  TaxResult,
  UnifiedTransaction,
} from './types';
import { FIFOEngine } from './fifo';
import { MAEngine } from './moving-average';
import type { TaxEngine } from './tax-engine';
import { applyDeemedCost } from './deemed-cost';
import { FIRST_TAX_YEAR, roundKRW } from './constants';
import { calculateTaxTotalAverage } from './total-average';
import { kstYearOf } from './exchange-rate';
import { eligibleImputedExpenseCoins, type ImputedExpenseEligibility } from './imputed-expense';

// 시행령 제88조 제1항(2025-02-28 개정)이 거주자에게 강제하는 총평균법. 기본 method.
// FIFO·이동평균은 손익 비교용이며, 주소별 평가가 필요한 비거주자 신고 계산은 지원하지 않는다.
export type TaxMethod = 'totalAverage' | 'fifo' | 'avg';

// 기존 호출자 (total-average 등) 호환을 위한 alias. 신규 코드는 kstYearOf 사용.
export const kstYear = kstYearOf;

export interface TaxCalculatorInput {
  transactions: UnifiedTransaction[];
  year: number;
  confirmedLosses?: ConfirmedLoss[];
  deemedCostPrices?: Map<string, number>;
  method?: TaxMethod;
  // 본법 제37조 제6항·시행령 제88조 제4항·제5항: 자격 확인 후 코인별 50% 적용.
  // 적용 코인은 모든 매도가액의 50%를 필요경비로 의제. 시가 의제·평균단가·부대비용 모두 무시.
  imputedExpenseCoins?: Set<string>;
  // Legacy selections without a qualifying confirmation must be reconfirmed.
  imputedExpenseEligibility?: ReadonlyMap<string, ImputedExpenseEligibility>;
}

interface ConsumeOutcome {
  costBasisKRW: number;
  consumedLots: ConsumedLot[];
  buyFeeKRW: number;
  orphan: boolean;
}

function makeLot(
  tx: UnifiedTransaction,
  snapshots: Map<string, number> | undefined,
  warnings: string[],
): Lot {
  const r = applyDeemedCost(tx, snapshots);
  if (r.warning) warnings.push(r.warning);
  return {
    id: uuid(),
    coin: tx.coin,
    amount: tx.amount,
    originalAmount: tx.amount,
    pricePerUnitKRW: r.pricePerUnitKRW,
    // FIFO/MA는 참고 경로. 거주자 총평균법(실취득가 매수는 totalKRW 기준, #5)과
    // 의도적으로 다르게 단가×수량 유지. 거주자 신고는 calculateTaxTotalAverage 경로를 쓴다.
    totalCostKRW: roundKRW(r.pricePerUnitKRW * tx.amount),
    feeKRW: tx.feeKRW,
    date: tx.date,
    exchange: tx.exchange,
    isDeemedCost: r.isDeemedCost,
  };
}

function consumeWithFallback(
  engine: TaxEngine,
  tx: UnifiedTransaction,
): ConsumeOutcome {
  try {
    const r = engine.consumeLots(tx.coin, tx.amount);
    return { ...r, orphan: false };
  } catch {
    return {
      costBasisKRW: tx.totalKRW,
      consumedLots: [],
      buyFeeKRW: 0,
      orphan: true,
    };
  }
}

export function buildSummary(
  gains: RealizedGain[],
  txs: UnifiedTransaction[],
  year: number,
): CoinSummary[] {
  const map = new Map<string, CoinSummary>();
  for (const tx of txs) {
    if (kstYear(tx.date) !== year) continue;
    const s = map.get(tx.coin) ?? {
      coin: tx.coin,
      totalBuyKRW: 0,
      totalSellKRW: 0,
      realizedPnLKRW: 0,
      totalFeeKRW: 0,
      transactionCount: 0,
    };
    if (tx.type === 'BUY') s.totalBuyKRW += tx.totalKRW;
    if (tx.type === 'SELL') s.totalSellKRW += tx.totalKRW;
    s.totalFeeKRW += tx.feeKRW;
    s.transactionCount += 1;
    map.set(tx.coin, s);
  }
  for (const g of gains) {
    const s = map.get(g.coin);
    if (s) s.realizedPnLKRW += g.pnlKRW;
  }
  return Array.from(map.values()).sort((a, b) =>
    a.coin.localeCompare(b.coin),
  );
}

// 거래소 × 코인 매트릭스. summary와 동일한 합계 로직이지만 key가 `${exchange}|${coin}`.
// realizedPnLKRW는 RealizedGain.exchange(=매도 거래소) 기준. 매수만 일어난 코인-거래소는 PnL=0.
export function buildSummaryByExchange(
  gains: RealizedGain[],
  txs: UnifiedTransaction[],
  year: number,
): ExchangeCoinSummary[] {
  const map = new Map<string, ExchangeCoinSummary>();
  const keyOf = (exchange: string, coin: string) => `${exchange}|${coin}`;

  for (const tx of txs) {
    if (kstYear(tx.date) !== year) continue;
    const key = keyOf(tx.exchange, tx.coin);
    const s = map.get(key) ?? {
      exchange: tx.exchange,
      coin: tx.coin,
      totalBuyKRW: 0,
      totalSellKRW: 0,
      realizedPnLKRW: 0,
      totalFeeKRW: 0,
      transactionCount: 0,
    };
    if (tx.type === 'BUY') s.totalBuyKRW += tx.totalKRW;
    if (tx.type === 'SELL') s.totalSellKRW += tx.totalKRW;
    s.totalFeeKRW += tx.feeKRW;
    s.transactionCount += 1;
    map.set(key, s);
  }
  for (const g of gains) {
    const key = keyOf(g.exchange, g.coin);
    const s = map.get(key);
    if (s) s.realizedPnLKRW += g.pnlKRW;
  }
  return Array.from(map.values()).sort((a, b) => {
    const e = a.exchange.localeCompare(b.exchange);
    return e !== 0 ? e : a.coin.localeCompare(b.coin);
  });
}

// 매도된 코인의 매수 기록이 없는 경우(orphan) 모은 진단 정보. 안내 메시지에 활용.
interface OrphanInfo {
  count: number;
  exchanges: Set<string>;
  firstDate: Date;
  lastDate: Date;
  totalAmount: number;
}

function formatOrphanDate(d: Date): string {
  // KST 기준 YYYY-MM-DD
  const kst = new Date(d.getTime() + 9 * 3600 * 1000);
  return kst.toISOString().slice(0, 10);
}

function formatOrphanAmount(n: number): string {
  return n.toLocaleString('ko-KR', { maximumFractionDigits: 8 });
}

// 시행령 제88조 제4항·제5항 — 필요경비 의제 50%. 적용 코인의 매도는 매도가액의 50%가 필요경비로 의제.
// 별도 부대비용 인정 안 함 (제88조 제5항). lot 추적 없음, 평균단가 무시.
export function buildImputedRealizedGain(tx: UnifiedTransaction): RealizedGain {
  // Odd-won proceeds yield a half-won expense. Keep that precision until final tax truncation.
  const costBasisKRW = tx.totalKRW * 0.5;
  return {
    id: uuid(),
    coin: tx.coin,
    sellDate: tx.date,
    sellAmount: tx.amount,
    proceedsKRW: tx.totalKRW,
    costBasisKRW,
    sellFeeKRW: 0, // 부대비용 불인정
    buyFeeKRW: 0,
    pnlKRW: tx.totalKRW - costBasisKRW,
    exchange: tx.exchange,
    consumedLots: [],
  };
}

export function buildImputedNotice(coins: string[]): TaxNotice {
  const sorted = [...coins].sort();
  const list = sorted.length <= 3 ? sorted.join(', ') : `${sorted.slice(0, 3).join(', ')} 외 ${sorted.length - 3}개`;
  return { code: 'imputed_expense', coins: sorted, message: `필요경비 의제 50% 적용 (시행령 제88조 제4항·제5항): ${list}. 같은 종류 가상자산의 양도가액 중 50%를 필요경비로 적용했어요. 부대비용은 따로 더하지 않아요.` };
}

function buildOrphanWarning(coin: string, info: OrphanInfo): string {
  const exchanges = Array.from(info.exchanges).sort();
  const exchangeStr =
    exchanges.length === 1 ? exchanges[0] : exchanges.join(', ');
  const firstStr = formatOrphanDate(info.firstDate);
  const lastStr = formatOrphanDate(info.lastDate);
  const rangeStr = firstStr === lastStr ? firstStr : `${firstStr} ~ ${lastStr}`;
  const amountStr = formatOrphanAmount(info.totalAmount);

  // 한 거래소면 "그 거래소의 다른 기간"이라 콕 짚어줄 수 있고, 여러 거래소면 일반 안내.
  const actionHint =
    exchanges.length === 1
      ? `${exchanges[0]}의 다른 기간 거래내역을 추가 업로드하거나, 외부에서 받은 코인이면 의제취득가액 적용 대상인지 확인해주세요.`
      : `각 거래소(${exchangeStr})의 매수 거래내역을 추가 업로드하거나, 외부에서 받은 코인이면 의제취득가액 적용 대상인지 확인해주세요.`;

  return `${coin} 매도 ${info.count}건의 매수 기록이 없어요 (${exchangeStr} · ${rangeStr}, 총 ${amountStr} ${coin}). 손익은 0원으로 계산했어요. ${actionHint}`;
}

export function calculateTax(input: TaxCalculatorInput): TaxResult {
  const method: TaxMethod = input.method ?? 'totalAverage';

  // 시행령 제88조 제1항 거주자 총평균법 — 메인 경로. lot 추적 없이 연 단위 평균.
  if (method === 'totalAverage') {
    return calculateTaxTotalAverage(input);
  }

  // FIFO·이동평균 참고 계산. 거주자 또는 비거주자 신고세액으로 사용하지 않는다.
  const engine: TaxEngine = method === 'avg' ? new MAEngine() : new FIFOEngine();
  const realizedGains: RealizedGain[] = [];
  const warnings: string[] = [];
  const orphans = new Map<string, OrphanInfo>();
  const relevantCoins = new Set(input.transactions.filter(tx => kstYear(tx.date) <= input.year).map(tx => tx.coin));
  const eligibility = eligibleImputedExpenseCoins(input.imputedExpenseCoins, input.imputedExpenseEligibility, input.year, relevantCoins);
  const imputed = eligibility.coins;
  warnings.push(...eligibility.warnings);
  const imputedSeen = new Set<string>();

  for (const tx of input.transactions) {
    // 시행령 제88조 제4항·제5항 — 의제 코인은 매수 무시(lot 추적 X), 매도는 별도 처리
    if (imputed.has(tx.coin)) {
      imputedSeen.add(tx.coin);
      if (tx.type === 'SELL' && input.year >= FIRST_TAX_YEAR && kstYear(tx.date) === input.year) {
        realizedGains.push(buildImputedRealizedGain(tx));
      }
      continue;
    }

    if (tx.type === 'BUY') {
      engine.addLot(tx.coin, makeLot(tx, input.deemedCostPrices, warnings));
    } else if (tx.type === 'SELL') {
      const outcome = consumeWithFallback(engine, tx);
      const pnl = roundKRW(
        tx.totalKRW - outcome.costBasisKRW - tx.feeKRW - outcome.buyFeeKRW,
      );

      if (outcome.orphan) {
        const info = orphans.get(tx.coin);
        if (info) {
          info.count += 1;
          info.exchanges.add(tx.exchange);
          if (tx.date.getTime() < info.firstDate.getTime()) {
            info.firstDate = tx.date;
          }
          if (tx.date.getTime() > info.lastDate.getTime()) {
            info.lastDate = tx.date;
          }
          info.totalAmount += tx.amount;
        } else {
          orphans.set(tx.coin, {
            count: 1,
            exchanges: new Set([tx.exchange]),
            firstDate: tx.date,
            lastDate: tx.date,
            totalAmount: tx.amount,
          });
        }
      }

      if (input.year >= FIRST_TAX_YEAR && kstYear(tx.date) === input.year) {
        realizedGains.push({
          id: uuid(),
          coin: tx.coin,
          sellDate: tx.date,
          sellAmount: tx.amount,
          proceedsKRW: tx.totalKRW,
          costBasisKRW: outcome.costBasisKRW,
          sellFeeKRW: tx.feeKRW,
          buyFeeKRW: outcome.buyFeeKRW,
          pnlKRW: pnl,
          exchange: tx.exchange,
          consumedLots: outcome.consumedLots,
        });
      }
    }
  }

  for (const [coin, info] of orphans) {
    warnings.push(buildOrphanWarning(coin, info));
  }

  const notices = imputedSeen.size > 0
    ? [buildImputedNotice(Array.from(imputedSeen))]
    : [];

  let totalGain = 0;
  let totalLoss = 0;
  for (const g of realizedGains) {
    if (g.pnlKRW > 0) totalGain += g.pnlKRW;
    else totalLoss += g.pnlKRW;
  }
  const netPnL = totalGain + totalLoss;

  return {
    year: input.year,
    totalGainKRW: totalGain,
    totalLossKRW: Math.abs(totalLoss),
    netPnLKRW: netPnL,
    ...assessAnnualIncome(input.year, netPnL, input.confirmedLosses),
    realizedGains,
    holdingsAfter: Object.fromEntries(engine.getHoldings()),
    summary: buildSummary(realizedGains, input.transactions, input.year),
    summaryByExchange: buildSummaryByExchange(
      realizedGains,
      input.transactions,
      input.year,
    ),
    warnings,
    ...(notices.length > 0 ? { notices } : {}),
  };
}
