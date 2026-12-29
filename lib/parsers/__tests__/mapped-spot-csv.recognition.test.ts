import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import Papa from 'papaparse';
import { describe, expect, it } from 'vitest';
import { CONFIRMED_CSV_FORMATS } from '../mapped-spot-csv.confirmed-formats';
import { KNOWN_CSV_FORMATS } from '../mapped-spot-csv.known-formats';
import { recognizeCsvFormatExchanges } from '../mapped-spot-csv.recognition';

const fixture = (dir: string, id: string) => readFileSync(fileURLToPath(new URL(`./fixtures/${dir}/${id}.csv`, import.meta.url)), 'utf8');

describe('recognizeCsvFormatExchanges reads the header row as the mapped parser does', () => {
  it.each([
    ...CONFIRMED_CSV_FORMATS.map(format => ['confirmed-csv-formats', format.id, format.exchangeId] as const),
    ...KNOWN_CSV_FORMATS.map(format => ['known-csv-formats', format.id, format.exchangeId] as const),
  ])('recognizes the %s fixture %s as %s', (dir, id, exchangeId) => {
    expect(recognizeCsvFormatExchanges(fixture(dir, id))).toEqual([exchangeId]);
  });

  const headers = [...KNOWN_CSV_FORMATS.find(format => format.id === 'bitstamp-transactions')!.headers];
  it.each([
    ['an extra column', [...headers, 'Note']],
    ['a missing column', headers.slice(1)],
    ['reordered columns', [headers[1], headers[0], ...headers.slice(2)]],
    ['another case', headers.map(header => header.toUpperCase())],
  ])('recognizes nothing for %s', (_name, row) => {
    expect(recognizeCsvFormatExchanges(Papa.unparse([row, row.map(() => 'x')]))).toEqual([]);
  });

  it('accepts a BOM and CRLF, and refuses another delimiter, an NFD header or an unreadable sample', () => {
    expect(recognizeCsvFormatExchanges(`﻿${headers.join(',')}\r\n`)).toEqual(['bitstamp']);
    expect(recognizeCsvFormatExchanges(headers.join(';'))).toEqual([]);
    const bitbank = KNOWN_CSV_FORMATS.find(format => format.id === 'bitbank-spot-trades')!.headers;
    expect(recognizeCsvFormatExchanges(bitbank.join(','))).toEqual(['bitbank']);
    expect(recognizeCsvFormatExchanges(bitbank.map(header => header.normalize('NFD')).join(','))).toEqual(bitbank.some(header => header !== header.normalize('NFD')) ? [] : ['bitbank']);
    expect(recognizeCsvFormatExchanges(`${headers.join(',')}\n"unterminated`)).toEqual([]);
    expect(recognizeCsvFormatExchanges('')).toEqual([]);
  });

  it('returns every exchange whose registered row matches, so routing can refuse the ambiguity', () => {
    const formats = [{ exchangeId: 'gate' as const, delimiter: ',' as const, headers: ['A', 'B'] }, { exchangeId: 'okx' as const, delimiter: ',' as const, headers: ['A', 'B'] }];
    expect(recognizeCsvFormatExchanges('A,B\n1,2', formats).sort()).toEqual(['gate', 'okx']);
  });
});
