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

// Transaction ID·Order No. 는 체결 중복 확인과 주문별 과금에 보존한다.
// ExecFeeV2 는 Spot TradeHistory 식별을 위한 필수 컬럼이다.
const REQUIRED_COLUMNS = [
  'Spot Pairs',
  'Order Type',
  'Direction',
  'feeCoin',
  'ExecFeeV2',
  'Filled Value',
  'Filled Price',
  'Filled Quantity',
  'Fees',
  'Transaction ID',
  'Order No.',
  'Timestamp (UTC)',
] as const;

const EXPORT_GUIDE =
  '바이빗 Spot 거래 내역(TradeHistory) CSV가 아닌 것 같아요. 바이빗에서 받은 원본 파일인지 확인해주세요.';

// Bybit Spot Pairs는 "BTCUSDT"처럼 quote가 붙은 형태 → quote suffix로 base 분리.
// 긴 quote(USDT)를 짧은 quote(USD)보다 먼저 매칭해야 함.
const KNOWN_QUOTES = [
  'USDT',
  'USDC',
  'BUSD',
  'FDUSD',
  'TRY',
  'EUR',
  'USD',
  'KRW',
  'BTC',
  'ETH',
] as const;

interface BybitSpotRow extends Record<string, string> {
  'Spot Pairs': string;
  Direction: string;
  feeCoin: string;
  'Filled Value': string;
  'Filled Price': string;
  'Filled Quantity': string;
  Fees: string;
  'Timestamp (UTC)': string;
}

function splitPair(pair: string, context: CsvTradeRowContext): { base: string; quote: string } {
  const p = pair.trim().toUpperCase();
  const invalid = () => new ParseError(`바이빗 CSV의 거래 데이터 ${context.row}번째 행 거래쌍을 인식할 수 없어요 (값: "${pair}").`);
  if (p.includes('/')) {
    const parts = p.split('/').map(part => part.trim());
    if (parts.length === 2 && parts[0] && parts[1]) {
      return { base: parts[0], quote: parts[1] };
    }
    throw invalid();
  }
  for (const q of KNOWN_QUOTES) {
    if (p.endsWith(q) && p.length > q.length) {
      return { base: p.slice(0, -q.length), quote: q };
    }
  }
  throw invalid();
}

// Bybit Spot TradeHistory의 Timestamp 컬럼은 "(UTC)" 명시 → +00:00 으로 파싱.
function parseTime(s: string, context: CsvTradeRowContext): Date {
  return parseTradeDateTime(s, context, 0);
}

export function parseText(text: string): ParsedTransaction[] {
  const trimmed = text.trim();
  if (trimmed.length === 0) return [];

  const firstLine = trimmed.split('\n')[0].trim();
  const header = matchRequiredColumns(firstLine, REQUIRED_COLUMNS);
  if (!header.ok) {
    throw new ParseError(headerMismatchMessage(EXPORT_GUIDE, header));
  }

  const result = Papa.parse<BybitSpotRow>(trimmed, {
    header: true,
    skipEmptyLines: true,
    preview: CSV_PREVIEW_ROWS,
  });
  assertCsvRecordHeaders(result.meta.fields, '바이빗');
  assertTransactionLimit(result.data.length);
  const e = firstNonBlankCsvError(result.errors, result.data);
  if (e) {
    throw new ParseError(
      `CSV ${e.row != null ? `${e.row + 1}번째 줄` : '내용'}을 읽을 수 없어요. 바이빗에서 받은 원본 파일인지 확인해주세요.`,
      e,
    );
  }

  const txs: ParsedTransaction[] = [];
  const sourceForRow = fileSourceFactory(text);
  for (const [rowIndex, r] of result.data.entries()) {
    if (isBlankCsvRecord(r)) continue;
    assertRequiredTradeCells(r, ['Spot Pairs', 'Direction', 'Filled Value', 'Filled Price', 'Filled Quantity', 'Fees', 'Timestamp (UTC)'], '바이빗', rowIndex);

    const side = (r.Direction ?? '').trim().toUpperCase();
    if (side !== 'BUY' && side !== 'SELL') {
      throw new ParseError(
        `매수/매도 구분(Direction)을 인식할 수 없어요 (값: "${r.Direction}").`,
      );
    }

    const context = { exchange: '바이빗', row: rowIndex + 1 };
    const { base, quote } = splitPair(r['Spot Pairs'], context);
    const isSwap = isCryptoQuote(quote);

    // 수수료: Bybit는 Fees(거래 수수료)와 ExecFeeV2가 별도 컬럼.
    // TODO(실데이터): 실거래 CSV로 Fees vs ExecFeeV2 중 실수수료 확정. 현재 Fees 채택.
    const amount = parseTradeNumber(r['Filled Quantity'], 'Filled Quantity', context);
    const pricePerUnit = parseTradeNumber(r['Filled Price'], 'Filled Price', context);
    const total = parseTradeNumber(r['Filled Value'], 'Filled Value', context);
    const fee = parseTradeNumber(r.Fees, 'Fees', context);
    assertValidTradeNumbers({ amount, pricePerUnit, total, fee }, 'Bybit');

    txs.push({
      id: uuid(),
      source: sourceForRow(rowIndex, `${base}/${quote}`, {
        tradeId: readSourceId(r, ['Transaction ID']),
        orderId: readSourceId(r, ['Order No.']),
      }),
      date: parseTime(r['Timestamp (UTC)'], context),
      type: side,
      coin: base,
      amount,
      pricePerUnit,
      total,
      fee,
      exchange: 'Bybit',
      quoteCurrency: quote,
      feeCurrency: (r.feeCoin || quote).trim().toUpperCase(),
      ...(isSwap && { isSwap: true }),
    });
  }

  return txs;
}

export const bybitSpotParser: ExchangeParser = {
  id: 'bybit-spot',
  exchangeId: 'bybit',
  name: '바이빗 (Spot)',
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
