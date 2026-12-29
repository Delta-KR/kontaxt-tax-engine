import { createHash } from 'node:crypto';
import Papa from 'papaparse';
import { describe, expect, it } from 'vitest';
import { parseText as binance } from '../binance-spot.parser';
import { parseText as bitget } from '../bitget-spot.parser';
import { parseText as bybit } from '../bybit-spot.parser';
import { parseFile, parseFileAs } from '../registry';
import { ParseError } from '../parser.interface';
import type { ParsedTransaction } from '@/lib/engine/types';

interface Fixture {
  id: 'binance' | 'bitget' | 'bybit'; exchange: string;
  parse: (text: string) => ParsedTransaction[];
  dateColumn: string; tradeColumn: string; row: Record<string, string>;
  numbers: { column: string; output: string; unit: string }[];
  leapUtc: string; newYearUtc: string;
}
const fixtures: Fixture[] = [
  {
    id: 'binance' as const, exchange: 'Binance', parse: binance, dateColumn: 'Time', tradeColumn: 'Trade ID',
    row: { Time: '27-03-01 00:00:00', Pair: 'BTCUSDT', Side: 'BUY', Price: '100', Executed: '2BTC', Amount: '200USDT', Fee: '0USDT', 'Trade ID': 'trade-1', 'Order ID': 'order-1' },
    numbers: [{ column: 'Price', output: 'pricePerUnit', unit: '' }, { column: 'Executed', output: 'amount', unit: 'BTC' }, { column: 'Amount', output: 'total', unit: 'USDT' }, { column: 'Fee', output: 'fee', unit: 'USDT' }],
    leapUtc: '2028-02-28T15:00:00.000Z', newYearUtc: '2026-12-31T15:00:00.000Z',
  },
  {
    id: 'bitget' as const, exchange: 'Bitget', parse: bitget, dateColumn: 'Date', tradeColumn: 'Trade ID',
    row: { Date: '2027-03-01 00:00:00', 'Trading pair': 'BTCUSDT', 'Base Asset': 'BTC', 'Quote Asset': 'USDT', Direction: 'BUY', Price: '100', Amount: '2', Total: '200', Fee: '0', 'Fee Coin': 'USDT', 'Trade ID': 'trade-1', 'Order ID': 'order-1' },
    numbers: [{ column: 'Price', output: 'pricePerUnit', unit: '' }, { column: 'Amount', output: 'amount', unit: '' }, { column: 'Total', output: 'total', unit: '' }, { column: 'Fee', output: 'fee', unit: '' }],
    leapUtc: '2028-02-28T16:00:00.000Z', newYearUtc: '2026-12-31T16:00:00.000Z',
  },
  {
    id: 'bybit' as const, exchange: 'Bybit', parse: bybit, dateColumn: 'Timestamp (UTC)', tradeColumn: 'Transaction ID',
    row: { 'Spot Pairs': 'BTCUSDT', 'Order Type': 'Market', Direction: 'BUY', feeCoin: 'USDT', ExecFeeV2: '0', 'Filled Value': '200', 'Filled Price': '100', 'Filled Quantity': '2', Fees: '0', 'Transaction ID': 'trade-1', 'Order No.': 'order-1', 'Timestamp (UTC)': '2027-03-01 00:00:00' },
    numbers: [{ column: 'Filled Price', output: 'pricePerUnit', unit: '' }, { column: 'Filled Quantity', output: 'amount', unit: '' }, { column: 'Filled Value', output: 'total', unit: '' }, { column: 'Fees', output: 'fee', unit: '' }],
    leapUtc: '2028-02-29T00:00:00.000Z', newYearUtc: '2027-01-01T00:00:00.000Z',
  },
];
function csv(spec: Fixture, rows: Record<string, string>[]) {
  const fields = Object.keys(spec.row);
  return Papa.unparse({ fields, data: rows.map(row => fields.map(field => row[field])) });
}
function dateValue(spec: Fixture, value: string) { return spec.id === 'binance' ? value.slice(2) : value; }
function withChange(spec: Fixture, column: string, value: string) {
  return { ...spec.row, [column]: value, [spec.tradeColumn]: 'trade-2' };
}
const malformedNumbers = ['1junk', '1.2.3', '1,2', '0x10', 'Infinity', '   ', '12,34.56', '1,,000'];
const validNumbers = [{ text: '1e-8', value: 1e-8 }, { text: '.5', value: 0.5 }, { text: '1.', value: 1 },
  { text: '+1', value: 1 }, { text: '1,234.5', value: 1234.5 }, { text: '1,234,567.25', value: 1234567.25 }];
const impossibleDates = ['2027-02-29 12:00:00', '2027-02-30 12:00:00', '2027-13-01 12:00:00',
  '2027-04-31 12:00:00', '2027-03-01 24:00:00', '2027-03-01 12:60:00', '2027-03-01 12:00:60'];

describe.each(fixtures)('$exchange CSV field validity', spec => {
  it.each(spec.numbers)('rejects malformed $column cells without returning a valid prefix', field => {
    for (const malformed of malformedNumbers) {
      // The unit is explicitly separated so junk/hex cannot be interpreted as
      // part of an unknown fee asset. Commas are quoted CSV cells, not columns.
      const value = field.unit ? `${malformed} ${field.unit}` : malformed;
      const text = csv(spec, [spec.row, withChange(spec, field.column, value), spec.row]);
      expect.soft(() => spec.parse(text), `${field.column}: ${JSON.stringify(value)}`).toThrow(ParseError);
    }
  });

  it.each(spec.numbers)('preserves supported exact-value forms in $column and its source identity', field => {
    // Scientific notation and leading + were not supported in Binance's unit
    // tokenizer. Preserve that narrower unit contract instead of inventing it.
    const values = field.unit ? validNumbers.filter(value => !['1e-8', '+1'].includes(value.text)) : validNumbers;
    for (const value of values) {
      const text = csv(spec, [withChange(spec, field.column, value.text + field.unit)]);
      const parsed = spec.parse(text);
      expect(parsed).toHaveLength(1);
      expect(parsed[0]).toMatchObject({ [field.output]: value.value, exchange: spec.exchange,
        source: { kind: 'file', row: 0, market: 'BTC/USDT', tradeId: 'trade-2', orderId: 'order-1',
          documentId: createHash('sha256').update(text).digest('hex') } });
    }
  });

  it.each(impossibleDates)('rejects impossible local calendar time %s at parse time', value => {
    const text = csv(spec, [spec.row, withChange(spec, spec.dateColumn, dateValue(spec, value))]);
    expect(() => spec.parse(text)).toThrow(ParseError);
  });

  it('preserves leap-day and year-boundary offsets in source rows', () => {
    const text = csv(spec, [withChange(spec, spec.dateColumn, dateValue(spec, '2028-02-29 00:00:00')),
      { ...withChange(spec, spec.dateColumn, dateValue(spec, '2027-01-01 00:00:00')), [spec.tradeColumn]: 'trade-3' }]);
    const rows = spec.parse(text);
    expect(rows.map(row => row.date.toISOString())).toEqual([spec.leapUtc, spec.newYearUtc]);
    expect(rows.map(row => row.source?.row)).toEqual([0, 1]);
    expect(rows.map(row => row.source?.tradeId)).toEqual(['trade-2', 'trade-3']);
  });

  it.each(['automatic', 'forced'] as const)('rejects damaged numbers and dates through %s registry routing', async route => {
    for (const [column, value] of [[spec.numbers[0].column, '1.2.3'], [spec.dateColumn, dateValue(spec, '2027-02-29 12:00:00')]]) {
      const file = new File([csv(spec, [spec.row, withChange(spec, column, value)])], `${spec.id}.csv`);
      await expect.soft(route === 'automatic' ? parseFile(file) : parseFileAs(file, spec.id), `${column}: ${value}`).rejects.toBeInstanceOf(ParseError);
    }
  });
});

describe('Binance attached numeric-unit boundaries', () => {
  const spec = fixtures[0];
  it.each(['100', '0.01'])('rejects fee %s without a currency instead of splitting digits into an asset', async fee => {
    const text = csv(spec, [spec.row, withChange(spec, 'Fee', fee)]);
    expect.soft(() => binance(text)).toThrow(ParseError);
    const file = new File([text], 'binance.csv');
    await expect.soft(parseFile(file)).rejects.toBeInstanceOf(ParseError);
    await expect.soft(parseFileAs(file, 'binance')).rejects.toBeInstanceOf(ParseError);
  });
  it.each(spec.numbers.filter(field => field.unit))('rejects multiple dots and malformed grouping in attached $column', field => {
    for (const value of ['1.2.3', '1,2', '1,,000', '12,34.56']) {
      expect.soft(() => binance(csv(spec, [spec.row, withChange(spec, field.column, value + field.unit)])), `${field.column}: ${value}${field.unit}`).toThrow(ParseError);
    }
  });
});

describe('Bybit pair components', () => {
  const spec = fixtures[2];
  it.each(['BTC/USDT/JUNK', 'BTC/USDT/', 'BTC//USDT', '/USDT', 'BTC/'])('rejects ambiguous pair %s throughout both registry routes', async pair => {
    const text = csv(spec, [spec.row, withChange(spec, 'Spot Pairs', pair)]);
    expect.soft(() => bybit(text)).toThrow(ParseError);
    for (const route of ['automatic', 'forced']) {
      const file = new File([text], 'bybit.csv');
      await expect.soft(route === 'automatic' ? parseFile(file) : parseFileAs(file, 'bybit')).rejects.toBeInstanceOf(ParseError);
    }
  });
  it.each([{ pair: 'BTC/USDT', coin: 'BTC' }, { pair: 'btcusdt', coin: 'BTC' }, { pair: '1INCHUSDT', coin: '1INCH' }])('preserves $pair and its market identity', async ({ pair, coin }) => {
    const text = csv(spec, [withChange(spec, 'Spot Pairs', pair)]);
    const file = new File([text], 'bybit.csv');
    for (const rows of [bybit(text), await parseFile(file), await parseFileAs(file, 'bybit')]) {
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ coin, quoteCurrency: 'USDT', source: { row: 0, market: `${coin}/USDT`, tradeId: 'trade-2' } });
    }
  });
});
