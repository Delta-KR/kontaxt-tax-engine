import type { ParsedTransaction } from './types';
import { cryptoComSourceKey } from './crypto-com-source';
import { assertOrderFeeAllocationCompatibility } from './order-fee-allocation';
import { retainedRowIdentity, UnresolvedTransactionTracker } from './transaction-identity';

function valuesKey(tx: ParsedTransaction): string {
  return JSON.stringify([
    tx.exchange, tx.date.getTime(), tx.type, tx.coin, tx.amount,
    tx.pricePerUnit, tx.total, tx.fee, tx.quoteCurrency, tx.feeCurrency,
    tx.incomeKind ?? null,
    cryptoComSourceKey(tx.source),
  ]);
}

export interface DedupeResult {
  unique: ParsedTransaction[];
  duplicates: number;
  /** Same identity, different financial values: preserve both for review. */
  identityConflicts: number;
  /** Equal values across documents or unidentified rows remain unresolved, not deleted. */
  unresolvedDuplicateRows: number;
}

export function dedupeParsedTransactions(txs: readonly ParsedTransaction[]): DedupeResult {
  assertOrderFeeAllocationCompatibility(txs);
  const seen = new Map<string, Map<string, number>>();
  const unresolved = new UnresolvedTransactionTracker();
  const unique: ParsedTransaction[] = [];
  let identityConflicts = 0;
  let unresolvedDuplicateRows = 0;
  for (const tx of txs) {
    const identity = retainedRowIdentity(tx);
    const values = valuesKey(tx);
    if (identity) {
      const prior = seen.get(identity);
      const duplicateIndex = prior?.get(values);
      if (duplicateIndex !== undefined) {
        const original = unique[duplicateIndex];
        const originalOrder = original.source?.orderId;
        const incomingOrder = tx.source?.orderId;
        if (originalOrder && incomingOrder && originalOrder !== incomingOrder) {
          identityConflicts++;
          unique.push(tx);
          continue;
        }
        // An API import may supply a native order ID absent in an earlier file.
        // Preserve this evidence without changing either input object or fill values.
        if (!originalOrder && incomingOrder && original.source) {
          unique[duplicateIndex] = { ...original, source: { ...original.source, orderId: incomingOrder } };
        }
        continue;
      }
      if (prior) identityConflicts++;
      if (prior) prior.set(values, unique.length);
      else seen.set(identity, new Map([[values, unique.length]]));
    }
    if (unresolved.register(tx, values)) unresolvedDuplicateRows++;
    unique.push(tx);
  }
  return {
    unique, duplicates: txs.length - unique.length,
    identityConflicts, unresolvedDuplicateRows,
  };
}
