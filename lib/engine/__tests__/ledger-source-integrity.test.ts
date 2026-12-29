import { describe, expect, it } from 'vitest';
import type { UnifiedTransactionWire } from '@kontaxt/shared';
import { ledgerSourceIssues } from '../ledger-source-integrity';
import { calculateHistoricalPnl } from '../historical-pnl';

const buy: UnifiedTransactionWire = { id: 'buy', date: '2025-01-01T00:00:00Z', type: 'BUY', coin: 'BTC', amount: 1,
  pricePerUnitKRW: 100, totalKRW: 100, feeKRW: 0, exchange: 'Upbit', originalCurrency: 'KRW',
  source: { kind: 'file', accountId: 'a', market: 'BTC/KRW', tradeId: 'same-native-trade' } };
const sale: UnifiedTransactionWire = { ...buy, id: 'sale', date: '2026-02-01T00:00:00Z', type: 'SELL', pricePerUnitKRW: 250, totalKRW: 250, source: { ...buy.source!, tradeId: 'sale' } };
describe('acquisition source integrity across calendar years', () => {
  it.each(['2025-01-01T00:00:00Z', '2026-01-01T00:00:00Z'])('detects the same native identity with conflicting amounts/date %s', (date) => {
    const rows = [buy, { ...buy, id: 'second', date, pricePerUnitKRW: 300, totalKRW: 300 }, sale];
    expect(ledgerSourceIssues(rows, 2026).map((issue) => issue.code)).toContain('identity_conflict');
    const result = calculateHistoricalPnl(rows, 2026);
    expect(result.complete).toBe(false);
    expect(result.diagnostics.map((issue) => issue.code)).toContain('ambiguous_source');
    expect(result.realizedGains).toEqual([]);
    expect(result.netPnLKRW).toBe(0);
  });
  it('detects unidentified overlap in prior-year documents without deleting actual separate same-file rows', () => {
    const a = { ...buy, source: { kind: 'file' as const, documentId: 'a'.repeat(64), row: 0 } };
    const b = { ...a, id: 'second', source: { ...a.source, documentId: 'b'.repeat(64) } };
    expect(ledgerSourceIssues([a, b, sale], 2026).map((issue) => issue.code)).toContain('unresolved_duplicate');
    expect(ledgerSourceIssues([a, { ...b, source: { ...a.source, row: 1 } }, sale], 2026)).toEqual([]);
  });
  it('does not treat two different native fills or a generated swap leg as conflicting identities', () => {
    expect(ledgerSourceIssues([buy, { ...buy, id: 'fill-2', source: { ...buy.source!, tradeId: 'second-native' } }, sale], 2026)).toEqual([]);
    expect(ledgerSourceIssues([buy, { ...buy, id: 'swap-leg', coin: 'ETH', accountingRole: 'generated' }, sale], 2026)).toEqual([]);
  });
  it('ignores conflicts entirely after the selected year', () => {
    const future = { ...buy, date: '2026-01-01T00:00:00Z', totalKRW: 300, pricePerUnitKRW: 300 };
    expect(ledgerSourceIssues([buy, future], 2025)).toEqual([]);
  });
});
