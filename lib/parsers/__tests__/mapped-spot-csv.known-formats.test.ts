import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import Papa from 'papaparse';
import { describe, expect, it } from 'vitest';
import { getSpotExchange, isSupportedSpotExchangeId } from '@/lib/exchanges/spot-catalog';
import { detectFileSource, nativeFileHeaderEvidence } from '@/lib/exchanges/file-source-detection';
import { analyzeMappedSpotCsv } from '../mapped-spot-csv.analysis';
import { parseMappedSpotCsv } from '../mapped-spot-csv';
import { mappedSpotCsvConfigSchema, readMappedSpotCsvRows, type MappedSpotCsvConfig } from '../mapped-spot-csv.types';
import { CONFIRMED_CSV_FORMATS, FORMAT_ID_PATTERN, MAX_FORMAT_ID_LENGTH, confirmedFormatKey } from '../mapped-spot-csv.confirmed-formats';
import { KNOWN_CSV_FORMATS, KNOWN_FORMAT_COLUMNS, findKnownCsvFormat, type KnownCsvFormat } from '../mapped-spot-csv.known-formats';

// Production entries keep their synthetic fixtures here: <id>.csv and <id>.expected.json.
const FIXTURES = fileURLToPath(new URL('./fixtures/known-csv-formats/', import.meta.url));
type Expected = { userInput: Partial<MappedSpotCsvConfig>; transactions: Record<string, unknown>[] };
type Fixture = { csv: string; expected: Expected };
type Registered = { exchangeId: string; delimiter: string; headers: readonly string[] };
const isDate = (value: string) => /^\d{4}-\d{2}-\d{2}$/.test(value) && new Date(`${value}T00:00:00Z`).toISOString().startsWith(value);
const PHONE = /\+\d{1,3}[ -]?\d{2,}|\b0\d{1,2}[ -]?\d{3,4}[ -]?\d{4}\b/;
const sameHeaders = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((header, index) => header === b[index]);
// Never filled from public material: the file shows these, or the user picks them.
const NEVER_KNOWN = ['timezone', 'sideValues', 'pair', 'columns.total', 'columns.base', 'columns.quote', 'timestampFormat', 'feeFormat', 'amountFormat', 'constants'];

function roundtrips(format: KnownCsvFormat, registry: readonly KnownCsvFormat[], { csv, expected }: Fixture): boolean {
  try {
    const analysis = analyzeMappedSpotCsv(csv, undefined, { exchangeId: format.exchangeId, confirmedFormats: [], knownFormats: registry });
    if (analysis.delimiter !== format.delimiter || analysis.knownFormat?.status !== 'applied' || analysis.knownFormat.id !== confirmedFormatKey(format)) return false;
    // A named spot-row filter is suggested as written, with its row counts, and only then.
    if (!isDeepStrictEqual(analysis.suggestions.rowFilter, format.rowFilter)) return false;
    if (format.rowFilter && analysis.knownFormat.rowFilter?.kept !== expected.transactions.length) return false;
    if (analysis.evidence.some(entry => entry.source === 'known-format' && NEVER_KNOWN.some(field => entry.field === field || entry.field.startsWith(`${field}.`)))) return false;
    // The user adds only what is still blank; a fixture never overrides a suggested column.
    const { columns: added = {}, ...rest } = expected.userInput;
    if (Object.keys(added).some(key => key in analysis.suggestions.columns)) return false;
    const config = mappedSpotCsvConfigSchema.parse({ exchangeId: format.exchangeId, delimiter: analysis.delimiter, ...analysis.suggestions, ...rest,
      columns: { ...analysis.suggestions.columns, ...added } });
    const rows = parseMappedSpotCsv(csv, { ...config, exchangeName: getSpotExchange(format.exchangeId)!.exportName }, { sourceFilename: `${format.id}.csv` });
    return isDeepStrictEqual(rows.map(tx => ({ type: tx.type, coin: tx.coin, quoteCurrency: tx.quoteCurrency, amount: tx.amount, pricePerUnit: tx.pricePerUnit,
      total: tx.total, fee: tx.fee, feeCurrency: tx.feeCurrency, date: tx.date.toISOString(), ...(tx.source?.tradeId && { tradeId: tx.source.tradeId }) })), expected.transactions);
  } catch { return false; }
}
/** Every rule a known entry must meet. Each problem code names the rule; an empty list passes. */
function knownFormatProblems(format: KnownCsvFormat, registry: readonly KnownCsvFormat[], confirmed: readonly Registered[], fixture: Fixture | undefined, today: string): string[] {
  const problems = new Set<string>();
  const flag = (code: string, failed: unknown) => { if (failed) problems.add(code); };
  const key = confirmedFormatKey(format), others: Registered[] = [...registry.filter(other => other !== format), ...confirmed], { headers } = format;
  flag('id', !FORMAT_ID_PATTERN.test(key) || key.length > MAX_FORMAT_ID_LENGTH);
  flag('duplicate-id', [...registry.filter(other => other !== format), ...CONFIRMED_CSV_FORMATS].some(other => other.id === format.id));
  // Across both registries: one key, and one exchange per header row, since a header row routes an upload.
  flag('duplicate-key', others.some(other => other.exchangeId === format.exchangeId && other.delimiter === format.delimiter && sameHeaders(other.headers, headers)));
  flag('shared-headers', others.some(other => other.exchangeId !== format.exchangeId && sameHeaders(other.headers, headers)));
  const exchange = getSpotExchange(format.exchangeId);
  flag('exchange', !isSupportedSpotExchangeId(format.exchangeId) || exchange?.file.mode !== 'mapped_csv');
  let readable = false;
  try { readable = sameHeaders(readMappedSpotCsvRows(Papa.unparse([[...headers]], { delimiter: format.delimiter }), format.delimiter).headers, headers); } catch { /* flagged below */ }
  flag('headers', !readable || headers.length > 64 || new Set(headers).size !== headers.length || headers.some(header => header !== header.trim() || header !== header.normalize('NFC')));
  flag('native-signature', nativeFileHeaderEvidence(headers).length);
  flag('filename', detectFileSource({ filename: `${format.id}.csv`, sample: '' }).candidates.some(id => id !== format.exchangeId));
  const columns = Object.entries(format.columns);
  flag('allowlist', columns.some(([field]) => !(KNOWN_FORMAT_COLUMNS as readonly string[]).includes(field)) || Object.keys(format).some(field =>
    !['id', 'version', 'exchangeId', 'delimiter', 'headers', 'columns', 'rowFilter', 'basis', 'sources', 'checkedAt'].includes(field)));
  const mapped = columns.map(([, column]) => column);
  flag('columns', mapped.some(column => !column || !headers.includes(column)) || new Set(mapped).size !== mapped.length);
  // A spot-row filter names an unmapped header and one exact value the schema accepts.
  const filter = format.rowFilter;
  flag('row-filter', filter !== undefined && (!filter || Object.keys(filter).some(key => key !== 'column' && key !== 'value')
    || !headers.includes(filter.column) || mapped.includes(filter.column) || typeof filter.value !== 'string' || !filter.value
    || filter.value !== filter.value.trim() || filter.value.length > 128 || /[\u0000-\u001f]/.test(filter.value)));
  const fields = [...columns.map(([field]) => `columns.${field}`), ...(filter ? ['rowFilter'] : [])];
  flag('basis', fields.some(field => !format.basis[field as keyof KnownCsvFormat['basis']]?.trim()) || Object.keys(format.basis).some(field => !fields.includes(field)));
  // One exchange template, or public sources from at least two different repositories or sites.
  const repos = new Set(format.sources.filter(source => source.kind !== 'exchange-template').map(source => source.reference.split('/').slice(0, 5).join('/')));
  flag('sources', !format.sources.some(source => source.kind === 'exchange-template') && (format.sources.length < 2 || repos.size < 2));
  flag('source-reference', format.sources.some(source => source.kind === 'exchange-template'
    ? !/^EVID-\d{8}-\d{2}$/.test(source.reference) : !/^https:\/\/\S+$/.test(source.reference)));
  flag('dates', !isDate(format.checkedAt) || format.checkedAt > today || format.sources.some(source => !isDate(source.seen) || source.seen > format.checkedAt));
  // Every field ships in the browser bundle.
  const texts = [...Object.values(format.basis), ...format.sources.map(source => source.reference), filter?.value].filter((text): text is string => typeof text === 'string');
  flag('public-data', texts.some(text => text.includes('@') || /http:\/\//i.test(text) || PHONE.test(text)));
  if (!fixture) problems.add('fixture');
  else {
    const records = Papa.parse<string[]>(fixture.csv.replace(/^﻿/, ''), { delimiter: format.delimiter, skipEmptyLines: true }).data;
    flag('fixture', !sameHeaders(records[0]?.map(cell => cell.trim()) ?? [], headers) || records.length < 8);
    flag('roundtrip', !roundtrips(format, registry, fixture));
  }
  return [...problems].sort();
}
function readFixture(id: string): Fixture | undefined {
  const csv = `${FIXTURES}${id}.csv`, expected = `${FIXTURES}${id}.expected.json`;
  return existsSync(csv) && existsSync(expected) ? { csv: readFileSync(csv, 'utf8'), expected: JSON.parse(readFileSync(expected, 'utf8')) } : undefined;
}

describe('production known CSV formats', () => {
  it('production registry entries satisfy the known-format contract', () => {
    const today = new Date().toISOString().slice(0, 10);
    expect(Object.isFrozen(KNOWN_CSV_FORMATS)).toBe(true);
    for (const format of KNOWN_CSV_FORMATS) {
      expect({ id: format.id, problems: knownFormatProblems(format, KNOWN_CSV_FORMATS, CONFIRMED_CSV_FORMATS, readFixture(format.id), today) }).toEqual({ id: format.id, problems: [] });
    }
    const owned = new Set(KNOWN_CSV_FORMATS.flatMap(format => [`${format.id}.csv`, `${format.id}.expected.json`]));
    expect((existsSync(FIXTURES) ? readdirSync(FIXTURES) : []).filter(name => name !== '.keep' && !owned.has(name))).toEqual([]);
  });

  it('keeps the registry a pure data module with type-only imports', () => {
    const source = readFileSync(fileURLToPath(new URL('../mapped-spot-csv.known-formats.ts', import.meta.url)), 'utf8');
    const imports = source.split('\n').filter(line => /^\s*(?:import|export)\b.*\bfrom\b|^\s*import\s*\(|\brequire\s*\(/.test(line));
    expect(imports.length).toBeGreaterThan(0);
    expect(imports.filter(line => !/^import type /.test(line))).toEqual([]);
  });

  it('never lists timezone, side values, pair, total or currency columns as fillable', () => {
    expect([...KNOWN_FORMAT_COLUMNS].sort()).toEqual(['amount', 'fee', 'feeCurrency', 'orderId', 'price', 'side', 'timestamp', 'tradeId']);
  });

  it('names a spot-row filter only for the entries whose sources state it', () => {
    expect(Object.fromEntries(KNOWN_CSV_FORMATS.filter(format => format.rowFilter).map(format => [format.id, format.rowFilter]))).toEqual({
      'bitstamp-transactions': { column: 'Type', value: 'Market' }, 'binance-us-transactions': { column: 'Category', value: 'Spot Trading' },
      'bitbank-spot-trades': { column: '現物/信用', value: '現物' },
    });
  });
});

describe('contract helper rejects malformed known entries', () => {
  const today = '2026-11-05';
  const base = KNOWN_CSV_FORMATS.find(format => format.id === 'bitstamp-transactions')!;
  const fixture = readFixture(base.id)!;
  const entry = (patch: Partial<KnownCsvFormat>) => ({ ...base, ...patch }) as KnownCsvFormat;
  it('accepts the production Bitstamp entry on its own', () => {
    expect(knownFormatProblems(base, [base], [], fixture, today)).toEqual([]);
  });
  it.each<[string, () => { format: KnownCsvFormat; registry?: KnownCsvFormat[]; confirmed?: Registered[]; fixture?: Fixture | null }, string]>([
    ['a total column smuggled in by a cast', () => ({ format: entry({ columns: { ...base.columns, total: 'Value' } as KnownCsvFormat['columns'], basis: { ...base.basis, 'columns.total': '총액' } as KnownCsvFormat['basis'] }) }), 'allowlist'],
    ['an extra preset key', () => ({ format: { ...base, timezone: 'UTC' } as unknown as KnownCsvFormat }), 'allowlist'],
    ['a column without a note', () => ({ format: entry({ basis: { ...base.basis, 'columns.price': ' ' } }) }), 'basis'],
    ['a preset column missing from the headers', () => ({ format: entry({ columns: { ...base.columns, price: 'Price' } }) }), 'columns'],
    ['one public source', () => ({ format: entry({ sources: base.sources.slice(0, 1) }) }), 'sources'],
    ['two files in one repository', () => ({ format: entry({ sources: [base.sources[0], { ...base.sources[0], reference: 'https://github.com/BittyTax/BittyTax/blob/master/src/x.py' }] }) }), 'sources'],
    ['an exchange template without an opaque id', () => ({ format: entry({ sources: [{ kind: 'exchange-template', reference: 'https://example.com/template.csv', seen: '2026-10-28' }] }) }), 'source-reference'],
    ['a plain http source', () => ({ format: entry({ sources: [...base.sources, { kind: 'public-guide', reference: 'http://example.com/guide', seen: '2026-10-01' }] }) }), 'source-reference'],
    ['a source seen after the check', () => ({ format: entry({ sources: [...base.sources.slice(1), { ...base.sources[0], seen: '2026-11-06' }] }) }), 'dates'],
    ['the same header row as a confirmed entry under another exchange', () => ({ format: base, confirmed: [{ exchangeId: 'okx', delimiter: ',', headers: base.headers }] }), 'shared-headers'],
    ['the same key as a confirmed entry', () => ({ format: base, confirmed: [{ exchangeId: base.exchangeId, delimiter: ',', headers: base.headers }] }), 'duplicate-key'],
    ['an exchange with a native parser', () => ({ format: entry({ exchangeId: 'binance' }) }), 'exchange'],
    ['a missing fixture', () => ({ format: base, fixture: null }), 'fixture'],
    ['a row filter on a mapped column', () => ({ format: entry({ rowFilter: { column: 'Subtype', value: 'Buy' } }) }), 'row-filter'],
    ['a row filter on a column the headers lack', () => ({ format: entry({ rowFilter: { column: 'Kind', value: 'Market' } }) }), 'row-filter'],
    ['a row filter with an empty value', () => ({ format: entry({ rowFilter: { column: 'Type', value: '' } }) }), 'row-filter'],
    ['a row filter value with padding', () => ({ format: entry({ rowFilter: { column: 'Type', value: ' Market' } }) }), 'row-filter'],
    ['a row filter without a note', () => ({ format: entry({ basis: { ...base.basis, rowFilter: undefined } }) }), 'basis'],
    ['a row filter note without a filter', () => ({ format: entry({ rowFilter: undefined }) }), 'basis'],
    ['a fixture whose rows lack the filter value', () => ({ format: entry({ rowFilter: { column: 'Type', value: 'Limit' } }) }), 'roundtrip'],
    ['a fixture that overrides a suggested column', () => ({ format: base, fixture: { ...fixture, expected: { ...fixture.expected, userInput: { ...fixture.expected.userInput, columns: { price: 'Rate' } } } } }), 'roundtrip'],
  ])('rejects %s', (_name, build, code) => {
    const { format, registry = [format], confirmed = [], fixture: given } = build();
    expect(knownFormatProblems(format, registry, confirmed, given === null ? undefined : given ?? fixture, today)).toContain(code);
  });
});

describe('findKnownCsvFormat matches only exact exchange, delimiter and ordered headers', () => {
  const format = KNOWN_CSV_FORMATS.find(entry => entry.id === 'bitstamp-transactions')!;
  it('finds the exact entry and nothing for near misses', () => {
    expect(findKnownCsvFormat('bitstamp', [...format.headers], ',')).toBe(format);
    expect(findKnownCsvFormat('bitstamp', [...format.headers, 'Note'], ',')).toBeUndefined();
    expect(findKnownCsvFormat('bitstamp', format.headers.map(header => header.toLowerCase()), ',')).toBeUndefined();
    expect(findKnownCsvFormat('bitstamp', [...format.headers], ';')).toBeUndefined();
    expect(findKnownCsvFormat('kraken', [...format.headers], ',')).toBeUndefined();
    expect(findKnownCsvFormat('bitstamp', [...format.headers], ',', [format, { ...format, id: 'bitstamp-copy' }])).toBeUndefined();
  });
});
