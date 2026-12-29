import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import Papa from 'papaparse';
import { describe, expect, it } from 'vitest';
import { detectFileSource, readFileSourceSample } from '@/lib/exchanges/file-source-detection';
import { parseFile, parseFileAs } from '../registry';

const providers = ['binance', 'bitget'] as const;
type Provider = typeof providers[number];
const modes = ['auto', 'forced'] as const;
const aliases = { binance: ['Binance', 'binance', '바이낸스'], bitget: ['Bitget', 'bitget', '비트겟'] };
function fixture(provider: Provider) {
  const original = readFileSync(resolve(import.meta.dirname, `fixtures/${provider}-spot-sample.csv`), 'utf8');
  const [headers, first] = Papa.parse<string[]>(original, { skipEmptyLines: true }).data;
  return { headers, first };
}
function nativeRows(provider: Provider, count = 300, memo = 'original') {
  const { headers, first } = fixture(provider);
  return {
    headers: [...headers, 'Trade ID', 'Order ID', 'Memo', 'Exchange'],
    rows: Array.from({ length: count }, (_, index) => [...first, `fill-${index + 1}`, `order-${index + 1}`, memo, aliases[provider][index % 3]]),
  };
}
function nativeFile(provider: Provider, values: ReturnType<typeof nativeRows>) {
  return new File([Papa.unparse([values.headers, ...values.rows])], `${provider}-trade-history.csv`, { type: 'text/csv' });
}
function parse(file: File, provider: Provider, mode: typeof modes[number]) {
  return mode === 'auto' ? parseFile(file) : parseFileAs(file, provider);
}

describe.each(providers)('%s full-file source identity after bounded detection', (provider) => {
  it.each(modes)('keeps all 300 valid native fills and catalog aliases through %s parsing', async (mode) => {
    const file = nativeFile(provider, nativeRows(provider));
    const sample = await readFileSourceSample(file);
    expect(sample.trim().split(/\r?\n/)).toHaveLength(256);
    const rows = await parse(file, provider, mode);
    expect(rows).toHaveLength(300);
    expect(new Set(rows.map((row) => row.source?.tradeId)).size).toBe(300);
    expect(rows.at(-1)?.source?.tradeId).toBe('fill-300');
  });

  for (const mode of modes) {
    it.each(['Gate', '', 'unknown', '   '])(`rejects a final source %j beyond 256 records through ${mode}`, async (lastSource) => {
      const values = nativeRows(provider);
      values.rows[299][values.headers.length - 1] = lastSource;
      const file = nativeFile(provider, values);
      const sample = await readFileSourceSample(file);
      expect(file.size).toBeLessThan(65_536);
      expect(sample.trim().split(/\r?\n/)).toHaveLength(256);
      expect(detectFileSource({ filename: file.name, sample })).toMatchObject({ status: 'identified', exchangeId: provider });
      await expect(parse(file, provider, mode)).rejects.toMatchObject({ name: 'UnsupportedFileError' });
    });

    it(`rejects a final mismatched source beyond 64 KiB through ${mode}`, async () => {
      const values = nativeRows(provider, 300, 'original '.repeat(100));
      values.rows[299][values.headers.length - 1] = 'Gate';
      const file = nativeFile(provider, values);
      const sample = await readFileSourceSample(file);
      expect(file.size).toBeGreaterThan(65_536);
      expect(sample).not.toContain('Gate');
      expect(detectFileSource({ filename: file.name, sample })).toMatchObject({ status: 'identified', exchangeId: provider });
      await expect(parse(file, provider, mode)).rejects.toMatchObject({ name: 'UnsupportedFileError' });
    });

    it(`preserves valid quoted multiline cells while rejecting a later source conflict through ${mode}`, async () => {
      const values = nativeRows(provider, 300, 'original\ncontinued, with "quotes"');
      expect(await parse(nativeFile(provider, values), provider, mode)).toHaveLength(300);
      values.rows[299][values.headers.length - 1] = 'Gate';
      await expect(parse(nativeFile(provider, values), provider, mode)).rejects.toMatchObject({ name: 'UnsupportedFileError' });
    });

    it.each(['missing', 'extra'])(`rejects late %s cells instead of shifting source columns through ${mode}`, async (kind) => {
      const values = nativeRows(provider);
      if (kind === 'missing') values.rows[299].pop();
      else values.rows[299].push('extra');
      await expect(parse(nativeFile(provider, values), provider, mode)).rejects.toMatchObject({ name: 'UnsupportedFileError' });
    });

    it.each(['bare"quote', '"closed"tail', '"unterminated'])(`rejects a late malformed quote %j through ${mode}`, async (memo) => {
      const values = nativeRows(provider);
      const last = values.rows.pop()!;
      last[values.headers.indexOf('Memo')] = memo;
      const text = `${Papa.unparse([values.headers, ...values.rows])}\r\n${last.join(',')}`;
      const file = new File([text], `${provider}-trade-history.csv`, { type: 'text/csv' });
      await expect(parse(file, provider, mode)).rejects.toMatchObject({ name: 'UnsupportedFileError' });
    });

    it(`checks all declared source columns through ${mode}`, async () => {
      const values = nativeRows(provider);
      values.headers.push('source_exchange');
      values.rows.forEach((row) => row.push(aliases[provider][0]));
      expect(await parse(nativeFile(provider, values), provider, mode)).toHaveLength(300);
      values.rows[299][values.headers.length - 1] = 'Gate';
      await expect(parse(nativeFile(provider, values), provider, mode)).rejects.toMatchObject({ name: 'UnsupportedFileError' });
    });

    it.each(['source id', 'source_id', 'sourceId', 'sourceAsset'])(`does not reinterpret %s as the exchange through ${mode}`, async (header) => {
      const values = nativeRows(provider);
      values.headers[values.headers.length - 1] = header;
      values.rows.forEach((row) => { row[row.length - 1] = 'coinw:account:trade-123'; });
      expect(await parse(nativeFile(provider, values), provider, mode)).toHaveLength(300);
    });
  }
});
