import { ParseError } from './parser.interface';
import { suggestMappedSpotColumns } from './mapped-spot-csv.suggestions';
import {
  MAPPED_SPOT_CSV_MAX_BYTES, MAPPED_SPOT_TIMESTAMP_FORMATS, USER_CHOSEN_TIMESTAMP_FORMATS, mappedSpotCsvDelimiterSchema, readMappedSpotCsvRows, readWallClock, wallClockIso,
  type MappedSpotCsvConfig, type MappedSpotCsvDelimiter, type WallClock,
} from './mapped-spot-csv.types';
import {
  SPEC_STATEMENT_FIELDS, confirmedFormatKey, findConfirmedCsvFormat,
  type ConfirmedCsvFormat, type ConfirmedCsvPreset, type ConfirmedCsvPresetField,
} from './mapped-spot-csv.confirmed-formats';
import { KNOWN_FORMAT_COLUMNS, findKnownCsvFormat, type KnownCsvFormat } from './mapped-spot-csv.known-formats';
import type { SpotExchangeId } from '@/lib/exchanges/spot-catalog';

export type MappedSpotCsvSuggestions = {
  columns: Partial<MappedSpotCsvConfig['columns']>;
} & Partial<Pick<MappedSpotCsvConfig, 'constants' | 'pair' | 'feeFormat' | 'amountFormat' | 'timestampFormat' | 'timezone' | 'sideValues' | 'rowFilter'>>;
/** Present only when a confirmed format matched the selected exchange, delimiter and exact header row. */
export interface MappedSpotCsvConfirmedFormat {
  status: 'applied' | 'mismatch';
  /** confirmedFormatKey(), `${id}@${version}`. */
  id: string;
  evidence: Pick<ConfirmedCsvFormat['evidence'], 'kind' | 'title'>;
  confirmedAt: string;
  /** applied: fields filled from the format. mismatch: preset fields the file disagrees with. */
  fields: string[];
  /** mismatch only: first differing CSV line, header = 1 and first data row = 2, like the server's row messages. */
  firstRow?: number;
}
/** Present only when no confirmed format matched and a known format has the selected exchange, delimiter and exact header row. */
export interface MappedSpotCsvKnownFormat {
  status: 'applied' | 'mismatch';
  /** `${id}@${version}`. */
  id: string;
  /** How many independent sources showed this header row. */
  sourceCount: number;
  /** 'exchange-template' when the only evidence is a blank file the exchange sent, so the notice never says public material. */
  basis: 'exchange-template' | 'public';
  checkedAt: string;
  /** applied: columns filled from the format, plus 'rowFilter'. mismatch: columns the file disagrees with. */
  fields: string[];
  /** mismatch only: first differing CSV line, header = 1. */
  firstRow?: number;
  /** applied only, when the format names its spot rows: the rows read and the rows left out. */
  rowFilter?: { column: string; value: string; kept: number; excluded: number };
}
export type MappedSpotCsvEvidenceSource = 'header' | 'rows' | 'confirmed-format' | 'known-format';
export interface MappedSpotCsvAnalysis {
  delimiter: MappedSpotCsvDelimiter;
  headers: string[];
  rows: string[][];
  hasMore: boolean;
  rowCount: number;
  suggestions: MappedSpotCsvSuggestions;
  evidence: { field: string; source: MappedSpotCsvEvidenceSource; columns: string[]; formatId?: string }[];
  confirmedFormat?: MappedSpotCsvConfirmedFormat;
  knownFormat?: MappedSpotCsvKnownFormat;
  /** Every row's distinct trimmed values per column, most frequent first, for columns with at most 50 values. The form offers them for the spot-row filter.
   * A null-prototype object: read it with Object.hasOwn, since a header may be named 'constructor'. */
  columnValues: Record<string, { value: string; count: number }[]>;
  /** For columns whose every value starts like 3/4/2026: whether some row shows the day first (a first number above 12),
   * the month first (a second number above 12), or neither. Never used to suggest a format; the form warns with it. */
  dateOrder: Record<string, 'day-first' | 'month-first' | 'unknown'>;
}
type Column = keyof MappedSpotCsvConfig['columns'];
type Currency = 'base' | 'quote' | 'feeCurrency';
type Format = MappedSpotCsvConfig['timestampFormat'];
type Header = { name: string; field?: Column; unit?: string; zone?: string; epoch?: Format };
const COLUMN_FIELDS: readonly Column[] = ['timestamp', 'side', 'base', 'quote', 'amount', 'price', 'total', 'fee', 'feeCurrency', 'tradeId', 'orderId'];
const currency = (text: string) => /^[A-Za-z0-9]{1,16}$/.test(text.trim());
const normalizeCurrency = (text: string) => text.trim().toUpperCase();

// Mirrors the accepted numeric shape, without coercing returned source cells.
function validDecimal(text: string, positive = false): boolean {
  text = text.trim();
  if (text.length > 64) return false;
  const match = /^(\d+)(?:\.(\d+))?$/.exec(text);
  if (!match) return false;
  const fraction = match[2] ?? '';
  const significant = `${match[1]}${fraction}`.replace(/^0+/, '').replace(/0+$/, '');
  const value = Number(text);
  return fraction.length <= 18 && significant.length <= 15 && Number.isFinite(value)
    && value <= Number.MAX_SAFE_INTEGER && (!positive || value > 0);
}
function embeddedFee(text: string): { amount: string; currency: string } | undefined {
  text = text.trim();
  if (text.length > 64) return;
  const match = /^(\d+(?:\.\d+)?) +([A-Za-z0-9]{1,16})$/.exec(text);
  if (match && validDecimal(match[1])) return { amount: match[1], currency: normalizeCurrency(match[2]) };
}
/** '0.5 BTC' in an amount column, as amountWithCurrency in mapped-spot-csv.ts reads it: above zero. */
function embeddedAmount(text: string): { amount: string; currency: string } | undefined {
  const item = embeddedFee(text);
  return item && validDecimal(item.amount, true) ? item : undefined;
}
// Decimal-hour offsets as exchanges print them (BTSE "UTC+8.0"); only fractions of real zone offsets.
const DECIMAL_HOUR_MINUTES: Record<string, string> = { '0': '00', '00': '00', '5': '30', '50': '30', '75': '45' };
function parseZone(text: string): string | undefined {
  text = text.trim().toUpperCase();
  if (text === 'UTC' || text === 'KST') return text;
  if (text === 'GMT') return 'UTC';
  const match = /^(?:UTC|GMT) ?([+-]) ?(\d{1,2})(?::([0-5]\d)|\.(\d{1,2}))?$/.exec(text);
  if (!match) return;
  const [, sign, hours, clock, decimal] = match;
  const minutes = clock ?? (decimal === undefined ? '00' : DECIMAL_HOUR_MINUTES[decimal]);
  if (minutes === undefined || Number(hours) > 14 || (Number(hours) === 14 && minutes !== '00')) return;
  return `${sign}${hours.padStart(2, '0')}:${minutes}`;
}
function minutes(zone: string): number {
  if (zone === 'UTC' || zone === 'Z') return 0;
  if (zone === 'KST') return 540;
  return (zone.startsWith('-') ? -1 : 1) * (Number(zone.slice(1, 3)) * 60 + Number(zone.slice(4)));
}
/** `as` reads the annotation for a column a confirmed format assigns, even when its stem is not a known alias. */
function headerInfo(name: string, as?: Column): Header {
  const simple = Object.keys(suggestMappedSpotColumns([name])) as Column[];
  let info: Header = { name, ...(simple.length === 1 && { field: simple[0] }) };
  const epoch = /^(?:(?:unix[ _-]+)?(?:timestamp|time)|epoch)[ _-]+(ms|milliseconds?|s|seconds?)$/i.exec(name);
  if (epoch) return { name, field: 'timestamp', epoch: /^m/i.test(epoch[1]) ? 'epoch_ms' : 'epoch_s' };
  const annotated = /^(.*?)\s*(?:\(([^()]*)\)|\[([^\[\]]*)\])$/.exec(name)
    ?? /^(.*?)\s+((?:UTC|GMT)(?:[+-]\d{1,2}(?::\d{2}|\.\d{1,2})?)?|KST)$/i.exec(name);
  if (!annotated) return info;
  const stem = annotated[1].trim(), annotation = (annotated[2] ?? annotated[3]).trim();
  const fields = Object.keys(suggestMappedSpotColumns([stem])) as Column[];
  const field = as ?? (fields.length === 1 ? fields[0] : /^(?:unix[ _-]+(?:timestamp|time)|epoch)$/i.test(stem) ? 'timestamp' : undefined);
  if (field === 'timestamp') {
    const zone = parseZone(annotation);
    const epochUnit = /^(ms|milliseconds?|s|seconds?)$/i.exec(annotation);
    if (zone) info = { name, field, zone };
    else if (epochUnit) info = { name, field, epoch: /^m/i.test(annotation) ? 'epoch_ms' : 'epoch_s' };
  } else if (field && ['amount', 'price', 'fee'].includes(field) && currency(annotation)) {
    info = { name, field, unit: normalizeCurrency(annotation) };
  }
  return info;
}
function validDate(clock: WallClock, zone: string): boolean {
  const normalized = wallClockIso(clock);
  const local = new Date(normalized);
  if (!Number.isFinite(local.getTime()) || local.toISOString() !== normalized || Number(clock.year) < 2009) return false;
  const year = new Date(local.getTime() - minutes(zone) * 60_000).getUTCFullYear();
  return year >= 2009 && year <= 9999;
}
type WallFormat = Exclude<Format, 'epoch_ms' | 'epoch_s'>;
const isoOffset = (value: string) => readWallClock(value, 'ISO')?.zone;
/** Wall-clock formats the rows may suggest, in registry order. USER_CHOSEN_TIMESTAMP_FORMATS (day first) are checked but never suggested. */
export const INFERRED_TIMESTAMP_FORMATS = MAPPED_SPOT_TIMESTAMP_FORMATS.filter((format): format is WallFormat =>
  format !== 'epoch_ms' && format !== 'epoch_s' && !USER_CHOSEN_TIMESTAMP_FORMATS.includes(format));
/** One value as the server reads it. Without `zone`, an ISO value keeps its own offset and wall clocks use UTC. */
function timeFits(value: string, format: Format, zone?: string): boolean {
  if (format === 'epoch_ms' || format === 'epoch_s') {
    if (!/^\d{1,13}$/.test(value)) return false;
    const millis = Number(value) * (format === 'epoch_s' ? 1000 : 1);
    const year = new Date(millis).getUTCFullYear();
    return Number.isSafeInteger(millis) && year >= 2009 && year <= 9999;
  }
  const clock = readWallClock(value, format);
  if (!clock) return false;
  const own = clock.zone;
  if (own && (/^[+-]14:(?!00)/.test(own) || (zone !== undefined && minutes(own) !== minutes(zone)))) return false;
  return validDate(clock, zone ?? own ?? 'UTC');
}
function inferTime(values: string[], header: Header): Pick<MappedSpotCsvSuggestions, 'timestampFormat' | 'timezone'> {
  if (header.epoch) return values.every(value => timeFits(value, header.epoch!)) ? { timestampFormat: header.epoch, timezone: 'UTC' } : {};
  for (const format of INFERRED_TIMESTAMP_FORMATS) {
    const clocks = values.map(value => readWallClock(value, format));
    if (clocks.some(clock => !clock)) continue;
    let zone = header.zone;
    if (format === 'ISO') {
      const zones = clocks.map(clock => clock!.zone!);
      if (zones.some(value => /^[+-]14:(?!00)/.test(value)) || new Set(zones.map(minutes)).size !== 1) return {};
      if (zone && minutes(zone) !== minutes(zones[0])) return {};
      zone ??= minutes(zones[0]) === 0 ? 'UTC' : zones[0];
    }
    if (!clocks.every(clock => validDate(clock!, zone ?? 'UTC'))) return {};
    return { timestampFormat: format, ...(zone && { timezone: zone }) };
  }
  return {};
}
const SIDE_FAMILIES = [{ buy: 'BUY', sell: 'SELL' }, { buy: 'buy', sell: 'sell' }, { buy: 'Buy', sell: 'Sell' }, { buy: '매수', sell: '매도' }];
/** The one side family every value belongs to. */
function sideFamily(values: string[]): MappedSpotCsvConfig['sideValues'] | undefined {
  const matches = SIDE_FAMILIES.filter(family => values.every(value => value === family.buy || value === family.sell));
  return matches.length === 1 ? { ...matches[0] } : undefined;
}
function read(text: string, delimiter?: MappedSpotCsvDelimiter) {
  if (text.length > MAPPED_SPOT_CSV_MAX_BYTES || new TextEncoder().encode(text).length > MAPPED_SPOT_CSV_MAX_BYTES) {
    throw new ParseError('CSV 파일은 10MB까지 읽을 수 있어요. 거래 기간을 나눠 내려받아 주세요.');
  }
  if (delimiter !== undefined) {
    if (!mappedSpotCsvDelimiterSchema.safeParse(delimiter).success) throw new ParseError('CSV 구분 문자를 쉼표·세미콜론·탭 중에서 선택해 주세요.');
    return { delimiter, ...readMappedSpotCsvRows(text, delimiter) };
  }
  const candidates: ReturnType<typeof readMappedSpotCsvRows>[] = [];
  const delimiters: MappedSpotCsvDelimiter[] = [];
  const errors: unknown[] = [];
  for (const candidate of [',', ';', '\t'] as const) {
    try {
      const result = readMappedSpotCsvRows(text, candidate);
      if (result.headers.length >= 2) { candidates.push(result); delimiters.push(candidate); }
    } catch (error) { errors.push(error); }
  }
  if (candidates.length > 1) throw new ParseError('CSV 구분 문자를 하나로 확인하지 못했어요. 쉼표·세미콜론·탭 중 원본의 구분 문자를 선택해 주세요.');
  if (!candidates.length) {
    if (errors.length === 3) throw errors[0];
    throw new ParseError('CSV 열을 나누지 못했어요. 구분 문자를 직접 선택하고 원본의 열 이름·행·따옴표를 확인해 주세요.');
  }
  return { delimiter: delimiters[0], ...candidates[0] };
}

type Row = { cells: string[]; row: number };
type PresetKey = 'timestampFormat' | 'timezone' | 'sideValues' | 'pair' | 'feeFormat' | 'amountFormat';
const PRESET_KEYS: readonly PresetKey[] = ['timestampFormat', 'timezone', 'sideValues', 'pair', 'feeFormat', 'amountFormat'];
/** Known preset fields that the tier's rule allows. Casts can smuggle other keys in, so only allowlists count. */
function presetEntries(preset: ConfirmedCsvPreset, allows: (field: ConfirmedCsvPresetField) => boolean): [ConfirmedCsvPresetField, unknown][] {
  const columns = Object.entries(preset.columns ?? {}).flatMap(([key, value]) =>
    COLUMN_FIELDS.includes(key as Column) && value !== undefined ? [[`columns.${key}` as ConfirmedCsvPresetField, value] as const] : []);
  const others = PRESET_KEYS.flatMap(key => preset[key] === undefined ? [] : [[key, preset[key]] as const]);
  return [...columns, ...others].filter(([field]) => allows(field)).map(([field, value]) => [field, value]);
}
/** A basis, and written official text where SPEC_STATEMENT_FIELDS asks for it. */
const confirmedEntries = (format: ConfirmedCsvFormat) => presetEntries(format.preset, (field) => {
  const basis = format.basis[field];
  return basis !== undefined && (basis.kind === 'spec-statement' || !SPEC_STATEMENT_FIELDS.includes(field));
});
const KNOWN_FIELDS = new Set<string>(KNOWN_FORMAT_COLUMNS.map(column => `columns.${column}`));
/** The spot-row filter a known format names with a note, as a plain copy. */
function knownRowFilter(format: KnownCsvFormat): { column: string; value: string } | undefined {
  const filter = format.rowFilter;
  return filter && typeof filter.column === 'string' && typeof filter.value === 'string' && filter.value.trim() && format.basis.rowFilter?.trim()
    ? { column: filter.column, value: filter.value } : undefined;
}
/** Column meanings and the spot-row filter, each with a note. Timezone, side values, pair, total, currencies and value shapes never come from here. */
const knownEntries = (format: KnownCsvFormat): [string, unknown][] => {
  const columns: [string, unknown][] = presetEntries({ columns: format.columns } as ConfirmedCsvPreset, (field) =>
    KNOWN_FIELDS.has(field) && Boolean(format.basis[field as keyof KnownCsvFormat['basis']]?.trim()));
  const filter = knownRowFilter(format);
  return filter ? [...columns, ['rowFilter', filter]] : columns;
};
const knownSummary = (format: KnownCsvFormat) => ({ id: confirmedFormatKey(format), sourceCount: format.sources.length, checkedAt: format.checkedAt,
  basis: format.sources.every(source => source.kind === 'exchange-template') ? 'exchange-template' as const : 'public' as const });
function fieldValue(suggestions: MappedSpotCsvSuggestions, field: string): unknown {
  return field.startsWith('columns.') ? suggestions.columns[field.slice(8) as Column] : suggestions[field as PresetKey | 'rowFilter'];
}
function setField(suggestions: MappedSpotCsvSuggestions, field: string, value: unknown): void {
  const copy = typeof value === 'object' && value ? { ...value } : value;
  if (field.startsWith('columns.')) suggestions.columns[field.slice(8) as Column] = copy as string;
  else Object.assign(suggestions, { [field]: copy });
}
const canonical = (value: unknown) => JSON.stringify(value, typeof value === 'object' && value ? Object.keys(value).sort() : undefined);
const sameValue = (field: string, a: unknown, b: unknown) =>
  field === 'timezone' ? minutes(String(a)) === minutes(String(b)) : canonical(a) === canonical(b);
// Mirrors splitMappedPair, sourceId and assertTotalConsistent in mapped-spot-csv.ts without throwing.
function splitPair(raw: string, pair: NonNullable<MappedSpotCsvConfig['pair']>): [string, string] | undefined {
  const value = raw.trim();
  if (pair.mode === 'separated') {
    const parts = value.split(pair.separator);
    if (parts.length !== 2 || !parts.every(currency)) return;
    const [first, second] = parts.map(normalizeCurrency);
    return pair.order === 'base-quote' ? [first, second] : [second, first];
  }
  const joined = value.toUpperCase(), quote = normalizeCurrency(pair.quote), atEnd = pair.order === 'base-quote';
  if (!currency(pair.quote) || !/^[A-Za-z0-9]{2,32}$/.test(value) || joined.length <= quote.length
    || !(atEnd ? joined.endsWith(quote) : joined.startsWith(quote))) return;
  const base = atEnd ? joined.slice(0, -quote.length) : joined.slice(quote.length);
  return currency(base) ? [base, quote] : undefined;
}
const validSourceId = (raw: string) => raw === '' || (raw.length <= 256 && raw.trim() === raw
  && !/[\u0000-\u001f\u007f]/.test(raw) && !/^(?:-|n\/a|null|none|undefined)$/i.test(raw));
function totalConsistent(amount: string, price: string, total: string): boolean {
  const [a, p, t] = [amount, price, total].map(text => {
    const [whole, fraction = ''] = text.trim().split('.');
    return { coefficient: BigInt(`${whole}${fraction}`), scale: fraction.length };
  });
  const productScale = a.scale + p.scale, scale = Math.max(productScale, t.scale);
  const product = a.coefficient * p.coefficient * 10n ** BigInt(scale - productScale);
  const expected = t.coefficient * 10n ** BigInt(scale - t.scale);
  const diff = product > expected ? product - expected : expected - product;
  return diff * 2n <= 10n ** BigInt(scale - t.scale) && diff * 100_000_000n <= expected;
}
type Check = { fields: string[]; line: () => number | undefined };
/** What the server parser and strict schema would refuse for this mapping. A check counts only when one of its
 * fields came from the format; the first such field takes the blame. Lines: header = 1, data rows from 2. */
function presetChecks(config: MappedSpotCsvSuggestions, headers: readonly string[], rows: readonly Row[]): Check[] {
  const { columns, constants = {}, pair, feeFormat, amountFormat, timestampFormat: format, timezone, sideValues, rowFilter } = config;
  const index = new Map(headers.map((header, position) => [header, position]));
  const raw = (row: Row, column: string) => row.cells[index.get(column) ?? -1] ?? '';
  const cell = (row: Row, column: string) => raw(row, column).trim();
  const firstBad = (test: (row: Row) => boolean) => { const failed = rows.find(row => !test(row)); return failed && failed.row + 2; };
  const checks: Check[] = [];
  const add = (fields: string[], line: () => number | undefined) => { checks.push({ fields, line }); };
  const header = (failed: boolean) => () => failed ? 1 : undefined;
  // Structure: every mapped column exists once, and combined values never sit next to their separate currency.
  const mapped: [string, string][] = [...Object.entries(columns).map(([field, column]) => [`columns.${field}`, column!] as [string, string]),
    ...(pair ? [['pair', pair.column] as [string, string]] : [])];
  // The schema lets one column hold both the quote and the fee currency.
  const shared = columns.feeCurrency !== undefined && columns.feeCurrency === columns.quote;
  const distinct = mapped.filter(([field]) => !(shared && field === 'columns.feeCurrency'));
  for (const [field, column] of mapped) add([field], header(!index.has(column) || distinct.filter(([, other]) => other === column).length > 1));
  // The schema refuses a filter on a mapped column: it would drop rows by side, asset or amount.
  add(['rowFilter'], header(Boolean(rowFilter && (!index.has(rowFilter.column) || mapped.some(([, column]) => column === rowFilter.column)))));
  add(['pair', 'columns.base', 'columns.quote'], header(Boolean(pair && (columns.base || columns.quote || constants.base || constants.quote))));
  add(['feeFormat', 'columns.feeCurrency'], header(feeFormat === 'amount-currency' && Boolean(columns.feeCurrency || constants.feeCurrency)));
  add(['sideValues'], header(Boolean(sideValues && sideValues.buy === sideValues.sell)));
  add(['timezone', 'timestampFormat'], header(Boolean(format?.startsWith('epoch_')) && timezone !== undefined && timezone !== 'UTC'));
  add(['timestampFormat'], header(format !== undefined && !columns.timestamp));
  add(['timezone'], header(timezone !== undefined && !columns.timestamp));
  add(['sideValues'], header(sideValues !== undefined && !columns.side));
  add(['feeFormat'], header(feeFormat !== undefined && !columns.fee));
  add(['amountFormat'], header(amountFormat !== undefined && !columns.amount));
  // What the header itself states about the mapped columns.
  const stamp = columns.timestamp ? headerInfo(columns.timestamp, 'timestamp') : undefined;
  const zone = timezone ?? stamp?.zone;
  add(['timezone', 'columns.timestamp'], header(Boolean(stamp?.zone && timezone !== undefined && minutes(stamp.zone) !== minutes(timezone))));
  add(['timestampFormat', 'columns.timestamp'], header(Boolean(stamp?.epoch && format !== undefined && format !== stamp.epoch)));
  const split = (row: Row) => pair && splitPair(raw(row, pair.column), pair);
  const asset = (row: Row, field: 'base' | 'quote') => pair ? split(row)?.[field === 'base' ? 0 : 1]
    : columns[field] ? normalizeCurrency(cell(row, columns[field]!)) : constants[field] && normalizeCurrency(constants[field]!);
  const feeAsset = (row: Row) => feeFormat === 'amount-currency' ? columns.fee && embeddedFee(cell(row, columns.fee))?.currency
    : columns.feeCurrency ? normalizeCurrency(cell(row, columns.feeCurrency)) : constants.feeCurrency && normalizeCurrency(constants.feeCurrency);
  for (const [field, of, fields] of [
    ['amount', (row: Row) => asset(row, 'base'), ['columns.amount', 'pair', 'columns.base']],
    ['price', (row: Row) => asset(row, 'quote'), ['columns.price', 'pair', 'columns.quote']],
    ['fee', feeAsset, ['columns.fee', 'feeFormat', 'columns.feeCurrency']],
  ] as const) {
    const unit = columns[field] ? headerInfo(columns[field]!, field).unit : undefined;
    add([...fields], () => unit === undefined ? undefined : firstBad(row => { const value = of(row); return !value || value === unit; }));
  }
  // Every row, as the server parser reads it.
  const amountText = (row: Row) => amountFormat === 'amount-currency' ? embeddedAmount(cell(row, columns.amount!))?.amount : cell(row, columns.amount!);
  add(['columns.amount', 'amountFormat'], () => columns.amount === undefined ? undefined : firstBad(row => amountFormat === 'amount-currency'
    ? embeddedAmount(cell(row, columns.amount!)) !== undefined : validDecimal(cell(row, columns.amount!), true)));
  // A unit in the amount cell must name the trade's base asset, from the pair or the base column.
  add(['amountFormat', 'columns.amount', 'pair', 'columns.base'], () => columns.amount === undefined || amountFormat !== 'amount-currency' ? undefined
    : firstBad(row => { const unit = embeddedAmount(cell(row, columns.amount!))?.currency, base = asset(row, 'base'); return !unit || !base || unit === base; }));
  for (const field of ['price', 'total'] as const) {
    const column = columns[field];
    add([`columns.${field}`], () => column === undefined ? undefined : firstBad(row => validDecimal(cell(row, column), true)));
  }
  add(['feeFormat', 'columns.fee'], () => columns.fee === undefined ? undefined : firstBad(row =>
    feeFormat === 'amount-currency' ? Boolean(embeddedFee(cell(row, columns.fee!))) : validDecimal(cell(row, columns.fee!))));
  for (const field of ['base', 'quote', 'feeCurrency'] as const) {
    const column = columns[field];
    add([`columns.${field}`], () => column === undefined ? undefined : firstBad(row => currency(cell(row, column))));
  }
  add(['pair'], () => pair ? firstBad(row => split(row) !== undefined) : undefined);
  add(['pair', 'columns.base', 'columns.quote'], () => firstBad(row => {
    const base = asset(row, 'base'), quote = asset(row, 'quote');
    return !base || !quote || base !== quote;
  }));
  add(['timestampFormat', 'columns.timestamp', 'timezone'], () => !columns.timestamp || !format ? undefined
    : firstBad(row => timeFits(cell(row, columns.timestamp!), format, format === 'ISO' ? undefined : zone)));
  add(['timezone', 'columns.timestamp'], () => !columns.timestamp || format !== 'ISO' || zone === undefined ? undefined
    : firstBad(row => timeFits(cell(row, columns.timestamp!), 'ISO', zone)));
  // With no known zone the server still reads every ISO row with the one timezone the user picks,
  // so every row needs the first row's offset, as inferTime requires.
  add(['timestampFormat', 'timezone', 'columns.timestamp'], () => {
    const first = columns.timestamp && format === 'ISO' && zone === undefined && rows[0] ? isoOffset(cell(rows[0], columns.timestamp)) : undefined;
    return first === undefined ? undefined : firstBad(row => timeFits(cell(row, columns.timestamp!), 'ISO', first));
  });
  add(['sideValues', 'columns.side'], () => !columns.side || !sideValues ? undefined
    : firstBad(row => [sideValues.buy, sideValues.sell].includes(cell(row, columns.side!))));
  for (const field of ['tradeId', 'orderId'] as const) {
    const column = columns[field];
    add([`columns.${field}`], () => column === undefined ? undefined : firstBad(row => validSourceId(raw(row, column))));
  }
  add(['columns.total', 'columns.price', 'columns.amount', 'amountFormat'], () => {
    const { amount, price, total } = columns;
    return !amount || !price || !total ? undefined : firstBad(row => {
      const values = [amountText(row) ?? '', cell(row, price), cell(row, total)];
      return !values.every(value => validDecimal(value, true)) || totalConsistent(values[0], values[1], values[2]);
    });
  });
  return checks;
}
function presetColumn(suggestions: MappedSpotCsvSuggestions, field: string): string {
  if (field.startsWith('columns.')) return suggestions.columns[field.slice(8) as Column]!;
  if (field === 'pair') return suggestions.pair!.column;
  if (field === 'rowFilter') return suggestions.rowFilter!.column;
  return suggestions.columns[field === 'sideValues' ? 'side' : field === 'feeFormat' ? 'fee' : field === 'amountFormat' ? 'amount' : 'timestamp']!;
}
type Merged = { status: 'applied'; analysis: MappedSpotCsvAnalysis; fields: string[] } | { status: 'mismatch'; fields: string[]; firstRow: number };
/** File evidence first, all or nothing. Any disagreement keeps the file-only result and names the preset fields
 * that differ with the first differing line. The merge never writes constants, accountLabel, exchangeId or delimiter. */
function mergePreset(file: MappedSpotCsvAnalysis, entries: readonly (readonly [string, unknown])[], rows: readonly Row[], rejected: ReadonlySet<string>,
  source: 'confirmed-format' | 'known-format', formatId: string): Merged {
  const preset = new Set<string>(entries.map(([field]) => field));
  // Checked as if the whole preset applied, over what the file supplied.
  const config: MappedSpotCsvSuggestions = { ...file.suggestions, columns: { ...file.suggestions.columns } };
  const filled: string[] = [], differing = new Set<string>(), lines = new Map<string, number>();
  for (const [field, value] of entries) {
    const current = fieldValue(file.suggestions, field);
    if (current === undefined ? rejected.has(field) : !sameValue(field, current, value)) differing.add(field);
    else if (current === undefined) filled.push(field);
    setField(config, field, value);
  }
  for (const check of presetChecks(config, file.headers, rows)) {
    const involved = check.fields.filter(field => preset.has(field));
    const line = involved.length ? check.line() : undefined;
    if (line === undefined) continue;
    // The first preset field takes the blame. Every preset field involved learns the line, so a field
    // the file ruled out reports where its rows differ instead of the header.
    differing.add(involved[0]);
    for (const field of involved) lines.set(field, Math.min(lines.get(field) ?? line, line));
  }
  if (differing.size) {
    const fields = entries.map(([field]) => field).filter(field => differing.has(field));
    return { status: 'mismatch', fields, firstRow: Math.min(...fields.map(field => lines.get(field) ?? 1)) };
  }
  const suggestions: MappedSpotCsvSuggestions = { ...file.suggestions, columns: { ...file.suggestions.columns } };
  for (const [field, value] of entries) if (filled.includes(field)) setField(suggestions, field, value);
  const evidence = filled.map(field => ({ field, source, columns: [presetColumn(suggestions, field)], formatId }));
  return { status: 'applied', analysis: { ...file, suggestions, evidence: [...file.evidence, ...evidence] }, fields: filled };
}
function mergeConfirmedFormat(file: MappedSpotCsvAnalysis, format: ConfirmedCsvFormat, rows: readonly Row[], rejected: ReadonlySet<string>): MappedSpotCsvAnalysis {
  const summary = { id: confirmedFormatKey(format), evidence: { kind: format.evidence.kind, title: format.evidence.title }, confirmedAt: format.confirmedAt };
  const merged = mergePreset(file, confirmedEntries(format), rows, rejected, 'confirmed-format', summary.id);
  return merged.status === 'mismatch'
    ? { ...file, confirmedFormat: { status: 'mismatch', ...summary, fields: merged.fields, firstRow: merged.firstRow } }
    : { ...merged.analysis, confirmedFormat: { status: 'applied', ...summary, fields: merged.fields } };
}
/** `rows` are the format's spot rows when it names them; `filter` then carries the counts the notice shows. */
function mergeKnownFormat(file: MappedSpotCsvAnalysis, format: KnownCsvFormat, rows: readonly Row[], rejected: ReadonlySet<string>,
  filter?: NonNullable<MappedSpotCsvKnownFormat['rowFilter']>): MappedSpotCsvAnalysis {
  const summary = knownSummary(format);
  const merged = mergePreset(file, knownEntries(format), rows, rejected, 'known-format', summary.id);
  return merged.status === 'mismatch'
    ? { ...file, knownFormat: { status: 'mismatch', ...summary, fields: merged.fields, firstRow: merged.firstRow } }
    : { ...merged.analysis, knownFormat: { status: 'applied', ...summary, fields: merged.fields, ...(filter && { rowFilter: filter }) } };
}
const normalizeName = (name: string) => name.toLowerCase().replace(/[\s_-]+/g, '');
const PAIR_NAMES = new Set(['pair', 'symbol', 'market', 'instrument', 'tradingpair', 'currencypair', '거래쌍', '마켓', '通貨ペア'].map(normalizeName));
/** What the chosen columns themselves state, run after any format filled them. A '<column> currency' header names
 * that column's currency, and the unit in a confirmed amount column tells which side of a pair is the base. Fills blanks only. */
function deriveFromColumns(analysis: MappedSpotCsvAnalysis, rows: readonly Row[], rejected: ReadonlySet<string>): MappedSpotCsvAnalysis {
  if (!rows.length) return analysis;
  const { headers } = analysis;
  const suggestions: MappedSpotCsvSuggestions = { ...analysis.suggestions, columns: { ...analysis.suggestions.columns } };
  const evidence = [...analysis.evidence];
  const values = (name: string) => rows.map(row => row.cells[headers.indexOf(name)].trim());
  const taken = new Set([...Object.values(suggestions.columns), suggestions.rowFilter?.column]);
  const currencyColumn = (of: string | undefined) => {
    if (!of) return;
    const matches = headers.filter(name => normalizeName(name) === normalizeName(`${of} currency`) && !taken.has(name));
    return matches.length === 1 && values(matches[0]).every(currency) ? matches[0] : undefined;
  };
  const { columns } = suggestions, constants = suggestions.constants ?? {};
  const blank = (field: Currency) => !columns[field] && !constants[field] && !rejected.has(`columns.${field}`);
  // A format may pick the timestamp or side column; the rows still decide its shape, zone and side values.
  if (columns.timestamp && !suggestions.timestampFormat && !suggestions.timezone && !rejected.has('timestampFormat')) {
    const info = headerInfo(columns.timestamp, 'timestamp');
    const time = inferTime(values(columns.timestamp), info);
    if (time.timestampFormat) { suggestions.timestampFormat = time.timestampFormat; evidence.push({ field: 'timestampFormat', source: 'rows', columns: [columns.timestamp] }); }
    if (time.timezone) { suggestions.timezone = time.timezone; evidence.push({ field: 'timezone', source: info.zone ? 'header' : 'rows', columns: [columns.timestamp] }); }
  }
  if (columns.fee && !suggestions.feeFormat && !rejected.has('feeFormat')) {
    const fees = values(columns.fee);
    const format = fees.every(value => validDecimal(value)) ? 'number' as const
      : !columns.feeCurrency && !constants.feeCurrency && fees.every(value => embeddedFee(value)) ? 'amount-currency' as const : undefined;
    if (format) { suggestions.feeFormat = format; evidence.push({ field: 'feeFormat', source: 'rows', columns: [columns.fee] }); }
  }
  if (columns.side && !suggestions.sideValues && !rejected.has('sideValues')) {
    const family = sideFamily(values(columns.side));
    if (family) { suggestions.sideValues = family; evidence.push({ field: 'sideValues', source: 'rows', columns: [columns.side] }); }
  }
  if (!suggestions.pair) {
    const base = blank('base') ? currencyColumn(columns.amount) : undefined;
    // Price and total name the same quote; two different quote columns must agree on every row.
    const quotes = [...new Set([currencyColumn(columns.price), currencyColumn(columns.total)].filter((name): name is string => Boolean(name)))];
    const agree = quotes.every(name => values(name).every((value, index) => normalizeCurrency(value) === normalizeCurrency(values(quotes[0])[index])));
    const quote = blank('quote') && quotes.length && agree ? quotes[0] : undefined;
    // The server refuses a row whose base and quote are the same currency.
    const baseOf = base ?? columns.base, quoteOf = quote ?? columns.quote;
    const differs = !baseOf || !quoteOf || values(baseOf).every((value, index) => normalizeCurrency(value) !== normalizeCurrency(values(quoteOf)[index]));
    if (differs && base) { columns.base = base; evidence.push({ field: 'columns.base', source: 'header', columns: [base, columns.amount!] }); }
    if (differs && quote) {
      columns.quote = quote;
      evidence.push({ field: 'columns.quote', source: 'header', columns: [quote, ...[columns.price, columns.total].filter((name): name is string => Boolean(name))] });
    }
  }
  if (blank('feeCurrency') && suggestions.feeFormat !== 'amount-currency') {
    const fee = currencyColumn(columns.fee);
    if (fee) { columns.feeCurrency = fee; evidence.push({ field: 'columns.feeCurrency', source: 'header', columns: [fee, columns.fee!] }); }
  }
  // Only when a confirmed format named the amount column. A file-only 'Amount' with units can hold the quote value
  // ('600 USDT' next to an 'Executed' base column), and its unit would then turn the pair around without any error.
  const confirmedAmount = evidence.some(entry => entry.field === 'columns.amount' && entry.source === 'confirmed-format');
  if (confirmedAmount && !suggestions.pair && !columns.base && !columns.quote && !constants.base && !constants.quote && !rejected.has('pair')
    && suggestions.amountFormat === 'amount-currency' && columns.amount) {
    const names = headers.filter(name => PAIR_NAMES.has(normalizeName(name)) && !taken.has(name));
    const units = rows.map(row => embeddedAmount(row.cells[headers.indexOf(columns.amount!)])?.currency);
    if (names.length === 1 && units.every(Boolean)) {
      const pairValues = values(names[0]);
      const separators = (['/', '-', '_', ':'] as const).filter(separator => pairValues.every(value => {
        const parts = value.split(separator);
        return parts.length === 2 && parts.every(currency) && normalizeCurrency(parts[0]) !== normalizeCurrency(parts[1]);
      }));
      if (separators.length === 1) {
        const sides = pairValues.map((value, index) => value.split(separators[0]).map(normalizeCurrency).indexOf(units[index]!));
        const order = sides.every(side => side === 0) ? 'base-quote' as const : sides.every(side => side === 1) ? 'quote-base' as const : undefined;
        if (order) {
          suggestions.pair = { column: names[0], mode: 'separated', separator: separators[0], order };
          evidence.push({ field: 'pair', source: 'rows', columns: [names[0], columns.amount] });
        }
      }
    }
  }
  return { ...analysis, suggestions, evidence };
}

/** What the file alone states: header names and units, and value shapes every given row agrees on. */
function inspectRows(headers: readonly string[], rows: readonly Row[]) {
  const suggestions: MappedSpotCsvSuggestions = { columns: {} };
  const evidence: MappedSpotCsvAnalysis['evidence'] = [];
  // Fields explicit file evidence ruled out. A confirmed format may not fill them back in.
  const rejected = new Set<string>();
  const infos = headers.map(name => headerInfo(name));
  const values = (name: string) => rows.map(row => row.cells[headers.indexOf(name)].trim());
  const candidates = (field: Column) => infos.filter(info => info.field === field);
  const record = (field: string, source: 'header' | 'rows', columns: string[]) => evidence.push({ field, source, columns });
  // Header identity is useful even when a required format still needs explicit selection.
  for (const field of COLUMN_FIELDS) {
    const matches = candidates(field);
    if (matches.length !== 1) continue;
    const name = matches[0].name, data = values(name);
    // An amount written with its unit ('0.5 BTC') on every row reads as amount-currency.
    if (field === 'amount' && rows.length && data.every(value => embeddedAmount(value))) {
      suggestions.columns.amount = name; suggestions.amountFormat = 'amount-currency'; continue;
    }
    if (rows.length && (['amount', 'price', 'total'].includes(field) && !data.every(value => validDecimal(value, true))
      || ['base', 'quote', 'feeCurrency'].includes(field) && !data.every(currency)
      || field === 'fee' && !data.every(value => validDecimal(value) || embeddedFee(value)))) continue;
    suggestions.columns[field] = name;
  }
  if (rows.length) {
    const timestamp = suggestions.columns.timestamp;
    if (timestamp) {
      Object.assign(suggestions, inferTime(values(timestamp), infos.find(info => info.name === timestamp)!));
      if (suggestions.timestampFormat) record('timestampFormat', 'rows', [timestamp]);
      if (suggestions.timezone) record('timezone', infos.find(info => info.name === timestamp)!.zone ? 'header' : 'rows', [timestamp]);
    }
    const side = suggestions.columns.side;
    if (side) {
      const family = sideFamily(values(side));
      if (family) { suggestions.sideValues = family; record('sideValues', 'rows', [side]); }
    }
    const constants: NonNullable<MappedSpotCsvConfig['constants']> = {};
    for (const [field, target] of [['amount', 'base'], ['price', 'quote'], ['fee', 'feeCurrency']] as const) {
      const name = suggestions.columns[field];
      const unit = infos.find(info => info.name === name)?.unit;
      if (!name || !unit) continue;
      const other = candidates(target);
      if (other.length) {
        if (other.length !== 1 || !values(other[0].name).every(value => normalizeCurrency(value) === unit)) {
          delete suggestions.columns[field]; delete suggestions.columns[target];
          if (field === 'amount' && suggestions.amountFormat) { delete suggestions.amountFormat; rejected.add('amountFormat'); }
          rejected.add(`columns.${field}`); rejected.add(`columns.${target}`);
        }
      } else constants[target] = unit;
    }
    if (suggestions.amountFormat && suggestions.columns.amount) record('amountFormat', 'rows', [suggestions.columns.amount]);
    const fee = suggestions.columns.fee;
    if (fee) {
      const fees = values(fee).map(embeddedFee);
      if (fees.every(Boolean)) {
        const others = candidates('feeCurrency');
        const separate = others.length === 1 ? values(others[0].name) : undefined;
        const valid = others.length <= 1 && fees.every((item, index) =>
          (!separate || normalizeCurrency(separate[index]) === item!.currency)
          && (!constants.feeCurrency || constants.feeCurrency === item!.currency));
        if (valid) {
          suggestions.feeFormat = 'amount-currency';
          delete suggestions.columns.feeCurrency; delete constants.feeCurrency;
          record('feeFormat', 'rows', [fee, ...others.map(info => info.name)]);
        } else { delete suggestions.columns.fee; delete constants.feeCurrency; rejected.add('columns.fee').add('feeFormat'); }
      } else if (values(fee).every(value => validDecimal(value))) {
        suggestions.feeFormat = 'number'; record('feeFormat', 'rows', [fee]);
      } else { delete suggestions.columns.fee; delete constants.feeCurrency; rejected.add('columns.fee').add('feeFormat'); }
    }
    const pairHeaders = headers.flatMap(name => {
      const match = /^(base|quote)\s*[/_:\-]\s*(base|quote)$/i.exec(name);
      return match && match[1].toLowerCase() !== match[2].toLowerCase()
        ? [{ name, order: match[1].toLowerCase() === 'base' ? 'base-quote' as const : 'quote-base' as const }] : [];
    });
    if (pairHeaders.length === 1 && !candidates('base').length && !candidates('quote').length && !constants.base && !constants.quote) {
      const pair = pairHeaders[0];
      const separators = (['/', '-', '_', ':'] as const).filter(separator => values(pair.name).every(value => {
        const parts = value.split(separator);
        return parts.length === 2 && parts.every(currency) && normalizeCurrency(parts[0]) !== normalizeCurrency(parts[1]);
      }));
      if (separators.length === 1) {
        suggestions.pair = { column: pair.name, mode: 'separated', separator: separators[0], order: pair.order };
        record('pair', 'header', [pair.name]); record('pair', 'rows', [pair.name]);
      }
    }
    if (Object.keys(constants).length) {
      suggestions.constants = constants;
      for (const field of Object.keys(constants) as Currency[]) {
        const source = field === 'base' ? 'amount' : field === 'quote' ? 'price' : 'fee';
        record(`constants.${field}`, 'header', [suggestions.columns[source]!]);
      }
    }
  }
  for (const [field, name] of Object.entries(suggestions.columns)) record(`columns.${field}`, 'header', [name]);
  return { suggestions, evidence, rejected };
}
/** Distinct trimmed values per column with their row counts, for columns with at most this many values. */
const MAX_LISTED_VALUES = 50;
function listColumnValues(headers: readonly string[], rows: readonly Row[]): Record<string, { value: string; count: number }[]> {
  const listed: Record<string, { value: string; count: number }[]> = Object.create(null);
  headers.forEach((name, index) => {
    const counts = new Map<string, number>();
    for (const row of rows) {
      const value = row.cells[index].trim();
      counts.set(value, (counts.get(value) ?? 0) + 1);
      if (counts.size > MAX_LISTED_VALUES) return;
    }
    listed[name] = [...counts].map(([value, count]) => ({ value, count })).sort((a, b) => b.count - a.count || (a.value < b.value ? -1 : a.value > b.value ? 1 : 0));
  });
  return listed;
}

/** Which number of a slash date some row proves to be the day. A row with both above 12 is no date. */
function listDateOrders(headers: readonly string[], rows: readonly Row[]): Record<string, 'day-first' | 'month-first' | 'unknown'> {
  const orders: Record<string, 'day-first' | 'month-first' | 'unknown'> = Object.create(null);
  if (!rows.length) return orders;
  headers.forEach((name, index) => {
    let first = false, second = false;
    for (const row of rows) {
      const match = /^(\d{1,2})\/(\d{1,2})\/\d{4}(?:\s|$)/.exec(row.cells[index].trim());
      if (!match) return;
      first ||= Number(match[1]) > 12; second ||= Number(match[2]) > 12;
    }
    if (!(first && second)) orders[name] = first ? 'day-first' : second ? 'month-first' : 'unknown';
  });
  return orders;
}

/** Editable hints only. Every row is inspected; the server parser remains authoritative.
 * With options.exchangeId, a confirmed format with the same delimiter and exact header row fills what the
 * file leaves blank, all or nothing. Only when no confirmed format has that key, a known format may fill column
 * meanings the same way. A known format that names its spot rows (rowFilter) is checked against those rows only,
 * and the file evidence is read from them too. Exchange identity alone never changes a suggestion. */
export function analyzeMappedSpotCsv(
  text: string, delimiter?: MappedSpotCsvDelimiter,
  options: { exchangeId?: SpotExchangeId; confirmedFormats?: readonly ConfirmedCsvFormat[]; knownFormats?: readonly KnownCsvFormat[] } = {},
): MappedSpotCsvAnalysis {
  const parsed = read(text, delimiter);
  const { headers, rows } = parsed;
  const columnValues = listColumnValues(headers, rows), dateOrder = listDateOrders(headers, rows);
  // The preview table and row count always describe the whole file.
  const fileOnly = (subset: readonly Row[]) => {
    const { suggestions, evidence, rejected } = inspectRows(headers, subset);
    const analysis: MappedSpotCsvAnalysis = { delimiter: parsed.delimiter, headers, rows: rows.slice(0, 5).map(row => row.cells),
      hasMore: rows.length > 5, rowCount: rows.length, suggestions, evidence, columnValues, dateOrder };
    return { analysis, rejected };
  };
  const format = options.exchangeId && rows.length
    ? findConfirmedCsvFormat(options.exchangeId, headers, parsed.delimiter, options.confirmedFormats) : undefined;
  // A confirmed entry, applied or not, decides alone: a mismatch never falls through to the weaker tier.
  const known = options.exchangeId && rows.length && !format
    ? findKnownCsvFormat(options.exchangeId, headers, parsed.delimiter, options.knownFormats) : undefined;
  if (format) {
    const { analysis, rejected } = fileOnly(rows);
    return deriveFromColumns(mergeConfirmedFormat(analysis, format, rows, rejected), rows, rejected);
  }
  const filter = known && knownRowFilter(known);
  if (known && filter) {
    const index = headers.indexOf(filter.column);
    const kept = index < 0 ? [] : rows.filter(row => row.cells[index].trim() === filter.value);
    if (kept.length) {
      const { analysis, rejected } = fileOnly(kept);
      const merged = mergeKnownFormat(analysis, known, kept, rejected, { ...filter, kept: kept.length, excluded: rows.length - kept.length });
      if (merged.knownFormat?.status === 'applied') return deriveFromColumns(merged, kept, rejected);
      // Not applied: every row counts again, as the server reads them without a filter.
      const whole = fileOnly(rows);
      return deriveFromColumns({ ...whole.analysis, knownFormat: merged.knownFormat }, rows, whole.rejected);
    }
    const whole = fileOnly(rows);
    return deriveFromColumns({ ...whole.analysis, knownFormat: { status: 'mismatch', ...knownSummary(known), fields: ['rowFilter'], firstRow: 2 } }, rows, whole.rejected);
  }
  const { analysis, rejected } = fileOnly(rows);
  return deriveFromColumns(known ? mergeKnownFormat(analysis, known, rows, rejected) : analysis, rows, rejected);
}
