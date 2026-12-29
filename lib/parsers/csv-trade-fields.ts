import { assertCellLength, ParseError } from './parser.interface';

// Match the whole cell before removing separators. A comma is valid only in a
// group of three integer digits; parseFloat would accept a damaged prefix.
const DECIMAL = /^[+-]?(?:(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;

export interface CsvTradeRowContext { exchange: string; row: number }

export function parseTradeNumber(raw: string, field: string, context: CsvTradeRowContext): number {
  const value = raw.trim();
  assertCellLength(value);
  if (!DECIMAL.test(value)) {
    throw new ParseError(`${context.exchange} CSV의 거래 데이터 ${context.row}번째 행 ${field} 값을 읽을 수 없어요 (값: "${raw}").`);
  }
  // Each parser also calls assertValidTradeNumbers: finite values, a positive
  // quantity, and nonnegative price/total/fee remain separate trade constraints.
  return Number(value.replace(/,/g, ''));
}

/** Preserve the export's fixed offset without letting Date repair invalid days. */
export function parseTradeDateTime(
  raw: string,
  context: CsvTradeRowContext,
  offsetMinutes: 0 | 480 | 540,
  twoDigitYear = false,
): Date {
  const match = raw.trim().match(twoDigitYear
    ? /^(\d{2})-(\d{2})-(\d{2})\s+(\d{2}):(\d{2}):(\d{2})$/
    : /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})$/);
  const invalid = () => new ParseError(
    `${context.exchange} CSV의 거래 데이터 ${context.row}번째 행 날짜가 올바르지 않아요 (값: "${raw}"). 원본 CSV에서 이 행을 확인해 주세요.`,
  );
  if (!match) throw invalid();
  const year = twoDigitYear ? `20${match[1]}` : match[1];
  const localIso = `${year}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:${match[6]}.000Z`;
  const local = new Date(localIso);
  if (!Number.isFinite(local.getTime()) || local.toISOString() !== localIso) {
    throw invalid();
  }
  return new Date(local.getTime() - offsetMinutes * 60_000);
}
