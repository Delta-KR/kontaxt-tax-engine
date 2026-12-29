import { describe, it, expect } from 'vitest';
import { dedupeParsedTransactions } from '../dedupe';
import type { ParsedTransaction } from '../types';

let counter = 0;
function tx(p: Partial<ParsedTransaction> = {}): ParsedTransaction {
  return {
    id: `tx-${++counter}`,
    date: new Date('2027-06-01T10:00:00+09:00'),
    type: 'BUY', coin: 'BTC', amount: 0.1, pricePerUnit: 50_000_000,
    total: 5_000_000, fee: 0, exchange: 'Upbit', quoteCurrency: 'KRW', feeCurrency: 'KRW',
    ...p,
  };
}

const native = { kind: 'file' as const, tradeId: 'fill-1', orderId: 'order-1', market: 'BTC/KRW' };
const documentId = 'a'.repeat(64);

describe('dedupeParsedTransactions with source identity', () => {
  it('accepts an empty ledger', () => {
    expect(dedupeParsedTransactions([])).toEqual({ unique: [], duplicates: 0, identityConflicts: 0, unresolvedDuplicateRows: 0 });
  });
  it('keeps separate identical high-frequency fills without source IDs', () => {
    const result = dedupeParsedTransactions([tx(), tx()]);
    expect(result.unique).toHaveLength(2);
    expect(result.duplicates).toBe(0);
    expect(result.unresolvedDuplicateRows).toBe(1);
  });
  it('deduplicates an exact saved-row replay', () => {
    const original = tx();
    const result = dedupeParsedTransactions([original, { ...original }]);
    expect(result.unique).toEqual([original]);
    expect(result.duplicates).toBe(1);
  });
  it('deduplicates the same native fill despite different application UUIDs', () => {
    const original = tx({ source: native });
    const result = dedupeParsedTransactions([original, tx({ source: native })]);
    expect(result.unique).toEqual([original]);
    expect(result.duplicates).toBe(1);
  });
  it('retains two distinct native fill IDs in one order with identical values', () => {
    const result = dedupeParsedTransactions([
      tx({ source: native }), tx({ source: { ...native, tradeId: 'fill-2' } }),
    ]);
    expect(result.unique).toHaveLength(2);
    expect(result.unresolvedDuplicateRows).toBe(0);
  });
  it('preserves conflicting values under the same native ID and reports them', () => {
    const a = tx({ source: native });
    const b = tx({ source: native, amount: 0.2 });
    const result = dedupeParsedTransactions([a, b, { ...b, id: 'replay' }]);
    expect(result.unique).toEqual([a, b]);
    expect(result.identityConflicts).toBe(1);
    expect(result.duplicates).toBe(1);
  });
  it('includes exchange, account and market in native identity scope', () => {
    const result = dedupeParsedTransactions([
      tx({ source: native }),
      tx({ exchange: 'Bybit', source: native }),
      tx({ source: { ...native, accountId: 'account-2' } }),
      tx({ source: { ...native, market: 'BTC/USDT' } }),
    ]);
    expect(result.unique).toHaveLength(4);
  });
  it('matches file/API only when native ID, account and market agree', () => {
    const result = dedupeParsedTransactions([
      tx({ source: { ...native, accountId: 'account-1' } }),
      tx({ source: { ...native, kind: 'api', accountId: 'account-1' } }),
    ]);
    expect(result.unique).toHaveLength(1);
  });
  it('deduplicates exact document rows while retaining two equal rows within the document', () => {
    const a = tx({ source: { kind: 'file', documentId, row: 0 } });
    const b = tx({ source: { kind: 'file', documentId, row: 1 } });
    const result = dedupeParsedTransactions([a, b, { ...a, id: 'reuploaded' }]);
    expect(result.unique).toEqual([a, b]);
    expect(result.duplicates).toBe(1);
  });
  it('does not infer overlap between different documents without native IDs', () => {
    const result = dedupeParsedTransactions([
      tx({ source: { kind: 'file', documentId, row: 0 } }),
      tx({ source: { kind: 'file', documentId: 'b'.repeat(64), row: 0 } }),
    ]);
    expect(result.unique).toHaveLength(2);
    expect(result.unresolvedDuplicateRows).toBe(1);
  });
  it('does not flag distinct equal rows inside one document as an unresolved overlap', () => {
    const result = dedupeParsedTransactions([
      tx({ source: { kind: 'file', documentId, row: 0 } }),
      tx({ source: { kind: 'file', documentId, row: 1 } }),
    ]);
    expect(result.unique).toHaveLength(2);
    expect(result.unresolvedDuplicateRows).toBe(0);
  });
  it('scopes possible document overlaps by account and market', () => {
    const file = { kind: 'file' as const, documentId, row: 0, market: 'BTC/KRW', accountId: 'one' };
    const result = dedupeParsedTransactions([
      tx({ source: file }),
      tx({ source: { ...file, documentId: 'b'.repeat(64), accountId: 'two' } }),
      tx({ source: { ...file, documentId: 'c'.repeat(64), market: 'BTC/USDT' } }),
    ]);
    expect(result.unique).toHaveLength(3);
    expect(result.unresolvedDuplicateRows).toBe(0);
  });
  it('flags a native-ID row overlapping an unidentified file row in either import order', () => {
    const file = tx({ source: { kind: 'file', documentId, row: 0, market: 'BTC/KRW' } });
    const api = tx({ source: { ...native, kind: 'api' } });
    for (const rows of [[file, api], [api, file]]) {
      expect(dedupeParsedTransactions(rows)).toMatchObject({ duplicates: 0, unresolvedDuplicateRows: 1 });
    }
  });
  it('does not round different legacy quantities into one transaction', () => {
    expect(dedupeParsedTransactions([tx({ amount: 0.1 + 0.2 }), tx({ amount: 0.3 })]).unique).toHaveLength(2);
  });
  it('does not treat a manually entered native ID as source evidence', () => {
    expect(dedupeParsedTransactions([
      tx({ source: { ...native, kind: 'manual' } }), tx({ source: { ...native, kind: 'manual' } }),
    ]).unique).toHaveLength(2);
  });
  it('retains order evidence supplied by a later matching API fill without mutating the file row', () => {
    const file = tx({ source: { ...native, orderId: undefined } });
    const api = tx({ source: { ...native, kind: 'api' } });
    const result = dedupeParsedTransactions([file, api]);
    expect(result.duplicates).toBe(1);
    expect(result.unique[0].source?.orderId).toBe(native.orderId);
    expect(file.source?.orderId).toBeUndefined();
  });
  it('reports contradictory order IDs on the same native fill', () => {
    const result = dedupeParsedTransactions([
      tx({ source: native }), tx({ source: { ...native, orderId: 'different-order' } }),
    ]);
    expect(result.unique).toHaveLength(2);
    expect(result.identityConflicts).toBe(1);
  });
});
