import { createHash } from 'node:crypto';
import type { TransactionSource } from '@/lib/engine/types';
import { ParseError } from './parser.interface';

/** Fingerprint the source document, not the economic values of an individual trade. */
export function fileSourceFactory(text: string) {
  const documentId = createHash('sha256').update(text).digest('hex');
  return (
    row: number,
    market: string,
    ids: Pick<TransactionSource, 'tradeId' | 'orderId'> = {},
  ): TransactionSource => ({ kind: 'file', documentId, row, market, ...ids });
}

/** Read an actual identifier column; never derive an order ID from time or price. */
export function readSourceId(row: Record<string, string>, columns: readonly string[]): string | undefined {
  const values = new Set<string>();
  for (const column of columns) {
    if (row[`${column}_1`] !== undefined) {
      throw new ParseError('거래 식별자 컬럼이 중복돼 있어요. 거래소에서 받은 원본 파일을 확인해주세요.');
    }
    const value = row[column]?.trim();
    if (!value || /^(?:-|n\/a|null|none|undefined)$/i.test(value)) continue;
    if (value.length > 256) {
      throw new ParseError('거래 식별자가 너무 길어요. 거래소에서 받은 원본 파일을 확인해주세요.');
    }
    values.add(value);
  }
  if (values.size > 1) {
    throw new ParseError('거래 식별자 컬럼의 값이 서로 달라요. 거래소에서 받은 원본 파일을 확인해주세요.');
  }
  return values.values().next().value;
}
