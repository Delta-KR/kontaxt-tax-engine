import { describe, it, expect, vi } from 'vitest';
import { normalize } from '../normalizer';
import { StaticExchangeRateProvider } from '../exchange-rate';
import { roundKRW } from '../constants';
import type { ParsedTransaction } from '../types';

function tx(partial: Partial<ParsedTransaction> = {}): ParsedTransaction {
  return {
    id: 'tx-1',
    date: new Date('2027-06-01T00:00:00+09:00'),
    type: 'BUY',
    coin: 'BTC',
    amount: 1,
    pricePerUnit: 50_000,
    total: 50_000,
    fee: 25,
    exchange: 'Binance',
    quoteCurrency: 'USDT',
    feeCurrency: 'USDT',
    ...partial,
  };
}

describe('normalize', () => {
  // Synthetic execution prices: no ICX market data is needed after delisting.
  it.each([
    { quote: 'KRW', price: 175.7, rate: 1 },
    { quote: 'USDT', price: 0.1255, rate: 1400 },
    { quote: 'BTC', price: 0.000003514, rate: 50_000_000 },
  ])('values ICX fees from each recorded $quote trade for BUY and SELL', async ({ quote, price, rate }) => {
    const date = new Date('2024-01-01T23:30:00+09:00');
    const rates = new StaticExchangeRateProvider([
      ['2024-01-01', quote, 'KRW', rate],
      // A daily reference must not replace this trade's execution price.
      ['2024-01-01', 'ICX', 'KRW', 9999],
    ]);
    const lookup = vi.spyOn(rates, 'getRateWithMeta');
    for (const type of ['BUY', 'SELL'] as const) {
      const parsed = tx({
        date, type, coin: 'ICX', amount: 100, pricePerUnit: price,
        total: 100 * price, fee: 0.125, quoteCurrency: quote, feeCurrency: 'ICX',
      });
      const result = await normalize([parsed], rates);
      const base = result.find(row => row.coin === 'ICX')!;
      expect(base.amount).toBe(100);
      expect(base.pricePerUnitKRW).toBeCloseTo(175.7);
      expect(base.totalKRW).toBe(17570);
      expect(result.reduce((sum, row) => sum + row.feeKRW, 0)).toBe(22);
      // Preserve the existing fee-bearing leg, including crypto-quote BUY swaps.
      expect(result.find(row => row.accountingRole === 'source')?.feeKRW).toBe(22);
      if (quote !== 'KRW') {
        expect(result.find(row => row.accountingRole === 'generated')?.feeKRW).toBe(0);
        expect(base.rateMeta).toMatchObject({ rateKRW: rate, sourceDate: '2024-01-01' });
      }
      expect(parsed.fee).toBe(0.125);
    }
    expect(lookup.mock.calls.map(([, currency]) => currency)).not.toContain('ICX');
  });

  it('can value a historical ICX trade and its ICX fee with no archived ICX prices', async () => {
    const rates = new StaticExchangeRateProvider([]);
    const result = await normalize([tx({
      date: new Date('2024-01-01T12:00:00+09:00'),
      coin: 'ICX', amount: 10, pricePerUnit: 320, total: 3200,
      fee: 1, feeCurrency: 'ICX', quoteCurrency: 'KRW',
    })], rates);
    expect(result[0]).toMatchObject({ totalKRW: 3200, pricePerUnitKRW: 320, feeKRW: 320 });
  });

  it('still rejects an unrelated ICX fee or an unpriced quote instead of inventing a value', async () => {
    const rates = new StaticExchangeRateProvider([]);
    await expect(normalize([tx({
      coin: 'BTC', quoteCurrency: 'KRW', feeCurrency: 'ICX', fee: 1,
    })], rates)).rejects.toThrow('ICX→KRW');
    await expect(normalize([tx({
      coin: 'ICX', quoteCurrency: 'EUR', feeCurrency: 'ICX', fee: 1,
    })], rates)).rejects.toThrow('EUR→KRW');
  });

  it('does not turn a paid ICX fee into zero on a zero-cost acquisition', async () => {
    const parsed = tx({
      date: new Date('2024-01-01T12:00:00+09:00'),
      coin: 'ICX', amount: 10, pricePerUnit: 0, total: 0,
      fee: 1, feeCurrency: 'ICX', quoteCurrency: 'KRW', incomeKind: 'airdrop',
    });
    await expect(normalize([parsed], new StaticExchangeRateProvider([])))
      .rejects.toThrow('ICX→KRW');
    const result = await normalize([parsed], new StaticExchangeRateProvider([
      ['2024-01-01', 'ICX', 'KRW', 320],
    ]));
    expect(result[0]).toMatchObject({ totalKRW: 0, feeKRW: 320, incomeKind: 'airdrop' });
  });

  it('does not require a fee-asset price when the fee is zero', async () => {
    const rates = new StaticExchangeRateProvider([
      ['2027-06-01', 'USDT', 'KRW', 1400],
    ]);
    const result = await normalize([tx({ fee: 0, feeCurrency: 'BNB' })], rates);
    expect(result[0].feeKRW).toBe(0);
    expect(result[0].totalKRW).toBe(70_000_000);
    await expect(normalize([tx({ fee: 0.01, feeCurrency: 'BNB' })], rates)).rejects.toThrow();
  });

  it('passes through KRW market without conversion', async () => {
    const rates = new StaticExchangeRateProvider([]);
    const parsed = [
      tx({
        coin: 'USDT',
        amount: 100,
        pricePerUnit: 1500,
        total: 150_000,
        fee: 75,
        quoteCurrency: 'KRW',
        feeCurrency: 'KRW',
        exchange: 'Upbit',
      }),
    ];
    const result = await normalize(parsed, rates);
    expect(result).toHaveLength(1);
    expect(result[0].pricePerUnitKRW).toBe(1500);
    expect(result[0].totalKRW).toBe(150_000);
    expect(result[0].feeKRW).toBe(75);
    expect(result[0].originalCurrency).toBe('KRW');
  });

  it('converts USDT market via rate', async () => {
    const rates = new StaticExchangeRateProvider([
      ['2027-06-01', 'USDT', 'KRW', 1400],
    ]);
    const parsed = [
      tx({
        type: 'SELL',
        coin: 'BTC',
        amount: 0.001,
        pricePerUnit: 55_000,
        total: 55,
        fee: 0.055,
      }),
    ];
    const result = await normalize(parsed, rates);
    expect(result).toHaveLength(2);
    const disposal = result.find(row => row.coin === 'BTC')!;
    expect(disposal.pricePerUnitKRW).toBe(77_000_000);
    expect(disposal.totalKRW).toBe(77_000);
    expect(disposal.feeKRW).toBe(77);
    expect(result.find(row => row.coin === 'USDT')).toMatchObject({ type: 'BUY', amount: 55, feeKRW: 0 });
  });

  it('splits coin-coin SWAP SELL into SELL base + BUY quote', async () => {
    const rates = new StaticExchangeRateProvider([
      ['2027-06-01', 'BTC', 'KRW', 50_000_000],
    ]);
    const parsed = [
      tx({
        type: 'SELL',
        coin: 'DUSK',
        amount: 200,
        pricePerUnit: 0.000004,
        total: 0.0008,
        fee: 0.0000008,
        quoteCurrency: 'BTC',
        feeCurrency: 'BTC',
        isSwap: true,
      }),
    ];
    const result = await normalize(parsed, rates);
    expect(result).toHaveLength(2);

    const sell = result.find((r) => r.coin === 'DUSK')!;
    expect(sell.type).toBe('SELL');
    expect(sell.amount).toBe(200);
    expect(sell.pricePerUnitKRW).toBe(0.000004 * 50_000_000);
    expect(sell.totalKRW).toBe(roundKRW(200 * 0.000004 * 50_000_000));
    expect(sell.feeKRW).toBe(roundKRW(0.0000008 * 50_000_000));

    const buy = result.find((r) => r.coin === 'BTC')!;
    expect(buy.type).toBe('BUY');
    expect(buy.amount).toBe(0.0008);
    expect(buy.pricePerUnitKRW).toBe(50_000_000);
    expect(buy.totalKRW).toBe(roundKRW(0.0008 * 50_000_000));
    expect(buy.feeKRW).toBe(0);
  });

  it('splits coin-coin SWAP BUY into SELL quote + BUY base', async () => {
    const rates = new StaticExchangeRateProvider([
      ['2027-06-01', 'BTC', 'KRW', 50_000_000],
    ]);
    const parsed = [
      tx({
        type: 'BUY',
        coin: 'DUSK',
        amount: 200,
        pricePerUnit: 0.000004,
        total: 0.0008,
        fee: 0.0000008,
        quoteCurrency: 'BTC',
        feeCurrency: 'BTC',
        isSwap: true,
      }),
    ];
    const result = await normalize(parsed, rates);
    expect(result).toHaveLength(2);

    const sell = result.find((r) => r.coin === 'BTC')!;
    expect(sell.type).toBe('SELL');
    expect(sell.amount).toBe(0.0008);
    expect(sell.feeKRW).toBe(roundKRW(0.0000008 * 50_000_000));

    const buy = result.find((r) => r.coin === 'DUSK')!;
    expect(buy.type).toBe('BUY');
    expect(buy.amount).toBe(200);
    expect(buy.feeKRW).toBe(0);
  });

  it('sorts transactions by date asc', async () => {
    const rates = new StaticExchangeRateProvider([]);
    const parsed = [
      tx({
        id: 'a',
        date: new Date('2027-06-03T00:00:00+09:00'),
        coin: 'USDT',
        quoteCurrency: 'KRW',
        feeCurrency: 'KRW',
      }),
      tx({
        id: 'b',
        date: new Date('2027-06-01T00:00:00+09:00'),
        coin: 'USDT',
        quoteCurrency: 'KRW',
        feeCurrency: 'KRW',
      }),
      tx({
        id: 'c',
        date: new Date('2027-06-02T00:00:00+09:00'),
        coin: 'USDT',
        quoteCurrency: 'KRW',
        feeCurrency: 'KRW',
      }),
    ];
    const result = await normalize(parsed, rates);
    expect(result.map((r) => r.date.toISOString())).toEqual([
      '2027-05-31T15:00:00.000Z',
      '2027-06-01T15:00:00.000Z',
      '2027-06-02T15:00:00.000Z',
    ]);
  });

  it('on same timestamp, BUY comes before SELL', async () => {
    const rates = new StaticExchangeRateProvider([]);
    const sameDate = new Date('2027-06-01T00:00:00+09:00');
    const parsed = [
      tx({
        type: 'SELL',
        date: sameDate,
        coin: 'USDT',
        quoteCurrency: 'KRW',
        feeCurrency: 'KRW',
      }),
      tx({
        type: 'BUY',
        date: sameDate,
        coin: 'USDT',
        quoteCurrency: 'KRW',
        feeCurrency: 'KRW',
      }),
    ];
    const result = await normalize(parsed, rates);
    expect(result[0].type).toBe('BUY');
    expect(result[1].type).toBe('SELL');
  });

  it('handles fee in different currency than quote', async () => {
    const rates = new StaticExchangeRateProvider([
      ['2027-06-01', 'USDT', 'KRW', 1400],
      ['2027-06-01', 'BNB', 'KRW', 800_000],
    ]);
    const parsed = [
      tx({
        type: 'BUY',
        coin: 'BTC',
        amount: 0.001,
        pricePerUnit: 55_000,
        total: 55,
        fee: 0.01,
        feeCurrency: 'BNB',
      }),
    ];
    const result = await normalize(parsed, rates);
    expect(result.find(row => row.coin === 'USDT')?.feeKRW).toBe(roundKRW(0.01 * 800_000));
    expect(result.find(row => row.coin === 'BTC')?.feeKRW).toBe(0);
    expect(result.reduce((sum, row) => sum + row.feeKRW, 0)).toBe(8_000);
  });

  // 국세청 고시 대비 소득유형 seam: 파서가 채운 incomeKind가 유실 없이 흐름.
  describe('incomeKind (소득유형 seam)', () => {
    it('파서가 지정한 incomeKind가 UnifiedTransaction으로 전달됨', async () => {
      const rates = new StaticExchangeRateProvider([]);
      const parsed = [
        tx({
          coin: 'ETH',
          quoteCurrency: 'KRW',
          feeCurrency: 'KRW',
          incomeKind: 'staking',
        }),
      ];
      const result = await normalize(parsed, rates);
      expect(result[0].incomeKind).toBe('staking');
    });

    it('미지정이면 undefined 유지 (= 매매)', async () => {
      const rates = new StaticExchangeRateProvider([]);
      const parsed = [
        tx({ coin: 'USDT', quoteCurrency: 'KRW', feeCurrency: 'KRW' }),
      ];
      const result = await normalize(parsed, rates);
      expect(result[0].incomeKind).toBeUndefined();
    });
  });

  // 거래별 환율 출처가 UnifiedTransaction.rateMeta로 흐름.
  describe('rateMeta', () => {
    it('KRW 거래는 rateMeta=undefined (환율 변환 없음)', async () => {
      const rates = new StaticExchangeRateProvider([]);
      const parsed = [
        tx({
          coin: 'BTC',
          amount: 0.1,
          pricePerUnit: 50_000_000,
          total: 5_000_000,
          quoteCurrency: 'KRW',
          feeCurrency: 'KRW',
          exchange: 'Upbit',
        }),
      ];
      const result = await normalize(parsed, rates);
      expect(result[0].rateMeta).toBeUndefined();
    });

    it('USDT 거래는 rateMeta가 채워짐 (rateKRW, sourceDate, source, sourceName)', async () => {
      const rates = new StaticExchangeRateProvider(
        [['2027-06-01', 'USDT', 'KRW', 1400]],
        7,
        'Test fallback',
      );
      const parsed = [
        tx({
          quoteCurrency: 'USDT',
          feeCurrency: 'USDT',
        }),
      ];
      const result = await normalize(parsed, rates);
      expect(result[0].rateMeta).toEqual({
        rateKRW: 1400,
        sourceDate: '2027-06-01',
        source: 'static',
        sourceName: 'Test fallback',
      });
    });

    it('Fallback 날짜 사용 시 rateMeta.sourceDate는 실제 데이터 기준일', async () => {
      // 거래일 2027-06-05인데 USDT 환율은 2027-06-01에만 있음 → sourceDate=2027-06-01
      const rates = new StaticExchangeRateProvider([
        ['2027-06-01', 'USDT', 'KRW', 1400],
      ]);
      const parsed = [
        tx({
          date: new Date('2027-06-05T10:00:00+09:00'),
        }),
      ];
      const result = await normalize(parsed, rates);
      expect(result[0].rateMeta?.sourceDate).toBe('2027-06-01');
      expect(result[0].rateMeta?.rateKRW).toBe(1400);
    });

    it('SWAP: split된 BUY/SELL 둘 다 같은 rateMeta', async () => {
      // ETHBTC swap: 0.05 BTC → 1 ETH at quote=BTC
      const rates = new StaticExchangeRateProvider([
        ['2027-06-01', 'BTC', 'KRW', 80_000_000],
      ]);
      const parsed = [
        tx({
          type: 'BUY',
          coin: 'ETH',
          amount: 1,
          pricePerUnit: 0.05,
          total: 0.05,
          fee: 0.001,
          quoteCurrency: 'BTC',
          feeCurrency: 'BTC',
          isSwap: true,
        }),
      ];
      const result = await normalize(parsed, rates);
      expect(result).toHaveLength(2);
      // 두 leg 모두 같은 환율 메타 가짐
      expect(result[0].rateMeta?.rateKRW).toBe(80_000_000);
      expect(result[1].rateMeta?.rateKRW).toBe(80_000_000);
      expect(result[0].rateMeta?.source).toBe('static');
    });
  });
});
