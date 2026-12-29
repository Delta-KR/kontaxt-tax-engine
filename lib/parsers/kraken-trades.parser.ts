import Papa from 'papaparse';
import { v4 as uuid } from 'uuid';
import { isCryptoQuote, type ParsedTransaction } from '@/lib/engine/types';
import { assertCellLength, assertTransactionLimit, CSV_PREVIEW_ROWS, assertValidTradeNumbers, ParseError, type ExchangeParser } from './parser.interface';
import { headerMismatchMessage, matchRequiredColumns, splitHeaderColumns } from './header-columns';
import { KRAKEN_PAIRS } from './kraken-pairs';
import { fileSourceFactory, readSourceId } from './transaction-source';

// Verified against official specifications and synthetic fixtures only: no downloaded customer CSV
// has been validated. manifest validationStatus keeps this as data; screens do not badge it (2026-09-30).
// https://support.kraken.com/articles/360001184886-how-to-interpret-trades-history-fields
// https://docs.kraken.com/api-reference/account-data/request-export-report
const REQUIRED = ['txid', 'ordertxid', 'pair', 'time', 'type', 'ordertype', 'price', 'cost', 'fee', 'vol', 'margin', 'misc', 'ledgers'];
const GUIDE = '크라켄 Documents → Exports에서 Trades·전체 필드·CSV로 받은 파일을 확인해주세요.';
const normalizeHeader = (value: string) => value.trim() === 'order-type' ? 'ordertype' : value.trim();
const headerMatch = (line: string) => matchRequiredColumns(Papa.unparse([splitHeaderColumns(line).map(normalizeHeader)]), REQUIRED);

function decimal(raw: string | undefined, field: string): number {
  const value = (raw ?? '').trim();
  assertCellLength(value);
  // Reject signs, locale commas, exponents and trailing junk; parseFloat is too permissive.
  if (!/^\d+(?:\.\d+)?$/.test(value) || !Number.isFinite(Number(value))) {
    throw new ParseError(`크라켄 ${field} 값을 읽을 수 없어요. 부호나 구분자를 고치지 않은 원본 CSV를 확인해주세요.`);
  }
  return Number(value);
}

function utcTime(raw: string | undefined): Date {
  const value = (raw ?? '').trim();
  assertCellLength(value);
  const match = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?$/.exec(value);
  if (!match) throw new ParseError(`크라켄 UTC 날짜 형식이 달라요. ${GUIDE}`);
  const iso = `${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:${match[6]}.${(match[7] ?? '').padEnd(3, '0').slice(0, 3)}Z`;
  const date = new Date(iso);
  // Date normalizes impossible days and 24:00; round-trip rejects both.
  if (!Number.isFinite(date.getTime()) || date.toISOString() !== iso || Number(match[1]) < 2009) {
    throw new ParseError(`크라켄 UTC 날짜 범위가 올바르지 않아요. ${GUIDE}`);
  }
  return date;
}

export function parseText(text: string): ParsedTransaction[] {
  const fileSource = fileSourceFactory(text);
  const input = text.replace(/^\uFEFF/, '').trim();
  if (!input) return [];
  const header = headerMatch(input.split('\n')[0]);
  if (!header.ok) throw new ParseError(headerMismatchMessage(GUIDE, header));
  const result = Papa.parse<Record<string, string>>(input, { header: true, skipEmptyLines: 'greedy', transformHeader: normalizeHeader, preview: CSV_PREVIEW_ROWS });
  assertTransactionLimit(result.data.length);
  if (result.errors.length) throw new ParseError(`크라켄 CSV 행의 컬럼 수나 따옴표가 맞지 않아요. ${GUIDE}`);

  return result.data.map((row, index) => {
    try {
      const tradeId = readSourceId(row, ['txid']);
      const orderId = readSourceId(row, ['ordertxid']);
      if (!tradeId || !orderId || !/^[A-Za-z0-9-]+$/.test(tradeId) || !/^[A-Za-z0-9-]+$/.test(orderId)) {
        throw new ParseError('체결 ID(txid) 또는 주문 ID(ordertxid)가 없거나 형식이 달라요.');
      }
      const margin = decimal(row.margin, 'margin');
      const ordertype = row.ordertype?.trim();
      const misc = row.misc?.trim();
      // Blank misc also occurs in opening margin trades: margin must independently be zero.
      // Allow only documented spot execution types; settlement/liquidation/unknown fail closed.
      if (margin !== 0 || !['market', 'limit', 'stop-loss', 'take-profit', 'stop-loss-limit', 'take-profit-limit', 'trailing-stop', 'trailing-stop-limit'].includes(ordertype) || !['', 'initiated'].includes(misc)) {
        throw new ParseError('마진·청산 또는 아직 확인하지 않은 거래 유형이 있어요. 크라켄 Trades CSV는 마진 없는 현물 체결만 읽어요.');
      }
      const side = row.type?.trim();
      if (side !== 'buy' && side !== 'sell') throw new ParseError('매수·매도 구분(type)을 읽을 수 없어요.');
      const pair = KRAKEN_PAIRS.get(row.pair?.trim());
      if (!pair) throw new ParseError('지원 목록에 없는 거래쌍(pair)이 있어요. /guides/kraken-csv-export에서 지원 범위를 확인해주세요.');
      const numbers = { amount: decimal(row.vol, 'vol'), pricePerUnit: decimal(row.price, 'price'), total: decimal(row.cost, 'cost'), fee: decimal(row.fee, 'fee') };
      assertValidTradeNumbers(numbers, 'Kraken');
      if (numbers.pricePerUnit === 0 || numbers.total === 0) throw new ParseError('체결 단가(price)와 거래금액(cost)은 0보다 커야 해요.');
      return {
        id: uuid(), source: fileSource(index, `${pair.base}/${pair.quote}`, { tradeId, orderId }), date: utcTime(row.time),
        type: side === 'buy' ? 'BUY' as const : 'SELL' as const,
        coin: pair.base, ...numbers, exchange: 'Kraken', quoteCurrency: pair.quote,
        // Trades fee is quote-equivalent, NOT evidence of the actually debited asset.
        // The normalizer uses this currency only for feeKRW; balance reconciliation needs Ledgers.
        feeCurrency: pair.quote,
        ...(isCryptoQuote(pair.quote) && { isSwap: true }),
      };
    } catch (error) {
      if (error instanceof ParseError) throw new ParseError(`크라켄 CSV ${index + 2}번째 줄: ${error.message}`, error);
      throw error;
    }
  });
}

export const krakenTradesParser: ExchangeParser = {
  id: 'kraken-trades', exchangeId: 'kraken', name: '크라켄 (Trades)', extensions: ['.csv'],
  canParse: (filename, sample) => filename.toLowerCase().endsWith('.csv') && headerMatch(sample.split('\n')[0] ?? '').ok,
  parse: async (file) => parseText(await file.text()),
};
