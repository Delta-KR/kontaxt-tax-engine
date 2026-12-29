import { describe, expect, it } from 'vitest';
import { normalize } from '@/lib/engine/normalizer';
import { StaticExchangeRateProvider } from '@/lib/engine/exchange-rate';
import { unifiedToWire } from '@/lib/engine/wire';
import type { ParsedTransaction } from '@/lib/engine/types';
import { unifiedTransactionSchema } from '../report';

// normalize() 는 단가와 총액을 각각 원 단위로 반올림한다. 검증기는 그 출력을 그대로
// 받아야 한다: 저장(sessionSchema), 서버 백업, 자료 견적·다운로드가 모두 이 스키마를 쓴다.

function krwTrade(
  coin: string,
  amount: number,
  pricePerUnit: number,
): ParsedTransaction {
  return {
    id: `tx-${coin}`,
    date: new Date('2025-03-01T00:00:00+09:00'),
    type: 'BUY',
    coin,
    amount,
    pricePerUnit,
    total: amount * pricePerUnit,
    fee: 0,
    exchange: 'Upbit',
    quoteCurrency: 'KRW',
    feeCurrency: 'KRW',
  };
}

async function wireOf(parsed: ParsedTransaction) {
  const [unified] = await normalize([parsed], new StaticExchangeRateProvider([]));
  return unifiedToWire(unified);
}

describe('unifiedTransactionSchema 와 normalize() 반올림의 정합', () => {
  it.each([
    ['BTC', 0.01, 95_000_000],
    ['XRP', 1_000, 840.4],
    ['ANKR', 8_000, 45.3],
    ['VET', 20_000, 38.4],
    ['JASMY', 50_000, 21.7],
    ['SHIB', 5_000_000, 0.02],
    ['PEPE', 10_000_000, 0.0131],
    ['BTT', 90_000_000, 0.0011],
  ])('%s (%d개 × ₩%d) 의 normalize 출력을 받는다', async (coin, amount, price) => {
    const wire = await wireOf(krwTrade(coin, amount, price));

    expect(unifiedTransactionSchema.safeParse(wire).success).toBe(true);
  });

  it('USDT 마켓 저가 코인도 환산 뒤 받는다', async () => {
    const [unified] = await normalize(
      [
        {
          ...krwTrade('PEPE', 25_000_000, 0.0000093),
          exchange: 'Binance',
          quoteCurrency: 'USDT',
          feeCurrency: 'USDT',
        },
      ],
      new StaticExchangeRateProvider([['2025-03-01', 'USDT', 'KRW', 1_460]]),
    );

    expect(
      unifiedTransactionSchema.safeParse(unifiedToWire(unified)).success,
    ).toBe(true);
  });
});

describe('unifiedTransactionSchema 위변조 차단', () => {
  it('총액만 0 으로 바꾼 거래를 거부한다', async () => {
    const wire = await wireOf(krwTrade('BTC', 0.5, 95_000_000));

    expect(
      unifiedTransactionSchema.safeParse({ ...wire, totalKRW: 0 }).success,
    ).toBe(false);
  });

  it('총액을 5% 깎은 거래를 거부한다', async () => {
    const wire = await wireOf(krwTrade('XRP', 10_000, 840.4));

    expect(
      unifiedTransactionSchema.safeParse({
        ...wire,
        totalKRW: Math.round(wire.totalKRW * 0.95),
      }).success,
    ).toBe(false);
  });

  it('단가가 원 단위로 표현되는 저가 코인도 반올림 폭을 넘는 차이는 거부한다', async () => {
    // VET 20,000개 × ₩38.4 = ₩768,000. 단가 반올림(38)이 만들 수 있는 최대 차이는
    // 20,000 × 0.5 = ₩10,000. 총액을 절반으로 줄이면 그 폭을 크게 넘는다.
    const wire = await wireOf(krwTrade('VET', 20_000, 38.4));

    expect(
      unifiedTransactionSchema.safeParse({
        ...wire,
        totalKRW: Math.round(wire.totalKRW / 2),
      }).success,
    ).toBe(false);
  });

  it('수량이 0 이면 단가와 총액도 0 이어야 한다', async () => {
    const wire = await wireOf(krwTrade('BTC', 0.5, 95_000_000));

    expect(
      unifiedTransactionSchema.safeParse({ ...wire, amount: 0 }).success,
    ).toBe(false);
  });
});
