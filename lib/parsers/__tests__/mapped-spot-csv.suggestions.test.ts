import { describe, expect, it } from 'vitest';
import { suggestMappedSpotColumns } from '../mapped-spot-csv.suggestions';

describe('CSV column suggestions', () => {
  it('matches explicit English and Korean execution columns without converting values', () => {
    expect(suggestMappedSpotColumns(['Trade Time', 'Side', 'Base Asset', 'Quote Asset', '체결수량', '체결단가', '수수료', 'Fee Currency', 'Trade ID'])).toEqual({
      timestamp: 'Trade Time', side: 'Side', base: 'Base Asset', quote: 'Quote Asset',
      amount: '체결수량', price: '체결단가', fee: '수수료', feeCurrency: 'Fee Currency', tradeId: 'Trade ID',
    });
  });
  it('leaves ambiguous quantity, timestamp and fee fields unselected', () => {
    expect(suggestMappedSpotColumns(['Amount', 'Quantity', 'Date', 'Time', 'Fee', 'Commission'])).toEqual({});
  });
  it('does not infer gross amount, pair orientation, fee debit, currency, timezone or account', () => {
    expect(suggestMappedSpotColumns(['Total', 'Net Amount', 'Pair', 'Symbol', 'Asset', 'Currency', 'Fee Rate', 'UTC', 'Account', 'Order Amount', 'Type'])).toEqual({});
  });
  it('leaves duplicate normalized headers unselected', () => {
    expect(suggestMappedSpotColumns(['Trade ID', 'trade_id'])).toEqual({});
  });
});
