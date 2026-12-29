import Papa from 'papaparse';
import { detectFileSource, isFileSourceColumn, nativeFileHeaderEvidence, resolveFileSourceValue } from '@/lib/exchanges/file-source-detection';
import { assertTransactionLimit, CSV_PREVIEW_ROWS, ParseError } from './parser.interface';

/** Filename and known header signatures are source hints, not economic parsers.
 * Read the already parsed header so file size and delimiter cannot hide it.
 * Explicit source cells are checked separately, over the entire original file. */
export function assertFileSourceIdentity(headers: string[], exchangeId: string, sourceFilename = ''): void {
  if (typeof sourceFilename !== 'string' || sourceFilename.length > 255 || /[\\/\u0000-\u001f\u007f]/.test(sourceFilename)) {
    throw new ParseError('파일 이름을 읽을 수 없어요. 거래소에서 받은 원본 파일을 확인해 주세요.');
  }
  const source = detectFileSource({ filename: sourceFilename, sample: '' });
  if ([...source.candidates, ...nativeFileHeaderEvidence(headers).map(item => item.exchangeId)].some((candidate) => candidate !== exchangeId)) {
    throw new ParseError('파일 이름·원본 열의 거래소가 선택한 거래소와 달라요. 원본 파일과 선택한 거래소를 확인해 주세요.');
  }
}

export function assertSourceColumnValues(cells: string[], columns: number[], exchangeId: string): void {
  if (columns.some((index) => resolveFileSourceValue(cells[index]) !== exchangeId)) {
    throw new ParseError('거래소 출처 열이 선택한 거래소와 맞지 않아요. 해당 행의 출처와 선택한 거래소를 확인해 주세요.');
  }
}

/** Only CSV structure is checked here. Native date, amount, fee and product
 * contracts remain with their native parser, without mapped-column limits. */
function assertQuotedRecords(text: string, delimiter: string): void {
  let state: 'start' | 'plain' | 'quoted' | 'closed' = 'start';
  for (const char of text) {
    if (state === 'quoted') { if (char === '"') state = 'closed'; continue; }
    if (state === 'closed' && char === '"') { state = 'quoted'; continue; }
    if (char === delimiter || char === '\n' || char === '\r') { state = 'start'; continue; }
    if (state === 'closed' || (char === '"' && state !== 'start')) {
      throw new ParseError('CSV 따옴표 형식이 맞지 않아요. 원본 파일을 확인해 주세요.');
    }
    state = char === '"' ? 'quoted' : 'plain';
  }
  if (state === 'quoted') throw new ParseError('CSV 따옴표가 닫히지 않았어요. 원본 파일을 확인해 주세요.');
}

/** Native imports must inspect every declared source, not just the detection
 * prefix. Parse arrays so duplicate/alias columns cannot overwrite one another. */
export function assertNativeCsvSourceIdentity(text: string, exchangeId: string, filename: string): void {
  const input = text.replace(/^\uFEFF/, '').trim();
  const first = Papa.parse<string[]>(input, { header: false, dynamicTyping: false, skipEmptyLines: 'greedy', preview: 1 });
  const headers = (first.data[0] ?? []).map((cell) => cell.trim());
  assertFileSourceIdentity(headers, exchangeId, filename);
  const columns = headers.flatMap((header, index) => isFileSourceColumn(header) ? [index] : []);
  if (!columns.length) return;
  const delimiter = first.meta.delimiter;
  assertQuotedRecords(input, delimiter);
  // Header plus one record beyond the native transaction cap. Never return a
  // truncated ledger; the same cap applies to the native economic parser.
  const parsed = Papa.parse<string[]>(input, { delimiter, header: false, dynamicTyping: false, skipEmptyLines: 'greedy', preview: CSV_PREVIEW_ROWS + 1 });
  if (parsed.errors.length || parsed.data.some((cells) => cells.length !== headers.length)) {
    throw new ParseError('CSV 열 수나 따옴표 형식이 맞지 않아요. 원본 파일을 확인해 주세요.');
  }
  assertTransactionLimit(parsed.data.length - 1);
  for (const cells of parsed.data.slice(1)) assertSourceColumnValues(cells, columns, exchangeId);
}
