import { describe, expect, it } from 'vitest';
import { INFERRED_TIMESTAMP_FORMATS, analyzeMappedSpotCsv } from '../mapped-spot-csv.analysis';
import { MAPPED_SPOT_CSV_MAX_BYTES, MAPPED_SPOT_TIMESTAMP_FORMATS, USER_CHOSEN_TIMESTAMP_FORMATS, type MappedSpotCsvConfig, type MappedSpotCsvDelimiter } from '../mapped-spot-csv.types';
import { parseMappedSpotCsv } from '../mapped-spot-csv';
import { confirmedFormatKey, type ConfirmedCsvFormat } from '../mapped-spot-csv.confirmed-formats';
import type { SpotExchangeId } from '@/lib/exchanges/spot-catalog';
import { SYNTHETIC_HEADERS, syntheticCsv, syntheticFormat } from './confirmed-csv-format-fixtures';
import type { KnownCsvFormat } from '../mapped-spot-csv.known-formats';

const csv = (header: string, values: string[], delimiter: MappedSpotCsvDelimiter = ',') =>
  `${header}${delimiter}Note\n${values.map(value => `${value}${delimiter}source`).join('\n')}`;
const repeated = (value: string, last = value) => [...Array<string>(5).fill(value), last];
const suggest = (header: string, values: string[]) => analyzeMappedSpotCsv(csv(header, values)).suggestions;

describe('mapped CSV full-file analysis', () => {
  it.each([',', ';', '\t'] as const)('detects a unique %j delimiter without coercion and previews only five rows', delimiter => {
    const input = csv('Trade ID', repeated('900719925474099312345678901', '0000000002'), delimiter);
    const result = analyzeMappedSpotCsv(input);
    expect(result.delimiter).toBe(delimiter);
    expect(result.rowCount).toBe(6); expect(result.rows).toHaveLength(5); expect(result.hasMore).toBe(true);
    expect(result.rows[0][0]).toBe('900719925474099312345678901');
    expect(result.suggestions.columns.tradeId).toBe('Trade ID');
  });
  it('preserves existing English and Korean aliases', () => {
    const result = analyzeMappedSpotCsv('Trade Time,Side,Base Asset,Quote Asset,체결수량,체결단가,수수료,Fee Currency,Trade ID\n2026-09-29 12:00:00,BUY,BTC,USDT,1,20,0,USDT,id');
    expect(result.suggestions.columns).toEqual({ timestamp: 'Trade Time', side: 'Side', base: 'Base Asset', quote: 'Quote Asset', amount: '체결수량', price: '체결단가', fee: '수수료', feeCurrency: 'Fee Currency', tradeId: 'Trade ID' });
    expect(result.suggestions.timezone).toBeUndefined();
  });
  it('requires a delimiter choice when more than one full-file structure is possible', () => {
    expect(() => analyzeMappedSpotCsv('A,B;C\n1,2;3')).toThrow(/구분 문자/);
    expect(analyzeMappedSpotCsv('A,B;C\n1,2;3', ';').headers).toEqual(['A,B', 'C']);
    expect(() => analyzeMappedSpotCsv('A,B\n1,2', '|' as MappedSpotCsvDelimiter)).toThrow(/구분 문자/);
  });
  it('reads quoted delimiters, multiline cells, BOM and empty records using the authoritative reader', () => {
    const result = analyzeMappedSpotCsv('\uFEFFTrade ID,Note\r\n\r\n"001","line1\nline2;tab\tcomma,"\r\n');
    expect(result.rows).toEqual([['001', 'line1\nline2;tab\tcomma,']]);
    expect(result.rowCount).toBe(1); expect(result.hasMore).toBe(false);
  });
  it.each(['A,A\n1,2', 'A,\n1,2', 'A,B\n1,"unterminated', 'A,B\n1,un"quoted', 'A,B\n1,2\n3', 'A,B\n1,\0'])('rejects malformed full-file structure: %j', input => {
    expect(() => analyzeMappedSpotCsv(input, ',')).toThrow();
  });
  it('rejects late malformed rows and rows beyond the shared transaction limit', () => {
    expect(() => analyzeMappedSpotCsv(`${csv('Fee', repeated('0'))}\n0,source,unexpected`, ',')).toThrow(/열 수/);
    expect(() => analyzeMappedSpotCsv(csv('Fee', Array<string>(10_001).fill('0')), ',')).toThrow(/1만/);
    expect(analyzeMappedSpotCsv(csv('Fee', Array<string>(10_000).fill('0')), ',').rowCount).toBe(10_000);
  });
  it('enforces shared byte, cell and header bounds', () => {
    expect(() => analyzeMappedSpotCsv('x'.repeat(MAPPED_SPOT_CSV_MAX_BYTES + 1))).toThrow(/10MB/);
    expect(() => analyzeMappedSpotCsv(csv('Fee', ['1'.repeat(4097)]), ',')).toThrow(/셀이나 행/);
    expect(() => analyzeMappedSpotCsv(`${Array.from({ length: 65 }, (_, i) => `c${i}`).join(',')}\n${'1,'.repeat(64)}1`, ',')).toThrow(/64개/);
  });
  it('does not infer from empty files or header-only rows', () => {
    expect(() => analyzeMappedSpotCsv('')).toThrow();
    expect(() => analyzeMappedSpotCsv('OnlyColumn\nvalue')).toThrow(/구분 문자/);
    const result = analyzeMappedSpotCsv('Time,Side,Fee');
    expect(result.rowCount).toBe(0); expect(result.hasMore).toBe(false);
    expect(result.suggestions).toEqual({ columns: { timestamp: 'Time', side: 'Side', fee: 'Fee' } });
  });
  it('leaves ambiguous header synonyms and generic gross/net amounts unresolved', () => {
    const result = analyzeMappedSpotCsv('Amount,Quantity,Date,Time,Fee,Commission,Total,Net Amount,Symbol,Pair,Account,Exchange\n1,1,a,b,0,0,1,1,BTCUSDT,BTC/USDT,foo,Binance');
    expect(result.suggestions).toEqual({ columns: {} });
    expect(result.evidence).toEqual([]);
  });
});

describe('time suggestions', () => {
  it.each([
    ['Date(UTC)', '2026-09-29 12:00:00', 'YYYY-MM-DD HH:mm:ss', 'UTC'],
    ['Trade Time [KST]', '2026/09/29 12:00:00', 'YYYY/MM/DD HH:mm:ss', 'KST'],
    ['Timestamp UTC+05:30', '2026-09-29 12:00:00.123', 'YYYY-MM-DD HH:mm:ss.SSS', '+05:30'],
    ['Time (UTC-04:00)', '2026-09-29 12:00:00', 'YYYY-MM-DD HH:mm:ss', '-04:00'],
    ['Date (UTC+8.0)', '2026-09-29 12:00:00', 'YYYY-MM-DD HH:mm:ss', '+08:00'],
    ['Time(UTC+8)', '2026-09-29 12:00:00', 'YYYY-MM-DD HH:mm:ss', '+08:00'],
    ['Time [GMT+9]', '2026/09/29 12:00:00', 'YYYY/MM/DD HH:mm:ss', '+09:00'],
    ['Trade Time (UTC + 5.5)', '2026-09-29 12:00:00', 'YYYY-MM-DD HH:mm:ss', '+05:30'],
    ['Time (UTC-3)', '2026-09-29 12:00:00', 'YYYY-MM-DD HH:mm:ss', '-03:00'],
    ['Time UTC+8', '2026-09-29 12:00:00', 'YYYY-MM-DD HH:mm:ss', '+08:00'],
    ['Date (GMT)', '2026-09-29 12:00:00', 'YYYY-MM-DD HH:mm:ss', 'UTC'],
    ['Timestamp', '2026-09-29T12:00:00Z', 'ISO', 'UTC'],
    ['Timestamp', '2026-09-29T12:00:00.12+09:00', 'ISO', '+09:00'],
    ['Timestamp (ms)', '1790640000000', 'epoch_ms', 'UTC'],
    ['Unix Timestamp (seconds)', '1790640000', 'epoch_s', 'UTC'],
    ['epoch_ms', '1790640000000', 'epoch_ms', 'UTC'],
  ])('infers %s from all valid rows', (header, value, format, zone) => {
    const result = suggest(header, repeated(value));
    expect(result.columns.timestamp).toBe(header);
    expect(result.timestampFormat).toBe(format); expect(result.timezone).toBe(zone);
  });
  it('does not guess timezone for local values or epoch units from numeric length', () => {
    expect(suggest('Time', repeated('2026-09-29 12:00:00'))).toMatchObject({ timestampFormat: 'YYYY-MM-DD HH:mm:ss' });
    expect(suggest('Time', repeated('2026-09-29 12:00:00')).timezone).toBeUndefined();
    expect(suggest('Timestamp', repeated('1790640000000')).timestampFormat).toBeUndefined();
    expect(suggest('Timestamp', repeated('1790640000')).timezone).toBeUndefined();
  });
  it.each([
    ['Timestamp', '2026-09-29T12:00:00Z', '2026-09-29T12:00:00+09:00'],
    ['Time (KST)', '2026-09-29T12:00:00Z', '2026-09-29T12:00:00Z'],
    ['Timestamp (ms)', '1790640000000', '1790640000'],
    ['Time (UTC)', '2026-09-29 12:00:00', '2026-09-31 12:00:00'],
    ['Time (UTC)', '2026-09-29 12:00:00', '2026-09-29 24:00:00'],
    ['Time (UTC)', '2026-09-29 12:00:00', '2026/09/29 12:00:00'],
    ['Timestamp', '2026-09-29T12:00:00Z', '2026-09-29T12:00:00.1234Z'],
    ['Timestamp', '2026-09-29T12:00:00Z', '2026-09-29T12:00:00+14:01'],
    ['Time', '2026-09-29 12:00:00', '2008-12-31 23:59:59'],
  ])('omits incompatible formats beyond the preview: %s %s / %s', (header, first, last) => {
    const result = suggest(header, repeated(first, last));
    expect(result.timestampFormat).toBeUndefined(); expect(result.timezone).toBeUndefined();
  });
  it('suggests every wall-clock format except the user-chosen ones, and the two lists never overlap', () => {
    const wall = MAPPED_SPOT_TIMESTAMP_FORMATS.filter(format => !format.startsWith('epoch_'));
    expect([...INFERRED_TIMESTAMP_FORMATS, ...USER_CHOSEN_TIMESTAMP_FORMATS].sort()).toEqual([...wall].sort());
    expect(INFERRED_TIMESTAMP_FORMATS.filter(format => USER_CHOSEN_TIMESTAMP_FORMATS.includes(format))).toEqual([]);
    expect(USER_CHOSEN_TIMESTAMP_FORMATS).toEqual(['D/M/YYYY HH:mm']);
  });
  it.each([
    ['ambiguous day and month', 'Date', ['3/4/2026 09:12', '5/6/2026 10:00']],
    ['a day past the twelfth on every row', 'Date', ['29/7/2026 09:12', '31/12/2026 23:59']],
    ['a UTC header', 'Time (UTC)', ['29/7/2026 09:12', '31/12/2026 23:59']],
  ])('never suggests the day-first format from %s', (_name, header, [first, last]) => {
    const result = suggest(header, repeated(first, last));
    expect(result.columns.timestamp).toBe(header);
    expect(result.timestampFormat).toBeUndefined();
  });
  it('normalizes equivalent explicit zero offsets but rejects conflicting header zones', () => {
    expect(suggest('Time', repeated('2026-09-29T12:00:00Z', '2026-09-29T12:00:00+00:00')).timezone).toBe('UTC');
    expect(suggest('Time (UTC+14:01)', repeated('2026-09-29 12:00:00'))).toEqual({ columns: {} });
    expect(suggest('Time (PST)', repeated('2026-09-29 12:00:00'))).toEqual({ columns: {} });
  });
  it.each(['Time (UTC+8.3)', 'Time (UTC+5.25)', 'Time (UTC+15)', 'Time (UTC+14.5)', 'Time (UTC+8.0.0)', 'Time (UTC8)'])(
    'does not read %s as a timezone',
    header => {
      expect(suggest(header, repeated('2026-09-29 12:00:00'))).toEqual({ columns: {} });
    },
  );
  it('keeps an hour-offset header consistent with ISO row offsets', () => {
    expect(suggest('Time (UTC+8)', repeated('2026-09-29T12:00:00+08:00')).timezone).toBe('+08:00');
    expect(suggest('Time (UTC+8)', repeated('2026-09-29T12:00:00+09:00'))).toEqual({ columns: { timestamp: 'Time (UTC+8)' } });
  });
});

describe('side, currencies, pairs and fees', () => {
  it.each([['BUY', 'SELL'], ['buy', 'sell'], ['Buy', 'Sell'], ['매수', '매도']])('suggests the explicit %s/%s family, including one-sided files', (buy, sell) => {
    expect(suggest('Side', repeated(buy, sell)).sideValues).toEqual({ buy, sell });
    expect(suggest('Side', [buy]).sideValues).toEqual({ buy, sell });
  });
  it.each([['BUY', 'buy'], ['BUY', 'BID'], ['buy', 'ask'], ['0', '1'], ['BUY', ''], ['BUY', 'SELL_SHORT']])('does not guess side semantics for %s/%s', (first, last) => {
    expect(suggest('Side', repeated(first, last)).sideValues).toBeUndefined();
  });
  it('suggests explicit header units and produces a complete config accepted by the actual parser', () => {
    const text = 'Time (KST),Side,Quantity (BTC),Price (USDT),Fee (USDT),Trade ID\n2026-09-29 12:00:00,BUY,1,20,0.1,90071992547409931234567890';
    const analysis = analyzeMappedSpotCsv(text);
    expect(analysis.suggestions.constants).toEqual({ base: 'BTC', quote: 'USDT', feeCurrency: 'USDT' });
    const config = { ...analysis.suggestions, delimiter: analysis.delimiter, exchangeId: 'binance', accountLabel: 'Synthetic', exchangeName: 'Binance' } as MappedSpotCsvConfig & { exchangeName: string };
    const result = parseMappedSpotCsv(text, config);
    expect(result[0]).toMatchObject({ type: 'BUY', coin: 'BTC', quoteCurrency: 'USDT', feeCurrency: 'USDT', amount: 1, pricePerUnit: 20, fee: 0.1 });
    expect(result[0].source?.tradeId).toBe('90071992547409931234567890');
    expect(analysis.evidence).toContainEqual({ field: 'constants.base', source: 'header', columns: ['Quantity (BTC)'] });
  });
  it('retains explicit currency columns instead of redundant same-unit constants', () => {
    const result = analyzeMappedSpotCsv('Quantity(BTC),Base,Price(USDT),Quote,Fee(USDT),Fee Currency\n1,btc,2,usdt,0,usdt').suggestions;
    expect(result.constants).toBeUndefined(); expect(result.columns.base).toBe('Base'); expect(result.columns.quote).toBe('Quote');
  });
  it.each(['USD', '', '-USDT', 'USDT/BTC'])('does not suggest a unit through conflicting currency %s', value => {
    const result = analyzeMappedSpotCsv(`Price(USDT),Quote,Note\n1,${value},x`).suggestions;
    expect(result.columns.price).toBeUndefined(); expect(result.constants).toBeUndefined();
  });
  it.each(['Quantity(-BTC)', 'Price(USDT/BTC)', 'Fee(USDT%)', 'Amount($)', 'Quantity(BTC),Amount(ETH)'])('does not guess a currency from unsupported or ambiguous headers %s', header => {
    const result = analyzeMappedSpotCsv(`${header},Note\n${header.includes(',') ? '1,1' : '1'},x`).suggestions;
    expect(result.constants).toBeUndefined();
  });
  it.each(['-1', '1e2', '1,000', 'Infinity', '0', '0.0000000000000000001', '1234567890123456'])('omits incompatible numeric columns: %s', value => {
    expect(suggest('Quantity(BTC)', repeated('1', `"${value}"`)).columns.amount).toBeUndefined();
  });
  it('infers embedded fee currency across every row and supports varying fee assets', () => {
    const result = suggest('Fee', repeated('0.01 USDT', '0 BTC'));
    expect(result.feeFormat).toBe('amount-currency'); expect(result.constants).toBeUndefined();
  });
  it('uses matching separate fee evidence and removes the redundant field', () => {
    const result = analyzeMappedSpotCsv('Fee,Fee Currency\n0.01 USDT,usdt\n0 BTC,BTC').suggestions;
    expect(result).toEqual({ columns: { fee: 'Fee' }, feeFormat: 'amount-currency' });
  });
  it.each(['-0.1 USDT', '0.1 -USDT', '0.1 USDT/BTC', '0.1', '0.1USDT', '0.1\tUSDT', '', '0.0000000000000000001 USDT'])('does not apply embedded fee interpretation across incompatible last row %j', last => {
    const result = suggest('Fee', repeated('0.1 USDT', `"${last}"`));
    expect(result.feeFormat).toBeUndefined(); expect(result.columns.fee).toBeUndefined();
  });
  it('refuses embedded fee inference with conflicting separate/header currency or ambiguous separate columns', () => {
    for (const text of ['Fee,Fee Currency\n0.1 USDT,BTC', 'Fee(BTC),Note\n0.1 USDT,x', 'Fee,Fee Currency,Fee Asset\n0.1 USDT,USDT,USDT']) {
      const result = analyzeMappedSpotCsv(text).suggestions;
      expect(result.feeFormat).toBeUndefined(); expect(result.columns.fee).toBeUndefined();
    }
  });
  it.each(['/', '-', '_', ':'] as const)('infers explicitly oriented pairs with %s separator and roundtrips without suffix guesses', separator => {
    const text = `Time,Side,Quote/Base,Quantity,Price,Fee\n2026-09-29T12:00:00Z,SELL,USDT${separator}1INCH,2,3,0.1 USDT`;
    const result = analyzeMappedSpotCsv(text);
    expect(result.suggestions.pair).toEqual({ mode: 'separated', column: 'Quote/Base', separator, order: 'quote-base' });
    const transactions = parseMappedSpotCsv(text, { ...result.suggestions, delimiter: result.delimiter, exchangeId: 'binance', accountLabel: 'Synthetic', exchangeName: 'Binance' } as MappedSpotCsvConfig & { exchangeName: string });
    expect(transactions[0]).toMatchObject({ coin: '1INCH', quoteCurrency: 'USDT', type: 'SELL', feeCurrency: 'USDT' });
  });
  it.each(['BTCUSDT', 'BTC/USDT/EXTRA', 'BTC/-USDT', 'BTC/USD T', 'BTC/BTC', 'BTC-USDT'])('does not infer pair boundaries from a conflicting sixth value %j', last => {
    expect(suggest('Base/Quote', repeated('BTC/USDT', last)).pair).toBeUndefined();
  });
  it('does not infer generic pair direction, suffix, or override separate currencies', () => {
    expect(suggest('Pair', ['BTC/USDT']).pair).toBeUndefined();
    expect(suggest('Symbol', ['BTCUSDT']).pair).toBeUndefined();
    expect(analyzeMappedSpotCsv('Base/Quote,Base\nBTC/USDT,ETH').suggestions.pair).toBeUndefined();
    expect(analyzeMappedSpotCsv('Base/Quote,Quote/Base\nBTC/USDT,USDT/BTC').suggestions.pair).toBeUndefined();
  });
});

describe('confirmed formats', () => {
  // A synthetic test-only format; the production registry ships empty.
  const format = syntheticFormat(), formats = [format];
  const withFormat = (text: string, exchangeId: SpotExchangeId = 'gate', confirmedFormats: readonly ConfirmedCsvFormat[] = formats) =>
    analyzeMappedSpotCsv(text, undefined, { exchangeId, confirmedFormats });
  const variant = (preset: ConfirmedCsvFormat['preset'], patch: Partial<ConfirmedCsvFormat> = {}) => syntheticFormat({ preset: { ...format.preset, ...preset }, ...patch });

  it('without options, without a match or with zero rows the result deep-equals the file-only analysis', () => {
    const text = syntheticCsv();
    expect(analyzeMappedSpotCsv(text, undefined, {})).toEqual(analyzeMappedSpotCsv(text));
    expect(analyzeMappedSpotCsv(text, undefined, { exchangeId: 'gate' })).toEqual(analyzeMappedSpotCsv(text));
    for (const [input, exchangeId] of [
      [text, 'okx'], [syntheticCsv({}, { headers: [...SYNTHETIC_HEADERS.slice(0, -1), '체결 번호'] }), 'gate'],
      [syntheticCsv({}, { delimiter: ';' }), 'gate'], [SYNTHETIC_HEADERS.join(','), 'gate'],
    ] as const) {
      const result = withFormat(input, exchangeId);
      expect(result).toEqual(analyzeMappedSpotCsv(input)); expect('confirmedFormat' in result).toBe(false);
    }
  });

  it('fills only file-silent fields from an exact match with confirmed-format evidence on real headers', () => {
    const text = syntheticCsv(), file = analyzeMappedSpotCsv(text), result = withFormat(text);
    expect(file.suggestions).toEqual({ columns: { amount: '체결수량', fee: '수수료' }, feeFormat: 'amount-currency' });
    expect(result.confirmedFormat).toEqual({ status: 'applied', id: 'synthetic-gate-trades@1', evidence: { kind: 'official-sample', title: '합성 시험 양식 (공식 자료 아님)' },
      confirmedAt: '2026-10-20', fields: ['columns.timestamp', 'columns.side', 'columns.price', 'columns.total', 'columns.tradeId', 'timestampFormat', 'timezone', 'sideValues', 'pair'] });
    expect(result.suggestions).toEqual({ ...file.suggestions, columns: { ...file.suggestions.columns, timestamp: '체결일시', side: '매매구분', price: '체결가격', total: '거래금액', tradeId: '체결번호' },
      timestampFormat: 'YYYY-MM-DD HH:mm:ss', timezone: 'KST', sideValues: { buy: 'bid', sell: 'ask' }, pair: { mode: 'separated', column: '마켓', separator: '-', order: 'quote-base' } });
    expect(result.evidence.slice(0, file.evidence.length)).toEqual(file.evidence);
    const added = result.evidence.slice(file.evidence.length);
    expect(added.map(entry => entry.field)).toEqual(result.confirmedFormat!.fields);
    for (const entry of added) {
      expect(entry).toMatchObject({ source: 'confirmed-format', formatId: 'synthetic-gate-trades@1' });
      expect(entry.columns.length).toBe(1); expect(result.headers).toContain(entry.columns[0]);
    }
    expect(result.evidence.find(entry => entry.field === 'pair')?.columns).toEqual(['마켓']);
    expect(file.evidence.every(entry => !('formatId' in entry))).toBe(true);
    // The preset never touches the shared frozen registry objects.
    result.suggestions.pair!.column = 'changed'; expect(format.preset.pair!.column).toBe('마켓');
  });

  it('keeps header and rows evidence when the file states the same value', () => {
    const headers = SYNTHETIC_HEADERS.map(header => header === '체결일시' ? '체결시간 (KST)' : header);
    const stated = variant({ columns: { ...format.preset.columns, timestamp: '체결시간 (KST)' } }, { headers });
    const text = syntheticCsv({}, { headers }), result = withFormat(text, 'gate', [stated]);
    expect(result.confirmedFormat).toMatchObject({ status: 'applied' });
    expect(result.confirmedFormat!.fields).not.toEqual(expect.arrayContaining(['timezone']));
    expect(result.confirmedFormat!.fields).not.toEqual(expect.arrayContaining(['timestampFormat']));
    expect(result.evidence).toContainEqual({ field: 'timezone', source: 'header', columns: ['체결시간 (KST)'] });
    expect(result.evidence).toContainEqual({ field: 'timestampFormat', source: 'rows', columns: ['체결시간 (KST)'] });
    expect(result.evidence.filter(entry => entry.field === 'timezone')).toHaveLength(1);
  });

  it('reports zero filled fields when the file already states everything the format holds', () => {
    const narrow = variant({}, { preset: { columns: { amount: '체결수량', fee: '수수료' }, feeFormat: 'amount-currency' },
      basis: { 'columns.amount': format.basis['columns.amount'], 'columns.fee': format.basis['columns.fee'], feeFormat: format.basis.feeFormat } });
    const text = syntheticCsv(), result = withFormat(text, 'gate', [narrow]);
    expect(result.confirmedFormat).toMatchObject({ status: 'applied', fields: [] });
    expect(result.suggestions).toEqual(analyzeMappedSpotCsv(text).suggestions);
  });

  it('presets never write constants, accountLabel, exchangeId or delimiter', () => {
    const smuggled = variant({ constants: { base: 'ETH', quote: 'USD' }, accountLabel: 'x', exchangeId: 'okx', delimiter: ';' } as ConfirmedCsvFormat['preset']);
    const result = withFormat(syntheticCsv(), 'gate', [smuggled]);
    expect(result.confirmedFormat?.status).toBe('applied');
    expect(result.suggestions).not.toHaveProperty('constants'); expect(result.suggestions).not.toHaveProperty('accountLabel');
    expect(result.suggestions).not.toHaveProperty('exchangeId'); expect(result.suggestions).not.toHaveProperty('delimiter');
    expect(result.delimiter).toBe(',');
  });

  it('leaves timezone, side meaning, pair order and gross amount blank without a written official statement', () => {
    const sampled = Object.fromEntries(Object.entries(format.basis).map(([field, basis]) => [field, { ...basis!, kind: 'sample-observation' as const }]));
    const result = withFormat(syntheticCsv(), 'gate', [syntheticFormat({ basis: sampled })]);
    expect(result.confirmedFormat).toMatchObject({ status: 'applied', fields: ['columns.timestamp', 'columns.side', 'columns.price', 'columns.tradeId', 'timestampFormat'] });
    for (const key of ['timezone', 'sideValues', 'pair'] as const) expect(result.suggestions[key]).toBeUndefined();
    expect(result.suggestions.columns.total).toBeUndefined();
  });

  const headersWith = (renames: Record<string, string>) => SYNTHETIC_HEADERS.map(header => renames[header] ?? header);
  // An ISO preset whose timezone has only a sample basis, so no timezone is known while rows are checked.
  const isoCsv = (offsets: string[]) => syntheticCsv(Object.fromEntries(offsets.map((offset, i) => [i, { 체결일시: `2026-11-01T0${i}:00:00${offset}` }])));
  const dstOffsets = [...Array<string>(4).fill('-04:00'), ...Array<string>(3).fill('-05:00')];
  const sampledZone = variant({ timestampFormat: 'ISO' }, { basis: { ...format.basis, timezone: { kind: 'sample-observation', note: '합성 시험 표본' } } });
  it('applies an ISO format without a known timezone only when the server could read every row with one timezone', () => {
    const same = isoCsv(Array<string>(7).fill('-04:00')), mixed = isoCsv(dstOffsets), applied = withFormat(same, 'gate', [sampledZone]);
    expect(applied.confirmedFormat).toMatchObject({ status: 'applied' });
    expect(applied.confirmedFormat!.fields).toContain('timestampFormat');
    expect(applied.suggestions.timezone).toBeUndefined();
    const parse = (text: string, timezone: string) => parseMappedSpotCsv(text, { ...applied.suggestions, timezone, delimiter: ',', exchangeId: 'gate',
      accountLabel: 'synthetic-main', exchangeName: 'Gate' } as MappedSpotCsvConfig & { exchangeName: string });
    expect(parse(same, '-04:00')).toHaveLength(7);
    for (const timezone of ['-04:00', '-05:00']) expect(() => parse(mixed, timezone)).toThrow('지정한 시간대가 달라요');
  });
  it('checks every row against a day-first preset and refuses a month-first seventh row', () => {
    const dayFirst = variant({ timestampFormat: 'D/M/YYYY HH:mm' });
    const days = (last: string) => syntheticCsv({ ...Object.fromEntries(Array.from({ length: 6 }, (_, i) => [i, { 체결일시: `${13 + i}/9/2026 12:0${i}` }])), 6: { 체결일시: last } });
    const applied = withFormat(days('3/9/2026 12:06'), 'gate', [dayFirst]);
    expect(applied.confirmedFormat).toMatchObject({ status: 'applied' });
    expect(applied.suggestions.timestampFormat).toBe('D/M/YYYY HH:mm');
    expect(withFormat(days('9/13/2026 12:06'), 'gate', [dayFirst]).confirmedFormat).toMatchObject({ status: 'mismatch', fields: ['timestampFormat'], firstRow: 8 });
  });
  it.each<[string, () => { text: string; format: ConfirmedCsvFormat }, string[], number]>([
    ['a seventh-row side TRANSFER', () => ({ text: syntheticCsv({ 6: { 매매구분: 'TRANSFER' } }), format }), ['sideValues'], 8],
    ['a seventh-row timestamp in another shape', () => ({ text: syntheticCsv({ 6: { 체결일시: '2026/09/01 12:06:00' } }), format }), ['timestampFormat'], 8],
    ['ISO +00:00 rows against a KST preset', () => ({
      text: syntheticCsv(Object.fromEntries(Array.from({ length: 7 }, (_, i) => [i, { 체결일시: `2026-09-01T12:0${i}:00+00:00` }]))),
      format: variant({ timestampFormat: 'ISO' }),
    }), ['timezone'], 2],
    ['ISO rows on two offsets with a timezone read only off a sample', () => ({ text: isoCsv(dstOffsets), format: sampledZone }), ['timestampFormat'], 6],
    ['a timestamp header annotated (UTC) the analyzer skipped as a duplicate alias', () => {
      const headers = headersWith({ 체결일시: 'Time (UTC)', 체결번호: 'Date' });
      return { text: syntheticCsv({}, { headers }), format: variant({ columns: { ...format.preset.columns, timestamp: 'Time (UTC)', tradeId: 'Date' } }, { headers }) };
    }, ['timezone'], 1],
    ['a Price (KRW) header against a USD quote preset', () => {
      const headers = headersWith({ 체결가격: 'Price (KRW)' });
      return { text: syntheticCsv(Object.fromEntries(Array.from({ length: 7 }, (_, i) => [i, { 마켓: 'BTCUSD' }])), { headers }),
        format: variant({ columns: { ...format.preset.columns, price: 'Price (KRW)' }, pair: { mode: 'joined', column: '마켓', quote: 'USD', order: 'base-quote' } }, { headers }) };
    }, ['columns.price', 'pair'], 1],
    ['a seventh-row pair without the separator', () => ({ text: syntheticCsv({ 6: { 마켓: 'KRWBTC' } }), format }), ['pair'], 8],
    ['a joined pair whose remainder is empty', () => ({
      text: syntheticCsv({ ...Object.fromEntries(Array.from({ length: 6 }, (_, i) => [i, { 마켓: 'KRWBTC' }])), 6: { 마켓: 'KRW' } }),
      format: variant({ pair: { mode: 'joined', column: '마켓', quote: 'KRW', order: 'quote-base' } }),
    }), ['pair'], 8],
    ['a bare fee number against an amount-currency preset', () => ({ text: syntheticCsv({ 6: { 수수료: '5000' } }), format }), ['columns.fee', 'feeFormat'], 8],
    ['base equal to quote on one row', () => ({ text: syntheticCsv({ 4: { 마켓: 'BTC-BTC' } }), format }), ['pair'], 6],
    ['a placeholder trade id', () => ({ text: syntheticCsv({ 6: { 체결번호: '-' } }), format }), ['columns.tradeId'], 8],
    ['an untrimmed trade id', () => ({ text: syntheticCsv({ 5: { 체결번호: ' 123' } }), format }), ['columns.tradeId'], 7],
    ['a gross amount that is not amount times price', () => ({ text: syntheticCsv({ 6: { 거래금액: '9000000' } }), format }), ['columns.total'], 8],
    ['a preset column the file already maps to another field', () => {
      const { amount: _amount, ...columns } = format.preset.columns!;
      return { text: syntheticCsv(), format: variant({ columns: { ...columns, total: '체결수량' } }) };
    }, ['columns.total'], 1],
  ])('applies none of the format for %s', (_name, build, fields, firstRow) => {
    const { text, format: entry } = build(), file = analyzeMappedSpotCsv(text), result = withFormat(text, 'gate', [entry]);
    expect(result.confirmedFormat).toEqual({ status: 'mismatch', id: confirmedFormatKey(entry), evidence: { kind: entry.evidence.kind, title: entry.evidence.title },
      confirmedAt: entry.confirmedAt, fields, firstRow });
    expect(result.suggestions).toEqual(file.suggestions); expect(result.evidence).toEqual(file.evidence);
  });

  it('refuses a format the file evidence ruled out even where its own rows would pass', () => {
    // The file states KRW in the price header and USD in a Quote column the format leaves unmapped.
    const headers = headersWith({ 체결가격: 'Price (KRW)', 체결번호: 'Quote' });
    const text = syntheticCsv(Object.fromEntries(Array.from({ length: 7 }, (_, i) => [i, { 마켓: 'BTCKRW', 체결번호: 'USD' }])), { headers });
    const { tradeId: _tradeId, ...columns } = format.preset.columns!;
    const { 'columns.tradeId': _basis, ...basis } = format.basis;
    const entry = variant({ columns: { ...columns, price: 'Price (KRW)' }, pair: { mode: 'joined', column: '마켓', quote: 'KRW', order: 'base-quote' } }, { headers, basis });
    expect(analyzeMappedSpotCsv(text).suggestions.columns).not.toHaveProperty('price');
    expect(withFormat(text, 'gate', [entry]).confirmedFormat).toMatchObject({ status: 'mismatch', fields: ['columns.price'], firstRow: 1 });
  });
});

// Synthetic shapes and test-only registry entries, not verified exchange exports.
const table = (lines: string[][]) => lines.map(line => line.join(',')).join('\n');
describe('amount units and currencies named by their columns', () => {
  const units = (pairs: string[], amounts: string[], header = 'Pair') => table([['Time', header, 'Side', 'Amount', 'Price', 'Fee'],
    ...pairs.map((pair, i) => [`2026-09-01 00:00:0${i}`, pair, i % 2 ? 'Sell' : 'Buy', amounts[i], '100', '0.1'])]);
  it('reads amount units on every row but never takes the pair order from a file-only amount column', () => {
    const result = analyzeMappedSpotCsv(units(['BTC/USDT', 'ETH/BTC', 'BTC/USDT'], ['0.1 BTC', '0.5 ETH', '0.2 btc']));
    expect(result.suggestions).toMatchObject({ columns: { amount: 'Amount' }, amountFormat: 'amount-currency' });
    expect(result.suggestions.pair).toBeUndefined();
    expect(result.evidence).toEqual(expect.arrayContaining([{ field: 'amountFormat', source: 'rows', columns: ['Amount'] }]));
  });
  it('does not turn the pair around when an Amount column holds the quote value, and the server refuses that mapping', () => {
    const text = table([['Date(UTC)', 'Pair', 'Side', 'Price', 'Executed', 'Amount', 'Fee'],
      ['2026-09-01 10:00:00', 'BTC/USDT', 'BUY', '60000', '0.01 BTC', '600 USDT', '0.00001 BTC'], ['2026-09-01 11:00:00', 'BTC/USDT', 'SELL', '61000', '0.005 BTC', '305 USDT', '0.305 USDT']]);
    const result = analyzeMappedSpotCsv(text);
    expect(result.suggestions.pair).toBeUndefined();
    const config = { ...result.suggestions, exchangeId: 'example-exchange', accountLabel: 'main', delimiter: result.delimiter,
      pair: { mode: 'separated' as const, column: 'Pair', separator: '/' as const, order: 'base-quote' as const } } as MappedSpotCsvConfig;
    expect(() => parseMappedSpotCsv(text, { ...config, exchangeName: 'Example' })).toThrow(/수량에 적힌 통화가 거래 자산과 달라요/);
  });
  it('takes the pair order from the units of an amount column a confirmed format named, in either order', () => {
    const headers = ['Time', 'Market', 'Side', 'Filled', 'Price', 'Fee'];
    const format = syntheticFormat({ id: 'synthetic-gate-units', headers, preset: { columns: { amount: 'Filled' }, amountFormat: 'amount-currency' },
      basis: { 'columns.amount': { kind: 'sample-observation', note: '합성' }, amountFormat: { kind: 'sample-observation', note: '합성' } } });
    const file = (markets: string[]) => table([headers, ...markets.map((market, i) => [`2026-09-01 00:00:0${i}`, market, 'BUY', i ? '1 ETH' : '0.1 BTC', '100', '0.1'])]);
    const analyze = (text: string) => analyzeMappedSpotCsv(text, undefined, { exchangeId: 'gate', confirmedFormats: [format], knownFormats: [] });
    expect(analyze(file(['BTC/USDT', 'ETH/USDT'])).suggestions.pair).toEqual({ column: 'Market', mode: 'separated', separator: '/', order: 'base-quote' });
    expect(analyze(file(['KRW-BTC', 'KRW-ETH'])).suggestions.pair).toEqual({ column: 'Market', mode: 'separated', separator: '-', order: 'quote-base' });
    expect(analyze(file(['KRW-BTC', 'ETH-KRW'])).suggestions.pair).toBeUndefined();
    expect(analyze(file(['KRW-BTC', 'KRW-ETH'])).evidence).toEqual(expect.arrayContaining([{ field: 'pair', source: 'rows', columns: ['Market', 'Filled'] }]));
  });
  it('drops the amount format together with an amount column a unit conflict removed', () => {
    const result = analyzeMappedSpotCsv(table([['Time', 'Side', 'Amount (BTC)', 'Base Asset', 'Quote', 'Price', 'Fee'],
      ['2026-09-01 00:00:00', 'BUY', '0.5 BTC', 'BTC', 'USDT', '100', '0'], ['2026-09-01 00:00:01', 'BUY', '0.5 BTC', 'ETH', 'USDT', '100', '0']]));
    expect(result.suggestions.columns.amount).toBeUndefined(); expect(result.suggestions.amountFormat).toBeUndefined();
    expect(result.evidence.some(entry => entry.field === 'amountFormat')).toBe(false);
  });
  it.each([
    ['units on different sides', units(['BTC/USDT', 'USDT/BTC'], ['0.1 BTC', '0.1 BTC'])],
    ['a unit matching neither side', units(['BTC/USDT', 'BTC/USDT'], ['0.1 BTC', '0.1 ETH'])],
    ['a generic header that is not a pair name', units(['BTC/USDT', 'BTC/USDT'], ['0.1 BTC', '0.2 BTC'], 'Info')],
    ['two separators that both split', units(['BTC-USDT/X', 'BTC-USDT/X'], ['0.1 BTC', '0.2 BTC'])],
  ])('leaves the pair blank for %s', (_name, text) => {
    expect(analyzeMappedSpotCsv(text).suggestions.pair).toBeUndefined();
  });
  it('leaves a bare-number or mixed amount column as it was', () => {
    expect(analyzeMappedSpotCsv(units(['BTC/USDT', 'BTC/USDT'], ['0.1', '0.2'])).suggestions).toMatchObject({ columns: { amount: 'Amount' } });
    expect(analyzeMappedSpotCsv(units(['BTC/USDT', 'BTC/USDT'], ['0.1', '0.2'])).suggestions.amountFormat).toBeUndefined();
    const mixed = analyzeMappedSpotCsv(units(['BTC/USDT', 'BTC/USDT'], ['0.1 BTC', '0.2'])).suggestions;
    expect(mixed.columns.amount).toBeUndefined(); expect(mixed.amountFormat).toBeUndefined();
  });
  it('names base, quote and fee currency columns from "<column> currency" headers on every row', () => {
    const text = table([['Datetime', 'Side', 'Amount', 'Amount currency', 'Price', 'Price currency', 'Commission', 'Commission currency'],
      ['2026-09-01T00:00:00Z', 'Buy', '0.1', 'BTC', '100', 'USD', '0.1', 'USD'], ['2026-09-01T00:00:01Z', 'Sell', '1', 'ETH', '50', 'EUR', '0', 'ETH']]);
    const result = analyzeMappedSpotCsv(text);
    expect(result.suggestions.columns).toMatchObject({ base: 'Amount currency', quote: 'Price currency', feeCurrency: 'Commission currency' });
    expect(result.evidence).toEqual(expect.arrayContaining([{ field: 'columns.base', source: 'header', columns: ['Amount currency', 'Amount'] },
      { field: 'columns.quote', source: 'header', columns: ['Price currency', 'Price'] }, { field: 'columns.feeCurrency', source: 'header', columns: ['Commission currency', 'Commission'] }]));
  });
  it('refuses disagreeing quote columns, a base equal to the quote, and non-currency values', () => {
    const head = ['Datetime', 'Side', 'Amount', 'Amount currency', 'Price', 'Price currency', 'Gross', 'Gross currency', 'Fee'];
    const disagree = analyzeMappedSpotCsv(table([head, ['2026-09-01T00:00:00Z', 'Buy', '0.1', 'BTC', '100', 'USD', '10', 'EUR', '0']]));
    expect(disagree.suggestions.columns.quote).toBeUndefined(); expect(disagree.suggestions.columns.base).toBe('Amount currency');
    const same = analyzeMappedSpotCsv(table([head.slice(0, 6), ['2026-09-01T00:00:00Z', 'Buy', '0.1', 'BTC', '100', 'BTC']]));
    expect(same.suggestions.columns.base).toBeUndefined(); expect(same.suggestions.columns.quote).toBeUndefined();
    const bad = analyzeMappedSpotCsv(table([head.slice(0, 4), ['2026-09-01T00:00:00Z', 'Buy', '0.1', 'B T C']]));
    expect(bad.suggestions.columns.base).toBeUndefined();
  });
});

describe('known formats', () => {
  const HEADERS = ['When', 'Direction', 'Qty filled', 'Unit price', 'Charge', 'Order no', 'Market'];
  const known = (patch: Partial<KnownCsvFormat> = {}): KnownCsvFormat => ({
    id: 'synthetic-gate-known', version: 1, exchangeId: 'gate', delimiter: ',', headers: HEADERS,
    columns: { timestamp: 'When', side: 'Direction', amount: 'Qty filled', price: 'Unit price', fee: 'Charge', orderId: 'Order no' },
    basis: { 'columns.timestamp': '합성', 'columns.side': '합성', 'columns.amount': '합성', 'columns.price': '합성', 'columns.fee': '합성', 'columns.orderId': '합성' },
    sources: [{ kind: 'exchange-template', reference: 'EVID-20261101-01', seen: '2026-11-01' }], checkedAt: '2026-11-01', ...patch,
  });
  const rows = (change: Record<number, Record<string, string>> = {}) => table([HEADERS, ...Array.from({ length: 7 }, (_, i) => {
    const row: Record<string, string> = { When: `2026-09-01 12:0${i}:00`, Direction: i % 2 ? 'SELL' : 'BUY', 'Qty filled': '0.1', 'Unit price': '100', Charge: '0.01', 'Order no': `O-${i}`, Market: 'BTC/USDT', ...change[i] };
    return HEADERS.map(header => row[header]);
  })]);
  const analyze = (text = rows(), formats: readonly KnownCsvFormat[] = [known()], exchangeId: SpotExchangeId | undefined = 'gate', confirmedFormats: readonly ConfirmedCsvFormat[] = []) =>
    analyzeMappedSpotCsv(text, undefined, { exchangeId, knownFormats: formats, confirmedFormats });

  it('fills file-silent columns only, and the rows still decide shapes and side values', () => {
    const result = analyze();
    expect(result.knownFormat).toEqual({ status: 'applied', id: 'synthetic-gate-known@1', sourceCount: 1, checkedAt: '2026-11-01', basis: 'exchange-template',
      fields: ['columns.timestamp', 'columns.side', 'columns.amount', 'columns.price', 'columns.fee', 'columns.orderId'] });
    expect(result.suggestions).toMatchObject({ timestampFormat: 'YYYY-MM-DD HH:mm:ss', sideValues: { buy: 'BUY', sell: 'SELL' }, feeFormat: 'number' });
    expect(result.suggestions.timezone).toBeUndefined(); expect(result.suggestions.pair).toBeUndefined(); expect(result.suggestions.columns.total).toBeUndefined();
    expect(result.evidence.filter(entry => entry.source === 'known-format').map(entry => entry.field)).toEqual(result.knownFormat!.fields);
    expect(result.evidence).toEqual(expect.arrayContaining([{ field: 'sideValues', source: 'rows', columns: ['Direction'] }, { field: 'timestampFormat', source: 'rows', columns: ['When'] }]));
  });
  it('ignores timezone, pair, total, currencies and shapes smuggled in by a cast, and columns without a note', () => {
    const smuggled = known({ columns: { timestamp: 'When', side: 'Direction', amount: 'Qty filled', price: 'Unit price', fee: 'Charge', total: 'Order no', base: 'Market' } as KnownCsvFormat['columns'],
      basis: { ...known().basis, 'columns.total': '합성', 'columns.base': '합성', 'columns.price': ' ' } as KnownCsvFormat['basis'] });
    Object.assign(smuggled, { timezone: 'UTC', pair: { mode: 'separated', column: 'Market', separator: '/', order: 'base-quote' }, preset: { timezone: 'UTC' } });
    const result = analyze(rows(), [smuggled]);
    expect(result.knownFormat?.fields).toEqual(['columns.timestamp', 'columns.side', 'columns.amount', 'columns.fee']);
    expect(result.suggestions.columns.total).toBeUndefined(); expect(result.suggestions.columns.base).toBeUndefined(); expect(result.suggestions.columns.price).toBeUndefined();
    expect(result.suggestions.timezone).toBeUndefined(); expect(result.suggestions.pair).toBeUndefined();
  });
  it('lets a confirmed format with the same key decide alone, its mismatch included', () => {
    const confirmed = syntheticFormat({ headers: HEADERS, preset: { columns: { timestamp: 'When', side: 'Direction' }, sideValues: { buy: 'bid', sell: 'ask' } },
      basis: { 'columns.timestamp': { kind: 'sample-observation', note: '합성' }, 'columns.side': { kind: 'sample-observation', note: '합성' }, sideValues: { kind: 'spec-statement', note: '합성' } } });
    const result = analyze(rows(), [known()], 'gate', [confirmed]);
    expect(result.confirmedFormat?.status).toBe('mismatch'); expect(result.knownFormat).toBeUndefined();
    expect(result.suggestions.columns.amount).toBeUndefined();
  });
  it('reports the first differing row and keeps the file-only result on a mismatch', () => {
    const result = analyze(rows({ 3: { 'Qty filled': '0.1 BTC' } }));
    expect(result.knownFormat).toMatchObject({ status: 'mismatch', fields: ['columns.amount'], firstRow: 5 });
    expect(result.suggestions.columns.timestamp).toBeUndefined();
    expect(result.evidence.some(entry => entry.source === 'known-format')).toBe(false);
  });
  it('changes nothing without an exchange, under another exchange, or for another header row', () => {
    const plain = analyzeMappedSpotCsv(rows());
    expect(analyzeMappedSpotCsv(rows(), undefined, { knownFormats: [known()], confirmedFormats: [] })).toEqual(plain);
    expect(analyze(rows(), [known()], 'okx')).toEqual(plain);
    expect(analyze(rows(), [known({ headers: [...HEADERS].reverse() })])).toEqual(plain);
  });
});
