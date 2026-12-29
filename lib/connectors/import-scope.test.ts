import { describe, expect, it } from 'vitest';
import type { ParsedTransaction } from '@/lib/engine/types';
import { assertCompatibleImportSources } from './import-scope';

const row: ParsedTransaction = {
  id: 'test', date: new Date('2026-08-01T00:00:00Z'), type: 'BUY', coin: 'BTC',
  amount: 1, pricePerUnit: 100, total: 100, fee: 0, exchange: 'Binance',
  feeCurrency: 'USDT', quoteCurrency: 'USDT',
};
const api: ParsedTransaction = { ...row, source: { kind: 'api', accountId: 'opaque', tradeId: '123', market: 'BTC/USDT' } };
const file: ParsedTransaction = { ...row, source: { kind: 'file', tradeId: '123', market: 'BTC/USDT' } };

describe('unreconciled file and API imports', () => {
  it.each([[api, file], [file, api], [row, api], [api, row]])('rejects either arrival order without altering rows', (...transactions) => {
    const before = JSON.stringify(transactions);
    expect(() => assertCompatibleImportSources(transactions)).toThrow('기존 내역은 그대로');
    expect(JSON.stringify(transactions)).toBe(before);
  });
  it('allows repeated API imports and different exchanges', () => {
    expect(() => assertCompatibleImportSources([api, api, { ...file, exchange: 'Kraken' }])).not.toThrow();
  });
});
