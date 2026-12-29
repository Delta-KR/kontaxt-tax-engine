import Papa from 'papaparse';
import { z } from 'zod';
import { ParseError, assertTransactionLimit } from './parser.interface';

export const MAPPED_SPOT_CSV_MAX_BYTES = 10 * 1024 * 1024;
const MAX_COLUMNS = 64;
const MAX_CELL_CHARS = 4096;
const MAX_RECORD_CHARS = 16 * 1024;
const columnSchema = z.string().trim().min(1).max(128).regex(/^[^\r\n\u0000-\u001f]+$/);
const currencySchema = z.string().trim().regex(/^[A-Za-z0-9]{1,16}$/);
export const mappedSpotCsvDelimiterSchema = z.enum([',', ';', '\t']);
export type MappedSpotCsvDelimiter = z.infer<typeof mappedSpotCsvDelimiterSchema>;
export const MAPPED_SPOT_TIMESTAMP_FORMATS = [
  'ISO', 'epoch_ms', 'epoch_s', 'YYYY-MM-DD HH:mm:ss',
  'YYYY-MM-DD HH:mm:ss.SSS', 'YYYY/MM/DD HH:mm:ss',
  // An ISO-like wall clock without an offset (Binance.US). Read in the timezone the user picks, like the other wall clocks.
  'YYYY-MM-DDTHH:mm:ss',
  // Day first without seconds (CoinSpot '29/7/2022 09:12'). Only the user picks it: 3/4/2026 reads as April
  // or March depending on the order, so the digits never decide it.
  'D/M/YYYY HH:mm',
] as const;
export type MappedSpotTimestampFormat = typeof MAPPED_SPOT_TIMESTAMP_FORMATS[number];
/** Day-first and other orders the analyzer never suggests from the rows. */
export const USER_CHOSEN_TIMESTAMP_FORMATS: readonly MappedSpotTimestampFormat[] = ['D/M/YYYY HH:mm'];

/** A timestamp cell's calendar and clock fields as written, in year-month-day order. */
export interface WallClock { year: string; month: string; day: string; hour: string; minute: string; second: string; fraction: string; zone?: string }
const WALL_CLOCKS: Record<Exclude<MappedSpotTimestampFormat, 'epoch_ms' | 'epoch_s'>, [RegExp, (match: RegExpExecArray) => WallClock]> = {
  ISO: [/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?(Z|[+-](?:0\d|1[0-4]):[0-5]\d)$/,
    (m) => ({ year: m[1], month: m[2], day: m[3], hour: m[4], minute: m[5], second: m[6], fraction: m[7] ?? '', zone: m[8] })],
  'YYYY-MM-DD HH:mm:ss': [/^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/,
    (m) => ({ year: m[1], month: m[2], day: m[3], hour: m[4], minute: m[5], second: m[6], fraction: '' })],
  'YYYY-MM-DD HH:mm:ss.SSS': [/^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})\.(\d{3})$/,
    (m) => ({ year: m[1], month: m[2], day: m[3], hour: m[4], minute: m[5], second: m[6], fraction: m[7] })],
  'YYYY/MM/DD HH:mm:ss': [/^(\d{4})\/(\d{2})\/(\d{2}) (\d{2}):(\d{2}):(\d{2})$/,
    (m) => ({ year: m[1], month: m[2], day: m[3], hour: m[4], minute: m[5], second: m[6], fraction: '' })],
  'YYYY-MM-DDTHH:mm:ss': [/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})$/,
    (m) => ({ year: m[1], month: m[2], day: m[3], hour: m[4], minute: m[5], second: m[6], fraction: '' })],
  // Day and month may be one or two digits; the hour is always two, as the exchange writes it.
  'D/M/YYYY HH:mm': [/^(\d{1,2})\/(\d{1,2})\/(\d{4}) (\d{2}):(\d{2})$/,
    (m) => ({ year: m[3], month: m[2].padStart(2, '0'), day: m[1].padStart(2, '0'), hour: m[4], minute: m[5], second: '00', fraction: '' })],
};
/** The one reader both the server parser and the analyzer use for wall-clock formats. Calendar validity is checked by the caller. */
export function readWallClock(text: string, format: Exclude<MappedSpotTimestampFormat, 'epoch_ms' | 'epoch_s'>): WallClock | undefined {
  const [pattern, fields] = WALL_CLOCKS[format];
  const match = pattern.exec(text);
  return match ? fields(match) : undefined;
}
/** `YYYY-MM-DDTHH:mm:ss.sssZ` for a wall clock, before any timezone is applied. */
export const wallClockIso = (clock: WallClock) =>
  `${clock.year}-${clock.month}-${clock.day}T${clock.hour}:${clock.minute}:${clock.second}.${clock.fraction.padEnd(3, '0')}Z`;

const pairOrderSchema = z.enum(['base-quote', 'quote-base']);
const pairSchema = z.discriminatedUnion('mode', [
  z.object({
    mode: z.literal('separated'), column: columnSchema,
    separator: z.enum(['/', '-', '_', ':']), order: pairOrderSchema,
  }).strict(),
  z.object({
    mode: z.literal('joined'), column: columnSchema,
    quote: currencySchema, order: pairOrderSchema,
  }).strict(),
]);

/** Client-safe mapping contract. The server supplies the exchange's trusted display name. */
export const mappedSpotCsvConfigSchema = z.object({
  exchangeId: z.string().min(1).max(100).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
  accountLabel: z.string().trim().min(1).max(64).regex(/^[^\u0000-\u001f\u007f]+$/),
  columns: z.object({
    timestamp: columnSchema, side: columnSchema, amount: columnSchema, fee: columnSchema,
    base: columnSchema.optional(), quote: columnSchema.optional(),
    price: columnSchema.optional(), total: columnSchema.optional(),
    feeCurrency: columnSchema.optional(), tradeId: columnSchema.optional(), orderId: columnSchema.optional(),
  }).strict(),
  constants: z.object({
    base: currencySchema.optional(), quote: currencySchema.optional(), feeCurrency: currencySchema.optional(),
  }).strict().optional(),
  /** Explicit orientation and boundary; never infer a quote suffix from a symbol list. */
  pair: pairSchema.optional(),
  feeFormat: z.enum(['number', 'amount-currency']).optional(),
  /** 'amount-currency' reads '0.5 BTC' in the amount column. The unit must equal the trade's base asset. */
  amountFormat: z.enum(['number', 'amount-currency']).optional(),
  timestampFormat: z.enum(MAPPED_SPOT_TIMESTAMP_FORMATS),
  timezone: z.string().regex(/^(?:UTC|KST|[+-](?:0\d|1[0-4]):[0-5]\d)$/).refine(
    (value) => !/^[+-]14:(?!00)/.test(value), '시간대는 UTC 기준 14시간 이내로 지정해 주세요.',
  ),
  sideValues: z.object({ buy: columnSchema, sell: columnSchema }).strict(),
  /** Exact deposit and withdrawal values. Matching rows stay out of the ledger and calculation. */
  movementValues: z.object({ deposit: columnSchema.optional(), withdrawal: columnSchema.optional() }).strict().optional(),
  /** Only rows whose trimmed cell in `column` equals `value` are read, so a file that mixes spot with margin rows
   * or other records can be imported. Every other row is neither a trade nor a movement; the preview counts them by value. */
  rowFilter: z.object({ column: columnSchema, value: columnSchema }).strict().optional(),
  delimiter: mappedSpotCsvDelimiterSchema.default(','),
}).strict().superRefine((config, ctx) => {
  for (const field of ['base', 'quote', 'feeCurrency'] as const) {
    const embedded = field === 'feeCurrency' ? config.feeFormat === 'amount-currency' : Boolean(config.pair);
    if (embedded) {
      if (config.columns[field] || config.constants?.[field]) {
        ctx.addIssue({ code: 'custom', path: ['columns', field], message: '합쳐진 값의 통화를 별도 열이나 고정값과 함께 지정할 수 없어요.' });
      }
      continue;
    }
    if (Boolean(config.columns[field]) === Boolean(config.constants?.[field])) {
      ctx.addIssue({ code: 'custom', path: ['columns', field], message: '통화는 열 또는 고정값 중 하나를 지정해 주세요.' });
    }
  }
  if (!config.columns.price && !config.columns.total) {
    ctx.addIssue({ code: 'custom', path: ['columns', 'price'], message: '단가 또는 거래금액 열을 지정해 주세요.' });
  }
  // One column may hold both the quote and the fee currency when the export says fees are charged in the
  // quote currency (Coinbase Exchange 'price/fee/total unit'). Every other column maps to one field.
  const sharedFeeCurrency = config.columns.feeCurrency !== undefined && config.columns.feeCurrency === config.columns.quote;
  const mappedColumns = [...Object.entries(config.columns).flatMap(([field, column]) => sharedFeeCurrency && field === 'feeCurrency' ? [] : [column]),
    config.pair?.column].filter((value) => value !== undefined);
  if (new Set(mappedColumns).size !== mappedColumns.length) {
    ctx.addIssue({ code: 'custom', path: ['columns'], message: '같은 열을 여러 항목에 지정할 수 없어요.' });
  }
  // A filter on a mapped column would drop rows by their side, asset or amount, e.g. every sell.
  if (config.rowFilter && mappedColumns.includes(config.rowFilter.column)) {
    ctx.addIssue({ code: 'custom', path: ['rowFilter'], message: `현물 체결 행을 고르는 '${config.rowFilter.column}' 열은 다른 항목에 연결하지 않은 열이어야 해요. 매수·매도나 자산 열로 행을 고르면 체결이 빠질 수 있어요.` });
  }
  if (config.sideValues.buy === config.sideValues.sell) {
    ctx.addIssue({ code: 'custom', path: ['sideValues'], message: '매수와 매도 값은 달라야 해요.' });
  }
  const movement = config.movementValues;
  if (movement) {
    const sides = [config.sideValues.buy, config.sideValues.sell, movement.deposit, movement.withdrawal].filter((value) => value !== undefined);
    if (!movement.deposit && !movement.withdrawal) {
      ctx.addIssue({ code: 'custom', path: ['movementValues'], message: '입금이나 출금 표기 중 하나를 적어 주세요.' });
    } else if (new Set(sides).size !== sides.length) {
      ctx.addIssue({ code: 'custom', path: ['movementValues'], message: '입금·출금 표기는 매수·매도 표기와 서로 달라야 해요.' });
    }
    // A movement row's asset comes from the file only. A pair or a typed constant would label a KRW deposit as BTC.
    if (!config.columns.base) {
      ctx.addIssue({ code: 'custom', path: ['movementValues'], message: '입출금 행은 거래 자산 열이 있는 파일에서만 읽어요. 거래쌍 열이나 고정 통화 대신 거래 자산 열을 연결해 주세요.' });
    }
    // A movement's fee currency comes from the file only. A shared quote column would label a BTC withdrawal fee as USDT.
    if (sharedFeeCurrency) {
      ctx.addIssue({ code: 'custom', path: ['movementValues'], message: '결제 통화 열을 수수료 통화로도 쓰는 설정은 체결만 있는 파일에서 읽어요. 입출금 표기를 비우거나 수수료 통화 열을 따로 연결해 주세요.' });
    }
    if (config.amountFormat === 'amount-currency') {
      ctx.addIssue({ code: 'custom', path: ['movementValues'], message: '통화가 붙은 수량 표기는 체결만 있는 파일에서 읽어요. 입출금 표기를 비우거나 수량 표기를 숫자로 바꿔 주세요.' });
    }
  }
  if (config.timestampFormat.startsWith('epoch_') && config.timezone !== 'UTC') {
    ctx.addIssue({ code: 'custom', path: ['timezone'], message: '유닉스 시간은 UTC로 지정해 주세요.' });
  }
});
export type MappedSpotCsvConfig = z.infer<typeof mappedSpotCsvConfigSchema>;

/** Papa accepts bare quotes in unquoted fields. Reject those and oversized records first. */
function assertCsvText(text: string, delimiter: MappedSpotCsvDelimiter): void {
  if (text.length > MAPPED_SPOT_CSV_MAX_BYTES || new TextEncoder().encode(text).length > MAPPED_SPOT_CSV_MAX_BYTES) {
    throw new ParseError('CSV 파일은 10MB까지 읽을 수 있어요. 거래 기간을 나눠 내려받아 주세요.');
  }
  let state: 'start' | 'plain' | 'quoted' | 'closed' = 'start';
  let cellChars = 0;
  let recordChars = 0;
  let columns = 1;
  for (let index = text.charCodeAt(0) === 0xfeff ? 1 : 0; index < text.length; index++) {
    const char = text[index];
    if (char === '\0') throw new ParseError('CSV에 읽을 수 없는 문자가 있어요. 원본 파일을 확인해 주세요.');
    cellChars++;
    recordChars++;
    if (cellChars > MAX_CELL_CHARS || recordChars > MAX_RECORD_CHARS) {
      throw new ParseError('CSV의 셀이나 행이 너무 길어요. 체결 내역 CSV인지 확인해 주세요.');
    }
    if (state === 'quoted') {
      if (char === '"') state = 'closed';
      continue;
    }
    if (state === 'closed' && char === '"') { state = 'quoted'; continue; }
    if (char === delimiter) {
      state = 'start'; cellChars = 0;
      if (++columns > MAX_COLUMNS) throw new ParseError('CSV 열은 64개까지 읽을 수 있어요. 체결 내역 파일을 확인해 주세요.');
      continue;
    }
    if (char === '\n' || char === '\r') {
      if (char === '\r' && text[index + 1] === '\n') index++;
      state = 'start'; cellChars = 0; recordChars = 0; columns = 1;
      continue;
    }
    if (state === 'closed' || (char === '"' && state !== 'start')) {
      throw new ParseError('CSV 따옴표 형식이 맞지 않아요. 원본 파일을 확인해 주세요.');
    }
    state = char === '"' ? 'quoted' : 'plain';
  }
  if (state === 'quoted') throw new ParseError('CSV 따옴표가 닫히지 않았어요. 원본 파일을 확인해 주세요.');
}

/** Internal shared reader: no number/date coercion, empty records alone may be skipped. */
export function readMappedSpotCsvRows(text: string, delimiter: MappedSpotCsvDelimiter, preview = false) {
  assertCsvText(text, delimiter);
  let headers: string[] = [];
  const rows: { cells: string[]; row: number }[] = [];
  let record = -1;
  let headerRecord = -1;
  let hasMore = false;
  Papa.parse<string[]>(text.replace(/^\uFEFF/, ''), {
    delimiter, header: false, dynamicTyping: false, skipEmptyLines: false,
    step(result, parser) {
      record++;
      if (result.errors.length) throw new ParseError('CSV 열 수나 따옴표 형식이 맞지 않아요. 원본 파일을 확인해 주세요.');
      const cells = result.data;
      if (cells.length === 1 && cells[0].trim() === '') return;
      if (!headers.length) {
        headers = cells.map((cell) => cell.trim());
        if (headers.some((header) => !columnSchema.safeParse(header).success) || new Set(headers).size !== headers.length) {
          throw new ParseError('CSV 열 이름이 비어 있거나 중복돼 있어요. 원본 파일의 첫 행을 확인해 주세요.');
        }
        headerRecord = record;
        return;
      }
      if (cells.length !== headers.length) {
        throw new ParseError(`CSV ${record + 1}번째 행의 열 수가 첫 행과 달라요. 원본 파일을 확인해 주세요.`);
      }
      if (preview && rows.length === 5) { hasMore = true; parser.abort(); return; }
      assertTransactionLimit(rows.length + 1);
      rows.push({ cells, row: record - headerRecord - 1 });
    },
  });
  if (!headers.length) throw new ParseError('CSV 열 이름을 찾지 못했어요. 체결 내역이 있는 파일을 선택해 주세요.');
  return { headers, rows, hasMore };
}

/** Preview only: full semantic validation happens in parseMappedSpotCsv on the server. */
export function inspectMappedSpotCsv(text: string, delimiter: MappedSpotCsvDelimiter = ',') {
  const result = readMappedSpotCsvRows(text, mappedSpotCsvDelimiterSchema.parse(delimiter), true);
  return { headers: result.headers, rows: result.rows.map((row) => row.cells), hasMore: result.hasMore };
}
