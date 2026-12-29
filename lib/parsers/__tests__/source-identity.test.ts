import { describe, expect, it } from 'vitest';
import { parseText as parseBinance } from '../binance-spot.parser';
import { parseText as parseBybit } from '../bybit-spot.parser';
import { parseText as parseBitget } from '../bitget-spot.parser';
import { parseText as parseUpbit } from '../upbit.parser';
import { readFileSync } from 'node:fs';
import { dedupeParsedTransactions } from '@/lib/engine/dedupe';

const binanceHeader = 'Time,Pair,Side,Price,Executed,Amount,Fee';
const binanceRow = '27-03-10 09:00:00,BTCUSDT,SELL,100,1BTC,100USDT,1USDT';
const fixture = (name: string) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');

describe('parser source provenance', () => {
  it('retains two equal Binance rows, but removes a repeat of the exact document', () => {
    const document = `${binanceHeader}\n${binanceRow}\n${binanceRow}`;
    const first = parseBinance(document);
    const second = parseBinance(document);
    expect(first.map((row) => row.source?.row)).toEqual([0, 1]);
    expect(first[0].source?.documentId).toMatch(/^[a-f0-9]{64}$/);
    expect(first[0].source?.orderId).toBeUndefined();
    expect(dedupeParsedTransactions([...first, ...second])).toMatchObject({ duplicates: 2 });
  });

  it('does not infer duplicate rows from an overlapping but different export', () => {
    const first = parseBinance(`${binanceHeader}\n${binanceRow}`);
    const second = parseBinance(`${binanceHeader}\n${binanceRow}\n${binanceRow}`);
    const merged = dedupeParsedTransactions([...first, ...second]);
    expect(merged.unique).toHaveLength(3);
    expect(merged.unresolvedDuplicateRows).toBe(2);
  });

  it('preserves optional Binance fill/order IDs and groups only the source order', () => {
    const rows = parseBinance(`${binanceHeader},Trade ID,Order ID\n${binanceRow},fill-1,order-1\n${binanceRow},fill-2,order-1`);
    expect(rows[0].source).toMatchObject({ tradeId: 'fill-1', orderId: 'order-1', market: 'BTC/USDT' });
    expect(dedupeParsedTransactions(rows).unique).toHaveLength(2);
  });

  it('does not convert blank or placeholder IDs into an artificial common order', () => {
    const rows = parseBinance(`${binanceHeader},Trade ID,Order ID\n${binanceRow},,N/A\n${binanceRow},,-`);
    expect(rows.every((row) => !row.source?.orderId)).toBe(true);
  });

  it('rejects ambiguous or oversized identifier columns', () => {
    expect(() => parseBinance(`${binanceHeader},Trade ID,Trade ID\n${binanceRow},fill-1,fill-2`)).toThrow(/식별자/);
    expect(() => parseBinance(`${binanceHeader},Order ID,Order Id\n${binanceRow},order-1,order-2`)).toThrow(/식별자/);
    expect(() => parseBinance(`${binanceHeader},Order ID\n${binanceRow},${'x'.repeat(257)}`)).toThrow(/식별자/);
  });

  it('preserves Bybit native Transaction ID and Order No.', () => {
    const rows = parseBybit(fixture('bybit-spot-sample.csv'));
    expect(rows[0].source).toMatchObject({ tradeId: 'tx123', orderId: 'ord456', market: 'BTC/USDT' });
    expect(rows[2].source?.market).toBe('ETH/BTC');
  });

  it('preserves optional Bitget source IDs', () => {
    const csv = fixture('bitget-spot-sample.csv').trim().split('\n').map((line, index) =>
      index === 0 ? `${line},Trade Id,Order Id` : `${line},fill-${index},order-${index}`,
    ).join('\n');
    expect(parseBitget(csv)[0].source).toMatchObject({ tradeId: 'fill-1', orderId: 'order-1' });
  });

  it('keeps exact Upbit PDF text provenance without inventing an order ID from minute timestamps', () => {
    const text = fixture('upbit-sample.txt');
    const first = parseUpbit(text);
    const second = parseUpbit(text);
    expect(first.length).toBeGreaterThan(0);
    expect(first.every((row) => row.source?.kind === 'file' && !row.source.orderId)).toBe(true);
    expect(dedupeParsedTransactions([...first, ...second]).duplicates).toBe(first.length);
  });
});
