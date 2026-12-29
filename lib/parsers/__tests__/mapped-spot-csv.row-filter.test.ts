import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import Papa from 'papaparse';
import { describe, expect, it } from 'vitest';
import { dedupeParsedTransactions } from '@/lib/engine/dedupe';
import { analyzeMappedSpotCsv } from '../mapped-spot-csv.analysis';
import { parseMappedSpotCsv, parseMappedSpotCsvWithMovements } from '../mapped-spot-csv';
import { mappedSpotCsvConfigSchema, type MappedSpotCsvConfig } from '../mapped-spot-csv.types';
import { KNOWN_CSV_FORMATS, type KnownCsvFormat } from '../mapped-spot-csv.known-formats';

// Synthetic rows: a spot/margin column next to an ordinary trade layout, not any exchange's export.
const headers = ['Time', 'Product', 'Side', 'Base', 'Quote', 'Qty', 'Price', 'Fee', 'Fee asset', 'Trade ID'];
const spot = (i: number, side = 'BUY') => [`2026-09-0${i} 12:00:00`, 'SPOT', side, 'BTC', 'USDT', '0.1', '100', '0.01', 'USDT', `t-${i}`];
const margin = (i: number) => [`2026-09-0${i} 13:00:00`, 'MARGIN', 'SELL', 'BTC', 'USDT', '-0.1', 'n/a', '', '', `m-${i}`];
const csv = (rows: string[][]) => Papa.unparse([headers, ...rows]);
const config: MappedSpotCsvConfig & { exchangeName: string } = {
  exchangeId: 'gate', exchangeName: 'Gate', accountLabel: 'main',
  columns: { timestamp: 'Time', side: 'Side', base: 'Base', quote: 'Quote', amount: 'Qty', price: 'Price', fee: 'Fee', feeCurrency: 'Fee asset', tradeId: 'Trade ID' },
  timestampFormat: 'YYYY-MM-DD HH:mm:ss', timezone: 'UTC', sideValues: { buy: 'BUY', sell: 'SELL' }, delimiter: ',',
};
const filtered = { ...config, rowFilter: { column: 'Product', value: 'SPOT' } };

describe('spot-row filter in the server parser', () => {
  it('reads only rows equal to the value, keeps their file row numbers and counts the rest by value', () => {
    const text = csv([spot(1), margin(2), spot(3, 'SELL'), margin(4), [...spot(5)].map((cell, i) => i === 1 ? 'Futures' : cell)]);
    const { trades, movements, excluded } = parseMappedSpotCsvWithMovements(text, filtered);
    expect(trades.map(row => [row.type, row.source?.row, row.source?.tradeId])).toEqual([['BUY', 0, 't-1'], ['SELL', 2, 't-3']]);
    expect(trades.every(row => row.source?.documentId === createHash('sha256').update(text).digest('hex'))).toBe(true);
    expect(movements).toEqual([]);
    // Every left-out row here still says BUY or SELL: the preview asks the user to confirm them.
    expect(excluded).toEqual([{ value: 'MARGIN', count: 2, sided: 2 }, { value: 'Futures', count: 1, sided: 1 }]);
  });

  it('compares the trimmed cell exactly, with case', () => {
    const rows = [spot(1), [...spot(2)].map((cell, i) => i === 1 ? ' SPOT ' : cell), [...spot(3)].map((cell, i) => i === 1 ? 'spot' : cell)];
    const { trades, excluded } = parseMappedSpotCsvWithMovements(csv(rows), filtered);
    expect(trades.map(row => row.source?.tradeId)).toEqual(['t-1', 't-2']);
    expect(excluded).toEqual([{ value: 'spot', count: 1, sided: 1 }]);
  });

  it('never reads the economic cells of a left-out row, and reports errors of a kept row on its file line', () => {
    expect(() => parseMappedSpotCsv(csv([spot(1), margin(2)]), config)).toThrow('Gate CSV 3번째 행');
    expect(parseMappedSpotCsv(csv([spot(1), margin(2)]), filtered)).toHaveLength(1);
    const broken = [...spot(4)].map((cell, i) => i === 5 ? '1,000' : cell);
    expect(() => parseMappedSpotCsv(csv([spot(1), margin(2), margin(3), broken]), filtered)).toThrow('Gate CSV 5번째 행');
  });

  it('still checks the source column on left-out rows', () => {
    const withSource = (exchange: string) => Papa.unparse([[...headers, 'Exchange'], [...spot(1), 'Gate'], [...margin(2), exchange]]);
    expect(parseMappedSpotCsv(withSource('Gate'), filtered)).toHaveLength(1);
    expect(() => parseMappedSpotCsv(withSource('OKX'), filtered)).toThrow();
  });

  it('applies before deposit and withdrawal values, so a left-out row is never a movement', () => {
    const deposit = [`2026-09-02 12:00:00`, 'WALLET', 'DEPOSIT', 'BTC', '', '0.5', '', '', '', 'd-1'];
    const keptDeposit = [`2026-09-03 12:00:00`, 'SPOT', 'DEPOSIT', 'BTC', '', '0.25', '', '', '', 'd-2'];
    const { trades, movements, excluded } = parseMappedSpotCsvWithMovements(csv([spot(1), deposit, keptDeposit]), { ...filtered, movementValues: { deposit: 'DEPOSIT' } });
    expect(trades).toHaveLength(1);
    expect(movements.map(row => [row.kind, row.amount, row.source.tradeId])).toEqual([['deposit', '0.25', 'd-2']]);
    // A left-out row with a movement value counts as sided too, so a filter never drops a deposit unnoticed.
    expect(excluded).toEqual([{ value: 'WALLET', count: 1, sided: 1 }]);
    const unsided = [`2026-09-02 12:00:00`, 'WALLET', 'TRANSFER', 'BTC', '', '0.5', '', '', '', 'x-1'];
    expect(parseMappedSpotCsvWithMovements(csv([spot(1), unsided]), filtered).excluded).toEqual([{ value: 'WALLET', count: 1, sided: 0 }]);
  });

  it('stops with the column, value and row count when no row matches', () => {
    expect(() => parseMappedSpotCsv(csv([margin(1), margin(2)]), filtered)).toThrow("Gate CSV 2행 중 'Product' 열이 'SPOT'인 행이 없어요.");
  });

  it('refuses a filter on a mapped column, on a missing column, or without a value', () => {
    const { exchangeName: _name, ...plain } = filtered;
    for (const column of ['Side', 'Base', 'Qty', 'Trade ID']) {
      const result = mappedSpotCsvConfigSchema.safeParse({ ...plain, rowFilter: { column, value: 'BUY' } });
      expect(result.success).toBe(false);
      expect(result.error?.issues.find(issue => issue.path[0] === 'rowFilter')?.message).toContain('다른 항목에 연결하지 않은 열이어야 해요');
    }
    const pairConfig = { ...plain, columns: { ...plain.columns, base: undefined, quote: undefined }, pair: { mode: 'separated', column: 'Pair', separator: '/', order: 'base-quote' } };
    expect(mappedSpotCsvConfigSchema.safeParse({ ...pairConfig, rowFilter: { column: 'Pair', value: 'BTC/USDT' } }).success).toBe(false);
    for (const value of ['', ' ', 'a\tb']) expect(mappedSpotCsvConfigSchema.safeParse({ ...plain, rowFilter: { column: 'Product', value } }).success).toBe(false);
    expect(mappedSpotCsvConfigSchema.safeParse({ ...plain, rowFilter: { column: 'Product' } }).success).toBe(false);
    expect(() => parseMappedSpotCsv(csv([spot(1)]), { ...filtered, rowFilter: { column: 'Market type', value: 'SPOT' } })).toThrow('지정한 열이 CSV에 없어요');
  });

  it('a filter that keeps every row leaves the trades unchanged', () => {
    const text = csv([spot(1), spot(2, 'SELL'), spot(3)]);
    const strip = (rows: ReturnType<typeof parseMappedSpotCsv>) => rows.map(({ id: _id, ...row }) => row);
    expect(strip(parseMappedSpotCsv(text, filtered))).toEqual(strip(parseMappedSpotCsv(text, config)));
    expect(parseMappedSpotCsvWithMovements(text, filtered).excluded).toEqual([]);
    expect(parseMappedSpotCsvWithMovements(text, config).excluded).toEqual([]);
  });
});

describe('spot-row filter in the analysis', () => {
  const bitbank = KNOWN_CSV_FORMATS.find(format => format.id === 'bitbank-spot-trades')!;
  const fixture = readFileSync(fileURLToPath(new URL('./fixtures/known-csv-formats/bitbank-spot-trades.csv', import.meta.url)), 'utf8');
  const analyze = (text: string, formats: readonly KnownCsvFormat[] = [bitbank]) => analyzeMappedSpotCsv(text, undefined, { exchangeId: 'bitbank', confirmedFormats: [], knownFormats: formats });

  it('lists every value with its count for columns with at most 50 values', () => {
    const result = analyzeMappedSpotCsv(csv([spot(1), margin(2), spot(3), margin(4), spot(5)]));
    expect(result.columnValues.Product).toEqual([{ value: 'SPOT', count: 3 }, { value: 'MARGIN', count: 2 }]);
    const many = analyzeMappedSpotCsv(Papa.unparse([['Id', 'Kind'], ...Array.from({ length: 51 }, (_, i) => [String(i), i % 2 ? 'a' : 'b'])]));
    expect(many.columnValues.Id).toBeUndefined();
    expect(many.columnValues.Kind).toEqual([{ value: 'b', count: 26 }, { value: 'a', count: 25 }]);
  });

  it('tells whether slash dates prove the day first, the month first, or neither', () => {
    const dates = (values: string[]) => analyzeMappedSpotCsv(Papa.unparse([['Date', 'Side', 'Note'], ...values.map(value => [value, 'BUY', '3/4/2026'])])).dateOrder;
    expect(dates(['3/4/2026 09:00', '29/7/2026 10:00'])).toEqual({ Date: 'day-first', Note: 'unknown' });
    expect(dates(['3/4/2026 09:00', '7/29/2026 10:00']).Date).toBe('month-first');
    expect(dates(['3/4/2026 09:00', '5/6/2026 10:00']).Date).toBe('unknown');
    expect(dates(['3/4/2026 09:00', '13/14/2026 10:00']).Date).toBeUndefined();
    expect(dates(['3/4/2026 09:00', '2026-04-03 10:00']).Date).toBeUndefined();
    // A header named like an Object.prototype key is an ordinary entry.
    const proto = analyzeMappedSpotCsv(Papa.unparse([['constructor', 'toString'], ['1/2/2026', 'x']]));
    expect(Object.getPrototypeOf(proto.columnValues)).toBeNull(); expect(Object.getPrototypeOf(proto.dateOrder)).toBeNull();
    expect(proto.columnValues.constructor).toEqual([{ value: '1/2/2026', count: 1 }]);
  });

  it('never suggests a filter from the file alone', () => {
    expect(analyzeMappedSpotCsv(csv([spot(1), margin(2)])).suggestions.rowFilter).toBeUndefined();
    expect(analyzeMappedSpotCsv(fixture).suggestions.rowFilter).toBeUndefined();
    expect(analyzeMappedSpotCsv(fixture, undefined, { exchangeId: 'bitbank', knownFormats: [] }).suggestions.rowFilter).toBeUndefined();
  });

  it('checks and reads a known format on its spot rows only', () => {
    const result = analyze(fixture);
    expect(result.knownFormat).toMatchObject({ status: 'applied', rowFilter: { column: '現物/信用', value: '現物', kept: 7, excluded: 2 } });
    expect(result.knownFormat!.fields).toContain('rowFilter');
    expect(result.suggestions.rowFilter).toEqual({ column: '現物/信用', value: '現物' });
    expect(result.evidence).toContainEqual({ field: 'rowFilter', source: 'known-format', columns: ['現物/信用'], formatId: 'bitbank-spot-trades@1' });
    // Margin rows leave the fee blank; the spot rows alone decide the fee shape and the time format.
    expect(result.suggestions).toMatchObject({ feeFormat: 'number', timestampFormat: 'YYYY-MM-DD HH:mm:ss.SSS', sideValues: { buy: 'buy', sell: 'sell' } });
    expect(result.rowCount).toBe(9);
    // The registry object is never shared with the suggestion.
    result.suggestions.rowFilter!.value = 'changed'; expect(bitbank.rowFilter!.value).toBe('現物');
  });

  it('reports a mismatch on the first data row when no row has the value, and keeps the whole-file result', () => {
    const marginOnly = fixture.split('\n').filter(line => !line.includes(',現物,')).join('\n');
    const result = analyze(marginOnly);
    expect(result.knownFormat).toMatchObject({ status: 'mismatch', fields: ['rowFilter'], firstRow: 2 });
    expect({ ...result, knownFormat: undefined }).toEqual({ ...analyzeMappedSpotCsv(marginOnly), knownFormat: undefined });
  });

  it('reports a spot row that breaks a column on its file line and drops back to every row', () => {
    const lines = fixture.split('\n');
    lines[6] = lines[6].replace(',9.84,9.84,', ',-9.84,-9.84,');
    const result = analyze(lines.join('\n'));
    expect(result.knownFormat).toMatchObject({ status: 'mismatch', fields: ['columns.fee'], firstRow: 7 });
    expect(result.suggestions.rowFilter).toBeUndefined();
    expect(result.suggestions.feeFormat).toBeUndefined();
  });

  it('refuses a filter on a column the file itself maps', () => {
    // 'Quote' holding SPOT and MARGIN reads as a currency column from the file alone.
    const headed = fixture.replace('現物/信用', 'Quote').replaceAll(',現物,', ',SPOT,').replace(/,信用(?:新規|決済),/g, ',MARGIN,');
    const format = { ...bitbank, headers: bitbank.headers.map(header => header === '現物/信用' ? 'Quote' : header), rowFilter: { column: 'Quote', value: 'SPOT' } };
    expect(analyzeMappedSpotCsv(headed).suggestions.columns.quote).toBe('Quote');
    expect(analyze(headed, [format]).knownFormat).toMatchObject({ status: 'mismatch', fields: ['rowFilter'], firstRow: 1 });
  });

  it('leaves the Binance.US Quick Buy row out, where base and quote mean the reverse, and counts it', () => {
    const text = readFileSync(fileURLToPath(new URL('./fixtures/known-csv-formats/binance-us-transactions.csv', import.meta.url)), 'utf8');
    const result = analyzeMappedSpotCsv(text, undefined, { exchangeId: 'binance-us', confirmedFormats: [] });
    expect(result.knownFormat).toMatchObject({ status: 'applied', rowFilter: { column: 'Category', value: 'Spot Trading', kept: 7, excluded: 3 } });
    const config = mappedSpotCsvConfigSchema.parse({ exchangeId: 'binance-us', accountLabel: 'main', delimiter: ',', ...result.suggestions, timezone: 'UTC',
      columns: { ...result.suggestions.columns, total: 'Realized Amount for Quote Asset' } });
    const { trades, excluded } = parseMappedSpotCsvWithMovements(text, { ...config, exchangeName: 'Binance.US' });
    expect(trades).toHaveLength(7);
    // Quick Buy is a trade whose Operation says Buy: it is the one row the user must confirm.
    expect(excluded).toEqual([{ value: 'Deposit', count: 1, sided: 0 }, { value: 'Distribution', count: 1, sided: 0 }, { value: 'Quick Buy', count: 1, sided: 1 }]);
  });

  it('round-trips the bitbank fixture and keeps trades that share a 取引id in different pairs', () => {
    const result = analyze(fixture);
    const parsed = mappedSpotCsvConfigSchema.parse({ exchangeId: 'bitbank', accountLabel: 'main', delimiter: result.delimiter, ...result.suggestions,
      timezone: 'KST', pair: { mode: 'separated', column: '通貨ペア', separator: '_', order: 'base-quote' }, constants: { feeCurrency: 'JPY' } });
    const rows = parseMappedSpotCsv(fixture, { ...parsed, exchangeName: 'Bitbank' });
    expect(rows.filter(row => row.source?.tradeId === '40000002').map(row => row.source?.market)).toEqual(['BTC/JPY', 'ETH/JPY']);
    expect(dedupeParsedTransactions(rows).unique).toHaveLength(7);
  });
});
