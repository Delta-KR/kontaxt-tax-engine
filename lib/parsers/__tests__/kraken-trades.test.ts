import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import Papa from 'papaparse';
import { parseText, krakenTradesParser } from '../kraken-trades.parser';
import { parseFile, parseFileAs, detectExchangeId } from '../registry';
import { dedupeParsedTransactions } from '@/lib/engine/dedupe';
import { normalize } from '@/lib/engine/normalizer';
import { StaticExchangeRateProvider } from '@/lib/engine/exchange-rate';
import { KRAKEN_PAIRS, KRAKEN_PAIR_ROWS } from '../kraken-pairs';

// Official specification-based SYNTHETIC fixture; not an actual downloaded CSV.
// Provenance: fixtures/kraken/README.md and official URLs there.
const fixture = readFileSync(new URL('./fixtures/kraken/trades-spec-synthetic.csv', import.meta.url), 'utf8');
const original = Papa.parse<Record<string, string>>(fixture, { header: true, skipEmptyLines: true }).data[0];
const csv = (changes: Record<string, string | undefined> = {}) => Papa.unparse([{ ...original, ...changes }]);

describe('Kraken Trades specification trial', () => {
  it('reads executions, UTC, quote-equivalent fee and native IDs', () => {
    const transactions = parseText(fixture);
    expect(transactions).toHaveLength(3);
    expect(transactions[0]).toMatchObject({ date: new Date('2026-09-01T23:59:59.123Z'), type: 'BUY', coin: 'BTC', amount: 0.01, total: 600, fee: 1.5, exchange: 'Kraken', quoteCurrency: 'USD', feeCurrency: 'USD', source: { kind: 'file', tradeId: 'TEST-EXEC-ONE', orderId: original.ordertxid, market: 'BTC/USD', row: 0 } });
    expect(transactions[0].source?.documentId).toMatch(/^[a-f0-9]{64}$/);
    expect(transactions[2]).toMatchObject({ type: 'SELL', coin: 'ETH', quoteCurrency: 'BTC', feeCurrency: 'BTC', isSwap: true });
  });

  it('feeds quote-equivalent fees into KRW normalization once, including a coin swap', async () => {
    const rates = new StaticExchangeRateProvider([
      ['2026-09-02', 'USD', 'KRW', 1400],
      ['2026-09-02', 'BTC', 'KRW', 84_000_000],
    ]);
    const normalized = await normalize(parseText(fixture), rates);
    expect(normalized).toHaveLength(4);
    expect(normalized[0]).toMatchObject({ type: 'BUY', coin: 'BTC', totalKRW: 840_000, feeKRW: 2100 });
    expect(normalized.find(tx => tx.type === 'SELL' && tx.coin === 'ETH')).toMatchObject({ type: 'SELL', coin: 'ETH', totalKRW: 6_720_000, feeKRW: 16_800 });
    expect(normalized.find(tx => tx.type === 'BUY' && tx.coin === 'BTC' && tx.amount === 0.08)).toMatchObject({ type: 'BUY', coin: 'BTC', amount: 0.08, feeKRW: 0 });
  });

  it('preserves distinct partial fills below millisecond precision and removes reimports', () => {
    const transactions = parseText(fixture);
    expect(dedupeParsedTransactions([...transactions, ...parseText(fixture)]).unique).toHaveLength(3);
    expect(transactions[0].source?.tradeId).not.toBe(transactions[1].source?.tradeId);
    expect(transactions[0].source?.orderId).toBe(transactions[1].source?.orderId);
  });

  it('works through both upload registry paths', async () => {
    const file = new File([fixture], 'trades.csv', { type: 'text/csv' });
    expect(await detectExchangeId(file)).toBe('kraken');
    expect(await parseFile(file)).toHaveLength(3);
    expect(await parseFileAs(file, 'kraken')).toHaveLength(3);
    await expect(parseFileAs(new File(['txid,asset,amount\nT,USD,100'], 'ledgers.csv'), 'kraken')).rejects.toThrow('Trades');
  });

  it('accepts the documented order-type alias, BOM, CRLF, shuffled columns and unrelated extras', () => {
    const row = { extra: 'kept outside calculation', ...original, 'order-type': original.ordertype };
    delete (row as Record<string, string>).ordertype;
    const input = '\uFEFF' + Papa.unparse([row], { columns: Object.keys(row).reverse(), newline: '\r\n' });
    expect(parseText(input)).toHaveLength(1);
    expect(krakenTradesParser.canParse('anything.csv', input)).toBe(true);
  });

  it('rejects duplicate required headers including the two order aliases', () => {
    expect(() => parseText(csv({ 'order-type': 'market' }))).toThrow('두 번');
    expect(() => parseText(fixture.replace('txid,ordertxid', 'txid,txid'))).toThrow();
  });

  it.each(['0.01', '100', '-1', '+0', 'NaN', ''])('rejects margin %s', margin => {
    expect(() => parseText(csv({ margin }))).toThrow();
  });
  it.each(['closing', 'closing,initiated', 'unknown'])('rejects misc %s even with zero margin', misc => {
    expect(() => parseText(csv({ misc }))).toThrow('현물 체결');
  });
  it.each(['settle-position', 'liquidation', 'margin', 'unknown', ''])('rejects unsupported order type %s', ordertype => {
    expect(() => parseText(csv({ ordertype }))).toThrow();
  });
  it.each(['-0', '-0.1', '+0.1', 'Infinity', 'NaN', '1fee', '1e3', '1,25', ''])('rejects invalid/signed fee %s', fee => {
    expect(() => parseText(csv({ fee }))).toThrow();
  });
  it.each(['2026-02-30 00:00:00', '2025-02-29 00:00:00', '2026-09-01 24:00:00', '2026-13-01 00:00:00', '2026-09-01 12:60:00', '2026-09-01 12:00:60', '2026-09-01T12:00:00Z', '2026-09-01 12:00:00+09:00', '2008-01-01 00:00:00', ''])('rejects invalid UTC date %s', time => {
    expect(() => parseText(csv({ time }))).toThrow('UTC');
  });
  it('accepts leap days and zero fees', () => {
    expect(parseText(csv({ time: '2024-02-29 00:00:00.0000', fee: '0' }))[0].fee).toBe(0);
  });
  it.each([{ vol: '0' }, { price: '0' }, { cost: '0' }, { vol: '-1' }, { cost: '1oops' }, { vol: '9'.repeat(400) }, { txid: '' }, { txid: 'x'.repeat(257) }, { ordertxid: '' }, { ordertxid: 'bad order' }, { type: 'deposit' }, { pair: 'UNKNOWNUSD' }, { pair: 'XXMRZUSDwrong' }, { pair: 'AAPLXUSD' }])('fails the whole file on unsupported or malformed row %j', changes => {
    expect(() => parseText(fixture.trim() + '\n' + csv(changes).split('\r\n')[1])).toThrow();
  });
  it('uses observed aliases only and retains XMR rather than stripping its X', () => {
    expect(KRAKEN_PAIRS.get('XXMRZUSD')).toEqual({ base: 'XMR', quote: 'USD' });
    for (const [id, altname, wsname] of KRAKEN_PAIR_ROWS) {
      expect(KRAKEN_PAIRS.get(id)).toEqual(KRAKEN_PAIRS.get(altname));
      expect(KRAKEN_PAIRS.get(id)).toEqual(KRAKEN_PAIRS.get(wsname));
    }
  });
});
