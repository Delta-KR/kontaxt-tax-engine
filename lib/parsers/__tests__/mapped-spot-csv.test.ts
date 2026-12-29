import { createHash } from 'node:crypto';
import Papa from 'papaparse';
import { describe, expect, it } from 'vitest';
import { dedupeParsedTransactions } from '@/lib/engine/dedupe';
import { parseMappedSpotCsv } from '../mapped-spot-csv';
import { inspectMappedSpotCsv, mappedSpotCsvConfigSchema, MAPPED_SPOT_CSV_MAX_BYTES, type MappedSpotCsvConfig } from '../mapped-spot-csv.types';

// Synthetic contract fixtures, not evidence of a particular exchange's native export.
const headers = ['Time', 'Side', 'Base', 'Quote', 'Qty', 'Price', 'Total', 'Fee', 'Fee asset', 'Trade ID', 'Order ID'];
const example = ['2027-02-03 12:01:02', 'BUY', 'BTC', 'USDT', '0.1', '100', '10', '0.01', 'USDT', '000900719925474099312345', '0000123'];
const config: MappedSpotCsvConfig & { exchangeName: string } = {
  exchangeId: 'example-exchange', exchangeName: 'Example', accountLabel: 'main',
  columns: { timestamp: 'Time', side: 'Side', base: 'Base', quote: 'Quote', amount: 'Qty', price: 'Price', total: 'Total', fee: 'Fee', feeCurrency: 'Fee asset', tradeId: 'Trade ID', orderId: 'Order ID' },
  timestampFormat: 'YYYY-MM-DD HH:mm:ss', timezone: 'UTC', sideValues: { buy: 'BUY', sell: 'SELL' }, delimiter: ',',
};
function csv(overrides: Record<string, string | undefined> = {}, rows = 1) {
  return Papa.unparse([headers, ...Array.from({ length: rows }, () => headers.map((header, index) => overrides[header] ?? example[index]))]);
}
function parse(overrides: Record<string, string | undefined> = {}, mapping = config) {
  return parseMappedSpotCsv(csv(overrides), mapping);
}

describe('explicit spot CSV mapping', () => {
  it('preserves exact source IDs, whole document identity and the selected account', () => {
    const text = `\uFEFF${csv()}`;
    const [row] = parseMappedSpotCsv(text, config);
    expect(row).toMatchObject({ type: 'BUY', coin: 'BTC', quoteCurrency: 'USDT', feeCurrency: 'USDT', amount: 0.1, pricePerUnit: 100, total: 10, fee: 0.01, exchange: 'Example' });
    expect(row.date.toISOString()).toBe('2027-02-03T12:01:02.000Z');
    expect(row.source).toEqual({ kind: 'file', documentId: createHash('sha256').update(text).digest('hex'), row: 0, market: 'BTC/USDT', accountId: expect.stringMatching(/^mapped:[a-f0-9]{64}$/), tradeId: example[9], orderId: example[10] });
    expect(row.source?.accountId).not.toContain('main');
  });

  it('deduplicates a same-account exact re-import while preserving another account', () => {
    const original = parse();
    expect(dedupeParsedTransactions([...original, ...parse()]).duplicates).toBe(1);
    expect(dedupeParsedTransactions([...original, ...parse({}, { ...config, accountLabel: 'second' })]).unique).toHaveLength(2);
    expect(parse({}, { ...config, exchangeId: 'other-exchange' })[0].source?.accountId).not.toBe(original[0].source?.accountId);
  });

  it('keeps equal executions without invented IDs and distinct source row numbers', () => {
    const rows = parseMappedSpotCsv(csv({ 'Trade ID': '', 'Order ID': '' }, 2), config);
    expect(rows.map((row) => row.source?.row)).toEqual([0, 1]);
    expect(rows.every((row) => row.source?.tradeId === undefined && row.source?.orderId === undefined)).toBe(true);
    expect(dedupeParsedTransactions(rows).unique).toHaveLength(2);
  });

  it('accepts explicit Korean side values and currency constants, including a zero fee', () => {
    const mapping = { ...config, columns: { timestamp: 'Time', side: 'Side', amount: 'Qty', total: 'Total', fee: 'Fee' }, constants: { base: 'eth', quote: 'btc', feeCurrency: 'bnb' }, sideValues: { buy: '매수', sell: '매도' } };
    expect(parse({ Side: '매도', Fee: '0' }, mapping)[0]).toMatchObject({ type: 'SELL', coin: 'ETH', quoteCurrency: 'BTC', feeCurrency: 'BNB', isSwap: true, fee: 0, pricePerUnit: 100 });
  });

  it('derives total only when price is mapped, and average price only when total is mapped', () => {
    expect(parse({}, { ...config, columns: { ...config.columns, total: undefined } })[0].total).toBe(10);
    expect(parse({ Qty: '3', Total: '100' }, { ...config, columns: { ...config.columns, price: undefined } })[0].pricePerUnit).toBeCloseTo(100 / 3);
  });

  it('compares decimal totals without binary float drift and accepts bounded rounding', () => {
    expect(parse({ Qty: '0.1', Price: '0.2', Total: '0.02000000' })[0].total).toBe(0.02);
    expect(parse({ Qty: '1', Price: '1.000000001', Total: '1.00000000' })[0].total).toBe(1);
    expect(() => parse({ Qty: '1', Price: '1.000000006', Total: '1.00000000' })).toThrow(/맞지 않아요/);
    expect(() => parse({ Qty: '1', Price: '1.4', Total: '1' })).toThrow(/맞지 않아요/);
    expect(() => parse({ Total: '10.01' })).toThrow(/맞지 않아요/);
  });

  it.each(['', '-1', '+1', '1,000', '1e3', 'NaN', 'Infinity', '1abc', '.1', '1.'])('rejects invalid fee %j instead of assuming zero', (Fee) => {
    expect(() => parse({ Fee })).toThrow();
  });

  it.each(['0.1234567890123456', '0.0000000000000000001', '9007199254740993', '1'.repeat(65)])('rejects precision or magnitude loss in %s', (Qty) => {
    expect(() => parse({ Qty })).toThrow();
  });

  it('retains a small supported amount and rejects derived underflow or overflow', () => {
    const mapping = { ...config, columns: { ...config.columns, total: undefined } };
    expect(parse({ Qty: '0.000000000000000001', Price: '100' }, mapping)[0].amount).toBe(1e-18);
    expect(() => parse({ Qty: '0.000000000000000001', Price: '0.000000000000000001' }, mapping)).toThrow(/지원 범위/);
    expect(() => parse({ Qty: '100000000', Price: '100000000' }, mapping)).toThrow(/지원 범위/);
  });

  it.each([{ Qty: '0' }, { Price: '0' }, { Total: '0' }, { Side: 'TRANSFER' }, { Side: 'buy' }, { Base: '' }, { 'Fee asset': '' }, { Base: 'USDT' }, { Quote: 'USD T' }])('rejects incomplete or non-execution data %j', (overrides) => {
    expect(() => parse(overrides)).toThrow();
  });

  it.each(['N/A', 'null', ' ', ' trade-1', 'trade-1 ', 'x'.repeat(257), 'trade\n1'])('rejects ambiguous mapped identifiers %j', (value) => {
    expect(() => parse({ 'Trade ID': value })).toThrow(/식별자/);
  });
});

describe('explicit timestamps', () => {
  it.each([
    ['YYYY-MM-DD HH:mm:ss', '2027-02-03 12:01:02', 'KST', '2027-02-03T03:01:02.000Z'],
    ['YYYY-MM-DD HH:mm:ss.SSS', '2027-02-03 12:01:02.321', '-05:30', '2027-02-03T17:31:02.321Z'],
    ['YYYY/MM/DD HH:mm:ss', '2028/02/29 12:01:02', '+09:00', '2028-02-29T03:01:02.000Z'],
    ['ISO', '2027-02-03T12:01:02.1+09:00', 'KST', '2027-02-03T03:01:02.100Z'],
    ['ISO', '2027-02-03T12:01:02Z', 'UTC', '2027-02-03T12:01:02.000Z'],
    ['epoch_ms', '1801656062000', 'UTC', '2027-02-03T12:01:02.000Z'],
    ['epoch_s', '1801656062', 'UTC', '2027-02-03T12:01:02.000Z'],
  ] as const)('reads %s with its declared zone', (timestampFormat, Time, timezone, expected) => {
    expect(parse({ Time }, { ...config, timestampFormat, timezone })[0].date.toISOString()).toBe(expected);
  });

  it.each(['2027-02-29 12:00:00', '2027-04-31 12:00:00', '2027-02-03 24:00:00', '2027-02-03 23:59:60', '2008-12-31 12:00:00', '27-02-03 12:00:00', '2027-13-03 12:00:00', '2027-02-03 12:00:00.1234'])('rejects impossible, ambiguous or finer-than-ms date %s', (Time) => {
    expect(() => parse({ Time })).toThrow(/거래일/);
  });

  it('rejects timezone conflicts and epoch timezone reinterpretation', () => {
    expect(() => parse({ Time: '2027-02-03T12:01:02Z' }, { ...config, timestampFormat: 'ISO', timezone: 'KST' })).toThrow(/시간대/);
    expect(() => parse({ Time: '2027-02-03T12:01:02' }, { ...config, timestampFormat: 'ISO' })).toThrow(/형식/);
    expect(() => parse({ Time: '1801656062' }, { ...config, timestampFormat: 'epoch_s', timezone: 'KST' })).toThrow(/설정/);
    expect(() => parse({ Time: '1801656062000' }, { ...config, timestampFormat: 'epoch_s' })).toThrow(/범위/);
  });
});

describe('bounded CSV structure and mapping', () => {
  it('inspects at most five rows with no number conversion', () => {
    const preview = inspectMappedSpotCsv(csv({}, 7));
    expect(preview.headers).toEqual(headers);
    expect(preview.rows).toHaveLength(5);
    expect(preview.rows[0][9]).toBe(example[9]);
    expect(preview.hasMore).toBe(true);
    expect(inspectMappedSpotCsv(csv({}, 5)).hasMore).toBe(false);
  });

  it.each([';', '\t'] as const)('handles an explicitly chosen delimiter %j', (delimiter) => {
    const text = Papa.unparse([headers, example], { delimiter });
    expect(parseMappedSpotCsv(text, { ...config, delimiter })).toHaveLength(1);
    expect(inspectMappedSpotCsv(text, delimiter).headers).toEqual(headers);
  });

  it('handles quoted fields and escaped quotes without coercing IDs', () => {
    expect(parse({ 'Trade ID': 'trade,"one"' })[0].source?.tradeId).toBe('trade,"one"');
  });

  it.each([
    'A,A\n1,2', 'A, A \n1,2', ',B\n1,2', 'A,B\n1', 'A,B\n1,2,3', 'A,B\n"1,2', 'A,B\n1"bad,2', 'A,B\n"1"bad,2',
  ])('rejects malformed headers, counts or quote structure %j', (text) => {
    expect(() => inspectMappedSpotCsv(text)).toThrow();
  });

  it('skips only empty records and preserves their source positions', () => {
    const text = Papa.unparse([headers, example]) + '\r\n\r\n   \r\n' + Papa.unparse([example]);
    expect(parseMappedSpotCsv(text, config).map((row) => row.source?.row)).toEqual([0, 3]);
    expect(() => parseMappedSpotCsv(`${csv()}\r\n${','.repeat(headers.length - 1)}`, config)).toThrow();
  });

  it('rejects a bad row after valid rows rather than returning partial results', () => {
    expect(() => parseMappedSpotCsv(`${csv()}\r\n${Papa.unparse([[...example.slice(0, 7), '', ...example.slice(8)]])}`, config)).toThrow(/수수료/);
  });

  it('accepts exactly 10,000 rows and rejects the next execution', () => {
    expect(parseMappedSpotCsv(csv({ 'Trade ID': '', 'Order ID': '' }, 10_000), config)).toHaveLength(10_000);
    expect(() => parseMappedSpotCsv(csv({}, 10_001), config)).toThrow(/1만/);
  });

  it('rejects excessive file, cell, record and column sizes before parsing', () => {
    expect(() => inspectMappedSpotCsv('a'.repeat(MAPPED_SPOT_CSV_MAX_BYTES + 1))).toThrow(/10MB/);
    expect(() => inspectMappedSpotCsv('가'.repeat(Math.ceil(MAPPED_SPOT_CSV_MAX_BYTES / 3)))).toThrow(/10MB/);
    expect(() => inspectMappedSpotCsv(`A\n${'x'.repeat(4097)}`)).toThrow(/너무 길어요/);
    expect(() => inspectMappedSpotCsv(Array.from({ length: 65 }, (_, index) => `Col${index}`).join(','))).toThrow(/64개/);
    expect(() => inspectMappedSpotCsv(Array.from({ length: 8 }, () => 'x'.repeat(3000)).join(','))).toThrow(/너무 길어요/);
    expect(() => inspectMappedSpotCsv('A\na\0b')).toThrow(/문자/);
  });

  it('requires exact available columns, unambiguous currencies and distinct side mappings', () => {
    expect(() => parse({}, { ...config, columns: { ...config.columns, fee: 'Missing' } })).toThrow(/지정한 열/);
    expect(() => parse({}, { ...config, constants: { base: 'BTC' } })).toThrow(/설정/);
    expect(() => parse({}, { ...config, columns: { ...config.columns, quote: undefined } })).toThrow(/설정/);
    expect(() => parse({}, { ...config, columns: { ...config.columns, price: undefined, total: undefined } })).toThrow(/설정/);
    expect(() => parse({}, { ...config, sideValues: { buy: 'BUY', sell: 'BUY' } })).toThrow(/설정/);
    expect(() => parse({}, { ...config, accountLabel: '' })).toThrow(/설정/);
    expect(() => parseMappedSpotCsv(headers.join(','), config)).toThrow(/체결 내역이 없어요/);
  });

  it('validates client config separately without allowing an injected exchange name or extra fields', () => {
    const { exchangeName: _name, ...clientConfig } = config;
    expect(mappedSpotCsvConfigSchema.safeParse(clientConfig).success).toBe(true);
    expect(mappedSpotCsvConfigSchema.safeParse(config).success).toBe(false);
    expect(mappedSpotCsvConfigSchema.safeParse({ ...clientConfig, timezone: '+14:01' }).success).toBe(false);
    expect(mappedSpotCsvConfigSchema.safeParse({ ...clientConfig, timezone: '+15:00' }).success).toBe(false);
    expect(mappedSpotCsvConfigSchema.safeParse({ ...clientConfig, columns: { ...config.columns, fee: 'Qty' } }).success).toBe(false);
  });
});

describe('amount units, a shared quote and fee currency column, and offset-free ISO wall clocks', () => {
  // Synthetic shapes, not a verified export.
  const unitHeaders = ['Time', 'Side', 'Base', 'Quote', 'Filled', 'Price', 'Fee', 'Fee asset'];
  const unitConfig: MappedSpotCsvConfig & { exchangeName: string } = { ...config, amountFormat: 'amount-currency',
    columns: { timestamp: 'Time', side: 'Side', base: 'Base', quote: 'Quote', amount: 'Filled', price: 'Price', fee: 'Fee', feeCurrency: 'Fee asset' } };
  const unitCsv = (filled: string, base = 'BTC') => Papa.unparse([unitHeaders, ['2027-02-03 12:01:02', 'BUY', base, 'USDT', filled, '100', '0.01', 'USDT']]);

  it('reads an amount written with its base unit and refuses another unit, a bare number or zero', () => {
    expect(parseMappedSpotCsv(unitCsv('0.1 BTC'), unitConfig)[0]).toMatchObject({ coin: 'BTC', amount: 0.1, pricePerUnit: 100, total: 10 });
    expect(parseMappedSpotCsv(unitCsv('0.1 btc'), unitConfig)[0]).toMatchObject({ coin: 'BTC', amount: 0.1 });
    expect(() => parseMappedSpotCsv(unitCsv('0.1 USDT'), unitConfig)).toThrow(/수량에 적힌 통화가 거래 자산과 달라요/);
    expect(() => parseMappedSpotCsv(unitCsv('0.1'), unitConfig)).toThrow(/수량은 0.5 BTC처럼/);
    expect(() => parseMappedSpotCsv(unitCsv('-0.1 BTC'), unitConfig)).toThrow(/수량은 0.5 BTC처럼/);
    expect(() => parseMappedSpotCsv(unitCsv('0 BTC'), unitConfig)).toThrow(/0보다 커야/);
    expect(() => parseMappedSpotCsv(csv(), { ...config, amountFormat: 'amount-currency' })).toThrow(/수량은 0.5 BTC처럼/);
  });

  it('checks the amount unit against the base a pair names, in either order', () => {
    const pairCsv = (pair: string, filled: string) => Papa.unparse([['Time', 'Side', 'Pair', 'Filled', 'Price', 'Fee'], ['2027-02-03 12:01:02', 'BUY', pair, filled, '100', '0.01 USDT']]);
    const { base: _base, quote: _quote, feeCurrency: _feeCurrency, ...columns } = unitConfig.columns;
    const separated = { ...unitConfig, feeFormat: 'amount-currency' as const, columns, pair: { mode: 'separated' as const, column: 'Pair', separator: '/' as const, order: 'base-quote' as const } };
    expect(parseMappedSpotCsv(pairCsv('BTC/USDT', '0.1 BTC'), separated)[0]).toMatchObject({ coin: 'BTC', quoteCurrency: 'USDT' });
    expect(() => parseMappedSpotCsv(pairCsv('USDT/BTC', '0.1 BTC'), separated)).toThrow(/수량에 적힌 통화가 거래 자산과 달라요/);
    expect(parseMappedSpotCsv(pairCsv('USDT/BTC', '0.1 BTC'), { ...separated, pair: { ...separated.pair, order: 'quote-base' } })[0]).toMatchObject({ coin: 'BTC', quoteCurrency: 'USDT' });
  });

  it('refuses a shared quote and fee currency column together with deposit and withdrawal values', () => {
    const { exchangeName: _exchangeName, ...plain } = config;
    const result = mappedSpotCsvConfigSchema.safeParse({ ...plain, columns: { ...plain.columns, feeCurrency: 'Quote' }, movementValues: { withdrawal: 'WITHDRAW' } });
    expect(result.success).toBe(false);
    expect(result.error?.issues.find((issue) => issue.path[0] === 'movementValues')?.message).toContain('결제 통화 열을 수수료 통화로도 쓰는 설정은 체결만 있는 파일에서 읽어요');
    expect(mappedSpotCsvConfigSchema.safeParse({ ...plain, movementValues: { withdrawal: 'WITHDRAW' } }).success).toBe(true);
  });

  it('refuses amount units together with deposit and withdrawal values', () => {
    const { exchangeName: _exchangeName, ...plain } = unitConfig;
    expect(mappedSpotCsvConfigSchema.safeParse(plain).success).toBe(true);
    const result = mappedSpotCsvConfigSchema.safeParse({ ...plain, movementValues: { deposit: 'DEPOSIT' } });
    expect(result.success).toBe(false);
    expect(result.error?.issues.find((issue) => issue.path[0] === 'movementValues')?.message).toContain('통화가 붙은 수량 표기는 체결만 있는 파일에서 읽어요');
  });

  it('lets the quote column also hold the fee currency, and no other two fields share a column', () => {
    expect(parse({}, { ...config, columns: { ...config.columns, feeCurrency: 'Quote' } })[0]).toMatchObject({ quoteCurrency: 'USDT', feeCurrency: 'USDT' });
    expect(parse({ Quote: 'KRW' }, { ...config, columns: { ...config.columns, feeCurrency: 'Quote' } })[0]).toMatchObject({ quoteCurrency: 'KRW', feeCurrency: 'KRW' });
    for (const columns of [{ ...config.columns, feeCurrency: 'Base' }, { ...config.columns, orderId: 'Trade ID' }, { ...config.columns, quote: 'Fee asset' }])
      expect(mappedSpotCsvConfigSchema.safeParse({ ...config, columns }).success).toBe(false);
  });

  it('reads an offset-free ISO wall clock in the chosen timezone and refuses other shapes', () => {
    const wall = { ...config, timestampFormat: 'YYYY-MM-DDTHH:mm:ss' as const, timezone: '+09:00' };
    expect(parse({ Time: '2027-02-03T12:01:02' }, wall)[0].date.toISOString()).toBe('2027-02-03T03:01:02.000Z');
    expect(parse({ Time: '2027-02-03T12:01:02' }, { ...wall, timezone: 'UTC' })[0].date.toISOString()).toBe('2027-02-03T12:01:02.000Z');
    for (const value of ['2027-02-03T12:01:02Z', '2027-02-03 12:01:02', '2027-02-03T12:01:02.500', '2027-02-30T12:01:02'])
      expect(() => parse({ Time: value }, wall)).toThrow(/거래일/);
  });

  it('reads day-first dates without seconds only when the user picks that order', () => {
    const dayFirst = { ...config, timestampFormat: 'D/M/YYYY HH:mm' as const, timezone: '+10:00' };
    expect(parse({ Time: '29/7/2027 09:12' }, dayFirst)[0].date.toISOString()).toBe('2027-07-28T23:12:00.000Z');
    expect(parse({ Time: '3/4/2027 00:05' }, dayFirst)[0].date.toISOString()).toBe('2027-04-02T14:05:00.000Z');
    expect(parse({ Time: '03/04/2027 00:05' }, { ...dayFirst, timezone: 'UTC' })[0].date.toISOString()).toBe('2027-04-03T00:05:00.000Z');
    // The same cell read year first is refused, never reinterpreted.
    expect(() => parse({ Time: '3/4/2027 00:05' })).toThrow(/거래일 값과 지정한 날짜 형식이 달라요/);
  });

  it.each([
    ['a month-first date past the twelfth', '7/29/2027 09:12', /존재하지 않는 날짜/],
    ['29 February outside a leap year', '29/2/2027 09:12', /존재하지 않는 날짜/],
    ['an hour written with one digit', '29/7/2027 9:12', /날짜 형식이 달라요/],
    ['seconds', '29/7/2027 09:12:00', /날짜 형식이 달라요/],
    ['a two-digit year', '29/7/27 09:12', /날짜 형식이 달라요/],
    ['a 12-hour clock', '29/7/2027 09:12 AM', /날짜 형식이 달라요/],
    ['hour 24', '29/7/2027 24:00', /존재하지 않는 날짜/],
  ])('refuses %s in a day-first file', (_name, value, message) => {
    expect(() => parse({ Time: value }, { ...config, timestampFormat: 'D/M/YYYY HH:mm', timezone: 'UTC' })).toThrow(message);
  });
});
