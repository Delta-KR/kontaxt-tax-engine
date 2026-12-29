import { createHash } from 'node:crypto';
import Papa from 'papaparse';
import { describe, expect, it } from 'vitest';
import { dedupeParsedTransactions } from '@/lib/engine/dedupe';
import { parseMappedSpotCsv } from '../mapped-spot-csv';
import { mappedSpotCsvConfigSchema, type MappedSpotCsvConfig } from '../mapped-spot-csv.types';

// User-declared mapping fixtures, not an exchange-specific native export contract.
const fields = ['Time', 'Side', 'Pair', 'Amount', 'Price', 'Total', 'Fee', 'ID'];
const values = ['2026-09-16 01:02:03', 'BUY', 'BTC/USDT', '0.1', '100', '10', '0.01 USDT', '900719925474099312345'];
const config: MappedSpotCsvConfig = {
  exchangeId: 'gate', accountLabel: 'main',
  columns: { timestamp: 'Time', side: 'Side', amount: 'Amount', price: 'Price', total: 'Total', fee: 'Fee', tradeId: 'ID' },
  pair: { mode: 'separated', column: 'Pair', separator: '/', order: 'base-quote' },
  feeFormat: 'amount-currency',
  timestampFormat: 'YYYY-MM-DD HH:mm:ss', timezone: 'KST',
  sideValues: { buy: 'BUY', sell: 'SELL' }, delimiter: ',',
};
const csv = (changes: Record<string, string> = {}) => Papa.unparse([fields, fields.map((f, i) => changes[f] ?? values[i])]);
const parse = (changes: Record<string, string> = {}, mapping = config) => parseMappedSpotCsv(csv(changes), { ...mapping, exchangeName: 'Gate' });

describe('combined source cells in mapped spot imports', () => {
  it.each(['/', '-', '_', ':'] as const)('uses the declared %s boundary and keeps original document identity', separator => {
    const text = csv({ Pair: `btc${separator}usdt` });
    const rows = parseMappedSpotCsv(text, { ...config, exchangeName: 'Gate', pair: { mode: 'separated', column: 'Pair', separator, order: 'base-quote' } });
    expect(rows[0]).toMatchObject({ coin: 'BTC', quoteCurrency: 'USDT', amount: 0.1, pricePerUnit: 100, total: 10, fee: 0.01, feeCurrency: 'USDT', type: 'BUY' });
    expect(rows[0].date.toISOString()).toBe('2026-09-15T16:02:03.000Z');
    expect(rows[0].source).toMatchObject({ documentId: createHash('sha256').update(text).digest('hex'), market: 'BTC/USDT', row: 0, tradeId: values[7] });
    const again = parseMappedSpotCsv(text, { ...config, exchangeName: 'Gate', pair: { mode: 'separated', column: 'Pair', separator, order: 'base-quote' } });
    expect(dedupeParsedTransactions([...rows, ...again]).duplicates).toBe(1);
  });

  it('distinguishes quote-first pairs, third-asset fees, zero fees and crypto swaps', () => {
    const reverse = { ...config, pair: { mode: 'separated', column: 'Pair', separator: '-', order: 'quote-base' } as const };
    expect(parse({ Pair: 'KRW-BTC', Fee: '0 KRW' }, reverse)[0]).toMatchObject({ coin: 'BTC', quoteCurrency: 'KRW', fee: 0, feeCurrency: 'KRW' });
    expect(parse({ Pair: 'BTC-ETH', Fee: '0.00001 BNB', Side: 'SELL' }, reverse)[0]).toMatchObject({ coin: 'ETH', quoteCurrency: 'BTC', fee: 0.00001, feeCurrency: 'BNB', isSwap: true, type: 'SELL' });
  });

  it.each([
    ['base-quote', 'btcusdt', 'usdt', 'BTC'],
    ['quote-base', 'KRW1000SHIB', 'KRW', '1000SHIB'],
    ['base-quote', 'USDTUSD', 'USD', 'USDT'],
    ['base-quote', 'BTCUSDT', 'T', 'BTCUSD'],
  ] as const)('splits joined %s %s only at the user-declared quote %s', (order, Pair, quote, coin) => {
    const result = parse({ Pair }, { ...config, pair: { mode: 'joined', column: 'Pair', quote, order } })[0];
    expect(result).toMatchObject({ coin, quoteCurrency: quote.toUpperCase() });
  });

  it('permits separated pairs with different quote currencies and per-row fee units', () => {
    const text = csv() + '\r\n' + Papa.unparse([['2026-09-16 02:00:00', 'SELL', 'ETH/BTC', '0.1', '100', '10', '0 BTC', '900719925474099312346']]);
    const rows = parseMappedSpotCsv(text, { ...config, exchangeName: 'Gate' });
    expect(rows.map(x => [x.coin, x.quoteCurrency, x.feeCurrency])).toEqual([['BTC', 'USDT', 'USDT'], ['ETH', 'BTC', 'BTC']]);
    expect(rows[1].isSwap).toBe(true);
  });

  it.each(['BTCUSDT', 'BTC/USDT/SWAP', '/USDT', 'BTC/', 'BTC//USDT', 'BTC-USDT', 'BTC/BT C', 'BTC/BTC', 'BTC/USDT:USDT', 'B'.repeat(17) + '/USDT', 'B'.repeat(65)])('rejects malformed, mismatched or derivative-style pair %s', Pair => {
    expect(() => parse({ Pair })).toThrow();
  });

  it.each(['BTCUSDC', 'USDT', 'USDTUSDT', 'BTC/USDT', 'BTCUSDT-SWAP', 'BTC USDT', 'B'.repeat(17) + 'USDT', 'BTCUSDT\nETHUSDT'])('rejects joined pair %s without trying another quote', Pair => {
    expect(() => parse({ Pair }, { ...config, pair: { mode: 'joined', column: 'Pair', order: 'base-quote', quote: 'USDT' } })).toThrow();
  });

  it('only enables combined fee parsing explicitly and keeps a separate fee currency compatible', () => {
    expect(() => parse({}, { ...config, feeFormat: 'number', constants: { feeCurrency: 'USDT' } })).toThrow();
    expect(parse({ Fee: '0.2' }, { ...config, feeFormat: 'number', constants: { feeCurrency: 'BNB' } })[0]).toMatchObject({ fee: 0.2, feeCurrency: 'BNB' });
    expect(parse({ Fee: '  0.000000000000000001   eth  ' })[0]).toMatchObject({ fee: 1e-18, feeCurrency: 'ETH' });
  });

  it.each(['', '0', 'USDT 0.1', '0.1USDT', '-0.1 USDT', '+0.1 USDT', '-0 USDT', '1,000 USDT', '1e3 USDT', 'NaN USDT', '0.1 USD T', '0.1 USDT;BTC', '0.1\nUSDT', '0.1\tUSDT', '0.0000000000000000001 USDT', '0.1234567890123456 USDT', '9007199254740993 USDT', '1'.repeat(65) + ' USDT'])('rejects unsafe or unsupported combined fee %j', Fee => {
    expect(() => parse({ Fee })).toThrow();
  });

  it.each([
    { constants: { base: 'BTC' } }, { constants: { quote: 'USDT' } }, { constants: { feeCurrency: 'USDT' } },
    { columns: { ...config.columns, base: 'Pair' } }, { columns: { ...config.columns, quote: 'Pair' } },
    { columns: { ...config.columns, feeCurrency: 'Pair' } },
    { pair: { mode: 'separated', column: 'Fee', separator: '/', order: 'base-quote' } },
    { pair: { mode: 'joined', column: 'Pair', order: 'base-quote' } },
    { pair: { mode: 'joined', column: 'Pair', quote: '', order: 'base-quote' } },
    { pair: { mode: 'separated', column: 'Pair', separator: '', order: 'base-quote' } },
    { pair: { mode: 'separated', column: 'Pair', separator: '/', order: 'guess' } },
    { pair: { mode: 'separated', column: 'Pair', separator: '/', order: 'base-quote', quote: 'USDT' } },
    { feeFormat: 'guess' },
  ])('rejects conflicting, incomplete or automatic mapping %j', changes => {
    expect(mappedSpotCsvConfigSchema.safeParse({ ...config, ...changes }).success).toBe(false);
  });

  it('validates missing pair columns and all rows past the five-row preview', () => {
    expect(() => parse({}, { ...config, pair: { mode: 'separated', column: 'Missing', separator: '/', order: 'base-quote' } })).toThrow(/지정한 열/);
    const rows = Array.from({ length: 6 }, () => [...values]); rows[5][2] = 'BTC/USDT/SWAP';
    expect(() => parseMappedSpotCsv(Papa.unparse([fields, ...rows]), { ...config, exchangeName: 'Gate' })).toThrow(/7번째 행/);
    rows[5] = [...values]; rows[5][6] = '-0.1 USDT';
    expect(() => parseMappedSpotCsv(Papa.unparse([fields, ...rows]), { ...config, exchangeName: 'Gate' })).toThrow(/7번째 행/);
  });
});
