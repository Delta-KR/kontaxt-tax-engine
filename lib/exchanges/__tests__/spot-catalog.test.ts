import { describe, expect, it } from 'vitest';
import { liveExchanges } from '../manifest';
import {
  SPOT_EXCHANGES,
  getSpotExchange,
  isSpotExchangeId,
  normalizeSpotExchangeId,
} from '../spot-catalog';

describe('spot exchange catalog', () => {
  it('lists 100 unique exchanges in id order', () => {
    const ids = SPOT_EXCHANGES.map((exchange) => exchange.id);
    expect(ids).toHaveLength(100);
    expect(new Set(ids).size).toBe(100);
    expect(ids).toEqual([...ids].sort());
    expect(getSpotExchange('reku')).toBeUndefined();
  });

  it('keeps native export capability equal to the actual parser manifest', () => {
    const nativeFiles = SPOT_EXCHANGES.filter((exchange) => exchange.file.mode === 'native');
    expect(nativeFiles.map((exchange) => exchange.file.parserId).sort()).toEqual(
      liveExchanges.map((exchange) => exchange.id).sort(),
    );
    expect(nativeFiles).toHaveLength(5);
    expect(getSpotExchange('kraken')?.file.validation).toContain('actual downloaded export remains unverified');
    const mappedFiles = SPOT_EXCHANGES.filter((exchange) => exchange.file.mode === 'mapped_csv');
    expect(mappedFiles).toHaveLength(95);
    for (const exchange of mappedFiles) {
      expect(exchange.file.parserId).toBeUndefined();
      expect(exchange.file.validation).toContain('has not been validated');
    }
  });

  it('lists the built-in API connections and their output', () => {
    const nativeApis = SPOT_EXCHANGES.filter((exchange) => exchange.api.status === 'native');
    expect(nativeApis.map((exchange) => exchange.id).sort()).toEqual(
      ['binance', 'bitget', 'bybit', 'kraken', 'kucoin', 'okx'],
    );
    for (const exchange of nativeApis) {
      expect(exchange.api).toMatchObject({ output: 'trade_collection' });
    }
    expect(getSpotExchange('kucoin')?.api.validation).toContain('explicit zero-fee/zero-tax');
    const researchApis = SPOT_EXCHANGES.filter((exchange) => exchange.api.status === 'research');
    expect(researchApis).toHaveLength(94);
  });

  it('preserves engine labels without exceeding schema length or creating duplicates', () => {
    expect(new Set(SPOT_EXCHANGES.map((exchange) => exchange.exportName.toLowerCase())).size).toBe(100);
    for (const name of ['Upbit', 'Binance', 'Bitget', 'Bybit', 'Kraken', 'OKX']) {
      expect(getSpotExchange(name.toLowerCase())?.exportName).toBe(name);
    }
    for (const exchange of SPOT_EXCHANGES) {
      expect(exchange.exportName.length).toBeGreaterThan(0);
      expect(exchange.exportName.length).toBeLessThanOrEqual(32);
    }
  });

  it('normalizes explicit aliases separately from the canonical-id type guard', () => {
    expect(isSpotExchangeId('gate')).toBe(true);
    expect(isSpotExchangeId('gate-io')).toBe(false);
    expect(normalizeSpotExchangeId('gate-io')).toBe('gate');
    expect(getSpotExchange('gate-io')).toBe(getSpotExchange('gate'));
    for (const value of [undefined, null, 270, {}, [], '__proto__', 'constructor', 'toString', 'Binance', ' binance', 'binance ']) {
      expect(isSpotExchangeId(value)).toBe(false);
      expect(normalizeSpotExchangeId(value)).toBeUndefined();
      expect(getSpotExchange(value)).toBeUndefined();
    }
  });

  it('prevents consumers from mutating catalog membership and support claims', () => {
    expect(Object.isFrozen(SPOT_EXCHANGES)).toBe(true);
    for (const exchange of SPOT_EXCHANGES) {
      for (const value of [exchange, exchange.aliases, exchange.file, exchange.api]) {
        expect(Object.isFrozen(value)).toBe(true);
      }
    }
  });
});
