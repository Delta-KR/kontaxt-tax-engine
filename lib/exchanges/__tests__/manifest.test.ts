import { describe, it, expect } from 'vitest';
import {
  EXCHANGES,
  liveExchanges,
  exchangeLabel,
  exchangeById,
  isExchangeId,
} from '../manifest';
import { parsers } from '@/lib/parsers/registry';

describe('exchange manifest', () => {
  // 핵심 불변식.
  it('live 거래소 집합 == 파서가 존재하는 exchangeId 집합', () => {
    const liveIds = new Set(liveExchanges.map((e) => e.id));
    const parserIds = new Set(parsers.map((p) => p.exchangeId));
    expect(liveIds).toEqual(parserIds);
  });

  it('모든 ExchangeMeta 는 고유 id', () => {
    const ids = EXCHANGES.map((e) => e.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('exchangeLabel·exchangeById 가 EXCHANGES 와 정합', () => {
    for (const e of EXCHANGES) {
      expect(exchangeLabel[e.id]).toBe(e.name);
      expect(exchangeById[e.id]).toBe(e);
    }
  });

  it('isExchangeId 가 알려진 id 만 통과', () => {
    expect(isExchangeId('upbit')).toBe(true);
    expect(isExchangeId('binance')).toBe(true);
    expect(isExchangeId('bybit')).toBe(true);
    expect(isExchangeId('kraken')).toBe(true);
    expect(isExchangeId('okx')).toBe(false);
    expect(exchangeById.kraken.validationStatus).toBe('spec_verified');
    expect(isExchangeId('')).toBe(false);
    expect(isExchangeId(null)).toBe(false);
  });

  it('live 거래소는 거래내역 페이지 exportUrl(https) 보유', () => {
    for (const e of liveExchanges) {
      expect(e.exportUrl).toMatch(/^https:\/\//);
    }
  });
});
