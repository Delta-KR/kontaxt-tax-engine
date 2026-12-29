import type { TaxResultWire } from "@kontaxt/shared";

/**
 * Buy, sell and fee totals on the historical report's summary cards, added in
 * row order. The PDF sums result.summary itself; a caller that keeps
 * only the rendered rows passes these sums instead.
 */
export function summarizeHistoricalCoins(summary: TaxResultWire["summary"]) {
  return summary.reduce(
    (sum, coin) => ({
      buy: sum.buy + coin.totalBuyKRW,
      sell: sum.sell + coin.totalSellKRW,
      fees: sum.fees + coin.totalFeeKRW,
    }),
    { buy: 0, sell: 0, fees: 0 },
  );
}
