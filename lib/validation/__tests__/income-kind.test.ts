import { describe, expect, it } from 'vitest';
import { parsedTransactionSchema } from '../calculate';
import { unifiedTransactionSchema } from '../report';
import { calculateHistoricalPnl } from '@/lib/engine/historical-pnl';

const unified = { id: 'income', date: '2026-01-01T00:00:00Z', type: 'BUY', coin: 'BTC', amount: 1,
  pricePerUnitKRW: 0, totalKRW: 0, feeKRW: 0, exchange: 'Upbit', originalCurrency: 'KRW' };
const parsed = { id: 'income', date: unified.date, type: 'BUY', coin: 'BTC', amount: 1,
  pricePerUnit: 0, total: 0, fee: 0, exchange: 'Upbit', quoteCurrency: 'KRW', feeCurrency: 'KRW' };
describe('income classification survives every serialization boundary', () => {
  it.each(['airdrop', 'staking', 'mining', 'lending', 'hardfork'])('preserves %s in parsed and unified requests', (incomeKind) => {
    expect(parsedTransactionSchema.parse({ ...parsed, incomeKind }).incomeKind).toBe(incomeKind);
    expect(unifiedTransactionSchema.parse({ ...unified, incomeKind }).incomeKind).toBe(incomeKind);
  });
  it('rejects an unknown source classification instead of stripping it', () => {
    expect(unifiedTransactionSchema.safeParse({ ...unified, incomeKind: 'unknown' }).success).toBe(false);
    expect(parsedTransactionSchema.safeParse({ ...parsed, incomeKind: 'unknown' }).success).toBe(false);
  });
  it('does not turn schema-parsed airdrop into zero-cost historical trading profit', () => {
    const rows = [{ ...unified, incomeKind: 'airdrop' }, { ...unified, id: 'sell', date: '2026-02-01T00:00:00Z', type: 'SELL', totalKRW: 123, pricePerUnitKRW: 123 }].map((tx) => unifiedTransactionSchema.parse(tx));
    const result = calculateHistoricalPnl(rows, 2026);
    expect(result.complete).toBe(false);
    expect(result.realizedGains).toEqual([]);
    expect(result.netPnLKRW).toBe(0);
    expect(result.diagnostics.map((item) => item.code)).toContain('unsupported_type');
  });
});
