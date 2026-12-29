import type { ParsedTransaction } from '@/lib/engine/types';

export class ImportConflictError extends Error {
  constructor(exchange: string, sourceNames = '파일과 API 내역') {
    super(`${exchange} ${sourceNames}의 계정을 대조할 수 없어 함께 계산하지 않았어요. 기존 내역은 그대로 있어요. 같은 가져오기 방식으로 이어서 준비해 주세요.`);
    this.name = 'ImportConflictError';
  }
}

/**
 * CSV exports do not currently establish the API's opaque account identity.
 * Keep both import directions closed until review can establish that mapping;
 * value-based deduplication would otherwise erase fills or count them twice.
 */
export function assertCompatibleImportSources(transactions: readonly ParsedTransaction[]): void {
  const kinds = new Map<string, Set<'file' | 'api'>>();
  const fileMappings = new Map<string, Set<'mapped' | 'native'>>();
  for (const tx of transactions) {
    if (tx.source?.kind === 'manual') continue;
    const exchange = tx.exchange.trim().toLowerCase();
    const seen = kinds.get(exchange) ?? new Set<'file' | 'api'>();
    seen.add(tx.source?.kind === 'api' ? 'api' : 'file');
    if (seen.size > 1) throw new ImportConflictError(tx.exchange);
    kinds.set(exchange, seen);
    if (tx.source?.kind !== 'api') {
      const mappings = fileMappings.get(exchange) ?? new Set<'mapped' | 'native'>();
      mappings.add(tx.source?.accountId?.startsWith('mapped:') ? 'mapped' : 'native');
      if (mappings.size > 1) {
        throw new ImportConflictError(tx.exchange, '원본 형식과 열 연결 내역');
      }
      fileMappings.set(exchange, mappings);
    }
  }
}
