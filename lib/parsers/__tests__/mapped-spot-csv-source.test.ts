import Papa from 'papaparse';
import { describe, expect, it } from 'vitest';
import { ALL_SPOT_EXCHANGES, getSpotExchange } from '@/lib/exchanges/spot-catalog';
import { parseMappedSpotCsv } from '../mapped-spot-csv';
import { inspectMappedSpotCsv, type MappedSpotCsvConfig } from '../mapped-spot-csv.types';

// Synthetic mapped executions: these do not claim a provider-native CSV format.
const headers = ['Time', 'Side', 'Base', 'Quote', 'Amount', 'Price', 'Fee', 'Fee currency'];
const execution = ['2026-09-01 12:00:00', 'BUY', 'BTC', 'KRW', '1', '100', '0', 'KRW'];
const config: MappedSpotCsvConfig = {
  exchangeId: 'gate', accountLabel: 'main',
  columns: { timestamp: 'Time', side: 'Side', base: 'Base', quote: 'Quote', amount: 'Amount', price: 'Price', fee: 'Fee', feeCurrency: 'Fee currency' },
  timestampFormat: 'YYYY-MM-DD HH:mm:ss', timezone: 'KST',
  sideValues: { buy: 'BUY', sell: 'SELL' }, delimiter: ',',
};
function csv(sourceHeaders: string[], values: string[][], delimiter = ',') {
  return Papa.unparse([[...headers, ...sourceHeaders], ...values.map((source) => [...execution, ...source])], { delimiter });
}
function parse(text: string, mapping = config, sourceFilename?: string) {
  return parseMappedSpotCsv(text, { ...mapping, exchangeName: getSpotExchange(mapping.exchangeId)?.exportName ?? 'Unknown' }, { sourceFilename });
}

describe('explicit exchange source columns across the entire mapped CSV', () => {
  it.each(ALL_SPOT_EXCHANGES)('accepts only catalog identities for $id, including known aliases', (exchange) => {
    const identities = [...new Set([exchange.id, exchange.name, exchange.exportName, ...exchange.aliases])];
    const rows = parse(csv(['Exchange'], identities.map((value) => [`  ${value.toUpperCase()}  `])), { ...config, exchangeId: exchange.id });
    expect(rows).toHaveLength(identities.length);
    expect(rows.every((row) => row.exchange === exchange.exportName)).toBe(true);
  });

  it.each([
    'exchange', 'Exchange Name', 'EXCHANGE ID', 'exchange_name', 'exchange-id', 'exchangeId',
    'source exchange', 'source_exchange', 'sourceExchange', 'source',
    '거래소', '거래소명',
  ])('checks an explicit %s column even when it is not mapped', (header) => {
    expect(parse(csv([header], [['gate-io']]))).toHaveLength(1);
    expect(() => parse(csv([header], [['Binance']]))).toThrow(/거래소 출처 열/);
  });

  it.each(['', ' ', '\t', 'unknown', 'coinw', 'Gate Futures', 'gate.io.example', 'https://www.gate.io', 'gate|binance', 'ga te', 'Ｇａｔｅ'])('refuses blank, unknown or different source %j', (value) => {
    expect(() => parse(csv(['Exchange'], [[value]]))).toThrow(/거래소 출처 열/);
  });

  it('checks all explicit columns instead of accepting the first matching one', () => {
    expect(parse(csv(['Exchange', 'source_exchange'], [['Gate', 'gate-io']]))).toHaveLength(1);
    for (const values of [['Gate', ''], ['Gate', 'Binance'], ['Binance', 'Gate']]) {
      expect(() => parse(csv(['Exchange', 'source_exchange'], [values]))).toThrow(/거래소 출처 열/);
    }
  });

  it('rejects a changed source after the five-row client inspection sample', () => {
    const text = csv(['Exchange'], [...Array.from({ length: 5 }, () => ['Gate']), ['Binance']]);
    expect(inspectMappedSpotCsv(text)).toMatchObject({ rows: expect.any(Array), hasMore: true });
    expect(inspectMappedSpotCsv(text).rows).toHaveLength(5);
    expect(() => parse(text)).toThrow(/7번째 행: 거래소 출처 열/);
  });

  it('rejects a changed source beyond a 64 KiB detection prefix without returning a partial ledger', () => {
    const text = csv(['Exchange'], [...Array.from({ length: 1_500 }, () => ['Gate']), ['Binance']]);
    expect(new TextEncoder().encode(text).byteLength).toBeGreaterThan(64 * 1024);
    expect(() => parse(text)).toThrow(/1502번째 행: 거래소 출처 열/);
  });

  it('accepts consistent aliases on different rows without changing provenance', () => {
    const text = csv(['Exchange'], [['gate'], ['Gate'], ['gate-io']]);
    const rows = parse(text);
    expect(rows.map((row) => row.source?.row)).toEqual([0, 1, 2]);
    expect(new Set(rows.map((row) => row.source?.accountId)).size).toBe(1);
    expect(new Set(rows.map((row) => row.source?.documentId)).size).toBe(1);
  });

  it.each(['Source asset', 'source_asset', 'sourceAsset', 'Source currency', 'Source token', 'Exchange rate', 'exchangeRate', 'Exchange account', 'Account', 'Token', 'Currency'])('does not reinterpret the unrelated %s field as exchange identity', (header) => {
    expect(parse(csv([header], [['unrelated-value']]))).toHaveLength(1);
  });

  it.each(['source id', 'source_id', 'sourceId'])('preserves a raw API execution %s without treating it as an exchange', (header) => {
    const text = csv(['Exchange', header], [['Gate', 'gate:account:trade-123']]);
    const [row] = parse(text, { ...config, columns: { ...config.columns, tradeId: header } });
    expect(row.source?.tradeId).toBe('gate:account:trade-123');
  });

  it.each([';', '\t'] as const)('checks actual fields with the selected %j delimiter', (delimiter) => {
    expect(parse(csv(['Exchange'], [['Gate']], delimiter), { ...config, delimiter })).toHaveLength(1);
    expect(() => parse(csv(['Exchange'], [['Binance']], delimiter), { ...config, delimiter })).toThrow(/거래소 출처 열/);
  });

  it('binds explicit source to the catalog id, never the separately supplied display label', () => {
    const text = csv(['Exchange'], [['Binance']]);
    expect(() => parseMappedSpotCsv(text, { ...config, exchangeName: 'Binance' })).toThrow(/거래소 출처 열/);
    expect(() => parse(csv(['Exchange'], [['unknown-exchange']]), { ...config, exchangeId: 'unknown-exchange' })).toThrow(/거래소 출처 열/);
  });

  it('keeps files without any explicit source column available for user-confirmed mapping', () => {
    expect(parse(csv([], [[]]))).toHaveLength(1);
  });
});


describe('server supplied filenames and native header identities in mapped CSV', () => {
  it.each(ALL_SPOT_EXCHANGES)('binds the exact $id filename hint to the selected catalog source', (exchange) => {
    const text = csv([], [[]]);
    expect(parse(text, { ...config, exchangeId: exchange.id }, `${exchange.name}-trades.csv`)).toHaveLength(1);
    const differentId = exchange.id === 'gate' ? 'binance' : 'gate';
    expect(() => parse(text, { ...config, exchangeId: differentId }, `${exchange.name}-trades.csv`)).toThrow(/파일 이름·원본 열/);
  });

  it.each(['Gate-and-Binance.csv', 'Binance.US.csv', 'Binance-TR.csv'])('rejects conflicting or region-specific filename %s', (filename) => {
    expect(() => parse(csv([], [[]]), { ...config, exchangeId: 'binance' }, filename)).toThrow(/파일 이름·원본 열/);
  });

  it('checks known native headers independently of filename and the chosen economic mapping', () => {
    const text = 'Date,Trading pair,Base Asset,Quote Asset,Direction,Price,Amount,Total,Fee,Fee Coin\n2026-09-01 12:00:00,BTC/KRW,BTC,KRW,BUY,100,1,100,0,KRW';
    const nativeMapping = { ...config, columns: { timestamp: 'Date', side: 'Direction', base: 'Base Asset', quote: 'Quote Asset', amount: 'Amount', price: 'Price', total: 'Total', fee: 'Fee', feeCurrency: 'Fee Coin' } };
    expect(() => parse(text, nativeMapping)).toThrow(/파일 이름·원본 열/);
    expect(() => parse(text, { ...nativeMapping, exchangeId: 'bitget' }, 'Gate.csv')).toThrow(/파일 이름·원본 열/);
    expect(parse(text, { ...nativeMapping, exchangeId: 'bitget' }, 'Bitget.csv')).toHaveLength(1);
    expect(parse(text, { ...nativeMapping, exchangeId: 'bitget' }, 'neutral.csv')).toHaveLength(1);
  });

  it('checks the filename even when the file exceeds the detection sample size', () => {
    const text = csv([], Array.from({ length: 1_500 }, () => []));
    expect(new TextEncoder().encode(text).byteLength).toBeGreaterThan(65_536);
    expect(() => parse(text, config, 'Binance.csv')).toThrow(/파일 이름·원본 열/);
  });

  it('still checks source declarations when the filename matches the selection', () => {
    expect(() => parse(csv(['Exchange'], [['Binance']]), config, 'Gate.csv')).toThrow(/거래소 출처 열/);
    expect(parse(csv(['Exchange'], [['gate-io']]), config, 'Gate.csv')).toHaveLength(1);
  });

  it('keeps a filename out of the user supplied mapping schema', () => {
    expect(() => parseMappedSpotCsv(csv([], [[]]), { ...config, exchangeName: 'Gate', sourceFilename: 'Gate.csv' } as never, { sourceFilename: 'Binance.csv' })).toThrow(/매핑 설정/);
  });
});
