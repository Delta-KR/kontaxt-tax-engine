import { fileSourceFactory, readSourceId } from './transaction-source';
import Papa from 'papaparse';
import { assertCsvRecordHeaders, assertRequiredTradeCells, firstNonBlankCsvError, isBlankCsvRecord } from './csv-trade-row';
import { parseTradeDateTime, parseTradeNumber, type CsvTradeRowContext } from './csv-trade-fields';
import { v4 as uuid } from 'uuid';
import { type ParsedTransaction, isCryptoQuote } from '@/lib/engine/types';
import {
  assertTransactionLimit,
  CSV_PREVIEW_ROWS,
  assertValidTradeNumbers,
  type ExchangeParser,
  ParseError,
} from './parser.interface';
import {
  headerMismatchMessage,
  hasRequiredColumns,
  matchRequiredColumns,
} from './header-columns';

// 파서가 실제로 읽는 컬럼. 'Trading pair' 는 Order history 와 구분하는 데만 쓰이고
// 값은 Base/Quote Asset 에서 가져온다. 모르는 추가 컬럼은 통과시킨다.
const REQUIRED_COLUMNS = [
  'Date',
  'Trading pair',
  'Base Asset',
  'Quote Asset',
  'Direction',
  'Price',
  'Amount',
  'Total',
  'Fee',
  'Fee Coin',
] as const;

const EXPORT_GUIDE =
  '비트겟 주문 상세(Order details) CSV가 아닌 것 같아요. 비트겟 웹 → Orders → Spot orders → Order details 탭에서 받은 원본 파일인지 확인해주세요.';

interface BitgetSpotRow extends Record<string, string> {
  Date: string;
  'Base Asset': string;
  'Quote Asset': string;
  Direction: string;
  Price: string;
  Amount: string;
  Total: string;
  Fee: string;
  'Fee Coin': string;
}

// Bitget Order details Date = "YYYY-MM-DD HH:MM:SS".
// TODO(실데이터): export 화면 표기가 UTC+8 → 일단 +08:00 으로 파싱.
// 실거래 CSV 확보 시 offset 검증 (연말 KST 경계 거래 귀속 연도만 영향).
function parseTime(s: string, context: CsvTradeRowContext): Date {
  return parseTradeDateTime(s, context, 480);
}

export function parseText(text: string): ParsedTransaction[] {
  const trimmed = text.trim();
  if (trimmed.length === 0) return [];

  const firstLine = trimmed.split('\n')[0].trim();
  const header = matchRequiredColumns(firstLine, REQUIRED_COLUMNS);
  if (!header.ok) {
    throw new ParseError(headerMismatchMessage(EXPORT_GUIDE, header));
  }

  const result = Papa.parse<BitgetSpotRow>(trimmed, {
    header: true,
    skipEmptyLines: true,
    preview: CSV_PREVIEW_ROWS,
  });
  assertCsvRecordHeaders(result.meta.fields, '비트겟');
  assertTransactionLimit(result.data.length);
  const e = firstNonBlankCsvError(result.errors, result.data);
  if (e) {
    throw new ParseError(
      `CSV ${e.row != null ? `${e.row + 1}번째 줄` : '내용'}을 읽을 수 없어요. 비트겟에서 받은 원본 파일인지 확인해주세요.`,
      e,
    );
  }

  const txs: ParsedTransaction[] = [];
  const sourceForRow = fileSourceFactory(text);
  for (const [rowIndex, r] of result.data.entries()) {
    if (isBlankCsvRecord(r)) continue;
    // Trading pair identifies this export; Base/Quote Asset supply the assets.
    // Fee Coin keeps its existing optional-value fallback contract.
    assertRequiredTradeCells(r, ['Date', 'Base Asset', 'Quote Asset', 'Direction', 'Price', 'Amount', 'Total', 'Fee'], '비트겟', rowIndex);

    const side = (r.Direction ?? '').trim().toUpperCase();
    if (side !== 'BUY' && side !== 'SELL') {
      throw new ParseError(
        `매수/매도 구분(Direction)을 인식할 수 없어요 (값: "${r.Direction}").`,
      );
    }

    const coin = r['Base Asset'].trim().toUpperCase();
    const quote = r['Quote Asset'].trim().toUpperCase();
    const isSwap = isCryptoQuote(quote);

    const context = { exchange: '비트겟', row: rowIndex + 1 };
    const amount = parseTradeNumber(r.Amount, 'Amount', context);
    const pricePerUnit = parseTradeNumber(r.Price, 'Price', context);
    const total = parseTradeNumber(r.Total, 'Total', context);
    const fee = parseTradeNumber(r.Fee, 'Fee', context);
    assertValidTradeNumbers({ amount, pricePerUnit, total, fee }, 'Bitget');

    txs.push({
      id: uuid(),
      source: sourceForRow(rowIndex, `${coin}/${quote}`, {
        tradeId: readSourceId(r, ['Trade ID', 'Trade Id', 'Transaction ID']),
        orderId: readSourceId(r, ['Order ID', 'Order Id']),
      }),
      date: parseTime(r.Date, context),
      type: side,
      coin,
      amount,
      pricePerUnit,
      total,
      fee,
      exchange: 'Bitget',
      quoteCurrency: quote,
      feeCurrency: (r['Fee Coin'] || quote).trim().toUpperCase(),
      ...(isSwap && { isSwap: true }),
    });
  }

  return txs;
}

export const bitgetSpotParser: ExchangeParser = {
  id: 'bitget-spot',
  exchangeId: 'bitget',
  name: '비트겟 (Spot)',
  extensions: ['.csv'],
  canParse(filename, sample) {
    if (!filename.toLowerCase().endsWith('.csv')) return false;
    return hasRequiredColumns(
      sample.split('\n')[0]?.trim() ?? '',
      REQUIRED_COLUMNS,
    );
  },
  async parse(file: File) {
    return parseText(await file.text());
  },
};
