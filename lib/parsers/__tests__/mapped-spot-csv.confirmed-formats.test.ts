import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import Papa from 'papaparse';
import { describe, expect, it } from 'vitest';
import { getSpotExchange, isSupportedSpotExchangeId } from '@/lib/exchanges/spot-catalog';
import { detectFileSource, nativeFileHeaderEvidence } from '@/lib/exchanges/file-source-detection';
import { analyzeMappedSpotCsv } from '../mapped-spot-csv.analysis';
import { parseMappedSpotCsv } from '../mapped-spot-csv';
import { mappedSpotCsvConfigSchema, readMappedSpotCsvRows } from '../mapped-spot-csv.types';
import {
  CONFIRMED_CSV_FORMATS, FORMAT_ID_PATTERN, MAX_FORMAT_ID_LENGTH, SPEC_STATEMENT_FIELDS,
  confirmedFormatKey, findConfirmedCsvFormat, type ConfirmedCsvFormat,
} from '../mapped-spot-csv.confirmed-formats';
import { SYNTHETIC_HEADERS, syntheticCsv, syntheticExpected, syntheticFormat } from './confirmed-csv-format-fixtures';

// Production entries keep their synthetic fixtures here: <id>.csv and <id>.expected.json.
const FIXTURES = fileURLToPath(new URL('./fixtures/confirmed-csv-formats/', import.meta.url));
type Fixture = { csv: string; expected: ReturnType<typeof syntheticExpected> };
const isDate = (value: string) => /^\d{4}-\d{2}-\d{2}$/.test(value) && new Date(`${value}T00:00:00Z`).toISOString().startsWith(value);
const PHONE = /\+\d{1,3}[ -]?\d{2,}|\b0\d{1,2}[ -]?\d{3,4}[ -]?\d{4}\b/;
const sameHeaders = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((header, index) => header === b[index]);
function presetFields(format: ConfirmedCsvFormat): string[] {
  const { columns = {}, ...rest } = format.preset;
  return [...Object.keys(columns).map(key => `columns.${key}`), ...Object.keys(rest)];
}
function roundtrips(format: ConfirmedCsvFormat, registry: readonly ConfirmedCsvFormat[], { csv, expected }: Fixture): boolean {
  try {
    const analysis = analyzeMappedSpotCsv(csv, undefined, { exchangeId: format.exchangeId, confirmedFormats: registry });
    if (analysis.delimiter !== format.delimiter || analysis.confirmedFormat?.status !== 'applied' || analysis.confirmedFormat.id !== confirmedFormatKey(format)) return false;
    const config = mappedSpotCsvConfigSchema.parse({ exchangeId: format.exchangeId, delimiter: analysis.delimiter, ...analysis.suggestions, ...expected.userInput });
    const rows = parseMappedSpotCsv(csv, { ...config, exchangeName: getSpotExchange(format.exchangeId)!.exportName }, { sourceFilename: `${format.id}.csv` });
    return isDeepStrictEqual(rows.map(tx => ({ type: tx.type, coin: tx.coin, quoteCurrency: tx.quoteCurrency, amount: tx.amount, pricePerUnit: tx.pricePerUnit,
      total: tx.total, fee: tx.fee, feeCurrency: tx.feeCurrency, date: tx.date.toISOString(), ...(tx.source?.tradeId && { tradeId: tx.source.tradeId }) })), expected.transactions);
  } catch { return false; }
}
/** Every rule a registry entry must meet. Each problem code names the rule; an empty list passes. */
function confirmedFormatProblems(format: ConfirmedCsvFormat, registry: readonly ConfirmedCsvFormat[], fixture: Fixture | undefined, today: string): string[] {
  const problems = new Set<string>();
  const flag = (code: string, failed: unknown) => { if (failed) problems.add(code); };
  const key = confirmedFormatKey(format), others = registry.filter(other => other !== format), { headers } = format;
  flag('id', !FORMAT_ID_PATTERN.test(key) || key.length > MAX_FORMAT_ID_LENGTH);
  flag('duplicate-id', others.some(other => other.id === format.id));
  flag('duplicate-key', others.some(other => other.exchangeId === format.exchangeId && other.delimiter === format.delimiter && sameHeaders(other.headers, headers)));
  flag('shared-headers', others.some(other => other.exchangeId !== format.exchangeId && sameHeaders(other.headers, headers)));
  const exchange = getSpotExchange(format.exchangeId);
  flag('exchange', !isSupportedSpotExchangeId(format.exchangeId) || exchange?.file.mode !== 'mapped_csv');
  let readable = false;
  try { readable = sameHeaders(readMappedSpotCsvRows(Papa.unparse([[...headers]], { delimiter: format.delimiter }), format.delimiter).headers, headers); } catch { /* flagged below */ }
  flag('headers', !readable || headers.length > 64 || new Set(headers).size !== headers.length || headers.some(header => header !== header.trim() || header !== header.normalize('NFC')));
  flag('native-signature', nativeFileHeaderEvidence(headers).length);
  flag('filename', detectFileSource({ filename: `${format.id}.csv`, sample: '' }).candidates.some(id => id !== format.exchangeId));
  const { columns = {}, timestampFormat, timezone, sideValues, feeFormat, amountFormat, pair } = format.preset;
  // The quote column may also hold the fee currency, as the schema allows.
  const mapped = [...Object.entries(columns).flatMap(([field, column]) => field === 'feeCurrency' && column === columns.quote ? [] : [column]), ...(pair ? [pair.column] : [])];
  flag('columns', mapped.some(column => !column || !headers.includes(column)) || new Set(mapped).size !== mapped.length);
  const fields = presetFields(format);
  flag('basis', fields.some(field => !format.basis[field as keyof typeof format.basis]?.note.trim()) || Object.keys(format.basis).some(field => !fields.includes(field)));
  flag('spec-statement', SPEC_STATEMENT_FIELDS.some(field => fields.includes(field) && format.basis[field]?.kind !== 'spec-statement'));
  flag('dependency', ((timestampFormat || timezone) && !columns.timestamp) || (sideValues && !columns.side) || (feeFormat && !columns.fee) || (amountFormat && !columns.amount));
  flag('epoch-zone', timestampFormat?.startsWith('epoch_') && timezone !== 'UTC');
  flag('dates', !isDate(format.evidence.receivedAt) || !isDate(format.confirmedAt) || format.evidence.receivedAt > format.confirmedAt || format.confirmedAt > today);
  // Every field ships in the browser bundle.
  const texts = [format.evidence.title, format.evidence.reference, ...Object.values(format.basis).map(basis => basis!.note)];
  flag('public-data', !/^(?:https:\/\/\S+|EVID-\d{8}-\d{2})$/.test(format.evidence.reference) || texts.some(text => text.includes('@') || /http:\/\//i.test(text) || PHONE.test(text)));
  const labels = exchange ? [exchange.id, exchange.name, exchange.exportName, ...exchange.aliases] : [];
  flag('provider-named', !format.evidence.providerNamed && labels.some(label => format.evidence.title.toLowerCase().includes(label.toLowerCase())));
  flag('sha256', format.evidence.sha256 !== undefined && !/^[a-f0-9]{64}$/.test(format.evidence.sha256));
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

describe('production confirmed CSV formats', () => {
  it('production registry entries satisfy the confirmed-format contract', () => {
    const today = new Date().toISOString().slice(0, 10);
    expect(Object.isFrozen(CONFIRMED_CSV_FORMATS)).toBe(true);
    for (const format of CONFIRMED_CSV_FORMATS) {
      expect({ id: format.id, problems: confirmedFormatProblems(format, CONFIRMED_CSV_FORMATS, readFixture(format.id), today) }).toEqual({ id: format.id, problems: [] });
    }
    const owned = new Set(CONFIRMED_CSV_FORMATS.flatMap(format => [`${format.id}.csv`, `${format.id}.expected.json`]));
    expect((existsSync(FIXTURES) ? readdirSync(FIXTURES) : []).filter(name => name !== '.keep' && !owned.has(name))).toEqual([]);
  });

  it('keeps the registry a pure data module that a server route could import', () => {
    const source = readFileSync(fileURLToPath(new URL('../mapped-spot-csv.confirmed-formats.ts', import.meta.url)), 'utf8');
    const imports = source.split('\n').filter(line => /^\s*(?:import|export)\b.*\bfrom\b|^\s*import\s*\(|\brequire\s*\(/.test(line));
    expect(imports.length).toBeGreaterThan(0);
    expect(imports.filter(line => !/^import type /.test(line))).toEqual([]);
  });

  it('defines the stamped format id grammar once', () => {
    for (const id of ['coinone-trades@1', 'coinone.trade-history-csv@12', 'a1@9999']) expect(FORMAT_ID_PATTERN.test(id)).toBe(true);
    for (const id of ['coinone-trades', 'Coinone@1', 'x@0', 'a--b@1', ' a@1', 'a@1 ', 'a@10000', 'a@01']) expect(FORMAT_ID_PATTERN.test(id)).toBe(false);
    expect(confirmedFormatKey(syntheticFormat())).toBe('synthetic-gate-trades@1');
    expect(confirmedFormatKey(syntheticFormat()).length).toBeLessThanOrEqual(MAX_FORMAT_ID_LENGTH);
  });
});

describe('contract helper accepts the synthetic gate entry and rejects malformed entries', () => {
  const today = '2026-10-27';
  const fixture = (csv = syntheticCsv()): Fixture => ({ csv, expected: syntheticExpected() });
  const base = syntheticFormat();
  const krakenHeaders = ['txid', 'ordertxid', 'pair', 'time', 'type', 'ordertype', 'price', 'cost', 'fee', 'vol', 'margin', 'misc', 'ledgers'];
  const utcHeaders = SYNTHETIC_HEADERS.map(header => header === '체결일시' ? '체결일시 (UTC)' : header);

  it('accepts the synthetic gate entry, which is labelled as not official', () => {
    expect(base.evidence.title).toContain('공식 자료 아님');
    expect(confirmedFormatProblems(base, [base], fixture(), today)).toEqual([]);
    const named = syntheticFormat({ evidence: { ...base.evidence, title: 'Gate 제공 거래내역 샘플 CSV', providerNamed: true } });
    expect(confirmedFormatProblems(named, [named], fixture(), today)).toEqual([]);
  });

  it.each<[string, () => { format: ConfirmedCsvFormat; registry?: ConfirmedCsvFormat[]; fixture?: Fixture | null }, string]>([
    ['a duplicate id', () => ({ format: base, registry: [base, syntheticFormat({ exchangeId: 'okx', headers: [...SYNTHETIC_HEADERS].reverse() })] }), 'duplicate-id'],
    ['a duplicate exchange, delimiter and header key', () => ({ format: base, registry: [base, syntheticFormat({ id: 'synthetic-gate-copy' })] }), 'duplicate-key'],
    ['the same header row under another exchange', () => ({ format: base, registry: [base, syntheticFormat({ id: 'synthetic-okx-copy', exchangeId: 'okx' })] }), 'shared-headers'],
    ['an exchange with a native parser', () => ({ format: syntheticFormat({ exchangeId: 'binance' }) }), 'exchange'],
    ['a header row that hits a native signature', () => ({ format: syntheticFormat({ headers: krakenHeaders, preset: { columns: { timestamp: 'time', side: 'type' } },
      basis: { 'columns.timestamp': base.basis['columns.timestamp'], 'columns.side': base.basis['columns.side'] } }) }), 'native-signature'],
    ['an NFD header', () => ({ format: syntheticFormat({ headers: SYNTHETIC_HEADERS.map(header => header.normalize('NFD')) }) }), 'headers'],
    ['a preset column missing from the headers', () => ({ format: syntheticFormat({ preset: { ...base.preset, columns: { ...base.preset.columns, price: '체결단가' } } }) }), 'columns'],
    ['a preset field without a basis', () => {
      const { 'columns.price': _price, ...basis } = base.basis;
      return { format: syntheticFormat({ basis }) };
    }, 'basis'],
    ['a timezone read only off a sample', () => ({ format: syntheticFormat({ basis: { ...base.basis, timezone: { kind: 'sample-observation', note: '합성 시험 표본' } } }) }), 'spec-statement'],
    ['a gross amount read only off a sample', () => ({ format: syntheticFormat({ basis: { ...base.basis, 'columns.total': { kind: 'sample-observation', note: '합성 시험 표본' } } }) }), 'spec-statement'],
    ['a timezone without its timestamp column', () => {
      const { timestamp: _timestamp, ...columns } = base.preset.columns!;
      const { 'columns.timestamp': _basis, ...basis } = base.basis;
      return { format: syntheticFormat({ preset: { ...base.preset, columns }, basis }) };
    }, 'dependency'],
    ['an epoch format with KST', () => ({ format: syntheticFormat({ preset: { ...base.preset, timestampFormat: 'epoch_ms' } }) }), 'epoch-zone'],
    ['a KST preset on a header annotated (UTC)', () => ({
      format: syntheticFormat({ headers: utcHeaders, preset: { ...base.preset, columns: { ...base.preset.columns, timestamp: '체결일시 (UTC)' } } }),
      fixture: fixture(syntheticCsv({}, { headers: utcHeaders })),
    }), 'roundtrip'],
    ['a future confirmation date', () => ({ format: syntheticFormat({ confirmedAt: '2999-01-01' }) }), 'dates'],
    ['a confirmation before the material arrived', () => ({ format: syntheticFormat({ evidence: { ...base.evidence, receivedAt: '2026-10-21' } }) }), 'dates'],
    ['a reference containing an email address', () => ({ format: syntheticFormat({ evidence: { ...base.evidence, reference: 'someone@example.com' } }) }), 'public-data'],
    ['a plain http reference', () => ({ format: syntheticFormat({ evidence: { ...base.evidence, reference: 'http://example.com/spec' } }) }), 'public-data'],
    ['a phone number in a note', () => ({ format: syntheticFormat({ basis: { ...base.basis, timezone: { kind: 'spec-statement', note: '문의 010-1234-5678' } } }) }), 'public-data'],
    ['a title naming the exchange before it agreed', () => ({ format: syntheticFormat({ evidence: { ...base.evidence, title: 'Gate.io 제공 거래내역 샘플 CSV' } }) }), 'provider-named'],
    ['an id whose file name points to another exchange', () => ({ format: syntheticFormat({ id: 'binance-style-trades' }) }), 'filename'],
    ['an id outside the format id grammar', () => ({ format: syntheticFormat({ id: 'Synthetic_Gate' }) }), 'id'],
    ['a malformed sha256', () => ({ format: syntheticFormat({ evidence: { ...base.evidence, sha256: 'abc' } }) }), 'sha256'],
    ['an amount format without its amount column', () => {
      const { amount: _amount, ...columns } = base.preset.columns!;
      const { 'columns.amount': _basis, ...basis } = base.basis;
      return { format: syntheticFormat({ preset: { ...base.preset, columns, amountFormat: 'amount-currency' }, basis: { ...basis, amountFormat: { kind: 'sample-observation', note: '합성 시험 표본' } } }) };
    }, 'dependency'],
    ['one column under two fields other than quote and fee currency', () => ({
      format: syntheticFormat({ preset: { ...base.preset, columns: { ...base.preset.columns, orderId: '체결번호' } }, basis: { ...base.basis, 'columns.orderId': { kind: 'sample-observation', note: '합성 시험 열 이름' } } }),
    }), 'columns'],
    ['a missing fixture', () => ({ format: base, fixture: null }), 'fixture'],
    ['a fixture shorter than seven data rows', () => ({ format: base, fixture: { csv: syntheticCsv({}, { count: 5 }), expected: syntheticExpected(5) } }), 'fixture'],
    ['a fixture the format does not describe', () => ({ format: base, fixture: fixture(syntheticCsv({ 6: { 매매구분: 'TRANSFER' } })) }), 'roundtrip'],
  ])('rejects %s', (_name, build, code) => {
    const { format, registry = [format], fixture: given } = build();
    expect(confirmedFormatProblems(format, registry, given === null ? undefined : given ?? fixture(), today)).toContain(code);
  });
});

describe('findConfirmedCsvFormat matches only exact exchange, delimiter and ordered headers', () => {
  const format = syntheticFormat(), registry = [format];
  it('finds the exact entry', () => {
    expect(findConfirmedCsvFormat('gate', [...SYNTHETIC_HEADERS], ',', registry)).toBe(format);
    expect(findConfirmedCsvFormat('gate', [...SYNTHETIC_HEADERS], ',')).toBeUndefined();
  });
  it.each<[string, string, string[], string]>([
    ['an extra column', 'gate', [...SYNTHETIC_HEADERS, '메모'], ','],
    ['a missing column', 'gate', SYNTHETIC_HEADERS.slice(0, -1), ','],
    ['reordered columns', 'gate', [SYNTHETIC_HEADERS[1], SYNTHETIC_HEADERS[0], ...SYNTHETIC_HEADERS.slice(2)], ','],
    ['an NFD-encoded Korean header', 'gate', SYNTHETIC_HEADERS.map(header => header.normalize('NFD')), ','],
    ['another delimiter', 'gate', [...SYNTHETIC_HEADERS], ';'],
    ['another exchange', 'okx', [...SYNTHETIC_HEADERS], ','],
  ])('returns nothing for %s', (_name, exchangeId, headers, delimiter) => {
    expect(findConfirmedCsvFormat(exchangeId, headers, delimiter, registry)).toBeUndefined();
  });
  it('returns nothing when two entries share a key', () => {
    expect(findConfirmedCsvFormat('gate', [...SYNTHETIC_HEADERS], ',', [format, syntheticFormat({ id: 'synthetic-gate-copy' })])).toBeUndefined();
  });
  it('treats header case as part of the key', () => {
    const upper = syntheticFormat({ headers: ['Time', 'Side'], preset: {}, basis: {} });
    expect(findConfirmedCsvFormat('gate', ['time', 'side'], ',', [upper])).toBeUndefined();
  });
});
