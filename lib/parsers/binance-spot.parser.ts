import { fileSourceFactory, readSourceId } from './transaction-source';
import Papa from 'papaparse';
import { assertCsvRecordHeaders, assertRequiredTradeCells, firstNonBlankCsvError, isBlankCsvRecord } from './csv-trade-row';
import { parseTradeDateTime, parseTradeNumber, type CsvTradeRowContext } from './csv-trade-fields';
import { v4 as uuid } from 'uuid';
import {
  type ParsedTransaction,
  isCryptoQuote,
} from '@/lib/engine/types';
import {
  assertCellLength,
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

const KNOWN_QUOTES = [
  'USDT',
  'USDC',
  'BUSD',
  'FDUSD',
  'TRY',
  'EUR',
  'USD',
  'KRW',
  'BNB',
  'BTC',
  'ETH',
] as const;

// 파서가 실제로 읽는 컬럼. 순서는 보지 않고, 여행규칙 메타데이터처럼 거래소가 덧붙인
// 컬럼은 통과시킨다 (header-columns.ts 참고). 여기 있는 이름이 하나라도 없으면 거부한다.
const REQUIRED_COLUMNS = [
  'Time',
  'Pair',
  'Side',
  'Price',
  'Executed',
  'Amount',
  'Fee',
] as const;

const EXPORT_GUIDE =
  '바이낸스 Spot 거래 내역(Trade History) CSV가 아닌 것 같아요. 바이낸스 웹 → Orders → Spot Order → Trade History 탭에서 받은 원본 파일인지 확인해주세요.';

const FUTURES_MARKER = 'Realized Profit';

interface BinanceSpotRow extends Record<string, string> {
  Time: string;
  Pair: string;
  Side: string;
  Price: string;
  Executed: string;
  Amount: string;
  Fee: string;
}

// Keep the export's existing unsigned decimal grammar. Neither scientific
// notation nor a leading sign establishes a quantity/asset boundary here.
const UNIT_VALUE = /^(?:(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d*)?|\.\d+)$/;
const ASSET_UNIT = /^(?=[A-Z0-9]*[A-Z])[A-Z0-9]+$/;

function splitValueUnit(
  s: string,
  field: string,
  context: CsvTradeRowContext,
  attachedUnits: readonly string[],
  isFee = false,
): { value: number; unit: string } {
  const trimmed = s.trim();
  assertCellLength(trimmed);
  const invalid = () => new ParseError(
    `바이낸스 CSV의 거래 데이터 ${context.row}번째 행 ${field} 형식을 읽을 수 없어요 (값: "${s}"). 원본 CSV에서 이 행을 확인해 주세요.`,
  );

  // Whitespace is source evidence of the boundary, including a third fee asset.
  // Do not fall back to suffix matching after an explicit malformed boundary.
  if (/\s/.test(trimmed)) {
    const explicit = trimmed.match(/^([\d.,]+)\s+([A-Z0-9]+)$/i);
    if (!explicit || !UNIT_VALUE.test(explicit[1]) || !ASSET_UNIT.test(explicit[2].toUpperCase())) throw invalid();
    return { value: parseTradeNumber(explicit[1], field, context), unit: explicit[2].toUpperCase() };
  }

  // Pair determines Executed/Amount units. Fees may use either pair asset or
  // Binance's documented BNB fee asset; never guess from a global token list.
  // https://github.com/binance/binance-spot-api-docs/blob/master/faqs/commission_faq.md
  // In particular, 0.011BNB has two valid boundaries for a 1BNB/USDT pair.
  const upper = trimmed.toUpperCase();
  const matches = [...new Set(attachedUnits)].flatMap(unit => {
    if (!ASSET_UNIT.test(unit) || !upper.endsWith(unit)) return [];
    const rawValue = trimmed.slice(0, -unit.length);
    return UNIT_VALUE.test(rawValue) ? [{ rawValue, unit }] : [];
  });
  if (matches.length !== 1) {
    if (isFee) {
      throw new ParseError(
        `바이낸스 CSV의 거래 데이터 ${context.row}번째 행 ${field} 금액과 통화를 구분할 수 없어요 (값: "${s}"). 바이낸스 거래 내역에서 수수료를 확인한 뒤 금액과 통화 사이에 공백을 넣거나 API로 가져와 주세요.`,
      );
    }
    throw invalid();
  }
  return { value: parseTradeNumber(matches[0].rawValue, field, context), unit: matches[0].unit };
}

function splitPair(pair: string): { base: string; quote: string } {
  for (const q of KNOWN_QUOTES) {
    if (pair.endsWith(q) && pair.length > q.length) {
      return { base: pair.slice(0, -q.length), quote: q };
    }
  }
  throw new ParseError(`거래쌍을 인식할 수 없어요 (값: "${pair}").`);
}

export function parseText(text: string): ParsedTransaction[] {
  const trimmed = text.trim();
  if (trimmed.length === 0) return [];

  if (trimmed.includes(FUTURES_MARKER)) {
    throw new ParseError(
      '바이낸스 선물(Futures) 거래내역은 아직 지원하지 않아요. Spot(현물) 거래내역을 업로드해주세요.',
    );
  }

  const firstLine = trimmed.split('\n')[0].trim();
  const header = matchRequiredColumns(firstLine, REQUIRED_COLUMNS);
  if (!header.ok) {
    throw new ParseError(headerMismatchMessage(EXPORT_GUIDE, header));
  }

  const result = Papa.parse<BinanceSpotRow>(trimmed, {
    header: true,
    skipEmptyLines: true,
    preview: CSV_PREVIEW_ROWS,
  });
  assertCsvRecordHeaders(result.meta.fields, '바이낸스');
  assertTransactionLimit(result.data.length);
  const e = firstNonBlankCsvError(result.errors, result.data);
  if (e) {
    throw new ParseError(
      `CSV ${e.row != null ? `${e.row + 1}번째 줄` : '내용'}을 읽을 수 없어요. 바이낸스에서 받은 원본 파일인지 확인해주세요.`,
      e,
    );
  }

  const txs: ParsedTransaction[] = [];
  const sourceForRow = fileSourceFactory(text);
  for (const [rowIndex, r] of result.data.entries()) {
    if (isBlankCsvRecord(r)) continue;
    assertRequiredTradeCells(r, REQUIRED_COLUMNS, '바이낸스', rowIndex);

    const context = { exchange: '바이낸스', row: rowIndex + 1 };
    const date = parseTradeDateTime(r.Time, context, 540, true);
    const { base, quote } = splitPair(r.Pair);
    const executed = splitValueUnit(r.Executed, '체결 수량(Executed)', context, [base]);
    const total = splitValueUnit(r.Amount, '거래 금액(Amount)', context, [quote]);
    const fee = splitValueUnit(r.Fee, '수수료(Fee)', context, [base, quote, 'BNB'], true);
    const price = parseTradeNumber(r.Price, '가격(Price)', context);

    const side = r.Side.toUpperCase();
    if (side !== 'BUY' && side !== 'SELL') {
      throw new ParseError(
        `매수/매도 구분(Side)을 인식할 수 없어요 (값: "${r.Side}").`,
      );
    }

    if (executed.unit !== base) {
      throw new ParseError(
        `체결 수량의 단위("${executed.unit}")가 거래쌍(${r.Pair})과 맞지 않아요. 바이낸스에서 받은 원본 CSV인지 확인해주세요.`,
      );
    }
    if (total.unit !== quote) {
      throw new ParseError(
        `거래 금액의 단위("${total.unit}")가 거래쌍(${r.Pair})과 맞지 않아요. 바이낸스에서 받은 원본 CSV인지 확인해주세요.`,
      );
    }

    const isSwap = isCryptoQuote(quote);

    assertValidTradeNumbers(
      {
        amount: executed.value,
        pricePerUnit: price,
        total: total.value,
        fee: fee.value,
      },
      'Binance',
    );

    txs.push({
      id: uuid(),
      source: sourceForRow(rowIndex, `${base}/${quote}`, {
        tradeId: readSourceId(r, ['Trade ID', 'Trade Id', 'TradeId']),
        orderId: readSourceId(r, ['Order ID', 'Order Id', 'OrderId']),
      }),
      date,
      type: side,
      coin: base,
      amount: executed.value,
      pricePerUnit: price,
      total: total.value,
      fee: fee.value,
      exchange: 'Binance',
      quoteCurrency: quote,
      feeCurrency: fee.unit,
      ...(isSwap && { isSwap: true }),
    });
  }

  return txs;
}

export const binanceSpotParser: ExchangeParser = {
  id: 'binance-spot',
  exchangeId: 'binance',
  name: '바이낸스 (Spot)',
  extensions: ['.csv'],
  canParse(filename, sample) {
    if (!filename.toLowerCase().endsWith('.csv')) return false;
    if (sample.includes(FUTURES_MARKER)) return false;
    const firstLine = sample.split('\n')[0]?.trim() ?? '';
    return hasRequiredColumns(firstLine, REQUIRED_COLUMNS);
  },
  async parse(file: File) {
    const text = await file.text();
    return parseText(text);
  },
};
