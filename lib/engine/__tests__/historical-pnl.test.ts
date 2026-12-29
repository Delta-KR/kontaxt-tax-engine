import { describe, expect, it } from 'vitest';
import type { UnifiedTransaction } from '../types';
import { unifiedToWire } from '../wire';
import { calculateHistoricalPnl, HISTORICAL_PNL_DISCLAIMER } from '../historical-pnl';

function tx(id: string, type: 'BUY' | 'SELL', date: string, amount: number, totalKRW: number, feeKRW = 0, coin = 'BTC'): UnifiedTransaction {
  return { id, type, date: new Date(date), coin, amount, totalKRW, feeKRW,
    pricePerUnitKRW: totalKRW / amount, exchange: 'Upbit', originalCurrency: 'KRW',
    source: { kind: 'file', tradeId: id } };
}
const at = (month: number, day = 1) => `2026-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}T00:00:00+09:00`;

describe('actual historical PnL, independent of deemed acquisition and taxation', () => {
  it('values a 123 KRW sale from actual purchases and both buying/selling fees', () => {
    const result = calculateHistoricalPnl([
      tx('buy', 'BUY', at(1), 2, 200, 2), tx('sell', 'SELL', at(2), 1, 123, 3),
    ], 2026);
    expect(result).toMatchObject({ purpose: 'historical-pnl', complete: true, year: 2026,
      netPnLKRW: 19, totalGainKRW: 19, totalLossKRW: 0,
      deductionKRW: 0, taxableIncomeKRW: 0, taxAmountKRW: 0, incomeTaxKRW: 0, localTaxKRW: 0,
      diagnostics: [], disclaimer: HISTORICAL_PNL_DISCLAIMER });
    expect(result.realizedGains[0]).toMatchObject({ proceedsKRW: 123, costBasisKRW: 100, buyFeeKRW: 1, sellFeeKRW: 3, pnlKRW: 19 });
    expect(result.holdingsAfter.BTC[0]).toMatchObject({ amount: 1, totalCostKRW: 101, isDeemedCost: false });
    expect(result.warnings).toContain(HISTORICAL_PNL_DISCLAIMER);
  });

  it('uses annual total average even when the second purchase follows the sale', () => {
    const result = calculateHistoricalPnl([
      tx('first-buy', 'BUY', at(1), 1, 100, 2), tx('sell', 'SELL', at(2), 1, 150, 3),
      tx('later-buy', 'BUY', at(12), 1, 300, 4),
    ], 2026);
    expect(result.netPnLKRW).toBe(-56); // 150 - (100+300)/2 - (2+4)/2 - 3
    expect(result.totalLossKRW).toBe(56);
    expect(result.holdingsAfter.BTC[0].totalCostKRW).toBe(203);
  });

  it('carries actual purchase cost and fees through multiple years without carrying old profits', () => {
    const rows = [
      tx('buy-2024', 'BUY', '2024-01-01T00:00:00Z', 2, 200, 20),
      tx('sell-2024', 'SELL', '2024-02-01T00:00:00Z', 1, 200, 5),
      tx('buy-2025', 'BUY', '2025-01-01T00:00:00Z', 1, 300, 30),
      tx('sell-2025', 'SELL', '2025-02-01T00:00:00Z', 1, 260, 5),
      tx('buy-2026', 'BUY', at(1), 1, 100, 10), tx('sell-2026', 'SELL', at(2), 2, 400, 4),
    ];
    const result2025 = calculateHistoricalPnl(rows, 2025);
    expect(result2025.netPnLKRW).toBe(35);
    expect(result2025.holdingsAfter.BTC[0].totalCostKRW).toBe(220);
    const result2026 = calculateHistoricalPnl(rows, 2026);
    expect(result2026.netPnLKRW).toBe(66);
    expect(result2026.realizedGains).toHaveLength(1);
    expect(result2026.holdingsAfter).toEqual({});
  });

  it('retains opening inventory when the selected year contains no trade', () => {
    const result = calculateHistoricalPnl([tx('old-buy', 'BUY', '2019-01-01T00:00:00Z', 2, 200, 10)], 2026);
    expect(result.netPnLKRW).toBe(0);
    expect(result.holdingsAfter.BTC[0]).toMatchObject({ amount: 2, totalCostKRW: 210 });
    expect(result.complete).toBe(true);
  });

  it('conserves rounded acquisition cost and fees across three annual carry balances', () => {
    const rows = [tx('buy', 'BUY', '2024-01-01T00:00:00Z', 3, 5, 2),
      ...[2024, 2025, 2026].map((year) => tx(`sell-${year}`, 'SELL', `${year}-06-01T00:00:00Z`, 1, 4)),
    ];
    const results = [2024, 2025, 2026].map((year) => calculateHistoricalPnl(rows, year));
    const gains = results.flatMap((result) => result.realizedGains);
    expect(gains.reduce((sum, gain) => sum + gain.costBasisKRW, 0)).toBe(5);
    expect(gains.reduce((sum, gain) => sum + gain.buyFeeKRW, 0)).toBe(2);
    expect(results.reduce((sum, result) => sum + result.netPnLKRW, 0)).toBe(5);
    expect(results[2].holdingsAfter).toEqual({});
  });

  it('uses KST year boundaries and excludes later years from gains and acquisition cost', () => {
    const rows = [
      tx('2019-buy', 'BUY', '2019-12-31T14:59:59.999Z', 1, 100),
      tx('2020-sell', 'SELL', '2020-12-31T14:59:59.999Z', 1, 123),
      tx('2021-buy', 'BUY', '2020-12-31T15:00:00.000Z', 1, 999999),
      tx('2027-sell', 'SELL', '2027-01-01T00:00:00Z', 99, 999999),
    ];
    const result = calculateHistoricalPnl(rows, 2020);
    expect(result.netPnLKRW).toBe(23);
    expect(result.summary[0]).toMatchObject({ totalBuyKRW: 0, totalSellKRW: 123, transactionCount: 1 });
    expect(result.holdingsAfter).toEqual({});
    expect(result.diagnostics).toEqual([]);
  });

  it('does not allow future-year purchases, even malformed ones, to change the selected year', () => {
    const rows = [tx('buy', 'BUY', at(1), 1, 100), tx('sell', 'SELL', at(2), 1, 123)];
    const future = { ...tx('future', 'BUY', '2027-01-01T00:00:00Z', 1, 9999), feeKRW: -9999 };
    expect(calculateHistoricalPnl([...rows, future], 2026)).toEqual(calculateHistoricalPnl(rows, 2026));
  });

  it('accepts wire dates, preserves inputs, and produces stable gain IDs after a value correction', () => {
    const buy = tx('random-buy-id', 'BUY', at(1), 1, 100, 1);
    const sell = { ...tx('random-sell-id', 'SELL', at(2), 1, 123, 2),
      source: { kind: 'api' as const, accountId: 'a', market: 'BTC/KRW', tradeId: 'source-sell', orderId: 'order' } };
    const rows = [buy, sell].map(unifiedToWire);
    const original = JSON.stringify(rows);
    const first = calculateHistoricalPnl(rows, 2026);
    const reordered = calculateHistoricalPnl([...rows].reverse(), 2026);
    const revised = calculateHistoricalPnl([rows[0], { ...rows[1], id: 'new-normalization-id', totalKRW: 150, pricePerUnitKRW: 150 }], 2026);
    expect(reordered).toEqual(first);
    expect(JSON.stringify(rows)).toBe(original);
    expect(revised.realizedGains[0].id).toBe(first.realizedGains[0].id);
    expect(revised.netPnLKRW - first.netPnLKRW).toBe(27);
  });

  it('conserves actual cost, fees and proceeds when a sale is split into executions', () => {
    const buy = tx('buy', 'BUY', at(1), 3, 5, 2);
    const single = calculateHistoricalPnl([buy, tx('sell', 'SELL', at(2), 3, 12, 3)], 2026);
    const split = calculateHistoricalPnl([buy,
      tx('sell-1', 'SELL', at(2), 1, 4, 1), tx('sell-2', 'SELL', at(2), 1, 4, 1), tx('sell-3', 'SELL', at(2), 1, 4, 1),
    ], 2026);
    expect(split.netPnLKRW).toBe(single.netPnLKRW);
    expect(split.netPnLKRW).toBe(2);
    expect(split.realizedGains.reduce((sum, gain) => sum + gain.costBasisKRW, 0)).toBe(5);
    expect(split.realizedGains.reduce((sum, gain) => sum + gain.buyFeeKRW, 0)).toBe(2);
    for (const gain of split.realizedGains) {
      expect(gain.proceedsKRW - gain.costBasisKRW - gain.buyFeeKRW - gain.sellFeeKRW).toBe(gain.pnlKRW);
    }
  });

  it('tolerates floating-point quantity dust without hiding a genuine tiny-quantity deficit', () => {
    const result = calculateHistoricalPnl([tx('buy', 'BUY', at(1), 0.3, 30, 3),
      ...[1, 2, 3].map((i) => tx(`sell-${i}`, 'SELL', at(2), 0.1, 13, 1)),
    ], 2026);
    expect(result.complete).toBe(true);
    expect(result.netPnLKRW).toBe(3);
    expect(result.holdingsAfter).toEqual({});
    const tiny = calculateHistoricalPnl([tx('buy', 'BUY', at(1), 1e-10, 10), tx('sell', 'SELL', at(2), 2e-10, 20)], 2026);
    expect(tiny.complete).toBe(false);
    expect(tiny.diagnostics[0].code).toBe('excess_disposal');
  });

  it('does not invent zero acquisition cost or reuse inventory after an excessive sale', () => {
    const missing = calculateHistoricalPnl([tx('sell', 'SELL', at(2), 1, 500, 5)], 2026);
    expect(missing).toMatchObject({ complete: false, netPnLKRW: 0, realizedGains: [] });
    expect(missing.diagnostics[0]).toMatchObject({ code: 'missing_acquisition', transactionId: 'sell', missingAmount: 1 });
    const excess = calculateHistoricalPnl([tx('buy', 'BUY', at(1), 1, 100),
      tx('oversell', 'SELL', at(2), 2, 300), tx('later-sell', 'SELL', at(3), 1, 200),
    ], 2026);
    expect(excess.complete).toBe(false);
    expect(excess.realizedGains).toEqual([]);
    expect(excess.diagnostics.map((d) => d.availableAmount)).toEqual([1, 0]);
    expect(excess.holdingsAfter).toEqual({});
  });

  it('keeps a prior-year inventory gap visible even when current-year trades can be valued', () => {
    const result = calculateHistoricalPnl([tx('old-orphan', 'SELL', '2025-01-01T00:00:00Z', 1, 300),
      tx('buy', 'BUY', at(1), 1, 100), tx('sell', 'SELL', at(2), 1, 123),
    ], 2026);
    expect(result.netPnLKRW).toBe(23);
    expect(result.complete).toBe(false);
    expect(result.diagnostics[0].year).toBe(2025);
  });

  it('includes both normalized swap legs and reconciles coin/exchange subtotals to PnL', () => {
    const source = { kind: 'api' as const, accountId: 'a', market: 'ETH/BTC', tradeId: 'swap' };
    const rows = [tx('buy-btc', 'BUY', at(1), 2, 200),
      { ...tx('swap-sell', 'SELL', at(2), 1, 150, 2), exchange: 'Binance', source, accountingRole: 'source' as const },
      { ...tx('swap-buy', 'BUY', at(2), 3, 150, 0, 'ETH'), exchange: 'Binance', source, accountingRole: 'generated' as const },
      tx('sell-eth', 'SELL', at(3), 1, 60, 1, 'ETH'),
    ];
    const result = calculateHistoricalPnl(rows, 2026);
    expect(result.netPnLKRW).toBe(57);
    expect(result.summary.map((row) => [row.coin, row.realizedPnLKRW])).toEqual([['BTC', 48], ['ETH', 9]]);
    expect(result.summaryByExchange.reduce((sum, row) => sum + row.realizedPnLKRW, 0)).toBe(result.netPnLKRW);
    expect(result.realizedGains.reduce((sum, row) => sum + row.pnlKRW, 0)).toBe(result.netPnLKRW);
  });

  it('diagnoses malformed dates, numeric values, unsplit swaps and non-trade income', () => {
    const base = unifiedToWire(tx('bad', 'BUY', at(1), 1, 100));
    const rows = [{ ...base, date: '2026-01-01T00:00:00' }, { ...base, amount: NaN },
      { ...base, feeKRW: -1 }, { ...base, type: 'SWAP' as const },
      { ...tx('airdrop', 'BUY', at(2), 1, 0), incomeKind: 'airdrop' as const }];
    const result = calculateHistoricalPnl(rows, 2026);
    expect(result.complete).toBe(false);
    expect(result.diagnostics.map((d) => d.code)).toEqual(['invalid_transaction', 'invalid_transaction', 'invalid_transaction', 'unsupported_type', 'unsupported_type']);
    expect(result.netPnLKRW).toBe(0);
  });

  it('does not label overflowing acquisition arithmetic as a complete PnL result', () => {
    const rows = [tx('huge-1', 'BUY', at(1), 1, 2 ** 52), tx('huge-2', 'BUY', at(1), 1, 2 ** 52),
      tx('sell', 'SELL', at(2), 1, 123)];
    const result = calculateHistoricalPnl(rows, 2026);
    expect(result.complete).toBe(false);
    expect(result.diagnostics).toHaveLength(3);
    expect(result.diagnostics.every((diagnostic) => diagnostic.code === 'invalid_transaction')).toBe(true);
    expect(result.realizedGains).toEqual([]);
    expect(result.holdingsAfter).toEqual({});
    expect(result.netPnLKRW).toBe(0);
  });

  it.each([2019, 2029, 2026.5, NaN])('rejects unsupported target year %s', (year) => {
    expect(() => calculateHistoricalPnl([], year)).toThrow(RangeError);
  });
});
