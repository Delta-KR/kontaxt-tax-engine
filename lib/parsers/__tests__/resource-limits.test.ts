import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parseText as binance } from '../binance-spot.parser';
import { parseText as bitget } from '../bitget-spot.parser';
import { parseText as bybit } from '../bybit-spot.parser';
import { parseText as kraken } from '../kraken-trades.parser';
import { parseText as upbit } from '../upbit.parser';
import { MAX_TRANSACTION_ENTRIES } from '@/lib/validation/transaction-limits';

const parsers = [
  ['Binance', binance, 'binance-spot-sample.csv'],
  ['Bitget', bitget, 'bitget-spot-sample.csv'],
  ['Bybit', bybit, 'bybit-spot-sample.csv'],
  ['Kraken', kraken, 'kraken/trades-spec-synthetic.csv'],
] as const;

describe('untrusted upload resource limits', () => {
  for (const [name, parse, fixture] of parsers) {
    const [header, row] = readFileSync(new URL(`./fixtures/${fixture}`, import.meta.url), 'utf8').trim().split('\n');
    const csv = (count: number) => `${header}\n${Array(count).fill(row).join('\n')}`;

    it(`${name} accepts the complete 10,000-row boundary`, () => {
      expect(parse(csv(MAX_TRANSACTION_ENTRIES))).toHaveLength(MAX_TRANSACTION_ENTRIES);
    });

    it(`${name} rejects overflow instead of returning a truncated success`, () => {
      expect(() => parse(csv(MAX_TRANSACTION_ENTRIES + 1))).toThrow('누적 1만 건');
      expect(() => parse(csv(MAX_TRANSACTION_ENTRIES * 2))).toThrow('누적 1만 건');
    });
  }

  it('stops long PDF numeric tails before the unanchored number regex', () => {
    const text = `2027.04.14\n00:30\nBTCKRW매수${'9'.repeat(20_000)}`;
    expect(() => upbit(text)).toThrow('PDF 거래 행이 너무 길어요');
  });

  it('caps PDF transactions while retaining all rows at the limit', () => {
    const row = '2027.04.14\n00:30\nBTCKRW매수1BTC100KRW100KRW0KRW\n2027.04.14\n00:29';
    expect(upbit(Array(MAX_TRANSACTION_ENTRIES).fill(row).join('\n'))).toHaveLength(MAX_TRANSACTION_ENTRIES);
    expect(() => upbit(Array(MAX_TRANSACTION_ENTRIES + 1).fill(row).join('\n'))).toThrow('누적 1만 건');
  });
});
