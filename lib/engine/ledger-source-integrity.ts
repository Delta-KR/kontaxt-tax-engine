import type { UnifiedTransactionWire } from '@kontaxt/shared';
import type { UnifiedTransaction } from './types';
import { cryptoComSourceKey } from './crypto-com-source';
import { retainedRowIdentity, UnresolvedTransactionTracker } from './transaction-identity';

export interface LedgerSourceIssue {
  index: number;
  code: 'identity_conflict' | 'duplicate_source' | 'unresolved_duplicate' | 'invalid_date';
}

/** Validate the whole acquisition history through a KST year, independently of
 * that year's billable count. A prior-year conflict can change current basis. */
export function ledgerSourceIssues(
  transactions: readonly (UnifiedTransaction | UnifiedTransactionWire)[],
  throughYear: number,
): LedgerSourceIssue[] {
  const issues: LedgerSourceIssue[] = [];
  const seen = new Map<string, { values: string; order?: string; index: number }>();
  const unresolved = new UnresolvedTransactionTracker();
  transactions.forEach((tx, index) => {
    const date = tx.date instanceof Date ? tx.date
      : /(?:Z|[+-]\d{2}:\d{2})$/i.test(tx.date) ? new Date(tx.date) : new Date(NaN);
    if (!Number.isFinite(date.getTime())) {
      issues.push({ index, code: 'invalid_date' });
      return;
    }
    if (new Date(date.getTime() + 9 * 3_600_000).getUTCFullYear() > throughYear) return;
    // Type/value validation and unsupported income diagnostics are separate. Do
    // not reinterpret malformed rows as economic duplicate evidence.
    if (!['BUY', 'SELL'].includes(tx.type) || tx.incomeKind ||
      ![tx.amount, tx.pricePerUnitKRW, tx.totalKRW, tx.feeKRW].every(Number.isFinite) ||
      tx.amount <= 0 || tx.pricePerUnitKRW < 0 || tx.totalKRW < 0 || tx.feeKRW < 0) return;
    // The additional swap leg shares source evidence but is a valid accounting entry.
    if (tx.accountingRole === 'generated') return;
    const values = JSON.stringify([
      tx.exchange, date.getTime(), tx.type, tx.coin, tx.amount,
      tx.originalCurrency, tx.pricePerUnitKRW, tx.totalKRW, tx.feeKRW,
      tx.incomeKind ?? null,
      cryptoComSourceKey(tx.source),
    ]);
    const identity = retainedRowIdentity(tx);
    if (identity) {
      const prior = seen.get(identity);
      if (prior) {
        const conflictingOrder = prior.order && tx.source?.orderId && prior.order !== tx.source.orderId;
        const conflict = prior.values !== values || conflictingOrder;
        if (conflict) issues.push({ index: prior.index, code: 'identity_conflict' });
        issues.push({ index, code: conflict ? 'identity_conflict' : 'duplicate_source' });
        return;
      }
      seen.set(identity, { values, order: tx.source?.orderId, index });
    }
    if (unresolved.register(tx, values)) issues.push({ index, code: 'unresolved_duplicate' });
  });
  return issues;
}
