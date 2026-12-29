import type { ParseError as CsvError } from 'papaparse';
import { ParseError } from './parser.interface';

/** Papa object rows cannot preserve a cell named __proto__. */
export function assertCsvRecordHeaders(fields: readonly string[] | undefined, exchange: string): void {
  if (fields?.includes('__proto__')) {
    throw new ParseError(`${exchange} CSV에 읽을 수 없는 열 이름 __proto__가 있어요. 원본 거래내역 파일의 열 이름을 확인한 뒤 다시 올려 주세요.`);
  }
}

/** A populated unknown column still makes this a nonblank record. */
export function isBlankCsvRecord(row: Record<string, unknown>): boolean {
  return Object.values(row).every(value => typeof value === 'string'
    ? value.trim() === ''
    : Array.isArray(value) && value.every(cell => typeof cell === 'string' && cell.trim() === ''));
}

/** Keep record positions for source identities; do not remove blank rows before parsing. */
export function firstNonBlankCsvError(errors: CsvError[], rows: Record<string, unknown>[]): CsvError | undefined {
  return errors.find(error => !(error.type === 'FieldMismatch' && error.row !== undefined
    && rows[error.row] && isBlankCsvRecord(rows[error.row])));
}

/** Reject a damaged trade rather than return the successful prefix of a file. */
export function assertRequiredTradeCells(
  row: Record<string, unknown>, columns: readonly string[], exchange: string, rowIndex: number,
): void {
  const missing = columns.filter(column => typeof row[column] !== 'string' || row[column].trim() === '');
  if (missing.length) {
    throw new ParseError(`${exchange} CSV의 거래 데이터 ${rowIndex + 1}번째 행에 ${missing.join('·')} 값이 없어요. 원본 CSV에서 이 행을 확인한 뒤 다시 올려 주세요.`);
  }
}
