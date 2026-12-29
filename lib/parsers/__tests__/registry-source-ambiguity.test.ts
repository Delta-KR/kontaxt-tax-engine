import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { detectFileSource } from '@/lib/exchanges/file-source-detection';
import { parsers, findParser, parseFile, parseFileAs } from '../registry';
const fixture = (name: string) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');
const binance = () => fixture('binance-spot-sample.csv');

describe('source evidence cannot force or ambiguously select an economic parser', () => {
  it.each([
    ['binance', 'binance-spot-sample.csv'], ['bitget', 'bitget-spot-sample.csv'],
    ['bybit', 'bybit-spot-sample.csv'], ['kraken', 'kraken/trades-spec-synthetic.csv'],
  ])('keeps native CSV signature parity with registered %s parser', (id, name) => {
    const sample = fixture(name);
    expect(parsers.filter(parser => parser.canParse('generic.csv', sample)).map(parser => parser.exchangeId)).toEqual([id]);
    expect(detectFileSource({ filename: 'generic.csv', sample }).evidence).toContainEqual(expect.objectContaining({ kind: 'native-header', exchangeId: id }));
    expect(findParser('generic.csv', sample)?.exchangeId).toBe(id);
  });
  it('does not select the first of multiple complete parser signatures', async () => {
    const sample = [...new Set([...binance().split('\n')[0].split(','), ...fixture('bybit-spot-sample.csv').split('\n')[0].split(',')])].join(',');
    expect(parsers.filter(parser => parser.canParse('generic.csv', sample))).toHaveLength(2);
    expect(findParser('generic.csv', sample)).toBeUndefined();
    for (const run of [parseFile(new File([sample], 'generic.csv')), parseFileAs(new File([sample], 'generic.csv'), 'binance')])
      await expect(run).rejects.toMatchObject({ name: 'UnsupportedFileError', kind: 'wrong_export' });
  });
  it.each(['Gate.csv', 'Binance.US.csv', 'Binance-TR.csv', 'KuCoin-to-Binance.csv'])('blocks native Binance content conflicting with %s on automatic and forced paths', async filename => {
    const file = new File([binance()], filename);
    expect(findParser(filename, binance())).toBeUndefined();
    await expect(parseFile(file)).rejects.toMatchObject({ name: 'UnsupportedFileError', kind: 'wrong_export' });
    await expect(parseFileAs(file, 'binance')).rejects.toMatchObject({ name: 'UnsupportedFileError', kind: 'wrong_export' });
  });
  it('blocks conflicting explicit source columns in automatic and forced parsing', async () => {
    const text = binance().trim().split('\n').map((line, index) => index === 0 ? `Exchange,${line}` : `Gate,${line}`).join('\n');
    await expect(parseFile(new File([text], 'generic.csv'))).rejects.toMatchObject({ kind: 'wrong_export' });
    await expect(parseFileAs(new File([text], 'generic.csv'), 'binance')).rejects.toMatchObject({ kind: 'wrong_export' });
  });
  it.each(['', 'Unknown Exchange'])('does not let native retry bypass an unresolved explicit source value %j', value => {
    const text = binance().trim().split('\n').map((line, index) => index === 0 ? `Exchange,${line}` : `${value},${line}`).join('\n');
    expect(findParser('generic.csv', text)).toBeUndefined();
    return expect(parseFileAs(new File([text], 'generic.csv'), 'binance')).rejects.toMatchObject({ kind: 'wrong_export' });
  });
  it('does not turn filename recognition or Bitfinex source-only recognition into a native parser', () => {
    expect(findParser('Gate.csv', 'Time,Asset,Qty\nnow,BTC,1')).toBeUndefined();
    expect(findParser('Bitfinex.csv', '#,PAIR,AMOUNT,PRICE,FEE,FEE CURRENCY,DATE,ORDER ID')).toBeUndefined();
  });
  it('keeps neutral renamed files and fixes detection for a header beyond the old 1KB sniff', async () => {
    expect(await parseFileAs(new File([binance()], 'renamed-anything.csv'), 'binance')).toHaveLength(3);
    const text = binance().trim().split('\n').map((line, index) => index === 0 ? `${Array.from({ length: 10 }, (_, i) => `${'Metadata'.repeat(13)}${i}`).join(',')},${line}` : `${Array.from({ length: 10 }, () => 'value').join(',')},${line}`).join('\n');
    expect(text.split('\n')[0].length).toBeGreaterThan(1024);
    expect(await parseFile(new File([text], 'generic.csv'))).toHaveLength(3);
  });
  it('does not let more than 64 header columns hide mixed native signatures from a forced parser', async () => {
    const sample = [...new Set([...binance().split('\n')[0].split(','), ...fixture('bybit-spot-sample.csv').split('\n')[0].split(',')]), ...Array.from({ length: 65 }, (_, i) => `Extra ${i}`)].join(',');
    expect(detectFileSource({ filename: 'generic.csv', sample }).reason).toBe('sample-limit-exceeded');
    await expect(parseFileAs(new File([sample], 'generic.csv'), 'binance')).rejects.toMatchObject({ kind: 'wrong_export' });
  });
  it('keeps unrelated native metadata beyond mapped column limits while validating declared source', async () => {
    const text = binance().trim().split('\n').map((line, i) => `${line},${Array.from({ length: 65 }, (_, j) => i === 0 ? `Extra ${j}` : 'metadata').join(',')},${i === 0 ? 'Exchange' : 'Binance'}`).join('\n');
    expect(await parseFile(new File([text], 'generic.csv'))).toHaveLength(3);
    expect(await parseFileAs(new File([text], 'generic.csv'), 'binance')).toHaveLength(3);
  });
  it('fully inspects a source header beyond the byte prefix on the forced path', async () => {
    const text = binance().trim().split('\n').map((line, i) => `${line},${i === 0 ? 'Extra'.repeat(17_000) : 'metadata'},${i === 0 ? 'Exchange' : 'Gate'}`).join('\n');
    await expect(parseFileAs(new File([text], 'generic.csv'), 'binance')).rejects.toMatchObject({ kind: 'wrong_export' });
  });


});
