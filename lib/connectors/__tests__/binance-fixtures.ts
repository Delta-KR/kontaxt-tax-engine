import type { CalculatePayload, ParsedTransactionWire } from '@kontaxt/shared';

export function binanceTestPayload(rows: ParsedTransactionWire[]): CalculatePayload {
  return {
    newParsed: rows, allParsed: rows,
    allUnified: rows.map((row) => ({
      id: row.id, date: row.date, type: row.type, coin: row.coin, amount: row.amount,
      pricePerUnitKRW: row.pricePerUnit, totalKRW: row.total, feeKRW: row.fee,
      exchange: row.exchange, originalCurrency: row.quoteCurrency, source: row.source,
      accountingRole: 'source',
    })),
    result: {
      year: 2026, totalGainKRW: 0, totalLossKRW: 0, netPnLKRW: 0, deductionKRW: 2_500_000,
      taxableIncomeKRW: 0, taxAmountKRW: 0, incomeTaxKRW: 0, localTaxKRW: 0,
      realizedGains: [], holdingsAfter: {}, summary: [], summaryByExchange: [], warnings: [],
    },
    year: 2026, method: 'totalAverage',
  };
}
