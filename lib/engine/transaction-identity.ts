import type { TransactionSource } from './types';

export interface IdentifiableTransaction {
  id?: string;
  exchange: string;
  coin?: string;
  quoteCurrency?: string;
  originalCurrency?: string;
  source?: TransactionSource;
}

export function sourceScope(tx: IdentifiableTransaction): string[] {
  return [
    tx.exchange.trim().toLowerCase(),
    tx.source?.accountId?.trim() ?? '',
    (tx.source?.market ?? `${tx.coin ?? ''}/${tx.quoteCurrency ?? tx.originalCurrency ?? ''}`)
      .trim().toUpperCase(),
  ];
}

export function sourceIdentity(tx: IdentifiableTransaction): string | undefined {
  const source = tx.source;
  if (source?.kind === 'manual') return undefined;
  if (source?.tradeId?.trim()) {
    return JSON.stringify(['trade', ...sourceScope(tx), source.tradeId.trim()]);
  }
  if (source?.documentId && typeof source.row === 'number' && Number.isInteger(source.row) && source.row >= 0) {
    return JSON.stringify(['row', tx.exchange.trim().toLowerCase(),
      source.accountId?.trim() ?? '', source.documentId, source.row]);
  }
  return undefined;
}

/** A retained internal ID only identifies a saved row. It cannot match a new export/API row. */
export function retainedRowIdentity(tx: IdentifiableTransaction): string | undefined {
  return sourceIdentity(tx) ?? (tx.id?.trim()
    ? JSON.stringify(['saved', ...sourceScope(tx), tx.id.trim()])
    : undefined);
}

interface PotentialOverlap {
  unidentified: boolean;
  native: boolean;
  documents: Set<string>;
}

/**
 * A document row identifies a re-import, but cannot prove whether another export
 * overlaps it. Flag equal economic values across documents without deleting them.
 * Equal rows within the SAME document and two different native fill IDs are not
 * overlap evidence. Scope comparisons by exchange/account/market.
 */
export class UnresolvedTransactionTracker {
  private readonly seen = new Map<string, PotentialOverlap>();

  register(tx: IdentifiableTransaction, economicValues: string): boolean {
    const key = JSON.stringify([...sourceScope(tx), economicValues]);
    const previous = this.seen.get(key);
    const source = tx.source;
    const native = source?.kind !== 'manual' && Boolean(source?.tradeId?.trim());
    const document = !native && source?.kind === 'file' && source.documentId
      && typeof source.row === 'number' && Number.isInteger(source.row) && source.row >= 0
      ? source.documentId : undefined;

    let unresolved = false;
    if (previous) {
      if (native) unresolved = previous.unidentified || previous.documents.size > 0;
      else if (document) {
        unresolved = previous.unidentified || previous.native
          || previous.documents.size > (previous.documents.has(document) ? 1 : 0);
      } else unresolved = true;
    }
    const next = previous ?? { unidentified: false, native: false, documents: new Set<string>() };
    if (native) next.native = true;
    else if (document) next.documents.add(document);
    else next.unidentified = true;
    this.seen.set(key, next);
    return unresolved;
  }
}
